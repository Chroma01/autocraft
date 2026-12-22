// A plan's and an implementation's session works from the issue as it was at the maintainer's command (src/task/pinned-issue.ts).
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { savePermissions } from "../src/data/access/index.ts";
import { ensureItemRow } from "../src/data/item/index.ts";
import { queryDb } from "../src/db/query-db.ts";
import type { By } from "../src/item/contract.ts";
import type { Task } from "../src/task/contract.ts";
import { implementEnd, implementPrompt } from "../src/task/kinds/implement.ts";
import type { LiveIssue } from "../src/task/pinned-issue.ts";
import { issueTextUnreadEnd, IssueTextUnreadError } from "../src/task/pinned-issue.ts";
import { inputDeps } from "../src/task/session.ts";
import type { Db } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { SCRATCH } from "./scratch.ts";
import { testDatabase } from "./test-db.ts";

const item = { repo: "app", number: 7 };
const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 10, min)).toISOString().replace(".000Z", "Z");
const task: Task = {
  id: 1, item, kind: "implement", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "1".repeat(40), state: "running",
  outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: at(10), endedAt: null,
};
const comment = (login: string, min: number, body: string, edited: number | null = null) =>
  ({ author: { login, __typename: "User" }, createdAt: at(min), lastEditedAt: edited === null ? null : at(edited), body });
/** Filed at 0, edited at 5, and its body and title edited at 20. */
const issue = (): LiveIssue => ({
  title: "Late title", body: "Late text", lastEditedAt: at(20),
  userContentEdits: { totalCount: 3, nodes: [[20, "Late text"], [5, "Text at the command"], [0, "Filed text"]].map(([m, diff]) => ({ editedAt: at(m as number), deletedAt: null, diff: diff as string })) },
  timelineItems: { filteredCount: 1, nodes: [{ createdAt: at(20), previousTitle: "Filed title" }] },
  comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [
    comment("sam", 2, "Early outsider"), comment("sam", 3, "Reworded outsider", 21), comment("mira", 22, "Late maintainer"), comment("sam", 23, "Late outsider"),
  ] },
});

/** The session's item with `live` on GitHub, after a command by `by`; `mira` can write, `sam` can only read. */
async function read(by: By, live: LiveIssue) {
  const t = await testDatabase();
  const path = process.env.PATH;
  try {
    const db: Db = await t.open({ app: true });
    await putRepos(db, { name: item.repo });
    const checkedAt = new Date().toISOString();
    await savePermissions(db, [{ login: "mira", repo: item.repo, permission: "write", checkedAt }, { login: "sam", repo: item.repo, permission: "read", checkedAt }]);
    await ensureItemRow(db, item, "issue", at(1));
    const q = queryDb(db);
    await q.run(q.k.insertInto("main.item_events").values({
      ...item, event_key: "c1", kind: "command", actor: by.login, at: at(30), state_after: "working", line: "", data: JSON.stringify({ by, commands: [{ word: "implement", thenMerge: false }] }),
    }));
    const dir = mkdtempSync(join(SCRATCH, "gh-"));
    writeFileSync(join(dir, "reply.json"), JSON.stringify({ data: { repository: { issue: live } } }));
    writeFileSync(join(dir, "gh"), `#!/bin/sh\ncat '${join(dir, "reply.json")}'\n`, { mode: 0o755 });
    process.env.PATH = `${dir}:${path}`;
    return await inputDeps.item(db, item, { task });
  } finally {
    process.env.PATH = path;
    await t.close();
  }
}

test("an implementation works from the issue at the maintainer's command, and its result says the issue changed", async () => {
  // The event was applied at 30, after the edit at 20: the command itself was written at 10.
  const got = await read({ login: "mira", at: at(10), via: "github" }, issue());
  assert.deepEqual([got.title, got.body], ["Filed title", "Text at the command"]);
  assert.deepEqual(got.comments.map((c) => c.body), ["Early outsider", "Late maintainer"]);
  const input = { task, item: got, diff: null, ciLogs: [], instruction: "", parts: [], ownerStatements: [], earlier: null, context: null };
  const prompt = implementPrompt(input);
  assert.match(prompt, /mira \(maintainer\)/);
  assert.doesNotMatch(prompt, /sam \(maintainer\)/);
  const end = implementEnd(task, { outcome: "pushed", summary: "Add it." }, input);
  assert.match(end.end === "outcome" ? end.result?.summary ?? "" : "", /^Add it\. .*changed after the command/);
});

test("an implementation AutoCraft starts itself works from the issue as filed", async () => {
  const got = await read({ login: "mira", at: at(10), via: "auto" }, issue());
  assert.deepEqual([got.title, got.body, got.comments.map((c) => c.body)], ["Filed title", "Filed text", ["Late maintainer"]]);
});

test("an issue whose text at the command was deleted from its history goes back to a maintainer", async () => {
  const live = issue();
  live.userContentEdits.nodes[1] = { editedAt: at(5), deletedAt: at(25), diff: null };
  await assert.rejects(read({ login: "mira", at: at(10), via: "github" }, live), (e) => {
    assert.ok(e instanceof IssueTextUnreadError);
    const end = issueTextUnreadEnd(e);
    return end.end === "outcome" && end.outcome === "needs-decision" && end.result.question?.recommendation[0]?.word === "implement";
  });
});

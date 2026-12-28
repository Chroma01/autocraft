// A sync page whose events the item core cannot finish (its steps read git from a stalled clone volume) holds the next page and the
// re-read drain only for the limit, and a command that cannot be ended still answers its caller.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { saveSettings, SETTINGS } from "../src/data/control/index.ts";
import { loadItemRows } from "../src/data/item/index.ts";
import { exec, type ExecResult } from "../src/github/exec.ts";
import { installFactsDeps } from "../src/item/facts.ts";
import { backgroundWritesApplied, lateApplying, writeItemNodes } from "../src/mirror.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { SCRATCH } from "./scratch.ts";

const pr = (number: number, head: string, updatedAt: string) => ({
  __typename: "PullRequest", repository: { name: "a", owner: { login: "home-org" } }, number, title: `Change ${number}`, body: "", url: `https://github.com/home-org/a/pull/${number}`,
  author: { __typename: "User", login: "x", databaseId: 1 }, authorAssociation: "NONE", createdAt: "2026-01-01T00:00:00Z", updatedAt, closedAt: null, state: "OPEN",
  labels: { nodes: [] }, assignees: { nodes: [] }, commentCount: { totalCount: 0 }, comments: { nodes: [] }, reviews: { nodes: [] },
  isDraft: false, mergedAt: null, mergedBy: null, additions: 1, deletions: 0, changedFiles: 1, headRefName: `b${number}`, headRefOid: head, headRepository: { nameWithOwner: "home-org/a" },
  baseRefName: "main", closingIssuesReferences: { nodes: [] }, maintainerCanModify: true, mergeable: "MERGEABLE", reviewDecision: null, commits: { nodes: [] },
  latestOpinionatedReviews: { totalCount: 0, nodes: [] },
});

test("a page held by a git read of the item core holds later pages only for the limit, and its events apply once the read ends", { timeout: 30_000 }, async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "background-")), "m.db"));
  let open = () => {};
  const git = new Promise<void>((r) => { open = r; });
  let reading = 0;
  try {
    await putRepos(db, { name: "a" });
    await db.run(db.k.insertInto("tracked_repos").values({ name: "a", added_by: "t", added_at: "x", pipeline: 1 }));
    await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: "1" }], "test");
    const write = (n: number, head: string, at: string) => writeItemNodes(db, [{ repo: "a", n: pr(n, head, at), readAt: new Date(at) }], { background: true });
    await write(1, "1".repeat(40), "2026-11-02T10:00:00Z");
    await db.settled();
    // A push to a pull request whose review runs: the step asks git which commits the new head holds.
    await db.run(db.k.insertInto("tasks").values({ repo: "a", number: 1, kind: "review", scope: "full", pushes: 0, state: "running", created_at: "2026-11-02T10:01:00Z", head_at_start: "1".repeat(40) }));
    installFactsDeps({ startsUnder: async () => { reading++; await git; return new Set(); } });
    await write(1, "2".repeat(40), "2026-11-02T10:02:00Z");
    for (const end = Date.now() + 10_000; !reading && Date.now() < end;) await new Promise((r) => setTimeout(r, 10));
    assert.equal(reading, 1);
    await backgroundWritesApplied(db, 0);
    assert.equal(lateApplying(db).length, 1, "the page is given up on");
    // A later page goes through without waiting for the held one, and so does its own wait.
    await write(2, "3".repeat(40), "2026-11-02T10:03:00Z");
    await backgroundWritesApplied(db);
    assert.ok((await loadItemRows(db, [{ repo: "a", number: 2 }])).get("a#2"), "the core knows the later page's item");
    const stored = async () => Number((await db.get(db.k.selectFrom("item_event_inbox").select((eb) => eb.fn.countAll().as("n"))))!.n);
    assert.ok(await stored() > 0, "the held page's events stay stored");
    // A newer push to the held pull request waits its turn behind the older one, its page for no longer than the limit.
    await write(1, "4".repeat(40), "2026-11-02T10:04:00Z");
    await backgroundWritesApplied(db, 0);
    open();
    await db.settled();
    assert.equal(await stored(), 0);
    const pushes = await db.all(db.k.selectFrom("item_events").select("event_key").where("number", "=", 1).where("kind", "=", "head-moved").orderBy("id"));
    assert.deepEqual(pushes.map((e) => e.event_key), [`head:${"2".repeat(40)}`, `head:${"4".repeat(40)}`]);
    assert.equal(lateApplying(db).length, 0);
  } finally {
    open();
    installFactsDeps({});
    await db.settled();
    await db.close();
  }
});

test("a command past its limit answers though it ignores SIGTERM, or a child it left holds its output open", { timeout: 120_000 }, async () => {
  // A slow machine can take longer than the limit to start bash and set the trap: then the same command gets a longer one.
  const run = async (script: string, ended: (r: ExecResult) => boolean) => {
    for (const timeoutMs of [1_000, 5_000, 25_000]) {
      const r = await exec("bash", ["-c", script], { timeoutMs, graceMs: 300 });
      if (ended(r) || timeoutMs === 25_000) return r;
    }
    throw new Error("unreachable");
  };
  const [stubborn, orphan, quick] = await Promise.all([
    run("trap '' TERM; while :; do sleep 0.1; done", (r) => r.signal === "SIGKILL"),
    run("sleep 90 & exit 0", (r) => r.signal === undefined),
    run("echo done", (r) => r.signal === undefined),
  ]);
  assert.equal(stubborn.signal, "SIGKILL");
  assert.ok(orphan.code === 0 && orphan.signal === undefined && orphan.ms! < 60_000, "its own result, without waiting for the child");
  assert.deepEqual([quick.code, quick.stdout, quick.signal], [0, "done\n", undefined]);
});

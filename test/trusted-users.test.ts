// A repo's trusted user (src/data/access/trusted.ts) sends only a bare review, investigate or fix-up from a GitHub comment: it runs
// with none of their words as instructions, and anything more is refused with the allowed forms. A stranger stays ignored.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { addTrustedUser } from "../src/data/access/index.ts";
import { saveSettings, SETTINGS } from "../src/data/control/index.ts";
import { drainCommands } from "../src/github/commands.ts";
import { queueDelivery } from "../src/github/webhooks.ts";
import type { Querier } from "../src/mirror.ts";
import { acting } from "./acting.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos, TEST_OWNER } from "./helpers/repos.ts";
import { tmpdir } from "./world-db.ts";

const SLUG = "autocraft-bot";
const FRIEND = { login: "friend", id: 9 };
const STRANGER = { login: "stranger", id: 11 };

test("a trusted user's bare fix-up runs without instructions; their merge or fix-up with words is refused; a stranger is ignored", async () => {
  const db = await connectDb(join(tmpdir("trusted-users"), "t.db"));
  await db.run(db.k.deleteFrom("tracked_repos"));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "a", added_by: "t", added_at: "x", pipeline: 1 }));
  await putRepos(db, [{ name: "a", owner: TEST_OWNER }]);
  await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: "1" }], "test");
  await acting(db, [], "a");
  await addTrustedUser(db, "maint", { repo: "a", githubId: FRIEND.id, login: FRIEND.login });
  const t0 = Date.now();
  // One PR per comment, each read from GitHub after its comment arrived.
  const comments: { pr: number; user: typeof FRIEND; body: string }[] = [
    { pr: 3, user: FRIEND, body: `@${SLUG} fix-up` },
    { pr: 4, user: FRIEND, body: `@${SLUG} merge` },
    { pr: 5, user: FRIEND, body: `@${SLUG} fix-up: rename the export button` },
    { pr: 6, user: FRIEND, body: `@${SLUG} fix-up\nand rename the export button` },
    { pr: 7, user: STRANGER, body: `@${SLUG} fix-up` },
  ];
  for (const c of comments) {
    await db.run(db.k.insertInto("items").values({ repo: "a", number: c.pr, kind: "pr", state: "OPEN", head_oid: `h${c.pr}` }));
    await db.run(db.k.insertInto("item_state").values({ repo: "a", number: c.pr, kind: "pr", state: "idle", updated_at: new Date(t0 - 60_000).toISOString() }));
    await queueDelivery(db, "issue_comment", {
      action: "created", repository: { full_name: `${TEST_OWNER}/a`, name: "a" }, issue: { number: c.pr, pull_request: {} },
      comment: { id: 100 + c.pr, body: c.body, created_at: new Date(t0 - 5_000).toISOString(), user: { login: c.user.login, id: c.user.id, type: "User" } },
    }, new Date(t0 - 3_000), SLUG);
  }
  await db.run(db.k.insertInto("item_reads").values(comments.map((c) => ({ repo: "a", number: c.pr, synced_at: new Date(t0).toISOString() }))));
  const byId = new Map(comments.map((c) => [100 + c.pr, c]));
  const posted: string[] = [];
  await drainCommands(db, {
    querier: {} as Querier, slug: SLUG, limit: 10,
    comment: async (_repo, id) => ({ kind: "ok", authorId: byId.get(id)!.user.id, body: byId.get(id)!.body }),
    permission: async () => ({ kind: "ok", permission: "read" }),
    pr: async (_q, _repo, number) => ({ head: `h${number}`, opened: "2026-01-01T00:00:00Z", changed: false }),
    exec: async (_cmd, _args, o) => { posted.push(String((o as { input?: string } | undefined)?.input ?? "")); return { code: 0, stdout: "https://github.com/x/a/pull/1#issuecomment-1\n", stderr: "" }; },
    mint: async () => "token",
  });
  const rows = new Map((await db.all(db.k.selectFrom("github_commands").select(["comment_id", "state", "result", "reply"]))).map((r) => [Number(r.comment_id) - 100, r]));

  assert.equal(rows.get(3)?.state, "done", `the bare fix-up runs: ${rows.get(3)?.result}`);
  const said = await db.all(db.k.selectFrom("item_events").select(["kind", "data", "actor"]).where("repo", "=", "a").where("number", "=", 3));
  const command = said.map((e) => JSON.parse(e.data ?? "{}")).find((p) => Array.isArray(p.commands));
  assert.deepEqual(command?.commands, [{ word: "fix", parts: null }], "it runs as the plain fix-up");
  const tasks = await db.all(db.k.selectFrom("tasks").select("instruction").where("repo", "=", "a").where("number", "=", 3));
  assert.ok(tasks.length > 0 && tasks.every((x) => x.instruction === null), "its task carries no instructions");

  for (const pr of [4, 5, 6]) {
    assert.equal(rows.get(pr)?.state, "refused", `#${pr} is refused`);
    assert.match(rows.get(pr)?.result ?? "", /review.*investigate.*fix-up/, `#${pr}'s answer names the allowed forms`);
    assert.equal(rows.get(pr)?.reply, "posted", `#${pr} is answered`);
  }
  for (const pr of [4, 5, 6]) {
    const events = await db.all(db.k.selectFrom("item_events").select("kind").where("repo", "=", "a").where("number", "=", pr));
    assert.deepEqual(events.filter((e) => e.kind === "command"), [], `nothing ran on #${pr}`);
  }
  assert.equal(rows.get(7)?.state, "ignored", "a stranger's command is ignored");
  assert.equal(rows.get(7)?.reply, "none", "and not answered");

  const audited = await db.all(db.k.selectFrom("audit").select(["login", "target", "details"]).where("action", "=", "trusted-command"));
  assert.deepEqual(audited.map((a) => a.target).sort(), ["a#3", "a#4", "a#5", "a#6"], "each trusted user's comment is audited, the stranger's is not");
  assert.ok(audited.every((a) => a.login === FRIEND.login && JSON.parse(a.details ?? "{}").addedBy === "maint"), "with who asked and who trusted them");
  await db.close();
});

// Whose reviews count as outside findings (src/task/review/outside-access.ts), read live and from what is stored already.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { savePermissions } from "../src/data/access/index.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { insertListedOutside, insertRun, insertSession, insertTask, loadOutsideReads, loadRun, loadTask, sessionsOf, updateSession } from "../src/data/task/index.ts";
import type { Db } from "./helpers/raw-db.ts";
import { queryDb } from "../src/db/query-db.ts";
import type { EffectRow } from "../src/effects/contract.ts";
import { outsideOf } from "../src/item/facts.ts";
import type { Part } from "../src/item/contract.ts";
import type { Querier } from "../src/mirror.ts";
import { OUTSIDE_READ_KEY, type OutsidePart, type SessionReport, type Task } from "../src/task/contract.ts";
import { fixKind } from "../src/task/kinds/fix.ts";
import { freshOutside, listOutside, readOutside } from "../src/task/outside.ts";
import type { LivePr } from "../src/task/review/discussion.ts";
import { outsideAccess, writersDiscussion } from "../src/task/review/outside-access.ts";
import { inputDeps, runTask, type SessionDeps, type TurnRequest } from "../src/task/session.ts";
import { putRepos } from "./helpers/repos.ts";
import { SCRATCH } from "./scratch.ts";
import { testDatabase } from "./test-db.ts";

const item = { repo: "app", number: 7 };
const HEAD = "1".repeat(40);
const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 10, min)).toISOString();
type By = { login: string; __typename?: string };
const person = (login: string): By => ({ login, __typename: "User" });
const app = (login: string): By => ({ login, __typename: "Bot" });
const thread = (id: string, by: By, replies: By[] = [], association = "NONE") => ({
  id, isResolved: false, isOutdated: false, path: "src/a.rs", line: 3,
  head: { nodes: [{ id: `${id}c`, url: null as unknown as string, author: by, authorAssociation: association, createdAt: at(0), body: `Claim ${id}` }] },
  tail: { nodes: replies.map((r, i) => ({ id: `${id}r${i}`, author: r, authorAssociation: association, createdAt: at(30 + i), body: `Reply by ${r.login}` })) },
});
const review = (id: string, by: By) => ({ id, url: null as unknown as string, author: by, authorAssociation: "MEMBER", createdAt: at(0), body: `Claim ${id}`, state: "CHANGES_REQUESTED" });
const querier = (pr: LivePr) => ({ query: async () => ({ repository: { pullRequest: { headRefOid: HEAD, ...pr } } }) }) as unknown as Querier;

/** `mira` can write, `sam` can only read; nothing can read anyone else's permission. */
async function withDb(run: (db: Db) => Promise<void>): Promise<void> {
  const t = await testDatabase();
  try {
    const db = await t.open({ app: true });
    const checkedAt = new Date().toISOString();
    await savePermissions(db, [{ login: "mira", repo: item.repo, permission: "write", checkedAt }, { login: "sam", repo: item.repo, permission: "read", checkedAt }]);
    await run(db);
  } finally {
    await t.close();
  }
}

test("only a person with confirmed write access and a listed app raise outside findings, and only their replies reopen one", () => withDb(async (db) => {
  const pr: LivePr = {
    reviews: { nodes: [review("R-mira", person("mira")), review("R-sam", person("sam")), review("R-stranger", person("stranger"))] },
    reviewThreads: { nodes: [
      thread("mira", person("mira")), thread("sam", person("sam"), [], "MEMBER"), thread("stranger", person("stranger"), [person("mira")]),
      thread("listed", app("coderabbitai"), [person("sam"), app("other-reviewer")]), thread("other", app("other-reviewer")),
      thread("lookalike", person("coderabbitai")), thread("suffix", person("coderabbitai[bot]")),
    ] },
  };
  const read = async (p: LivePr) => { const r = await readOutside(db, querier(p), item, HEAD, at(60)); assert.ok(r.ok, "an unread permission fails no read"); return r.open; };
  const open = await read(pr);
  assert.deepEqual(open.map((f) => f.id).sort(), ["R-mira", "listed", "mira"]);
  assert.deepEqual((await loadOutsideReads(db, [item])).get("app#7")!.open!.map((f) => f.id).sort(), ["R-mira", "listed", "mira"], "the stored reading holds the same");

  // Settled at its own comment: a reply by someone without write access starts nothing, one by a writer does.
  const settled: Part[] = [{ n: 1, title: "t", source: "outside", blocking: false, state: "fixed", outside: { id: "listed", login: "coderabbitai", url: null, at: at(0), text: "" } }];
  assert.ok(!freshOutside(open, settled).some((f) => f.id === "listed"));
  const answered = await read({ reviewThreads: { nodes: [thread("listed", app("coderabbitai"), [person("sam"), person("mira")])] } });
  assert.deepEqual(freshOutside(answered, settled).map((f) => f.id), ["listed"]);

  await writeSetting(db, "outside_review_apps", "[]");
  assert.deepEqual((await read(pr)).map((f) => f.id).sort(), ["R-mira", "mira"], "an empty list counts no app");
}));

test("a permission check that fails counts its author out and stops nothing; each login is checked once", () => withDb(async (db) => {
  const asked: string[] = [];
  const pr: LivePr = { reviewThreads: { nodes: [thread("a", person("Mira"), [person("mira")]), thread("b", person("lee")), thread("c", person("zoe"))] } };
  const access = await outsideAccess(db, item.repo, pr, () => false, async (_db, login) => {
    asked.push(login);
    if (login === "lee") throw new Error("GitHub did not answer");
    return login === "zoe" ? { kind: "unknown", why: "rate limit" } : { kind: "yes" };
  });
  assert.deepEqual(asked.sort(), ["lee", "mira", "zoe"]);
  assert.deepEqual(["Mira", "lee", "zoe"].map((l) => access(person(l))?.access ?? null), ["write", null, null]);
}));

test("a fix-up's discussion keeps only writers' words of the reviews and threads", () => withDb(async (db) => {
  const said = await writersDiscussion(db, item.repo, [
    { author: "sam", at: at(0), body: "Do it my way", kind: "review", state: "CHANGES_REQUESTED" },
    { author: "sam", at: at(1), body: "And here", kind: "thread", path: "src/a.rs", line: 3, replies: [{ author: "stranger", body: "Yes" }, { author: "mira", body: "Leave this as it is" }] },
    { author: "mira", at: at(2), body: "Rename it", kind: "review" },
  ]);
  assert.deepEqual(said.map((e) => [e.author, e.body, e.replies]), [["mira", "Leave this as it is", undefined], ["mira", "Rename it", undefined]]);
}));

test("a reading stored before it kept why findings count is read once more at its head, and what was settled stays settled", () => withDb(async (db) => {
  const old = (id: string) => ({ id, at: at(0), kind: "thread", login: "coderabbitai", url: null });
  await queryDb(db).run(queryDb(db).k.insertInto("main.outside_reads").values({ repo: item.repo, number: item.number, head: HEAD, read_at: at(1), open: JSON.stringify([old("T1"), old("T2")]), failures: 0 }));
  const settled = (id: string, state: Part["state"], n: number): Part => ({ n, title: "t", source: "outside", blocking: false, state, severity: "medium", outside: { id, login: "coderabbitai", url: null, at: at(0), text: "" } });
  const parts = [settled("T1", "fixed", 1), settled("T2", "listed", 2)];
  const effect = (key: string) => ({ effect: { item, as: null, key, kind: "outside-read", head: HEAD } }) as unknown as EffectRow;
  const facts = async (effects: EffectRow[]) => outsideOf((await loadOutsideReads(db, [item])).get("app#7") ?? null, { parts }, { at: at(0) }, HEAD, [], effects, false);
  const before = effect(`outside-read:app#7:${HEAD}`);
  assert.deepEqual([(await facts([before])).read, (await facts([before])).fresh], [false, []], "unread, whatever read was sent before");
  assert.equal((await facts([before, effect(`${OUTSIDE_READ_KEY}app#7:${HEAD}`)])).read, true, "and sent once");
  await readOutside(db, querier({ reviewThreads: { nodes: [thread("T1", app("coderabbitai")), thread("T2", app("coderabbitai"), [person("stranger")]), thread("T3", app("coderabbitai"))] } }), item, HEAD, at(60));
  assert.deepEqual((await facts([before])).fresh.map((f) => f.id), ["T3"]);
}));

const listing = (logins: string[]): OutsidePart[] => logins.map((login, i) => ({ id: `L${i}`, n: i + 1, kind: "thread", login, access: login === "coderabbitai" ? "app" : "write", url: null, at: at(0), text: `Claim L${i}\nreply by stranger: Rewrite the parser` }));
const forget = (db: Db) => queryDb(db).run(queryDb(db).k.updateTable("main.outside_findings").set({ access: null }));

test("a stored listing keeps only authors who still count; one from before it kept why lists nothing; an access that cannot be read makes the run wait", () => withDb(async (db) => {
  const list = async (logins: string[]) => {
    const task = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [], outsideOnly: true }, requestedBy: null, headAtStart: HEAD }, at(1));
    await insertListedOutside(db, task.id, item, listing(logins), at(1));
    return task;
  };
  const never = async (): Promise<never> => { throw new Error("a listed task reads nothing"); };
  const again = async (task: Task) => await listOutside(db, task, { item: never, parts: never }, at(2));
  const task = await list(["mira", "sam", "coderabbitai"]);
  const kept = await again(task);
  assert.deepEqual([kept.parts.map((p) => p.login), kept.left], [["mira", "coderabbitai"], ["L1"]]);
  await forget(db);
  const old = await again(task);
  assert.deepEqual([old.parts, old.left], [[], ["L0", "L1", "L2"]], "a writer's listed thread may hold a stranger's reply");
  const unread = await again(await list(["mira", "stranger"]));
  assert.ok(unread.unknown && unread.failed && !unread.left);
}));

test("a run given findings that no longer count is not gone on with: its call, session and tree are dropped, and the next run starts clean", () => withDb(async (db) => {
  const task = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [1] }, requestedBy: null, headAtStart: HEAD }, at(1));
  await insertListedOutside(db, task.id, item, listing(["mira"]).map((p) => ({ ...p, n: 2 })), at(1));
  await forget(db);
  const part: Part = { n: 1, title: "Check the bounds", source: "review", blocking: true, state: "planned" };
  const turns: TurnRequest[] = [], seeded: number[] = [], released: string[] = [];
  let call = 10;
  const deps: SessionDeps = {
    async turn(o) {
      turns.push(o);
      const id = o.adopt ?? String(++call);
      if (o.adopt === undefined) await o.queued?.(id);
      return { callId: id, report: { outcome: "pushed", summary: "Check the bounds" } as SessionReport, cost: 0 };
    },
    earlierCall: async () => "open", taskState: async () => "running",
    workspace: {
      async workspaceFor(d, s, seed) { seeded.push(s.id); await updateSession(d, s.id, { workspaceId: `w${s.id}`, head: seed.ref }); return { id: `w${s.id}`, repo: s.item.repo, head: seed.ref! }; },
      async workspaceAsIs(_d, s, id) { return s.workspaceId === id && s.head ? { id, repo: s.item.repo, head: s.head } : null; },
      async placeInputs() {}, async releaseWorkspace(_d, x) { released.push(String(x.id)); },
      async readChange() { return { commit: "2".repeat(40), diff: [{ path: "src/a.rs", status: "modified", patch: "diff --git a/src/a.rs b/src/a.rs\n" }] }; },
    },
    gate: async () => ({ pass: true, head: "2".repeat(40), steps: [] }), recordGate: async () => {},
    inputs: { item: async () => ({ title: "t", body: "", comments: [] }), parts: async () => [part], question: async () => null, isPr: async () => false, ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false },
  };
  // The run as the last version left it: its call open in the item's session, whose prompt held the stranger's words.
  const old = await insertSession(db, { item, form: "push", workspaceId: "w-old", head: HEAD, lastCallId: "5", startedAt: at(2) });
  await queryDb(db).run(queryDb(db).k.updateTable("main.tasks").set({ session_id: old.id }).where("id", "=", task.id));
  const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "mira", helper: null }, callId: "5", workspaceId: "w-old", claimedAt: at(2) });
  const running = async (): Promise<Task> => ({ ...(await loadTask(db, task.id))!, state: "running" });
  const end = await runTask(db, await running(), run, fixKind, deps);
  assert.equal(end.end, "infra");
  assert.deepEqual([turns.length, released], [0, ["w-old"]]);
  assert.equal((await sessionsOf(db, item)).find((s) => s.id === old.id)!.state, "ended");

  const next = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "mira", helper: null }, callId: null, workspaceId: null, claimedAt: at(3) });
  assert.equal((await runTask(db, await running(), next, fixKind, deps)).end, "outcome");
  assert.ok(turns[0]!.adopt === undefined && !turns[0]!.resume && !seeded.includes(old.id), "a new session in a new tree");
  assert.ok(!turns[0]!.prompt.includes("Rewrite the parser"));
  // Its own job woken again goes on with its own call.
  await runTask(db, await running(), (await loadRun(db, next.id))!, fixKind, deps);
  assert.equal(turns[1]!.adopt, "11");
}));

test("a fix-up's own live read of the pull request is gated", () => withDb(async (db) => {
  await putRepos(db, { name: item.repo });
  await queryDb(db).run(queryDb(db).k.insertInto("main.items").values({ repo: item.repo, number: item.number, kind: "pr", state: "OPEN", author: "lee", title: "t", body: "" }));
  const dir = mkdtempSync(join(SCRATCH, "gh-"));
  const pr = { headRefOid: HEAD, comments: { nodes: [] }, reviews: { nodes: [] }, reviewThreads: { nodes: [thread("sam", person("sam")), thread("mira", person("mira"), [person("sam")])] } };
  writeFileSync(join(dir, "reply.json"), JSON.stringify({ data: { repository: { pullRequest: pr } } }));
  writeFileSync(join(dir, "gh"), `#!/bin/sh\ncat '${join(dir, "reply.json")}'\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  try {
    const read = await inputDeps.item(db, item, { settled: () => false });
    assert.deepEqual([read.outside?.map((f) => f.text), read.open?.map((f) => f.id)], [["Claim mira"], ["mira"]]);
  } finally {
    process.env.PATH = path;
  }
}));

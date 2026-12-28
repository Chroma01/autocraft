// A task that ends other than by its own run gives back what it holds at once: its model calls are withdrawn (a leased one and
// one still queued, and a pushing task's push check), a read-only task's session ends with its workspace, and the gate's build
// task ends, which ends the gate's wait. Another task's call on the same item stays. The item stopping ends its pushing session;
// the session sweep ends sessions nothing will use again and keeps one an open item's running task may still bind. A read-only
// task leaves a workspace slot free for pushing tasks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos, trackRepo } from "./helpers/repos.ts";
import { queueWorkspaceCall } from "../src/build/workspace-call.ts";
import { createTask } from "../src/build/tasks.ts";
import { getWorkspace } from "../src/build/workspaces.ts";
import { loadTasks } from "../src/data/build/index.ts";
import { openRun } from "../src/data/inference/index.ts";
import { ensureItemRow } from "../src/data/item/index.ts";
import { bindTaskSession, endSessionRow, insertRun, insertSession, insertTask, liveSession, moveTask, sessionsOf, updateSession } from "../src/data/task/index.ts";
import { podsOf } from "../src/item/facts.ts";
import type { EnvRecord } from "../src/data/build/index.ts";
import { awaitBuildTask, LINT_STEP } from "../src/task/build-check.ts";
import { PUSH_CHECK_ID } from "../src/task/push-check.ts";
import { endSession, sweepSessions } from "../src/task/session.ts";
import type { WorkspaceDeps } from "../src/task/workspace.ts";
import { endItemSessions, endSessionWork, stopTasks, stopWork } from "../src/task/stop.ts";

const HEAD = "a".repeat(40);
const item = { repo: "open-app", number: 7 };

async function setup() {
  const db = await connectDb(":memory:");
  const now = new Date().toISOString();
  await putRepos(db, { name: "open-app", visibility: "public" });
  await trackRepo(db, "open-app");
  await db.run(db.k.insertInto("items").values({ repo: "open-app", number: 7, kind: "pr", state: "OPEN", title: "t", body: "b", author: "alice", created_at: now, updated_at: now }));
  const workspace = async (): Promise<number> => Number((await db.get(db.k.insertInto("workspaces")
    .values({ repo: "open-app", base_sha: HEAD, env_id: "pods", state: "ready", state_at: now, created_at: now, updated_at: now }).returning("id")))!.id);
  const call = async (ws: number, promptId = "workspace.try", on = item): Promise<number> => await queueWorkspaceCall(db, {
    workspaceId: ws, promptId, promptVersion: "1", model: "opus", tier: "top", effort: "medium", stdin: "x", timeoutSeconds: 600, maxTurns: 50, items: [on],
  });
  const state = async (id: number): Promise<string> => (await db.get(db.k.selectFrom("remote_calls").select("state").where("id", "=", id)))!.state;
  /** A running task with its session, a workspace and the call bound to it; `leased` as a Task Runner holds it. */
  const running = async (o: { pushes: boolean; kind: "fix" | "review" | "do"; leased?: boolean; on?: typeof item }) => {
    const on = o.on ?? item;
    const task = await insertTask(db, { item: on, kind: o.kind, scope: o.kind === "review" ? "final" : o.kind === "do" ? "read-only" : null, pushes: o.pushes, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, now);
    assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: now }));
    const ws = await workspace();
    const session = await insertSession(db, { item: on, form: o.pushes ? "push" : "read-only", workspaceId: String(ws), head: HEAD, lastCallId: null, startedAt: now });
    await bindTaskSession(db, task.id, session.id);
    await insertRun(db, { taskId: task.id, try: 1, runner: { login: "bob", helper: null }, callId: null, workspaceId: String(ws), claimedAt: now });
    const c = await call(ws, undefined, on);
    if (o.leased) await db.run(db.k.updateTable("remote_calls").set({ state: "leased" }).where("id", "=", c));
    return { task, ws, session, call: c };
  };
  return { db, now, workspace, call, state, running };
}

test("a cancelled task's calls, read-only session and gate build task end at once; another task's call stays", async () => {
  const { db, now, workspace, call, state, running } = await setup();
  const fix = await running({ pushes: true, kind: "fix", leased: true });
  const review = await running({ pushes: false, kind: "review" });
  const chat = await running({ pushes: false, kind: "do" });
  const check = await call(await workspace(), PUSH_CHECK_ID);
  const lint = await createTask(db, { step: LINT_STEP, repo: item.repo, number: item.number, headSha: HEAD, baseSha: HEAD, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: [{ name: "t", cmd: ["true"], network: "none", timeoutSec: 60 }] });
  const gateWait = awaitBuildTask(db, lint);

  for (const t of [fix.task, review.task]) assert.ok(await moveTask(db, t.id, ["running"], { state: "cancelled", at: now }));
  await db.write(async () => await stopTasks(db, [fix.task.id, review.task.id], now));

  assert.equal(await state(fix.call), "failed", "the leased turn is withdrawn, so its Task Runner stops it");
  assert.equal(await state(review.call), "failed", "the queued turn is withdrawn");
  assert.equal(await state(check), "failed", "the pushing task's push check is withdrawn");
  assert.notEqual(await state(chat.call), "failed", "a task that was not cancelled keeps its call");
  const sessions = new Map((await sessionsOf(db, item)).map((s) => [s.id, s.state]));
  assert.equal(sessions.get(review.session.id), "ended", "the read-only session ends with its task");
  assert.equal((await getWorkspace(db, review.ws))!.state, "ended", "and its workspace with it");
  assert.equal(sessions.get(fix.session.id), "live", "the pushing session stays for the item's next task");
  assert.equal((await loadTasks(db, [lint])).get(lint)!.state, "cancelled", "the gate's build task is cancelled");
  await Promise.race([gateWait, new Promise((_, no) => setTimeout(() => no(new Error("the gate's wait did not end")), 2000))]);

  // The item stops (held): its sessions that no live task runs in end; the chat's, which still runs, stays.
  assert.equal(await db.write(async () => await endItemSessions(db, item, now, "held")), 1);
  assert.equal((await getWorkspace(db, fix.ws))!.state, "ended");
  assert.equal(new Map((await sessionsOf(db, item)).map((s) => [s.id, s.state])).get(chat.session.id), "live");
  await db.close();
});

test("the work of several items ends in one call, each with its own reason; a session a live task runs in stays", async () => {
  const { db, now, state, running } = await setup();
  const other = { repo: "open-app", number: 8 };
  const fix = await running({ pushes: true, kind: "fix", leased: true });
  const review = await running({ pushes: false, kind: "review", on: other });
  const chat = await running({ pushes: false, kind: "do", on: other });
  // The fix's turn has a run, as a leased call does.
  const run = await openRun(db, { jobId: null, step: "task", stage: 1, promptId: "workspace.try", promptVersion: "1", provider: "claude", model: "opus", items: [], prompt: new Uint8Array() });
  await db.run(db.k.updateTable("remote_calls").set({ run_id: run }).where("id", "=", fix.call));
  const lint = await createTask(db, { step: LINT_STEP, repo: item.repo, number: item.number, headSha: HEAD, baseSha: HEAD, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: [{ name: "t", cmd: ["true"], network: "none", timeoutSec: 60 }] });

  const freed: string[] = [];
  await db.write(async () => {
    for (const t of [fix.task, review.task]) assert.ok(await moveTask(db, t.id, ["running"], { state: "cancelled", at: now }));
    const ended = await stopWork(db, {
      tasks: [{ ids: [fix.task.id], at: now }, { ids: [review.task.id], at: now }],
      items: [{ item, at: now, why: "open-app#7 is closed" }, { item: other, at: now, why: "open-app#8 is parked" }],
    }, (e) => void freed.push(e.kind));
    assert.equal(ended, 1, "of the two items' own sessions, the fix's");
  }, { pipeline: true });

  const errors = new Map((await db.all(db.k.selectFrom("remote_calls").select(["id", "error"]))).map((r) => [Number(r.id), r.error]));
  assert.equal(errors.get(fix.call), `withdrawn: task ${fix.task.id} (fix) was cancelled`);
  assert.equal(errors.get(review.call), `withdrawn: task ${review.task.id} (review) was cancelled`);
  assert.notEqual(await state(chat.call), "failed");
  const ended = await db.get(db.k.selectFrom("agent_runs").select(["state", "summary"]).where("id", "=", run));
  assert.deepEqual([ended!.state, ended!.summary], ["failed", "withdrawn"], "the withdrawn turn's run ends with it");
  const sessions = new Map([...await sessionsOf(db, item), ...await sessionsOf(db, other)].map((s) => [s.id, s.state]));
  assert.deepEqual([fix, review, chat].map((t) => sessions.get(t.session.id)), ["ended", "ended", "live"]);
  assert.deepEqual(await Promise.all([fix, review, chat].map(async (t) => (await getWorkspace(db, t.ws))!.state)), ["ended", "ended", "ready"]);
  assert.deepEqual(freed, ["capacity-freed"], "the freed slots are told once");
  const build = (await loadTasks(db, [lint])).get(lint)!;
  assert.deepEqual([build.state, build.summary], ["cancelled", "Cancelled: the AutoCraft task it checked ended."]);
  const audit = await db.all(db.k.selectFrom("audit").select(["login", "details"]).where("action", "=", "task-cancel").where("target", "=", `task:${lint}`));
  assert.deepEqual(audit.map((a) => [a.login, JSON.parse(a.details!)]), [["AutoCraft", { repo: "open-app", was: "queued" }]]);
  await db.close();
});

test("the session sweep ends sessions nothing uses again and keeps those a running task of an open item may bind", async () => {
  const { db, now, workspace } = await setup();
  await ensureItemRow(db, item, "pr", now);
  const left = await insertSession(db, { item, form: "read-only", workspaceId: String(await workspace()), head: HEAD, lastCallId: null, startedAt: now });
  assert.equal(await sweepSessions(db, now), 1, "a read-only session whose task is gone ends");
  assert.equal((await sessionsOf(db, item)).find((s) => s.id === left.id)!.state, "ended");

  const task = await insertTask(db, { item, kind: "review", scope: "final", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, now);
  assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: now }));
  const making = await insertSession(db, { item, form: "read-only", workspaceId: null, head: null, lastCallId: null, startedAt: now });
  assert.equal(await sweepSessions(db, now), 0, "a running task may be between making its session and binding it");

  const closed = { repo: "open-app", number: 8 };
  await ensureItemRow(db, closed, "pr", now);
  await db.run(db.k.updateTable("item_state").set({ state: "closed" }).where("number", "=", 8));
  await insertSession(db, { item: closed, form: "push", workspaceId: null, head: null, lastCallId: null, startedAt: now });
  assert.equal(await sweepSessions(db, now), 1, "a closed item's pushing session ends");
  assert.equal((await sessionsOf(db, item)).find((s) => s.id === making.id)!.state, "live");
  await db.close();
});

/** `n` closed items (numbers from 8), each with a live session in a workspace a queued call is bound to. */
async function closedSessions(n: number) {
  const t = await setup();
  const made = [];
  for (let number = 8; number < 8 + n; number++) {
    const of = { repo: "open-app", number };
    await ensureItemRow(t.db, of, "pr", t.now);
    await t.db.run(t.db.k.updateTable("item_state").set({ state: "closed" }).where("number", "=", number));
    const ws = await t.workspace();
    const session = await insertSession(t.db, { item: of, form: "push", workspaceId: String(ws), head: HEAD, lastCallId: null, startedAt: t.now });
    made.push({ item: of, ws, session, call: await t.call(ws) });
  }
  const sessionState = async (s: { item: typeof item; session: { id: number } }) => (await sessionsOf(t.db, s.item)).find((x) => x.id === s.session.id)!.state;
  return { ...t, made, sessionState };
}

test("the sweep's write checks each session again: one a task took meanwhile stays, one moved to a new workspace ends with it", async () => {
  const { db, now, workspace, call, state, made, sessionState } = await closedSessions(3);
  const [taken, moved, plain] = made;
  let second = 0, bound = 0;
  // Runs between the sweep's read and its write.
  const write = db.write.bind(db);
  db.write = async (fn, o) => {
    db.write = write;
    const task = await insertTask(db, { item: taken!.item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, now);
    await bindTaskSession(db, task.id, taken!.session.id);
    second = await workspace();
    assert.ok(await updateSession(db, moved!.session.id, { workspaceId: String(second) }));
    bound = await call(second);
    return await write(fn, o);
  };

  assert.equal(await sweepSessions(db, now), 2);
  assert.equal(await sessionState(taken!), "live");
  assert.equal((await getWorkspace(db, taken!.ws))!.state, "ready");
  assert.equal(await state(taken!.call), "queued", "the call of the session that stays goes on");
  for (const s of [moved!, plain!]) {
    assert.equal(await sessionState(s), "ended");
    assert.equal((await getWorkspace(db, s.ws))!.state, "ended");
    assert.equal(await state(s.call), "failed");
  }
  assert.equal((await getWorkspace(db, second))!.state, "ended", "the new workspace ends too");
  assert.equal(await state(bound), "failed", "with its call");
  assert.equal((await db.get(db.k.selectFrom("remote_calls").select("error").where("id", "=", plain!.call)))!.error, "withdrawn: open-app#10 is closed");
  await db.close();
});

test("an item whose sessions cannot end leaves the other items' ended", async () => {
  const { db, now, state, made, sessionState } = await closedSessions(3);
  const [good, bad, last] = made;
  // Item 9 has an ended session already, and this index refuses it a second one.
  assert.ok(await endSessionRow(db, (await insertSession(db, { item: bad!.item, form: "read-only", workspaceId: null, head: null, lastCallId: null, startedAt: now })).id, now));
  await db.script("CREATE UNIQUE INDEX one_ended ON item_sessions(repo, number) WHERE state = 'ended' AND number = 9");

  assert.equal(await sweepSessions(db, now), 2);
  assert.deepEqual([await sessionState(good!), await sessionState(bad!), await sessionState(last!)], ["ended", "live", "ended"]);
  assert.equal(await state(bad!.call), "queued", "what failed left nothing half done");
  await db.close();
});

test("a session whose calls cannot be withdrawn keeps its workspace, in a write that is not pipelined too", async () => {
  const { db, now, workspace, call, state, made, sessionState } = await closedSessions(1);
  const s = made[0]!;
  await db.run(db.k.updateTable("remote_calls").set({ state: "failed" }).where("id", "=", await call(await workspace())));
  // One call of this prompt has failed already, and this index refuses a second.
  await db.script("CREATE UNIQUE INDEX one_failed ON remote_calls(prompt_id) WHERE state = 'failed'");

  await assert.rejects(db.write(async () => await endSessionWork(db, s.session, now, "withdrawn: the item stopped")));
  // Time for a statement the write left behind to reach the database.
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual([await sessionState(s), (await getWorkspace(db, s.ws))!.state, await state(s.call)], ["live", "ready", "queued"]);
  await db.close();
});

test("ending a session read before its workspace request committed ends the new workspace and its call too", async () => {
  const { db, now, workspace, call, state } = await setup();
  const first = await workspace();
  const stale = await insertSession(db, { item, form: "read-only", workspaceId: String(first), head: HEAD, lastCallId: null, startedAt: now });
  // The session's workspace request commits after the read: a new workspace, with a call bound to it.
  const second = await workspace();
  assert.ok(await updateSession(db, stale.id, { workspaceId: String(second) }));
  const bound = await call(second);

  assert.ok(await db.write(async () => await endSessionWork(db, stale, now, "withdrawn: the item stopped")));
  assert.equal((await sessionsOf(db, item)).find((s) => s.id === stale.id)!.state, "ended");
  assert.equal((await getWorkspace(db, first))!.state, "ended", "the workspace read ends");
  assert.equal((await getWorkspace(db, second))!.state, "ended", "the workspace the ended row held ends too");
  assert.equal(await state(bound), "failed", "the call bound to it is withdrawn");
  await db.close();
});

test("ending a pushing session read before its workspace request committed releases both workspaces", async () => {
  const { db, now, workspace } = await setup();
  const first = await workspace();
  const { id } = await insertSession(db, { item, form: "push", workspaceId: String(first), head: HEAD, lastCallId: null, startedAt: now });
  const read = (await liveSession(db, item, "push"))!;
  // The session's workspace request commits after the read.
  const second = await workspace();
  assert.ok(await updateSession(db, id, { workspaceId: String(second) }));
  const released: string[] = [];
  const fake: WorkspaceDeps = {
    async workspaceFor() { throw new Error("no workspace is asked for"); },
    async placeInputs() {},
    async readChange() { return null; },
    async releaseWorkspace(_db, ws) { released.push(ws.id); },
  };

  await endSession(db, read, now, fake);
  assert.equal((await sessionsOf(db, item)).find((s) => s.id === id)!.state, "ended");
  assert.deepEqual(released.sort(), [String(first), String(second)].sort(), "the workspace read and the one the ended row holds are both released");
  await db.close();
});

test("a read-only task takes a workspace only while a slot stays free for pushing tasks", () => {
  const env = (slots: number): EnvRecord => ({ id: "pods", label: "Pods", kind: "kubernetes", enabled: true, confidential: false, settings: { workspaceSlots: slots } } as unknown as EnvRecord);
  const two = podsOf([env(2)], { active: 1 });
  assert.ok(two.workspace && !two.readOnly, "the last free slot is kept for a pushing task");
  assert.ok(podsOf([env(2)], { active: 0 }).readOnly, "with two free, a review takes one");
  assert.ok(podsOf([env(1)], { active: 0 }).readOnly, "one slot in all: a review is not kept out for ever");
});

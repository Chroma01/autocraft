// Other reviewers' findings on a PR that rides in a merge car (src/item/next.ts judgesOnly), over the real item core, train and guard and
// a fake GitHub: the PR keeps its car while AutoCraft judges them, nothing lands meanwhile, and a finding to fix takes it out.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Command } from "../src/commands/contract.ts";
import { effectsOf, loadItemRow, waitsDue } from "../src/data/item/index.ts";
import { bindTaskSession, endRun, insertRun, insertSession, insertTask, moveTask, saveOutsideRead, tasksOf } from "../src/data/task/index.ts";
import { guardLand, guardTaskPush, type Live } from "../src/github/guard.ts";
import { AUTO_RULE, JUDGING_HOLD_MS } from "../src/item/contract.ts";
import { forgetFactsCaches, installFactsDeps } from "../src/item/facts.ts";
import { recheckItem, reduceItem } from "../src/item/reduce.ts";
import { forgetTold } from "../src/merge/train/pass.ts";
import type { OutsideOutcome, RunEnd, Task, TaskResult } from "../src/task/contract.ts";
import { asJob } from "./budgets/budget.ts";
import { carWorld, headOf, onePass, PASS_AT, TIP } from "./helpers/train-world.ts";
import { T0, type World } from "./world-db.ts";

afterEach(() => { installFactsDeps({}); forgetFactsCaches(); forgetTold(); });

const PR = { repo: "app", number: 1 };
const HEAD = headOf(1);
const at = (min: number): string => new Date(PASS_AT.getTime() + min * 60_000).toISOString();
const row = async (w: World) => (await loadItemRow(w.db, PR))!;
/** GitHub's thread of the bot's finding, and the finding as a reading stores it. */
const THREAD = { id: "T1", isResolved: false, isOutdated: false, path: "src/a.rs", line: 3, head: { nodes: [{ id: "C1", url: null, author: { login: "coderabbitai", __typename: "Bot" }, createdAt: T0, body: "The width overflows here." }] }, tail: { nodes: [] } };
const FINDING = { id: "T1", kind: "thread" as const, login: "coderabbitai", access: "app" as const, url: null, at: T0, file: "src/a.rs", line: 3 };

/** PRs 1 and 2 in a car whose CI runs. The automatic rule approved PR 1; its fix-ups for the bot's open finding are used up, so the finding is left. */
async function ruleCar(): Promise<World> {
  const w = await carWorld(2);
  forgetFactsCaches();
  installFactsDeps({ sensitive: async () => [], readHead: async () => ({ kind: "skip", why: "not read in this test" }) });
  await w.db.prepare("UPDATE item_state SET approved_by = ?, approved_via = 'auto', started_by = ?, started_at = ? WHERE number = 1").run(AUTO_RULE, AUTO_RULE, T0);
  await w.db.prepare("UPDATE tracked_repos SET fix_on = 1, merge_on = 1 WHERE name = 'app'").run();
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('pipeline_enabled', '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run();
  const result = JSON.stringify({ change: { publicApi: false, defaultChange: false, feature: false } });
  await w.db.prepare("UPDATE tasks SET result = ? WHERE number = 1").run(result);
  await w.db.prepare(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, result, created_at, ended_at)
    VALUES ('app', 1, 'review', 'pre-merge', 0, '{}', ?, 'done', 'replied', ?, ?, ?)`).run(HEAD, result, T0, T0);
  const session = await insertSession(w.db, { item: PR, form: "push", workspaceId: null, head: null, lastCallId: null, startedAt: T0 });
  for (let i = 0; i < 2; i++) {
    const task = await insertTask(w.db, { item: PR, kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [], outsideOnly: true }, requestedBy: null, headAtStart: HEAD }, T0);
    await moveTask(w.db, task.id, ["queued"], { state: "done", at: T0, outcome: "nothing-to-do", sessionId: session.id });
  }
  await w.db.prepare("UPDATE item_sessions SET state = 'ended', ended_at = ?").run(T0);
  await saveOutsideRead(w.db, PR, HEAD, [FINDING], at(0));
  await recheckItem(w.db, PR, at(0), "recheck");
  assert.equal((await row(w)).mergeQueued?.head, HEAD, "it rides with the finding left");
  return w;
}

const say = (w: World, min: number, ...commands: Command[]) =>
  reduceItem(w.db, { item: PR, at: at(min), key: `comment:${min}`, kind: "command", by: { login: "maint", at: at(min), via: "github" }, commands, text: "merge" });
const live = async (w: World) => (await tasksOf(w.db, PR)).filter((t) => t.state === "queued" || t.state === "running");

/** A Task Runner takes the PR's live task. */
async function claim(w: World, min: number): Promise<{ task: Task; ends: (end: RunEnd, min: number) => Promise<void> }> {
  const task = (await live(w))[0]!;
  const session = await insertSession(w.db, { item: PR, form: task.pushes ? "push" : "read-only", workspaceId: null, head: null, lastCallId: null, startedAt: at(min) });
  await bindTaskSession(w.db, task.id, session.id);
  await moveTask(w.db, task.id, ["queued"], { state: "running", at: at(min) });
  const run = await insertRun(w.db, { taskId: task.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: at(min) });
  await reduceItem(w.db, { item: PR, at: at(min), kind: "run-claimed", taskId: task.id, runId: run.id, runner: "maint" });
  return { task, ends: async (end, m) => {
    await endRun(w.db, run.id, end, { at: at(m) });
    await w.db.prepare("UPDATE item_sessions SET state = 'ended', ended_at = ? WHERE state = 'live'").run(at(m));
    await reduceItem(w.db, { item: PR, at: at(m), kind: "run-ended", taskId: task.id, runId: run.id });
  } };
}

const left = async (w: World) => (await effectsOf(w.db, PR)).filter((e) => e.effect.kind === "leave-merge").length;
/** One merge pass whose car's CI is green; whether its tip landed, and the PRs that left the car. */
async function pass(w: World): Promise<{ landed: boolean; gone: number[] }> {
  const gone: number[] = [];
  const { calls } = await asJob(w.db, () => onePass(w.db, { green: true, threads: new Map([[1, [THREAD]]]), apply: async (e) => { if (e.kind === "left-car") gone.push(e.item.number); } }));
  return { landed: calls.writes.some((x) => x.startsWith(`push ${TIP}:`)), gone };
}
const settled = (o: Partial<OutsideOutcome>): TaskResult => ({ summary: "Checked.", outsideN: 1, outside: [{ ...FINDING, n: 1, text: "The width overflows here.", outcome: "not-changed", reason: "src/a.rs:3 checks it", ...o } as OutsideOutcome] });
const open: Live = async () => ({ state: "OPEN", head: HEAD, draft: false, mergeable: "MERGEABLE" });

test("a merge command on a PR in its car keeps it there while the finding is judged, and the car lands once nothing is to be fixed", async () => {
  const w = await ruleCar();
  await say(w, 1, { word: "merge", fullReview: false });
  const fix = await claim(w, 2);
  assert.equal(fix.task.trigger.outsideOnly, true, "the new approval has the finding judged");
  const judged = await row(w);
  assert.deepEqual([judged.state, judged.approved?.login, judged.mergePaused?.head, await left(w)], ["working", "maint", HEAD, 0]);
  assert.deepEqual(await pass(w), { landed: false, gone: [] });
  assert.ok("refused" in await guardLand(w.db, "app", [{ number: 1, head: HEAD }], open));

  await fix.ends({ end: "outcome", outcome: "nothing-to-do", result: settled({}) }, 5);
  const check = await claim(w, 6);
  assert.equal(check.task.scope, "fix-check", "the reason is checked");
  assert.deepEqual(await pass(w), { landed: false, gone: [] });
  await check.ends({ end: "outcome", outcome: "replied", result: { summary: "The reason holds." } }, 8);
  assert.deepEqual([(await row(w)).mergeQueued?.head, (await row(w)).mergePaused ?? null, await left(w)], [HEAD, null, 0]);
  assert.deepEqual(await pass(w), { landed: true, gone: [] });
  await w.db.close();
});

test("a merge command while a finding of a rule-approved PR is judged already keeps its place too", async () => {
  const w = await ruleCar();
  await w.db.prepare("UPDATE tasks SET created_at = '2020-01-01T00:00:00.000Z' WHERE kind = 'fix'").run();
  await recheckItem(w.db, PR, at(1), "recheck");
  assert.ok((await row(w)).mergePaused?.judging, "a finding that starts a fix-up without a command holds the landing the same way");
  await say(w, 2, { word: "merge", fullReview: false });
  const held = await row(w);
  assert.deepEqual([held.approved?.login, held.mergePaused?.head, held.mergePaused?.judging, await left(w)], ["maint", HEAD, at(1), 0]);
  assert.deepEqual((await live(w)).map((t) => t.kind), ["fix"], "no review starts anew");
  await w.db.close();
});

test("a finding to fix takes the PR out of its car before its fix is pushed", async () => {
  const w = await ruleCar();
  await say(w, 1, { word: "merge", fullReview: false });
  const { task } = await claim(w, 2);
  assert.ok("refused" in await guardTaskPush(w.db, PR, task.id, HEAD, open), "nothing is pushed while a car may land the head");
  await reduceItem(w.db, { item: PR, at: at(4), kind: "outside-fix", taskId: task.id });
  assert.deepEqual([(await row(w)).mergePaused ?? null, await left(w)], [null, 1]);
  assert.ok(!("refused" in await guardTaskPush(w.db, PR, task.id, HEAD, open)));
  await recheckItem(w.db, PR, at(5), "recheck");
  assert.equal((await row(w)).mergePaused ?? null, null, "it does not come back while the task runs");
  assert.deepEqual((await pass(w)).gone, [1]);
  await w.db.close();
});

test("a finding confirmed as blocking takes the PR out of its car, with no push too", async () => {
  const w = await ruleCar();
  await say(w, 1, { word: "merge", fullReview: false });
  const fix = await claim(w, 2);
  await fix.ends({ end: "outcome", outcome: "failed", why: "the push check refused the change", result: settled({ outcome: "fixed", blocking: true, title: "The width overflows", body: "At src/a.rs:3." }) }, 5);
  const after = await row(w);
  assert.deepEqual([after.state, after.mergeQueued, after.mergePaused ?? null, await left(w)], ["asking", null, null, 1]);
  assert.deepEqual(await pass(w).then((p) => p.gone), [1]);
  await w.db.close();
});

test("a judging that takes too long lets the car go on without the PR, also while its task runs", async () => {
  const w = await ruleCar();
  await say(w, 1, { word: "merge", fullReview: false });
  await claim(w, 2);
  const end = 1 + JUDGING_HOLD_MS / 60_000;
  await recheckItem(w.db, PR, at(end - 1), "recheck");
  assert.equal((await row(w)).mergePaused?.head, HEAD);
  assert.deepEqual(await waitsDue(w.db, at(end - 1), { after: at(end - 2) }), []);
  assert.deepEqual(await waitsDue(w.db, at(end), { after: at(end - 1) }), [PR], "the end of the hold re-plans it");
  await recheckItem(w.db, PR, at(end), "recheck");
  assert.deepEqual([(await row(w)).mergePaused ?? null, await left(w)], [null, 1]);
  assert.deepEqual((await pass(w)).gone, [1]);
  await w.db.close();
});

test("a merge that asks for a full review or for work takes the PR out of its car", async () => {
  for (const commands of [[{ word: "merge", fullReview: true }], [{ word: "do", form: "push", instructions: "rename the flag" }, { word: "merge", fullReview: false }]] as Command[][]) {
    const w = await ruleCar();
    await say(w, 1, ...commands);
    assert.deepEqual([(await row(w)).mergeQueued, (await row(w)).mergePaused ?? null, await left(w)], [null, null, 1], JSON.stringify(commands));
    assert.deepEqual((await pass(w)).gone, [1]);
    await w.db.close();
  }
});

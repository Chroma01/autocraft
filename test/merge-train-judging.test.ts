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
import { InfraError } from "../src/effects/infra.ts";
import { forgetTold } from "../src/merge/train/pass.ts";
import { pushPrHead } from "../src/task/gate.ts";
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
  installFactsDeps({ sensitive: async () => ({ reasons: [], mergeBase: "b".repeat(40) }), readHead: async () => ({ kind: "skip", why: "not read in this test" }) });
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
/** One merge pass whose car's CI ended green `ended` minutes from PASS_AT, its clock, or goes on; the PRs that landed, those that left the car, and whether the first car's tip landed. */
async function pass(w: World, ended: number | "running" = 0): Promise<{ landed: boolean; gone: number[]; merged: number[] }> {
  const gone: number[] = [], merged: number[] = [];
  const { calls } = await asJob(w.db, () => onePass(w.db, {
    green: ended !== "running", ...(ended !== "running" && { ended: at(ended) }), threads: new Map([[1, [THREAD]]]),
    apply: async (e) => { if (e.kind === "left-car") gone.push(e.item.number); if (e.kind === "merged") merged.push(e.item.number); },
  }));
  return { landed: calls.writes.some((x) => x.startsWith(`push ${TIP}:`)), gone, merged };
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
  assert.deepEqual(await pass(w), { landed: false, gone: [], merged: [] });
  assert.ok("refused" in await guardLand(w.db, "app", [{ number: 1, head: HEAD }], open));

  await fix.ends({ end: "outcome", outcome: "nothing-to-do", result: settled({}) }, 5);
  const check = await claim(w, 6);
  assert.equal(check.task.scope, "fix-check", "the reason is checked");
  assert.deepEqual(await pass(w), { landed: false, gone: [], merged: [] });
  await check.ends({ end: "outcome", outcome: "replied", result: { summary: "The reason holds." } }, 8);
  assert.deepEqual([(await row(w)).mergeQueued?.head, (await row(w)).mergePaused ?? null, await left(w)], [HEAD, null, 0]);
  assert.deepEqual(await pass(w), { landed: true, gone: [], merged: [1, 2] });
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
  // Pushing before the item heard of the change is no lost fix: the layer's failure is tried again.
  await assert.rejects(pushPrHead(w.db, { task, repo: "app", base: HEAD, commit: "f".repeat(40), diff: [] } as never, { live: open } as never), InfraError, "nothing is pushed while a car may land the head");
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

/** Fix-up `fix` and the check of its reason end with nothing to fix. */
async function nothingToFix(w: World, fix: Awaited<ReturnType<typeof claim>>, min: number, finding = FINDING): Promise<void> {
  await fix.ends({ end: "outcome", outcome: "nothing-to-do", result: settled({ id: finding.id }) }, min);
  await (await claim(w, min)).ends({ end: "outcome", outcome: "replied", result: { summary: "The reason holds." } }, min + 1);
}

test("a car waits for the judging of all its PRs together for one bounded time once its CI is green, and then lands the rest", async () => {
  const w = await ruleCar();
  await say(w, 1, { word: "merge", fullReview: false });
  const fix = await claim(w, 2);
  await recheckItem(w.db, PR, at(120), "recheck");
  assert.equal((await row(w)).mergePaused?.head, HEAD);
  assert.deepEqual((await pass(w, "running")).gone, [], "while its CI runs a judging holds nothing up, however long it takes");
  assert.deepEqual((await pass(w, -20)).gone, []);
  await nothingToFix(w, fix, 121);

  // PR 2's judging begins as PR 1's is over: it has only what is left of the car's time.
  await saveOutsideRead(w.db, { repo: "app", number: 2 }, headOf(2), [{ ...FINDING, id: "T2" }], at(122));
  await recheckItem(w.db, { repo: "app", number: 2 }, at(122), "recheck");
  const bound = JUDGING_HOLD_MS / 60_000;
  assert.deepEqual(await pass(w, 1 - bound), { landed: false, gone: [], merged: [] });
  assert.deepEqual((await pass(w, -bound)).gone, [2]);
  assert.deepEqual((await pass(w)).merged, [1]);
  await w.db.close();
});

test("a PR in no car keeps its place while it is judged for a bounded time, which a short time in the queue does not start anew", async () => {
  const w = await ruleCar();
  await w.db.prepare("UPDATE merge_batches SET state = 'superseded' WHERE repo = 'app'").run();
  await say(w, 1, { word: "merge", fullReview: false });
  await nothingToFix(w, await claim(w, 2), 10);
  assert.equal((await row(w)).mergeQueued?.head, HEAD);
  await saveOutsideRead(w.db, PR, HEAD, [{ ...FINDING, id: "T2" }], at(13));
  await recheckItem(w.db, PR, at(13), "recheck");
  assert.equal((await row(w)).mergePaused?.judging, at(1));
  await claim(w, 14);
  const end = 1 + JUDGING_HOLD_MS / 60_000;
  assert.deepEqual(await waitsDue(w.db, at(end - 1), { after: at(end - 2) }), []);
  assert.deepEqual(await waitsDue(w.db, at(end), { after: at(end - 1) }), [PR], "its end re-plans the PR");
  await recheckItem(w.db, PR, at(end), "recheck");
  assert.deepEqual([(await row(w)).mergePaused ?? null, await left(w)], [null, 1]);
  await w.db.close();
});

test("a merge command while a runner answers a question on the PR leaves it in its car", async () => {
  const w = await ruleCar();
  await insertTask(w.db, { item: PR, kind: "do", scope: "read-only", pushes: false, instruction: "why?", trigger: {}, requestedBy: { login: "maint", at: at(0), via: "github" }, headAtStart: HEAD }, at(0));
  const chat = await claim(w, 1);
  await say(w, 2, { word: "merge", fullReview: false });
  assert.deepEqual([(await row(w)).mergePaused?.head, await left(w)], [HEAD, 0]);
  assert.deepEqual(await pass(w), { landed: false, gone: [], merged: [] });
  await chat.ends({ end: "outcome", outcome: "replied", result: { summary: "Because.", reply: "Because." } }, 3);
  assert.deepEqual((await live(w)).map((t) => t.trigger.outsideOnly), [true], "the finding is judged once it is answered");
  assert.deepEqual([(await row(w)).mergePaused?.head, await left(w)], [HEAD, 0]);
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

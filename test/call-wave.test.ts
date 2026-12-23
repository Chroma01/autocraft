// A wave of model calls (src/agents/wave.ts, src/remote/await-calls.ts) in the cases its budget test does not reach: a job stopped after
// its replies arrived and before it stored them pays for none of them again, a slow call does not hold back the others' answers, and a
// pipeline switched off meanwhile withdraws what is still queued and stores what was answered.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { allocation, setCallContext, StoppedError } from "../src/agents/call.ts";
import { runPrioritize } from "../src/priority/index.ts";
import { haikuVerdicts, setRunner } from "../src/classify/run.ts";
import { runTiered } from "../src/agents/step.ts";
import { PRIORITY } from "../src/agents/steps.ts";
import { classifyNew } from "../src/runner/classify.ts";
import { loadUnsure } from "../src/data/inference/index.ts";
import { askWave } from "../src/agents/wave.ts";
import { nextLook, WAVE_LOOKS_MS } from "../src/remote/await-calls.ts";
import { JobEndedError, JobScope } from "../src/runner/job-scope.ts";
import type { Item } from "../src/classify/parse.ts";
import type { Db } from "./helpers/raw-db.ts";
import { withoutListen } from "./helpers/local-notify.ts";
import { queuedCalls, waveRunner } from "./helpers/wave-runner.ts";
import { fakeTaskRunner } from "./fake-runner.ts";
import { setClassifyRun } from "../src/data/triage/index.ts";
import { T0, world } from "./world-db.ts";

const pollMs = allocation.pollMs, looks = [...WAVE_LOOKS_MS];
let restore: (() => void) | null = null;
afterEach(() => { restore?.(); restore = null; allocation.pollMs = pollMs; (WAVE_LOOKS_MS as number[]).splice(0, looks.length, ...looks); });

/** Resolves once `ok` holds. */
async function until(ok: () => Promise<boolean>, what: string): Promise<void> {
  for (const end = Date.now() + 20_000; !await ok(); await new Promise((r) => setTimeout(r, 10))) assert.ok(Date.now() < end, what);
}

const issues = async (db: Db, n: number): Promise<void> => {
  await db.run(db.k.insertInto("items").values(Array.from({ length: n }, (_, i) => ({ repo: "app", number: i + 1, kind: "issue", state: "OPEN", title: `crash ${i + 1}`, body: "b", author: "someone", created_at: T0, updated_at: T0 }))));
  // Classified before: prioritize waits for that.
  await db.run(db.k.insertInto("classifications").values(Array.from({ length: n }, (_, i) => ({ repo: "app", number: i + 1, classifier: "jev", run_id: "r0", at: T0, type_label: "bugfix", flags: "[]", probs: '{"top":0.97}' }))));
};

/** A `jev` that is unsure of everything it is asked; `asked` counts its requests. */
const unsureJev = (): { asked: number } => {
  const n = { asked: 0 };
  const answers = { type: { choice: "bugfix", confidence: 0.5, probabilities: { bugfix: 0.5, feature: 0.5 } }, security: { noul: 0.1 }, needs_decision: { noul: 0.1 }, impact: { choice: "P2", probabilities: { P2: 0.5 } } };
  restore = setRunner(async () => (n.asked++, { code: 0, stderr: "", stdout: JSON.stringify({ answers, usage: { input_tokens: 10, output_tokens: 1 } }) }));
  return n;
};

/**
 * Runs `step` as a job until a Task Runner has answered its `calls` calls and stops it there, before it reads a reply; then `between`, and the
 * job again as its runner resumes it. Returns the model calls made by both runs.
 */
async function resumed(w: Awaited<ReturnType<typeof world>>, name: string, calls: number, step: (db: Db, job: { id: number; resumes: number }) => Promise<unknown>, between: () => Promise<unknown> = async () => {}) {
  const { db } = w, started = new Date(Date.now() - 1000).toISOString();
  const id = Number((await db.get(db.k.insertInto("jobs").values({ step: name, params: "{}", requested_by: "pipeline", requested_at: started, state: "running", started_at: started }).returning("id")))!.id);
  const runner = await waveRunner(w.file, calls);
  // The step reads its calls once and then not before the test ends: the replies arrive while it waits.
  allocation.pollMs = 60_000;
  const run = (scope: JobScope, resumes: number) => scope.run(async () => {
    setCallContext({ jobId: id, step: name, stage: 0, cancelled: async () => false, resumed: resumes > 0 });
    return await step(withoutListen(db), { id, resumes });
  });
  const first = new JobScope(id, () => {}), stopped = run(first, 0).then(() => null, (e: unknown) => e);
  await until(async () => { const c = await queuedCalls(db); return c.length === calls && c.every((x) => x.state === "done"); }, "the Task Runner answers the calls");
  first.end({ cut: true });
  assert.ok(await stopped instanceof JobEndedError);
  assert.ok((await queuedCalls(db)).every((c) => c.consumed_at === null), "no reply was read");
  await between();
  await db.run(db.k.updateTable("jobs").set({ resumes: 1, started_at: new Date(Date.now() + 1).toISOString() }).where("id", "=", id));
  allocation.pollMs = 10;
  await run(new JobScope(id, () => {}), 1);
  await runner.stop();
  return runner.calls;
}
const rated = async (db: Db): Promise<number> => (await db.all(db.k.selectFrom("item_priority").select("number").where("model", "=", "haiku"))).length;

test("a prioritize job stopped between its replies and their store asks nothing again but the item an earlier reply left out", { timeout: 60_000 }, async () => {
  const w = await (await world()).repo(), { db } = w;
  await issues(db, 60);
  await setClassifyRun(db, "r0", "t");
  const jev = unsureJev();
  const calls = await resumed(w, "prioritize", 3, async (on) => await runPrioritize(on, { limit: 500 }), async () => {
    // The first call's reply was stored before the stop, without an answer for its last item.
    const c = (await db.all(db.k.selectFrom("remote_calls").select(["id", "items"]).orderBy("id")))[0]!;
    const numbers = (JSON.parse(String(c.items)) as { number: number }[]).map((i) => i.number).slice(0, -1);
    const hash = new Map((await db.all(db.k.selectFrom("items").select(["number", "embed_hash"]))).map((r) => [Number(r.number), r.embed_hash!]));
    await db.run(db.k.insertInto("item_priority").values(numbers.map((number) => ({ repo: "app", number, text_hash: hash.get(number)!, impact: "P3", score: 0, model: "haiku", at: T0 }))));
    await db.run(db.k.updateTable("remote_calls").set({ consumed_at: Date.now() }).where("id", "=", c.id));
  });
  assert.equal(await rated(db), 60, "every item is rated");
  assert.deepEqual([calls.length, jev.asked], [4, 60], "one more call, for the item left out");
});

test("a classify-new job stopped between its replies and their store adopts its verdict calls and its priority calls", { timeout: 60_000 }, async () => {
  const w = await (await world()).repo(), { db } = w;
  await issues(db, 60);
  await db.run(db.k.deleteFrom("classifications"));
  await setClassifyRun(db, "r0", "t");
  const jev = unsureJev();
  const calls = await resumed(w, "classify-new", 6, async (on, job) => await classifyNew({
    db: on, job: { ...job, requestedBy: "pipeline", startedAt: new Date().toISOString() }, params: { limit: 500 },
    progress: async () => {}, log: () => {}, usageRun: () => {}, handled: () => {}, acted: () => {}, cancelled: async () => false, stopping: async () => false, timeUp: async () => false, sliceEndsAt: () => null,
  }));
  assert.deepEqual([(await db.all(db.k.selectFrom("classifications").select("number").where("classifier", "=", "haiku"))).length, await rated(db)], [60, 60]);
  assert.deepEqual([calls.length, jev.asked], [6, 60], "no call was made again");
});

test("a cancel before the second round keeps Jev's answers of the items the first reply left out", { timeout: 60_000 }, async () => {
  const w = await (await world()).repo(), { db } = w;
  await issues(db, 2);
  unsureJev();
  let answered = false;
  const runner = await fakeTaskRunner(db, async () => (answered = true, JSON.stringify([{ ref: "app#1", impact: "P3", reason: "r" }])));
  const items = [1, 2].map((number) => ({ repo: "app", number, kind: "issue", title: `crash ${number}`, body: "b" })) as unknown as Item[];
  const t = await runTiered(db, PRIORITY, items, { save: () => [], cancelled: async () => answered });
  await runner.stop();
  assert.deepEqual([[...t.haiku.keys()], [...t.unasked]], [["app#1"], ["app#2"]]);
  assert.deepEqual([...(await loadUnsure(db, PRIORITY.jev.id, ["app#1", "app#2"])).keys()], ["app#2"]);
});

test("a wait looks soon after the job's deadline, however long its next look is off", () => {
  const min = 60_000;
  assert.equal(nextLook(30 * min, 0, null), 30 * min);
  const at = nextLook(30 * min, 0, 5 * min);
  assert.ok(at > 5 * min && at < 6 * min);
  assert.ok(nextLook(30 * min, 6 * min, 5 * min) < 7 * min, "and again until the stop shows");
});

/** Two Haiku calls of 25 items each; the Task Runner answers those `answers` returns a text for, and takes no more than `take` calls. */
async function twoCalls(o: { slow: Promise<unknown>; switchedOff?: () => boolean; take?: number }) {
  const w = await (await world()).repo(), { db } = w;
  await issues(db, 50);
  (WAVE_LOOKS_MS as number[]).splice(0, WAVE_LOOKS_MS.length, 50);
  let taken = 0;
  const runner = await fakeTaskRunner(db, async (call) => {
    if (++taken === 2) await o.slow;
    const items = JSON.parse(String((await db.get(db.k.selectFrom("remote_calls").select("items").where("id", "=", call.callId)))!.items)) as { number: number }[];
    return JSON.stringify(items.map((i) => ({ ref: `app#${i.number}`, type_label: "bugfix", security: false, needs_decision: false, reason: "r" })));
  }, "fake-runner", "operator", { claimWhen: async () => taken < (o.take ?? 2) && (taken > 0 || (await queuedCalls(db)).length === 2) });
  const items = Array.from({ length: 50 }, (_, i) => ({ repo: "app", number: i + 1, kind: "issue", title: `crash ${i + 1}`, body: "b" })) as unknown as Item[];
  const { group, answered } = await haikuVerdicts(db, "r1", items);
  const end = new JobScope(1, () => {}).run(async () => {
    setCallContext({ jobId: 1, step: "classify-new", stage: 0, cancelled: async () => false, stopping: async () => o.switchedOff?.() ?? false, switchedOff: async () => o.switchedOff?.() ?? false });
    return await askWave(db, [group], { log: () => {} });
  }).then(() => null, (e: unknown) => e);
  const stored = async (): Promise<number> => (await db.all(db.k.selectFrom("classifications").select("number").where("classifier", "=", "haiku"))).length;
  return { db, runner, answered, end, stored };
}

test("a slow call does not hold back the others' answers", { timeout: 60_000 }, async () => {
  let answer!: () => void;
  const s = await twoCalls({ slow: new Promise<void>((r) => { answer = r; }) });
  await until(async () => await s.stored() === 25, "the first call's answers are stored while the second runs");
  answer();
  assert.equal(await s.end, null);
  await s.runner.stop();
  assert.deepEqual([await s.stored(), s.answered.size], [50, 50]);
});

test("a pipeline switched off while a wave waits withdraws its queued calls and stores what was answered", { timeout: 60_000 }, async () => {
  let off = false;
  const s = await twoCalls({ slow: Promise.resolve(), take: 1, switchedOff: () => off });
  await until(async () => (await queuedCalls(s.db)).some((c) => c.state === "done"), "the first call is answered");
  off = true;
  assert.ok(await s.end instanceof StoppedError);
  await s.runner.stop();
  assert.deepEqual([await s.stored(), (await queuedCalls(s.db)).map((c) => c.state).sort()], [25, ["done", "failed"]]);

  const later = await twoCalls({ slow: Promise.resolve(), switchedOff: () => true });
  assert.ok(await later.end instanceof StoppedError);
  await later.runner.stop();
  assert.equal((await queuedCalls(later.db)).length, 0, "a wave that starts after the switch queues nothing");
});

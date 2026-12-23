// A wave of model calls (src/agents/wave.ts, src/remote/await-calls.ts) in the cases its budget test does not reach: a job stopped after
// its replies arrived and before it stored them pays for none of them again, a slow call does not hold back the others' answers, and a
// pipeline switched off meanwhile withdraws what is still queued and stores what was answered.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { allocation, setCallContext, StoppedError } from "../src/agents/call.ts";
import { runPrioritize } from "../src/priority/index.ts";
import { haikuVerdicts, setRunner } from "../src/classify/run.ts";
import { askWave } from "../src/agents/wave.ts";
import { WAVE_LOOKS_MS } from "../src/remote/await-calls.ts";
import { JobEndedError, JobScope } from "../src/runner/job-scope.ts";
import type { Item } from "../src/classify/parse.ts";
import type { Db } from "./helpers/raw-db.ts";
import { withoutListen } from "./helpers/local-notify.ts";
import { queuedCalls, waveRunner } from "./helpers/wave-runner.ts";
import { fakeTaskRunner } from "./fake-runner.ts";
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
};

test("a job stopped between its replies and their store adopts them when it resumes, and asks nothing again", { timeout: 60_000 }, async () => {
  const w = await (await world()).repo(), { db } = w;
  await issues(db, 60);
  let jev = 0;
  restore = setRunner(async () => (jev++, { code: 0, stderr: "", stdout: JSON.stringify({ answers: { impact: { choice: "P2", probabilities: { P2: 0.5 } } }, usage: { input_tokens: 10, output_tokens: 1 } }) }));
  const started = new Date(Date.now() - 1000).toISOString();
  const jobId = Number((await db.get(db.k.insertInto("jobs").values({ step: "prioritize", params: "{}", requested_by: "pipeline", requested_at: started, state: "running", started_at: started }).returning("id")))!.id);
  const runner = await waveRunner(w.file, 3);
  // The step reads its calls once and then not before the test ends: the replies arrive while it waits.
  allocation.pollMs = 60_000;
  const run = (scope: JobScope) => scope.run(async () => {
    setCallContext({ jobId, step: "prioritize", stage: 0, cancelled: async () => false });
    return await runPrioritize(withoutListen(db), { limit: 500 });
  });
  const first = new JobScope(jobId, () => {}), stopped = run(first).then(() => null, (e: unknown) => e);
  await until(async () => { const c = await queuedCalls(db); return c.length === 3 && c.every((x) => x.state === "done"); }, "the Task Runner answers the three calls");
  first.end({ cut: true });
  assert.ok(await stopped instanceof JobEndedError);
  assert.ok((await queuedCalls(db)).every((c) => c.consumed_at === null), "no reply was read");

  await db.run(db.k.updateTable("jobs").set({ resumes: 1, started_at: new Date(Date.now() + 1).toISOString() }).where("id", "=", jobId));
  allocation.pollMs = 10;
  const asked = jev, r = await run(new JobScope(jobId, () => {}));
  await runner.stop();
  assert.deepEqual([r.haiku, r.saved], [60, 60], "every answer is stored");
  assert.deepEqual([(await queuedCalls(db)).length, runner.calls.length, jev], [3, 3, asked], "no call was made again");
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
});

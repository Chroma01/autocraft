// The round-trip budgets of the planner steps that ask Haiku about many items (classify-new, dupes, prioritize) in the case that costs
// most: Jev answers every item and is unsure of each, so each goes to Haiku too. A step queues its Haiku batches in one write, reads their
// replies together and stores the answers in one write (src/agents/wave.ts), so its cost does not grow with its items or its calls.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { checkPairs, defaultCheckDeps, type PairKey } from "../../src/dupes/check.ts";
import { runPrioritize } from "../../src/priority/index.ts";
import { classifyNew } from "../../src/runner/classify.ts";
import type { StepContext } from "../../src/runner/steps.ts";
import { setRunner } from "../../src/classify/run.ts";
import { ensurePrompts } from "../../src/data/prompts/index.ts";
import { onWake, wakeKey, wakeListening } from "../../src/data/jobs/index.ts";
import { setClassifyRun } from "../../src/data/triage/index.ts";
import type { Db } from "../../src/db/index.ts";
import { fillClassHashes, fillEmbedHashes } from "../../src/itemhash.ts";
import { CLAUDE_PROMPTS } from "../../src/prompts/index.ts";
import { withLocalNotify, type LocalBus } from "../helpers/local-notify.ts";
import type { Measured } from "../helpers/query-count.ts";
import { queuedCalls, waveRunner } from "../helpers/wave-runner.ts";
import { T0, world } from "../world-db.ts";
import { asJob, expectBudget, K, type Budget, type BudgetUnit } from "./budget.ts";

let restore: (() => void) | null = null;
afterEach(() => { restore?.(); restore = null; });

/** A `jev` that answers every question of every request and is sure of none. */
const unsureJev = (): void => {
  const same = Object.fromEntries(Array.from({ length: 2 * K + 2 }, (_, i) => [`same_${i + 1}`, { noul: 0.5 }]));
  const answers = {
    type: { choice: "bugfix", confidence: 0.5, probabilities: { bugfix: 0.5, feature: 0.5 } }, security: { noul: 0.1 }, needs_decision: { noul: 0.1 },
    impact: { choice: "P2", probabilities: { P2: 0.5, P3: 0.5 } }, ...same,
  };
  restore = setRunner(async () => ({ code: 0, stderr: "", stdout: JSON.stringify({ answers, usage: { input_tokens: 10, output_tokens: 1 } }) }));
};

/** The handle as a running service has it: it hears the wakes and the prompts' notifications, so nothing is read between them. */
async function warm(db: Db): Promise<void> {
  onWake(db, [wakeKey.call(0)], () => {});
  const prompts = db.listen("prompts", () => {}, { background: true });
  for (let i = 0; i < 250 && !(wakeListening(db) && (!prompts || prompts.listening())); i++) await new Promise((r) => setTimeout(r, 20));
  prompts?.off();
  await ensurePrompts(db);
}

/** The read of a wait's calls (loadCallPolls, src/data/runners/calls-read.ts), by the column only it computes. */
const WAIT_READ = /then "reply" end as "reply"/;

/** `issues` open issues for a step at `k` units, classified before when `classified` (prioritize waits for that), and a Task Runner that takes the step's calls once all `calls` of them are queued. */
async function wave(k: number, calls: number, issues: number, run: (db: Db) => Promise<unknown>, classified = false): Promise<BudgetUnit> {
  const w = await (await world()).repo(), bus: LocalBus = new Map();
  await w.db.run(w.db.k.insertInto("items").values(Array.from({ length: issues }, (_, i) => ({
    repo: "app", number: i + 1, kind: "issue", state: "OPEN", title: `crash ${i + 1}`, body: `when ${i + 1} is empty`, author: "someone", created_at: T0, updated_at: T0,
  }))));
  if (classified) await w.db.run(w.db.k.insertInto("classifications").values(Array.from({ length: issues }, (_, i) => ({ repo: "app", number: i + 1, classifier: "jev", run_id: "r1", at: T0, type_label: "bugfix", flags: "[]", probs: '{"top":0.97}' }))));
  await fillEmbedHashes(w.db);
  await fillClassHashes(w.db);
  await setClassifyRun(w.db, "r1", "t");
  let reads = 0, ended = false;
  const runner = await waveRunner(w.file, calls, bus, () => reads);
  return {
    db: withLocalNotify(w.db, bus), file: w.file, warm, run: async (on) => {
      const off = on.observe((e) => { if (e.kind === "query" && WAIT_READ.test(e.sql)) reads++; });
      try { await asJob(on, () => run(on)); } finally { off(); }
      ended = true;
    },
    close: async () => {
      await runner.stop();
      // A run that failed throws its own error.
      if (!ended) return;
      const made = await queuedCalls(w.db);
      assert.equal(made.length, calls, `${k} items: one call per batch`);
      assert.ok(made.every((c) => c.state === "done" && c.consumed_at !== null), "every reply was read");
    },
  };
}

/** The large run loads items once or twice more than the small one. A read of the prompts' counter on SQLite, which has no notifications, is shared by the Jev calls that run side by side. */
const BUDGET: Budget = { perUnit: 0, slack: 1 + K / 2, tripsSlack: 1 };
const batches = (id: keyof typeof CLAUDE_PROMPTS, k: number): number => Math.ceil(k / CLAUDE_PROMPTS[id].limits.perCall);
/**
 * On Postgres: `most` round trips for the whole run, whatever its size. About 10 are the wave's and the Jev stage's; most of the others in prioritize
 * and classify-new fill the item hashes, refresh the settled items and recompute the reach.
 */
const within = (name: string, most: number, { one, many }: { one: Measured; many: Measured }): void => {
  if (one.roundTrips > 0) assert.ok(Math.max(one.roundTrips, many.roundTrips) <= most, `${name}: ${one.roundTrips} round trips at 1 item, ${many.roundTrips} at ${K}, at most ${most}`);
};

test("a prioritize job asks Haiku about all its items in one wave", async () => {
  unsureJev();
  within("prioritize", 40, await expectBudget("prioritize job", async (k) => await wave(k, batches("priority.haiku", k), k, async (on) => {
    const r = await runPrioritize(on, { limit: 500 });
    assert.deepEqual([r.sent, r.haiku, r.saved], [k, k, k], "Haiku rates every item");
  }, true), BUDGET));
});

test("the duplicate check asks Haiku about all its pairs in one wave", async () => {
  unsureJev();
  within("dupes check", 20, await expectBudget("dupes check", async (k) => {
    let keys: PairKey[] = [];
    const u = await wave(k, batches("dupes.haiku", k), 2 * k, async (on) => {
      const c = await checkPairs(on, keys, defaultCheckDeps(on));
      assert.deepEqual([c.checked, c.haiku], [k, k], "Haiku settles every pair");
    });
    const db = u.db as Awaited<ReturnType<typeof world>>["db"];
    const hash = new Map((await db.all(db.k.selectFrom("items").select(["number", "embed_hash"]))).map((r) => [Number(r.number), r.embed_hash!]));
    keys = Array.from({ length: k }, (_, i) => ({ repo: "app", a: 2 * i + 1, b: 2 * i + 2, a_hash: hash.get(2 * i + 1)!, b_hash: hash.get(2 * i + 2)!, similarity: 0.9 }));
    await db.run(db.k.insertInto("duplicate_pairs").values(keys.map((p) => ({ ...p, created_at: T0 }))));
    return u;
  }, BUDGET));
});

test("a classify-new job asks Haiku for its second opinions and unsure priorities in one wave", async () => {
  unsureJev();
  within("classify-new", 48, await expectBudget("classify-new job", async (k) => await wave(k, batches("classify.haiku", k) + batches("priority.haiku", k), k, async (on) => {
    const ctx: StepContext = {
      db: on, job: { id: 0, requestedBy: "pipeline", startedAt: new Date().toISOString(), resumes: 0 }, params: { limit: 500 },
      progress: async () => {}, log: () => {}, usageRun: () => {}, handled: () => {}, acted: () => {}, cancelled: async () => false, stopping: async () => false, timeUp: async () => false, sliceEndsAt: () => null,
    };
    assert.match(await classifyNew(ctx), new RegExp(`Jev classified ${k} of ${k} .*second opinion on ${k} of ${k}`));
  }), BUDGET));
});

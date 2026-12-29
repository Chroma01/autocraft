// The round-trip budgets of one repo's merge pass, as the merge job runs it (src/runner/core-steps.ts mergeStep): the real pass
// (runQueue and the train, src/merge/adapter.ts) over the PRs waiting in the repo's queue, inside the pass's shared reads, its events
// written together (src/item/merge-tell.ts). One pass in which no car forms, so every queued PR is told its place; one that rebuilds
// a car; and what a landing tells its PRs.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { MERGE_PASS_TRIPS, resetPathsForTests, takePaths } from "../../src/db/path-meter.ts";
import type { Db } from "../../src/db/index.ts";
import { savePermissions } from "../../src/data/access/index.ts";
import { recordCarLanded } from "../../src/data/merge/index.ts";
import type { StatRow } from "../../src/data/jobs/types.ts";
import { AUTO_RULE } from "../../src/item/contract.ts";
import { forgetFactsCaches, installFactsDeps } from "../../src/item/facts.ts";
import { withSharedReads } from "../../src/item/pass-reads.ts";
import { mergeTeller } from "../../src/item/merge-tell.ts";
import { forgetTold } from "../../src/merge/train/pass.ts";
import { ENDED_RUNS } from "../../src/merge/train/reads.ts";
import { mergeStep } from "../../src/runner/core-steps.ts";
import { endedRunsSetup, LAND_JOB, landMerge, landSetup, queuedSetup, rebuildMerge, rebuildSetup, trainMerge } from "../helpers/queue-world.ts";
import { T1 } from "../world-db.ts";
import { asJob, expectBudget } from "./budget.ts";

/** T1 as the service writes times. */
const AT = new Date(T1).toISOString();
/** Statements each further queued PR adds on main today. */
const PER_PR = 0;
/**
 * Round trips of the repo's pass on Postgres today (its `merge:<repo>` round: its reads, its place writes, its lane's release). The
 * fresh world adds two writes a steady pass does not make: the default branch head seen first, and the first PR's car-of-one try.
 */
const PASS_TRIPS = 9;
/** Round trips a whole job may need, its lane's claim and the next jobs' queueing included. */
const JOB_TRIPS = 20;
/** Statements of the repo's pass today: most go out in its first two waves, where a step's read costs no round trip; nine are the quiet check's one wave. */
const PASS_STATEMENTS = 63;

afterEach(() => { installFactsDeps({}); forgetTold(); });

const noWrites = async () => ({ ok: true as const, result: null });

test("one repo's merge pass costs a fixed amount per queued PR it tells its place", async () => {
  const passes: StatRow[] = [];
  const { many } = await expectBudget("merge pass", async (k) => {
    forgetTold();
    const w = await queuedSetup(k);
    const merge = trainMerge();
    return {
      db: w.db, file: w.file,
      run: async (on) => {
        resetPathsForTests();
        await asJob(on, () => mergeStep(on, AT, { querier: null, merge, send: noWrites }));
        assert.deepEqual([...merge.told.values()], Array.from({ length: k }, () => 1), "every queued PR is told its place once");
        const pass = takePaths().find((r) => r.scope === "merge:app");
        assert.equal(pass?.calls, 1, "the job runs one pass of the repo's lane");
        passes.push(pass!);
      },
    };
  }, { perUnit: PER_PR });
  assert.ok(many.roundTrips <= JOB_TRIPS, `the merge job: ${many.roundTrips} round trips, budget ${JOB_TRIPS}`);
  for (const p of passes) {
    console.log(`merge pass of one repo: ${p.statements} statements, ${p.round_trips} round trips`);
    assert.ok(p.statements <= PASS_STATEMENTS, `one repo's pass: ${p.statements} statements, budget ${PASS_STATEMENTS}`);
    // Round trips are counted on Postgres only.
    assert.ok(p.round_trips <= Math.min(PASS_TRIPS, MERGE_PASS_TRIPS), `one repo's pass: ${p.round_trips} round trips, budget ${PASS_TRIPS}`);
  }
});

/**
 * Round trips of a pass that force-cancels runs of ended cars: PASS_TRIPS, the ejection share of the ended cars, which any repo that had
 * cars reads, and the two writes around the force-cancels, one before the first and one after the last.
 */
const ENDED_RUNS_TRIPS = PASS_TRIPS + 3;

test("a merge pass that force-cancels the runs of ended cars costs the same round trips for one car and for many", async () => {
  const passes: StatRow[] = [];
  const { many } = await expectBudget("merge pass, runs of ended cars", async (k) => {
    forgetTold();
    const w = await endedRunsSetup(k);
    const merge = trainMerge(w.exec);
    return {
      db: w.db, file: w.file,
      run: async (on) => {
        resetPathsForTests();
        await asJob(on, () => mergeStep(on, AT, { querier: null, merge, send: noWrites }));
        assert.equal(w.sent.filter((p) => p.endsWith("/force-cancel")).length, Math.min(k, ENDED_RUNS));
        passes.push(takePaths().find((r) => r.scope === "merge:app")!);
      },
    };
  }, { perUnit: PER_PR });
  assert.ok(many.roundTrips <= JOB_TRIPS, `the merge job: ${many.roundTrips} round trips, budget ${JOB_TRIPS}`);
  for (const p of passes) {
    console.log(`merge pass with runs of ended cars: ${p.statements} statements, ${p.round_trips} round trips; job ${many.roundTrips}`);
    assert.ok(p.round_trips <= ENDED_RUNS_TRIPS, `one repo's pass: ${p.round_trips} round trips, budget ${ENDED_RUNS_TRIPS}`);
  }
});

/** Reads an item's facts as production does, in one statement (AUTOCRAFT_FACTS_ONE_QUERY). */
const asDeployed = () => installFactsDeps({ oneQuery: true, sensitive: async () => ({ reasons: [], mergeBase: "b".repeat(40) }) });

/** PRs a car takes: a pass over more of them writes further cars. */
const CAR_SIZE = 25;
/**
 * Round trips of a merge job whose one pass rebuilds the car of one PR, and those each further car adds here, where the stand-in CI
 * starts one car at a time; the real one starts them all at once (merge-train.test.ts). What the pass tells the items costs the same
 * for any number of PRs and cars. A rule's approval starts a review, whose id the PR's row waits for.
 */
const REBUILD_TRIPS: Readonly<Record<string, number>> = { maint: 17, [AUTO_RULE]: 18 };
const REBUILD_CAR_TRIPS = 2, REBUILD_CAR_STATEMENTS = 2;

/** Statements of a PR's step in the round's one write: its history line and its row, and for a rule's approval the review it starts. */
const REBUILD_PR_STATEMENTS = { maint: 2, [AUTO_RULE]: 3 };

for (const [by, perUnit] of Object.entries(REBUILD_PR_STATEMENTS)) {
  test(`a merge job that rebuilds a car after one of its PRs left costs nothing more for each PR in it (approved by ${by})`, async () => {
    const { one } = await expectBudget(`merge job, car rebuild (${by})`, async (k) => {
      forgetTold();
      const w = await rebuildSetup(k);
      await w.db.prepare("UPDATE item_state SET approved_by = ? WHERE repo = 'app' AND approved_by IS NOT NULL").run(by);
      forgetFactsCaches();
      asDeployed();
      const merge = rebuildMerge();
      return {
        db: w.db, file: w.file,
        run: async (on) => {
          await asJob(on, () => mergeStep(on, AT, { querier: null, merge, send: noWrites }));
          assert.equal(merge.told.get("joined-car"), k, "every PR left in the car joins a rebuilt one");
        },
      };
    }, { perUnit, tripsPerUnit: 0, chunk: CAR_SIZE, perChunk: REBUILD_CAR_STATEMENTS, tripsPerChunk: REBUILD_CAR_TRIPS });
    assert.ok(one.roundTrips <= REBUILD_TRIPS[by]!, `${one.roundTrips} round trips, budget ${REBUILD_TRIPS[by]}`);
  });
}

/** Round trips of a merge job whose one pass lands a car, whatever the number of its PRs. */
const LAND_TRIPS = 29;

test("a merge job that lands a car costs the same round trips for one PR in it and for many", async () => {
  const { one } = await expectBudget("merge job, landing", async (k) => {
    forgetTold();
    const w = await landSetup(k);
    await savePermissions(w.db, [{ login: "maint", repo: "app", permission: "write", checkedAt: new Date().toISOString() }]);
    asDeployed();
    const merge = landMerge();
    return {
      db: w.db, file: w.file,
      run: async (on) => {
        await asJob(on, () => mergeStep(on, AT, { querier: null, merge, send: noWrites }, { job: LAND_JOB }));
        assert.equal(merge.told.get("merged"), k, "every PR landed");
      },
      close: async () => assert.deepEqual(await w.rows("SELECT DISTINCT state FROM item_state WHERE repo = 'app'"), [{ state: "merged" }]),
    };
  }, { perUnit: STARTED_STATEMENTS + MERGED_STATEMENTS, tripsPerUnit: 0 });
  assert.ok(one.roundTrips <= LAND_TRIPS, `${one.roundTrips} round trips, budget ${LAND_TRIPS}`);
});

/** Round trips of what a landing tells its PRs: `merge-started` before its push, and `merged` at the end of its pass. */
const STARTED_TRIPS = 8, MERGED_TRIPS = 10;
/** Statements of a PR's step in each of the two writes. */
const STARTED_STATEMENTS = 3, MERGED_STATEMENTS = 3;
/** Runs `fn` as the merge job runs a pass. */
const inPass = (on: Db, fn: () => Promise<void>) => asJob(on, () => withSharedReads(on, fn));

test("a landing tells all its PRs that it started, and that they merged, in a fixed number of round trips", async () => {
  const head = (n: number) => `${n}`.padEnd(40, "a");
  const members = (k: number) => Array.from({ length: k }, (_, i) => ({ number: i + 1, head: head(i + 1) }));
  const landing = async (k: number) => {
    const w = await landSetup(k);
    asDeployed();
    const car = Number((await w.db.prepare("SELECT id FROM merge_batches WHERE repo = 'app'").get())!.id);
    const started = async (on: Db) => {
      const teller = mergeTeller(on, { now: () => AT, log: assert.fail });
      for (const m of members(k)) await teller.tell({ kind: "merge-started", item: { repo: "app", number: m.number }, head: m.head, call: { by: "batch", batch: car } });
      await teller.applied();
    };
    return { w, car, started };
  };
  const start = await expectBudget("merge events, landing starts", async (k) => {
    const { w, started } = await landing(k);
    return { db: w.db, file: w.file, run: (on) => inPass(on, () => started(on)) };
  }, { perUnit: STARTED_STATEMENTS, tripsPerUnit: 0 });
  assert.ok(start.many.roundTrips <= STARTED_TRIPS, `${start.many.roundTrips} round trips, budget ${STARTED_TRIPS}`);
  const end = await expectBudget("merge events, landed", async (k) => {
    const { w, car, started } = await landing(k);
    await started(w.db);
    await recordCarLanded(w.db, { repo: "app", car, at: AT, mainSha: "c".repeat(40), runId: "test", by: "test", members: members(k) });
    return {
      db: w.db, file: w.file,
      close: async () => {
        assert.deepEqual(await w.rows("SELECT DISTINCT state FROM item_state WHERE repo = 'app'"), [{ state: "merged" }]);
        assert.deepEqual(await w.rows("SELECT id FROM item_event_inbox"), []);
      },
      run: (on) => inPass(on, async () => {
        const teller = mergeTeller(on, { now: () => AT, log: assert.fail });
        for (const m of members(k)) await teller.tell({ kind: "merged", item: { repo: "app", number: m.number }, head: m.head, sha: "c".repeat(40), by: null });
        await teller.kept();
        await teller.finish([{ repo: "app", batch: car, change: "landed" }]);
      }),
    };
  }, { perUnit: MERGED_STATEMENTS, tripsPerUnit: 0 });
  if (process.env.SITES) for (const m of [start, end]) console.log([...m.many.sites].filter(([, v]) => v.roundTrips).map(([k, v]) => `${v.roundTrips} rt ${v.statements} st ${k.replace(/file:\S*\/src/g, "src")}`).join("\n"), "\n");
  assert.ok(end.many.roundTrips <= MERGED_TRIPS, `${end.many.roundTrips} round trips, budget ${MERGED_TRIPS}`);
});

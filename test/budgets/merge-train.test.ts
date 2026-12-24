// The round-trip budgets of the merge train's own part of one pass (test/helpers/train-world.ts, src/merge/adapter.ts runQueue): a pass
// that rebuilds a car after one of its PRs left, and one that lands a stack of cars, with the real car CI, guard and GitHub writes
// over a fake `gh`. The events it tells are counted and go nowhere; what they cost is budgeted in merge-pass.test.ts.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { installFactsDeps } from "../../src/item/facts.ts";
import { forgetTold } from "../../src/merge/train/pass.ts";
import { carWorld, leaveQueue, onePass, rideOn, TIP } from "../helpers/train-world.ts";
import { asJob, expectBudget } from "./budget.ts";

/** Round trips of a pass that rebuilds a car, whatever the number of its PRs. */
const REBUILD_TRIPS = 8;
/** One more where the rebuild opens integration PRs of its own, whose write budget is read first. */
const NEW_PRS_TRIPS = 1;
/** Round trips of a pass that lands, whatever the number of PRs and cars. */
const LAND_TRIPS = 9;
/** Cars of the landing of many PRs. */
const CARS = 5;

afterEach(() => { installFactsDeps({}); forgetTold(); });

for (const rides of [false, true]) test(`a pass that rebuilds a car after a PR left it costs the same for one PR and for many${rides ? ", all at approved versions their PRs were pushed past" : ""}`, async () => {
  const { one } = await expectBudget(`merge train, car rebuild${rides ? " with rides" : ""}`, async (k) => {
    forgetTold();
    const w = await carWorld(k + 1);
    if (rides) for (let n = 1; n <= k; n++) await rideOn(w.db, n);
    await leaveQueue(w.db, k + 1);
    return {
      db: w.db, file: w.file,
      run: async (on) => {
        const { told, calls } = await asJob(on, () => onePass(on, { green: false }));
        assert.equal(told.get("joined-car"), k, "every PR left in the car joins a rebuilt one");
        assert.ok(calls.writes.some((x) => x.startsWith("push ")), "whose branch is pushed");
      },
      close: async () => assert.equal((await w.rows("SELECT number FROM item_state WHERE merge_riding NOT LIKE '{\"car\":1,%'")).length, rides ? k : 0, "every ride moved"),
    };
    // Each further car is a few rows of the writes that carry them all.
  }, { perUnit: 1, tripsPerUnit: 0, tripsSlack: NEW_PRS_TRIPS });
  assert.ok(one.roundTrips <= REBUILD_TRIPS, `${one.roundTrips} round trips, budget ${REBUILD_TRIPS}`);
});

test("a pass that lands costs the same for one PR in one car and for many PRs in several", async () => {
  const { one } = await expectBudget("merge train, landing", async (k) => {
    forgetTold();
    const w = await carWorld(k, k > 1 ? CARS : 1);
    return {
      db: w.db, file: w.file,
      run: async (on) => {
        const { told, calls } = await asJob(on, () => onePass(on, { green: true }));
        assert.equal(told.get("merged"), k, "every PR landed");
        assert.deepEqual(calls.writes, ["check-run", `push ${TIP}:refs/heads/main`]);
      },
      close: async () => {
        assert.deepEqual(await w.rows("SELECT count(*) AS n FROM merges WHERE outcome = 'merged'"), [{ n: k }]);
        assert.deepEqual(await w.rows("SELECT key FROM work_leases"), [], "no PR is left leased");
      },
    };
    // A statement of its own for each further car, in the writes that carry them all.
  }, { perUnit: 0, tripsPerUnit: 0, slack: CARS - 1, tripsSlack: 0 });
  assert.ok(one.roundTrips <= LAND_TRIPS, `${one.roundTrips} round trips, budget ${LAND_TRIPS}`);
});

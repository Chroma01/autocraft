// What stops a merge pass between its reads and its GitHub writes, over the real train, guard and writes and a fake GitHub
// (test/helpers/train-world.ts): a switch, a lane or a PR's place in the queue that changed after the pass read them, a PR another job
// works, and a write of a group that fails.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { takeLeases } from "../src/data/jobs/index.ts";
import { saveSettings, SETTINGS } from "../src/data/control/index.ts";
import { loadTrain } from "../src/data/merge/index.ts";
import { installFactsDeps } from "../src/item/facts.ts";
import { MergeLaneLost } from "../src/data/merge/lanes.ts";
import { forgetTold } from "../src/merge/train/pass.ts";
import { asJob } from "./budgets/budget.ts";
import { carWorld, leaveQueue, onePass } from "./helpers/train-world.ts";
import { T0, type World } from "./world-db.ts";

afterEach(() => { installFactsDeps({}); forgetTold(); });

const STOPS: Record<string, (w: World) => Promise<unknown>> = {
  "the item core goes off": (w) => saveSettings(w.db, [{ key: SETTINGS.coreV2.name, value: "0" }], "op"),
  "AutoCraft goes off for the repo": (w) => w.db.prepare("UPDATE tracked_repos SET enabled = 0 WHERE name = 'app'").run(),
  "the Merge train goes off for the repo": (w) => w.db.prepare("INSERT INTO stage_trips (stage, active, reason, evidence, tripped_at) VALUES ('merge:app', 1, 'off', '{}', ?)").run(T0),
  "every PR leaves the queue": async (w) => { await leaveQueue(w.db, 1); await leaveQueue(w.db, 2); },
  "another job takes the lane": (w) => w.db.prepare("UPDATE merge_lanes SET holder_job = 1 WHERE repo = 'app'").run(),
};

for (const [what, stop] of Object.entries(STOPS)) {
  for (const green of [false, true]) {
    test(`no GitHub write goes out once ${what} while a pass ${green ? "reads a landing's reviews" : "builds its cars"}`, async () => {
      const w = await carWorld(green ? 2 : 3);
      if (!green) await leaveQueue(w.db, 3);
      let calls: string[] = [];
      // The settings snapshot of the pass is from before the stop.
      const pass = asJob(w.db, () => onePass(w.db, { green, during: async () => { await stop(w); } }).then((r) => { calls = r.calls.writes; }));
      if (what.includes("lane")) await assert.rejects(pass, MergeLaneLost); else await pass;
      assert.deepEqual(calls, []);
      assert.deepEqual(await w.rows("SELECT action FROM audit WHERE details LIKE '%\"state\":\"started\"%'"), [], "no write is left as begun");
      assert.deepEqual(await w.rows("SELECT number FROM merge_checks WHERE status = 'success'"), [], "and no success is stored as about to be posted");
      assert.deepEqual(await w.rows("SELECT key FROM work_leases"), []);
      await w.db.close();
    });
  }
}

test("a landing leaves a PR another running job works, and keeps no lease of the others", async () => {
  const w = await carWorld(2);
  await w.db.prepare("INSERT INTO jobs (id, step, params, requested_by, state, requested_at, started_at) VALUES (7, 'fixup', '{}', 'pipeline', 'running', ?, ?)").run(T0, T0);
  await takeLeases(w.db, ["pr:app#2"], { id: 7, step: "fixup" });
  assert.deepEqual((await asJob(w.db, () => onePass(w.db, { green: true }))).calls.writes, []);
  assert.deepEqual(await w.rows("SELECT key, job_id FROM work_leases"), [{ key: "pr:app#2", job_id: 7 }]);
  assert.equal((await loadTrain(w.db, "app")).cars.length, 1, "its car waits");
  await w.db.close();
});

test("a push that fails among the starts of a rebuild's cars leaves its car to the next pass; the others start and every write is recorded", async () => {
  const w = await carWorld(31);
  await leaveQueue(w.db, 31);
  const { calls } = await asJob(w.db, () => onePass(w.db, { green: false, pushFails: (ref) => ref.endsWith("-2") }));
  const cars = (await loadTrain(w.db, "app")).cars;
  assert.ok(cars.length > 2);
  assert.deepEqual(cars.map((c) => [c.state, c.pr !== null]), cars.map((_, i) => (i === 1 ? ["checking", false] : ["open", true])));
  assert.match(cars[1]!.summary ?? "", /CI not started/);
  assert.equal(calls.writes.filter((x) => x.startsWith("push ")).length, cars.length - 1);
  const rows = (await w.rows("SELECT details FROM audit WHERE details LIKE '%\"writeKey\"%'")).map((r) => JSON.parse(String(r.details)) as { state: string; branch?: string });
  assert.ok(rows.some((r) => r.state === "failed" && r.branch === cars[1]!.branch), "the failed push is recorded as failed");
  assert.deepEqual(rows.filter((r) => r.state === "started"), []);
  await w.db.close();
});

test("once GitHub's secondary limit refuses the first integration PR of a rebuild, its other PRs are not asked for", async () => {
  const w = await carWorld(31);
  await leaveQueue(w.db, 31);
  const { calls } = await asJob(w.db, () => onePass(w.db, { green: false, createFails: "HTTP 403: You have exceeded a secondary rate limit" }));
  assert.ok((await loadTrain(w.db, "app")).cars.filter((c) => c.pr === null).length > 1, "more than one car needs a PR of its own");
  assert.equal(calls.writes.filter((x) => x === "pr create").length, 1);
  assert.deepEqual(await w.rows("SELECT action FROM audit WHERE details LIKE '%\"state\":\"started\"%'"), []);
  await w.db.close();
});

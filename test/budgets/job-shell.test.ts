// The round-trip budget of the job shell (src/runner/exec.ts runJobScoped) as a job worker runs a job it claimed: its start from
// the claimed row, its reads of the settings and the tracked repos, the items, counts, progress and cancel looks of its step, then
// its end. The process holds the settings, and its pulse (src/data/jobs/pulse.ts) confirms them, the kill switches included, so on
// Postgres a job that handles a hundred items costs what a job that handles one costs: the write that stores its result and ends it.
// test/budgets/job-pulse.test.ts counts the claim and the pulse too.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { setCallContext } from "../../src/agents/call.ts";
import { connectDb } from "../helpers/raw-db.ts";
import { tmpdir } from "../world-db.ts";
import { expectBudget } from "./budget.ts";

process.env.AUTOCRAFT_EXTRA_STEPS = fileURLToPath(new URL("./job-shell-steps.ts", import.meta.url));
const { runJobScoped } = await import("../../src/runner/exec.ts");
const { JobScope, routeConsoleToJobs } = await import("../../src/runner/job-scope.ts");
routeConsoleToJobs();
const { loadTrackedRepos, settingsReading } = await import("../../src/data/control/index.ts");
const { loadJobItems, loadJobs, openJobPulse } = await import("../../src/data/jobs/index.ts");
const { jobRow } = await import("../../src/runner/jobs.ts");

after(() => setCallContext(null));

test("a job that handles a hundred items costs what a job that handles one costs: on Postgres one write, its end", async () => {
  const { one } = await expectBudget("job shell", async (k) => {
    const file = join(tmpdir("budget-job-shell"), "t.db");
    const db = await connectDb(file);
    await db.run(db.k.insertInto("tracked_repos").values({ name: "app", pipeline: 1 }));
    const now = new Date().toISOString();
    const lease = { holder: "pod-a:1", epoch: 1 };
    const id = Number((await db.get(db.k.insertInto("jobs").values({ step: "shell-probe", params: JSON.stringify({ n: k }), repo: null, requested_by: "op", requested_at: now, state: "running", started_at: now, held_by: lease.holder, hold_epoch: lease.epoch, held_until: new Date(Date.now() + 600_000).toISOString() }).returning("id")))!.id);
    const row = (await jobRow(db, id))!;
    return {
      db, file,
      // The process has other jobs running: its last pulse is recent, and the reading its first one dropped is back.
      warm: async (on) => {
        const other = openJobPulse(on, { id });
        await other.cancelled();
        await other.end();
        await Promise.all([settingsReading(on), loadTrackedRepos(on)]);
      },
      run: async (on) => {
        let log = "";
        const scope = new JobScope(id, (t) => { log += t; }, lease);
        const job = runJobScoped(id, { db: on, scope, deadlineMin: null, row, ends: true });
        assert.equal(await job.done, 0, log);
        scope.end({ cut: false });
        assert.ok(job.recorded(), "its last write ended it");
      },
      close: async () => {
        const row = (await loadJobs(db, [id])).get(id)!;
        assert.equal(Number(row.items), k, "the job's count is stored");
        assert.equal((await loadJobItems(db, [id])).get(id)?.length, k, "and every item it handled");
        await db.close();
      },
    };
  }, { perUnit: 0 });
  // SQLite's statements cost no round trip.
  if (one.roundTrips > 0) assert.ok(one.roundTrips <= 1, `a job costs ${one.roundTrips} round trips, more than its end write`);
});

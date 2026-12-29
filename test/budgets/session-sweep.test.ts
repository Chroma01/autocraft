// The round-trip budget of the session sweep (src/task/session.ts sweepSessions): one read finds the sessions that are due, and one
// write checks them again and ends them with their workspaces and bound calls, whatever their number.
import assert from "node:assert/strict";
import { test } from "node:test";
import { queueWorkspaceCall } from "../../src/build/workspace-call.ts";
import { openRun } from "../../src/data/inference/index.ts";
import { insertSession } from "../../src/data/task/index.ts";
import { sweepSessions } from "../../src/task/session.ts";
import { T0, world } from "../world-db.ts";
import { asJob, expectBudget } from "./budget.ts";

/**
 * Round trips of the whole sweep: five of its own (the read; the write's locks with its second look; its updates; the end of the
 * withdrawn calls' runs; the COMMIT, which carries the wakes and the capacity re-check's row), the job's reading of the settings,
 * and two that apply the re-check once committed.
 */
const TRIPS_MAX = 8;

test("the session sweep ends any number of sessions in one read and one write", async () => {
  let trips = 0;
  await expectBudget("session sweep", async (k) => {
    const w = await (await world()).repo();
    const { db } = w;
    await db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
    const head = "a".repeat(40);
    for (let i = 1; i <= k; i++) {
      await w.pr(i, { head });
      await db.prepare("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('app', ?, 'pr', 'closed', ?)").run(i, T0);
      const ws = Number((await db.get(db.k.insertInto("workspaces")
        .values({ repo: "app", base_sha: head, env_id: "pods", state: "ready", state_at: T0, created_at: T0, updated_at: T0 }).returning("id")))!.id);
      await insertSession(db, { item: { repo: "app", number: i }, form: "push", workspaceId: String(ws), head, lastCallId: null, startedAt: T0 });
      const call = await queueWorkspaceCall(db, { workspaceId: ws, promptId: "workspace.try", promptVersion: "1", model: "opus", tier: "top", effort: "medium", stdin: "x", timeoutSeconds: 600, maxTurns: 50, items: [{ repo: "app", number: i }] });
      const run = await openRun(db, { jobId: null, step: "task", stage: 0, promptId: "workspace.try", promptVersion: "1", provider: "claude", model: "opus", items: [], prompt: new Uint8Array() });
      await db.run(db.k.updateTable("remote_calls").set({ run_id: run }).where("id", "=", call));
    }
    return {
      db, file: w.file,
      run: async (on) => {
        const { value, stats } = await on.meter(() => asJob(on, () => sweepSessions(on, T0)));
        assert.equal(value, k);
        trips = stats.roundTrips;
        const count = async (sql: string) => Number((await w.rows(sql))[0]!.n);
        assert.equal(await count("SELECT count(*) AS n FROM workspaces WHERE state = 'ended'"), k, "every workspace ended");
        assert.equal(await count("SELECT count(*) AS n FROM remote_calls WHERE state = 'failed'"), k, "every bound call is withdrawn");
        assert.equal(await count("SELECT count(*) AS n FROM agent_runs WHERE state = 'failed'"), k, "and its run ended");
      },
    };
  }, { perUnit: 0 });
  assert.ok(trips <= TRIPS_MAX, `${trips} round trips to end 100 sessions`);
});

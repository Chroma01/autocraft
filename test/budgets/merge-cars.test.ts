// The round-trip budget of one repo's merge pass over a train whose cars' CI runs (src/merge/train/pass.ts readCars): the real pass
// with the real car CI (src/merge/train/ci.ts) over a fake `gh`, so every stored run and check goes through the database as in
// production. One pass in which GitHub shows what is stored already, and one in which every car's run and checks changed.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { REPO_SETTINGS, saveSettings } from "../../src/data/control/index.ts";
import { loadCarChecks, loadCarRuns, loadTrain, openBurst, updateCars } from "../../src/data/merge/index.ts";
import { resetPathsForTests, takePaths } from "../../src/db/path-meter.ts";
import type { StatRow } from "../../src/data/jobs/types.ts";
import type { Db } from "../../src/db/index.ts";
import type { ExecResult } from "../../src/github/exec.ts";
import { installFactsDeps } from "../../src/item/facts.ts";
import { runQueue, type MergeAdapter } from "../../src/merge/adapter.ts";
import type { TrainDeps } from "../../src/merge/train/types.ts";
import { forgetTold } from "../../src/merge/train/pass.ts";
import type { Querier } from "../../src/mirror.ts";
import { mergeStep } from "../../src/runner/core-steps.ts";
import { queuedSetup } from "../helpers/queue-world.ts";
import { T0, T1, tmpdir } from "../world-db.ts";
import { asJob, expectBudget } from "./budget.ts";

const AT = new Date(T1).toISOString();
const MAIN = "m".repeat(40);
const tipOf = (i: number): string => `${i}`.padEnd(40, "c");
/** Round trips of the repo's pass on Postgres, whatever the number of cars. */
const SAME_TRIPS = 4;
/** The same when every car's runs and checks changed. */
const CHANGED_TRIPS = 5;

afterEach(() => { installFactsDeps({}); forgetTold(); });

/** A `gh` whose every car tip has one run going with two checks, `done` of them finished. */
function gh(state: { done: number }) {
  const ok = (v: unknown): ExecResult => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
  const idOf = (sha: string): number => Number(/^\d+/.exec(sha)![0]);
  return async (_cmd: string, args: string[]): Promise<ExecResult> => {
    const path = args[1] ?? "";
    const runs = /actions\/runs\?head_sha=(\w{40})/.exec(path);
    if (runs) return ok({ workflow_runs: [{ id: idOf(runs[1]!), name: "CI", workflow_id: 1, event: "pull_request", status: "in_progress", conclusion: null, head_sha: runs[1], created_at: T0, run_started_at: state.done ? T0 : null }] });
    const checks = /commits\/(\w{40})\/check-runs/.exec(path);
    if (checks) {
      return ok({ check_runs: ["build", "test"].map((name, i) => ({ name, status: i < state.done ? "completed" : "in_progress", conclusion: i < state.done ? "success" : null,
        started_at: T0, completed_at: i < state.done ? T0 : null, details_url: `https://github.com/o/app/actions/runs/${idOf(checks[1]!)}/job/1` })) });
    }
    if (/commits\/\w{40}\/status/.test(path)) return ok({ statuses: [] });
    if (/actions\/runs\/\d+\/jobs/.test(path)) return ok({ jobs: [{ name: "test", status: "in_progress", conclusion: null }] });
    if (path.includes("/rules/branches/")) return ok([]);
    return { code: 1, stdout: "", stderr: "HTTP 404: Not Found" };
  };
}

/** PRs 1..n of "app" queued, each in an open car of its own, stacked on the default branch, CI going since T0. */
async function trainOf(db: Db, n: number): Promise<void> {
  const cars = await openBurst(db, Array.from({ length: n }, (_, i) => ({
    repo: "app", base: i ? tipOf(i) : MAIN, tip: tipOf(i + 1), below: null, root: MAIN, state: "open" as const, members: [{ number: i + 1, head: `${i + 1}`.padEnd(40, "a"), resolved: false }],
  })), T0, "t");
  await updateCars(db, "app", cars.map((c, i) => ({ id: c.id, at: T0, set: { pr: { number: 9000 + i, url: `https://github.com/o/app/pull/${9000 + i}` }, fork: "bot/app", prAt: T0 } })));
}

const noWrites = async () => ({ ok: true as const, result: null });

for (const changes of [false, true]) {
  test(`one repo's merge pass over cars whose CI runs costs the same for 1 car and for many, when ${changes ? "every car's checks changed" : "nothing changed"}`, async () => {
    const passes: StatRow[] = [];
    await expectBudget(`merge pass over cars, ${changes ? "all changed" : "nothing changed"}`, async (k) => {
      forgetTold();
      const w = await queuedSetup(k);
      await saveSettings(w.db, [{ key: REPO_SETTINGS.mergeCheck.name, repo: "app", value: null }], "test");
      await trainOf(w.db, k);
      const state = { done: 0 };
      const train: TrainDeps = { exec: gh(state), querier: {} as Querier, now: () => new Date(T1), root: tmpdir("merge-cars-git"), mainHead: async () => MAIN };
      const merge: MergeAdapter = { run: (db, repo, job, apply, o) => runQueue(db, repo, job, { train, log: () => {}, ...(apply ? { apply } : {}), ...(o?.applied ? { applied: o.applied } : {}), ...(o?.kept ? { kept: o.kept } : {}), ...(o?.takeOver ? { takeOver: o.takeOver } : {}), ...(o?.held ? { held: true } : {}) }) };
      const pass = (db: Db, at: string) => asJob(db, () => mergeStep(db, at, { querier: null, merge, send: noWrites }));
      return {
        db: w.db, file: w.file,
        // The first pass accepts the default branch head, stores every car's first reading and tells every place.
        warm: async () => { await pass(w.db, AT); if (changes) state.done = 1; },
        run: async (on) => {
          resetPathsForTests();
          await pass(on, new Date(Date.parse(AT) + 120_000).toISOString());
          const row = takePaths().find((r) => r.scope === "merge:app");
          assert.equal(row?.calls, 1, "the job runs one pass of the repo's lane");
          passes.push(row!);
          const cars = (await loadTrain(w.db, "app")).cars;
          assert.equal(cars.length, k, "every car stays in the train");
          const stored = await loadCarChecks(w.db, cars.map((c) => c.id));
          assert.ok(cars.every((c) => stored.get(c.id)?.filter((x) => x.conclusion === "success").length === state.done), "every car's checks are stored as GitHub shows them");
          assert.equal((await loadCarRuns(w.db, "app", T0)).filter((r) => (r.startedAt !== null) === (state.done > 0)).length, k, "and its run");
        },
      };
    }, { perUnit: 0 });
    for (const p of passes) {
      console.log(`merge pass over cars (${changes ? "all changed" : "nothing changed"}): ${p.statements} statements, ${p.round_trips} round trips`);
      assert.ok(p.round_trips <= (changes ? CHANGED_TRIPS : SAME_TRIPS), `one repo's pass: ${p.round_trips} round trips`);
    }
  });
}

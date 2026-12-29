// A repo whose PRs wait in the merge queue, and the real merge pass over them: the fixtures of test/effects-job.test.ts and of
// the merge-pass budget (test/budgets/merge-pass.test.ts).
import { createEnv } from "../../src/build/envs.ts";
import { AUTO_RULE } from "../../src/item/contract.ts";
import { installFactsDeps } from "../../src/item/facts.ts";
import type { Db } from "../../src/db/index.ts";
import type { Exec } from "../../src/github/exec.ts";
import { githubCarCi } from "../../src/merge/train/ci.ts";
import { runQueue, type ApplyMergeEvent, type MergeAdapter } from "../../src/merge/adapter.ts";
import { addAudit, setRepoSwitches } from "../../src/data/control/index.ts";
import { openBurst, saveMainMark, updateCars } from "../../src/data/merge/train.ts";
import type { RebuildOptions } from "../../src/merge/train/outside.ts";
import { quietText } from "../../src/merge/train/quiet.ts";
import type { CarCi, TrainDeps } from "../../src/merge/train/types.ts";
import type { Querier } from "../../src/mirror.ts";
import { T0, tmpdir, world, type World } from "../world-db.ts";

/** The default branch head of these worlds. */
const MAIN = "e".repeat(40);

/** Tracked repo "app" with its merge check on and PRs 1..n approved for merge and queued, the item core on. */
export async function setup(n: number): Promise<World> {
  const w = await (await world()).repo();
  installFactsDeps({ sensitive: async () => ({ reasons: [], mergeBase: "b".repeat(40) }) });
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1'), ('merge_check:app', 'on')").run();
  for (let i = 1; i <= n; i++) {
    const head = `${i}`.padEnd(40, "a");
    await w.pr(i, { head });
    await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = ?").run(i);
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, wait_detail, merge_head, merge_mode, merge_queued_at, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', 'merge', ?, ?, ?, 'ci', 'queue:app', ?, ?, ?, 'direct', ?, ?)`).run(i, AUTO_RULE, T0, head, T0, JSON.stringify({ head, running: 0, total: 1 }), head, T0, T0);
    // Queued at its head after its other reviewers' open findings were read there: none.
    await w.db.prepare("INSERT INTO outside_reads (repo, number, head, read_at, open, failures) VALUES ('app', ?, ?, ?, '[]', 0)").run(i, head, T0);
  }
  return w;
}

/**
 * Repo "app" with PRs 1..n queued as setup() has them, approved by a maintainer, whose final review covers each head, in a repo
 * with a workspace environment: next() keeps each in the queue after the train tells it its place, so a later pass sees it again.
 */
export async function queuedSetup(n: number): Promise<World> {
  const w = await setup(n);
  await w.db.prepare("UPDATE item_state SET approved_by = 'maint' WHERE repo = 'app'").run();
  for (let i = 1; i <= n; i++) {
    await w.db.prepare(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, created_at, ended_at)
      VALUES ('app', ?, 'review', 'final', 0, '{}', ?, 'done', 'replied', ?, ?)`).run(i, `${i}`.padEnd(40, "a"), T0, T0);
  }
  await createEnv(w.db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test" } }, "op");
  return w;
}

/**
 * The train's outside world for the real merge pass (runQueue and the train, src/merge/adapter.ts): the default branch head reads,
 * nothing else does, so no car is built, the close rule waits (the clock is at the PRs' approval) and every queued PR is told its
 * place, as a `car-place` event.
 */
export function trainDeps(): TrainDeps {
  const ci: CarCi = {
    start: async () => ({ ok: false, error: "not in this test" }),
    read: async () => { throw new Error("not in this test"); },
    failing: async () => [],
    rerunFailed: async () => "used" as const,
    cancel: async () => true,
    close: async () => {},
    tipGreen: async () => ({ green: false, why: "not in this test", pending: true }),
  };
  return {
    exec: async () => ({ code: 1, stdout: "", stderr: "not in this test" }), querier: {} as Querier, now: () => new Date(T0), root: tmpdir("effects-job-git"),
    mainHead: async () => MAIN, ci,
  };
}

/**
 * queuedSetup of one PR, and `k` cars that ended ten minutes before the pass, each with its branch and PR handed over to a car that
 * landed since and a run at its tip that was sent a cancel then:
 * `exec` is a GitHub on which every one of those runs is still open, and `sent` the force-cancels it got.
 */
export async function endedRunsSetup(k: number): Promise<World & { exec: Exec; sent: string[] }> {
  const w = await queuedSetup(1);
  const at = new Date(Date.parse(T0) - 10 * 60_000).toISOString();
  const tips = Array.from({ length: k }, (_, i) => `${i + 1}`.padStart(8, "0").padEnd(40, "c"));
  const cars = await openBurst(w.db, tips.map((tip) => ({ repo: "app", base: MAIN, tip, below: null, root: MAIN, members: [{ number: 1, head: "1".padEnd(40, "a"), resolved: false }] })), at, "test");
  await updateCars(w.db, "app", cars.map((c) => ({ id: c.id, at, set: { fork: "org/app", state: "superseded" as const, branchGone: true } })));
  await addAudit(w.db, tips.map((head, i) => ({ login: "batch", action: "ci-cancel", target: `app:${head.slice(0, 8)}`, at, details: { run: i + 1, head, state: "done" } })));
  const sent: string[] = [];
  const exec: Exec = async (_cmd, args) => {
    const path = args.find((a) => a.startsWith("repos/")) ?? "";
    const head = /head_sha=([0-9a-f]{40})/.exec(path)?.[1];
    if (!head) sent.push(path);
    return { code: 0, stdout: head ? JSON.stringify({ workflow_runs: [{ id: tips.indexOf(head) + 1, head_sha: head, status: "queued" }] }) : "{}", stderr: "" };
  };
  return Object.assign(w, { exec, sent });
}

/**
 * The real merge pass as mergeStep's merge dep; `told` counts the `car-place` events it applies, by PR number. With `exec`, the runs of
 * ended cars are ended on that GitHub.
 */
export function trainMerge(exec?: Exec): MergeAdapter & { told: Map<number, number> } {
  const base = trainDeps();
  const trainOn = (db: Db): TrainDeps => (exec ? { ...base, ci: { ...base.ci!, endRuns: githubCarCi(db, { ...base, exec }).endRuns! } } : base);
  const told = new Map<number, number>();
  const counted = (apply: ApplyMergeEvent): ApplyMergeEvent => async (e) => {
    if (e.kind === "car-place") told.set(e.item.number, (told.get(e.item.number) ?? 0) + 1);
    await apply(e);
  };
  return { told, quiet: (db, repo) => quietText(db, repo, base.querier), run: (db, repo, job, apply, o) => runQueue(db, repo, job, { train: trainOn(db), log: () => {}, ...(apply ? { apply: counted(apply) } : {}), ...(o?.applied ? { applied: o.applied } : {}), ...(o?.kept ? { kept: o.kept } : {}), ...(o?.takeOver ? { takeOver: o.takeOver } : {}), ...(o?.timeUp ? { timeUp: o.timeUp } : {}), ...(o?.held ? { held: true } : {}) }) };
}

/** The clock of the rebuild world's pass: a while after its PRs were approved and its car started. */
const REBUILT_AT = new Date(Date.parse(T0) + 30 * 60_000);

/**
 * queuedSetup of PRs 1..k + 1, all in one car whose CI runs, of which the last has left the merge queue: the next pass rebuilds the car
 * with the other k.
 */
export async function rebuildSetup(k: number): Promise<World> {
  const w = await queuedSetup(k + 1);
  const at = new Date(T0).toISOString();
  const members = Array.from({ length: k + 1 }, (_, i) => ({ number: i + 1, head: `${i + 1}`.padEnd(40, "a"), resolved: false }));
  const [car] = await openBurst(w.db, [{ repo: "app", base: MAIN, tip: "c".repeat(40), below: null, root: MAIN, members, state: "open" }], at, "test");
  await updateCars(w.db, "app", [{ id: car!.id, at, set: { pr: { number: 9000, url: "https://example.test/pr/9000" }, fork: "org/app", prAt: at } }]);
  await saveMainMark(w.db, "app", { sha: MAIN, by: "train", at });
  for (const m of members) await w.db.prepare("UPDATE item_state SET wait_ref = ?, wait_detail = ? WHERE repo = 'app' AND number = ?").run(`batch:${car!.id}`, JSON.stringify({ head: m.head, running: 0, total: 1, batch: car!.id }), m.number);
  await w.db.prepare("UPDATE item_state SET state = 'idle', goal = NULL, wait_kind = NULL, wait_ref = NULL, wait_since = NULL, wait_detail = NULL, merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL WHERE repo = 'app' AND number = ?").run(k + 1);
  return w;
}

/**
 * The real merge pass over a rebuildSetup world as mergeStep's merge dep: the car's CI runs, a rebuilt car merges every PR cleanly and
 * its CI starts. `told` counts the events it applies by kind.
 */
export function rebuildMerge(): MergeAdapter & { told: Map<string, number> } {
  const base = trainDeps();
  const ci: CarCi = {
    ...base.ci!,
    start: async () => ({ ok: true, pr: { number: 9001, url: "https://example.test/pr/9001" }, fork: "org/app", at: REBUILT_AT.toISOString() }),
    read: async () => ({ state: "pending", runs: [], first: null, at: REBUILT_AT.toISOString(), ended: false }),
  };
  const train: TrainDeps = { ...base, ci, now: () => REBUILT_AT, exec: async () => ({ code: 0, stdout: "", stderr: "" }) };
  const rebuild: RebuildOptions = {
    who: { name: "bot", email: "bot@example.test" },
    build: async (_git, i) => ({ tip: "d".repeat(40), merged: i.prs.map((p) => ({ ...p, commit: `m${p.number}`, resolved: false })), unresolved: [], later: [] }),
  };
  const told = new Map<string, number>();
  const counted = (apply: ApplyMergeEvent): ApplyMergeEvent => async (e) => {
    told.set(e.kind, (told.get(e.kind) ?? 0) + 1);
    await apply(e);
  };
  return { told, run: (db, repo, job, apply, o) => runQueue(db, repo, job, { train, failure: { rebuild }, log: (l) => { if (process.env.LOG) console.log(l); }, ...(apply ? { apply: counted(apply) } : {}), ...(o?.applied ? { applied: o.applied } : {}), ...(o?.kept ? { kept: o.kept } : {}), ...(o?.takeOver ? { takeOver: o.takeOver } : {}), ...(o?.held ? { held: true } : {}) }) };
}

/** The merge job of a landSetup world, which runs: a landing asks for its lane before the push. */
export const LAND_JOB = { id: 1, resumes: 0 };

/** queuedSetup of PRs 1..k in one car, whose CI is green: the next pass, of LAND_JOB, lands it. */
export async function landSetup(k: number): Promise<World> {
  const w = await queuedSetup(k);
  const at = new Date(T0).toISOString();
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('pipeline_enabled', '1') ON CONFLICT (key) DO UPDATE SET value = '1'").run();
  await w.db.prepare("INSERT INTO jobs (id, step, params, requested_by, requested_at, state, started_at) VALUES (?, 'merge', '{}', 'core', ?, 'running', ?)").run(LAND_JOB.id, at, at);
  await setRepoSwitches(w.db, [{ repo: "app", on: true }], "op");
  await w.db.prepare("UPDATE tracked_repos SET fix_on = 1, merge_on = 1 WHERE name = 'app'").run();
  const members = Array.from({ length: k }, (_, i) => ({ number: i + 1, head: `${i + 1}`.padEnd(40, "a"), resolved: false }));
  const [car] = await openBurst(w.db, [{ repo: "app", base: MAIN, tip: "c".repeat(40), below: null, root: MAIN, members, state: "open" }], at, "test");
  await updateCars(w.db, "app", [{ id: car!.id, at, set: { pr: { number: 9000, url: "https://example.test/pr/9000" }, fork: "org/app", prAt: at } }]);
  await saveMainMark(w.db, "app", { sha: MAIN, by: "train", at });
  for (const m of members) await w.db.prepare("UPDATE item_state SET wait_ref = ?, wait_detail = ? WHERE repo = 'app' AND number = ?").run(`batch:${car!.id}`, JSON.stringify({ head: m.head, running: 0, total: 1, batch: car!.id }), m.number);
  return w;
}

/** The real merge pass over a landSetup world as mergeStep's merge dep: the car is green and its push goes through. `told` as rebuildMerge's. */
export function landMerge(): MergeAdapter & { told: Map<string, number> } {
  const base = trainDeps();
  const at = REBUILT_AT.toISOString();
  const ci: CarCi = { ...base.ci!, read: async () => ({ state: "green", runs: [], first: null, at, ended: true }) };
  const querier = {
    query: async (q: string, vars?: { number?: number }) => {
      if (q.includes("latestOpinionatedReviews")) return { repository: { pullRequest: { reviewDecision: null, latestOpinionatedReviews: { totalCount: 0, nodes: [] } } } };
      if (q.includes("reviewThreads")) return { repository: { pullRequest: { reviews: { nodes: [] }, reviewThreads: { nodes: [] } } } };
      const numbers = [...q.matchAll(/pullRequest\(number: (\d+)\)/g)].map((m) => Number(m[1]));
      return { repository: Object.fromEntries((numbers.length ? numbers : [vars!.number!]).map((n) => [`pr${n}`, { number: n, state: "OPEN", isDraft: false, headRefOid: `${n}`.padEnd(40, "a"), mergeable: "MERGEABLE", maintainerCanModify: false }])) };
    },
    spent: 0, remaining: 5000,
  } as unknown as Querier;
  const exec: TrainDeps["exec"] = async (_cmd, args) => ({ code: 0, stdout: args.some((a) => a.includes("/check-runs")) ? JSON.stringify({ id: 70 }) : "", stderr: "" });
  const train: TrainDeps = { ...base, ci, querier, exec, now: () => REBUILT_AT, writer: { mint: async () => "installation-token" }, permission: async () => ({ kind: "ok", permission: "write" }) };
  const told = new Map<string, number>();
  const counted = (apply: ApplyMergeEvent): ApplyMergeEvent => async (e) => {
    told.set(e.kind, (told.get(e.kind) ?? 0) + 1);
    await apply(e);
  };
  return { told, run: (db, repo, job, apply, o) => runQueue(db, repo, job, { train, log: (l) => { if (process.env.LOG) console.log(l); }, ...(apply ? { apply: counted(apply) } : {}), ...(o?.applied ? { applied: o.applied } : {}), ...(o?.kept ? { kept: o.kept } : {}), ...(o?.takeOver ? { takeOver: o.takeOver } : {}), ...(o?.held ? { held: true } : {}) }) };
}

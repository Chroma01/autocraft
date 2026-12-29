// The item core's schedule (core v2): the runner queues the core's jobs from its tick, while the core_v2 setting is on and
// whatever the pipeline switch says (the switches gate only automatic work, which the facts read). One `item` job when a
// wait comes due by time, new code is to release faults or a layer's health check is due; one `merge` job per repo whose merge lane
// is due (a merge wake, or the poll of a merge queue or car: CI and mergeable state move outside AutoCraft); one `ci-read` job when
// a PR's CI read is due, at most once a minute; one `effects` job when other writes are due; one `status`
// job once a merge, CI read or effects job that acted, failed, was cancelled or was resumed has ended since the last one, or a row changed
// since (at most once a minute for those alone), or the last one failed (after a minute); a `sweep` job every SWEEP_EVERY_MS, and at once
// when new code runs; a `repair` job when a repair batch is due or pull requests wait for one (src/repair); an `estimates` job every ESTIMATES_EVERY_MS (src/sched/estimates.ts); and one `task` job per task a
// Task Runner may take now, with the login the routing bound it to, or whose run is open.
import type { Db } from "../db/index.ts";
import { enqueueJobs, loadLastJobPerStep, loadLiveJobs, loadSweepVersion, saveSweepVersion, type NewJob } from "../data/jobs/index.ts";
import { SWEEP_EVERY_MS } from "../item/sweep.ts";
import { CI_READ_MS, ciReadWork } from "../item/ci-poll.ts";
import { ESTIMATES_EVERY_MS } from "../sched/estimates.ts";
import { REPAIR_EVERY_MS, repairWork } from "../repair/run.ts";
import { CORE_USER, coreOn, effectsWork, itemWork, scheduleMerges, statusDue, taskWork } from "./core-steps.ts";
export { CORE_USER, QUEUE_POLL_MS } from "./core-steps.ts";
import { codeVersion } from "./core-health.ts";
import { APPROVED_LANE } from "./steps.ts";

/** Least time between two CI read jobs (src/item/ci-poll.ts). */
export { CI_READ_MS };

/** Queues the core's due jobs; returns how many were queued. `version` is the running code's (codeVersion when absent). */
export async function scheduleCore(db: Db, nowMs: number = Date.now(), version?: string): Promise<number> {
  if (!(await coreOn(db))) return 0;
  const now = new Date(nowMs).toISOString();
  const live = await loadLiveJobs(db);
  const has = (step: string) => live.some((j) => j.step === step);
  const last = await loadLastJobPerStep(db, ["ci-read", "effects", "status", "sweep", "repair", "estimates"]);
  const ago = (step: string) => {
    const at = last.get(step)?.requested_at;
    return at ? nowMs - Date.parse(at) : Infinity;
  };
  const jobs: NewJob[] = [];
  const job = (step: string, params: Record<string, unknown> = {}, repo: string | null = null) => jobs.push({ step, params, repo, by: CORE_USER });

  if (!has("item") && (await itemWork(db, now))) job("item");
  const merges = await scheduleMerges(db, now);
  if (!has("ci-read") && ago("ci-read") >= CI_READ_MS && (await ciReadWork(db, now))) job("ci-read");
  if (!has("effects") && (await effectsWork(db, now))) job("effects");
  if (!has("status") && await statusDue(db, nowMs, last.get("status"))) job("status");
  // New code re-runs every swept item at once: a reducer change can change the wait of an item no event will touch. Once per
  // version, whatever that sweep's outcome, so a failing sweep is not queued again on every tick.
  let newVersion: string | null = null;
  if (!has("sweep")) {
    const v = version ?? codeVersion();
    if ((await loadSweepVersion(db)) !== v) newVersion = v;
    if (newVersion !== null || ago("sweep") >= SWEEP_EVERY_MS) job("sweep");
  }
  if (!has("repair") && ago("repair") >= REPAIR_EVERY_MS && (await repairWork(db, nowMs))) job("repair");
  if (!has("estimates") && ago("estimates") >= ESTIMATES_EVERY_MS) job("estimates");
  const taken = new Set(live.filter((j) => j.step === "task").map((j) => taskOfParams(j.params)));
  for (const { task: t, login } of await taskWork(db, now)) {
    if (taken.has(t.id)) continue;
    job("task", { repo: t.item.repo, number: t.item.number, task: t.id, lane: APPROVED_LANE, ...(login !== null && { login }) }, t.item.repo);
  }
  if (!jobs.length) return merges;
  const queued = (await enqueueJobs(db, jobs)).queued.size;
  if (newVersion !== null) await saveSweepVersion(db, newVersion);
  return merges + queued;
}

function taskOfParams(params: string): number | null {
  try {
    const t = (JSON.parse(params) as { task?: unknown }).task;
    return typeof t === "number" ? t : null;
  } catch {
    return null;
  }
}

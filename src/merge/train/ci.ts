// The GitHub side of a car's CI: the integration branch and PR that start it, reading runs and jobs while they run (the first failed
// job counts before the run ends), reruns, cancels, and the tip-green check on the exact commit that a landing requires.
//
// Green is strict: every check, status and workflow run read on the exact commit has ended, none failed, was cancelled or went
// stale, every check the default branch's rules require reported and passed (skipped or neutral passes, as on GitHub: a path-filtered
// job), and at least one check succeeded. In a repo whose CI AutoCraft runs, its AutoCraft CI check is expected on the commit as
// well: green waits for it, and only its success passes. A workflow run is judged by its newest run per workflow and event, so a run that a newer one of the same workflow
// replaced does not count; a run whose jobs were all skipped replaces none that ran. The repo's optional checks and AutoCraft's own merge
// check play no part. In a repo with no CI, AutoCraft's build and test of the tip is the check (src/merge/no-ci.ts).
//
// A tip no pull request workflow ran on is one its CI did not report on (`none`), whatever other checks say (a review bot's, a code
// scan's, a workflow whose jobs were all skipped): neither green nor red. Only in a repo whose workflow files show that it runs none
// (pr-workflows.ts) do the other checks decide. GitHub starts no pull request CI on a PR that conflicts with its base, and every car's PR
// has the default branch as its base: such a reading says whether GitHub finds that conflict (`conflicts`), and the pass rebuilds the
// car or lets it wait (pass.ts readCars).
import { recalledRequired, rememberRequired, REQUIRED_KEEP_MS, UNREAD_KEEP_MS, type RequiredReading } from "../required-checks.ts";
import { cancelTasks, ciRunKey, loadCiRunsAt, loadTasks, type CiConclusion, type CiRunRow, type TaskRecord } from "../../data/build/index.ts";
import { CI_CHECK_NAME, ciRepos, rerunCi } from "../../autoci/index.ts";
import { loadItemRows } from "../../data/item/index.ts";
import { carRunsEnded, carStartsBegun, carStartsEnded, leftTipsRead, loadCarChecks, loadCarRuns, loadCars, loadPrHeadFailures, loadBatches, loadRunApprovals, markCarRunsEnded, markRereads, MERGE_LANE_LEASE_MS, MergeLaneLost, recordCars, RUNS_DENIED, savePrHeadFailures, saveRunResults, tipBuildPassed, updateCars, type BatchView, type CarPatch, type CarRecord, type CarWithRuns, type CheckFailures, type RunCancel, type RunResult } from "../../data/merge/index.ts";
import type { Db } from "../../db/index.ts";
import { cloneTask, createTask, TERMINAL, warmKeyOf } from "../../build/tasks.ts";
import { outcomeOf } from "../../build/outcome.ts";
import { buildTestPlanOf, repoToolchain, type ToolchainChoice } from "../../build/toolchain-choice.ts";
import { ownPrSelect } from "../../github/adopt.ts";
import { failReason, type Exec } from "../../github/exec.ts";
import { branchOf, findFork, forkOf } from "../../github/fork.ts";
import { ownLogins } from "../../github/identity.ts";
import { guardRepo, liveOf, type GuardedRepo } from "../../github/guard.ts";
import { pipelineActor } from "../../github/pipeline-account.ts";
import { readHeads } from "../../github/pr-checks.ts";
import { isRateLimited, rateLimited, refusedWrite } from "../../github/unsent.ts";
import { beginGroup, endGroup, ghCancelOwnRuns, ghCancelRuns, ghClosePr, ghEditBatchPr, ghForceCancelRuns, ghOpenPr, ghRerunMainFailed, inGroup, openRunsAt, plannedWrite, pushOwnBranch, readJobRun, runEnding, type RunEnding, type Writer } from "../../github/write.ts";
import { AUTO_RULE, ciReportBoundMs, MERGE_CHECK_NAME, type By, type FailingTest, type ItemRow } from "../../item/contract.ts";
import { headFailures, readHead, UNREAD_BOUND_MS, type HeadRead } from "../../mainci/no-new.ts";
import { optionalChecks } from "../../optional-checks.ts";
import { optionalMatcher } from "../../core/optional-checks.ts";
import { repoDisabledText } from "../../core/scope.ts";
import { loadCoreOn, loadRepoGuards, trainBreak, type AlongWrite } from "../../data/control/index.ts";
import { ghNameOf, ownerOf, slugOf } from "../../owners.ts";
import { JobEndedError } from "../../runner/job-scope.ts";
import { CAR_BUILD_MAX_MS, CAR_BUILD_RETRY_MIN } from "../../stages/registry.ts";
import { hasKnownBuild } from "../../task/build-check.ts";
import type { JobStep } from "../../task/ci-logs.ts";
import { checkedOut, failedInSetup } from "../../task/ci-triage.ts";
import { BatchGit } from "../batch-git.ts";
import { MAX_BUILD_TRIES, updateBatch } from "../batch-store.ts";
import { approveBatchRuns, STALE_RUNS_NOTE } from "../ci-approval.ts";
import { repoHasNoCi } from "../no-ci.ts";
import { prTriggersAt, type PrTrigger } from "./pr-workflows.ts";
import { ENDED_RUNS, takeStoredCi, type FirstReads } from "./reads.ts";
import { carMembers, carVerdicts, mayRide } from "./riding.ts";
import type { Car, CarCheck, CarCi, CarCiReading, CarCiState, CarRun, CarStart, FirstFailure, OwnCi, RerunStart, SetupFailures, StartAllOptions, TipGreen, TrainDeps } from "./types.ts";

/** The audit login of the train's CI writes (the login of the cars' `batch-start` rows). */
const ACTOR = "batch";
/**
 * GitHub's refusal of a rerun that asking again does not change: the run is too old, or its workflow is gone or disabled. gh's own
 * "cannot be rerun" stands before any HTTP 403 of the rerun call, a rate limit's too, so it alone says nothing.
 */
export const FINAL_RERUN_REFUSAL = /cannot be re-?tried|over a month|too old|workflow file .*(deleted|not found)|workflow is disabled/i;
/**
 * How long, from a red car's first refused try, a rerun GitHub refused without a final refusal is asked again, pass after pass. Past it
 * the refusal counts as the rerun used, so the car is split or ejected instead of waiting on a refusal that does not clear.
 */
export const RERUN_REFUSED_MAX_MS = 30 * 60_000;

/**
 * How long a car's end, a cancel of its runs and a force-cancel each get to end the runs before the next step (endRuns). GitHub wants a
 * force-cancel only for a run its cancel does not end; a job that heeds the cancel stops within about 10 seconds.
 */
export const RUN_END_GRACE_MS = 30_000;
/** How long one GitHub call of endRuns may take: the pass, and a landing in it, waits for it. */
const RUN_END_CALL_MS = 10_000;

/** The ends of an AutoCraft CI run that a car's rerun runs again. */
const OWN_CI_RERUN: ReadonlySet<CiConclusion> = new Set(["failure", "timed_out", "cancelled"]);
/** start() refuses with this when a member is no longer open at its car head: the car is rebuilt without it, not retried. */
export const MEMBER_LEFT = "a PR in the car was closed, merged, pushed to or turned into a draft";
/** start() refuses with this when a control ended the car while its PR was being opened; the PR is closed again. */
export const CAR_ENDED = "the car ended while its PR was opened";
/** start() refuses with this when a member is no longer in the merge queue at its car head, or the repo's writes are refused. */
export const NOT_GRANTED = "not every PR in the car is in the merge queue at its car head";
/**
 * start() refuses with this when the car's tip is not in the git cache: the car is built again on its base (the same tip) and started
 * once more, and rebuilt only when that cannot be done or still misses the tip (pass.ts startPending).
 */
export const TIP_MISSING = "the car's tip is not in the git cache";
/** The summary start of a red car whose failure went to the triage session (src/merge/train/failure.ts case 5); the queue view reads it. */
export const CAR_FIX_NOTE = "its CI failed and the log traces to no PR; a model session triages it in a workspace";
/** The summary start of a car whose CI was cancelled while a car below it is red (failure.ts pauseAbove); it is rebuilt after. */
export const PAUSED_NOTE = "its CI was cancelled while a car below it is red";
/** Whether the car's CI was cancelled for a red car below it (failure.ts pauseAbove). */
export const isPaused = (car: Pick<Car, "summary">): boolean => !!car.summary?.startsWith(PAUSED_NOTE);
/** Whether the car waits for its model triage or is paused for one: the triaged PR is out of the queue while its CI fix task runs. */
export const heldForTriage = (car: Car): boolean => isPaused(car) || (car.fixAt !== null && !!car.summary?.startsWith(CAR_FIX_NOTE));
/** The summary of a car a required check never reports on: the repository's checks, not a PR, hold it. */
export const UNREPORTED_NOTE = "a required check never reports on merge cars; the car waits for the repository's checks";
/** The job a no-CI repo's tip build fails as (FirstFailure.job, prefix). */
export const TIP_BUILD_JOB = "AutoCraft tip build";

const PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/(\d+)$/;
const oneLine = (s: string, n = 300): string => s.replace(/\s+/g, " ").trim().slice(0, n);
const textOf = (e: unknown): string => oneLine(String((e as Error).message ?? e));

/** A GitHub login as it may be named in a PR text; anything else (not a login) is not named. */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;

/**
 * Who approved a car member for merge, as its integration PR lists it: by whom (the automatic merge rule, or a login without an @,
 * so nobody is notified), on which surface, and the date. Empty with no approval.
 */
export function approvalText(by: By | null): string {
  if (!by) return "";
  const date = /^\d{4}-\d{2}-\d{2}/.exec(by.at)?.[0];
  const when = date ? `, ${date}` : "";
  if (by.login === AUTO_RULE || by.via === "auto") return `: approved for merge by the automatic merge rule${when}`;
  const who = LOGIN.test(by.login) ? ` by ${by.login}` : "";
  return `: approved for merge${who} (${by.via})${when}`;
}

// ---- what the tip reports, and the pure judgement --------------------------------

/** A check run on the tip (one job of an Actions run, or another app's check). `runId`: its Actions run, when it is one. */
export type TipCheck = { name: string; status: string; conclusion: string | null; at: string | null; runId: number | null; startedAt?: string | null; url?: string | null };
/** A commit status on the tip (the newest per context). */
export type TipStatus = { context: string; state: string; at: string | null; createdAt?: string | null; url?: string | null };
/** A workflow run on the tip. `key`: the workflow and event it runs for; the newest run per key decides. */
export type TipRun = { id: number; name: string; key: string; event: string; status: string; conclusion: string | null; createdAt: string; startedAt: string | null; completedAt: string | null };
/** A job of a workflow run (its newest attempt). */
export type TipJob = { name: string; status: string; conclusion: string | null; at: string | null; startedAt?: string | null; steps?: JobStep[] };
export type TipFacts = { sha: string; checks: TipCheck[]; statuses: TipStatus[]; runs: TipRun[]; jobs: ReadonlyMap<number, TipJob[]> };
/**
 * `optional`: whether a check is on the repo's optional list (optionalMatcher: exact names and `*` prefixes); `required`: checks the
 * default branch's rules require (null: the rules could not be read); `expected`: checks that must end in success on the tip whatever
 * the other lists say (AutoCraft CI in a repo whose CI AutoCraft runs): one not created yet keeps the tip pending; `workflows`: whether
 * the rules require a workflow of another repo to pass, which GitHub then runs on every PR (null: the rules could not be read).
 */
export type TipRules = { optional: (name: string) => boolean; required: ReadonlySet<string> | null; expected?: readonly string[]; workflows?: boolean | null };
/**
 * The tip as judged: its state, its first failed job, and why it is not green (null when it is). `ended`: everything that counts has
 * ended (no check, status or run still going, none waiting for approval, every required check reported); a failed tip may not have.
 * `untested`: a `none` tip on which checks did report and ended well, but no pull request workflow ran: at least one of them succeeded
 * (`passed`), or all were skipped or neutral (`skipped`). `setup`: a failed tip's failures, when a job of it failed in its setup.
 */
export type TipJudgement = { state: CarCiState; first: FirstFailure | null; why: string | null; ended: boolean; unreported?: string[]; untested?: "passed" | "skipped"; setup?: SetupFailures };

/** Results of an ended check, job or run that pass: skipped and neutral pass too, also for a required check (a path-filtered job). */
export const PASSED: ReadonlySet<string> = new Set(["success", "skipped", "neutral"]);
/** Results of an ended check that failed (a cancelled one did not fail: it was stopped). */
const FAILED_RESULTS = new Set(["failure", "timed_out", "startup_failure"]);
const APPROVAL = "action_required";
const awaitsApproval = (r: { status: string; conclusion: string | null }): boolean => r.status === APPROVAL || r.conclusion === APPROVAL;

/**
 * The run that counts per workflow and event: the newest, since a new run on the same commit replaces the older one. A run whose jobs
 * were all skipped (GitHub ends it `skipped`) replaces none that ran or runs: a label added to the PR starts such a run beside the real one.
 */
export function latestRuns(runs: readonly TipRun[]): TipRun[] {
  const by = new Map<string, TipRun>();
  for (const r of runs) {
    const prev = by.get(r.key);
    const newer = !prev || r.createdAt > prev.createdAt || (r.createdAt === prev.createdAt && r.id > prev.id);
    const skipped = r.conclusion === "skipped", prevSkipped = !prev || prev.conclusion === "skipped";
    if (skipped === prevSkipped ? newer : prevSkipped) by.set(r.key, r);
  }
  return [...by.values()];
}

/**
 * The failed checks `failed` of a tip, split into those that say nothing about the car's code and the rest; null when no job failed in
 * its setup (ci-triage.ts failedInSetup). With such a failure go the jobs of its run that ended because of it: one cancelled after it
 * (GitHub stops the rest of a matrix), and one that started after it and checked out no code (a job that sums up the others). A name
 * that several jobs carry counts only when all of them do.
 */
export function setupFailures(f: TipFacts, failed: readonly string[]): SetupFailures | null {
  const setup = new Set<string>(), rest = new Set<string>();
  for (const r of latestRuns(f.runs)) {
    const bad = (f.jobs.get(r.id) ?? []).filter((j) => j.status === "completed" && !PASSED.has(j.conclusion ?? ""));
    const broke = bad.filter((j) => FAILED_RESULTS.has(j.conclusion ?? "") && failedInSetup(j.steps));
    const since = broke.flatMap((j) => (j.at ? [j.at] : [])).sort()[0];
    const follows = (j: TipJob): boolean => since !== undefined
      && (j.conclusion === "cancelled" ? (j.at ?? "") >= since : (j.startedAt ?? "") >= since && !!j.steps?.length && !checkedOut(j.steps));
    for (const j of bad) (broke.includes(j) || follows(j) ? setup : rest).add(j.name);
  }
  const names = [...new Set(failed)];
  const checks = names.filter((n) => setup.has(n) && !rest.has(n));
  return checks.length ? { checks, other: names.filter((n) => !checks.includes(n)) } : null;
}

/** Whether a workflow for `event` ran on the tip, or runs or waits to: a run whose jobs were all skipped tested nothing. */
const ranFor = (runs: readonly TipRun[], event: PrTrigger): boolean => runs.some((r) => r.event === event && r.conclusion !== "skipped");
/** The failure of a tip whose CI ran and on which no check succeeded. */
const NONE_SUCCEEDED = "no check succeeded (only skipped or neutral)";

/**
 * Judges the tip from what GitHub reports on that exact commit. `failed` as soon as one job or check failed (also while its run goes
 * on), with the earliest failure as `first`; `approval` while runs wait for a maintainer's approval; `none` while nothing reported,
 * or everything ended well but no pull request workflow ran (`untested`);
 * `pending` while anything that counts has not ended; `green` only when everything that counts passed. A check the rules require
 * that ended skipped or neutral passes, as on GitHub. One that never reported once everything else ended stays `pending` and is named
 * in `unreported`: the repo's checks do not run on merge cars, which no PR causes. An expected check keeps the tip `pending` until it
 * reports and fails it with any end but success.
 */
export function judgeTip(f: TipFacts, rules: TipRules, now: string): TipJudgement {
  const expected = new Set(rules.expected ?? []);
  const optional = (name: string): boolean => !expected.has(name) && rules.optional(name);
  const required = new Set([...(rules.required ?? [])].filter((n) => !optional(n) && !expected.has(n) && n !== MERGE_CHECK_NAME));
  const runs = latestRuns(f.runs);
  const current = new Set(runs.map((r) => r.id));
  const replaced = new Set(f.runs.filter((r) => !current.has(r.id)).map((r) => r.id));
  const checks = f.checks.filter((c) => c.name !== MERGE_CHECK_NAME && !(c.runId !== null && replaced.has(c.runId)));
  const failures: FirstFailure[] = [];
  const pending: string[] = [];
  const approval: string[] = [];
  const fail = (runId: number, job: string, at: string | null) => {
    if (!failures.some((x) => x.runId === runId && x.job === job)) failures.push({ runId, job, at: at ?? now });
  };
  let succeeded = false;
  for (const c of checks) {
    if (optional(c.name)) continue;
    if (c.status !== "completed") { pending.push(`${c.name}: ${c.status || "not started"}`); continue; }
    const result = c.conclusion ?? "";
    if (result === "success") succeeded = true;
    if (result === APPROVAL) approval.push(c.name);
    else if (!PASSED.has(result) || (expected.has(c.name) && result !== "success")) fail(c.runId ?? 0, c.name, c.at);
  }
  for (const s of f.statuses) {
    if (optional(s.context) || s.context === MERGE_CHECK_NAME) continue;
    if (s.state === "success") succeeded = true;
    else if (s.state === "pending") pending.push(`${s.context}: pending`);
    else fail(0, s.context, s.at);
  }
  for (const r of runs) {
    if (awaitsApproval(r)) { approval.push(r.name); continue; }
    const jobs = f.jobs.get(r.id);
    const badJobs = (jobs ?? []).filter((j) => j.status === "completed" && !PASSED.has(j.conclusion ?? ""));
    for (const j of badJobs) if (!optional(j.name)) fail(r.id, j.name, j.at);
    if (r.status !== "completed") {
      // A run that goes on only for optional jobs does not hold the tip.
      const open = (jobs ?? []).filter((j) => j.status !== "completed");
      const onlyOptional = !!jobs && jobs.length > 0 && open.every((j) => optional(j.name));
      if (!onlyOptional) pending.push(`${r.name}: ${r.status || "not started"}`);
      continue;
    }
    const result = r.conclusion ?? "";
    if (PASSED.has(result)) continue;
    // A failed run whose failed jobs are all optional does not fail the tip; one with no failed job read (a startup failure, a
    // cancel before any job ended) fails as the run.
    if (badJobs.length && badJobs.every((j) => optional(j.name))) continue;
    if (!badJobs.length) fail(r.id, `${r.name}: ${result || "no result"}`, r.completedAt);
  }
  const any = checks.length > 0 || f.statuses.length > 0 || f.runs.length > 0;
  const reported = new Set([...checks.map((c) => c.name), ...f.statuses.map((s) => s.context)]);
  const missing = [...required].filter((n) => !reported.has(n));
  // An expected check not created yet (AutoCraft CI starts after the PR opens) is still to come, not a check that never reports.
  for (const n of expected) if (!reported.has(n)) pending.push(`${n}: not started`);
  // A required check that never reported once everything else ended: named, so the car waits on the repo's checks.
  const settled = any && !pending.length && !approval.length;
  const unreported = settled && missing.length ? { unreported: missing } : {};
  const ended = settled && !missing.length;
  const first = failures.length ? failures.reduce((a, b) => (b.at < a.at ? b : a)) : null;
  if (first) {
    const setup = setupFailures(f, failures.map((x) => x.job));
    return { state: "failed", first, why: `failed: ${failures.map((x) => x.job).join(", ")}`, ended, ...unreported, ...(setup ? { setup } : {}) };
  }
  if (approval.length) return { state: "approval", first: null, why: `waiting for a maintainer's approval: ${approval.join(", ")}`, ended };
  if (!any) return { state: "none", first: null, why: "no check has reported", ended };
  if (pending.length) return { state: "pending", first: null, why: `not finished: ${pending.join(", ")}`, ended };
  if (missing.length) return { state: "pending", first: null, why: `a required check never reported: ${missing.join(", ")}`, ended, ...unreported };
  if (!ranFor(f.runs, "pull_request")) return { state: "none", first: null, why: "no pull request workflow has run", ended: false, untested: succeeded ? "passed" : "skipped" };
  if (!succeeded) return { state: "failed", first: { runId: 0, job: NONE_SUCCEEDED, at: now }, why: NONE_SUCCEEDED, ended };
  return { state: "green", first: null, why: null, ended };
}

/** The checks and statuses of a tip as the car's stored rows: required ones by the rules, optional ones by the repo's setting. Pure. */
export function carChecksOf(f: TipFacts, rules: TipRules): CarCheck[] {
  const runIds = new Set(latestRuns(f.runs).map((r) => r.id));
  const expected = new Set(rules.expected ?? []);
  const roleOf = (name: string): CarCheck["role"] => (expected.has(name) ? "required" : rules.optional(name) ? "optional" : rules.required?.has(name) ? "required" : "other");
  const out = new Map<string, CarCheck>();
  for (const c of f.checks) {
    // A check of a run a newer run replaced is not the tip's current check.
    if (c.name === MERGE_CHECK_NAME || (c.runId !== null && f.runs.some((r) => r.id === c.runId) && !runIds.has(c.runId))) continue;
    out.set(c.name, { name: c.name, role: roleOf(c.name), status: c.status || "queued", conclusion: c.conclusion, startedAt: c.startedAt ?? null, completedAt: c.status === "completed" ? c.at : null, url: c.url ?? null });
  }
  for (const s of f.statuses) {
    if (s.context === MERGE_CHECK_NAME || out.has(s.context)) continue;
    const done = s.state !== "pending";
    out.set(s.context, { name: s.context, role: roleOf(s.context), status: done ? "completed" : "in_progress", conclusion: done ? s.state : null, startedAt: s.createdAt ?? null, completedAt: done ? s.at : null, url: s.url ?? null });
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// ---- failing sets -----------------------------------------------------------------

/** A failing check whose log names nothing to compare: it is identified by its name and always counts as new. */
export const uncomparable = (check: string): FailingTest => ({ id: `check:${check}`, check });
const bare = (k: string): string => (k.startsWith("test ") ? k.slice(5) : k);

/** The failing tests and locations of a head's parsed failed logs, per check; a check that cannot be compared stands as itself. */
export function failingOf(keys: Record<string, CheckFailures>): FailingTest[] {
  const out: FailingTest[] = [];
  for (const [check, c] of Object.entries(keys)) {
    if (c.passed) continue;
    const ids = new Set<string>(c.tests);
    for (const s of c.steps) for (const k of s.keys) ids.add(bare(k));
    if (c.bad || !ids.size) out.push(uncomparable(check));
    else for (const id of ids) out.push({ id, check });
  }
  return out;
}

// ---- the CI report bound ----------------------------------------------------------

/** Summary prefix of a car on whose PR no check reported (CORE_TIMERS "Car CI report bound"). */
export const SILENT_NOTE = "no check reported on the car's PR";
/** Summary prefix of a car whose CI GitHub does not start because its PR conflicts with the default branch (pass.ts readCars). */
export const CONFLICT_NOTE = `${SILENT_NOTE}: GitHub starts no CI on a PR that conflicts with the default branch`;

export type SilentVerdict = { kind: "wait"; until: string; note: string } | { kind: "rebuild"; note: string } | { kind: "fail"; note: string };

/**
 * A car whose CI did not report (no check did; `untested`: only checks that are not its CI): it waits until twice the repo's CI time, at least
 * 30 minutes, after its PR opened; then it is rebuilt once, which opens a new PR and starts its CI again; a rebuilt car still silent
 * at its own bound fails as a failure with no culprit. Pure.
 */
export function silentCar(car: Pick<Car, "prAt" | "createdAt" | "silentRebuilt">, ciMs: number, now: Date, untested = false): SilentVerdict {
  const silent = untested ? `${SILENT_NOTE} by its CI` : SILENT_NOTE;
  const bound = ciReportBoundMs(ciMs);
  const minutes = Math.round(bound / 60_000);
  const due = Date.parse(car.prAt ?? car.createdAt) + bound;
  if (now.getTime() < due) {
    const until = new Date(due).toISOString();
    return { kind: "wait", until, note: `${silent} yet; the ${minutes}-minute bound ends at ${until.slice(11, 16)} UTC` };
  }
  return car.silentRebuilt
    ? { kind: "fail", note: `${silent} within ${minutes} minutes, also after a rebuild` }
    : { kind: "rebuild", note: `${silent} within ${minutes} minutes; rebuilt once to start its CI again` };
}

// ---- GitHub ------------------------------------------------------------------------

type RunJson = { id: number; name?: string | null; workflow_id?: number | null; event?: string; status?: string | null; conclusion?: string | null; head_sha?: string; created_at?: string; run_started_at?: string | null; updated_at?: string | null };
type CheckJson = { name?: string; head_sha?: string; status?: string; conclusion?: string | null; started_at?: string | null; completed_at?: string | null; details_url?: string | null; html_url?: string | null };
type JobJson = { name?: string; status?: string; conclusion?: string | null; started_at?: string | null; completed_at?: string | null; steps?: JobStep[] };

/** The jobs of a run are read while it goes on (to find a failed job before it ends) and when it did not pass. */
const readsJobs = (r: TipRun): boolean => !awaitsApproval(r) && (r.status !== "completed" || !PASSED.has(r.conclusion ?? ""));

/** `readHead`: reads a head's failed logs for its failing set (tests replace it). `reads`: what the pass this CarCi serves read first. */
/** `branch`: the default branch, when the caller knows it. */
export type CarCiOptions = { log?: (line: string) => void; readHead?: HeadRead; reads?: FirstReads; branch?: string };

/** The GitHub CarCi. Every read and write goes through `deps.exec`; writes go through src/github/write.ts. Reads throw when GitHub cannot be read. */
export function githubCarCi(db: Db, deps: TrainDeps, o: CarCiOptions = {}): CarCi {
  const log = o.log ?? (() => {});
  const read = o.readHead ?? readHead;
  const w: Writer = { db, login: ACTOR, ...deps.writer };
  const now = () => deps.now();
  const at = () => now().toISOString();
  const runId = (repo: string) => `train-${repo}-${at().replace(/[-:]/g, "").slice(0, 15)}`;

  const json = async <T>(args: string[]): Promise<T> => {
    const r = await deps.exec("gh", args);
    if (r.code !== 0) throw new Error(`gh ${args[1] ?? ""}: ${oneLine(r.stderr || r.stdout || `exit code ${r.code}`)}`);
    return JSON.parse(r.stdout) as T;
  };

  /**
   * The default branch's required checks and whether they must run on a branch up to date with it (RequiredReading), read from its
   * active rules (readable without admin) and its classic protection. Classic protection's `strict` needs admin to read; without
   * it, the branch's summary tells whether classic protection requires any check: none counts as not strict, some as strict. A
   * ruleset that requires AutoCraft's own merge check counts as strict: that check is the freshness gate. So does a repo whose
   * settings allow no merge commits. A reading that could not tell keeps the strictness read before (rememberRequired).
   */
  async function rulesOf(repo: string): Promise<RequiredReading> {
    const memo = recalledRequired(repo);
    if (memo && now().getTime() - memo.at < (memo.strictRead ? REQUIRED_KEEP_MS : UNREAD_KEEP_MS)) return memo;
    const branch = o.branch ?? o.reads?.branch ?? await branchOf(db, repo);
    let names: Set<string> | null = null;
    let workflows: boolean | null = null;
    // Each side: true or false once read, null when it could not be read.
    let ruleStrict: boolean | null = null;
    let classicStrict: boolean | null = null;
    const r = await deps.exec("gh", ["api", `repos/${slugOf(repo)}/rules/branches/${branch}`]);
    if (r.code === 0) {
      try {
        type Rule = { type?: string; parameters?: { required_status_checks?: { context?: string }[]; strict_required_status_checks_policy?: boolean } };
        const list = JSON.parse(r.stdout) as Rule[];
        if (Array.isArray(list)) {
          names = new Set();
          ruleStrict = false;
          workflows = false;
          for (const x of list) {
            if (x.type === "workflows") workflows = true;
            if (x.type !== "required_status_checks") continue;
            if (x.parameters?.strict_required_status_checks_policy) ruleStrict = true;
            for (const c of x.parameters?.required_status_checks ?? []) if (c.context) names.add(c.context);
          }
          if (names.has(MERGE_CHECK_NAME)) ruleStrict = true;
        }
      } catch { /* not read */ }
    }
    const p = await deps.exec("gh", ["api", `repos/${slugOf(repo)}/branches/${branch}/protection/required_status_checks`]);
    if (p.code === 0) {
      try {
        const v = JSON.parse(p.stdout) as { strict?: boolean; contexts?: string[]; checks?: { context?: string }[] };
        names ??= new Set();
        classicStrict = !!v.strict;
        for (const c of v.contexts ?? []) names.add(c);
        for (const c of v.checks ?? []) if (c.context) names.add(c.context);
      } catch { /* not read */ }
    } else if (/Branch not protected|Required status checks not enabled|Upgrade to GitHub Pro/i.test(`${p.stderr} ${p.stdout}`)) {
      classicStrict = false;
    } else {
      // No admin: the branch's summary shows whether classic protection requires any check, though not whether it is strict.
      const b = await deps.exec("gh", ["api", `repos/${slugOf(repo)}/branches/${branch}`, "--jq", ".protection.required_status_checks.enforcement_level // \"off\""]);
      if (b.code === 0 && b.stdout.trim()) classicStrict = b.stdout.trim() !== "off";
    }
    // A repo whose settings allow no merge commits keeps a linear history: it lands by fast-forward only.
    const m = await deps.exec("gh", ["api", `repos/${slugOf(repo)}`, "--jq", ".allow_merge_commit"]);
    const linear = m.code === 0 && /^(true|false)$/.test(m.stdout.trim()) ? m.stdout.trim() === "false" : null;
    const sides = [ruleStrict, classicStrict, linear];
    const strict = sides.includes(true) ? true : sides.every((x) => x === false) ? false : null;
    rememberRequired(repo, now().getTime(), names, strict, workflows);
    return recalledRequired(repo)!;
  }

  /** Everything GitHub reports on `sha`: its runs, check runs and statuses, and the jobs of the runs still going or not passed. */
  async function factsAt(repo: string, sha: string): Promise<TipFacts> {
    const slug = slugOf(repo);
    const runsReply = await json<{ workflow_runs?: RunJson[] }>(["api", `repos/${slug}/actions/runs?head_sha=${sha}&per_page=100`]);
    const checksReply = await json<{ check_runs?: CheckJson[] }>(["api", `repos/${slug}/commits/${sha}/check-runs?per_page=100&filter=latest`]);
    const statusReply = await json<{ statuses?: { context?: string; state?: string; created_at?: string | null; updated_at?: string | null; target_url?: string | null }[] }>(["api", `repos/${slug}/commits/${sha}/status`]);
    const runs: TipRun[] = (runsReply.workflow_runs ?? []).filter((r) => r.head_sha === sha).map((r) => ({
      id: r.id, name: r.name ?? "", key: `${r.workflow_id ?? r.name ?? r.id}/${r.event ?? ""}`, event: r.event ?? "", status: r.status ?? "", conclusion: r.conclusion ?? null,
      createdAt: r.created_at ?? "", startedAt: r.run_started_at ?? null, completedAt: r.status === "completed" ? r.updated_at ?? null : null,
    }));
    const checks: TipCheck[] = (checksReply.check_runs ?? []).filter((c) => !c.head_sha || c.head_sha === sha).map((c) => {
      const id = Number(/\/actions\/runs\/(\d+)/.exec(c.details_url ?? "")?.[1]);
      return { name: c.name ?? "?", status: c.status ?? "", conclusion: c.conclusion ?? null, at: c.completed_at ?? null, runId: id || null, startedAt: c.started_at ?? null, url: c.details_url ?? c.html_url ?? null };
    });
    const statuses: TipStatus[] = (statusReply.statuses ?? []).map((s) => ({ context: s.context ?? "?", state: s.state ?? "", at: s.updated_at ?? null, createdAt: s.created_at ?? null, url: s.target_url ?? null }));
    const jobs = new Map<number, TipJob[]>();
    for (const r of latestRuns(runs).filter(readsJobs)) {
      const reply = await json<{ jobs?: JobJson[] }>(["api", `repos/${slug}/actions/runs/${r.id}/jobs?per_page=100&filter=latest`]);
      jobs.set(r.id, (reply.jobs ?? []).map((j) => ({ name: j.name ?? "?", status: j.status ?? "", conclusion: j.conclusion ?? null, at: j.completed_at ?? null, startedAt: j.started_at ?? null, ...(j.steps ? { steps: j.steps } : {}) })));
    }
    return { sha, checks, statuses, runs, jobs };
  }

  /** What a tip of the repo is judged by; one reading serves every car of a pass. */
  async function tipRules(repo: string): Promise<TipRules> {
    const [optional, rules, ours] = await Promise.all([optionalChecks(db, repo), rulesOf(repo), ciRepos(db)]);
    return { optional: optionalMatcher(optional), required: rules.names, expected: ours.has(repo) ? [CI_CHECK_NAME] : [], workflows: rules.workflows };
  }

  /** Whether GitHub finds that PR `number` conflicts with its base; null while it has not worked that out, undefined when the PR is not open at `sha`, so it never will. */
  async function conflictsAt(repo: string, number: number, sha: string): Promise<boolean | null | undefined> {
    const pr = await json<{ state?: string; mergeable?: boolean | null; head?: { sha?: string } }>(["api", `repos/${slugOf(repo)}/pulls/${number}`]);
    if (pr.state === "closed" || pr.head?.sha !== sha) return undefined;
    return typeof pr.mergeable === "boolean" ? !pr.mergeable : null;
  }

  /**
   * Whether a tip no pull request workflow ran on has no pull request CI to wait for: neither the tip nor the default branch at `mainHead` holds a workflow
   * for pull requests, and the rules require none. A repo whose only ones are for `pull_request_target` has its CI once such a run ran.
   * False whenever that is not known: no `mainHead`, rules that could not be read, or a clone that lacks a commit and cannot fetch it (`have`: whether it has the tip).
   */
  async function noPrCi(repo: string, facts: TipFacts, rules: TipRules, mainHead: string | undefined, have: (git: BatchGit) => Promise<boolean>): Promise<boolean> {
    if (rules.workflows !== false || mainHead === undefined) return false;
    let triggers: Set<PrTrigger> | null = null;
    try {
      const git = new BatchGit(deps.exec, deps.root, repo);
      if (await have(git)) {
        if (!await git.hasCommit(mainHead)) await git.fetchMain(ownerOf(repo), ghNameOf(repo), o.reads?.branch ?? await branchOf(db, repo));
        triggers = await prTriggersAt(git, [facts.sha, mainHead]);
      }
    } catch (e) {
      if (e instanceof JobEndedError) throw e;
      log(`  ${repo}: the workflows at ${facts.sha.slice(0, 9)} could not be read: ${textOf(e)}`);
    }
    return !!triggers && !triggers.has("pull_request") && (!triggers.has("pull_request_target") || ranFor(facts.runs, "pull_request_target"));
  }

  /** The repo-level grant for a rerun of the car's jobs: every member is in the merge queue at its car head, or rides in the car at that head after a push (a person approved its merge). */
  async function carGrant(car: Car): Promise<GuardedRepo | null> {
    const rows = await loadItemRows(db, car.members.map((m) => ({ repo: car.repo, number: m.number })));
    const members = carVerdicts(rows, car);
    if (!members?.length) return null;
    const g = await guardRepo(db, car.repo, "merge", "pipeline", undefined, { members });
    if ("refused" in g) { log(`  ${g.refused}`); return null; }
    return g;
  }
  /** Closing the car's own PR and cancelling its runs is cleanup: it passes whatever the switches say. */
  async function closeOwnGrant(repo: string): Promise<GuardedRepo | null> {
    const g = await guardRepo(db, repo, "close-own", "pipeline");
    if ("refused" in g) { log(`  ${g.refused}`); return null; }
    return g;
  }

  /** The car's AutoCraft CI run at its tip, in a repo whose CI AutoCraft runs: its integration PR is a head that CI runs on. */
  async function ownCiRun(car: Car): Promise<CiRunRow | null> {
    if (!car.pr || !(await ciRepos(db)).has(car.repo)) return null;
    const t = { repo: car.repo, number: car.pr.number, head: car.tip };
    return (await loadCiRunsAt(db, [t])).get(ciRunKey(t)) ?? null;
  }

  /** A car's AutoCraft CI run while its final check is not on GitHub (CarCiReading `ownCi`); decideFailure bounds the wait. */
  function ownCiOf(run: CiRunRow | undefined): OwnCi | null {
    if (!run) return null;
    if (run.state === "active") return { state: "running", since: run.createdAt };
    if (run.posted === "completed" || run.posted === "skipped") return null;
    return { state: "ended", since: run.endedAt ?? run.createdAt, passed: run.conclusion === "success" };
  }

  const reading = (state: CarCiState, first: FirstFailure | null = null): CarCiReading => ({ state, runs: [], first, at: at(), ended: state === "green" || state === "failed" });

  /** The stored rows tipBuild judges the cars `cars` by, in one wave; the repo's toolchain is read when a car first needs it. */
  type TipBuildRows = { tasks: ReadonlyMap<number, TaskRecord>; rows: ReadonlyMap<number, BatchView>; toolchain: () => Promise<ToolchainChoice> };
  async function tipBuildRows(repo: string, cars: readonly Car[]): Promise<TipBuildRows> {
    const open = cars.filter((c) => c.buildState !== "passed" && c.buildState !== "skipped");
    const [tasks, rows] = await db.together(() => Promise.all([loadTasks(db, open.flatMap((c) => (c.taskId === null ? [] : [c.taskId]))), loadBatches(db, open.map((c) => c.id))]));
    let toolchain: Promise<ToolchainChoice> | null = null;
    return { tasks, rows, toolchain: () => (toolchain ??= repoToolchain(db, repo)) };
  }

  /**
   * The check of a car in a repo with no CI: AutoCraft's build and test of its tip. Green once a build passed, or when the tip has no
   * build AutoCraft runs (no member had a check either). Pending while the build is queued or running; a build not finished within
   * CAR_BUILD_MAX_MS is queued again. A failed step fails the car with that step as its first failed job; a build-environment error
   * queues it again (at once, then after each CAR_BUILD_RETRY_MIN in turn) and fails the car after MAX_BUILD_TRIES.
   */
  async function tipBuild(car: Car, stored: TipBuildRows): Promise<CarCiReading> {
    if (car.buildState === "passed" || car.buildState === "skipped") return reading("green");
    const task = car.taskId !== null ? stored.tasks.get(car.taskId) ?? null : null;
    if (car.buildState === "failed" && car.failedJob) return reading("failed", { runId: car.taskId ?? 0, job: car.failedJob, at: car.firstFailedAt ?? car.updatedAt });
    const row = stored.rows.get(car.id)!;
    const tries = row.build_tries ?? 0;
    const git = new BatchGit(deps.exec, deps.root, car.repo);
    if (!task) {
      if (!await git.haveCar({ id: car.id, commit_sha: car.tip, branch: car.branch, fork: car.fork })) return reading("pending");
    }
    const tc = await stored.toolchain();
    if (!task && !await hasKnownBuild(git, car.tip, tc.toolchain)) {
      await updateBatch(db, car.repo, car.id, at(), { build_state: "skipped" });
      return reading("green");
    }
    const queue = async (again: number | null): Promise<CarCiReading> => {
      try {
        const id = again !== null ? await cloneTask(db, again) : await createTask(db, {
          step: "merge-batch", repo: car.repo, headSha: car.tip, baseSha: car.root, requires: { os: "linux", toolchains: [tc.toolchain] },
          plan: buildTestPlanOf(tc), warm: { key: warmKeyOf(car.repo), role: "use" },
        });
        await updateBatch(db, car.repo, car.id, at(), { task_id: id, build_state: "pending", build_tries: again !== null ? tries + 1 : 1 });
        log(`  ${car.branch}: the repo has no CI; building and testing the car's tip in task #${id}`);
      } catch (e) {
        log(`  ${car.branch}: the build of the car's tip could not be queued: ${oneLine(String((e as Error).message ?? e), 120)}; waits`);
      }
      return reading("pending");
    };
    if (!task) return queue(null);
    if (!TERMINAL.includes(task.state)) {
      if (now().getTime() - Date.parse(task.queuedAt) <= CAR_BUILD_MAX_MS) return reading("pending");
      await cancelTasks(db, { ids: [task.id] }, ACTOR);
      return queue(task.id);
    }
    const out = outcomeOf(task);
    if (out.kind === "pass") {
      await updateBatch(db, car.repo, car.id, at(), { build_state: "passed" });
      return reading("green");
    }
    const failed = async (step: string): Promise<CarCiReading> => {
      const first = { runId: task.id, job: `${TIP_BUILD_JOB}: ${step}`, at: task.endedAt ?? at() };
      await updateBatch(db, car.repo, car.id, at(), { build_state: "failed" });
      await updateCars(db, car.repo, [{ id: car.id, at: at(), set: { firstFailedAt: car.firstFailedAt ?? first.at, failedJob: first.job } }]);
      return reading("failed", first);
    };
    if (out.kind === "fail") return failed(out.step);
    // A build-environment error says nothing about the PRs: the build runs again, then the car fails as a failure with no culprit.
    if (tries >= MAX_BUILD_TRIES) return failed(`${out.reason} (${tries} tries)`);
    const wait = tries <= 1 ? 0 : CAR_BUILD_RETRY_MIN[Math.min(tries - 2, CAR_BUILD_RETRY_MIN.length - 1)]! * 60_000;
    if (now().getTime() - Date.parse(row.updated_at) < wait) return reading("pending");
    return queue(task.id);
  }

  /**
   * Approves the fork runs GitHub holds on the cars' PRs (their members were reviewed at their car heads), unless GitHub refused the
   * identity. Returns what approveBatchRuns did for each car it was called for, or its error, which holds back that car only. The rows are
   * read, marked and stored for all cars together.
   */
  async function approveRuns(cars: readonly Car[]): Promise<Map<number, string | Error>> {
    const out = new Map<number, string | Error>();
    const withPr = cars.flatMap((car) => (car.pr ? [{ car, ref: { repo: car.repo, number: car.pr.number }, key: `${car.repo}#${car.pr.number}@${car.tip}` as const }] : []));
    if (!withPr.length) return out;
    const before = await loadRunApprovals(db, withPr.map((c) => c.ref));
    const due = withPr.filter((c) => !(RUNS_DENIED in (before.get(c.key)?.failed ?? {})));
    if (!due.length) return out;
    await markRereads(db, due.map((c) => ({ ...c.ref, head: c.car.tip })), at());
    const stored = await loadRunApprovals(db, due.map((c) => c.ref));
    const results: RunResult[] = [];
    try {
      for (const { car, ref, key } of due) {
        try {
          const did = await approveBatchRuns(db, { w, exec: deps.exec, live: liveOf(db, deps.querier) }, { ...ref, head: car.tip },
            carMembers(car), { stored: stored.get(key), save: (r) => results.push(r) });
          log(`  ${car.branch}: fork runs: ${did}`);
          out.set(car.id, did);
        } catch (e) {
          out.set(car.id, e instanceof Error ? e : new Error(String(e)));
        }
      }
    } finally {
      await saveRunResults(db, results);
    }
    return out;
  }

  /** Whether the car's runs were cancelled (or none was open); false when nothing could be asked of GitHub (no fork, no grant, refused). */
  async function cancel(car: Car): Promise<boolean> {
    if (car.buildState === "pending" && car.taskId !== null) await cancelTasks(db, { ids: [car.taskId] }, ACTOR);
    if (!car.fork) return false;
    const g = await closeOwnGrant(car.repo);
    if (!g) return false;
    const c = await ghCancelOwnRuns(w, g, deps.exec, { id: car.id, repo: car.repo, commit_sha: car.tip }, { run: runId(car.repo), batch: car.branch });
    if ("off" in c) { log(`  ${car.branch}: could not cancel its CI runs: ${oneLine(c.off.stderr || c.off.stdout)}`); return false; }
    if (!c.cancelled.length) return true;
    log(`  ${car.branch}: cancelled ${c.cancelled.length} CI run${c.cancelled.length === 1 ? "" : "s"} still going`);
    o.reads?.ciUsed.add(car.id);
    const known = (await loadCarRuns(db, car.repo, car.createdAt)).filter((r) => r.car === car.id && c.cancelled.includes(r.runId));
    await recordCars(db, car.repo, [{ car: car.id, runs: known.map(({ car: _car, ...r }) => ({ ...r, cancelled: true })) }]);
    return true;
  }

  /**
   * CarCi.readAll: GitHub is read car by car, then everything the readings say is stored for all cars in one write (recordCars), so the
   * cars add no round trip. A car GitHub could not be read for has its error in place of a reading; nothing of it is stored.
   */
  async function readAll(cars: readonly Car[], mainHead?: string): Promise<Map<number, CarCiReading | Error>> {
    const out = new Map<number, CarCiReading | Error>();
    if (!cars.length) return out;
    const repo = cars[0]!.repo;
    const read: { car: Car; facts: TipFacts }[] = [];
    for (const car of cars) {
      try {
        read.push({ car, facts: await factsAt(repo, car.tip) });
      } catch (e) {
        out.set(car.id, e instanceof Error ? e : new Error(String(e)));
      }
    }
    if (!read.length) return out;
    const rules = await tipRules(repo);
    const all = read.map((r) => ({ ...r, judged: judgeTip(r.facts, rules, at()), untested: false }));
    // Runners of an earlier version take a tip on which every check was skipped for a red one: nothing failed on the car.
    const cleared = all.filter((r) => r.judged.untested && r.car.failedJob === NONE_SUCCEEDED);
    if (cleared.length) await updateCars(db, repo, cleared.map(({ car }) => ({ id: car.id, at: at(), set: { firstFailedAt: null, failedJob: null } })));
    // In a repo that runs no pull request workflow the other checks decide; where all were skipped, AutoCraft's build of the tip does.
    const build: typeof all = [];
    for (const r of all) {
      const { car, facts, judged } = r;
      if (ranFor(facts.runs, "pull_request") || (judged.state === "none" && !judged.untested)) continue;
      const noneToRun = await noPrCi(repo, facts, rules, mainHead, (git) => git.haveCar({ id: car.id, commit_sha: car.tip, branch: car.branch, fork: car.fork }));
      // Whatever the other checks came to, the tip has not ended while its CI did not run: failures the default branch has too do not
      // let it land.
      if (!noneToRun) { r.untested = true; r.judged = { ...judged, ended: false }; }
      else if (judged.untested === "passed") r.judged = { state: "green", first: null, why: null, ended: true };
      else if (judged.untested) build.push(r);
    }
    const silent = all.filter((r) => r.judged.state === "none" && !r.judged.untested);
    if (silent.length && (o.reads?.noCi ?? await repoHasNoCi(db, repo))) build.push(...silent);
    if (build.length) {
      const stored = await tipBuildRows(repo, build.map((r) => r.car));
      for (const { car } of build) {
        try {
          out.set(car.id, await tipBuild(car, stored));
        } catch (e) {
          out.set(car.id, e instanceof Error ? e : new Error(String(e)));
        }
      }
    }
    const reported = all.filter((r) => !build.includes(r));
    // Read only for a tip whose CI did not start: a conflict is why none starts.
    const conflicts = new Map<number, boolean | null>();
    for (const { car, judged: j, untested } of reported) {
      if (!car.pr || !(untested || j.state === "none")) continue;
      try {
        const c = await conflictsAt(repo, car.pr.number, car.tip);
        if (c !== undefined) conflicts.set(car.id, c);
      } catch (e) {
        out.set(car.id, e instanceof Error ? e : new Error(String(e)));
      }
    }
    const waiting = reported.filter((r) => r.judged.state === "approval").map((r) => r.car);
    const approved = waiting.length ? await approveRuns(waiting) : new Map<number, string | Error>();
    const judged = reported.filter(({ car }) => {
      const did = approved.get(car.id);
      if (did instanceof Error) out.set(car.id, did);
      return !(out.get(car.id) instanceof Error);
    });
    const records = judged.map(({ car, facts, judged: j, untested }): CarRecord & { runs: CarRun[] } => {
      const runs = facts.runs.map((r): CarRun => ({
        runId: r.id, workflow: r.name, createdAt: r.createdAt, startedAt: r.startedAt, completedAt: r.completedAt,
        conclusion: r.status === "completed" ? r.conclusion : null, cancelled: r.conclusion === "cancelled",
      }));
      const ids = latestRuns(facts.runs).map((r) => r.id).sort((a, b) => a - b);
      const set: CarPatch = {};
      if (ids.join() !== [...car.runIds].sort((a, b) => a - b).join()) set.runIds = ids;
      if (j.first && car.firstFailedAt === null) { set.firstFailedAt = j.first.at; set.failedJob = j.first.job; }
      // A note about CI that did not report is true until it does. The note of a conflict tells, with the conflict gone, that the CI was
      // never started (pass.ts readCars).
      if (j.state !== "none" && !j.unreported && !untested && (car.summary?.startsWith(SILENT_NOTE) || car.summary?.startsWith(UNREPORTED_NOTE))) set.summary = null;
      // Runs GitHub keeps at action_required after it stopped accepting their approval: a person acts, and the note says so until
      // the tip leaves `approval`.
      if (approved.get(car.id) === STALE_RUNS_NOTE) { if (car.summary !== STALE_RUNS_NOTE) set.summary = STALE_RUNS_NOTE; }
      else if (j.state !== "approval" && car.summary?.startsWith(STALE_RUNS_NOTE)) set.summary = null;
      return { car: car.id, runs, checks: carChecksOf(facts, rules), ...(Object.keys(set).length ? { update: { at: at(), set } } : {}) };
    });
    // A failed car's AutoCraft CI run, in a repo whose CI AutoCraft runs (ownCiRun), is read in the wave that reads what is stored.
    const own = rules.expected?.length ? judged.flatMap(({ car, judged: j }) => (j.state === "failed" && car.pr ? [{ repo, number: car.pr.number, head: car.tip }] : [])) : [];
    const [ownRuns] = await db.together(() => Promise.all([own.length ? loadCiRunsAt(db, own) : new Map<string, CiRunRow>(), recordCars(db, repo, records, takeStoredCi(o.reads, records.map((r) => r.car)))]));
    for (const [i, { car, judged: j, untested }] of judged.entries()) {
      const mine = j.state === "failed" && car.pr ? ownCiOf(ownRuns.get(ciRunKey({ repo, number: car.pr.number, head: car.tip }))) : null;
      out.set(car.id, { state: j.state, runs: records[i]!.runs, first: j.first, at: at(), ended: j.ended, ...(j.unreported ? { unreported: j.unreported } : {}), ...(untested ? { untested: true as const } : {}), ...(conflicts.has(car.id) ? { conflicts: conflicts.get(car.id)! } : {}), ...(mine ? { ownCi: mine } : {}), ...(j.setup ? { setup: j.setup } : {}) });
    }
    return out;
  }

  /** The ended cars whose runs still going are to be cancelled, with those runs as GitHub shows them; their tip builds are cancelled here. */
  async function openRunsOf(cars: readonly Car[]): Promise<{ car: Car; runs: number[] }[]> {
    const out: { car: Car; runs: number[] }[] = [];
    const builds = cars.flatMap((c) => (c.buildState === "pending" && c.taskId !== null ? [c.taskId] : []));
    if (builds.length) await cancelTasks(db, { ids: builds }, ACTOR);
    for (const car of cars) {
      if (!car.fork) continue;
      const g = await closeOwnGrant(car.repo);
      if (!g) continue;
      try {
        const r = await openRunsAt(w, g, deps.exec, { repo: car.repo, head: car.tip });
        if ("off" in r) log(`  ${car.branch}: could not cancel its CI runs: ${oneLine(r.off.stderr || r.off.stdout)}`);
        else if (r.runs.length) out.push({ car, runs: r.runs });
      } catch (e) {
        log(`  ${car.branch}: could not cancel its CI runs: ${oneLine(String((e as Error).message ?? e))}`);
      }
    }
    return out;
  }

  /** Cancels the runs openRunsOf found of one ended car, in a write group; those that were cancelled. */
  async function cancelRuns(g: GuardedRepo, c: { car: Car; runs: number[] }, run: string): Promise<{ car: number; runId: number }[]> {
    try {
      const r = await ghCancelRuns(w, g, deps.exec, { repo: c.car.repo, head: c.car.tip }, c.runs, { run, batch: c.car.branch });
      if ("off" in r) { log(`  ${c.car.branch}: could not cancel its CI runs: ${oneLine(r.off.stderr || r.off.stdout)}`); return []; }
      if (r.cancelled.length) log(`  ${c.car.branch}: cancelled ${r.cancelled.length} CI run${r.cancelled.length === 1 ? "" : "s"} still going`);
      return r.cancelled.map((id) => ({ car: c.car.id, runId: id }));
    } catch (e) {
      if (e instanceof JobEndedError) throw e;
      log(`  ${c.car.branch}: could not cancel its CI runs: ${textOf(e)}`);
      return [];
    }
  }

  /**
   * CarCi.endRuns. GitHub's list of runs at each tip decides: with none open the car is done with. An open run whose cancel is known to
   * have been sent, by whichever job, is force-cancelled; one with none sent (refused, not queued then, or the job stopped before it) is
   * cancelled now. One read of GitHub per tip; the database round trips do not grow with the cars. The first call that fails ends the step,
   * so an outage or a rate limit does not hold up the pass. After a failed read no pass is asked for: the next full one tries again.
   */
  async function endRuns(cars: readonly CarWithRuns[]): Promise<boolean> {
    const repo = cars[0]?.car.repo;
    if (repo === undefined) return false;
    const t = now().getTime();
    // The audit rows of the cancels are written and compared on the pass's clock.
    const timed: Writer = { ...w, now: () => now().getTime() };
    const due = cars.filter((c) => t - Date.parse(c.car.updatedAt) >= RUN_END_GRACE_MS);
    // As many cars as one pass takes: older ones may be left out.
    let again = due.length < cars.length || cars.length >= ENDED_RUNS;
    const brief: Exec = (cmd, args, opts) => deps.exec(cmd, args, { ...opts, timeoutMs: RUN_END_CALL_MS });
    const g = due.length ? await closeOwnGrant(repo) : null;
    if (!g) return again;
    const ended: number[] = [];
    const open: { cars: Car[]; head: string; runs: number[]; cancels: readonly RunCancel[] }[] = [];
    for (const [head, same] of Map.groupBy(due, (c) => c.car.tip)) {
      const at = same.map((c) => c.car);
      let failed: string | null = null;
      try {
        const r = await openRunsAt(w, g, brief, { repo, head });
        if ("off" in r) failed = failReason(r.off);
        else if (r.runs.length) open.push({ cars: at, head, runs: r.runs, cancels: same[0]!.cancels });
        else ended.push(...at.map((c) => c.id));
      } catch (e) {
        if (e instanceof JobEndedError) throw e;
        failed = textOf(e);
      }
      if (failed === null) continue;
      log(`  ${at[0]!.branch}: its CI runs could not be read: ${oneLine(failed)}`);
      await markCarRunsEnded(db, repo, ended);
      return false;
    }
    const todo = open.map((o) => {
      const of = (what: RunEnding): number[] => o.runs.filter((run) => runEnding(run, o.cancels, t - RUN_END_GRACE_MS) === what);
      return { ...o, cancel: of("cancel"), force: of("force"), wait: of("wait").length > 0, details: { run: runId(repo), batch: o.cars[0]!.branch } };
    });
    const planned = await Promise.all(todo.flatMap((o) => [
      ...o.cancel.map((id) => plannedWrite.cancel(w, g, { repo, head: o.head }, id, o.details)),
      ...o.force.map((id) => plannedWrite.forceCancel(w, g, { repo, head: o.head }, id, o.details)),
    ]));
    const settle = (o: (typeof todo)[number], over: boolean): void => { if (over) ended.push(...o.cars.map((c) => c.id)); else again = true; };
    if (!planned.length) {
      for (const o of todo) settle(o, !o.wait);
      await markCarRunsEnded(db, repo, ended);
      return again;
    }
    const cancelled: { car: number; runId: number }[] = [];
    // Read again with the writes' own rows: a tip that became another car's since the pass's reads gets nothing.
    let left: ReadonlySet<string> = new Set();
    const group = await beginGroup(timed, planned, leftTipsRead(db, repo, todo.map((o) => o.head), (tips) => { left = tips; }));
    try {
      await inGroup(group, async () => {
        for (const o of todo.filter((o) => left.has(o.head))) {
          const branch = o.cars[0]!.branch;
          let off: string | null = null;
          let forced = 0;
          try {
            if (o.cancel.length) {
              const c = await ghCancelRuns(timed, g, brief, { repo, head: o.head }, o.cancel, o.details);
              if ("off" in c) off = `could not cancel its CI runs: ${oneLine(failReason(c.off))}`;
              else cancelled.push(...c.cancelled.map((id) => ({ car: o.cars[0]!.id, runId: id })));
            }
            if (off === null && o.force.length) {
              const f = await ghForceCancelRuns(timed, g, brief, { repo, head: o.head }, o.force, o.details);
              forced = f.ended.length;
              if (forced) log(`  ${branch}: force-cancelled ${forced} CI run${forced === 1 ? "" : "s"} still going after the cancel`);
              if (f.off) off = `run ${f.off.run} not force-cancelled: ${oneLine(failReason(f.off.r))}`;
            }
          } catch (e) {
            if (e instanceof JobEndedError) throw e;
            off = `could not end its CI runs: ${textOf(e)}`;
          }
          settle(o, off === null && !o.wait && !o.cancel.length && forced === o.force.length);
          if (off !== null) { log(`  ${branch}: ${off}`); return; }
        }
      });
    } finally {
      await endGroup(w, group, ended.length || cancelled.length ? carRunsEnded(db, repo, ended, cancelled) : undefined);
    }
    return again;
  }

  /** CarCi.closeAll. A car whose PR cannot be closed does not hold the others back. */
  async function closeAll(ends: readonly { car: Car; reason: string }[], along?: AlongWrite): Promise<void> {
    const repo = ends[0]?.car.repo;
    if (repo === undefined) return;
    const run = runId(repo);
    const g = await closeOwnGrant(repo);
    const cancels = await openRunsOf(ends.map((e) => e.car));
    const planned = g ? await Promise.all([
      ...ends.flatMap(({ car, reason }) => (car.pr ? [plannedWrite.closePr(w, g, { repo, number: car.pr.number }, { by: "fixed" }, `Closing: ${reason}`, { run, batch: car.branch })] : [])),
      ...cancels.flatMap((c) => c.runs.map((id) => plannedWrite.cancel(w, g, { repo, head: c.car.tip }, id, { run, batch: c.car.branch }))),
    ]) : [];
    const group = await beginGroup(w, planned, along);
    const cancelled: { car: number; runId: number }[] = [];
    try {
      if (g) await inGroup(group, async () => {
        for (const { car, reason } of ends) {
          if (!car.pr) continue;
          try {
            const r = await ghClosePr(w, g, deps.exec, { repo, number: car.pr.number }, { by: "fixed" }, `Closing: ${reason}`, { run, batch: car.branch });
            if (r.code !== 0) log(`  ${car.branch}: could not close the car's PR: ${oneLine(r.stderr)}`);
          } catch (e) {
            if (e instanceof JobEndedError) throw e;
            log(`  ${car.branch}: could not close the car's PR: ${textOf(e)}`);
          }
        }
        for (const c of cancels) cancelled.push(...await cancelRuns(g, c, run));
      });
    } finally {
      await endGroup(w, group, cancelled.length ? carStartsEnded(db, repo, { opened: [], refused: [], cancelled }, () => {}) : undefined);
    }
  }

  /** The text of a car's integration PR. `below`: the car it is built on, as far as it is known. */
  function prText(car: Car, rows: ReadonlyMap<string, ItemRow>, below: Pick<Car, "branch" | "pr"> | null): string {
    const repo = car.repo;
    const on = below ? `Builds on ${below.pr ? `[${repo}#${below.pr.number}](${below.pr.url})` : `\`${below.branch}\``}; lands after it.\n\n` : "";
    const links = car.members.map((m) => `- [${repo}#${m.number}](https://github.com/${slugOf(repo)}/pull/${m.number})${approvalText(rows.get(`${repo}#${m.number}`)?.approved ?? null)}`).join("\n");
    return `${on}Lands ${car.members.length} approved pull request${car.members.length === 1 ? "" : "s"} together. Each one is merged with its own commits.\n\n${links}\n`;
  }

  const reads = o.reads;
  /**
   * CarCi.startAll. In order: git and GitHub are read for every car; one wave reads what lets the cars start, straight from the tables
   * (each member in the merge queue at its car head or riding in the car at it, the repo's Merge train and AutoCraft Enabled switches, the item core's); one write
   * stores the start of every GitHub write to come and checks the lane; the writes are made, the cancels first, then each car's bottom
   * first; one write stores what came of them. A car whose start fails does not hold the others back.
   */
  async function startAll(cars: readonly Car[], o: StartAllOptions = {}): Promise<Map<number, CarStart>> {
    const out = new Map<number, CarStart>();
    const repo = (cars[0] ?? o.cancel?.[0])?.repo;
    if (repo === undefined) return out;
    const run = runId(repo);
    const refused: { car: number; summary: string; at: string }[] = [];
    const refuse = (car: Car, error: string, waits?: "limit" | "pause", cause?: unknown): void => {
      out.set(car.id, { ok: false, error, ...(waits ? { waits } : {}), ...(cause !== undefined ? { cause } : {}) });
      const summary = waits ? null : o.refused?.(car, error) ?? null;
      if (summary !== null) refused.push({ car: car.id, summary, at: at() });
    };
    const cancels = await openRunsOf(o.cancel ?? []);

    // The push runs git in the cache: a cache that lost the tip (or was removed) can never push it, so nothing reaches GitHub.
    const git = new BatchGit(deps.exec, deps.root, repo);
    let ready: Car[] = [];
    for (const car of cars) {
      try {
        if (await git.hasCommit(car.tip)) ready.push(car);
        else refuse(car, TIP_MISSING);
      } catch (e) {
        refuse(car, textOf(e));
      }
    }
    // Time passes between building and pushing: the members must still be open at their car heads, or pushed past the approved
    // version the car holds and may land (riding.ts), which the items' rows then decide.
    // A read GitHub fails is a start that did not go through: it counts a try (startPending), so a car whose members cannot be read
    // ends after its last try instead of failing the pass again each time. A rate limit counts none: the callers wait it out.
    // Only their state, draft flag and head are read: the members' checks are a heavy query on a repo with many checks per head.
    if (ready.length) {
      try {
        const heads = new Map((await readHeads(deps.querier, repo, [...new Set(ready.flatMap((c) => c.members.map((m) => m.number)))])).map((h) => [h.number, h]));
        ready = ready.filter((car) => {
          const open = car.members.every((m) => { const h = heads.get(m.number); return h?.state === "OPEN" && !h.is_draft && (h.head_oid === m.head || mayRide(car, m)); });
          if (!open) refuse(car, MEMBER_LEFT);
          return open;
        });
      } catch (e) {
        for (const car of ready) isRateLimited(e) ? refuse(car, textOf(e), "limit", e) : refuse(car, `the members could not be read: ${textOf(e)}`);
        ready = [];
      }
    }

    // The open PR of each car's branch on the pipeline's fork: one a rebuilt car reuses from a car it replaces (outside.ts
    // reusePrs), or one a crash after `gh pr create` left, adopted instead of failing on "already exists".
    const open = new Map<number, { number: number; url: string }>();
    let own: ReadonlySet<string> = new Set();
    let base = "";
    let login = "";
    let fork: string | null = null;
    if (ready.length) {
      try {
        [base, own] = reads ? [reads.branch, reads.own] : await db.together(() => Promise.all([branchOf(db, repo), ownLogins(db, repo)]));
        login = (await pipelineActor(db, repo, deps.exec, deps.bot)).login;
        fork = await findFork(db, deps.exec, login, repo);
        const sel = fork ? await ownPrSelect(db, repo, [fork.split("/")[0]!], base, { own }) : null;
        for (const car of sel ? ready : []) {
          const found = await deps.exec("gh", ["pr", "list", "--repo", slugOf(repo), "--state", "open", "--head", car.branch, "--json", sel!.json, "--jq", sel!.jq]);
          const url = found.code === 0 ? found.stdout.trim().split("\n")[0] ?? "" : "";
          const m = url.match(PR_URL);
          if (m) open.set(car.id, { number: Number(m[1]), url });
        }
      } catch (e) {
        for (const car of ready) refuse(car, textOf(e));
        ready = [];
      }
    }

    // What lets the writes go out, read now, never from a settings snapshot.
    const starting = new Map(cars.map((c): [number, Pick<Car, "branch" | "pr">] => [c.id, { branch: c.branch, pr: c.pr }]));
    const others = ready.flatMap((c) => (c.below !== null && !starting.has(c.below) ? [c.below] : []));
    const [rows, off, guard, coreOn, stored] = !ready.length && !cancels.length ? [new Map<string, ItemRow>(), undefined, undefined, true, new Map<number, Car>()] as const : await db.together(() => Promise.all([
      loadItemRows(db, ready.flatMap((c) => c.members.map((m) => ({ repo, number: m.number })))), trainBreak(db, repo), loadRepoGuards(db, [repo]).then((g) => g.get(repo)), loadCoreOn(db),
      loadCars(db, [...others, ...cancels.map((c) => c.car.id)]), readJobRun(db),
    ]));
    let g: GuardedRepo | null = null;
    const may: Car[] = [];
    for (const car of ready) {
      const members = carVerdicts(rows, car);
      if (!members?.length) {
        refuse(car, NOT_GRANTED, car.members.some((m) => rows.get(`${repo}#${m.number}`)?.mergePaused?.head === m.head) ? "pause" : undefined);
        continue;
      }
      const grant = !coreOn ? { refused: "the item core is off" } : guard?.disabled ? { refused: repoDisabledText(repo) }
        : await guardRepo(db, repo, "merge", "pipeline", undefined, { members, reads: { repoGate: async () => guard!, trainBreak: async () => off } });
      if ("refused" in grant) { log(`  ${grant.refused}`); refuse(car, NOT_GRANTED); continue; }
      g = grant;
      may.push(car);
    }
    if (g && may.length && !fork) {
      try {
        fork = await forkOf(w, g, deps.exec, login, repo, { run });
      } catch (e) {
        for (const car of may.splice(0)) refuse(car, textOf(e));
      }
    }

    // Only the tip of one of our own cars, as its row has it now: never the runs of another commit.
    // With AutoCraft off for the repo not even those are cancelled.
    const closing = cancels.length && !guard?.disabled ? await closeOwnGrant(repo) : null;
    const ends = closing ? cancels.filter((c) => { const row = stored.get(c.car.id); return row?.repo === repo && row.tip === c.car.tip; }) : [];
    const title = (car: Car): string => `Integration batch ${car.branch}`;
    const pushOf = (car: Car) => ({ repo, remote: fork!, branch: car.branch, sha: car.tip });
    // Branch names are reused by rebuilt cars: the car's tip tells its PR creation apart from an earlier car's on the branch.
    const prOf = (car: Car) => ({ repo, target: `${repo}:${car.branch}`, base, head: `${fork!.split("/")[0]!}:${car.branch}`, once: car.tip });
    const planned = [
      ...await Promise.all(ends.flatMap((c) => c.runs.map((id) => plannedWrite.cancel(w, closing!, { repo, head: c.car.tip }, id, { run, batch: c.car.branch })))),
      ...(await Promise.all(may.map(async (car) => {
        const pr = open.get(car.id);
        return [
          ...(pr ? [await plannedWrite.editBatchPr(w, g!, { repo, number: pr.number, title: title(car) }, { run, batch: car.branch })] : []),
          await plannedWrite.push(w, g!, "batch-push", pushOf(car), { run, fork: fork! }),
          ...(pr ? [] : [await plannedWrite.openPr(w, g!, "batch-pr", prOf(car), { run })]),
        ];
      }))).flat(),
    ];
    let laneLost = false;
    const lane = o.lane ? { holder: o.lane, until: new Date(now().getTime() + MERGE_LANE_LEASE_MS).toISOString(), lost: () => { laneLost = true; } } : undefined;
    const group = await beginGroup(w, planned, may.length ? carStartsBegun(db, repo, { forks: may.map((c) => ({ car: c.id, fork: fork! })), at: at(), ...(lane ? { lane } : {}) }) : undefined);
    if (laneLost) {
      await endGroup(w, group);
      throw new MergeLaneLost(repo, o.lane!, `the start of ${may.map((c) => c.branch).join(", ")}`);
    }

    /** Edits or opens the car's PR and pushes its tip; the PR, or why it did not start. */
    const startOne = async (car: Car): Promise<{ number: number; url: string } | string> => {
      const below = car.below === null ? null : starting.get(car.below) ?? stored.get(car.below) ?? null;
      const body = prText(car, rows, below);
      const pr = open.get(car.id);
      if (pr) {
        // Its text is rewritten for this car before the push: a text that cannot be rewritten fails the start, so the PR never runs a
        // tip whose PRs and approvals it does not list, and the publish retry tries again.
        const edit = await ghEditBatchPr(w, g!, deps.exec, { repo, number: pr.number, branch: car.branch, fork: fork!, title: title(car), body, own }, { by: "fixed" }, { run, batch: car.branch });
        if (edit.code !== 0) return `the text of the car's PR was not rewritten: ${oneLine(edit.stderr || edit.stdout)}`;
      }
      const push = await pushOwnBranch(w, g!, git, "batch-push", pushOf(car), { run, fork: fork! });
      if (push.code !== 0) return `push failed: ${oneLine(push.stderr)}`;
      if (pr) return pr;
      const made = await ghOpenPr(w, g!, deps.exec, "batch-pr", { ...prOf(car), title: title(car), body }, { by: "fixed" }, { run });
      const url = made.stdout.trim().split("\n").pop() ?? "";
      const m = url.match(PR_URL);
      return made.code === 0 && m ? { number: Number(m[1]), url } : `the car's PR was not opened: ${oneLine(made.stderr || made.stdout)}`;
    };
    const opened: { car: Car; pr: { number: number; url: string }; at: string }[] = [];
    const cancelled: { car: number; runId: number }[] = [];
    await inGroup(group, async () => {
      for (const c of ends) cancelled.push(...await cancelRuns(closing!, c, run));
      for (const car of may) {
        try {
          const pr = await startOne(car);
          if (typeof pr === "string") { refuse(car, pr); continue; }
          opened.push({ car, pr, at: at() });
          starting.set(car.id, { branch: car.branch, pr });
        } catch (e) {
          if (e instanceof JobEndedError) throw e;
          refuse(car, textOf(e));
        }
      }
    });
    let over = new Set<number>();
    await endGroup(w, group, opened.length || refused.length || cancelled.length ? carStartsEnded(db, repo, {
      opened: opened.map((c) => ({ car: c.car.id, branch: c.car.branch, fork: fork!, pr: c.pr, at: c.at, set: o.started ?? {} })), refused, cancelled,
    }, (cars) => { over = new Set(cars); }) : undefined);
    for (const c of opened) {
      if (over.has(c.car.id)) {
        out.set(c.car.id, { ok: false, error: CAR_ENDED });
        await closeEnded(c.car, c.pr, run);
        continue;
      }
      log(`  ${c.car.branch}: opened ${c.pr.url}`);
      out.set(c.car.id, { ok: true, pr: c.pr, fork: fork!, at: c.at });
    }
    return out;
  }

  /** A car that ended while its PR was being opened: the PR is closed again; one that stays open is kept on the row so the sweep closes it. */
  async function closeEnded(car: Car, pr: { number: number; url: string }, run: string): Promise<void> {
    const c = await closeOwnGrant(car.repo);
    const closed = c ? await ghClosePr(w, c, deps.exec, { repo: car.repo, number: pr.number }, { by: "fixed" }, `Closing: ${CAR_ENDED}.`, { run, batch: car.branch }) : null;
    if (closed?.code !== 0) await updateCars(db, car.repo, [{ id: car.id, at: at(), set: { pr } }]);
  }

  return {
    async start(car) {
      const r = (await startAll([car])).get(car.id)!;
      if (!r.ok && r.waits === "limit") throw r.cause;
      return r.ok ? r : { ok: false, error: r.error };
    },

    startAll,

    async read(car, mainHead) {
      const r = (await readAll([car], mainHead)).get(car.id)!;
      if (r instanceof Error) throw r;
      return r;
    },

    readAll,

    async failing(car) {
      if (car.buildState === "failed") return [uncomparable(car.failedJob ?? TIP_BUILD_JOB)];
      const stored = await loadPrHeadFailures(db, car.repo, car.tip);
      // A read made before the last rerun describes the jobs the rerun replaced.
      const current = !car.ciRerunAt || (stored !== null && stored.readAt >= car.ciRerunAt);
      // The read is made at the first failed job: a check that failed after it ends the read's turn, once.
      const later = stored?.state === "read" && (await loadCarChecks(db, [car.id])).get(car.id)?.some((c) =>
        c.role !== "optional" && FAILED_RESULTS.has(c.conclusion ?? "") && !(c.name in stored.keys) && c.completedAt !== null && Date.parse(c.completedAt) > Date.parse(stored.readAt));
      if (stored?.state === "read" && current && !later) return failingOf(stored.keys);
      const r = await read(db, car.repo, car.tip);
      const stamp = at();
      if (r.kind === "failure") {
        const keys = headFailures(r.failure);
        await savePrHeadFailures(db, { repo: car.repo, headSha: car.tip, state: "read", keys, reason: null, readAt: stamp });
        return failingOf(keys);
      }
      if (stored?.state === "read" && current) return failingOf(stored.keys);
      // Only optional checks failed: nothing that counts. Any other skip (a status or a held run failed it) names no test to compare.
      if (r.kind === "skip") return /gate checks passed/.test(r.why) ? [] : [uncomparable(car.failedJob ?? "unknown")];
      const names = r.failure.checks.map((c) => c.name);
      const unreadable = (): FailingTest[] => (names.length ? names : [car.failedJob ?? "unknown"]).map(uncomparable);
      if (r.permanent) return unreadable();
      if (stored?.state !== "unread" || !current) {
        await savePrHeadFailures(db, { repo: car.repo, headSha: car.tip, state: "unread", keys: {}, reason: oneLine(r.why), readAt: stamp });
        return "unread";
      }
      // Logs still unread past the bound count as new failures, so a car never waits on them for good.
      return now().getTime() - Date.parse(stored.readAt) >= UNREAD_BOUND_MS ? unreadable() : "unread";
    },

    async rerunFailed(car, runIds): Promise<RerunStart> {
      const ownRun = await ownCiRun(car);
      const own = ownRun?.state === "ended" && ownRun.conclusion !== null && OWN_CI_RERUN.has(ownRun.conclusion) ? ownRun : null;
      // Nothing the train can rerun failed (a status, another app's check): no pass could start a rerun, so it is used.
      if (!runIds.length && !own && car.buildState !== "failed") {
        log(`  ${car.branch}: no failed run of its tip can be rerun`);
        return "used";
      }
      const stamp = at();
      // Recorded before the calls: one rerun per tip, also when this process dies in the middle of them. A rerun that starts or
      // counts as used ends the car's refusals, so the stamp clears their start.
      await updateCars(db, car.repo, [{ id: car.id, at: stamp, set: { ciReruns: car.ciReruns + 1, ciRerunAt: stamp, rerunRefusedAt: null, firstFailedAt: null, failedJob: null } }]);
      // A rerun surely not started for some run is no rerun of it: the stamp is taken back, so the next pass asks again (for every
      // failed run, also when others started). A request that may have gone out (no `sent: false`, no refusal, not the run read
      // before it) keeps the stamp, and the car waits for the rerun. A refusal GitHub keeps (FINAL_RERUN_REFUSAL) is the rerun used,
      // and so is a refusal that went on for RERUN_REFUSED_MAX_MS since the car's first refused try: a refusal that never clears (a
      // deleted run, a missing permission) must not hold the car for good. The bound counts from the first refusal, not the first
      // failure, so a car that waited on other things before its first try still gets its tries. The take-back records that first
      // refusal (the car's `rerunRefusedAt`, set to this try's stamp when the car had none) and restores the first failure.
      const refusedAt = car.rerunRefusedAt ?? stamp;
      const back = () => updateCars(db, car.repo, [{ id: car.id, at: at(), set: { ciReruns: car.ciReruns, ciRerunAt: car.ciRerunAt, rerunRefusedAt: refusedAt, firstFailedAt: car.firstFailedAt ?? stamp, failedJob: car.failedJob } }]);
      const expired = Date.parse(stamp) - Date.parse(refusedAt) >= RERUN_REFUSED_MAX_MS;
      if (car.buildState === "failed" && car.taskId !== null) {
        try {
          const id = await cloneTask(db, car.taskId);
          await updateBatch(db, car.repo, car.id, at(), { task_id: id, build_state: "pending", build_tries: 1 });
          log(`  ${car.branch}: the tip build failed; queued it again in task #${id}`);
          return "started";
        } catch (e) {
          log(`  ${car.branch}: the tip build could not be queued again: ${oneLine(String((e as Error).message ?? e), 120)}`);
          if (expired) return "used";
          await back();
          return "again";
        }
      }
      let started = 0, maybe = false, final = false, again = false, ownAgain = false;
      // AutoCraft's own CI runs again in its build pods (a database write, no GitHub grant); its fresh check replaces the failed one.
      if (own) {
        const r = await rerunCi(db, { repo: own.repo, number: own.number, head: own.head }, ACTOR, stamp);
        if ("refused" in r) { ownAgain = true; log(`  ${car.branch}: its ${CI_CHECK_NAME} run not rerun: ${r.refused}`); }
        else started++;
      }
      if (runIds.length) {
        const g = await carGrant(car);
        if (!g) again = true;
        else for (const id of runIds) {
          const r = await ghRerunMainFailed(w, g, deps.exec, { repo: car.repo, head: car.tip, runId: id }, { batch: car.branch });
          if (r.code === 0) { started++; continue; }
          const why = oneLine(r.stderr || r.stdout, 160);
          const unsent = r.sent === false || refusedWrite(why) || why.startsWith(`run ${id} not rerun:`);
          if (FINAL_RERUN_REFUSAL.test(why) && !rateLimited(why)) final = true;
          else if (!unsent) maybe = true;
          else again = true;
          log(`  ${car.branch}: run ${id} not rerun: ${why}`);
        }
      }
      // A refused AutoCraft CI rerun is asked again whatever the workflow runs did: a workflow rerun alone would let the car be
      // decided on an AutoCraft CI failure that never ran again.
      if (ownAgain && !expired) { await back(); return "again"; }
      if (again && !final && !maybe && !expired) { await back(); return "again"; }
      return started > 0 || maybe ? "started" : "used";
    },

    cancel,

    endRuns,

    close: (car, reason) => closeAll([{ car, reason }]),

    closeAll,

    async upToDate(repo) {
      return (await rulesOf(repo)).strict ?? true;
    },

    async tipGreen(repo, sha, mainHead): Promise<TipGreen> {
      const facts = await factsAt(repo, sha);
      const rules = await tipRules(repo);
      const judged = judgeTip(facts, rules, at());
      if (judged.state === "green") return { green: true };
      const noCi = judged.untested ? await noPrCi(repo, facts, rules, mainHead, (git) => git.hasCommit(sha)) : judged.state === "none" && await repoHasNoCi(db, repo);
      if (noCi && judged.untested === "passed") return { green: true };
      if (noCi) {
        // A repo with no CI: only a car tip whose build passed (or that has no build AutoCraft runs) is green.
        if (await tipBuildPassed(db, repo, sha)) return { green: true };
        return { green: false, why: "the repo has no CI and AutoCraft's build of this commit has not passed", pending: true };
      }
      return { green: false, why: judged.why ?? judged.state, pending: judged.state === "pending" || judged.state === "none" || judged.state === "approval" };
    },
  };
}

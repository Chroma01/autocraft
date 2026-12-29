// Reads every attempt of every check on a commit.
import { apiAll, repoPath, type Reach } from "./ask.ts";
import { finished, isOnOwnMachine, isWhole } from "./attempts.ts";
import { known, unknown } from "./git.ts";
import { readFailure, type CheckRun } from "./logs.ts";
import type { Answer, Attempt, Check, Tip } from "./types.ts";

export type Statuses = { status: { contexts: { context: string; state: string; createdAt: string }[] } | null };

/** The part of a query that reads the statuses of a commit. */
export const statusPart = (sha: string): [alias: string, part: string] => [`s${sha}`, `object(oid: "${sha}") { ... on Commit { status { contexts { context state createdAt } } } }`];

const CONCLUSIONS: Record<string, Attempt["state"]> = {
  success: "success", neutral: "success", failure: "failed", cancelled: "cancelled", timed_out: "timed out", skipped: "skipped",
  startup_failure: "timed out", stale: "cancelled", action_required: "queued",
};
const BROKEN = ["failure", "cancelled", "timed_out", "startup_failure"];

/** Whether an answer lacks attempts that had ended before: one that ran never goes away, so the answer is an old one. */
const isOlder = (checks: readonly Check[], had: readonly Check[]): boolean => had.some((before) => {
  const now = checks.find((check) => check.name === before.name && check.app === before.app);
  const ran = (check: Check | undefined) => check?.attempts.filter((one) => finished(one) && one.state !== "skipped").length ?? 0;
  return ran(now) < ran(before);
});
const time = (text: string | null): number | null => (text && !Number.isNaN(Date.parse(text)) ? Date.parse(text) : null);

/** `event`: what started its workflow run; missing where GitHub was not asked. */
export type Ran = { attempt: Attempt; run: CheckRun; event?: string };
export type Attempts = { name: string; app: string; attempts: Ran[] }[];

/**
 * The attempts of each check, each with the check run it is. `kindOf`: the workflow and event of a check suite. The same kind started
 * again (a PR that was closed and opened) goes on with its attempts. Two kinds that share a check name, as a workflow that runs for the
 * push and for the pull request, are both needed: the attempts of the one that stands worse come last.
 */
export function attemptsOf(runs: readonly CheckRun[], kindOf: (suite: number) => string): Attempts {
  const kinds = new Map<string, { name: string; app: string; kind: string; attempts: Ran[] }>();
  const suiteOf = (run: CheckRun) => run.check_suite?.id ?? 0;
  const broken = new Set(runs.filter((run) => BROKEN.includes(run.conclusion ?? "")).map(suiteOf));
  // A label starts a workflow whose jobs are all skipped. That says nothing of a check that another workflow run really runs.
  const elsewhere = Map.groupBy(runs.filter((run) => run.conclusion !== "skipped"), (run) => run.name);
  const isIdle = (run: CheckRun) => run.conclusion === "skipped" && !broken.has(suiteOf(run))
    && (elsewhere.get(run.name) ?? []).some((other) => other.app?.slug === run.app?.slug && suiteOf(other) !== suiteOf(run));
  for (const run of runs.filter((one) => !isIdle(one)).toSorted((a, b) => a.id - b.id)) {
    const app = run.app?.slug === "github-actions" ? "github-actions" : "";
    const kind = kindOf(suiteOf(run));
    const key = `${kind}\n${app}\n${run.name}`;
    const check = kinds.get(key) ?? { name: run.name, app, kind, attempts: [] };
    kinds.set(key, check);
    // A rerun of some jobs lists the others again, with the times and the result of the run they had: that is no second attempt.
    if (run.status === "completed" && run.started_at && check.attempts.some(({ run: before }) => before.started_at === run.started_at && before.completed_at === run.completed_at && before.conclusion === run.conclusion)) continue;
    const state = run.status === "completed" ? CONCLUSIONS[run.conclusion ?? ""] ?? "queued" : run.status === "in_progress" ? "running" : "queued";
    const attempt = { n: check.attempts.length + 1, state, startedAt: state === "queued" ? null : time(run.started_at), endedAt: run.status === "completed" ? time(run.completed_at) : null, failure: null };
    check.attempts.push({ attempt, run });
  }
  const all = [...kinds.values()];
  const standing = ({ attempts }: { attempts: Ran[] }) => { const { state } = attempts.at(-1)!.attempt; return state === "success" ? 0 : state === "queued" || state === "running" ? 2 : 1; };
  return [...Map.groupBy(all, (check) => `${check.app}\n${check.name}`).values()].map((same) => {
    const attempts = same.toSorted((a, b) => standing(a) - standing(b)).flatMap((check) => check.attempts);
    attempts.forEach(({ attempt }, at) => { attempt.n = at + 1; });
    return { name: same[0]!.name, app: same[0]!.app, attempts };
  });
}

export type WorkflowRun = { id: number; status: string; conclusion?: string | null; head_sha: string; event: string; created_at: string; path?: string; workflow_id?: number; check_suite_id?: number; run_attempt?: number };
export const runsOf = (reach: Reach, sha: string): Promise<Answer<WorkflowRun[]>> => apiAll<WorkflowRun>(reach, repoPath(reach, `actions/runs?head_sha=${sha}`), "workflow_runs");
/** The path of a run's workflow file. GitHub may add the ref it was read at. */
export const fileOf = (run: WorkflowRun): string | undefined => run.path?.split("@")[0];

/**
 * Every attempt of every check of a commit, as GitHub has it now. `had`: the checks as read before. What started an attempt never
 * changes, so GitHub is asked for it only when there is a new one.
 */
export async function readAttempts(reach: Reach, sha: string, had: readonly Check[] = []): Promise<Answer<(Attempts[number] & { workflow?: string })[]>> {
  const runs = await apiAll<CheckRun>(reach, repoPath(reach, `commits/${sha}/check-runs?filter=all`), "check_runs");
  if (runs.is !== "known") return runs;
  if (runs.value.some((run) => typeof run?.id !== "number" || !run.name || !run.status || (run.status === "completed" && (!run.conclusion || time(run.completed_at) === null)))) return unknown("GitHub's answer on the checks is not complete");
  const suites = new Map<string, Set<number>>();
  for (const run of runs.value) if (run.app?.slug === "github-actions") suites.set(run.name, (suites.get(run.name) ?? new Set()).add(run.check_suite?.id ?? 0));
  const shared = [...suites].filter(([, of]) => of.size > 1);
  const before = (check: { name: string; app: string }) => had.find((one) => one.name === check.name && one.app === check.app);
  if (!shared.length) {
    const plain = attemptsOf(runs.value, (suite) => `suite ${suite}`);
    if (plain.every((check) => check.app === "" || (before(check)?.workflow && before(check)!.attempts.length >= check.attempts.length))) return known(plain.map((check) => {
      const { workflow, attempts = [] } = before(check) ?? {};
      for (const { attempt } of check.attempts) if (attempts[attempt.n - 1]?.full) attempt.full = true;
      return workflow ? { ...check, workflow } : check;
    }));
  }
  // Only a name that several suites share makes what started them matter for the result.
  const started = await runsOf(reach, sha);
  if (started.is !== "known") return started;
  const by = new Map(started.value.flatMap((run) => (run.check_suite_id ? [[run.check_suite_id, run] as const] : [])));
  const lost = shared.find(([, of]) => [...of].some((suite) => !by.has(suite)));
  if (lost) return unknown(`GitHub does not say what started each run of ${lost[0]}`);
  const all = attemptsOf(runs.value, (suite) => { const run = by.get(suite); return run ? `${run.workflow_id} ${run.event}` : `suite ${suite}`; });
  return known(all.map((check) => {
    const starts = check.attempts.map(({ run }) => by.get(run.check_suite?.id ?? 0));
    check.attempts.forEach((ran, at) => {
      if (!starts[at]) return;
      ran.event = starts[at].event;
      if (["push", "workflow_dispatch"].includes(ran.event)) ran.attempt.full = true;
    });
    const last = starts.at(-1);
    const workflow = last && fileOf(last);
    return workflow ? { ...check, workflow } : check;
  }));
}

/** The checks of a commit: the attempts of its check runs, and its commit statuses. */
export function checksOf(read: readonly (Attempts[number] & { workflow?: string })[], { status }: Statuses): Check[] {
  const checks: Check[] = read.map(({ name, app, attempts, workflow }) => ({ name, app, attempts: attempts.map(({ attempt }) => attempt), ...(workflow && { workflow }) }));
  for (const { context, state, createdAt } of status?.contexts ?? []) {
    if (checks.some((check) => check.name === context && check.app === "")) continue;
    const over = state !== "PENDING" && state !== "EXPECTED";
    const failure = over && state !== "SUCCESS" ? known({ stage: "build" as const, tests: [], complete: false }) : null;
    checks.push({ name: context, app: "", attempts: [{ n: 1, state: !over ? "running" : failure ? "failed" : "success", startedAt: time(createdAt), endedAt: over ? time(createdAt) : null, failure }] });
  }
  return checks;
}

/** The checks of a commit, with what the logs of the failed `wanted` checks say. A log that was read once is not read again. */
export async function readChecks(reach: Reach, tip: Tip, statuses: Answer<Statuses>, wanted: ReadonlySet<string>): Promise<Answer<Check[]>> {
  const had = tip.checks.is === "known" ? tip.checks.value : [];
  const now = await readAttempts(reach, tip.sha, had);
  if (now.is !== "known") return now;
  if (statuses.is !== "known") return statuses;
  const read = now.value, checks = checksOf(read, statuses.value);
  if (isOlder(checks, had)) return unknown("GitHub's answer on the checks is older than what we know");
  const isWanted = ({ name, attempts }: Attempts[number]) =>
    wanted.has(name) || [...wanted].some((one) => isOnOwnMachine(name, attempts.map(({ attempt }) => attempt), one));
  await Promise.all(read.filter(isWanted).flatMap(({ name, app, attempts }) => attempts.map(async ({ attempt, run }) => {
    if (attempt.state !== "failed") return;
    const before = had.find((one) => one.name === name && one.app === app)?.attempts.find((one) => one.startedAt === attempt.startedAt && one.endedAt === attempt.endedAt && one.state === attempt.state)?.failure;
    if (before?.is === "known" && isWhole(before.value)) return void (attempt.failure = before);
    const again = await readFailure(reach, tip.sha, run);
    // GitHub does not keep a log for ever: what was read of it once stays.
    attempt.failure = again.is === "known" || before?.is !== "known" ? again : before;
  })));
  return known(checks);
}

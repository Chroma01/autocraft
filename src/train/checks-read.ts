// Reads every attempt of every check on a commit.
import { apiAll, repoPath, type Reach } from "./ask.ts";
import { finished } from "./attempts.ts";
import { known, unknown } from "./git.ts";
import { readFailure, type CheckRun } from "./logs.ts";
import type { Answer, Attempt, Check, Tip } from "./types.ts";

export type Statuses = { status: { contexts: { context: string; state: string; createdAt: string }[] } | null };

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

type Ran = { attempt: Attempt; run: CheckRun };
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

/** Every attempt of every check of a commit, as GitHub has it now. */
export async function readAttempts(reach: Reach, sha: string): Promise<Answer<Attempts>> {
  const runs = await apiAll<CheckRun>(reach, repoPath(reach, `commits/${sha}/check-runs?filter=all`), "check_runs");
  if (runs.is !== "known") return runs;
  if (runs.value.some((run) => typeof run?.id !== "number" || !run.name || !run.status || (run.status === "completed" && !run.conclusion))) return unknown("GitHub's answer on the checks is not complete");
  const suites = new Map<string, Set<number>>();
  for (const run of runs.value) if (run.app?.slug === "github-actions") suites.set(run.name, (suites.get(run.name) ?? new Set()).add(run.check_suite?.id ?? 0));
  const kinds = new Map<number, string>();
  // Only a name that several suites share makes it matter what started them.
  if ([...suites.values()].some((of) => of.size > 1)) {
    const started = await apiAll<{ check_suite_id?: number; workflow_id?: number; event?: string }>(reach, repoPath(reach, `actions/runs?head_sha=${sha}`), "workflow_runs");
    if (started.is !== "known") return started;
    for (const run of started.value) if (run.check_suite_id) kinds.set(run.check_suite_id, `${run.workflow_id} ${run.event}`);
    const lost = [...suites].find(([, of]) => of.size > 1 && [...of].some((suite) => !kinds.has(suite)));
    if (lost) return unknown(`GitHub does not say what started each run of ${lost[0]}`);
  }
  return known(attemptsOf(runs.value, (suite) => kinds.get(suite) ?? `suite ${suite}`));
}

/** The checks of a commit, with what the logs of the failed `wanted` checks say. A log that was read once is not read again. */
export async function readChecks(reach: Reach, tip: Tip, statuses: Answer<Statuses>, wanted: ReadonlySet<string>): Promise<Answer<Check[]>> {
  const had = tip.checks.is === "known" ? tip.checks.value : [];
  const now = await readAttempts(reach, tip.sha);
  if (now.is !== "known") return now;
  if (statuses.is !== "known") return statuses;
  const read = now.value;
  const checks: Check[] = read.map(({ name, app, attempts }) => ({ name, app, attempts: attempts.map(({ attempt }) => attempt) }));
  for (const { context, state, createdAt } of statuses.value.status?.contexts ?? []) {
    if (checks.some((check) => check.name === context && check.app === "")) continue;
    const over = state !== "PENDING" && state !== "EXPECTED";
    const failure = over && state !== "SUCCESS" ? known({ stage: "build" as const, tests: [], complete: false }) : null;
    checks.push({ name: context, app: "", attempts: [{ n: 1, state: !over ? "running" : failure ? "failed" : "success", startedAt: time(createdAt), endedAt: over ? time(createdAt) : null, failure }] });
  }
  if (isOlder(checks, had)) return unknown("GitHub's answer on the checks is older than what we know");
  await Promise.all(read.filter(({ name }) => wanted.has(name)).flatMap(({ name, app, attempts }) => attempts.map(async ({ attempt, run }) => {
    if (attempt.state !== "failed") return;
    const before = had.find((one) => one.name === name && one.app === app)?.attempts.find((one) => one.startedAt === attempt.startedAt && one.endedAt === attempt.endedAt && one.state === attempt.state)?.failure;
    attempt.failure = before?.is === "known" ? before : await readFailure(reach, tip.sha, run);
  })));
  return known(checks);
}

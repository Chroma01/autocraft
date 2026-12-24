// Reads every attempt of every check on a commit.
import { apiAll, repoPath, type Reach } from "./ask.ts";
import { known, unknown } from "./git.ts";
import { readFailure, type CheckRun } from "./logs.ts";
import type { Answer, Attempt, Check, Tip, Train } from "./types.ts";

export type Statuses = { status: { contexts: { context: string; state: string; createdAt: string }[] } | null };

const CONCLUSIONS: Record<string, Attempt["state"]> = {
  success: "success", neutral: "success", failure: "failed", cancelled: "cancelled", timed_out: "timed out", skipped: "skipped",
  startup_failure: "timed out", stale: "cancelled", action_required: "queued",
};
const BROKEN = ["failure", "cancelled", "timed_out", "startup_failure"];

export const finished = (attempt: Attempt): boolean => attempt.state !== "queued" && attempt.state !== "running";
/** Whether an answer lacks attempts that had ended before: an ended attempt never goes away, so the answer is an old one. */
const isOlder = (checks: readonly Check[], had: readonly Check[]): boolean => had.some((before) => {
  const now = checks.find((check) => check.name === before.name && check.app === before.app);
  return (now?.attempts.filter(finished).length ?? 0) < before.attempts.filter(finished).length;
});
const time = (text: string | null): number | null => (text && !Number.isNaN(Date.parse(text)) ? Date.parse(text) : null);

/** The attempts of each check, oldest first, each with the check run it is. */
export function attemptsOf(runs: readonly CheckRun[]): Map<string, { name: string; app: string; attempts: { attempt: Attempt; run: CheckRun }[] }> {
  const checks = new Map<string, { name: string; app: string; attempts: { attempt: Attempt; run: CheckRun }[] }>();
  for (const run of runs.toSorted((a, b) => a.id - b.id)) {
    const app = run.app?.slug === "github-actions" ? "github-actions" : "";
    const check = checks.get(`${app}\n${run.name}`) ?? { name: run.name, app, attempts: [] };
    checks.set(`${app}\n${run.name}`, check);
    // A rerun of some jobs lists the others again, with the times and the result of the run they had: that is no second attempt.
    if (run.status === "completed" && run.started_at && check.attempts.some(({ run: before }) => before.started_at === run.started_at && before.completed_at === run.completed_at && before.conclusion === run.conclusion)) continue;
    const state = run.status === "completed" ? CONCLUSIONS[run.conclusion ?? ""] ?? "queued" : run.status === "in_progress" ? "running" : "queued";
    const attempt = { n: check.attempts.length + 1, state, startedAt: state === "queued" ? null : time(run.started_at), endedAt: run.status === "completed" ? time(run.completed_at) : null, failure: null };
    check.attempts.push({ attempt, run });
  }
  // A job is skipped behind one that broke, or because its own condition says it is not needed. GitHub counts the second as passed.
  const all = [...checks.values()];
  for (const { attempts } of all)
    for (const { attempt, run } of attempts) {
      const beside = all.map((other) => other.attempts[Math.min(attempt.n, other.attempts.length) - 1]!.run).filter((other) => other.check_suite?.id === run.check_suite?.id);
      if (attempt.state === "skipped" && !beside.some((other) => BROKEN.includes(other.conclusion ?? ""))) attempt.state = "success";
    }
  return checks;
}

/** The checks of a commit, with what the logs of failed expected checks say. A log that was read once is not read again. */
export async function readChecks(reach: Reach, tip: Tip, statuses: Answer<Statuses>, train: Train): Promise<Answer<Check[]>> {
  const had = tip.checks.is === "known" ? tip.checks.value : [];
  const runs = await apiAll<CheckRun>(reach, repoPath(reach, `commits/${tip.sha}/check-runs?filter=all`), "check_runs");
  if (runs.is !== "known") return runs;
  if (statuses.is !== "known") return statuses;
  if (runs.value.some((run) => typeof run?.id !== "number" || !run.name || !run.status || (run.status === "completed" && !run.conclusion))) return unknown("GitHub's answer on the checks is not complete");
  const read = [...attemptsOf(runs.value).values()];
  const checks: Check[] = read.map(({ name, app, attempts }) => ({ name, app, attempts: attempts.map(({ attempt }) => attempt) }));
  for (const { context, state, createdAt } of statuses.value.status?.contexts ?? []) {
    if (checks.some((check) => check.name === context && check.app === "")) continue;
    const over = state !== "PENDING" && state !== "EXPECTED";
    const failure = over && state !== "SUCCESS" ? known({ stage: "build" as const, tests: [] }) : null;
    checks.push({ name: context, app: "", attempts: [{ n: 1, state: !over ? "running" : failure ? "failed" : "success", startedAt: time(createdAt), endedAt: over ? time(createdAt) : null, failure }] });
  }
  if (isOlder(checks, had)) return unknown("GitHub's answer on the checks is older than what we know");
  await Promise.all(read.filter(({ name, app }) => train.expected.some((want) => want.name === name && want.app === app)).flatMap(({ name, app, attempts }) => attempts.map(async ({ attempt, run }) => {
    if (attempt.state !== "failed") return;
    const before = had.find((one) => one.name === name && one.app === app)?.attempts.find((one) => one.n === attempt.n)?.failure;
    attempt.failure = before?.is === "known" ? before : await readFailure(reach, tip.sha, run);
  })));
  return known(checks);
}

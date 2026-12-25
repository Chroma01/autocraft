// The attempts of an expected check, and when a skipped job counts as passed.
import type { Attempt, Check, Train } from "./types.ts";

type Want = Train["expected"][number];
const MIN_MS = 60_000;
/** How long GitHub may take to start or to skip a job again after a rerun of the job before it has ended. */
const FOLLOWS_MS = 15 * MIN_MS;

export const finished = (attempt: Attempt) => attempt.state !== "queued" && attempt.state !== "running";
export const broke = (attempt: Attempt | undefined) => ["failed", "timed out", "cancelled"].includes(attempt?.state ?? "");

/** The name of a job without the machine that a matrix puts behind it: "gate / test 1/4 (ubuntu-24.04)" is "gate / test 1/4". */
const withoutMachine = (name: string) => name.replace(/ \([^()]*\)$/, "");
/**
 * Whether these are runs of the default branch itself of the job with this name. A repository may run it there on other machines than for
 * a pull request, and the machine is part of the name.
 */
export const isSameJob = (name: string, attempts: Attempt[], wanted: string) =>
  attempts.length > 0 && attempts.every(({ full }) => full === true) && withoutMachine(name) === withoutMachine(wanted);

/** The check of this name; on a commit of the default branch also the only one of the same job on other machines. */
export function expectedCheck(checks: Check[], want: Want): Check | undefined {
  const own = checks.filter((check) => check.app === want.app);
  const exact = own.find((check) => check.name === want.name);
  if (exact) return exact;
  const same = own.filter((check) => isSameJob(check.name, check.attempts, want.name));
  return same.length === 1 ? same[0] : undefined;
}

/** The job that calls this one: when a reusable workflow is skipped, only the calling job has a check. */
export const callerOf = (name: string): string => name.split(" / ")[0] ?? name;

const EXPRESSION = /\$\{\{.*?\}\}/;
/** Whether the check with this name is a matrix job that got no legs: GitHub then lists one job, with the expressions still in its name. */
function standsFor(name: string, leg: string): boolean {
  const parts = name.split(EXPRESSION);
  if (parts.length < 2) return false;
  const [first, last] = [parts[0]!, parts.at(-1)!];
  if (!leg.startsWith(first)) return false;
  // Each expression stands for at least one character. The first place where a part fits is the best one, so nothing is tried twice.
  let at = first.length;
  for (const part of parts.slice(1, -1)) {
    const found = leg.indexOf(part, at + 1);
    if (found < 0) return false;
    at = found + part.length;
  }
  return leg.length - last.length > at && leg.endsWith(last);
}

/** GitHub skips a job in the second in which the one before it breaks. */
const AT_ONCE_MS = 5_000;
/**
 * The matrix job that this leg would come from, when it was skipped behind a job that broke and is still broken. Once a rerun has repaired
 * that one, GitHub creates the legs: until then they are missing.
 */
function skippedMatrix(ours: Check[], leg: string): Check | undefined {
  const near = leg.includes(" / ") ? ours.filter(({ name }) => callerOf(name) === callerOf(leg)) : ours;
  return near.find(({ name, attempts }) => {
    const skip = attempts.at(-1);
    if (skip?.state !== "skipped" || !standsFor(name, leg)) return false;
    return near.some((check) => {
      const last = check.attempts.findLast(finished);
      return broke(last) && (last?.endedAt ?? Infinity) <= (skip.endedAt ?? 0) + AT_ONCE_MS;
    });
  });
}

/**
 * The attempts of an expected check. A leg of a skipped matrix has those of the matrix job. One that may be skipped has the attempts of its calling job when that was skipped,
 * and no job of the called workflow exists.
 */
export function attemptsFor(checks: Check[], want: Want): Attempt[] {
  const own = expectedCheck(checks, want)?.attempts ?? [];
  const matrix = own.length ? undefined : skippedMatrix(checks.filter(({ app }) => app === want.app), want.name);
  if (matrix) return matrix.attempts;
  const caller = callerOf(want.name);
  if (own.length || !want.maySkip || checks.some(({ name, app }) => app === want.app && name.startsWith(`${caller} / `))) return own;
  const calling = expectedCheck(checks, { ...want, name: caller })?.attempts ?? [];
  return calling.at(-1)?.state === "skipped" ? calling : own;
}

/**
 * Whether the check was skipped because this commit does not need it. A job is also skipped behind one that broke. Once that one has
 * passed in a rerun the skip is out of date, and GitHub starts or skips the job again: until then the answer is "not yet".
 */
export function skipCounts(checks: Check[], want: Want, now: number): "yes" | "not yet" | "no" {
  const skip = attemptsFor(checks, want).at(-1);
  if (!want.maySkip || skip?.state !== "skipped") return "no";
  const others = checks.filter((check) => check.app === want.app);
  if (others.some(({ attempts }) => broke(attempts.findLast(finished)))) return "no";
  const before = (attempt: Attempt) => (attempt.endedAt ?? 0) <= (skip.endedAt ?? now) + MIN_MS;
  const repaired = others.filter(({ attempts }) => attempts.some((attempt) => broke(attempt) && before(attempt)));
  const since = Math.max(...repaired.map(({ attempts }) => attempts.at(-1)?.endedAt ?? now));
  return now - since < FOLLOWS_MS && since > (skip.endedAt ?? 0) ? "not yet" : "yes";
}

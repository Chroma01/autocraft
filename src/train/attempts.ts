// The attempts of an expected check, and when a skipped job counts as passed.
import type { Attempt, Check, Train } from "./types.ts";

type Want = Train["expected"][number];
const MIN_MS = 60_000;
/** How long GitHub may take to start or to skip a job again after a rerun of the job before it has ended. */
const FOLLOWS_MS = 15 * MIN_MS;

export const finished = (attempt: Attempt) => attempt.state !== "queued" && attempt.state !== "running";
export const broke = (attempt: Attempt | undefined) => ["failed", "timed out", "cancelled"].includes(attempt?.state ?? "");

export const expectedCheck = (checks: Check[], want: Want) => checks.find((check) => check.name === want.name && check.app === want.app);

/** The job that calls this one: when a reusable workflow is skipped, only the calling job has a check. */
export const callerOf = (name: string): string => name.split(" / ")[0] ?? name;

const EXPRESSION = /\$\{\{.*?\}\}/;
/** Whether the check with this name is a matrix job that got no legs: GitHub then lists one job, with the expressions still in its name. */
function standsFor(name: string, leg: string): boolean {
  if (!EXPRESSION.test(name)) return false;
  const parts = name.split(new RegExp(EXPRESSION, "g")).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${parts.join(".+")}$`).test(leg);
}

/**
 * The attempts of an expected check. A leg of a matrix that was skipped behind a job that broke has those of the matrix job; when nothing
 * broke, a leg without a check of its own is missing. One that may be skipped has the attempts of its calling job when that was skipped,
 * and no job of the called workflow exists.
 */
export function attemptsFor(checks: Check[], want: Want): Attempt[] {
  const own = expectedCheck(checks, want)?.attempts ?? [];
  const ours = checks.filter(({ app }) => app === want.app);
  if (!own.length && ours.some(({ attempts }) => broke(attempts.findLast(finished)))) {
    const matrix = ours.find(({ name, attempts }) => attempts.at(-1)?.state === "skipped" && standsFor(name, want.name));
    if (matrix) return matrix.attempts;
  }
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

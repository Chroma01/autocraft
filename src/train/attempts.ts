// The attempts of an expected check, and when a skipped job counts as passed.
import type { Attempt, Check, Failure, Tip, Train } from "./types.ts";

type Want = Train["expected"][number];
const MIN_MS = 60_000;
/** How long GitHub may take to start or to skip a job again after a rerun of the job before it has ended. */
const FOLLOWS_MS = 15 * MIN_MS;

export const finished = (attempt: Attempt) => attempt.state !== "queued" && attempt.state !== "running";
export const broke = (attempt: Attempt | undefined) => ["failed", "timed out", "cancelled"].includes(attempt?.state ?? "");

/** Whether everything was read that a failure without a name needs. */
export const isWhole = (failure: Failure) => failure.stage !== "build" || failure.tests.length > 0 || failure.repeats !== undefined;

export const expectedCheck = (checks: Check[], want: Want) => checks.find((check) => check.name === want.name && check.app === want.app);

/** A job and the machine that a matrix puts behind its name: "gate / test 1/4 (ubuntu-24.04)". */
const ON_MACHINE = /^(.*) \(([\w.-]+)\)$/;
const HOSTED = /^(ubuntu|windows|macos)-/;
const jobOf = (name: string) => ON_MACHINE.exec(name)?.[1] ?? name;
/**
 * Whether these are runs of the default branch itself of the job with the name `wanted`, on machines of the repository's owner. It may run
 * its jobs there instead of on GitHub's machines, and the machine is part of the name.
 */
export function isOnOwnMachine(name: string, attempts: Attempt[], wanted: string): boolean {
  const [here, there] = [ON_MACHINE.exec(name), ON_MACHINE.exec(wanted)];
  return !!here && !!there && here[1] === there[1] && !HOSTED.test(here[2]!) && HOSTED.test(there[2]!)
    && attempts.length > 0 && attempts.every(({ full }) => full === true);
}

/**
 * The check on a commit of the default branch that ran the job of an expected check on other machines. Only when nothing else could be
 * meant: one such check, which is not expected itself, and one expected check of that job. It never says that a car's own check ran.
 */
export function onOwnMachine(checks: Check[], want: Want, expected: Want[]): Check | undefined {
  const same = checks.filter(({ app, name, attempts }) => app === want.app && isOnOwnMachine(name, attempts, want.name));
  const wants = expected.filter(({ app, name }) => app === want.app && jobOf(name) === jobOf(want.name));
  return same.length === 1 && wants.length === 1 && !expected.some(({ app, name }) => app === want.app && name === same[0]!.name) ? same[0] : undefined;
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
 * Whether the check was skipped because this commit does not need it. A job is also skipped behind one that broke, but never before that
 * one ended: a skip that is clearly older than every break of the checks that are still broken has nothing to do with them. Once the
 * broken one has passed in a rerun the skip is out of date, and GitHub starts or skips the job again: until then the answer is "not yet".
 */
export function skipCounts(checks: Check[], want: Want, now: number): "yes" | "not yet" | "no" {
  const skip = attemptsFor(checks, want).at(-1);
  if (!want.maySkip || skip?.state !== "skipped") return "no";
  const others = checks.filter((check) => check.app === want.app);
  const before = (at: number | null) => (at ?? 0) <= (skip.endedAt ?? now) + MIN_MS;
  const broken = others.filter(({ attempts }) => broke(attempts.findLast(finished)));
  // Cancelling a run skips its waiting jobs at once, while the running ones may take minutes to end.
  if (broken.some(({ attempts }) => attempts.some((one) => broke(one) && before(one.state === "cancelled" ? one.startedAt : one.endedAt)))) return "no";
  // The skip may be that of an earlier run, and the one behind this break is not listed yet.
  if (broken.some(({ attempts }) => now - (attempts.findLast(finished)?.endedAt ?? now) < MIN_MS)) return "not yet";
  const repaired = others.filter(({ attempts }) => attempts.some((attempt) => broke(attempt) && before(attempt.endedAt)));
  const since = Math.max(...repaired.map(({ attempts }) => attempts.at(-1)?.endedAt ?? now));
  return now - since < FOLLOWS_MS && since > (skip.endedAt ?? 0) ? "not yet" : "yes";
}

export const samePaths = (a: readonly string[], b: readonly string[]): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * The train with the checks that this commit needs. One with `paths` is not needed when the car is known to change no file that fits and
 * the commit has no check of that name: one that is there is judged like any other. A car that would need none at all needs them all.
 */
export function neededOn(tip: Pick<Tip, "checks" | "touches">, train: Train): Train {
  const has = (name: string) => tip.checks.is !== "known" || tip.checks.value.some((check) => check.name === name);
  const expected = train.expected.filter(({ name, paths }) => !paths || has(name) || tip.touches?.find((one) => samePaths(one.paths, paths))?.any !== false);
  return expected.length ? { ...train, expected } : train;
}

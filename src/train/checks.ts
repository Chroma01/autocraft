// What the CI of a commit says: against the expected checks, and against what the default branch already fails.
import type { Attempt, Check, Pull, Tip, Train } from "./types.ts";

/** How far a job came. A run further along proves the earlier stages fine. */
const STAGES = { setup: 0, build: 1, tests: 2, success: 3 } as const;

/** A check whose last finished attempt failed with something the baseline does not have. */
export type Failed = {
  check: string; attempt: number; signature: string; stage: "setup" | "build" | "tests";
  /** Whether it names failing tests, and whether the job was skipped rather than run. */
  named: boolean; skipped: boolean;
  /** Its log could not be read for long: nobody knows what failed, so it is only ever compared with a run that succeeded. */
  opaque: boolean;
  /** When this failure was first and last seen, and whether the last two finished attempts share it. */
  firstSeen: number; lastSeen: number; repeated: boolean;
};
export type Reading = {
  /** Every expected check succeeded, or failed only as the default branch does (`over`). */
  passes: boolean; over: string[];
  failed: Failed[];
  /** Failed checks whose log is not read yet. */
  unread: string[];
  /** Every expected check finished once, or ran past its allowance. */
  ended: boolean;
  running: boolean;
  /** Checks that hang or never appeared; attempt 0 is one that never appeared. */
  stuck: { check: string; attempt: number }[];
};

const finished = (attempt: Attempt) => attempt.state !== "queued" && attempt.state !== "running";

/** The stage an attempt ended in, and the tests it failed. Null: not finished, or the log is not read. */
function result(attempt: Attempt): { stage: keyof typeof STAGES; tests: string[] } | null {
  if (!finished(attempt)) return null;
  if (attempt.state === "success") return { stage: "success", tests: [] };
  if (attempt.state !== "failed") return { stage: "setup", tests: [] };
  if (attempt.failure?.is !== "known") return null;
  // A job that ran its tests and names none cannot be compared with a baseline.
  return { stage: attempt.failure.value.stage, tests: attempt.failure.value.tests };
}

/** Check name plus the failing tests, or how the attempt ended when it names none. */
function signatureOf(check: string, attempt: Attempt, tests: string[]): string {
  const end = attempt.state === "failed" ? (result(attempt)?.stage ?? "log not read") : attempt.state;
  return [check, ...(tests.length ? tests.toSorted() : [`(${end})`])].join("\n");
}

/** The same check failed with at least one failure in common. */
export function sameFailure(a: string, b: string): boolean {
  const [checkA, ...failuresA] = a.split("\n");
  const [checkB, ...failuresB] = b.split("\n");
  return checkA === checkB && failuresA.some((failure) => failuresB.includes(failure));
}

const expectedCheck = (checks: Check[], want: Train["expected"][number]) =>
  checks.find((check) => check.name === want.name && check.app === want.app);

/** Failures, as check and test, of finished runs of these trees in jobs that ran their tests. */
export function baselineOf(tips: Tip[], trees: string[], train: Train): Set<string> {
  const failures = new Set<string>();
  for (const tip of tips) {
    if (!trees.includes(tip.tree) || tip.checks.is !== "known") continue;
    for (const want of train.expected)
      for (const attempt of expectedCheck(tip.checks.value, want)?.attempts ?? []) {
        const ended = result(attempt);
        if (ended?.stage === "tests") for (const test of ended.tests) failures.add(`${want.name}\n${test}`);
      }
  }
  return failures;
}

/**
 * Read one commit's checks. A missing check is running until its allowance (three times its usual time) is over. `givenUp` says
 * whether the log of a failed attempt was asked for long enough.
 */
export function readChecks(
  checks: Check[], pull: Pull | null, train: Train, baseline: Set<string>, now: number, givenUp: (check: string, attempt: number) => boolean,
): Reading {
  // A repository whose expected checks are not known has nothing that could pass.
  const reading: Reading = { passes: train.expected.length > 0, over: [], failed: [], unread: [], ended: true, running: false, stuck: [] };
  for (const want of train.expected) {
    const attempts = expectedCheck(checks, want)?.attempts ?? [];
    const last = attempts.at(-1);
    const lastEnded = attempts.findLast(finished);
    if (!last || !finished(last)) {
      reading.passes = false;
      const since = last ? last.startedAt : (pull?.openedAt ?? null);
      const hangs = last?.state !== "queued" && since !== null && now - since >= 3 * want.usualMs;
      if (hangs) reading.stuck.push({ check: want.name, attempt: last?.n ?? 0 });
      else reading.running = true;
      if (!lastEnded && !hangs) reading.ended = false;
    }
    if (!lastEnded || lastEnded.state === "success") continue;
    const known = result(lastEnded);
    const end = known ?? { stage: "setup" as const, tests: [] };
    if (!known && !givenUp(want.name, lastEnded.n)) {
      reading.passes = false;
      reading.unread.push(want.name);
      continue;
    }
    const fresh = end.tests.filter((test) => !baseline.has(`${want.name}\n${test}`));
    if (end.stage === "tests" && end.tests.length && !fresh.length) {
      reading.over.push(want.name);
      continue;
    }
    reading.passes = false;
    const signature = signatureOf(want.name, lastEnded, fresh);
    const same = attempts
      .filter((attempt) => finished(attempt) && attempt.state !== "success")
      .filter((attempt) => sameFailure(signature, signatureOf(want.name, attempt, result(attempt)?.tests ?? [])));
    const before = attempts.filter(finished).at(-2);
    reading.failed.push({
      check: want.name, attempt: lastEnded.n, signature, stage: end.stage === "success" ? "setup" : end.stage,
      named: fresh.length > 0, skipped: lastEnded.state === "skipped", opaque: !known,
      firstSeen: same[0]?.endedAt ?? now, lastSeen: lastEnded.endedAt ?? now, repeated: before !== undefined && same.includes(before),
    });
  }
  return reading;
}

/**
 * What the tree under a car says about a failure of the car, from the last run that finished after the failure was first seen:
 * "outside" when it fails too, "inside" when it does not, null when nothing is proven yet.
 */
export function provenBy(failed: Failed, tips: Tip[], tree: string, train: Train): "inside" | "outside" | null {
  const app = train.expected.find((want) => want.name === failed.check)?.app;
  const runs = tips
    .flatMap((tip) => (tip.tree === tree && tip.checks.is === "known" ? tip.checks.value : []))
    .filter((check) => check.name === failed.check && check.app === app)
    .flatMap((check) => check.attempts)
    .filter((attempt) => attempt.endedAt !== null && attempt.endedAt > failed.firstSeen && (failed.opaque || result(attempt)))
    .toSorted((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
  const last = runs.at(-1);
  if (!last) return null;
  const base = result(last);
  if (failed.opaque && base?.stage !== "success") return "outside";
  if (!base) return null;
  const [there, here] = [STAGES[base.stage], STAGES[failed.stage]];
  if (there === STAGES.setup && here > there) return null;
  // Tests the base fails are in the baseline, so what is left of a car's failed tests passed there. Without names on both
  // sides nobody can compare: then a person has to look at the base's failure.
  const compared = base.stage === "tests" && (failed.stage !== "tests" || (failed.named && base.tests.length > 0));
  if (there <= here && !compared) return "outside";
  // A broken machine or mirror comes and goes: only a setup that fails again after the base was fine is the car's own.
  return failed.stage === "setup" && failed.lastSeen <= (last.endedAt ?? 0) ? null : "inside";
}

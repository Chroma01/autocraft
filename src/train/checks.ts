// What the CI of a commit says: against the expected checks, and against what the default branch already fails.
import type { Attempt, Check, Pull, Tip, Train } from "./types.ts";

/** How far a job came. A run further along proves the earlier stages fine. */
const STAGES = { setup: 0, build: 1, tests: 2, success: 3 } as const;

/** A check whose last finished attempt failed with something the baseline does not have. */
export type Failed = {
  check: string; attempt: number; signature: string; stage: "setup" | "build" | "tests";
  /** Whether it names failing tests, and whether the job was skipped rather than run. */
  named: boolean; skipped: boolean;
  /** The base fails all of its tests too, but one of the two jobs did not run every test, so the check does not pass by that. */
  inBase: boolean;
  /** Its log could not be read for long: nobody knows what failed, so it is only ever compared with a run that succeeded. */
  opaque: boolean;
  /** When this failure was seen, oldest first, and whether the last two finished attempts share it. */
  seen: number[]; repeated: boolean;
};
/** Where a failure of a car comes from. "Unknown": a run of the code under it was not read in this step. See provenBy for the rest. */
export type Cause = "inside" | "outside" | "not reached" | "again" | "unknown" | null;
export type Reading = {
  /** Every expected check succeeded, or failed only as the default branch does (`over`). */
  passes: boolean; over: { check: string; signature: string }[];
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
function result(attempt: Attempt): { stage: keyof typeof STAGES; tests: string[]; complete: boolean } | null {
  if (!finished(attempt)) return null;
  if (attempt.state === "success") return { stage: "success", tests: [], complete: true };
  if (attempt.state !== "failed") return { stage: "setup", tests: [], complete: false };
  if (attempt.failure?.is !== "known") return null;
  // A job that ran its tests and names none cannot be compared with a baseline.
  return attempt.failure.value;
}

/** Check name plus the failing tests, or how the attempt ended when it names none. */
function signatureOf(check: string, attempt: Attempt, tests: string[]): string {
  const end = attempt.state === "failed" ? (result(attempt)?.stage ?? "log not read") : attempt.state;
  return [check, ...(tests.length ? tests.toSorted() : [`(${end})`])].join("\n");
}

/** The single failures in a signature, each as check and test: the form a baseline has too. */
export function failuresIn(signature: string): string[] {
  const [check, ...failures] = signature.split("\n");
  return failures.map((failure) => `${check}\n${failure}`);
}

/** The same check failed with at least one failure in common. */
export function sameFailure(a: string, b: string): boolean {
  const others = failuresIn(b);
  return failuresIn(a).some((failure) => others.includes(failure));
}

/** The expected checks of this commit that failed and never ran again. */
export function failedOnce(checks: Check[], train: Train): { check: string; attempt: number }[] {
  return train.expected.flatMap((want) => {
    const [only, second] = expectedCheck(checks, want)?.attempts ?? [];
    return only && !second && finished(only) && only.state !== "success" ? [{ check: want.name, attempt: only.n }] : [];
  });
}

const expectedCheck = (checks: Check[], want: Train["expected"][number]) =>
  checks.find((check) => check.name === want.name && check.app === want.app);

/** Failures, as check and test, and whether a job that ran all its tests has shown them. */
export type Baseline = Map<string, boolean>;

/** The failures of finished runs of these trees in jobs that ran their tests. */
export function baselineOf(tips: Tip[], trees: string[], train: Train): Baseline {
  const failures: Baseline = new Map();
  for (const tip of tips) {
    if (!trees.includes(tip.tree) || tip.checks.is !== "known") continue;
    for (const want of train.expected)
      for (const attempt of expectedCheck(tip.checks.value, want)?.attempts ?? []) {
        const ended = result(attempt);
        const names = ended?.stage === "tests" ? ended.tests.map((test) => `${want.name}\n${test}`) : [];
        for (const name of names) failures.set(name, ended?.complete || failures.get(name) === true);
      }
  }
  return failures;
}

/**
 * Read one commit's checks. A missing check is running until its allowance (three times its usual time) is over. `givenUp` says
 * whether the log of a failed attempt was asked for long enough.
 */
export function readChecks(
  checks: Check[], pull: Pull | null, train: Train, baseline: Baseline, now: number, givenUp: (check: string, attempt: number) => boolean,
): Reading {
  // A repository whose expected checks are not known has nothing that could pass.
  const reading: Reading = { passes: train.expected.length > 0, over: [], failed: [], unread: [], ended: true, running: false, stuck: [] };
  const busy = checks.some(({ attempts }) => attempts.slice(-1).some((attempt) => !finished(attempt)));
  for (const want of train.expected) {
    const attempts = expectedCheck(checks, want)?.attempts ?? [];
    const last = attempts.at(-1);
    const lastEnded = attempts.findLast(finished);
    if (!last || !finished(last)) {
      reading.passes = false;
      const since = last ? last.startedAt : (pull?.openedAt ?? null);
      // A check that did not appear may wait for a job before it.
      const hangs = (last ? last.state !== "queued" : !busy) && since !== null && now - since >= 3 * want.usualMs;
      if (hangs) reading.stuck.push({ check: want.name, attempt: last?.n ?? 0 });
      else reading.running = true;
      if (!lastEnded && !hangs) reading.ended = false;
    }
    if (!lastEnded || lastEnded.state === "success") continue;
    const known = result(lastEnded);
    const end = known ?? { stage: "setup" as const, tests: [], complete: false };
    if (!known && !givenUp(want.name, lastEnded.n)) {
      reading.passes = false;
      reading.unread.push(want.name);
      continue;
    }
    const names = end.tests.map((test) => ({ test, shown: baseline.get(`${want.name}\n${test}`) }));
    const inBase = end.stage === "tests" && names.length > 0 && names.every(({ shown }) => shown !== undefined);
    // A job that stopped early may hide more failures, in the car as in the base: then it is only known where these come from.
    const fresh = inBase ? end.tests : names.filter(({ shown }) => shown === undefined).map(({ test }) => test);
    if (inBase && end.complete && names.every(({ shown }) => shown)) {
      reading.over.push({ check: want.name, signature: signatureOf(want.name, lastEnded, end.tests) });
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
      named: fresh.length > 0, inBase, skipped: lastEnded.state === "skipped", opaque: !known,
      seen: same.map((attempt) => attempt.endedAt ?? now), repeated: before !== undefined && same.includes(before),
    });
  }
  return reading;
}

/** Whether a check of this commit failed in a way that proves something. The jobs behind it are skipped, and count as read. */
export function provesFailure(checks: Check[]): boolean {
  return checks.some((check) => {
    const last = check.attempts.findLast(finished);
    const end = last && result(last);
    return last?.state === "failed" && (end?.stage === "build" || end?.stage === "tests");
  });
}

/** What one finished run of the tree under a car says about a failure of the car. "Not reached": it broke before. Null: nothing. */
function runSays(failed: Failed, attempt: Attempt, checks: Check[]): "fine" | "fails too" | "not reached" | null {
  if (attempt.state === "skipped" && provesFailure(checks)) return "not reached";
  const base = result(attempt);
  if (failed.opaque) return base?.stage === "success" ? "fine" : "fails too";
  if (!base) return null;
  const [there, here] = [STAGES[base.stage], STAGES[failed.stage]];
  if (there === STAGES.setup && here > there) return null;
  // Tests the base fails are in the baseline, so what is left of a car's failed tests passed there. Without names on both
  // sides nobody can compare: then a person has to look at the base's failure.
  const compared = base.stage === "tests" && (failed.stage !== "tests" || (failed.named && base.tests.length > 0));
  if (there < here) return "not reached";
  // The job stopped early there, perhaps before this test.
  if (compared && here === STAGES.tests && !base.complete) return "not reached";
  return there === here && !compared ? "fails too" : "fine";
}

/**
 * Where a failure of a car comes from, by the runs of the tree under it that ended after the failure was first seen: "outside" when
 * the last one fails too, "inside" when it does not. "Not reached": that tree breaks earlier, so nobody can compare. "Again": the
 * car has to fail once more. Null: that tree needs a run.
 */
export function provenBy(failed: Failed, tips: Tip[], tree: string, train: Train): Cause {
  if (failed.inBase) return "outside";
  const app = train.expected.find((want) => want.name === failed.check)?.app;
  const [first = 0] = failed.seen;
  const runs = tips
    .flatMap((tip) => (tip.tree === tree && tip.checks.is === "known" ? [tip.checks.value] : []))
    .flatMap((checks) => {
      const same = checks.filter((check) => check.name === failed.check && check.app === app).flatMap((check) => check.attempts.filter(finished));
      return same.map((attempt) => ({ at: attempt.endedAt ?? 0, says: runSays(failed, attempt, checks) }));
    })
    .filter((run) => run.at > first && run.says !== null)
    .toSorted((a, b) => a.at - b.at);
  const last = runs.at(-1);
  if (!last) return null;
  if (last.says === "fails too") return "outside";
  if (last.says === "not reached") return "not reached";
  if (failed.stage !== "setup") return "inside";
  // A broken machine or mirror comes and goes. It is the car's own only when twice the base was fine and the car then failed again.
  let [since, rounds] = [first, 0];
  for (const run of runs) {
    if (run.says !== "fine" || run.at <= since) continue;
    const next = failed.seen.find((at) => at > run.at);
    if (next === undefined) return "again";
    since = next;
    rounds++;
  }
  return rounds >= 2 ? "inside" : null;
}

/** What became of the rerun of a failed check. Null: it failed again, hangs, or could not be started for as long as a hang takes. */
export function rerunOf(signature: string, checks: Check[], train: Train, now: number): "passed" | "running" | "to start" | null {
  const want = train.expected.find((one) => one.name === signature.split("\n")[0]);
  const attempts = (want && expectedCheck(checks, want)?.attempts) ?? [];
  const last = attempts.at(-1);
  const before = attempts.at(-2);
  if (!want || !last || (!before && !finished(last))) return null;
  const recent = (since: number | null | undefined) => now - (since ?? 0) < 3 * want.usualMs;
  if (!before) return last.state !== "success" && recent(last.endedAt) ? "to start" : null;
  if (last.state === "success") return "passed";
  return !finished(last) && recent(last.startedAt ?? before.endedAt) ? "running" : null;
}

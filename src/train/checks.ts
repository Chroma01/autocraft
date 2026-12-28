// What the CI of a commit says: against the expected checks, and against what the default branch already fails.
import { attemptsFor, broke, callerOf, expectedCheck, finished, isWhole, onOwnMachine, skipCounts } from "./attempts.ts";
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
  /** Its last run shows that every test of the job ran. */
  whole: boolean;
  /** Its log could not be read for long: nobody knows what failed, so it is only ever compared with a run that succeeded. */
  opaque: boolean;
  /** When this failure was seen, oldest first, and whether the last two finished attempts share it, or it cannot run again. */
  seen: number[]; repeated: boolean; final: boolean;
};
/** Where a failure of a car comes from. "Unknown": a run of the code under it was not read in this step. See provenBy for the rest. */
export type Cause = "inside" | "outside" | "not reached" | "again" | "unknown" | null;
export type Reading = {
  /** Every expected check succeeded, or failed only as the default branch does (`over`). */
  passes: boolean; over: { check: string; signature: string; /** It only says so of the others. */ repeats?: true }[];
  failed: Failed[];
  /** Failed checks whose log is not read yet. */
  unread: string[];
  /**
   * Every expected check finished once, or ran past its allowance. Of a commit that has failed, the summaries (summariesOf) are not
   * waited for: once every other check has its last result, they can only repeat it.
   */
  ended: boolean;
  running: boolean;
  /** Of a commit that has failed and `ended`: only summaries go on, so `running` says no more than that a summary has not its result. */
  summariesGo: boolean;
  /** Checks that hang or never appeared; attempt 0 is one that never appeared. */
  stuck: { check: string; attempt: number }[];
};

/** The stage an attempt ended in, and the tests it failed. Null: not finished, or the log is not read. */
function result(attempt: Attempt): { stage: keyof typeof STAGES; tests: string[]; complete: boolean; repeats?: string[] } | null {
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

/**
 * Whether the run of a commit's pull request tested the commit itself. GitHub merges it with the default branch as that was when the pull
 * request was opened, in every rerun too: what the commit lacked of it then can cause a failure, or hide one. Null: nobody knows.
 */
export function testsOwnCode(tip: Tip | undefined): boolean | null {
  if (tip?.pull.is !== "known") return null;
  const lacked = tip.pull.value?.lacked;
  if (!lacked) return true;
  return lacked.is === "known" ? lacked.value !== "content" : null;
}
const isOfTree = (tip: Tip) => (attempt: Attempt) => finished(attempt) && (attempt.full || testsOwnCode(tip) === true);

/** A rerun whose setup failed says nothing about the failure before it. */
const provesNothing = (attempt: Attempt) => attempt.state === "failed" && result(attempt)?.stage === "setup";

/**
 * A rerun that something cancelled, or skipped behind another job, says nothing either. Twice in a row somebody means it, and one that hung
 * would hang again.
 */
function brokenOff(attempts: Attempt[], hangMs: number): boolean {
  const [before, last] = attempts.slice(-2);
  const isOff = (attempt: Attempt | undefined) => attempt?.state === "cancelled" || attempt?.state === "skipped";
  return isOff(last) && !isOff(before) && (last!.startedAt === null || last!.endedAt === null || last!.endedAt - last!.startedAt < hangMs);
}

/** Whether this attempt has every failure of a signature. It may have more: a signature leaves out what the default branch fails too. */
export function hasFailure(signature: string, check: string, attempt: Attempt): boolean {
  const all = failuresIn(signatureOf(check, attempt, result(attempt)?.tests ?? []));
  return failuresIn(signature).every((failure) => all.includes(failure));
}

/** The failures of a signature that the last run of this commit itself does not show, although every test ran: they come and go. */
export function goneSince(signature: string, tip: Tip | undefined, train: Train): string[] {
  if (tip?.checks.is !== "known") return [];
  const want = train.expected.find((one) => one.name === signature.split("\n")[0]);
  const attempts = (want && expectedCheck(tip.checks.value, want)?.attempts) ?? [];
  // By when they ended: the attempts of several workflow runs are not in the order of time.
  const ended = (attempt: Attempt) => attempt.endedAt ?? Infinity;
  const last = attempts.filter(isOfTree(tip)).toSorted((a, b) => ended(a) - ended(b)).at(-1);
  // A later run that shows it, or that nobody has read yet, speaks against that, whatever it was merged with.
  return want && last && result(last)?.complete ? failuresIn(signature).filter((one) => !attempts.filter((attempt) => ended(attempt) >= ended(last)).some((attempt) => finished(attempt) && (hasFailure(one, want.name, attempt) || (attempt.state === "failed" && !result(attempt))))) : [];
}

/** Whether the last run of the check that failed so tested this commit itself. */
export function lastIsOwn(signature: string, tip: Tip, train: Train): boolean {
  const want = train.expected.find((one) => one.name === signature.split("\n")[0]);
  const last = want && tip.checks.is === "known" ? expectedCheck(tip.checks.value, want)?.attempts.at(-1) : undefined;
  return !!last && isOfTree(tip)(last);
}

/** The expected checks of this commit that failed and did not run again, or not far enough to tell; and the one of this signature. */
export function failedOnce(signature: string, checks: Check[], train: Train): { check: string; attempt: number }[] {
  return train.expected.flatMap((want) => {
    const attempts = expectedCheck(checks, want)?.attempts ?? [];
    const last = attempts.at(-1);
    const open = last && finished(last) && last.state !== "success" && (attempts.length === 1 || provesNothing(last) || want.name === signature.split("\n")[0]);
    return open ? [{ check: want.name, attempt: last.n }] : [];
  });
}

/** Failures, as check and test, and whether a job that ran all its tests has shown them. */
export type Baseline = Map<string, boolean>;

/** The last run that counts of each commit with this tree, in the order they ended. Runs on other machines count only when the check itself has none. */
function lastRuns(tips: Tip[], tree: string, want: Train["expected"][number], train: Train, counts: (tip: Tip) => (attempt: Attempt) => boolean): Attempt[] {
  const runs = (find: (checks: Check[]) => Check | undefined) => tips
    .flatMap((tip) => (tip.tree === tree && tip.checks.is === "known" ? (find(tip.checks.value)?.attempts ?? []).filter(counts(tip)).slice(-1) : []))
    .toSorted((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
  const own = runs((checks) => expectedCheck(checks, want));
  return own.length ? own : runs((checks) => onOwnMachine(checks, want, train.expected));
}

/**
 * The failures of these trees, oldest first, in jobs that ran their tests. Only the last finished attempt counts: a flaky test is not
 * broken. What a later full run, of the same tree or a newer one, does not show any more is repaired.
 */
export function baselineOf(tips: Tip[], trees: string[], train: Train): Baseline {
  const failures: Baseline = new Map();
  for (const tree of trees) {
    for (const want of train.expected) {
      for (const attempt of lastRuns(tips, tree, want, train, isOfTree)) {
        const ended = result(attempt);
        if (attempt.full && ended?.complete)
          for (const name of [...failures.keys()].filter((one) => one.startsWith(`${want.name}\n`))) failures.delete(name);
        const names = ended?.stage === "tests" ? ended.tests.map((test) => `${want.name}\n${test}`) : [];
        for (const name of names) failures.set(name, ended?.complete || failures.get(name) === true);
      }
    }
  }
  return failures;
}

/** Every failure with a name in the last run of each commit with one of these trees, of a build too, which no car is passed over for. */
export function namedIn(tips: Tip[], trees: string[], train: Train): string[] {
  return trees.flatMap((tree) => train.expected.flatMap((want) => tips.flatMap((tip) => lastRuns([tip], tree, want, train, isOfTree))
    .flatMap((attempt) => (result(attempt)?.tests ?? []).map((test) => `${want.name}\n${test}`))));
}

/** The files with an error in the last runs of these trees whose build failed (logs.ts buildErrors). */
export function brokenIn(tips: Tip[], trees: string[], train: Train): Set<string> {
  const ends = trees.flatMap((tree) => train.expected.flatMap((want) => lastRuns(tips, tree, want, train, isOfTree).map(result)));
  return new Set(ends.flatMap((end) => (end?.stage === "build" ? end.tests.flatMap((error) => /^(\S+): /.exec(error)?.[1] ?? []) : [])));
}

/** Whether the last full run of this tree has all failures of a signature too. Null: it has not ended, was not read, or proves nothing. */
export function stillFails(signature: string, tips: Tip[], tree: string, train: Train): boolean | null {
  const [name, ...tests] = signature.split("\n");
  const want = train.expected.find((one) => one.name === name);
  const ends = (want ? lastRuns(tips, tree, want, train, () => ({ full }) => full === true) : []).map(result).filter((end) => end !== null && end.stage !== "setup");
  const shows = (end: (typeof ends)[number] | undefined) => tests.every((test) => end?.tests.includes(test));
  // One that stopped early and does not show them says nothing against a run before it that does.
  return ends.length ? shows(ends.findLast((end) => end?.complete || shows(end))) : null;
}

/**
 * Whether the jobs that this one says did not end well, `named`, broke only as the default branch does, and no other job of the same
 * workflow call broke. A name is that of a check, or of the job that a matrix made several checks of.
 */
function repeatsOnly(checks: Check[], want: Train["expected"][number], named: string[], over: Reading["over"]): boolean {
  const caller = `${callerOf(want.name)} / `;
  const broken = checks.filter(({ name, app, attempts }) => name !== want.name && app === want.app && name.startsWith(caller) && broke(attempts.findLast(finished)));
  const jobs = broken.map(({ name }) => name.slice(caller.length));
  return broken.every(({ name }) => over.some(({ check }) => check === name)) && named.every((one) => jobs.some((job) => job === one || job.startsWith(`${one} `)));
}

/**
 * The expected checks that only say how other jobs ended. The log of a failure is what shows that, so one is known by its failures on
 * any of these commits, when all of them that say something of the job repeat others.
 */
export function summariesOf(tips: Tip[], train: Train): Train["expected"] {
  const all = tips.flatMap((tip) => (tip.checks.is === "known" ? [tip.checks.value] : []));
  return train.expected.filter((want) => {
    const failures = all.flatMap((checks) => (expectedCheck(checks, want) ?? onOwnMachine(checks, want, train.expected))?.attempts ?? [])
      .flatMap(({ failure }) => (failure?.is === "known" ? [failure.value] : []))
      // A broken machine says nothing of the job, and neither does a log that nobody searched for this.
      .filter((failure) => failure.stage !== "setup" && isWhole(failure));
    return failures.length > 0 && failures.every(({ repeats }) => repeats?.length);
  });
}

/**
 * Read one commit's checks. A missing check is running until its allowance (three times its usual time) is over. `givenUp` says
 * whether the log of a failed attempt was asked for long enough. `summaries`: see summariesOf.
 */
export function readChecks(
  checks: Check[], pull: Pull | null, train: Train, baseline: Baseline, now: number, givenUp: (check: string, attempt: number) => boolean,
  summaries: Train["expected"] = [],
): Reading {
  // A repository whose expected checks are not known has nothing that could pass.
  const reading: Reading = { passes: train.expected.length > 0, over: [], failed: [], unread: [], ended: true, running: false, summariesGo: false, stuck: [] };
  const busy = checks.some(({ attempts }) => attempts.slice(-1).some((attempt) => !finished(attempt)));
  // A job that only repeats how others ended is judged by those, so it comes after them.
  const repeats = (want: Train["expected"][number]) => { const end = attemptsFor(checks, want).findLast(finished); return (end && result(end)?.repeats) || []; };
  for (const want of train.expected.toSorted((a, b) => repeats(a).length - repeats(b).length)) {
    const skip = skipCounts(checks, want, now);
    if (skip === "not yet") Object.assign(reading, { passes: false, running: true });
    if (skip !== "no") continue;
    const attempts = attemptsFor(checks, want);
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
    if (repeats(want).length && repeatsOnly(checks, want, repeats(want), reading.over)) {
      reading.over.push({ check: want.name, signature: signatureOf(want.name, lastEnded, end.tests), repeats: true });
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
      named: fresh.length > 0, inBase, whole: end.complete, skipped: lastEnded.state === "skipped", opaque: !known,
      seen: same.map((attempt) => attempt.endedAt ?? now), repeated: before !== undefined && same.includes(before), final: false,
    });
  }
  const jobs = train.expected.filter((want) => !summaries.includes(want));
  const isOver = (want: Train["expected"][number]) => { const last = attemptsFor(checks, want).at(-1); return !!last && finished(last) && skipCounts(checks, want, now) !== "not yet"; };
  if (reading.failed.some(({ check, skipped }) => !skipped && jobs.some(({ name }) => name === check)) && jobs.every(isOver)) Object.assign(reading, { ended: true, summariesGo: reading.running });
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
  if (attempt.state === "skipped") return provesFailure(checks) ? "not reached" : null;
  const base = result(attempt);
  if (failed.opaque) return base?.stage === "success" ? "fine" : "fails too";
  if (!base) return null;
  const [there, here] = [STAGES[base.stage], STAGES[failed.stage]];
  if (there === STAGES.setup && here > there) return null;
  if (there < here) return "not reached";
  if (there > here) return "fine";
  if (here === STAGES.setup) return "fails too";
  const names = failed.named ? failuresIn(failed.signature).map((one) => one.slice(failed.check.length + 1)) : [];
  if (names.length && names.every((name) => base.tests.includes(name))) return "fails too";
  // Without names nobody can compare. A build, and a job that stopped early, may have ended before it came to this failure.
  return names.length && base.tests.length && here === STAGES.tests && base.complete ? "fine" : "not reached";
}

/** The code under a car: its tree and, when that is a car's too, the tree of the newest default branch commit in it. */
export type Under = { tree: string; root: string | null };

/** The runs of this tree that say something about a failure and ended after it was first seen, oldest first. */
function runsUnder(failed: Failed, tips: Tip[], { tree, root }: Under, train: Train): { at: number; says: ReturnType<typeof runSays> }[] {
  const want = train.expected.find((one) => one.name === failed.check);
  const [first = 0] = failed.seen;
  // A pull request's run leaves out the tests its files do not reach. Those do as they do in the default branch's commit under it.
  const below = root === null ? undefined : runsUnder(failed, tips, { tree: root, root: null }, train).at(-1);
  return tips
    .flatMap((tip) => (tip.tree === tree && tip.checks.is === "known" ? [{ tip, checks: tip.checks.value }] : []))
    .flatMap(({ tip, checks }) => {
      const same = want ? attemptsFor(checks, want).filter(isOfTree(tip)) : [];
      return same.map((attempt) => ({ at: attempt.endedAt ?? 0, says: runSays(failed, attempt, checks), full: attempt.full }));
    })
    .filter((run) => run.at > first && run.says !== null)
    .flatMap(({ at, says, full }) => {
      if (full || says !== "fine") return [{ at, says }];
      return below?.says === "fine" ? [{ at: Math.max(at, below.at), says }] : [];
    })
    .toSorted((a, b) => a.at - b.at);
}

/**
 * Whether a probe of this tree is over and never ran this check: nothing can start it there. A check skipped behind a job that broke would
 * have run, and a later probe tells whether that one breaks still. `live`: the commits of the live probes.
 */
export function neverRuns(check: string, tips: Tip[], tree: string, train: Train, live: string[]): boolean {
  const want = train.expected.find((one) => one.name === check);
  const probes = tips.filter((tip) => tip.tree === tree && tip.pull.is === "known" && tip.pull.value?.number === 0 && !live.includes(tip.sha));
  const ran = (checks: Check[]) => want && attemptsFor(checks, want).some((attempt) => finished(attempt) && (attempt.state !== "skipped" || provesFailure(checks)));
  return probes.some((tip) => tip.checks.is === "known" && !ran(tip.checks.value));
}

/** Whether the car failed this way again after the last run of the code under it that was fine. */
export function failedSince(failed: Failed, tips: Tip[], under: Under, train: Train): boolean {
  const fine = runsUnder(failed, tips, under, train).findLast(({ says }) => says === "fine");
  return fine !== undefined && failed.seen.some((at) => at > fine.at);
}

/**
 * Where a failure of a car comes from, by the runs of the tree under it that ended after the failure was first seen: "outside" when
 * the last one fails too, "inside" when it does not. "Not reached": that tree breaks earlier, so nobody can compare. "Again": the
 * car has to fail once more. Null: that tree needs a run.
 */
export function provenBy(failed: Failed, tips: Tip[], under: Under, train: Train): Cause {
  if (failed.inBase) return "outside";
  const [first = 0] = failed.seen;
  const runs = runsUnder(failed, tips, under, train);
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

/**
 * What became of the rerun of a failed check. "Blocked": other jobs of the commit go on, and GitHub starts no rerun beside them.
 * Null: it failed again, hangs, or could not be started for as long as a hang takes. `notBefore`: the time from which a rerun may be started
 * at the earliest, when nobody could do it before: the time for it then counts from there if that is later than the end of the checks.
 */
export function rerunOf(signature: string, checks: Check[], train: Train, now: number, summaries: Train["expected"], notBefore: number | null = null): "passed" | "running" | "blocked" | "to start" | null {
  const want = train.expected.find((one) => one.name === signature.split("\n")[0]);
  const all = (want && expectedCheck(checks, want)?.attempts) ?? [];
  // What came before this failure, as a skipped job or a failed setup, is no first run of it.
  const attempts = all.slice(Math.max(all.findIndex((attempt) => want && finished(attempt) && hasFailure(signature, want.name, attempt)), 0));
  const last = attempts.at(-1);
  if (!want || !last) return null;
  const hangMs = 3 * want.usualMs, recent = (since: number) => now - since < hangMs;
  const failedAgain = !brokenOff(attempts, hangMs) && (!provesNothing(last) || sameFailure(signature, signatureOf(want.name, last, [])));
  if (attempts.length > 1 && failedAgain) {
    if (last.state === "success") return "passed";
    // One that waits for a machine does not hang.
    return !finished(last) && (last.startedAt === null || recent(last.startedAt)) ? "running" : null;
  }
  if (!finished(last) || last.state === "success") return null;
  const lasts = checks.flatMap((check) => check.attempts.slice(-1));
  const going = lasts.filter((attempt) => !finished(attempt));
  const isSummary = (attempt: Attempt) => summaries.some((one) => expectedCheck(checks, one)?.attempts.includes(attempt));
  // The jobs of a rerun appear one after the other: one that has begun is no hang, and brings this check too. A summary comes last.
  if (going.some((attempt) => attempt.n > 1 && !isSummary(attempt) && (attempt.startedAt === null || recent(attempt.startedAt)))) return "running";
  if (going.length) return "blocked";
  return recent(Math.max(notBefore ?? 0, ...lasts.map((attempt) => attempt.endedAt ?? 0))) ? "to start" : null;
}

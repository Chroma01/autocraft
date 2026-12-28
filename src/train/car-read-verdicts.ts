// What the read of a red car (car-read.ts) says, as verdicts: with `on` it decides whom a failure takes out of the train. Pure, and derived
// in every step from the stored answers, so no row says it a second time. The rules judge these verdicts as they judge every other one.
import type { CarReadCause } from "../merge/train/car-read-ask.ts";
import { attemptsFor, finished } from "./attempts.ts";
import { isCarCheck } from "./car-check-rules.ts";
import { hasFailed } from "./car-read-rules.ts";
import { testsOwnCode } from "./checks.ts";
import type { CarRead, Entry, Job, Snapshot, Verdict } from "./types.ts";
import { CONFIDENT, type Placed, type View } from "./view.ts";

/** How long a red car waits for its read, from when the read is asked. The answer usually takes one to three minutes; after this the verdicts on its single checks count. */
export const READ_WAIT_MS = 15 * 60_000;

type Read = Extract<Job, { kind: "car read" }>;
/** `nonPublic`: the model was shown what a dependency that is not public says, or nobody wrote down whether it was. */
type Answered = { sha: string; at: number; members: ReadonlySet<number>; causes: CarReadCause[]; failures: Map<string, CarRead["failures"][number]>; nonPublic: boolean };

const isReadOf = (sha: string) => (job: Job): job is Read => job.kind === "car read" && job.input.sha === sha;
const isOpen = (job: Read, now: number) => !job.result && now - job.requestedAt < READ_WAIT_MS;

/**
 * Whether the read of this red car may still come. Nobody goes out for its failures before, and none of its jobs is run again. The car waits
 * from when its run has ended red, also while logs of it are not read yet and the read is not asked: what was said of a single check then
 * is no more than what is said of it later.
 */
export function readMayStillCome(v: View, one: Placed): boolean {
  if (v.s.train.carRead !== "on" || one.car.kind !== "train" || !isRed(one)) return false;
  const job = v.s.jobs.find(isReadOf(one.car.tip.sha));
  return !job || isOpen(job, v.now);
}

/** Its run has ended with failures, of which those that are read say something, or not all are read yet. */
const isRed = (one: Placed): boolean => {
  const { tip, reading } = one;
  return hasFailed(one) || (!!reading?.ended && !reading.passes && reading.unread.length > 0 && !!testsOwnCode(tip));
};

/**
 * Whether the read of this commit was asked for, has no answer and is younger than the wait: also when its car was replaced meanwhile,
 * since a verdict follows an entry into any car. No verdict on a single check of the commit takes anybody out before.
 */
export const readIsComing = (s: Pick<Snapshot, "train" | "jobs">, sha: string, now: number): boolean =>
  s.train.carRead === "on" && s.jobs.some((job) => isReadOf(sha)(job) && isOpen(job, now));

/**
 * When the wait for the read of this commit ended, or the answer came if that was later. A PR that went out on a verdict of the commit
 * or of the read went out then at the earliest, so the window for the rerun that checks it (rerunOf) counts from there, not from the end
 * of the check. A result without the time of its answer counts from the end of the wait.
 */
export const readWaitEnd = (s: Pick<Snapshot, "train" | "jobs">, sha: string): number | null => {
  const job = s.train.carRead === "on" ? s.jobs.find(isReadOf(sha)) : undefined;
  return job ? Math.max(job.requestedAt + READ_WAIT_MS, job.result?.at ?? 0) : null;
};

/** When the open reads stop being waited for: the train must take a step then, whether or not anything else happens. */
export const readWaitsEnd = (train: Snapshot["train"], jobs: readonly Job[]): number[] =>
  train.carRead === "on" ? jobs.flatMap((job) => (job.kind === "car read" && !job.result ? [job.requestedAt + READ_WAIT_MS] : [])) : [];

function answered(jobs: readonly Job[]): Answered[] {
  return jobs.flatMap((job) => {
    if (job.kind !== "car read" || !job.result?.answer || !job.input.asked) return [];
    const { answer, failures } = job.result;
    return [{ sha: job.input.sha, at: job.requestedAt, members: new Set(job.input.asked.members), causes: answer.causes, failures: new Map(failures.map((one) => [one.id, one])), nonPublic: job.input.asked.nonPublic !== false }];
  });
}

/** Causes that no pull request of the train has to give way for. */
const NOBODY: readonly CarReadCause["cause"][] = ["random", "default_branch", "train_commit"];

/** The pull requests of the train that have to give way for this cause. Of two that do not fit together only the one that is to be repaired. */
function givesWay({ members }: Answered, { cause, prs, step }: CarReadCause): number[] {
  if (NOBODY.includes(cause)) return [];
  const named = prs.filter((pr) => members.has(pr)), repaired = step?.action === "repair_pr" ? named.filter((pr) => pr === step.pr) : [];
  return repaired.length ? repaired : cause === "car_pr" ? named : [];
}

/** Whether the answer settles the cause's failures: it is sure, and says who gives way or that nobody of the train does. */
const settles = (read: Answered, cause: CarReadCause): boolean =>
  cause.confidence >= CONFIDENT && (givesWay(read, cause).length > 0 || NOBODY.includes(cause.cause));

/** The causes of one failure, by its name: the read shows a test once, under the first job that failed with it. A job without one is left to its own verdict. */
const causesOf = (read: Answered, test: string): CarReadCause[] => read.causes.filter(({ failures }) => failures.some((id) => read.failures.get(id)?.test === test));

/**
 * The same verdicts, those on a car whose read is there corrected by it. What it is sure of takes the place of what was said of the single
 * check. Where it is not sure, that one still counts, unless the read suspects somebody or something else: then nobody goes out.
 */
export function withReads(s: Snapshot): Snapshot {
  const reads = s.train.carRead === "on" ? answered(s.jobs) : [];
  if (!reads.length) return s;
  const prOf = (id: number) => s.entries.find((entry) => entry.id === id)?.pr;
  const corrected = s.verdicts.flatMap((verdict): Verdict[] => {
    const read = reads.find(({ sha }) => sha === verdict.sha);
    if (!read || verdict.cause !== "entry" || verdict.source !== "model" || isCarCheck(verdict.signature)) return [verdict];
    const [check, ...tests] = verdict.signature.split("\n");
    // Whether the read does not object to this PR for this test: it says nothing of it, or is not sure and says the same. A cause that
    // puts the failure on something else than a PR of the train (chance, the default branch, a commit of the train) objects.
    const agrees = (pr: number | undefined, test: string) => {
      if (pr === undefined) return true;
      const causes = causesOf(read, test);
      return !causes.some((cause) => settles(read, cause)) && causes.every(({ cause, prs }) => cause === "unknown" || (!NOBODY.includes(cause) && prs.includes(pr)));
    };
    // The entries that stay for each test. Tests with the same entries stay together, so that what two PRs share is still one verdict on both.
    const kept = tests.flatMap((test) => {
      const entries = verdict.entries.filter((id) => agrees(prOf(id), test));
      return entries.length ? [{ test, entries }] : [];
    });
    if (kept.length === tests.length && kept.every((one) => one.entries.length === verdict.entries.length)) return [verdict];
    if (!kept.length) return [{ ...verdict, cause: "unknown", entries: [], confidence: 0, reason: "The read of the whole car finds another cause." }];
    const narrowed = [...Map.groupBy(kept, (one) => one.entries.join(","))].map(([, group]): Verdict => ({ ...verdict, signature: [check, ...group.map((one) => one.test)].join("\n"), entries: group[0]!.entries }));
    // The question of the single check stays answered under its own signature (decide.ts modelMayStillAnswer), whom it named or not.
    return narrowed.some((one) => one.signature === verdict.signature) ? narrowed : [{ ...verdict, cause: "unknown", entries: [], confidence: 0, reason: "The read of the whole car finds another cause for some of its tests." }, ...narrowed];
  });
  return { ...s, verdicts: [...reads.flatMap((read) => read.causes.flatMap((cause) => verdictsOf(s, read, cause))), ...corrected] };
}

/**
 * The entries in this commit: of its car and those below it or, when the car is gone, of its build and of what the build stands on, a car
 * or another build. Another version of a PR may hold the repair.
 */
function membersOf({ cars, jobs }: Snapshot, sha: string): Set<number> {
  const members: number[] = [], seen = new Set<string>();
  for (let at: string | undefined = sha; at && !seen.has(at); ) {
    seen.add(at);
    const car = cars.find(({ kind, tip }) => kind === "train" && tip.sha === at);
    if (car) {
      for (let below: typeof car | undefined = car; below; below = cars.find(({ id }) => id === below?.parent)) members.push(...below.members);
      break;
    }
    const built = jobs.find((job) => job.kind === "build" && job.result?.tip.sha === at);
    if (built?.kind !== "build" || !built.result) break;
    members.push(...built.result.placed);
    at = built.input.on;
  }
  return new Set(members);
}

/**
 * The checks of the commit that show this test: the one the read shows it under, and each expected check whose last finished attempt
 * failed with it. The read names a test only once, under the first job that failed with it.
 */
function checksWith({ tips, train }: Snapshot, sha: string, shown: string, test: string): string[] {
  const tip = tips.find((one) => one.sha === sha), checks = tip?.checks.is === "known" ? tip.checks.value : [];
  const more = train.expected.flatMap((want) => {
    const last = attemptsFor(checks, want).findLast(finished);
    return last?.state === "failed" && last.failure?.is === "known" && last.failure.value.tests.includes(test) ? [want.name] : [];
  });
  return [...new Set([shown, ...more])];
}

/** Whether the answer is sure in another cause of this failure that nobody of the train gives way for: no cause names a PR for it then. */
const contested = (read: Answered, cause: CarReadCause, failure: string): boolean =>
  read.causes.some((other) => other !== cause && NOBODY.includes(other.cause) && settles(read, other) && other.failures.includes(failure));

/**
 * What the comment on a PR that goes out says, and every other text for its readers that is made of it. After the model was shown what a
 * dependency that is not public says, that is none of its words: only what the PR's readers can see anyway, the car's run and that the
 * failure was traced to the PR. The failed checks and tests come with the verdict's signature.
 */
function reasonOf({ tips }: Snapshot, read: Answered, cause: CarReadCause): string {
  if (!read.nonPublic) return [cause.why, ...(cause.step ? [`To repair: ${cause.step.instruction}`] : [])].join("\n");
  const pull = tips.find((tip) => tip.sha === read.sha)?.pull, number = pull?.is === "known" ? pull.value?.number : undefined;
  return [number ? `It fails in the run of the merge train's #${number}.` : `It fails in the run of the merge train's commit ${read.sha}.`, "AutoCraft traced the failure to this PR"].join("\n");
}

/** One for each check that shows failures of the cause. */
function verdictsOf(s: Snapshot, read: Answered, cause: CarReadCause): Verdict[] {
  if (!settles(read, cause)) return [];
  const inCar = membersOf(s, read.sha), named = givesWay(read, cause).flatMap((pr) => s.entries.find((entry: Entry) => entry.pr === pr && inCar.has(entry.id))?.id ?? []);
  if (!named.length) return [];
  // What is contested is left out, not the failures of the cause that nobody contests.
  const failures = cause.failures.filter((id) => !contested(read, cause, id)).flatMap((id) => read.failures.get(id) ?? []), reason = reasonOf(s, read, cause);
  const shown = failures.flatMap(({ check, test }) => (test === null ? [] : checksWith(s, read.sha, check, test).map((one) => ({ check: one, test }))));
  return [...Map.groupBy(shown, ({ check }) => check)].map(([check, all]) => ({
    sha: read.sha, signature: [check, ...new Set(all.map(({ test }) => test).toSorted())].join("\n"), cause: "entry", entries: named, confidence: cause.confidence, reason, source: "model", at: read.at,
  }));
}

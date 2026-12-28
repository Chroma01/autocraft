// What the read of a red car (car-read.ts) says, as verdicts: with `on` it decides whom a failure takes out of the train. Pure, and derived
// in every step from the stored answers, so no row says it a second time. The rules judge these verdicts as they judge every other one.
import type { CarReadCause } from "../merge/train/car-read-ask.ts";
import { isCarCheck } from "./car-check-rules.ts";
import { hasFailed } from "./car-read-rules.ts";
import type { CarRead, Entry, Job, Snapshot, Verdict } from "./types.ts";
import { CONFIDENT, type Placed, type View } from "./view.ts";

/** How long a red car waits for its read. The answer usually takes one to three minutes; after this the verdicts on its single checks count. */
export const READ_WAIT_MS = 15 * 60_000;

type Read = Extract<Job, { kind: "car read" }>;
type Answered = { sha: string; at: number; members: ReadonlySet<number>; causes: CarReadCause[]; failures: Map<string, CarRead["failures"][number]> };

/** Whether the read of this red car may still come. Nobody goes out for its failures before, and none of its jobs is run again. */
export function readMayStillCome(v: View, one: Placed): boolean {
  if (v.s.train.carRead !== "on" || !hasFailed(one)) return false;
  const job = v.s.jobs.find((job): job is Read => job.kind === "car read" && job.input.sha === one.car.tip.sha);
  return !job || (!job.result && v.now - job.requestedAt < READ_WAIT_MS);
}

function answered(jobs: readonly Job[]): Answered[] {
  return jobs.flatMap((job) => {
    if (job.kind !== "car read" || !job.result?.answer || !job.input.asked) return [];
    const { answer, failures } = job.result;
    return [{ sha: job.input.sha, at: job.requestedAt, members: new Set(job.input.asked.members), causes: answer.causes, failures: new Map(failures.map((one) => [one.id, one])) }];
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
  const corrected = s.verdicts.map((verdict): Verdict => {
    const read = reads.find(({ sha }) => sha === verdict.sha);
    if (!read || verdict.cause !== "entry" || verdict.source !== "model" || isCarCheck(verdict.signature)) return verdict;
    const [, ...tests] = verdict.signature.split("\n");
    const agrees = (pr: number | undefined) => pr === undefined || tests.some((test) => {
      const causes = causesOf(read, test);
      return !causes.some((cause) => settles(read, cause)) && causes.every(({ cause, prs }) => cause === "unknown" || prs.includes(pr));
    });
    const entries = verdict.entries.filter((id) => agrees(prOf(id)));
    if (entries.length === verdict.entries.length) return verdict;
    return entries.length ? { ...verdict, entries } : { ...verdict, cause: "unknown", entries, confidence: 0, reason: "The read of the whole car finds another cause." };
  });
  return { ...s, verdicts: [...reads.flatMap((read) => read.causes.flatMap((cause) => verdictsOf(s, read, cause))), ...corrected] };
}

/** The entries in this commit: of its car and those below it or, when that is gone, of its build. Another version of a PR may hold the repair. */
function membersOf({ cars, jobs }: Snapshot, sha: string): Set<number> {
  const members = jobs.flatMap((job) => (job.kind === "build" && job.result?.tip.sha === sha ? job.result.placed : []));
  for (let car = cars.find(({ kind, tip }) => kind === "train" && tip.sha === sha); car; car = cars.find(({ id }) => id === car?.parent)) members.push(...car.members);
  return new Set(members);
}

/** One for each check that shows failures of the cause. */
function verdictsOf(s: Snapshot, read: Answered, cause: CarReadCause): Verdict[] {
  if (!settles(read, cause)) return [];
  const inCar = membersOf(s, read.sha), named = givesWay(read, cause).flatMap((pr) => s.entries.find((entry: Entry) => entry.pr === pr && inCar.has(entry.id))?.id ?? []);
  if (!named.length) return [];
  const failures = cause.failures.flatMap((id) => read.failures.get(id) ?? []), reason = [cause.why, ...(cause.step ? [`To repair: ${cause.step.instruction}`] : [])].join("\n");
  return [...Map.groupBy(failures.filter(({ test }) => test !== null), ({ check }) => check)].map(([check, all]) => ({
    sha: read.sha, signature: [check, ...all.map(({ test }) => test!).toSorted()].join("\n"), cause: "entry", entries: named, confidence: cause.confidence, reason, source: "model", at: read.at,
  }));
}

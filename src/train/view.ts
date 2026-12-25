// What one step looks at: the line of cars with their checks read, and the small questions and answers every rule shares.
import { createHash } from "node:crypto";
import type { Action, Answer, Car, Commit, Entry, Job, PrRead, Snapshot, Tip, Train } from "./types.ts";
import { baselineOf, provenBy, readChecks, sameFailure, testsOwnCode, type Baseline, type Cause, type Failed, type Reading, type Under } from "./checks.ts";
import { FOR_GOOD, due, isLong } from "./retry.ts";

export const DAY_MS = 86_400_000;

export type Placed = { car: Car; tip: Tip | undefined; reading: Reading | null };
export type View = {
  s: Snapshot; now: number; acts: Action[];
  /** The live cars from the bottom to the top, and the live probes. */
  line: Placed[]; probes: Placed[];
  /** Entries that go out, or are found merged, in this step. */
  leaving: Set<number>;
  /** Commits whose checks should run again, whether or not the wait for it is over. */
  reruns: Set<string>;
  /** Counts the cars made in this step. */
  made: number;
};

/** The key a job of this content has, in any process. */
export function jobKey(job: { kind: Job["kind"]; input: object }): string {
  return `${job.kind}:${createHash("sha256").update(JSON.stringify(job.input)).digest("hex").slice(0, 32)}`;
}

export function look(s: Snapshot, now: number): View {
  const cars: Car[] = [];
  const train = s.cars.filter((car) => car.kind === "train");
  let next = train.find((car) => !train.some((other) => other.id === car.parent));
  while (next && !cars.includes(next)) {
    cars.push(next);
    const below = next.id;
    next = train.find((car) => car.parent === below);
  }
  const read = (car: Car, line: Car[]): Placed => {
    const tip = s.tips.find((one) => one.sha === car.tip.sha);
    if (tip?.checks.is !== "known" || tip.pull.is !== "known") return { car, tip, reading: null };
    const baseline = excused(s.tips, testsOwnCode(tip) ? line : [], s.train);
    const reading = readChecks(tip.checks.value, tip.pull.value, s.train, baseline, now, logsGivenUp(s, tip.sha, now));
    // GitHub refused the rerun for good, as for a check that is no Actions job: the one failure is all there will be.
    const final = refusedForGood(s, `rerun:${tip.sha}`) !== null;
    return { car, tip, reading: final ? { ...reading, failed: reading.failed.map((one) => ({ ...one, repeated: true, final })) } : reading };
  };
  return {
    s, now, acts: [], leaving: new Set(), reruns: new Set(), made: 0,
    line: cars.map((car, i) => read(car, cars.slice(0, i + 1))),
    probes: s.cars.filter((car) => car.kind === "probe").map((car) => read(car, [])),
  };
}

/** What was said when this was refused in a way that no later try can change. */
export function refusedForGood(s: Snapshot, what: string): string | null {
  const last = s.waits.find((wait) => wait.what === what)?.last;
  return last?.is === "refused" && last.text.startsWith(FOR_GOOD) ? last.text.slice(FOR_GOOD.length) : null;
}

export const logWait = (sha: string, check: string, attempt: number) => `log:${sha}:${check}:${attempt}`;
/** Whether the log of a failed attempt was asked for in vain for 30 min. It then counts as a failure nobody can name. */
export const logsGivenUp = (s: Snapshot, sha: string, now: number) => (check: string, attempt: number) =>
  isLong(s.waits.find((wait) => wait.what === logWait(sha, check, attempt)), now);

/** The trees that hold only what the default branch has: under the bottom car, and each head merged in since. */
export function baseTrees(cars: Car[]): string[] {
  return [...cars.slice(0, 1).map((car) => car.base.tree), ...cars.flatMap((car) => (car.sync ? [car.sync.tree] : []))];
}

/**
 * The failures that the last of these cars may land over: those of the newest default branch commit it holds, since an older one says
 * nothing about what was repaired. A bottom car with a head merged in stands on what has landed, which may have repaired more. That a job
 * which ran all its tests has shown a failure may be known from an older commit.
 */
export function excused(tips: Tip[], cars: Car[], train: Train): Baseline {
  const newest = cars.slice(1).findLast((car) => car.sync)?.sync;
  const trees = newest ? [newest.tree] : cars.slice(0, 1).flatMap(({ sync, base }) => [...(sync ? [sync.tree] : []), base.tree]);
  const all = baseTrees(cars).map((tree) => baselineOf(tips, [tree], train));
  return new Map([...baselineOf(tips, trees, train)].map(([name, complete]) => [name, complete || all.some((one) => one.get(name) === true)]));
}

export const yes = (answer: Answer<boolean> | undefined) => answer?.is === "known" && answer.value;
export const no = (answer: Answer<boolean> | undefined) => answer?.is === "known" && !answer.value;
export const entryOf = (v: View, id: number) => v.s.entries.find((entry) => entry.id === id);
export const isLive = (entry: Entry | undefined): entry is Entry => entry?.state === "waiting" || entry?.state === "riding";
export const isOut = (v: View, id: number) => entryOf(v, id)?.state === "out" || v.acts.some((act) => act.do === "out" && act.entry === id);
/** The members that ride on: neither out, nor going out, nor landed. */
export const riders = (v: View, car: Car) => car.members.filter((id) => isLive(entryOf(v, id)) && !v.leaving.has(id));
export const pullOf = (tip: Tip | undefined) => (tip?.pull.is === "known" ? tip.pull.value : null);
export const mayTry = (v: View, what: string) => due(v.s.waits.find((wait) => wait.what === what), v.now);
export const nextId = (v: View) => `${v.s.train.version}.${++v.made}`;
export const runIsOver = ({ reading }: Placed) => reading !== null && reading.ended && !reading.running && !reading.stuck.length;

export function readOf(v: View, id: number): PrRead | null {
  const answer = v.s.prs[id];
  return answer?.is === "known" ? answer.value : null;
}

/** The commit that tells whether a car's failure is its own: what its members stand on, or the head that a sync merged in. */
export const under = (at: number, car: Car) => (at === 0 ? car.base : (car.sync ?? car.base));
/** The newest commit of the default branch that this car holds: its failures excuse the car's (excused). */
export const baseOf = (v: View, at: number): Commit => {
  const cars = v.line.slice(0, at + 1).map(({ car }) => car);
  return cars.slice(1).findLast((car) => car.sync)?.sync ?? cars[0]!.base;
};
/** The same as code to compare with. A car below brings the default branch's commit that it stands on. */
export function codeUnder(v: View, at: number, car: Car): Under {
  if (at === 0 || car.sync) return { tree: under(at, car).tree, root: null };
  const synced = v.line.slice(1, at).findLast((one) => one.car.sync)?.car.sync;
  return { tree: car.base.tree, root: (synced ?? v.line[0]?.car.base)?.tree ?? null };
}
/** Whether a run of the code under this car could not be read now: then its baseline may be larger than it looks. */
export function baseUnknown(v: View, at: number): boolean {
  const car = v.line[at]?.car;
  if (v.line.slice(0, at + 1).some(({ tip }) => testsOwnCode(tip) === null)) return true;
  const trees = [...baseTrees(v.line.slice(0, at + 1).map((one) => one.car)), ...(car ? [under(at, car).tree] : [])];
  return v.s.tips.some((tip) => tip.checks.is !== "known" && trees.includes(tip.tree));
}

/** A failure with a name was often seen on an earlier car of the last day: a run of the base since then tells enough. */
export function firstSeen(v: View, failed: Failed): Failed {
  if (!failed.named) return failed;
  const same = v.s.jobs.filter((job) => job.kind === "diagnosis" && sameFailure(job.input.signature, failed.signature));
  const asked = same.map((job) => job.requestedAt).filter((at) => v.now - at <= DAY_MS);
  return { ...failed, seen: [Math.min(...asked, ...failed.seen), ...failed.seen] };
}

/** Where a failure comes from, by the runs of this tree alone. */
export function proofOn(v: View, tree: string, failed: Failed): Cause {
  if (v.s.tips.some((tip) => tip.checks.is !== "known" && tip.tree === tree)) return "unknown";
  return provenBy(firstSeen(v, failed), v.s.tips, { tree, root: null }, v.s.train);
}

/** Where a failure of the car at this place comes from. What a car below has from outside, this one has too. */
export function proof(v: View, at: number, failed: Failed): Cause {
  if (baseUnknown(v, at) || (v.line[at] && !testsOwnCode(v.line[at].tip))) return "unknown";
  const own = (place: number, one: Failed) => {
    const car = v.line[place]?.car;
    return car ? provenBy(firstSeen(v, one), v.s.tips, codeUnder(v, place, car), v.s.train) : null;
  };
  const comparable = v.line.slice(0, at).map(({ tip, reading }) => (testsOwnCode(tip) ? (reading?.failed ?? []) : []));
  const same = comparable.map((all) => all.find((one) => sameFailure(one.signature, failed.signature)));
  if (same.some((one, below) => one && own(below, one) === "outside")) return "outside";
  return own(at, failed) ?? (provenAtSplit(v, at, failed) ? "inside" : null);
}

/**
 * The code under this commit was fine when the car was split. An upper half has the commit still: what has left it since stood in cars
 * below that passed, or the commit would be another. One entry alone needs a failure of its own on the present base.
 */
function provenAtSplit(v: View, at: number, failed: Failed): boolean {
  const car = v.line[at]?.car;
  if (!car || car.members.length < 2 || failed.stage === "setup" || !v.line.slice(0, at).every(({ reading }) => reading?.passes)) return false;
  return v.s.verdicts.some((one) => one.source === "probe" && one.sha === car.tip.sha && sameFailure(one.signature, failed.signature));
}
/** The failures of a car with their causes. Jobs behind a failed one are skipped: they say nothing of their own. */
export function causes(v: View, at: number): { failed: Failed; cause: Cause }[] {
  const all = v.line[at]?.reading?.failed ?? [];
  const real = all.filter((failed) => !failed.skipped);
  return (real.length ? real : all).map((failed) => ({ failed, cause: proof(v, at, failed) }));
}

export function tell(v: View, key: string, pr: number | null, body: string, why: string, wait: string | null = null): void {
  if (v.s.told.includes(key) || v.acts.some((act) => act.do === "tell" && act.row.key === key)) return;
  v.acts.push({ do: "tell", row: { key, pr, body, sentAt: null }, wait, why });
}

export function ask(v: View, job: Job, why: string): void {
  if (v.s.jobs.some((one) => one.key === job.key) || v.acts.some((act) => act.do === "job" && act.job.key === job.key)) return;
  v.acts.push({ do: "job", job, why });
}

/** With what hangs on the same commit: GitHub reruns nothing before that is cancelled, and the rerun cancels only what it names. */
export function rerun(v: View, sha: string, checks: { check: string; attempt: number }[], why: string): void {
  const wait = `rerun:${sha}`;
  if (checks.length) v.reruns.add(sha);
  if (!checks.length || !mayTry(v, wait) || v.acts.some((act) => act.do === "rerun" && act.sha === sha)) return;
  const stuck = [...v.line, ...v.probes].find(({ car }) => car.tip.sha === sha)?.reading?.stuck ?? [];
  const all = [...checks, ...stuck.filter((one) => !checks.some(({ check }) => check === one.check))];
  v.acts.push({ do: "rerun", sha, checks: all.map(({ check, attempt }) => ({ name: check, attempt })), wait, why });
}

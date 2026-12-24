// The rules of the merge train: from what one step knows to what it does. Pure: no clock, no I/O, no randomness.
// Each rule acts only on known facts. What is unknown is collected in one place (unknowns) and becomes a wait.
import { createHash } from "node:crypto";
import type { Action, Answer, BuildInput, Built, Car, Entry, Exit, Job, PrRead, RetireCause, Snapshot, Tip, Verdict } from "./types.ts";
import { baselineOf, provenBy, readChecks, sameFailure, type Failed, type Reading } from "./checks.ts";
import { conflictExit, culpritExit, exitOf, landingBar, mergedOutside } from "./eligible.ts";
import { due, isLong, overdue, settled, shouldTell } from "./retry.ts";

const CONFIDENT = 0.8;

type Placed = { car: Car; tip: Tip | undefined; reading: Reading | null };
type View = {
  s: Snapshot; now: number; acts: Action[];
  /** The live cars from the bottom to the top, and the live probes. */
  line: Placed[]; probes: Placed[];
  /** Entries that go out, or are found merged, in this step. */
  leaving: Set<number>;
  /** Counts the cars made in this step. */
  made: number;
};

/** The key a job of this content has, in any process. */
export function jobKey(job: { kind: Job["kind"]; input: object }): string {
  return `${job.kind}:${createHash("sha256").update(JSON.stringify(job.input)).digest("hex").slice(0, 32)}`;
}

export function decide(s: Snapshot, now: number): Action[] {
  const v = look(s, now);
  // The first rule that changes the line, or needs it to stay as it is, ends the turn of the others.
  [finishLanding, takeOut, land, replaceDeadCar, actOnRedCar, formCar].some((rule) => rule(v));
  readProbes(v);
  startRuns(v);
  askForAnswers(v);
  rerunStuckChecks(v);
  cleanUp(v);
  keepWaits(v);
  return v.acts;
}

// ---- what the snapshot says ----

function look(s: Snapshot, now: number): View {
  const cars: Car[] = [];
  const train = s.cars.filter((car) => car.kind === "train");
  let next = train.find((car) => !train.some((other) => other.id === car.parent));
  while (next && !cars.includes(next)) {
    cars.push(next);
    const below = next.id;
    next = train.find((car) => car.parent === below);
  }
  const read = (car: Car, trees: string[]): Placed => {
    const tip = s.tips.find((one) => one.sha === car.tip.sha);
    if (tip?.checks.is !== "known" || tip.pull.is !== "known") return { car, tip, reading: null };
    const baseline = baselineOf(s.tips, trees, s.train);
    return { car, tip, reading: readChecks(tip.checks.value, tip.pull.value, s.train, baseline, now, logsGivenUp(s, tip.sha, now)) };
  };
  return {
    s, now, acts: [], leaving: new Set(), made: 0,
    line: cars.map((car, i) => read(car, baseTrees(cars.slice(0, i + 1)))),
    probes: s.cars.filter((car) => car.kind === "probe").map((car) => read(car, [])),
  };
}

const logWait = (sha: string, check: string, attempt: number) => `log:${sha}:${check}:${attempt}`;
/** Whether the log of a failed attempt was asked for in vain for 30 min. It then counts as a failure nobody can name. */
const logsGivenUp = (s: Snapshot, sha: string, now: number) => (check: string, attempt: number) =>
  isLong(s.waits.find((wait) => wait.what === logWait(sha, check, attempt)), now);

/** The trees that hold only what the default branch has: under the bottom car, and each head merged in since. */
function baseTrees(cars: Car[]): string[] {
  return [...cars.slice(0, 1).map((car) => car.base.tree), ...cars.flatMap((car) => (car.sync ? [car.sync.tree] : []))];
}

const yes = (answer: Answer<boolean> | undefined) => answer?.is === "known" && answer.value;
const no = (answer: Answer<boolean> | undefined) => answer?.is === "known" && !answer.value;
const entryOf = (v: View, id: number) => v.s.entries.find((entry) => entry.id === id);
const isLive = (entry: Entry | undefined): entry is Entry => entry?.state === "waiting" || entry?.state === "riding";
const isOut = (v: View, id: number) => entryOf(v, id)?.state === "out" || v.acts.some((act) => act.do === "out" && act.entry === id);
/** The members that ride on: neither out, nor going out, nor landed. */
const riders = (v: View, car: Car) => car.members.filter((id) => isLive(entryOf(v, id)) && !v.leaving.has(id));
const pullOf = (tip: Tip | undefined) => (tip?.pull.is === "known" ? tip.pull.value : null);
const mayTry = (v: View, what: string) => due(v.s.waits.find((wait) => wait.what === what), v.now);
const nextId = (v: View) => `${v.s.train.version}.${++v.made}`;
const runIsOver = ({ reading }: Placed) => reading !== null && reading.ended && !reading.running && !reading.stuck.length;

function readOf(v: View, id: number): PrRead | null {
  const answer = v.s.prs[id];
  return answer?.is === "known" ? answer.value : null;
}

/** The commit that tells whether a car's failure is its own: what its members stand on, or the head that a sync merged in. */
const under = (at: number, car: Car) => (at === 0 ? car.base : (car.sync ?? car.base));
const proof = (v: View, at: number, car: Car, failed: Failed) => provenBy(failed, v.s.tips, under(at, car).tree, v.s.train);

/** The lowest car with a member that is out, or that cannot be merged into the default branch. */
function deadCar(v: View): { at: number; cause: "conflict" | "member out" } | null {
  for (const [at, { car, tip }] of v.line.entries()) {
    if (yes(tip?.conflict) || (at === 0 && no(v.s.rooted))) return { at, cause: "conflict" };
    if (car.members.some((id) => isOut(v, id))) return { at, cause: "member out" };
  }
  return null;
}

function tell(v: View, key: string, pr: number | null, body: string, why: string, wait: string | null = null): void {
  if (v.s.told.includes(key) || v.acts.some((act) => act.do === "tell" && act.row.key === key)) return;
  v.acts.push({ do: "tell", row: { key, pr, body, sentAt: null }, wait, why });
}

function ask(v: View, job: Job, why: string): void {
  if (v.s.jobs.some((one) => one.key === job.key) || v.acts.some((act) => act.do === "job" && act.job.key === job.key)) return;
  v.acts.push({ do: "job", job, why });
}

// ---- landing ----

/** A merge was asked for: did it happen? The pull request's own state is the only proof. */
function finishLanding(v: View): boolean {
  const merged = v.line.findLastIndex(({ tip }) => pullOf(tip)?.state === "merged");
  if (merged >= 0) {
    const cars = v.line.slice(0, merged + 1).map(({ car }) => car);
    v.acts.push({ do: "landed", cars: cars.map((car) => car.id), why: `the pull request of ${cars.at(-1)?.tip.sha} is merged` });
    for (const id of cars.flatMap((car) => riders(v, car))) {
      const [entry, read] = [entryOf(v, id), readOf(v, id)];
      if (!entry || !read || read.state === "merged" || read.head === entry.sha) continue;
      tell(v, `landed:${id}`, entry.pr, `${entry.sha} has landed. The PR stays open with the commits pushed after it.`, `its head is ${read.head}`);
    }
    return true;
  }
  const at = v.line.findIndex(({ car }) => car.state === "landing");
  const landing = v.line[at];
  if (!landing) return false;
  if (landing.tip?.pull.is !== "known") return true;
  const back = (why: string) => v.acts.push({ do: "car state", car: landing.car.id, to: "testing", why });
  const last = v.s.waits.find((one) => one.what === `merge:${landing.car.id}`)?.last;
  const rule = mayLand(v, at);
  if (last?.is === "refused") back(`GitHub refused the merge: ${last.text}`);
  else if (rule.is === "no") back(rule.why);
  else if (rule.is === "stale") readAgain(v, landing.car, rule.entries);
  else if (rule.is === "yes" && mayTry(v, `merge:${landing.car.id}`)) merge(v, landing.car, rule, "the merge was asked for and has not happened");
  return true;
}

type Landing = { is: "yes"; pull: number; over: string[] } | { is: "no"; why: string } | { is: "stale"; entries: number[] } | { is: "unknown" };

/** The five conditions of a landing. "No" is a known fact against it. */
function mayLand(v: View, at: number): Landing {
  const { train, rooted, landedToday, prs } = v.s;
  const one = v.line[at];
  if (!one?.reading || one.tip?.pull.is !== "known") return { is: "unknown" };
  const pull = one.tip.pull.value;
  const { conflict, behind } = one.tip;
  const bars = v.line.slice(0, at + 1).flatMap(({ car }) => car.members).map((id) => {
    const entry = entryOf(v, id);
    return { id, bar: entry ? landingBar(entry, prs[id], train.branch, v.now) : ("unknown" as const) };
  });
  const exit = bars.find(({ id, bar }) => bar === "exit" || isOut(v, id));
  if (!one.reading.passes) return { is: "no", why: "its checks do not pass" };
  if (pull?.state !== "open") return { is: "no", why: "its pull request is not open" };
  if (exit) return { is: "no", why: `entry ${exit.id} may not land` };
  if (no(rooted)) return { is: "no", why: "the default branch was rewound under it" };
  if (yes(conflict)) return { is: "no", why: "it conflicts with the default branch" };
  if (train.paused) return { is: "no", why: "the train is paused" };
  if (train.dailyLimit !== null && landedToday >= train.dailyLimit) return { is: "no", why: "the daily limit is reached" };
  if (train.strict && behind.is === "known" && behind.value !== "nothing") return { is: "no", why: "GitHub wants it up to date" };
  if (!yes(rooted) || !no(conflict) || (train.strict && behind.is !== "known") || bars.some(({ bar }) => bar === "unknown")) return { is: "unknown" };
  const stale = bars.filter(({ bar }) => bar === "stale").map(({ id }) => id);
  return stale.length ? { is: "stale", entries: stale } : { is: "yes", pull: pull.number, over: one.reading.over };
}

function readAgain(v: View, car: Car, entries: number[]): boolean {
  const wait = `read:${car.id}`;
  if (!mayTry(v, wait)) return false;
  v.acts.push({ do: "read", entries, wait, why: `car ${car.id} passes, and these reads are older than a minute` });
  return true;
}

function merge(v: View, car: Car, rule: Landing & { is: "yes" }, why: string): void {
  v.acts.push({ do: "merge", car: car.id, pull: rule.pull, sha: car.tip.sha, over: rule.over, wait: `merge:${car.id}`, why });
}

/** Land the highest car that may land: it carries every car below it. */
function land(v: View): boolean {
  for (const [at, { car }] of [...v.line.entries()].toReversed()) {
    if (!mayTry(v, `merge:${car.id}`)) continue;
    const rule = mayLand(v, at);
    if (rule.is === "stale" && readAgain(v, car, rule.entries)) return true;
    if (rule.is !== "yes") continue;
    const why = rule.over.length ? `passes; ${rule.over.join(", ")} failed only as the default branch does` : "every expected check succeeded";
    v.acts.push({ do: "car state", car: car.id, to: "landing", why });
    merge(v, car, rule, why);
    return true;
  }
  return false;
}

// ---- entries that go out ----

/** The nine reasons, and PRs merged by hand. The line itself changes in replaceDeadCar. */
function takeOut(v: View): boolean {
  for (const entry of v.s.entries.filter(isLive)) {
    const read = readOf(v, entry.id);
    if (read && mergedOutside(read)) {
      v.leaving.add(entry.id);
      v.acts.push({ do: "landed outside", entry: entry.id, why: "its approved commit is in the default branch" });
      continue;
    }
    const exit = (read && exitOf(entry, read, v.s.train.branch)) ?? unresolvable(v, entry) ?? named(v, entry);
    if (exit) putOut(v, entry, exit);
  }
  return false;
}

function putOut(v: View, entry: Entry, exit: Exit): void {
  v.leaving.add(entry.id);
  v.acts.push({ do: "out", entry: entry.id, exit, why: exit.evidence });
  const back = ["held", "closed", "draft"].includes(exit.reason) ? "It comes back when that ends." : "A new approval brings it back.";
  tell(v, `out:${entry.id}`, entry.pr, `Taken out of the merge train (${exit.reason}): ${exit.evidence}\n${back}`, exit.evidence);
}

function unresolvable(v: View, entry: Entry): Exit | null {
  if (entry.state !== "waiting") return null;
  for (const job of v.s.jobs) {
    if (job.kind === "resolution" && job.input.entry === entry.id && job.result?.resolved === false) return conflictExit(job.result.why);
    if (job.kind === "build" && job.result?.conflicts.some((one) => one.entry === entry.id && one.personOnly))
      return conflictExit("it conflicts in a file that only a person may write");
  }
  return null;
}

/** A verdict names it, and the failure still stands. The verdict may be late: it follows the entry into any car. */
function named(v: View, entry: Entry): Exit | null {
  for (const verdict of v.s.verdicts) {
    if (verdict.cause !== "entry" || verdict.confidence < CONFIDENT || !verdict.entries.includes(entry.id)) continue;
    if (entry.cleared.some((signature) => sameFailure(signature, verdict.signature)) || !stands(v, verdict)) continue;
    const { signature, source } = verdict;
    return culpritExit(`${signature}\n${verdict.reason} (confidence ${verdict.confidence})`, { signature, source });
  }
  return null;
}

/** The run it speaks of has ended and still fails that way, and the default branch does not. */
function stands(v: View, verdict: Verdict): boolean {
  const found = v.line.findIndex(({ car }) => car.tip.sha === verdict.sha);
  const at = Math.max(found, 0);
  const car = v.line[at]?.car;
  const tip = v.s.tips.find((one) => one.sha === verdict.sha);
  let reading = v.line[found]?.reading ?? null;
  if (found < 0 && tip?.checks.is === "known") {
    const baseline = baselineOf(v.s.tips, baseTrees(v.line.map((one) => one.car)), v.s.train);
    reading = readChecks(tip.checks.value, null, v.s.train, baseline, v.now, logsGivenUp(v.s, tip.sha, v.now));
  }
  const same = reading?.ended ? reading.failed.filter((failed) => sameFailure(failed.signature, verdict.signature)) : [];
  return same.some((failed) => !car || proof(v, at, car, failed) !== "outside");
}

// ---- replacing cars ----

type Group = { members: number[]; sync: string | null; replaces: string };

function replaceDeadCar(v: View): boolean {
  const dead = deadCar(v);
  if (!dead) return false;
  // A run that has a failure is finished and read first: it tells about the successor.
  const reading = v.line[dead.at]?.reading;
  if (reading && !reading.unread.length && (!reading.failed.length || reading.ended)) replace(v, dead.at, dead.cause);
  return true;
}

/** The same cars without what went out, in one transaction once all of them are built. After a second loss the bottom is halved. */
function replace(v: View, from: number, cause: "conflict" | "member out"): void {
  const old = v.line.slice(from).map(({ car }) => car);
  const below = v.line[from - 1]?.car;
  const head = v.s.head.is === "known" ? v.s.head.value.sha : null;
  const onHead = cause === "conflict";
  const first = old[0];
  if (!first || (onHead && !head)) return;
  const stranded = strandedBy(v, old);
  const groups: Group[] = old.map((car, i) => ({
    members: riders(v, car).filter((id) => !stranded.has(id)), replaces: car.id,
    sync: onHead ? (i === 0 && below ? head : null) : (car.sync?.sha ?? null),
  }));
  const bottom = groups[0];
  if (from === 0 && v.s.train.losses >= 1 && bottom && bottom.members.length > 1) {
    const half = Math.ceil(bottom.members.length / 2);
    groups.splice(0, 1, { ...bottom, members: bottom.members.slice(0, half) }, { ...bottom, sync: null, members: bottom.members.slice(half) });
  }
  const cars = buildLine(v, groups, below || !onHead || !head ? first.on : head, first.parent);
  if (!cars) return;
  relink(v, old, cars, cause, from === 0 ? 1 : 0, onHead ? "it cannot be merged into the default branch" : "a member went out");
  for (const id of stranded) {
    const entry = entryOf(v, id);
    if (entry) tell(v, `stranded:${id}`, entry.pr, "It waits: a PR it must land after was taken out of the merge train.", "a PR in `after` went out");
  }
}

/** Members that must land after one that went out, directly or through another. */
function strandedBy(v: View, cars: Car[]): Set<number> {
  const stranded = new Set<number>();
  const gone = new Set<number>();
  for (const id of cars.flatMap((car) => car.members)) {
    const entry = entryOf(v, id);
    if (!entry || (!isOut(v, id) && !entry.after.some((number) => gone.has(number)))) continue;
    gone.add(entry.pr);
    if (!isOut(v, id) && isLive(entry)) stranded.add(id);
  }
  return stranded;
}

/** The cars of these groups, one on the other. Null while a build is missing: it is asked for, lowest first. */
function buildLine(v: View, groups: Group[], start: string, parent: string | null): Car[] | null {
  const cars: Car[] = [];
  let on = start;
  for (const { members, sync, replaces } of groups) {
    if (!members.length && !sync) continue;
    const input = { on, sync, entries: members, probe: null, resolutions: resolutionsFor(v, members) };
    const built = build(v, input, `successor of car ${replaces}`);
    if (!built) return null;
    if (!built.placed.length && !built.sync) continue;
    cars.push(newCar(v, built, on, cars.at(-1)?.id ?? parent, replaces));
    on = built.tip.sha;
  }
  return cars;
}

function build(v: View, input: BuildInput, why: string): Built | null {
  const key = jobKey({ kind: "build", input });
  const job = v.s.jobs.find((one) => one.key === key);
  if (!job) ask(v, { key, requestedAt: v.now, kind: "build", input, result: null }, why);
  return job?.kind === "build" ? job.result : null;
}

function newCar(v: View, built: Built, on: string, parent: string | null, replaces: string | null, kind: Car["kind"] = "train"): Car {
  const { tip, sync, pin, base, placed: members } = built;
  return { id: nextId(v), kind, parent, members, tip, createdAt: v.now, replaces, on, sync, pin, base, state: "testing", endCause: null };
}

/** Retire and insert in one transaction. A member in no new car goes back to waiting. */
function relink(v: View, old: Car[], insert: Car[], cause: RetireCause, losses: 0 | 1, why: string): void {
  const placed = new Set(insert.flatMap((car) => car.members));
  const retire = old.map((car, i) => ({ car: car.id, cause: i === 0 ? cause : ("car below replaced" as const) }));
  const waiting = old.flatMap((car) => riders(v, car)).filter((id) => !placed.has(id));
  v.acts.push({ do: "cars", retire, insert, waiting, losses, why });
}

// ---- a red car ----

/** Only the lowest red car is acted on: those above it are red for at least the same reason. */
function actOnRedCar(v: View): boolean {
  const at = v.line.findIndex(({ reading }) => reading?.ended && reading.failed.length);
  const one = v.line[at];
  if (!one?.reading) return false;
  const { car, reading } = one;
  // Jobs behind a failed one are skipped: they say nothing of their own.
  const real = reading.failed.filter((failed) => !failed.skipped);
  const failures = real.length ? real : reading.failed;
  if (reading.running) return false;
  // With an untested car below, nobody can say which of the two is the cause. A car of only a sync adds no entries to doubt.
  const provable = at === 0 || !car.members.length;
  const proven = (provable ? failures : [])
    .filter((failed) => failed.repeated && !modelMayStillAnswer(v, car, failed))
    .map((failed) => ({ failed, cause: proof(v, at, car, failed) }));
  const inside = proven.filter(({ cause }) => cause === "inside").map(({ failed }) => failed);
  if (inside[0]) {
    clearWronglyNamed(v, inside);
    causeInside(v, at, car, inside[0]);
    return true;
  }
  rerun(v, car.tip.sha, failures.filter((failed) => !failed.repeated || failed.stage === "setup"), "a failure counts when it happens twice");
  const base = under(at, car);
  for (const { failed, cause } of proven) {
    if (cause !== "outside") continue;
    const body = `The merge train's commit ${car.tip.sha} fails, and so does the code under it without any PR:\n${failed.signature}`;
    tell(v, `outside:${base.tree}:${failed.signature}`, null, body, "the base fails the same way");
  }
  const open = proven.filter(({ cause }) => cause === null).map(({ failed }) => failed.firstSeen);
  if (open.length) probe(v, base.sha, Math.max(...open));
  return false;
}

function modelMayStillAnswer(v: View, car: Car, failed: Failed): boolean {
  if (v.s.verdicts.some((verdict) => verdict.sha === car.tip.sha && verdict.signature === failed.signature)) return false;
  const { key } = diagnosis(v, car.tip.sha, failed);
  const job = v.s.jobs.find((one) => one.key === key);
  return isForModel(failed) && (!job || !overdue(job, v.now));
}

/** The base is fine, so an entry is at fault: the only one, or one in either half. */
function causeInside(v: View, at: number, car: Car, { signature }: Failed): void {
  const members = riders(v, car);
  const only = members.length === 1 ? entryOf(v, members[0] ?? 0) : undefined;
  if (only) {
    const reason = "It is the only PR of a car that failed twice, and the code under the car does not fail.";
    const found = { cause: "entry", source: "elimination", confidence: 1 } as const;
    v.acts.push({ do: "verdict", verdict: { ...found, sha: car.tip.sha, signature, entries: [only.id], reason, at: v.now }, why: reason });
    putOut(v, only, culpritExit(`${signature}\n${reason}`, { signature, source: found.source }));
  } else if (members.length) split(v, at, car, members);
  // The line is fine without the default branch's new commits and fails with them: a conflict that git does not see.
  else replace(v, 0, "conflict");
}

/** The lower half gets a run; the upper half keeps the commit and its red result. */
function split(v: View, at: number, car: Car, members: number[]): void {
  const half = members.slice(0, Math.ceil(members.length / 2));
  const [low] = buildLine(v, [{ members: half, sync: car.sync?.sha ?? null, replaces: car.id }], car.on, car.parent) ?? [];
  if (!low) return;
  const again = (old: Car, parent: string): Car => ({ ...old, id: nextId(v), parent, replaces: old.id, createdAt: v.now, state: "testing" });
  const upper = { ...again(car, low.id), members: car.members.filter((id) => !half.includes(id)), on: low.tip.sha, sync: null, base: low.tip };
  const insert = [low, upper];
  const above = v.line.slice(at + 1).map((one) => one.car);
  for (const old of above) insert.push(again(old, insert.at(-1)?.id ?? upper.id));
  relink(v, [car, ...above], insert, "split", 0, "it failed twice, its base does not fail, and nobody can name the PR");
}

/** Cars without them fail the same way: they did not cause it. One that was alone in its car did. */
function clearWronglyNamed(v: View, inside: Failed[]): void {
  for (const culprit of v.s.culprits) {
    const failure = culprit.out?.failure;
    if (!failure || failure.source === "elimination" || v.s.entries.some((entry) => entry.pr === culprit.pr && isLive(entry))) continue;
    if (!inside.some((failed) => sameFailure(failed.signature, failure.signature))) continue;
    const why = "the failure it went out for happens without it";
    v.acts.push({ do: "admit again", culprit: culprit.id, cleared: [...culprit.cleared, failure.signature], why });
    tell(v, `cleared:${culprit.id}`, culprit.pr, `Back in the merge train: ${why}.\n${failure.signature}`, why);
  }
}

/** Test the commit under a car alone. It is no part of the line and never lands. */
function probe(v: View, on: string, firstSeen: number): void {
  if (v.probes.some(({ car }) => car.on === on)) return;
  const why = "is the failure there without any PR?";
  const built = build(v, { on, sync: null, entries: [], probe: firstSeen, resolutions: [] }, why);
  if (built) v.acts.push({ do: "cars", retire: [], insert: [newCar(v, built, on, null, null, "probe")], waiting: [], losses: 0, why });
}

/** A probe ends when every check came far enough to prove something. */
function readProbes(v: View): void {
  for (const one of v.probes) {
    if (!runIsOver(one) || !one.reading || one.reading.unread.length) continue;
    const unproven = one.reading.failed.filter((failed) => failed.stage === "setup");
    const retire = [{ car: one.car.id, cause: "probe read" as const }];
    if (unproven.length) rerun(v, one.car.tip.sha, unproven, "a failed setup proves nothing");
    else v.acts.push({ do: "cars", retire, insert: [], waiting: [], losses: 0, why: "every check of it is read" });
  }
}

function rerun(v: View, sha: string, checks: { check: string; attempt: number }[], why: string): void {
  const wait = `rerun:${sha}`;
  if (!checks.length || !mayTry(v, wait) || v.acts.some((act) => act.do === "rerun" && act.sha === sha)) return;
  v.acts.push({ do: "rerun", sha, checks: checks.map(({ check, attempt }) => ({ name: check, attempt })), wait, why });
}

// ---- new cars ----

/** All entries that can ride form one car on top, or a car of only a sync merge when the line needs the default branch's commits. */
function formCar(v: View): boolean {
  const { train, head, jobs, entries } = v.s;
  const top = v.line.at(-1);
  if (train.paused || head.is !== "known" || (top && (!yes(v.s.rooted) || top.tip?.behind.is !== "known"))) return false;
  if (v.line.filter((one) => !runIsOver(one)).length >= train.depth || v.line.some((one, at) => unexplained(v, one, at))) return false;
  const behind = top?.tip?.behind.is === "known" ? top.tip.behind.value : "nothing";
  const sync = behind === "content" || (train.strict && behind === "commits") ? head.value.sha : null;
  const syncAlone = sync !== null && v.line.some(({ reading }) => reading?.failed.length || (train.strict && reading?.passes));
  const on = top ? top.car.tip.sha : head.value.sha;
  const ready = entries.filter((entry) => mayRide(v, entry, on)).toSorted((a, b) => a.seq - b.seq);
  // Entries arrive while a build runs, so any finished build on this commit will do. The later ones ride the next car.
  for (const job of jobs) {
    if (job.kind !== "build" || job.input.on !== on || job.input.probe !== null) continue;
    if (job.input.entries.some((id) => entryOf(v, id)?.state === "riding")) continue;
    const built = job.result;
    if (!built) return false;
    if (!built.placed.every((id) => ready.some((entry) => entry.id === id)) || !(built.placed.length || (built.sync && syncAlone))) continue;
    const why = `${built.placed.length} entries could be placed`;
    v.acts.push({ do: "cars", retire: [], insert: [newCar(v, built, on, top?.car.id ?? null, null)], waiting: [], losses: 0, why });
    return true;
  }
  const ids = settled(ready, v.now) ? ready.map((entry) => entry.id) : [];
  if (ids.length || syncAlone) build(v, { on, sync, entries: ids, probe: null, resolutions: resolutionsFor(v, ids) }, `${ids.length} entries wait`);
  return false;
}

/** It holds, or may hold, a failure that is not known to come from outside. */
function unexplained(v: View, { car, reading }: Placed, at: number): boolean {
  return !reading || reading.unread.length > 0 || reading.failed.some((failed) => proof(v, at, car, failed) !== "outside");
}

function mayRide(v: View, entry: Entry, on: string): boolean {
  if (entry.state !== "waiting" || v.leaving.has(entry.id) || !readOf(v, entry.id)) return false;
  const rides = (number: number) => v.s.entries.some((one) => one.pr === number && one.state === "riding" && !v.leaving.has(one.id));
  if (!entry.after.every((number) => yes(v.s.afterLanded[number]) || rides(number))) return false;
  return conflictsOf(v, [entry.id], on).every((key) => isResolved(v, key));
}

/** The conflicts that builds met with these entries: on one commit, or on any. */
function conflictsOf(v: View, entries: number[], on: string | null): string[] {
  const builds = v.s.jobs.flatMap((job) => (job.kind === "build" && (on === null || job.input.on === on) && job.result ? [job.result] : []));
  const met = builds.flatMap((built) => built.conflicts).filter((conflict) => entries.includes(conflict.entry));
  return [...new Set(met.map((conflict) => conflict.key))].toSorted();
}
const isResolved = (v: View, key: string) => v.s.jobs.some((job) => job.kind === "resolution" && job.input.key === key && job.result?.resolved);
const resolutionsFor = (v: View, entries: number[]) => conflictsOf(v, entries, null).filter((key) => isResolved(v, key));

/** Give cars a pull request, lowest first, while fewer than the allowed runs are in progress. Probes do not count. */
function startRuns(v: View): void {
  const dead = deadCar(v)?.at ?? Infinity;
  const ending = v.acts.flatMap((act) => (act.do === "cars" ? act.retire.map(({ car }) => car) : act.do === "landed" ? act.cars : []));
  const unstarted = ({ car, tip }: Placed) =>
    tip?.pull.is === "known" && tip.pull.value?.state !== "open" && tip.pull.value?.state !== "merged" && !ending.includes(car.id);
  const open = ({ car }: Placed) => {
    const wait = `open:${car.tip.sha}`;
    if (mayTry(v, wait)) v.acts.push({ do: "open", car: car.id, sha: car.tip.sha, wait, why: "it has no open pull request" });
  };
  const free = v.s.train.depth - v.line.filter((one) => !unstarted(one) && !runIsOver(one)).length;
  v.line.filter((one, at) => at < dead && unstarted(one)).slice(0, Math.max(free, 0)).forEach(open);
  v.probes.filter(unstarted).forEach(open);
}

// ---- housekeeping ----

/** Whether there is something to read about it. */
const isForModel = (failed: Failed) => !failed.skipped && !failed.opaque;

function diagnosis(v: View, sha: string, { signature, check }: Failed): Job {
  const input = { sha, signature, check };
  return { key: jobKey({ kind: "diagnosis", input }), requestedAt: v.now, kind: "diagnosis", input, result: null };
}

/** Questions for the model, asked as soon as they arise: who broke this check, how does this conflict resolve. */
function askForAnswers(v: View): void {
  for (const { car, reading } of v.line)
    for (const failed of reading?.failed ?? [])
      if (isForModel(failed)) ask(v, diagnosis(v, car.tip.sha, failed), `${failed.check} failed on ${car.tip.sha}`);
  for (const job of v.s.jobs) {
    if (job.kind !== "build") continue;
    for (const { entry, key, personOnly } of job.result?.conflicts ?? []) {
      if (personOnly || !isLive(entryOf(v, entry)) || v.leaving.has(entry)) continue;
      const input = { entry, key };
      ask(v, { key: jobKey({ kind: "resolution", input }), requestedAt: v.now, kind: "resolution", input, result: null }, `entry ${entry} conflicts`);
    }
  }
}

function rerunStuckChecks(v: View): void {
  for (const { car, tip, reading } of [...v.line, ...v.probes])
    if (reading && pullOf(tip)?.state === "open") rerun(v, car.tip.sha, reading.stuck, "it hangs, or never appeared");
}

const checksOf = (tip: Tip) => (tip.checks.is === "known" ? tip.checks.value : []);
const isRunning = (tip: Tip) => checksOf(tip).some(({ attempts }) => ["queued", "running"].includes(attempts.at(-1)?.state ?? ""));
/** The last failure of each check. */
const failuresOf = (tip: Tip) =>
  checksOf(tip).flatMap(({ name, attempts }) => {
    const attempt = attempts.findLast(({ state }) => state === "failed");
    return attempt ? [{ name, attempt }] : [];
  });

/** Commits that are the tip of a car, or of a finished build that can still become one: its entries live and it stands on the line. */
function wantedTips(v: View): Set<string> {
  const cars = [...v.s.cars, ...v.acts.flatMap((act) => (act.do === "cars" ? act.insert : []))];
  const wanted = new Set(cars.map((car) => car.tip.sha));
  const ground = new Set([...wanted, ...cars.flatMap((car) => [car.on, car.base.sha, ...(car.sync ? [car.sync.sha] : [])])]);
  if (v.s.head.is === "known") ground.add(v.s.head.value.sha);
  // In the order they were asked for, so a build on another build's tip comes after it.
  for (const job of v.s.jobs.toSorted((a, b) => a.requestedAt - b.requestedAt)) {
    if (job.kind !== "build" || !job.result || !ground.has(job.input.on)) continue;
    const { sha } = job.result.tip;
    // A probe that had a pull request was a car already.
    const wasCar = job.input.probe !== null && pullOf(v.s.tips.find((tip) => tip.sha === sha));
    if (!wasCar && job.result.placed.every((id) => isLive(entryOf(v, id)) && !v.leaving.has(id))) [wanted, ground].forEach((set) => set.add(sha));
  }
  return wanted;
}

/** Cancel the runs of commits nobody wants any more, once their failures are read or given up; then delete the branches. */
function cleanUp(v: View): void {
  const wanted = wantedTips(v);
  // A build pushes before it has a result, and may make a commit again that an old car had.
  const building = v.s.jobs.some((job) => job.kind === "build" && !job.result);
  for (const sha of v.s.leftovers) {
    const tip = v.s.tips.find((one) => one.sha === sha);
    if (tip?.checks.is !== "known" || wanted.has(sha) || (building && !isRunning(tip))) continue;
    const givenUp = logsGivenUp(v.s, sha, v.now);
    if (failuresOf(tip).some(({ name, attempt }) => attempt.failure?.is !== "known" && !givenUp(name, attempt.n))) continue;
    const act = isRunning(tip) ? ({ do: "cancel", wait: `cancel:${sha}` } as const) : ({ do: "delete branch", wait: `delete:${sha}` } as const);
    if (mayTry(v, act.wait)) v.acts.push({ ...act, sha, why: "no live car has this commit" });
  }
}

/** Everything that matters now and was not answered. This is all that an unknown ever does. */
function unknowns(v: View): Map<string, string> {
  const { s } = v;
  const open = new Map<string, string>();
  const need = (what: string, answer: Answer<unknown> | null | undefined) => {
    if (!answer) open.set(what, "it was not read");
    else if (answer.is !== "known") open.set(what, answer.is === "refused" ? answer.reason : answer.why);
  };
  need("head", s.head);
  if (v.line.length) need("rooted", s.rooted);
  for (const entry of s.entries.filter(isLive)) {
    const read = readOf(v, entry.id);
    need(`pr:${entry.id}`, s.prs[entry.id]);
    if (read) need(`commit:${entry.id}`, read.commitExists);
    if (read?.newerApproval) need(`newer:${entry.id}`, read.newerApproval.containsThis);
    if (entry.state === "waiting") for (const number of entry.after) need(`after:${number}`, s.afterLanded[number]);
  }
  for (const sha of new Set([...s.cars.map((car) => car.tip.sha), ...s.leftovers])) {
    const tip = s.tips.find((one) => one.sha === sha);
    need(`checks:${sha}`, tip?.checks);
    for (const { name, attempt } of tip ? failuresOf(tip) : []) need(logWait(sha, name, attempt.n), attempt.failure);
    if (s.cars.some((car) => car.tip.sha === sha)) need(`pull:${sha}`, tip?.pull);
    if (!v.line.some(({ car }) => car.tip.sha === sha)) continue;
    need(`conflict:${sha}`, tip?.conflict);
    need(`behind:${sha}`, tip?.behind);
  }
  return open;
}

/** Whether the goal of an action's wait is still to be reached. Null: the wait is not decide's. */
function stillOpen(v: View, what: string): boolean | null {
  const [kind = "", key = ""] = what.split(":");
  const one = [...v.line, ...v.probes].find(({ car }) => car.tip.sha === key || car.id === key);
  const leftover = v.s.leftovers.includes(key) ? v.s.tips.find((tip) => tip.sha === key) : undefined;
  if (kind === "merge") return one !== undefined;
  if (kind === "read") return one !== undefined && mayLand(v, v.line.indexOf(one)).is === "stale";
  if (kind === "open") return one !== undefined && pullOf(one.tip)?.state !== "open";
  if (kind === "cancel") return leftover !== undefined && (leftover.checks.is !== "known" || isRunning(leftover));
  if (kind === "delete") return leftover !== undefined;
  if (kind !== "rerun") return null;
  if (!one?.reading) return one !== undefined;
  const { stuck, failed, running } = one.reading;
  return stuck.length > 0 || failed.some(({ stage, repeated }) => stage === "setup" || (!repeated && !running));
}

const READS = ["head", "rooted", "pr", "commit", "newer", "after", "checks", "log", "pull", "conflict", "behind"];

/** Record a try on each unknown, close the waits that were answered, and tell a person once about the long ones. */
function keepWaits(v: View): void {
  const unknown = unknowns(v);
  for (const [what, why] of unknown) if (mayTry(v, what)) v.acts.push({ do: "wait", wait: what, why });
  for (const wait of v.s.waits) {
    const open = READS.includes(wait.what.split(":")[0] ?? "") ? unknown.has(wait.what) : stillOpen(v, wait.what);
    if (open === false) v.acts.push({ do: "answered", wait: wait.what, why: "it is known, done, or no longer needed" });
    if (open === false || !shouldTell(wait, v.now)) continue;
    const last = wait.last?.text ?? unknown.get(wait.what) ?? "none";
    const since = new Date(wait.firstAt).toISOString();
    const body = `The merge train has waited for ${wait.what} since ${since}. Last answer: ${last}. It goes on trying.`;
    tell(v, `wait:${wait.what}:${wait.firstAt}`, null, body, "no answer for 30 min", wait.what);
  }
}

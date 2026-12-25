// The rules of the merge train: from what one step knows to what it does. Pure: no clock, no I/O, no randomness.
// Each rule acts only on known facts. What is unknown is collected in one place (housekeeping) and becomes a wait.
import type { Action, BuildInput, Built, Car, Commit, Entry, Exit, RetireCause, Snapshot, Verdict } from "./types.ts";
import { baselineOf, failuresIn, failedSince, neverRuns, provesFailure, readChecks, sameFailure, testsOwnCode, type Cause, type Failed } from "./checks.ts";
import { clearByOtherCars, clearByRerun } from "./clear.ts";
import { conflictExit, culpritExit, exitOf, landingBar, mergedOutside } from "./eligible.ts";
import { diagnosis, isForModel, keepHouse } from "./housekeeping.ts";
import { overdue, settled } from "./retry.ts";
import { deadCar, unexplained } from "./search.ts";
import {
  DAY_MS, ask, baseTrees, baseUnknown, causes, codeUnder, entryOf, failsFromOutside, firstSeen, isLive, isOut, jobKey, logsGivenUp, look, mayTry,
  nextId, no, proof, proofOn, pullOf, readOf, refusedForGood, rerun, riders, runIsOver, tell, under, yes, type Placed, type View,
} from "./view.ts";

export { jobKey };

const CONFIDENT = 0.8;
/** A test that failed this often on one commit is not run again in the hope that it is flaky. */
const FLAKY_TRIES = 4;

export function decide(s: Snapshot, now: number): Action[] {
  const v = look(s, now);
  // The first rule that changes the line, or needs it to stay as it is, ends the turn of the others.
  [finishLanding, takeOut, land, replaceDeadCar, actOnRedCar, formCar].some((rule) => rule(v));
  for (const { car, reading } of v.line) for (const { signature } of reading?.over ?? []) tellOutside(v, car, signature);
  clearByRerun(v);
  clearByOtherCars(v);
  readProbes(v);
  startRuns(v);
  keepHouse(v, (at) => mayLand(v, at).is === "stale");
  return v.acts;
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
  const due = mayTry(v, `merge:${landing.car.id}`);
  if (last?.is === "refused") back(`GitHub refused the merge: ${last.text}`);
  else if (rule.is === "no") back(rule.why);
  else if (rule.is === "stale") readAgain(v, landing.car, rule.entries);
  else if (rule.is === "unknown" && due) back("it is not merged, and something it needs cannot be read now");
  else if (rule.is === "yes" && due) merge(v, landing.car, rule, "the merge was asked for and has not happened");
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
  if (!one.reading.passes && baseUnknown(v, at)) return { is: "unknown" };
  if (!one.reading.passes) return { is: "no", why: "its checks do not pass" };
  if (pull?.state !== "open") return { is: "no", why: "its pull request is not open" };
  if (exit) return { is: "no", why: `entry ${exit.id} may not land` };
  if (no(rooted)) return { is: "no", why: "the default branch was rewound under it" };
  if (yes(conflict)) return { is: "no", why: "it conflicts with the default branch" };
  if (train.paused) return { is: "no", why: "the train is paused" };
  if (train.dailyLimit !== null && landedToday >= train.dailyLimit) return { is: "no", why: "the daily limit is reached" };
  const upToDate = no(train.strict) || (behind.is === "known" && behind.value === "nothing");
  if (yes(train.strict) && behind.is === "known" && !upToDate) return { is: "no", why: "GitHub wants it up to date" };
  if (!yes(rooted) || !no(conflict) || !upToDate || bars.some(({ bar }) => bar === "unknown")) return { is: "unknown" };
  const stale = bars.filter(({ bar }) => bar === "stale").map(({ id }) => id);
  return stale.length ? { is: "stale", entries: stale } : { is: "yes", pull: pull.number, over: one.reading.over.map(({ check }) => check) };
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
    if (read && mergedOutside(read, v.s.train.branch)) {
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
    // An answer may name an id that nobody had yet.
    if (entry.admittedAt >= verdict.at) continue;
    const cleared = entry.cleared.flatMap(failuresIn);
    const open = failuresIn(verdict.signature).filter((one) => !cleared.includes(one));
    if (!stands(v, verdict, open, entry)) continue;
    const { sha, signature, source } = verdict;
    return culpritExit(`${signature}\n${verdict.reason} (confidence ${verdict.confidence})`, { sha, signature, source });
  }
  return null;
}

/**
 * The run it speaks of has ended and still fails with one of these, and the default branch does not. Of a setup failure the model knows no
 * more than the machine: there its word only says which entry, once the base has proven that it is one.
 */
function stands(v: View, verdict: Verdict, open: string[], entry: Entry): boolean {
  const found = v.line.findIndex(({ car }) => car.tip.sha === verdict.sha);
  if (found >= 0 && !v.line.slice(0, found + 1).some(({ car }) => car.members.includes(entry.id))) return false;
  const at = Math.max(found, 0);
  const tip = v.s.tips.find((one) => one.sha === verdict.sha);
  let reading = v.line[found]?.reading ?? null;
  if (found < 0 && tip?.checks.is === "known" && testsOwnCode(tip)) {
    const baseline = baselineOf(v.s.tips, baseTrees(v.line.map((one) => one.car)), v.s.train);
    reading = readChecks(tip.checks.value, null, v.s.train, baseline, v.now, logsGivenUp(v.s, tip.sha, v.now));
  }
  const same = reading?.ended ? reading.failed.filter((failed) => failuresIn(failed.signature).some((one) => open.includes(one))) : [];
  return same.some((failed) => {
    const cause = proof(v, at, failed);
    return failed.stage === "setup" ? cause === "inside" : cause !== "outside" && cause !== "unknown";
  });
}

// ---- replacing cars ----

type Group = { members: number[]; sync: string | null; replaces: string };

function replaceDeadCar(v: View): boolean {
  const dead = deadCar(v);
  if (!dead) return false;
  // A run that has a failure is finished and read first: it tells about the successor.
  const reading = v.line[dead.at]?.reading;
  if (reading && !reading.unread.length && (!reading.failed.length || reading.ended)) replace(v, dead.at, dead.cause, dead.why);
  return true;
}

/** The same cars without what went out, in one transaction once all of them are built. After a second loss the bottom is halved. */
function replace(v: View, from: number, cause: "conflict" | "member out", why: string): void {
  const old = v.line.slice(from).map(({ car }) => car);
  const below = v.line[from - 1]?.car;
  const head = v.s.head.is === "known" ? v.s.head.value.sha : null;
  const onHead = cause === "conflict";
  const first = old[0];
  if (!first || (onHead && !head)) return;
  const groups: Group[] = old.map((car, i) => ({
    members: riders(v, car), replaces: car.id,
    sync: onHead ? (i === 0 && below ? head : null) : (car.sync?.sha ?? null),
  }));
  const bottom = groups[0];
  if (from === 0 && v.s.train.losses >= 1 && bottom && bottom.members.length > 1) {
    const half = Math.ceil(bottom.members.length / 2);
    groups.splice(0, 1, { ...bottom, members: bottom.members.slice(0, half) }, { ...bottom, sync: null, members: bottom.members.slice(half) });
  }
  const cars = onHead && !below ? buildLine(v, groups, head ?? "", null) : buildLine(v, groups, first.on, first.parent);
  if (!cars) return;
  relink(v, old, cars, cause, from === 0 ? 1 : 0, why);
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

/**
 * Only the lowest red car is acted on: those above it are red for at least the same reason. One that fails only for reasons from
 * outside can do nothing but wait, and a car above it may hold the fix.
 */
function actOnRedCar(v: View): boolean {
  for (const [at, { car, tip, reading }] of v.line.entries()) {
    const own = testsOwnCode(tip);
    if (reading?.ended && !own && (reading.failed.length || reading.unread.length)) {
      // Every rerun would test the same mix again, so only a new commit on the default branch as it is can tell.
      if (own === false) replace(v, at, "conflict", "it failed merged with commits of the default branch that it does not have");
      return own === false;
    }
    if (!reading?.ended || !reading.failed.length) continue;
    if (!reading.running && actOn(v, at, car)) return true;
    if (reading.unread.length || causes(v, at).some(({ cause }) => cause !== "outside" && cause !== "not reached")) return false;
  }
  return false;
}

/** True when the line changes. */
function actOn(v: View, at: number, car: Car): boolean {
  const found = causes(v, at);
  // With a car below that neither passes nor fails from outside, nobody can say which of the two is the cause.
  const provable = v.line.slice(0, at).every((below, i) => below.reading?.passes || failsFromOutside(v, i));
  const proven = found.filter(({ failed }) => provable && failed.repeated && !modelMayStillAnswer(v, car, failed));
  const inside = proven.filter(({ cause }) => cause === "inside").map(({ failed }) => failed);
  if (inside[0]) {
    causeInside(v, at, car, inside[0], found.map(({ failed }) => failed));
    return true;
  }
  if (repairedSince(v, at, car, found)) return true;
  // Against a base that breaks earlier nothing can be proven: the failure may only be named, or pass, which a flaky one does soon.
  const again = found.filter(({ failed, cause }) =>
    !failed.repeated || failed.stage === "setup" || (cause === "not reached" && failed.seen.length < FLAKY_TRIES));
  rerun(v, car.tip.sha, again.map(({ failed }) => failed), "a failure counts when it happens twice");
  for (const { failed, cause } of proven) {
    if (cause === "outside" || cause === "not reached") tellOutside(v, car, failed.signature, cause === "outside");
  }
  probe(v, under(at, car), proven.filter(({ cause }) => cause === null).map(({ failed }) => failed));
  return false;
}

/**
 * A car below fails like this one, and it is the default branch's doing or cannot be told, because the code under it breaks earlier. This
 * car merged in a newer head. When that head is fine, an entry on the way brings the failure, and only a line on that head can tell which.
 * True when the line changes.
 */
function repairedSince(v: View, at: number, car: Car, found: { failed: Failed; cause: Cause }[]): boolean {
  const { sync } = car;
  if (at === 0 || !sync) return false;
  if (!v.line.slice(0, at).every(({ reading }, i) => reading?.passes || (reading?.ended && !unexplained(v, i)))) return false;
  for (const { failed, cause } of found) {
    if (!failed.repeated || failed.stage === "setup" || modelMayStillAnswer(v, car, failed)) continue;
    const from = v.line.slice(0, at).findIndex(({ reading }) => reading?.failed.some((one) => sameFailure(one.signature, failed.signature)));
    if (from < 0 && cause !== "outside") continue;
    const there = proofOn(v, sync.tree, { ...failed, inBase: false });
    if (there === null) probe(v, sync, [failed]);
    if (there !== "inside" || from < 0) continue;
    replace(v, from, "conflict", "a newer head of the default branch does not fail this way, and the line on it does");
    return true;
  }
  return false;
}

/**
 * The default branch is red: with this failure or, when that is not `known`, before it comes to it. A person hears of each once a day,
 * whether or not cars can land over it.
 */
function tellOutside(v: View, car: Car, signature: string, known = true): void {
  const base = known ? "and so does the code under it without any PR" : "and the code under it breaks earlier without any PR, so nobody can tell yet whose failure this is";
  const key = `${known ? "outside" : "unreached"}:${Math.floor(v.now / DAY_MS)}:${signature}`;
  tell(v, key, null, `The merge train's commit ${car.tip.sha} fails, ${base}:\n${signature}`, known ? "the base fails too" : "the base breaks earlier");
}

function modelMayStillAnswer(v: View, car: Car, failed: Failed): boolean {
  if (v.s.verdicts.some(({ sha, signature, source }) => source !== "probe" && sha === car.tip.sha && signature === failed.signature)) return false;
  const { key } = diagnosis(v, car.tip.sha, failed);
  const job = v.s.jobs.find((one) => one.key === key);
  return isForModel(failed) && (!job || !overdue(job, v.now));
}

/** The base is fine, so an entry is at fault: the only one, or one in either half. */
function causeInside(v: View, at: number, car: Car, failed: Failed, all: Failed[]): void {
  const { signature } = failed;
  const members = riders(v, car);
  // The cars below pass, and so does the default branch's head that this car merged in: together they may not. That is a conflict
  // git does not see, and no entry of this car is to blame. Only a run of the two without the entries tells.
  const own = at > 0 && car.sync && members.length ? proofOn(v, car.base.tree, failed) : "inside";
  if (!members.length || own === "outside" || own === "not reached")
    return replace(v, 0, "conflict", "it fails together with the default branch's new commits");
  if (own === null) return probe(v, car.base, [failed]);
  if (own === "unknown") return;
  // One that landed by hand meanwhile is still in the commit, and may be what fails.
  const only = car.members.length === 1 ? entryOf(v, members[0] ?? 0) : undefined;
  // Out by elimination is out for good, so the failure must come back after the base was fine.
  if (own === "again" || (only && !failed.final && !failedSince(firstSeen(v, failed), v.s.tips, { ...codeUnder(v, at, car), tree: car.base.tree }, v.s.train)))
    return rerun(v, car.tip.sha, all, "does it fail again, now that its base is fine?");
  if (only) {
    const reason = "It is the only PR of a car that failed twice, and the code under the car does not fail.";
    const found = { cause: "entry", source: "elimination", confidence: 1 } as const;
    v.acts.push({ do: "verdict", verdict: { ...found, sha: car.tip.sha, signature, entries: [only.id], reason, at: v.now }, why: reason });
    putOut(v, only, culpritExit(`${signature}\n${reason}`, { sha: car.tip.sha, signature, source: found.source }));
  } else split(v, at, car, failed);
}

/**
 * The lower half gets a run; the upper half keeps the commit and its red result. When that commit conflicts with the default branch, the
 * lower half stands on its head: "rooted" says that the head holds what landed below, with which the failure was proven. That proof is
 * written down for both commits, because the runs it rests on are not read any more once a lower half has landed.
 */
function split(v: View, at: number, car: Car, { signature, stage }: Failed): void {
  const half = car.members.slice(0, Math.ceil(car.members.length / 2));
  const conflict = yes(v.line[at]?.tip?.conflict);
  const head = conflict && yes(v.s.rooted) && v.s.head.is === "known" ? v.s.head.value.sha : null;
  if (conflict && !head) return;
  const group = { members: half, sync: head ?? car.sync?.sha ?? null, replaces: car.id };
  const cars = head && at === 0 ? buildLine(v, [{ ...group, sync: null }], head, null) : buildLine(v, [group], car.on, car.parent);
  // Nothing of the half can be placed on the head: what conflicts is found when the whole is built there.
  if (cars && !cars.length) return replace(v, at, "conflict", "it conflicts with the default branch");
  const [low] = cars ?? [];
  if (!low) return;
  const again = (old: Car, parent: string): Car => ({ ...old, id: nextId(v), parent, replaces: old.id, createdAt: v.now, state: "testing" });
  const upper = { ...again(car, low.id), members: car.members.filter((id) => !low.members.includes(id)), on: low.tip.sha, sync: null, base: low.tip };
  const insert = [low, upper];
  const above = v.line.slice(at + 1).map((one) => one.car);
  for (const old of above) insert.push(again(old, insert.at(-1)?.id ?? upper.id));
  const why = "it failed twice, its base does not fail, and nobody can name the PR";
  // On the head the lower half may stand on more than was proven.
  for (const { tip: { sha }, members } of stage === "setup" ? [] : low.base.tree === car.base.tree ? [car, low] : [car]) {
    if (v.s.verdicts.some((one) => one.source === "probe" && one.sha === sha && one.signature === signature)) continue;
    const reason = "The code under the car does not fail this way. If the car does, one of these PRs is the cause.";
    v.acts.push({ do: "verdict", verdict: { sha, signature, cause: "entry", entries: members, confidence: 0, reason, source: "probe", at: v.now }, why });
  }
  relink(v, [car, ...above], insert, "split", 0, why);
}

/** Test the commit under a car alone, for the failures it can tell about. It is no part of the line and never lands. */
function probe(v: View, { sha: on, tree }: Commit, failures: Failed[]): void {
  const live = v.probes.map(({ car }) => car.tip.sha);
  const open = failures.filter(({ check }) => !neverRuns(check, v.s.tips, tree, v.s.train, live));
  if (!open.length || v.probes.some(({ car }) => car.on === on)) return;
  // A setup failure is put to the base again after each time it comes back.
  const seen = Math.max(...open.map((failed) => failed.seen.at(failed.stage === "setup" ? -1 : 0) ?? v.now));
  const why = "is the failure there without any PR?";
  // A probe that is built and has not run answers any question asked by now.
  const unused = v.s.jobs.find((job) => job.kind === "build" && job.input.on === on && job.input.probe !== null && !wasCar(v, job.result));
  const built = unused?.kind === "build" ? unused.result : build(v, { on, sync: null, entries: [], probe: seen, resolutions: [] }, why);
  if (!built || wasCar(v, built)) return;
  v.acts.push({ do: "cars", retire: [], insert: [newCar(v, built, on, null, null, "probe")], waiting: [], losses: 0, why });
}

/** Whether the commit has, or may have, had a pull request. */
function wasCar(v: View, built: Built | null): boolean {
  const tip = v.s.tips.find((one) => one.sha === built?.tip.sha);
  return tip !== undefined && (tip.pull.is !== "known" || tip.pull.value !== null);
}

/**
 * A probe ends when every check came far enough to prove something, or can never run there. One that nothing can start stays while a car
 * stands on its commit, so that no other is made for it.
 */
function readProbes(v: View): void {
  for (const { car, tip, reading } of v.probes) {
    const end = (why: string) => v.acts.push({ do: "cars", retire: [{ car: car.id, cause: "probe read" }], insert: [], waiting: [], losses: 0, why });
    const [unstarted, never] = [`open:${car.tip.sha}`, `rerun:${car.tip.sha}`].map((wait) => refusedForGood(v.s, wait));
    const said = unstarted ?? never;
    if (said) tell(v, `untested:${said}`, null, `The merge train cannot test the default branch alone, so it cannot prove which PR breaks these checks: ${said}`, said);
    if (unstarted && tip?.pull.is === "known" && !tip.pull.value && !v.line.some((one) => [one.car.base.sha, one.car.sync?.sha].includes(car.on))) end("no car needs it");
    if (!reading?.ended || reading.running || reading.unread.length) continue;
    const behind = tip?.checks.is === "known" && provesFailure(tip.checks.value);
    const unproven = reading.failed.filter((failed) => failed.stage === "setup" && !(failed.skipped && behind));
    // The rerun names all of them, so a refusal for good means that none can run again.
    if ((unproven.length || reading.stuck.length) && !never) rerun(v, car.tip.sha, [...unproven, ...reading.stuck], "a failed setup, or a check without a result, proves nothing");
    else end("every check of it is read, or can never run");
  }
}

// ---- new cars ----

/** All entries that can ride form one car on top, or a car of only a sync merge when the line needs the default branch's commits. */
function formCar(v: View): boolean {
  const { train, head, jobs, entries } = v.s;
  const top = v.line.at(-1);
  if (train.paused || head.is !== "known" || (top && (!yes(v.s.rooted) || top.tip?.behind.is !== "known"))) return false;
  if (v.line.filter((one) => !runIsOver(one)).length >= train.depth || v.line.some((_, at) => unexplained(v, at))) return false;
  const behind = top?.tip?.behind.is === "known" ? top.tip.behind.value : "nothing";
  // Whether GitHub wants the branch up to date decides what goes into the car.
  if (behind === "commits" && train.strict.is !== "known") return false;
  const sync = behind === "content" || (yes(train.strict) && behind === "commits") ? head.value.sha : null;
  const syncAlone = sync !== null && v.line.some(({ reading }) => reading?.failed.length || (yes(train.strict) && reading?.passes));
  const on = top ? top.car.tip.sha : head.value.sha;
  const ready = entries.filter((entry) => mayRide(v, entry, on)).toSorted((a, b) => a.seq - b.seq);
  // Entries arrive while a build runs, so any finished build on this commit will do. The later ones ride the next car.
  for (const job of jobs) {
    if (job.kind !== "build" || job.input.on !== on || job.input.probe !== null) continue;
    const built = job.result;
    // A build of an entry that rides or went out meanwhile is of no use, and may never end.
    if (job.input.entries.some((id) => entryOf(v, id)?.state === "riding") || (!built && !stillWait(v, job.input.entries))) continue;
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

const stillWait = (v: View, entries: number[]) => entries.every((id) => entryOf(v, id)?.state === "waiting" && !v.leaving.has(id));

function mayRide(v: View, entry: Entry, on: string): boolean {
  if (entry.state !== "waiting" || v.leaving.has(entry.id) || !readOf(v, entry.id)) return false;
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
  v.line.filter((one, at) => at < dead && unstarted(one) && !yes(one.tip?.conflict)).slice(0, Math.max(free, 0)).forEach(open);
  v.probes.filter(unstarted).forEach(open);
}

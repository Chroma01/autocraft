// The rules of the merge train: from what one step knows to what it does. Pure: no clock, no I/O, no randomness.
// Each rule acts only on known facts. What is unknown is collected in one place (housekeeping) and becomes a wait.
import type { Action, BuildInput, Built, Car, Commit, Entry, Exit, RetireCause, Snapshot, Verdict } from "./types.ts";
import { WEIGHT_DEFAULT } from "../item/contract.ts";
import { neededOn } from "./attempts.ts";
import { askCarChecks, heldFrom, isCarCheck, outByCheck } from "./car-check-rules.ts";
import { askCarReads } from "./car-read-rules.ts";
import { readIsComing, readMayStillCome, withReads } from "./car-read-verdicts.ts";
import { askLineLook } from "./line-look-rules.ts";
import { failuresIn, failedSince, neverRuns, provesFailure, readChecks, sameFailure, testsOwnCode, type Cause, type Failed } from "./checks.ts";
import { clearByOtherCars, clearByRerun } from "./clear.ts";
import { conflictExit, culpritExit, exitOf, mergedOutside } from "./eligible.ts";
import { diagnosis, isForModel, keepHouse } from "./housekeeping.ts";
import { isDirect } from "./io.ts";
import { finishLanding, headAgrees, land, mayLand, merge, readAgain, type Landing } from "./landing.ts";
import { OWN_READ, ownLanding, tipOfOwn } from "./own.ts";
import { overdue, settled, waitedLong } from "./retry.ts";
import { deadCar, isBlocked, isTurned, unexplained } from "./search.ts";
import { inTurn, isSuspected, onlyBelow } from "./turns.ts";
import {
  CONFIDENT, DAY_MS, ask, baseOf, causes, codeUnder, entryOf, excused, firstSeen, isLive, jobKey, logsGivenUp, look, mayTry, nextId, no, proof, pullOf,
  proofOn, readOf, refusedForGood, rerun, resolutionOf, riders, runIsOver, tell, under, usedNow, yes, type Placed, type View,
} from "./view.ts";

export { jobKey };

/** A test that failed this often on one commit is not run again in the hope that it is flaky. */
const FLAKY_TRIES = 4;
/** Whether a job that stopped early may run again. Each run may stop at another failure, so the runs count too. */
const triesAgain = (failed: Failed) => !failed.whole && failed.seen.length < FLAKY_TRIES && failed.attempt < 2 * FLAKY_TRIES;

export function decide(s: Snapshot, now: number): Action[] {
  const v = look(withReads(s), now);
  // The first rule that changes the line, or needs it to stay as it is, ends the turn of the others.
  [finishLanding, takeOut, land, replaceDeadCar, actOnRedCar, landOwn, formCar].some((rule) => rule(v));
  for (const { car, reading } of v.line) for (const { signature, repeats } of reading?.over ?? []) if (!repeats) tellOutside(v, car, signature);
  clearByRerun(v);
  clearByOtherCars(v);
  readProbes(v);
  startRuns(v);
  askCarChecks(v, deadCar(v)?.at ?? Infinity);
  keepHouse(v, (at) => mayLand(v, at).is === "stale");
  // After every rule, so that none of them sees it.
  askCarReads(v);
  askLineLook(v);
  return v.acts;
}

/** Where the check of the build pods is only watched: whom it would take out in this step if it counted. */
export function watchedOuts(s: Snapshot, now: number): { entry: Entry; exit: Exit }[] {
  if (s.train.carCheck !== "watch") return [];
  return decide({ ...s, train: { ...s.train, carCheck: "on" } }, now).flatMap((act) => {
    const entry = act.do === "out" && act.exit.failure && isCarCheck(act.exit.failure.signature) ? s.entries.find(({ id }) => id === act.entry) : undefined;
    return entry && act.do === "out" ? [{ entry, exit: act.exit }] : [];
  });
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
    const exit = read && exitOf(entry, read, v.s.train.branch);
    if (exit) putOut(v, entry, exit);
  }
  const rest = () => v.s.entries.filter((one) => isLive(one) && !v.leaving.has(one.id));
  // The culprits first: a conflict met on a car that holds one of them is no reason to go out.
  for (const entry of rest()) {
    const exit = named(v, entry);
    if (exit) putOut(v, entry, exit);
  }
  const met = eachOnce(usedNow(v).flatMap(({ result }) => result.conflicts));
  for (const entry of rest()) {
    const exit = unresolvable(v, entry, met);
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

function unresolvable(v: View, entry: Entry, met: Built["conflicts"]): Exit | null {
  if (entry.state !== "waiting") return null;
  for (const { key, personOnly } of met.filter((one) => one.entry === entry.id)) {
    if (personOnly) return conflictExit("it conflicts in a file that only a person may write");
    for (const job of v.s.jobs)
      if (job.kind === "resolution" && job.input.entry === entry.id && job.input.key === key && job.result?.resolved === false) return conflictExit(job.result.why);
  }
  return null;
}

/** A verdict names it, and the failure still stands. The verdict may be late: it follows the entry into any car. */
function named(v: View, entry: Entry): Exit | null {
  for (const verdict of v.s.verdicts) {
    if (verdict.cause !== "entry" || verdict.confidence < CONFIDENT || !verdict.entries.includes(entry.id)) continue;
    // An answer may name an id that nobody had yet.
    if (entry.admittedAt >= verdict.at) continue;
    if (isCarCheck(verdict.signature)) {
      const exit = outByCheck(v, verdict, entry);
      if (exit) return exit;
      continue;
    }
    // Also of a car that was replaced meanwhile: the read of its commit decides.
    const failed = v.line.find(({ car }) => car.tip.sha === verdict.sha);
    if ((failed && readMayStillCome(v, failed)) || readIsComing(v.s, verdict.sha, v.now)) continue;
    const cleared = entry.cleared.flatMap(failuresIn);
    const open = failuresIn(verdict.signature).filter((one) => !cleared.includes(one));
    if (!stands(v, verdict, open, entry) || onlyBelow(v, verdict, entry)) continue;
    const { sha, signature, source } = verdict;
    return culpritExit(`${signature}\n${verdict.reason} (confidence ${verdict.confidence})`, { sha, signature, source });
  }
  return null;
}

/**
 * The run it speaks of has ended and still fails with one of these, and the default branch does not. The failure of a car that is gone is
 * compared with a live car's base only when both stood on the same code: a base repaired since would make the old base's failure the
 * entry's. Of a setup failure the model knows no more than the machine: there its word only says which entry, once the base has proven
 * that it is one.
 */
function stands(v: View, verdict: Verdict, open: string[], entry: Entry): boolean {
  const found = v.line.findIndex(({ car }) => car.tip.sha === verdict.sha);
  if (found >= 0 && !v.line.slice(0, found + 1).some(({ car }) => car.members.includes(entry.id))) return false;
  const built = v.s.jobs.find((job) => job.kind === "build" && job.result?.tip.sha === verdict.sha);
  const at = found >= 0 ? found : v.line.findIndex(({ car }) => built?.kind === "build" && car.base.tree === built.result?.base.tree);
  if (at < 0) return false;
  const tip = v.s.tips.find((one) => one.sha === verdict.sha);
  let reading = v.line[found]?.reading ?? null;
  if (found < 0 && tip?.checks.is === "known" && testsOwnCode(tip)) {
    const baseline = excused(v.s.tips, v.line.slice(0, at + 1).map(({ car }) => car), v.s.train);
    reading = readChecks(tip.checks.value, null, neededOn(tip, v.s.train), baseline, v.now, logsGivenUp(v.s, tip.sha, v.now), v.summaries);
  }
  const same = reading?.ended ? reading.failed.filter((failed) => failuresIn(failed.signature).some((one) => open.includes(one))) : [];
  return same.some((failed) => {
    const cause = proof(v, at, failed);
    return failed.stage === "setup" ? cause === "inside" : cause !== "outside" && cause !== "unknown";
  });
}

// ---- replacing cars ----

type Group = { members: number[]; sync: string | null; replaces: string; again?: number };

function replaceDeadCar(v: View): boolean {
  const dead = deadCar(v);
  if (!dead) return false;
  // A run that has a failure is finished and read first: it tells about the successor.
  const reading = v.line[dead.at]?.reading;
  if (reading && !reading.unread.length && (!reading.failed.length || reading.ended)) replace(v, dead.at, dead.cause, dead.why);
  return true;
}

/** Whether one of these cars is done, and only waits because the default branch has moved and may have repaired what it is passed over. */
const waitsOnHead = (v: View, line: Placed[]): boolean =>
  line.some(({ reading }, at) => reading?.passes && ["no", "wait", "late"].includes(headAgrees(v, at)));
/**
 * Whether the new head is merged in alone for such a car, before any other entry: what comes with it could keep cars from landing that have
 * passed. Once at a time, or entries would wait for as long as the default branch goes on moving.
 */
function headFirst(v: View, line: Placed[]): boolean {
  const top = line.at(-1)?.tip;
  return top?.behind.is === "known" && top.behind.value === "content" && no(top.conflict) && line.every(({ car }) => car.members.length > 0) && waitsOnHead(v, line);
}

/**
 * The same cars without what went out, in one transaction once the lowest with members is built. The members of those that are not built yet
 * wait, and formCar takes the build that is asked for here. While paused it makes no car, so the line is replaced as a whole. After a second
 * loss the bottom is halved. A car above the lowest may go before its run has ended, and what its verdicts name so far is not proven: that
 * entry waits for its turn again (inTurn), or it would break the successor for all others in it.
 */
function replace(v: View, from: number, cause: "conflict" | "member out" | "split", why: string): void {
  const placed = v.line.slice(from), old = placed.map(({ car }) => car);
  const below = v.line[from - 1]?.car;
  const head = v.s.head.is === "known" ? v.s.head.value.sha : null;
  const onHead = cause === "conflict";
  const first = old[0];
  if (!first || (onHead && !head)) return;
  const groups: Group[] = old.map((car, i) => ({
    members: riders(v, car).filter((id) => i === 0 || !isSuspected(v, id, old)), replaces: car.id,
    sync: onHead ? (i === 0 && below ? head : null) : (car.sync?.sha ?? null),
    ...(isTurned(placed[i]?.tip) ? { again: car.createdAt } : {}),
  }));
  const bottom = groups[0];
  if (from === 0 && v.s.train.losses >= 1 && bottom && bottom.members.length > 1) {
    const half = Math.ceil(bottom.members.length / 2);
    groups.splice(0, 1, { ...bottom, members: bottom.members.slice(0, half) }, { ...bottom, sync: null, members: bottom.members.slice(half) });
  }
  if (head && headFirst(v, v.line.slice(0, from))) {
    // It holds every older head, and nothing can be built from one that is merged in already.
    for (const group of groups) group.sync = null;
    groups.unshift({ members: [], sync: head, replaces: first.id });
  }
  const [on, parent] = onHead && !below ? [head ?? "", null] : [first.on, first.parent];
  const cars = buildLine(v, groups, on, parent, !v.s.train.paused);
  if (!cars) return;
  relink(v, old, cars, cause, from === 0 ? 1 : 0, why);
}

/**
 * The cars of these groups, one on the other. A build that is missing is asked for, lowest first. Until it is there the result is null or,
 * with `part`, the cars below it once one of them has members.
 */
function buildLine(v: View, groups: Group[], start: string, parent: string | null, part = false): Car[] | null {
  const cars: Car[] = [];
  let on = start;
  for (const { members, sync, replaces, again } of groups) {
    if (!members.length && !sync) continue;
    const input = { on, sync, entries: members, probe: null, resolutions: resolutionsFor(v, members), ...(again === undefined ? {} : { again }) };
    const built = build(v, input, `successor of car ${replaces}`);
    if (!built) return part && cars.some((car) => car.members.length) ? cars : null;
    if (!built.placed.length && !built.sync) continue;
    cars.push(newCar(v, built, on, cars.at(-1)?.id ?? parent, replaces));
    on = built.tip.sha;
  }
  return cars;
}

function build(v: View, asked: Omit<BuildInput, "max">, why: string): Built | null {
  const input = { ...asked, max: v.s.train.carSize };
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
      if (own === false && !isBlocked(v, at)) replace(v, at, "conflict", "it failed merged with commits of the default branch that it does not have");
      return own === false && !isBlocked(v, at);
    }
    if (!reading?.ended || !reading.failed.length) continue;
    // Who goes out is not known before, and a rerun would keep the car from being replaced.
    if (readMayStillCome(v, v.line[at]!)) return false;
    // Only summaries go on: what the failures prove can be acted on, but not a rerun, which GitHub refuses beside a job that is queued.
    if ((!reading.running || reading.summariesGo) && actOn(v, at, car)) return true;
    if (reading.unread.length || causes(v, at).some(({ cause }) => cause !== "outside" && cause !== "not reached")) return false;
  }
  return false;
}

/** A rerun, unless only summaries go on in the car's run. */
function rerunHere(v: View, at: number, car: Car, checks: Failed[], why: string): void {
  if (!v.line[at]?.reading?.summariesGo) rerun(v, car.tip.sha, checks, why);
}

/** True when the line changes. */
function actOn(v: View, at: number, car: Car): boolean {
  const found = causes(v, at);
  // With a car below whose own failures are not explained yet, nobody can say which of the two is the cause.
  const provable = v.line.slice(0, at).every(({ reading }, i) => reading?.passes || (reading?.ended && !unexplained(v, i)));
  if (provable && repairedSince(v, at, car, found)) return true;
  const proven = found.filter(({ failed }) => provable && failed.repeated && !modelMayStillAnswer(v, car, failed));
  const inside = proven.filter(({ cause }) => cause === "inside").map(({ failed }) => failed);
  if (inside[0]) {
    causeInside(v, at, car, inside[0], found.map(({ failed }) => failed));
    return true;
  }
  // Against a base that breaks earlier nothing can be proven: the failure may only be named, or pass, which a flaky one does soon. A job that
  // stopped early on a failure the base has too may run to its end next time, and then the car can land over it.
  const again = found.filter(({ failed, cause }) =>
    !failed.repeated || failed.stage === "setup" || (cause === "not reached" && failed.seen.length < FLAKY_TRIES) || (failed.inBase && triesAgain(failed)));
  rerunHere(v, at, car, again.map(({ failed }) => failed), "a failure counts when it happens twice");
  for (const { failed, cause } of proven) {
    if (cause === "outside" || cause === "not reached") tellOutside(v, car, failed.signature, cause === "outside");
  }
  probe(v, under(at, car), proven.filter(({ cause }) => cause === null).map(({ failed }) => failed));
  // The car's own job showed every test, so it was the base's that stopped early. A car above with a newer head is judged by that one, and a
  // probe of the base that is over has had its tries.
  const base = baseOf(v, at);
  const tried = v.s.tips.some((tip) => tip.tree === base.tree && pullOf(tip)?.number === 0);
  if (!tried && !v.line.slice(at + 1).some((one) => one.car.sync)) probe(v, base, proven.filter(({ failed }) => failed.inBase && failed.whole).map(({ failed }) => failed));
  return false;
}

/**
 * A car below fails like this one, and it is the default branch's doing or cannot be told, because the code under it breaks earlier. This
 * car merged in a newer head. When that head is fine, an entry on the way brings the failure, and only a line on that head can tell which.
 * True when the line changes.
 */
function repairedSince(v: View, at: number, car: Car, found: { failed: Failed; cause: Cause }[]): boolean {
  if (at === 0 || !car.sync) return false;
  for (const { failed, cause } of found) {
    if (!failed.repeated || failed.stage === "setup" || modelMayStillAnswer(v, car, failed)) continue;
    const from = v.line.slice(0, at).findIndex(({ reading }) => reading?.failed.some((one) => sameFailure(one.signature, failed.signature)));
    if (from < 0 && cause !== "outside") continue;
    const there = proofOn(v, car.sync.tree, { ...failed, inBase: false });
    if (there === null) probe(v, car.sync, [failed]);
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
    return rerunHere(v, at, car, all, "does it fail again, now that its base is fine?");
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
  // Nothing of the half can be placed on the head, or on what is below: what conflicts is found when the whole is built there.
  if (cars && !cars.length) return head ? replace(v, at, "conflict", "it conflicts with the default branch") : replace(v, at, "split", "its lower half conflicts with what is below it");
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
  if (!open.length || [...v.probes.map(({ car }) => car), ...v.acts.flatMap((act) => (act.do === "cars" ? act.insert : []))].some((car) => car.kind === "probe" && car.on === on)) return;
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
    const unproven = reading.failed.filter((failed) =>
      (failed.stage === "setup" && !(failed.skipped && behind)) || (failed.stage === "tests" && triesAgain(failed)));
    // The rerun names all of them, so a refusal for good means that none can run again.
    if ((unproven.length || reading.stuck.length) && !never) rerun(v, car.tip.sha, [...unproven, ...reading.stuck], "a failed setup, a job that stopped early, or a check without a result does not prove enough");
    else end("every check of it is read, or can never run");
  }
}

// ---- without a car ----

type OwnCar = { car: Car; rule: Extract<Landing, { is: "yes" | "stale" }>; why: string };

/** The car of one that lands this entry on its own CI (own.ts), and whether its PR has to be read again first. Null: it goes by car. */
function ownCar(v: View, entry: Entry): OwnCar | null {
  const { s, now } = v, own = s.own?.[entry.id], said = ownLanding(s, entry, now);
  if (said.is === "car" || own?.is !== "known") return null;
  const tip = tipOfOwn(own.value, s.train), { from } = own.value;
  const car: Car = {
    id: `${s.train.version}.${v.made + 1}`, kind: "train", parent: null, members: [entry.id], tip: { sha: tip.sha, tree: tip.tree }, createdAt: now, replaces: null, on: from.sha, sync: null, pin: null, base: from,
    state: "landing", endCause: null,
  };
  // What a car must hold in its last second holds here too.
  const rule = mayLand({ ...look({ ...s, cars: [car], tips: [...s.tips.filter(({ sha }) => sha !== tip.sha), tip] }, now), acts: v.acts }, 0);
  if (rule.is === "stale") return { car, rule, why: "" };
  return rule.is === "yes" && said.is === "yes" ? { car, rule, why: said.why } : null;
}

/**
 * The first PR in line whose own CI is enough lands on it, as a car of one at its own commit that is made as "landing": so it ends as every
 * landing does, whenever this process stops, and nothing else lands beside it. One that needs a car and has waited long gets
 * its build first: approvals that keep coming would hold it back for ever.
 */
function landOwn(v: View): boolean {
  if (!v.s.own || v.line.length) return false;
  const met = metOnHead(v), line = inTurn(v, inLine(v, v.s.entries.filter((entry) => mayRide(v, entry, met)))), all = line.map((entry) => ({ entry, own: ownCar(v, entry) }));
  const { entry, own } = all.find((one) => one.own) ?? {};
  if (!entry || !own || waitedLong(all.flatMap((one) => (one.own ? [] : [one.entry])), v.now)) return false;
  const { car, rule, why } = own;
  if (rule.is === "stale") return readAgain(v, `${OWN_READ}${entry.id}`, `the CI of #${entry.pr}`, rule.entries);
  v.made++;
  v.acts.push({ do: "cars", retire: [], insert: [car], waiting: [], losses: 0, why: `#${entry.pr} lands on its own CI: ${why}` });
  merge(v, car, rule, why);
  return true;
}

// ---- new cars ----

/** All entries that can ride form one car on top, or a car of only a sync merge when the line needs the default branch's commits. */
function formCar(v: View): boolean {
  const { train, head, jobs, entries } = v.s;
  const top = v.line.at(-1);
  if (train.paused || head.is !== "known" || (top && (!yes(v.s.rooted) || top.tip?.behind.is !== "known"))) return false;
  // With the check of the build pods one more car is made: it is checked while it waits for its run.
  if (v.line.filter((one) => !runIsOver(one)).length >= train.depth + (train.carCheck === "on" ? 1 : 0) || v.line.some((_, at) => unexplained(v, at))) return false;
  const behind = top?.tip?.behind.is === "known" ? top.tip.behind.value : "nothing";
  // Commits that change no file count as up to date, unless the merge of a car that lacks them was refused twice: one refusal may pass.
  const refused = v.line.some(({ car }) => v.s.waits.some(({ what, tries, last }) => what === `merge:${car.id}` && tries > 1 && last?.is === "refused"));
  const sync = behind === "content" || (yes(train.strict) && behind === "commits" && refused) ? head.value.sha : null;
  const alone = sync !== null && headFirst(v, v.line);
  const syncAlone = sync !== null && (waitsOnHead(v, v.line) || v.line.some(({ reading }) => reading?.failed.length || (yes(train.strict) && reading?.passes)));
  const on = top ? top.car.tip.sha : head.value.sha;
  const met = metOn(v, on);
  const able = entries.filter((entry) => mayRide(v, entry, met)), ready = inTurn(v, inLine(v, able));
  // Entries arrive while a build runs, so any finished build on this commit will do. The later ones ride the next car.
  for (const job of jobs) {
    if (job.kind !== "build" || job.input.on !== on || job.input.probe !== null || (alone && job.input.entries.length)) continue;
    const built = job.result;
    // A build of an entry that rides or went out meanwhile is of no use, and may never end.
    if (job.input.entries.some((id) => entryOf(v, id)?.state === "riding") || (!built && !stillWait(v, job.input.entries))) continue;
    if (!built) return false;
    if (!built.placed.every((id) => able.some((entry) => entry.id === id)) || !(built.placed.length || (built.sync && syncAlone))) continue;
    const why = `${built.placed.length} entries could be placed`;
    v.acts.push({ do: "cars", retire: [], insert: [newCar(v, built, on, top?.car.id ?? null, null)], waiting: [], losses: 0, why });
    return true;
  }
  const ids = !alone && settled(ready, v.now) ? ready.map((entry) => entry.id) : [];
  if (ids.length || syncAlone) build(v, { on, sync, entries: ids, probe: null, resolutions: resolutionsFor(v, ids) }, `${ids.length} entries wait`);
  return false;
}

/**
 * Those whose car was replaced first, then the heaviest, then the oldest. Of the versions of one PR only the newest goes, in the place of the
 * oldest: it contains the others, and what it repairs would break the car of an older one. Those land with it. A version that a build could
 * not place, on whatever commit, goes along but holds no older one back: nobody may ever resolve its conflict.
 */
export function inLine(v: View, ready: Entry[]): Entry[] {
  const met = eachOnce(v.s.jobs.flatMap((job) => (job.kind === "build" ? (job.result?.conflicts ?? []) : [])));
  const unplaced = new Set(met.filter((one) => resolutionOf(v.s.jobs, one) === null).map((one) => one.entry));
  const ahead = [...ready.filter(({ id }) => !unplaced.has(id)), ...v.s.entries.filter(({ state }) => state === "riding")];
  const placed = ready.filter((entry) => !ahead.some((one) => one.pr === entry.pr && one.seq > entry.seq)).map((entry) => {
    const versions = ready.filter(({ pr }) => pr === entry.pr);
    return { entry, again: Number(versions.some(({ rode }) => rode)), weight: v.s.weights[entry.pr] ?? WEIGHT_DEFAULT, first: Math.min(...versions.map(({ seq }) => seq)) };
  });
  return placed.toSorted((a, b) => b.again - a.again || b.weight - a.weight || a.first - b.first || a.entry.seq - b.entry.seq).map(({ entry }) => entry);
}

const stillWait = (v: View, entries: number[]) => entries.every((id) => entryOf(v, id)?.state === "waiting" && !v.leaving.has(id));

function mayRide(v: View, entry: Entry, met: Built["conflicts"]): boolean {
  if (entry.state !== "waiting" || v.leaving.has(entry.id) || !readOf(v, entry.id)) return false;
  return met.every((one) => one.entry !== entry.id || resolutionOf(v.s.jobs, one) !== null);
}

/** The conflicts that builds on this commit met. */
const metOn = (v: View, on: string): Built["conflicts"] => eachOnce(usedNow(v).flatMap(({ input, result }) => (input.on === on ? result.conflicts : [])));
const metOnHead = (v: View): Built["conflicts"] => (v.s.head.is === "known" ? metOn(v, v.s.head.value.sha) : []);
const eachOnce = (conflicts: Built["conflicts"]) => [...new Map(conflicts.map((one) => [`${one.entry}:${one.key}:${one.personOnly}`, one])).values()];

/** The resolutions of the conflicts that builds met with these entries, on any commit. */
function resolutionsFor(v: View, entries: number[]): string[] {
  const own = new Set(entries), all = v.s.jobs.flatMap((job) => (job.kind === "build" ? (job.result?.conflicts ?? []) : []));
  return [...new Set(eachOnce(all.filter((one) => own.has(one.entry))).flatMap((met) => resolutionOf(v.s.jobs, met) ?? []))].toSorted();
}

/** Give cars a pull request, lowest first, while fewer than the allowed runs are in progress. Probes do not count. */
function startRuns(v: View): void {
  const end = Math.min(deadCar(v)?.at ?? Infinity, heldFrom(v));
  const ending = v.acts.flatMap((act) => (act.do === "cars" ? act.retire.map(({ car }) => car) : act.do === "landed" ? act.cars : []));
  const unstarted = ({ car, tip }: Placed) =>
    !isDirect(car, v.s.entries) && tip?.pull.is === "known" && tip.pull.value?.state !== "open" && tip.pull.value?.state !== "merged" && !ending.includes(car.id);
  const open = ({ car }: Placed) => {
    const wait = `open:${car.tip.sha}`;
    if (mayTry(v, wait)) v.acts.push({ do: "open", car: car.id, sha: car.tip.sha, wait, why: "it has no open pull request" });
  };
  const free = v.s.train.depth - v.line.filter((one) => !unstarted(one) && !runIsOver(one)).length;
  v.line.filter((one, at) => at < end && unstarted(one) && !yes(one.tip?.conflict)).slice(0, Math.max(free, 0)).forEach(open);
  v.probes.filter(unstarted).forEach(open);
}

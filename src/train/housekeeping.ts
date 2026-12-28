// What goes on beside the rules: questions for the model, runs that hang, branches nobody needs, and the waits.
import type { Answer, Job, Tip, Wait } from "./types.ts";
import { isOfCheck } from "./car-check-rules.ts";
import { readIsComing, readMayStillCome, readWaitEnd } from "./car-read-verdicts.ts";
import { rerunOf, testsOwnCode, type Failed } from "./checks.ts";
import { headAgrees } from "./landing.ts";
import { hasNoSessionLeft, isBaseRefused, isMissing, isNotAsked, overdue, SESSIONS, shouldTell } from "./retry.ts";
import { unexplained } from "./search.ts";
import {
  ask, baseTrees, causes, entryOf, isLive, jobKey, logsGivenUp, logWait, mayTry, misfit, pullOf, readOf, refusedForGood, rerun, runIsOver, tell, usedNow, type View,
} from "./view.ts";

/** `isStale` says of a place in the line whether only fresh reads keep that car from landing. */
export function keepHouse(v: View, isStale: (at: number) => boolean): void {
  askForAnswers(v);
  rerunStuckChecks(v);
  cleanUp(v);
  keepWaits(v, isStale);
  tellOfStandstill(v);
}

/** The train goes on without the check of the build pods, the read of a red car (after a while) and the look at the line, so nobody needs to hear that they take long. One that is only watched ends no standstill. */
const isBesideWait = (v: View, what: string) => what.startsWith("job:car check:") || what.startsWith("job:car read:") || what.startsWith("job:line look:") || v.s.jobs.some((job) => what === `job:${job.key}` && isOfCheck(job));

/**
 * A red car without a known reason, while nothing runs, nothing is waited for and nothing is done: no rule has a next step for it. An
 * open conflict of a waiting entry is no such step: its resolution only lets the entry into a later car.
 */
function tellOfStandstill(v: View): void {
  const answered = v.acts.flatMap((act) => (act.do === "answered" ? [act.wait] : []));
  const goesOn = v.acts.some((act) => act.do !== "answered" && act.do !== "tell") || v.s.waits.some(({ what }) => !answered.includes(what) && !what.startsWith("job:resolution:") && !isBesideWait(v, what))
    || v.s.jobs.some((job) => job.kind !== "resolution" && job.kind !== "car read" && job.kind !== "line look" && !(isOfCheck(job) && v.s.train.carCheck !== "on") && !job.result && !overdue(job, v.now)) || ![...v.line, ...v.probes].every(runIsOver) || v.line.some((one) => readMayStillCome(v, one))
    || v.s.jobs.some((job) => job.kind === "car read" && readIsComing(v.s, job.input.sha, v.now));
  const at = v.line.findIndex((_, i) => unexplained(v, i));
  const sha = v.line[at]?.car.tip.sha;
  if (goesOn || !sha || v.s.train.paused) return;
  tell(v, `standstill:${sha}`, null, `The merge train stands still: its commit ${sha} is red, and the train has no next step for it.`, "no rule applies");
}

/** Whether there is something to read about it. */
export const isForModel = (failed: Failed) => !failed.skipped && !failed.opaque && !failed.inBase;

export function diagnosis(v: View, sha: string, { signature, check }: Failed): Job {
  const input = { sha, signature, check };
  return { key: jobKey({ kind: "diagnosis", input }), requestedAt: v.now, kind: "diagnosis", input, result: null };
}

/** Questions for the model, asked as soon as they arise: who broke this check, how does this conflict resolve. */
function askForAnswers(v: View): void {
  for (const { car, tip, reading } of v.line)
    for (const failed of reading?.failed ?? [])
      if (isForModel(failed) && testsOwnCode(tip)) ask(v, diagnosis(v, car.tip.sha, failed), `${failed.check} failed on ${car.tip.sha}`);
  for (const { entry, key, personOnly } of usedNow(v).flatMap(({ result }) => result.conflicts)) {
    if (personOnly || !isLive(entryOf(v, entry)) || v.leaving.has(entry)) continue;
    const failed = misfit(v.s.jobs, { entry, key }), input = { entry, key, ...(failed ? { after: failed.key } : {}) };
    ask(v, { key: jobKey({ kind: "resolution", input }), requestedAt: v.now, kind: "resolution", input, result: null }, `entry ${entry} conflicts`);
  }
}

function rerunStuckChecks(v: View): void {
  // What a probe lacks at its end is started again with its failed setups, by the rule that reads it. A car that waits for its read runs
  // nothing again: a rerun would keep it from being replaced.
  for (const one of [...v.line.filter((placed) => !readMayStillCome(v, placed)), ...v.probes.filter((placed) => placed.reading?.running)]) {
    const { car, tip, reading } = one;
    if (reading && pullOf(tip)?.state === "open") rerun(v, car.tip.sha, reading.stuck, "it hangs, or never appeared");
  }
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
  // Without the head nobody can say which builds may still become a car.
  if (v.s.head.is !== "known") return;
  const wanted = wantedTips(v);
  // A build pushes before it has a result, and may make a commit again that an old car had.
  const live = (id: number) => isLive(entryOf(v, id)) && !v.leaving.has(id);
  const building = v.s.jobs.some((job) => job.kind === "build" && !job.result && job.input.entries.every(live));
  for (const sha of v.s.leftovers) {
    const tip = v.s.tips.find((one) => one.sha === sha);
    if (tip?.checks.is !== "known" || wanted.has(sha) || (building && !isRunning(tip))) continue;
    // The rerun tells whether an entry that went out by the model's word was named rightly. What blocks it is cancelled.
    const failures = v.s.culprits.flatMap(({ out }) => (out?.failure?.source === "model" && out.failure.sha === sha ? [out.failure] : []));
    const checks = checksOf(tip);
    const reruns = failures.map(({ signature }) => rerunOf(signature, checks, v.s.train, v.now, v.summaries, readWaitEnd(v.s, sha)));
    if (reruns.some((rerun) => rerun === "running" || rerun === "to start" || !mayTry(v, `rerun:${sha}`))) continue;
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
  if (v.line.length) need("strict", s.train.strict);
  for (const entry of s.entries.filter(isLive)) {
    const read = readOf(v, entry.id);
    need(`pr:${entry.id}`, s.prs[entry.id]);
    if (read) need(`commit:${entry.id}`, read.commitExists);
    if (read?.newerApproval) need(`newer:${entry.id}`, read.newerApproval.containsThis);
  }
  const red = v.line.some(({ reading }) => reading?.failed.length || reading?.unread.length);
  const trees = baseTrees(v.line.map(({ car }) => car));
  const base = s.tips.filter((tip) => trees.includes(tip.tree)).map((tip) => tip.sha);
  for (const sha of new Set([...s.cars.map((car) => car.tip.sha), ...s.leftovers, ...base])) {
    const tip = s.tips.find((one) => one.sha === sha);
    need(`checks:${sha}`, tip?.checks);
    for (const { name, attempt } of tip ? failuresOf(tip) : []) need(logWait(sha, name, attempt.n), attempt.failure);
    if (s.cars.some((car) => car.tip.sha === sha)) need(`pull:${sha}`, tip?.pull);
    if (!v.line.some(({ car }) => car.tip.sha === sha)) continue;
    need(`conflict:${sha}`, tip?.conflict);
    need(`behind:${sha}`, tip?.behind);
    const pull = pullOf(tip);
    if (red && pull) need(`lacked:${sha}`, pull.lacked);
  }
  // Once a car above holds the head, its own run answers.
  const holdsHead = v.line.findLastIndex(({ tip }) => tip?.behind.is === "known" && tip.behind.value !== "content");
  for (const [at, { car }] of v.line.entries())
    if (at > holdsHead && ["wait", "late"].includes(headAgrees(v, at))) open.set(`still:${car.tip.sha}`, "the default branch's own run has not ended");
  return open;
}

/** Whether the goal of an action's wait is still to be reached. Null: the wait is not decide's. */
function stillOpen(v: View, what: string, isStale: (at: number) => boolean): boolean | null {
  const [kind = "", key = ""] = what.split(":");
  const one = [...v.line, ...v.probes].find(({ car }) => car.tip.sha === key || car.id === key);
  const leftover = v.s.leftovers.includes(key) ? v.s.tips.find((tip) => tip.sha === key) : undefined;
  if (kind === "merge") return one !== undefined;
  if (kind === "read") return one !== undefined && isStale(v.line.indexOf(one));
  if (kind === "open") return one !== undefined && pullOf(one.tip)?.state !== "open";
  if (kind === "cancel") return leftover !== undefined && (leftover.checks.is !== "known" || isRunning(leftover));
  if (kind === "delete") return leftover !== undefined;
  if (kind !== "rerun") return null;
  if (v.reruns.has(key)) return true;
  if (!one) return leftover !== undefined && !mayTry(v, what);
  if (!one.reading) return true;
  // The pauses between reruns grow only while the wait stays open, so also while one of them runs.
  const { stuck, failed, running } = one.reading;
  // What was skipped behind a failure is no failed setup of its own.
  const real = failed.filter(({ skipped }) => !skipped);
  const unproven = (real.length ? real : failed).some(({ stage }) => stage === "setup") || causes(v, v.line.indexOf(one)).some(({ cause }) => cause === "not reached");
  return stuck.length > 0 || failed.some(({ final }) => final) || (running && unproven);
}

const READS = ["head", "rooted", "strict", "pr", "commit", "newer", "checks", "log", "pull", "conflict", "behind", "lacked", "still"];

/** Once for a conflict, whichever bases met it and for whichever reason no session works on it. */
function tellOfConflict(v: View, wait: Wait): void {
  const job = v.s.jobs.find(({ key }) => wait.what === `job:${key}`), entry = job?.kind === "resolution" ? entryOf(v, job.input.entry) : undefined;
  if (job?.kind !== "resolution" || entry?.state !== "waiting" || v.leaving.has(entry.id)) return;
  const refused = isBaseRefused(wait), conflict = job.input.key.slice(0, 10);
  const why = refused ? `the commit it met that on takes no resolution. No more sessions are started for this conflict (${conflict}) on that commit.`
    : `${SESSIONS} sessions did not resolve that for good. No more are started for this conflict (${conflict}).`;
  const body = `#${entry.pr} (${entry.sha.slice(0, 7)}) conflicts with what comes before it in the merge train, and ${why} The PR keeps its place and is tried again on each later base.`;
  tell(v, `sessions:${entry.id}:${job.input.key}`, null, body, refused ? "its base takes no resolution" : "its sessions are used up");
}

/** At once: the check had three times its usual time to appear, and only a person can help, unless a car above lands it. */
function tellOfMissing(v: View, wait: Wait): boolean {
  const sha = v.line.find(({ car, reading }) => wait.what === `rerun:${car.tip.sha}` && reading?.stuck.length)?.car.tip.sha;
  if (!sha) return false;
  const why = refusedForGood(v.s, wait.what);
  tell(v, `wait:${wait.what}:${wait.firstAt}`, null, `The merge train's commit ${sha.slice(0, 7)} cannot land by itself: ${why}`, "nothing can start the check", wait.what);
  return true;
}

/** Record a try on each unknown, close the waits that were answered, and tell a person once about the long ones. */
function keepWaits(v: View, isStale: (at: number) => boolean): void {
  const unknown = unknowns(v);
  for (const [what, why] of unknown) if (mayTry(v, what)) v.acts.push({ do: "wait", wait: what, why });
  for (const wait of v.s.waits) {
    if (hasNoSessionLeft(wait) || isBaseRefused(wait)) tellOfConflict(v, wait);
    if (v.acts.some((act) => "wait" in act && act.wait === wait.what)) continue;
    const open = READS.includes(wait.what.split(":")[0] ?? "") ? unknown.has(wait.what) : stillOpen(v, wait.what, isStale);
    if (open === false) v.acts.push({ do: "answered", wait: wait.what, why: "it is known, done, or no longer needed" });
    // Of a probe that nothing can start a person hears from the rule that reads it.
    const isProbe = v.probes.some(({ car }) => wait.what === `open:${car.tip.sha}`);
    // The default branch's run takes its time, and the train goes on without it.
    if (open !== false && wait.toldAt === null && isMissing(wait) && tellOfMissing(v, wait)) continue;
    if (open === false || !shouldTell(wait, v.now) || isNotAsked(wait) || isBesideWait(v, wait.what) || wait.what.startsWith("still:") || (isProbe && refusedForGood(v.s, wait.what) !== null)) continue;
    const last = wait.last?.text ?? unknown.get(wait.what) ?? "none";
    const since = new Date(wait.firstAt).toISOString();
    const body = `The merge train has waited for ${wait.what} since ${since}. Last answer: ${last}. It goes on trying.`;
    tell(v, `wait:${wait.what}:${wait.firstAt}`, null, body, "no answer for 30 min", wait.what);
  }
}

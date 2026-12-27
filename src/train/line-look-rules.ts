// When a model looks at the whole line (line-look.ts), from what a step knows anyway: no timer, and no step of its own. Beside the rules: the
// answer is stored, and nothing here reads it. What happens is asked for at once; the job that runs it takes one look for all that happened.
import { failuresIn } from "./checks.ts";
import { hasFailed } from "./car-read-rules.ts";
import { isDirect } from "./io.ts";
import type { LineEvent } from "./types.ts";
import { ask, isLive, jobKey, type View } from "./view.ts";

const MIN = 60_000, HOUR = 60 * MIN;
/** A car counts as just formed for so long. */
const FORMED_MS = 15 * MIN;
/** Landings from which the usual time between them is taken. */
export const LANDINGS = 20;

/** The usual time between landings, from when cars landed, newest first: cars that landed together are one landing. */
export function usualGap(landed: readonly number[]): number {
  const times = [...new Set(landed)], gaps = times.slice(1).map((at, i) => times[i]! - at).toSorted((a, b) => a - b);
  return Math.max(HOUR, gaps[gaps.length >> 1] ?? 0);
}

export function askLineLook(v: View): void {
  const { line, train } = v.s;
  if (!line || train.paused) return;
  const events = [...failedCars(v, line.read), ...shortCars(v, line.aside), ...standstill(v, line.landed)].filter(({ key }) => !line.asked.includes(key));
  if (!events.length) return;
  ask(v, { key: jobKey({ kind: "line look", input: { events: events.map(({ key }) => key) } }), requestedAt: v.now, kind: "line look", input: { events }, result: null }, events.map(({ key }) => key.split("\n")[0]).join(", ").slice(0, 300));
}

/** Each car whose CI ended with failures, once its read has ended where the repo has that, and each of its failures that an earlier car had too. */
function failedCars(v: View, read: readonly string[]): LineEvent[] {
  const diagnoses = v.s.jobs.flatMap((job) => (job.kind === "diagnosis" ? [{ ...job.input, at: job.requestedAt }] : []));
  const inLine = new Set(v.line.map(({ car }) => car.tip.sha)), at = v.now;
  return (v.s.train.carRead ? read : v.line.filter(hasFailed).map(({ car }) => car.tip.sha)).flatMap((sha): LineEvent[] => {
    const own = diagnoses.filter((one) => one.sha === sha), first = Math.min(...own.map((one) => one.at));
    // A car above holds what the one below fails with. A failure without a name may be any other of its job.
    const others = diagnoses.filter((one) => one.sha !== sha && one.at < first && !(inLine.has(sha) && inLine.has(one.sha)));
    const same = [...new Set(own.flatMap(({ signature }) => failuresIn(signature)))].filter((one) => !/\n\([^\n]*\)$/.test(one))
      .flatMap((failure) => { const before = [...new Set(others.flatMap((one) => (failuresIn(one.signature).includes(failure) ? [one.sha] : [])))]; return before.length ? [{ failure, before }] : []; });
    return [{ key: `car failed:${sha}`, at, what: "car failed", sha }, ...same.map(({ failure, before }) => ({ key: `same failure:${failure}`, at, what: "same failure" as const, failure, sha, before }))];
  });
}

/** Cars that were just made of waiting entries and hold fewer than half of what they may, while approved PRs wait or are set aside. One that replaces another is as small as what is left. */
function shortCars(v: View, aside: number): LineEvent[] {
  const { entries, train } = v.s;
  return v.line.flatMap(({ car }): LineEvent[] => {
    const members = car.members.length;
    if (car.replaces !== null || !members || members * 2 >= train.carSize || v.now - car.createdAt > FORMED_MS || isDirect(car, entries)) return [];
    if (!aside && !entries.some((entry) => entry.state === "waiting" && !v.leaving.has(entry.id) && entry.admittedAt <= car.createdAt)) return [];
    return [{ key: `short car:${car.id}`, at: v.now, what: "short car", car: car.id, members, carSize: train.carSize }];
  });
}

/** Approved PRs wait, and nothing has landed for three times the usual time, counted from when the oldest of them came if that was later. Once until something lands. */
function standstill(v: View, landed: readonly number[]): LineEvent[] {
  const waiting = v.s.entries.filter((entry) => isLive(entry) && !v.leaving.has(entry.id)).map(({ admittedAt }) => admittedAt);
  if (!waiting.length) return [];
  const last = landed[0] ?? 0, since = Math.max(last, Math.min(...waiting)), usualMs = usualGap(landed);
  return v.now - since >= 3 * usualMs ? [{ key: `nothing lands:${last}`, at: v.now, what: "nothing lands", since, usualMs }] : [];
}

// Whether an approved PR can land on its own green CI, without a car. Its CI tested it merged with the default branch as that was then, so
// what the default branch changed since must not touch what the PR does. Whatever is not known means: by car. What mayLand (landing.ts) asks
// of every commit is not asked here: whether branches must be up to date, a conflict, a pause and the daily limit.
import { anyPathFits } from "../core/path-globs.ts";
import { expectedCheck, neededOn } from "./attempts.ts";
import { DEPENDENCIES, LOCK } from "./car-read-git.ts";
import { landingBar, mergedOutside } from "./eligible.ts";
import { isDirect, type Rows } from "./io.ts";
import { due } from "./retry.ts";
import type { Entry, Job, Own, Snapshot, Tip, Train } from "./types.ts";
import { usedBuilds } from "./view.ts";

/** With more entries in the line, one car tests them together with one run. */
export const WAITING_MAX = 3;
/** How the wait begins for the read of a PR that would land so (landing.ts readAgain). */
export const OWN_READ = "read:own:";
/** Files that decide how everything is built and tested. */
const STEERS = /(?:^|\/)(?:\.github\/|\.cargo\/|rust-toolchain)/;
const isManifest = (path: string): boolean => DEPENDENCIES.test(path) || LOCK.test(path);

/** "Stale": it lands by all that is known, once its PR is read again. */
export type OwnLanding = { is: "yes"; why: string } | { is: "stale" } | { is: "car"; why: string };

export function ownLanding(s: Pick<Snapshot, "train" | "entries" | "cars" | "jobs" | "prs" | "own">, entry: Entry, now: number): OwnLanding {
  const car = (why: string): OwnLanding => ({ is: "car", why });
  const line = new Set([entry.id, ...s.entries.flatMap(({ id, state }) => (state === "waiting" ? [id] : []))]);
  if (s.cars.some(({ kind }) => kind === "train")) return car("a car is under way");
  if (line.size > WAITING_MAX) return car(`${line.size} PRs wait, so one car tests them together`);
  if (entry.rode) return car("it was in a car before");
  const answer = s.own?.[entry.id];
  if (answer?.is === "known" && isBuilding(s.jobs, answer.value.onto, line)) return car("a car is being built on this head");
  return ownAlone(s, entry, now);
}

/** Whether a build on this commit goes on, or is done and can become a car of entries that wait. */
const isBuilding = (jobs: readonly Job[], on: string | null, waiting: ReadonlySet<number>): boolean => jobs.some((job) => job.kind === "build" && job.input.probe === null && job.input.on === on
  && (job.result ? job.result.placed.length > 0 && job.result.placed.every((id) => waiting.has(id)) : job.input.entries.every((id) => waiting.has(id))));

/** The same by the PR alone, whatever waits or runs beside it. */
export function ownAlone(s: Pick<Snapshot, "train" | "prs" | "own">, entry: Entry, now: number): OwnLanding {
  const car = (why: string): OwnLanding => ({ is: "car", why });
  const answer = s.own?.[entry.id], read = s.prs[entry.id], { branch } = s.train;
  if (answer?.is !== "known") return car(`its own CI is not known: ${answer ? (answer.is === "refused" ? answer.reason : answer.why) : "not read"}`);
  const own = answer.value;
  if (own.head !== entry.sha) return car(`its head is ${own.head}, not the approved commit`);
  if (own.base !== branch || own.turned) return car("it was for another branch, which its CI may have tested it with");
  if (own.shared) return car("its commit is or was the head of another pull request too");
  const why = notPassed(own, s.train);
  if (why) return car(why);
  if (entry.state !== "landed" && read?.is === "known" && mergedOutside(read.value, branch)) return car("it is merged already");
  const bar = landingBar(entry, read, branch, now);
  if (bar === "exit" || bar === "unknown") return car(bar === "exit" ? "it may not land" : "it is not known whether it may land");
  if (own.strange) return car(`a log of its CI says that it tested ${own.strange}`);
  const from = own.tested ? `${own.tested}, which its CI tested it with` : "it left the default branch";
  const changed = changedUnder(own);
  if (changed) return car(`the default branch changed ${changed} since ${from}`);
  return bar === "stale" ? { is: "stale" } : { is: "yes", why: `every expected check succeeded, and the default branch changed nothing that matters to it since ${from}` };
}

/** Why its own CI is not enough; null: every check that it needs ran and succeeded, those of GitHub Actions for the pull request. */
export function notPassed(own: Pick<Own, "checks" | "pulled" | "files" | "onto">, train: Train): string | null {
  const needed = neededOn({ checks: { is: "known", value: own.checks }, touches: touchesOf(own, train) }, train).expected;
  const named = (some: Train["expected"]) => `${some.slice(0, 3).map(({ name }) => name).join(", ")}${some.length > 3 ? ` and ${some.length - 3} more` : ""}`;
  // One that was skipped does not count, also where a car may skip it: the reason may be one that only this pull request has.
  const open = needed.filter((want) => expectedCheck(own.checks, want)?.attempts.at(-1)?.state !== "success");
  if (open.length) return `no success of ${named(open)}`;
  const ofActions = needed.filter(({ app }) => app === "github-actions"), elsewhere = ofActions.filter(({ name }) => !own.pulled.includes(name));
  if (elsewhere.length) return `${named(elsewhere)} did not run for the pull request`;
  return ofActions.length ? null : "no expected check runs for the pull request";
}

const touchesOf = ({ files, onto }: Pick<Own, "files" | "onto">, train: Train): NonNullable<Tip["touches"]> =>
  train.expected.flatMap(({ paths }) => (paths ? [{ paths, head: onto, any: anyPathFits(paths, files) }] : []));

/** Its commit as the tip of the car of one that lands it. */
export const tipOfOwn = (own: Own, train: Train): Tip => ({ ...own.tip, checks: { is: "known", value: own.checks }, touches: touchesOf(own, train) });

/**
 * The entries whose own CI is read in this step: those that wait while there is no car and no build that could become one, unless they are too
 * many or the build of a car met a conflict of theirs on this head; and the one that is landing so, once its merge is due again.
 */
export function asksOwn(rows: Pick<Rows, "train" | "cars" | "entries" | "jobs" | "waits" | "seenHead">, now: number): number[] {
  if (rows.train.paused) return [];
  const cars = rows.cars.filter(({ kind }) => kind === "train");
  if (cars.length) return cars.flatMap((car) => (isDirect(car, rows.entries) && due(rows.waits.find(({ what }) => what === `merge:${car.id}`), now) ? car.members : []));
  const waiting = rows.entries.filter(({ state }) => state === "waiting"), line = new Set(waiting.map(({ id }) => id));
  if (!line.size || line.size > WAITING_MAX || isBuilding(rows.jobs, rows.seenHead, line)) return [];
  const met = new Set(usedBuilds(rows, rows.seenHead).flatMap(({ result }) => result.conflicts.map(({ entry }) => entry)));
  return waiting.flatMap(({ id, rode }) => (rode || met.has(id) ? [] : [id]));
}

/** A file that the default branch changed and that matters to the PR. */
function changedUnder({ files, since }: Own): string | undefined {
  const own = new Set(files), hasManifest = files.some(isManifest);
  return since.find((path) => own.has(path) || STEERS.test(path) || (hasManifest && isManifest(path)));
}

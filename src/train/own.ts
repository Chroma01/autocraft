// Whether an approved PR can land on its own green CI, without a car. Its CI tested it merged with the default branch as that was then, so
// what the default branch changed since must not touch what the PR does. Whatever is not known means: by car. What mayLand (landing.ts) asks
// of every commit is not asked here: whether branches must be up to date, a conflict, a pause and the daily limit.
import { anyPathFits } from "../core/path-globs.ts";
import { expectedCheck, neededOn } from "./attempts.ts";
import { DEPENDENCIES, LOCK } from "./car-read-git.ts";
import { landingBar, mergedOutside } from "./eligible.ts";
import type { Entry, Own, Snapshot, Train } from "./types.ts";

/** With more entries in the line, one car tests them together with one run. */
export const WAITING_MAX = 3;
/** Files that decide how everything is built and tested. */
const STEERS = /(?:^|\/)(?:\.github\/|\.cargo\/|rust-toolchain)/;
const isManifest = (path: string): boolean => DEPENDENCIES.test(path) || LOCK.test(path);

/** "Stale": it lands by all that is known, once its PR is read again. */
export type OwnLanding = { is: "yes"; why: string } | { is: "stale" } | { is: "car"; why: string };

export function ownLanding(s: Pick<Snapshot, "train" | "entries" | "cars" | "jobs" | "prs" | "own">, entry: Entry, now: number): OwnLanding {
  const car = (why: string): OwnLanding => ({ is: "car", why });
  const line = new Set([entry.id, ...s.entries.flatMap(({ id, state }) => (state === "waiting" ? [id] : []))]), { branch } = s.train;
  if (s.cars.some(({ kind }) => kind === "train")) return car("a car is under way");
  if (line.size > WAITING_MAX) return car(`${line.size} PRs wait, so one car tests them together`);
  if (entry.rode) return car("it was in a car before");
  const answer = s.own?.[entry.id], read = s.prs[entry.id];
  if (answer?.is !== "known") return car(`its own CI is not known: ${answer ? (answer.is === "refused" ? answer.reason : answer.why) : "not read"}`);
  const own = answer.value;
  const isOpen = s.jobs.some((job) => job.kind === "build" && job.input.probe === null && job.input.on === own.onto
    && (job.result ? job.result.placed.length > 0 && job.result.placed.every((id) => line.has(id)) : job.input.entries.every((id) => line.has(id))));
  if (isOpen) return car("a car is being built on this head");
  if (own.head !== entry.sha) return car(`its head is ${own.head}, not the approved commit`);
  if (own.base !== branch || own.turned) return car("it was for another branch, which its CI may have tested it with");
  if (own.shared) return car("its commit is the head of another pull request too");
  const why = notPassed(own, s.train);
  if (why) return car(why);
  if (entry.state !== "landed" && read?.is === "known" && mergedOutside(read.value, branch)) return car("it is merged already");
  const bar = landingBar(entry, read, branch, now);
  if (bar === "exit" || bar === "unknown") return car(bar === "exit" ? "it may not land" : "it is not known whether it may land");
  const from = own.tested ? `${own.tested}, which its CI tested it with` : "it left the default branch";
  const changed = changedUnder(own);
  if (changed) return car(`the default branch changed ${changed} since ${from}`);
  return bar === "stale" ? { is: "stale" } : { is: "yes", why: `every expected check succeeded, and the default branch changed nothing that matters to it since ${from}` };
}

/** Why its own CI is not enough; null: every check that it needs ran and succeeded, those of GitHub Actions for the pull request. */
export function notPassed(own: Pick<Own, "checks" | "pulled" | "files" | "onto">, train: Train): string | null {
  const touches = train.expected.flatMap(({ paths }) => (paths ? [{ paths, head: own.onto, any: anyPathFits(paths, own.files) }] : []));
  const needed = neededOn({ checks: { is: "known", value: own.checks }, touches }, train).expected;
  const named = (some: Train["expected"]) => `${some.slice(0, 3).map(({ name }) => name).join(", ")}${some.length > 3 ? ` and ${some.length - 3} more` : ""}`;
  // One that was skipped does not count, also where a car may skip it: the reason may be one that only this pull request has.
  const open = needed.filter((want) => expectedCheck(own.checks, want)?.attempts.at(-1)?.state !== "success");
  if (open.length) return `no success of ${named(open)}`;
  const ofActions = needed.filter(({ app }) => app === "github-actions"), elsewhere = ofActions.filter(({ name }) => !own.pulled.includes(name));
  if (elsewhere.length) return `${named(elsewhere)} did not run for the pull request`;
  return ofActions.length ? null : "no expected check runs for the pull request";
}

/** A file that the default branch changed and that matters to the PR. */
function changedUnder({ files, since }: Own): string | undefined {
  const own = new Set(files), hasManifest = files.some(isManifest);
  return since.find((path) => own.has(path) || STEERS.test(path) || (hasManifest && isManifest(path)));
}

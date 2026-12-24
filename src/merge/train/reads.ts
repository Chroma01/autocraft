// What a pass reads of the database before it does anything, in two waves: `firstReads`, which needs only the repo, goes out with the
// queue, and `queueReads`, which needs the queue, with its ranking (src/merge/adapter.ts runQueue). The steps take their rows from there
// (PassCtx.reads) while the pass has changed nothing they show, which each function below judges, and read again otherwise.
//
// What lets a write go out is never taken from here: the repo's switches and pauses, the merge lane and a member's place in the queue
// are read right before the write, by the step that makes it (ci.ts startAll, land.ts).
import { loadAccess, type AccessRow } from "../../data/access/index.ts";
import { carFixesOf, resolutionsOfHeads, type CarFix, type Resolution } from "../../data/landing/index.ts";
import {
  loadActiveCarCi, loadCarRepinTips, loadCars, loadCarsWithRuns, loadEndedCarBranches, loadEndedCarPrs, loadOutsideSeries, loadOutsideState, loadPublishFailures, loadTrain, loadTrainMarks, openSuccessMergeChecks,
  type CarWithRuns, type EndedCarBranch, type EndedCarPr, type MergeCheckRow, type OutsidePush, type OutsideSeen, type OutsideState, type PublishFailures, type StoredCarCi, type TrainMarks,
} from "../../data/merge/index.ts";
import { carTriagesDone, liveOwnSideResolutions } from "../../data/task/index.ts";
import type { Db } from "../../db/index.ts";
import { branchOf } from "../../github/fork.ts";
import { ownLogins } from "../../github/identity.ts";
import type { Task } from "../../task/contract.ts";
import { loadCoreHealth } from "../../runner/core-health.ts";
import { repoHasNoCi } from "../no-ci.ts";
import { loadParams } from "./params.ts";
import type { Car, Params, PassCtx, Train } from "./types.ts";

/** The summary start of a car that ended because its CI did not start (registry "Car publish retry"); the publish backoff counts them. */
export const PUBLISH_FAILED_NOTE = "its CI did not start after";
/** How long the verdict of a car triage that named culprits is carried out (failure.ts carryOutTriages). */
export const TRIAGE_VERDICT_MS = 24 * 3_600_000;
/** The window in which cars that did not publish count toward the publish backoff's periods. */
const PUBLISH_WINDOW_MS = 24 * 3_600_000;
/** Most ended cars whose branches one pass looks at (sweep.ts). */
export const ENDED_BRANCHES = 50;
/** Most ended cars whose workflow runs one pass ends (ci.ts endRuns); the rest go in the next passes. */
export const ENDED_RUNS = 10;
/** How long after a car ended its workflow runs are looked at. */
export const ENDED_RUNS_MS = 24 * 3_600_000;

export type FirstReads = {
  /** The pass's clock: when these reads were made. */
  now: Date;
  params: Params;
  train: Train;
  /** The repo's default branch. */
  branch: string;
  own: ReadonlySet<string>;
  series: { seen: OutsideSeen | null; history: readonly OutsidePush[] };
  outside: OutsideState;
  marks: TrainMarks;
  openChecks: MergeCheckRow[];
  endedBranches: EndedCarBranch[];
  endedPrs: EndedCarPr[];
  /** The ended cars whose workflow runs may still be open, newest first. */
  withRuns: CarWithRuns[];
  publish: PublishFailures;
  releasedAt: string | null;
  triages: Task[];
  noCi: boolean;
  /** The stored CI of the train's cars; a car whose stored CI the pass read or changed is in `ciUsed`. */
  carCi: StoredCarCi;
  ciUsed: Set<number>;
};

/** `fixes` and `resolving` are taken off once the pass changed what they show. */
export type QueueReads = {
  access: ReadonlyMap<string, AccessRow>;
  /** The resolutions at each queued head, newest first, by `<number>@<head>`. */
  resolutions: ReadonlyMap<string, readonly (Resolution & { commit: string })[]>;
  fixes?: readonly CarFix[];
  resolving?: readonly { number: number; head: string; at: string }[];
  /** The tips of the cars whose CI had not started, and those of them that have a repin. */
  unstarted: ReadonlySet<string>;
  repinned: ReadonlySet<string>;
};
export type PassReads = FirstReads & Partial<QueueReads>;

/** The pass's reads that need only the repo. One wave. */
export async function firstReads(db: Db, repo: string, now: Date): Promise<FirstReads> {
  const [params, train, branch, own, series, outside, marks, openChecks, endedBranches, endedPrs, withRuns, publish, health, triages, noCi, carCi] = await db.together(() => Promise.all([
    loadParams(db, repo, now), loadTrain(db, repo), branchOf(db, repo), ownLogins(db, repo), loadOutsideSeries(db, repo), loadOutsideState(db, repo), loadTrainMarks(db, repo), openSuccessMergeChecks(db, repo),
    loadEndedCarBranches(db, repo, ENDED_BRANCHES), loadEndedCarPrs(db, repo), loadCarsWithRuns(db, repo, new Date(now.getTime() - ENDED_RUNS_MS).toISOString(), ENDED_RUNS), publishFailures(db, repo, now), loadCoreHealth(db), carTriagesDone(db, repo, triagesSince(now)), repoHasNoCi(db, repo),
    loadActiveCarCi(db, repo),
  ]));
  return { now, params, train, branch, own, series, outside, marks, openChecks, endedBranches, endedPrs, withRuns, publish, releasedAt: health.releasedAt ?? null, triages, noCi, carCi, ciUsed: new Set() };
}

/** The pass's reads that need its queue (`queued`: each PR's head and approver). One wave, which the queue's ranking shares. */
export async function queueReads(db: Db, repo: string, queued: readonly { number: number; head: string; approver: string | null }[], train: Train, now: Date): Promise<QueueReads> {
  const unstarted = train.cars.filter((c) => c.state === "checking" && !c.pr).map((c) => c.tip);
  const [access, resolutions, fixes, resolving, repinned] = await db.together(() => Promise.all([
    loadAccess(db, [...new Set(queued.flatMap((w) => (w.approver ? [w.approver] : [])))]), resolutionsOfHeads(db, repo, queued), carFixesOf(db, repo), liveOwnSideResolutions(db, repo, now.toISOString()),
    loadCarRepinTips(db, repo, unstarted),
  ]));
  return { access, resolutions, fixes, resolving, unstarted: new Set(unstarted), repinned };
}

const publishFailures = (db: Db, repo: string, now: Date): Promise<PublishFailures> => loadPublishFailures(db, repo, new Date(now.getTime() - PUBLISH_WINDOW_MS).toISOString(), PUBLISH_FAILED_NOTE);
export const triagesSince = (now: Date): string => new Date(now.getTime() - TRIAGE_VERDICT_MS).toISOString();

type Ctx = Pick<PassCtx, "db" | "repo" | "now" | "reads" | "applied">;

/** Whether every car of the train as first read is still in `train`: no car ended in the pass, so what the reads show of ended cars stands. */
const noneEnded = (reads: PassReads, train: Pick<Train, "cars">): boolean => {
  const now = new Set(train.cars.map((c) => c.id));
  return reads.train.cars.every((c) => now.has(c.id));
};

/** The repo's default branch. */
export const defaultBranch = async (ctx: Ctx): Promise<string> => ctx.reads?.branch ?? await branchOf(ctx.db, ctx.repo);

/** loadEndedCarPrs while no car ended in the pass (`train`: the train now), read again once one did. */
export const endedCarPrs = async (ctx: Ctx, train: Pick<Train, "cars">): Promise<EndedCarPr[]> =>
  ctx.reads && noneEnded(ctx.reads, train) ? ctx.reads.endedPrs : await loadEndedCarPrs(ctx.db, ctx.repo);

/** The cars in a row that did not publish and the last release, read again once a car ended or started in the pass. */
export async function publishReads(ctx: Ctx, train: Train): Promise<{ failures: PublishFailures; releasedAt: string | null }> {
  const r = ctx.reads;
  if (r && noneEnded(r, train)) {
    const was = new Map(r.train.cars.map((c) => [c.id, c.prAt]));
    if (train.cars.every((c) => was.get(c.id) === c.prAt)) return { failures: r.publish, releasedAt: r.releasedAt };
  }
  const [failures, health] = await ctx.db.together(() => Promise.all([publishFailures(ctx.db, ctx.repo, ctx.now), loadCoreHealth(ctx.db)]));
  return { failures, releasedAt: health.releasedAt ?? null };
}

/** The repo's car triages done at or after `since` (carTriagesDone); within TRIAGE_VERDICT_MS of the pass they are read already. */
export const triagesDone = async (ctx: Ctx, since: string): Promise<Task[]> =>
  ctx.reads && since === triagesSince(ctx.now) ? ctx.reads.triages : await carTriagesDone(ctx.db, ctx.repo, since);

/** Writes the pass's `needs-resolution` events before the resolutions being made are read: each may have started one. */
const resolutionsAsked = async (ctx: Ctx): Promise<void> => { await ctx.applied?.("needs-resolution"); };

/** The conflict resolutions being made now (liveOwnSideResolutions), read again once the pass asked for one. */
export async function resolvingNow(ctx: Ctx): Promise<readonly { number: number; head: string; at: string }[]> {
  if (ctx.reads?.resolving) return ctx.reads.resolving;
  await resolutionsAsked(ctx);
  return await liveOwnSideResolutions(ctx.db, ctx.repo, ctx.now.toISOString());
}

/** Those of the car tips `tips` that have a repin. A tip the pass built is read. */
export async function repinnedTips(ctx: Ctx, tips: readonly string[]): Promise<ReadonlySet<string>> {
  const known = ctx.reads?.unstarted;
  return known && tips.every((t) => known.has(t)) ? ctx.reads!.repinned! : await loadCarRepinTips(ctx.db, ctx.repo, tips);
}

/**
 * The stored CI of cars `ids`, taken once: the pass then stores what GitHub shows. A car the train did not have at the first read was
 * opened in this pass (only the merge lane's holder opens cars), so nothing is stored for it. Undefined: to be read.
 */
export function takeStoredCi(reads: Pick<FirstReads, "carCi" | "ciUsed"> | undefined, ids: readonly number[]): StoredCarCi | undefined {
  if (!reads || ids.some((id) => reads.ciUsed.has(id))) return undefined;
  for (const id of ids) reads.ciUsed.add(id);
  return reads.carCi;
}

/** What the pass's end needs: the train now, the cars of the first read as they are now, the ended cars' branches and, with `waiting`, the resolutions being made. One wave. */
export async function lastReads(ctx: Ctx, before: readonly Car[], waiting: boolean): Promise<{ train: Train; cars: Map<number, Car>; endedBranches: EndedCarBranch[]; resolving: readonly { number: number }[] }> {
  const { db, repo } = ctx;
  if (waiting) await resolutionsAsked(ctx);
  const [train, cars, endedBranches, resolving] = await db.together(() => Promise.all([
    loadTrain(db, repo), loadCars(db, before.map((c) => c.id)), loadEndedCarBranches(db, repo, ENDED_BRANCHES), waiting ? liveOwnSideResolutions(db, repo, ctx.now.toISOString()) : [],
  ]));
  return { train, cars, endedBranches, resolving };
}

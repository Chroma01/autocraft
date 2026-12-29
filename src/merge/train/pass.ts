// One pass of a repo's train: the cut-over of cars from before the train, an outside push, a landing whose records were not written,
// members that left the queue, the cars' runs read to their first failed job, failure handling, the landing, the close rule, build
// and start, the sweep. Each step is its own module; this one orders them and tells the core where each PR stands.
//
// Safety: the default branch moves only to a car tip that is green on that exact commit, or whose ended runs fail nothing new against
// the failing set the default branch itself has at its head (never against a car below's failing set the branch does not have).
import { loadCarRepin, retireCarPrs, openBurst, saveOutsideSeen, saveTrainMarks, updateCars, type CarUpdate, type EndedCarBranch, type LaneHolder, type PublishFailures, type TrainMarks } from "../../data/merge/index.ts";
import { ACTIVE_BATCH } from "../../data/merge/types.ts";
import type { Db } from "../../db/index.ts";
import { exec } from "../../github/exec.ts";
import { mainHeadOf } from "../../github/fork.ts";
import { fixupDir } from "../../github/git.ts";
import { pipelineActor } from "../../github/pipeline-account.ts";
import { ciReportBoundMs, JUDGING_HOLD_MS, type FailingTest, type ItemKey } from "../../item/contract.ts";
import { mainFailingIn, MainView, newAgainst, repairedAt } from "../../mainci/no-new.ts";
import { ghNameOf, ownerOf } from "../../owners.ts";
import { codeVersion } from "../../runner/core-health.ts";
import { JobEndedError } from "../../runner/job-scope.ts";
import { CAR_PUBLISH_BACKOFF_MIN, CAR_PUBLISH_RETRY_MIN, CAR_PUBLISH_TRIES, HEAD_UNREADABLE_RETRY_MIN, OUTSIDE_REBUILD_WINDOW_MS, OUTSIDE_REBUILDS_MAX } from "../../stages/registry.ts";
import { keepUnpushed, restoreUnpushed } from "../../build/clone-commit.ts";
import { BatchGit } from "../batch-git.ts";
import { baseLookup, CarUnreadError } from "./commits.ts";
import { mergeCheckOn } from "../check.ts";
import { queueAuthors } from "./authors.ts";
import { buildBurst, buildCar, fixesOf, type BurstCar, type LaterPr } from "./build.ts";
import { CONFLICT_NOTE, githubCarCi, heldForTriage, isPaused, MEMBER_LEFT, NOT_GRANTED, SILENT_NOTE, silentCar, TIP_MISSING, UNREPORTED_NOTE } from "./ci.ts";
import { allByHand, landingPart, loadMergedByHand, mergedByHand, movedOffHead } from "./by-hand.ts";
import { closeRule } from "./close.ts";
import type { CarChange, CarPlace, MergeEvent, TrainPassResult } from "./events.ts";
import { handleFailures, holdsNewCarsOff, rebuildWithTriageFix, waitsForTriage, type FailureOptions } from "./failure.ts";
import { targetsOf } from "./redmain.ts";
import { land, landedAlready, planLanding, singleLanding, SINGLE_NOTE } from "./land.ts";
import { acceptOutside, conflictAt, endHeldWait, handleOutside, isOutsidePush, liveCars, mergeUnchecked, prSlots, reusePrs, outsideCap, outsideSettle, pausedCars, withOutsidePush, rebuildFrom, rebuildOnHead, rebuildUnder, stackOf, startCars, stranded, triageMoved, type RebuildOptions } from "./outside.ts";
import { defaultBranch, endedCarPrs, firstReads, lastReads, PUBLISH_FAILED_NOTE, publishReads, repinnedTips, resolvingNow, type PassReads } from "./reads.ts";
import { anyWaitsBehind, behindLiveResolutions, carFixLookup, resolutionAsks, resolutionLookup, resolutionWaitsOf, type ResolutionAsks } from "./resolve.ts";
import { advanceRepin, carSideHook, repinAsked, repinEnvFor, repinFailedText, repinHook, type RepinProgress } from "./repin.ts";
import { lookupsBut, rebuildServes, ridesIn, staysRiding } from "./riding.ts";
import { aloneOf } from "./risk.ts";
import { placesOf } from "./status.ts";
import { sweep } from "./sweep.ts";
import type { Car, CarCi, CarCiReading, CarMember, CarStart, CloseDecision, InFlight, NewCar, Params, PassCtx, QueueWait, Riding, Train, TrainDeps, Waiting } from "./types.ts";

export type PassOptions = {
  /** The merge job that holds the repo's merge lane for this pass (PassCtx.lane). */
  lane?: LaneHolder;
  /** What the caller read for the pass with its queue (reads.ts firstReads and queueReads); absent: the pass reads it. */
  reads?: PassReads;
  /** PassCtx.emit: takes each event as it happens, awaited before the pass goes on; the events also come back in the result. */
  emit?: (e: MergeEvent) => Promise<void>;
  /** PassCtx.applied and PassCtx.kept, of an `emit` that holds events back. */
  applied?: PassCtx["applied"];
  kept?: PassCtx["kept"];
  log?: (line: string) => void;
  /** The repo runs dry (merge_dry_run): work out the next car, write nothing to GitHub. */
  dryRun?: boolean;
  /** Failure handling's seams (the model read, log reads, the rebuild's builder); tests and the simulator replace them. */
  failure?: FailureOptions;
  /**
   * PRs held out of the queue only by a merge pause, an unread check of their head or other reviewers' findings being judged, with the head each was queued at (ItemRow.mergePaused): their
   * cars keep them (PassCtx.paused).
   */
  paused?: ReadonlyMap<number, string>;
  /** PassCtx.judged. */
  judged?: ReadonlySet<number>;
  /** PRs whose approved version rides in a car after a push (PassCtx.riding). */
  riding?: readonly Riding[];
  /**
   * True once the job's time is up (StepContext.timeUp). Asked in step 6 before each new place after the first: once true, the
   * places not told wait for the next pass, which starts telling at the first of them (placeFrom), and the pass has `left`.
   * Steps 1–5 always finish once started: they write car rows together with their events, and every pass that starts builds
   * the queue's next car, however late in the job.
   */
  timeUp?: () => Promise<boolean>;
};

/** The closing comment of the cars the code before the train built: the first pass supersedes them. */
export const CUTOVER_NOTE = "the merge queue moved to the merge train";
export { PUBLISH_FAILED_NOTE } from "./reads.ts";

export async function defaultTrainDeps(): Promise<TrainDeps> {
  const { Client } = await import("../../mirror.ts");
  return { exec, querier: new Client(1000, undefined, { waits: false }), afterLanding: new Client(0, undefined, { waits: false }), now: () => new Date(), root: fixupDir(), mainHead: mainHeadOf };
}

const short = (sha: string): string => sha.slice(0, 7);
const minutes = (ms: number): number => Math.round(ms / 60_000);
const oneLine = (s: string, n = 200): string => s.replace(/\s+/g, " ").trim().slice(0, n);
const key = (repo: string, number: number): ItemKey => ({ repo, number });
const errorOf = (e: unknown): string => oneLine(String((e as Error)?.message ?? e), 160);

/**
 * One pass over `repo` with its queue in rank order (`queueOf`, src/merge/adapter.ts). Every queued PR comes out of it in a car or
 * with the close rule's wait (`car-place`), so none waits without a named reason, except when the job's time runs out while it
 * tells the places (`o.timeUp`): the PRs not told yet keep their last place until the next pass tells them, and the result has
 * `left`. `deps` replaces GitHub, git and the clock (the simulator passes its own `ci` and `exec`).
 */
export async function trainPass(db: Db, repo: string, queued: readonly Waiting[], o: PassOptions = {}, deps?: TrainDeps): Promise<TrainPassResult> {
  const d = deps ?? await defaultTrainDeps();
  const log = o.log ?? console.log;
  const dryRun = !!o.dryRun;
  // The repo's parameters, its train, its default branch, the outside push series it waits on, its marks (stored in merge_repo_state: each
  // merge job may run in a process of its own) and the later steps' reads.
  const reads: PassReads = o.reads ?? await firstReads(db, repo, d.now());
  const { now, params, train: before, branch } = reads;
  const events: MergeEvent[] = [];
  // PRs ejected or landed in this pass are still in its queue snapshot; the core dequeues them as it applies `ejected` and `merged`,
  // so no new car takes them.
  const gone = new Set<string>();
  const riding = new Map((o.riding ?? []).map((r) => [r.item.number, r]));
  const emit = async (e: MergeEvent): Promise<void> => {
    // As the item core ends its ride: no later step of the pass takes that version along.
    const ride = "item" in e ? riding.get(e.item.number) : undefined;
    if (ride && (((e.kind === "left-car" || e.kind === "ejected") && e.car === ride.car) || (e.kind === "refused" && !e.canClear && e.head === ride.head))) riding.delete(ride.item.number);
    if (e.kind === "ejected" || e.kind === "merged" || (e.kind === "refused" && e.repin)) gone.add(`${e.item.number}@${e.head}`);
    if (e.kind === "dry-run" && !dryLineNew(repo, e)) return;
    if (e.kind === "car-place" && !placeNew(repo, e.item.number, e.head, e.place)) return;
    // The PR's resolution is being made from here on.
    if (e.kind === "needs-resolution") delete reads.resolving;
    if (e.kind === "joined-car") placeNew(repo, e.item.number, e.head, e.place);
    events.push(e);
    if (o.emit) await o.emit(e);
  };
  const git = new BatchGit(d.exec, d.root, repo);
  const ci: CarCi = d.ci ?? githubCarCi(db, d, { log, reads });
  const { seen, history }: PassReads["series"] = dryRun ? { seen: null, history: [] } : reads.series;
  // A release reads every head again and tries every car of one again: marks another code version noted are forgotten.
  const marks: TrainMarks = reads.marks.version === codeVersion() ? reads.marks : { version: codeVersion(), unreadable: {}, single: {} };
  const mainHead = await d.mainHead(repo, branch);
  const queue = [...queued];
  // Whether the repo's rules require up-to-date branches (outside.ts strictOf). AutoCraft's own merge check is the freshness gate
  // wherever it is on, whatever the rules read showed; a read that throws keeps the stricter landing.
  const upToDate = (await mergeCheckOn(db, repo)) || !ci.upToDate || await ci.upToDate(repo).catch(() => true);
  const ctx: PassCtx = { db, repo, deps: d, ci, git, params, queue, now, emit, ...(o.applied ? { applied: o.applied } : {}), ...(o.kept ? { kept: o.kept } : {}), log, dryRun, gone, upToDate, ...(o.paused?.size ? { paused: o.paused } : {}), ...(o.judged?.size ? { judged: o.judged } : {}), riding, ...(o.lane !== undefined ? { lane: o.lane } : {}), reads, marks };

  // A repo in dry run stays frozen: its cars are left as they are until dry run goes off, the cut-over included.
  let train = dryRun ? before : await cutOver(ctx, before);
  // Before anything that can end the pass early: a run an ended car left open holds back the CI of the car that took over its PR.
  const runsLeft = !dryRun && await endRunsQuietly(ctx, reads.withRuns);
  if (!mainHead) {
    log(`merge ${repo}: the default branch head could not be read; the train waits for the next pass`);
    return { events, cars: [] };
  }
  if (!dryRun) await takeUnstarted(ctx, train);
  if (!dryRun && !upToDate) ctx.byHand = await loadMergedByHand(ctx, train, branch);
  // 1. An outside push first: it records the head on first sight. In a repo that requires up-to-date branches it rebuilds the
  // train on a head it did not put there once the default branch settled and the rebuild cap lets it (outside.ts outsideCap); while
  // it waits nothing lands or starts: every car stands on the old head; their CI runs on. Any other repo keeps the cars that still
  // merge onto the new head, and those above them until these landed (outside.ts acceptOutside).
  const rebuild: RebuildOptions = o.failure?.rebuild ?? {};
  const outside = await isOutsidePush(ctx, train, mainHead);
  if (outside && !upToDate) {
    if (seen && !dryRun) await saveOutsideSeen(db, repo, null, now.toISOString());
    train = await acceptOutside(ctx, train, mainHead, rebuild);
  } else if (outside) {
    // The push is remembered on first sight, with or without cars: the gaps between pushes size the hold of a later series
    // (outside_history). Only a train with cars waits, and its series is stored; both are stored in one write.
    let store: (() => Promise<void>) | null = null;
    let pushed: typeof history | undefined;
    if (!dryRun) {
      const pushes = withOutsidePush(history, mainHead, now);
      const settle = stackOf(train).length ? outsideSettle(seen, mainHead, now, params.ciMs, pushes) : null;
      if (pushes !== history) pushed = pushes;
      if ((settle && settle.seen !== seen) || pushed) {
        // Keep the readiness marker with the updated series even if the branch head did not change.
        store = () => saveOutsideSeen(db, repo, settle ? settle.seen : seen, now.toISOString(), settle || pushed ? pushes : undefined);
      }
      if (settle) {
        // The cap's wait counts from when this head was first seen, so it lifts once the head stays there long enough.
        const capped = settle.until ? null : outsideCap(reads.outside, settle.seen.at, params.ciMs, now);
        if (settle.until || capped) {
          await store?.();
          const hold = settle.fast === null ? "" : `; the default branch moves every ${minutes(settle.fast)} min, faster than its CI (${minutes(params.ciMs)} min), so the hold is longer`;
          log(settle.until
            ? `merge ${repo}: the default branch moved to ${short(mainHead)} outside the merge queue; the train is rebuilt on it once it stays there, at ${settle.until.slice(11, 16)} UTC at the latest${hold}`
            : `merge ${repo}: the default branch moved to ${short(mainHead)} outside the merge queue; the train rebuilt ${OUTSIDE_REBUILDS_MAX} times for such pushes within ${OUTSIDE_REBUILD_WINDOW_MS / 3_600_000} hours, so it is rebuilt once the branch stays at ${short(mainHead)} until ${capped!.slice(11, 16)} UTC`);
          return { events, cars: carChanges(repo, before, await lastReads(ctx, before.cars, false)) };
        }
      }
    }
    // The rebuild's write accepts the head and ends the series. One that could not run keeps the series, so the next pass tries again
    // at once. One that stopped after that write leaves what it recorded, and what another job's pass may have stored since.
    try {
      train = await handleOutside(ctx, train, mainHead, rebuild, pushed);
    } catch (e) {
      if (ctx.acceptedHead !== mainHead) await store?.().catch((x: unknown) => log(`merge ${repo}: the outside push waited on was not stored: ${errorOf(x)}`));
      throw e;
    }
    if (train.main?.sha !== mainHead) await store?.();
  } else {
    // The default branch is back at the head the train accepted (or at one of its own landings): the series waited on ends.
    if (seen) await saveOutsideSeen(db, repo, null, now.toISOString());
    if (!train.main) train = { ...train, main: { sha: mainHead, by: "outside", at: now.toISOString() } };
    // Cars on a head the default branch is not at, with the mark already on the new head: rebuilt as for an outside push. Any other
    // repo lands them with a merge, so they stay while they merge onto that head.
    if (upToDate && stranded(train, mainHead)) {
      log(`merge ${repo}: the train's bottom car is not built on the default branch head ${short(mainHead)}`);
      train = await handleOutside(ctx, train, mainHead, rebuild);
    } else if (!upToDate && mergeUnchecked(ctx, train, mainHead)) {
      train = await acceptOutside(ctx, train, mainHead, rebuild);
    }
  }
  if (!dryRun && upToDate && stranded(train, mainHead)) {
    // The rebuild did not happen (the head could not be fetched): no car lands or stacks on the old head; the next pass tries again.
    log(`merge ${repo}: the train waits to be rebuilt on ${short(mainHead)}`);
    return { events, cars: carChanges(repo, before, await lastReads(ctx, before.cars, false)) };
  }
  // Before the steps: a rebuild in one of them changes the conflicting car's tip, by which it is known until the next check.
  const conflicted = conflictAt(ctx, train) >= 0;
  // A car with new failures that waits for its triage, its model read or the car below: nothing is stacked on it (step 5).
  let red: Car | null = null;
  // This pass tried a landing: one that did not go through (a leased PR, a read that failed, no room today) is tried again next pass.
  let landing = false;
  // GitHub had no answer yet to whether a car's PR conflicts: nothing the quiet check sees tells when it has one.
  let asks = false;
  if (!dryRun) {
    // 2. A landing that pushed but did not record; cars a member left (it is no longer queued at its car head); cars whose CI did
    // not start; every car's runs.
    train = await landedAlready(ctx, train, mainHead);
    train = await leftQueue(ctx, train, rebuild);
    train = await startPending(ctx, train, rebuild);
    const read = await readCars(ctx, train, mainHead, rebuild);
    train = read.train;
    asks = read.asks;
    // 3. Failures, with every car's reading, before the landing reads which cars count green.
    const readTrain = train;
    const handled = await handleFailures(ctx, train, read.readings, { ...o.failure, rebuild: { ...rebuild, newPr: read.newPr }, silent: read.silent });
    train = handled.train;
    red = handled.red;
    // 4. The landing: the highest car that counts green, or a lone PR whose own head is green on the default branch. A car the
    // failure step reran, rebuilt or ended has no reading that describes its runs any more, so it does not land in this pass.
    const still = stillRead(readTrain, train, read.readings);
    const counted = await greenCars(ctx, train, still, mainHead);
    const { green } = counted;
    if (handled.nothingNew) train = await rebuildOnRepairedHead(ctx, train, handled.nothingNew, counted, mainHead, rebuild);
    // A car whose own CI failed this pass is not carried under a green car above it, also when the failure step reran it.
    const failed = new Set([...read.readings].filter(([, r]) => r.state === "failed").map(([id]) => id));
    // The bottom cars whose PRs were all merged by hand have nothing to land: they go with a car above them that has.
    for (const c of stackOf(train)) {
      if (!allByHand(ctx, c)) break;
      if (green.delete(c.id)) failed.delete(c.id);
    }
    const paused = pausedCars(ctx, train);
    let plan = planLanding(train, green, mainHead, failed, paused, upToDate);
    if (plan.kind === "none" && !train.cars.length) {
      // PRs ejected or landed in this pass are still in the queue snapshot: none of them lands as a car of one.
      const first = ctx.queue.find((w) => !gone.has(`${w.item.number}@${w.head}`));
      if (await singleDue(ctx, first, mainHead)) plan = await singleLanding(ctx, train, mainHead, gone);
    }
    if (plan.kind !== "none") {
      landing = true;
      const from = events.length;
      const pausedBefore = ctx.paused;
      train = await land(ctx, train, plan, green);
      // A PR that left a car while it landed (pushed to meanwhile, or refused by the guard) stays out of new cars in this pass.
      const heads = new Map(queue.map((w) => [w.item.number, w.head]));
      for (const e of events.slice(from)) if (e.kind === "left-car" && heads.has(e.item.number)) gone.add(`${e.item.number}@${heads.get(e.item.number)}`);
      // Nor does one the landing's live read found merged by hand, which the queue snapshot still holds, go into a new car.
      for (const [number, head] of ctx.byHand ?? []) gone.add(`${number}@${head}`);
      // The landing found an approved version held by a switch turned off during the pass (land.ts): its car may hold up one above it.
      if (ctx.paused !== pausedBefore) train = await endHeldWait(ctx, train, mainHead, still, green, rebuild);
    } else {
      // Only after the landing had its turn: a car that lands in this pass holds nothing up.
      const before = train;
      const late = judgedTooLong(ctx, train, still, green);
      if (late.length) {
        log(`merge ${repo}: ${late.map((m) => `#${m.number}`).join(", ")} held a car up for ${JUDGING_HOLD_MS / 60_000} min while other reviewers' findings were judged`);
        ctx.paused = new Map([...ctx.paused!].filter(([n]) => !late.some((m) => m.number === n)));
        train = await leftQueue(ctx, train, rebuild);
      }
      if (train === before) train = await endHeldWait(ctx, train, mainHead, still, green, rebuild);
    }
  }
  // 5. The close rule over the PRs in no car (anything the layers leave out stays waiting), then build and start what it closed. A PR
  // the builder would leave out for a known reason stays out of it, so its slot goes to a PR a car can take: one whose head the
  // builder could not read twice in a row, for a while (TrainMarks `unreadable`), and one whose resolution waits for another's
  // that is being made (resolve.ts behindLiveResolutions).
  await forgetUnreadable(ctx);
  const behindLive = await behindLiveResolutions(repo, ctx.queue, () => resolvingNow(ctx));
  const waitingOf = (t: Train): Waiting[] => {
    const inCar = new Set(t.cars.flatMap((c) => c.members.map((m) => m.number)));
    return queue.filter((w) => !inCar.has(w.item.number) && !gone.has(`${w.item.number}@${w.head}`) && !setAside(ctx, w, now) && !behindLive.has(w.item.number));
  };
  const decision = closeOf(train, waitingOf(train), params, now);
  let wait: QueueWait | null = decision.close ? null : decision.wait;
  const redStays = red !== null && train.cars.some((c) => c.id === red!.id);
  // A car on cars that conflict with the default branch would be rebuilt with them (outside.ts conflictAt): its PRs wait until then.
  // A stack rebuilt on that branch's head in this pass has none.
  const bottom = stackOf(train)[0];
  const conflicts = conflictAt(ctx, train) >= 0 || (conflicted && !!bottom && bottom.base !== train.main?.sha);
  const backoff = decision.close && !dryRun && !redStays && !conflicts ? await publishBackoff(ctx, train) : null;
  if (decision.close && redStays) {
    // A car stacked on a car that does not land as it is cannot land either: its PRs wait to be packed once that car is resolved.
    log(`merge ${repo}: no car is stacked on ${red!.branch}, which failed and does not land as it is`);
    wait = { kind: "red" };
  } else if (decision.close && conflicts) {
    wait = { kind: "conflict" };
  } else if (backoff?.until) {
    log(`merge ${repo}: cars of the repo did not publish; the next car starts after ${backoff.until.slice(11, 16)} UTC`);
    wait = { kind: "pace", until: backoff.until };
  } else if (backoff) {
    log(`merge ${repo}: ${backoff.failures} cars in a row did not publish; the next car starts once new code is released, the default branch moves or a PR is queued`);
    wait = { kind: "publish" };
  } else if (decision.close) {
    const main = train.main?.sha ?? mainHead;
    // One asker for both builds: a PR the second build leaves out waits for a resolution the first asked for.
    const asks = resolutionAsks(repo, ctx.git, () => resolvingNow(ctx), ctx.queue);
    let built = await buildAndStart(ctx, train, decision.layers, main, asks, rebuild.who);
    let again: CloseDecision | null = null;
    if (built.empty) {
      // The build left out every PR the car took, each for a reason of its own (a resolution asked or waited for, a head it could not
      // read). The close rule runs once more over the PRs that build did not take, so the slots those took go to PRs below them now,
      // not a pass later. Once only: a pass builds at most twice.
      const tried = new Set(decision.layers.flat().map((w) => w.item.number));
      again = closeOf(train, waitingOf(train).filter((w) => !tried.has(w.item.number)), params, now);
      if (again.close) built = await buildAndStart(ctx, train, again.layers, main, asks, rebuild.who);
    }
    train = built.train;
    const after = closeOf(train, waitingOf(train), params, now);
    // With no car started there is no pace to wait for: the PRs wait for the close rule over the rest, else for the next pass.
    wait = built.retry ? { kind: "pace", until: new Date(now.getTime() + CAR_PUBLISH_RETRY_MIN[0]! * 60_000).toISOString() }
      : built.repin ? { kind: "repin" }
      : built.empty ? (again && !again.close && again.wait ? again.wait : { kind: "next-pass" })
      : after.close ? { kind: "pace", until: new Date(now.getTime() + params.paceMs).toISOString() } : after.wait;
  }
  if (dryRun) return { events, cars: [] };
  const last = await lastReads(ctx, before.cars, anyWaitsBehind(repo, ctx.queue));
  await sweepQuietly(ctx, train, last.endedBranches);
  await keepUnstarted(ctx, train);
  // 6. Each PR's place: car n of m with its minutes of CI left, or the close rule's wait. Once the job's time is up the places
  // not told yet wait for the next pass (placeNew marks only those told), which starts at the first of them; every pass tells
  // at least one, so the whole queue is told however late each job's passes run.
  const places = placesOf(train, ctx.queue, wait, params.ciMs, now);
  const behind = resolutionWaitsOf(repo, ctx.queue, train.cars, last.resolving);
  for (const w of ctx.queue) {
    const u = unreadableWait(ctx, w) ?? behind.get(w.item.number) ?? null;
    if (u && places.get(w.item.number)?.in !== "car") places.set(w.item.number, { in: "queue", wait: u });
  }
  const toTell = queue.flatMap((w, at) => {
    const place = places.get(w.item.number);
    return place && !gone.has(`${w.item.number}@${w.head}`) && placeIsNew(repo, w.item.number, w.head, place) ? [{ w, at, place }] : [];
  });
  const from = placeFrom.get(repo);
  const fromAt = from === undefined ? -1 : queue.findIndex((w) => w.item.number === from);
  const start = Math.max(0, toTell.findIndex((t) => t.at >= fromAt));
  let left = false;
  for (const [i, { w, place }] of [...toTell.slice(start), ...toTell.slice(0, start)].entries()) {
    if (i > 0 && o.timeUp && (await o.timeUp())) {
      log(`merge ${repo}: the job's time is up; ${toTell.length - i} places not told yet wait for the next pass`);
      placeFrom.set(repo, w.item.number);
      left = true;
      break;
    }
    await emit({ kind: "car-place", item: w.item, head: w.head, place });
  }
  if (!left) placeFrom.delete(repo);
  // A value wait ends as the running car's time falls, an unreadable head's at its own time; a repin, a red car and a build that took
  // no PR go on in the next pass, and so do a car GitHub had no answer for yet, cars not checked against the default branch's head yet (the train's mark is not on it, or
  // mergeUnchecked: the check failed, or this pass built a car), a car whose commits could not be read (commits.ts), and ended cars whose runs are still to end.
  const unchecked = train.main?.sha !== mainHead || (!upToDate && mergeUnchecked(ctx, train, mainHead));
  const unread = train.cars.some((c) => ctx.marks?.unread?.[c.id]);
  const idle = !left && !landing && !unread && !asks && !unchecked && !runsLeft && red === null && (wait === null || wait.kind === "slots" || wait.kind === "conflict" || !!("until" in wait && wait.until)) && ![...places.values()].some((p) => p.in !== "car" && p.wait?.kind === "unreadable");
  return { events, cars: carChanges(repo, before, last), ...(left ? { left: true as const } : {}), ...(wait && "until" in wait && wait.until ? { wakeAt: wait.until } : {}), ...(idle ? { idle: true as const } : {}) };
}

/** The cars whose CI has not started, bottom first: their tips are on no branch of GitHub's yet. */
const unstarted = (train: Train): Car[] => stackOf(train).filter((c) => c.state === "checking" && !c.pr && c.tip !== c.base);

/**
 * Keeps the tips of the cars whose CI has not started (held for a repin, a pause, a triage or a start to try again) in the database:
 * the next pass may run in a process with another clone. A tip that cannot be kept is built again there (startPending).
 */
async function keepUnstarted(ctx: PassCtx, train: Train): Promise<void> {
  for (const c of unstarted(train)) {
    try {
      if (await ctx.git.hasCommit(c.tip)) await keepUnpushed(ctx.db, ctx.git, ctx.repo, c.tip, { on: [c.base, ...c.members.map((m) => m.head)], log: ctx.log });
    } catch (e) {
      ctx.log(`  ${c.branch}: its tip was not kept in the database: ${errorOf(e)}`);
    }
  }
}

/** Puts the tips keepUnstarted kept into this process's clone when it lacks them. */
async function takeUnstarted(ctx: PassCtx, train: Train): Promise<void> {
  for (const c of unstarted(train)) {
    try {
      if (!await ctx.git.hasCommit(c.tip)) await restoreUnpushed(ctx.db, ctx.git, ctx.repo, c.tip);
    } catch (e) {
      ctx.log(`  ${c.branch}: its tip ${short(c.tip)} could not be put into the git cache: ${errorOf(e)}`);
    }
  }
}

/** CarCi.endRuns. Cleanup only: a failure never stops the pass; the next one tries again. */
async function endRunsQuietly(ctx: PassCtx, cars: PassReads["withRuns"]): Promise<boolean> {
  if (!cars.length || !ctx.ci.endRuns) return false;
  try {
    return await ctx.ci.endRuns(cars);
  } catch (e) {
    if (e instanceof JobEndedError) throw e;
    ctx.log(`merge ${ctx.repo}: the CI runs of ended cars were not all ended: ${errorOf(e)}; tried again next pass`);
    return true;
  }
}

/** The sweep of ended cars. Cleanup only: a failure here never undoes or hides what the pass did. */
async function sweepQuietly(ctx: PassCtx, train: Train, branches: readonly EndedCarBranch[]): Promise<void> {
  try {
    await sweep(ctx, train, branches);
  } catch (e) {
    ctx.log(`merge ${ctx.repo}: the sweep of ended cars failed: ${errorOf(e)}; tried again next pass`);
  }
}

/**
 * The repo-level car publish backoff (registry "Car publish backoff"): after cars in a row ended because their CI never started, the
 * next car starts only after each CAR_PUBLISH_BACKOFF_MIN period in turn from the last of them in the last 24 hours; a car whose PR
 * opened ends the series. Past the last period another car starts only once something it depends on changed since the last
 * failure (publishWait). The time the next car may start (`until`), or that it waits for such a change (no `until`); null when it
 * may start now.
 */
async function publishBackoff(ctx: PassCtx, train: Train): Promise<PublishWait | null> {
  const { failures, releasedAt } = await publishReads(ctx, train);
  return publishWait(failures, { mainAt: train.main?.at ?? null, queuedAt: ctx.queue.map((w) => w.queuedAt), releasedAt }, ctx.now.getTime());
}

export type PublishWait = { until?: string; failures: number };

/**
 * publishBackoff's rule over what it read: within the series, the period of the window's failures in a row (`count`) from the last
 * of them; past it (`inRow` over the series), a wait with no time that a change after the last failure of the row ends: a
 * release (`releasedAt`), a move of the default branch (`mainAt`), or a PR queued (`queuedAt`).
 */
export function publishWait(f: PublishFailures, since: { mainAt: string | null; queuedAt: readonly string[]; releasedAt: string | null }, now: number): PublishWait | null {
  const last = f.lastInRowAt;
  if (last && f.inRow > CAR_PUBLISH_BACKOFF_MIN.length) {
    const changed = (since.mainAt !== null && since.mainAt > last) || since.queuedAt.some((at) => at > last) || (since.releasedAt !== null && since.releasedAt > last);
    return changed ? null : { failures: f.inRow };
  }
  if (!f.count || !f.lastAt) return null;
  const until = Date.parse(f.lastAt) + CAR_PUBLISH_BACKOFF_MIN[f.count - 1]! * 60_000;
  return until > now ? { until: new Date(until).toISOString(), failures: f.count } : null;
}

/** The close rule over `waiting` as the pass and the queue view read it: the cars whose CI runs, and when the newest started. */
export function closeOf(train: Train, waiting: readonly Waiting[], params: Params, now: Date): CloseDecision {
  const running = train.cars.filter((c): c is Car & { prAt: string } => c.prAt !== null && c.burstId !== null);
  const inFlight = running.map((c): InFlight => ({ car: c.id, startedAt: c.prAt, leftMs: Math.max(0, params.ciMs - (now.getTime() - Date.parse(c.prAt))) }));
  const lastStartAt = running.reduce<string | null>((a, c) => (a === null || c.prAt > a ? c.prAt : a), null);
  return closeRule({ now, waiting, inFlight, lastStartAt, params });
}

// ---- steps ----------------------------------------------------------------------

/**
 * The cut-over: every active car the code before the train built (no burst) is superseded, its integration PR closed with
 * CUTOVER_NOTE (which cancels its runs); the sweep deletes its branch. Its members go back to the queue. No car is adopted.
 */
async function cutOver(ctx: PassCtx, train: Train): Promise<Train> {
  const old = train.cars.filter((c) => c.burstId === null);
  if (!old.length) return train;
  const at = ctx.now.toISOString();
  for (const c of old) {
    try { if (c.pr) await retireCarPrs(ctx.db, ctx.repo, [c.pr.number]); await ctx.ci.close(c, CUTOVER_NOTE); } catch (e) { ctx.log(`  ${c.branch}: not closed: ${errorOf(e)}; the sweep closes it`); }
  }
  await updateCars(ctx.db, ctx.repo, old.map((c) => ({ id: c.id, at, set: { state: "superseded", summary: CUTOVER_NOTE, rebuildReason: "cutover" }, onlyIf: ACTIVE_BATCH })));
  for (const c of old) for (const m of c.members) await ctx.emit({ kind: "left-car", item: key(ctx.repo, m.number), car: c.id, reason: CUTOVER_NOTE });
  await ctx.kept?.();
  ctx.log(`merge ${ctx.repo}: ${old.length} car${old.length === 1 ? "" : "s"} from before the train superseded`);
  return { ...train, cars: train.cars.filter((c) => c.burstId !== null) };
}

const START_TRY = /\(start try (\d+)\)/;

/** The fixed refusals of a car's start, kept whole in its summary. */
const fixedWhy = (error: string): string => (error === MEMBER_LEFT || error === NOT_GRANTED || error === TIP_MISSING ? error : oneLine(error));

/** Whether car member `m` is held out of the queue only by a merge pause, an unread check of its head or findings being judged, at its car head (PassCtx.paused). */
const pausedAt = (ctx: PassCtx, m: CarMember): boolean => ctx.paused?.get(m.number) === m.head;

/**
 * The members of `car` that left the queue: neither queued nor paused (`pausedAt`) at their car heads. One merged by hand
 * (by-hand.ts) has not left a car whose CI started; a car's start needs every member open, so it leaves one that did not start. Nor has
 * one whose approved version rides on after a push (riding.ts staysRiding), whether its car's CI started or not.
 */
function leftOf(ctx: PassCtx, queued: ReadonlyMap<number, string>, car: Car): CarMember[] {
  return car.members.filter((m) => queued.get(m.number) !== m.head && !pausedAt(ctx, m) && !(car.state === "open" && mergedByHand(ctx, m)) && !staysRiding(ctx, car, m));
}

/**
 * The members of the lowest car held up by the judging of other reviewers' findings on them alone (PassCtx.judged) once that lasted
 * JUDGING_HOLD_MS, whichever of its PRs was judged when; none before. It counts from when the car could have gone on without it: its CI,
 * or that of a car above it, which lands it too, ended green; its CI failed, whose rerun needs every PR queued; or its CI waits to
 * start. A car whose CI runs is not held up. Nor is one by the judging alone while a merge pause or an unread check holds a PR of it, or
 * while a red car is below it.
 */
function judgedTooLong(ctx: PassCtx, train: Train, readings: ReadonlyMap<number, CarCiReading>, green: ReadonlySet<number>): CarMember[] {
  if (!ctx.judged?.size || !rebuildServes(ctx)) return [];
  const stack = stackOf(train);
  const endOf = (c: Car): string => readings.get(c.id)?.runs.flatMap((r) => (r.completedAt && !r.cancelled ? [r.completedAt] : [])).sort().at(-1) ?? c.firstFailedAt ?? c.updatedAt;
  for (const [i, c] of stack.entries()) {
    const r = readings.get(c.id);
    const failed = r?.state === "failed" && !green.has(c.id);
    const held = c.members.filter((m) => pausedAt(ctx, m));
    if (!held.length) {
      if (failed) return [];
      continue;
    }
    if (held.some((m) => !ctx.judged!.has(m.number))) return [];
    const landable = failed ? [] : stack.slice(i).filter((x) => green.has(x.id)).map(endOf).sort();
    const since = landable[0] ?? (!c.pr || r?.state === "approval" ? c.prAt ?? c.createdAt : r?.ended ? endOf(c) : null);
    if (since === null) continue;
    return ctx.now.getTime() >= Date.parse(since) + JUDGING_HOLD_MS ? held : [];
  }
  return [];
}

/**
 * Members that left the merge queue (held, released, closed, or anything else that ends their `merge`): the lowest car
 * holding a member no longer queued at its car head is rebuilt without it, and the cars above are repacked, as after an ejection;
 * each PR that left gets its `left-car`. A car whose CI started is no exception: a held PR never stays in a car that can land.
 * A member held out of the queue only by a merge pause, an unread check of its head or findings being judged (up to judgedTooLong), at its car head (PassCtx.paused), has not left: its car stays
 * as it is, and the landing's guard refuses it until the pause lifts and it is queued again.
 * Nor has a member whose PR someone pushed to since it joined (PassCtx.riding): the car tests and lands the approved version it holds.
 * Nor has a member merged by hand at its car head (PassCtx.byHand) left a car whose CI started: the car lands the others. The cars at the
 * top of the stack that hold no other member end, and nothing is rebuilt for them.
 * The lowest car that waits for its model triage, or is paused for one, and every car above it are left to the failure step and the
 * start step: the triaged PR is out of the queue while its CI fix task runs, and the triage's verdict, the paused cars' resumption or
 * the landing's guard handles them. So is a car below it that lost a member, until the triage ends, since rebuilding it would close
 * the car above it with the triage waiting; the landing leaves such a car alone too (land.ts land), when its guard or a review refuses
 * a member of it and it would not carry the triage car; apart from one case. When that lowest car is an unstarted moved car whose triage, asked
 * for the red car it moved from, still runs (outside.ts triageMoved), a car below it that lost a member is rebuilt without it all
 * the same: the cars from it up, the moved car and the cars above it included, are repacked, and the moved car is rebuilt on top of
 * them with its triage kept (outside.ts rebuildUnder), so no PR waits in a car with one that left. Cars of one are the landing's own.
 * Above a kept red car that waits for the car below within its hold (failure.ts holdsNewCarsOff), only the old cars' PRs are packed:
 * the PRs waiting in no car are not stacked on it. A car that conflicts with the default branch (outside.ts conflictAt) is rebuilt
 * without a member that left, which may be what conflicts, unless the car waits for its own triage, which takes its PR out of the
 * queue. The cars above it keep one that left until they are rebuilt with it, and a triage of any of them holds no car below. Returns
 * the train after.
 */
export async function leftQueue(ctx: PassCtx, train: Train, rebuild: RebuildOptions): Promise<Train> {
  const queued = new Map(ctx.queue.map((w) => [w.item.number, w.head]));
  const stack = stackOf(train);
  const conflict = conflictAt(ctx, train);
  const held = stack.findIndex(heldForTriage);
  // The failure step does not go on with the triage of a car that conflicts with the default branch, so nothing waits for its end.
  const stop = conflict >= 0 && held >= conflict ? -1 : held;
  for (const [idx, car] of stack.entries()) {
    if (idx === stop || (conflict >= 0 && idx > conflict)) break;
    if (car.summary === SINGLE_NOTE) continue;
    const gone = leftOf(ctx, queued, car);
    if (!gone.length && held < 0 && stack.slice(idx).every((c) => allByHand(ctx, c))) {
      const text = `${car.members.map((m) => `#${m.number}`).join(", ")} merged on GitHub outside the merge queue; nothing left to land`;
      ctx.log(`  ${car.branch}: ${text}`);
      return await rebuildFrom(ctx, train, idx, car.base, { text, cause: "left" }, rebuild);
    }
    if (idx === conflict && heldForTriage(car)) break;
    if (!gone.length) continue;
    // An unstarted moved car with a triage task that lost one PR is the start step's: its triage may have taken the PR out of the queue.
    if (car.moved && car.fixTask !== null && car.state === "checking" && !car.pr && gone.length === 1) continue;
    const text = `${gone.map((m) => `#${m.number}`).join(", ")} left the merge queue`;
    if (stop >= 0 && !(await triageMoved(ctx, stack[stop]!))) {
      ctx.log(`  ${car.branch}: ${text}; left in its car until the triage of ${stack[stop]!.branch} ends`);
      return train;
    }
    // A red car below that waits for the car below it takes no waiting PR on top of it (as pass step 5 stacks no car on it).
    let red: Car | undefined;
    for (const c of stack.slice(0, idx)) if (await holdsNewCarsOff(ctx, train, c)) { red = c; break; }
    ctx.log(`  ${car.branch}: ${text}; rebuilt without ${gone.length === 1 ? "it" : "them"}${red ? `; the waiting PRs stay out while ${red.branch} waits for the car below` : ""}`);
    return await rebuildUnder(ctx, train, idx, car.base, { text, cause: "left" }, { ...rebuild, drop: new Set(gone.map((m) => m.number)), pack: true, ...(red ? { keepWaiting: true } : {}) });
  }
  return train;
}

/**
 * Cars whose CI did not start (a push or PR creation that failed, or a pass that stopped between building and starting); a member
 * that left the queue was taken out by `leftQueue` before, except above a car waiting for its triage, which `leftQueue` leaves alone:
 * there the car is rebuilt here without it, and the cars above it. Likewise a moved car that lost a PR: a PR a moved red car's running
 * triage took out of the queue (failure.ts waitsForTriage) keeps the car waiting, and a moved car whose triage made a fix is rebuilt
 * with it before it starts (failure.ts rebuildWithTriageFix). A car whose tip is not in the git cache is built again at once on its
 * base (the same members on the same base give the same tip) and started, without counting a start try, once the base is in the
 * cache; the cars above it keep their PRs and runs. Only when a member left the queue (no start of the car would pass), that build
 * gives another commit or fails, or the start still misses the tip, are it and the cars above rebuilt. A base that cannot be had
 * counts as a try. A car with a repin waiting whose tip is not in the cache is built again that way before the repin is looked at,
 * and rebuilt with the cars above it when the build does not give the tip: it never starts on the tip from before its repin.
 * Otherwise the start is tried again after
 * each CAR_PUBLISH_RETRY_MIN period, and after CAR_PUBLISH_TRIES the car ends, its PRs go back to the queue and the cars above are rebuilt. These rebuilds, and that of a failed
 * repin, rebuild the cars one per old car; a moved car among them that waits for its triage is rebuilt in its place with its triage
 * kept (outside.ts rebuildUnder).
 * A car with a member held out of the queue only by a merge pause, an unread check of its head or findings being judged (PassCtx.paused) stays unstarted, with no start
 * try counted, until it is queued again. So do a car that conflicts with the default branch and the cars above it, until they are
 * rebuilt (outside.ts conflictAt).
 */
export async function startPending(ctx: PassCtx, train: Train, rebuild: RebuildOptions): Promise<Train> {
  const queued = new Map(ctx.queue.map((w) => [w.item.number, w.head]));
  const stop = stackOf(train).findIndex(heldForTriage);
  const conflict = conflictAt(ctx, train);
  const pending = (car: Car): boolean => car.state === "checking" && !car.pr && car.summary !== SINGLE_NOTE && car.tip !== car.base;
  const tips = stackOf(train).filter(pending).map((c) => c.tip);
  const repins = await repinnedTips(ctx, tips);
  // The cars that can start, started together (startCars) at the end or before a step that ends this one.
  let due: DueCar[] = [];
  const startDue = async (): Promise<Train | null> => {
    const cars = due;
    due = [];
    if (!cars.length) return null;
    const done = await startDueCars(ctx, train, cars, rebuild);
    train = done.train;
    return done.over ? train : null;
  };
  for (const [idx, stacked] of stackOf(train).entries()) {
    let car = stacked;
    if (idx === conflict) break;
    if (!pending(car)) continue;
    const gone = leftOf(ctx, queued, car);
    if (gone.length && ((stop >= 0 && idx > stop) || car.moved)) {
      // A moved red car whose PR is out of the queue while the car's triage runs starts once the session ended.
      if (await waitsForTriage(ctx, car, gone)) continue;
      return await startDue() ?? await rebuildFrom(ctx, train, idx, car.base, { text: `${gone.map((m) => `#${m.number}`).join(", ")} left the merge queue before the car's CI started`, cause: "left" }, { ...rebuild, drop: new Set(gone.map((m) => m.number)) });
    }
    // Its start needs every member queued or riding there (startAll): a paused member's car waits for the pause to lift, counting no start try.
    const paused = car.members.filter((m) => queued.get(m.number) !== m.head && pausedAt(ctx, m));
    if (paused.length) {
      ctx.log(`  ${car.branch}: its CI starts once ${paused.map((m) => `#${m.number}`).join(", ")} ${paused.length === 1 ? "is" : "are"} back in the merge queue`);
      continue;
    }
    // A moved red car whose triage made a fix starts in a rebuild with it, not on the tip that lacks it.
    if (car.moved && car.fixTask !== null) {
      const over = await startDue();
      if (over) return over;
      try {
        const fixed = await rebuildWithTriageFix(ctx, train, idx, car, rebuild);
        if (fixed) return fixed;
      } catch (e) {
        if (!(e instanceof CarUnreadError)) throw e;
        ctx.log(`  ${car.branch}: its commits could not be read, so it does not start yet: ${e.message}`);
        continue;
      }
    }
    // A car built with a repin waiting starts once the repin commit is its tip. The repin commit is written on the tip from before
    // it, so a tip this clone lacks is built again first: it is no failure of the repin. While its base cannot be had (`noBase`),
    // the repin is not looked at and the start counts a try.
    const repin = repins.has(car.tip);
    let noBase: string | null = null;
    if (repin && !await ctx.git.hasCommit(car.tip)) {
      noBase = await baseMissing(ctx, stackOf(train), idx);
      if (!noBase) {
        // A car with a member that left cannot start: it goes to the rebuild, which drops that PR.
        if (gone.length || !await buildAgain(ctx, car, rebuild, true)) return await startDue() ?? await rebuildUnder(ctx, train, idx, car.base, { text: TIP_MISSING, cause: "silent" }, rebuild);
        await ctx.git.keepCar(car.id, car.tip, await liveCars(ctx.db, train.cars));
        ctx.log(`  ${car.branch}: ${TIP_MISSING}; built again at ${short(car.tip)}`);
      }
    }
    const p = repin && !noBase ? await advanceRepin(await repinEnvFor(ctx, car.root, rebuild.who), car.tip) : { kind: "none" as const };
    if (p.kind === "wait") { await note(ctx, car, p.note); continue; }
    if (p.kind === "failed") return await startDue() ?? await repinFailed(ctx, train, idx, car, p, rebuild);
    if (p.kind === "done") {
      const at = ctx.now.toISOString();
      await updateCars(ctx.db, ctx.repo, [{ id: car.id, at, set: { tip: p.tip, summary: null }, onlyIf: ACTIVE_BATCH }]);
      await ctx.git.keepCar(car.id, p.tip, await liveCars(ctx.db, train.cars));
      ctx.log(`  ${car.branch}: repinned ${p.plan.targets.map((t) => `${t.upstream} to ${short(t.commit)}`).join(", ")} at ${short(p.tip)}`);
      car = { ...car, tip: p.tip, summary: null, updatedAt: at };
      train = { ...train, cars: train.cars.map((c) => (c.id === car.id ? car : c)) };
    }
    const tries = Number(START_TRY.exec(car.summary ?? "")?.[1] ?? 0);
    const delay = (CAR_PUBLISH_RETRY_MIN[Math.min(Math.max(tries - 1, 0), CAR_PUBLISH_RETRY_MIN.length - 1)] ?? 1) * 60_000;
    if (tries > 0 && ctx.now.getTime() - Date.parse(car.updatedAt) < delay) continue;
    // A car whose tip the cache lost may be rebuilt with the cars above it, so none of those is started with it.
    const alone = !ctx.ci.startAll || !await ctx.git.hasCommit(car.tip).catch(() => true);
    if (alone) {
      const over = await startDue();
      if (over) return over;
    }
    due.push({ idx, car, tries, left: gone.length > 0, noBase });
    if (alone) {
      const over = await startDue();
      if (over) return over;
    }
  }
  return await startDue() ?? train;
}

/**
 * A car startPending starts: its place in the stack, the start tries it counted, and whether a member left the queue. `noBase`: it
 * waits for its repin, and its lost tip cannot be built again because of this: it counts a try and is not started.
 */
type DueCar = { idx: number; car: Car; tries: number; left: boolean; noBase: string | null };

/** Starts `due` together and carries out what came of each (startPending). `over`: the cars were rebuilt, so no other car starts in this pass. */
async function startDueCars(ctx: PassCtx, train: Train, due: readonly DueCar[], rebuild: RebuildOptions): Promise<{ train: Train; over: boolean }> {
  const at = ctx.now.toISOString();
  const triesOf = new Map(due.map((d) => [d.car.id, d.tries]));
  const tryNote = (tries: number, why: string): string => `CI not started (start try ${tries + 1}): ${why}`.slice(0, 400);
  const start = async (cars: readonly Car[]): Promise<Map<number, CarStart>> => {
    if (!cars.length) return new Map();
    const r = await startCars(ctx, cars, {
      started: { summary: null },
      // A missing tip is built again first, and the last try ends the car: both below.
      refused: (car, error) => { const tries = triesOf.get(car.id)!; return error === TIP_MISSING || tries + 1 >= CAR_PUBLISH_TRIES ? null : tryNote(tries, fixedWhy(error)); },
    });
    const now = new Map(r.cars.map((c) => [c.id, c]));
    train = { ...train, cars: train.cars.map((c) => now.get(c.id) ?? c) };
    return r.results;
  };
  const results = await start(due.filter((d) => !d.noBase).map((d) => d.car));
  for (const { idx, car, tries, left, noBase } of due) {
    let r: CarStart = noBase ? { ok: false, error: `${TIP_MISSING}, and ${noBase}` } : results.get(car.id)!;
    if (noBase && tries + 1 < CAR_PUBLISH_TRIES) await note(ctx, car, tryNote(tries, `${TIP_MISSING}, and ${noBase}`));
    // A pause that started during the pass refuses the start: it counts no start try either.
    if (r.ok || r.waits) continue;
    let why = fixedWhy(r.error);
    if (r.error === TIP_MISSING) {
      // Pushing again cannot bring the tip back; building the car again on the same base makes the same commit again, which it
      // starts at, the cars above it left running. Only when a member left the queue, that build gives another commit, or its start
      // still misses the tip, are it and the cars above rebuilt (a moved car waiting for its triage kept in its place with its
      // triage: outside.ts rebuildUnder).
      const missing = await baseMissing(ctx, stackOf(train), idx);
      if (!missing) {
        // A car with a member that left cannot start: it goes to the rebuild, which drops that PR.
        if (!left && await buildAgain(ctx, car, rebuild)) {
          await ctx.git.keepCar(car.id, car.tip, await liveCars(ctx.db, train.cars));
          ctx.log(`  ${car.branch}: ${TIP_MISSING}; built again at ${short(car.tip)}`);
          r = (await start([car])).get(car.id)!;
          if (r.ok || r.waits) continue;
        }
        if (r.error === TIP_MISSING) return { train: await rebuildUnder(ctx, train, idx, car.base, { text: TIP_MISSING, cause: "silent" }, rebuild), over: true };
        why = fixedWhy(r.error);
      } else {
        why = `${TIP_MISSING}, and ${missing}`;
        if (tries + 1 < CAR_PUBLISH_TRIES) await note(ctx, car, tryNote(tries, why));
      }
    }
    // A member that left or lost its grant shows in the queue by the next pass, which rebuilds without it.
    if (tries + 1 >= CAR_PUBLISH_TRIES) {
      const summary = `${PUBLISH_FAILED_NOTE} ${tries + 1} tries: ${why}`.slice(0, 400);
      await updateCars(ctx.db, ctx.repo, [{ id: car.id, at, set: { state: "failed", summary }, onlyIf: ACTIVE_BATCH }]);
      for (const m of car.members) await ctx.emit({ kind: "left-car", item: key(ctx.repo, m.number), car: car.id, reason: summary });
      await ctx.kept?.();
      ctx.log(`  ${car.branch}: ${summary}`);
      return { train: await rebuildUnder(ctx, { ...train, cars: train.cars.filter((c) => c.id !== car.id) }, idx, car.base, { text: `the car below ended: ${summary}`, cause: "below" }, rebuild), over: true };
    }
  }
  return { train, over: false };
}

/**
 * Brings the base of the stack's car `idx` into the git cache for its rebuild: the default branch for the bottom car, the tip of the
 * car below (fetched from the branch it was pushed to) for a car above. Why the base is not there, or null when it is.
 */
async function baseMissing(ctx: PassCtx, stack: readonly Car[], idx: number): Promise<string | null> {
  const car = stack[idx]!;
  try {
    if (await haveBase(ctx, car.base, idx > 0 ? stack[idx - 1]! : null)) return null;
    return `its base ${short(car.base)} could not be fetched`;
  } catch (e) {
    return `its base ${short(car.base)} could not be fetched: ${errorOf(e)}`;
  }
}

/** Whether the clone has `base`, fetched when it lacks it: with the default branch, or with the branch the car `below` was pushed to. */
async function haveBase(ctx: PassCtx, base: string, below: Car | null): Promise<boolean> {
  if (await ctx.git.hasCommit(base)) return true;
  if (below) await ctx.git.haveCar({ id: below.id, commit_sha: below.tip, branch: below.branch, fork: below.fork });
  else await ctx.git.fetchMain(ownerOf(ctx.repo), ghNameOf(ctx.repo), await defaultBranch(ctx));
  return await baseLookup(ctx)(base);
}

/**
 * Builds car `car` again on its base with its members, as the rebuild would (outside.ts rebuildFrom, without a repin): whether that
 * gives its tip again with every member merged, none put off, left unresolved or held. A build that fails gives false. `repinWaits`:
 * the car waits for its repin, so its pin-only conflicts merge with the car's side again, as when it was built.
 */
async function buildAgain(ctx: PassCtx, car: Car, rebuild: RebuildOptions, repinWaits = false): Promise<boolean> {
  try {
    const repo = ctx.repo;
    const who = rebuild.who ?? await pipelineActor(ctx.db, repo, ctx.deps.exec, ctx.deps.bot);
    const rides = new Set(car.members.filter((m) => ridesIn(ctx, car, m)).map((m) => m.number));
    // A car that holds a version that rides took no CI fix (riding.ts buildCarrying).
    const look = lookupsBut(rides, { resolution: resolutionLookup(ctx.db, repo, ctx.git, ctx.reads?.resolutions), fix: rides.size ? async () => null : carFixLookup(ctx.db, repo, ctx.git, ctx.reads?.fixes) });
    const authors = await queueAuthors(ctx.db, [...ctx.queue, ...ctx.riding?.values() ?? []], ctx.reads?.access);
    const built = await (rebuild.build ?? buildCar)(ctx.git, { repo, base: car.base, haveBase: baseLookup(ctx), prs: car.members.map((m) => ({ number: m.number, head: m.head })), who, authors, ...look, log: ctx.log, ...(repinWaits ? { repin: carSideHook(ctx.git) } : {}) });
    return built.tip === car.tip && !built.later.length && !built.unresolved.length && !built.held && built.merged.length === car.members.length;
  } catch (e) {
    ctx.log(`  ${car.branch}: could not be built again on ${short(car.base)}: ${errorOf(e)}`);
    return false;
  }
}

/**
 * A car whose repin failed: it is rebuilt without the members that change the moved pins, which go back to the queue with the
 * reason. From the second failed try that counts against it (repin.ts advanceRepin), the first of them also asks the repo's
 * maintainers (a merge refusal only a person clears, repin-failed), unless a question about those upstreams is open already: then
 * the PRs are dropped with no question, and while it stays open the cars are built without them (repin.ts repinHook), so the rest
 * of the car and the cars above it go on. A yes tries the repin again.
 */
export async function repinFailed(ctx: PassCtx, train: Train, idx: number, car: Car, p: Extract<RepinProgress, { kind: "failed" }>, rebuild: RebuildOptions): Promise<Train> {
  const text = repinFailedText(p.plan, p.why);
  const drop = new Set(p.plan.movers.filter((n) => car.members.some((m) => m.number === n)));
  ctx.log(`  ${car.branch}: ${text}`);
  const after = await rebuildUnder(ctx, train, idx, car.base, { text, cause: "left" }, { ...rebuild, drop });
  const asked = p.failures >= 2 && !await repinAsked(ctx.db, ctx.repo, p.plan) ? car.members.find((m) => drop.has(m.number)) : undefined;
  if (asked) await ctx.emit({ kind: "refused", item: key(ctx.repo, asked.number), head: asked.head, reason: text, canClear: false, repin: true });
  return after;
}

/**
 * Reads every open car's runs. A car on whose PR no check reports waits for the CI report bound, is then rebuilt once, and then
 * counts as failed with no culprit. A required check that never reports on the car is a setup problem of the repo, not a PR's: the
 * car waits with that named and is never ejected or split for it. A car whose read failed waits for the next pass. The cars from one
 * that conflicts with the default branch up (outside.ts conflictAt) are not read: they are rebuilt whatever their CI says, and GitHub
 * may run none on them. Those with no CI at their last read get CONFLICT_NOTE: when a later head ends the conflict instead, they are
 * rebuilt at once on new PRs (below), where the report bound, which ran on meanwhile, would fail them. A read that finds their CI takes
 * the note off (ci.ts).
 *
 * A car no pull request workflow ran on and whose PR GitHub finds to conflict with the default branch (CarCiReading `conflicts`) gets no CI
 * where it is, however long it waits. The bottom car is rebuilt on the default branch's head, which its tip then holds. A car above it
 * waits for the cars below: each car's PR is compared with the default branch, which does not hold those cars yet. GitHub's answer
 * counts beside AutoCraft's own check of the cars (outside.ts acceptOutside): the two differ where the histories have several merge
 * bases (a car's PR branched off a newer default branch than the car's root). Once the conflict is gone, nothing starts the CI of a PR
 * that did not change, so the car is rebuilt at once on a new PR, which is not the one rebuild the report bound allows. The same goes
 * after a report bound with no answer from GitHub.
 *
 * Whatever other checks say, a car whose CI did not run is under the report bound, so it always gets on: its CI starts, it is rebuilt, or
 * it fails. Of those that other checks failed, failure.ts first handles the new failures. `newPr`: the cars no CI will start on where
 * they are (a conflict was seen, or the bound is over): a rebuild gives them a new PR, but one made because the default branch moved, or
 * to end a conflict with it, reuses every PR, since it pushes a new commit to each. `silent`: those of them the bound is over for.
 * `asks`: GitHub had no answer yet, so the next pass asks again. While a merge pause holds every PR (riding.ts rebuildServes) nothing is
 * rebuilt or failed here: a rebuild would end the cars and start none. The pass after the pause does it.
 *
 * The report bound does not count for a car paused for a red car below it (failure.ts pauseAbove), whose note took the place of the one
 * that said why no CI ran: failure.ts resumePaused brings it back, on a new PR since no CI ran on this one.
 */
async function readCars(ctx: PassCtx, train: Train, mainHead: string, rebuild: RebuildOptions): Promise<{ train: Train; readings: Map<number, CarCiReading>; newPr: Set<number>; silent: Set<number>; asks: boolean }> {
  const readings = new Map<number, CarCiReading>();
  const newPr = new Set<number>();
  const silent = new Set<number>();
  let asks = false;
  const conflict = conflictAt(ctx, train);
  const stack = stackOf(train).slice(0, conflict < 0 ? undefined : conflict);
  // Held runs are approved for the PRs a car still lands: one merged by hand is in no queue.
  const read = await readEach(ctx, stack.filter((c) => c.state === "open").map((c) => landingPart(ctx, c)), mainHead);
  for (const car of stack) {
    const r = read.get(car.id);
    if (!r || r instanceof Error || !(r.untested || r.state === "none")) continue;
    if (r.conflicts || car.summary?.startsWith(CONFLICT_NOTE) || isPaused(car)) newPr.add(car.id);
    else if (silentCar(car, ctx.params.ciMs, ctx.now).kind !== "wait") { newPr.add(car.id); silent.add(car.id); }
  }
  // What the cars wait for, stored in one write once every car was looked at.
  const notes: CarUpdate[] = [];
  const startedNow = (car: Car): boolean => !!ctx.reads && !ctx.reads.train.cars.some((c) => c.id === car.id && c.prAt !== null);
  const noted = async (): Promise<void> => { await updateCars(ctx.db, ctx.repo, notes.splice(0)); };
  const wait = (car: Car, summary: string): void => {
    if (car.summary === summary) return;
    notes.push({ id: car.id, at: ctx.now.toISOString(), set: { summary }, onlyIf: ACTIVE_BATCH });
    ctx.log(`  ${car.branch}: ${summary}`);
  };
  // Only over no note or one of the same wait: any other names what the car waits for. A failure at the report bound stands.
  for (const car of conflict > 0 && !ctx.reads?.noCi ? stackOf(train).slice(conflict) : []) {
    const silentYet = car.summary === null ? !car.runIds.length : car.summary.startsWith(SILENT_NOTE) && !car.summary.startsWith(CONFLICT_NOTE);
    if (car.state === "open" && car.pr && silentYet && !car.failedJob?.startsWith(SILENT_NOTE)) wait(car, `${CONFLICT_NOTE}; it waits for the cars below`);
  }
  for (const [idx, car] of stack.entries()) {
    const got = read.get(car.id);
    if (!got) continue;
    if (got instanceof Error) {
      ctx.log(`  ${car.branch}: its CI could not be read: ${errorOf(got)}; waits`);
      continue;
    }
    let r: CarCiReading = got;
    if (r.conflicts === null) asks = true;
    // On a stack built on the head no tip conflicts: GitHub's answer is from before the branch or the PR moved.
    if (r.conflicts && stack[0]!.base !== mainHead) {
      if (stack.slice(0, idx).some((c) => c.tip !== c.base && !allByHand(ctx, c))) { wait(car, `${CONFLICT_NOTE}; it waits for the cars below`); continue; }
      wait(car, `${CONFLICT_NOTE}; it is rebuilt on its head`);
      await noted();
      const text = `GitHub finds that ${car.branch} conflicts with the default branch at ${short(mainHead)} and starts no CI on it; rebuilt on that head`;
      // Not while the head is not the accepted one or moved on since the pass read it: the next pass tries again.
      const stays = !rebuildServes(ctx) || train.main?.sha !== mainHead || await movedOffHead(ctx, mainHead);
      return { train: stays ? train : await rebuildOnHead(ctx, train, mainHead, text, rebuild), readings, newPr, silent, asks };
    }
    if (r.conflicts !== undefined && car.summary?.startsWith(CONFLICT_NOTE)) {
      // GitHub works the answer out again whenever the default branch moves, which is also what ends the conflict: until it has a new
      // one, the note stands, since it is what tells that the car's CI was never started. The note was written when the wait began.
      const again = `${CONFLICT_NOTE}; GitHub works out again whether it does`;
      if (r.conflicts !== false && (car.summary !== again || ctx.now.getTime() < Date.parse(car.updatedAt) + ciReportBoundMs(ctx.params.ciMs))) {
        asks = true;
        wait(car, again);
        continue;
      }
      if (!rebuildServes(ctx)) continue;
      await noted();
      const text = r.conflicts === false ? "its PR no longer conflicts with the default branch; rebuilt to start its CI"
        : "GitHub did not say again whether its PR conflicts with the default branch; rebuilt to start its CI";
      ctx.log(`  ${car.branch}: ${text}`);
      return { train: await rebuildUnder(ctx, train, idx, car.base, { text, cause: "silent" }, { ...rebuild, newPr }), readings, newPr, silent, asks };
    }
    // A failed car goes on to failure handling (a PR that breaks a workflow file also leaves its checks unreported); it cannot land
    // while the check is missing, and failure.ts names this wait when nothing new failed.
    if (r.unreported?.length && !r.untested && r.state !== "failed") {
      wait(car, `${UNREPORTED_NOTE}: ${r.unreported.join(", ")}`);
      continue;
    }
    if (r.state === "none" || (r.untested && r.state !== "failed")) {
      if (isPaused(car)) continue;
      const v = silentCar(car, ctx.params.ciMs, ctx.now, r.untested);
      // Right after its start no check has reported yet, which says nothing.
      if (v.kind === "wait") { if (!startedNow(car) && !heldForTriage(car)) wait(car, v.note); continue; }
      // A failed car whose triage was asked goes on to the failure step, which follows that triage.
      if (!rebuildServes(ctx) && (v.kind === "rebuild" || !heldForTriage(car))) continue;
      // A moved car above it that waits for its triage is rebuilt in its place with its triage kept (outside.ts rebuildUnder).
      if (v.kind === "rebuild") { await noted(); return { train: await rebuildUnder(ctx, train, idx, car.base, { text: v.note, cause: "silent" }, { ...rebuild, newPr, silent: new Set([...silent, car.id]) }), readings, newPr, silent, asks }; }
      const first = { runId: 0, job: v.note, at: ctx.now.toISOString() };
      // Once: the failure step's own notes on the car, and when it wrote them, stand from then on.
      if (!car.failedJob?.startsWith(SILENT_NOTE)) notes.push({ id: car.id, at: first.at, set: { summary: v.note, firstFailedAt: car.firstFailedAt ?? first.at, failedJob: v.note }, onlyIf: ACTIVE_BATCH });
      // Not ended: its CI never ran, so having no failure the default branch lacks does not let it land (greenCars).
      r = { ...r, state: "failed", first, ended: false };
      train = { ...train, cars: train.cars.map((c) => (c.id === car.id ? { ...c, failedJob: v.note, firstFailedAt: c.firstFailedAt ?? first.at } : c)) };
    }
    readings.set(car.id, r);
  }
  await noted();
  return { train, readings, newPr, silent, asks };
}

/** The readings of `cars` by id, each car's error in place of one: in one go where the CI side can (CarCi.readAll). */
async function readEach(ctx: PassCtx, cars: readonly Car[], mainHead: string): Promise<Map<number, CarCiReading | Error>> {
  if (ctx.ci.readAll) return await ctx.ci.readAll(cars, mainHead);
  const out = new Map<number, CarCiReading | Error>();
  for (const c of cars) out.set(c.id, await ctx.ci.read(c, mainHead).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e)))));
  return out;
}

export { UNREPORTED_NOTE } from "./ci.ts";

async function note(ctx: PassCtx, car: Car, summary: string): Promise<void> {
  if (car.summary === summary) return;
  await updateCars(ctx.db, ctx.repo, [{ id: car.id, at: ctx.now.toISOString(), set: { summary }, onlyIf: ACTIVE_BATCH }]);
  ctx.log(`  ${car.branch}: ${summary}`);
}

/**
 * The cars whose run counts green for the landing: green on the tip, or every run ended and the tip's failures are all failures the
 * default branch has at `mainHead` (its accepted failing set), a red-main PR's targets excepted. A car below's failing set never
 * excuses anything: main moves only to a commit that fails nothing main itself does not fail. `red`: the failures of the cars whose
 * runs ended red, by car, and `main`: the default branch's heads they were compared with (null when no car's were).
 */
async function greenCars(ctx: PassCtx, train: Train, readings: ReadonlyMap<number, CarCiReading>, mainHead: string): Promise<{ green: Set<number>; red: Map<number, FailingTest[]>; main: MainView | null }> {
  const green = new Set<number>();
  const red = new Map<number, FailingTest[]>();
  let main: MainView | null = null;
  for (const car of stackOf(train)) {
    const r = readings.get(car.id);
    if (!r) continue;
    if (r.state === "green") { green.add(car.id); continue; }
    // Only once everything on the tip ended: no run, check or status still going, none waiting for approval, every required
    // check reported. judgeTip calls a tip failed at its first failure, while the rest may still fail something new.
    if (r.state !== "failed" || !r.ended) continue;
    main ??= await MainView.load(ctx.db, ctx.repo);
    const failing = await ctx.ci.failing(car);
    if (failing === "unread") continue;
    red.set(car.id, failing);
    const mainFailing = mainFailingIn(main, mainHead, ctx.now.getTime());
    if (mainFailing !== "unread" && !newAgainst(failing, mainFailing, targetsOf(ctx, car)).length) green.add(car.id);
  }
  return { green, red, main };
}

/**
 * Rebuilds the stack on the default branch's head when red car `car`, which fails nothing its base does not (failure.ts `nothingNew`)
 * and does not count green, has a failure the branch no longer has: a head newer than the stack's base ended its CI without it
 * (no-new.ts repairedAt), so its repair landed after the car was built. Such a car neither lands nor has a failure of its own to
 * handle. The rebuild goes on the newest head, also while that one's CI runs. A rebuilt car waits for a head newer than its own base,
 * so a branch that moves at every pass gives no rebuild per move. While a merge pause holds every PR (riding.ts rebuildServes) a rebuild
 * would only end the cars. Returns the train after.
 */
async function rebuildOnRepairedHead(ctx: PassCtx, train: Train, car: Car, counted: Awaited<ReturnType<typeof greenCars>>, mainHead: string, rebuild: RebuildOptions): Promise<Train> {
  const failing = counted.red.get(car.id);
  const bottom = stackOf(train)[0];
  if (!failing || !counted.main || counted.green.has(car.id) || !bottom || bottom.base === mainHead || !rebuildServes(ctx)) return train;
  const at = await repairedAt(ctx.db, ctx.repo, counted.main, { sha: mainHead, base: bottom.base }, failing, ctx.now.getTime());
  if (!at) return train;
  return await rebuildOnHead(ctx, train, mainHead, `${car.branch} fails only what the default branch failed when it was built, and ${short(at)} there no longer does; rebuilt on ${short(mainHead)}`, rebuild, at);
}

/** The readings that still describe their car after the failure step: same car, same tip, no rerun asked since the read. */
function stillRead(before: Train, after: Train, readings: ReadonlyMap<number, CarCiReading>): Map<number, CarCiReading> {
  const was = new Map(before.cars.map((c) => [c.id, c]));
  const out = new Map<number, CarCiReading>();
  for (const c of after.cars) {
    const r = readings.get(c.id), b = was.get(c.id);
    if (r && b && b.tip === c.tip && b.ciReruns === c.ciReruns && b.ciRerunAt === c.ciRerunAt && c.state === "open") out.set(c.id, r);
  }
  return out;
}

/**
 * PR heads the car builder could not read even after repairing the clone (build.ts LaterPr `unreadable`), as the repo's train marks
 * keep them (TrainMarks `unreadable`, stored: the repo's next pass may run in another merge job): `fails` in a row at `head`. The
 * first is read again on the next pass; from the second the PR stays out of cars until `until` (registry "Unreadable PR head"),
 * with a named wait on its row; past the last period (`until` null) only what the read depends on ends it: a new head, or a release
 * (marks another code version noted are forgotten). A car that takes the PR or the PR leaving the queue ends it too. Each change is
 * stored at once (saveMarks).
 */
async function noteUnreadable(ctx: PassCtx, later: readonly LaterPr[], merged: readonly number[]): Promise<void> {
  const marks = ctx.marks;
  if (!marks) return;
  let changed = false;
  for (const n of merged) if (marks.unreadable[n] !== undefined) { delete marks.unreadable[n]; changed = true; }
  for (const l of later) {
    if (!l.unreadable) continue;
    const had = marks.unreadable[l.number];
    const fails = had?.head === l.head ? had.fails + 1 : 1;
    const min = fails < 2 ? 0 : HEAD_UNREADABLE_RETRY_MIN[fails - 2];
    marks.unreadable[l.number] = { head: l.head, why: l.why, fails, until: min === undefined ? null : new Date(ctx.now.getTime() + min * 60_000).toISOString(), at: ctx.now.toISOString() };
    changed = true;
  }
  if (changed) await saveMarks(ctx);
}

/** Drops the marks of PRs that left the queue, and the unreadable heads of PRs with a new head; stores them when any changed. */
async function forgetUnreadable(ctx: PassCtx): Promise<void> {
  const marks = ctx.marks;
  if (!marks) return;
  const heads = new Map(ctx.queue.map((w) => [String(w.item.number), w.head]));
  const gone = Object.entries(marks.unreadable).filter(([n, u]) => heads.get(n) !== u.head).map(([n]) => n);
  const left = Object.keys(marks.single).filter((n) => !heads.has(n));
  for (const n of gone) delete marks.unreadable[n];
  for (const n of left) delete marks.single[n];
  if (gone.length || left.length) await saveMarks(ctx);
}

/** Whether the PR stays out of cars now: its head failed to read twice or more in a row, and its wait has not ended. */
function setAside(ctx: PassCtx, w: Waiting, now: Date): boolean {
  const u = ctx.marks?.unreadable[w.item.number];
  return !!u && u.head === w.head && u.fails >= 2 && (u.until === null || Date.parse(u.until) > now.getTime());
}

/** The PR's own queue wait while its head failed to read twice or more in a row at this head. */
function unreadableWait(ctx: PassCtx, w: Waiting): QueueWait | null {
  const u = ctx.marks?.unreadable[w.item.number];
  return u && u.head === w.head && u.fails >= 2 ? { kind: "unreadable", why: u.why, ...(u.until === null ? {} : { until: u.until }) } : null;
}

/**
 * Car-of-one tries per PR head and default branch head (TrainMarks `single`, stored, forgotten at a release): the check reads
 * GitHub, so one try per pair.
 */
async function singleDue(ctx: PassCtx, first: Waiting | undefined, mainHead: string): Promise<boolean> {
  if (!first || first.resolution || !ctx.marks) return false;
  const had = ctx.marks.single[first.item.number];
  if (had?.head === first.head && had.main === mainHead) return false;
  ctx.marks.single[first.item.number] = { head: first.head, main: mainHead, at: ctx.now.toISOString() };
  await saveMarks(ctx);
  return true;
}

/** Stores the pass's train marks. */
async function saveMarks(ctx: PassCtx): Promise<void> {
  if (ctx.marks) await saveTrainMarks(ctx.db, ctx.repo, ctx.marks, ctx.now.toISOString());
}

/**
 * Builds the closed layers on the top of the stack (or the default branch) and starts their CI, one car per layer, as one layered
 * batch. A red-main PR's layer is built apart, so a conflict of its own never moves it into the last car. PRs that need a
 * resolution ask for one (`asks`); PRs the builder put off stay queued. `retry`: nothing was built because git failed; the next pass
 * tries again. `empty`: the build left out every PR of the layers.
 */
async function buildAndStart(ctx: PassCtx, train: Train, layers: Waiting[][], main: string, asks: ResolutionAsks, author?: { name: string; email: string }): Promise<{ train: Train; retry: boolean; repin?: true; empty?: true }> {
  const repo = ctx.repo;
  const stack = stackOf(train);
  const top = stack.length ? stack[stack.length - 1]! : null;
  const base = top ? top.tip : main;
  // No car is built on a tip its repin is about to replace.
  if (top && top.state === "checking" && !top.pr && (await repinnedTips(ctx, [top.tip])).has(top.tip)) {
    const r = await loadCarRepin(ctx.db, repo, top.tip);
    if (r && r.from === top.tip && r.state !== "done") return { train, retry: false, repin: true };
  }
  try {
    if (!await haveBase(ctx, base, top)) throw new Error("GitHub does not have it any more");
  } catch (e) {
    ctx.log(`merge ${repo}: the car's base ${short(base)} could not be fetched: ${errorOf(e)}; waits`);
    return { train, retry: true };
  }
  const red = layers[0]?.length === 1 && layers[0][0]!.redMain !== null ? layers[0] : null;
  const groups = red ? [[red], layers.slice(1)] : [layers];
  const built: BurstCar[] = [];
  try {
    const who = author ?? await pipelineActor(ctx.db, repo, ctx.deps.exec, ctx.deps.bot);
    const resolution = resolutionLookup(ctx.db, repo, ctx.git, ctx.reads?.resolutions);
    const repin = repinHook(await repinEnvFor(ctx, top ? top.root : base, { name: who.name, email: who.email }));
    const fix = carFixLookup(ctx.db, repo, ctx.git, ctx.reads?.fixes);
    const authors = await queueAuthors(ctx.db, ctx.queue, ctx.reads?.access);
    let cur = base;
    for (const g of groups) {
      if (!g.length) continue;
      const b = await buildBurst(ctx.git, { repo, base: cur, haveBase: baseLookup(ctx), layers: g.map((l) => l.map((w) => ({ number: w.item.number, head: w.head }))), who: { name: who.name, email: who.email }, authors, resolution, fix, repin, log: ctx.log });
      const { asks: ask, waits } = await asks.of({ merged: b.cars.flatMap((c) => c.merged), unresolved: b.unresolved });
      for (const e of ask) await ctx.emit(e);
      for (const l of [...b.later, ...waits]) ctx.log(`  ${repo}#${l.number}: waits for the next car: ${l.why}`);
      await noteUnreadable(ctx, b.later, b.cars.flatMap((c) => c.merged.map((m) => m.number)));
      built.push(...b.cars);
      if (b.cars.length) cur = b.cars[b.cars.length - 1]!.tip;
      if (b.cars.some((c) => c.held)) break;
    }
  } catch (e) {
    ctx.log(`merge ${repo}: the car could not be built: ${errorOf(e)}; waits`);
    return { train, retry: true };
  }
  if (!built.length) return { train, retry: false, empty: true };
  const of = stack.length + built.length;
  if (ctx.dryRun) {
    for (const [i, c] of built.entries()) {
      const on = i === 0 ? (top ? `car ${top.id} at ${short(base)}` : short(base)) : `car ${stack.length + i} of this build`;
      for (const m of c.merged) await ctx.emit({ kind: "dry-run", item: key(repo, m.number), head: m.head, would: `would build car ${stack.length + i + 1} of ${of}: ${c.merged.map((x) => `#${x.number}`).join(" ")} on ${on}` });
    }
    return { train, retry: false };
  }
  const at = ctx.now.toISOString();
  const news: NewCar[] = built.map((c) => ({
    repo, base: c.base, tip: c.tip, below: top?.id ?? null, root: top ? top.root : base, state: "checking", ...(c.held ? { summary: c.held } : {}),
    members: c.merged.map((m) => ({ number: m.number, head: m.head, resolved: m.resolved })), carFixes: fixesOf(c.merged), alone: aloneOf(ctx.queue, c.merged),
  }));
  for (const c of news) if (c.alone) ctx.log(`  ${repo}#${c.members[0]!.number}: rides alone: ${c.alone}`);
  // The spare integration PRs ended cars left go to the new cars before any new PR is opened.
  reusePrs(prSlots(await endedCarPrs(ctx, train), [], train.cars), news);
  const opened = await openBurst(ctx.db, news, at, `train:${repo}:${at}`);
  for (const [i, car] of opened.entries()) {
    for (const m of car.members) {
      await ctx.emit({ kind: "joined-car", item: key(repo, m.number), head: m.head, car: car.id, place: { in: "car", car: car.id, index: stack.length + i + 1, of, minutesLeft: null } });
    }
  }
  await ctx.kept?.();
  const live = await liveCars(ctx.db, [...stack, ...opened]);
  for (const c of opened) await ctx.git.keepCar(c.id, c.tip, live);
  // One held for its repin is started by startPending once the repin commit is written. The cars are stored by now, so one that GitHub's
  // rate limit or a merge pause holds back is started there too, with no try counted.
  const held = (car: Car): boolean => car.summary !== null && built.some((c) => c.tip === car.tip && c.held);
  // A tip missing from the cache counts no try: the next pass builds the car again at once.
  const started = new Map((await startCars(ctx, opened.filter((c) => !held(c)), {
    refused: (_, error) => (error === TIP_MISSING ? `CI not started: ${TIP_MISSING}` : `CI not started (start try 1): ${fixedWhy(error)}`).slice(0, 400),
  })).cars.map((c) => [c.id, c]));
  const cars = opened.map((c) => started.get(c.id) ?? c);
  ctx.log(`merge ${repo}: closed ${cars.length} car${cars.length === 1 ? "" : "s"} of ${cars.reduce((n, c) => n + c.members.length, 0)} PRs on ${short(base)}`);
  return { train: { ...train, cars: [...train.cars, ...cars] }, retry: false, ...(built.some((c) => c.held) ? { repin: true as const } : {}) };
}

/** Each car that moved in the pass: formed, its CI started (its PR opened or its failed jobs rerun), landed or dissolved. */
function carChanges(repo: string, before: Train, { train: after, cars: rows }: { train: Train; cars: ReadonlyMap<number, Car> }): TrainPassResult["cars"] {
  const out: TrainPassResult["cars"] = [];
  const was = new Map(before.cars.map((c) => [c.id, c]));
  for (const c of after.cars) {
    const prev = was.get(c.id);
    if (!prev) out.push({ repo, car: c.id, change: "formed" });
    if ((!prev || prev.state === "checking") && c.state === "open") out.push({ repo, car: c.id, change: "ci-started" });
    else if (prev && c.ciReruns > prev.ciReruns) out.push({ repo, car: c.id, change: "ci-started" });
  }
  const now = new Set(after.cars.map((c) => c.id));
  const ended = [...was.keys()].filter((id) => !now.has(id));
  for (const id of ended) {
    const change: CarChange = rows.get(id)?.state === "merged" ? "landed" : "dissolved";
    out.push({ repo, car: id, change });
  }
  return out;
}

// ---- what the core already heard ------------------------------------------------

/** The last place told per PR in this process (`<repo>#<n>` → head and place), so a pass repeats none. */
const placeTold = new Map<string, string>();
const placeKey = (repo: string, number: number, head: string, place: CarPlace): [string, string] => [`${repo}#${number}`, `${head} ${JSON.stringify(place)}`];
/** Whether the place differs from the last one told for the PR, without marking it told. */
function placeIsNew(repo: string, number: number, head: string, place: CarPlace): boolean {
  const [k, v] = placeKey(repo, number, head, place);
  return placeTold.get(k) !== v;
}
function placeNew(repo: string, number: number, head: string, place: CarPlace): boolean {
  const [k, v] = placeKey(repo, number, head, place);
  if (placeTold.get(k) === v) return false;
  placeTold.set(k, v);
  return true;
}

/**
 * Per repo, the PR whose place a pass cut short by the job's time did not tell first: the next pass starts telling there, so a
 * queue whose top places change every pass cannot keep its tail untold.
 */
const placeFrom = new Map<string, number>();

/** The last `dry-run` line told per PR in this process, so a dry pass that repeats the last one adds nothing to the item's history. */
const dryTold = new Map<string, string>();
function dryLineNew(repo: string, e: Extract<MergeEvent, { kind: "dry-run" }>): boolean {
  const k = `${repo}#${e.item.number}`, v = `${e.head} ${e.would}`;
  if (dryTold.get(k) === v) return false;
  dryTold.set(k, v);
  return true;
}

/** Forgets what this process told the core (tests and the simulator run several worlds in one process). */
export function forgetTold(): void {
  placeTold.clear();
  placeFrom.clear();
  dryTold.clear();
}

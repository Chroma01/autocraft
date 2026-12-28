// A repo whose rules require branches up to date with the default branch before they merge (`strictOf`, CarCi.upToDate) lands a car
// only by fast-forward to a tip whose CI ran on the default branch's head, so a head the train did not put there leaves every car on
// the old head, where none can land. Once the branch settles (`outsideSettle`), `handleOutside` cancels the cars' runs and rebuilds
// the whole train on the new head as one layered batch, started at once, on the cars' own integration PRs (see below). Each pass
// also rebuilds a train whose bottom car is not built on the default branch's head (`stranded`).
//
// The rebuild cap (`outsideCap`): after OUTSIDE_REBUILDS_MAX rebuilds for outside moves within OUTSIDE_REBUILD_WINDOW_MS, a rebuild
// for a new outside push also waits until the default branch has stayed at that head for the repo's CI time, at least
// OUTSIDE_QUIET_MIN_MS, so a rebuilt car's CI can end before the branch moves again. The wait is the settle's longer form: it counts
// from when the head was first seen (the settle series, merge_repo_state.outside_at), so it lifts once the head is quiet that long,
// and the cars stay as they are meanwhile: their CI runs on, nothing lands or starts. The times of the recent outside rebuilds are
// stored per repo (merge_repo_state.outside_state). A stranded train is rebuilt with no cap: that rebuild is a retry of one already
// decided.
//
// Every other repo lands a green car on a moved default branch with a pushed merge commit (land.ts), so an outside push costs no run:
// `acceptOutside` records the new head and leaves the cars as they are while every car still merges cleanly onto it
// (`conflictFrom`). A car that does not can only be resolved on a base that holds the new head, and its tip holds every car below it:
// - The bottom car conflicts, or no car below the conflict has anything to land: the train is rebuilt on the new head, with no settle
//   and no cap.
// - A car above does: the cars below it keep their CI and land. The conflicting car and those above it stay as they are (`conflictAt`):
//   their CI is not read or started, so none of them lands or is handled as red, and no car is stacked on them. Each landing below
//   moves the head and so checks the cars left again; once the conflicting car is the bottom one it is rebuilt as above. Their runs
//   go on meanwhile, though a rebuild will replace them: a cancelled run cannot start again at the same tip, which the car needs
//   when a later head no longer conflicts with it. A rebuild of the bottom car goes on the accepted head at once (`rebuildFrom`), unless
//   it carries a triage's fix. The wait ends in a rebuild too once the car below that would land next is held up by a merge pause, a
//   failure older than the Red car hold or a check that never reports (`endHeldWait`). A PR that leaves the conflicting car may be the one that conflicts: that car is rebuilt without it
//   (pass.ts leftQueue).
// Cars built later on the older root can conflict with the accepted head too, so a stack not built on that head is checked the same
// way whenever its top tip or the head differs from the last check (`mergeUnchecked`): GitHub starts no pull request CI on a PR that
// conflicts, so such a car's CI never runs.
//
// A rebuild of any cause (`rebuildFrom`: an outside move, a member that left, the ejections of a red car, a move of a red car to the
// top) runs its cars on integration PRs already open (`prSlots`, `reusePrs`), so a PR, once opened, stays open until a car on it
// lands or it is spare while nothing waits: the PRs of the old cars it replaces (red and moved cars' too, and the PR a car that waits
// to start took, known from the ended car it took it from) and the spare PRs ended cars left (none closed, merged or being closed:
// merge_batches.pr_retired). A rebuilt car built at an old car's very tip takes that car's PR first, with nothing pushed and its CI
// going on; the other cars take the rest bottom first, oldest PR first. Only cars past those PRs open new ones. Everything read of a red car after it ends goes by its stored tip (the cache keeps it, `liveCars`; GitHub keeps a
// commit's checks and run logs after its branch moves on). A rebuilt car is a new merge_batches row on that branch. Its start
// (ci.ts) finds the open PR of the branch on the pipeline's fork, rewrites its title and body first (a text it cannot rewrite fails
// the start, so the publish retry tries again and the PR never lists PRs it does not run), then force-pushes the new tip, so the PR
// runs it. The ended rows hand the branch over (handOverCarBranch) once a car started on that PR and fork; until then the sweep
// leaves the branch alone while an active car uses it on that fork. A packing rebuild builds at least as many cars as it has PRs to
// reuse, as far as its PRs and the free runs allow. A PR no rebuilt car takes is spare: its runs are cancelled, the next car to
// start (pass.ts buildAndStart, failure.ts startLayers, a rebuild) takes it, and the sweep closes it only while no queued PR waits
// for a car (sweep.ts SPARE_PR_KEEP_MS). A rebuild for a car whose CI did not start on its PR (`newPr`) closes that PR and opens a new
// one: the PR itself may be why nothing ran. One made because the default branch moved, or to end a conflict with it,
// reuses every PR: it pushes a new commit to each, which starts the CI.
//
// `rebuildUnder` is the rebuild for a car below a moved car waiting for its triage, which it rebuilds with its triage kept.
import { ACTIVE_BATCH, type RebuildReason } from "../../data/merge/types.ts";
import { handOverCarBranch, loadCars, loadOutsideState, retireCarPrs, replaceCars, saveMainMark, saveTrainMarks, updateCars } from "../../data/merge/index.ts";
import { loadTask } from "../../data/task/index.ts";
import { compareQueueRank } from "../rank.ts";
import { mergePausedRows } from "../../data/item/index.ts";
import { pipelineActor } from "../../github/pipeline-account.ts";
import { ghNameOf, ownerOf } from "../../owners.ts";
import { OUTSIDE_HISTORY_MAX, OUTSIDE_HISTORY_MS, OUTSIDE_HOLD_CI_FACTOR, OUTSIDE_HOLD_MAX_MS, OUTSIDE_HOLD_MIN_GAPS, OUTSIDE_QUIET_GAPS, OUTSIDE_QUIET_MIN_MS, OUTSIDE_REBUILD_WINDOW_MS, OUTSIDE_REBUILDS_MAX, OUTSIDE_SETTLE_MAX_MS, OUTSIDE_SETTLE_MS, RED_HOLD_MIN_MS } from "../../stages/registry.ts";
import { queueAuthors } from "./authors.ts";
import { buildCar, fixesOf, REPIN_BELOW } from "./build.ts";
import { isRateLimited } from "../../github/unsent.ts";
import { CAR_FIX_NOTE, NOT_GRANTED, UNREPORTED_NOTE } from "./ci.ts";
import { orderLayers } from "./order.ts";
import { allByHand, landingTree, mergedByHand, movedOffHead } from "./by-hand.ts";
import { baseLookup, rebuildStart } from "./commits.ts";
import { repinEnvFor, repinHook } from "./repin.ts";
import { defaultBranch, endedCarPrs, resolvingNow } from "./reads.ts";
import { buildCarrying, carries, PUSHED_SINCE, rebuildServes, replaceWithRides, ridesIn, whyLeft } from "./riding.ts";
import { aloneOf } from "./risk.ts";
import { carFixLookup, resolutionAsks, resolutionLookup } from "./resolve.ts";
import type { Task } from "../../task/contract.ts";
import type { EndedCarPr, MainAccepted, OutsidePush, OutsideSeen, OutsideState } from "../../data/merge/index.ts";
import type { Car, CarCiReading, CarMember, CarStart, MainMark, NewCar, PassCtx, StartAllOptions, Train, Waiting } from "./types.ts";

const short = (sha: string): string => sha.slice(0, 7);

/** The cars the train built, bottom first. Cars from before the train (no burst) are left to the pass, which supersedes them. */
export const stackOf = (train: Train): Car[] => train.cars.filter((c) => c.burstId !== null);

/**
 * Whether `mainHead` is an outside push: not the head the train accepted, and not the tip of one of its own cars (a landing whose
 * mark was not written yet; land.ts `landedAlready` records it). On first sight of the repo the head is recorded as accepted and is
 * no outside push.
 */
export async function isOutsidePush(ctx: PassCtx, train: Train, mainHead: string): Promise<boolean> {
  if (!train.main) {
    if (!ctx.dryRun) await saveMainMark(ctx.db, ctx.repo, { sha: mainHead, by: "outside", at: ctx.now.toISOString() });
    return false;
  }
  if (mainHead === train.main.sha) return false;
  return !stackOf(train).some((c) => c.tip === mainHead);
}

/**
 * Whether the train rebuilds on the outside push `head` now (`until` null), or waits for the default branch to settle (`until`: the
 * time it rebuilds at the latest), from the series stored so far (`seen`, merge_repo_state): a burst of pushes outside the queue,
 * such as PRs merged on GitHub in a row, is rebuilt on once, on its last head, instead of once per push. The train rebuilds once the
 * head has not moved for OUTSIDE_SETTLE_MS, or OUTSIDE_SETTLE_MAX_MS after the first push of the series. `seen` is the series to
 * store: the pass keeps it until the rebuild recorded the head or the branch is back at the accepted head, so a rebuild that could
 * not run is tried again with no new wait, and the series' bound holds across failed rebuilds and new heads.
 *
 * While the default branch moves faster than its CI (`ciMs`, C): the median gap between its recent outside pushes (`history`, see
 * withOutsidePush) is shorter than C. Then the quiet time is OUTSIDE_QUIET_GAPS times that gap, clamped to [OUTSIDE_SETTLE_MS, C],
 * and the bound OUTSIDE_HOLD_CI_FACTOR times C, clamped to [OUTSIDE_SETTLE_MAX_MS, OUTSIDE_HOLD_MAX_MS]. Otherwise, or with no
 * history, the settle times above. `fast` is that median gap while the hold is adaptive, else null. `ciMs` 0 (not known) never adapts.
 */
export function outsideSettle(seen: OutsideSeen | null, head: string, now: Date, ciMs = 0, history: readonly OutsidePush[] = []): { until: string | null; seen: OutsideSeen; fast: number | null } {
  const t = now.getTime();
  // A new head starts its quiet time; the series keeps its first push until the pass ends it.
  const cur: OutsideSeen = seen && seen.head === head ? seen : { head, at: now.toISOString(), first: seen?.first ?? now.toISOString() };
  const gap = medianGapOf(history, now);
  const fast = gap !== null && gap < ciMs ? gap : null;
  const quiet = fast === null ? OUTSIDE_SETTLE_MS : Math.max(OUTSIDE_SETTLE_MS, Math.min(OUTSIDE_QUIET_GAPS * fast, ciMs));
  const bound = fast === null ? OUTSIDE_SETTLE_MAX_MS : Math.max(OUTSIDE_SETTLE_MAX_MS, Math.min(OUTSIDE_HOLD_CI_FACTOR * ciMs, OUTSIDE_HOLD_MAX_MS));
  const until = Math.min(Date.parse(cur.at) + quiet, Date.parse(cur.first) + bound);
  // Once a pass could try the rebuild on this head, a failed attempt is tried again with no new wait; a new head waits its own
  // quiet time, within the series' bound.
  if (cur.ready) return { until: null, seen: cur, fast };
  if (t >= until) return { until: null, seen: { ...cur, ready: true }, fast };
  return { until: new Date(until).toISOString(), seen: cur, fast };
}

/**
 * The median gap in ms between successive outside pushes first seen within OUTSIDE_HISTORY_MS before `now`, or null with fewer than
 * OUTSIDE_HOLD_MIN_GAPS gaps. Pure.
 */
export function medianGapOf(history: readonly OutsidePush[], now: Date): number | null {
  const from = now.getTime() - OUTSIDE_HISTORY_MS;
  const at = history.map((p) => Date.parse(p.at)).filter((t) => t >= from).sort((a, b) => a - b);
  const gaps = at.slice(1).map((t, i) => t - at[i]!).sort((a, b) => a - b);
  if (gaps.length < OUTSIDE_HOLD_MIN_GAPS) return null;
  const mid = gaps.length >> 1;
  return gaps.length % 2 ? gaps[mid]! : (gaps[mid - 1]! + gaps[mid]!) / 2;
}

/**
 * The outside pushes with `head` first seen at `now` added: the same list (by reference) when `head` is in it already, else the
 * list without the pushes older than OUTSIDE_HISTORY_MS, with `head` last and at most OUTSIDE_HISTORY_MAX kept. Kept across series
 * and accepted heads (saveMainMark does not clear it), so a new series after a rebuild still knows how fast the branch moves.
 */
export function withOutsidePush(history: readonly OutsidePush[], head: string, now: Date): readonly OutsidePush[] {
  if (history.some((p) => p.head === head)) return history;
  const from = now.getTime() - OUTSIDE_HISTORY_MS;
  return [...history.filter((p) => Date.parse(p.at) >= from), { head, at: now.toISOString() }].slice(-OUTSIDE_HISTORY_MAX);
}

/**
 * Whether the train's cars stand on a head that is not the default branch's: the bottom car is not built on `mainHead`, and
 * `mainHead` is no car tip (a landing not recorded yet). The pass handles it as an outside push, whatever the mark says: a pass that
 * stopped between the mark and the rebuild, or a mark written by first sight, leaves such a train.
 */
export function stranded(train: Train, mainHead: string): boolean {
  const stack = stackOf(train);
  return stack.length > 0 && stack[0]!.base !== mainHead && !stack.some((c) => c.tip === mainHead);
}

/**
 * When a rebuild for the outside push `head` may run under the rebuild cap (null: now), from the repo's recent outside rebuilds
 * (`state`) and when the head was first seen (`since`). Pure.
 */
export function outsideCap(state: OutsideState, since: string, ciMs: number, now: Date): string | null {
  const recent = state.rebuilds.filter((t) => now.getTime() - Date.parse(t) < OUTSIDE_REBUILD_WINDOW_MS);
  if (recent.length < OUTSIDE_REBUILDS_MAX) return null;
  const until = Date.parse(since) + Math.max(Number.isFinite(ciMs) ? ciMs : 0, OUTSIDE_QUIET_MIN_MS);
  return now.getTime() < until ? new Date(until).toISOString() : null;
}

/**
 * Invalidates and rebuilds the train on `mainHead`. The write that puts the rebuilt cars in place of the old ones also records the head
 * as accepted (by `outside`), the rebuild's time for the cap and, when given, the outside pushes seen (`history`): a stop or failure
 * before it leaves the old mark, so the next pass sees the outside push again. Returns the train after (unchanged when the head could
 * not be fetched).
 */
export async function handleOutside(ctx: PassCtx, train: Train, mainHead: string, o: RebuildOptions = {}, history?: readonly OutsidePush[]): Promise<Train> {
  const reason = `the default branch moved to ${short(mainHead)} outside the merge queue; rebuilt on it`;
  ctx.log(`merge ${ctx.repo}: ${reason}`);
  if (ctx.dryRun) {
    for (const c of stackOf(train)) {
      for (const m of c.members) await ctx.emit({ kind: "dry-run", item: { repo: ctx.repo, number: m.number }, head: m.head, would: `leave car ${c.id} and be rebuilt on ${short(mainHead)}` });
    }
    return train;
  }
  const at = ctx.now.toISOString();
  const mark: MainMark = { sha: mainHead, by: "outside", at };
  const accepted: MainAccepted = { mark, ...(history ? { history } : {}) };
  if (stackOf(train).length) {
    // The new head must be in the cache before cars are built on it.
    try {
      if (!o.build) await ctx.git.fetchMain(ownerOf(ctx.repo), ghNameOf(ctx.repo), await defaultBranch(ctx));
    } catch (e) {
      ctx.log(`merge ${ctx.repo}: the default branch could not be fetched: ${String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 160)}; the next pass rebuilds`);
      return train;
    }
    const { rebuilds } = ctx.reads?.outside ?? await loadOutsideState(ctx.db, ctx.repo);
    accepted.outside = { rebuilds: [...rebuilds.filter((t) => ctx.now.getTime() - Date.parse(t) < OUTSIDE_REBUILD_WINDOW_MS), at] };
    train = await rebuildFrom(ctx, { ...train, main: mark }, 0, mainHead, { text: reason, cause: "outside" }, { ...o, accepted });
  } else {
    await replaceCars(ctx.db, ctx.repo, [], [], at, "", accepted);
  }
  return { ...train, main: mark };
}

/** Whether the repo requires branches up to date with the default branch before they merge (PassCtx.upToDate). */
export const strictOf = (ctx: Pick<PassCtx, "upToDate">): boolean => ctx.upToDate !== false;

/**
 * In a repo that does not require up-to-date branches, the index of the lowest car of the stack that no longer lands on `mainHead`
 * with a merge, or -1 when every car does: the bottom car's base is not on the default branch any more (a force-push), or a car's
 * tip does not merge cleanly onto `mainHead` (by-hand.ts landingTree, with the members merged by hand up to it). A car still being built (tip at its base) holds nothing to merge. Throws when git
 * cannot tell (a commit missing from the cache): the caller tries again next pass.
 */
export async function conflictFrom(ctx: PassCtx, train: Train, mainHead: string): Promise<number> {
  const stack = stackOf(train);
  if (!stack.length) return -1;
  if (stack[0]!.base !== mainHead) {
    const base = stack[0]!.base;
    const holds = () => ctx.git.git(["merge-base", "--is-ancestor", base, mainHead]);
    let anc = await holds();
    // A base the default branch lost did not come with its fetch.
    if (anc.code > 1 && !await ctx.git.hasCommit(base) && await baseLookup(ctx)(base)) anc = await holds();
    if (anc.code === 1) return 0;
    if (anc.code !== 0) throw new Error(`the ancestry of ${short(base)} could not be read: ${anc.stderr.replace(/\s+/g, " ").trim().slice(0, 160)}`);
  }
  for (const [i, c] of stack.entries()) {
    if (c.tip === c.base) continue;
    if (!(await ctx.git.haveCar({ id: c.id, commit_sha: c.tip, branch: c.branch, fork: c.fork }))) throw new Error(`${c.branch}: its tip ${short(c.tip)} is not in the cache and could not be fetched`);
    const byHand = stack.slice(0, i + 1).flatMap((x) => x.members.filter((m) => mergedByHand(ctx, m)));
    if ((await landingTree(ctx.git, mainHead, c.tip, byHand)) === null) return i;
  }
  return -1;
}

/**
 * The index of the lowest car of the stack that the last check found to conflict with the default branch (TrainMarks `merges`), or -1:
 * it and the cars above it wait for the cars below to land (header). Known by its tip, so it stays found when it is rebuilt to the
 * same commit, and after a landing below it until the cars are checked against the new head.
 */
export function conflictAt(ctx: Pick<PassCtx, "marks" | "upToDate">, train: Train): number {
  const tip = ctx.marks?.merges?.conflict;
  const stack = stackOf(train);
  // A stack built on the accepted head holds it, so none of its cars conflicts.
  if (!tip || strictOf(ctx) || stack[0]?.base === train.main?.sha) return -1;
  return stack.findIndex((c) => c.tip === tip);
}

/** How long a red car keeps new cars off it, from its first failed job: whatever it waits for, cars stack on it again after that. */
export const redHoldMs = (ciMs: number): number => Math.max(RED_HOLD_MIN_MS, 2 * ciMs);

/** The lowest car below index `at` of the stack with something to land: a commit of its own, and not only PRs merged by hand. */
const landsBelow = (ctx: Pick<PassCtx, "byHand">, stack: readonly Car[], at: number): Car | undefined =>
  stack.slice(0, Math.max(at, 0)).find((c) => c.tip !== c.base && !allByHand(ctx, c));

/**
 * Whether the stack's merge onto the accepted head `mainHead` is still to be checked (acceptOutside): the stack is not built on that
 * head, and the last check (TrainMarks `merges`) had another head or another top tip, or found a conflict and no car below it has
 * anything left to land. The top tip holds every car below it, so it stands for the whole stack.
 */
export function mergeUnchecked(ctx: Pick<PassCtx, "marks" | "byHand">, train: Train, mainHead: string): boolean {
  const stack = stackOf(train);
  if (!stack.length || train.main?.sha !== mainHead || stack[0]!.base === mainHead) return false;
  const last = ctx.marks?.merges;
  if (last?.head !== mainHead || last.tip !== stack[stack.length - 1]!.tip) return true;
  return last.conflict !== undefined && !landsBelow(ctx, stack, stack.findIndex((c) => c.tip === last.conflict));
}

/**
 * Why car `c`, which did not land in this pass, is held up by something its own CI does not end, so no car above it waits for its
 * landing; null when it is not. `r`: its reading, absent when its CI has not started or could not be read, or a required check never
 * reports (the pass before noted that on the car); `green`: its run counts green. A car whose CI did not run (`untested`) is not held up
 * by a check that did not report: the CI report bound rebuilds or fails it (pass.ts readCars). A pause does not count while the car's CI runs, which
 * often outlasts it, nor while it holds every PR of the repo (riding.ts rebuildServes): a rebuild would start nothing and end the cars.
 */
function heldUp(ctx: PassCtx, c: Car, r: CarCiReading | undefined, green: boolean): string | null {
  if (r ? r.unreported?.length && !r.untested : c.summary?.startsWith(UNREPORTED_NOTE)) return "a required check never reports on it";
  if (!green && c.firstFailedAt !== null && ctx.now.getTime() >= Date.parse(c.firstFailedAt) + redHoldMs(ctx.params.ciMs)) return "it failed longer ago than a red car holds the cars above it";
  const idle = c.state === "checking" || !!r?.ended;
  return idle && c.members.some((m) => ctx.paused?.get(m.number) === m.head) ? "a merge pause, an unread check or findings being judged hold a PR of it" : null;
}

/**
 * The bound on a conflicting car's wait for the cars below it (conflictAt), once the pass's landing had its turn and landed nothing:
 * the train is rebuilt on the accepted head when the lowest car with something to land is held up (heldUp), which keeps every car above
 * it from landing. `readings` and `green`: the cars' runs as the landing read them. Returns the train after.
 */
export async function endHeldWait(ctx: PassCtx, train: Train, mainHead: string, readings: ReadonlyMap<number, CarCiReading>, green: ReadonlySet<number>, o: RebuildOptions): Promise<Train> {
  // With every PR paused a rebuild would end the cars and start none.
  if (!rebuildServes(ctx)) return train;
  const stack = stackOf(train);
  const at = conflictAt(ctx, train);
  const below = landsBelow(ctx, stack, at);
  // A car under that one with only PRs merged by hand lands with it, so it holds it up too.
  for (const c of below ? stack.slice(0, stack.indexOf(below) + 1) : []) {
    const why = heldUp(ctx, c, readings.get(c.id), green.has(c.id));
    if (why) return await rebuildOnHead(ctx, train, mainHead, `${stack[at]!.branch} does not merge onto the default branch at ${short(mainHead)}, and ${c.branch} below it does not land: ${why}; rebuilt on it`, o);
  }
  return train;
}

/**
 * Rebuilds the stack from its bottom car on the accepted head `mainHead` (cause `outside`), with `text` as the reason. Nothing is done
 * while the train has not accepted that head, or it cannot be fetched. `since`: a commit that must be on the way from the stack's base
 * to the head for the reason to hold. Returns the train after.
 */
export async function rebuildOnHead(ctx: PassCtx, train: Train, mainHead: string, text: string, o: RebuildOptions, since?: string): Promise<Train> {
  const base = stackOf(train)[0]?.base;
  if (!base || train.main?.sha !== mainHead || await acceptedBase(ctx, train, base) !== mainHead) return train;
  if (since) for (const [a, b] of [[base, since], [since, mainHead]] as const) if (a !== b && (await ctx.git.git(["merge-base", "--is-ancestor", a, b])).code !== 0) return train;
  ctx.log(`merge ${ctx.repo}: ${text}`);
  return await rebuildUnder(ctx, train, 0, mainHead, { text, cause: "outside" }, o);
}

/**
 * An outside push, or a stack not checked against the accepted head (mergeUnchecked), in a repo that does not require up-to-date
 * branches: the cars keep their runs while they merge onto `mainHead` (conflictFrom). With a conflict above a car with something to land
 * (landsBelow), nothing is rebuilt and the check's mark names the conflicting car (conflictAt); with any other conflict the train is
 * rebuilt on `mainHead` from the bottom car (rebuildUnder, cause `outside`), with no settle and no cap. An outside push is recorded as
 * the accepted head (by `outside`) in the write of the rebuild or of the check's mark. A head that cannot be fetched or checked, or a
 * rebuild that did not replace the car, leaves the marks as they were, so the next pass checks again; the landing checks its own merge
 * meanwhile. Returns the train after.
 */
export async function acceptOutside(ctx: PassCtx, train: Train, mainHead: string, o: RebuildOptions = {}): Promise<Train> {
  if (ctx.dryRun) return train;
  const at = ctx.now.toISOString();
  const accepted = train.main;
  const known = accepted?.sha === mainHead;
  const mark: MainMark = known ? accepted : { sha: mainHead, by: "outside", at };
  const where = known ? `the default branch is at ${short(mainHead)}` : `the default branch moved to ${short(mainHead)} outside the merge queue`;
  const stack = stackOf(train);
  if (stack.length) {
    let from: number;
    try {
      if (!o.build) await ctx.git.fetchMain(ownerOf(ctx.repo), ghNameOf(ctx.repo), await defaultBranch(ctx));
      from = await conflictFrom(ctx, train, mainHead);
    } catch (e) {
      ctx.log(`merge ${ctx.repo}: ${where} and the cars could not be checked against it: ${String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 160)}; the next pass checks again`);
      return train;
    }
    if (from >= 0 && stack.slice(0, from + 1).some((c) => c.members.some((m) => mergedByHand(ctx, m))) && await movedOffHead(ctx, mainHead)) {
      ctx.log(`merge ${ctx.repo}: the default branch moved again past ${short(mainHead)}; the next pass checks the cars against its new head`);
      return train;
    }
    const kept = from > 0 && landsBelow(ctx, stack, from) !== undefined;
    if (from >= 0 && !kept) {
      const reason = `${where} and ${stack[from]!.branch} ${known ? "does not merge" : "no longer merges"} onto it; rebuilt on it`;
      ctx.log(`merge ${ctx.repo}: ${reason}`);
      train = await rebuildUnder(ctx, { ...train, main: mark }, 0, mainHead, { text: reason, cause: "outside" }, known ? o : { ...o, accepted: { mark } });
      // A rebuild that did not replace the car (stopped or failed before its write) leaves the old mark: the next pass checks again.
      if (stackOf(train).some((c) => c.id === stack[from]!.id)) return { ...train, main: accepted };
      return { ...train, main: mark };
    }
    ctx.log(kept
      ? `merge ${ctx.repo}: ${where} and ${stack[from]!.branch} does not merge onto it; the ${from === 1 ? "car" : `${from} cars`} below it ${from === 1 ? "keeps its" : "keep their"} CI, and it is rebuilt once ${from === 1 ? "that car" : "they"} landed`
      : `merge ${ctx.repo}: ${where}; every car merges onto it and keeps its CI`);
    if (ctx.marks) ctx.marks.merges = { head: mainHead, tip: stack[stack.length - 1]!.tip, ...(kept ? { conflict: stack[from]!.tip } : {}) };
  }
  if (!known) await saveMainMark(ctx.db, ctx.repo, mark, stack.length ? ctx.marks : undefined);
  else if (ctx.marks) await saveTrainMarks(ctx.db, ctx.repo, ctx.marks, at);
  return { ...train, main: mark };
}

export type RebuildOptions = {
  /** PRs that leave the train instead of being rebuilt. */
  drop?: ReadonlySet<number>;
  /** Replaces the car builder (tests, the simulator). */
  build?: typeof buildCar;
  /** The author and committer of the merge commits; the pipeline's actor when absent. */
  who?: { name: string; email: string };
  /**
   * The old cars, by id, whose PR no rebuilt car reuses (pass.ts readCars): no CI ran on it, and GitHub starts none on a PR that did not
   * change. Their PRs are closed and the cars rebuilt from them get new ones.
   */
  newPr?: ReadonlySet<number>;
  /** Those of `newPr` this rebuild is the one rebuild of at the CI report bound (ci.ts silentCar): the cars rebuilt from them carry `silentRebuilt`. */
  silent?: ReadonlySet<number>;
  /** Rebuilds on the given base also while a car conflicts with the default branch: a triage's fix is found only there (resolve.ts carFixLookup). */
  keepBase?: true;
  /**
   * The rebuild after a red car, or after a member left a car (pass.ts leftQueue, whether its CI started or not): the old cars'
   * boundaries are not kept. Their PRs left in the queue and every other queued PR in no car (none with `keepWaiting`) are packed
   * as waiting PRs (order.ts orderLayers as on a quiet close: layers of the car size within the runs left),
   * and every rebuilt car but the one on top (`onTop`, whose parent is the old car its PRs come from) names the first old car as its
   * parent, so the ejections made from it are settled by the rebuilt cars.
   */
  pack?: boolean;
  /** With `pack`: the old car (its id) the packed cars name as their parent instead of the first. */
  packParent?: number;
  /**
   * With `pack`: only the old cars' PRs are packed; the queued PRs in no car stay waiting, for the pass's close rule. A rebuild above
   * a red car that keeps new cars off it (failure.ts holdsNewCarsOff) stacks no waiting PR on it.
   */
  keepWaiting?: boolean;
  /**
   * The PRs of one old car (`source`, a stack index: car `from` when absent) that go as one car of their own with that car as its
   * parent, with the fields `car` carries over: the red car moved to the top (failure.ts moveRed), or a moved car rebuilt again when
   * a car below it is rebuilt (rebuildUnder). With `pack` it is built last in the same layered batch, on top of the rebuilt cars;
   * without, in the place of that car among the cars rebuilt one per old car. They are no PRs of the rebuilt cars, need not be
   * queued, and send no `left-car` or `car-fix-ended` (either ends the car's triage), unless a repin below holds them out.
   */
  onTop?: { members: CarMember[]; car: CarCarry; source?: number };
  /** The default branch head the cars are rebuilt on, recorded as accepted in the write that replaces them. */
  accepted?: MainAccepted;
};

/** What a car built on top by a rebuild carries over from the red car it moved (RebuildOptions.onTop). */
export type CarCarry = Pick<NewCar, "moved" | "fixAt" | "fixTask" | "culpritCall" | "ciReruns" | "ciRerunAt" | "summary">;

/**
 * What a moved car carries over from `row` (the red car it moves, or the moved car rebuilt on top again): the triage, the culprit
 * call, the reruns and the wait note, so the verdict is read and carried out on it. Not its first failed job: the moved car runs
 * fresh CI, and a car with a first failed job reads as failed; the hold counts from the red car's (failure.ts redSince).
 */
export const carryOf = (row: Car): CarCarry => ({ moved: true, fixAt: row.fixAt, fixTask: row.fixTask, culpritCall: row.culpritCall, ciReruns: row.ciReruns, ciRerunAt: row.ciRerunAt, summary: row.summary });

/**
 * The PRs and carry of car `car` built on top by a rebuild (RebuildOptions.onTop), read from its stored row: its PRs still queued at
 * their car heads, the approved versions that ride there (riding.ts carries) and the one its running triage took out of the queue, in their order.
 */
export async function movedOnTop(ctx: PassCtx, car: Car): Promise<{ members: CarMember[]; car: CarCarry }> {
  const row = (await loadCars(ctx.db, [car.id])).get(car.id) ?? car;
  const task = row.fixTask !== null ? await loadTask(ctx.db, row.fixTask) : null;
  const live = !!task && (task.state === "queued" || task.state === "running");
  const triaged = (m: CarMember): boolean => live && task!.item.number === m.number && task!.headAtStart === m.head;
  const queuedAt = (m: CarMember): boolean => ctx.queue.some((w) => w.item.number === m.number && w.head === m.head);
  return { members: row.members.filter((m) => queuedAt(m) || carries(ctx, row, m) || triaged(m)), car: carryOf(row) };
}

/**
 * The triage moved car `c` (failure.ts moveRed) waits for: its CI has not started, and the triage it carries, asked for the red car it
 * moved from, still runs, with its triaged PR out of the queue meanwhile. Null when it waits for none: a car that is not moved, whose
 * CI started, whose triage ended (failure.ts waitsForTriage and rebuildWithTriageFix handle it), or whose triage was asked for the car
 * itself (a moved car that ran and failed: failure.ts askCarFix pauses the cars above it).
 */
async function movedTriage(ctx: PassCtx, c: Car): Promise<Task | null> {
  if (!c.moved || c.fixAt === null || c.fixTask === null || c.state !== "checking" || c.pr) return null;
  const task = await loadTask(ctx.db, c.fixTask);
  const asked = task?.trigger.carFix?.car;
  return task && (task.state === "queued" || task.state === "running") && asked !== undefined && asked !== c.id ? task : null;
}

/** Whether `c` is a moved car that waits for its model triage (movedTriage). */
export const triageMoved = async (ctx: PassCtx, c: Car): Promise<boolean> => (await movedTriage(ctx, c)) !== null;

/**
 * The red car moved car `car` came from (failure.ts moveRed): its moved parents walked back to the first car that is not moved. Each
 * rebuild of a moved car waiting for its triage (rebuildUnder) adds one moved car to the walk. `car` itself when it is not moved; the
 * last car reached when a parent could not be loaded.
 */
export async function movedFrom(db: PassCtx["db"], car: Car): Promise<Car> {
  let from = car;
  const seen = new Set([car.id]);
  while (from.moved && from.parentId !== null && !seen.has(from.parentId)) {
    const up = (await loadCars(db, [from.parentId])).get(from.parentId);
    if (!up) break;
    seen.add(up.id);
    from = up;
  }
  return from;
}

/**
 * rebuildFrom for a car below a moved car that waits for its triage (movedTriage; the lowest such car from `from` up): the cars from
 * `from` up are rebuilt, repacked when `pack` is set, and the moved car is rebuilt with its PRs and carry (movedOnTop), on top of
 * the packed cars or, rebuilt one per old car, in its place, so its triage goes on. Its triaged PR dropped leaves with its
 * `left-car` and `car-fix-ended`, which ends the triage, and the rebuilt car no longer carries the wait note. With no such car,
 * rebuildFrom with `o` as it is. `pack`: o.pack when absent.
 */
export async function rebuildUnder(ctx: PassCtx, train: Train, from: number, base: string, why: { text: string; cause: RebuildReason }, o: RebuildOptions = {}, pack = !!o.pack): Promise<Train> {
  const stack = stackOf(train);
  for (let source = from; source < stack.length; source++) {
    const task = await movedTriage(ctx, stack[source]!);
    if (!task) continue;
    ctx.log(`  ${stack[source]!.branch}: rebuilt with the cars under it; its triage goes on`);
    const top = await movedOnTop(ctx, stack[source]!);
    // A PR the rebuild drops leaves the moved car too, with its `left-car`.
    const members = top.members.filter((m) => !o.drop?.has(m.number));
    const triaged = members.some((m) => m.number === task.item.number && m.head === task.headAtStart);
    const car = triaged ? top.car : { ...top.car, summary: null };
    return await rebuildFrom(ctx, train, from, base, why, { ...o, pack, onTop: { members, car, source } });
  }
  return await rebuildFrom(ctx, train, from, base, why, o);
}

/**
 * The members held out of the queue only by a merge pause, an unread check of their head or findings being judged, at their car heads, in the pass's snapshot (PassCtx.paused)
 * or as read now: a pause may start during the pass.
 */
export async function pausedMembers(ctx: PassCtx, members: readonly CarMember[]): Promise<CarMember[]> {
  const now = await mergePausedRows(ctx.db, ctx.repo);
  return members.filter((m) => ctx.paused?.get(m.number) === m.head || now.get(m.number) === m.head);
}

/**
 * The cars of `train` holding a member held out of the queue only by a merge pause, an unread check of its head or findings being judged, at its car head, in the pass's
 * snapshot (PassCtx.paused). A pause that started since is found by the landing's guard, which then lands the cars below (land.ts).
 */
export const pausedCars = (ctx: PassCtx, train: Train): Set<number> =>
  new Set(ctx.paused?.size ? stackOf(train).filter((c) => c.members.some((m) => ctx.paused!.get(m.number) === m.head)).map((c) => c.id) : []);

/**
 * Ends the stack's cars from index `from` up (the rows superseded, their runs cancelled, and the integration PRs no rebuilt car
 * reuses left spare; those of `o.newPr` closed with `why.text`) and rebuilds their PRs that are still queued at the same head on `base`,
 * one layer per old car, as one layered batch whose CI starts at once, the rebuilt cars on the old cars' open PRs and the spare ones
 * (prSlots, reusePrs). An approved version that rides in one of them after a push goes along as a queued PR does (riding.ts carries,
 * buildCarrying), also in the car of `o.onTop`. A PR in `o.drop`, or no longer queued at its car
 * head nor riding there, leaves (`left-car`); a queued PR that conflicts onto its new base with no resolution there asks for one
 * (`needs-resolution`). `why.cause` is stored on the superseded cars (the Overview page counts rebuilds by it). Returns
 * the train after.
 * While a car conflicts with the default branch (conflictAt), a rebuild of the whole stack for a cause of its own goes on the accepted
 * head, not on `base`, which would keep the conflict (`o.keepBase`: on `base`), and one of the upper cars takes no PR that waits in no car.
 * A base that is nowhere to be had any more has the whole stack rebuilt on the accepted head instead (commits.ts rebuildStart).
 * Every car is built before anything is written: the old cars are superseded in the write that records the rebuilt cars (replaceWithRides),
 * and their PRs and runs end after its commit. A rebuild that stops or fails before that write leaves the old cars as they were, and
 * the next pass decides again.
 */
export async function rebuildFrom(ctx: PassCtx, train: Train, from: number, base: string, why: { text: string; cause: RebuildReason }, o: RebuildOptions = {}): Promise<Train> {
  const reason = why.text;
  const stack = stackOf(train);
  const old = stack.slice(from);
  const kept = stack.slice(0, from);
  const others = train.cars.filter((c) => c.burstId === null);
  if (!old.length) return train;
  const conflict = conflictAt(ctx, train) >= 0;
  if (conflict && !kept.length && why.cause !== "outside" && !o.keepBase) base = await acceptedBase(ctx, train, base);
  if (!o.build) {
    const start = await rebuildStart(ctx, train, old[0]!, base);
    if (start.whole) return await rebuildFrom(ctx, train, 0, start.base, why, { ...o, keepBase: true, packParent: old[0]!.id, ...(o.onTop ? { onTop: { ...o.onTop, source: o.onTop.source ?? from } } : {}) });
  }
  const keepWaiting = o.keepWaiting || (conflict && kept.length > 0);
  const repo = ctx.repo;
  const at = ctx.now.toISOString();
  const superseded = old.map((c) => ({ id: c.id, at, set: { state: "superseded" as const, summary: reason.slice(0, 400), rebuildReason: why.cause }, onlyIf: ACTIVE_BATCH }));
  const renewed = new Set(old.flatMap((c) => (o.newPr?.has(c.id) ? [c.id] : [])));
  const slots = prSlots(await endedCarPrs(ctx, train), old, train.cars).filter((s) => s.car === null || !renewed.has(s.car));
  // The old cars whose PR a rebuilt car reuses (reusePrs: true when at the same tip). The others' PRs are spare: their runs are
  // cancelled and the next car to start takes them, or the sweep closes them. Ended once their rows are superseded, before the
  // rebuilt cars start, or when the rebuild fails after that.
  const taken = new Map<number, boolean>();
  let committed = false;
  let ended = false;
  const endOldAndStart = async (cars: readonly Car[]): Promise<Car[]> => {
    if (ended || !committed) return [];
    ended = true;
    // A car at the same tip runs the same commit: its CI goes on for the rebuilt car.
    const over = old.filter((c) => !taken.get(c.id));
    const closes = (c: Car): boolean => c.pr !== null && renewed.has(c.id);
    const cancel = over.filter((c) => !closes(c));
    const close = over.filter(closes);
    if (close.length) {
      try {
        // Retired first: a close that fails leaves the sweep to close it, and no car takes it as a spare meanwhile.
        await retireCarPrs(ctx.db, repo, close.map((c) => c.pr!.number));
        if (ctx.ci.closeAll) await ctx.ci.closeAll(close.map((car) => ({ car, reason })));
        else for (const c of close) await ctx.ci.close(c, reason);
      } catch (e) {
        ctx.log(`  ${close.map((c) => c.branch).join(", ")}: could not close the PRs: ${String((e as Error).message ?? e).slice(0, 160)}; the sweep closes them`);
      }
    }
    return (await startCars(ctx, cars, { cancel, refused: (_, error) => `CI not started: ${error}`.slice(0, 400) })).cars;
  };
  try {
    const queued = new Map(ctx.queue.map((w) => [w.item.number, w]));
    /** The approved versions the rebuild takes along, and the old car of each PR it takes: the one an event about its place names. */
    const carried = new Map<number, Waiting>();
    const oldCar = new Map(old.flatMap((c) => c.members.map((m) => [`${m.number}@${m.head}`, c.id] as const)));
    const outOf = (m: { number: number; head: string }, parent: Car): number => oldCar.get(`${m.number}@${m.head}`) ?? parent.id;
    const layers: { parent: Car; members: CarMember[]; carry?: CarCarry }[] = [];
    const onTop = new Set(o.onTop?.members.map((m) => m.number) ?? []);
    // The old car the PRs on top come from: its parent, whose lineage (moved, red) the car on top keeps.
    const source = o.onTop ? old[(o.onTop.source ?? from) - from] ?? old[0]! : undefined;
    // A PR leaves its car. A moved car's running triage was asked for the red car it moved from, which `left-car` of this car does not
    // name: the triage ends with that car, so no session runs on for a car that is gone.
    const leave = async (m: CarMember, c: Car, why: string): Promise<void> => {
      await ctx.emit({ kind: "left-car", item: { repo, number: m.number }, car: c.id, reason: why });
      const task = c.moved && c.fixTask !== null ? await loadTask(ctx.db, c.fixTask) : null;
      const asked = task?.trigger.carFix?.car;
      if (task && (task.state === "queued" || task.state === "running") && task.item.number === m.number && task.headAtStart === m.head && asked !== undefined && asked !== c.id) {
        await ctx.emit({ kind: "car-fix-ended", item: { repo, number: m.number }, head: m.head, car: asked, reason: `its car left the merge train: ${why}` });
      }
    };
    const top = o.onTop?.members.length ? { parent: source!, members: o.onTop.members, carry: o.onTop.car } : null;
    for (const c of old) {
      const members: CarMember[] = [];
      for (const m of c.members) {
        const rides = !o.drop?.has(m.number) && carries(ctx, c, m);
        if (rides) carried.set(m.number, ctx.riding!.get(m.number)!);
        if (c.id === source?.id && onTop.has(m.number)) continue;
        if (rides || (!o.drop?.has(m.number) && queued.get(m.number)?.head === m.head)) { members.push(m); continue; }
        await leave(m, c, o.drop?.has(m.number) ? reason : ridesIn(ctx, c, m) ? PUSHED_SINCE : "it left the merge queue");
      }
      if (members.length) layers.push({ parent: c, members });
      // Rebuilt one per old car, the car of `onTop` keeps its place.
      if (top && !o.pack && c.id === source!.id) layers.push(top);
    }
    const entries = [...ctx.queue, ...carried.values()];
    if (o.pack) {
      const inCar = new Set(kept.flatMap((c) => c.members.map((m) => m.number)));
      const rest = new Set(layers.flatMap((l) => l.members.map((m) => m.number)));
      const oldNumbers = new Set(old.flatMap((c) => c.members.map((m) => m.number)));
      // The versions taken along go in at their PRs' rank, but ahead of every PR that waits in no car: only these have a next car.
      if (carried.size) entries.sort((a, b) => compareQueueRank({ rank: a.rank, number: a.item.number }, { rank: b.rank, number: b.item.number }));
      const fresh = entries.filter((w) => !ctx.gone?.has(`${w.item.number}@${w.head}`)
        && (rest.has(w.item.number) || (!keepWaiting && !inCar.has(w.item.number) && !oldNumbers.has(w.item.number) && !o.drop?.has(w.item.number))));
      const first = carried.size ? fresh.findIndex((w) => !rest.has(w.item.number)) : -1;
      if (first >= 0) {
        const after = fresh.splice(first);
        fresh.push(...after.filter((w) => carried.has(w.item.number)), ...after.filter((w) => !carried.has(w.item.number)));
      }
      const running = kept.filter((c) => c.prAt !== null).length;
      // The car on top (onTop) runs too: it takes one of the free slots, so the cars started never exceed the runs allowed.
      const free = ctx.params.runs - running - (o.onTop?.members.length ? 1 : 0);
      // As many cars as there are PRs to reuse, so none of them is left spare while PRs are there to run on it.
      const atLeast = slots.length - (o.onTop?.members.length ? 1 : 0);
      const packed = fresh.length && (free >= 1 || !o.onTop?.members.length) ? orderLayers(fresh, { on: "quiet", layer: ctx.params.layer, freeSlots: free, atLeast }) : [];
      const inPack = new Set(packed.flat().map((w) => w.item.number));
      for (const l of layers) {
        for (const m of l.members) if (!inPack.has(m.number)) await leave(m, l.parent, carried.has(m.number) ? whyLeft(carried, m.number, "the rebuilt cars had no room for it") : "the rebuild's cars had no room for it; it waits for the next car");
      }
      layers.length = 0;
      const parent = old.find((c) => c.id === o.packParent) ?? old[0]!;
      for (const l of packed) layers.push({ parent, members: l.map((w) => ({ number: w.item.number, head: w.head, resolved: false })) });
    }
    if (top && o.pack) layers.push(top);
    if (!layers.length) {
      await replaceCars(ctx.db, repo, superseded, [], at, "", o.accepted);
      committed = true;
      if (o.accepted) ctx.acceptedHead = o.accepted.mark.sha;
      await ctx.kept?.();
      return { ...train, cars: [...kept, ...others] };
    }

    const build = o.build ?? buildCar;
    const who = o.who ?? await pipelineActor(ctx.db, repo, ctx.deps.exec, ctx.deps.bot);
    const resolution = resolutionLookup(ctx.db, repo, ctx.git, ctx.reads?.resolutions);
    const fix = carFixLookup(ctx.db, repo, ctx.git, ctx.reads?.fixes);
    const authors = await queueAuthors(ctx.db, entries, ctx.reads?.access);
    const asks = resolutionAsks(repo, ctx.git, () => resolvingNow(ctx), ctx.queue);
    const below = kept.length ? kept[kept.length - 1]! : null;
    const root = kept.length ? kept[0]!.root : base;
    const repin = o.build ? undefined : repinHook(await repinEnvFor(ctx, root, who));
    const cars: NewCar[] = [];
    const heldTips = new Set<string>();
    let tip = base;
    for (const [i, l] of layers.entries()) {
      const base = tip;
      const { built, left } = await buildCarrying(l.members.map((m) => ({ number: m.number, head: m.head })), new Set(carried.keys()), { resolution, fix },
        (prs, look) => build(ctx.git, { repo, base, haveBase: baseLookup(ctx), prs, who, authors, ...look, log: ctx.log, ...(repin ? { repin } : {}) }));
      const { asks: ask, waits } = await asks.of(built);
      for (const e of ask) await ctx.emit(e);
      // A PR the builder put off (it conflicts with a resolved PR ahead of it, or its head is not in the cache), or one whose
      // resolution waits for another's, leaves the car and waits in the queue for the next one.
      for (const x of [...built.later, ...waits, ...left]) await ctx.emit({ kind: "left-car", item: { repo, number: x.number }, car: outOf(x, l.parent), reason: whyLeft(carried, x.number, x.why) });
      if (!built.merged.length) continue;
      // A risky PR packed alone names why; a one-for-one rebuild of a car of one keeps its parent's reason.
      const same = !o.pack && built.merged.length === 1 && l.parent.members.length === 1 && l.parent.members[0]!.number === built.merged[0]!.number;
      // (the parent's reason stands only when the PR is not in the queue to ask: one in the queue and no longer risky has none)
      const inQueue = same && entries.some((x) => x.item.number === built.merged[0]!.number && x.head === built.merged[0]!.head);
      const alone = aloneOf(entries, built.merged) ?? (same && !inQueue ? l.parent.alone : null);
      cars.push({
        repo, base: tip, tip: built.tip, below: below?.id ?? null, root, parentId: l.parent.id, state: "checking", ...(o.silent?.has(l.parent.id) && !l.carry ? { silentRebuilt: true } : {}), ...l.carry,
        // A repin's hold does not replace the wait note of a car that waits for its triage (ci.ts heldForTriage reads it); its
        // start step (pass.ts startPending) reads the repin from its tip.
        ...(built.held && !l.carry?.summary?.startsWith(CAR_FIX_NOTE) ? { summary: built.held } : {}),
        members: built.merged.map((m) => ({ number: m.number, head: m.head, resolved: m.resolved })), carFixes: fixesOf(built.merged), alone,
      });
      tip = built.tip;
      if (built.held) {
        heldTips.add(built.tip);
        // The layers above would be built on a tip the repin replaces: their PRs wait for the next car.
        for (const up of layers.slice(i + 1)) for (const m of up.members) await ctx.emit({ kind: "left-car", item: { repo, number: m.number }, car: outOf(m, up.parent), reason: whyLeft(carried, m.number, REPIN_BELOW) });
        break;
      }
    }
    // A car with a member that is neither in the merge queue at its head nor rides there cannot start: the moved car whose running
    // triage took its last PR out (failure.ts moveRed). It stays `checking`, with the summary it carries, and the
    // pass's start step (startPending) starts it once the PR is back.
    const notQueued = (c: Car): boolean => c.members.some((m) => queued.get(m.number)?.head !== m.head && !ridesIn(ctx, c, m));
    const waits = (c: Car): boolean => heldTips.has(c.tip) || notQueued(c);
    // A car that waits takes a PR too: its start (pass.ts startPending) finds the PR open on its branch.
    // Packed cars all name the first old car as their parent, so they take what is there: each is a new commit, whose push starts its CI.
    for (const [id, same] of reusePrs(slots, cars.filter((c) => o.pack || !renewed.has(c.parentId!)))) taken.set(id, same);
    // On the same PR at the same tip nothing starts a car's CI again: a car that had its one rebuild still has had it.
    for (const c of cars) if (!o.pack && taken.get(c.parentId!) && old.some((x) => x.id === c.parentId && x.silentRebuilt)) c.silentRebuilt = true;
    const opened = await replaceWithRides(ctx, old, superseded, cars, at, `train:${repo}:${at}`, o.accepted);
    committed = true;
    if (o.accepted) ctx.acceptedHead = o.accepted.mark.sha;
    // Bottom first: the cars that start now, then those that wait.
    for (const [i, c] of [...opened.filter((x) => !waits(x)), ...opened.filter(waits)].entries()) {
      for (const m of c.members) {
        await ctx.emit({ kind: "joined-car", item: { repo, number: m.number }, head: m.head, car: c.id, place: { in: "car", car: c.id, index: kept.length + i + 1, of: kept.length + opened.length, minutesLeft: null } });
      }
    }
    await ctx.kept?.();
    const live = await liveCars(ctx.db, [...kept, ...opened]);
    for (const c of opened) await ctx.git.keepCar(c.id, c.tip, live);
    const all = [...kept, ...await endOldAndStart(opened.filter((c) => !waits(c))), ...opened.filter(waits)];
    ctx.log(`merge ${repo}: rebuilt ${opened.length} car${opened.length === 1 ? "" : "s"} on ${short(base)}`);
    return { ...train, cars: [...all, ...others] };
  } finally {
    await endOldAndStart([]);
  }
}

/** The head the train accepted, once it is in the git cache; `base` when it cannot be fetched. */
async function acceptedBase(ctx: PassCtx, train: Train, base: string): Promise<string> {
  const head = train.main?.sha;
  if (!head || head === base) return base;
  try {
    if (!await ctx.git.hasCommit(head)) await ctx.git.fetchMain(ownerOf(ctx.repo), ghNameOf(ctx.repo), await defaultBranch(ctx));
    if (await ctx.git.hasCommit(head)) return head;
  } catch (e) {
    ctx.log(`merge ${ctx.repo}: the default branch could not be fetched: ${String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 160)}`);
  }
  return base;
}

/** An open integration PR a new car can run on: an old car's (`car`, with its tip when known), or a spare one an ended car left. */
export type PrSlot = { car: number | null; branch: string; pr: number; tip: string | null };

/**
 * The integration PRs new cars can run on, oldest first: those of the old cars `old` they replace (a car that took a PR and has not
 * started yet has it on the ended car it took it from), and the spare PRs ended cars left on branches no car of `active` or `old`
 * uses (`ended`: loadEndedCarPrs). Pure.
 */
export function prSlots(ended: readonly EndedCarPr[], old: readonly Car[], active: readonly Car[]): PrSlot[] {
  const slots: PrSlot[] = [];
  for (const c of old) {
    if (c.branchGone) continue;
    if (c.pr && c.fork) { slots.push({ car: c.id, branch: c.branch, pr: c.pr.number, tip: c.tip }); continue; }
    const left = c.pr ? undefined : ended.find((e) => e.branch === c.branch);
    if (left) slots.push({ car: c.id, branch: c.branch, pr: left.pr, tip: null });
  }
  const used = new Set([...active, ...old].map((c) => c.branch));
  for (const e of ended) if (!used.has(e.branch)) slots.push({ car: null, branch: e.branch, pr: e.pr, tip: null });
  return slots.sort((a, b) => a.pr - b.pr);
}

/**
 * Gives the new cars `cars` (bottom first) the branches, and so the open integration PRs, of `slots`. A car built at an old car's very
 * tip takes that car's PR first: nothing is pushed, and its CI at that tip goes on. The other cars then take the rest bottom first,
 * oldest PR first. A car at its own base (nothing merged) takes none: a push of a commit the default branch holds would read as the
 * PR merged. Returns the old cars whose PR a car took, by id, with whether that car is at the same tip.
 */
export function reusePrs(slots: readonly PrSlot[], cars: readonly Pick<NewCar, "tip" | "base" | "branch">[]): Map<number, boolean> {
  const taken = new Map<number, boolean>();
  const free = [...slots];
  const left = cars.filter((car) => car.tip !== car.base);
  const take = (car: (typeof left)[number], s: PrSlot): void => {
    free.splice(free.indexOf(s), 1);
    left.splice(left.indexOf(car), 1);
    car.branch = s.branch;
    if (s.car !== null) taken.set(s.car, s.tip === car.tip);
  };
  for (const car of [...left]) {
    const same = free.find((s) => s.tip === car.tip);
    if (same) take(car, same);
  }
  for (const car of [...left]) {
    if (!free.length) break;
    take(car, free[0]!);
  }
  return taken;
}

/**
 * The ids of the cars whose tips the cache keeps (BatchGit.keepCar): the active cars `cars`, and the red car each moved car among
 * them came from (movedFrom), whose tip its triage works on after a rebuilt car took the red car's branch.
 */
export async function liveCars(db: PassCtx["db"], cars: readonly Car[]): Promise<number[]> {
  const ids = new Set(cars.map((c) => c.id));
  for (const c of cars) if (c.moved) ids.add((await movedFrom(db, c)).id);
  return [...ids];
}

/**
 * Starts the CI of cars, bottom first (each its branch and integration PR), after the cancels of the ended cars `cancel`, and returns
 * them as they are then. A started car's ended cars on the same branch, PR and fork hand it over to the car (handOverCarBranch); a car
 * that started on another PR (the old one closed meanwhile, or the pipeline's fork changed) leaves the old car to the sweep. A car
 * whose start failed stays `checking` with `refused`'s summary; one that only waits (GitHub's rate limit, a merge pause that started
 * during the pass) keeps its own, and startPending (pass.ts) starts it later. `results`: what each start came to.
 */
export async function startCars(ctx: PassCtx, cars: readonly Car[], o: Pick<StartAllOptions, "cancel" | "started"> & { refused: (car: Car, error: string) => string | null }): Promise<{ cars: Car[]; results: Map<number, CarStart> }> {
  const pausedAtRead = (car: Car, error: string): boolean => error === NOT_GRANTED && car.members.some((m) => ctx.paused?.get(m.number) === m.head);
  const refused = (car: Car, error: string): string | null => (pausedAtRead(car, error) ? null : o.refused(car, error));
  const results = ctx.ci.startAll ? await ctx.ci.startAll(cars, { ...o, refused, ...(ctx.lane ? { lane: ctx.lane } : {}) }) : await startEach(ctx, cars, { ...o, refused });
  const out = cars.map((c): Car => {
    const r = results.get(c.id)!;
    if (r.ok) return { ...c, state: "open", pr: r.pr, fork: r.fork, prAt: r.at, ...o.started };
    if (!r.waits && pausedAtRead(c, r.error)) results.set(c.id, { ...r, waits: "pause" });
    const now = results.get(c.id) as Extract<CarStart, { ok: false }>;
    if (now.waits === "pause") ctx.log(`  ${c.branch}: its CI starts once its PRs are back in the merge queue`);
    else if (now.waits === "limit") ctx.log(`  ${c.branch}: its CI start waits for GitHub's rate limit: ${r.error}`);
    if (now.waits) return c;
    const summary = refused(c, r.error);
    if (summary === null) return c;
    ctx.log(`  ${c.branch}: ${summary}`);
    return { ...c, summary };
  });
  return { cars: out, results };
}

/** startCars with a CI side that starts one car at a time (CarCi.startAll absent). */
async function startEach(ctx: PassCtx, cars: readonly Car[], o: StartAllOptions): Promise<Map<number, CarStart>> {
  const out = new Map<number, CarStart>();
  for (const c of o.cancel ?? []) {
    try { await ctx.ci.cancel(c); } catch (e) { ctx.log(`  ${c.branch}: could not cancel its runs: ${String((e as Error).message ?? e).slice(0, 160)}`); }
  }
  for (const c of cars) {
    const at = ctx.now.toISOString();
    let r: CarStart;
    try {
      r = await ctx.ci.start(c);
    } catch (e) {
      if (!isRateLimited(e)) throw e;
      out.set(c.id, { ok: false, error: String((e as Error).message ?? e), waits: "limit", cause: e });
      continue;
    }
    if (r.ok) {
      await updateCars(ctx.db, ctx.repo, [{ id: c.id, at, set: { state: "open", pr: r.pr, fork: r.fork, prAt: r.at, ...o.started }, onlyIf: ACTIVE_BATCH }]);
      await handOverCarBranch(ctx.db, ctx.repo, { branch: c.branch, fork: r.fork, pr: r.pr.number }, c.id);
    } else if (r.error === NOT_GRANTED && (await pausedMembers(ctx, c.members)).length) {
      r = { ...r, waits: "pause" };
    } else {
      const summary = o.refused?.(c, r.error) ?? null;
      if (summary !== null) await updateCars(ctx.db, ctx.repo, [{ id: c.id, at, set: { summary }, onlyIf: ACTIVE_BATCH }]);
    }
    out.set(c.id, r);
  }
  return out;
}

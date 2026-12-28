// Landing: a car lands when its own run is green (or has no new failures against its base); every car below lands with it, so none
// of them may have failed. In a repo whose rules require branches up to date with the default branch (outside.ts strictOf), the
// default branch moves only by fast-forward to the tip of a car built on its head, with a compare-and-swap on the expected head.
// Any other repo lands a car whose base the default branch has moved past without a new run: a merge commit of the default
// branch's head and the car's tip (in that order), built in the cache from their clean merge, is pushed with the same
// compare-and-swap. A car that does not merge cleanly lets the highest green car below it that does land first; it is rebuilt on the new
// head once no car below it is left to land (outside.ts acceptOutside). A car whose base the default branch no longer holds (a rewind)
// is rebuilt on it, and a tip the branch holds already is recorded as landed. A car still at the head fast-forwards as above. A lone PR whose green head, with the
// train empty, descends from main's tip (or, in a repo of the second kind, merges cleanly onto it) lands with no new run. A PR does
// not land when a writer's changes-requested review holds it or its approver has no write access to the repo, both read live right
// before the push. A member pushed to while in its car lands at its car head, the version that was approved and tested; its PR stays
// open with the newer commits (riding.ts). A member merged by hand at its car head (by-hand.ts, repos of the second kind) is on the default branch already: the
// car lands without a write, event or record for it.
import { ACTIVE_BATCH } from "../../data/merge/types.ts";
import {
  carsLanded, landingBegun, landingByHand, landingFailed, landingTime, loadMergeCheck, MERGE_LANE_LEASE_MS, MergeLaneLost, openBurst, openSuccessMergeChecks, recordCarsLanded, saveLandingReads, storedLanding, updateCars,
  type CarUpdate, type Landed, type LandingReads, type MergeCheckRow,
} from "../../data/merge/index.ts";
import { branchOf } from "../../github/fork.ts";
import { guardLand, guardRepo, landingStopped, liveOf, SWITCH_OFF, type LandMember } from "../../github/guard.ts";
import { ownLoginTest } from "../../github/identity.ts";
import { refreshChecks } from "../../github/pr-checks.ts";
import { beginGroup, endGroup, ghFastForward, ghMergeLanding, inGroup, plannedWrite, readJobRun, type WriteGroup, type Writer } from "../../github/write.ts";
import { ghNameOf, ownerOf } from "../../owners.ts";
import { loadPermissions, permKey } from "../../data/access/index.ts";
import { loadItemRows } from "../../data/item/index.ts";
import { approverFailures, loadGates, loadPrMirror, saveApproverReads } from "../../data/mirror/index.ts";
import type { Db } from "../../db/index.ts";
import { automatic, itemId, mergeRowAt, runsAs, type ItemKey, type ItemRow, type MergeRiding } from "../../item/contract.ts";
import { freshWrite, type PermissionFn, type WriteCheck } from "../../remote/permission.ts";
import { pipelineActor } from "../../github/pipeline-account.ts";
import { leasesOf, type Leases } from "../../runner/leases.ts";
import { APPROVER_READ_WINDOW_MS } from "../../stages/registry.ts";
import { APPROVER_READ_FAILURES, heldBy, heldReason, readReviews, REVIEW_READ_FAILURES } from "../changes-requested.ts";
import { gateRow } from "../writer-reviews.ts";
import { isRateLimited } from "../../github/unsent.ts";
import { allTasksOf } from "../../data/task/index.ts";
import { loadTrackedRepos, readConfig, repoGates, SETTINGS, type AlongWrite } from "../../data/control/index.ts";
import { isFork, ownHeadRepo } from "../../github/pushable.ts";
import { emitTogether } from "../../item/events.ts";
import type { OutsideRef } from "../../task/contract.ts";
import { fetchOutside, freshOutside, outsideFixesPaused, outsideLeft, outsideOpen, pushDenied, readCovers } from "../../task/outside.ts";
import { versionOf, type LivePr, type Version } from "../../task/review/discussion.ts";
import { landingCheck, MERGE_CHECK_NAME, mergeCheckOn, noteTakenBack, reopenMergeCheck } from "../check.ts";
import { freeMergeRoom, holdMergeRoom } from "../day-limit.ts";
import { t } from "../../i18n/index.ts";
import { landingTree, mayStay, mergedByHand, mergedInMirror, movedOffHead } from "./by-hand.ts";
import { heldForTriage } from "./ci.ts";
import { carMembers, rideOf, ridesIn } from "./riding.ts";
import { acceptOutside, conflictAt, pausedMembers, rebuildUnder, stackOf, strictOf, triageMoved } from "./outside.ts";
import type { Car, CarMember, LandPlan, MainMark, PassCtx, Train } from "./types.ts";

const ACTOR = "merge";
const short = (sha: string): string => sha.slice(0, 7);
/** How old what the tables said may be when a landing's GitHub writes begin: past it, live reads of approvers took their time, and it is read again. As old as a job's settings snapshot gets. */
const LANDING_READS_MS = 5000;

/**
 * A refusal only a person can clear: a required human or code-owner review, a ruleset or branch rule, merges only through GitHub's own
 * merge queue, a required check that never reports, or a push the ruleset does not let the app or the pipeline account bypass. The
 * landing's PRs ask a person (`canClear: false`).
 */
export const PERSON_REFUSAL = /\breviews? (is |are )?required|approving reviews?|code ?owners?|review from|rule violations?|rulesets?\b|repository rules?|base branch policy|protected branch|must be made through|merge queue|required status checks? .*(is|are) expected|signed commits?|linear history|refusing to allow .* to (create or update|update) workflow/i;

/**
 * The reason of a push GitHub refused for repository rules (GH013), with the rules it names, or null for any other refusal. Pushing
 * the same commit again gets the same answer: only a person changing the rules or the app's bypass clears it.
 */
function ruleRefusal(text: string): string | null {
  if (!/\bGH013\b|repository rule violations/i.test(text)) return null;
  const rules = text.split("\n").map((l) => l.replace(/^\s*remote:\s*/, "").trim()).filter((l) => l.startsWith("- ")).map((l) => l.slice(2).trim().replace(/\.$/, ""));
  return `GitHub's repository rules refused the push to the default branch${rules.length ? `: ${rules.join("; ")}` : ""}`;
}

/** The summary of a car of one: no integration branch, the PR's head lands as it is. */
export const SINGLE_NOTE = "car of one: the PR's own CI is green on its head, which descends from the default branch";

/**
 * The cars that can land, bottom first: the stack from the car built on `mainHead` upward (with `strict` false, from its bottom
 * car, built on any earlier head: land checks that it still merges), each built on the tip of the one before. Stops at the first
 * car that does not follow on.
 */
function landable(train: Train, mainHead: string, strict: boolean): Car[] {
  const out: Car[] = [];
  for (const c of stackOf(train)) {
    const prev = out[out.length - 1];
    if (!ACTIVE_BATCH.includes(c.state)) break;
    if (prev ? c.below !== prev.id || c.base !== prev.tip : strict && c.base !== mainHead) break;
    out.push(c);
  }
  return out;
}

/**
 * The next landing: the highest car in `green` (ids whose run counts green) with no car in `failed` (ids whose own latest reading
 * failed and does not count green) below it and no car in `paused` (ids with a member held by a merge pause, an unread check of its head or findings being judged) at or
 * below it, or none. A failed car is ejected or rebuilt, never carried in under a green car; a paused car stays in the train while
 * green cars below it still land. `strict`: the repo requires up-to-date branches (landable). Pure.
 */
export function planLanding(
  train: Train,
  green: ReadonlySet<number>,
  mainHead: string,
  failed: ReadonlySet<number> = new Set(),
  paused: ReadonlySet<number> = new Set(),
  strict = true,
): LandPlan {
  const stack = landable(train, mainHead, strict);
  let top = -1;
  for (const [i, c] of stack.entries()) {
    if (paused.has(c.id)) break;
    if (failed.has(c.id) && !green.has(c.id)) break;
    if (c.state === "open" && green.has(c.id) && c.tip !== c.base) top = i;
  }
  if (top < 0) return { kind: "none" };
  return { kind: "car", car: stack[top]!.id, tip: stack[top]!.tip, expected: mainHead, carried: stack.slice(0, top).map((c) => c.id) };
}

/**
 * The highest open green car strictly below index `from` in `cars`, or -1 when none can land.
 * Does not check `failed` because `cars` is the landing prefix already vetted by `planLanding`, which never includes a failed car.
 */
function lowerGreen(cars: readonly Car[], from: number, green: ReadonlySet<number>): number {
  for (let i = from - 1; i >= 0; i--) {
    const c = cars[i]!;
    if (c.state === "open" && green.has(c.id) && c.tip !== c.base) return i;
  }
  return -1;
}

/**
 * A car of one: the queue's first PR not in `gone` (`<n>@<head>`: ejected or landed in this pass), when the train is empty, its head
 * descends from `mainHead` (in a repo that does not require up-to-date branches: merges cleanly onto it) and its CI there is green.
 */
export async function singleLanding(ctx: PassCtx, train: Train, mainHead: string, gone: ReadonlySet<string> = new Set()): Promise<LandPlan> {
  const first = ctx.queue.find((w) => !gone.has(`${w.item.number}@${w.head}`));
  if (train.cars.length || !first || first.resolution) return { kind: "none" };
  let head: string;
  try {
    head = await ctx.git.fetchPr(ownerOf(ctx.repo), ghNameOf(ctx.repo), first.item.number);
  } catch (e) {
    ctx.log(`  ${ctx.repo}#${first.item.number}: its head could not be fetched: ${String((e as Error).message ?? e).slice(0, 160)}`);
    return { kind: "none" };
  }
  if (head !== first.head) return { kind: "none" };
  if ((await ctx.git.git(["merge-base", "--is-ancestor", mainHead, head])).code !== 0) {
    if (strictOf(ctx)) return { kind: "none" };
    try {
      if (!(await ctx.git.hasCommit(mainHead))) await ctx.git.fetchMain(ownerOf(ctx.repo), ghNameOf(ctx.repo), await branchOf(ctx.db, ctx.repo));
      if ((await ctx.git.mergeTree(mainHead, head)) === null) return { kind: "none" };
    } catch (e) {
      ctx.log(`  ${ctx.repo}#${first.item.number}: could not be checked against the default branch: ${String((e as Error).message ?? e).slice(0, 160)}`);
      return { kind: "none" };
    }
  }
  if (!(await ctx.ci.tipGreen(ctx.repo, head, mainHead)).green) return { kind: "none" };
  return { kind: "single", item: first.item, head, expected: mainHead };
}

/**
 * A landing whose push went through but whose records were not written (the pass stopped in between): `mainHead` is the tip of a car
 * of the stack, or, after a merge in a repo that does not require up-to-date branches (the mark then is the merge's head accepted as
 * an outside push), holds it. That car and every car below are recorded landed with no push. A car of one left from a landing that
 * never pushed is superseded, so its PR goes back to the queue. Then a merge check left as success on a commit that is not on the
 * default branch, of a PR that is not merged (a stop between the post and the push, or a reopen that failed), goes back in progress
 * (reopenUnlanded). Returns the train after.
 */
export async function landedAlready(ctx: PassCtx, train: Train, mainHead: string): Promise<Train> {
  if (ctx.dryRun) return train;
  const stack = stackOf(train);
  let top = stack.findIndex((c) => c.tip === mainHead && c.tip !== c.base);
  if (top < 0 && !strictOf(ctx) && train.main?.by === "outside") top = await mergedInto(ctx, stack, mainHead);
  let after = train;
  if (top >= 0) {
    ctx.log(`merge ${ctx.repo}: ${stack[top]!.branch} is on the default branch; recorded as landed`);
    // GitHub shows the PRs of that landing merged too: only the landing itself knows which it left out as merged by hand.
    const landed = stack.slice(0, top + 1);
    const rode = new Map(landed.flatMap((c) => c.members.flatMap((m) => (ridesIn(ctx, c, m) ? [[m.number, null] as const] : []))));
    after = await record(ctx, train, landed, mainHead, await movedOff(ctx, landed.flatMap((c) => c.members), mainHead, rode), await landingByHand(ctx.db, ctx.repo, stack[top]!.tip));
  } else {
    const stale = stack.filter((c) => c.summary === SINGLE_NOTE && !c.pr);
    if (stale.length) {
      const at = ctx.now.toISOString();
      await updateCars(ctx.db, ctx.repo, stale.map((c) => ({ id: c.id, at, set: { state: "superseded", summary: "the car of one did not land", rebuildReason: "unlanded" }, onlyIf: ACTIVE_BATCH })));
      for (const c of stale) for (const m of c.members) await ctx.emit({ kind: "left-car", item: { repo: ctx.repo, number: m.number }, car: c.id, reason: "the car of one did not land" });
      await ctx.kept?.();
      after = { ...train, cars: train.cars.filter((c) => !stale.includes(c)) };
    }
  }
  // Cleanup only: a failure here never ends the pass.
  try {
    await reopenUnlanded(ctx, mainHead, top < 0 ? ctx.reads?.openChecks : undefined);
  } catch (e) {
    ctx.log(`merge ${ctx.repo}: the "${MERGE_CHECK_NAME}" checks left as success were not all put back in progress: ${String((e as Error).message ?? e).slice(0, 160)}; tried again next pass`);
  }
  return after;
}

/** The highest car of `stack` whose tip `mainHead` holds, or -1 (also when git cannot tell). A tip the clone lacks with `mainHead` in it is not on it. */
async function mergedInto(ctx: PassCtx, stack: readonly Car[], mainHead: string): Promise<number> {
  if (stack.length && !await ctx.git.hasCommit(mainHead)) await ctx.git.fetchMain(ownerOf(ctx.repo), ghNameOf(ctx.repo), await branchOf(ctx.db, ctx.repo));
  for (let i = stack.length - 1; i >= 0; i--) {
    const c = stack[i]!;
    if (c.tip !== c.base && (await ctx.git.git(["merge-base", "--is-ancestor", c.tip, mainHead])).code === 0) return i;
  }
  return -1;
}

/**
 * How `tip` lands on `expected` in a repo that does not require up-to-date branches, read after the default branch is fetched when
 * `expected` is not in the cache: `landed` when `expected` holds `tip` already; `rewound` when the landing's bottom base (`base`) is
 * not on the default branch any more (it was rewound); `ff` when `tip` descends from `expected`; `merge` with the merged tree when
 * `tip` merges cleanly onto `expected`; `conflict` when not, or when the merge would undo a later change to a PR of `byHand` (by-hand.ts
 * landingTree); `unknown` when git cannot tell (a fetch failed, a commit missing).
 */
type LandingKind = { kind: "landed" | "rewound" | "ff" | "conflict" | "unknown" } | { kind: "merge"; tree: string };
async function landingKind(ctx: PassCtx, base: string, tip: string, expected: string, byHand: readonly CarMember[] = []): Promise<LandingKind> {
  try {
    if (!(await ctx.git.hasCommit(expected))) await ctx.git.fetchMain(ownerOf(ctx.repo), ghNameOf(ctx.repo), await branchOf(ctx.db, ctx.repo));
    const holds = async (a: string, b: string): Promise<boolean> => {
      if (a === b) return true;
      const r = await ctx.git.git(["merge-base", "--is-ancestor", a, b]);
      if (r.code > 1) throw new Error(r.stderr);
      return r.code === 0;
    };
    if (await holds(tip, expected)) return { kind: "landed" };
    if (!(await holds(base, expected))) return { kind: "rewound" };
    const ff = await holds(expected, tip);
    if (ff && !byHand.length) return { kind: "ff" };
    const tree = await landingTree(ctx.git, expected, tip, byHand);
    if (ff && tree !== null) return { kind: "ff" };
    return tree === null ? { kind: "conflict" } : { kind: "merge", tree };
  } catch {
    return { kind: "unknown" };
  }
}

/**
 * Puts back in progress each of the repo's merge checks left as success (src/data/merge/checks.ts openSuccessMergeChecks) whose
 * commit is not on the default branch: no landing in a pass runs now, so none of them is about to be pushed. A commit already on
 * the default branch landed (its PR may only wait for the mirror to show it merged) and is left alone. A write that fails is logged
 * and left for the next pass. `read`: the checks as the pass read them, when nothing it did since changed them.
 */
async function reopenUnlanded(ctx: PassCtx, mainHead: string, read?: MergeCheckRow[]): Promise<void> {
  const open = read ?? await openSuccessMergeChecks(ctx.db, ctx.repo);
  if (!open.length) return;
  const repo = ctx.repo;
  const left: typeof open = [];
  for (const c of open) {
    if (c.head === mainHead) continue;
    // A check that cannot tell (a commit missing from the cache) reopens: an in-progress check on a landed commit is only cosmetic.
    if ((await ctx.git.git(["merge-base", "--is-ancestor", c.head, mainHead])).code === 0) continue;
    left.push(c);
  }
  if (!left.length) return;
  // Taking back AutoCraft's own success is cleanup: no switch holds it.
  const g = await guardRepo(ctx.db, repo, "close-own", "pipeline");
  if ("refused" in g) throw new Error(g.refused);
  const w: Writer = { db: ctx.db, login: ACTOR, ...ctx.deps.writer };
  for (const c of left) {
    if (!(await reopenMergeCheck(ctx.db, w, g, ctx.deps.exec, { repo, number: c.number, head: c.head, details: { unlanded: true } }, ctx.log))) continue;
    ctx.log(`  ${repo}#${c.number}: the "${MERGE_CHECK_NAME}" check was success on ${short(c.head)}, which did not land; put back in progress`);
    await noteTakenBack(ctx.db, ctx.now.toISOString(), { repo, number: c.number });
  }
}

/**
 * Carries out the plan: the fast-forward (or the merge, landingKind), the cars below cancelled and recorded merged, the member events.
 * Returns the train after.
 */
export async function land(ctx: PassCtx, train: Train, plan: LandPlan, green?: ReadonlySet<number>): Promise<Train> {
  if (plan.kind === "none") return train;
  const repo = ctx.repo;
  const stack = stackOf(train);
  const top = plan.kind === "car" ? stack.findIndex((c) => c.id === plan.car) : -1;
  if (plan.kind === "car" && top < 0) return train;
  const cars = plan.kind === "car" ? stack.slice(0, top + 1) : [];
  const byHand = cars.flatMap((c) => c.members.filter((m) => mergedByHand(ctx, m)));
  // A member of a running car lands at its car head although its PR has newer commits (riding.ts carMembers); a car of one is the PR's own head.
  const members: (CarMember & LandMember)[] = plan.kind === "car" ? cars.flatMap((c) => carMembers(c).filter((m) => !mergedByHand(ctx, m))) : [{ number: plan.item.number, head: plan.head, resolved: false }];
  const tip = plan.kind === "car" ? plan.tip : plan.head;
  if (!members.length) {
    ctx.log(`  ${cars[top]!.branch}: every PR up to it was merged on GitHub outside the merge queue; nothing to land`);
    return train;
  }
  // The lowest car above the landing that waits for its triage, or is paused for one. A car below it whose member the landing refuses
  // is left in its car until the triage ends, as pass.ts leftQueue leaves it: rebuilding it would close the triage car. Not under an
  // unstarted moved car whose triage still runs (outside.ts triageMoved), which rebuildUnder rebuilds on top with its triage kept.
  // A car the landing would carry does not count: it is green, or under a green car, so it waits for no verdict any more, and a green
  // car keeps its wait note (only a red car's triage ends it, failure.ts carFixed). `from` indexes `cars`, the bottom of the stack.
  // Nor does one that conflicts with the default branch, or is above one that does: it is rebuilt whatever its triage says (outside.ts conflictAt).
  const conflict = conflictAt(ctx, train);
  const held = stack.slice(0, conflict < 0 ? undefined : conflict).findIndex((c, i) => i > top && heldForTriage(c));
  const keptForTriage = async (from: number, text: string): Promise<boolean> => {
    if (held < 0 || (await triageMoved(ctx, stack[held]!))) return false;
    ctx.log(`  ${cars[from]!.branch}: ${text}; left in its car until the triage of ${stack[held]!.branch} ends`);
    return true;
  };
  if (ctx.dryRun) {
    for (const m of members) await ctx.emit({ kind: "dry-run", item: { repo, number: m.number }, head: m.head, would: `land: the default branch moves from ${short(plan.expected)} to ${short(tip)}` });
    return train;
  }

  const [g, own, branch] = await ctx.db.together(() => Promise.all([guardLand(ctx.db, repo, members, liveOf(ctx.db, ctx.deps.querier)), ownLoginTest(ctx.db, repo), branchOf(ctx.db, repo)]));
  if ("refused" in g) {
    ctx.log(`  ${repo}: not landed: ${g.refused}`);
    // A member that is no longer queued or open at its car head leaves, and the cars from its own are rebuilt without it; under a
    // moved car waiting for its triage they are repacked and the moved car is rebuilt on top, its triage going on (rebuildUnder),
    // as when the next pass finds the member gone (pass.ts leftQueue). Under any other car above the landing that waits for its
    // triage, or is paused for one, its car is left as it is until the triage ends (keptForTriage).
    // One held out of the queue only by a merge pause, a switch among them, an unread check of its head or findings being judged, at its car head (pausedMembers) stays: its car waits for it,
    // and any green car below it lands instead (when `green` is given).
    // `cars` is the bottom of the stack: `from` indexes both.
    const from = g.number === undefined ? -1 : cars.findIndex((c) => c.members.some((m) => m.number === g.number));
    if (from < 0) return train;
    // Merged by hand since the pass read its queue, at its car head: the car lands without it, now or once a pass read the default
    // branch's new head. When the merge onto that head would not keep its change as it is there, it leaves its car.
    // The guard's live read says so, or the mirror when the item core took the PR out of the queue during the pass.
    const refused = strictOf(ctx) ? undefined : cars[from]!.members.find((m) => m.number === g.number && mayStay(cars[from]!, m));
    const merged = !refused || g.mergedHead === refused.head ? refused : (await mergedInMirror(ctx, [refused], await branchOf(ctx.db, repo)))[0];
    if (merged) {
      const what = `  ${cars[from]!.branch}: #${merged.number} was merged on GitHub outside the merge queue`;
      if (await movedOffHead(ctx, plan.expected)) {
        ctx.log(`${what} after the pass read the default branch; the car lands in the next pass`);
        return train;
      }
      const topCar = cars[top]!;
      const here = await ctx.git.haveCar({ id: topCar.id, commit_sha: tip, branch: topCar.branch, fork: topCar.fork });
      if (!here || (await landingKind(ctx, cars[0]!.base, tip, plan.expected, [...byHand, merged])).kind !== "conflict") {
        ctx.log(`${what}; the car lands without it`);
        ctx.byHand = new Map([...(ctx.byHand ?? []), [merged.number, merged.head]]);
        return await land(ctx, train, plan, green);
      }
    }
    // A switch turned off since the pass read which approved versions it holds (adapter.ts ridingEntries): from here on the pass knows
    // this one as paused.
    const rider = cars[from]!.members.find((m) => m.number === g.number && ridesIn(ctx, cars[from]!, m));
    if (g.code === SWITCH_OFF && rider) ctx.paused = new Map([...(ctx.paused ?? []), [rider.number, rider.head]]);
    if (g.code === SWITCH_OFF || (await pausedMembers(ctx, cars[from]!.members)).some((m) => m.number === g.number)) {
      const lower = green ? lowerGreen(cars, from, green) : -1;
      if (lower >= 0) {
        const c = cars[lower]!;
        ctx.log(`  ${cars[from]!.branch}: #${g.number} is held out of the merge queue by a merge pause, an unread check or findings being judged; landing ${c.branch} below it while it waits`);
        return await land(ctx, train, { kind: "car", car: c.id, tip: c.tip, expected: plan.expected, carried: cars.slice(0, lower).map((x) => x.id) }, green);
      }
      ctx.log(`  ${cars[from]!.branch}: #${g.number} is held out of the merge queue by a merge pause, an unread check or findings being judged; the landing waits until it is back in the merge queue`);
      return train;
    }
    if (await keptForTriage(from, `${repo}#${g.number} cannot land`)) return train;
    return await rebuildUnder(ctx, train, from, cars[from]!.base, { text: `${repo}#${g.number} left the merge train: ${g.refused}`, cause: "left" }, { drop: new Set([g.number!]) }, true);
  }

  // A repo that does not require up-to-date branches lands a tip the default branch has moved past with a merge (landingKind). Past
  // the guard, so a repo or Merge train switched off leaves every car as it is, whatever the tip shows.
  let merge: { tree: string } | null = null;
  if (!strictOf(ctx)) {
    if (plan.kind === "car" && !(await ctx.git.haveCar({ id: plan.car, commit_sha: tip, branch: cars[top]!.branch, fork: cars[top]!.fork }))) {
      ctx.log(`  ${cars[top]!.branch}: its tip ${short(tip)} is not in the cache and could not be fetched; waits`);
      return train;
    }
    const k = await landingKind(ctx, plan.kind === "car" ? cars[0]!.base : plan.expected, tip, plan.expected, byHand);
    const what = plan.kind === "car" ? cars[top]!.branch : `${repo}#${plan.item.number}`;
    if (k.kind === "unknown") {
      ctx.log(`  ${what}: ${short(tip)} could not be checked against the default branch at ${short(plan.expected)}; waits`);
      return train;
    }
    if (k.kind === "landed") {
      ctx.log(`  ${what}: the default branch at ${short(plan.expected)} holds ${short(tip)} already; recorded as landed`);
      const at = ctx.now.toISOString();
      const done = plan.kind === "car" ? cars : await openBurst(ctx.db, [{ repo, base: plan.expected, tip, below: null, root: plan.expected, members, state: "checking", summary: SINGLE_NOTE }], at, `train:${repo}:${at}`);
      return await record(ctx, train, done, plan.expected, await movedOff(ctx, members, plan.expected, g.moved), await landingByHand(ctx.db, repo, tip));
    }
    if (plan.kind === "single" && k.kind !== "ff" && k.kind !== "merge") {
      ctx.log(`  ${what}: does not merge onto the default branch at ${short(plan.expected)}; not landed`);
      return train;
    }
    if (k.kind === "rewound") {
      const text = `the default branch at ${short(plan.expected)} no longer holds the base of ${cars[0]!.branch}; rebuilt on it`;
      ctx.log(`  ${text}`);
      return await rebuildUnder(ctx, train, 0, plan.expected, { text, cause: "outside" });
    }
    if (k.kind === "conflict" && byHand.length && await movedOffHead(ctx, plan.expected)) {
      ctx.log(`  ${what}: the default branch moved past ${short(plan.expected)} during the pass; the landing is planned again on its new head`);
      return train;
    }
    if (k.kind === "conflict") return await landBelowConflict(ctx, train, cars, top, plan.expected, green);
    if (k.kind === "merge") merge = { tree: k.tree };
  }

  // A fix-up or CI fix pushing to a member would move its head under the landing: the members' leases are taken in the write that
  // stores its live reads, before anything that lets it go out is read, and held until its record or its end. A push that ended
  // before the take moved the head: the live read of its findings, or the read after the push (movedOff), shows it. A PR that is past
  // the version that lands takes none: work on its newer commits changes nothing of the landing and does not hold it up.
  const leases = leasesOf(ctx.db, members.filter((m) => !g.moved.has(m.number)).map((m) => `pr:${repo}#${m.number}`), ctx.log);
  let roomHeld = false;
  const release = async () => {
    if (roomHeld) { roomHeld = false; freeMergeRoom(members.length); }
    await leases.free();
  };
  try {
    const at = ctx.now.toISOString();
    if (plan.kind === "car" && !(await ctx.git.haveCar({ id: plan.car, commit_sha: tip, branch: cars[top]!.branch, fork: cars[top]!.fork }))) {
      ctx.log(`  ${cars[top]!.branch}: its tip ${short(tip)} is not in the cache and could not be fetched; waits`);
      return train;
    }
    // A writer's changes-requested review keeps a PR out, read live as late as possible. A read that fails leaves the PR's car for
    // the next pass and lands the highest green car below it (when `green` is given), until it failed REVIEW_READ_FAILURES times in a
    // row; then that PR leaves, so the rest lands. So do other reviewers' new open findings that would start a fix-up, read live
    // beside it (src/task/outside.ts): the planner starts it. A failed read of them leaves the car the same way, and after
    // REVIEW_READ_FAILURES failed at the head the PR lands without them; it never leaves for them. The approver's write access is read
    // last, since the landing is pushed as the app and GitHub checks nobody's. A PR that leaves does so as an ejected one does: the
    // cars from its own are rebuilt without it, and a car of one ends. Not under a car held for its triage (keptForTriage): the PR
    // stays in its car and nothing lands until the triage ends.
    const checked = plan.kind === "single" ? plan.item.number : cars[top]!.pr?.number ?? cars[top]!.members[cars[top]!.members.length - 1]!.number;
    const who = merge ? await pipelineActor(ctx.db, repo, ctx.deps.exec, ctx.deps.bot) : null;
    const seen = await liveReads(ctx, members, own, leases);
    if (!leases.held()) { ctx.log(`  ${repo}: a PR in the landing is being worked; not landed this pass`); return train; }
    // Everything else that lets the landing go out is read once GitHub's reads are done, right before the writes begin.
    const readAt = Date.now();
    const [blocks, room, stopped, prev, landed, checkOn] = await ctx.db.together(() => settled([
      landBlocks(ctx, members, seen),
      holdMergeRoom(ctx.db, members.length, ctx.now).then((held) => { roomHeld = held; return held; }),
      landingStopped(ctx.db, g), loadMergeCheck(ctx.db, repo, checked), merge || byHand.length ? storedLanding(ctx.db, repo) : null, mergeCheckOn(ctx.db, repo), readJobRun(ctx.db),
    ]));
    if (stopped) { ctx.log(`  ${repo}: not landed: ${stopped.refused}`); return train; }
    if (!room) { ctx.log(`  ${repo}: the daily merge limit has no room for ${members.length} PRs; waits`); return train; }
    const landing = plan.kind === "car" ? cars : await openBurst(ctx.db, [{ repo, base: plan.expected, tip, below: null, root: plan.expected, members, state: "checking", summary: SINGLE_NOTE }], at, `train:${repo}:${at}`);
    const topCar = landing[landing.length - 1]!;
    /** The top car of a landing that did not go through: a car of one ends, as on every way out of its landing; another only says why it waits. */
    const unlanded = (why: string): CarUpdate => ({ id: topCar.id, at, set: plan.kind === "single" ? { state: "superseded", summary: why.slice(0, 400), rebuildReason: "unlanded" } : { summary: why.slice(0, 400) }, onlyIf: ACTIVE_BATCH });
    if (blocks.unread.size || blocks.out.size) {
      const out = [...blocks.out];
      ctx.log(`  ${repo}: not landed: ${[...out, ...blocks.unread].map(([n, why]) => `#${n} ${why}`).join("; ")}`);
      if (plan.kind === "single") {
        // A read that failed fewer than REVIEW_READ_FAILURES times skips the pass and leaves the car as it is.
        if (!out.length) return train;
        const why = out[0]![1];
        await updateCars(ctx.db, ctx.repo, [unlanded(`not landed: ${why}`)]);
        await ctx.emit({ kind: "left-car", item: { repo, number: plan.item.number }, car: topCar.id, reason: why });
        await ctx.kept?.();
        return train;
      }
      const from = Math.min(...[...blocks.unread.keys(), ...blocks.out.keys()].map((n) => cars.findIndex((c) => c.members.some((m) => m.number === n))));
      if (blocks.unread.size) {
        const lower = green ? lowerGreen(cars, from, green) : -1;
        if (lower < 0) return train;
        const c = cars[lower]!;
        ctx.log(`  landing ${c.branch} below ${cars[from]!.branch} while it waits`);
        await release();
        return await land(ctx, train, { kind: "car", car: c.id, tip: c.tip, expected: plan.expected, carried: cars.slice(0, lower).map((x) => x.id) }, green);
      }
      // As for the guard above: under a moved car waiting for its triage, its triage goes on (rebuildUnder); under any other car
      // above the landing that waits for its triage, the car is left as it is until the triage ends.
      if (await keptForTriage(from, `${out.map(([n]) => `${repo}#${n}`).join(", ")} cannot land`)) return train;
      return await rebuildUnder(ctx, train, from, cars[from]!.base, { text: out.map(([n, why]) => `${repo}#${n} left the merge train: ${why}`).join("; "), cause: "left" }, { drop: new Set(blocks.out.keys()) }, true);
    }
    const w: Writer = { db: ctx.db, login: ACTOR, ...ctx.deps.writer };
    // The merge commit: the default branch's head first, the tip second, dated when a landing of this (expected head, tip) pair was
    // first built (landingTime) or by its newest parent if that is later, so a retry builds the same commit and a new head or tip
    // gets a new time.
    let mergeSha: string | null = null;
    // Stored before a fast-forward too when a member was merged by hand: a landing recorded by a later pass (landedAlready) leaves it out by it.
    const dated = landingTime(landed, plan.expected, tip, at, byHand.map((m) => m.number));
    const save = merge || byHand.length ? dated.save : undefined;
    if (merge) {
      const text = `Merge ${members.map((m) => `#${m.number}`).join(", ")} into ${branch}`;
      try {
        // Never earlier than a parent: a parent's committer date may be ahead of this clock, and the default branch's status takes
        // the commit with the latest committer date as its head. The same pair gives the same date, so a retry builds the same commit.
        const newestParent = Number.parseInt((await ctx.git.fixedDate([plan.expected, tip])).split(" ")[0]!, 10);
        const date = Math.max(Math.floor(Date.parse(dated.at) / 1000), Number.isFinite(newestParent) ? newestParent : 0);
        mergeSha = await ctx.git.mergeCommit(merge.tree, [plan.expected, tip], text, who!, `${date} +0000`);
      } catch (e) {
        ctx.log(`  ${topCar.branch}: the merge commit could not be built: ${String((e as Error).message ?? e).slice(0, 160)}; waits`);
        if (plan.kind === "single") await updateCars(ctx.db, ctx.repo, [unlanded("the car of one did not land")]);
        return train;
      }
    }
    const late = Date.now() - readAt > LANDING_READS_MS ? await landingStopped(ctx.db, g) : null;
    if (late) {
      ctx.log(`  ${repo}: not landed: ${late.refused}`);
      if (plan.kind === "single") await updateCars(ctx.db, ctx.repo, [unlanded("the car of one did not land")]);
      return train;
    }
    // The check a ruleset may require, as success on exactly the tip that lands now (src/merge/check.ts). Without it the landing
    // waits: a refusal of the app's permissions asks a person, any other failure is tried again by the next pass.
    const check = checkOn ? landingCheck(ctx.db, w, g, ctx.deps.exec, prev, { repo, number: checked, head: tip, text: t("AutoCraft's merge train lands this commit"), details: { car: topCar.branch } }) : null;
    // A success left on a tip that did not land would let anyone's merge of that commit through the ruleset: every way out of this
    // call after the post and before a push that went through tries to put the check back in progress. A reopen that fails, or a stop
    // between the post and the push, leaves the success to the status pass (src/merge/check.ts wantedCheck) and to the next pass's landedAlready.
    const reopen = async () => { if (check) await reopenMergeCheck(ctx.db, w, g, ctx.deps.exec, { repo, number: checked, head: tip, prev: check.now(), details: { car: topCar.branch } }, ctx.log); };
    const to = { repo, branch, expected: plan.expected, tip };
    const details = { car: topCar.branch, carried: landing.slice(0, -1).map((c) => c.branch) };
    // The check and the push are one group of writes: what they are about to do is committed before the first, and what became of them
    // is stored with the landing's record. The repo's lane is still this pass's job's, or another job's pass of the repo may run beside
    // it: no write goes out then.
    let laneLost = false;
    const lane = ctx.lane === undefined ? undefined : { holder: ctx.lane, until: new Date(ctx.deps.now().getTime() + MERGE_LANE_LEASE_MS).toISOString(), lost: () => { laneLost = true; } };
    const group = await beginGroup(w, [...(check ? [check.planned] : []), await plannedWrite.land(w, g, { ...to, ...(mergeSha ? { merge: mergeSha } : {}) }, details)],
      landingBegun(ctx.db, repo, { now: at, ...(save ? { landing: save } : {}), ...(check ? { check: check.intent } : {}), ...(lane ? { lane } : {}) }));
    if (laneLost) {
      await endGroup(w, group);
      throw new MergeLaneLost(repo, ctx.lane!, `the landing of ${topCar.branch}`);
    }
    const refused = async (why: string, canClear: boolean): Promise<Train> => {
      try {
        await endGroup(w, group, landingFailed(ctx.db, repo, check?.rows() ?? [], unlanded(`not landed: ${why}`)));
      } finally {
        // Also after a post that failed: GitHub may have taken the success before the failure.
        await reopen();
      }
      for (const m of members) await ctx.emit({ kind: "refused", item: { repo, number: m.number }, head: m.head, reason: why, canClear, main: plan.expected, batch: topCar.id });
      return train;
    };
    const posted = check ? await inGroup(group, check.post) : null;
    if (posted && !posted.ok) {
      const why = `the "${MERGE_CHECK_NAME}" check could not be posted: ${posted.reason}`;
      ctx.log(`  ${topCar.branch}: not landed: ${why}`);
      return await refused(why, !posted.denied);
    }
    let r: Awaited<ReturnType<typeof ghFastForward>>;
    try {
      for (const m of members) await ctx.emit({ kind: "merge-started", item: { repo, number: m.number }, head: m.head, call: { by: "batch", batch: topCar.id } });
      // Written before the push they name (I2), and with them all that was told of these PRs before.
      await ctx.applied?.();
      r = await inGroup(group, () => mergeSha ? ghMergeLanding(w, g, ctx.git, { ...to, merge: mergeSha }, details) : ghFastForward(w, g, ctx.git, to, details));
    } catch (e) {
      await endGroup(w, group, landingFailed(ctx.db, repo, check?.rows() ?? [])).catch((x: unknown) => ctx.log(`  ${topCar.branch}: its GitHub writes were not recorded: ${String((x as Error).message ?? x).slice(0, 160)}`));
      await reopen();
      throw e;
    }
    if (r.code !== 0) {
      const rules = ruleRefusal(`${r.stderr}\n${r.stdout}`);
      const why = (rules ?? (r.stderr || r.stdout).replace(/\s+/g, " ").trim()).slice(0, 300) || `exit code ${r.code}`;
      ctx.log(`  ${topCar.branch}: not landed: ${why}`);
      // A push the rules refuse waits for a person: each PR asks, leaves the queue and so its car, and is not landed again until a
      // yes, a new head or a move of the default branch (src/item/facts.ts). Any other refusal (the default branch moved, GitHub or
      // the network) is read again by the next pass, which sees the new head as an outside push if it moved.
      return await refused(why, !(rules !== null || PERSON_REFUSAL.test(why)));
    }
    ctx.log(mergeSha
      ? `merge ${repo}: ${short(tip)} merged onto the default branch at ${short(plan.expected)} as ${short(mergeSha)} (${landing.map((c) => c.branch).join(", ")})`
      : `merge ${repo}: the default branch fast-forwarded to ${short(tip)} (${landing.map((c) => c.branch).join(", ")})`);
    return await record(ctx, train, landing, mergeSha ?? tip, await movedOff(ctx, members, mergeSha ?? tip, g.moved), new Set(byHand.map((m) => m.number)), { w, group, rows: check?.rows() ?? [], leases });
  } finally {
    await release();
  }
}

/**
 * The landing of car `cars[top]` (the bottom of the stack up to it) whose tip does not merge onto the default branch at `expected`, in
 * a repo that does not require up-to-date branches, when the pass's own check did not find it (it could not tell, or a PR was merged by
 * hand since): the highest green car below it whose tip still lands (landingKind) lands first. The cars left, or with no such car
 * the whole stack, are then checked as after an outside push (acceptOutside): the cars below the conflict keep their CI, and the
 * train is rebuilt when none of them has anything to land. A lower landing that does not go through changes nothing: the next pass
 * plans again.
 */
async function landBelowConflict(ctx: PassCtx, train: Train, cars: readonly Car[], top: number, expected: string, green?: ReadonlySet<number>): Promise<Train> {
  const why = `${cars[top]!.branch} no longer merges onto the default branch at ${short(expected)}`;
  for (let i = top - 1; green && i >= 0; i--) {
    const c = cars[i]!;
    if (c.state !== "open" || !green.has(c.id) || c.tip === c.base) continue;
    if (!(await ctx.git.haveCar({ id: c.id, commit_sha: c.tip, branch: c.branch, fork: c.fork }))) continue;
    const k = await landingKind(ctx, cars[0]!.base, c.tip, expected, cars.slice(0, i + 1).flatMap((x) => x.members.filter((m) => mergedByHand(ctx, m))));
    if (k.kind !== "ff" && k.kind !== "merge") continue;
    ctx.log(`  ${why}; ${c.branch} below it lands first`);
    const after = await land(ctx, train, { kind: "car", car: c.id, tip: c.tip, expected, carried: cars.slice(0, i).map((x) => x.id) }, green);
    if (!after.main || after.main.sha === train.main?.sha) return after;
    return await acceptOutside(ctx, after, after.main.sha);
  }
  ctx.log(`  ${why}`);
  return await acceptOutside(ctx, train, expected);
}

/** The members that leave the train and why (`out`), and those one of whose reads failed, so their cars wait for the next pass (`unread`). */
type LandBlocks = { out: Map<number, string>; unread: Map<number, string> };

/** Every one of `ps` once all have settled, so that what one took (the day's room) is known, to be given back, also when another failed. */
async function settled<T extends readonly unknown[]>(ps: readonly [...T]): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  const all = await Promise.allSettled(ps);
  for (const x of all) if (x.status === "rejected") throw x.reason;
  return all.map((x) => (x as PromiseFulfilledResult<unknown>).value) as never;
}

/** The write access to `repo` of each of `logins`, by lower-cased login (src/remote/permission.ts freshWrite), each checked once. */
const writeChecks = async (db: Db, logins: Iterable<string>, repo: string, permission?: PermissionFn): Promise<Map<string, WriteCheck>> =>
  new Map(await Promise.all([...new Map([...logins].map((l) => [l.toLowerCase(), l]))].map(async ([key, login]) => [key, await freshWrite(db, login, repo, permission)] as const)));

/**
 * What GitHub says of a member right before the push: `out`, why it leaves; `unread`, what could not be read, so its car waits for the
 * next pass; else `open`, the open outside findings it would land with (none when they stay unread and it lands without them).
 */
type LiveReading = { out: string } | { unread: string } | { open: OutsideRef[] };

/**
 * Each member's live review read (src/merge/changes-requested.ts readReviews), with the reviewer's own later instructions on
 * the item from the queue, then its live read of other reviewers' open findings (src/task/outside.ts fetchOutside). Once every member is
 * read, all of it is stored in one write, which takes the members' leases (`leases`), and each item is told of an outside reading with open
 * findings, or that is not the one stored before (ItemEvent `outside-read`), so the findings it lands with are named. A member leaves when a writer's review holds it or its review
 * reads failed REVIEW_READ_FAILURES times in a row; one whose read failed fewer times, or found the PR at another head, waits. A member
 * whose outside reads failed REVIEW_READ_FAILURES times at its head lands without them. When GitHub's rate limit holds back a read, what was read
 * until then is stored and told, and its error is thrown.
 * A member its car keeps although its PR was pushed to (`car`) is judged by the findings on the version that lands (discussion.ts
 * versionOf), as they stood when it began to ride (ItemRow.mergeRiding). That reading says nothing of the PR's head, so it is not
 * stored or told. A push the item core has not taken in yet leaves the member for the next pass. The items of such members are read
 * once, none when there is none.
 */
async function liveReads(ctx: PassCtx, members: readonly (CarMember & LandMember)[], own: (login: string | null) => boolean, leases: Leases): Promise<Map<number, LiveReading>> {
  const { db, repo } = ctx;
  const q = ctx.deps.querier;
  const instructed = new Map([...ctx.queue, ...(ctx.riding?.values() ?? [])].map((w) => [w.item.number, w.instructed]));
  const reads: LandingReads = { repo, at: ctx.now.toISOString(), gates: [], gatesFailed: [], outside: [], outsideFailed: [] };
  const out = new Map<number, LiveReading>();
  const read: { m: CarMember & LandMember; at: string; pr: LivePr }[] = [];
  const failed = new Map<number, { error: string; moved?: true }>();
  let limit: { error: unknown } | null = null;
  try {
    for (const m of members) {
      const reviews = await readReviews(q, repo, m.number, ctx.log, true);
      if (!reviews) { reads.gatesFailed.push(m.number); continue; }
      reads.gates.push(gateRow(repo, m.number, reviews, reads.at));
      const by = heldBy(reviews, instructed.get(m.number) ?? new Map());
      if (by.length) { out.set(m.number, { out: heldReason(by) }); continue; }
      const item = { repo, number: m.number };
      // Each reading's own time: a reading taken since the pass started would replace one stamped with the pass's (outsideReadRows).
      const at = ctx.deps.now().toISOString();
      const o = await fetchOutside(q, item, m.head, isRateLimited, m.car !== undefined);
      if (o.ok) { read.push({ m, at, pr: o.pr }); continue; }
      failed.set(m.number, o);
      if (!o.moved) reads.outsideFailed.push({ item, head: m.head, at });
    }
  } catch (error) {
    limit = { error };
  }
  const movedTo = (f: { m: CarMember; pr: LivePr }): string | null => (f.pr.headRefOid && f.pr.headRefOid !== f.m.head ? f.pr.headRefOid : null);
  const pushed = read.filter((f) => movedTo(f) !== null || ctx.riding?.get(f.m.number)?.head === f.m.head);
  const rows = pushed.length ? await loadItemRows(db, pushed.map((f) => ({ repo, number: f.m.number }))) : new Map<string, ItemRow>();
  const fetched: { m: CarMember; at: string; pr: LivePr; rides: boolean }[] = [];
  for (const f of read) {
    const { m, at, pr } = f;
    const ride = rideOf(rows.get(itemId({ repo, number: m.number })), m), now = movedTo(f);
    if (ride) fetched.push({ m, at, rides: true, pr: await versionOf(pr, versionIn(ctx, ride, now)) });
    else if (now === null) fetched.push({ m, at, rides: false, pr });
    else failed.set(m.number, { error: `GitHub gave head ${short(now)}, not ${short(m.head)}`, moved: true });
  }
  for (const [i, r] of (await outsideOpen(db, repo, fetched.map((f) => f.pr), own)).entries()) {
    const { m, at, rides } = fetched[i]!;
    if (r.held) { limit ??= { error: new Error(r.held) }; continue; }
    if (!rides) reads.outside.push({ item: { repo, number: m.number }, head: m.head, open: r.open, at });
    out.set(m.number, { open: r.open });
  }
  const stored = await saveLandingReads(db, reads, leases.take);
  const news = reads.outside.filter((o) => o.open.length > 0 || stored.news.has(o.item.number)).map((o) => ({ item: o.item, at: o.at, kind: "outside-read" as const, head: o.head, readAt: o.at }));
  if (news.length) await (ctx.deps.tell ?? ((events) => emitTogether(db, events)))(news).catch((e: unknown) => ctx.log(`  ${repo}: the outside readings were not told to the items: ${e instanceof Error ? e.message : String(e)}`));
  if (limit) throw limit.error;
  for (const [number, n] of stored.gates) out.set(number, n >= REVIEW_READ_FAILURES ? { out: `its reviews could not be read from GitHub ${n} times in a row` } : { unread: "its reviews could not be read" });
  for (const [number, f] of failed) {
    const n = stored.outside.get(number) ?? 0;
    if (f.moved || n < REVIEW_READ_FAILURES) { out.set(number, { unread: "its outside review findings could not be read" }); continue; }
    ctx.log(`  ${repo}#${number}: its outside review findings could not be read ${n} times in a row (${f.error}); it lands without them`);
    out.set(number, { open: [] });
  }
  return out;
}

/** The riding version `ride` as versionOf judges the discussion on it; `now`: the newer head GitHub shows. */
function versionIn(ctx: PassCtx, ride: MergeRiding, now: string | null): Version {
  const open = new Set(ride.outside?.open ?? []);
  return {
    head: ride.head, at: ride.at, newer: now === null ? ride.newer : [...ride.newer, now],
    // The cache holds every commit of a version that lands: the car's tip is on it. A check that fails counts the commit in.
    within: async (commit) => (await ctx.git.hasCommit(commit)) && (await ctx.git.git(["merge-base", "--is-ancestor", commit, ride.head])).code !== 1,
    closed: (id, posted) => ride.outside !== null && readCovers(ride.outside.at, posted) && !open.has(id),
  };
}

/**
 * What stands against landing `members`, from their live reads (`seen`) and the items as they are now, in two rounds over the members.
 * First the live reads, and an open finding that is fresh (freshOutside) and would start a fix-up, by the planner's own rule (outsideLeft): the
 * member leaves. Then, for the members left, whether each one's approver, as the item has them now, still has write access to the repo
 * (writeChecks). A member leaves when GitHub answered that they do not, or an operator lowered, demoted or removed them (the item asks for a new approval, MergeFacts.approverCanWrite)
 * or when its approval is gone. One whose approver's access could not be read holds its car, and leaves once
 * APPROVER_READ_FAILURES reads in a row failed, counted once per APPROVER_READ_WINDOW_MS: its item then reads it again on a backoff
 * (MergeFacts.approverUnread) and asks nobody. A read GitHub's rate limit held back counts no failure. The automatic merge rule's
 * approval has no approver. A version that rides after a push is judged with the approval it was given (mergeRowAt).
 */
async function landBlocks(ctx: PassCtx, members: readonly (CarMember & LandMember)[], seen: ReadonlyMap<number, LiveReading>): Promise<LandBlocks> {
  const { db, repo } = ctx;
  const b: LandBlocks = { out: new Map(), unread: new Map() };
  const keys = members.map((m) => ({ repo, number: m.number }));
  const found = keys.filter((k) => { const r = seen.get(k.number); return !!r && "open" in r && r.open.length > 0; });
  // The approvers as the pass read its queue, checked in the wave that reads the items; one the item names now and it did not is checked after it.
  const approvers = [...ctx.queue, ...(ctx.riding?.values() ?? [])].flatMap((w) => { const r = seen.get(w.item.number); return w.approver && r && "open" in r ? [w.approver] : []; });
  const [rows, gates, checks, holds, tasks] = await db.together(() => Promise.all([
    loadItemRows(db, keys), loadGates(db, keys), writeChecks(db, approvers, repo, ctx.deps.permission),
    found.length ? fixHoldsOf(ctx, found) : null, found.length ? allTasksOf(db, found) : null,
  ]));
  const rowOf = (m: CarMember & LandMember): ItemRow | undefined => { const row = rows.get(itemId({ repo, number: m.number })); return mergeRowAt(row, m.head, m.car) ?? row; };
  for (const m of members) {
    const r = seen.get(m.number)!;
    if ("out" in r) { b.out.set(m.number, r.out); continue; }
    if ("unread" in r) { b.unread.set(m.number, r.unread); continue; }
    const row = rowOf(m);
    // On a version that rides, only what was settled and tried before it began to counts: later work is on the newer commits.
    const ride = rideOf(rows.get(itemId({ repo, number: m.number })), m);
    const fresh = ride ? r.open.filter((f) => !ride.settled.some((x) => x.id === f.id && x.at >= f.at)) : row?.approved ? freshOutside(r.open, row.parts) : [];
    if (!row?.approved || !fresh.length) continue;
    const tried = (tasks!.get(itemId(row.item)) ?? []).filter((x) => !ride || x.createdAt < ride.since);
    if (!outsideLeft({ fresh, tasks: tried, approvedAt: row.approved.at, head: m.head, ...holds!(row) })) b.out.set(m.number, "new outside review findings wait for a fix-up");
  }

  const left = members.filter((m) => !b.out.has(m.number) && !b.unread.has(m.number));
  const loginOf = (m: CarMember & LandMember): string | null => { const row = rowOf(m); return row?.approved ? runsAs(row) : null; };
  const others = left.flatMap((m) => { const l = loginOf(m); return l !== null && !checks.has(l.toLowerCase()) ? [l] : []; });
  for (const [login, w] of others.length ? await db.together(() => writeChecks(db, others, repo, ctx.deps.permission)) : []) checks.set(login, w);
  const checkOf = (login: string): WriteCheck => checks.get(login.toLowerCase())!;
  const outages = left.flatMap((m) => { const l = loginOf(m); const w = l === null ? null : checkOf(l); return l !== null && w && w.kind !== "yes" && w.kind !== "no" && !w.limited ? [{ login: l, repo }] : []; });
  const known = outages.length ? await loadPermissions(db, outages) : new Map<never, never>();
  const counted: { number: number; failures: number }[] = [], read: number[] = [];
  for (const m of left) {
    const row = rowOf(m);
    if (!row?.approved) { b.out.set(m.number, "it is no longer approved for merge"); continue; }
    const login = runsAs(row);
    if (login === null) continue;
    const w = checkOf(login);
    const gate = gates.get(`${repo}#${m.number}`);
    if (w.kind === "yes" || w.kind === "no") {
      if (Number(gate?.approver_failures ?? 0) > 0) read.push(m.number);
      if (w.kind === "no") b.out.set(m.number, `its approver ${login} has no write access to the repo any more`);
      continue;
    }
    ctx.log(`  ${repo}#${m.number}: the write access of its approver ${login} could not be read (${w.why.replace(/\s+/g, " ").slice(0, 200)})`);
    let failures = 0;
    if (!w.limited) {
      const checkedAt = known.get(permKey(login, repo) as never)?.source?.checkedAt;
      const f = approverFailures(gate, ctx.now.toISOString(), checkedAt && Date.parse(checkedAt) > Date.parse(row.approved.at) ? checkedAt : row.approved.at, APPROVER_READ_WINDOW_MS);
      if (f.counted) counted.push({ number: m.number, failures: f.failures });
      failures = f.failures;
    }
    if (failures >= APPROVER_READ_FAILURES) b.out.set(m.number, `the write access of its approver ${login} could not be read ${failures} times in a row`);
    else b.unread.set(m.number, `the write access of its approver ${login} could not be read`);
  }
  await saveApproverReads(db, repo, { failed: counted, read, at: ctx.now.toISOString() });
  return b;
}

/**
 * Whether a switch pauses the outside fix-ups of an item of `items`, all of the pass's repo (outsideFixesPaused), from the switches read once, and
 * whether AutoCraft cannot push to its branch (pushDenied), from the mirror as the item's facts read it.
 */
async function fixHoldsOf(ctx: PassCtx, items: readonly ItemKey[]): Promise<(row: ItemRow) => { fixesOff: boolean; pushDenied: boolean }> {
  const [tracked, cfg, prs] = await Promise.all([loadTrackedRepos(ctx.db, [ctx.repo]), readConfig(ctx.db, [SETTINGS.pipelineEnabled.name, SETTINGS.pipelineLogin.name]), loadPrMirror(ctx.db, [...items])]);
  const repo = tracked.get(ctx.repo);
  const o = { enabled: repo?.enabled !== false, pipelineOn: cfg.pipelineEnabled, fixOn: repoGates(repo).fix };
  return (row) => {
    const pr = prs.get(itemId(row.item));
    const atHead = pr?.checks?.head_oid === pr?.item.head_oid ? pr?.checks : undefined;
    return {
      fixesOff: outsideFixesPaused({ ...o, automatic: automatic(row) }),
      pushDenied: !!pr && pushDenied({
        fork: isFork({ repo: ctx.repo, head_repo: pr.item.head_repo }), maintainerCanModify: !!(atHead ?? pr.item).maintainer_can_modify, ownHead: ownHeadRepo(ctx.repo, pr.item.head_repo, cfg.pipelineLogin),
      }),
    };
  };
}

/**
 * The members GitHub shows at another head after the push, with that head (pushed to while their car ran, or between guardLand and the
 * fast-forward): their commits up to the landed head are on the default branch, the newer ones are not. A PR GitHub shows merged, or
 * still at the landed head (it marks it merged shortly), landed; so does one whose read failed, which the sweep and the mirror revive
 * if GitHub keeps it open, and one at another head that the landed commit `sha` holds. A failed read lands none that `known` has: the PRs seen at another head before the push, with that head when it was read.
 * One read of all of them; the members at another head are read again with their checks, which stores their new heads.
 * The reads go through the client for reads after a push (`afterLanding`), which the pass's reserve does not hold back: only
 * GitHub's own limit fails them.
 */
async function movedOff(ctx: PassCtx, members: readonly CarMember[], sha: string, known: ReadonlyMap<number, string | null> = new Map()): Promise<Map<number, string | null>> {
  const querier = ctx.deps.afterLanding ?? ctx.deps.querier;
  const live = liveOf(ctx.db, querier);
  const out = new Map<number, string | null>(known);
  let heads: Awaited<ReturnType<NonNullable<typeof live.heads>>>;
  // A head the landed commit holds (the author took commits back) has nothing that did not land.
  const holds = async (head: string): Promise<boolean> => (await ctx.git.hasCommit(head).catch(() => false)) && (await ctx.git.git(["merge-base", "--is-ancestor", head, sha])).code === 0;
  try { heads = await live.heads!(ctx.repo, members.map((m) => m.number)); } catch { return out; }
  for (const m of members) {
    const r = heads.get(m.number);
    if (!r) continue;
    if (r.state === "MERGED" || r.head === m.head || await holds(r.head)) out.delete(m.number);
    else out.set(m.number, r.head);
  }
  if (out.size) await refreshChecks(ctx.db, querier, ctx.repo, [...out.keys()]).catch(() => null);
  return out;
}

/**
 * Records `landing` (bottom first) as landed at `sha`: the train's mark and each car merged with its members, in one write (so a stop
 * before it leaves the old mark and the cars for `landedAlready`), with what `end`, the group of the landing's GitHub writes, has to
 * record and the release of the members' leases; then a `merged` event per member, and the runs still going of the cars below the top cancelled. A member in
 * `moved` (its PR has newer commits, movedOff) is not recorded merged: the audit log and its `left-car` event say which version
 * landed, the PR stays open, and the item core goes on at its new head. A member in `byHand` landed on its own before: it gets no record or event, and a car with no other member ends without one.
 */
async function record(ctx: PassCtx, train: Train, landing: readonly Car[], sha: string, moved: ReadonlyMap<number, string | null> = new Map(), byHand: ReadonlySet<number> = new Set(), end?: { w: Writer; group: WriteGroup; rows: AlongWrite["statements"]; leases: Leases }): Promise<Train> {
  const repo = ctx.repo;
  const at = ctx.now.toISOString();
  const mark: MainMark = { sha, by: "train", at };
  const nothing = (c: Car): boolean => c.members.length > 0 && c.members.every((m) => byHand.has(m.number));
  const landed: Landed = {
    repo, at, mainSha: sha, runId: `train:${repo}:${at}`, by: ACTOR, mark, byHand: [...byHand],
    cars: landing.filter((c) => !nothing(c)).map((c) => ({ car: c.id, members: c.members.filter((m) => !moved.has(m.number) && !byHand.has(m.number)).map((m) => ({ number: m.number, head: m.head })) })),
    versions: landing.flatMap((c) => c.members.filter((m) => moved.has(m.number) && !byHand.has(m.number)).map((m) => ({ car: c.id, number: m.number, head: m.head, now: moved.get(m.number) ?? null }))),
    ended: landing.filter(nothing).map((c) => ({ id: c.id, at, set: { state: "superseded", summary: "its pull requests were merged on GitHub outside the merge queue" }, onlyIf: ACTIVE_BATCH })),
  };
  if (end) {
    const { write, after } = carsLanded(ctx.db, landed);
    await endGroup(end.w, end.group, { ...write, statements: [...write.statements, ...end.rows, ...end.leases.end] });
    end.leases.released();
    await after();
  } else await recordCarsLanded(ctx.db, landed);
  for (const c of landing) {
    for (const m of c.members) {
      if (byHand.has(m.number)) continue;
      const now = moved.get(m.number);
      if (now === undefined) await ctx.emit({ kind: "merged", item: { repo, number: m.number }, head: m.head, sha, by: null });
      else {
        ctx.log(`  ${repo}#${m.number}: the approved version ${short(m.head)} is on the default branch; the newer commits${now ? ` up to ${short(now)}` : ""} are not, and the PR stays open`);
        const ride = ctx.riding?.get(m.number);
        await ctx.emit({ kind: "left-car", item: { repo, number: m.number }, car: c.id, reason: `the newer commits${now ? ` up to ${short(now)}` : ""} are not merged and stay open in the pull request`, landed: { head: m.head, sha, base: landing[0]!.base, ...(ride?.car === c.id && ride.head === m.head ? { ride: ride.ride } : {}) } });
      }
    }
  }
  await ctx.kept?.({ write: true });
  await cancelRuns(ctx, landing.slice(0, -1));
  const gone = new Set(landing.map((c) => c.id));
  return { ...train, main: mark, cars: train.cars.filter((c) => !gone.has(c.id)) };
}

/** Cancels the runs of `cars` still going, in one go where the CI side can (CarCi.startAll). A failure is only logged. */
async function cancelRuns(ctx: PassCtx, cars: readonly Car[]): Promise<void> {
  if (!cars.length) return;
  const all = ctx.ci.startAll ? [async () => { await ctx.ci.startAll!([], { cancel: cars }); }] : cars.map((c) => async () => { await ctx.ci.cancel(c); });
  for (const [i, cancel] of all.entries()) {
    try { await cancel(); } catch (e) { ctx.log(`  ${all.length > 1 ? cars[i]!.branch : cars.map((c) => c.branch).join(", ")}: runs not cancelled: ${String((e as Error).message ?? e).slice(0, 160)}`); }
  }
}

// The approved version of a PR that stays in its merge car after someone pushed newer commits (ItemRow.mergeRiding). The car's CI
// tests exactly that version, so the push takes nothing from what was approved: the car goes on and lands it, and the PR stays open
// with the newer commits, which are reviewed at once and land through a car of their own.
import { settledFindings } from "../task/outside.ts";
import type { Task, TaskSpec } from "../task/contract.ts";
import { sameApproval, type By, type Facts, type ItemRow, type MergeLanded, type MergeRiding, type Next, type Part } from "./contract.ts";

type PrFacts = Extract<Facts, { kind: "pr" }>;

/** The newer heads a ride keeps; a finding on one past them counts as the riding version's, which only holds its landing back. */
const NEWER_MAX = 50;

/**
 * The version of the PR that rides in its car after this step's events, or null. `original`: the row before the step; `f`: the facts
 * next() reads, with the step's events in their row; `pushed`: whether the step holds someone else's push; `approval`: the approval
 * the row had, as the step's events left it, or null when they withdrew it or gave another in its place. Pure.
 *
 * It starts when the head moved by someone else's push from the head the PR was queued at (or was held at by a merge pause that still
 * holds; the landing's guard refuses the merge while it does; or that its car is landing), in a car that may keep it (MergeFacts.batch `keeps`). It ends once the
 * car landed or ended, and with whatever takes a PR out of its car at an unmoved head: a hold, release or close, the approval gone or
 * its giver's write access lost, an approval other than the one it rides on, a draft, another base branch, a writer's
 * changes-requested review, an item it waits for. What the reviews of the newer commits say does not end it: they judge another
 * version, and no verdict on them, malicious ones too, changes what was approved. A person who takes over the automatic rule's
 * approval takes over the ride's with it. A question a runner answers and the PR's own CI at a newer head do not end it either.
 * ridesOn has what is left: work or a full review a person asks for on the riding version, and a new failure of its own CI.
 */
export function ridingOf(original: ItemRow, f: Facts, pushed: boolean, approval: By | null): MergeRiding | null {
  if (f.kind !== "pr") return null;
  const { row, github: gh, merge } = f;
  const car = merge.batch;
  if (!car?.keeps) return null;
  const rode = row.mergeRiding ?? rideStart(original, f, pushed);
  // An approval changed outside this step (a writer that does not know the mark) or in it withdraws the one the version rides on.
  if (!rode || !approval || !sameApproval(rode.approved, original.approved)) return null;
  const ride = sameApproval(rode.approved, approval) ? rode : { ...rode, approved: approval };
  if (ride.car !== car.id || ride.head !== car.head) return null;
  if (gh.state !== "open" || gh.draft || gh.base !== gh.defaultBranch) return null;
  if (row.parked || row.goal !== "merge" || !row.approved) return null;
  if (merge.changesRequested || merge.reviewsUnread || !merge.approverCanWrite || merge.approverUnread) return null;
  if ((f.links?.waitsOn ?? []).some((l) => l.hold && l.state !== "merged")) return null;
  const newer = [gh.head, gh.checksHead, f.review.headLeft].filter((h): h is string => !!h && h !== ride.head && !ride.newer.includes(h));
  return newer.length ? { ...ride, newer: [...ride.newer, ...newer].slice(-NEWER_MAX) } : ride;
}

function rideStart(original: ItemRow, f: PrFacts, pushed: boolean): MergeRiding | null {
  // A PR held at unread pins alone never starts: whether that head's pins hold its merge is not known.
  // While its car lands, the merge call holds the queue mark; a hold or a question during the call took the PR out of its car.
  const call = original.state === "working" ? original.mergeStarted : null;
  const landing = call?.call.by === "batch" && call.call.batch === f.merge.batch?.id ? { head: call.head, at: call.at } : null;
  const at = original.mergeQueued ?? (f.paused.merge ? original.mergePaused : null) ?? landing;
  if (!at || !original.approved || !f.merge.batch) return null;
  // The push may show first in a newer read of the PR's checks or in a run's own read, before the mirror has the new head. Else it is
  // someone else's by its event or because no review accepted it: AutoCraft's own pushes reach the head from an accepted one.
  const moved = at.head === f.github.head ? f.github.checksHead !== undefined || !!f.review.headLeft : pushed || !f.review.headAccepted;
  if (!moved) return null;
  const read = f.review.outsideReading;
  return {
    car: f.merge.batch.id, head: at.head, at: at.at, approved: original.approved, since: f.now,
    settled: settledFindings(original.parts), outside: read?.head === at.head ? { at: read.at, open: read.open } : null, newer: [], listed: listedIn(original.parts),
  };
}

const listedIn = (parts: readonly Part[]): Part[] => parts.filter((p) => p.state === "listed");

/**
 * ItemRow.mergeLanded once car `car` landed the approved version `l`: by the ride in that car, the row's own or, when the row lost it
 * before it heard of the landing (closed meanwhile), the train's. With neither, the push came during the landing and nothing on the
 * row is of the newer commits yet.
 */
export function landedOf(row: ItemRow, car: number, l: { head: string; sha: string; base: string; ride?: MergeRiding }, at: string): MergeLanded {
  const ride = row.mergeRiding?.car === car && row.mergeRiding.head === l.head ? row.mergeRiding : l.ride;
  const { approved, since, newer, listed } = ride ?? { approved: row.approved, since: at, newer: [], listed: listedIn(row.parts) };
  return { head: l.head, sha: l.sha, base: l.base, at, approved, since, newer, listed };
}

/**
 * Whether task `t` read or made the landed version or one before it: it covers that head, or it was made before the newer commits and
 * covers none of them.
 */
export function ofLanded(l: MergeLanded, t: Pick<Task, "pushedHead" | "headAtStart" | "result" | "createdAt">): boolean {
  const covers = t.pushedHead ?? t.result?.steeredTo ?? t.headAtStart;
  return covers === l.head || (t.createdAt < l.since && !(covers && l.newer.includes(covers)));
}

/**
 * Whether `ride` goes on once next() gave `n`: until the PR is queued at the riding head again, whose queue mark then takes over, or,
 * with the PR's own head back at the riding one, until a person asks for work on it or for a full review before its merge
 * (`asksReview`), or its own CI fails there with something new (`ciFailed`, next.ts newOwnFailure), as for any PR in a car. While the
 * PR's own head is another one, such work, such a review and that CI are on the newer commits. `before` and `row`: the item before and
 * after the step's events; `asked`: the tasks they gave it; `said`: whether one of them is a person's command or answer. The author
 * putting the branch back to the riding head ends nothing by itself, nor does a review AutoCraft starts there.
 */
export function ridesOn(ride: MergeRiding, f: Facts, n: Next, o: { before: ItemRow; row: ItemRow; asked: readonly TaskSpec[]; asksReview: boolean; said: boolean; ciFailed: boolean }): boolean {
  if (n.type === "merge" || f.kind !== "pr") return false;
  if (f.github.head !== ride.head) return true;
  return !o.ciFailed && !(o.said && (o.asksReview || worksOn(o.before, o.row, o.asked)));
}

/** Whether a person's command or answer that made `row` of `before` asks for a change of the PR: a push, a fix of a part, an update, or something of the author. */
function worksOn(before: ItemRow, row: ItemRow, asked: readonly TaskSpec[]): boolean {
  const had = new Set(before.requests.map((r) => JSON.stringify(r)));
  const planned = new Set(before.parts.filter((p) => p.state === "planned").map((p) => p.n));
  return asked.some((t) => t.pushes) || row.requests.some((r) => r.pushes && !had.has(JSON.stringify(r))) || row.parts.some((p) => p.state === "planned" && !planned.has(p.n))
    || (!!row.updateFirst && row.updateFirst.key !== before.updateFirst?.key) || (!!row.authorAsk && row.authorAsk.at !== before.authorAsk?.at);
}

// The approved version of a PR that stays in its merge car after someone pushed newer commits (ItemRow.mergeRiding). The car's CI
// tests exactly that version, so the push takes nothing from what was approved: the car goes on and lands it, and the PR stays open
// with the newer commits, which are reviewed at once and land through a car of their own.
import { settledFindings } from "../task/outside.ts";
import type { TaskSpec } from "../task/contract.ts";
import { type Facts, type ItemRow, type MergeRiding, type Next } from "./contract.ts";

type PrFacts = Extract<Facts, { kind: "pr" }>;

/** The newer heads a ride keeps; a finding on one past them counts as the riding version's, which only holds its landing back. */
const NEWER_MAX = 50;

/**
 * The version of the PR that rides in its car after this step's events, or null. `original`: the row before the step; `f`: the facts
 * next() reads, with the step's events in their row; `pushed`: whether the step holds someone else's push. Pure.
 *
 * It starts when the head moved by someone else's push from the head the PR was queued at (or was held at by a merge pause that still
 * holds; the landing's guard refuses the merge while it does), in a car that may keep it (MergeFacts.batch `keeps`). It ends once the
 * car landed or ended, and with whatever takes a PR out of its car at an unmoved head: a hold, release or close, the approval gone or
 * its giver's write access lost, a draft, another base branch, a writer's changes-requested review, an item it waits for. What
 * the reviews of the newer commits say does not end it: they judge another version, and no verdict on them, malicious ones too, changes what was approved. ridesOn has
 * the one case left: work a person asks for on the riding version.
 */
export function ridingOf(original: ItemRow, f: Facts, pushed: boolean): MergeRiding | null {
  if (f.kind !== "pr") return null;
  const { row, github: gh, merge } = f;
  const car = merge.batch;
  if (!car?.keeps) return null;
  const ride = row.mergeRiding ?? rideStart(original, f, pushed);
  if (!ride || ride.car !== car.id || ride.head !== car.keeps) return null;
  if (gh.state !== "open" || gh.draft || gh.base !== gh.defaultBranch) return null;
  if (row.parked || row.goal !== "merge" || !row.approved) return null;
  // A new approval that asks for a full review first withdraws the one before it.
  if (row.fullReview && row.approved.at > ride.approved.at) return null;
  if (merge.changesRequested || merge.reviewsUnread || !merge.approverCanWrite || merge.approverUnread) return null;
  if ((f.links?.waitsOn ?? []).some((l) => l.hold && l.state !== "merged")) return null;
  const newer = [gh.head, gh.checksHead, f.review.headLeft].filter((h): h is string => !!h && h !== ride.head && !ride.newer.includes(h));
  return newer.length ? { ...ride, newer: [...ride.newer, ...newer].slice(-NEWER_MAX) } : ride;
}

function rideStart(original: ItemRow, f: PrFacts, pushed: boolean): MergeRiding | null {
  // A PR held at unread pins alone never starts: whether that head's pins hold its merge is not known.
  const at = original.mergeQueued ?? (f.paused.merge ? original.mergePaused : null);
  if (!at || !original.approved || !f.merge.batch) return null;
  // The push may show first in a newer read of the PR's checks or in a run's own read, before the mirror has the new head. Else it is
  // someone else's by its event or because no review accepted it: AutoCraft's own pushes reach the head from an accepted one.
  const moved = at.head === f.github.head ? f.github.checksHead !== undefined || !!f.review.headLeft : pushed || !f.review.headAccepted;
  if (!moved) return null;
  const read = f.review.outsideReading;
  return {
    car: f.merge.batch.id, head: at.head, at: at.at, approved: original.approved, since: f.now,
    settled: settledFindings(original.parts), outside: read?.head === at.head ? { at: read.at, open: read.open } : null, newer: [],
  };
}

/**
 * Whether `ride` goes on once next() gave `n`: until the PR is queued at the riding head again, whose queue mark then takes over, or a
 * person asks for work on that very version. `before` and `row`: the item before and after the step's events; `asked`: the tasks they
 * gave it; `said`: whether one of them is a person's command or answer. While the PR's own head is another one, such work is on the
 * newer commits. The author putting the branch back to the riding head ends nothing by itself, nor does what AutoCraft starts there.
 */
export function ridesOn(ride: MergeRiding, f: Facts, n: Next, o: { before: ItemRow; row: ItemRow; asked: readonly TaskSpec[]; said: boolean }): boolean {
  if (n.type === "merge" || f.kind !== "pr") return false;
  return f.github.head !== ride.head || !o.said || !worksOn(o.before, o.row, o.asked);
}

/** Whether a person's command or answer that made `row` of `before` asks for a change of the PR: a push, a fix of a part, an update, or something of the author. */
function worksOn(before: ItemRow, row: ItemRow, asked: readonly TaskSpec[]): boolean {
  const had = new Set(before.requests.map((r) => JSON.stringify(r)));
  const planned = new Set(before.parts.filter((p) => p.state === "planned").map((p) => p.n));
  return asked.some((t) => t.pushes) || row.requests.some((r) => r.pushes && !had.has(JSON.stringify(r))) || row.parts.some((p) => p.state === "planned" && !planned.has(p.n))
    || (!!row.updateFirst && row.updateFirst.key !== before.updateFirst?.key) || (!!row.authorAsk && row.authorAsk.at !== before.authorAsk?.at);
}

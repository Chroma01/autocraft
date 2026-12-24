// The approved version of a PR that stays in its merge car after someone pushed newer commits (ItemRow.mergeRiding). The car's CI
// tests exactly that version, so the push takes nothing from what was approved: the car goes on and lands it, and the PR stays open
// with the newer commits, which are reviewed at once and land through a car of their own.
import { type Facts, type ItemRow, type MergeRiding } from "./contract.ts";

/**
 * The version of the PR that rides in its car after this step, or null. `original`: the row before the step; `f`: the facts next()
 * reads, with the step's events in their row; `pushed`: whether the step holds someone else's push. Pure.
 *
 * It starts when the head moved by someone else's push from the head the PR was queued at (or was held at by a merge pause that still
 * holds; the landing's guard refuses the merge while it does), in a car that may keep it (MergeFacts.batch `keeps`). It ends once the
 * car landed or ended, and with whatever takes a PR out of its car at an unmoved head: a hold, release or close, the approval gone or
 * its giver's write access lost, a draft, another base branch, a writer's changes-requested review, an item it waits for. What
 * the reviews of the newer commits say does not end it: they judge another version.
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
  return ride;
}

function rideStart(original: ItemRow, f: Extract<Facts, { kind: "pr" }>, pushed: boolean): MergeRiding | null {
  // A PR held at unread pins alone never starts: whether that head's pins hold its merge is not known.
  const at = original.mergeQueued ?? (f.paused.merge ? original.mergePaused : null);
  if (!at || !original.approved || !f.merge.batch) return null;
  // The push may show first in the PR's stored checks or in a run's own read, before the mirror has the new head. Else it is someone
  // else's by its event or because no review accepted it: AutoCraft's own pushes reach the head from an accepted one.
  const moved = at.head === f.github.head ? f.github.checksHead !== undefined || !!f.review.headLeft : pushed || !f.review.headAccepted;
  if (!moved) return null;
  return { car: f.merge.batch.id, head: at.head, at: at.at, approved: original.approved };
}

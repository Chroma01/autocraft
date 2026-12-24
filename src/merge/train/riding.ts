// Members whose PR was pushed to while their car's CI runs (ItemRow.mergeRiding): the car keeps the approved version its CI tests and
// lands exactly that one, and the PR stays open with its newer commits. Only a car that is not rebuilt keeps such a member: a rebuild,
// or a car whose CI has not started, takes queued PRs alone (outside.ts rebuildFrom), so no CI is spent on an old version.
import type { LandMember } from "../../github/guard.ts";
import { automatic, itemId, mergeRowAt, type ItemRow, type MergeRiding } from "../../item/contract.ts";
import { mayStay } from "./by-hand.ts";
import type { Car, CarMember, PassCtx } from "./types.ts";

/** Why a version that rode in a car leaves it when the car is rebuilt. */
export const PUSHED_SINCE = "its car is rebuilt, and commits were pushed to it since it joined: they are reviewed before its next car";

/** Whether car `car` holds the version of member `m` that rides there after a push to its PR (PassCtx.riding). */
export const ridesIn = (ctx: Pick<PassCtx, "riding">, car: Pick<Car, "id">, m: Pick<CarMember, "number" | "head">): boolean => {
  const r = ctx.riding?.get(m.number);
  return r?.car === car.id && r.head === m.head;
};

/**
 * Whether a rebuild of the train does more than end its cars: a PR is queued, or an approved version no merge pause holds rides in a
 * car, whose newer commits join the queue only once that car ended. While a merge pause holds every PR it starts nothing.
 */
export const rebuildServes = (ctx: Pick<PassCtx, "queue" | "riding" | "paused">): boolean =>
  ctx.queue.length > 0 || [...(ctx.riding?.values() ?? [])].some((r) => ctx.paused?.get(r.item.number) !== r.head);

/**
 * The members of `car` as its landing and its CI writes are granted for them: `car` names the car on each member it may land although
 * newer commits were pushed: its CI started, and it holds no work of AutoCraft's for that PR's landing (mayStay; the stored
 * membership's `keeps` says the same, src/data/merge/facts.ts).
 */
export const carMembers = (car: Car): (CarMember & LandMember)[] =>
  car.members.map((m) => (car.state === "open" && car.burstId !== null && mayStay(car, m) ? { ...m, car: car.id } : m));

/** The ride member `m` lands by, from its item row as read now; null when the PR is queued at that head, or may not land there. */
export const rideOf = (row: ItemRow | undefined, m: LandMember): MergeRiding | null =>
  (row && row.mergeQueued?.head !== m.head && mergeRowAt(row, m.head, m.car) ? row.mergeRiding ?? null : null);

/**
 * The verdicts of `car`'s members for a CI write of the car (guardRepo `members`), from their item rows; null when one is neither in the
 * merge queue at its car head nor rides there. A riding version the automatic merge rule approved is no person's work, so the write
 * needs the switches.
 */
export function carVerdicts(rows: ReadonlyMap<string, ItemRow>, car: Car): { ok: boolean }[] | null {
  const out: { ok: boolean }[] = [];
  for (const m of car.members) {
    const row = rows.get(itemId({ repo: car.repo, number: m.number }));
    const at = mergeRowAt(row, m.head, car.id);
    if (!at) return null;
    out.push({ ok: at === row || !automatic(at) });
  }
  return out;
}

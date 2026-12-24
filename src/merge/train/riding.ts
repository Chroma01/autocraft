// Members whose PR was pushed to while they are in a car (ItemRow.mergeRiding): the car keeps the approved version it was built with,
// tests it and lands exactly that one, and the PR stays open with its newer commits. A rebuild takes that version along like a queued
// PR (carries), and the ride moves to the rebuilt car in the write that ends the old one (replaceWithRides), so it is never in two
// cars. A version the rebuilt car cannot hold as it was approved (a conflict to resolve, a CI fix of the car) leaves the train.
import { replaceCars, type CarUpdate, type MainAccepted, type RideMove } from "../../data/merge/index.ts";
import type { LandMember } from "../../github/guard.ts";
import { automatic, itemId, mergeRowAt, type ItemRow, type MergeRiding } from "../../item/contract.ts";
import { fixesOf, REPIN_BELOW, type BuildPr, type LaterPr } from "./build.ts";
import { mayStay } from "./by-hand.ts";
import type { BuiltCar, Car, CarFixLookup, CarMember, NewCar, PassCtx, ResolutionLookup } from "./types.ts";

/** Why a version that rode in a car leaves it when the car is rebuilt without it. */
export const PUSHED_SINCE = "its car is rebuilt, and commits were pushed to it since it joined: they are reviewed before its next car";

/** Why PR `number` leaves a rebuilt car: `why`, or for one of `rides`, whose approved version waits for no other car, what becomes of it. */
export const whyLeft = (rides: { has(number: number): boolean }, number: number, why: string): string =>
  (rides.has(number) ? `its approved version left the merge train (${why === REPIN_BELOW ? "a car below waits for its repin" : why}); the newer commits pushed since are reviewed before its next car` : why);

/** Whether car `car` holds the version of member `m` that rides there after a push to its PR (PassCtx.riding). */
export const ridesIn = (ctx: Pick<PassCtx, "riding">, car: Pick<Car, "id">, m: Pick<CarMember, "number" | "head">): boolean => {
  const r = ctx.riding?.get(m.number);
  return r?.car === car.id && r.head === m.head;
};

/**
 * Whether car `car` may hold member `m` at a version its PR was pushed past: its CI started, or it is still to start, apart from a car
 * of one, which lands the PR's own head. Never with work of AutoCraft's for that PR's landing (mayStay). The stored membership's `keeps` says the same (src/data/merge/facts.ts).
 */
export const mayRide = (car: Pick<Car, "state" | "burstId" | "carFixes" | "tip">, m: Pick<CarMember, "head" | "resolved">): boolean =>
  car.burstId !== null && mayStay(car, m) && (car.state === "open" || (car.state === "checking" && car.tip !== m.head));

/**
 * Whether member `m` stays in car `car` as it is, by a version that rides there. A car whose CI has not started keeps none whose PR is
 * queued at a newer head (a writer that does not know the ride leaves its mark).
 */
export const staysRiding = (ctx: Pick<PassCtx, "riding" | "queue">, car: Car, m: CarMember): boolean =>
  ridesIn(ctx, car, m) && (car.state === "open" || (mayRide(car, m) && !ctx.queue.some((w) => w.item.number === m.number)));

/** Whether a rebuild of car `car` takes member `m` along at the version that rides there: not while a merge pause holds it, as a queued PR's. */
export const carries = (ctx: Pick<PassCtx, "riding" | "queue" | "paused" | "gone">, car: Car, m: CarMember): boolean =>
  ridesIn(ctx, car, m) && mayRide(car, m) && ctx.paused?.get(m.number) !== m.head && !ctx.gone?.has(`${m.number}@${m.head}`) && !ctx.queue.some((w) => w.item.number === m.number);

/** What a car build gives (build.ts buildCar). */
type Built = BuiltCar & { later: LaterPr[]; held?: string };

/** What a car build looks up of AutoCraft's work for a PR's landing. */
export type Lookups = { resolution: ResolutionLookup; fix: CarFixLookup };

/** `look` for a car that holds the PRs of `rides` at versions that ride: they go in as they were approved, with no work of AutoCraft's. */
export const lookupsBut = (rides: { has(number: number): boolean }, look: Lookups): Lookups => ({
  resolution: async (number, head, onto) => (rides.has(number) ? null : await look.resolution(number, head, onto)),
  fix: async (number, head, onto) => (rides.has(number) ? null : await look.fix(number, head, onto)),
});

/**
 * Builds a car of `prs` with `build`, those of `rides` at the versions that ride (lookupsBut). `left` has those that
 * conflict (no resolution is asked for a head the PR has moved past), and all of them when the car takes a CI fix of another PR that
 * it also takes without them. A fix made with their commits is left out instead, as nothing would take it once they left.
 */
export async function buildCarrying(prs: readonly BuildPr[], rides: ReadonlySet<number>, look: Lookups, build: (prs: readonly BuildPr[], look: Lookups) => Promise<Built>): Promise<{ built: Built; left: LaterPr[] }> {
  const riding = prs.filter((p) => rides.has(p.number));
  if (!riding.length) return { built: await build(prs, look), left: [] };
  let built = await build(prs, lookupsBut(rides, look));
  const leaves = (ps: readonly BuildPr[], why: string): LaterPr[] => ps.map((p) => ({ number: p.number, head: p.head, why }));
  if (fixesOf(built.merged).length) {
    const rest = await build(prs.filter((p) => !rides.has(p.number)), look);
    if (fixesOf(rest.merged).length) return { built: rest, left: leaves(riding, "its rebuilt car takes a CI fix") };
    built = await build(prs, { ...lookupsBut(rides, look), fix: async () => null });
  }
  return { built: { ...built, unresolved: built.unresolved.filter((u) => !rides.has(u.number)) }, left: leaves(riding.filter((p) => built.unresolved.some((u) => u.number === p.number)), "it conflicts where its rebuilt car merges it") };
}

/**
 * replaceCars of the cars `old`, which `ended` ends, with the rides that go along: every version of a PR that rides in one of them, by
 * the items' rows as that write finds them, moves to the new car that holds it, also one whose push came during the pass. The pass's
 * rides (PassCtx.riding) are then those of the new cars: one that ended meanwhile is in none, so the car that holds it does not start.
 */
export async function replaceWithRides(ctx: PassCtx, old: readonly Car[], ended: readonly CarUpdate[], cars: readonly NewCar[], at: string, runId: string, accepted?: MainAccepted): Promise<Car[]> {
  const from = new Map(old.flatMap((c) => c.members.flatMap((m) => (mayRide(c, m) ? [[`${m.number}@${m.head}`, c.id] as const] : []))));
  const moves = cars.flatMap((c, to) => (c.carFixes?.length ? [] : c.members.flatMap((m): RideMove[] => {
    const car = from.get(`${m.number}@${m.head}`);
    return car === undefined || m.resolved ? [] : [{ from: car, to, number: m.number, head: m.head }];
  })));
  let moved: ReadonlySet<number> = new Set();
  const opened = await replaceCars(ctx.db, ctx.repo, ended, cars, at, runId, accepted, { moves, moved: (numbers) => { moved = numbers; } });
  const gone = new Set(old.map((c) => c.id));
  for (const r of [...ctx.riding?.values() ?? []]) {
    if (!gone.has(r.car)) continue;
    const car = moved.has(r.item.number) ? opened.find((c) => c.members.some((m) => m.number === r.item.number && m.head === r.head)) : undefined;
    if (car) ctx.riding!.set(r.item.number, { ...r, car: car.id, ride: { ...r.ride, car: car.id } });
    else ctx.riding!.delete(r.item.number);
  }
  return opened;
}

/**
 * Whether a rebuild of the train does more than end its cars: a PR is queued, or an approved version no merge pause holds rides in a
 * car, which the rebuilt car takes along. While a merge pause holds every PR it starts nothing.
 */
export const rebuildServes = (ctx: Pick<PassCtx, "queue" | "riding" | "paused">): boolean =>
  ctx.queue.length > 0 || [...(ctx.riding?.values() ?? [])].some((r) => ctx.paused?.get(r.item.number) !== r.head);

/**
 * The members of `car` as its landing and its CI writes are granted for them: `car` names the car on each member it may land although
 * newer commits were pushed: its CI started, and it holds no work of AutoCraft's for that PR's landing (mayRide).
 */
export const carMembers = (car: Car): (CarMember & LandMember)[] =>
  car.members.map((m) => (car.state === "open" && mayRide(car, m) ? { ...m, car: car.id } : m));

/** The ride member `m` lands by, from its item row as read now; null when the PR is queued at that head, or may not land there. */
export const rideOf = (row: ItemRow | undefined, m: LandMember): MergeRiding | null =>
  (row && row.mergeQueued?.head !== m.head && mergeRowAt(row, m.head, m.car) ? row.mergeRiding ?? null : null);

/**
 * The verdicts of `car`'s members for a CI write of the car (guardRepo `members`), from their item rows; null when one is neither in the
 * merge queue at its car head nor rides there, or a car whose CI has not started holds one that is queued at a newer head
 * (staysRiding). A riding version the automatic merge rule approved is no person's work, so the write needs the switches.
 */
export function carVerdicts(rows: ReadonlyMap<string, ItemRow>, car: Car): { ok: boolean }[] | null {
  const out: { ok: boolean }[] = [];
  for (const m of car.members) {
    const row = rows.get(itemId({ repo: car.repo, number: m.number }));
    const at = mergeRowAt(row, m.head, car.id);
    if (!at || (at !== row && car.state !== "open" && (!mayRide(car, m) || row?.mergeQueued))) return null;
    out.push({ ok: at === row || !automatic(at) });
  }
  return out;
}

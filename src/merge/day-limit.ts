// The daily merge limit, held at each merge call: a direct merge and a batch landing take their PRs' room from what the day's
// limit leaves before the call and give it back once the call ended, when the `merges` rows they wrote count instead. The room
// is shared by the merge passes of this process, so those that merge at the same moment cannot together go past the limit. Merge
// jobs in other processes (src/runner/steps.ts MERGE_JOBS_AT_ONCE) hold their own room: near the limit the day can end past it by
// the PRs their landings carry at that moment. The item facts read the same limit to pause merging once it
// is reached (src/item/facts.ts).
import type { Db } from "../db/index.ts";
import { loadStageLimits } from "../data/control/index.ts";
import { countMerges } from "../data/merge/index.ts";

/** The merge limit per UTC day until an operator sets one. */
export const MERGE_PER_DAY = 2_000;
/** The step defaults `loadStageLimits` takes for the merge limit. */
export const MERGE_LIMIT_DEFAULTS = { merge: MERGE_PER_DAY };

const dayStartOf = (iso: string): string => `${iso.slice(0, 10)}T00:00:00.000Z`;

/** PRs that may still merge today: the limit less those merged, and the approved versions of open PRs landed, since the day's start (or the operator's later reset of the count). */
export async function mergeDayLeft(db: Db, now: Date): Promise<number> {
  const day = dayStartOf(now.toISOString());
  const [limits, today] = await db.together(() => Promise.all([loadStageLimits(db, MERGE_LIMIT_DEFAULTS), countMerges(db, { since: day })]));
  const row = limits.get("merge");
  const perDay = row?.perDay ?? null;
  if (perDay === null) return Infinity;
  return perDay - (row?.resetAt && row.resetAt > day ? await countMerges(db, { since: row.resetAt }) : today);
}

/** PRs whose merge call is running in this process: taken from the room until their rows are written. */
let held = 0;
/** Holds are taken one at a time, so two passes cannot both read the same room. */
let turn: Promise<unknown> = Promise.resolve();

/**
 * Takes `n` PRs of today's room for a merge call about to be made; false, holding nothing, when the room is not there. Each true
 * is given back with `freeMergeRoom(n)` once the call ended, whether it merged or not.
 */
export function holdMergeRoom(db: Db, n: number, now: Date): Promise<boolean> {
  const run = turn.then(async () => {
    if (await mergeDayLeft(db, now) - held < n) return false;
    held += n;
    return true;
  });
  turn = run.catch(() => {});
  return run;
}

/** Gives back what `holdMergeRoom` took. */
export function freeMergeRoom(n: number): void {
  held = Math.max(0, held - n);
}

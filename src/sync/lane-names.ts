// What the health checks and the sync lanes (src/sync/lanes.ts) share: the lanes' names, their paths and their rate reserves.
import { SYNC_RESERVE } from "../mirror.ts";
import { LANE_PREFIX } from "../db/path-meter.ts";

export type LaneName = "reread" | "bulk" | "chores";
export const LANES: readonly LaneName[] = ["reread", "bulk", "chores"];
/** The path each lane's rounds are metered under (src/db/path-meter.ts PATHS). */
export const lanePath = (lane: LaneName): string => `${LANE_PREFIX}${lane}`;

/** The rate-limit points above SYNC_RESERVE that only the re-read lane spends. */
export const REREAD_SHARE = 500;
/** Where the bulk lane and the chores stop and wait for the rate limit's reset. */
export const BULK_RESERVE = SYNC_RESERVE + REREAD_SHARE;

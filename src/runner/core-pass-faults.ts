// A repo's pass in the core's merge job that failed (a merge pass, the CI read), or a cached clone whose compaction kept failing
// (src/github/compact.ts), kept as a lane_state mark per pass and repo (a compaction's also per host, so each disk's clone has its
// own) until the same pass succeeds there: health lists each one (src/health-checks.ts). The other repos' passes and the rest of the
// job go on.
import type { Db } from "../db/index.ts";
import { loadLaneState, removeLaneState, saveLaneState, type LaneStateRow } from "../data/jobs/index.ts";

export const PASS_STEPS = { merge: "core_merge_pass", ci: "core_ci_read", compact: "git_compact" } as const;
export type PassKind = keyof typeof PASS_STEPS;
/** `host` (`compact` only): the host that first found the clone failing, which names the clone among those of the repo. */
export type PassFault = { pass: PassKind; repo: string; at: string; error: string; host?: string };
/** Which stored failure: a pass on a repo, a compaction's clone by its `host`. */
export type PassKey = { pass: PassKind; repo: string; host?: string };

/**
 * How long a compaction's fault is listed after it was last recorded. A clone that still fails is tried again every few hours
 * (compact.ts COMPACT_BACKOFF_MS), so an older one is of a disk that is gone (a pod's own), which no compaction will clear.
 */
export const COMPACT_FAULT_STALE_MS = 24 * 60 * 60_000;

const stepOf = (f: PassKey): string => (f.host === undefined ? PASS_STEPS[f.pass] : `${PASS_STEPS[f.pass]}:${f.host}`);

const kindOf = new Map(Object.entries(PASS_STEPS).map(([k, step]) => [step as string, k as PassKind]));

/** The failed passes among lane_state marks (all marks when none are given), without the compactions' stale ones at `nowMs`. */
export async function loadPassFaults(db: Db, marks?: ReadonlyMap<string, LaneStateRow>, nowMs = Date.now()): Promise<PassFault[]> {
  const rows = marks ?? (await loadLaneState(db, ["mark"]));
  const out: PassFault[] = [];
  for (const r of rows.values()) {
    const colon = r.step.indexOf(":");
    const pass = r.kind === "mark" ? kindOf.get(colon < 0 ? r.step : r.step.slice(0, colon)) : undefined;
    if (!pass) continue;
    const host = colon < 0 ? undefined : r.step.slice(colon + 1);
    try {
      const v = JSON.parse(r.value ?? "") as { at?: unknown; error?: unknown };
      if (typeof v.at !== "string" || typeof v.error !== "string") continue;
      if (pass === "compact" && nowMs - Date.parse(v.at) > COMPACT_FAULT_STALE_MS) continue;
      out.push({ pass, repo: r.repo, at: v.at, error: v.error, ...(host !== undefined && { host }) });
    } catch { /* an unreadable mark lists nothing */ }
  }
  return out;
}

/** Stores a pass's failure on a repo; its newest failure replaces the one before. */
export async function recordPassFault(db: Db, f: PassFault): Promise<void> {
  await saveLaneState(db, [{ kind: "mark", step: stepOf(f), repo: f.repo, value: JSON.stringify({ at: f.at, error: f.error }) }]);
}

/** Clears stored failures. */
export async function clearPassFaults(db: Db, done: readonly PassKey[]): Promise<void> {
  if (done.length) await removeLaneState(db, done.map((f) => ({ kind: "mark", step: stepOf(f), repo: f.repo })));
}

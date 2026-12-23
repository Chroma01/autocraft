// A repo's merge pass or CI read that failed, or a cached clone whose compaction kept failing
// (src/github/compact.ts), kept as a lane_state mark per pass and repo until the same pass succeeds there: health lists each one (src/health-checks.ts). The other repos' passes go on.
import type { Db } from "../db/index.ts";
import { changeMarks, loadLaneState, removeLaneState, saveLaneState, type LaneStateRow } from "../data/jobs/index.ts";

export const PASS_STEPS = { merge: "core_merge_pass", ci: "core_ci_read", compact: "git_compact" } as const;
export type PassKind = keyof typeof PASS_STEPS;
export type PassFault = { pass: PassKind; repo: string; at: string; error: string };

const kindOf = new Map(Object.entries(PASS_STEPS).map(([k, step]) => [step as string, k as PassKind]));

/** The failed passes among lane_state marks (all marks when none are given). */
export async function loadPassFaults(db: Db, marks?: ReadonlyMap<string, LaneStateRow>): Promise<PassFault[]> {
  const rows = marks ?? (await loadLaneState(db, ["mark"]));
  const out: PassFault[] = [];
  for (const r of rows.values()) {
    const pass = r.kind === "mark" ? kindOf.get(r.step) : undefined;
    if (!pass) continue;
    try {
      const v = JSON.parse(r.value ?? "") as { at?: unknown; error?: unknown };
      if (typeof v.at === "string" && typeof v.error === "string") out.push({ pass, repo: r.repo, at: v.at, error: v.error });
    } catch { /* an unreadable mark lists nothing */ }
  }
  return out;
}

/** Stores passes' failures, each on its repo; a repo's newest failure replaces the one before. */
export async function recordPassFaults(db: Db, faults: readonly PassFault[]): Promise<void> {
  await saveLaneState(db, faults.map((f) => ({ kind: "mark", step: PASS_STEPS[f.pass], repo: f.repo, value: JSON.stringify({ at: f.at, error: f.error }) })));
}

/** Clears stored failures. */
export async function clearPassFaults(db: Db, done: readonly { pass: PassKind; repo: string }[]): Promise<void> {
  if (done.length) await removeLaneState(db, done.map((f) => ({ kind: "mark", step: PASS_STEPS[f.pass], repo: f.repo })));
}

/** The outcome of one round of `pass` over every repo: stores `faults` and clears the pass's stored failures of the repos not in `kept`. One round trip. */
export async function settlePassFaults(db: Db, pass: PassKind, faults: readonly Omit<PassFault, "pass">[], kept: readonly string[]): Promise<void> {
  const step = PASS_STEPS[pass];
  await changeMarks(db, { only: { step, keep: kept }, put: faults.map((f) => ({ step, repo: f.repo, value: JSON.stringify({ at: f.at, error: f.error }) })) });
}

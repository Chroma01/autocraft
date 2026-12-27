// The repair job (src/runner/steps.ts `repair`) and when it is due.
import type { Db } from "../db/index.ts";
import { repairDue } from "../data/repair/index.ts";
import { emitLater } from "../item/events.ts";
import { loadFactsMany } from "../item/facts.ts";
import { coreOn } from "../runner/core-steps.ts";
import { repairGithubOf } from "./github.ts";
import { REPAIR_SETTLE_MS, repairPass, type RepairDeps } from "./step.ts";

/** Least time between two repair jobs. */
export const REPAIR_EVERY_MS = 15_000;

export const repairWork = (db: Db, nowMs: number): Promise<boolean> => repairDue(db, new Date(nowMs).toISOString(), new Date(nowMs - REPAIR_SETTLE_MS).toISOString());

export async function repairStep(db: Db, now: string, deps: Partial<RepairDeps> = {}): Promise<{ did: number; note: string }> {
  if (!(await coreOn(db))) return { did: 0, note: "the core is off" };
  return await repairPass(db, now, {
    github: deps.github ?? repairGithubOf(), send: deps.send ?? emitLater, facts: deps.facts ?? ((d, items, at) => loadFactsMany(d, items, at)),
  });
}

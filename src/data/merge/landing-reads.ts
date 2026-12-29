// What a merge train landing read live of its members right before the push (src/merge/train/land.ts), stored in one write.
import type { BatchResult, Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import type { ItemKey } from "../../item/contract.ts";
import type { OutsideRef } from "../../task/contract.ts";
import type { AlongWrite } from "../control/index.ts";
import { gateFailureRows, gateUpserts, type GateRead } from "../mirror/index.ts";
import { openText, outsideFailureRows, outsideReadRows } from "../task/index.ts";

/** The live reads of a landing's members, each PR at most once per list: their reviews (`gates`), the outside findings, and the reads of each that failed. */
export type LandingReads = {
  repo: string; at: string;
  gates: GateRead[]; gatesFailed: number[];
  outside: { item: ItemKey; head: string; open: OutsideRef[]; at: string }[]; outsideFailed: { item: ItemKey; head: string; at: string }[];
};

/**
 * Stores the reads as saveGates, markGateFailures and saveOutsideRead store one. Returns the failed reads in a row now, by PR number:
 * of the reviews (`gates`), and of the outside findings at the head (`outside`); and the PRs whose outside reading is not the one
 * stored before (`news`: another head or other findings, or it ends failed reads). `also`: the caller's rows in the same write, under
 * the default writer lock. One round trip.
 */
export async function saveLandingReads(db: Db, r: LandingReads, also: AlongWrite = { statements: [], locks: [] }): Promise<{ gates: Map<number, number>; outside: Map<number, number>; news: Set<number> }> {
  const q = queryDb(db);
  const failures = (x: BatchResult | undefined): Map<number, number> => new Map((x?.rows ?? []).map((row) => [Number(row.number), Number(row.failures)]));
  const gates = r.gatesFailed.length ? [gateFailureRows(db, r.repo, r.gatesFailed, r.at)] : [];
  const outside = r.outsideFailed.length ? [outsideFailureRows(db, r.outsideFailed)] : [];
  const reads = r.outside.length ? [
    q.k.selectFrom("main.outside_reads").select(["number", "head", "open", "failures"]).where("repo", "=", r.repo).where(kx.inList(db, "number", r.outside.map((o) => o.item.number), "bigint")),
    outsideReadRows(db, r.outside),
  ] : [];
  const statements = [...gates, ...outside, ...reads, ...gateUpserts(db, r.gates), ...also.statements];
  if (!statements.length) return { gates: new Map(), outside: new Map(), news: new Set() };
  const out = await q.batch(statements);
  also.done?.(out.slice(out.length - also.statements.length));
  const before = new Map((reads.length ? out[gates.length + outside.length]!.rows : []).map((row) => [Number(row.number), row]));
  const news = r.outside.filter((o) => {
    const was = before.get(o.item.number);
    return !was || was.head !== o.head || was.open !== openText(o.open) || Number(was.failures ?? 0) > 0;
  });
  return { gates: failures(gates.length ? out[0] : undefined), outside: failures(outside.length ? out[gates.length] : undefined), news: new Set(news.map((o) => o.item.number)) };
}

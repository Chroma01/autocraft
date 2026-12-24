// The one thing the merge queue of the item core does not wait for: what other reviewers found at the commit. next() queues a PR once the
// findings it knows are settled, and sends a read of the others beside that (src/item/next.ts outsideReadEffect). Once a PR is an entry
// no finding can take it out, so it becomes one only when they are read and the core has judged them.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import type { Effect } from "../../effects/contract.ts";
import { itemId } from "../../item/contract.ts";
import { OUTSIDE_READ_PREFIX } from "../../task/contract.ts";
import { insertEffects } from "../effects/index.ts";
import { loadOutsideReads } from "../task/index.ts";
import type { Candidate } from "./load.ts";

/** Reads that failed so often in a row do not hold a PR back, as in the landing of the old train (REVIEW_READ_FAILURES). */
const FAILURES = 3;
/** GitHub gives a review's time in whole seconds. */
const SKEW_MS = 2_000;

/** The candidates whose findings are read and judged at their commit. With `ask`, the read of the others is sent. */
export async function cleared(db: Db, repo: string, candidates: readonly Candidate[], now: number, ask: boolean): Promise<Candidate[]> {
  if (!candidates.length) return [];
  const q = queryDb(db), k = q.k as any;
  const [reads, busy] = await db.together(() => Promise.all([
    loadOutsideReads(db, candidates.map((c) => ({ repo, number: c.pr }))),
    // A read that is still to come, and an event of the item the core has yet to take, such as a reading's.
    q.all(k.selectFrom("effects").select("number").where("repo", "=", repo).where("kind", "=", "outside-read").where("state", "=", "pending")
      .union(k.selectFrom("item_event_inbox").select(kx.jsonNum(db, "event", "$.item.number").as("number")).where("failed_at", "is", null).where(kx.jsonText(db, "event", "$.item.repo"), "=", repo))) as Promise<{ number: number }[]>,
  ]));
  const later = new Set(busy.map((r) => Number(r.number)));
  const asks: Effect[] = [];
  const clear = candidates.filter((c) => {
    const item = { repo, number: c.pr }, read = reads.get(itemId(item));
    const newest = read?.reviews.map((r) => r.at).toSorted().at(-1);
    const worked = read?.open && read.head === c.sha && (newest === undefined || Date.parse(read.at ?? "") >= Date.parse(newest) + SKEW_MS);
    const failures = read?.failedHead === c.sha ? read.failures : 0;
    if (later.has(c.pr)) return false;
    if (worked || failures >= FAILURES) return true;
    asks.push({ item, as: null, key: `${OUTSIDE_READ_PREFIX}${itemId(item)}:${c.sha}:train:${failures}:${newest ?? ""}`, kind: "outside-read", head: c.sha, ...(read?.open && read.head === c.sha && newest !== undefined ? { after: newest } : {}) });
    return false;
  });
  if (ask) await insertEffects(db, asks, new Date(now).toISOString());
  return clear;
}

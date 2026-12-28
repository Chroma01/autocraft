// Batch membership and the integration PRs we opened (package merge-a).
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { isFork } from "../../github/pushable.ts";
import { isTrainBranch } from "../../item/contract.ts";
import { resolveKeys, type KeySource } from "../keys.ts";
import { refOf } from "./read.ts";
import { ACTIVE_BATCH } from "./types.ts";
import type { BatchMembership, RefKey } from "./types.ts";

/** The active batch of each PR in `keys`. 1 statement. */
export async function loadBatchMembership(db: Db, keys: KeySource): Promise<Map<RefKey, BatchMembership>> {
  return batchMembershipFrom(await queryDb(db).all(batchMembershipQuery(db, keys)));
}

/** loadBatchMembership's statement. */
export const batchMembershipQuery = (db: Db, keys: KeySource) => queryDb(db).k.selectFrom("merge_batch_prs as bp").innerJoin("merge_batches as b", "b.id", "bp.batch_id")
  .innerJoin(resolveKeys(db, keys, "kk"), (j) => j.onRef("kk.repo", "=", "b.repo").onRef("kk.number", "=", "bp.number"))
  .select(["b.repo", "bp.number", "bp.head_oid", "bp.resolved", "b.id", "b.state", "b.branch", "b.pr_number", "b.burst_id", "b.car_fixes", "b.commit_sha"]).where("b.state", "in", ACTIVE_BATCH).orderBy("b.id");

/** The rows of batchMembershipQuery by ref: each PR's first. */
export function batchMembershipFrom(raw: readonly unknown[]): Map<RefKey, BatchMembership> {
  const out = new Map<RefKey, BatchMembership>();
  for (const r of raw as { repo: string; number: number; head_oid: string; resolved: number; id: number; state: string; branch: string; pr_number: number | null; burst_id: number | null; car_fixes: string | null; commit_sha: string }[]) {
    const ref = refOf(r.repo, Number(r.number));
    // As src/merge/train/riding.ts mayRide says.
    const keeps = r.burst_id !== null && !Number(r.resolved) && (r.car_fixes === null || r.car_fixes === "[]")
      && (r.state === "open" || (r.state === "checking" && r.commit_sha !== r.head_oid));
    if (!out.has(ref)) out.set(ref, { batchId: r.id, head: r.head_oid, state: r.state, branch: r.branch, prNumber: r.pr_number, ...(keeps ? { keeps: true } : {}) });
  }
  return out;
}

/**
 * Integration PRs we opened, optionally of some repos: those a car's row names, and the open ones on the branch in such a row, of the repo
 * itself: the row learns their number only at the train's next step. Another branch may have a name like it. 1 statement.
 */
export async function loadOwnIntegration(db: Db, repos?: string[]): Promise<Set<RefKey>> {
  if (repos && repos.length === 0) return new Set();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("merge_batches as b").select((eb) => ["b.repo", "b.pr_number", eb.lit(null).$castTo<string | null>().as("head_ref"), eb.lit(null).$castTo<string | null>().as("head_repo")]).where("b.pr_number", "is not", null).distinct()
    .$if(!!repos, (s) => s.where(kx.inList(db, "b.repo", repos!)))
    .union(q.k.selectFrom("items as i").select(["i.repo", "i.number as pr_number", "i.head_ref", "i.head_repo"]).where("i.kind", "=", "pr").where("i.state", "=", "OPEN").where("i.head_ref", "like", "autocraft-train/%")
      .where((eb) => eb.exists(eb.selectFrom("merge_batches as c").select(eb.lit(1).as("one")).whereRef("c.repo", "=", "i.repo").whereRef("c.branch", "=", "i.head_ref")))
      .$if(!!repos, (s) => s.where(kx.inList(db, "i.repo", repos!))))) as { repo: string; pr_number: number; head_ref: string | null; head_repo: string | null }[];
  return new Set(rows.filter((r) => r.head_ref === null || (isTrainBranch(r.head_ref) && !isFork(r))).map((r) => refOf(r.repo, r.pr_number)));
}

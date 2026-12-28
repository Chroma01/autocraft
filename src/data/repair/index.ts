// The repair batches (src/repair): which pull requests AutoCraft merged together into one of its own, at which heads, and how each
// batch ended. A batch's members never change once its pull request is open; a set that failed is never built again at the same heads.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import type { By, ItemKey, ItemRow } from "../../item/contract.ts";
import { inboxEventState, itemRowsWithRepair, loadItemRow } from "../item/index.ts";

/** `building`: its branch is made; `open`: its pull request is; `ending`: `plan` is decided and being carried out; `ended`, `landed`: over. */
export type BatchState = "building" | "open" | "ending" | "ended" | "landed";
export type BatchMember = { number: number; head: string };
/**
 * How a batch ends: the members given back with why, and the sets the rest go on in. Stored before any of it is done. `landed`: its pull
 * request landed, so the members GitHub shows merged were merged by it; in any other end a merged member was merged by hand.
 */
export type BatchPlan = { why: string; failed: boolean; outs: { number: number; why: string }[]; next: number[][]; landed?: true };
export type RepairBatch = {
  id: number; repo: string; origin: string; parent: number | null; state: BatchState; by: By; members: BatchMember[];
  /** The default branch's commit it is built on, its branch's commit, and the members that commit holds. */
  base: string | null; tip: string | null; merged: number[];
  pr: number | null; plan: BatchPlan | null; why: string | null; nextAt: string; createdAt: string; updatedAt: string;
};
export type NewBatch = Pick<RepairBatch, "repo" | "origin" | "parent" | "by" | "members">;

/** One member set at its heads, whatever the order. */
export const membersKey = (members: readonly BatchMember[]): string => members.map((m) => `${m.number}@${m.head}`).sort().join(",");

const LIVE = ["building", "open", "ending"] as const;
const COLS = kx.cols("repair_batches");
type Row = {
  id: number; repo: string; origin: string; parent: number | null; state: string; asked_by: string; members: string; base: string | null; tip: string | null; merged: string;
  pr: number | null; plan: string | null; why: string | null; next_at: string; created_at: string; updated_at: string;
};
const batchOf = (r: Row): RepairBatch => ({
  id: Number(r.id), repo: r.repo, origin: r.origin, parent: r.parent === null ? null : Number(r.parent), state: r.state as BatchState, by: JSON.parse(r.asked_by) as By,
  members: JSON.parse(r.members) as BatchMember[], base: r.base, tip: r.tip, merged: JSON.parse(r.merged) as number[], pr: r.pr === null ? null : Number(r.pr),
  plan: r.plan ? (JSON.parse(r.plan) as BatchPlan) : null, why: r.why, nextAt: r.next_at, createdAt: r.created_at, updatedAt: r.updated_at,
});

/** The batches that are not over, oldest due first. */
export async function liveBatches(db: Db): Promise<RepairBatch[]> {
  const q = queryDb(db);
  return (await q.all(q.k.selectFrom("repair_batches").select(COLS).where("state", "in", LIVE).orderBy("next_at").orderBy("id"), { label: "repair.live" })).map((r) => batchOf(r as Row));
}

/** The rows of the members of live batches, of the pull requests waiting for one, and of the batches' own pull requests. */
export const repairRows = (db: Db): Promise<ItemRow[]> => itemRowsWithRepair(db);

/**
 * Where batch `id`'s pull request stands when repairRows did not return its row as the batch's: `opening` while its `repair-opened`
 * waits in the inbox (or was applied since repairRows read), `failed` when the reducer gave up on that event (it is not tried again
 * until new code is released), `ended` when its row is merged or closed, `unbatched` when the row holds no batch (`reopened` took it).
 * The inbox is read first, so an event applied between the two reads shows in the row. 2 statements.
 */
export async function batchRowOf(db: Db, pr: ItemKey, id: number): Promise<"opening" | "failed" | "ended" | "unbatched"> {
  const stored = await inboxEventState(db, pr, "repair-opened");
  if (stored === "waiting") return "opening";
  const row = await loadItemRow(db, pr);
  if (row?.repair?.kind !== "batch" || row.repair.id !== id) return stored === "failed" ? "failed" : "unbatched";
  return row.state === "merged" || row.state === "closed" ? "ended" : "opening";
}

/** Whether a repair job has something to do by `now`: a batch is due, or a pull request waits for one since before `settled`. */
export async function repairDue(db: Db, now: string, settled: string): Promise<boolean> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectNoFrom((eb) => [
    eb.exists(eb.selectFrom("repair_batches").select("id").where("state", "in", LIVE).where("next_at", "<=", now)).as("due"),
    eb.exists(eb.selectFrom("item_state").select("number").where("repair", "is not", null).where("state", "not in", ["merged", "closed", "parked"])
      .where("repair", "like", '%"batch":null%').where("updated_at", "<=", settled)).as("waiting"),
  ]), { label: "repair.due" });
  return !!Number(r?.due ?? 0) || !!Number(r?.waiting ?? 0);
}

/** Of `sets`, those a batch failed with, by setKey, each with the pull request that tried it. */
export async function failedSets(db: Db, sets: readonly { repo: string; members: readonly BatchMember[] }[]): Promise<Map<string, number | null>> {
  if (!sets.length) return new Map();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("repair_batches").select(["repo", "members_key", "pr"]).where("repo", "in", [...new Set(sets.map((s) => s.repo))]).where("members_key", "in", sets.map((s) => membersKey(s.members))).where("failed", "=", 1), { label: "repair.failed" });
  return new Map(rows.map((r) => [`${r.repo} ${r.members_key}`, r.pr === null ? null : Number(r.pr)]));
}
export const setKey = (s: { repo: string; members: readonly BatchMember[] }): string => `${s.repo} ${membersKey(s.members)}`;

/** Stores the batches not stored yet (one per origin) and gives those, in the order of `batches`. Call inside the write that tells their members. */
export async function addBatches(db: Db, batches: readonly NewBatch[], at: string): Promise<RepairBatch[]> {
  if (!batches.length) return [];
  const q = queryDb(db);
  const rows = (await q.all(q.k.insertInto("main.repair_batches").values(batches.map((b) => ({
    repo: b.repo, origin: b.origin, parent: b.parent, state: "building", asked_by: JSON.stringify(b.by), members: JSON.stringify(b.members), members_key: membersKey(b.members),
    merged: "[]", failed: 0, next_at: at, created_at: at, updated_at: at,
  }))).onConflict((oc) => oc.column("origin").doNothing()).returning(COLS))).map((r) => batchOf(r as Row));
  return batches.flatMap((b) => rows.find((r) => r.origin === b.origin) ?? []);
}

export type BatchPatch = Partial<Pick<RepairBatch, "state" | "members" | "base" | "tip" | "merged" | "pr" | "plan" | "why" | "nextAt">>;

/** Writes what changed of batch `id`, in the open write (deferred in a pipelined one). A plan marks the set failed when it says so. */
export async function saveBatch(db: Db, id: number, p: BatchPatch, at: string): Promise<void> {
  const q = queryDb(db);
  const update = q.k.updateTable("main.repair_batches").set({
    updated_at: at,
    ...(p.state !== undefined && { state: p.state }), ...(p.members !== undefined && { members: JSON.stringify(p.members), members_key: membersKey(p.members) }),
    ...(p.base !== undefined && { base: p.base }), ...(p.tip !== undefined && { tip: p.tip }), ...(p.merged !== undefined && { merged: JSON.stringify(p.merged) }),
    ...(p.pr !== undefined && { pr: p.pr }), ...(p.plan !== undefined && { plan: p.plan ? JSON.stringify(p.plan) : null, failed: p.plan?.failed ? 1 : 0 }),
    ...(p.why !== undefined && { why: p.why }), ...(p.nextAt !== undefined && { next_at: p.nextAt }),
  }).where("id", "=", id);
  if (q.defers()) await q.defer(q.k.with("w", () => update.returning("id")).selectNoFrom([kx.deferredCheck("w", 1, `repair batch ${id}`)]));
  else await q.run(update);
}

// Serve leases of workspaces (`workspaces.served_by`, `served_until`) and the tool calls their holders serve (package build-b).
// reads: runners.remote_calls (through runners/fragments.ts: leasedRuns, boundCallsOf)
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { atomically, retryRows } from "../../db/rows.ts";
import { boundCallsOf, leasedRuns } from "../runners/fragments.ts";
import type { WorkspaceCallRow } from "./types.ts";
import { LIVE_STATES } from "./types.ts";

/** A workspace's serve lease as stored. */
export type ServeLease = { workspaceId: number; servedBy: string | null; servedUntil: string | null };

/**
 * Takes the serve lease of live workspace `workspaceId` for `holder` until `untilIso` when nobody holds it, it ran out before
 * `nowIso`, `holder` has it already, or `from` holds it (a holder found gone). When taken, `from` is the holder the lease still
 * named (null: it had been given up), else null. On Postgres 1 statement.
 */
export async function takeServeLease(db: Db, workspaceId: number, holder: string, nowIso: string, untilIso: string, from?: string): Promise<{ from: string | null } | null> {
  const q = queryDb(db), k = q.k as any;
  const before = k.selectFrom("main.workspaces").select("served_by").where("id", "=", workspaceId);
  const take = (b: any) => b.updateTable("main.workspaces").set({ served_by: holder, served_until: untilIso })
    .where("id", "=", workspaceId).where("state", "in", LIVE_STATES)
    .where((eb: any) => eb.or([eb("served_by", "is", null), eb("served_until", "<", nowIso), eb("served_by", "=", holder), ...(from ? [eb("served_by", "=", from)] : [])]));
  if (db.dialect === "postgres") {
    const stmt = take(k.with("before", () => before)).returning((eb: any) => eb.selectFrom("before").select("before.served_by").as("was"));
    const r = await retryRows(db, () => atomically(db, 1, async () => await q.get(stmt))) as { was: string | null } | undefined;
    return r ? { from: r.was } : null;
  }
  return await retryRows(db, () => atomically(db, 2, async () => {
    const was = await q.get(before) as { served_by: string | null } | undefined;
    return (await q.all(take(k).returning("id"))).length ? { from: was?.served_by ?? null } : null;
  }));
}

/**
 * Gives up `holder`'s leases of `ids` and tells the other hosts on `channel` (payload: the workspace id), which then no longer
 * take the workspace for held. On Postgres one round trip.
 */
export async function releaseServeLeases(db: Db, ids: readonly number[], holder: string, channel: string): Promise<void> {
  if (!ids.length) return;
  const q = queryDb(db);
  const release = q.k.updateTable("main.workspaces").set({ served_by: null, served_until: null }).where(kx.inList(db, "id", [...ids], "bigint")).where("served_by", "=", holder);
  if (db.dialect === "postgres") {
    await retryRows(db, () => q.batch([release, q.k.selectNoFrom(kx.pgNotifies(channel, ids.map(String)))], { rows: true }));
    return;
  }
  await retryRows(db, () => atomically(db, 1, async () => { await q.run(release); }));
  for (const id of ids) await db.notify(channel, String(id));
}

/** The serve lease of workspace `workspaceId`, or null when it is gone. 1 statement. */
export async function loadServeLease(db: Db, workspaceId: number): Promise<ServeLease | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.workspaces").select(["id", "served_by", "served_until"]).where("id", "=", workspaceId));
  return r ? { workspaceId: Number(r.id), servedBy: r.served_by, servedUntil: r.served_until } : null;
}

/** What one pass of a host reads (hostPass). */
export type HostPass = {
  /** The workspaces of `held` whose lease the holder still has, now renewed (one that ended is no longer held). */
  kept: Set<number>;
  /** Of `held`: the workspaces with a queued tool call under a leased model call's run. */
  queued: Set<number>;
  /** The queued and leased model calls bound to each workspace of `held`; a workspace with none is absent. */
  open: Map<number, number[]>;
  /** The calls of `known` that are queued or leased. */
  knownOpen: Set<number>;
  /**
   * Live workspaces the holder does not hold that have another holder, or that need one. `work`: a queued tool call under a leased
   * model call's run, or another holder's lease over a call still running under one (the caller takes it once the lease ran out or its holder is gone).
   */
  others: (ServeLease & { work: boolean })[];
};

/**
 * One pass of the host `holder`: renews its leases of `held` until `untilIso` and reads what the workspaces need, however many
 * there are. `known`: the model calls the host has served and not seen end. On Postgres one statement, whose reads see the
 * database as it was when the statement began.
 */
export async function hostPass(db: Db, holder: string, held: readonly number[], known: readonly number[], untilIso: string): Promise<HostPass> {
  const q = queryDb(db), k = q.k as any;
  const OPEN = ["queued", "leased"];
  const calls = (state: string) => k.selectFrom("main.workspace_calls").select("workspace_id").where("state", "=", state).where("run_id", "in", leasedRuns(db));
  const ids = [...held];
  const cols: Record<string, kx.ColumnRead> = {
    others: k.selectFrom("main.workspaces").select((eb: any) => ["id", "served_by", "served_until",
      eb.case().when(eb.or([eb("id", "in", calls("queued")), eb.and([eb("served_by", "is not", null), eb("id", "in", calls("running"))])])).then(1).else(0).end().as("work")])
      .where("state", "in", LIVE_STATES).where((eb: any) => eb.or([eb("served_by", "<>", holder), eb.and([eb("served_by", "is", null), eb("id", "in", calls("queued"))])])).orderBy("id"),
    ...(ids.length && {
      queued: calls("queued").where(kx.inList(db, "workspace_id", ids, "bigint")).distinct(),
      // boundCallsOf for many workspaces: read-only siblings name the workspace, its own call is named by the workspace.
      siblings: k.selectFrom("main.remote_calls").select(["id", "workspace_id"]).where(kx.inList(db, "workspace_id", ids, "bigint")).where("state", "in", OPEN),
      own: k.selectFrom("main.workspaces as w").innerJoin("main.remote_calls as c", "c.id", "w.remote_call_id").select(["c.id", "w.id as workspace_id"])
        .where(kx.inList(db, "w.id", ids, "bigint")).where("c.workspace_id", "is", null).where("c.state", "in", OPEN),
    }),
    ...(known.length && { known: k.selectFrom("main.remote_calls").select("id").where(kx.inList(db, "id", [...known], "bigint")).where("state", "in", OPEN) }),
  };
  const renew = (b: any) => b.updateTable("main.workspaces").set({ served_until: untilIso }).where(kx.inList(db, "id", ids, "bigint")).where("served_by", "=", holder)
    .where("state", "in", LIVE_STATES).returning("id");
  let kept: { id: unknown }[] = [];
  let r: Record<string, Record<string, unknown>[] | null>;
  if (ids.length && db.dialect === "postgres") {
    const stmt = k.with("renewed", renew).selectNoFrom((eb: any) => [
      kx.columnOf(db, eb, eb.selectFrom("renewed").select("renewed.id")).as("kept"), ...Object.entries(cols).map(([name, c]) => kx.columnOf(db, eb, c).as(name))]);
    const row = await retryRows(db, () => atomically(db, 1, async () => await q.get(stmt))) as Record<string, unknown>;
    r = Object.fromEntries(Object.entries(row).map(([name, v]) => [name, kx.columnRows(v)]));
    kept = r.kept as { id: unknown }[];
  } else {
    if (ids.length) kept = await retryRows(db, () => atomically(db, 1, async () => await q.all(renew(k)))) as { id: unknown }[];
    r = await kx.readColumns(db, cols, "build.hostPass");
  }
  const open = new Map<number, number[]>();
  for (const c of [...(r.siblings ?? []), ...(r.own ?? [])]) (open.get(Number(c.workspace_id)) ?? open.set(Number(c.workspace_id), []).get(Number(c.workspace_id))!).push(Number(c.id));
  return {
    kept: new Set(kept.map((x) => Number(x.id))), queued: new Set((r.queued ?? []).map((x) => Number(x.workspace_id))), open, knownOpen: new Set((r.known ?? []).map((x) => Number(x.id))),
    others: (r.others ?? []).map((x) => ({ workspaceId: Number(x.id), servedBy: x.served_by as string | null, servedUntil: x.served_until as string | null, work: Number(x.work) === 1 })),
  };
}

/**
 * Starts the queued calls of the workspace that belong to any leased model call's run, while `holder` holds its serve lease: one
 * `UPDATE ... RETURNING`, oldest first. The arguments returned are the stored ones in full, as claimQueuedCalls returns them.
 * `deadlineAt`: the claimed rows' deadline until their exec starts (null: none).
 */
export async function claimHostedCalls(db: Db, workspaceId: number, holder: string, deadlineAt: string | null = null): Promise<{ id: number; tool: string; args: string; runId: number | null }[]> {
  const q = queryDb(db);
  // A row write: the claim locks the workspace row for share, so a takeover of the serve lease (which updates that row) waits for
  // it, and a claim after a takeover sees the new holder and takes nothing.
  const lease = q.k.selectFrom("main.workspaces").select((eb) => eb.lit(1).as("one")).where("id", "=", workspaceId).where("served_by", "=", holder);
  const rows = await atomically(db, 1, async () => await q.all(q.k.updateTable("main.workspace_calls").set({ state: "running", started_at: new Date().toISOString(), held_by: holder, deadline_at: deadlineAt })
    .where("workspace_id", "=", workspaceId).where("state", "=", "queued").where("run_id", "in", leasedRuns(db))
    .where((eb) => eb.exists(db.dialect === "postgres" ? lease.forShare() : lease))
    .returning(["id", "tool", "args", "run_id"])));
  return rows.map((r) => ({ id: Number(r.id), tool: r.tool, args: r.args, runId: r.run_id === null ? null : Number(r.run_id) })).sort((a, b) => a.id - b.id);
}

/** Calls of the workspace under a leased model call's run still marked running, for a new holder's takeover; oldest first. 1 statement. */
export async function loadRunningHosted(db: Db, workspaceId: number): Promise<WorkspaceCallRow[]> {
  const q = queryDb(db);
  return await q.all(q.k.selectFrom("main.workspace_calls").selectAll().where("workspace_id", "=", workspaceId).where("state", "=", "running")
    .where("run_id", "in", leasedRuns(db)).orderBy("id"));
}

/**
 * The model calls bound to the workspace that are queued or leased, and the calls of `also` in any state: each one's state and
 * the run of its last lease. 2 statements in one wave.
 */
export async function loadHostedCalls(db: Db, workspaceId: number, also: readonly number[]): Promise<Map<number, { state: string; runId: number | null }>> {
  const q = queryDb(db);
  const [bound, known] = await db.together(() => Promise.all([
    q.all(boundCallsOf(db, workspaceId).where("state", "in", ["queued", "leased"])) as Promise<{ id: number; state: string; run_id: number | null }[]>,
    also.length ? q.all(q.k.selectFrom("main.remote_calls").select(["id", "state", "run_id"]).where(kx.inList(db, "id", [...also], "bigint"))) : Promise.resolve([]),
  ]));
  return new Map([...bound, ...known].map((r) => [Number(r.id), { state: r.state, runId: r.run_id === null ? null : Number(r.run_id) }] as const));
}

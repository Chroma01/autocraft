// Workspaces (`workspaces`) (package build-b).
// reads: runners.remote_calls
import type { SelectQueryBuilder } from "kysely";
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { isRepoKey } from "../../owners.ts";
import { queryDb } from "../../db/query-db.ts";
import { deferWakeJobs, wakeJobs, wakeKey } from "../jobs/index.ts";
import { patchRows } from "./row-patch.ts";
import { repoStateOf, repoStateQuery, type StoredToolchain } from "./build-state.ts";
import { envsColumns, envsOf } from "./envs.ts";
import { hasWarmTarget, loadSizings } from "./sizes.ts";
import type { BoundCall, CallActivity, EnvRecord, WarmNote, WorkspacePass, WorkspaceMove, WorkspaceRequest, WorkspaceRow, WorkspaceSource, WorkspaceStateName } from "./types.ts";
import { LIVE_STATES, POD_STATES } from "./types.ts";
import { atomically, retryRows } from "../../db/rows.ts";

/** A refusal with the HTTP status the dashboard and CLI answer it with. */
export class WorkspaceError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const DEFAULT_WORKSPACE_DEADLINE_SEC = 4 * 3600;
/** `workspaces.layout` of a repository that works at the CI paths, so its builds reuse the node's warm version; others use 1. */
export const WORKSPACE_LAYOUT_CI = 2;
const NUMERIC = ["create_tries", "next_call", "volume_fresh", "resume_tries", "layout", "remote_call_id", "kubelet_moves"] as const;
const SHA = /^[0-9a-f]{40}$/;

/** Every column but the checkpoint, which only a resume and `workspace show` read. */
const COLUMNS = [
  "id", "repo", "base_sha", "base_commit", "app", "env_id", "state", "state_at", "pod", "pod_created_at", "create_tries", "pvc", "node", "limits",
  "checkpoint_at", "last_call_at", "next_call", "error", "owner", "created_at", "updated_at", "ended_at", "remote_call_id",
  "volume_fresh", "resume_tries", "checkpoint_error", "restored", "restored_at", "layout", "prepared", "warm", "warm_commit", "toolchain", "kubelet_moves",
] as const;

/** Workspace rows by ids, environment and states, remote call ids or an id subquery; `checkpoint` adds the checkpoint blob (and reads `alone`). 1 statement. */
export async function loadWorkspaces(db: Db, src: WorkspaceSource, opt: { checkpoint?: boolean } = {}): Promise<Map<number, WorkspaceRow>> {
  if (("ids" in src && !src.ids.length) || ("remoteCallIds" in src && !src.remoteCallIds.length)) return new Map();
  const q = queryDb(db);
  let b = q.k.selectFrom("main.workspaces").select(opt.checkpoint ? [...COLUMNS, "checkpoint"] as const : COLUMNS).orderBy("id");
  if ("ids" in src) b = b.where(kx.inList(db, "id", src.ids, "bigint"));
  else if ("env" in src) b = b.where("env_id", "=", src.env).where("state", "in", src.states);
  else if ("remoteCallIds" in src) b = b.where(kx.inList(db, "remote_call_id", src.remoteCallIds, "bigint"));
  else b = b.where("id", "in", src.idsFrom);
  return workspacesOf(await q.all(b, opt.checkpoint ? { alone: true } : undefined));
}

/** The query of loadWorkspaces for the rows in `states` (no checkpoint) of environment `env`, or of every one, for a statement that reads it beside its own. */
export function envWorkspacesQuery(db: Db, states: readonly WorkspaceStateName[], env?: string) {
  return queryDb(db).k.selectFrom("main.workspaces").select(COLUMNS).orderBy("id").$if(env !== undefined, (b) => b.where("env_id", "=", env!)).where("state", "in", [...states]);
}

/** The query of loadWorkspaces for the rows `ids` (no checkpoint), for a statement that reads it beside its own; workspacesOf maps its rows. */
export function workspacesByIdQuery(db: Db, ids: readonly number[]) {
  return queryDb(db).k.selectFrom("main.workspaces").select(COLUMNS).where(kx.inList(db, "id", [...ids], "bigint")).orderBy("id");
}

/** Workspace rows by id, as loadWorkspaces gives them. Pure. */
export function workspacesOf(rows: readonly Record<string, unknown>[]): Map<number, WorkspaceRow> {
  const out = new Map<number, WorkspaceRow>();
  for (const r of rows) out.set(Number(r.id), r as WorkspaceRow);
  return out;
}

const BG_TOOLS = ["shell", "shell_status", "shell_kill"];

/**
 * One pass of the workspace launcher for `envId`: the live rows; per ready workspace the calls running with their deadlines; the
 * session's background-shell bookkeeping since its pod was created; and the state of each bound remote call that is queued or leased.
 * Three statements in one wave, then one (liveBoundCalls) when a live row is bound to a call.
 */
export async function loadWorkspacePass(db: Db, envId: string, nowMs: number): Promise<WorkspacePass> {
  const q = queryDb(db), { k } = q;
  const ready = k.selectFrom("main.workspaces").select("id").where("env_id", "=", envId).where("state", "=", "ready");
  const [rows, running, background] = await db.together(() => Promise.all([
    q.all(k.selectFrom("main.workspaces").select(COLUMNS).where("env_id", "=", envId).where("state", "in", LIVE_STATES).orderBy("id")),
    q.all(k.selectFrom("main.workspace_calls").select(["workspace_id", "id", "tool", "deadline_at"]).where("state", "=", "running").where("deadline_at", ">", new Date(nowMs).toISOString())
      .where("workspace_id", "in", ready).orderBy("id")),
    q.all(k.selectFrom("main.workspace_calls as c").innerJoin("main.workspaces as w", "w.id", "c.workspace_id")
      .select(() => {
        const res = kx.jsonReadable(db, "c.result");
        return ["c.workspace_id", "c.id", "c.tool", "c.started_at", "c.finished_at", kx.jsonNum(db, res, "$.acct.bg").as("bg"), kx.jsonNum(db, res, "$.acct.limit").as("lim"),
          kx.jsonNum(db, res, "$.acct.ref").as("ref"), kx.jsonNum(db, res, "$.acct.ended").as("ended"), kx.jsonNum(db, res, "$.acct.later").as("later")] as const;
      })
      .where("w.env_id", "=", envId).where("w.state", "=", "ready").where("c.tool", "in", BG_TOOLS).where("c.state", "=", "done")
      .where((eb) => eb("c.started_at", ">=", eb.fn.coalesce("w.pod_created_at", "w.state_at"))).orderBy("c.id")),
  ]));
  const calls = new Map<number, CallActivity>();
  const slot = (id: number): CallActivity => calls.get(id) ?? calls.set(id, { running: [], background: [] }).get(id)!;
  for (const r of running) slot(Number(r.workspace_id)).running.push({ id: Number(r.id), tool: r.tool, deadlineAt: r.deadline_at! });
  for (const r of background) {
    slot(Number(r.workspace_id)).background.push({ id: Number(r.id), tool: r.tool, startedAt: r.started_at, finishedAt: r.finished_at, bg: r.bg === null ? null : Number(r.bg), limit: r.lim === null ? null : Number(r.lim),
      ref: r.ref === null ? null : Number(r.ref), ended: r.ended === null ? null : Number(r.ended), later: r.later === null ? null : Number(r.later) });
  }
  const bound = new Map<number, "queued" | "leased">();
  const queuedSince = new Map<number, number>();
  for (const [ws, live] of await liveBoundCalls(db, rows as WorkspaceRow[])) {
    const leased = live.some((c) => c.state === "leased");
    bound.set(ws, leased ? "leased" : "queued");
    if (!leased) queuedSince.set(ws, Math.max(...live.map((c) => c.queuedSince ?? Infinity)));
  }
  return { rows: rows as WorkspaceRow[], calls, bound, queuedSince };
}

/**
 * Whether workspace `id` is in use now: a bound call leased, or a call other than the launcher's checkpoint running within its
 * deadline. The launcher's last look before it parks a workspace for its run's wait. 3 statements.
 */
export async function workspaceInUse(db: Db, id: number, nowMs: number): Promise<boolean> {
  const q = queryDb(db);
  const [row, running] = await db.together(() => Promise.all([
    q.get(q.k.selectFrom("main.workspaces").select(["id", "remote_call_id"]).where("id", "=", id)),
    q.get(q.k.selectFrom("main.workspace_calls").select("id").where("workspace_id", "=", id).where("state", "=", "running").where("tool", "!=", "checkpoint")
      .where("deadline_at", ">", new Date(nowMs).toISOString()).limit(1)),
  ]));
  if (!row) return false;
  if (running) return true;
  const bound = (await liveBoundCalls(db, [{ id: Number(row.id), remote_call_id: row.remote_call_id === null ? null : Number(row.remote_call_id) }])).get(id) ?? [];
  return bound.some((c) => c.state === "leased");
}

const deadlineOf = (r: Pick<WorkspaceRequest, "limits">): number => r.limits?.deadlineSec ?? DEFAULT_WORKSPACE_DEADLINE_SEC;

/** Refuses a request whose repo, base or deadline is invalid. */
function checkRequest(r: WorkspaceRequest): void {
  if (!isRepoKey(r.repo)) throw new WorkspaceError(400, "repo must be a repository name");
  if (!SHA.test(r.baseSha)) throw new WorkspaceError(400, "the base must be a full 40-character commit sha");
  const d = deadlineOf(r);
  if (!Number.isInteger(d) || d < 300 || d > 24 * 3600) throw new WorkspaceError(400, "deadlineSec must be 300 to 86400");
}

/** Refuses environment `id` when it is not a Kubernetes one or is a warm writer (it holds the warm store's write credential, which a workspace must never see). */
function checkEnv(id: string, env: { kind: string; settings: unknown } | undefined): void {
  if (env?.kind !== "kubernetes") throw new WorkspaceError(400, `${id} is not a kubernetes environment`);
  if ((env.settings as { warmWriter?: unknown } | null)?.warmWriter === true) throw new WorkspaceError(400, `${id} is a warm writer environment and takes no workspaces`);
}

/** The row of request `r`; `warm`: its repository has a warm target, so one with a CI checkout path works there. */
const requestedRow = (r: WorkspaceRequest, warm: boolean, now: string) => ({
  repo: r.repo, base_sha: r.baseSha, app: r.app ?? null, env_id: r.envId, state: "requested", state_at: now, limits: JSON.stringify({ deadlineSec: deadlineOf(r) }),
  owner: r.owner, created_at: now, updated_at: now, layout: r.ciCheckout && warm ? WORKSPACE_LAYOUT_CI : 1, toolchain: r.toolchain,
});

/** A workspace row to insert in state `requested`. */
export type NewWorkspace = ReturnType<typeof requestedRow>;

/**
 * Records `requested` workspaces; the launcher creates each volume and pod when the environment has a free slot. Refuses the whole set
 * when a row is invalid or its environment takes no workspaces (checkEnv). A repository with a warm target works at the CI paths.
 * Returns the ids in order.
 */
export async function requestWorkspaces(db: Db, rows: WorkspaceRequest[], now: string): Promise<number[]> {
  if (!rows.length) return [];
  const q = queryDb(db), { k } = q;
  for (const r of rows) checkRequest(r);
  const envIds = [...new Set(rows.map((r) => r.envId))], ciRepos = [...new Set(rows.filter((r) => r.ciCheckout).map((r) => r.repo))];
  const [envs, sizings] = await Promise.all([
    q.all(k.selectFrom("main.build_envs").select(["id", "kind", "settings"]).where(kx.inList(db, "id", envIds))),
    loadSizings(db, ciRepos),
  ]);
  const envOf = new Map(envs.map((e) => [e.id, e]));
  for (const id of envIds) {
    const env = envOf.get(id);
    let settings: unknown = null;
    try { settings = JSON.parse(env?.settings ?? "null"); } catch { /* no settings: not a writer */ }
    checkEnv(id, env && { kind: env.kind, settings });
  }
  const values = rows.map((r) => requestedRow(r, sizings.has(r.repo) && sizings.get(r.repo)!.warmTarget !== "none", now));
  const ids: number[] = [];
  await db.write(async () => {
    // A write may run again (src/db/write-mode.ts): nothing of a try that rolled back is kept.
    ids.length = 0;
    for (const part of kx.batches(values)) ids.push(...(await q.all(k.insertInto("main.workspaces").values(part).returning("id"))).map((r) => Number(r.id)));
  });
  return ids;
}

/**
 * The stored rows a workspace request for a repo decides from: the environments (without their tasks), the repo's toolchain read,
 * and whether the repo has a warm target.
 */
export type WorkspaceBasis = { envs: EnvRecord[]; toolchain: StoredToolchain | null; warm: boolean };

/** The queries of a WorkspaceBasis besides the environments, for a statement that reads them beside its own; repoBasisOf maps their rows. */
export const repoBasisColumns = (db: Db, repo: string) => ({
  repoState: repoStateQuery(db, repo),
  repoSize: queryDb(db).k.selectFrom("main.build_sizes").select("warm_target").where("repo", "=", repo),
});

/** The repo's part of its WorkspaceBasis, from repoBasisColumns' rows. Pure. */
export function repoBasisOf(r: Readonly<Record<keyof ReturnType<typeof repoBasisColumns>, readonly Record<string, unknown>[] | null>>, repo: string): Omit<WorkspaceBasis, "envs"> {
  const { toolchain, warmBytes } = repoStateOf(r.repoState ?? [], repo);
  return { toolchain, warm: hasWarmTarget(r.repoSize?.[0]?.warm_target as string | undefined, warmBytes) };
}

/** The WorkspaceBasis of `repo` as it is now. 1 statement. */
export async function loadWorkspaceBasis(db: Db, repo: string): Promise<WorkspaceBasis> {
  const r = await kx.readColumns(db, { envs: envsColumns(db).envs, ...repoBasisColumns(db, repo) }, "build.loadWorkspaceBasis");
  return { envs: envsOf(r.envs ?? [], [], []), ...repoBasisOf(r, repo) };
}

/** The row requestWorkspaces inserts for `r`, decided from `basis` with no read; refuses what requestWorkspaces refuses. */
export function workspaceRowOf(r: WorkspaceRequest, basis: WorkspaceBasis, now: string): NewWorkspace {
  checkRequest(r);
  checkEnv(r.envId, basis.envs.find((e) => e.id === r.envId));
  return requestedRow(r, basis.warm, now);
}

/**
 * Compare-and-set moves: each row goes from one of `from` to `to` with `set`, `state_at` and `updated_at` at `now` (and `ended_at` for
 * `ended` and `failed`). Returns the ids that moved; one that was no longer in `from` (another pass, the CLI or an end got there first)
 * is absent, so a step that ran in the background never revives a row that ended meanwhile. One statement per distinct patch shape.
 */
export async function moveWorkspaces(db: Db, moves: WorkspaceMove[], now: string): Promise<Set<number>> {
  // A move out of the start wakes the jobs parked on the workspace's ready wait (src/task/workspace.ts), in the same transaction.
  const leaving = new Set(moves.filter((m) => !STARTING.includes(m.to)).map((m) => m.id));
  return await patchRows(db, "workspaces", moves.map((m) => ({
    id: m.id, from: m.from,
    set: { ...m.set, state: m.to, state_at: now, updated_at: now, ...(m.to === "ended" || m.to === "failed" ? { ended_at: now } : {}) },
  })), NUMERIC, leaving.size ? async (moved) => await wakeJobs(db, [...moved].filter((id) => leaving.has(id)).map((id) => wakeKey.workspace(id))) : undefined);
}

/**
 * Ends live workspaces whose rows the caller's write has locked, each at its own time: 1 statement, deferred in a pipelined write. The
 * caller wakes the jobs parked on them (wakeKey.workspace), which moveWorkspaces does itself.
 */
export async function endHeldWorkspaces(db: Db, rows: readonly { id: number; at: string }[]): Promise<void> {
  if (!rows.length) return;
  const q = queryDb(db);
  const update = (q.k.updateTable("main.workspaces") as any).from(kx.valuesTable(db, rows, { id: "bigint", at: "text" }, "v"))
    .set((eb: kx.Eb) => ({ state: "ended", state_at: eb.ref("v.at"), updated_at: eb.ref("v.at"), ended_at: eb.ref("v.at") }))
    .where((eb: kx.Eb) => eb.and([eb("workspaces.id", "=", eb.ref("v.id")), eb("workspaces.state", "in", LIVE_STATES)]));
  if (q.defers()) await q.defer(update); else await q.run(update);
}

/**
 * Ends the live ones of workspaces `ids`, whatever live state each is in, and wakes the jobs parked on their ready waits in the same
 * transaction. `freed`: one of them held a slot, or was parked and counted as about to resume, so the items waiting for a slot are
 * due a check (src/build/core-events.ts workspaceFreed). On Postgres one statement, then the wake.
 */
export async function endWorkspaces(db: Db, ids: readonly number[], now: string): Promise<{ ended: Set<number>; freed: boolean }> {
  if (!ids.length) return { ended: new Set(), freed: false };
  const q = queryDb(db);
  const set = { state: "ended", state_at: now, updated_at: now, ended_at: now };
  const live = q.k.selectFrom("main.workspaces").select(["id", "state"]).where(kx.inList(db, "id", ids, "bigint")).where("state", "in", LIVE_STATES).orderBy("id");
  const rows = await retryRows(db, () => atomically(db, 3, async () => {
    let was: { id: number; state: string }[];
    if (db.dialect === "postgres") {
      was = await q.all((q.k as any).with("was", () => live.forUpdate()).updateTable("main.workspaces").from("was").set(set)
        .whereRef("workspaces.id", "=", "was.id").returning(["was.id", "was.state"]));
    } else {
      was = await q.all(live);
      if (was.length) await q.run(q.k.updateTable("main.workspaces").set(set).where(kx.inList(db, "id", was.map((w) => w.id), "bigint")));
    }
    const keys = was.map((w) => wakeKey.workspace(Number(w.id)));
    if (db.defers()) await deferWakeJobs(db, keys);
    else await wakeJobs(db, keys);
    return was;
  }));
  return { ended: new Set(rows.map((r) => Number(r.id))), freed: rows.some((r) => r.state === "parked" || (POD_STATES as readonly string[]).includes(r.state)) };
}

/** The states a workspace starts in: a ready wait goes on while it is in one. */
export const STARTING: readonly WorkspaceStateName[] = ["requested", "starting", "seeding"];

/**
 * Of workspaces `ids`, those still starting (requested, starting or seeding); inside a write on Postgres their rows are locked for
 * share, so a move out of the start waits for the caller's transaction (a park, src/data/jobs/park.ts).
 */
export async function startingWorkspacesOf(db: Db, ids: number[]): Promise<number[]> {
  if (!ids.length) return [];
  const q = queryDb(db);
  const sel = q.k.selectFrom("main.workspaces").select(["id", "state"]).where(kx.inList(db, "id", ids, "bigint")).orderBy("id");
  const rows = await q.all(db.dialect === "postgres" && db.inTransaction("write") ? sel.forShare() : sel);
  return rows.filter((r) => (STARTING as readonly string[]).includes(r.state)).map((r) => Number(r.id));
}

/**
 * Every environment's workspaces that hold a pod (starting, seeding or ready): their environment, the node the row records (null
 * until the pod runs and is ready), the row's warm record (which names the node a warm copy pins the pod to) and the pod's name.
 * 1 statement.
 */
export async function loadWorkspacePlacements(db: Db): Promise<{ envId: string; node: string | null; warm: string | null; pod: string | null }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.workspaces").select(["env_id", "node", "warm", "pod"]).where("state", "in", POD_STATES).orderBy("id"), { label: "build.loadWorkspacePlacements" });
  return rows.map((r) => ({ envId: r.env_id, node: r.node, warm: r.warm, pod: r.pod }));
}

/**
 * Patches rows (`whereState` and the values of `where` are the compare-and-set); returns the number of rows changed. A row that sets the
 * checkpoint blob or has a `where` has its own statement.
 */
export async function patchWorkspaces(db: Db, rows: { id: number; whereState?: WorkspaceStateName[]; where?: Partial<Pick<WorkspaceRow, "pvc" | "pod" | "checkpoint_error" | "checkpoint_at" | "base_commit" | "restored_at">>; set: Partial<Omit<WorkspaceRow, "id">> }[]): Promise<number> {
  return (await patchRows(db, "workspaces", rows.map((r) => ({ id: r.id, ...(r.whereState ? { from: r.whereState } : {}), ...(r.where ? { where: r.where } : {}), set: r.set })), NUMERIC)).size;
}

/**
 * The calls bound to each workspace that are queued or leased: the one workspaces.remote_call_id names (the session's call, which
 * holds the workspace alone) and the read-only siblings beside it (remote_calls.workspace_id). Workspaces with none are absent.
 * 1 statement.
 */
export async function liveBoundCalls(db: Db, rows: readonly Pick<WorkspaceRow, "id" | "remote_call_id">[]): Promise<Map<number, BoundCall[]>> {
  const out = new Map<number, BoundCall[]>();
  if (!rows.length) return out;
  const primary = new Map(rows.flatMap((r) => (r.remote_call_id === null ? [] : [[Number(r.remote_call_id), Number(r.id)] as const])));
  const calls = await queryDb(db).all(liveBoundCallsQuery(db, rows.map((r) => Number(r.id)), [...primary.keys()]));
  for (const c of calls) {
    const id = Number(c.id), s = c.state;
    if (s !== "queued" && s !== "leased") continue;
    // The call a workspace names as its session's is that workspace's, whatever workspace_id it carries.
    const ws = primary.get(id) ?? Number(c.workspace_id);
    let l = out.get(ws);
    if (!l) out.set(ws, l = []);
    const since = Number(c.since);
    l.push({ id, state: s, alone: primary.has(id), queuedSince: s === "queued" ? (c.queued_since === null ? since : Number(c.queued_since)) : null, leasedSince: s === "leased" ? (c.leased_at === null ? since : Number(c.leased_at)) : null });
  }
  return out;
}

/**
 * The queued or leased calls bound to workspaces `ids` and to those of the id subquery `idsFrom`, as liveBoundCalls binds them: the
 * call a workspace names as its session's is that workspace's, whatever workspace_id it carries. Each call once. 1 statement.
 */
export async function openCallsOfWorkspaces(db: Db, src: { ids: readonly number[]; idsFrom: SelectQueryBuilder<any, any, { id: number }> }): Promise<{ id: number; workspaceId: number }[]> {
  const q = queryDb(db);
  const named = q.k.selectFrom(kx.jsonEach(db, kx.json(src.ids), "e", "bigint")).select("e.value as id").union(src.idsFrom as any);
  const w = q.k.with("w", () => q.k.selectFrom("main.workspaces").select(["id", "remote_call_id"]).where("id", "in", named as any));
  const rows = await q.all(w.selectFrom("w").innerJoin("main.remote_calls as c", "c.workspace_id", "w.id").select((eb) => ["c.id", "w.id as ws", eb.lit(0).as("own")]).where("c.state", "in", LIVE_CALL)
    .unionAll(q.k.selectFrom("w" as any).innerJoin("main.remote_calls as c", "c.id", "w.remote_call_id").select((eb: any) => ["c.id", "w.id as ws", eb.lit(1).as("own")]).where("c.state", "in", LIVE_CALL) as any)
    .orderBy("own"));
  return [...new Map(rows.map((r) => [Number(r.id), { id: Number(r.id), workspaceId: Number(r.ws) }])).values()];
}

const LIVE_CALL = ["queued", "leased"] as const;
const BOUND_COLS = ["id", "workspace_id", "state", "since", "queued_since", "leased_at"] as const;

/**
 * The query of liveBoundCalls: the queued or leased calls bound to workspaces `ids` by remote_calls.workspace_id, and those among
 * `primaryIds` (the calls the workspaces name as their sessions') bound to none of them that way, each once, by id. Two arms of a
 * UNION ALL, so each reads its own index (remote_calls_workspace, the primary key) rather than one scan for an OR of both.
 */
export function liveBoundCallsQuery(db: Db, ids: readonly number[], primaryIds: readonly number[]) {
  const k = queryDb(db).k;
  const byWorkspace = k.selectFrom("main.remote_calls").select(BOUND_COLS).where(kx.inList(db, "workspace_id", [...ids], "bigint")).where("state", "in", LIVE_CALL);
  if (!primaryIds.length) return byWorkspace.orderBy("id");
  const named = k.selectFrom("main.remote_calls").select(BOUND_COLS).where(kx.inList(db, "id", [...primaryIds], "bigint")).where("state", "in", LIVE_CALL)
    .where((eb) => eb.or([eb("workspace_id", "is", null), kx.inList(db, "workspace_id", [...ids], "bigint", true)]));
  return byWorkspace.unionAll(named).orderBy("id");
}

/**
 * The query of liveBoundCalls for workspace `id`, for a statement that reads it beside its own: its calls that are queued or leased,
 * the one workspaces.remote_call_id names (`alone`) and those bound by remote_calls.workspace_id, each once. Two arms of a UNION
 * ALL, each on its own index (remote_calls_workspace, the primary key). boundCallsOf maps its rows.
 */
export function boundCallsQuery(db: Db, id: number) {
  const k = queryDb(db).k;
  const primary = () => k.selectFrom("main.workspaces as w").select("w.remote_call_id").where("w.id", "=", id);
  const siblings = k.selectFrom("main.remote_calls as c").select((eb) => ["c.id", "c.state", "c.since", "c.queued_since", eb.case().when("c.id", "in", primary()).then(1).else(0).end().as("alone")])
    .where("c.workspace_id", "=", id).where("c.state", "in", LIVE_CALL);
  const named = k.selectFrom("main.remote_calls as c").select((eb) => ["c.id", "c.state", "c.since", "c.queued_since", eb.lit(1).as("alone")])
    .where("c.id", "=", (eb) => eb.selectFrom("main.workspaces as w").select("w.remote_call_id").where("w.id", "=", id)).where("c.state", "in", LIVE_CALL)
    .where((eb) => eb.or([eb("c.workspace_id", "is", null), eb("c.workspace_id", "!=", id)]));
  return siblings.unionAll(named).orderBy("id");
}

/** The calls of boundCallsQuery's rows, as liveBoundCalls lists them for their workspace. Pure. */
export function boundCallsOf(rows: readonly Record<string, unknown>[]): BoundCall[] {
  return rows.flatMap((r) => {
    const s = r.state;
    if (s !== "queued" && s !== "leased") return [];
    return [{ id: Number(r.id), state: s, alone: Number(r.alone) === 1, queuedSince: s === "queued" ? Number(r.queued_since ?? r.since) : null }];
  });
}

/** The workspace whose tools call `callId` uses: its remote_calls.workspace_id, else the workspace whose remote_call_id it is. 1 or 2 statements. */
export async function callWorkspaceId(db: Db, callId: number): Promise<number | null> {
  const q = queryDb(db);
  const own = await q.get(q.k.selectFrom("main.remote_calls").select("workspace_id").where("id", "=", callId));
  if (own?.workspace_id != null) return Number(own.workspace_id);
  const ws = await q.get(q.k.selectFrom("main.workspaces").select("id").where("remote_call_id", "=", callId).orderBy("id", "desc"));
  return ws ? Number(ws.id) : null;
}

/**
 * Binds a remote call to a live workspace in the caller's transaction (after `runners.enqueueCalls`). A call that holds the
 * workspace alone (a session's turn) is refused while another call bound to it is queued or leased and is not the call's
 * parent, siblings included; a read-only `sibling` (src/build/workspace-call.ts) is refused only while a call holds the workspace
 * alone, and leaves remote_call_id as it is. Throws a 409 when refused or when the workspace is not live. One read round trip and
 * one update.
 */
export async function bindWorkspaceCall(db: Db, workspaceId: number, callId: number, o: { parentId?: number; sibling?: boolean } = {}): Promise<void> {
  const q = queryDb(db);
  await db.write(async () => {
    // The workspace and the calls bound to it in one round trip.
    const [ws, bound] = await db.together(() => Promise.all([
      q.get(q.k.selectFrom("main.workspaces").select(["id", "remote_call_id"]).where("id", "=", workspaceId).where("state", "in", LIVE_STATES)),
      q.all(boundCallsQuery(db, workspaceId)),
    ]));
    if (!ws) throw new WorkspaceError(409, `workspace ${workspaceId} is not live`);
    // Checked after the enqueue: a resumed job adopts its earlier call, which is then the one bound already.
    const others = boundCallsOf(bound).filter((c) => c.id !== callId && c.id !== o.parentId && (!o.sibling || c.alone));
    const other = others[0];
    if (other) throw new WorkspaceError(409, `workspace ${workspaceId} is in use by call ${other.id}, which is ${other.state}`);
    if (!o.sibling) await q.run(q.k.updateTable("main.workspaces").set({ remote_call_id: callId, updated_at: new Date().toISOString() }).where("id", "=", workspaceId));
  });
}

/** Takes the workspace's next `ws run` call number (`update ... returning`, a row write). Throws a 404 for a workspace that does not exist. */
export async function takeCallNumber(db: Db, id: number): Promise<number> {
  const q = queryDb(db);
  const r = await retryRows(db, () => atomically(db, 1, async () => await q.get(q.k.updateTable("main.workspaces").set((eb) => ({ next_call: eb("next_call", "+", 1) })).where("id", "=", id).returning("next_call"))));
  if (!r) throw new WorkspaceError(404, `no workspace ${id}`);
  return Number(r.next_call) - 1;
}

/** The checkpoint blob as stored (src/build/workspaces.ts unpackCheckpoint reads it); `alone`. */
export async function loadCheckpoint(db: Db, id: number): Promise<Uint8Array | null> {
  const q = queryDb(db);
  return (await q.get(q.k.selectFrom("main.workspaces").select("checkpoint").where("id", "=", id), { alone: true }))?.checkpoint ?? null;
}

/** How each workspace started its build dir: the stored `warm` JSON and the warm commit (null: a cold start). Workspaces that do not exist are absent. 1 statement. */
export async function loadWorkspaceWarm(db: Db, workspaceIds: number[]): Promise<Map<number, WarmNote>> {
  const out = new Map<number, WarmNote>();
  if (!workspaceIds.length) return out;
  const q = queryDb(db);
  for (const r of await q.all(q.k.selectFrom("main.workspaces").select(["id", "warm", "warm_commit"]).where(kx.inList(db, "id", workspaceIds, "bigint")).orderBy("id"))) {
    out.set(Number(r.id), { warm: r.warm, warmCommit: r.warm_commit });
  }
  return out;
}

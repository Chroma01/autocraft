// Reads and writes of item_sessions (design 8.1; takes over fix_sessions), and the few task and run columns the session
// itself sets: which session a task ran in, and the call and workspace of a run. T1.5. Each write here is one statement on one row
// (a compare-and-set, an insert the unique index guards), run as a row write (src/db/rows.ts): it takes no writer lock, so the
// session's turns, a park and a resume never wait for the writes of other items.
import type { Compilable } from "kysely";
import type { Db } from "../../db/index.ts";
import { takeRepliesQuery } from "../runners/calls-read.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import type { ItemKey } from "../../item/contract.ts";
import type { ItemSession, Outcome, PassRecord, ReviewSteer, SessionForm, Task, TaskKind, TaskResult, TaskState, TurnState } from "../../task/contract.ts";
import type { NewWorkspace } from "../build/index.ts";
import { STOPPED_LAYERS } from "./stops.ts";
import { domainWrite } from "../../db/domain-write.ts";
import { sessionWorkspaceDomain } from "../../db/domains.ts";
import { atomically, retryRows } from "../../db/rows.ts";

type Raw = Record<string, any>;
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const parse = <T>(v: unknown): T | null => {
  if (typeof v !== "string") return null;
  try { return JSON.parse(v) as T; } catch { return null; }
};

const sessionOf = (r: Raw): ItemSession => ({
  id: Number(r.id), item: { repo: r.repo, number: Number(r.number) }, form: r.form === "push" ? "push" : "read-only",
  workspaceId: str(r.workspace_id), head: str(r.head), lastCallId: str(r.last_call_id), state: r.state === "live" ? "live" : "ended",
  turns: Number(r.turns), cost: Number(r.cost), startedAt: r.started_at, endedAt: str(r.ended_at), gated: str(r.gated_call_id) === (str(r.last_call_id) ?? ""),
});

/** The item's live session of `form`; for the read-only form, the newest. 1 statement. */
export async function liveSession(db: Db, item: ItemKey, form: SessionForm): Promise<ItemSession | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.item_sessions").selectAll().where("repo", "=", item.repo).where("number", "=", item.number)
    .where("form", "=", form).where("state", "=", "live").orderBy("id", "desc").limit(1));
  return r ? sessionOf(r) : null;
}

/** Inserts a live session; the unique index refuses a second live pushing session for the item. 1 statement. */
export async function insertSession(db: Db, s: Omit<ItemSession, "id" | "state" | "turns" | "cost" | "endedAt" | "gated">): Promise<ItemSession> {
  const q = queryDb(db);
  const r = await retryRows(db, () => atomically(db, 1, async () => await q.get(q.k.insertInto("main.item_sessions").values({
    repo: s.item.repo, number: s.item.number, form: s.form, workspace_id: s.workspaceId, head: s.head, last_call_id: s.lastCallId, gated_call_id: s.lastCallId ?? "",
    state: "live", turns: 0, cost: 0, started_at: s.startedAt, ended_at: null,
  }).returningAll())));
  if (!r) throw new Error(`item session of ${s.item.repo}#${s.item.number} not inserted`);
  return sessionOf(r);
}

/** Moves a live session on; false when it was not live. 1 statement. */
export async function updateSession(db: Db, id: number, patch: SessionPatch): Promise<boolean> {
  const q = queryDb(db);
  const r = await retryRows(db, () => atomically(db, 1, async () => await q.get(sessionUpdate(db, id, patch).returning("id"))));
  return !!r;
}

type SessionPatch = { workspaceId?: string | null; head?: string | null; lastCallId?: string | null; addTurns?: number; addCost?: number };

/** The statement of updateSession. */
const sessionUpdate = (db: Db, id: number, patch: SessionPatch) => queryDb(db).k.updateTable("main.item_sessions").set((eb) => ({
  ...(patch.workspaceId !== undefined && { workspace_id: patch.workspaceId }),
  ...(patch.head !== undefined && { head: patch.head }),
  // Only a gated session goes on (src/task/session.ts), so its next call keeps it one.
  ...(patch.lastCallId !== undefined && { last_call_id: patch.lastCallId, gated_call_id: patch.lastCallId ?? "" }),
  turns: eb("turns", "+", patch.addTurns ?? 0),
  cost: eb("cost", "+", patch.addCost ?? 0),
})).where("id", "=", id).where("state", "=", "live");

/**
 * Requests workspace `row` for live session `o.sessionId`: inserts it, moves the session to it at `o.head` and, with `o.runId`, notes
 * it on that live run (requested_workspace_id), so the run's next job finds it while it starts. Its id, or null with nothing
 * written when the session is not live. One commit under the session's own domain, not the workspace slots' or the item's: the
 * claim that started the run counted its slot as an unplaced run, and this write moves that count to the workspace row and the
 * session that holds it at once, so a claim counting the slots meanwhile counts it once either way (src/item/facts.ts
 * workspacePool). It writes no item core row. On Postgres one statement and one round trip.
 */
export async function requestSessionWorkspace(db: Db, row: NewWorkspace, o: { sessionId: number; head: string; runId?: number }): Promise<number | null> {
  const q = queryDb(db);
  const locks = [sessionWorkspaceDomain(o.sessionId)], why = "rows outside the session's workspace request";
  if (db.dialect === "postgres") {
    const k = q.k as any;
    const names = Object.keys(row) as (keyof NewWorkspace)[];
    const v = kx.valuesTable(db, [row], Object.fromEntries(names.map((n) => [n, typeof row[n] === "number" ? "bigint" as const : "text" as const])), "v");
    const id = (eb: any) => eb.cast("w.id", "text");
    let stmt = k.with("s", (c: any) => c.selectFrom("main.item_sessions").select("id").where("id", "=", o.sessionId).where("state", "=", "live").forUpdate())
      .with("w", (c: any) => c.insertInto("main.workspaces").columns(names)
        .expression((eb: any) => eb.selectFrom("s").innerJoin(v, (j: any) => j.onTrue()).select(names.map((n) => `v.${n}`))).returning("id"))
      .with("m", (c: any) => c.updateTable("main.item_sessions").from("w").set((eb: any) => ({ workspace_id: id(eb), head: o.head }))
        .where("item_sessions.id", "=", o.sessionId).where("item_sessions.state", "=", "live"));
    if (o.runId !== undefined) {
      stmt = stmt.with("r", (c: any) => c.updateTable("main.task_runs").from("w").set((eb: any) => ({ requested_workspace_id: id(eb) }))
        .where("task_runs.id", "=", o.runId).where("task_runs.ended_at", "is", null));
    }
    const request = stmt.selectFrom("w").select("w.id");
    const [out] = db.inTransaction("write") ? await domainWrite(db, locks, why, () => q.batch([request])) : await q.batch([request], { locks });
    const made = out!.rows[0] as { id: unknown } | undefined;
    return made ? Number(made.id) : null;
  }
  return await domainWrite(db, locks, why, async () => {
    if (!await q.get(q.k.selectFrom("main.item_sessions").select("id").where("id", "=", o.sessionId).where("state", "=", "live"))) return null;
    const id = Number((await q.get(q.k.insertInto("main.workspaces").values(row).returning("id")))!.id);
    await q.run(sessionUpdate(db, o.sessionId, { workspaceId: String(id), head: o.head }));
    const note = o.runId === undefined ? null : runNote(db, o.runId, { requestedWorkspaceId: String(id) });
    if (note) await q.run(note);
    return id;
  });
}

/**
 * Ends a live session once: the workspace the ended row held (which a workspace request may have set after the caller read
 * the session), or null when it had ended. 1 statement.
 */
export async function endSessionRow(db: Db, id: number, at: string): Promise<{ workspaceId: string | null } | null> {
  const q = queryDb(db);
  const r = await retryRows(db, () => atomically(db, 1, async () => await q.get(q.k.updateTable("main.item_sessions").set({ state: "ended", ended_at: at })
    .where("id", "=", id).where("state", "=", "live").returning(["id", "workspace_id"]))));
  return r ? { workspaceId: str(r.workspace_id) } : null;
}

/** Ends live sessions whose rows the caller's write has locked, each at its own time: 1 statement, deferred in a pipelined write. */
export async function endHeldSessions(db: Db, rows: readonly { id: number; at: string }[]): Promise<void> {
  if (!rows.length) return;
  const q = queryDb(db);
  const update = (q.k.updateTable("main.item_sessions") as any).from(kx.valuesTable(db, rows, { id: "bigint", at: "text" }, "v"))
    .set((eb: kx.Eb) => ({ state: "ended", ended_at: eb.ref("v.at") }))
    .where((eb: kx.Eb) => eb.and([eb("item_sessions.id", "=", eb.ref("v.id")), eb("item_sessions.state", "=", "live")]));
  if (q.defers()) await q.defer(update); else await q.run(update);
}

/**
 * Of sessions `ids`, those still live, oldest first; inside a write on Postgres their rows are locked for it, so a workspace
 * request that moves one (updateSession) has either committed and shows here, or waits and then finds the session ended. 1 statement.
 */
export async function lockLiveSessions(db: Db, ids: readonly number[]): Promise<ItemSession[]> {
  if (!ids.length) return [];
  const q = queryDb(db);
  const sel = q.k.selectFrom("main.item_sessions").select(kx.cols("item_sessions")).where(kx.inList(db, "id", ids, "bigint")).where("state", "=", "live").orderBy("id");
  return sessionRowsOf(await q.all(db.dialect === "postgres" ? sel.forUpdate() : sel));
}

/** endSessionRow for sessions `ids`: the ids that ended, each once. 1 statement. */
export async function endSessionRows(db: Db, ids: readonly number[], at: string): Promise<Set<number>> {
  if (!ids.length) return new Set();
  const q = queryDb(db);
  const rows = await retryRows(db, () => atomically(db, 1, async () => await q.all(q.k.updateTable("main.item_sessions").set({ state: "ended", ended_at: at })
    .where(kx.inList(db, "id", ids, "bigint")).where("state", "=", "live").returning("id"))));
  return new Set(rows.map((r) => Number(r.id)));
}

/** The ids of the workspaces sessions `ids` name now, for a statement that reads those workspaces' rows. */
export const sessionWorkspaceIds = (db: Db, ids: readonly number[]) => queryDb(db).k.selectFrom("main.item_sessions")
  .select((eb) => eb.cast<number>("workspace_id", "bigint").as("id")).where(kx.inList(db, "id", ids, "bigint")).where("workspace_id", "is not", null);

/** What decides whether an item's live sessions may end: its state (null: it has no row) and its live tasks. */
export type SessionItem = { state: string | null; tasks: Pick<Task, "sessionId" | "state">[] };

/** The items of the live sessions, or of those among `ids`, by `repo#number`. 1 statement. */
export async function sessionItems(db: Db, ids?: readonly number[]): Promise<Map<string, SessionItem>> {
  const q = queryDb(db);
  const items = q.k.selectFrom("main.item_sessions").select(["repo", "number"]).distinct().where("state", "=", "live").$if(ids !== undefined, (b) => b.where(kx.inList(db, "id", ids!, "bigint")));
  const rows = await q.all(q.k.selectFrom(items.as("i"))
    .leftJoin("main.item_state as st", (j) => j.onRef("st.repo", "=", "i.repo").onRef("st.number", "=", "i.number"))
    .leftJoin("main.tasks as t", (j) => j.onRef("t.repo", "=", "i.repo").onRef("t.number", "=", "i.number").on("t.state", "in", ["queued", "running"]))
    .select(["i.repo", "i.number", "st.state as item_state", "t.id as task_id", "t.session_id", "t.state as task_state"]));
  const out = new Map<string, SessionItem>();
  for (const r of rows) {
    const key = `${r.repo}#${r.number}`;
    const it = out.get(key) ?? out.set(key, { state: r.item_state, tasks: [] }).get(key)!;
    if (r.task_id !== null) it.tasks.push({ sessionId: r.session_id === null ? null : Number(r.session_id), state: r.task_state as TaskState });
  }
  return out;
}

/** The item's sessions, oldest first. 1 statement. */
export async function sessionsOf(db: Db, item: ItemKey): Promise<ItemSession[]> {
  return sessionRowsOf(await queryDb(db).all(sessionsQuery(db, item)));
}

/** The query of sessionsOf, for a statement that reads it beside its own; sessionRowsOf maps its rows. */
export const sessionsQuery = (db: Db, item: ItemKey) => queryDb(db).k.selectFrom("main.item_sessions").select(kx.cols("item_sessions"))
  .where("repo", "=", item.repo).where("number", "=", item.number).orderBy("id");

/** Every live session, for the sweep that ends those of closed or merged items. 1 statement. */
export async function liveSessions(db: Db): Promise<ItemSession[]> {
  return sessionRowsOf(await queryDb(db).all(liveSessionsQuery(db)));
}

/** The query of liveSessions, for a statement that reads it beside its own; sessionRowsOf maps its rows. */
export const liveSessionsQuery = (db: Db) => queryDb(db).k.selectFrom("main.item_sessions").select(kx.cols("item_sessions")).where("state", "=", "live").orderBy("id");
export const sessionRowsOf = (rows: readonly Record<string, unknown>[]): ItemSession[] => rows.map(sessionOf);

/**
 * Records the session a task runs in (tasks.session_id). The task's row is among its item's facts, so on Postgres the write also
 * takes the item's row lock shared, in a CTE the update waits on, and waits for a reducer step that holds it (lockItemRow): the
 * step's facts, read under that lock and followed in memory after its own writes (src/item/apply-plan.ts), stay what the item
 * holds until the step commits. 1 statement.
 */
export async function bindTaskSession(db: Db, taskId: number, sessionId: number): Promise<void> {
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 1, async () => {
    if (db.dialect !== "postgres") return await q.run(q.k.updateTable("main.tasks").set({ session_id: sessionId }).where("id", "=", taskId));
    const lock = q.k.selectFrom("main.tasks as t").innerJoin("main.item_state as st", (j) => j.onRef("st.repo", "=", "t.repo").onRef("st.number", "=", "t.number"))
      .select("st.repo").where("t.id", "=", taskId).forKeyShare("st");
    // The count runs the locking CTE in full and is always true, so a task whose item has no item_state row is still bound.
    await q.run(q.k.with("l", () => lock).updateTable("main.tasks").set({ session_id: sessionId }).where("id", "=", taskId)
      .where((eb) => eb(eb.selectFrom("l").select(eb.fn.countAll().as("n")), ">=", 0)));
  }));
}

/** The run's first model call (task_runs.first_call_id, noteRun), null before it has one. 1 statement. */
export async function loadFirstCallId(db: Db, runId: number): Promise<string | null> {
  const q = queryDb(db);
  return str((await q.get(q.k.selectFrom("main.task_runs").select("first_call_id").where("id", "=", runId)))?.first_call_id);
}

/**
 * Records the workspace and the latest model call of a live run (its first in first_call_id), and adds a turn's cost (`addCostUnreported`: turns that reported none).
 * `fellBack`: a follow-up turn was withdrawn for a fresh session (`from`) and asked again as call `to`; a first_call_id that names
 * `from` names `to` instead, the call that ran. `firstCallId`: a call that may be the run's first but is not its call to resume
 * (a review pass's), noted in first_call_id only, never in call_id. `turnState`: the turn loop's state before that call (TaskRun.turnState). 1 statement.
 */
export async function noteRun(db: Db, runId: number, p: RunNote): Promise<void> {
  const stmt = runNote(db, runId, p);
  if (!stmt) return;
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 1, async () => await q.run(stmt)));
}

/**
 * noteRun while the run's task still runs: false, noting nothing, when the task no longer runs or the run has ended. The check
 * and the note are one statement.
 */
export async function noteRunIfRunning(db: Db, runId: number, p: RunNote): Promise<boolean> {
  const stmt = runNote(db, runId, p);
  if (!stmt) return false;
  const q = queryDb(db);
  const guarded = stmt.where((eb) => eb(eb.selectFrom("main.tasks").select("state").whereRef("main.tasks.id", "=", "main.task_runs.task_id"), "=", "running")).returning("id");
  return !!(await retryRows(db, () => atomically(db, 1, async () => await q.get(guarded))));
}

type RunNote = { callId?: string | null; turnState?: TurnState; firstCallId?: string; workspaceId?: string | null; requestedWorkspaceId?: string; addTurns?: number; addCost?: number; addCostUnreported?: number; addLoginCuts?: number; fellBack?: { from: string; to: string } };

/** The statement of noteRun; null when `p` notes nothing. */
function runNote(db: Db, runId: number, p: RunNote) {
  if (p.callId === undefined && p.turnState === undefined && p.firstCallId === undefined && p.workspaceId === undefined && p.requestedWorkspaceId === undefined && !p.addTurns && !p.addCost && !p.addCostUnreported && !p.addLoginCuts && !p.fellBack) return null;
  const fellBack = p.fellBack;
  const firstCallId = p.callId == null && !fellBack ? p.firstCallId : undefined;
  return queryDb(db).k.updateTable("main.task_runs").set((eb) => ({
    ...(p.callId !== undefined && { call_id: p.callId }),
    ...(p.turnState !== undefined && { turn_state: JSON.stringify(p.turnState) }),
    ...(p.callId != null && !fellBack && { first_call_id: eb.fn.coalesce("first_call_id", eb.val(p.callId)) }),
    ...(firstCallId !== undefined && { first_call_id: eb.fn.coalesce("first_call_id", eb.val(firstCallId)) }),
    ...(fellBack && { first_call_id: eb.case().when("first_call_id", "=", fellBack.from).then(eb.val(fellBack.to)).else(p.callId != null ? eb.fn.coalesce("first_call_id", eb.val(p.callId)) : eb.ref("first_call_id")).end() }),
    ...(p.workspaceId !== undefined && { workspace_id: p.workspaceId }),
    ...(p.requestedWorkspaceId !== undefined && { requested_workspace_id: p.requestedWorkspaceId }),
    ...(p.addTurns && { turns: eb("turns", "+", p.addTurns) }),
    ...(p.addCost && { cost: eb("cost", "+", p.addCost) }),
    ...(p.addCostUnreported && { cost_unreported: eb("cost_unreported", "+", p.addCostUnreported) }),
    ...(p.addLoginCuts && { login_cuts: eb("login_cuts", "+", p.addLoginCuts) }),
  })).where("id", "=", runId).where("ended_at", "is", null);
}

/**
 * A session turn's bookkeeping in one write: updateSession's `session` patch of live session `sessionId` and noteRun's `run`
 * note of live run `runId`. On Postgres one round trip (a batch, BEGIN and COMMIT with it); SQLite runs them in one transaction.
 * With `reply`, the turn's call's reply is taken and its run ended in the same write.
 */
export async function recordTurn(db: Db, o: { sessionId: number; session: SessionPatch; runId: number; run: RunNote }, reply?: TurnCallEnd): Promise<void> {
  const q = queryDb(db);
  const note = runNote(db, o.runId, o.run);
  const own = [sessionUpdate(db, o.sessionId, o.session), ...(note ? [note] : [])];
  if (reply) return await reply.finish([takeRepliesQuery(db, [reply.callId], reply.nowMs), ...own]);
  await retryRows(db, () => q.batch(own, { rows: true }));
}

/**
 * The turn's call, whose reply its record takes (takeReplies) and whose run it ends: `finish` writes the run's end with the
 * statements it is given, in one write (src/agents/runs.ts finishCallRunWith).
 */
export type TurnCallEnd = { callId: number; nowMs: number; finish: (also: readonly Compilable<unknown>[]) => Promise<void> };

/**
 * A task job that did not run the open run before takes it over from a job that ended (src/runner/core-steps.ts taskStep): counts
 * that job's end on the run. False, counting nothing, when `max` jobs have ended on it already or it ended. 1 statement.
 */
export async function takeOverRun(db: Db, runId: number, max: number): Promise<boolean> {
  const q = queryDb(db);
  return !!(await retryRows(db, () => atomically(db, 1, async () => await q.get(q.k.updateTable("main.task_runs").set((eb) => ({ job_ends: eb("job_ends", "+", 1) }))
    .where("id", "=", runId).where("ended_at", "is", null).where("job_ends", "<", max).returning("id")))));
}

/** The query of loadPassRecord or loadSteerRecord, for a statement that reads it beside its own; runRecordOf maps its row. */
export const runRecordQuery = (db: Db, runId: number, record: "pass_record" | "steer_record") => queryDb(db).k.selectFrom("main.task_runs").select(record).where("id", "=", runId);

/** A run's record as loadPassRecord or loadSteerRecord gives it, from runRecordQuery's row (none: the run is gone). Pure. */
export const runRecordOf = <T extends PassRecord | ReviewSteer>(r: Raw | undefined, record: "pass_record" | "steer_record"): T | null => parse<T>(r?.[record]);

/** A run's passes record (task_runs.pass_record), null when it has none. 1 statement. */
export async function loadPassRecord(db: Db, runId: number): Promise<PassRecord | null> {
  return runRecordOf<PassRecord>(await queryDb(db).get(runRecordQuery(db, runId, "pass_record")), "pass_record");
}

/** Replaces a live run's passes record (null clears it). 1 statement. */
export async function savePassRecord(db: Db, runId: number, record: PassRecord | null): Promise<void> {
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 1, async () => await q.run(q.k.updateTable("main.task_runs").set({ pass_record: record === null ? null : JSON.stringify(record) }).where("id", "=", runId).where("ended_at", "is", null))));
}

/** A review run's steer record (task_runs.steer_record), null when it has none. 1 statement. */
export async function loadSteerRecord(db: Db, runId: number): Promise<ReviewSteer | null> {
  return runRecordOf<ReviewSteer>(await queryDb(db).get(runRecordQuery(db, runId, "steer_record")), "steer_record");
}

/** Replaces a live run's steer record; false when the run has ended. 1 statement. */
export async function saveSteerRecord(db: Db, runId: number, record: ReviewSteer): Promise<boolean> {
  const q = queryDb(db);
  const r = await retryRows(db, () => atomically(db, 1, async () => await q.get(q.k.updateTable("main.task_runs").set({ steer_record: JSON.stringify(record) }).where("id", "=", runId).where("ended_at", "is", null).returning("id"))));
  return !!r;
}

/**
 * Changes a live run's steer record in place: `change` gets the stored record and returns the new one, or null to leave it. The
 * write is a compare-and-set on the text read, so two writers (the steer, and the review's executor marking what its calls took)
 * never overwrite each other; it reads again when another writer got in first. False when nothing was written: no record, the run
 * has ended, `change` declined, or it kept losing the race.
 */
export async function updateSteerRecord(db: Db, runId: number, change: (r: ReviewSteer) => ReviewSteer | null): Promise<boolean> {
  const q = queryDb(db);
  for (let i = 0; i < 5; i++) {
    const row = await q.get(q.k.selectFrom("main.task_runs").select(["steer_record", "ended_at"]).where("id", "=", runId));
    const cur = row && row.ended_at === null ? parse<ReviewSteer>(row.steer_record) : null;
    if (!row || !cur) return false;
    const next = change(cur);
    if (next === null) return false;
    const r = await retryRows(db, () => atomically(db, 1, async () => await q.get(q.k.updateTable("main.task_runs").set({ steer_record: JSON.stringify(next) })
      .where("id", "=", runId).where("ended_at", "is", null).where("steer_record", "=", row.steer_record).returning("id"))));
    if (r) return true;
  }
  return false;
}

/** The turns of a task's runs cut by a renewal of their Task Runner's harness login (task_runs.login_cuts). 1 statement. */
export async function loginCutsOf(db: Db, taskId: number): Promise<number> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.task_runs").select((eb) => eb.fn.sum<number | string | null>("login_cuts").as("n")).where("task_id", "=", taskId));
  return Number(r?.n ?? 0);
}

/** A task that ran in a session before, for the note a resumed session gets. */
export type EarlierTask = { id: number; kind: TaskKind; outcome: Outcome | null; summary: string | null; pushedHead: string | null };

/** The ended tasks of a session other than `exceptTask`, oldest first. 1 statement. */
export async function earlierTasks(db: Db, sessionId: number, exceptTask: number): Promise<EarlierTask[]> {
  return earlierTasksOf(await queryDb(db).all(earlierTasksQuery(db, { sessionId }, exceptTask))).get(sessionId) ?? [];
}

/**
 * The query of earlierTasks, for a statement that reads it beside its own: the ended tasks other than `exceptTask` of session
 * `sessionId`, or of every live session of `item`; earlierTasksOf maps its rows.
 */
export const earlierTasksQuery = (db: Db, of: { sessionId: number } | { item: ItemKey }, exceptTask: number) => {
  const k = queryDb(db).k;
  const sel = k.selectFrom("main.tasks").select(["id", "kind", "outcome", "result", "pushed_head", "session_id"]);
  const inSessions = "sessionId" in of ? sel.where("session_id", "=", of.sessionId)
    : sel.where("session_id", "in", k.selectFrom("main.item_sessions").select("id").where("repo", "=", of.item.repo).where("number", "=", of.item.number).where("state", "=", "live"));
  return inSessions.where("id", "<>", exceptTask).where("state", "=", "done").orderBy("id");
};

/** earlierTasksQuery's rows by session, oldest first. Pure. */
export function earlierTasksOf(rows: readonly Raw[]): Map<number, EarlierTask[]> {
  const out = new Map<number, EarlierTask[]>();
  for (const r of rows) {
    const t: EarlierTask = { id: Number(r.id), kind: r.kind as TaskKind, outcome: (r.outcome ?? null) as Outcome | null, summary: parse<TaskResult>(r.result)?.summary ?? null, pushedHead: str(r.pushed_head) };
    const sid = Number(r.session_id);
    (out.get(sid) ?? out.set(sid, []).get(sid)!).push(t);
  }
  return out;
}

/**
 * An ended run of an earlier try of a task, for the note the next try's fresh session gets (design 3.5): its outcome, or
 * `stopped` for a session stopped at its progress limits.
 */
export type EarlierTry = { try: number; outcome: Outcome | null; stopped?: true; error: string | null };

/** The outcome and progress-stop ends of a task's runs before `beforeTry`, oldest first (infra ends are no tries and are left out). 1 statement. */
export async function earlierTries(db: Db, taskId: number, beforeTry: number): Promise<EarlierTry[]> {
  return earlierTriesOf(await queryDb(db).all(earlierTriesQuery(db, taskId, beforeTry)));
}

/** The query of earlierTries, for a statement that reads it beside its own; earlierTriesOf maps its rows. */
export const earlierTriesQuery = (db: Db, taskId: number, beforeTry: number) => queryDb(db).k.selectFrom("main.task_runs").select(["try", "end_kind", "layer", "outcome", "error"])
  .where("task_id", "=", taskId).where("try", "<", beforeTry)
  .where((eb) => eb.or([eb("end_kind", "=", "outcome"), eb.and([eb("end_kind", "=", "infra"), eb("layer", "in", [...STOPPED_LAYERS])])])).orderBy("id");

/** earlierTriesQuery's rows as earlierTries gives them. Pure. */
export const earlierTriesOf = (rows: readonly Raw[]): EarlierTry[] =>
  rows.map((r) => ({ try: Number(r.try), outcome: (r.outcome ?? null) as Outcome | null, ...(r.end_kind === "infra" && { stopped: true as const }), error: str(r.error) }));

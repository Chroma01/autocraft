// What the tasks and items that stop hold, read for src/task/stop.ts stopWork in the write that ends it: live sessions, open runs, the
// workspaces both work in and the open model calls. On Postgres the session, call and workspace rows are locked, so what the caller
// writes on them is what it read; a workspace request that moved a session is waited for by the sessions' lock, and the statements
// after it read the workspace it moved to. Send heldSessions first.
// reads: runners.remote_calls, runners.remote_call_items, build.workspaces
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import type { ItemKey } from "../../item/contract.ts";
import type { ItemSession } from "../../task/contract.ts";
import { sessionRowsOf } from "./sessions.ts";

/** The work to read: of cancelled tasks, of single sessions (`workspaceId`: one more workspace of it), and every idle session of ended items. */
export type StopScope = {
  tasks: readonly { id: number; sessionId: number | null; item: ItemKey; pushes: boolean }[];
  sessions: readonly { id: number; item: ItemKey; workspaceId: number | null }[];
  ended: readonly ItemKey[];
  /** The prompts whose open calls are a pushing task's when its item is their only one. */
  promptIds: readonly string[];
};

export type HeldWork = {
  runs: { taskId: number; workspaceId: number | null; callId: number | null }[];
  /** `item`: the call's item, when it names one alone. */
  calls: { id: number; runId: number | null; workspaceId: number | null; promptId: string; item: ItemKey | null }[];
  workspaces: { id: number; state: string; callId: number | null }[];
};

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const pairs = (items: readonly ItemKey[]): [string, number][] => [...new Map(items.map((i) => [`${i.repo}#${i.number}`, [i.repo, i.number] as [string, number]])).values()];
const LIVE_CALL = ["queued", "leased"];

/** The live sessions of `s`, unordered and unlocked; null when it can have none. */
function sessionsIn(db: Db, s: StopScope) {
  const ids = [...new Set([...s.tasks.flatMap((t) => t.sessionId ?? []), ...s.sessions.map((x) => x.id)])];
  if (!ids.length && !s.ended.length) return null;
  const items = pairs([...s.tasks.filter((t) => t.sessionId !== null).map((t) => t.item), ...s.sessions.map((x) => x.item), ...s.ended]);
  return (queryDb(db).k as any).selectFrom("main.item_sessions as s").where("s.state", "=", "live").where(kx.refIn(db, "s", items))
    .where((eb: kx.Eb) => eb.or([
      ...(ids.length ? [kx.inList(db, "s.id", ids, "bigint")] : []),
      ...(s.ended.length ? [eb.and([kx.refIn(db, "s", pairs(s.ended)), eb.not(busy(eb))])] : []),
    ]));
}

/** Whether a live task of the item runs in session `s`. */
const busy = (eb: kx.Eb) => eb.exists(eb.selectFrom("main.tasks as bt").select(eb.lit(1).as("one")).whereRef("bt.repo", "=", "s.repo").whereRef("bt.number", "=", "s.number")
  .whereRef("bt.session_id", "=", "s.id").where("bt.state", "in", ["queued", "running"]));

const locked = (db: Db, q: any, alias: string): any => (db.dialect === "postgres" ? q.forUpdate(alias) : q);

/** The live sessions of `s`, oldest first; `busy`: a live task runs in it. 1 statement. */
export async function heldSessions(db: Db, s: StopScope): Promise<(ItemSession & { busy: boolean })[]> {
  const from = sessionsIn(db, s);
  if (!from) return [];
  const rows = await queryDb(db).all<Record<string, unknown>>(locked(db, from.select((eb: kx.Eb) => [...kx.cols("item_sessions", "s"), eb.case().when(busy(eb)).then(1).else(0).end().as("busy")]).orderBy("s.id"), "s"));
  return sessionRowsOf(rows).map((x, i) => ({ ...x, busy: Number(rows[i]!.busy) === 1 }));
}

/** The open runs of the tasks of `s`, the workspaces they and the sessions of `s` work in, and the open calls of all of them. 3 statements, issued together. */
export async function heldWork(db: Db, s: StopScope): Promise<HeldWork> {
  const q = queryDb(db), k = q.k as any;
  const taskIds = s.tasks.map((t) => t.id);
  const runs = () => k.selectFrom("main.task_runs as r").where(kx.inList(db, "r.task_id", taskIds, "bigint")).where("r.ended_at", "is", null);
  const more = [...new Set(s.sessions.flatMap((x) => x.workspaceId ?? []))];
  const all = (arms: readonly any[]): any => arms.slice(1).reduce((a, b) => a.unionAll(b), arms[0]);
  // The workspaces of the scope: a function, as each statement and arm names them again.
  const workspaces = (): any[] => {
    const sessions = sessionsIn(db, s);
    return [
      ...(sessions ? [sessions.where("s.workspace_id", "is not", null).select((eb: kx.Eb) => eb.cast("s.workspace_id", "bigint").as("id"))] : []),
      ...(taskIds.length ? [runs().where("r.workspace_id", "is not", null).select((eb: kx.Eb) => eb.cast("r.workspace_id", "bigint").as("id"))] : []),
      ...(more.length ? [k.selectFrom("main.workspaces as mw").select("mw.id").where(kx.inList(db, "mw.id", more, "bigint"))] : []),
    ];
  };
  const some = workspaces().length > 0;
  const pushing = pairs(s.tasks.filter((t) => t.pushes).map((t) => t.item));
  const items = (eb: kx.Eb) => eb.selectFrom("main.remote_call_items as n").whereRef("n.call_id", "=", "c.id");
  const calls = [
    ...(some ? [
      k.selectFrom("main.remote_calls as b").select("b.id").where("b.workspace_id", "in", all(workspaces())).where("b.state", "in", LIVE_CALL),
      k.selectFrom("main.workspaces as w").select("w.remote_call_id as id").where("w.id", "in", all(workspaces())).where("w.remote_call_id", "is not", null),
    ] : []),
    ...(taskIds.length ? [runs().where("r.call_id", "is not", null).select((eb: kx.Eb) => eb.cast("r.call_id", "bigint").as("id"))] : []),
    ...(pushing.length && s.promptIds.length ? [k.selectFrom("main.remote_call_items as ci").innerJoin("main.remote_calls as p", "p.id", "ci.call_id").select("ci.call_id as id")
      .where(kx.refIn(db, "ci", pushing)).where("p.state", "in", LIVE_CALL).where("p.prompt_id", "in", [...s.promptIds])] : []),
  ];
  const [runRows, callRows, wsRows] = await Promise.all([
    taskIds.length ? q.all<Record<string, unknown>>(runs().select(["r.task_id", "r.workspace_id", "r.call_id"]).orderBy("r.id")) : [],
    calls.length ? q.all<Record<string, unknown>>(locked(db, k.selectFrom("main.remote_calls as c").select((eb: kx.Eb) => ["c.id", "c.run_id", "c.workspace_id", "c.prompt_id",
      items(eb).select((e: kx.Eb) => e.fn.countAll().as("n")).as("items"), items(eb).select((e: kx.Eb) => e.fn.min("n.repo").as("r")).as("repo"), items(eb).select((e: kx.Eb) => e.fn.min("n.number").as("i")).as("number")])
      .where("c.id", "in", all(calls)).where("c.state", "in", LIVE_CALL).orderBy("c.id"), "c")) : [],
    some ? q.all<Record<string, unknown>>(locked(db, k.selectFrom("main.workspaces as w").select(["w.id", "w.state", "w.remote_call_id"]).where("w.id", "in", all(workspaces())).orderBy("w.id"), "w")) : [],
  ]);
  return {
    runs: runRows.map((r) => ({ taskId: Number(r.task_id), workspaceId: num(r.workspace_id), callId: num(r.call_id) })),
    calls: callRows.map((r) => ({ id: Number(r.id), runId: num(r.run_id), workspaceId: num(r.workspace_id), promptId: String(r.prompt_id), item: Number(r.items) === 1 ? { repo: String(r.repo), number: Number(r.number) } : null })),
    workspaces: wsRows.map((r) => ({ id: Number(r.id), state: String(r.state), callId: num(r.remote_call_id) })),
  };
}

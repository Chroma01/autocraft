// The end of a task's work when the task ends other than by its own run (design 2.5: a hold, backlog, close, merge, reopen,
// a head move or a person's request that replaces it cancels the task). The reducer moves the task row; these end what the
// run holds outside it, in the reducer's transaction: its model calls are withdrawn (a leased one stops on its Task Runner,
// which frees the slot) and its read-only session and workspace end. After the commit, its gate's build tasks are cancelled
// and the items waiting for the freed workspace are re-checked; for a person's command that may be after the command has
// answered (src/commands/request.ts). The run itself sees its calls fail or its task no longer running and stops
// (src/task/session.ts TaskStoppedError).
import type { Db } from "../db/index.ts";
import { itemId, type Event, type ItemKey } from "../item/contract.ts";
import { emit } from "../item/events.ts";
import type { ItemSession, Task, TaskRun } from "./contract.ts";
import { endHeldSessions, endSessionRows, heldSessions, heldWork, loadTask, lockLiveSessions, runsOf, sessionsOf, sessionWorkspaceIds, type HeldWork, type StopScope } from "../data/task/index.ts";
import { loadCalls, withdrawCalls, withdrawHeldCalls, withdrawWorkCalls } from "../data/runners/index.ts";
import { cancelOpenTasks, endHeldWorkspaces, endWorkspaces, liveBoundCalls, LIVE_STATES, loadOpenTasks, loadWorkspaces, openCallsOfWorkspaces, POD_STATES } from "../data/build/index.ts";
import { loadTrackedRepos } from "../data/control/index.ts";
import { deferWakeJobs, wakeJobs, wakeKey } from "../data/jobs/index.ts";
import { capacityFreed, workspaceFreed } from "../build/core-events.ts";
import { LICENCES_STEP, LINT_STEP } from "./build-check.ts";
import { PUSH_CHECK_ID } from "./push-check.ts";
import { RESOLUTION_REVIEW_ID } from "./review/resolution.ts";

/** Who cancels the gate's build tasks, in their audit rows. */
const BY = "AutoCraft";
const GATE_STEPS: readonly string[] = [LINT_STEP, LICENCES_STEP];
/** The prompts of a pushing task's calls that no workspace is bound to. Read when used: push-check.ts imports this module. */
const workPrompts = (): readonly string[] => [PUSH_CHECK_ID, RESOLUTION_REVIEW_ID];

/** The open model calls bound to each workspace: the session's call and its read-only siblings (liveBoundCalls). */
async function boundCalls(db: Db, workspaceIds: readonly number[]): Promise<number[]> {
  if (!workspaceIds.length) return [];
  const rows = await loadWorkspaces(db, { ids: [...new Set(workspaceIds)] });
  return [...(await liveBoundCalls(db, [...rows.values()])).values()].flat().map((c) => c.id);
}

/** What cancelGateBuildTasks reads of a task. */
export type GateTask = Pick<Task, "item" | "headAtStart" | "pushes">;

/** The gate's open lint and licence builds of each pushing task's item at the task's head: one live pushing task per item (I10), so they are that task's. */
async function openGateBuilds(db: Db, tasks: readonly GateTask[]): Promise<number[]> {
  const pushing = tasks.filter((t) => t.pushes);
  if (!pushing.length) return [];
  const open = await loadOpenTasks(db, [...new Map(pushing.map((t) => [itemId(t.item), { repo: t.item.repo, number: t.item.number }])).values()]);
  return [...new Set(pushing.flatMap((task) => (open.get(itemId(task.item)) ?? [])
    .filter((t) => GATE_STEPS.includes(t.step) && (task.headAtStart === null || t.headSha === task.headAtStart)).map((t) => t.id)))];
}

const cancelBuilds = (db: Db, ids: readonly number[]): Promise<number> => cancelOpenTasks(db, ids, BY, "Cancelled: the AutoCraft task it checked ended.");

/**
 * Cancels the gate's lint and licence build tasks of pushing tasks (openGateBuilds). A clippy task otherwise keeps its build pod up to
 * its step cap. The gate's wait ends on the cancel (src/task/build-check.ts awaitBuildTask). Returns how many it cancelled.
 */
export async function cancelGateBuildTasks(db: Db, ...tasks: readonly GateTask[]): Promise<number> {
  return await cancelBuilds(db, await openGateBuilds(db, tasks));
}

/** Says which of the live sessions it is given end, by id, each with the reason its calls are withdrawn for; called on current rows, inside the write. */
export type EndCheck = (live: readonly ItemSession[]) => ReadonlyMap<number, string>;

/**
 * Ends live sessions and their workspaces in the caller's write, withdrawing the calls bound to the workspaces first; in a pipelined
 * write (WriteOptions.pipeline) the cost does not grow with the sessions. `read` may be stale: the sessions are locked and read
 * again, and `check` gives those that end. It starts what it reads itself at once, so its reads go out behind the lock. A
 * workspace request (src/task/workspace.ts make) that committed after the caller's read moved the session to a new workspace; that
 * one ends too, with its bound calls, so no live workspace stays on an ended session. Returns how many ended.
 */
export async function endSessionsWork(db: Db, read: readonly ItemSession[], at: string, check: () => Promise<EndCheck>): Promise<number> {
  if (!read.length) return 0;
  const ids = read.map((s) => s.id);
  const [live, ends, calls] = await Promise.all([
    lockLiveSessions(db, ids),
    check(),
    openCallsOfWorkspaces(db, { ids: read.flatMap((s) => (s.workspaceId === null ? [] : [Number(s.workspaceId)])), idsFrom: sessionWorkspaceIds(db, ids) }),
  ]);
  const reasons = ends(live);
  const reasonOf = new Map<number, string>();
  for (const s of [...read, ...live]) {
    const reason = reasons.get(s.id);
    if (reason !== undefined && s.workspaceId !== null) reasonOf.set(Number(s.workspaceId), reason);
  }
  const bound = calls.flatMap((c) => { const reason = reasonOf.get(c.workspaceId); return reason === undefined ? [] : [{ id: c.id, reason }]; });
  const withdraw = () => withdrawCalls(db, bound);
  const endRows = () => endSessionRows(db, [...reasons.keys()], at);
  const endWork = async () => { if ((await endWorkspaces(db, [...reasonOf.keys()], new Date(at).toISOString())).freed) await workspaceFreed(db); };
  if (db.defers()) return (await Promise.all([withdraw(), endRows(), endWork()]))[1].size;
  // Without a pipeline each waits for the one before: a statement still queued when another fails would reach the connection after
  // the ROLLBACK and commit alone.
  await withdraw();
  const ended = await endRows();
  await endWork();
  return ended.size;
}

/**
 * What a task holds outside its row: its open runs, its live session, the workspaces they work in, and the live model calls (queued
 * or leased) of its open runs and those bound to the workspaces (the session's call and its read-only siblings). A run's last call
 * that has ended, as it has between the turns of a multi-turn run, is not listed.
 */
export async function liveWorkOf(db: Db, task: Task): Promise<{ runs: TaskRun[]; sessions: ItemSession[]; workspaceIds: number[]; callIds: number[] }> {
  const [ofItem, ofTask] = await Promise.all([task.sessionId === null ? [] : sessionsOf(db, task.item), runsOf(db, task.id)]);
  const sessions = ofItem.filter((s) => s.id === task.sessionId && s.state === "live"), runs = ofTask.filter((r) => r.endedAt === null);
  const workspaceIds = [...runs.flatMap((r) => (r.workspaceId === null ? [] : [Number(r.workspaceId)])), ...sessions.flatMap((s) => (s.workspaceId === null ? [] : [Number(s.workspaceId)]))];
  const runCalls = [...new Set(runs.flatMap((r) => (r.callId === null ? [] : [Number(r.callId)])))];
  const [bound, last] = await Promise.all([boundCalls(db, workspaceIds), loadCalls(db, runCalls)]);
  const open = [...last.values()].filter((c) => c.state === "queued" || c.state === "leased").map((c) => c.id);
  const callIds = [...new Set([...bound, ...open])];
  return { runs, sessions, workspaceIds, callIds };
}

/** Tasks the reducer just ended, at `at` (stopTasks). `known`: tasks the caller holds, used in place of a read. */
export type TaskStop = { ids: readonly number[]; at: string; known?: ReadonlyMap<number, Task> };
/** An item that stopped (endItemSessions). */
export type ItemStop = { item: ItemKey; at: string; why: string };
/** A session to end (endSessionWork); `session` may be stale. */
type SessionStop = { session: ItemSession; at: string; reason: string };

/**
 * Ends the work of tasks, items and single sessions, all together: one wave of reads, under the locks of the rows it ends, then the
 * writes, which a pipelined write sends with its COMMIT. Calls are withdrawn before their sessions and workspaces end, each with the
 * reason of the first task, session or item that holds it. The gate builds of the pushing tasks are cancelled once the write committed:
 * the cancel wakes this process's gate waits, which must read outside the reducer's transaction. `send` takes the re-check of the items
 * waiting for a freed workspace (default: emit). Returns how many sessions it ended for `items` and `sessions`.
 */
export async function stopWork(db: Db, w: { tasks?: readonly TaskStop[]; items?: readonly ItemStop[]; sessions?: readonly SessionStop[] }, send: (e: Event) => Promise<unknown> | void = (e) => emit(db, e)): Promise<number> {
  const { tasks: stops = [], items = [], sessions: single = [] } = w;
  if (!stops.length && !items.length && !single.length) return 0;
  return await db.write(async () => {
    const known = new Map(stops.flatMap((s) => [...(s.known ?? [])]));
    const ats = new Map(stops.flatMap((s) => s.ids.map((id) => [id, s.at] as const)));
    const unread = [...ats.keys()].filter((id) => !known.has(id));
    for (const t of await Promise.all(unread.map((id) => loadTask(db, id)))) if (t) known.set(t.id, t);
    const tasks = [...ats.keys()].flatMap((id) => known.get(id) ?? []);
    const cancelled = tasks.filter((t) => t.state === "cancelled"), gates = tasks.filter((t) => t.pushes && (t.state === "done" || t.state === "cancelled"));
    const staleOf = (s: ItemSession): number | null => (s.workspaceId === null ? null : Number(s.workspaceId));
    const scope: StopScope = {
      tasks: cancelled, sessions: single.map((s) => ({ id: s.session.id, item: s.session.item, workspaceId: staleOf(s.session) })), ended: items.map((i) => i.item), promptIds: workPrompts(),
    };
    const mayEnd = items.length > 0 || single.length > 0 || cancelled.some((t) => !t.pushes && t.sessionId !== null);
    const first = () => heldSessions(db, scope);
    const rest = () => Promise.all([heldWork(db, scope), openGateBuilds(db, gates), mayEnd ? loadTrackedRepos(db) : null]);
    // Pipelined, all of it goes in one message; else a call that finds no session to end stops at the first reads.
    const ahead = db.defers() ? Promise.all([first(), rest()]) : null;
    const held = ahead ? (await ahead)[0] : await first();

    const byId = new Map(held.map((s) => [s.id, s]));
    const ending = new Map<number, { at: string; reason: string; workspaces: number[] }>();
    const end = (id: number, at: string, reason: string, more: number | null = null): boolean => {
      const s = byId.get(id);
      if (!s || ending.has(id)) return false;
      ending.set(id, { at, reason, workspaces: [...new Set([staleOf(s), more].filter((x) => x !== null))] });
      return true;
    };
    const reasonOf = (t: Task): string => `withdrawn: task ${t.id} (${t.kind}) was cancelled`;
    for (const t of cancelled) if (!t.pushes && t.sessionId !== null) end(t.sessionId, ats.get(t.id)!, reasonOf(t));
    let ended = 0;
    for (const s of single) if (end(s.session.id, s.at, s.reason, staleOf(s.session))) ended++;
    for (const i of items) {
      const id = itemId(i.item);
      for (const s of held) if (itemId(s.item) === id && !s.busy && end(s.id, i.at, `withdrawn: ${i.why}`)) ended++;
    }
    if (!ending.size && !cancelled.length && !gates.length) return 0;
    const [work, builds, repos] = ahead ? (await ahead)[1] : await rest();

    // The calls: those bound to the workspaces, as the session's own (which the workspace names) or beside it, and a task's own.
    const sessionCall = new Map(work.workspaces.flatMap((x) => (x.callId === null ? [] : [[x.callId, x.id] as const])));
    const reasons = new Map<number, string>();
    const withdraw = (reason: string, workspaces: readonly number[], also: (c: HeldWork["calls"][number]) => boolean = () => false): void => {
      const mine = (id: number | null | undefined): boolean => id != null && workspaces.includes(id);
      for (const c of work.calls) if (!reasons.has(c.id) && (mine(c.workspaceId) || mine(sessionCall.get(c.id)) || also(c))) reasons.set(c.id, reason);
    };
    for (const t of cancelled) {
      const runs = work.runs.filter((r) => r.taskId === t.id), s = t.sessionId === null ? undefined : byId.get(t.sessionId), id = itemId(t.item);
      withdraw(reasonOf(t), [...runs.map((r) => r.workspaceId), s ? staleOf(s) : null].filter((x) => x !== null),
        (c) => runs.some((r) => r.callId === c.id) || (t.pushes && scope.promptIds.includes(c.promptId) && c.item !== null && itemId(c.item) === id));
    }
    for (const e of ending.values()) withdraw(e.reason, e.workspaces);
    const calls = work.calls.flatMap((c) => { const reason = reasons.get(c.id); return reason === undefined ? [] : [{ id: c.id, runId: c.runId, reason }]; });
    const endAt = new Map([...ending.values()].flatMap((e) => e.workspaces.map((id) => [id, new Date(Date.parse(e.at)).toISOString()] as const)));
    const gone = work.workspaces.filter((x) => endAt.has(x.id) && (LIVE_STATES as readonly string[]).includes(x.state));

    await withdrawHeldCalls(db, calls);
    await endHeldSessions(db, [...ending].map(([id, e]) => ({ id, at: e.at })));
    await endHeldWorkspaces(db, gone.map((x) => ({ id: x.id, at: endAt.get(x.id)! })));
    const keys = [...calls.map((c) => wakeKey.call(c.id)), ...gone.map((x) => wakeKey.workspace(x.id))];
    if (db.defers()) await deferWakeJobs(db, keys); else await wakeJobs(db, keys);
    // A parked row frees a slot too when the claim counted it as about to resume (src/item/facts.ts resumingParked): the items it refused check again.
    const freed = gone.some((x) => x.state === "parked" || (POD_STATES as readonly string[]).includes(x.state)) ? capacityFreed(repos!.keys()) : null;
    if (freed) await send(freed);
    if (builds.length) db.afterCommit(async () => { await cancelBuilds(db, builds); });
    return ended;
  }, { pipeline: true });
}

/**
 * Ends a live session and its workspace, withdrawing the calls bound to the workspace first. `s` may be stale: a workspace
 * request (src/task/workspace.ts make) that committed after it was read moved the session to a new workspace; that one ends too, with
 * its bound calls, so no live workspace stays on an ended session.
 */
export async function endSessionWork(db: Db, s: ItemSession, at: string, reason: string): Promise<boolean> {
  return (await stopWork(db, { sessions: [{ session: s, at, reason }] })) > 0;
}

/**
 * The work of tasks the reducer just cancelled: the model calls bound to the workspaces their open runs and sessions work in,
 * and a pushing task's push-check and resolution review calls, are withdrawn; a read-only task's session ends with its workspace (it served only that
 * task); a pushing task's gate build tasks are cancelled once the caller's transaction commits. A pushing session stays for the item's next task, which reseeds it; it
 * ends with the item (endItemSessions). A task that ended `done` (its last run lost with no try left, or any outcome) has only
 * its gate build tasks cancelled: a lost run leaves them for the next try (src/runner/core-steps.ts lose). Live or gone tasks
 * are left alone. `known`: tasks the caller holds, used in place of a read; their `state` must be current, while what a move
 * patches beside it (outcome, result, end time) may be as read earlier.
 */
export async function stopTasks(db: Db, ids: readonly number[], at: string, known?: ReadonlyMap<number, Task>): Promise<void> {
  await stopWork(db, { tasks: [{ ids, at, ...(known ? { known } : {}) }] });
}

/**
 * The item stopped (held, put in the backlog, merged or closed): every live session of it that no live task runs in ends, with
 * its workspace and the calls bound to it. A post-merge review queued in the same step has no session yet. Returns how many ended.
 */
export async function endItemSessions(db: Db, item: ItemKey, at: string, why = "the item stopped"): Promise<number> {
  return await stopWork(db, { items: [{ item, at, why }] });
}

/**
 * For a call queued after its task's last check: when the task is no longer running (it was cancelled between the check and
 * the queue, so the cancel's withdraw did not see the call), withdraws the call and returns true.
 */
export async function withdrawIfStopped(db: Db, taskId: number, callId: number): Promise<boolean> {
  const t = await loadTask(db, taskId);
  if (t?.state === "running") return false;
  await withdrawWorkCalls(db, { ids: [callId], reason: `withdrawn: task ${taskId} is ${t?.state ?? "gone"}` });
  return true;
}

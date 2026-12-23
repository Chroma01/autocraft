// The end of a task's work when the task ends other than by its own run (design 2.5: a hold, backlog, close, merge, reopen,
// a head move or a person's request that replaces it cancels the task). The reducer moves the task row; these end what the
// run holds outside it, in the reducer's transaction: its model calls are withdrawn (a leased one stops on its Task Runner,
// which frees the slot) and its read-only session and workspace end. After the commit, its gate's build tasks are cancelled
// and the items waiting for the freed workspace are re-checked; for a person's command that may be after the command has
// answered (src/commands/request.ts). The run itself sees its calls fail or its task no longer running and stops
// (src/task/session.ts TaskStoppedError).
import type { Db } from "../db/index.ts";
import type { ItemKey } from "../item/contract.ts";
import type { ItemSession, Task, TaskRun } from "./contract.ts";
import { endSessionRows, liveTasks, loadTask, lockLiveSessions, runsOf, sessionsOf, sessionWorkspaceIds } from "../data/task/index.ts";
import { loadCalls, withdrawCalls, withdrawWorkCalls } from "../data/runners/index.ts";
import { cancelTasks, endWorkspaces, liveBoundCalls, loadOpenTasks, loadWorkspaces, openCallsOfWorkspaces } from "../data/build/index.ts";
import { workspaceFreed } from "../build/core-events.ts";
import { LICENCES_STEP, LINT_STEP } from "./build-check.ts";
import { PUSH_CHECK_ID } from "./push-check.ts";
import { RESOLUTION_REVIEW_ID } from "./review/resolution.ts";

/** Who cancels the gate's build tasks, in their audit rows. */
const BY = "AutoCraft";
const GATE_STEPS: readonly string[] = [LINT_STEP, LICENCES_STEP];

/** The open model calls bound to each workspace: the session's call and its read-only siblings (liveBoundCalls). */
async function boundCalls(db: Db, workspaceIds: readonly number[]): Promise<number[]> {
  if (!workspaceIds.length) return [];
  const rows = await loadWorkspaces(db, { ids: [...new Set(workspaceIds)] });
  return [...(await liveBoundCalls(db, [...rows.values()])).values()].flat().map((c) => c.id);
}

/**
 * Cancels the gate's lint and licence build tasks of a pushing task's item at the task's head: one live pushing task per item
 * (I10), so they are this task's. A clippy task otherwise keeps its build pod up to its step cap. The gate's wait ends on the
 * cancel (src/task/build-check.ts awaitBuildTask). Returns how many it cancelled.
 */
export async function cancelGateBuildTasks(db: Db, task: Pick<Task, "item" | "headAtStart" | "pushes">): Promise<number> {
  if (!task.pushes) return 0;
  const open = (await loadOpenTasks(db, [{ repo: task.item.repo, number: task.item.number }])).get(`${task.item.repo}#${task.item.number}`) ?? [];
  const ids = open.filter((t) => GATE_STEPS.includes(t.step) && (task.headAtStart === null || t.headSha === task.headAtStart)).map((t) => t.id);
  if (!ids.length) return 0;
  return (await cancelTasks(db, { ids }, BY, () => "Cancelled: the AutoCraft task it checked ended.")).filter((o) => o.result === "cancelled").length;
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

/** endSessionsWork for one session, with `reason` for its calls. False when it was no longer live. */
export async function endSessionWork(db: Db, s: ItemSession, at: string, reason: string): Promise<boolean> {
  return await endSessionsWork(db, [s], at, async () => (live) => new Map(live.map((x) => [x.id, reason]))) > 0;
}

/**
 * What a task holds outside its row: its open runs, its live session, the workspaces they work in, and the live model calls (queued
 * or leased) of its open runs and those bound to the workspaces (the session's call and its read-only siblings). A run's last call
 * that has ended, as it has between the turns of a multi-turn run, is not listed.
 */
export async function liveWorkOf(db: Db, task: Task): Promise<{ runs: TaskRun[]; sessions: ItemSession[]; workspaceIds: number[]; callIds: number[] }> {
  const sessions = task.sessionId === null ? [] : (await sessionsOf(db, task.item)).filter((s) => s.id === task.sessionId && s.state === "live");
  const runs = (await runsOf(db, task.id)).filter((r) => r.endedAt === null);
  const workspaceIds = [...runs.flatMap((r) => (r.workspaceId === null ? [] : [Number(r.workspaceId)])), ...sessions.flatMap((s) => (s.workspaceId === null ? [] : [Number(s.workspaceId)]))];
  const runCalls = [...new Set(runs.flatMap((r) => (r.callId === null ? [] : [Number(r.callId)])))];
  const open = [...(await loadCalls(db, runCalls)).values()].filter((c) => c.state === "queued" || c.state === "leased").map((c) => c.id);
  const callIds = [...new Set([...await boundCalls(db, workspaceIds), ...open])];
  return { runs, sessions, workspaceIds, callIds };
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
  for (const id of new Set(ids)) {
    const task = known?.get(id) ?? await loadTask(db, id);
    if (task?.state === "done" && task.pushes) db.afterCommit(async () => { await cancelGateBuildTasks(db, task); });
    if (!task || task.state !== "cancelled") continue;
    const reason = `withdrawn: task ${task.id} (${task.kind}) was cancelled`;
    const { sessions, callIds: ids } = await liveWorkOf(db, task);
    await withdrawWorkCalls(db, { ids, item: task.item, promptIds: task.pushes ? [PUSH_CHECK_ID, RESOLUTION_REVIEW_ID] : [], reason });
    if (!task.pushes) for (const s of sessions) await endSessionWork(db, s, at, reason);
    // After the commit: the cancel wakes this process's gate waits, which must read outside the reducer's transaction.
    if (task.pushes) db.afterCommit(async () => { await cancelGateBuildTasks(db, task); });
  }
}

/**
 * The item stopped (held, put in the backlog, merged or closed): every live session of it that no live task runs in ends, with
 * its workspace and the calls bound to it. A post-merge review queued in the same step has no session yet. Returns how many ended.
 */
export async function endItemSessions(db: Db, item: ItemKey, at: string, why = "the item stopped"): Promise<number> {
  const live = (await sessionsOf(db, item)).filter((s) => s.state === "live");
  if (!live.length) return 0;
  const busy = new Set((await liveTasks(db, item)).flatMap((t) => (t.sessionId === null ? [] : [t.sessionId])));
  return await endSessionsWork(db, live.filter((s) => !busy.has(s.id)), at, async () => (now) => new Map(now.map((s) => [s.id, `withdrawn: ${why}`])));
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

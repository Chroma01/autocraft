// A Task Runner change (`runner-changed`, src/remote/core-events.ts) without a reducer step per waiting item. Claims are made by
// the task schedule (src/runner/core-steps.ts taskWork), never by the item step, so a `runner` wait only names the runners' state.
// One routing pass decides who takes what: the items whose queued task the changed login takes now, in claim order and up to its
// free slots, take the full step; every other item waiting on a runner gets the wait next() would give it on that pass (its ref,
// start and detail) written in one statement per 500 rows, with one history line each where the ref moved, and takes its full
// step when its own facts change (or at the sweep). A freed slot needs no re-check here: the schedule routes the next task in
// claim order to it, and its claim steps that item.
import type { Db } from "../db/index.ts";
import { insertEventLines, runnerWaitRows, writeRunnerWaits } from "../data/item/index.ts";
import { liveTasksMany } from "../data/task/index.ts";
import { loadQuiet } from "../data/security/index.ts";
import { aheadOf, keepAhead, loadRouteView, queuedCands, type AheadView } from "../runner/core-route.ts";
import { itemId, type EventLine, type ItemKey, type ItemRow, type RecheckEvent, type Reduced, type Wait } from "./contract.ts";
import type { Task } from "../task/contract.ts";
import { recheckLine } from "./events.ts";
import { itemRoutes, liveOf } from "./facts.ts";
import { runnerWait } from "./next.ts";
import { reduceRound, stepFailureIsOwn, type ReduceDeps } from "./reduce.ts";
import { sameWaitBody } from "./wait-check.ts";

export type RunnerChange = Extract<RecheckEvent, { kind: "runner-changed" }>;

type RunnerWait = Extract<Wait, { kind: "runner" }>;

/** A row's new runner wait: `moved` when its ref changed (the step would write a history line for it). */
export type WaitWrite = { item: ItemKey; version: number; wait: RunnerWait; moved: boolean };

/**
 * Applies runner changes as one, at the time of the newest: one routing pass (kept for the steps' facts, as primeAhead keeps one), one write of the other rows' new
 * waits (runnerPlan `writes`) and one statement of history lines for those whose ref moved, then the steps of the items the
 * changed logins take now (`step`), together in rounds (src/item/batch.ts). A row another write changed since it was read is left to that write; an item whose step fails
 * on its own (stepFailureIsOwn) is left to its claim or the sweep. Returns the full steps' results.
 */
export async function applyRunnerChange(db: Db, events: readonly RunnerChange[], deps?: Partial<ReduceDeps>): Promise<Reduced[]> {
  const first = events[0];
  if (!first) return [];
  const { kind } = first, at = events.reduce((m, e) => (e.at > m ? e.at : m), first.at);
  const logins = [...new Set(events.map((e) => e.login))], who = logins.join(", ");
  const nowMs = Date.parse(at);
  const refs = [...new Set(events.flatMap((e) => e.keys.filter((k) => k.kind === "runner").map((k) => k.ref)))];
  const [view, cands, rows] = await db.together(() => Promise.all([loadRouteView(db, nowMs), queuedCands(db, at), runnerWaitRows(db, refs)]));
  const ahead = aheadOf(view, cands);
  keepAhead(db, nowMs, ahead);
  if (!rows.length) return [];
  const prs = rows.filter((r) => r.kind === "pr").map((r) => itemId(r.item));
  const [live, quiet] = await db.together(() => Promise.all([liveTasksMany(db, rows.map((r) => r.item)), prs.length ? loadQuiet(db, prs) : Promise.resolve(new Set<string>())]));
  const plan = runnerPlan(logins, ahead, rows, live, quiet, at);
  if (plan.writes.length) {
    const written = await writeRunnerWaits(db, plan.writes.map((w) => ({ item: w.item, version: w.version, ref: w.wait.ref, since: w.wait.since, detail: w.wait.detail })), at);
    const lost = plan.writes.length - written.size;
    if (lost) console.error(`core: runner change of ${who}: ${lost} waits changed by another write first; left to it`);
    const lines: { line: Omit<EventLine, "id">; key: null }[] = plan.writes.filter((w) => w.moved && written.has(itemId(w.item))).map((w) => ({
      line: { item: w.item, at, kind, actor: null, via: null, data: { kind }, before: "waiting", after: "waiting", line: recheckLine(kind, "waiting", "waiting", w.wait) },
      key: null,
    }));
    if (lines.length) await insertEventLines(db, lines);
  }
  const out: Reduced[] = [];
  if (!plan.step.length) return out;
  const done = await reduceRound(db, plan.step.map((item) => ({ item, events: [], at, kind })), deps, { ownIfLoadFails: true });
  let failures = 0;
  for (const item of plan.step) {
    const r = done.get(itemId(item));
    if (r?.ok) {
      out.push(r.reduced);
      failures = 0;
      continue;
    }
    if (!r) { console.error(`core: runner change of ${who}: ${itemId(item)} not tried; its claim or the sweep steps it`); continue; }
    const error = r.error;
    if (!stepFailureIsOwn(error, ++failures)) throw error;
    console.error(`core: runner change of ${who}: ${itemId(item)} not stepped; its claim or the sweep steps it: ${error instanceof Error ? error.message : String(error)}`);
  }
  return out;
}

/**
 * What a runner change of `logins` does to the rows waiting on a runner (`rows`), on routing pass `ahead`. `step`, in claim order:
 * the items whose queued task the pass binds to one of them, then the red-main PRs among the rest (whose route reads the default
 * branch), each once: at most the logins' free slots and one per repo. `writes`: the other rows whose wait, rebuilt as next()
 * builds it on the pass (itemRoutes, runnerWait), differs from the stored one, `moved` where its ref differs. A row's waiting
 * task is the one its wait names, or its oldest queued task of the wait's kind when the wait names none; a row with no such task
 * is left to its own facts. Pure.
 */
export function runnerPlan(logins: readonly string[], ahead: AheadView, rows: readonly ItemRow[], live: ReadonlyMap<string, readonly Task[]>, quiet: ReadonlySet<string>, now: string): {
  step: ItemKey[]; writes: WaitWrite[];
} {
  const byId = new Map<string, ItemRow>(rows.map((r) => [itemId(r.item), r]));
  const changed = new Set(logins.map((l) => l.toLowerCase()));
  const step: ItemKey[] = [];
  const stepping = new Set<string>();
  const add = (row: ItemRow) => {
    const id = itemId(row.item);
    if (stepping.has(id)) return;
    stepping.add(id);
    step.push(row.item);
  };
  for (const e of ahead.order) {
    const row = byId.get(e.item);
    if (row && e.route && changed.has(e.route.login.toLowerCase())) add(row);
  }
  const writes: WaitWrite[] = [];
  for (const row of rows) {
    const id = itemId(row.item), w = row.wait;
    if (stepping.has(id) || w?.kind !== "runner") continue;
    const tasks = live.get(id) ?? [];
    const named = w.detail.taskId;
    const task = named === undefined ? tasks.find((t) => t.state === "queued" && t.kind === w.detail.task) : tasks.find((t) => t.id === named);
    if (!task || task.state !== "queued" || task.kind !== w.detail.task) continue;
    if (row.redMain !== null) { add(row); continue; }
    const routes = itemRoutes(ahead, row, liveOf(tasks), { quiet: row.kind === "pr" && quiet.has(id), redMain: false });
    const next = runnerWait(task, { item: row.item, row, now, ...routes }, named);
    if (next.ref !== w.ref || !sameWaitBody(next, w)) writes.push({ item: row.item, version: row.version, wait: next, moved: next.ref !== w.ref });
  }
  return { step, writes };
}

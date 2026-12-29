// The sweep (design 2.6): every 10 minutes re-run the reducer for every item that is not idle, parked or terminal, apply the
// end or reopening the mirror shows for a row in any state, end the try of a task left running with no run, and check
// invariants I1–I5. A sweep that changes an item's state counts in health as a missed event. T1.3. The re-runs work in slices:
// a sweep whose job used its time slice stops after the item it is on and returns where it stopped, and the next sweep goes on
// from there. A sweep's report holds the faults of its own part (the rows it re-ran), of the resting rows with work, I1 and the
// `reduce` faults of applying the mirror's end or reopening, which can be on any row; the caller keeps the faults the other parts
// found (src/runner/core-steps.ts sweepStep). The re-runs are set-based: a page of up to FACTS_CHUNK items is read once (its
// facts, rows and live work) and goes through one round on it (src/item/batch.ts reduceRound: each item's step in memory, and one
// write for those that change); the invariants of the rows the steps left as they were are checked on what the page read, those of
// the others on one read at the end. A sweep's round trips do not grow with its items, only with its pages.
import type { Db } from "../db/index.ts";
import { askedByPerson, STATES, SWEPT_STATES, TERMINAL_STATES, WAIT_KINDS, itemId, proposalOf } from "./contract.ts";
import type { ItemEvent, ItemKey, ItemRow, Reduced, State, Wait, WaitKind } from "./contract.ts";
import type { Task, TaskRun } from "../task/contract.ts";
import type { Question } from "./contract.ts";
import * as itemData from "../data/item/index.ts";
import { FACTS_CHUNK } from "../data/item/index.ts";
import * as taskData from "../data/task/index.ts";
import { mergeCallsLive } from "../merge/adapter.ts";
import { preloadFactsMany, type LateRead } from "./facts.ts";
import { isChat, queuedHead } from "./next.ts";
import { reduceEvents, reduceRound, stateOf } from "./reduce.ts";
import { lateReads, roundSize, type LateReads, type PageLoad, type RoundOutcome } from "./batch.ts";
import { liftPostMergeTrips } from "./merge-breaker.ts";
import { expireTrips } from "../data/control/index.ts";
import { currentScope, JobEndedError } from "../runner/job-scope.ts";

export const SWEEP_EVERY_MS = 10 * 60_000;
/**
 * How long a running task's newest run has ended before the sweep ends its try: longer than the inbox's retries of the run's own
 * end (INFRA_BACKOFF_MS), so the sweep corrects only an end that will not apply.
 */
export const STRANDED_GRACE_MS = 30 * 60_000;

/** `reduce`: the item's reducer step threw; the sweep went on with the other items. */
export type Violation = { item: ItemKey; invariant: "I1" | "I2" | "I3" | "I4" | "I5" | "I8" | "I10" | "reduce"; detail: string };
/**
 * `checked` counts the items re-run in this sweep (with those an interrupted run of it re-ran before). `start` is the item after
 * which the re-runs began (null: at the first item). `resumeAfter` is the last item re-run when the sweep stopped at its time
 * slice, the start of the next sweep's re-runs; null when the re-runs reached the last item. Together they give the part this
 * sweep re-ran and checked (`reRan`). `violations` holds the faults of that part, of the idle and parked rows with work, I1,
 * and the `reduce` faults of applying the mirror's end or reopening, which can be on any row. The invariants of the working,
 * waiting and asking rows outside the part were not checked.
 */
export type SweepReport = {
  checked: number; corrected: { item: ItemKey; waitKind: WaitKind | null }[]; violations: Violation[];
  start: ItemKey | null; resumeAfter: ItemKey | null;
  /** The items asking when the sweep began, read with its work: what the standing answers after it look at (src/item/standing.ts). */
  asking: ItemKey[];
};

/**
 * Item order as itemsInStates reads the rows (repo, then number). Repos compare by code unit: item_state.repo sorts by code point
 * on both databases (SQLite's BINARY, Postgres' COLLATE "C"), which is the same order for the ASCII names GitHub allows.
 */
function compareItems(a: ItemKey, b: ItemKey): number {
  if (a.repo !== b.repo) return a.repo < b.repo ? -1 : 1;
  return a.number - b.number;
}

/** Whether `item` lies in the part a sweep re-ran: after its `start`, up to and including its `resumeAfter`. */
export function reRan(item: ItemKey, r: Pick<SweepReport, "start" | "resumeAfter">): boolean {
  return (r.start === null || compareItems(item, r.start) > 0) && (r.resumeAfter === null || compareItems(item, r.resumeAfter) <= 0);
}
/**
 * How far a sweep's re-runs got: the last item re-run (in repo, number order) and the report until then. `start` is the item after
 * which this sweep's re-runs began (null: at the first item).
 */
export type SweepCursor = { after: ItemKey; start: ItemKey | null; checked: number; corrected: SweepReport["corrected"] };
/**
 * A sweep's slice: `timeUp` is asked before each page of re-runs after the first and before a page's further joint writes
 * (StepContext.timeUp), so every sweep re-runs at least one item; `after` is the previous sweep's `resumeAfter`, the item after which
 * the re-runs start.
 * `from`: the cursor an interrupted run of the same sweep saved; its re-runs go on after it. `save` is called with the cursor after
 * a page's steps once CURSOR_EVERY re-runs went by since the last save, while pages are left, so a runner restart costs those again.
 */
export type SweepOptions = {
  timeUp?: () => Promise<boolean>; after?: ItemKey | null;
  from?: SweepCursor | null; save?: (c: SweepCursor) => Promise<void>;
};

/** Re-runs between two saves of the cursor: two pages, a few round trips each. */
export const CURSOR_EVERY = 2 * FACTS_CHUNK;

/** What the sweep reads and runs; each absent entry is the real one. */
export type SweepDeps = {
  itemsInStates: typeof itemData.itemsInStates;
  loadItemRows: typeof itemData.loadItemRows;
  ensureItemRows: typeof itemData.ensureItemRows;
  openQuestionsOf: typeof itemData.openQuestionsOf;
  liveTasksMany: typeof taskData.liveTasksMany;
  liveRuns: typeof taskData.liveRuns;
  /** The facts of a page of items, loaded once for their round (null: no facts statement). */
  preloadFactsMany: (db: Db, items: ItemKey[], now: string, o: NonNullable<Parameters<typeof preloadFactsMany>[3]>) => ReturnType<typeof preloadFactsMany>;
  /**
   * The re-runs of a page's items in rounds (src/item/batch.ts reduceRound), the first on the page's `load`; `late` takes the reads
   * the steps leave for later, and an item `stop` left has no outcome.
   */
  recheckRound: (db: Db, items: readonly ItemKey[], at: string, o: { load?: PageLoad; stop?: () => Promise<boolean>; late: LateReads }) => Promise<Map<string, RoundOutcome>>;
  mergeCallsLive: typeof mergeCallsLive;
  /** Lifts the merge breakers left by post-merge reviews, which no longer pause merges (src/item/merge-breaker.ts). */
  liftPostMergeTrips: (db: Db) => Promise<string[]>;
  /** Clears the manual breaks whose expiry has passed (src/data/control/trips.ts). */
  expireTrips: (db: Db) => Promise<{ key: string; reason: string }[]>;
  /** Open mirror items of tracked repos with no row (I1), at most `limit`. */
  openItemsWithoutRow: typeof itemData.openItemsWithoutRow;
  /** Idle and parked rows with a live task or an open question: the only ones of them whose invariants the schema does not hold. */
  restingRowsWithWork: typeof itemData.restingRowsWithWork;
  rowsOffMirror: typeof itemData.rowsOffMirror;
  /**
   * Running tasks with no open run whose newest run ended before a time, or that have none; and the ids of those whose newest run
   * ended since that time (`pendingEnd`).
   */
  strandedTasks: typeof taskData.strandedTasks;
  /** Applies events of any kinds together (src/item/batch.ts); `took` gets each step's result with the events it applied. */
  reduceEvents: (db: Db, events: readonly ItemEvent[], took: (events: readonly ItemEvent[], r: Reduced) => void) => Promise<Map<ItemEvent, unknown>>;
};

export const SWEEP_DEPS: SweepDeps = {
  itemsInStates: itemData.itemsInStates, loadItemRows: itemData.loadItemRows,
  ensureItemRows: itemData.ensureItemRows, openQuestionsOf: itemData.openQuestionsOf,
  liveTasksMany: taskData.liveTasksMany, liveRuns: taskData.liveRuns,
  preloadFactsMany: (db, items, now, o) => preloadFactsMany(db, items, now, { ...o, page: true }),
  recheckRound: (db, items, at, o) => reduceRound(db, items.map((item) => ({ item, events: [], at, kind: "sweep" })), undefined, { ownIfLoadFails: true, ...o }),
  mergeCallsLive, openItemsWithoutRow: itemData.openItemsWithoutRow, restingRowsWithWork: itemData.restingRowsWithWork, liftPostMergeTrips: (db) => liftPostMergeTrips(db), expireTrips: (db) => expireTrips(db), rowsOffMirror: itemData.rowsOffMirror,
  strandedTasks: taskData.strandedTasks,
  reduceEvents: (db, events, took) => reduceEvents(db, events, undefined, { took }),
};

/**
 * Applies the end or reopening the mirror shows for a row it contradicts, in any state, and ends the try of every task left
 * running with no open run for STRANDED_GRACE_MS (`task-stranded`: the retry rule queues its next try or ends the task, a
 * correction; one whose run ended within that time is left to its own end, and its row is no I2 violation meanwhile), then
 * re-runs every working, waiting and asking item after `o.after` (a state or wait either changes is a missed event,
 * `corrected`) until `o.timeUp`, and checks I1–I5 and I10 on every open row that can break one (the working, waiting and
 * asking rows this sweep re-ran, each page's after its re-runs, since a row it did not reach would show a missed event as a
 * fault; every idle or parked one with a live task or an open question). If the rows after `o.after` are gone, the re-runs start again at the first item. An open
 * mirror item with no row gets one (state idle) and is reported under I1.
 */
export async function sweep(db: Db, now: string, deps?: Partial<SweepDeps>, o: SweepOptions = {}): Promise<SweepReport> {
  const d = deps ? { ...SWEEP_DEPS, ...deps } : SWEEP_DEPS;
  const report: SweepReport = { checked: o.from?.checked ?? 0, corrected: [...o.from?.corrected ?? []], violations: [], start: null, resumeAfter: null, asking: [] };
  // First, so the items a lift resumes are re-run in this pass when they fall inside its slice (after `o.after`, before the time
  // slice ends); the others are re-run by the sweep that reaches them.
  await d.liftPostMergeTrips(db);
  // A manual break whose expiry passed ends here, and the items it paused are re-run by this pass or the sweep that reaches them.
  await d.expireTrips(db);

  // One item's step that fails is reported and skipped: it must not stop the sweep for every other item. A stopped job's
  // sweep stops (its cursor resumes it).
  const failed = (item: ItemKey, what: string, e: unknown): void => {
    if (e instanceof JobEndedError || currentScope()?.ended) throw e;
    const why = e instanceof Error ? e.message : String(e);
    console.error(`sweep: ${what} of ${itemId(item)} failed: ${why}`);
    report.violations.push({ item, invariant: "reduce", detail: `${what} failed: ${why}` });
  };

  // What the sweep works on, in one wave: the rows the mirror contradicts, the tasks left running with no run, the items to re-run,
  // the resting rows to check, the open items with no row (I1) and the asking ones.
  const swept = (): Promise<ItemKey[]> => d.itemsInStates(db, SWEPT_STATES);
  const [offMirror, { stranded, pendingEnd }, found, restingFound, missing, asking] = await db.together(() => Promise.all([
    d.rowsOffMirror(db), d.strandedTasks(db, new Date(Date.parse(now) - STRANDED_GRACE_MS).toISOString()), swept(), d.restingRowsWithWork(db), d.openItemsWithoutRow(db, I1_CHUNK), d.itemsInStates(db, ["asking"]),
  ]));
  report.asking = asking;

  // I1: open items of tracked repos with no row, by one anti-join per chunk; each chunk's rows are created before the next read.
  for (let round = 0, chunk = missing; chunk.length; chunk = await d.openItemsWithoutRow(db, I1_CHUNK)) {
    await d.ensureItemRows(db, chunk, now);
    for (const m of chunk) report.violations.push({ item: m.item, invariant: "I1", detail: "an open item of a tracked repo had no row; created idle" });
    if (chunk.length < I1_CHUNK || ++round >= I1_ROUNDS) break;
  }

  // Rows in any state whose end or reopening on GitHub never reached the core (a lost event, a write that sent none): the
  // event the mirror shows, applied first so the re-runs below see the result.
  // Tasks running with no open run, whose end the reducer never applied: no executor will end them, and their items stay working
  // with nothing behind them (I2). Each try ends on the runner layer, so the item shows the next try's wait or its run. One that
  // fails is left to the next sweep, and its row is reported under I2 meanwhile. A task whose run ended within the grace is left
  // to its own end (`pendingEnd`): a row working only for such tasks is no I2 violation yet.
  const missed = new Map<ItemEvent, State | null>([
    ...offMirror.map((r): [ItemEvent, State] => [r.github === "OPEN" ? { item: r.item, at: now, key: `reopened:${r.updatedAt ?? now}`, kind: "reopened" }
      : r.github === "MERGED" ? { item: r.item, at: now, kind: "merged", by: r.mergedBy, sha: null } : { item: r.item, at: now, kind: "closed", by: null }, r.state]),
    ...stranded.map((s): [ItemEvent, null] => [{ item: s.item, at: now, kind: "task-stranded", taskId: s.taskId, runId: s.runId }, null]),
  ]);
  if (missed.size) {
    const done = await d.reduceEvents(db, [...missed.keys()], (events, r) => {
      // The event the mirror shows corrects a row it moves; the end of a stranded task, one it changes.
      if (events.some((e) => { const state = missed.get(e); return state === null || state === undefined ? r.changed : r.after !== state; })) report.corrected.push({ item: r.item, waitKind: null });
    });
    for (const e of missed.keys()) {
      if (!done.has(e)) { console.error(`sweep: the ${e.kind} event of ${itemId(e.item)} not tried; left to the next sweep`); continue; }
      const error = done.get(e);
      if (error === null) continue;
      if (e.kind !== "task-stranded") failed(e.item, `the ${e.kind} event the mirror shows`, error);
      else if (error instanceof JobEndedError || currentScope()?.ended) throw error;
      else console.error(`sweep: task ${e.taskId} on ${itemId(e.item)}, running with no run, not corrected: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const items = missed.size ? await swept() : found;

  // The re-runs go page by page, a round's items each (roundSize), on one facts load of the page (preloadFactsMany, which reads GitHub and git
  // where an item needs it, outside any transaction), with its rows, live tasks, open questions and live runs. The page is a round's
  // (src/item/batch.ts): each item's step runs in memory on the load, and those that write do so together. The job's time slice ends
  // the re-runs, and the next sweep starts after the last one re-run here. A runner restart (a deploy) between two saves of the
  // cursor repeats only the re-runs since the last.
  // The items after the resume point may have left the swept states since: a pass that finds none starts again at the first item, so
  // every sweep re-runs at least one. A sweep an interrupted run saved goes on after its cursor, from its start.
  const after = (k: ItemKey | null): ItemKey[] => (k ? items.filter((x) => compareItems(x, k) > 0) : items);
  let start: ItemKey | null = o.from ? o.from.start : o.after ?? null;
  let todo = after(o.from?.after ?? start);
  if (start && !todo.length && !report.checked) { start = null; todo = items; }
  report.start = start;
  let last: ItemKey | null = null;
  let unsaved = 0;
  // The rows whose invariants this sweep checked, each once; and those it checks at its end, on what is read then.
  const checked = new Set<string>();
  const recheck = new Map<string, ItemKey>();
  const check = (rows: readonly Checked[], live: ReadonlyMap<string, boolean>): void => {
    for (const c of rows) {
      const id = itemId(c.row.item);
      if (checked.has(id)) continue;
      checked.add(id);
      const claimedRuns = c.tasks.reduce((n, t) => n + (c.runs.get(t.id) ?? 0), 0);
      report.violations.push(...invariants(c.row, { tasks: c.tasks, claimedRuns, pendingEnd, mergeInFlight: live.get(id) === true, questions: c.question ? [c.question] : [] }));
    }
  };
  // The state or wait a step changed: a missed event. `before`, the row the page read; a row that moved between that read and the
  // step (`r.before`, the state the step started from) counts by its state alone.
  const correct = (item: ItemKey, before: ItemRow, r: Reduced): void => {
    if (r.before !== null && r.before !== before.state) {
      if (r.after !== r.before) report.corrected.push({ item, waitKind: null });
      return;
    }
    const wait = stateOf(r.next, before).wait;
    if (r.after !== before.state || (before.state === "waiting" && (wait?.kind !== before.wait?.kind || wait?.ref !== before.wait?.ref))) {
      report.corrected.push({ item, waitKind: before.wait?.kind ?? null });
    }
  };
  const late = lateReads();
  const size = roundSize();
  for (let i = 0; i < todo.length; i += size) {
    if (last && o.timeUp && (await o.timeUp())) { report.resumeAfter = last; break; }
    const read = await readPage(db, d, todo.slice(i, i + size), now, failed);
    const page = todo.slice(i, i + size).filter((k) => read.rows.has(itemId(k)));
    if (!page.length) continue;
    const run = async (some: readonly ItemKey[], stop?: () => Promise<boolean>): Promise<Map<string, RoundOutcome>> => {
      try {
        return await d.recheckRound(db, some, now, { late: late.add, ...(stop ? { stop } : {}), ...(read.load ? { load: read.load } : {}) });
      } catch (e) {
        if (e instanceof JobEndedError || currentScope()?.ended) throw e;
        return new Map(some.map((k) => [itemId(k), { ok: false, error: e }]));
      }
    };
    // The time slice also ends the round: the items it reaches no step for are left to the next sweep. A sweep that re-ran no item
    // before goes on without the slice, so every sweep re-runs at least one.
    const done = await run(page, o.timeUp);
    if (!last && !done.has(itemId(page[0]!))) for (const [id, r] of await run(page.filter((k) => !done.has(itemId(k))))) done.set(id, r);
    // One that no run tried behind others whose writes fail counts as failed, so the sweep's part ends after it and not before its start.
    if (!last && !done.has(itemId(page[0]!))) done.set(itemId(page[0]!), { ok: false, error: new Error("not tried: too many writes failed before it") });
    // The re-runs of this sweep end before the first item the round left: the items after it are re-run by the next sweep.
    const cut = page.findIndex((k) => !done.has(itemId(k)));
    const reran = cut < 0 ? page : page.slice(0, cut);
    const kept: ItemKey[] = [];
    for (const item of reran) {
      const id = itemId(item), before = read.rows.get(id)!, r = done.get(id)!;
      report.checked++;
      last = item;
      // A row whose step changed it or failed, and one whose merge call decides its state, are checked on what is read again; the
      // others on what the page read, which their steps left as it was.
      if (r.ok && !r.reduced.changed && !before.mergeStarted) kept.push(item);
      else recheck.set(id, item);
      if (!r.ok) failed(item, "the re-run", r.error);
      else if (r.reduced.changed) correct(item, before, r.reduced);
    }
    check(checkedOf(kept, read), new Map());
    if (cut >= 0) { report.resumeAfter = last; break; }
    // The cursor is saved after the page's steps, while pages are left: a restart repeats at most the page's.
    if (o.save && last && i + size < todo.length && (unsaved += reran.length) >= CURSOR_EVERY) {
      unsaved = 0;
      await o.save({ after: last, start, checked: report.checked, corrected: report.corrected });
    }
  }
  // What the loads left to read after the steps (a stored review without its id, which nothing else reads for a PR nobody
  // touches), and then a step on what was stored.
  for (const [id, r] of await late.run(db)) if (r.ok) recheck.set(id, r.reduced.item);

  // The rows checked at the end, on one read: those of the pages above; up to the cursor an interrupted run of this sweep saved, the
  // rows that run re-ran; and of the idle and parked rows those with a live task or an open question: the schema's checks hold every
  // other invariant of a resting row (no wait, no goal when idle, its parked fields), so the others cannot break one. The rows after
  // this sweep's part wait for the sweep that reaches them, which re-runs them first, so a missed event on one is corrected there,
  // not reported as a fault.
  if (o.from) for (const k of items) if ((!start || compareItems(k, start) > 0) && compareItems(k, o.from.after) <= 0) recheck.set(itemId(k), k);
  for (const k of restingFound) recheck.set(itemId(k), k);
  for (const id of checked) recheck.delete(id);
  if (recheck.size) {
    try {
      const keys = [...recheck.values()];
      const [rows, tasks, questions, runs] = await db.together(() => Promise.all([d.loadItemRows(db, keys), d.liveTasksMany(db, keys), d.openQuestionsOf(db, keys), d.liveRuns(db)]));
      const started = [...rows.values()].filter((r) => r.mergeStarted);
      const live = started.length ? await d.mergeCallsLive(db, started.map((r) => r.mergeStarted!)) : [];
      check(checkedOf(keys, { rows, tasks, questions, runs: runsOf(runs) }), new Map(started.map((r, i) => [itemId(r.item), live[i] === true])));
    } catch (e) {
      failed([...recheck.values()][0]!, `the check of ${recheck.size} items`, e);
    }
  }
  return report;
}

/** Rows the I1 check creates per read, and reads per sweep: the rest are created by the next sweep. */
const I1_CHUNK = 500;
const I1_ROUNDS = 20;

/** A row to check with what is live on it: its live tasks, open question and the live runs of each task. */
type Checked = { row: ItemRow; tasks: Task[]; question: Question | undefined; runs: ReadonlyMap<number, number> };
/** What a page of re-runs read before them: its rows with what is live on them, and its facts load (none when it failed or gave no rows). */
type PageRead = {
  load?: PageLoad; rows: ReadonlyMap<string, ItemRow>; tasks: ReadonlyMap<string, Task[]>; questions: ReadonlyMap<string, Question>; runs: ReadonlyMap<number, number>;
};

/** How many live runs each task has. */
const runsOf = (runs: readonly TaskRun[]): Map<number, number> => {
  const byTask = new Map<number, number>();
  for (const run of runs) byTask.set(run.taskId, (byTask.get(run.taskId) ?? 0) + 1);
  return byTask;
};

/**
 * Reads a page: its facts load, with the live runs beside it. Without a load that holds the rows, they are read by themselves, and
 * the page's round loads its own facts; a page whose rows do not read either is reported once, for its first item.
 */
async function readPage(db: Db, d: SweepDeps, page: ItemKey[], now: string, failed: (item: ItemKey, what: string, e: unknown) => void): Promise<PageRead> {
  const later = new Map<string, LateRead>();
  try {
    const at = Date.now();
    const load = await d.preloadFactsMany(db, page, now, {
      readLater: (k, read) => { if (!later.has(k)) later.set(k, read); },
      deps: { with: { carry: { runs: taskData.liveRunsQuery(db) }, fresh: [] } },
    });
    const g = load?.pre.g;
    if (g) {
      // Read in the facts statement, where there is one.
      const carried = g.withRead?.rows.runs;
      const runs = runsOf(carried != null ? taskData.liveRunsOf(carried) : await d.liveRuns(db));
      return { load: { ...load, at, later }, rows: g.rows, tasks: g.live, questions: g.openQuestions, runs };
    }
  } catch (e) {
    if (e instanceof JobEndedError || currentScope()?.ended) throw e;
    console.error(`sweep: the facts of ${page.length} items from ${itemId(page[0]!)} not loaded; their round loads them: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    const [rows, tasks, questions, live] = await db.together(() => Promise.all([d.loadItemRows(db, page), d.liveTasksMany(db, page), d.openQuestionsOf(db, page), d.liveRuns(db)]));
    return { rows, tasks, questions, runs: runsOf(live) };
  } catch (e) {
    failed(page[0]!, `the read of ${page.length} items`, e);
    return { rows: new Map(), tasks: new Map(), questions: new Map(), runs: new Map() };
  }
}

/** The rows of `items` in `read`, with what is live on them; those without a row are left out. */
function checkedOf(items: readonly ItemKey[], read: Pick<PageRead, "rows" | "tasks" | "questions" | "runs">): Checked[] {
  return items.flatMap((item) => {
    const id = itemId(item);
    const row = read.rows.get(id);
    return row ? [{ row, tasks: read.tasks.get(id) ?? [], question: read.questions.get(id), runs: read.runs }] : [];
  });
}

const isLive = (t: Task) => t.state === "queued" || t.state === "running";

/**
 * I3 for a wait on the default branch's failures (ci `main:<repo>` with `main`): it names the failing checks it waits on, and
 * the red-main PR never waits on them, since its CI fix is what ends them. Null when the wait is none of these.
 */
export function mainWaitViolation(wait: Wait | null, redMainPr: boolean): string | null {
  if (wait?.kind !== "ci" || !wait.detail.main) return null;
  if (redMainPr) return `the red-main PR waits for the default branch's failures (${wait.ref}) instead of fixing them`;
  if (!wait.detail.main.checks.length) return `wait ${wait.ref} names no failing check of the default branch`;
  return null;
}

/**
 * I1–I5 and I10 for one row and what is live on it. Pure. I2–I5 are checked on open rows only: a post-merge review's claimed
 * run on a `merged` row is no violation (SWEPT_STATES). `mergeInFlight` is `mergeCallLive` (src/merge/adapter.ts) of the
 * row's `mergeStarted`, never the column alone: a row left working by a lost merge call is an I2 violation. `pendingEnd` holds
 * the running tasks whose newest run ended within STRANDED_GRACE_MS: a row working only for such tasks is no violation (their
 * own end may still apply, or a later sweep corrects them with `task-stranded`). A row working for a task left running past the
 * grace, which the sweep tried and failed to correct, or for no running task at all, is one.
 */
export function invariants(row: ItemRow, live: { tasks: Task[]; claimedRuns: number; pendingEnd: ReadonlySet<number>; mergeInFlight: boolean; questions: Question[] }): Violation[] {
  const out: Violation[] = [];
  const add = (invariant: Violation["invariant"], detail: string) => out.push({ item: row.item, invariant, detail });
  const tasks = live.tasks.filter(isLive);
  const pushing = tasks.filter((t) => t.pushes);
  if (!STATES.includes(row.state)) add("I1", `unknown state ${String(row.state)}`);
  if (pushing.length > 1) add("I10", `${pushing.length} live pushing tasks (${pushing.map((t) => t.id).join(", ")})`);
  if (TERMINAL_STATES.includes(row.state)) return out;

  // I2: working exactly while a claimed run or a merge call in flight decides it (next() check 4).
  const p = pushing[0];
  // A chat runs beside the merge of a PR in the merge queue, which waits on (next.ts mergeBesideChat).
  const queued = queuedHead(row) !== null;
  const runningReadOnly = tasks.some((t) => !t.pushes && t.state === "running" && !(queued && isChat(t)));
  const runs = p ? p.state === "running" : runningReadOnly;
  const running = tasks.filter((t) => t.state === "running");
  const endPending = running.length > 0 && running.every((t) => live.pendingEnd.has(t.id));
  if (row.state === "working" && !(live.claimedRuns > 0 || live.mergeInFlight || endPending)) add("I2", "working with no claimed run and no merge call in flight");
  if (row.state === "waiting" && live.mergeInFlight) add("I2", "waiting while a merge call is in flight");
  if (row.state === "waiting" && runs && live.claimedRuns > 0) add("I2", `waiting while task ${p?.id ?? tasks.find((t) => t.state === "running")?.id} runs`);

  // I3: waiting exactly with one wait of the 10 kinds, with its ref and since; a time only on a backoff or a limit (I7).
  const w = row.wait;
  if ((row.state === "waiting") !== (w !== null)) add("I3", row.state === "waiting" ? "waiting with no wait" : `a wait (${w?.kind}) in state ${row.state}`);
  if (w) {
    if (!WAIT_KINDS.includes(w.kind)) add("I3", `unknown wait kind ${String(w.kind)}`);
    if (!w.ref || !w.since) add("I3", `wait ${w.kind} without its ref or since`);
    const until = (w as { until?: string }).until;
    const timed = w.kind === "backoff" || (w.kind === "paused" && w.detail.by === "limit");
    if (timed && !until) add("I3", `wait ${w.kind} without its time`);
    if (!timed && until) add("I3", `wait ${w.kind} carries a time`);
    const main = mainWaitViolation(w, row.redMain !== null);
    if (main) add("I3", main);
  }

  // I4: asking exactly with one open question. A proposal (the router's reading of an unclear message) is an offer beside the
  // workflow, open in any state but parked, merged or closed, so it counts for neither. While a pushing task a person asked for
  // is live, or a repair batch takes the pull request, the item works or waits beside its one open question (src/item/next.ts besideQuestion, repairNext).
  const open = live.questions.filter((q) => q.state === "open" && !proposalOf(q));
  const beside = (row.state === "working" || row.state === "waiting") && open.length === 1 && (pushing.some(askedByPerson) || (row.repair?.kind === "member" && row.repair.pr === null));
  if (row.state === "asking" && open.length !== 1) add("I4", `asking with ${open.length} open questions`);
  if (row.state !== "asking" && open.length && !beside) add("I4", `question ${open.map((q) => q.id).join(", ")} open in state ${row.state}`);

  // I5: parked exactly with its kind, by whom and when; idle with no goal, no task and no question.
  if ((row.state === "parked") !== (row.parked !== null)) add("I5", row.state === "parked" ? "parked with no kind" : `parked data in state ${row.state}`);
  if (row.parked && (!row.parked.by || !row.parked.at)) add("I5", "parked without by whom or when");
  if (row.state === "idle") {
    if (row.goal !== null) add("I5", `idle with goal ${row.goal}`);
    if (tasks.length) add("I5", `idle with live task ${tasks.map((t) => t.id).join(", ")}`);
  }
  return out;
}

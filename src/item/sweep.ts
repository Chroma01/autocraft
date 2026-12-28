// The sweep (design 2.6): every 10 minutes re-run the reducer for every item that is not idle, parked or terminal, apply the
// end or reopening the mirror shows for a row in any state, and check invariants I1–I5. A sweep that changes an item's state
// counts in health as a missed event. T1.3. The re-runs go on from a cursor across sweep jobs: a job whose time slice is used
// stops after a batch, and the next job starts after the last item it re-ran, so every item is re-run whatever one job's time.
import type { Db } from "../db/index.ts";
import { STATES, SWEPT_STATES, TERMINAL_STATES, WAIT_KINDS, itemId, proposalOf } from "./contract.ts";
import type { Facts, ItemEvent, ItemKey, ItemRow, State, Wait, WaitKind } from "./contract.ts";
import type { Task } from "../task/contract.ts";
import type { Question } from "./contract.ts";
import * as itemData from "../data/item/index.ts";
import * as taskData from "../data/task/index.ts";
import { mergeCallLive } from "../merge/adapter.ts";
import { REDUCE_DEPS, recheckItem, reduceItem, stateOf, type ReduceDeps } from "./reduce.ts";
import { liftMergeBreakers } from "./merge-breaker.ts";
import { loadFactsMany, prefetchSensitiveMany } from "./facts.ts";
import { watchWriteLocks } from "../db/lock-stats.ts";

export const SWEEP_EVERY_MS = 10 * 60_000;

export type Violation = { item: ItemKey; invariant: "I1" | "I2" | "I3" | "I4" | "I5" | "I8" | "I10"; detail: string };
/**
 * Milliseconds of this run's re-runs by phase, summed: the batches' fact preloads, each item's row read, the facts its step
 * loaded itself, next(), the wait for write locks, and the rest of the step (its read snapshot and writes).
 */
export type SweepPhases = { preload: number; row: number; facts: number; plan: number; lockWait: number; rest: number };
export type SweepReport = {
  checked: number; corrected: { item: ItemKey; waitKind: WaitKind | null }[]; violations: Violation[];
  /** Where the next sweep job goes on (the cursor this run left), or null when the next one starts at the first item. */
  resumeAfter?: ItemKey | null;
  /** The pass this run ended at the last item: when the pass began at the first item and when it ended. */
  full?: { since: string; at: string };
  /** Items re-run in this run (`checked` also counts a resumed job's earlier runs), and their time by phase. */
  rerun?: number; phases?: SweepPhases;
};
/**
 * How far the re-runs got: the last item re-run (in repo, number order), when its pass began at the first item (`since`), and the
 * job's report until then. `began`: the item after which the job began (absent: the first item); a job that began there goes on
 * from the first item once it passed the last, up to that item. `wrapped`: it did.
 */
export type SweepCursor = { after: ItemKey; checked: number; corrected: SweepReport["corrected"]; since?: string; began?: ItemKey | null; wrapped?: boolean };
/**
 * `from`: where the re-runs go on (src/runner/core-steps.ts sweepStep: an interrupted run of the same job with its counts, or the
 * cursor an earlier job left with none). `save` is called with the cursor after each batch of CURSOR_EVERY re-runs, so a runner
 * restart costs at most that many again, and once at the end with the cursor the next job goes on from (null: the first item).
 * `timeUp`: the job's time slice is used; asked before each batch after the first, so every job re-runs at least one. `earlier`:
 * the violations the last sweep stored; those of swept rows this run did not re-run are kept, since a re-run comes before their
 * check. `log`: one line per batch.
 */
export type SweepOptions = {
  from?: SweepCursor | null; save?: (c: SweepCursor | null) => Promise<void>; timeUp?: () => Promise<boolean>; earlier?: readonly Violation[]; log?: (line: string) => void;
};

/** Re-runs per batch: one preload of their facts, one time check and one save of the cursor each; about half a minute of a sweep on a large instance. */
export const CURSOR_EVERY = 25;

const PAGE = 200;

/** What the sweep reads and runs; each absent entry is the real one. */
export type SweepDeps = {
  itemsInStates: typeof itemData.itemsInStates;
  loadItemRow: typeof itemData.loadItemRow;
  loadItemRows: typeof itemData.loadItemRows;
  ensureItemRows: typeof itemData.ensureItemRows;
  openQuestionsOf: typeof itemData.openQuestionsOf;
  liveTasksMany: typeof taskData.liveTasksMany;
  liveRuns: typeof taskData.liveRuns;
  /** One item's re-run; `facts`: those its batch preloaded (recheckItem), `deps`: the reducer's seams the sweep times. */
  recheckItem: (db: Db, item: ItemKey, at: string, o?: { facts?: Facts; deps?: Partial<ReduceDeps> }) => ReturnType<typeof recheckItem>;
  /** A batch's facts in one wave of reads, outside any transaction, after the sensitive-content reads its steps would prefetch. */
  preloadFacts: (db: Db, items: ItemKey[], at: string) => Promise<Map<string, Facts>>;
  mergeCallLive: typeof mergeCallLive;
  /** Lifts the merge breakers whose causes ended (src/item/merge-breaker.ts): a fix or revert the reducer did not see. */
  liftMergeBreakers: (db: Db) => Promise<string[]>;
  /** Open mirror items of tracked repos with no row (I1), at most `limit`. */
  openItemsWithoutRow: typeof itemData.openItemsWithoutRow;
  /** Idle and parked rows with a live task or an open question: the only ones of them whose invariants the schema does not hold. */
  restingRowsWithWork: typeof itemData.restingRowsWithWork;
  rowsOffMirror: typeof itemData.rowsOffMirror;
  reduceItem: (db: Db, event: ItemEvent) => ReturnType<typeof reduceItem>;
};

export const SWEEP_DEPS: SweepDeps = {
  itemsInStates: itemData.itemsInStates, loadItemRow: itemData.loadItemRow, loadItemRows: itemData.loadItemRows,
  ensureItemRows: itemData.ensureItemRows, openQuestionsOf: itemData.openQuestionsOf,
  liveTasksMany: taskData.liveTasksMany, liveRuns: taskData.liveRuns,
  recheckItem: (db, item, at, o) => recheckItem(db, item, at, "sweep", o),
  preloadFacts: async (db, items, at) => {
    await prefetchSensitiveMany(db, items, { now: at });
    return await loadFactsMany(db, items, at);
  },
  mergeCallLive, openItemsWithoutRow: itemData.openItemsWithoutRow, restingRowsWithWork: itemData.restingRowsWithWork, liftMergeBreakers: (db) => liftMergeBreakers(db), rowsOffMirror: itemData.rowsOffMirror,
  reduceItem: (db, event) => reduceItem(db, event),
};

/**
 * Applies the end or reopening the mirror shows for a row it contradicts, in any state, then re-runs the working, waiting and
 * asking items from the cursor on, in batches, until the job's time slice is used (a state or wait either changes is a missed
 * event, `corrected`), then checks I1–I5 and I10 on every open row that can break one: the working, waiting and asking rows it
 * re-ran (the others keep the violations `earlier` gave them) and the idle or parked ones with a live task or an open question.
 * An open mirror item with no row gets one (state idle) and is reported under I1.
 */
export async function sweep(db: Db, now: string, deps?: Partial<SweepDeps>, o: SweepOptions = {}): Promise<SweepReport> {
  const d = deps ? { ...SWEEP_DEPS, ...deps } : SWEEP_DEPS;
  const phases: SweepPhases = { preload: 0, row: 0, facts: 0, plan: 0, lockWait: 0, rest: 0 };
  const report: SweepReport = { checked: o.from?.checked ?? 0, corrected: [...o.from?.corrected ?? []], violations: [], rerun: 0, phases };
  // First, so the items a lift resumes are re-run in this pass.
  await d.liftMergeBreakers(db);

  // Rows in any state whose end or reopening on GitHub never reached the core (a lost event, a write that sent none): the
  // event the mirror shows, applied first so the re-runs below see the result.
  for (const r of await d.rowsOffMirror(db)) {
    const event: ItemEvent = r.github === "OPEN" ? { item: r.item, at: now, key: `reopened:${r.updatedAt ?? now}`, kind: "reopened" }
      : r.github === "MERGED" ? { item: r.item, at: now, kind: "merged", by: r.mergedBy, sha: null } : { item: r.item, at: now, kind: "closed", by: null };
    const done = await d.reduceItem(db, event);
    if (done.after !== r.state) report.corrected.push({ item: r.item, waitKind: null });
  }

  const reached = await rerunFromCursor(db, d, now, o, report);

  const runsByTask = new Map<number, number>();
  for (const run of await d.liveRuns(db)) runsByTask.set(run.taskId, (runsByTask.get(run.taskId) ?? 0) + 1);
  // A swept row this run did not re-run keeps the violations the last sweep found: checked now, it would show what its re-run
  // may correct first. I1 is reported once, when its row is created.
  const earlier = new Map<string, Violation[]>();
  for (const v of o.earlier ?? []) {
    if (v.invariant === "I1") continue;
    const k = itemId(v.item);
    earlier.set(k, [...earlier.get(k) ?? [], v]);
  }
  // The working, waiting and asking rows re-run, in pages; of the idle and parked rows only those with a live task or an open
  // question: the schema's checks hold every other invariant of a resting row (no wait, no goal when idle, its parked fields),
  // so the others cannot break one.
  const checks = async function* (): AsyncGenerator<ItemKey[]> {
    for await (const page of pages(db, d, SWEPT_STATES)) {
      for (const k of page) if (!reached.has(itemId(k))) report.violations.push(...earlier.get(itemId(k)) ?? []);
      const mine = page.filter((k) => reached.has(itemId(k)));
      if (mine.length) yield mine;
    }
    const resting = await d.restingRowsWithWork(db);
    for (let i = 0; i < resting.length; i += PAGE) yield resting.slice(i, i + PAGE);
  };
  for await (const page of checks()) {
    const [rows, tasks, questions] = await db.together(() => Promise.all([
      d.loadItemRows(db, page),
      d.liveTasksMany(db, page),
      d.openQuestionsOf(db, page),
    ]));
    for (const item of page) {
      const row = rows.get(itemId(item));
      if (!row) continue;
      const live = tasks.get(itemId(item)) ?? [];
      const q = questions.get(itemId(item));
      const mergeInFlight = row.mergeStarted ? await d.mergeCallLive(db, row.mergeStarted) : false;
      const claimedRuns = live.reduce((n, t) => n + (runsByTask.get(t.id) ?? 0), 0);
      report.violations.push(...invariants(row, { tasks: live, claimedRuns, mergeInFlight, questions: q ? [q] : [] }));
    }
  }

  // I1: open items of tracked repos with no row, by one anti-join per chunk; each chunk's rows are created before the next read.
  for (let round = 0; round < I1_ROUNDS; round++) {
    const missing = await d.openItemsWithoutRow(db, I1_CHUNK);
    if (!missing.length) break;
    await d.ensureItemRows(db, missing, now);
    for (const m of missing) report.violations.push({ item: m.item, invariant: "I1", detail: "an open item of a tracked repo had no row; created idle" });
    if (missing.length < I1_CHUNK) break;
  }
  return report;
}

/**
 * The re-runs, from `o.from` on in batches of CURSOR_EVERY: each batch's facts in one preload (rerunBatch), then each item's step. Past the
 * last item the pass is whole (`report.full`); a job that began after the first item then goes on from the first, up to where
 * it began. The time check comes before each batch after the first. Returns the items re-run, by itemId.
 */
async function rerunFromCursor(db: Db, d: SweepDeps, now: string, o: SweepOptions, report: SweepReport): Promise<Set<string>> {
  const phases = report.phases!;
  const reached = new Set<string>();
  // The reducer's seams the phases time; the step's other seams are the real ones.
  const timing: Partial<ReduceDeps> = {
    loadFacts: async (...a) => { const s = performance.now(); try { return await REDUCE_DEPS.loadFacts(...a); } finally { phases.facts += performance.now() - s; } },
    next: (f) => { const s = performance.now(); try { return REDUCE_DEPS.next(f); } finally { phases.plan += performance.now() - s; } },
  };
  const began = o.from?.began ?? null;
  let wrapped = o.from?.wrapped ?? false;
  let after: ItemKey | undefined = o.from?.after;
  let since = o.from?.since ?? now;
  // The first item after where the job began: its run from the first item ends before it (null: at the last item).
  let home: string | null | undefined;
  const cursor = (last: ItemKey): SweepCursor => ({ after: last, checked: report.checked, corrected: report.corrected, since, began, wrapped });
  let batches = 0;
  // The re-runs take most of a sweep's time: a runner restart (a deploy) between two saves repeats only the re-runs since the last.
  for (;;) {
    if (batches > 0 && o.timeUp && (await o.timeUp())) break;
    if (wrapped && home === undefined) home = began ? (await d.itemsInStates(db, SWEPT_STATES, { after: began, limit: 1 })).map(itemId)[0] ?? null : null;
    const fetched = await d.itemsInStates(db, SWEPT_STATES, { after, limit: CURSOR_EVERY });
    const end = wrapped && home ? fetched.findIndex((k) => itemId(k) === home) : -1;
    const batch = end >= 0 ? fetched.slice(0, end) : fetched;
    if (batch.length) {
      await rerunBatch(db, d, now, batch, { timing, report, reached, log: o.log });
      batches++;
      after = batch[batch.length - 1]!;
      await o.save?.(cursor(after));
    }
    if (end >= 0) break;
    if (fetched.length < CURSOR_EVERY) {
      // Past the last item: the pass is whole. A job that began after the first item goes on from the first, once.
      report.full = { since, at: now };
      after = undefined;
      if (began === null || wrapped) break;
      wrapped = true;
      since = now;
    }
  }
  report.resumeAfter = after ?? null;
  await o.save?.(after ? cursor(after) : null);
  return reached;
}

/**
 * One batch's re-runs on its preloaded facts. Those also hold other rows (linked items, tasks, CI), which the item's own row
 * version does not cover: once a re-run changes something, or a row is no longer the one preloaded, the rest of the batch
 * loads its own facts.
 */
async function rerunBatch(db: Db, d: SweepDeps, now: string, batch: ItemKey[], c: { timing: Partial<ReduceDeps>; report: SweepReport; reached: Set<string>; log?: (line: string) => void }): Promise<void> {
  const { report } = c;
  const phases = report.phases!;
  const s = performance.now();
  // A failed preload costs only time: each step then loads its own facts.
  const pre = await d.preloadFacts(db, batch, now).catch((e: unknown) => {
    c.log?.(`sweep: facts not preloaded for ${batch.length} items: ${e instanceof Error ? e.message : String(e)}`);
    return new Map<string, Facts>();
  });
  phases.preload += performance.now() - s;
  for (const item of batch) {
    const t0 = performance.now();
    const before = await d.loadItemRow(db, item);
    const t1 = performance.now();
    phases.row += t1 - t0;
    if (!before) continue;
    const loaded = pre.get(itemId(item));
    // Written since the preload. Its step may then change the item in a follow-up run its result does not report.
    if (loaded && loaded.row.version !== before.version) pre.clear();
    const facts0 = phases.facts, plan0 = phases.plan;
    const { value: r, locks } = await watchWriteLocks(() => d.recheckItem(db, item, now, { facts: pre.get(itemId(item)), deps: c.timing }));
    if (r.changed) pre.clear();
    phases.lockWait += locks.waitMs;
    phases.rest += Math.max(0, performance.now() - t1 - (phases.facts - facts0) - (phases.plan - plan0) - locks.waitMs);
    c.reached.add(itemId(item));
    report.checked++;
    report.rerun = (report.rerun ?? 0) + 1;
    const wait = stateOf(r.next, before).wait;
    if (r.after !== before.state || (before.state === "waiting" && (wait?.kind !== before.wait?.kind || wait?.ref !== before.wait?.ref))) {
      report.corrected.push({ item, waitKind: before.wait?.kind ?? null });
    }
  }
  c.log?.(`sweep: re-ran ${batch.length} items to ${itemId(batch[batch.length - 1]!)} in ${Math.round(performance.now() - s)} ms (${report.rerun} in this job, ${report.corrected.length} corrected)`);
}

/** The phases' average per item re-run, in ms, for the job's note ("preload 40, row 1, …"); empty when none was re-run. */
export function phasesText(r: SweepReport): string {
  const n = r.rerun ?? 0;
  if (!n || !r.phases) return "";
  return Object.entries(r.phases).map(([k, ms]) => `${k} ${Math.round(ms / n)}`).join(", ");
}

/** Rows the I1 check creates per read, and reads per sweep: the rest are created by the next sweep. */
const I1_CHUNK = 500;
const I1_ROUNDS = 20;

async function* pages(db: Db, d: SweepDeps, states: readonly State[]): AsyncGenerator<ItemKey[]> {
  let after: ItemKey | undefined;
  for (;;) {
    const page = await d.itemsInStates(db, states, { after, limit: PAGE });
    if (!page.length) return;
    yield page;
    if (page.length < PAGE) return;
    after = page[page.length - 1];
  }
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
 * row's `mergeStarted`, never the column alone: a row left working by a lost merge call is an I2 violation.
 */
export function invariants(row: ItemRow, live: { tasks: Task[]; claimedRuns: number; mergeInFlight: boolean; questions: Question[] }): Violation[] {
  const out: Violation[] = [];
  const add = (invariant: Violation["invariant"], detail: string) => out.push({ item: row.item, invariant, detail });
  const tasks = live.tasks.filter(isLive);
  const pushing = tasks.filter((t) => t.pushes);
  if (!STATES.includes(row.state)) add("I1", `unknown state ${String(row.state)}`);
  if (pushing.length > 1) add("I10", `${pushing.length} live pushing tasks (${pushing.map((t) => t.id).join(", ")})`);
  if (TERMINAL_STATES.includes(row.state)) return out;

  // I2: working exactly while a claimed run or a merge call in flight decides it (next() check 4).
  const p = pushing[0];
  const runningReadOnly = tasks.some((t) => !t.pushes && t.state === "running");
  const runs = p ? p.state === "running" : runningReadOnly;
  if (row.state === "working" && !(live.claimedRuns > 0 || live.mergeInFlight)) add("I2", "working with no claimed run and no merge call in flight");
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
  // workflow, open in any state but parked, merged or closed, so it counts for neither.
  const open = live.questions.filter((q) => q.state === "open" && !proposalOf(q));
  if (row.state === "asking" && open.length !== 1) add("I4", `asking with ${open.length} open questions`);
  if (row.state !== "asking" && open.length) add("I4", `question ${open.map((q) => q.id).join(", ")} open in state ${row.state}`);

  // I5: parked exactly with its kind, by whom and when; idle with no goal, no task and no question.
  if ((row.state === "parked") !== (row.parked !== null)) add("I5", row.state === "parked" ? "parked with no kind" : `parked data in state ${row.state}`);
  if (row.parked && (!row.parked.by || !row.parked.at)) add("I5", "parked without by whom or when");
  if (row.state === "idle") {
    if (row.goal !== null) add("I5", `idle with goal ${row.goal}`);
    if (tasks.length) add("I5", `idle with live task ${tasks.map((t) => t.id).join(", ")}`);
  }
  return out;
}

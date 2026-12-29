// Event intake (design 2.6): the one entry point emitters call (mirror, runners, pods, switches, sign-ins, due times,
// merge events). It runs nothing while core_v2 is off. Inside a write transaction the events are stored with it (the
// inbox, src/data/item/inbox.ts), so a crash after the commit or a failed reduce loses none: the item step applies what
// is left. T1.3.
import type { Db } from "../db/index.ts";
import { metered, noteUnits } from "../db/path-meter.ts";
import { limiter } from "../async-seq.ts";
import { readConfig, SETTINGS } from "../data/control/index.ts";
import { addInbox, claimDueInbox, findInbox, inboxTries, removeInboxEvents, removeInboxMany, resumeInbox, retryInbox } from "../data/item/index.ts";
import { INFRA_BACKOFF_MS } from "../task/contract.ts";
import type { CloseWaitKind } from "../merge/train/types.ts";
import { noteEmit, underEmitter } from "./step-stats.ts";
import { REVIEWS_READ } from "../merge/writer-reviews.ts";
import { INBOX_LEASE_MS, itemId, type Event, type EventKind, type ItemEvent, type RecheckEvent, type Reduced, type State, type Wait } from "./contract.ts";
import type { RecheckPart, ReduceDeps } from "./reduce.ts";
import type { RunnerChange } from "./runner-wake.ts";

/**
 * Hands events to the reducer. Inside a write transaction they are stored with it and applied once it has committed, so an
 * emitter's own write never waits on the reducer, a rolled-back write sends nothing, and a crash in between leaves them to
 * the item step. Outside one they are applied at once. An event the reducer fails on is kept, in one inbox row however often it
 * fails or is sent again, and tried again on the retry series (INFRA_BACKOFF_MS); a failure never reaches the emitter.
 */
export async function emit(db: Db, ...events: Event[]): Promise<void> {
  if (!events.length || !(await coreOn(db))) return;
  await emitOn(db, events);
}

/**
 * emit() for a caller that read the core's switch itself and found it on: one that reads it before its write, so the setting's
 * row stays out of what the write reads. `inOrder`, for a sync page's write in the background: its events wait for
 * those of earlier such pages on the same items (applyInOrder).
 */
export async function emitOn(db: Db, events: readonly Event[], o: { inOrder?: boolean } = {}): Promise<void> {
  if (!events.length) return;
  noteEmit(events);
  if (db.inTransaction("write")) return await storeEvents(db, events, (held) => (o.inOrder ? applyInOrder(db, held) : applyPage(db, held)));
  await applyPage(db, events.map((event) => ({ event, row: null, tries: 0, after: null })));
}

/** Stores events with the open write; `then` gets them, with their rows, once it committed. */
async function storeEvents(db: Db, events: readonly Event[], then: (held: Held[]) => Promise<void> | void): Promise<void> {
  const at = new Date().toISOString();
  const ids = await addInbox(db, events, at, new Date(Date.parse(at) + INBOX_LEASE_MS).toISOString());
  db.afterCommit(() => then(events.map((event, i) => ({ event, row: ids[i] ?? null, tries: 0, after: null }))));
}

/** emit() for several item events told outside a write. */
export async function emitTogether(db: Db, events: readonly ItemEvent[]): Promise<void> {
  await emit(db, ...events);
}

/** Stores item events with the open write, due at once for the item step, which applies them: the job that sends them applies none. */
export async function emitLater(db: Db, at: string, events: readonly ItemEvent[]): Promise<void> {
  if (!events.length) return;
  noteEmit(events);
  await addInbox(db, events, at, at);
}

/** Inbox rows one drain claims and applies together, as many as one round takes: the rest go in the next item step. */
const DRAIN_MAX = 500;
/**
 * Steps one drain takes of an item whose events need one each (batch.ts FOLDS): each is a round of its own, so one item's long queue
 * would set what the drain costs. The rest of its events are due again at once.
 */
const DRAIN_STEPS = 3;

/**
 * The re-check of the waits that came due by time, applied with the inbox's re-checks (drainInbox): those due after `mark` (null: the
 * first one) up to `end`, from after the item `after` on, where an earlier part stopped.
 */
export type DueCheck = {
  mark: string | null; end: string; after: string | null;
  /** Stores that all of it was applied, in the write that deletes the rows of what was applied. */
  stored: () => Promise<void>;
  /** What came of it: whether every item was tried (`after` is the last one tried when not), what each one's step gave, and what ended it. */
  done?: boolean; reduced?: Reduced[]; error?: unknown;
};

/**
 * Applies the inbox rows due by `now` (a commit that never applied its events, a retry come due), all together (applyHeld), and with
 * them the time-due re-check `due`. Returns how many rows it applied. Called by the item step (src/runner/core-steps.ts). `timeUp`: true once the step's job used its slice of its
 * deadline; the drain then starts no further phase or round, and the rows it claimed and did not finish are due again at once, each
 * re-check with where it got to, from where the next drain goes on.
 */
export async function drainInbox(db: Db, now: string, limit = DRAIN_MAX, o: { timeUp?: () => Promise<boolean>; due?: DueCheck } = {}): Promise<number> {
  if (!(await coreOn(db))) return 0;
  const { due } = o;
  const rows = await claimDueInbox(db, now, new Date(Date.parse(now) + INBOX_LEASE_MS).toISOString(), limit);
  if (!rows.length && !due) return 0;
  const held = rows.map((r): Held => ({ event: r.event, row: r.id, tries: r.tries, after: r.resumeAfter ?? null }));
  // The rows' claim lasts INBOX_LEASE_MS: a drain that runs longer takes it again (with where each re-check got to) before it runs
  // out, so no other drain starts the same events meanwhile.
  let leaseEnds = Date.now() + INBOX_LEASE_MS;
  const stop = async (): Promise<boolean> => {
    if (Date.now() > leaseEnds - INBOX_LEASE_MS / 5) {
      leaseEnds = Date.now() + INBOX_LEASE_MS;
      await resumeInbox(db, held.map((h) => ({ id: h.row!, after: h.after })), new Date(leaseEnds).toISOString());
    }
    return o.timeUp ? await o.timeUp() : false;
  };
  const all = () => applyHeld(db, held, { stop, ...(due ? { due: { check: due, at: now } } : {}) });
  // The time-due part of it is a `core-item` round (src/db/path-meter.ts), whose units are the items it re-checked.
  const { applied, left } = due ? await metered(db, "core-item", async () => { const r = await all(); noteUnits(due.reduced?.length ?? 0); return r; }) : await all();
  if (left.length) await resumeInbox(db, left.map((h) => ({ id: h.row!, after: h.after })), now);
  // For the `core-inbox` round (src/runner/core-steps.ts itemStep): the rows applied, aged from when each was stored. A row kept
  // for a retry counts when it is applied.
  const t = Date.now(), done = new Set(applied.map((h) => h.row)), mine = held.filter((h) => done.has(h.row)).length;
  noteUnits(mine, { ages: rows.flatMap((r) => (done.has(r.id) && r.createdAt ? [t - Date.parse(r.createdAt)] : [])) });
  return mine;
}

/**
 * An event being applied. `row`: its inbox row, null for one sent outside a write; `tries`: how often it failed before, as far as
 * its sender knows; `after`: of a re-check applied in parts, the last item tried (RecheckPart).
 */
type Held = { event: Event; row: number | null; tries: number; after: string | null };

/** Applies the events a write committed with their inbox rows, or events sent outside one. */
async function applyPage(db: Db, held: readonly Held[]): Promise<void> {
  const { left } = await applyHeld(db, held);
  if (!left.length) return;
  // Not tried, so due now for the item step, with no try counted.
  const at = new Date().toISOString();
  try {
    await addInbox(db, left.filter((h) => h.row === null).map((h) => h.event), at, at);
    await resumeInbox(db, left.flatMap((h) => (h.row === null ? [] : [{ id: h.row, after: h.after }])), at);
  } catch (e) {
    console.error(`core: ${left.length} events not applied and not kept: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Pages of a handle applied at once: past it a page waits here for an earlier one to end. Its events are stored meanwhile, and the
 * item step applies them once their INBOX_LEASE_MS is over.
 */
const PAGES_AT_ONCE = 8;
/** Per handle: the turns of its pages, and each item's latest page not applied yet. */
const pages = new WeakMap<Db, { turn: ReturnType<typeof limiter>; latest: Map<string, Promise<void>> }>();

/**
 * applyPage for the background pages of the sync, which no longer wait for each other once one is held up (src/mirror.ts
 * APPLY_WAIT_MS): the events of an item an earlier page still holds are applied after that page, the others at once. An event that page
 * could not apply waits in the inbox and holds no later page back.
 */
async function applyInOrder(db: Db, held: readonly Held[]): Promise<void> {
  const p = pages.get(db) ?? { turn: limiter(PAGES_AT_ONCE), latest: new Map<string, Promise<void>>() };
  pages.set(db, p);
  const parts = Map.groupBy(held, (h) => (isItemEvent(h.event) ? p.latest.get(itemId(h.event.item)) : undefined));
  await Promise.all([...parts].map(([before, mine]) => {
    // A part's failure never keeps the next one back.
    const run = Promise.resolve(before).then(() => p.turn(() => applyPage(db, mine)));
    const ended = run.catch(() => {});
    const items = new Set(mine.flatMap((h) => (isItemEvent(h.event) ? [itemId(h.event.item)] : [])));
    for (const id of items) p.latest.set(id, ended);
    void ended.then(() => { for (const id of items) if (p.latest.get(id) === ended) p.latest.delete(id); });
    return run;
  }));
}

/**
 * Applies events together, whatever their number and kinds: first the item events, each item's in their order (reduceEvents), then
 * the re-checks as one (recheckAll), then the Task Runner changes as one (applyRunnerChange). What their steps send (who waits on an
 * item that moved) is stored with each step's write and applied the same way: with the re-checks still to come, else in a pass of its
 * own once these are applied, until nothing more is sent. An item event's row goes with the write of its step, every other row in one
 * statement at the end, and what failed is kept for its retry (keep); a failure never reaches the caller. With `stop` (the drain) the
 * re-checks go in parts, and `stop` is asked before each phase and round. `left`: the events not tried, because `stop` said so or a
 * joint write failed too often (src/item/joint.ts). `due`: a time-due re-check, at the
 * time `at`, that goes with the re-checks; its result is in the check itself.
 */
async function applyHeld(db: Db, given: readonly Held[], o: { stop?: () => Promise<boolean>; due?: { check: DueCheck; at: string } } = {}): Promise<{ applied: Held[]; left: Held[] }> {
  // Loaded when an event is applied: emitters (the mirror, runners, the GitHub writer) sit below the item core, and a static
  // import would make every module that reads them load the whole core (an import cycle).
  const { headEvents, reduceEvents, recheckAll } = await import("./reduce.ts");
  const applied: Held[] = [], left: Held[] = [];
  const failed: { h: Held; error: unknown }[] = [];
  let stopped = false;
  const stop = async (): Promise<boolean> => (stopped ||= o.stop ? await o.stop() : false);
  // What the steps sent and no phase took yet.
  let sent: Held[] = [];
  const deps: Partial<ReduceDeps> = {
    emit: async (on, ...events) => {
      if (!on.inTransaction("write")) return await emit(on, ...events);
      if (!events.length || !(await coreOn(on))) return;
      noteEmit(events);
      await storeEvents(on, events, (held) => { sent.push(...held); });
    },
  };
  const checkOf = (h: Held): boolean => isRecheck(h.event) && h.event.kind !== "runner-changed";
  /** One phase: `run` sorts `hs` into applied, left and failed; when it throws, all of them failed. */
  const phase = async (hs: readonly Held[], run: () => Promise<void>): Promise<void> => {
    if (!hs.length) return;
    if (await stop()) { left.push(...hs); return; }
    try {
      await run();
    } catch (error) {
      for (const h of hs) failed.push({ h, error });
    }
  };
  let due = o.due;
  for (let held = given; held.length || due; held = sent, sent = []) {
    const items = held.filter((h) => isItemEvent(h.event));
    const runners = held.filter((h) => h.event.kind === "runner-changed");
    await phase(items, async () => {
      const events = items.map((h) => h.event as ItemEvent);
      const { now, rest } = o.stop ? headEvents(events, DRAIN_STEPS) : { now: events, rest: new Set<ItemEvent>() };
      const rows = new Map(items.map((h) => [h.event, h.row]));
      const done = await reduceEvents(db, now, deps, { stop, rowOf: (e) => rows.get(e) ?? null });
      for (const h of items) {
        const e = h.event as ItemEvent;
        if (rest.has(e) || !done.has(e)) left.push(h);
        else if (done.get(e) === null) applied.push(h);
        else failed.push({ h, error: done.get(e) });
      }
    });
    const checks = [...held.filter(checkOf), ...sent.filter(checkOf)];
    sent = sent.filter((h) => !checkOf(h));
    // The time-due re-check goes as one more of them. It has no row: its place is kept by the caller.
    const timed: Held[] = due ? [{ event: { kind: "time-due", at: due.at, keys: [] }, row: null, tries: 0, after: due.check.after }] : [];
    const check = due?.check;
    due = undefined;
    if (checks.length || timed.length) {
      const all = [...checks, ...timed];
      const parts = new Map(all.map((h): [Held, RecheckPart] => [h, { event: h.event as RecheckEvent, after: h.after, ...(h === timed[0] ? { reduced: [] } : {}) }]));
      // Where each re-check got to goes to its row with the lease (drainInbox) and when it is left or fails.
      const reached = (): void => { for (const [h, p] of parts) h.after = p.after; };
      if (await stop()) left.push(...checks);
      else {
        try {
          const r = await underEmitter(all[0]!.event, () => recheckAll(db, [...parts.values()], {
            ...(o.stop ? { inParts: true, stop: async () => { reached(); return await stop(); } } : {}),
            ...(check ? { dueBy: check.end, ...(check.mark !== null ? { after: check.mark } : {}) } : {}),
          }, deps));
          for (const h of checks) {
            const p = parts.get(h)!;
            if (r.failed.has(p)) failed.push({ h, error: r.failed.get(p) });
            else (r.done && !r.left.has(p) ? applied : left).push(h);
          }
          if (check) {
            const p = parts.get(timed[0]!)!;
            check.reduced = p.reduced ?? [];
            if (r.failed.has(p)) check.error = r.failed.get(p);
            else check.done = r.done;
          }
        } catch (error) {
          for (const h of checks) failed.push({ h, error });
          if (check) check.error = error;
        } finally {
          reached();
          if (check) check.after = timed[0]!.after;
        }
      }
    }
    await phase(runners, async () => {
      const { applyRunnerChange } = await import("./runner-wake.ts");
      await underEmitter(runners[0]!.event, () => applyRunnerChange(db, runners.map((h) => h.event as RunnerChange), deps));
      applied.push(...runners);
    });
  }
  const check = o.due?.check, rows = applied.flatMap((h) => h.row ?? []);
  if (check?.done) {
    try {
      await db.write(async () => { await removeInboxMany(db, rows); await check.stored(); }, { pipeline: true });
      rows.length = 0;
    } catch (error) {
      check.done = false;
      check.error = error;
    }
  }
  try {
    await removeInboxMany(db, rows);
    // A resent run end that applied now ends the row its earlier failures left, which would otherwise show as failed.
    await removeInboxEvents(db, applied.filter((h) => h.row === null && RESENT.includes(h.event.kind)).map((h) => h.event));
  } catch {
    // Applied: rows left behind are applied again, which changes nothing (eventKeyOf).
  }
  await keep(db, failed);
  return { applied, left };
}

/**
 * Keeps events the reducer failed on for a retry on the INFRA_BACKOFF_MS series. An event has one row (addInbox): one that had
 * none gets it, or finds the row an earlier failure of the same event left. The retry series counts the first failure, the drain's
 * retries and a copy stored again in a write; a failed copy sent without a row id (a resend) leaves a row that has failed as it is.
 */
async function keep(db: Db, failed: readonly { h: Held; error: unknown }[]): Promise<void> {
  if (!failed.length) return;
  const words = (e: unknown): string => (e instanceof Error ? e.message : String(e));
  const where = (e: Event): string => `${e.kind}${isItemEvent(e) ? ` on ${e.item.repo}#${e.item.number}` : ""}`;
  const at = new Date().toISOString();
  try {
    const loose = failed.filter((f) => f.h.row === null).map((f) => f.h);
    const found = new Map((await findInbox(db, loose.map((h) => h.event))).map((r, i) => [loose[i]!, r]));
    // The task step sends a lost run end again on each of its jobs: counted, those would use up the series before its backoffs.
    const mine = failed.filter(({ h, error }) => {
      if (!found.get(h)?.tries) return true;
      console.error(`core: event ${where(h.event)} not applied again; its inbox row keeps its retries: ${words(error)}`);
      return false;
    });
    const without = mine.filter(({ h }) => h.row === null && !found.get(h)).map(({ h }) => h);
    const made = await addInbox(db, without.map((h) => h.event), at, new Date(Date.parse(at) + INBOX_LEASE_MS).toISOString());
    const added = new Map(without.map((h, i) => [h, made[i]]));
    const idOf = (h: Held): number | undefined => h.row ?? found.get(h)?.id ?? added.get(h);
    // The rows may hold earlier failures of the same events (a copy emitted again): their tries go on from there.
    const before = await inboxTries(db, mine.flatMap(({ h }) => idOf(h) ?? []));
    const rows = new Map<number, Parameters<typeof retryInbox>[1][number]>();
    for (const { h, error } of mine) {
      const id = idOf(h);
      if (id === undefined) { console.error(`core: event ${where(h.event)} could not be kept for a retry: no inbox row: ${words(error)}`); continue; }
      const tries = Math.max(h.tries, before.get(id) ?? 0) + 1;
      const nextAt = tries <= INFRA_BACKOFF_MS.length ? new Date(Date.parse(at) + INFRA_BACKOFF_MS[tries - 1]!).toISOString() : null;
      console.error(`core: event ${where(h.event)} not applied (try ${tries})${nextAt ? `; tried again at ${nextAt}` : "; kept until new code"}: ${words(error)}`);
      rows.set(id, { id, tries, nextAt, at, error: words(error), after: h.after });
    }
    await retryInbox(db, [...rows.values()]);
  } catch (e) {
    for (const { h, error } of failed) console.error(`core: event ${where(h.event)} not applied: ${words(error)}`);
    console.error(`core: ${failed.length} events could not be kept for a retry: ${words(e)}`);
  }
}

/** keep() for an event another module applied (src/item/merge-tell.ts); `row`: its inbox row, when it has one. */
export const keepFailed = (db: Db, event: Event, row: number | null, error: unknown): Promise<void> => keep(db, [{ h: { event, row, tries: 0, after: null }, error }]);

/** The events the task step sends again when their run's end was not applied (src/runner/core-steps.ts taskStep). */
const RESENT: readonly EventKind[] = ["run-ended", "run-lost"];

async function coreOn(db: Db): Promise<boolean> {
  return (await readConfig(db, [SETTINGS.coreV2.name])).coreV2;
}

export function isRecheck(event: Event): event is RecheckEvent {
  return "keys" in event;
}

export function isItemEvent(event: Event): event is ItemEvent {
  return "item" in event;
}

/**
 * The identity of an event whose second application would change something again (a run end counts a try, a head move
 * cancels tasks): the event's own `key` when the emitter gave one, else one derived from what names it. Null for events
 * that are idempotent as they are (checks changed, a merge refusal): applying them twice leaves the row as once.
 */
export function eventKeyOf(event: ItemEvent): string | null {
  if (event.key) return event.key;
  switch (event.kind) {
    case "head-moved": return `head:${event.head}`;
    case "run-claimed": return `run-claimed:${event.runId}`;
    case "run-ended": return `run-ended:${event.runId}`;
    case "run-lost": return `run-lost:${event.runId}`;
    case "task-stranded": return `task-stranded:${event.taskId}:${event.runId ?? "none"}`;
    case "answer": return `answer:${event.questionId}`;
    case "merged": return "merged";
    case "closed": return `closed:${event.at}`;
    case "reopened": return `reopened:${event.at}`;
    case "auto-eligible": return `auto-eligible:${event.at}`;
    case "auto-review": return `auto-review:${event.at}`;
    case "effect-failed": return `effect-failed:${event.effectId}`;
    case "comment": return `comment:${event.commentId}`;
    case "files-read": return `files:${event.head}`;
    case "outside-read": return `outside-read:${event.head}:${event.readAt}`;
    case "outside-listed": return `outside-listed:${event.taskId}`;
    case "outside-fix": return `outside-fix:${event.taskId}`;
    case "merge-event": {
      const m = event.event;
      if (m.kind === "merged") return `merge:merged:${m.sha}`;
      // A car whose landing was refused may be landed again: each try is an event of its own.
      if (m.kind === "merge-started") return `merge:started:${m.head}:${m.call.by === "job" ? `job:${m.call.job.id}:${m.call.job.resumes}` : `batch:${m.call.batch}:${event.at}`}`;
      return null;
    }
    default: return null;
  }
}

/** The person or thing that caused an event, for item_events.actor. */
export function actorOf(event: ItemEvent): string | null {
  switch (event.kind) {
    // A standing yes (src/item/standing.ts) is AutoCraft's own act.
    case "answer": return event.by.via === "auto" ? null : event.by.login;
    case "command": case "message": case "note": case "proposal": case "withdraw": return event.by.login;
    case "head-moved": return event.own ? null : event.pusher;
    case "comment": return event.author;
    case "review-submitted": return event.reviewer;
    case "merged": case "closed": return event.by;
    case "run-claimed": return event.runner;
    case "merge-event": return event.event.kind === "merged" ? event.event.by : null;
    default: return null;
  }
}

const short = (sha: string) => sha.slice(0, 7);

/** What the merge train's close rule waits for (CloseWait), as words. */
export function closeWords(kind: CloseWaitKind): string {
  switch (kind) {
    case "quiet": return "a quiet time after the last approval";
    case "hold": return "the oldest PR's hold limit";
    case "pace": return "the pace between cars";
    case "value": return "enough PRs to be worth a car";
    case "slots": return "a running car to finish";
    case "conflict": return "the car ahead that conflicts with the default branch to be rebuilt";
    case "repin": return "the repin of the car ahead";
    case "red": return "the failed car ahead to be resolved";
    case "publish": return "cars to publish again";
  }
}

/** A head move AutoCraft did not make: it names a pusher only when a source recorded one. */
export function headMoveWords(event: Extract<ItemEvent, { kind: "head-moved" }>): string {
  return event.pusher ? `${event.pusher} pushed ${short(event.head)}` : `The branch moved to ${short(event.head)} (not pushed by AutoCraft)`;
}

const STATE_WORDS: Record<State, string> = {
  idle: "Not started", working: "Working", waiting: "Waiting", asking: "Needs answer", parked: "Parked", merged: "Merged", closed: "Closed",
};

function what(event: ItemEvent): string {
  switch (event.kind) {
    case "opened": return event.itemKind === "pr" ? "Pull request opened" : "Issue opened";
    case "head-moved": return event.own ? `AutoCraft pushed ${short(event.head)}` : headMoveWords(event);
    case "checks-changed": return `Checks changed at ${short(event.head)}`;
    case "files-read": return `Files read at ${short(event.head)}`;
    case "outside-read": return `Outside review findings read at ${short(event.head)}`;
    case "outside-listed": return `Task ${event.taskId} listed outside review findings`;
    case "outside-fix": return `Task ${event.taskId} has a change for outside review findings`;
    case "draft-changed": return event.draft ? "Marked as draft" : "Marked ready for review";
    case "base-changed": return `Base changed to ${event.base}`;
    case "mergeable-changed": return event.mergeable === "mergeable" ? "GitHub reports the branch can merge" : event.mergeable === "conflicting" ? "GitHub reports a conflict" : "GitHub has no merge state yet";
    case "comment": return `${event.author} commented`;
    case "review-submitted": return event.state === REVIEWS_READ ? "The reviews were read from GitHub again" : `${event.reviewer} reviewed (${event.state.toLowerCase().replace(/_/g, " ")})`;
    case "merged": return event.by ? `Merged by ${event.by}` : "Merged";
    case "closed": return event.by ? `Closed by ${event.by}` : "Closed";
    case "reopened": return "Reopened; goal and approval cleared";
    case "command": return `${event.by.login}: ${event.text}`;
    case "answer": return `${event.by.login} answered: ${event.text}`;
    case "message": return `${event.by.login}: ${event.text}`;
    case "reply": return event.text;
    case "note": return `${event.by.login}: ${event.text}`;
    case "proposal": return `${event.by.login}: ${event.text}`;
    case "withdraw": return `${event.by.login} withdrew ${event.from === event.by.login ? "their" : `${event.from}'s`} message`;
    case "auto-eligible": return "Started by the automatic merge rule";
    case "auto-review": return event.skipped ? "Automatic review: author not a writer, trusted user or listed contributor" : "Taken up for AutoCraft's automatic review";
    case "permissions-granted": return `GitHub permissions on ${event.owner} changed; the refused push is tried again`;
    case "carried": return `Carries ${event.from.repo}#${event.from.number} by ${event.author ?? "its author"}, whose commits it keeps`;
    case "carry-ended": return `Not carried to a pull request of AutoCraft's own: ${event.why}`;
    case "carry-back": return `${event.to.repo}#${event.to.number} was closed; the work goes on here`;
    case "repair-held": return event.pr === null ? `Taken into repair batch ${event.batch}` : `Being fixed in #${event.pr} (repair batch ${event.batch})`;
    case "repair-resolve": return `Its conflict with repair batch ${event.batch} is resolved onto ${short(event.base)}`;
    case "repair-ended": return `Left the repair batch: ${event.why}`;
    case "repair-left": return event.abandoned !== undefined ? `The repair batch could not be ended (${event.abandoned}): #${event.member} went back and this pull request does not merge` : `#${event.member} left the repair batch: this pull request does not merge`;
    case "repair-opened": return `Opened for repair batch ${event.batch}: it holds ${event.members.map((n) => `#${n}`).join(", ")}`;
    case "links-changed": return event.from.repo === event.item.repo && event.from.number === event.item.number ? "Its dependency links changed" : `${event.from.repo}#${event.from.number} changed its dependency links or its work`;
    case "run-claimed": return event.runner ? `Task ${event.taskId} claimed by ${event.runner}'s Task Runner` : `Task ${event.taskId} started`;
    case "run-ended": return event.cancelled ? `Task ${event.taskId} ended: it was cancelled while it ran` : `Task ${event.taskId} ended`;
    case "run-lost": return `Task ${event.taskId} lost (${event.layer}): ${event.error}`;
    case "task-stranded": return `Task ${event.taskId} was running with no run; the sweep ended its try`;
    case "effect-failed": return `Could not ${event.effect.replace(/-/g, " ")}: ${event.error}`;
    case "sweep": return "Re-checked by the sweep";
    case "migrated": return "Moved to the new core";
    case "merge-event": {
      const m = event.event;
      switch (m.kind) {
        case "merged": return m.by ? `Merged as ${m.by} (${short(m.sha)})` : `Merged (${short(m.sha)})`;
        case "refused": return `Merge refused: ${m.reason}`;
        case "merge-started": return `Merge started at ${short(m.head)}`;
        case "dry-run": return `Dry run: ${m.would}`;
        case "joined-car": return `Joined car ${m.place.index} of the merge train`;
        case "left-car": return m.landed ? `The approved version at ${short(m.landed.head)} was merged (${short(m.landed.sha)}): ${m.reason}` : `Left its merge car: ${m.reason}`;
        case "ejected": return `Ejected from its merge car: ${m.reason}`;
        case "needs-resolution": return `Does not merge onto ${short(m.base)} in the merge train: its conflict is resolved there`;
        case "car-fix-ended": return `Its merge car no longer waits for the triage of its failure: ${m.reason}`;
        case "needs-car-fix": return `Its merge car failed with no pull request named in the log: a model triages the failure on the car and fixes it where the fix is clear, kept with this pull request`;
        case "car-place": return m.place.in === "car" ? `Car ${m.place.index} in the merge train`
          : m.place.wait.kind === "unreadable" ? `In the merge train: cars are built without it because ${m.place.wait.why}`
          : m.place.wait.kind === "resolution" ? `In the merge train: its conflict resolution waits for #${m.place.wait.behind}'s, whose changes conflict with its own`
          : m.place.wait.kind === "next-pass" ? "In the merge train: the next merge pass closes a car"
          : `In the merge train: the next car waits for ${closeWords(m.place.wait.kind)}`;
      }
    }
  }
}

function transition(before: State | null, after: State): string {
  return before === after ? "" : `; now ${STATE_WORDS[after]}`;
}

/** The sentence people read for a state change caused by an event (item_events.line), in English for i18n. */
export function eventLine(event: ItemEvent, before: State | null, after: State): string {
  return `${what(event)}${transition(before, after)}`;
}

/** The sentence for a re-check or sweep that changed the item's state or wait. */
export function recheckLine(kind: EventKind, before: State | null, after: State, wait: Wait | null): string {
  const cause = kind === "sweep" ? "Re-checked by the sweep" : `Re-checked (${kind.replace(/-/g, " ")})`;
  return `${cause}${wait ? `; now waiting (${wait.kind})` : transition(before, after)}`;
}

/** The event kinds that always write a history line, even without a state change. */
export const LINE_KINDS: readonly EventKind[] = ["command", "answer", "message", "reply", "note", "proposal", "withdraw", "head-moved", "run-ended", "merge-event", "merged", "closed", "reopened"];

// The reducer's rounds (design R2, R3): up to ROUND_SIZE items at a time, one facts load for all of them, each item's step
// decided in memory on that load, and one write for every item whose step writes. The write opens with one locking read of
// all the items' rows (lockItemRowsApplied); an item whose row version, live tasks or open question changed since the load is
// left out of the write and taken again by the next round, on a new load; on Postgres, where a guard sent with the writes finds
// that, the whole round is. The steps' writes are compare-and-sets, guarded
// moves and appends, which the write sends together with its COMMIT on Postgres (WriteOptions.pipeline); it takes only those
// rows' locks, no writer lock and no item domain lock. A step that needs a read its load did not make, or a write of another
// kind, takes its own locked step (src/item/reduce.ts step), as does an item still left after ROUNDS rounds.
import type { Db } from "../db/index.ts";
import { itemId, type EventKind, type ItemEvent, type ItemKey } from "./contract.ts";
import { eventsAppliedFrom, eventsAppliedQuery, liveSignature, removeInboxMany, type LockedRow } from "../data/item/index.ts";
import { readSensitiveAgain, sensitiveDue, type Preload } from "./facts.ts";
import type { Event, Facts } from "./contract.ts";
import { AHEAD_KEEP_MS } from "../runner/core-route.ts";
import { noteStep, underEmitter } from "./step-stats.ts";
import type { Reduced } from "./contract.ts";
import { eventKeyOf } from "./events.ts";
import { isConflict } from "../db/errors.ts";
import type { EndedReads } from "./ended-reads.ts";
import { mapLimit } from "../async-seq.ts";
import { depsOf, noneAsked, REVIEW_IDS, step, type Asked, type Probe, type ReduceDeps } from "./reduce.ts";

/** Items one round loads and writes together. */
export const ROUND_SIZE = 100;

let sizeForTests: number | null = null;
/** Tests only: rounds of `n` items (null: ROUND_SIZE). */
export function useRoundSize(n: number | null): void {
  sizeForTests = n;
}
/** Items per round: ROUND_SIZE, or what a test set (useRoundSize). */
export const roundSize = (): number => sizeForTests ?? ROUND_SIZE;

/** Rounds an item is taken again in after its row changed under the round's load, before it takes its own step. */
export const ROUNDS = 3;

/** Plan runs of an item whose step asks for reads (Asked) before it takes its own step: an answer may lead to one more question. */
const PLANS_MAX = 4;

/** Rule-approved heads whose sensitive content one round reads from GitHub at the same time. */
const SENSITIVE_AT_ONCE = 8;

/**
 * The kinds of item event a page of events applies together (reduceBatch): those a mirror page carries, the merge train's
 * and its outside readings. An item with an event of another kind (a person's message, a run's end) takes a step per event (src/item/events.ts).
 */
export const FOLDS: readonly EventKind[] = ["opened", "reopened", "head-moved", "base-changed", "draft-changed", "mergeable-changed", "checks-changed",
  "files-read", "review-submitted", "comment", "merged", "closed", "links-changed", "merge-event", "outside-read"];

/**
 * Tests only: false sends every unit to its own locked step on the round's load, with no plan run and no round write: the path a
 * round must agree with (test/round-equal.test.ts).
 */
let roundsOn = true;
export function useRounds(on: boolean): void {
  roundsOn = on;
}
/** Whether rounds apply events together (useRounds). */
export const roundsApply = (): boolean => roundsOn;

/**
 * One item of a round: its events in order (none for a re-check), the kind its history line names, and the inbox rows that hold its
 * events, which go once they are applied.
 */
export type RoundUnit = { item: ItemKey; events: readonly ItemEvent[]; at: string; kind: EventKind; rows?: readonly number[] };

/** How a round runs beside its units. */
export type RoundOptions = {
  /** Items whose rows the caller made just before (createItemRows): their steps tell them as new while the rows are as made. */
  made?: ReadonlySet<string>;
  /** Items per round (default roundSize()). */
  size?: number;
  /** A round whose facts load fails sends its items to their own steps instead of throwing (re-checks). */
  ownIfLoadFails?: boolean;
  /**
   * A deadline (a re-check part's, RecheckRounds.stop), asked before each item that takes its own step after the rounds: once it
   * says so, those left get no outcome.
   */
  stop?: () => Promise<boolean>;
  /** Drops the events applied before, read beside the round's load (reduceBatch reads them itself, before it makes rows). */
  dropApplied?: boolean;
  /** No item takes its own step: those the rounds could not take get no outcome, and the caller hands them on. */
  roundsOnly?: boolean;
};

/** An item's outcome in reduceRound: its step's result, or what the step failed with. */
export type RoundOutcome = { ok: true; reduced: Reduced } | { ok: false; error: unknown };

/**
 * Reduces `units` in rounds (one unit per item). Gives each item's outcome by its id (none for an item `stop` or `roundsOnly` left). Throws
 * when a round's facts load fails: the items of the rounds before it were applied, the others not.
 */
export async function reduceRound(db: Db, units: readonly RoundUnit[], deps?: Partial<ReduceDeps>, o: RoundOptions = {}): Promise<Map<string, RoundOutcome>> {
  const d = depsOf(deps);
  const out = new Map<string, RoundOutcome>();
  const size = o.size ?? roundSize();
  const own: Own[] = [];
  let pending: Own[] = units.map((u) => ({ u }));
  for (let r = 0; r < ROUNDS && pending.length; r++) {
    const again: Own[] = [];
    for (let i = 0; i < pending.length; i += size) {
      const done = await oneRound(db, pending.slice(i, i + size).map((p) => p.u), d, o, r === ROUNDS - 1 && !o.roundsOnly);
      for (const [id, v] of done.out) out.set(id, v);
      own.push(...done.own);
      again.push(...done.again);
    }
    pending = again;
  }
  own.push(...pending);
  if (o.roundsOnly) return out;
  // The items no round could take: each its own locked step, as a single event's.
  for (const { u, load } of own) {
    if (o.stop && (await o.stop())) break;
    const id = itemId(u.item);
    try {
      const reduced = await underEmitter(u.events.at(-1) ?? { kind: u.kind }, () => step(db, u.item, u.at, u.events, u.kind, d, {
        ...(load ? { readFirst: false, given: load.pre, page: { facts: load.facts, later: load.later, ...(o.made?.has(id) ? { made: true } : {}) } } : {}),
      }));
      out.set(id, { ok: true, reduced });
      // Applied: a row left behind is applied again, which changes nothing.
      if (u.rows?.length) await removeInboxMany(db, u.rows).catch(() => undefined);
    } catch (error) {
      out.set(id, { ok: false, error });
    }
  }
  return out;
}

/** What a round's load read for an item: its facts, the load, and the reads the load left for after its step. */
type Loaded = { facts: Facts | null; pre: Preload; later: [string, () => Promise<unknown>][] };
/** A unit whose plan run wrote, with what the round's load read for it. */
type Writer = { u: RoundUnit; facts: Facts; asked: Asked } & Loaded;
/** A unit that takes its own step, with what the last round's load read for it, which its step uses while its lock finds it so. */
type Own = { u: RoundUnit; load?: Loaded };

/** A row of the round's write moved since its load: the next round takes the items on a new one. */
const MOVED = new Error("core: a row of the round moved since its load");

/** The keys of a unit's events (eventKeyOf). */
const keysOf = (u: RoundUnit): string[] => u.events.flatMap((e) => { const k = eventKeyOf(e); return k ? [k] : []; });

/**
 * One round: the load, each item's plan run, and the write of those that write. `own`: the units that take their own step;
 * `again`: those whose rows changed under the load. `last`: a write whose guard fails goes on without the pipeline, on the rows its
 * lock read finds unchanged, instead of sending all its items to another round.
 */
async function oneRound(db: Db, given: readonly RoundUnit[], d: ReduceDeps, o: RoundOptions, last: boolean): Promise<{ out: Map<string, RoundOutcome>; own: Own[]; again: Own[] }> {
  const out = new Map<string, RoundOutcome>();
  const own: Own[] = [], again: Own[] = [];
  const now = given.reduce((m, u) => (u.at > m ? u.at : m), given[0]!.at);
  const later = new Map<string, () => Promise<unknown>>();
  // The events applied before are read in the facts statement, where there is one.
  const keyed = o.dropApplied ? given.flatMap((u) => keysOf(u).map((key) => ({ item: u.item, key }))) : [];
  const loading = d.preloadFactsMany(db, given.map((u) => u.item), now, {
    page: true, readLater: (k, read) => { if (!later.has(k)) later.set(k, read); },
    ...(keyed.length ? { deps: { with: { carry: { applied: eventsAppliedQuery(db, keyed) }, fresh: [] } } } : {}),
  });
  const load = o.ownIfLoadFails ? await loading.catch((e: unknown) => { console.error(`core: a round's facts load failed; each item takes its own step: ${e instanceof Error ? e.message : String(e)}`); return null; }) : await loading;
  const loadedAt = Date.now();
  if (!load) return { out, own: given.map((u) => ({ u })), again };
  const carried = load.pre.g?.withRead?.rows.applied;
  const before = !keyed.length ? new Set<string>() : Array.isArray(carried) ? eventsAppliedFrom(carried) : await d.eventsApplied(db, keyed);
  // Inbox rows of the items this round is done with: they go in its write, or after it when it has none.
  const spent: number[] = [];
  const units = given.flatMap((u) => {
    const id = itemId(u.item);
    const events = before.size ? u.events.filter((e) => { const k = eventKeyOf(e); return k === null || !before.has(`${id}:${k}`); }) : u.events;
    if (events.length === u.events.length) return [u];
    if (events.length) return [{ ...u, events, at: events.at(-1)!.at, kind: events.at(-1)!.kind }];
    noteStep(u.kind, "applied", false);
    spent.push(...(u.rows ?? []));
    const row = load.pre.g?.rows.get(id), state = row?.state ?? "idle";
    out.set(id, { ok: true, reduced: { item: u.item, before: row ? state : null, after: state, next: { type: "done", state: "idle", why: "the event was applied before" }, changed: false, line: null } });
    return [];
  });
  // The page's routing view, environments and pool are handed on only while they are as fresh as a kept routing view may be.
  const preNow = (): Preload => (Date.now() - loadedAt < AHEAD_KEEP_MS ? load.pre : { ...load.pre, kept: null });
  // The sensitive-content check of the rule-approved heads this process has not read (GitHub), as a step of their own would make it.
  const unread = roundsOn ? units.flatMap((u) => { const f = load.facts.get(itemId(u.item)); return f && sensitiveDue(f, u.at) ? [{ u, f }] : []; }) : [];
  await mapLimit(unread, SENSITIVE_AT_ONCE, async ({ u, f }) => {
    await d.prefetchSensitive(db, u.item, { now: u.at, pre: load.pre });
    readSensitiveAgain(f);
  });
  const dry: RoundUnit[] = [];
  const writers: Writer[] = [];
  const askedOf = new Map<string, Asked>();
  const ended = new Map<string, EndedReads>();
  // Each item's plan run. Those whose step asks for reads (Asked) are planned again once the round made the reads of all of them.
  let plan: readonly RoundUnit[] = units;
  for (let nth = 1; plan.length; nth++) {
    const asking: RoundUnit[] = [];
    for (const u of plan) {
      const id = itemId(u.item);
      const row = load.pre.g?.rows.get(id) ?? null;
      const facts = load.facts.get(id) ?? null;
      const mine = (): Loaded["later"] => {
        const m = [...later].filter(([k]) => k === `${REVIEW_IDS}${id}`);
        for (const [k] of m) later.delete(k);
        return m;
      };
      const alone = () => own.push({ u, load: { facts, pre: preNow(), later: mine() } });
      if (!row || !roundsOn) { alone(); continue; }
      const probe: Probe = { writes: 0 };
      const asked = askedOf.get(id) ?? noneAsked();
      askedOf.set(id, asked);
      const planned = await underEmitter(u.events.at(-1) ?? { kind: u.kind }, () =>
        step(db, u.item, u.at, u.events, u.kind, d, { given: preNow(), loaded: { row: facts?.row ?? row, facts }, probe, asked, ...(o.made?.has(id) ? { page: { facts, later: [], made: true } } : {}) }).catch(() => null));
      if (!planned || (probe.writes > 0 && !facts)) alone();
      else if (asked.wanted.size) { if (nth < PLANS_MAX) asking.push(u); else alone(); }
      else if (probe.writes === 0) { dry.push(u); out.set(id, { ok: true, reduced: planned }); }
      else writers.push({ u, facts: facts!, asked, pre: preNow(), later: mine() });
    }
    if (asking.length) {
      const failed = new Set<RoundUnit>();
      const unread = asking.map((u) => u.item).filter((k) => !ended.has(itemId(k)));
      try {
        if (unread.length) for (const [id, r] of await d.loadEndedReads(db, unread, [...new Set(unread.flatMap((k) => [...askedOf.get(itemId(k))!.cars]))])) ended.set(id, r);
      } catch (e) {
        console.error(`core: the reads of ${unread.length} ended items failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      await db.together(() => Promise.all(asking.flatMap((u) => {
        const asked = askedOf.get(itemId(u.item))!, given = ended.get(itemId(u.item));
        const wanted = [...asked.wanted];
        asked.wanted.clear();
        return wanted.map(async ([key, read]) => { try { if (!given) throw new Error("not read"); asked.answers.set(key, await read(given)); } catch { failed.add(u); } });
      })));
      for (const u of failed) own.push({ u, load: { facts: load.facts.get(itemId(u.item)) ?? null, pre: preNow(), later: [] } });
      plan = asking.filter((u) => !failed.has(u));
    } else plan = [];
  }
  spent.push(...dry.flatMap((u) => u.rows ?? []));
  if (writers.length) {
    const g = load.pre.g!;
    // What the load read of each item's live tasks and open question, as the lock read gives them.
    const read = (w: Writer) => ({ live: liveSignature(g.live.get(itemId(w.u.item)) ?? []), question: g.openQuestions.get(itemId(w.u.item))?.id ?? null });
    // The items whose step threw in the write: they take their own steps, the others the next round.
    const threw = new Set<Writer>();
    let piped = false;
    try {
      const taken = await db.write(async () => {
        threw.clear();
        let ok: Writer[];
        let lockOf: (w: Writer) => LockedRow;
        // The guard failed: Db.write runs the write again without the pipeline, where each statement is a round trip.
        if (piped && !db.defers() && !last) throw MOVED;
        if (db.defers()) {
          piped = true;
          // Pipelined (Postgres): the guard goes out with the writes and the COMMIT, in one message. An item whose row moved fails
          // the guard and the transaction.
          await d.guardItemRows(db, writers.map((w) => ({ item: w.u.item, version: w.facts.row.version, ...read(w), keys: keysOf(w.u) })));
          ok = writers;
          lockOf = (w) => ({ row: w.facts.row, applied: new Set(), ...read(w) });
        } else {
          const locked = await d.lockItemRowsApplied(db, writers.map((w) => ({ item: w.u.item, keys: keysOf(w.u) })));
          ok = writers.filter((w) => {
            const l = locked.get(itemId(w.u.item)), r = read(w);
            return !!l?.row && l.row.version === w.facts.row.version && l.live === r.live && l.question === r.question;
          });
          lockOf = (w) => locked.get(itemId(w.u.item))!;
        }
        // What the steps send (the re-checks of who waits on them) goes out as one emit, in the items' order.
        const sent = new Map<Writer, Event[]>();
        const run = async (w: Writer) => {
          const mine: Event[] = [];
          sent.set(w, mine);
          const deps: ReduceDeps = { ...d, emit: async (_db, ...events) => { mine.push(...events); } };
          return [w, await underEmitter(w.u.events.at(-1) ?? { kind: w.u.kind }, () => step(db, w.u.item, w.u.at, w.u.events, w.u.kind, deps, {
            given: w.pre, page: { facts: w.facts, later: w.later, ...(o.made?.has(itemId(w.u.item)) ? { made: true } : {}) }, round: lockOf(w), asked: w.asked,
          }).catch((e: unknown) => { threw.add(w); throw e; }))] as const;
        };
        // On Postgres the steps run side by side, so the statements they wait on go out together; their writes go with the COMMIT.
        const results: (readonly [Writer, Reduced])[] = [];
        if (db.defers()) {
          const ran = await Promise.allSettled(ok.map(run));
          const failed = ran.find((x): x is PromiseRejectedResult => x.status === "rejected");
          if (failed) throw failed.reason;
          results.push(...ran.flatMap((x) => (x.status === "fulfilled" ? [x.value] : [])));
        } else for (const w of ok) results.push(await run(w));
        const events = ok.flatMap((w) => sent.get(w) ?? []);
        if (events.length) await d.emit(db, ...events);
        const rows = [...spent, ...ok.flatMap((w) => w.u.rows ?? [])];
        if (rows.length) await removeInboxMany(db, rows);
        return results;
      }, { rows: true, joinWrites: true, pipeline: true });
      spent.length = 0;
      const byWriter = new Map(taken);
      for (const w of writers) {
        const reduced = byWriter.get(w);
        if (reduced) out.set(itemId(w.u.item), { ok: true, reduced });
        else again.push({ u: w.u, load: w });
      }
    } catch (e) {
      // A deadlock or serialization failure may not happen again: the next round takes the items on a new load.
      if (e === MOVED || isConflict(e)) again.push(...writers.map((w) => ({ u: w.u, load: w })));
      else {
        const apart = threw.size ? writers.filter((w) => threw.has(w)) : writers;
        console.error(`core: a round's write of ${writers.length} items failed${threw.size ? ` on ${apart.map((w) => itemId(w.u.item)).join(", ")}` : ""}; ${o.roundsOnly ? "left to the caller" : "each takes its own step"}: ${e instanceof Error ? e.message : String(e)}`);
        own.push(...apart.map((w) => ({ u: w.u, load: w })));
        again.push(...writers.filter((w) => !apart.includes(w)).map((w) => ({ u: w.u, load: w })));
      }
    }
  }
  // Applied: rows left behind are applied again, which changes nothing.
  if (spent.length) await removeInboxMany(db, spent).catch(() => undefined);
  // As in the sweep: a stored review without its id is read live, and the item reduced again on what was stored.
  for (const u of dry) {
    const read = later.get(`${REVIEW_IDS}${itemId(u.item)}`);
    if (!read) continue;
    try {
      await read().catch(() => undefined);
      await step(db, u.item, u.at, [], "checks-changed", d, { again: false });
    } catch (e) {
      console.error(`core: ${itemId(u.item)} not reduced again after its review read: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { out, own, again };
}

/**
 * Applies a committed page of events (src/item/events.ts), each item's events (of the FOLDS kinds, in order) in one step, in
 * rounds (reduceRound). One read finds the events applied before, of every item at once; the items the mirror sees for the first
 * time get their rows first, so the round's load reads them with the others. Gives each item's outcome by its id: null when
 * applied, else what it failed with. Throws when the page's reads fail: nothing was applied then (the rows made for new items
 * are taken back, as are those of an item that failed, while nothing else wrote them).
 */
export async function reduceBatch(db: Db, groups: readonly { item: ItemKey; events: readonly ItemEvent[] }[], deps?: Partial<ReduceDeps>): Promise<Map<string, unknown>> {
  const d = depsOf(deps);
  const out = new Map<string, unknown>();
  const keyed = groups.flatMap((g) => g.events.flatMap((e) => { const key = eventKeyOf(e); return key ? [{ item: g.item, key }] : []; }));
  const applied = keyed.length ? await d.eventsApplied(db, keyed) : new Set<string>();
  // Each item's events not applied before, each key once.
  const todo = groups.flatMap((g) => {
    const id = itemId(g.item), seen = new Set<string>();
    const events = g.events.filter((e) => {
      const key = eventKeyOf(e);
      if (key === null) return true;
      if (applied.has(`${id}:${key}`) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (events.length) return [{ item: g.item, events }];
    noteStep(g.events.at(-1)?.kind ?? "sweep", "applied", false);
    out.set(id, null);
    return [];
  });
  if (!todo.length) return out;
  const now = todo.reduce((m, g) => (g.events.at(-1)!.at > m ? g.events.at(-1)!.at : m), todo[0]!.events.at(-1)!.at);
  const opened = todo.flatMap((g) => g.events.flatMap((e) => (e.kind === "opened" ? [{ item: g.item, kind: e.itemKind }] : [])).slice(0, 1));
  const made = opened.length ? await d.createItemRows(db, opened, now) : new Set<string>();
  // A row made here that nothing else wrote is taken away again when its item is not applied: its retry then makes the row itself
  // and tells it as new, as a single step does (a step that failed rolled back its own row).
  const unmake = async (ids: Iterable<string>): Promise<void> => {
    const want = new Set(ids);
    const items = opened.filter((o) => want.has(itemId(o.item))).map((o) => o.item);
    if (items.length) await d.removeItemRows(db, items).catch((e: unknown) => console.error(`core: rows made for a page not removed: ${e instanceof Error ? e.message : String(e)}`));
  };
  const done = await reduceRound(db, todo.map((g) => ({ item: g.item, events: g.events, at: g.events.at(-1)!.at, kind: g.events.at(-1)!.kind })), d, { made })
    .catch(async (e: unknown) => { await unmake(made); throw e; });
  for (const [id, v] of done) out.set(id, v.ok ? null : v.error);
  await unmake([...made].filter((id) => !done.get(id)?.ok));
  return out;
}

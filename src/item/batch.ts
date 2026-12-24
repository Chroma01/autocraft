// The reducer's rounds (design R2, R3): up to ROUND_SIZE items at a time, one facts load for all of them, each item's step
// decided in memory on that load, and one write for every item whose step writes. The write opens with one locking read of
// all the items' rows (lockItemRowsApplied); an item whose row version, live tasks or open question changed since the load is
// left out of the write and taken again by the next round, on a new load. On Postgres the first round sends a guard with its writes
// instead of that read, one message for all, and a row that moved sends the whole round again. The steps' writes are compare-and-sets, guarded
// moves and appends, which the write sends together with its COMMIT on Postgres (WriteOptions.pipeline); it takes only those
// rows' locks, no writer lock and no item domain lock. The steps that need a read their load did not make, or a write of another
// kind, run together in one more write (src/item/joint.ts), as do the items still left after ROUNDS rounds: no item takes a write of
// its own.
import type { Db } from "../db/index.ts";
import { itemId, type EventKind, type ItemEvent, type ItemKey } from "./contract.ts";
import { eventsAppliedFrom, eventsAppliedQuery, FACTS_CHUNK, liveSignature, removeInboxMany, saveSensitiveAnswers, type LockedRow } from "../data/item/index.ts";
import { keepSensitive, readSensitiveAgain, sensitiveDue, type LateRead, type Preload, type SensitiveRow } from "./facts.ts";
import { saveGates, type GateRead } from "../data/mirror/index.ts";
import type { Event, Facts } from "./contract.ts";
import { AHEAD_KEEP_MS } from "../runner/core-route.ts";
import { noteStep, underEmitter } from "./step-stats.ts";
import type { Reduced } from "./contract.ts";
import { eventKeyOf } from "./events.ts";
import { isConflict } from "../db/errors.ts";
import type { EndedReads } from "./ended-reads.ts";
import { mapLimit } from "../async-seq.ts";
import type { ItemStop, TaskStop } from "../task/stop.ts";
import { jointSteps } from "./joint.ts";
import { depsOf, noneAsked, REVIEW_IDS, step, type Asked, type Probe, type ReduceDeps } from "./reduce.ts";

/** Items one round loads and writes together: a facts load and a write take this many in one message. */
export const ROUND_SIZE = FACTS_CHUNK;

let sizeForTests: number | null = null;
/** Tests only: rounds of `n` items (null: ROUND_SIZE). */
export function useRoundSize(n: number | null): void {
  sizeForTests = n;
}
/** Items per round: ROUND_SIZE, or what a test set (useRoundSize). */
export const roundSize = (): number => sizeForTests ?? ROUND_SIZE;

/** Rounds an item is taken again in after its row changed under the round's load, before it goes to the joint write. */
export const ROUNDS = 3;

/** Plan runs of an item whose step asks for reads (Asked) before it goes to the joint write: an answer may lead to one more question. */
const PLANS_MAX = 4;

/** Rule-approved heads whose sensitive content one round reads from GitHub at the same time. */
const SENSITIVE_AT_ONCE = 8;

/**
 * The kinds of item event a page of events applies together (reduceBatch): those a mirror page carries, the merge train's
 * and its outside readings. An event of another kind (a person's message, a run's end) is a step of its own: reduceEvents takes it
 * in a round of its own place in the item's order.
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
  /** A round whose facts load fails sends its items to the joint write, where each loads its own, instead of throwing (re-checks). */
  ownIfLoadFails?: boolean;
  /**
   * A deadline (a re-check part's, RecheckRounds.stop), asked before each joint write but the first: once it says so, the items left
   * get no outcome.
   */
  stop?: () => Promise<boolean>;
  /** Drops the events applied before, read beside the round's load (reduceBatch reads them itself, before it makes rows). */
  dropApplied?: boolean;
  /** No joint write: the items the rounds could not take get no outcome, and the caller hands them on. */
  roundsOnly?: boolean;
  /** A facts load of the units the caller made just before (the sweep's page), which the first round uses as its own. */
  load?: PageLoad;
  /** The autorepin readings of the units (readPins), by upstream: two units may not give one upstream different readings. */
  pins?: ReadonlyMap<string, string | null>;
  /**
   * The caller deletes the units' inbox rows once all is applied: a round then deletes those that go with a write it makes, so a
   * process that ends before the caller's delete leaves none of an item that wrote, and makes no write for them alone.
   */
  rowsAfter?: boolean;
  /** Takes the reads the steps left for later in place of the round making them (takeLate): a caller of several rounds makes them once. */
  late?: LateReads;
};

/** A facts load of a page of items, when it was made, and the reads it left for after the steps. */
export type PageLoad = { facts: Map<string, Facts>; pre: Preload; at: number; later: ReadonlyMap<string, LateRead> };

/** Takes a read a step left for after its commit (FactsDeps.readLater), with the unit whose step it was. */
export type LateReads = (u: Pick<RoundUnit, "item" | "at">, key: string, read: LateRead) => void;

/** Late reads one run makes that each store their result in a write of their own. The others keep theirs for their item's next step. */
const LATE_STORES_MAX = 4;
/** Items whose late reads are made at the same time. */
const LATE_AT_ONCE = 8;

/**
 * Collects late reads (`add`), and makes them (`run`): every reading of a pull request's reviews, stored together, and up to
 * LATE_STORES_MAX of those that store their own; then one round of the items read, on what was stored.
 */
export function lateReads(): { add: LateReads; run: (db: Db, deps?: Partial<ReduceDeps>) => Promise<Map<string, RoundOutcome>> } {
  const held = new Map<string, { u: RoundUnit; reads: Map<string, LateRead> }>();
  return {
    add: (u, key, read) => {
      const id = itemId(u.item);
      const h = held.get(id) ?? held.set(id, { u: { item: u.item, at: u.at, events: [], kind: "checks-changed" }, reads: new Map() }).get(id)!;
      if (!h.reads.has(key)) h.reads.set(key, read);
    },
    run: async (db, deps) => {
      const all = [...held.values()], readings: GateRead[] = [];
      held.clear();
      let stores = LATE_STORES_MAX;
      const mayStore = (): boolean => stores-- > 0;
      const read = new Set<RoundUnit>();
      await mapLimit(all, LATE_AT_ONCE, async (h) => {
        for (const [key, one] of h.reads) {
          if (!key.startsWith(REVIEW_IDS) && !mayStore()) continue;
          read.add(h.u);
          await one({ save: (r) => { readings.push(r); }, mayStore }).catch(() => undefined);
        }
      });
      if (readings.length) await saveGates(db, readings).catch((e: unknown) => console.error(`core: ${readings.length} review readings not stored: ${e instanceof Error ? e.message : String(e)}`));
      return read.size ? await reduceRound(db, [...read], deps, { ownIfLoadFails: true, late: () => undefined }) : new Map();
    },
  };
}

/**
 * The seams of the steps of one write that sends together what each step sends alone: `emit` gathers a step's events (`sent`, for
 * the caller to send in the items' order), the work of the tasks and items they stopped ends in one call once they all ran (`finish`,
 * which gives the events that sends), and the reviews they steer go in one call after the commit, after the steps' own.
 */
export function gathered(db: Db, d: ReduceDeps): { depsOf: (sent: Event[]) => ReduceDeps; finish: () => Promise<Event[]> } {
  const steers: Parameters<ReduceDeps["steerReviews"]>[1][number][] = [];
  const tasks: TaskStop[] = [], items: ItemStop[] = [];
  return {
    depsOf: (sent) => ({
      ...d, emit: async (_db, ...events) => { sent.push(...events); }, steerReviews: async (_db, of) => { steers.push(...of); },
      stopTasks: async (_db, ids, at, known) => { tasks.push({ ids, at, ...(known ? { known } : {}) }); },
      endItemSessions: async (_db, item, at, why = "the item stopped") => { items.push({ item, at, why }); return 0; },
    }),
    finish: async () => {
      const sent: Event[] = [];
      if (tasks.length || items.length) await d.stopWork(db, { tasks, items }, (e) => void sent.push(e));
      db.afterCommit(async () => {
        if (steers.length) await d.steerReviews(db, steers).catch((e: unknown) => console.error(`reviews of ${steers.map((x) => itemId(x.item)).join(", ")} not steered: ${e instanceof Error ? e.message : String(e)}`));
      });
      return sent;
    },
  };
}

/** An item's outcome in reduceRound: its step's result, or what the step failed with. */
export type RoundOutcome = { ok: true; reduced: Reduced } | { ok: false; error: unknown };

/**
 * Reduces `units` in rounds (one unit per item). Gives each item's outcome by its id (none for an item left: by `stop`, by `roundsOnly`, or by a joint write that failed too often, jointSteps). Throws
 * when a round's facts load fails: the items of the rounds before it were applied, the others not.
 */
export async function reduceRound(db: Db, units: readonly RoundUnit[], deps?: Partial<ReduceDeps>, o: RoundOptions = {}): Promise<Map<string, RoundOutcome>> {
  const d = depsOf(deps);
  const out = new Map<string, RoundOutcome>();
  const size = o.size ?? roundSize();
  const own: Own[] = [];
  const late = o.late ? null : lateReads();
  const take = o.late ?? late!.add;
  let pending: Own[] = units.map((u) => ({ u }));
  for (let r = 0; r < ROUNDS && pending.length; r++) {
    const again: Own[] = [];
    for (let i = 0; i < pending.length; i += size) {
      const done = await oneRound(db, pending.slice(i, i + size).map((p) => p.u), d, o, r === 0, take, r === 0 ? o.load : undefined);
      for (const [id, v] of done.out) out.set(id, v);
      own.push(...done.own);
      again.push(...done.again);
    }
    pending = again;
  }
  own.push(...pending.map((p) => ({ ...p, why: `its rows moved in ${ROUNDS} rounds` })));
  if (own.length && roundsOn) console.log(`core: ${own.length} of ${units.length} items ${o.roundsOnly ? "left to the caller" : "go to the joint write"}: ${reasons(own)}`);
  if (!roundsOn) await ownSteps(db, own, d, o, out);
  else if (own.length && !o.roundsOnly) for (const [id, v] of await jointSteps(db, own, d, { late: take, ...(o.pins ? { pins: o.pins } : {}), ...(o.made ? { made: o.made } : {}), ...(o.stop ? { stop: o.stop } : {}) })) out.set(id, v);
  if (late) {
    try {
      await late.run(db, deps);
    } catch (e) {
      console.error(`core: items not reduced again after their late reads: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}

/** Why items left their rounds, in words: each reason with how many items and the first of them, the most common first. */
function reasons(own: readonly Own[]): string {
  const by = [...Map.groupBy(own, (x) => x.why ?? "no reason kept")].sort((a, b) => b[1].length - a[1].length);
  return by.slice(0, 5).map(([why, xs]) => `${xs.length} (${itemId(xs[0]!.u.item)}, ${xs[0]!.u.kind}) ${why}`).join("; ") + (by.length > 5 ? `; ${by.length - 5} more reasons` : "");
}

/** Tests only (useRounds): each item its own locked step, as a single event's. */
async function ownSteps(db: Db, own: readonly Own[], d: ReduceDeps, o: RoundOptions, out: Map<string, RoundOutcome>): Promise<void> {
  for (const { u, load } of own) {
    if (o.stop && (await o.stop())) break;
    const id = itemId(u.item);
    try {
      const reduced = await underEmitter(u.events.at(-1) ?? { kind: u.kind }, () => step(db, u.item, u.at, u.events, u.kind, d, {
        ...(load ? { readFirst: false, given: load.pre, page: { facts: load.facts, later: load.later, ...(o.made?.has(id) ? { made: true } : {}) } } : {}),
      }));
      out.set(id, { ok: true, reduced });
      if (u.rows?.length) await removeInboxMany(db, u.rows).catch(() => undefined);
    } catch (error) {
      out.set(id, { ok: false, error });
    }
  }
}

/** What a round's load read for an item: its facts, the load, and the reads the load left for after its step. */
type Loaded = { facts: Facts | null; pre: Preload; later: [string, LateRead][] };
/** A unit whose plan run wrote, with what the round's load read for it. */
type Writer = { u: RoundUnit; facts: Facts; asked: Asked } & Loaded;
/** A unit no round took, with what the last round's load read for it, which its step uses while its lock finds it so. */
export type Own = { u: RoundUnit; load?: Loaded; /** Why no round took it. */ why?: string };

/** A row of the round's write moved since its load: the next round takes the items on a new one. */
const MOVED = new Error("core: a row of the round moved since its load");

/** The keys of a unit's events (eventKeyOf). */
const keysOf = (u: RoundUnit): string[] => u.events.flatMap((e) => { const k = eventKeyOf(e); return k ? [k] : []; });

/**
 * One round: the load, each item's plan run, and the write of those that write. `own`: the units for the joint write;
 * `again`: those whose rows changed under the load. `guarded`: a pipelined write checks the rows by a guard it sends with the writes,
 * which fails all of it when one row moved; without, it reads them under their locks first, one round trip more, and leaves out
 * those that moved.
 */
async function oneRound(db: Db, given: readonly RoundUnit[], d: ReduceDeps, o: RoundOptions, guarded: boolean, late: LateReads, page?: PageLoad): Promise<{ out: Map<string, RoundOutcome>; own: Own[]; again: Own[] }> {
  const out = new Map<string, RoundOutcome>();
  const own: Own[] = [], again: Own[] = [];
  const now = given.reduce((m, u) => (u.at > m ? u.at : m), given[0]!.at);
  const later = new Map<string, LateRead>(page?.later);
  // The events applied before are read in the facts statement, where there is one.
  const keyed = o.dropApplied ? given.flatMap((u) => keysOf(u).map((key) => ({ item: u.item, key }))) : [];
  const loading = page ? Promise.resolve(page) : d.preloadFactsMany(db, given.map((u) => u.item), now, {
    page: true, ...(o.pins?.size ? { pins: o.pins } : {}), readLater: (k, read) => { if (!later.has(k)) later.set(k, read); },
    ...(keyed.length ? { deps: { with: { carry: { applied: eventsAppliedQuery(db, keyed) }, fresh: [] } } } : {}),
  });
  const load = o.ownIfLoadFails ? await loading.catch((e: unknown) => { console.error(`core: a round's facts load failed; each item loads its own: ${e instanceof Error ? e.message : String(e)}`); return null; }) : await loading;
  const loadedAt = page?.at ?? Date.now();
  if (!load) return { out, own: given.map((u) => ({ u, why: "the round's facts load failed" })), again };
  const carried = load.pre.g?.withRead?.rows.applied;
  const before = !keyed.length ? new Set<string>() : carried != null ? eventsAppliedFrom(carried) : await d.eventsApplied(db, keyed);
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
  // The sensitive-content check of the rule-approved heads with no answer that holds (GitHub), as a step of their own would make it.
  // The answers go in the round's write, or after it when it has none.
  const unread = roundsOn ? units.flatMap((u) => { const f = load.facts.get(itemId(u.item)); return f && sensitiveDue(f, u.at) ? [{ u, f }] : []; }) : [];
  const answers: SensitiveRow[] = [];
  await mapLimit(unread, SENSITIVE_AT_ONCE, async ({ u, f }) => {
    await d.prefetchSensitive(db, u.item, { now: u.at, pre: load.pre, save: (row) => { answers.push(row); } });
    readSensitiveAgain(f, u.at);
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
      const alone = (why: string) => own.push({ u, load: { facts, pre: preNow(), later: mine() }, why });
      if (!row || !roundsOn) { alone("it has no row yet"); continue; }
      const probe: Probe = { writes: 0 };
      const asked = askedOf.get(id) ?? noneAsked();
      askedOf.set(id, asked);
      let refused = "";
      const planned = await underEmitter(u.events.at(-1) ?? { kind: u.kind }, () =>
        step(db, u.item, u.at, u.events, u.kind, d, { given: preNow(), loaded: { row: facts?.row ?? row, facts }, probe, asked, ...(o.made?.has(id) ? { page: { facts, later: [], made: true } } : {}) }).catch((e: unknown) => { refused = e instanceof Error ? e.message : String(e); return null; }));
      if (!planned) alone(refused);
      else if (probe.writes > 0 && !facts) alone("it has no facts");
      else if (asked.wanted.size) { if (nth < PLANS_MAX) asking.push(u); else alone(`it asked for reads ${PLANS_MAX} times`); }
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
      for (const u of failed) own.push({ u, load: { facts: load.facts.get(itemId(u.item)) ?? null, pre: preNow(), later: [] }, why: "a read it asked for failed" });
      plan = asking.filter((u) => !failed.has(u));
    } else plan = [];
  }
  spent.push(...dry.flatMap((u) => u.rows ?? []));
  if (writers.length) {
    const g = load.pre.g!;
    // What the load read of each item's live tasks and open question, as the lock read gives them.
    const read = (w: Writer) => ({ live: liveSignature(g.live.get(itemId(w.u.item)) ?? []), question: g.openQuestions.get(itemId(w.u.item))?.id ?? null });
    // The items whose step threw in the write: they go to the joint write, the others to the next round.
    const threw = new Set<Writer>();
    let piped = false;
    try {
      const taken = await db.write(async () => {
        threw.clear();
        let ok: Writer[];
        let lockOf: (w: Writer) => LockedRow;
        // The guard failed: Db.write runs the write again without the pipeline, where each statement is a round trip.
        if (piped && !db.defers()) throw MOVED;
        piped = db.defers();
        if (piped && guarded) {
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
        const together = gathered(db, d);
        const run = async (w: Writer) => {
          const mine: Event[] = [];
          sent.set(w, mine);
          const deps = together.depsOf(mine);
          return [w, await underEmitter(w.u.events.at(-1) ?? { kind: w.u.kind }, () => step(db, w.u.item, w.u.at, w.u.events, w.u.kind, deps, {
            given: w.pre, page: { facts: w.facts, later: w.later, ...(o.made?.has(itemId(w.u.item)) ? { made: true } : {}) }, round: lockOf(w), asked: w.asked, late: (key, read) => late(w.u, key, read),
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
        const freed = await together.finish();
        const events = [...ok.flatMap((w) => sent.get(w) ?? []), ...freed];
        if (events.length) await d.emit(db, ...events);
        const rows = [...spent, ...ok.flatMap((w) => w.u.rows ?? [])];
        if (rows.length) await removeInboxMany(db, rows);
        await saveSensitiveAnswers(db, answers);
        return results;
      }, { rows: true, joinWrites: true, pipeline: true });
      spent.length = 0;
      answers.length = 0;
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
        console.error(`core: a round's write of ${writers.length} items failed${threw.size ? ` on ${apart.map((w) => itemId(w.u.item)).join(", ")}` : ""}; ${o.roundsOnly ? "left to the caller" : "they go to the joint write"}: ${e instanceof Error ? e.message : String(e)}`);
        own.push(...apart.map((w) => ({ u: w.u, load: w, why: `the round's write failed: ${e instanceof Error ? e.message : String(e)}` })));
        again.push(...writers.filter((w) => !apart.includes(w)).map((w) => ({ u: w.u, load: w })));
      }
    }
  }
  await keepSensitive(db, answers);
  // Applied: rows left behind are applied again, which changes nothing.
  if (spent.length && !o.rowsAfter) await removeInboxMany(db, spent).catch(() => undefined);
  // A stored review without its id is read live once the steps are done, and the item reduced again on what was stored.
  for (const u of dry) {
    const key = `${REVIEW_IDS}${itemId(u.item)}`, read = later.get(key);
    if (read) late(u, key, read);
  }
  return { out, own, again };
}

/** Gets the result of a step with the events it applied. */
type Took = (events: readonly ItemEvent[], reduced: Reduced) => void;

/** Each item's events in order, cut into those one step takes: a run of the FOLDS kinds, or one event of another kind. */
function segments(events: readonly ItemEvent[]): Map<string, ItemEvent[][]> {
  const out = new Map<string, ItemEvent[][]>();
  for (const e of events) {
    const id = itemId(e.item), of = out.get(id) ?? out.set(id, []).get(id)!;
    const run = of.at(-1);
    if (run && FOLDS.includes(e.kind) && FOLDS.includes(run.at(-1)!.kind)) run.push(e);
    else of.push([e]);
  }
  return out;
}

/**
 * `events` cut where an item would need more than `most` steps for them: the events of each item's first steps, and the rest, which are
 * to be applied after them.
 */
export function headEvents(events: readonly ItemEvent[], most: number): { now: ItemEvent[]; rest: Set<ItemEvent> } {
  const rest = new Set([...segments(events).values()].flatMap((runs) => runs.slice(most).flat()));
  return { now: rest.size ? events.filter((e) => !rest.has(e)) : [...events], rest };
}

/**
 * Applies item events of any kind, each item's in their order: the first step of every item goes in one page (reduceBatch), then the
 * second of those that have one, and so on, so a page costs what its busiest item's steps cost. Gives each event's outcome: null when
 * applied, else what its step failed with; none for an event left (`stop`, or a joint write that failed too often), nor for its item's events after it.
 * An item's events after one that failed are still applied, as one by one. `took`: gets each step's result.
 * `rowOf`: an event's inbox row, which goes in the write of the step that applies it (RoundOptions.rowsAfter).
 */
export async function reduceEvents(db: Db, events: readonly ItemEvent[], deps?: Partial<ReduceDeps>, o: { stop?: () => Promise<boolean>; took?: Took; rowOf?: (event: ItemEvent) => number | null } = {}): Promise<Map<ItemEvent, unknown>> {
  const { rowOf, ...page } = o;
  const out = new Map<ItemEvent, unknown>();
  const of = segments(events);
  for (let n = 0; of.size; n++) {
    for (const [id, runs] of of) if (runs.length <= n) of.delete(id);
    if (!of.size || (n > 0 && o.stop && (await o.stop()))) break;
    const groups = [...of].map(([id, runs]) => ({ id, item: runs[n]![0]!.item, events: runs[n]!, ...(rowOf ? { rows: runs[n]!.flatMap((e) => rowOf(e) ?? []) } : {}) }));
    const done = await reduceBatch(db, groups, deps, { ownIfLoadFails: true, ...page, ...(rowOf ? { rowsAfter: true } : {}) }).catch((e: unknown) => new Map<string, unknown>(groups.map((g) => [g.id, e ?? new Error("not reduced")])));
    for (const g of groups) {
      if (done.has(g.id)) for (const e of g.events) out.set(e, done.get(g.id));
      else of.delete(g.id);
    }
  }
  return out;
}

/**
 * Applies a committed page of events (src/item/events.ts), each item's events (of the FOLDS kinds, in order) in one step, in
 * rounds (reduceRound). The events applied before are found by one read for every item; the items the mirror sees for the first
 * time get their rows first, so the round's load reads them with the others. Gives each item's outcome by its id: null when
 * applied, else what it failed with. Throws when the page's reads fail: nothing was applied then (the rows made for new items
 * are taken back, as are those of an item that failed, while nothing else wrote them).
 */
export async function reduceBatch(db: Db, groups: readonly { item: ItemKey; events: readonly ItemEvent[]; rows?: readonly number[] }[], deps?: Partial<ReduceDeps>, o: Pick<RoundOptions, "ownIfLoadFails" | "stop" | "rowsAfter"> & { took?: Took } = {}): Promise<Map<string, unknown>> {
  const { took, ...round } = o;
  const d = depsOf(deps);
  const out = new Map<string, unknown>();
  // A page that opens items reads what was applied before it makes their rows; any other reads it beside its round's load.
  const first = groups.some((g) => g.events.some((e) => e.kind === "opened"));
  const keyed = first ? groups.flatMap((g) => g.events.flatMap((e) => { const key = eventKeyOf(e); return key ? [{ item: g.item, key }] : []; })) : [];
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
    if (events.length) return [{ item: g.item, events, ...(g.rows ? { rows: g.rows } : {}) }];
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
  const done = await reduceRound(db, todo.map((g) => ({ item: g.item, events: g.events, at: g.events.at(-1)!.at, kind: g.events.at(-1)!.kind, ...(g.rows ? { rows: g.rows } : {}) })), d, { ...round, made, dropApplied: !first })
    .catch(async (e: unknown) => { await unmake(made); throw e; });
  for (const [id, v] of done) out.set(id, v.ok ? null : v.error);
  if (took) for (const g of todo) { const r = done.get(itemId(g.item)); if (r?.ok) took(g.events, r.reduced); }
  await unmake([...made].filter((id) => !done.get(id)?.ok));
  return out;
}

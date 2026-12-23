// How a merge pass tells the items what it did to them. A pass that rebuilds a car tells every PR in it something, so the events are
// held as the train tells them and written together, each item's in one step (src/item/batch.ts), with the pass's `car-place` events
// and the re-checks of its cars: the item cost of a pass is that of a round, whatever the number of PRs.
//
// When each kind is written (the one place that says so):
// - At once, with all told before it: AT_ONCE, whose result a later step of the same pass reads back from the database.
// - Where the train asks for it (`applied`), before it goes on: every event before a landing's push (a `merge-started` is written before
//   the push it names, I2), and `needs-resolution` before the train reads which resolutions are being made.
// - Once a landing is recorded (`kept` with `write`): its `merged`, stored first, so no re-check of the item in the rest of the pass
//   finds the PR merged without the commit and the car that landed it.
// - The others at the end of the pass (`finish`), also of a pass that threw.
// An event the train's own write made final is stored in the inbox until then (`kept`), so a job killed in between loses none: the
// repo's next pass applies it before it reads its queue (`takeOver`), and the item job does once KEPT_MS is over with no such pass.
// One the item job is applying at that time, or applies later, may land on what the next pass told: the reducer leaves a refusal
// older than the item's newest out (reduce.ts). The events before such a write need no row: a pass killed there decides again. A
// pass that lost its lane ends as a killed one (`drop`): another job's pass may have told these items something newer.
import type { Db } from "../db/index.ts";
import { addInbox, claimKept, itemsWaitingOn, removeInboxMany, type InboxRow } from "../data/item/index.ts";
import { MERGE_LANE_LEASE_MS } from "../data/merge/index.ts";
import type { MergeEvent } from "../merge/train/events.ts";
import type { BatchChange } from "../merge/adapter.ts";
import { reduceRound, roundsApply, type RoundUnit } from "./batch.ts";
import { INBOX_LEASE_MS, itemId, refs, type ItemEvent, type RecheckEvent, type RecheckKey } from "./contract.ts";
import { emitOn, keepFailed } from "./events.ts";
import { applyPlaces, type PlaceEvent } from "./place.ts";
import { noteEmit } from "./step-stats.ts";

/** What a merge pass tells the items through (the `apply`, `applied` and `kept` of the merge adapter's run). */
export type MergeTeller = {
  /** Takes an event; it is written as the rules above say. */
  tell: (e: MergeEvent) => Promise<void>;
  /** Writes what is held, before the train goes on; with `kind`, only when an event of that kind is held. */
  applied: (kind?: MergeEvent["kind"]) => Promise<void>;
  /** Stores what is held in the inbox: the train wrote what the events tell. With `write`, writes it then. It does not reject. */
  kept: (o?: { write?: boolean }) => Promise<void>;
  /** The start of a pass: writes what an earlier pass of the repo stored and did not write. False: there was nothing. */
  takeOver: (rows: readonly InboxRow[]) => Promise<boolean>;
  /** The end of a pass that lost its lane: what is stored is the next pass's, and that pass decides the rest again. */
  drop: () => Promise<void>;
  /** The end of the pass: writes what is held and re-checks who waits on the cars that moved. It does not reject. */
  finish: (cars?: readonly { repo: string; batch: number; change: BatchChange }[]) => Promise<void>;
};

/** How long a kept event waits for its pass, or the repo's next one, before the item job applies it: no pass outlives its lane's lease. */
const KEPT_MS = MERGE_LANE_LEASE_MS;

/** Items one round of a pass loads and writes together: a facts load and a write take this many in one message. */
const TELL_ROUND = 500;

/**
 * The events a later step of the same pass reads the result of: `needs-car-fix` (failure.ts carFixTask reads the task it starts),
 * `car-fix-ended` (later steps read that task's state) and a failed repin's refusal (repin.ts repinAsked reads the question it asks).
 */
const atOnce = (e: MergeEvent): boolean => e.kind === "needs-car-fix" || e.kind === "car-fix-ended" || (e.kind === "refused" && !!e.repin);

/** The events that are told again by themselves, so they need no inbox row: a new process tells every place and dry-run line again. */
const toldAgain = (e: MergeEvent): boolean => e.kind === "car-place" || e.kind === "dry-run";

/** `row`: its inbox row. `final`: the train wrote what it tells (`kept`). */
type Held = { event: ItemEvent & { kind: "merge-event" }; row: number | null; final?: true };

export function mergeTeller(db: Db, o: { now: () => string; log: (line: string) => void }): MergeTeller {
  let held: Held[] = [];
  const failed = (what: string, e: unknown): void => o.log(`merge events: ${what}: ${e instanceof Error ? e.message : String(e)}`);

  const keptUntil = (at: string): string => new Date(Date.parse(at) + KEPT_MS).toISOString();
  /** Stores events, due at once or with `keep` when KEPT_MS is over. */
  const store = async (hs: readonly Held[], keep: boolean): Promise<void> => {
    if (!hs.length) return;
    const at = o.now();
    const ids = await addInbox(db, hs.map((h) => h.event), at, keep ? keptUntil(at) : at);
    for (const [i, h] of hs.entries()) h.row = ids[i] ?? null;
  };

  /** Each item's held events as one unit, in the order they were told. */
  const unitsOf = (hs: readonly Held[]): (RoundUnit & { held: Held[] })[] => [...Map.groupBy(hs, (h) => itemId(h.event.item)).values()].map((g) => {
    const last = g.at(-1)!.event;
    return { item: last.item, events: g.map((h) => h.event), at: last.at, kind: last.kind, held: g, rows: g.flatMap((h) => (h.row === null ? [] : [h.row])) };
  });

  /** The reference run of the tests (useRounds): each event its own step, at the times the rounds would write it. */
  const oneByOne = async (hs: readonly Held[], checks: readonly RecheckEvent[] = []): Promise<void> => {
    await emitOn(db, [...hs.map((h) => h.event), ...checks]);
    await removeInboxMany(db, hs.flatMap((h) => (h.row === null ? [] : [h.row])));
  };

  /**
   * Writes what is held now, before the train goes on: an item no round takes takes its own step, or with `later` is the item job's,
   * due now. When it throws, what was not written is held again, for the end of the pass.
   */
  const write = async (later = false): Promise<void> => {
    let rest = held;
    held = [];
    if (!rest.length) return;
    try {
      if (!roundsApply()) return await oneByOne(rest);
      const units = unitsOf(rest);
      const done = await reduceRound(db, units, undefined, { size: TELL_ROUND, dropApplied: true, ownIfLoadFails: true, roundsOnly: later });
      const failedUnits = units.filter((u) => !done.get(itemId(u.item))?.ok);
      rest = failedUnits.flatMap((u) => u.held);
      if (later) return await store(rest, false);
      for (const u of failedUnits) {
        const r = done.get(itemId(u.item));
        for (const h of u.held) {
          // An item that was not tried is the item job's, due now, with no try counted.
          if (r && !r.ok) await keepFailed(db, h.event, h.row, r.error); else await store([h], false);
          rest = rest.filter((x) => x !== h);
        }
      }
    } catch (e) {
      held = [...rest, ...held];
      throw e;
    }
  };

  const finish: MergeTeller["finish"] = async (cars = []) => {
    const at = o.now();
    const checks = cars.map((c): RecheckEvent => {
      const keys: RecheckKey[] = [{ kind: "ci", ref: refs.batch(c.batch) }, { kind: "item", ref: refs.batch(c.batch) }];
      return { kind: "batch-changed", repo: c.repo, batch: c.batch, change: c.change, at, keys };
    });
    let hs = held;
    held = [];
    if (!hs.length && !checks.length) return;
    if (!roundsApply()) return await oneByOne(hs, checks);
    // Places alone move only the wait's detail (src/item/place.ts), without the items' facts.
    if (!checks.length && hs.every((h) => h.event.event.kind === "car-place")) {
      const left = new Set<MergeEvent>(await applyPlaces(db, hs.map((h) => h.event.event as PlaceEvent), at)
        .catch((e) => { failed("the places were not written together", e); return hs.map((h) => h.event.event as PlaceEvent); }));
      hs = hs.filter((h) => left.has(h.event.event));
      if (!hs.length) return;
    }
    const units = unitsOf(hs);
    let done = new Map<string, { ok: boolean }>();
    let checked = !checks.length;
    try {
      if (checks.length) noteEmit(checks);
      // An item an event names is re-checked by its step, whose facts are read after every write of the pass.
      const named = new Set(units.map((u) => itemId(u.item)));
      const waiting = checks.length ? (await itemsWaitingOn(db, checks.flatMap((c) => c.keys))).filter((w) => !named.has(itemId(w.item))) : [];
      const all: RoundUnit[] = [...units, ...waiting.map((w): RoundUnit => ({ item: w.item, events: [], at, kind: "batch-changed" }))];
      done = await reduceRound(db, all, undefined, { size: TELL_ROUND, dropApplied: true, ownIfLoadFails: true, roundsOnly: true });
      checked = waiting.every((w) => done.get(itemId(w.item))?.ok);
    } catch (e) {
      failed("not written together", e);
    }
    // What the rounds could not take (a step that cancels a task or asks a person, a row that kept moving) is the item job's, now.
    const left = units.filter((u) => !done.get(itemId(u.item))?.ok).flatMap((u) => u.held);
    if (!left.length && checked) return;
    await addInbox(db, [...left.map((h) => h.event), ...(checked ? [] : checks)], at, at);
  };

  return {
    tell: async (e) => {
      const event = { item: e.item, at: o.now(), kind: "merge-event" as const, event: e };
      noteEmit([event]);
      held.push({ event, row: null });
      if (atOnce(e)) await write();
    },
    applied: async (kind) => { if (kind === undefined || held.some((h) => h.event.event.kind === kind)) await write(); },
    kept: async (k) => {
      for (const h of held) h.final = true;
      const hs = held.filter((h) => h.row === null && !toldAgain(h.event.event));
      // A failed store or write leaves them held: the end of the pass writes them all the same.
      await store(hs, true).catch((e) => failed("not stored until the end of the pass", e));
      if (k?.write) await write(true).catch((e) => failed("not written until the end of the pass", e));
    },
    takeOver: async (rows) => {
      const now = o.now(), claimed = new Date(Date.parse(now) + INBOX_LEASE_MS).toISOString();
      // A row due within the inbox's lease is one the item job applies now, unless it is still due when its pass stored it to be.
      const free = rows.filter((r) => r.nextAt <= now || r.nextAt > claimed || (r.createdAt !== undefined && r.nextAt === keptUntil(r.createdAt)));
      if (!free.length) return false;
      const got = new Set(await claimKept(db, free, keptUntil(now)));
      const mine = free.filter((r) => got.has(r.id));
      if (!mine.length) return false;
      held.push(...mine.map((r): Held => ({ event: r.event as Held["event"], row: r.id, final: true })));
      await write();
      return true;
    },
    drop: async () => {
      const hs = held.filter((h) => h.final && h.row === null && !toldAgain(h.event.event));
      held = [];
      await store(hs, true).catch((e) => failed("lost with the pass's lane", e));
    },
    finish: async (cars) => { await finish(cars).catch((e) => failed("lost at the end of the pass", e)); },
  };
}

// How a merge pass tells the items what it did to them. A pass that rebuilds a car tells every PR in it something, so the events are
// held as the train tells them and written together, each item's in one step (src/item/batch.ts), with the pass's `car-place` events
// and the re-checks of its cars: the item cost of a pass is that of a round, whatever the number of PRs.
//
// When each kind is written (the one place that says so):
// - At once, with all told before it: AT_ONCE, whose result a later step of the same pass reads back from the database.
// - Where the train asks for it (`applied`), before it goes on: every event before a landing's push (a `merge-started` is written before
//   the push it names, I2), and `needs-resolution` before the train reads which resolutions are being made.
// - The others at the end of the pass (`finish`), also of a pass that threw or lost its lane.
// An event the train's own write made final is stored in the inbox until then (`kept`), so a job killed in between loses none: the
// item job applies it once KEPT_MS is over. The events before such a write need none: a pass killed there decides again.
import type { Db } from "../db/index.ts";
import { addInbox, itemsWaitingOn, removeInboxMany } from "../data/item/index.ts";
import type { MergeEvent } from "../merge/train/events.ts";
import type { BatchChange } from "../merge/adapter.ts";
import { reduceRound, roundsApply, type RoundUnit } from "./batch.ts";
import { itemId, refs, type ItemEvent, type RecheckEvent, type RecheckKey } from "./contract.ts";
import { emitOn, keepFailed } from "./events.ts";
import { applyPlaces, type PlaceEvent } from "./place.ts";
import { noteEmit } from "./step-stats.ts";

/** What a merge pass tells the items through (the `apply`, `applied` and `kept` of the merge adapter's run). */
export type MergeTeller = {
  /** Takes an event; it is written as the rules above say. */
  tell: (e: MergeEvent) => Promise<void>;
  /** Writes what is held, before the train goes on; with `kind`, only when an event of that kind is held. */
  applied: (kind?: MergeEvent["kind"]) => Promise<void>;
  /** Stores what is held in the inbox: the train wrote what the events tell. */
  kept: () => Promise<void>;
  /** The end of the pass: writes what is held and re-checks who waits on the cars that moved. It does not reject. */
  finish: (cars?: readonly { repo: string; batch: number; change: BatchChange }[]) => Promise<void>;
};

/** How long a kept event waits for its pass before the item job applies it: longer than a pass of a few round trips and its builds. */
const KEPT_MS = 15 * 60_000;

/** Items one round of a pass loads and writes together: a facts load and a write take this many in one message. */
const TELL_ROUND = 500;

/**
 * The events a later step of the same pass reads the result of: `needs-car-fix` (failure.ts carFixTask reads the task it starts),
 * `car-fix-ended` (later steps read that task's state) and a failed repin's refusal (repin.ts repinAsked reads the question it asks).
 */
const atOnce = (e: MergeEvent): boolean => e.kind === "needs-car-fix" || e.kind === "car-fix-ended" || (e.kind === "refused" && !!e.repin);

/** The events that are told again by themselves, so they need no inbox row: a new process tells every place and dry-run line again. */
const toldAgain = (e: MergeEvent): boolean => e.kind === "car-place" || e.kind === "dry-run";

type Held = { event: ItemEvent & { kind: "merge-event" }; row: number | null };

export function mergeTeller(db: Db, o: { now: () => string; log: (line: string) => void }): MergeTeller {
  let held: Held[] = [];
  const failed = (what: string, e: unknown): void => o.log(`merge events: ${what}: ${e instanceof Error ? e.message : String(e)}`);

  const store = async (hs: readonly Held[], due: string): Promise<void> => {
    if (!hs.length) return;
    const ids = await addInbox(db, hs.map((h) => h.event), o.now(), due);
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

  /** Writes what is held now, before the train goes on: an item no round takes takes its own step. */
  const write = async (): Promise<void> => {
    const hs = held;
    held = [];
    if (!hs.length) return;
    if (!roundsApply()) return await oneByOne(hs);
    const units = unitsOf(hs);
    const done = await reduceRound(db, units, undefined, { size: TELL_ROUND, dropApplied: true, ownIfLoadFails: true });
    for (const u of units) {
      const r = done.get(itemId(u.item));
      if (!r?.ok) for (const h of u.held) await keepFailed(db, h.event, h.row, r?.error ?? new Error("not reduced"));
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
    kept: async () => {
      const hs = held.filter((h) => h.row === null && !toldAgain(h.event.event));
      // A failed store leaves them held: the end of the pass writes them all the same.
      await store(hs, new Date(Date.parse(o.now()) + KEPT_MS).toISOString()).catch((e) => failed("not stored until the end of the pass", e));
    },
    finish: async (cars) => { await finish(cars).catch((e) => failed("lost at the end of the pass", e)); },
  };
}

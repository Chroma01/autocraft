// The process's last reading of the control tables on a handle (the settings rows and the tracked repos), shared by every job
// and pass the process runs on that handle, so a step reads them again only once they changed (M05 control-a).
//
// Postgres only. A reading is current while the handle listens on the `settings` notification channel, no notification arrived
// and no write to the settings table on the handle began since it was read, and it is younger than SAFETY_MS. The channel is
// notified at the commit of every settings write except the bookkeeping keys, through the `settings` topic or, for the build
// switches, the `build-features` topic (src/db/live.ts NOTIFY_CHANNELS), and of every tracked-repo write; a bookkeeping key is
// served from a reading younger than BOOKKEEPING_MS only, the bound a running job's snapshot has always had. In a process that
// runs jobs, their pulse (src/data/jobs) also reads the topics' counters and confirms the readings (confirmHeld): they then last
// until a change, serve the kill switches too, and are read again at once after a change, outside every job. A reading made inside a transaction is not kept: it may hold that
// transaction's own uncommitted writes. SQLite has no notifications, and its statements cost no round trip: nothing is held there.
import type { Db, Subscription } from "../../db/index.ts";
import { isBookkeepingSetting } from "../../db/live.ts";
import { queryDb } from "../../db/query-db.ts";
import { outsideJob } from "../../runner/job-scope.ts";

/** A reading no notification invalidated is read again after this long anyway, in case one was lost. */
export const SAFETY_MS = 30_000;
/** How old a reading may be to serve a bookkeeping key, whose writes notify nobody. */
export const BOOKKEEPING_MS = 5000;
/** How long after a pulse confirmed the reading (confirmHeld) it may serve a kill switch: the most a running job's snapshot has ever lagged. */
export const CONFIRMED_MS = 5000;

/** What moves when the control tables change: the counters of the topics their triggers bump (change_seq), and the app row's `updated_at`. */
export type HeldMarks = { settings: number | null; build: number | null; prompts: number | null; app: string | null };

/** The marks as columns of one row, for a statement a process sends regularly anyway (the pulse of its jobs); confirmHeld takes the row. */
export function heldMarksQuery(db: Db) {
  const k = queryDb(db).k;
  const seq = (topic: string) => k.selectFrom("main.change_seq").select("seq").where("topic", "=", topic);
  return k.selectNoFrom([seq("settings").as("settings"), seq("build-features").as("build"), seq("prompts").as("prompts"), k.selectFrom("main.github_app").select("updated_at").where("id", "=", 1).as("app")]);
}

/** One reading: the settings rows by key, or the tracked repos' rows. */
export type Held<T> = { value: T; at: number };

type TrackedRow = { name: string; enabled: number | string; pipeline: number | string; fix_on: number | string; merge_on: number | string; switched_by: string | null; switched_at: string | null; added_by: string | null; added_at: string | null };

type Watch = {
  sub: Subscription | null;
  /** Bumped by every notification, every change of `listening()` and every settings write on the handle. */
  gen: number;
  settings: (Held<ReadonlyMap<string, string | null>> & { gen: number }) | null;
  tracked: (Held<readonly TrackedRow[]> & { gen: number }) | null;
  /** The marks as the last pulse read them (confirmHeld), and when its statement started; null before the first. */
  marks: HeldMarks | null;
  confirmedAt: number;
  /** Bumped when the mark of the prompt revisions moved. */
  promptsGen: number;
  /** The reads of the rows under way (readOnce), shared by everyone who needs one while nothing changed since it began. */
  reading: Partial<Record<Part, { mark: number; read: Promise<unknown> }>>;
  /** The refresh after a change is under way (refresh). */
  refreshing: boolean;
  /** The app's slug as last read, with the app row's mark it was read at. */
  slug: { mark: string | null; slug: string | null } | null;
};

/** A part of the control tables held as one reading. */
type Part = "settings" | "tracked";

const watches = new WeakMap<object, Watch>();

function watchOf(db: Db): Watch {
  let w = watches.get(db);
  if (w) return w;
  const made: Watch = { sub: null, gen: 0, settings: null, tracked: null, marks: null, confirmedAt: 0, promptsGen: 0, reading: {}, refreshing: false, slug: null };
  watches.set(db, made);
  if (db.dialect === "postgres") {
    // The listening connection is the process's, not the job's that happened to read first.
    made.sub = outsideJob(() => db.listen("settings", () => { made.gen++; refresh(db, made); }, { background: true, onListening: () => { made.gen++; } }));
  }
  return made;
}

/**
 * The mark a reading of the control tables takes before it starts, for holdSettings and holdTracked; null when a reading made now
 * may not be kept (SQLite, not listening, inside a transaction).
 */
export function readingMark(db: Db): number | null {
  if (db.transaction()) return null;
  const w = watchOf(db);
  return w.sub?.listening() ? w.gen : null;
}

/** Keeps a settings reading made from `mark` on; dropped when something changed while it was read. */
export function holdSettings(db: Db, mark: number | null, value: ReadonlyMap<string, string | null>): void {
  const w = watchOf(db);
  if (mark === null || mark !== w.gen) return;
  w.settings = { value: new Map(value), at: Date.now(), gen: mark };
}

/** Keeps a reading of every tracked repo's row made from `mark` on; dropped when something changed while it was read. */
export function holdTracked(db: Db, mark: number | null, value: readonly TrackedRow[]): void {
  const w = watchOf(db);
  if (mark === null || mark !== w.gen) return;
  w.tracked = { value: [...value], at: Date.now(), gen: mark };
}

/** Whether a pulse confirmed the readings lately (confirmHeld). */
const confirmed = (w: Watch): boolean => Date.now() - w.confirmedAt < CONFIRMED_MS;

/** `confirms`: a pulse's confirmation counts for what is asked, so the reading is as old as the later of its read and that pulse. */
const current = <T>(w: Watch, h: (Held<T> & { gen: number }) | null, maxMs: number, confirms: boolean): Held<T> | undefined =>
  h && h.gen === w.gen && w.sub?.listening() && Date.now() - (confirms ? Math.max(h.at, w.confirmedAt) : h.at) < maxMs ? h : undefined;

/**
 * One reading of `part` on `db`, shared by the callers that need one while nothing changed since it began: a change it may have
 * missed starts another. A transaction reads for itself.
 */
export async function readOnce<T>(db: Db, part: Part, read: () => Promise<T>): Promise<T> {
  const mark = readingMark(db);
  if (mark === null) return await read();
  const w = watchOf(db);
  const had = w.reading[part];
  if (had?.mark === mark) return await had.read as T;
  // No job's: a job that ends or is stopped must not fail the others' reading.
  const mine = { mark, read: outsideJob(read) };
  w.reading[part] = mine;
  try {
    return await mine.read;
  } finally {
    if (w.reading[part] === mine) delete w.reading[part];
  }
}

let rereads: (db: Db) => Promise<unknown> = async () => {};
/** Sets how the held readings are read again after a change (src/data/control/settings.ts). */
export const onHeldMoved = (read: (db: Db) => Promise<unknown>): void => { rereads = read; };

/**
 * Reads the readings again after a change, so that no job pays for it: only in a process whose pulse confirms them, which runs
 * jobs. A change during the read has it read once more.
 */
function refresh(db: Db, w: Watch): void {
  if (w.refreshing || !confirmed(w) || !w.settings) return;
  w.refreshing = true;
  void outsideJob(async () => {
    let gen: number;
    do {
      gen = w.gen;
      await rereads(db);
    } while (gen !== w.gen && w.sub?.listening());
  }).catch(() => { /* the next read that needs them goes to the tables */ }).finally(() => { w.refreshing = false; });
}

/**
 * The switches that stop work (the pipeline, the item core): a read that names one goes to the table unless a pulse confirmed the
 * reading within CONFIRMED_MS, so an Off is seen in time even when the listening connection died without a word. The checks before a
 * GitHub write read the tables whatever is held (switch.ts loadRepoGuards, trips.ts trainBreak).
 */
const KILL_SWITCHES = ["pipeline_enabled", "core_v2"];

/**
 * The held settings reading when it is current for `keys` (any non-bookkeeping key when none are named; `"all"`: every key, the
 * bookkeeping ones included); undefined inside a transaction, which reads the table, and for a kill switch no pulse confirmed.
 * Callers must not change the map.
 */
export function processSettings(db: Db, keys: readonly string[] | "all" = []): Held<ReadonlyMap<string, string | null>> | undefined {
  return db.transaction() ? undefined : heldFor(db, keys);
}

/** processSettings inside a transaction too, for a caller that knows the transaction wrote no setting. */
export function heldFor(db: Db, keys: readonly string[] | "all"): Held<ReadonlyMap<string, string | null>> | undefined {
  const w = watches.get(db);
  if (!w) { watchOf(db); return undefined; }
  if (keys !== "all" && keys.some((k) => KILL_SWITCHES.includes(k)) && !confirmed(w)) return undefined;
  const bookkeeping = keys === "all" || keys.some(isBookkeepingSetting);
  return current(w, w.settings, bookkeeping ? BOOKKEEPING_MS : SAFETY_MS, !bookkeeping);
}

/** The held tracked repos' rows when current; undefined inside a transaction. */
export function processTracked(db: Db): readonly TrackedRow[] | undefined {
  if (db.transaction()) return undefined;
  const w = watches.get(db);
  if (!w) { watchOf(db); return undefined; }
  return current(w, w.tracked, SAFETY_MS, true)?.value;
}

/**
 * Takes the marks a pulse read (heldMarksQuery) in a statement started at `startedAt` (Date.now): marks that moved since the pulse
 * before drop the readings, as a lost notification should have; marks that did not confirm that every reading held is current as of
 * `startedAt`. A change between the two pulses moves a mark, and a reading that began before the last pulse was judged then.
 */
export function confirmHeld(db: Db, marks: HeldMarks, startedAt: number): void {
  if (db.dialect !== "postgres") return;
  const w = watchOf(db);
  const next: HeldMarks = { settings: marks.settings === null ? null : Number(marks.settings), build: marks.build === null ? null : Number(marks.build), prompts: marks.prompts === null ? null : Number(marks.prompts), app: marks.app };
  const had = w.marks;
  const moved = !had || had.settings !== next.settings || had.build !== next.build;
  if (moved) w.gen++;
  if (!had || had.prompts !== next.prompts) w.promptsGen++;
  w.marks = next;
  w.confirmedAt = startedAt;
  if (moved) refresh(db, w);
}

/** The generation of the prompt revisions by the pulse's mark, for a reading of them made under it; undefined when no pulse read it within CONFIRMED_MS. */
export function confirmedPrompts(db: Db): number | undefined {
  const w = watches.get(db);
  return w?.marks && confirmed(w) ? w.promptsGen : undefined;
}

/** The app's slug from the last read made at the app row's present mark; undefined when it must be read. */
export function heldSlug(db: Db): { slug: string | null } | undefined {
  const mark = confirmedApp(db), had = watches.get(db)?.slug;
  return mark !== undefined && had && had.mark === mark ? had : undefined;
}

/** Keeps the app's slug read with the row's `updated_at` (`mark`; null: no row). */
export function holdSlug(db: Db, mark: string | null, slug: string | null): void {
  watchOf(db).slug = { mark, slug };
}

/** The app row's mark as the last pulse read it; undefined when no pulse read it within CONFIRMED_MS. */
export function confirmedApp(db: Db): string | null | undefined {
  const w = watches.get(db);
  return w?.marks && confirmed(w) ? w.marks.app : undefined;
}

/** The state of the held settings before a write of known values, for patchHeld; null when nothing current is held or a transaction is open. */
export function heldMark(db: Db): number | null {
  const w = watches.get(db);
  return w?.settings && !db.transaction() && w.settings.gen === w.gen ? w.gen : null;
}

/**
 * Keeps the held settings after a statement of this process wrote `rows` (null: deleted) and nothing else changed since `mark`
 * (heldMark): the write itself moved the generation as it began and as it ended (dropHeld).
 */
export function patchHeld(db: Db, mark: number | null, rows: readonly (readonly [string, string | null])[]): void {
  const w = watches.get(db);
  if (mark === null || !w?.settings || w.settings.gen !== mark || w.gen !== mark + 2) return;
  const value = new Map(w.settings.value);
  for (const [k, v] of rows) if (v === null) value.delete(k); else value.set(k, v);
  w.settings = { value, at: w.settings.at, gen: w.gen };
  if (w.tracked?.gen === mark) w.tracked = { ...w.tracked, gen: w.gen };
}

/** Drops the readings held on `db`: a write to the settings table or the tracked repos began on it. */
export function dropHeld(db: object): void {
  const w = watches.get(db);
  if (w) w.gen++;
}

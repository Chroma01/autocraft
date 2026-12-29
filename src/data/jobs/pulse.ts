// reads: control.change_seq, control.github_app
// The pulse of a process's jobs (M07 jobs): about every `pulseTimes.everyMs` while a job runs, one statement per database handle for
// all of them. It writes what each job has pending (progress, counts, item rows), renews the leases the process holds once they are
// due, and brings back each job's cancel flag, stop error and claim time, whether its lease was kept, and the marks of the control
// tables (src/data/control/held.ts), so a job costs no round trip for being long.
//
// It runs as no job's (outside every job scope, meter and transaction), so the database fence (src/db/fence.ts) does not check it:
// the statement itself writes a job's row, and its item rows, only while the row is running and still has the job's holder and claim
// number; a run no claim leased (a command-line run) needs only the running row. A row another transaction has locked is passed over
// and tried at the next pulse, so one busy row holds up no other job's lease or cancel.
import { AsyncLocalStorage } from "node:async_hooks";
import type { Db } from "../../db/index.ts";
import { hasConnectionLost, isDataError } from "../../db/errors.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { confirmHeld, heldMarksQuery, type HeldMarks } from "../control/held.ts";
import { addJobItems, isStored, maybeStored } from "./items.ts";
import { JOB_HOLD_MS, type JobHold, type Unrenewed } from "./leases.ts";
import type { JobFlags, JobPatch, NewJobItem } from "./types.ts";

/** `everyMs`: the time between pulses; `staleMs`: past this age of the last one that succeeded, a look at a job's flags waits for the next; `answerMs`: how long a pulse waits for its answer, so a connection gone silent leaves time to renew the leases on another; `waitMs`: how long a look waits through pulses that fail before it fails too: a database that stalls holds the jobs up and ends none. Tests set shorter ones. */
export const pulseTimes = { everyMs: 2000, staleMs: 5000, answerMs: 8000, waitMs: 150_000 };
/** Longest wait for a lock the statement's triggers take (the change counters'): a lease must be renewed well within JOB_HOLD_MS. */
const LOCK_WAIT_MS = 3000;

/** A running job as the pulse serves it: what it has pending, and its flags as the last pulse read them. */
export type PulseJob = {
  readonly id: number;
  /** The lease the job runs under; null for a run no claim leased. */
  readonly lease: { readonly holder: string; readonly epoch: number } | null;
  pending: Omit<JobPatch, "jobItems">;
  rows: NewJobItem[];
  flags: JobFlags | null;
  /** When the statement that read `flags` was sent (performance.now). */
  flagsAt: number;
  /** Its row is no longer this run's: nothing of it is written any more, and its flags stay as last read. */
  lost: boolean;
  /** Its patch failed as data: it goes in a statement of its own, so it holds up no other job's. */
  alone: boolean;
};

/** The leases a job host holds (src/runner/job-host.ts), which the pulse renews a third of JOB_HOLD_MS after their last renewal. */
export type LeaseSource = {
  readonly holder: string;
  /** The leases to keep now. */
  holds(): JobHold[];
  /** A lease the row is no longer held under (takenFrom reads what became of it). */
  unrenewed(hold: JobHold, row: Unrenewed): void;
  /** A pulse that had leases to renew failed; the next one tries again. */
  failed(e: unknown): void;
};

/** One job of a pulse's statement. */
type Entry = { id: number; lease: PulseJob["lease"]; /** The host in this process that keeps its lease. */ keeper: LeaseSource | null; renew: boolean; job: PulseJob | null; patch: PulseJob["pending"]; rows: NewJobItem[] };
/** A job's row as the statement found it, and whether it wrote the entry. */
type Answer = { wrote: boolean; state: string | null; held_by: string | null; hold_epoch: number | null; started_at: string | null; cancel_requested_at: string | null; error: string | null };

const writes = (e: Entry): boolean => e.renew || Object.keys(e.patch).length > 0 || e.rows.length > 0;
const leaseText = (id: number, lease: PulseJob["lease"]): string => (lease ? `${id}:${lease.epoch}:${lease.holder}` : `${id}`);

const ROW = ["state", "held_by", "hold_epoch", "started_at", "cancel_requested_at", "error"] as const;
type Row = { [K in (typeof ROW)[number]]: unknown };
const answer = (r: Row | undefined, wrote: boolean): Answer => ({
  wrote, state: (r?.state ?? null) as string | null, held_by: (r?.held_by ?? null) as string | null, hold_epoch: r?.hold_epoch == null ? null : Number(r.hold_epoch),
  started_at: (r?.started_at ?? null) as string | null, cancel_requested_at: (r?.cancel_requested_at ?? null) as string | null, error: (r?.error ?? null) as string | null,
});

/** Sends the entries' statement; the answers are in their order. */
async function send(db: Db, entries: readonly Entry[]): Promise<{ answers: Answer[]; marks: HeldMarks | null }> {
  const q = queryDb(db);
  // The builder is untyped here: its tables are the statement's own (values and CTEs).
  const k = q.k as any;
  const values = kx.valuesTable(db, entries.map((e, idx) => ({
    idx, id: e.id, holder: e.lease?.holder ?? null, epoch: e.lease?.epoch ?? null, renew: e.renew ? 1 : 0, writes: writes(e) ? 1 : 0,
    carries: e.rows.length ? 1 : 0, noted: e.patch.progress !== undefined ? 1 : 0, progress: e.patch.progress ?? null, items: e.patch.items ?? null, acted: e.patch.acted ?? null,
  })), { idx: "bigint", id: "bigint", holder: "text", epoch: "bigint", renew: "bigint", writes: "bigint", carries: "bigint", noted: "bigint", progress: "text", items: "bigint", acted: "bigint" }, "v");
  const cols = ["v.idx", "v.id", "v.holder", "v.epoch", "v.renew", "v.writes", "v.carries", "v.noted", "v.progress", "v.items", "v.acted"];
  const mine = (eb: kx.AnyEb) => eb.and([eb("j.state", "=", "running"), eb("v.writes", "=", 1), eb.or([eb("v.holder", "is", null), eb.and([eb("j.held_by", "=", eb.ref("v.holder")), eb("j.hold_epoch", "=", eb.ref("v.epoch"))])])]);
  const set = (eb: kx.AnyEb) => ({
    progress: eb.case().when("v.noted", "=", 1).then(eb.ref("v.progress")).else(eb.ref("j.progress")).end(),
    items: eb.fn.coalesce("v.items", "j.items"), acted: eb.fn.coalesce("v.acted", "j.acted"),
    held_until: eb.case().when("v.renew", "=", 1).then(kx.serverIso(db, JOB_HOLD_MS)).else(eb.ref("j.held_until")).end(),
  });
  if (db.dialect !== "postgres") {
    // In-process: the statements cost no round trip, and one transaction keeps a job's counts and items together.
    return await db.write(async () => {
      const done: { id: unknown; hold_epoch: unknown }[] = entries.some(writes)
        ? await q.all(k.updateTable("jobs as j").from(values).whereRef("j.id", "=", "v.id").where(mine).set(set).returning(["id", "hold_epoch"])) : [];
      const epochs = new Map(done.map((r) => [Number(r.id), Number(r.hold_epoch)]));
      const wrote = (e: Entry): boolean => writes(e) && epochs.has(e.id) && (!e.lease || epochs.get(e.id) === e.lease.epoch);
      await addJobItems(db, entries.filter(wrote).flatMap((e) => e.rows));
      const rows = new Map((await q.all(q.k.selectFrom("jobs").select(["id", ...ROW]).where(kx.inList(db, "id", entries.map((e) => e.id), "bigint")))).map((r) => [Number(r.id), r]));
      return { answers: entries.map((e) => answer(rows.get(e.id), wrote(e))), marks: null };
    });
  }
  const items = entries.flatMap((e, idx) => e.rows.map((r) => ({ idx, repo: r.repo, number: r.number, outcome: r.outcome, at: r.at }))).map((r, n) => ({ n, ...r }));
  const writing = entries.some(writes);
  let head = k.with("v", (c: any) => c.selectFrom(values).select(cols));
  if (writing) {
    head = head
      // The rows this pulse may write, locked: what another transaction holds is passed over. So is a job with item rows whose row
      // changed since this statement's snapshot: a pulse given up on may have just stored those items, which the snapshot does not show.
      .with("mine", (c: any) => c.selectFrom("jobs as j").innerJoin("v", "v.id", "j.id").where(mine)
        .where((eb: kx.AnyEb) => eb.or([eb("v.carries", "=", 0), eb("j.xmin", "=", eb.selectFrom("jobs as seen").select("seen.xmin").whereRef("seen.id", "=", "j.id"))])).select(["v.idx", "j.id"]).forNoKeyUpdate("j").skipLocked())
      .with("wrote", (c: any) => c.updateTable("jobs as j").from("mine as m").innerJoin("v", "v.idx", "m.idx").whereRef("j.id", "=", "m.id").set(set)
        .returning(["m.idx as widx", ...ROW.map((n) => `j.${n} as w_${n}`)]));
  }
  if (items.length) {
    const list = kx.valuesTable(db, items, { n: "bigint", idx: "bigint", repo: "text", number: "bigint", outcome: "text", at: "text" }, "i");
    // A statement given up on may run after the one that sent its rows again, so each writes only the rows not stored.
    head = head.with("added", (c: any) => c.insertInto("job_items").columns(["job_id", "repo", "number", "outcome", "at"])
      .expression((eb: any) => eb.selectFrom(list).innerJoin("wrote", "wrote.widx", "i.idx").innerJoin("v", "v.idx", "i.idx").select(["v.id", "i.repo", "i.number", "i.outcome", "i.at"]).where((w: any) => w.not(isStored(w, "v.id"))).orderBy("i.n")).returning("job_id"));
  }
  const stmt = head.selectFrom("v").leftJoin("jobs as j", "j.id", "v.id").$if(writing, (b: any) => b.leftJoin("wrote as w", "w.widx", "v.idx"))
    .innerJoin(heldMarksQuery(db).as("marks"), (j: any) => j.onTrue())
    .select([...ROW.map((n) => `j.${n}`), ...(writing ? ["w.widx", ...ROW.map((n) => `w.w_${n}`)] : [])]).selectAll("marks").orderBy("v.idx");
  type Sent = Row & HeldMarks & { widx?: unknown } & Record<string, unknown>;
  const [sent] = await q.batch([stmt], { rows: true, lockTimeoutMs: LOCK_WAIT_MS, answerMs: pulseTimes.answerMs });
  const rows = sent!.rows as Sent[];
  // A row it wrote is read as written, any other as the statement's snapshot had it.
  const answers = rows.map((r) => r.widx == null ? answer(r, false) : answer(Object.fromEntries(ROW.map((n) => [n, r[`w_${n}`]])) as Row, true));
  return { answers, marks: rows[0]! };
}

/** Work of the pulse runs as no job's: outside the scope, meter and transaction of the code that asked for it. */
const apart = AsyncLocalStorage.snapshot();

class Pulser {
  readonly #db: Db;
  readonly #jobs = new Set<PulseJob>();
  readonly #sources = new Set<LeaseSource>();
  /**
   * Each lease's last renewal, by leaseText (performance.now, before its statement was sent): `at` its claim, or the pulse that first
   * saw it where its holder does not say (within a pulse of it), until it is renewed; `sure` when it is no later than the row says,
   * which it never is once the lease was found gone.
   */
  #renewed = new Map<string, { at: number; sure: boolean }>();
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<void> | null = null;
  /** When the last pulse that succeeded was sent (performance.now). */
  #sentAt = -Infinity;
  /** The pulse asked for while one runs: it starts once that one has ended. */
  #queued: Promise<void> | null = null;
  /** The next pulse renews every lease, due or not. */
  #renewAll = false;
  #waiters: { job: PulseJob; since: number; resolve: () => void; reject: (e: unknown) => void }[] = [];

  constructor(db: Db) {
    this.#db = db;
  }

  add(job: PulseJob): void {
    this.#jobs.add(job);
    this.#tick();
    // The first job of an idle process: its pulse confirms the control tables' reading, without which each look at a kill switch is a read.
    if (performance.now() - this.#sentAt >= pulseTimes.staleMs) void this.pulse().catch(() => {});
  }

  /** Takes the job out and ends its waiting looks; resolves once a pulse under way, which may carry its patch, has ended. */
  async remove(job: PulseJob): Promise<void> {
    this.#jobs.delete(job);
    const left = this.#waiters.filter((w) => w.job === job);
    this.#waiters = this.#waiters.filter((w) => w.job !== job);
    for (const w of left) w.resolve();
    this.#tick();
    await this.#running?.catch(() => {});
  }

  addSource(s: LeaseSource): void {
    this.#sources.add(s);
    this.#tick();
  }

  removeSource(s: LeaseSource): void {
    this.#sources.delete(s);
    this.#tick();
  }

  /** Keeps the timer while there is a job or a lease holder. */
  #tick(): void {
    const on = this.#jobs.size > 0 || this.#sources.size > 0;
    if (on && !this.#timer) this.#timer = apart(() => setInterval(() => { if (!this.#running) void this.pulse().catch(() => {}); }, pulseTimes.everyMs).unref());
    else if (!on && this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
      for (const w of this.#waiters.splice(0)) w.resolve();
    }
  }

  /** A pulse that starts now, or once the one under way has ended; callers meanwhile share it. `renew`: with every lease, due or not. */
  pulse(o: { renew?: boolean } = {}): Promise<void> {
    if (o.renew) this.#renewAll = true;
    if (!this.#running) return this.#start();
    return this.#queued ??= this.#running.catch(() => {}).then(() => { this.#queued = null; return this.#start(); });
  }

  /** Resolves with the next pulse that succeeds, whoever starts it (the timer, at the latest), and rejects once those of `waitMs` failed; at once when `job` is no longer pulsed. */
  next(job: PulseJob): Promise<void> {
    if (!this.#timer || !this.#jobs.has(job)) return Promise.resolve();
    // The waiting job's process stays up until then.
    this.#timer.ref();
    return new Promise<void>((resolve, reject) => this.#waiters.push({ job, since: performance.now(), resolve, reject }));
  }

  #start(): Promise<void> {
    const waiters = this.#waiters.splice(0);
    this.#timer?.unref();
    const p = apart(() => this.#run());
    this.#running = p;
    void p.catch(() => {}).finally(() => { if (this.#running === p) this.#running = null; });
    void p.then(() => { for (const w of waiters) w.resolve(); }, (e: unknown) => {
      for (const w of waiters) {
        if (!this.#timer || !this.#jobs.has(w.job)) w.resolve();
        else if (performance.now() - w.since >= pulseTimes.waitMs) w.reject(e);
        else {
          this.#timer.ref();
          this.#waiters.push(w);
        }
      }
    });
    return p;
  }

  /** See leaseSafeUntil. */
  safeUntil(lease: JobHold & { holder: string }): number | null {
    const key = leaseText(lease.id, lease);
    const last = this.#renewed.get(key);
    if (last) return last.sure ? last.at + JOB_HOLD_MS : null;
    // Claimed since the last pulse.
    for (const s of this.#sources) if (s.holder === lease.holder) for (const h of s.holds()) if (h.id === lease.id && h.epoch === lease.epoch) return h.at === undefined ? null : h.at + JOB_HOLD_MS;
    return null;
  }

  /** The leases kept, with whether each is due for renewal; those no source holds any more are forgotten. */
  #holds(): Map<string, { hold: JobHold; source: LeaseSource; due: boolean }> {
    const now = performance.now(), renewAll = this.#renewAll;
    this.#renewAll = false;
    const seen = new Map<string, { at: number; sure: boolean }>();
    const out = new Map<string, { hold: JobHold; source: LeaseSource; due: boolean }>();
    for (const source of this.#sources) {
      for (const hold of source.holds()) {
        const key = leaseText(hold.id, { holder: source.holder, epoch: hold.epoch });
        const last = this.#renewed.get(key) ?? { at: hold.at ?? now, sure: hold.at !== undefined };
        seen.set(key, last);
        out.set(key, { hold, source, due: renewAll || now - last.at >= JOB_HOLD_MS / 3 });
      }
    }
    this.#renewed = seen;
    return out;
  }

  async #run(): Promise<void> {
    const holds = this.#holds();
    const entries = new Map<string, Entry>();
    for (const [key, { hold, source, due }] of holds) {
      if (due) entries.set(key, { id: hold.id, lease: { holder: source.holder, epoch: hold.epoch }, keeper: source, renew: true, job: null, patch: {}, rows: [] });
    }
    const failed = (e: unknown): void => { for (const s of new Set([...entries.values()].flatMap((x) => (x.renew && x.keeper ? [x.keeper] : [])))) s.failed(e); };
    const alone: PulseJob[] = [];
    for (const job of this.#jobs) {
      if (job.lost) continue;
      const key = leaseText(job.id, job.lease);
      const e = entries.get(key) ?? { id: job.id, lease: job.lease, keeper: holds.get(key)?.source ?? null, renew: false, job, patch: {}, rows: [] };
      e.job = job;
      if (job.alone) alone.push(job); else this.#take(e);
      entries.set(key, e);
    }
    if (!entries.size) return;
    const all = [...entries.values()];
    try {
      await this.#exchange(all);
    } catch (e) {
      const patched = all.filter((x) => Object.keys(x.patch).length > 0 || x.rows.length > 0);
      if (hasConnectionLost(e)) for (const x of patched) maybeStored(x.rows);
      for (const x of patched) this.#putBack(x);
      if (!patched.length || hasConnectionLost(e)) {
        failed(e);
        throw e;
      }
      // One job's patch may be what failed: the leases and the flags go without them, then each patch by itself.
      try {
        await this.#exchange(all);
      } catch (again) {
        failed(again);
        throw again;
      }
      alone.push(...patched.map((x) => x.job!));
    }
    for (const job of alone) {
      if (job.lost || !this.#jobs.has(job)) continue;
      const e: Entry = { id: job.id, lease: job.lease, keeper: null, renew: false, job, patch: {}, rows: [] };
      this.#take(e);
      try {
        await this.#exchange([e]);
        job.alone = false;
      } catch (err) {
        if (hasConnectionLost(err)) maybeStored(e.rows);
        this.#putBack(e);
        if (!job.alone) console.error(`job ${job.id}: its progress is not stored: ${(err as Error)?.message ?? String(err)}`);
        job.alone = true;
        // Anything but its own data would fail the next one too (a lock, the connection): the next pulse tries them again.
        if (!isDataError(err)) break;
      }
    }
  }

  /** Moves what the entry's job has pending into it: at most one batch of its item rows. */
  #take(e: Entry): void {
    e.patch = e.job!.pending;
    e.job!.pending = {};
    e.rows = e.job!.rows.splice(0, kx.BATCH_ROWS);
  }

  /** Puts back what was not written, under what the job noted since. */
  #putBack(e: Entry): void {
    if (!e.job) return;
    e.job.pending = { ...e.patch, ...e.job.pending };
    e.job.rows.unshift(...e.rows);
    e.patch = {};
    e.rows = [];
  }

  /** Sends one statement for `entries` and gives each its answer. */
  async #exchange(entries: Entry[]): Promise<void> {
    const wallAt = Date.now(), at = performance.now();
    const { answers, marks } = await send(this.#db, entries);
    this.#sentAt = at;
    if (marks) confirmHeld(this.#db, marks, wallAt);
    for (const [i, e] of entries.entries()) {
      const a = answers[i]!;
      const ours = a.wrote || (a.state === "running" && (!e.lease || (a.held_by === e.lease.holder && a.hold_epoch === e.lease.epoch)));
      if (e.job) {
        e.job.flags = { cancel_requested_at: a.cancel_requested_at, error: a.error, started_at: ours ? a.started_at : e.job.flags?.started_at ?? null };
        e.job.flagsAt = at;
        // A row of its own that was not written is locked by another transaction: its patch waits for the next pulse.
        if (!ours) e.job.lost = true;
        else if (!a.wrote) this.#putBack(e);
      }
      if (e.keeper && e.lease) {
        if (e.renew && a.wrote) this.#renewed.set(leaseText(e.id, e.lease), { at, sure: true });
        else if (!ours) this.#renewed.set(leaseText(e.id, e.lease), { at, sure: false });
        if (!ours) e.keeper.unrenewed({ id: e.id, epoch: e.lease.epoch }, { id: e.id, state: a.state, held_by: a.held_by, hold_epoch: a.hold_epoch, started_at: a.started_at });
      }
    }
  }
}

const pulsers = new WeakMap<Db, Pulser>();

/** The pulse of the jobs this process runs on `db`. */
export function jobPulser(db: Db): Pulser {
  let p = pulsers.get(db);
  if (!p) pulsers.set(db, p = new Pulser(db));
  return p;
}

/** Has the pulse renew `source`'s leases until the returned function is called. */
export function keepLeases(db: Db, source: LeaseSource): () => void {
  const p = jobPulser(db);
  p.addSource(source);
  return () => p.removeSource(source);
}

/** Renews every lease the process keeps on `db` now, with a pulse of its jobs. */
export const renewLeases = (db: Db): Promise<void> => jobPulser(db).pulse({ renew: true });

/**
 * Until when (performance.now) the lease this process keeps of a job cannot have run out: JOB_HOLD_MS from before its claim or last
 * renewal was sent, so never later than its `held_until` by the server's clock. Null when that is not known: a lease the process does
 * not keep (a pool worker's or an isolated job's, which their host renews), or one that was lost. It does not see a row that was
 * ended or requeued since the last pulse.
 */
export const leaseSafeUntil = (db: Db, lease: { id: number; holder: string; epoch: number }): number | null => jobPulser(db).safeUntil(lease);

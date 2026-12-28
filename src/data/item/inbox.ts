// The event inbox (src/item/events.ts): events stored with an emitter's write transaction, deleted once the reducer applied
// them. The item step applies what a crash or a failed reduce left.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import type { Event } from "../../item/contract.ts";
import * as kx from "../../db/kx.ts";
import { atomically, retryRows } from "../../db/rows.ts";
import { inboxKey } from "./inbox-key.ts";

/**
 * `createdAt`: when the row was stored, where the reader read it (claimDueInbox). `resumeAfter`: of a re-check applied in parts, the
 * last item an earlier part tried (src/item/reduce.ts RecheckRounds).
 */
export type InboxRow = { id: number; event: Event; tries: number; nextAt: string; createdAt?: string; resumeAfter?: string | null };

/**
 * Stores events, one row per event (its key, inboxKey): an event that has a row already, a failed one waiting for its retry or a
 * copy sent again, keeps that row, so its retries count on it. Such a row is due again at `nextAt`, also one that had failed for
 * good, so the drain applies the event when the emitter dies after its commit. Returns each event's row id, in the order of
 * `events`. Call inside the emitter's write transaction, or for events whose emitter has written already. Inside a pipelined write the
 * insert is deferred: the ids are filled once it was sent, which for an insert that travels with the COMMIT is after the commit (read them in afterCommit).
 */
export async function addInbox(db: Db, events: readonly Event[], at: string, nextAt: string): Promise<number[]> {
  if (!events.length) return [];
  const q = queryDb(db);
  const keys = events.map((e) => inboxKey(e));
  // One row per key in a statement: Postgres refuses an upsert that meets one row twice.
  const rows = [...new Map(events.map((e, i) => [keys[i]!, { event: JSON.stringify(e), event_key: keys[i]!, tries: 0, next_at: nextAt, created_at: at }])).values()];
  const insert = (part: typeof rows) => q.k.insertInto("main.item_event_inbox").values(part)
    // A row of the key keeps its tries and error and is due again; the update returns its id.
    .onConflict((oc) => oc.column("event_key").doUpdateSet((eb) => ({ next_at: eb.ref("excluded.next_at"), failed_at: null })))
    .returning(["id", "event_key"]);
  const ids: number[] = [];
  const byKey = new Map<string, number>();
  const fill = () => {
    ids.length = 0;
    for (const k of keys) {
      const id = byKey.get(k);
      if (id !== undefined) ids.push(id);
    }
  };
  if (q.defers()) {
    for (const part of kx.batches(rows)) {
      await q.defer(q.k.with("ins", () => insert(part)).selectFrom("ins").select(["ins.id", "ins.event_key"]), { onRows: (got) => {
        for (const r of got) byKey.set(String(r.event_key), Number(r.id));
        fill();
      } });
    }
    return ids;
  }
  const parts = kx.batches(rows);
  const all = async () => {
    // A write may run again (src/db/write-mode.ts): nothing of a try that rolled back is kept.
    byKey.clear();
    for (const part of parts) for (const r of await q.all(insert(part))) byKey.set(String(r.event_key), Number(r.id));
  };
  // Outside a write, one statement is a write of its own, which costs one round trip.
  if (parts.length === 1 && !db.inTransaction()) await retryRows(db, () => atomically(db, 1, all));
  else await db.write(all);
  fill();
  return ids;
}

/** How many times each row's event failed to apply, by row id; a row that is gone has no entry. */
export async function inboxTries(db: Db, ids: readonly number[]): Promise<Map<number, number>> {
  if (!ids.length) return new Map();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.item_event_inbox").select(["id", "tries"]).where(kx.inList(db, "id", [...ids], "bigint")));
  return new Map(rows.map((r) => [Number(r.id), Number(r.tries)]));
}

/** The merge events of `repo` stored and not tried yet, oldest first, each with when it is due. 1 statement. */
export async function mergeEventsKept(db: Db, repo: string): Promise<InboxRow[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.item_event_inbox").select(["id", "event", "tries", "next_at", "created_at"]).where("failed_at", "is", null).where("tries", "=", 0)
    .where("event_key", "like", `${repo.replace(/[%_\\]/g, "_")}#%|merge-event|%`).orderBy("id"));
  return rows.map((r) => ({ id: Number(r.id), event: JSON.parse(r.event) as Event, tries: Number(r.tries), nextAt: r.next_at, createdAt: r.created_at }))
    .filter((r) => "item" in r.event && r.event.item.repo === repo);
}

/** Claims rows as read (mergeEventsKept) until `until`: gives the ids of those no drain claimed since. 1 statement. */
export async function claimKept(db: Db, rows: readonly InboxRow[], until: string): Promise<number[]> {
  if (!rows.length) return [];
  const q = queryDb(db);
  const got = await retryRows(db, () => atomically(db, 1, () => q.all(q.k.updateTable("main.item_event_inbox").set({ next_at: until }).where("failed_at", "is", null)
    .where((eb) => eb.or([...Map.groupBy(rows, (r) => r.nextAt)].map(([due, rs]) => eb.and([eb("next_at", "=", due), kx.inList(db, "id", rs.map((r) => r.id), "bigint")])))).returning("id"))));
  return got.map((r) => Number(r.id));
}

/** The rows of events sent without their row ids, in the order of `events`; null for one that has none. */
export async function findInbox(db: Db, events: readonly Event[]): Promise<({ id: number; tries: number } | null)[]> {
  if (!events.length) return [];
  const q = queryDb(db);
  const keys = events.map((e) => inboxKey(e));
  const rows = await q.all(q.k.selectFrom("main.item_event_inbox").select(["id", "tries", "event_key"]).where(kx.inList(db, "event_key", [...new Set(keys)])));
  const byKey = new Map(rows.map((r) => [String(r.event_key), { id: Number(r.id), tries: Number(r.tries) }]));
  return keys.map((k) => byKey.get(k) ?? null);
}

/** Deletes the rows of events that were applied without their row ids (a resend), so they are not applied again or shown as failed. */
export async function removeInboxEvents(db: Db, events: readonly Event[]): Promise<void> {
  if (!events.length) return;
  const q = queryDb(db);
  // Looked up first: an event that has no row (the usual case) takes no write.
  const rows = await q.all(q.k.selectFrom("main.item_event_inbox").select("id").where(kx.inList(db, "event_key", events.map((e) => inboxKey(e)))));
  await removeInboxMany(db, rows.map((r) => Number(r.id)));
}

export async function removeInbox(db: Db, id: number): Promise<void> {
  const q = queryDb(db);
  // One row by id: a row write, so the reducer's applied events never wait for the writer lock.
  await retryRows(db, () => atomically(db, 1, () => q.run(q.k.deleteFrom("main.item_event_inbox").where("id", "=", id))));
}

/** removeInbox for the rows of a page the reducer applied together, in one statement, deferred in a pipelined write. */
export async function removeInboxMany(db: Db, ids: readonly number[]): Promise<void> {
  if (!ids.length) return;
  const q = queryDb(db);
  if (q.defers()) return await q.defer(q.k.deleteFrom("main.item_event_inbox").where(kx.inList(db, "id", [...ids], "bigint")));
  if (ids.length === 1) return await removeInbox(db, ids[0]!);
  // Rows by id: a row write, as removeInbox.
  await retryRows(db, () => atomically(db, 1, () => q.run(q.k.deleteFrom("main.item_event_inbox").where(kx.inList(db, "id", [...ids], "bigint")))));
}

/**
 * Failed applications, in one statement: each tried again at its `nextAt`, or failed for good when `nextAt` is null; `after`: where a
 * re-check applied in parts got to.
 */
export async function retryInbox(db: Db, rows: readonly { id: number; tries: number; nextAt: string | null; at: string; error: string; after?: string | null }[]): Promise<void> {
  if (!rows.length) return;
  const q = queryDb(db);
  const v = kx.valuesTable(db, rows.map((r) => ({ i: r.id, t: r.tries, e: r.error.slice(0, 500), nx: r.nextAt, f: r.nextAt === null ? r.at : null, a: r.after ?? null })), { i: "bigint", t: "bigint", e: "text", nx: "text", f: "text", a: "text" }, "v");
  await retryRows(db, () => atomically(db, 1, () => q.run(q.k.updateTable("main.item_event_inbox").from(v)
    .set((eb) => ({ tries: eb.fn.coalesce("v.t", "tries"), error: eb.ref("v.e"), next_at: eb.fn.coalesce("v.nx", "next_at"), failed_at: eb.fn.coalesce("v.f", "failed_at"), resume_after: eb.fn.coalesce("v.a", "resume_after") })).whereRef("id", "=", "v.i"))));
}

/**
 * Rows due by `now`, oldest first, each claimed until `leaseUntil` so two item steps apply a row once: one statement, whose
 * condition on `next_at` a second claimer finds false on a row the first one took.
 */
export async function claimDueInbox(db: Db, now: string, leaseUntil: string, limit: number): Promise<InboxRow[]> {
  const q = queryDb(db);
  const due = q.k.selectFrom("main.item_event_inbox").select("id").where("failed_at", "is", null).where("next_at", "<=", now).orderBy("id").limit(limit);
  const rows = await retryRows(db, () => atomically(db, 1, () => q.all(q.k.updateTable("main.item_event_inbox").set({ next_at: leaseUntil })
    .where("id", "in", due).where("failed_at", "is", null).where("next_at", "<=", now)
    .returning(["id", "event", "tries", "created_at", "resume_after"]))));
  return rows.map((r) => ({ id: Number(r.id), event: JSON.parse(r.event) as Event, tries: Number(r.tries), nextAt: leaseUntil, createdAt: r.created_at, resumeAfter: r.resume_after }))
    .sort((a, b) => a.id - b.id);
}

/** Whether an event of the item is stored and was not tried yet: the core is about to hear it. */
export async function hasStoredEvents(db: Db, item: { repo: string; number: number }): Promise<boolean> {
  const q = queryDb(db), prefix = `${item.repo}#${item.number}|`;
  return !!await q.get(q.k.selectFrom("main.item_event_inbox").select("id").where((eb) => eb(eb.fn<string>("substr", ["event_key", eb.lit(1), eb.lit(prefix.length)]), "=", prefix))
    .where("tries", "=", 0).where("failed_at", "is", null).limit(1));
}

/**
 * Whether an event of `kind` for the item waits in the inbox for the reducer: `waiting`, or only `failed` (the reducer gave up on it: it
 * is tried again by new code only), or null when none is stored. 1 statement.
 */
export async function inboxEventState(db: Db, item: { repo: string; number: number }, kind: string): Promise<"waiting" | "failed" | null> {
  const q = queryDb(db), prefix = `${item.repo}#${item.number}|${kind}|`;
  const rows = await q.all(q.k.selectFrom("main.item_event_inbox").select("failed_at").where((eb) => eb(eb.fn<string>("substr", ["event_key", eb.lit(1), eb.lit(prefix.length)]), "=", prefix)), { label: "inbox.eventState" });
  return !rows.length ? null : rows.some((r) => r.failed_at === null) ? "waiting" : "failed";
}

/** Re-checks applied in part: each row keeps where the next part goes on (`after`) and is due again at `nextAt`. */
export async function resumeInbox(db: Db, rows: readonly { id: number; after: string | null }[], nextAt: string): Promise<void> {
  if (!rows.length) return;
  const q = queryDb(db);
  const v = kx.valuesTable(db, rows.map((r) => ({ i: r.id, a: r.after })), { i: "bigint", a: "text" }, "v");
  await retryRows(db, () => atomically(db, 1, () => q.run(q.k.updateTable("main.item_event_inbox").from(v)
    .set((eb) => ({ resume_after: eb.ref("v.a"), next_at: nextAt })).whereRef("id", "=", "v.i"))));
}

/** Whether a row is due by `now`. */
export async function inboxDue(db: Db, now: string): Promise<boolean> {
  const q = queryDb(db);
  return !!(await q.get(q.k.selectFrom("main.item_event_inbox").select("id").where("failed_at", "is", null).where("next_at", "<=", now).limit(1)));
}

/**
 * The inbox rows of one repo that failed to apply (`repo` null: re-checks, and rows that do not read): their count, and the oldest
 * (by when it was stored) with its event and error.
 */
export type StuckInbox = { repo: string | null; count: number; oldest: { event: Event | null; error: string | null; tries: number; createdAt: string; failedAt: string | null } };

/** The rows whose event failed to apply, failed for good (its retries ran out) or waiting for a retry, by repo: the oldest first. */
export async function stuckInbox(db: Db): Promise<StuckInbox[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.item_event_inbox").select(["event", "error", "tries", "created_at", "failed_at"])
    .where((eb) => eb.or([eb("failed_at", "is not", null), eb("tries", ">", 0)])).orderBy("created_at").orderBy("id"));
  const repos = new Map<string | null, StuckInbox>();
  for (const r of rows) {
    let event: Event | null = null;
    try { event = JSON.parse(r.event) as Event; } catch { event = null; }
    const repo = event && "item" in event ? event.item.repo : null;
    const seen = repos.get(repo);
    if (seen) seen.count++;
    else repos.set(repo, { repo, count: 1, oldest: { event, error: r.error, tries: Number(r.tries), createdAt: r.created_at, failedAt: r.failed_at } });
  }
  return [...repos.values()];
}

/** Failed rows due again at `now` (new code may apply them). Returns how many. */
export async function releaseFailedInbox(db: Db, now: string): Promise<number> {
  const q = queryDb(db);
  const r = await db.write(() => q.run(q.k.updateTable("main.item_event_inbox").set({ failed_at: null, tries: 0, next_at: now }).where("failed_at", "is not", null)));
  return r.changes;
}

/** The items of `repo` with an event the reducer has yet to take, but the merge train's own events. 1 statement. */
export async function itemsWithPending(db: Db, repo: string): Promise<Set<number>> {
  const q = queryDb(db);
  const rows = await q.all((q.k as any).selectFrom("main.item_event_inbox").select(kx.jsonNum(db, "event", "$.item.number").as("number")).distinct().where("failed_at", "is", null)
    .where(kx.jsonText(db, "event", "$.item.repo"), "=", repo).where(kx.jsonText(db, "event", "$.kind"), "<>", "merge-event"), { label: "inbox.pendingItems" }) as { number: number | string }[];
  return new Set(rows.map((r) => Number(r.number)));
}

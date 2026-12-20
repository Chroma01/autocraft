// The outside findings fix tasks listed (outside_findings, outside_listings; src/task/outside.ts): written when a task's first try
// lists them, read by its later tries and continuations so they list the same ones under the same numbers, and settled with the
// outcome its run's end gave each, which the fix-up's check confirms or replaces. One row per finding of the item: the latest
// outcome wins. Each write is run as a row write (src/db/rows.ts).
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { atomically, retryRows } from "../../db/rows.ts";
import type { ItemKey } from "../../item/contract.ts";
import type { OutsideOutcome, OutsidePart } from "../../task/contract.ts";

/** The outside findings task `taskId` listed, by part number ([] when it listed none); null when it has not listed yet. 2 statements. */
export async function loadListedOutside(db: Db, taskId: number): Promise<OutsidePart[] | null> {
  const q = queryDb(db);
  const listing = await q.get(q.k.selectFrom("main.outside_listings").select("listed").where("task_id", "=", taskId));
  if (!listing) return null;
  if (!Number(listing.listed)) return [];
  const rows = await q.all(q.k.selectFrom("main.outside_findings").select(["finding_id", "kind", "n", "login", "url", "path", "line", "text", "last_at"]).where("task_id", "=", taskId).orderBy("n"));
  return rows.map((r) => ({
    id: r.finding_id, kind: r.kind === "review" ? "review" : "thread", n: Number(r.n), login: r.login, url: r.url, at: r.last_at, text: r.text,
    ...(r.path !== null && { file: r.path }), ...(r.path !== null && r.line !== null && { line: Number(r.line) }),
  }));
}

/** The highest part number any task gave an outside finding of `item`; 0 for none. 1 statement. */
export async function maxOutsideN(db: Db, item: ItemKey): Promise<number> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.outside_findings").select((eb) => eb.fn.max("n").as("n")).where("repo", "=", item.repo).where("number", "=", item.number));
  return Number(r?.n ?? 0);
}

/**
 * Records that task `taskId` listed `parts` (none at all is recorded too), in one transaction. A finding an earlier task listed
 * moves to this task under its new number; its latest outcome stays until this task settles it. 1 or 2 statements.
 */
export async function insertListedOutside(db: Db, taskId: number, item: ItemKey, parts: readonly OutsidePart[], at: string): Promise<void> {
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, parts.length ? 2 : 1, async () => {
    await q.run(q.k.insertInto("main.outside_listings").values({ task_id: taskId, listed: parts.length, read_at: at }).onConflict((oc) => oc.column("task_id").doNothing()));
    if (!parts.length) return;
    await q.run(q.k.insertInto("main.outside_findings").values(parts.map((p) => ({
      repo: item.repo, number: item.number, finding_id: p.id, task_id: taskId, kind: p.kind, n: p.n, login: p.login, url: p.url,
      path: p.file ?? null, line: p.line ?? null, text: p.text, last_at: p.at, read_at: at,
    }))).onConflict((oc) => oc.columns(["repo", "number", "finding_id"]).doUpdateSet(kx.excluded(["task_id", "kind", "n", "login", "url", "path", "line", "text", "last_at", "read_at"]))));
  }));
}

/** Records the outcome task `taskId`'s run gave each of its outside findings, at `head`. One statement per outcome. */
export async function settleOutside(db: Db, taskId: number, item: ItemKey, outcomes: readonly OutsideOutcome[], head: string | null, at: string): Promise<void> {
  const q = queryDb(db);
  for (const o of outcomes) {
    await retryRows(db, () => atomically(db, 1, async () => await q.run(q.k.updateTable("main.outside_findings")
      .set({ outcome: o.outcome, reason: o.reason ?? null, lens: o.lens ?? null, head, settled_at: at, checked_at: null })
      .where("repo", "=", item.repo).where("number", "=", item.number).where("finding_id", "=", o.id).where("task_id", "=", taskId))));
  }
}

/**
 * Records a fix-up check's reading of outside findings of `item`: each was read at `at`, and one it planned again (`planned`) has the
 * outcome `planned` in place of the fix-up's. One statement per finding.
 */
export async function checkOutside(db: Db, item: ItemKey, checks: readonly { id: string; planned: boolean }[], at: string): Promise<void> {
  const q = queryDb(db);
  for (const c of checks) {
    await retryRows(db, () => atomically(db, 1, async () => await q.run(q.k.updateTable("main.outside_findings")
      .set({ checked_at: at, ...(c.planned && { outcome: "planned" }) })
      .where("repo", "=", item.repo).where("number", "=", item.number).where("finding_id", "=", c.id))));
  }
}

/** A pull request's latest outside reading (outside_reads): `open` is null while the latest read at `head` failed. */
export type OutsideRead = { head: string; at: string | null; open: { id: string; at: string }[] | null; failures: number };

const openOf = (s: string | null): OutsideRead["open"] => {
  if (s === null) return null;
  try {
    const v = JSON.parse(s) as unknown;
    return Array.isArray(v) ? v.flatMap((x) => (x && typeof x.id === "string" && typeof x.at === "string" ? [{ id: x.id as string, at: x.at as string }] : [])) : null;
  } catch {
    return null;
  }
};

/** The latest outside reading of `item`; null when it was never read. 1 statement. */
export async function loadOutsideRead(db: Db, item: ItemKey): Promise<OutsideRead | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.outside_reads").select(["head", "read_at", "open", "failures"]).where("repo", "=", item.repo).where("number", "=", item.number));
  return r ? { head: r.head, at: r.read_at, open: openOf(r.open), failures: Number(r.failures) } : null;
}

/**
 * Stores a live reading of `item`'s open outside findings at `head`: `open` from a read that worked (the failures end), or null
 * for one that failed, counted with the failures in a row at that head. Returns the failures in a row at `head` now. 2 statements.
 */
export async function saveOutsideRead(db: Db, item: ItemKey, head: string, open: readonly { id: string; at: string }[] | null, at: string): Promise<number> {
  const q = queryDb(db);
  return await retryRows(db, () => atomically(db, 2, async () => {
    const was = await q.get(q.k.selectFrom("main.outside_reads").select(["head", "failures"]).where("repo", "=", item.repo).where("number", "=", item.number));
    const failures = open ? 0 : (was?.head === head ? Number(was.failures) : 0) + 1;
    const row = open ? { head, read_at: at, open: JSON.stringify(open.map((f) => ({ id: f.id, at: f.at }))), failures, failed_at: null } : { head, read_at: null, open: null, failures, failed_at: at };
    await q.run(q.k.insertInto("main.outside_reads").values({ repo: item.repo, number: item.number, ...row })
      .onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet(kx.excluded(["head", "read_at", "open", "failures", "failed_at"]))));
    return failures;
  }));
}

/**
 * What the merge reads of `item`'s outside findings besides its reading: the newest comment each finding had when a fix task last
 * listed it (outside_findings), and the fix tasks that listed any (outside_listings). 2 statements.
 */
export async function loadOutsideListed(db: Db, item: ItemKey, fixTasks: readonly number[]): Promise<{ listedAt: Map<string, string>; listing: Set<number> }> {
  const q = queryDb(db);
  const [rows, listings] = await Promise.all([
    q.all(q.k.selectFrom("main.outside_findings").select(["finding_id", "last_at"]).where("repo", "=", item.repo).where("number", "=", item.number)),
    fixTasks.length ? q.all(q.k.selectFrom("main.outside_listings").select("task_id").where(kx.inList(db, "task_id", fixTasks, "bigint")).where("listed", ">", 0)) : Promise.resolve([]),
  ]);
  return { listedAt: new Map(rows.map((r) => [r.finding_id, r.last_at])), listing: new Set(listings.map((r) => Number(r.task_id))) };
}

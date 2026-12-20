// The outside findings a fix task listed (outside_findings, src/task/outside.ts): written when its first try lists them, read by
// its later tries so they list the same ones under the same numbers, and settled with the outcome its run's end gave each. Each
// write is one statement, run as a row write (src/db/rows.ts).
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import { atomically, retryRows } from "../../db/rows.ts";
import type { ItemKey } from "../../item/contract.ts";
import type { OutsideOutcome, OutsidePart } from "../../task/contract.ts";

/** The outside findings task `taskId` listed, by part number; [] when it listed none. 1 statement. */
export async function loadListedOutside(db: Db, taskId: number): Promise<OutsidePart[]> {
  const q = queryDb(db);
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

/** Records the outside findings task `taskId` lists; a row it had stays as it was. 1 statement. */
export async function insertListedOutside(db: Db, taskId: number, item: ItemKey, parts: readonly OutsidePart[], at: string): Promise<void> {
  if (!parts.length) return;
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 1, async () => await q.run(q.k.insertInto("main.outside_findings").values(parts.map((p) => ({
    task_id: taskId, finding_id: p.id, kind: p.kind, repo: item.repo, number: item.number, n: p.n, login: p.login, url: p.url,
    path: p.file ?? null, line: p.line ?? null, text: p.text, last_at: p.at, read_at: at,
  }))).onConflict((oc) => oc.columns(["task_id", "finding_id"]).doNothing()))));
}

/** Records the outcome task `taskId`'s run gave each of its outside findings, at `head`. One statement per outcome. */
export async function settleOutside(db: Db, taskId: number, outcomes: readonly OutsideOutcome[], head: string | null, at: string): Promise<void> {
  const q = queryDb(db);
  for (const o of outcomes) {
    await retryRows(db, () => atomically(db, 1, async () => await q.run(q.k.updateTable("main.outside_findings")
      .set({ outcome: o.outcome, reason: o.reason ?? null, lens: o.lens ?? null, head, settled_at: at })
      .where("task_id", "=", taskId).where("finding_id", "=", o.id))));
  }
}

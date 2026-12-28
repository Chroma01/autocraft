// Which PRs broke a car.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";

/** How often each of these PRs went out as the culprit of a car, and when last (ms); a PR that never did is absent. 1 statement. */
export async function loadBlames(db: Db, repo: string, prs: readonly number[]): Promise<Map<number, { times: number; last: number }>> {
  if (!prs.length) return new Map();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("train_entries").select(["pr", "ended_at"]).where("repo", "=", repo).where("out_reason", "=", "culprit").where("pr", "in", [...new Set(prs)]), { label: "train.blames" });
  return new Map([...Map.groupBy(rows, (row) => Number(row.pr))].map(([pr, all]) => [pr, { times: all.length, last: Math.max(...all.map((row) => Number(row.ended_at ?? 0))) }]));
}

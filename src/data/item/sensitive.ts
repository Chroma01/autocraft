// The sensitive-content check's answers (sensitive_answers): what the automatic merge rule read of a PR at one head, so every
// process and a restarted one use what one of them read from GitHub. One row per PR, of the newest read.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { atomically, retryRows } from "../../db/rows.ts";
import type { ItemKey } from "../../item/contract.ts";

type Pairs = readonly (readonly [string, number])[];

/**
 * An answer of the check: the `reasons` (none: empty) of the PR's diff at `head` against its base branch `base`, read at `at` by the
 * rules `rules` (src/core/sensitive-read.ts sensitiveRules).
 */
export type SensitiveAnswer = { head: string; base: string; rules: string; reasons: string[]; at: string };

/** loadSensitiveAnswers' statement for the PRs `pairs`. */
export const sensitiveAnswersQuery = (db: Db, pairs: Pairs) =>
  queryDb(db).k.selectFrom("sensitive_answers as a").select(["a.repo", "a.number", "a.head", "a.base", "a.rules", "a.reasons", "a.at"]).where(kx.refIn(db, "a", pairs));

/** Adds sensitiveAnswersQuery's rows to `out`, by item id. */
export function sensitiveAnswersFrom(rows: readonly Record<string, any>[], out = new Map<string, SensitiveAnswer>()): Map<string, SensitiveAnswer> {
  for (const r of rows) out.set(`${r.repo}#${Number(r.number)}`, { head: r.head, base: r.base, rules: r.rules, reasons: JSON.parse(r.reasons) as string[], at: r.at });
  return out;
}

/** The stored answer of each of the PRs `keys` that has one, at whatever head, by item id. 1 statement per chunk. */
export async function loadSensitiveAnswers(db: Db, keys: readonly ItemKey[]): Promise<Map<string, SensitiveAnswer>> {
  const out = new Map<string, SensitiveAnswer>();
  const q = queryDb(db);
  const parts = await Promise.all(kx.chunks(keys).map((part) => q.all(sensitiveAnswersQuery(db, part.map((k) => [k.repo, k.number] as const)), { label: "item.sensitiveAnswers" })));
  for (const rows of parts) sensitiveAnswersFrom(rows, out);
  return out;
}

/**
 * Stores answers of distinct PRs, each in place of the PR's earlier one, but for an answer about the same head read before the stored
 * one. 1 statement per batch, deferred in a pipelined write.
 */
export async function saveSensitiveAnswers(db: Db, answers: readonly { item: ItemKey; answer: SensitiveAnswer }[]): Promise<void> {
  if (!answers.length) return;
  const q = queryDb(db);
  // In key order, so two processes that store the same PRs' answers wait for each other instead of ending in a deadlock.
  const rows = answers.map(({ item, answer: a }) => ({ repo: item.repo, number: item.number, head: a.head, base: a.base, rules: a.rules, reasons: JSON.stringify(a.reasons), at: a.at }))
    .sort((a, b) => (a.repo === b.repo ? a.number - b.number : a.repo < b.repo ? -1 : 1));
  const writes = kx.batches(rows).map((part) => q.k.insertInto("main.sensitive_answers").values(part)
    .onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet(kx.excluded(["head", "base", "rules", "reasons", "at"]))
      .where((eb) => eb.or([eb("sensitive_answers.head" as "head", "<>", eb.ref("excluded.head" as "head")), eb("sensitive_answers.at" as "at", "<=", eb.ref("excluded.at" as "at"))]))));
  if (q.defers()) for (const w of writes) await q.defer(w);
  else await retryRows(db, () => atomically(db, writes.length, async () => { for (const w of writes) await q.run(w); }));
}

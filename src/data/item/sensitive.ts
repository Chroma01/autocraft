// The automatic merge rule's sensitive-content check (sensitive_answers): what a read of a PR's head from GitHub answered, and the
// reads since that gave no answer, so every process and a restarted one go on from what one of them read. One row per PR.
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

/**
 * The reads of `head` against `base` that gave no answer since the last one that did: the first at `since`, the last that counts at
 * `at` with `error`, the next not before `retryAt`. `failures`: how many; one GitHub's rate limit refused is none, but starts `since`. `beside`:
 * the last failure was not of the diff, but of what the check reads beside it, or of the check itself. `asks`: it was the one that has a
 * person asked, and the head is not read again (src/item/facts.ts prefetchSensitive).
 */
export type SensitiveUnread = { head: string; base: string; failures: number; error: string; since: string; at: string; retryAt: string; beside?: true; asks?: true };

/**
 * What is stored of a PR's check. `barred`: the newest head whose answer had reasons, whatever head `answer` is of now, until an answer
 * for that head has none.
 */
export type SensitiveStored = { answer: SensitiveAnswer | null; unread: SensitiveUnread | null; barred?: string };

/** What a read of a PR's head gives to store: an answer, or the reads that gave none. */
export type SensitiveRow = { item: ItemKey } & ({ answer: SensitiveAnswer } | { unread: SensitiveUnread });

/** loadSensitive's statement for the PRs `pairs`. */
export const sensitiveQuery = (db: Db, pairs: Pairs) =>
  queryDb(db).k.selectFrom("sensitive_answers as a").select(["a.repo", "a.number", "a.head", "a.base", "a.rules", "a.reasons", "a.at", "a.unread", "a.barred"]).where(kx.refIn(db, "a", pairs));

const parsed = (text: unknown): unknown => {
  try { return typeof text === "string" ? JSON.parse(text) : null; } catch { return null; }
};

/** An answer whose reasons do not read as a list of texts is none: the head is read again. */
function answerOf(r: Record<string, any>): SensitiveAnswer | null {
  const reasons = parsed(r.reasons);
  return Array.isArray(reasons) && reasons.every((x) => typeof x === "string") && r.head && r.at ? { head: r.head, base: r.base ?? "", rules: r.rules ?? "", reasons, at: r.at } : null;
}

function unreadOf(r: Record<string, any>): SensitiveUnread | null {
  const u = parsed(r.unread) as Partial<SensitiveUnread> | null;
  return u && typeof u === "object" && typeof u.failures === "number" && [u.head, u.base, u.error, u.since, u.at, u.retryAt].every((x) => typeof x === "string") ? u as SensitiveUnread : null;
}

/** Adds sensitiveQuery's rows to `out`, by item id. */
export function sensitiveFrom(rows: readonly Record<string, any>[], out = new Map<string, SensitiveStored>()): Map<string, SensitiveStored> {
  for (const r of rows) out.set(`${r.repo}#${Number(r.number)}`, { answer: answerOf(r), unread: unreadOf(r), ...(r.barred ? { barred: r.barred as string } : {}) });
  return out;
}

/** What is stored of each of the PRs `keys`, at whatever head, by item id. 1 statement per chunk. */
export async function loadSensitive(db: Db, keys: readonly ItemKey[]): Promise<Map<string, SensitiveStored>> {
  const out = new Map<string, SensitiveStored>();
  const q = queryDb(db);
  const parts = await Promise.all(kx.chunks(keys).map((part) => q.all(sensitiveQuery(db, part.map((k) => [k.repo, k.number] as const)), { label: "item.sensitive" })));
  for (const rows of parts) sensitiveFrom(rows, out);
  return out;
}

/**
 * Stores what was read of distinct PRs. An answer replaces the PR's earlier one and ends its failed reads, but for an answer about the
 * same head read before the stored one, and one with no reasons about an older head while the stored one is of the PR's head in the
 * mirror (one with reasons goes in, as `barred` must have its head; the PR's head is read again). Failed reads leave the stored answer. 1 statement per batch, deferred in a pipelined write.
 */
export async function saveSensitive(db: Db, read: readonly SensitiveRow[]): Promise<void> {
  if (!read.length) return;
  const q = queryDb(db);
  // In key order, so two processes that store the same PRs wait for each other instead of ending in a deadlock.
  const rows = read.map((r) => {
    const a = "answer" in r ? r.answer : null;
    return { repo: r.item.repo, number: r.item.number, head: a?.head ?? null, base: a?.base ?? null, rules: a?.rules ?? null, reasons: a ? JSON.stringify(a.reasons) : null, at: a?.at ?? null,
      unread: "unread" in r ? JSON.stringify(r.unread) : null, barred: a?.reasons.length ? a.head : null };
  }).sort((a, b) => (a.repo === b.repo ? a.number - b.number : a.repo < b.repo ? -1 : 1));
  const writes = kx.batches(rows).map((part) => q.k.insertInto("main.sensitive_answers").values(part).onConflict((oc) => {
    const was = (c: string) => `sensitive_answers.${c}` as "head";
    return oc.columns(["repo", "number"]).doUpdateSet((eb) => ({
      ...Object.fromEntries((["head", "base", "rules", "reasons", "at"] as const).map((c) => [c, eb.fn.coalesce(eb.ref(`excluded.${c}`), eb.ref(was(c)))])),
      unread: eb.ref("excluded.unread"),
      barred: eb.case().when("excluded.barred", "is not", null).then(eb.ref("excluded.barred")).when(eb.ref(was("barred")), "=", eb.ref("excluded.head")).then(null).else(eb.ref(was("barred"))).end(),
    })).where((eb) => eb.or([
      eb("excluded.head", "is", null), eb(was("head"), "is", null), eb.and([eb("excluded.barred", "is not", null), eb(was("head"), "<>", eb.ref("excluded.head"))]),
      eb.and([eb(was("head"), "=", eb.ref("excluded.head")), eb(was("at"), "<=", eb.ref("excluded.at"))]),
      eb.and([eb(was("head"), "<>", eb.ref("excluded.head")), eb.not(eb.exists(kx.schemaEb(eb).selectFrom("main.items as i").select(eb.lit(1).as("one"))
        .whereRef("i.repo", "=", was("repo") as never).whereRef("i.number", "=", was("number") as never).whereRef("i.head_oid", "=", was("head") as never)))]),
    ]));
  }));
  if (q.defers()) for (const w of writes) await q.defer(w);
  else await retryRows(db, () => atomically(db, writes.length, async () => { for (const w of writes) await q.run(w); }));
}

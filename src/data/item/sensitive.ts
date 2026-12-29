// The automatic merge rule's sensitive-content check (sensitive_answers): what a read of a PR's head from GitHub answered, and the
// reads since that gave no answer, so every process and a restarted one go on from what one of them read. One row per PR.
import type { Expression } from "kysely";
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { atomically, retryRows } from "../../db/rows.ts";
import type { ItemKey } from "../../item/contract.ts";

/**
 * An answer of the check: the `reasons` (none: empty) of the PR's diff at `head` against its base branch `base`, read at `at` by the
 * rules `rules` (src/core/sensitive-read.ts sensitiveRules). `mergeBase`: the commit that diff is against, which moves without the head or
 * the branch's name when the branch gains commits the head holds; an answer counts only for its own (sensitive-read.ts answerIsOf).
 */
export type SensitiveAnswer = { head: string; base: string; mergeBase: string; rules: string; reasons: string[]; at: string };

/**
 * The reads of `head` against `base` that gave no answer since the last one that did: the first at `since`, the last that counts at
 * `at` with `error`, the next not before `retryAt`. `diffs`: how many failed as neither GitHub nor git gave the
 * diff; `others`: how many failed at anything else (GitHub, what the check reads beside the diff, the check itself); one GitHub's rate
 * limit refused is neither, but starts `since`. `beside`: the last failure is one of the others. `asks`: it has a person asked
 * (src/item/facts.ts prefetchSensitive).
 */
export type SensitiveUnread = { head: string; base: string; diffs: number; others: number; error: string; since: string; at: string; retryAt: string; beside?: true; asks?: true };

/**
 * What is stored of a PR's check. `barred`: the heads whose answer had reasons, newest last, whatever head `answer` is of now; a head
 * leaves the list when an answer for it has none, or past BARRED_MAX newer ones.
 */
export type SensitiveStored = { answer: SensitiveAnswer | null; unread: SensitiveUnread | null; barred: string[] };

/** The most barred heads kept of a PR. A merge car holds one version of a PR, at most this many pushes with reasons behind its head. */
const BARRED_MAX = 20;
/** A head in the list's text: a commit id and a space. */
const BARRED_CHARS = BARRED_MAX * 41;

/** What a read of a PR's head gives to store: an answer, or the reads that gave none. */
export type SensitiveRow = { item: ItemKey } & ({ answer: SensitiveAnswer } | { unread: SensitiveUnread });

const parsed = (text: unknown): unknown => {
  try { return typeof text === "string" ? JSON.parse(text) : null; } catch { return null; }
};

/** An answer whose reasons do not read as a list of texts, or stored before its merge base was, is none: the head is read again. */
function answerOf(r: Record<string, any>): SensitiveAnswer | null {
  const reasons = parsed(r.reasons);
  return Array.isArray(reasons) && reasons.every((x) => typeof x === "string") && r.head && r.at && r.merge_base ? { head: r.head, base: r.base ?? "", mergeBase: r.merge_base, rules: r.rules ?? "", reasons, at: r.at } : null;
}

function unreadOf(r: Record<string, any>): SensitiveUnread | null {
  const u = parsed(r.unread) as Partial<SensitiveUnread> | null;
  return u && typeof u === "object" && typeof u.diffs === "number" && typeof u.others === "number" && [u.head, u.base, u.error, u.since, u.at, u.retryAt].every((x) => typeof x === "string") ? u as SensitiveUnread : null;
}

/** What a row of sensitive_answers holds; one of NULLs (a join that found none) holds nothing. */
export const storedOf = (r: Record<string, any>): SensitiveStored => ({ answer: answerOf(r), unread: unreadOf(r), barred: String(r.barred ?? "").split(" ").filter(Boolean) });

/** What is stored of each of the PRs `keys`, at whatever head, by item id. 1 statement per chunk. The PR's mirror read has it too (PrMirror.sensitive). */
export async function loadSensitive(db: Db, keys: readonly ItemKey[]): Promise<Map<string, SensitiveStored>> {
  const out = new Map<string, SensitiveStored>();
  const q = queryDb(db);
  const parts = await Promise.all(kx.chunks(keys).map((part) => q.all(q.k.selectFrom("sensitive_answers as a").selectAll().where(kx.refIn(db, "a", part.map((k) => [k.repo, k.number] as const))), { label: "item.sensitive" })));
  for (const rows of parts) for (const r of rows) out.set(`${r.repo}#${Number(r.number)}`, storedOf(r));
  return out;
}

/**
 * The barred heads after an upsert of what `excluded` holds: without the answer's head, which goes in again at the end when the answer
 * has reasons, cut to the last BARRED_CHARS. Failed reads leave the list.
 */
function barredNow(any: unknown): Expression<string | null> {
  const eb = any as kx.AnyEb, was = "sensitive_answers.barred";
  const without = eb.fn("replace", [eb.fn.coalesce(was, eb.val("")), eb("excluded.head", "||", eb.val(" ")), eb.val("")]);
  const list = eb(without, "||", eb.fn.coalesce("excluded.barred", eb.val(""))), length = eb.fn<number>("length", [list]);
  const from = eb.case().when(length, ">", BARRED_CHARS).then(eb(length, "-", BARRED_CHARS - 1)).else(eb.lit(1)).end();
  return eb.case().when("excluded.head", "is", null).then(eb.ref(was)).else(eb.fn("substr", [list, from])).end() as unknown as Expression<string | null>;
}

/**
 * Stores what was read of distinct PRs. An answer replaces the PR's earlier one and ends its failed reads, but for an answer about the
 * same head read before the stored one, and one with no reasons about an older head while the stored one is of the PR's head in the
 * mirror (one with reasons goes in, as `barred` must have its head;
 * the PR's head is read again). Failed reads leave the stored answer. 1 statement per batch, deferred in a pipelined write.
 */
export async function saveSensitive(db: Db, read: readonly SensitiveRow[]): Promise<void> {
  if (!read.length) return;
  const q = queryDb(db);
  // In key order, so two processes that store the same PRs wait for each other instead of ending in a deadlock.
  const rows = read.map((r) => {
    const a = "answer" in r ? r.answer : null;
    return { repo: r.item.repo, number: r.item.number, head: a?.head ?? null, base: a?.base ?? null, merge_base: a?.mergeBase ?? null, rules: a?.rules ?? null, reasons: a ? JSON.stringify(a.reasons) : null, at: a?.at ?? null,
      unread: "unread" in r ? JSON.stringify(r.unread) : null, barred: a?.reasons.length ? `${a.head} ` : null };
  }).sort((a, b) => (a.repo === b.repo ? a.number - b.number : a.repo < b.repo ? -1 : 1));
  const writes = kx.batches(rows).map((part) => q.k.insertInto("main.sensitive_answers").values(part).onConflict((oc) => {
    const was = (c: string) => `sensitive_answers.${c}` as "head";
    return oc.columns(["repo", "number"]).doUpdateSet((eb) => ({
      ...Object.fromEntries((["head", "base", "merge_base", "rules", "reasons", "at"] as const).map((c) => [c, eb.fn.coalesce(eb.ref(`excluded.${c}`), eb.ref(was(c)))])),
      unread: eb.ref("excluded.unread"),
      barred: barredNow(eb),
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

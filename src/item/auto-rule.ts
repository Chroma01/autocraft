// The automatic merge rule's intake (design 2.4): an idle PR that nobody started and that meets the rule (a small or medium
// bug fix or infra change by a whitelisted contributor, labelled without an unsure referee or a needs-decision flag, no
// duplicate, the repo's Review and Merge switches and the global switch on, and a head that changes none of the content a person looks at first:
// README, brand files, CI and build configuration, third-party links, a size above M, src/core/sensitive.ts) gets `auto-eligible` while a
// Task Runner that opted in for the repo can review it. The classify step sends it after new verdicts; the sweep sends it again, which covers a runner opting in, a
// switch going on and a tier changing. The event is keyed by the head, so one head is taken up once. Every later head of a PR
// the rule approved is checked again before its merge (PrFacts.sensitive, next()).
import type { Db } from "../db/index.ts";
import { freshConfig, loadTrackedRepos, repoGates, SETTINGS } from "../data/control/index.ts";
import { itemsInStates, loadItemRows, loadSensitive, type SensitiveRow, type SensitiveStored } from "../data/item/index.ts";
import { loadOwnIntegration } from "../data/merge/index.ts";
import { loadItems } from "../data/mirror/index.ts";
import { classifyRun, loadDupeState, loadSettled, prDuplicates } from "../data/triage/index.ts";
import { tierKey, tiersOf } from "../whitelist.ts";
import { recordedMergeBase } from "../task/review/diff.ts";
import { autoEligible } from "../core/rules.ts";
import { answerHolds, answerIsOf, readLogged, sensitiveReader, sensitiveRules, type SensitiveRead } from "../core/sensitive-read.ts";
import { refereeClosed } from "../classify/settled.ts";
import { isCarryBranch, isRepairBranch, isTrainBranch, itemId, type AutoReviewMark, type ItemKey } from "./contract.ts";
import { emit } from "./events.ts";
import { keepSensitive, loadFactsMany } from "./facts.ts";

/**
 * An idle open PR nobody started, not a draft and not on a carry or repair branch, with its mirror row, whether the automatic review was
 * decided on it (ItemRow.autoReview) and when a sync last saw it marked ready (ItemRow.readyAt).
 */
export type IdlePr = { item: ItemKey; head: string; base: string; author: string; authorId: number | null; authorType: string | null; autoReview: AutoReviewMark | null; readyAt: string | null; createdAt: string | null };

/** The idle PRs of each repo, read once for the automatic rule and the automatic review of one pass (idleOf). */
export type IdleCache = Map<string, Promise<IdlePr[]>>;

/** idlePrs of the repo, read once per `cache`. */
export const idleOf = (db: Db, repo: string, cache?: IdleCache): Promise<IdlePr[]> => {
  if (!cache) return idlePrs(db, repo);
  const got = cache.get(repo) ?? idlePrs(db, repo);
  cache.set(repo, got);
  return got;
};

/**
 * The repo's open PRs that nobody started, that no person parked and that are idle: neither a draft nor one without a head or an
 * author, nor AutoCraft's own carrying PR (ItemEvent `carried`: it takes work only from the PR it carries, never from the rule).
 * `items`: only these of the repo's PRs.
 */
export async function idlePrs(db: Db, repo: string, items?: readonly ItemKey[]): Promise<IdlePr[]> {
  const idle = items ? items.filter((k) => k.repo === repo) : await itemsInStates(db, ["idle"], { repo });
  if (!idle.length) return [];
  const rows = await loadItemRows(db, idle);
  const keys = idle.filter((k) => {
    const r = rows.get(itemId(k));
    return r?.kind === "pr" && r.state === "idle" && r.goal === null && r.started === null && r.approved === null && r.parked === null;
  });
  if (!keys.length) return [];
  const prs = await loadItems(db, keys, "pr");
  const own = [...prs.values()].some((p) => isTrainBranch(p.head_ref)) ? await loadOwnIntegration(db, [repo]) : null;
  return keys.flatMap((k) => {
    const p = prs.get(itemId(k));
    if (p?.state !== "OPEN" || Number(p.is_draft ?? 0) === 1 || !p.head_oid || !p.author || isCarryBranch(p.head_ref) || isRepairBranch(p.head_ref) || own?.has(`${k.repo}#${k.number}`)) return [];
    return [{ item: k, head: p.head_oid, base: p.base_ref ?? "", author: p.author, authorId: p.author_id ?? null, authorType: p.author_type ?? null, autoReview: rows.get(itemId(k))?.autoReview ?? null, readyAt: rows.get(itemId(k))?.readyAt ?? null, createdAt: p.created_at ?? null }];
  });
}

/**
 * The PRs of `open` that meet the rule's own criteria now (classification, author tier, no duplicate). Not the size: the mirror's counts are
 * GitHub's, so the size S or M is judged on the diff the sensitive-content check reads (src/core/diff-size.ts sizeReasons).
 */
export async function meetRule(db: Db, repo: string, open: readonly IdlePr[], run: string | null): Promise<IdlePr[]> {
  if (!open.length) return [];
  const [settled, tiers, dupes] = await Promise.all([
    loadSettled(db, open.map((p) => p.item), run),
    tiersOf(db, open.map((p) => ({ login: p.author, id: p.authorId }))),
    loadDupeState(db, { repo }).then(prDuplicates),
  ]);
  return open.filter((p) => {
    const s = settled.get(itemId(p.item));
    return autoEligible({
      label: s?.label ?? null, tier: tiers.get(tierKey({ login: p.author, id: p.authorId })) ?? "not",
      labelUnsure: !!s && s.status === "settled" && !!s.referee && !s.referee.sure && refereeClosed(s.referee),
      needsDecisionFlag: !!s?.flags.includes("needs decision"), duplicates: dupes.get(itemId(p.item)),
    });
  });
}

/**
 * The idle PRs of `repos` (every tracked repo when absent) whose Merge switch lets the rule work (Review and Merge on: gatesOf)
 * that meet the rule's own criteria now. A PR the automatic review took up is not the rule's: its push release (src/item/reduce.ts)
 * leaves it to a person, so the rule does not review it again at a new head.
 */
export async function autoRuleCandidates(db: Db, o: { repos?: string[]; idle?: IdleCache } = {}): Promise<CheckedPr[]> {
  if (!(await freshConfig(db, [SETTINGS.pipelineEnabled.name])).pipelineEnabled) return [];
  const tracked = await loadTrackedRepos(db, o.repos);
  const repos = [...tracked.values()].filter((r) => repoGates(r).merge).map((r) => r.name).sort();
  const out: CheckedPr[] = [];
  const run = await classifyRun(db);
  for (const repo of repos) {
    const open = (await idleOf(db, repo, o.idle)).filter((p) => !p.autoReview?.taken);
    for (const p of await meetRule(db, repo, open, run)) out.push({ item: p.item, head: p.head, base: p.base });
  }
  return out;
}

export const readSensitive = sensitiveReader();

/** A PR the sensitive-content check is made of, at `head` against `base`. */
export type CheckedPr = Pick<IdlePr, "item" | "head" | "base">;

/**
 * The reasons of the PRs' heads: the stored answer where one holds that is of the merge base recorded with the head's diff
 * (answerIsOf), else read from GitHub now, which adds it to `fresh` for the caller to store (keepSensitive). A head that could not be read is absent.
 */
export async function sensitiveReasonsOf(prs: readonly CheckedPr[], stored: ReadonlyMap<string, SensitiveStored>, read: SensitiveRead, now: string, fresh: SensitiveRow[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (const { item, head, base } of prs) {
    const id = itemId(item), kept = stored.get(id)?.answer;
    if (kept && answerHolds(kept, now) && answerIsOf(kept, head, base, recordedMergeBase(item.repo, item.number, head, base))) { out.set(id, kept.reasons); continue; }
    const got = await readLogged(read, item.repo, item.number, head, base);
    if (!("reasons" in got)) continue;
    out.set(id, got.reasons);
    fresh.push({ item, answer: { head, base, mergeBase: got.mergeBase, rules: sensitiveRules(), reasons: got.reasons, at: now } });
  }
  return out;
}

/**
 * Sends `auto-eligible` for each candidate a ready opted-in Task Runner can review now and whose head has no sensitive-content
 * reason (the reducer takes up nothing else, and a sent key is not sent again). A head whose diff or files could not be read
 * waits for the next sweep. Nothing while the core is off. Returns how many were sent.
 */
export async function emitAutoEligible(db: Db, now: string, o: { repos?: string[]; sensitive?: SensitiveRead; idle?: IdleCache } = {}): Promise<number> {
  if (!(await freshConfig(db, [SETTINGS.coreV2.name])).coreV2) return 0;
  const candidates = await autoRuleCandidates(db, o);
  if (!candidates.length) return 0;
  const facts = await loadFactsMany(db, candidates.map((c) => c.item), now);
  const ready = candidates.filter((c) => facts.get(itemId(c.item))?.runner.review?.ready === true);
  const fresh: SensitiveRow[] = [];
  const reasons = await sensitiveReasonsOf(ready, await loadSensitive(db, ready.map((c) => c.item)), o.sensitive ?? readSensitive, now, fresh);
  await keepSensitive(db, fresh);
  const clean = ready.filter((c) => reasons.get(itemId(c.item))?.length === 0);
  const events = clean.map((c) => ({ item: c.item, at: now, key: `auto-eligible:${c.head}`, kind: "auto-eligible" as const }));
  if (events.length) await emit(db, ...events);
  return events.length;
}

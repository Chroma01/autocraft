// The automatic review (the repo's Review switch): AutoCraft reviews a PR nobody started once, when it becomes ready for review
// (opened as a non-draft PR, or a draft marked ready) while the repo's Review switch is on, if its author is a writer on the repo, a
// trusted user of it or a listed contributor (whitelisted, or allowed by an operator). The decision is the PR's `auto-review` event,
// keyed once per PR (AUTO_REVIEW_KEY): taken up, it is goal review started by the automatic rule's actor; skipped for its author, the
// event says so in the item's history. Later pushes get no automatic review (src/item/reduce.ts releases the PR at the first push
// after its review); a person's `review` reviews it again. A PR the automatic merge rule takes is the rule's, whose own review covers
// it. The sync that saw a PR become ready asks at once (emitAutoReviewSoon); the sweep and new classifications ask again, which
// covers a runner opting in, a classification settling and a permission read that failed.
import type { Db } from "../db/index.ts";
import { freshConfig, loadTrackedRepos, repoGates, setting, SETTINGS, switchedOn } from "../data/control/index.ts";
import { autoReviewMarks } from "../data/item/index.ts";
import { loadAuthorPermissions, saveAuthorPermissions } from "../data/mirror/index.ts";
import { loadQuiet } from "../data/security/index.ts";
import { loadTrustedUsers } from "../data/access/trusted.ts";
import { classifyRun, loadSettled } from "../data/triage/index.ts";
import { PIPELINE_LOGIN_KEY } from "../core/rules.ts";
import { authorWritesIn, ghPermission, type PermissionReader } from "../github/author-permission.ts";
import { ownLoginTest } from "../github/identity.ts";
import { isBotLogin } from "../github/bots.ts";
import type { SensitiveRead } from "../core/sensitive-read.ts";
import { tierKey, tiersOf } from "../whitelist.ts";
import { AUTO_REVIEW_KEY, itemId, type ItemEvent, type ItemKey } from "./contract.ts";
import { emit } from "./events.ts";
import { loadFactsMany } from "./facts.ts";
import { idlePrs, meetRule, readSensitive, type IdlePr } from "./auto-rule.ts";

/** What the automatic review decided for the PRs due now: those it takes up, and those it skips for their author. */
export type AutoReviewPlan = { take: { item: ItemKey; head: string }[]; skip: ItemKey[] };

type Options = { repos?: string[]; items?: readonly ItemKey[]; permission?: PermissionReader; sensitive?: SensitiveRead; now?: string };

/**
 * The automatic review's decision for each PR due one: an idle PR nobody started, never reviewed by AutoCraft and not decided before,
 * that became ready for review (its newest `opened` or marked-ready event) since the repo's Review switch went on, in a tracked repo
 * with Review on while the global switch is on. PRs of AutoCraft's own, of bots and quiet (security) PRs are neither taken nor
 * skipped. A PR waits (neither) while its author's write permission cannot be read, and, in a repo whose Merge switch is on, while its
 * classification is still to come or its head's sensitive-content check cannot be read: the automatic merge rule may take it, and its
 * own review covers it. `items` narrows the PRs to those.
 */
export async function autoReviewPlan(db: Db, o: Options = {}): Promise<AutoReviewPlan> {
  const plan: AutoReviewPlan = { take: [], skip: [] };
  if (!(await freshConfig(db, [SETTINGS.pipelineEnabled.name])).pipelineEnabled) return plan;
  const only = o.items ? new Set(o.items.map(itemId)) : null;
  const repos = o.repos ?? (o.items ? [...new Set(o.items.map((i) => i.repo))] : undefined);
  const tracked = await loadTrackedRepos(db, repos);
  const nowMs = Date.parse(o.now ?? new Date().toISOString());
  for (const t of [...tracked.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const gates = repoGates(t);
    const on = switchedOn(t);
    if (!gates.review || !on) continue;
    const idle = (await idlePrs(db, t.name)).filter((p) => !only || only.has(itemId(p.item)));
    if (!idle.length) continue;
    const marks = await autoReviewMarks(db, idle.map((p) => p.item));
    const due = idle.filter((p) => {
      const m = marks.get(itemId(p.item));
      return !!m?.readyAt && m.readyAt >= on.at && !m.decided && !m.reviewed;
    });
    if (!due.length) continue;
    const [own, quiet] = await Promise.all([ownLoginTest(db, t.name), loadQuiet(db, due.map((p) => itemId(p.item)))]);
    const people = due.filter((p) => !own(p.author) && !isBotLogin(p.author) && p.authorType !== "Bot" && !quiet.has(itemId(p.item)));
    const authors = await eligibleAuthors(db, t.name, people, nowMs, o.permission ?? ghPermission);
    const eligible = people.filter((p) => authors.get(itemId(p.item)) === true);
    plan.skip.push(...people.filter((p) => authors.get(itemId(p.item)) === false).map((p) => p.item));
    plan.take.push(...(gates.merge ? await notTheRules(db, t.name, eligible, o.sensitive ?? readSensitive) : eligible).map((p) => ({ item: p.item, head: p.head })));
  }
  return plan;
}

/**
 * Whether each PR's author may have it reviewed automatically (true), may not (false), or is not known yet (absent: their write
 * permission is neither cached nor readable now). A trusted user of the repo (by GitHub id) or a listed contributor (tier whitelisted
 * or allow) may; otherwise a writer (write, maintain or admin) may. A permission not cached is read from GitHub once and stored.
 */
async function eligibleAuthors(db: Db, repo: string, prs: readonly IdlePr[], nowMs: number, read: PermissionReader): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  if (!prs.length) return out;
  const [trusted, tiers] = await Promise.all([
    loadTrustedUsers(db, repo).then((us) => new Set(us.map((u) => u.githubId))),
    tiersOf(db, prs.map((p) => ({ login: p.author, id: p.authorId }))),
  ]);
  const rest: IdlePr[] = [];
  for (const p of prs) {
    const tier = tiers.get(tierKey({ login: p.author, id: p.authorId }));
    if ((p.authorId !== null && trusted.has(p.authorId)) || tier === "whitelisted" || tier === "allow") out.set(itemId(p.item), true);
    else rest.push(p);
  }
  if (!rest.length) return out;
  const me = await setting(db, PIPELINE_LOGIN_KEY);
  const writes = async () => authorWritesIn(me, await loadAuthorPermissions(db, { repos: [repo], logins: [...new Set(rest.map((p) => p.author))] }), nowMs);
  const row = (p: IdlePr) => ({ author: p.author, author_type: p.authorType, author_id: p.authorId });
  let w = await writes();
  const unread = [...new Map(rest.filter((p) => w(repo, row(p)) === "unknown").map((p) => [p.author.toLowerCase(), p])).values()];
  if (unread.length) {
    const at = new Date(nowMs).toISOString();
    await saveAuthorPermissions(db, await Promise.all(unread.map(async (p) => ({ login: p.author, repo, permission: await read(repo, p.author).catch(() => null), at, authorId: p.authorId }))));
    w = await writes();
  }
  for (const p of rest) {
    const v = w(repo, row(p));
    if (v !== "unknown") out.set(itemId(p.item), v === "yes");
  }
  return out;
}

/**
 * The PRs of a repo whose Merge switch is on that the automatic merge rule leaves to the automatic review: those it does not take, and
 * those whose head has content a person looks at first, which it never takes. One whose classification is still to come, or whose
 * head's check cannot be read, waits.
 */
async function notTheRules(db: Db, repo: string, prs: readonly IdlePr[], read: SensitiveRead): Promise<IdlePr[]> {
  if (!prs.length) return [];
  const run = await classifyRun(db);
  const settled = run ? await loadSettled(db, prs.map((p) => p.item), run) : new Map();
  const known = prs.filter((p) => {
    const s = settled.get(itemId(p.item));
    return !run || (!!s && s.status !== "waiting" && s.status !== "unclassified");
  });
  const rule = new Set((await meetRule(db, repo, known, run)).map((p) => itemId(p.item)));
  const out: IdlePr[] = [];
  for (const p of known) {
    if (!rule.has(itemId(p.item))) { out.push(p); continue; }
    const reasons = await read(p.item.repo, p.item.number, p.head);
    if (Array.isArray(reasons) && reasons.length > 0) out.push(p);
  }
  return out;
}

/**
 * Sends each PR's `auto-review` event as autoReviewPlan decides: a skip at once, and a take while a ready opted-in Task Runner can
 * review it now (the reducer takes up nothing else; the next ask sends it once one can). Nothing while the core is off. Returns how
 * many were sent.
 */
export async function emitAutoReview(db: Db, now: string, o: Options = {}): Promise<number> {
  if (!(await freshConfig(db, [SETTINGS.coreV2.name])).coreV2) return 0;
  const plan = await autoReviewPlan(db, { ...o, now });
  const facts = plan.take.length ? await loadFactsMany(db, plan.take.map((c) => c.item), now) : new Map();
  const ready = plan.take.filter((c) => facts.get(itemId(c.item))?.runner.review?.ready === true);
  const events: ItemEvent[] = [
    ...ready.map((c) => ({ item: c.item, at: now, key: AUTO_REVIEW_KEY, kind: "auto-review" as const })),
    ...plan.skip.map((item) => ({ item, at: now, key: AUTO_REVIEW_KEY, kind: "auto-review" as const, skipped: "author" as const })),
  ];
  if (events.length) await emit(db, ...events);
  return events.length;
}

/**
 * Asks emitAutoReview about the PRs a sync just saw become ready for review (an `opened` PR event or a marked-ready `draft-changed`),
 * once the sync's write has committed. A failure is left to the sweep, which asks again.
 */
export function emitAutoReviewSoon(db: Db, events: readonly ItemEvent[]): void {
  const items = [...new Map(events.filter((e) => (e.kind === "opened" && e.itemKind === "pr") || (e.kind === "draft-changed" && !e.draft)).map((e) => [itemId(e.item), e.item])).values()];
  if (!items.length) return;
  const ask = () => emitAutoReview(db, new Date().toISOString(), { items }).catch((e: unknown) => console.error(`automatic review: ${e instanceof Error ? e.message : String(e)}`));
  if (db.inTransaction("write")) db.afterCommit(() => void ask());
  else void ask();
}

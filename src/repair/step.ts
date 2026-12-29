// Repair batches: `batch and fix` merges stuck pull requests together on a branch of AutoCraft's own (repairBranch) and opens one pull
// request from it, which then goes through the ordinary pipeline approved for merge: conflict, CI fix, fix-up, pre-merge review and the
// merge train. It holds the default branch plus one merge commit per member, the member's head as second parent, so the authors' commits
// stay as they are and GitHub shows each member merged when it lands. The repairs are made there, where AutoCraft can push.
//
// The job (`repair`) forms batches from the pull requests that wait for one (ItemRow.repair) and moves the one due longest a step on:
// - building: the members that merge cleanly go in first; a conflicting one takes a stored resolution that fits, else its own conflict
//   task makes one onto the batch's tip (src/item/next.ts repairNext), with the gate it always has. One that cannot be resolved leaves
//   with the reason. Then the pull request is opened and the members' questions close.
// - open: it lands, or it ends. A member that left (its author's push, a hold, close or release) ends it, and the rest go on in a new
//   batch. A repair that failed twice drops the member the failure points at, else splits the set in halves; a batch of one gives its
//   pull request the question back.
// - ending: the plan is stored first, then carried out; every step of it is safe to repeat.
//
// It ends always: a batch that failed is followed only by smaller sets, one that a member left by a smaller set, and a set that failed
// is never built again at the same heads. Its branch is pushed where CI has the repository's secrets, so a batch takes only heads a
// person approved, and never a member whose own commits change a workflow or an action (CARRY_REFUSED_PATHS).
import type { Db } from "../db/index.ts";
import { isRateLimited } from "../github/unsent.ts";
import { InfraError, infraLayerOf } from "../effects/infra.ts";
import { Transient } from "../mirror.ts";
import type { Location } from "../core/failure-locations.ts";
import { loadLanding } from "../data/landing/index.ts";
import { loadFiles, loadItems, loadRepos } from "../data/mirror/index.ts";
import { loadQuiet } from "../data/security/index.ts";
import {
  addBatches, batchRowOf, failedSets, liveBatches, repairRows, saveBatch, setKey, type BatchMember, type BatchPatch, type BatchPlan, type NewBatch, type RepairBatch,
} from "../data/repair/index.ts";
import { CARRY_REFUSED_PATHS } from "../item/carry.ts";
import { otherName } from "../item/next.ts";
import { holdsMerge, itemId, repairBranch, repairMember, type Facts, type ItemEvent, type ItemKey, type ItemRow, type Part, type RepairMember } from "../item/contract.ts";
import type { RepairGithub } from "./github.ts";

/** The most pull requests one batch takes. */
export const REPAIR_MAX = 8;
/** How long pull requests wait for others sent with them before a batch is formed. */
export const REPAIR_SETTLE_MS = 20_000;
/** How soon a batch is looked at again: while it is built, and while its pull request is open. */
const BUILD_POLL_MS = 60_000, OPEN_POLL_MS = 2 * 60_000;
/** How long GitHub has to show a member merged after its batch landed, before the member goes on alone. */
const LANDED_WAIT_MS = 60 * 60_000;
/** How long a batch whose step keeps failing is tried before its members are given back. */
const GIVE_UP_MS = 6 * 60 * 60_000;
/** The same for a failure that is not GitHub's or git's passing trouble. */
const REFUSED_MS = 10 * 60_000;
/** How long a new batch waits for its members to take its events, before one that did not is out. */
const TELL_MS = 10 * 60_000;

export type RepairDeps = {
  github: RepairGithub;
  /** Stores item events in the open write, for the item job to apply once it committed: what a batch stores and what it tells go together. */
  send: (db: Db, at: string, events: readonly ItemEvent[]) => Promise<void>;
  /** The facts of several items, by ref, in one load (loadFactsMany). */
  facts: (db: Db, items: ItemKey[], now: string) => Promise<Map<string, Facts>>;
};

const short = (sha: string): string => sha.slice(0, 7);
const later = (now: string, ms: number): string => new Date(Date.parse(now) + ms).toISOString();
const oneLine = (s: string, max = 300): string => s.replace(/\s+/g, " ").trim().slice(0, max);
const list = (ns: readonly number[]): string => ns.map((n) => `#${n}`).join(", ");
const memberOf = (row: ItemRow | undefined): RepairMember | null => (row?.repair?.kind === "member" ? repairMember(row, row.repair.head) : null);

// ---- forming batches ------------------------------------------------------------------------------------------------------

/** What a pull request brings to the choice of its batch: the files it changes and the checks its question says fail. */
export type Candidate = BatchMember & { files: readonly string[]; checks: string | null };

/** `all` in sets of at most `max`: each starts with the lowest number left and takes those that share its files or its failing checks first. Pure. */
export function groupMembers(all: readonly Candidate[], max = REPAIR_MAX): Candidate[][] {
  const left = [...all].sort((a, b) => a.number - b.number), out: Candidate[][] = [];
  while (left.length) {
    const set = [left.shift()!];
    while (set.length < max && left.length) {
      const files = new Set(set.flatMap((m) => m.files)), checks = new Set(set.flatMap((m) => m.checks ?? []));
      const score = (c: Candidate): number => c.files.filter((f) => files.has(f)).length + (c.checks !== null && checks.has(c.checks) ? 1 : 0);
      let best = 0;
      for (let i = 1; i < left.length; i++) if (score(left[i]!) > score(left[best]!)) best = i;
      set.push(...left.splice(best, 1));
    }
    out.push(set);
  }
  return out;
}

/** Forms the batches of the pull requests that wait for one, per repo and approver, once no more came for REPAIR_SETTLE_MS. */
async function gather(db: Db, rows: readonly ItemRow[], live: readonly RepairBatch[], now: string, d: RepairDeps): Promise<number> {
  const taken = new Set(live.flatMap((b) => b.members.map((m) => `${b.repo}#${m.number}@${m.head}`)));
  const waiting = rows.flatMap((row) => {
    const m = memberOf(row);
    return m && m.batch === null && !taken.has(`${itemId(row.item)}@${m.head}`) ? [{ row, m }] : [];
  });
  const settled = later(now, -REPAIR_SETTLE_MS);
  const groups = [...Map.groupBy(waiting, (x) => `${x.row.item.repo} ${x.m.by.login}`).values()].filter((g) => g.every((x) => x.m.at <= settled));
  if (!groups.length) return 0;
  const files = await loadFiles(db, groups.flat().map((x) => ({ repo: x.row.item.repo, number: x.row.item.number })));
  const wanted: NewBatch[] = groups.flatMap((g) => {
    const of = new Map(g.map((x) => [x.row.item.number, x.m]));
    const sets = groupMembers(g.map(({ row, m }) => ({
      number: row.item.number, head: m.head, files: (files.get(itemId(row.item)) ?? []).map((f) => f.path), checks: m.asked?.cause.kind === "failed-twice" ? m.asked.cause.trigger ?? null : null,
    })));
    return sets.map((set): NewBatch => {
      const first = of.get(set[0]!.number)!, repo = g[0]!.row.item.repo;
      return { repo, parent: null, by: first.by, origin: `ask:${repo}#${set[0]!.number}@${first.head}:${first.at}`, members: set.map(({ number, head }) => ({ number, head })) };
    });
  });
  await db.write(await started(db, wanted, now, d, null), { pipeline: true });
  return wanted.length;
}

/** The write that stores the batches that did not fail before at the same heads and tells their members; the members of one that did are given back. */
async function started(db: Db, wanted: readonly NewBatch[], now: string, d: RepairDeps, from: number | null): Promise<() => Promise<void>> {
  const failed = wanted.length ? await failedSets(db, wanted) : new Map<string, number | null>();
  const back: ItemEvent[] = [], fresh: NewBatch[] = [];
  for (const b of wanted) {
    const pr = failed.get(setKey(b));
    if (pr === undefined) { fresh.push(b); continue; }
    const why = `${b.members.length === 1 ? "it" : "the same set"} failed ${pr === null ? "in a repair batch" : `in #${pr}`} at the same head${b.members.length === 1 ? "" : "s"} already`;
    for (const m of b.members) back.push(gaveBack(b.repo, m, from, why, now, `again:${b.origin}`));
  }
  return async () => {
    const added = await addBatches(db, fresh, now);
    await d.send(db, now, [...back, ...added.flatMap((b) => b.members.map((m) => held(b, m, null, now)))]);
  };
}

// ---- events ---------------------------------------------------------------------------------------------------------------

const held = (b: RepairBatch, m: BatchMember, pr: number | null, at: string, carried?: readonly number[]): ItemEvent =>
  ({ kind: "repair-held", item: { repo: b.repo, number: m.number }, at, key: `repair-held:${b.id}:${pr ?? 0}:${m.number}@${m.head}`, batch: b.id, from: b.parent, head: m.head, pr, ...(carried?.length ? { carried: [...carried] } : {}) });
const gaveBack = (repo: string, m: BatchMember, batch: number | null, why: string, at: string, key: string): ItemEvent =>
  ({ kind: "repair-ended", item: { repo, number: m.number }, at, key: `repair-ended:${key}:${m.number}@${m.head}`, batch, head: m.head, why });

// ---- one batch ------------------------------------------------------------------------------------------------------------

const OUT = "it was taken out";
type Seen = { m: BatchMember; row: ItemRow | undefined; mine: RepairMember | null; state: "in" | "merged" | "gone"; why: string };

/** Where each member stands: still the batch's, merged already, or gone (its row left the batch, or GitHub no longer has it open at its head). */
async function look(db: Db, b: RepairBatch, rows: readonly ItemRow[], prs: Awaited<ReturnType<typeof items>>): Promise<Seen[]> {
  const byRef = new Map(rows.map((r) => [itemId(r.item), r]));
  return b.members.map((m): Seen => {
    const ref = itemId({ repo: b.repo, number: m.number }), row = byRef.get(ref), pr = prs.get(ref);
    const mine = memberOf(row);
    if (pr?.state === "MERGED") return { m, row, mine, state: "merged", why: "" };
    const why = !pr || pr.state !== "OPEN" ? "it is closed" : pr.head_oid !== m.head ? `its branch moved to ${short(pr.head_oid ?? "")}` : Number(pr.is_draft ?? 0) === 1 ? "it is a draft"
      : mine?.batch !== b.id || mine.head !== m.head ? OUT : "";
    return { m, row, mine, state: why ? "gone" : "in", why };
  });
}
const items = (db: Db, b: RepairBatch) => loadItems(db, [...b.members.map((m) => ({ repo: b.repo, number: m.number })), ...(b.pr !== null ? [{ repo: b.repo, number: b.pr }] : [])], "full");

/** Moves one batch a step on. */
async function advance(db: Db, b: RepairBatch, rows: readonly ItemRow[], now: string, d: RepairDeps): Promise<string> {
  const save: Save = async (p, events = [], also) => {
    await db.write(async () => {
      await also?.();
      await saveBatch(db, b.id, p, now);
      await d.send(db, now, events);
    }, { pipeline: true });
    Object.assign(b, p);
  };
  // Carried out by the next job.
  const end = async (plan: BatchPlan, events: readonly ItemEvent[] = []): Promise<string> => {
    await save({ state: "ending", plan, why: plan.why, nextAt: now }, events);
    return `ends: ${plan.why}`;
  };
  if (b.state === "ending") return await finish(db, b, rows, now, d, save);
  const prs = await items(db, b);
  const seen = await look(db, b, rows, prs);
  // Members whose telling is not applied yet.
  const young = Date.parse(now) - Date.parse(b.createdAt) < TELL_MS;
  const untold = b.state === "building" && young ? seen.filter((s) => s.state === "gone" && s.why === OUT && s.mine?.head === s.m.head && s.mine.batch === b.parent) : [];
  if (untold.length) {
    await save({ nextAt: later(now, REPAIR_SETTLE_MS) });
    return "its members are being told";
  }
  return b.state === "open" ? await watch(db, b, seen, prs, rows, now, d, save, end) : await build(db, b, seen, prs, now, d, save, end);
}

/** Why a writer's standing changes-requested review keeps a member out, or null: a batch lands nothing a reviewer still holds. */
function reviewHolds(f: Facts | undefined): string | null {
  if (f?.kind !== "pr") return null;
  // Its reviews are read again: the batch waits for them, as a merge does.
  if (f.merge.reviewsUnread) throw new InfraError("github", `${itemId(f.item)}: its reviews could not be read`);
  const by = f.merge.changesRequested?.by;
  return by ? `${by.join(", ") || "a maintainer"} requested changes on it` : null;
}

/** Why a pull request that no longer targets the default branch stays out of a batch, or null: a batch merges only into the default branch. */
function offDefault(f: Facts | undefined): string | null {
  return f?.kind === "pr" && f.github.base && f.github.defaultBranch && f.github.base !== f.github.defaultBranch ? `it targets ${f.github.base}, not the default branch ${f.github.defaultBranch}` : null;
}

/**
 * Why a pull request that waits for another that has not landed stays out of a batch, or null: its merge would come first. Every link
 * counts that holds the ordinary merge back (holdNext, linkNext): `Depends on #9` lines, `after #9`, a sentence that says it needs
 * another tracked repo's pull request, and a pin its head has on one. One in another repo is named as the ordinary path names it
 * (otherName): a repo hidden from the member's viewers goes unnamed, in the plan's reason and in the member's question alike.
 */
export function waitsFor(f: Facts | undefined): string | null {
  if (f?.kind !== "pr") return null;
  const repo = f.item.repo, open = (f.links?.waitsOn ?? []).filter((l) => l.state === "open" || l.state === "closed");
  const names = [...new Set(open.map((l) => (l.item.repo === repo ? `#${l.item.number}` : otherName(f, l.item, "item"))))];
  return names.length ? `it waits for ${names.join(", ")}` : null;
}

/** Stores what changed of the batch, with the events that tell it and what `also` writes, in one write. */
type Save = (p: BatchPatch, events?: readonly ItemEvent[], also?: () => Promise<void>) => Promise<void>;
type End = (plan: BatchPlan, events?: readonly ItemEvent[]) => Promise<string>;

const keyOfIn = (repo: string) => (m: BatchMember): ItemKey => ({ repo, number: m.number });

/** A plan that ends the batch without a failure: `outs` go back, the others go on together in a new batch. */
const without = (b: RepairBatch, why: string, outs: BatchPlan["outs"], stay: readonly number[]): BatchPlan => ({ why, failed: false, outs, next: stay.length && b.members.length > stay.length ? [[...stay]] : [] });

/**
 * Builds the batch, one write to GitHub per job, so a job stays within its limit of database round trips and a retry repeats little.
 */
async function build(db: Db, b: RepairBatch, seen: Seen[], prs: Awaited<ReturnType<typeof items>>, now: string, d: RepairDeps, save: Save, end: End): Promise<string> {
  const gh = d.github, repo = b.repo;
  const gone = seen.filter((s) => s.state !== "in");
  const inTip = gone.filter((s) => b.merged.includes(s.m.number));
  if (inTip.length) {
    return await end(without(b, `${list(inTip.map((s) => s.m.number))} left it`, gone.map((s) => ({ number: s.m.number, why: s.why || "it is merged" })), seen.filter((s) => s.state === "in").map((s) => s.m.number)));
  }
  /**
   * Takes members out that the branch does not hold: the batch goes on without them. When none is left, the branch goes first: the
   * members it is deleted under are those still stored, so a retry after a failed delete finds them.
   */
  const drop = async (outs: { m: BatchMember; why: string }[]): Promise<void> => {
    if (!outs.length) return;
    const left = b.members.filter((m) => !outs.some((o) => o.m.number === m.number));
    if (!left.length) await dropBranch(db, b, b.members, d);
    await save({ members: left }, outs.map((o) => gaveBack(repo, o.m, b.id, o.why, now, String(b.id))));
  };
  // A job that stopped after it pushed a member's merge and before it stored it left the branch with that member's commits. It is put
  // right before the members are stored as gone, so a retry that finds them gone has nothing left to do here. While the batch holds merged
  // members, the branch is put back at its tip, so the next push's lease on the tip holds and the pull request opens with its members
  // only. While it holds none, the next member's push expects no branch: the branch is deleted (one that is not there counts as deleted).
  const stay = b.members.filter((m) => !gone.some((s) => s.m.number === m.number));
  if (gone.length && b.tip !== null && stay.length) {
    if (b.merged.length) await gh.push(db, { item: { repo, number: stay[0]!.number }, id: b.id, sha: b.tip, expect: "first", moveOnly: true });
    else await gh.dropBranch(db, repo, b.id, stay.map(keyOfIn(repo)));
  }
  await drop(gone.map((s) => ({ m: s.m, why: s.why || "it is merged" })));
  // Work a member's `batch and fix` cancelled may still be stopping; it can push no more, but its row says so only once it ended.
  if (b.tip === null && seen.some((s) => s.state === "in" && s.row?.state === "working")) {
    await save({ nextAt: later(now, BUILD_POLL_MS) });
    return "a member's cancelled work is still stopping";
  }
  const keyOf = (m: BatchMember): ItemKey => ({ repo, number: m.number });
  if (b.members.length && b.base === null) {
    const [quiet, facts, base] = await Promise.all([loadQuiet(db, b.members.map((m) => `${repo}#${m.number}`)), d.facts(db, b.members.map(keyOf), now), gh.mainHead(db, repo)]);
    await drop(b.members.flatMap((m) => {
      const why = quiet.has(`${repo}#${m.number}`) ? "it fixes a security finding whose advisory is not published" : reviewHolds(facts.get(`${repo}#${m.number}`)) ?? offDefault(facts.get(`${repo}#${m.number}`)) ?? waitsFor(facts.get(`${repo}#${m.number}`));
      return why === null ? [] : [{ m, why }];
    }));
    if (b.members.length) {
      await save({ base, nextAt: now });
      return `it is built onto ${short(base)}`;
    }
  }
  if (b.members.length && b.tip === null) {
    const base = b.base!, live = await gh.liveHeads(db, repo, b.members.map((m) => m.number));
    const outs: { m: BatchMember; why: string }[] = [];
    for (const m of b.members) {
      const at = live.get(m.number);
      const ci = at === m.head ? (await gh.authorChanges(db, repo, base, m)).filter((f) => CARRY_REFUSED_PATHS.test(f)) : [];
      if (at !== m.head) outs.push({ m, why: at === undefined ? "it is not open on GitHub any more, or a draft" : `its branch moved to ${short(at)}` });
      else if (ci.length) outs.push({ m, why: `its own commits change ${ci.slice(0, 3).join(", ")}, which AutoCraft's branch would run with the repository's secrets` });
    }
    await drop(outs);
    if (b.members.length) {
      let tip = base;
      const merged: number[] = [];
      for (const m of b.members) {
        const c = await gh.merge(db, repo, tip, m);
        if (c !== null) { tip = c; merged.push(m.number); }
      }
      // A try that stopped after its push stored nothing, and built other commits when the default branch moved since: they are replaced.
      if (merged.length) await gh.push(db, { item: keyOf(b.members[0]!), id: b.id, sha: tip, expect: "first" });
      await save({ tip, merged, nextAt: now });
      return `merged ${merged.length ? list(merged) : "none"} onto ${short(base)}`;
    }
  }
  const landing = b.members.some((m) => !b.merged.includes(m.number)) ? await loadLanding(db, b.members.map((m) => ({ ...keyOf(m), head: m.head }))) : new Map();
  for (const m of b.members.filter((x) => !b.merged.includes(x.number))) {
    const tip = b.tip!, r = landing.get(`${repo}#${m.number}`)?.resolution ?? null;
    let c = await gh.merge(db, repo, tip, m);
    if (c === null && r) c = await gh.mergeResolved(db, repo, { base: b.base!, tip, member: m, resolution: r });
    if (c !== null) {
      await gh.push(db, { item: keyOf(m), id: b.id, sha: c, expect: b.merged.length ? tip : null });
      await save({ tip: c, merged: [...b.merged, m.number], nextAt: now });
      return `merged #${m.number}`;
    }
    const asked = seen.find((s) => s.m.number === m.number)?.mine?.resolve;
    const why = asked?.base !== tip ? null : asked.failed ?? (r?.base === tip ? "the resolution of its conflict does not merge into the batch" : null);
    if (why !== null) {
      await drop([{ m, why: `its conflict with the batch could not be resolved: ${oneLine(why)}` }]);
      continue;
    }
    await save({ nextAt: later(now, BUILD_POLL_MS) }, asked?.base === tip ? [] : [{ kind: "repair-resolve", item: keyOf(m), at: now, key: `repair-resolve:${b.id}:${m.number}@${m.head}:${tip}`, batch: b.id, base: tip }]);
    return `the conflict of #${m.number} is resolved onto ${short(tip)}`;
  }
  if (!b.members.length) {
    // Every member left (the branch was deleted before the last one was stored: drop).
    await save({ state: "ended", why: "no pull request was left in it" });
    return "no pull request was left in it";
  }
  const item = keyOf(b.members[0]!);
  if (b.pr === null) {
    const base = (await loadRepos(db, { names: [repo] })).get(repo)?.default_branch ?? "main";
    // The branch holds what the batch stands at: nothing a try that stopped before it stored its push, or a member since gone, left on it.
    const { number } = await gh.open(db, { item, id: b.id, sha: b.tip!, base, ...pullText(b, prs) });
    await save({ pr: number, nextAt: now });
    return `opened #${number} with ${list(b.members.map((m) => m.number))}`;
  }
  const number = b.pr, pr: ItemKey = { repo, number };
  if (!(await gh.mirror(db, pr))) throw new InfraError("github", `${itemId(pr)} is not in the mirror yet`);
  // The batch's pull request takes the approval and its members' questions close.
  const mine = seen.filter((s) => b.members.some((m) => m.number === s.m.number)).flatMap((s) => (s.row ? [s.row] : []));
  // Due at once: a member that left while the pull request was opened is seen before anything can merge it.
  await save({ state: "open", nextAt: now }, [{
    kind: "repair-opened", item: pr, at: now, key: `repair-opened:${b.id}`, batch: b.id, head: b.tip!, members: b.members.map((m) => m.number), by: b.by,
    fullReview: mine.some((r) => r.fullReview), weight: Math.max(...mine.map((r) => r.weight)), parts: partsOf(mine),
  }, ...b.members.map((m) => held(b, m, number, now, mine.find((r) => r.item.number === m.number)?.parts.filter(holdsMerge).map((p) => p.n)))]);
  return `#${number} has the work of ${list(b.members.map((m) => m.number))}`;
}

/**
 * What the batch's pull request still owes of its members: their planned parts, their listed blockers that hold a merge (a fresh check's
 * or an unanswered regression), and the work people asked for that did not run on them,
 * which no push could make there. The member's own listed blockers stay as they are, marked as the batch's (Part.inBatch) so they are not filed as
 * follow-ups once the batch made them; the other parts only listed stay on the members and become follow-ups when they merge. Pure.
 */
export function partsOf(rows: readonly ItemRow[]): Part[] {
  const out: Part[] = [];
  for (const r of rows) {
    const from = `#${r.item.number}: `;
    for (const p of r.parts) {
      // A listed blocker that holds the member's merge (a fresh check of it, or a regression no person accepted) never reaches the member's
      // own checks in a batch: the batch's fix-up makes it, so it is planned there without the check.
      if (p.state !== "planned" && !holdsMerge(p)) continue;
      const { verify: _verify, inBatch: _in, ...rest } = p;
      out.push({ ...rest, state: "planned", n: out.length + 1, title: `${from}${p.title}` });
    }
    for (const w of r.droppedWork ?? []) out.push({ n: out.length + 1, title: `${from}${w.words}`, source: "person", blocking: false, state: "planned" });
  }
  return out;
}

/** The batch's title and description: its members, whose commits it keeps. */
function pullText(b: RepairBatch, prs: Awaited<ReturnType<typeof items>>): { title: string; body: string } {
  const lines = b.members.map((m) => {
    const p = prs.get(`${b.repo}#${m.number}`);
    // A title is an outside contributor's text: in a code span, GitHub reads no mention (`@name`) and no closing keyword (`Fixes #12`) in it.
    const title = oneLine((p?.title ?? "").replace(/`/g, ""), 150);
    return `- #${m.number}${title ? ` \`${title}\`` : ""}${p?.author ? ` (${p.author})` : ""}`;
  });
  return {
    title: oneLine(`Batch and fix ${list(b.members.map((m) => m.number))}`),
    body: [
      "Merges these pull requests together and fixes what kept them from merging:", "", ...lines, "",
      `${b.by.login} approved them for merge. Each one's commits are kept as they are, so they show merged once this lands. AutoCraft makes the fixes here; one that cannot be fixed leaves, and the others go on in a new pull request.`,
    ].join("\n"),
  };
}

/** Failed-twice kinds that a smaller batch may not have: the work that makes the batch mergeable. A failed review says nothing of the members. */
const REPAIRS: ReadonlySet<string> = new Set(["ci-fix", "conflict", "update", "fix"]);

/** What stops the batch's own pull request for good, or null: AutoCraft failed to repair it twice, or the repair needs a file only a person may change. */
export function stuckOn(f: Facts | null): { why: string; locations: Location[] } | null {
  const q = f?.kind === "pr" && f.question?.state === "open" ? f.question : null;
  if (!q || f?.kind !== "pr") return null;
  const c = q.cause;
  // Failures of AutoCraft's own are tried again by new code.
  const tries = c.kind === "failed-twice" && c.task !== "do" ? f.tries[c.task] : undefined;
  const failed = c.kind === "failed-twice" && REPAIRS.has(c.task) && !(tries?.own && tries.own >= tries.work);
  if (!failed && !(c.kind === "cannot" && (c.rule === "protected-file" || c.rule === "patch-unbuildable"))) return null;
  const locations = (f.ci.tests ?? []).flatMap((t): Location[] => {
    const m = /^(.+):(\d+)$/.exec(t.location ?? "");
    return m ? [{ file: m[1]!, line: Number(m[2]), what: "panic" }] : [];
  });
  return { why: oneLine(q.text), locations };
}

/** How a batch that could not be repaired goes on: without the members the failure points at, else in halves; one alone goes back. Pure. */
export function splitPlan(members: readonly BatchMember[], stuck: string, blamed: ReadonlyMap<number, string>, pr: number | null): BatchPlan {
  const numbers = members.map((m) => m.number), where = pr === null ? "a repair batch" : `#${pr}`;
  const named = numbers.filter((n) => blamed.has(n)), rest = numbers.filter((n) => !blamed.has(n));
  if (numbers.length === 1) return { why: `it could not be repaired: ${stuck}`, failed: true, outs: [{ number: numbers[0]!, why: `AutoCraft could not repair it in ${where}: ${stuck}` }], next: [] };
  if (named.length && rest.length) {
    return { why: `it could not be repaired, and the failure points at ${list(named)}: ${stuck}`, failed: true, outs: named.map((n) => ({ number: n, why: `${where} could not be repaired, and ${blamed.get(n)}: ${stuck}` })), next: [rest] };
  }
  const half = Math.ceil(numbers.length / 2);
  return { why: `it could not be repaired and the failure names no single pull request: ${stuck}`, failed: true, outs: [], next: [numbers.slice(0, half), numbers.slice(half)] };
}

async function watch(db: Db, b: RepairBatch, seen: Seen[], prs: Awaited<ReturnType<typeof items>>, rows: readonly ItemRow[], now: string, d: RepairDeps, save: Save, end: End): Promise<string> {
  const pr: ItemKey = { repo: b.repo, number: b.pr! }, item = prs.get(itemId(pr));
  const wait = async (why: string, ms = OPEN_POLL_MS): Promise<string> => { await save({ nextAt: later(now, ms) }); return why; };
  if (item?.state === "MERGED") {
    const open = seen.filter((s) => s.state === "in");
    if (!open.length) { await save({ state: "landed", why: null }); return `#${pr.number} landed`; }
    if (Date.parse(now) - Date.parse(item.merged_at ?? now) < LANDED_WAIT_MS) return await wait(`#${pr.number} landed; GitHub does not show ${list(open.map((s) => s.m.number))} merged yet`);
    return await end({ why: "it landed", failed: false, outs: open.map((s) => ({ number: s.m.number, why: `#${pr.number} landed, but GitHub does not show this pull request merged` })), next: [], landed: true });
  }
  if (item && item.state !== "OPEN") {
    // Every member that did not land is given back, a draft that kept its place too: the reducer ignores it for one that left already.
    return await end({ why: `#${pr.number} was closed`, failed: false, outs: seen.filter((s) => s.state !== "merged").map((s) => ({ number: s.m.number, why: `#${pr.number}, which held it, was closed` })), next: [] });
  }
  const row = rows.find((r) => itemId(r.item) === itemId(pr));
  // A merge that is being made now ends by itself: the next look sees it landed, or takes the member out then.
  if (row?.mergeStarted) return await wait("its merge is being made", BUILD_POLL_MS);
  // Released, or closed and reopened, between two looks: nothing approves it for merge, so it lands nothing and its members come back.
  // Reopening takes its place as a batch from the row (`reopened`), so the row is not found. Nor is it while the item job has not applied
  // `repair-opened` yet, however long that takes, or once the row is merged or closed before the mirror shows it: the batch waits then.
  const asBatch = row?.repair?.kind === "batch" ? row : null;
  const how = asBatch ? null : await batchRowOf(db, pr, b.id);
  if (how === "opening" || how === "ended") return await wait(how === "opening" ? `#${pr.number} is not told it holds the batch yet` : `#${pr.number} ended; GitHub does not show it yet`, BUILD_POLL_MS);
  // An opening the item job gave up on (`failed`) is no wait: nothing makes the pull request the batch's, so it ends and its members come back.
  if (!asBatch || (!asBatch.parked && (asBatch.goal !== "merge" || !asBatch.approved))) {
    const why = how === "failed" ? `#${pr.number} could not be made the batch's pull request` : `#${pr.number} is not approved for merge any more`;
    const out = how === "failed" ? `#${pr.number}, which was to hold it, could not be made the batch's pull request` : `#${pr.number}, which held it, is not approved for merge any more`;
    return await end({ why, failed: false, outs: seen.filter((s) => s.state !== "merged").map((s) => ({ number: s.m.number, why: out })), next: [] });
  }
  // A member that left stopped the batch's pull request (`repair-left`), whatever it is by now: one merged by hand left it too.
  const left = row?.repair?.kind === "batch" ? row.repair.left ?? [] : [];
  for (const s of seen) if (s.state === "merged" && left.includes(s.m.number)) Object.assign(s, { state: "gone", why: "it is merged" });
  const facts = await d.facts(db, [pr, ...seen.flatMap((s) => (s.state === "in" ? [{ repo: b.repo, number: s.m.number }] : []))], now);
  for (const s of seen) {
    const why = s.state === "in" ? reviewHolds(facts.get(`${b.repo}#${s.m.number}`)) ?? offDefault(facts.get(`${b.repo}#${s.m.number}`)) ?? waitsFor(facts.get(`${b.repo}#${s.m.number}`)) : null;
    if (why) Object.assign(s, { state: "gone", why });
  }
  const gone = seen.filter((s) => s.state === "gone");
  if (gone.length) {
    // The batch's pull request stops merging with the plan, not only once the next job has closed it (the same event as a member's own leaving).
    const stops = gone.map((s): ItemEvent => ({ kind: "repair-left", item: pr, at: now, key: `repair-left:${b.repo}#${s.m.number}:${b.id}`, member: s.m.number }));
    return await end(without(b, gone.map((s) => `#${s.m.number} left: ${s.why}`).join("; "), gone.map((s) => ({ number: s.m.number, why: s.why })), seen.filter((s) => s.state === "in").map((s) => s.m.number)), stops);
  }
  const stuck = row?.state === "asking" ? stuckOn(facts.get(itemId(pr)) ?? null) : null;
  // A member that leaves before it knows of the pull request does not stop its merge at once (`repair-left`): the next look comes sooner.
  if (!stuck) return await wait(`#${pr.number} is worked on`, seen.some((s) => s.state === "in" && s.mine?.pr !== b.pr) ? BUILD_POLL_MS : OPEN_POLL_MS);
  // A failure that names no line, or whose commits git cannot read, splits the set.
  // The lines are those of the head the checks ran on: later pushes to the pull request (a CI fix, a conflict) may have moved them from `b.tip`.
  const pf = facts.get(itemId(pr)), at = pf?.kind === "pr" ? pf.github.head : item?.head_oid ?? b.tip!;
  const blamed = b.members.length > 1 && stuck.locations.length ? await d.github.blame(db, b.repo, { base: b.base!, tip: at, members: b.members, locations: stuck.locations }).catch((e) => {
    if (e instanceof InfraError) throw e;
    return new Map<number, string>();
  }) : new Map<number, string>();
  return await end(splitPlan(b.members, stuck.why, blamed, b.pr));
}

/** Whether the batch's pull request has the row that deletes the batch's branch once it is merged or closed (`repair-opened`). */
const opened = (b: RepairBatch, rows: readonly ItemRow[]): boolean =>
  b.pr !== null && rows.some((r) => r.item.repo === b.repo && r.item.number === b.pr && r.repair?.kind === "batch" && r.repair.id === b.id);

/**
 * Deletes the branch the batch pushed, if it did: it is pushed once the batch has a base. One the repository refuses to delete stays,
 * as before; what GitHub or git cannot do for the moment is tried again.
 */
async function dropBranch(db: Db, b: RepairBatch, members: readonly BatchMember[], d: RepairDeps): Promise<void> {
  if (b.base === null || !members.length) return;
  try {
    await d.github.dropBranch(db, b.repo, b.id, members.map((m) => ({ repo: b.repo, number: m.number })));
  } catch (e) {
    if (infraLayerOf(e) !== null) throw e;
  }
}

/** Carries out the stored plan: the pull request closes, the sets that go on are stored and told, the others are given back. */
async function finish(db: Db, b: RepairBatch, rows: readonly ItemRow[], now: string, d: RepairDeps, save: Save): Promise<string> {
  const plan = b.plan!;
  const of = (n: number): BatchMember => b.members.find((m) => m.number === n)!;
  // One opened by a try that stopped before it stored its number is closed too.
  const pr = b.pr ?? (await d.github.openOn(db, { repo: b.repo, number: b.members[0]!.number }, repairBranch(b.id)))[0]?.pr.number ?? null;
  if (pr !== null) {
    const goOn = plan.next.flat();
    await d.github.closeOwn(db, { repo: b.repo, number: pr }, `This batch ends: ${plan.why}.${goOn.length ? ` ${list(goOn)} ${goOn.length === 1 ? "goes" : "go"} on in ${plan.next.length === 1 ? "a new pull request" : `${plan.next.length} new pull requests`}.` : ""}`);
  }
  // The branch of a batch whose pull request never got its row (`repair-opened`) has none to delete it when that closes.
  if (!opened(b, rows)) await dropBranch(db, b, b.members, d);
  const next = await started(db, plan.next.map((set, i) => ({ repo: b.repo, parent: b.id, by: b.by, origin: `next:${b.id}:${i}`, members: set.map(of) })), now, d, b.id);
  // The members the plan names neither way are those GitHub shows merged. Unless the batch landed, they were merged by hand, and the
  // batch made none of the blockers it took over from them: told, they file them (src/item/reduce.ts, Part.inBatch). The reducer
  // ignores the event for one that left the batch already.
  const named = new Set([...plan.outs.map((o) => o.number), ...plan.next.flat()]);
  const byHand = plan.landed ? [] : b.members.filter((m) => !named.has(m.number)).map((m) => gaveBack(b.repo, m, b.id, `the batch ended without landing: ${plan.why}`, now, String(b.id)));
  await save({ state: "ended" }, [...plan.outs.map((o) => gaveBack(b.repo, of(o.number), b.id, o.why, now, String(b.id))), ...byHand], next);
  return `ended: ${plan.why}`;
}

/**
 * One pass: forms the batches due, or moves the one due longest a step on. A failed step is tried again after a minute, longer each
 * time; one that keeps failing (GIVE_UP_MS, REFUSED_MS) gives every member back, so none waits for ever.
 */
export async function repairPass(db: Db, now: string, d: RepairDeps): Promise<{ did: number; note: string }> {
  const [rows, live] = await Promise.all([repairRows(db), liveBatches(db)]);
  const formed = await gather(db, rows, live, now, d);
  // The next job moves a batch: each stays within its limit of database round trips.
  if (formed) return { did: formed, note: `${formed} repair batches formed` };
  const b = live.find((x) => x.nextAt <= now);
  if (!b) return { did: 0, note: "nothing due" };
  let said: string;
  try {
    said = await advance(db, b, rows, now, d);
  } catch (e) {
    const why = oneLine(e instanceof Error ? e.message : String(e)), age = Date.parse(now) - Date.parse(b.createdAt);
    const soft = infraLayerOf(e) !== null || e instanceof Transient || isRateLimited(e);
    const over = Date.parse(now) - Date.parse(b.updatedAt) > (soft ? GIVE_UP_MS : REFUSED_MS);
    if (b.state === "ending" && over) {
      // The plan could not be carried out (its pull request is not closed, say): every member is given back with that, and the pull
      // request, if it is still open, is stopped from merging (`repair-left`), as it is when a member leaves. The event says the stop is
      // final (`abandoned`): nothing closes it any more, so its status asks a maintainer to, and does not say AutoCraft does. It has a key of
      // its own, for a member's earlier `repair-left` was applied without the reason.
      const stop = (m: BatchMember): ItemEvent[] => (b.pr === null ? [] : [{ kind: "repair-left", item: { repo: b.repo, number: b.pr }, at: now, key: `repair-left:${b.repo}#${m.number}:${b.id}:abandoned`, member: m.number, abandoned: why }]);
      const events = b.members.flatMap((m) => [...stop(m), gaveBack(b.repo, m, b.id, `the batch could not be ended: ${why}`, now, String(b.id))]);
      await db.write(async () => {
        await saveBatch(db, b.id, { state: "ended", why: `AutoCraft could not end it: ${why}` }, now);
        await d.send(db, now, events);
      }, { pipeline: true });
    } else if (b.state !== "ending" && over) {
      const plan: BatchPlan = { why: `AutoCraft could not build it: ${why}`, failed: false, outs: b.members.map((m) => ({ number: m.number, why: `the batch could not be built: ${why}` })), next: [] };
      await db.write(() => saveBatch(db, b.id, { state: "ending", plan, why: plan.why, nextAt: now }, now));
    } else await saveBatchDue(db, b, later(now, Math.min(30 * 60_000, Math.max(BUILD_POLL_MS, age / 10))));
    said = `not moved: ${why}`;
  }
  return { did: 1, note: `repair batch ${b.id}: ${said}` };
}

/** Moves only when the batch is due, so its `updatedAt` stays the time it last got on. */
const saveBatchDue = (db: Db, b: RepairBatch, at: string): Promise<void> => db.write(() => saveBatch(db, b.id, { nextAt: at }, b.updatedAt));

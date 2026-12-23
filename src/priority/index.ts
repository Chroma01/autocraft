// autocraft-server prioritize [--limit N]: priority level (P0-P4) of open items and their reach (src/priority/score.ts).
//
// Jev classifies the impact of each item whose text has no priority row at its
// current hash; Haiku decides where Jev is under 90 % sure, and for every item
// while Jev is unavailable (src/agents/jev.ts). The reach is
// recomputed from the mirror's reach signals on every pass, without a model.
import { takersFirst } from "../agents/call.ts";
import { haikuGroup, jevAnswerWrites, keptWaitsForHaiku, runTiered, tieredResult, type TieredResult } from "../agents/step.ts";
import { PRIORITY, type HaikuImpactValue, type JevImpact } from "../agents/steps.ts";
import { type Item, refOf } from "../classify/parse.ts";
import { fillEmbedHashes } from "../itemhash.ts";
import { priorityWrites, rescoreReach, type PriorityRow } from "../data/triage/index.ts";
import { loadUnreadCallItems } from "../data/runners/index.ts";
import { settleImpact } from "./score.ts";
import { loadUnsure, type RowWrites } from "../data/inference/index.ts";
import { CLI_BY, type By } from "../github/guard.ts";
import { itemsOf, priorityDue, triageDue, type TriageDue, type Triaged } from "../triage/select.ts";
import type { Db } from "../db/index.ts";
import { openDb } from "../db/open.ts";

const now = () => new Date().toISOString();

export type Due = Item & { hash: string };

/** The items due for rating (src/triage/select.ts): no priority row, or one made at other text. */
async function dueItems(db: Db, by: By): Promise<Due[]> {
  const planned = await triageDue(db, "prioritize", { by });
  // itemsOf also reads class_hash, which the model steps do not take.
  return (await itemsOf(db, planned.map((p) => p.facts))).map(({ classHash: _, ...item }, i) => ({ ...item, hash: planned[i]!.facts.embedHash }));
}

/** The last answer of `waitsForHaiku` per item: it holds while the item's text and the kept Jev answer (request hash and answer) stay the same. */
const waitMemo = new Map<string, { text: string; kept: string; waits: boolean }>();

/**
 * The items (refs) due for rating whose unsure Jev answer at their current text is kept because Haiku, which decides them, had no Task Runner: a pass
 * without one rates none of them, whether Jev may be called or not.
 */
export async function waitsForHaiku(db: Db, due: readonly TriageDue[]): Promise<Set<string>> {
  const byRef = new Map(due.map((p) => [`${p.facts.repo}#${p.facts.number}`, p.facts]));
  const kept = await loadUnsure(db, PRIORITY.jev.id, [...byRef.keys()]);
  const keyOf = (ref: string): string => { const k = kept.get(ref)!; return `${k.hash} ${k.answer}`; };
  const known = (ref: string): boolean => { const m = waitMemo.get(ref); return !!m && m.text === byRef.get(ref)!.embedHash && m.kept === keyOf(ref); };
  const unread = [...kept.keys()].filter((ref) => !known(ref)).map((ref) => byRef.get(ref)!);
  for (const { classHash: _, ...item } of await itemsOf(db, unread)) {
    const ref = refOf(item);
    waitMemo.set(ref, { text: byRef.get(ref)!.embedHash, kept: keyOf(ref), waits: await keptWaitsForHaiku(db, PRIORITY, item, kept.get(ref)!, undefined) });
  }
  for (const ref of waitMemo.keys()) if (!kept.has(ref)) waitMemo.delete(ref);
  return new Set([...kept.keys()].filter((ref) => waitMemo.get(ref)!.waits));
}

/** The rows that store the settled priorities of `items` (those without a valid answer have none). */
function priorityRows(items: readonly Due[], out: Pick<TieredResult<JevImpact, HaikuImpactValue>, "jev" | "haiku">): PriorityRow[] {
  return items.flatMap((item): PriorityRow[] => {
    const jev = out.jev.get(refOf(item)) ?? null, haiku = out.haiku.get(refOf(item)) ?? null;
    const s = settleImpact(jev, haiku?.impact ?? null);
    if (!s) return [];
    const reason = s.model === "haiku" ? haiku!.reason : jev ? `${jev.impact} ${jev.p.toFixed(2)}` : "";
    return [{ repo: item.repo, number: item.number, textHash: item.hash, impact: s.impact, jevImpact: jev?.impact ?? null, jevP: jev?.p ?? null,
      haikuImpact: haiku?.impact ?? null, score: 0, model: s.model, reason, at: now() }];
  });
}

/** TieredOpts.save of the priority step: the rows of the items it settles, whose text hashes `items` hold; `saved` gets their refs. */
const savePriority = (db: Db, saved: Set<string>) => (items: Item[], out: Pick<TieredResult<JevImpact, HaikuImpactValue>, "jev" | "haiku">): RowWrites => {
  const rows = priorityRows(items as Due[], out);
  for (const r of rows) saved.add(refOf(r));
  return priorityWrites(db, rows);
};

/** Items rated together, in one round of Jev requests and one wave of Haiku batches. A job with the default limit makes one. */
const PASS_ITEMS = 500;

export type PrioritizeOptions = { limit: number; onSent?: (n: number) => void; cancelled?: () => Promise<boolean>; log?: (line: string) => void; /** Who asked; a command-line run is an operator's. */ by?: By };
export type PrioritizeResult = { due: number; sent: number; jev: number; haiku: number; saved: number; rescored: number; haikuAlone: number };

export async function runPrioritize(db: Db, opts: PrioritizeOptions): Promise<PrioritizeResult> {
  const log = opts.log ?? (() => {});
  await fillEmbedHashes(db);
  const all = await dueItems(db, opts.by ?? CLI_BY);
  const due = all.length;
  const todo = (await takersFirst(db, all, (x) => [x.repo], (x) => [x], "priority.haiku")).slice(0, opts.limit);
  log(`prioritize: ${due} items due, taking ${todo.length}`);
  const res: PrioritizeResult = { due, sent: 0, jev: 0, haiku: 0, saved: 0, rescored: 0, haikuAlone: 0 };
  for (let i = 0; i < todo.length && !(i && await opts.cancelled?.()); i += PASS_ITEMS) {
    const part = todo.slice(i, i + PASS_ITEMS), saved = new Set<string>();
    const t = await runTiered(db, PRIORITY, part, { save: savePriority(db, saved), cancelled: opts.cancelled });
    // An item whose Haiku batch did not run, or that Jev's rate-limit wait held, is left for a later pass, unsaved and not counted as sent.
    const sent = part.filter((x) => ![t.skipped, t.held, t.unasked].some((s) => s.has(refOf(x))));
    res.sent += sent.length;
    res.jev += sent.filter((x) => t.jev.get(refOf(x)) && !t.kept.has(refOf(x))).length;
    res.haiku += t.haiku.size;
    res.haikuAlone += t.alone.size;
    res.saved += saved.size;
    for (const x of sent) if (!saved.has(refOf(x))) log(`prioritize: no valid answer for ${refOf(x)}`);
    opts.onSent?.(res.sent);
  }
  res.rescored = await rescoreReach(db);
  if (res.haikuAlone) log(`Jev unavailable: Haiku rated ${res.haikuAlone} items`);
  return res;
}

/**
 * The writes of Jev's impact answers that came in the items' classify requests (src/runner/classify.ts), for the write of those requests' own answers: the
 * priority of an item Jev is sure of, and its unsure answer kept for Haiku. `hash`: the item's text hash when the question was asked.
 */
export const impactWrites = (db: Db, items: Due[], impact: ReadonlyMap<string, JevImpact>, saved: Set<string>): RowWrites =>
  jevAnswerWrites(db, PRIORITY, items, impact, undefined, savePriority(db, saved));

/**
 * In a resumed classify job: the items its earlier runs asked Haiku to rate in calls it may still adopt, with Jev's kept answers. Jev is not asked
 * about them again, so nothing else in the run names them. Those rated or edited since are left out.
 */
export async function resumedImpacts(db: Db, jobId: number, facts: ReadonlyMap<string, Triaged["facts"]>): Promise<{ items: Due[]; impact: Map<string, JevImpact> }> {
  const refs = [...new Set((await loadUnreadCallItems(db, jobId, PRIORITY.haiku.id)).flat().map(refOf))].filter((ref) => { const f = facts.get(ref); return f && priorityDue(f); });
  const kept = await loadUnsure(db, PRIORITY.jev.id, refs);
  const items: Due[] = [], impact = new Map<string, JevImpact>();
  for (const { classHash: _, ...item } of await itemsOf(db, [...kept.keys()].map((ref) => facts.get(ref)!))) {
    const ref = refOf(item), k = kept.get(ref)!;
    if (!await keptWaitsForHaiku(db, PRIORITY, item, k, undefined)) continue;
    const answer = JSON.parse(k.answer) as JevImpact | null;
    if (!answer) continue;
    items.push({ ...item, hash: facts.get(ref)!.embedHash });
    impact.set(ref, answer);
  }
  return { items, impact };
}

/** The wave group that asks Haiku about the items whose Jev answers impactWrites kept as unsure, and stores what it settles. `out.haiku` holds its answers. */
export async function impactGroup(db: Db, items: Due[], impact: ReadonlyMap<string, JevImpact>, saved: Set<string>): Promise<Awaited<ReturnType<typeof haikuGroup<Item, JevImpact, HaikuImpactValue>>> & { out: TieredResult<JevImpact, HaikuImpactValue> }> {
  const out = { ...tieredResult<JevImpact, HaikuImpactValue>(), jev: new Map(impact) };
  const ask = items.filter((x) => { const v = impact.get(refOf(x)); return v !== undefined && !PRIORITY.sure(v); });
  return { ...await haikuGroup(db, PRIORITY, ask, out, new Set(ask.map(refOf)), { save: savePriority(db, saved) }), out };
}

export const commands = {
  prioritize: {
    summary: "prioritize [--limit N]: Jev (Haiku where unsure) rates the level (P0-P4) of open items without a priority, then recomputes all reach",
    async run(args: string[]): Promise<void> {
      const i = args.indexOf("--limit");
      const limit = i >= 0 ? Number(args[i + 1]) : 500;
      if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit is a whole number of at least 1");
      const r = await runPrioritize(await openDb(), { limit, log: console.log });
      console.log(`${r.saved} of ${r.sent} rated (${r.jev} by Jev, ${r.haiku} by Haiku); ${r.rescored} reach values changed${r.haikuAlone ? `; Jev unavailable: Haiku rated ${r.haikuAlone} items` : ""}`);
    },
  },
};

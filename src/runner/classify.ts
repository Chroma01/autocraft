// The classify steps: Jev on every item that needs a verdict, then Haiku on the
// items Jev is under 90 % sure of. When Jev is unavailable (src/agents/jev.ts),
// Haiku classifies the due items itself and its verdict settles them. When Jev
// rate-limits the pass, it waits for Jev (jevPass); those items never go to Haiku.
// Uses the classifiers in src/classify/run.ts.
//
// "Changed" means the classifier's input changed: input_hash is a hash of the
// classification scheme (labels and rules) and the item as the classifier sees
// it (title, body, size). A new scheme or an edited title or body makes the item
// due again; a new comment or label does not. Verdicts from before input_hash
// existed count as changed when the item was updated after the verdict.
import { refOf, type Item } from "../classify/parse.ts";
import { takersFirst } from "../agents/call.ts";
import { jevAvailable, jevRateLimitedUntil, jevRateLimitLine } from "../agents/jev.ts";
import { haikuVerdicts, itemsRun, runJev, type JevExtraAnswers, type JevRun } from "../classify/run.ts";
import { impactGroup, impactWrites, resumedImpacts, type Due } from "../priority/index.ts";
import type { ClassifyExtras } from "../prompts/index.ts";
import type { JevImpact } from "../agents/steps.ts";
import { askWave } from "../agents/wave.ts";
import { fillClassHashes } from "../itemhash.ts";
import { byOfJob, CLI_BY, type By } from "../github/guard.ts";
import { itemsOf, loadTriage, priorityDue, triageDue, type TriageDue, type Triaged } from "../triage/select.ts";
import { countItems } from "../data/mirror/index.ts";
import type { RowWrites } from "../data/inference/index.ts";
import { classifyRun, markHaikuAlone, rescoreReach, setClassifyRun } from "../data/triage/index.ts";
import { loadStartedRefs } from "../data/control/index.ts";
import type { StepContext } from "./steps.ts";
import type { Db } from "../db/index.ts";

export { inputHash } from "../itemhash.ts";

// Jev's top probability from which its label stands without a second opinion.
export const SURE = 0.9;
/** Items whose Jev answers are stored in one write; the time slice and a rate-limit wait are looked at between chunks. */
const JEV_CHUNK = 100;
const HAIKU_PER_CALL = 25;
/** Items Haiku is asked about in one wave; the time slice and a cancel are looked at between waves. A classify-new job with the default limit makes one. */
const WAVE_ITEMS = 500;

/**
 * The job's counts: items sent to a model, and items answered, saved as its handled count. Each pass reports its own running
 * total of answers under its name.
 */
type Tally = { sent: (n: number) => void; answered: (pass: string, total: number) => void; asked: () => number };
const tally = (ctx: StepContext): Tally => {
  let asked = 0;
  const byPass = new Map<string, number>();
  const total = () => [...byPass.values()].reduce((a, b) => a + b, 0);
  return { sent: (n) => void (asked += n), answered: (pass, n) => { byPass.set(pass, n); ctx.handled(total()); }, asked: () => asked };
};

/** True while the job may start another chunk: the first chunk of the job runs (so a job moves the backlog, unless Jev's rate-limit wait ends the pass before it, see jevPass); after it, until the time slice is used. */
const sliceGuard = (ctx: StepContext): (() => Promise<boolean>) => {
  let first = true;
  return async () => {
    const ok = first || !await ctx.timeUp();
    first = false;
    return ok;
  };
};

/**
 * What the Jev pass got: the items it classified, and the valid impact answers their requests carried. `limitedUntil`: set when the
 * pass ended because Jev rate-limits it past the job's time slice, to when the wait ends (ms); the items left wait for the next job.
 */
export type JevPassResult = { done: Set<string>; limitedUntil?: number } & JevExtraAnswers;

/** Longest single sleep of a rate-limit wait, so a cancel is seen within it. */
const WAIT_STEP_MS = 5_000;

/**
 * Sleeps until `untilMs`, calling `show` at each step (progress lines are throttled); false when the job was cancelled meanwhile.
 * `current` reads the wait again at each step: the sleep ends when it is over (another call cleared it) and follows a change of its end,
 * but ends as soon as the end reaches `sliceEnd` (the job's slice end), so the caller's own check ends the pass instead of the job sleeping past its slice.
 */
async function sleepUntil(untilMs: number, cancelled: () => Promise<boolean>, show: () => Promise<void>, current: () => Promise<number | null>, sliceEnd: number | null): Promise<boolean> {
  for (let left = untilMs - Date.now(); left > 0; left = untilMs - Date.now()) {
    if (await cancelled()) return false;
    const now = await current();
    if (now === null) break;
    untilMs = now;
    if (sliceEnd !== null && untilMs >= sliceEnd) break;
    left = untilMs - Date.now();
    if (left <= 0) break;
    await show();
    await new Promise((r) => setTimeout(r, Math.min(left, WAIT_STEP_MS)));
  }
  return !await cancelled();
}

/**
 * Jev on `todo`, a chunk at a time. Before each chunk it reads the rate-limit wait (src/agents/jev.ts): one that ends within the
 * job's time slice (or a run without a slice) is slept through, so no chunk is sent until it ends; one that runs past the slice ends
 * the pass. Items a chunk left because Jev rate-limited it go back to the front of the queue; they never go to Haiku.
 * `also`: the rows of the answers a chunk's requests carried for other steps, stored with its verdicts: the Haiku stage can wait long for
 * a Task Runner, and a restart meanwhile would lose them.
 */
export async function jevPass(ctx: StepContext, run: string, todo: Item[], hashes: Map<string, string>, t: Tally, more: () => Promise<boolean>, extras?: ReadonlyMap<string, ClassifyExtras>, also?: (chunk: Item[], r: JevRun) => RowWrites): Promise<JevPassResult> {
  const { db } = ctx;
  const out: JevPassResult = { done: new Set(), impact: new Map(), area: new Map() };
  const queue = [...todo];
  while (queue.length && !await ctx.cancelled() && await jevAvailable(db)) {
    const until = await jevRateLimitedUntil(db);
    if (until !== null) {
      const line = jevRateLimitLine(until), end = ctx.sliceEndsAt();
      await ctx.progress(line);
      if (end !== null && until >= end) {
        ctx.log(`${line}; the wait runs past this job's time slice, so ${queue.length} items are left for the next job`);
        out.limitedUntil = until;
        break;
      }
      ctx.log(`${line}; waiting before the next chunk`);
      if (!await sleepUntil(until, ctx.cancelled, () => ctx.progress(line), () => jevRateLimitedUntil(db), end)) break;
      // Read again: a parallel call may have lengthened the wait, past the slice too (then the check above ends the pass).
      continue;
    }
    if (!await more()) break;
    const chunk = queue.splice(0, JEV_CHUNK);
    const r = await runJev(db, run, chunk, undefined, hashes, extras, { keepEarlier: true, ...(also && { also: (x: JevRun) => also(chunk, x) }) });
    queue.unshift(...r.limited);
    t.sent(chunk.length - r.limited.length);
    for (const ref of r.saved) out.done.add(ref);
    for (const [ref, a] of r.impact) out.impact.set(ref, a);
    for (const [ref, a] of r.area) out.area.set(ref, a);
    t.answered("jev", out.done.size);
    await ctx.progress(`Jev: ${todo.length - queue.length} of ${todo.length} items`);
    if (r.statuses.size) ctx.log(`Jev responses that were not OK in this chunk: ${[...r.statuses].map(([status, n]) => `${n} with status ${status}`).join(", ")}`);
    if (r.limited.length) ctx.log(`Jev rate-limited this chunk: ${r.limited.length} items wait for Jev`);
  }
  return out;
}

/**
 * The priority.jev question where it is due for the items of `todo`, to ask in their classify requests (one Jev request per
 * item), with the priority text hash of each item asked for its impact. Priority is due from the item's triage facts
 * (src/triage/select.ts holds back the prioritize step while this request is due). No area question is asked: areas are off
 * (OFF.areas in src/stages/registry.ts).
 */
function classifyExtras(plans: ClassifyPlans, todo: readonly Item[]): { extras: Map<string, ClassifyExtras>; priority: Map<string, string> } {
  const facts = new Map(plans.items.map((p) => [`${p.facts.repo}#${p.facts.number}`, p.facts]));
  const extras = new Map<string, ClassifyExtras>(), priority = new Map<string, string>();
  for (const x of todo) {
    const ref = refOf(x), f = facts.get(ref);
    if (!f || !priorityDue(f)) continue;
    priority.set(ref, f.embedHash);
    extras.set(ref, { impact: true });
  }
  return { extras, priority };
}

/**
 * The triaged items of one classify job: loaded once, at its start, with the items that hold started work (loadStartedRefs),
 * which go first in both passes.
 */
export type ClassifyPlans = { items: Triaged[]; started: Set<string>; by: By };

export async function classifyPlans(db: Db, run: string, by: By = CLI_BY): Promise<ClassifyPlans> {
  const items = await loadTriage(db, { run });
  return { items, by, started: await loadStartedRefs(db) };
}

/** The classify actions of `bucket` in the step's order, with started items first (stable). */
async function bucketItems(db: Db, plans: ClassifyPlans, bucket: "jev" | "haiku"): Promise<TriageDue[]> {
  const started = (p: TriageDue) => (plans.started.has(`${p.facts.repo}#${p.facts.number}`) ? 0 : 1);
  return (await triageDue(db, "classify", { loaded: plans.items, bucket, by: plans.by })).map((p, i) => ({ p, i })).sort((a, b) => started(a.p) - started(b.p) || a.i - b.i).map((x) => x.p);
}

/**
 * The items due for a second opinion from Haiku in `run`: Jev is unsure of the type or of a flag and Haiku has no verdict as new as Jev's.
 * `jevDone`: the items Jev classified in this job since `plans` were loaded; they are loaded again with their new verdicts.
 */
async function haikuItems(db: Db, run: string, limit: number, plans: ClassifyPlans, jevDone: ReadonlySet<string>): Promise<Item[]> {
  const fresh = jevDone.size ? await loadTriage(db, { run, refs: jevDone }) : [];
  const now: ClassifyPlans = { by: plans.by, started: plans.started, items: [...plans.items.filter((p) => !jevDone.has(`${p.facts.repo}#${p.facts.number}`)), ...fresh] };
  const todo = (await takersFirst(db, await bucketItems(db, now, "haiku"), (p) => [p.facts.repo], (p) => [p.facts])).slice(0, limit);
  return await itemsOf(db, todo.map((p) => p.facts));
}

/**
 * Open items due for Jev in `run`, with each due item's input hash. "all" takes only items without a verdict.
 * The hashes are stored on the item row (src/itemhash.ts), so no body is read for items that are up to date.
 */
export async function jevItems(db: Db, _run: string, mode: "new" | "all", plans: ClassifyPlans): Promise<{ open: number; due: Item[]; hashes: Map<string, string> }> {
  const open = (await countItems(db, { states: ["OPEN"] })).get("") ?? 0;
  const due: Item[] = [], hashes = new Map<string, string>();
  for (const { classHash, ...x } of await itemsOf(db, (await bucketItems(db, plans, "jev")).filter((p) => mode === "new" || !p.facts.classification.jev).map((p) => p.facts))) {
    due.push(x);
    hashes.set(refOf(x), classHash!);
  }
  return { open, due, hashes };
}

/**
 * Haiku's part of a job, in one wave per WAVE_ITEMS items (src/agents/wave.ts): the second opinion on the items Jev is unsure of (`unsure`), the verdict on those Haiku
 * classifies alone while Jev is unavailable (`alone`), and the impact of the items of `impact` whose answer in `jev` is unsure. No verdict is asked for
 * once the time slice is used. What the wave leaves stays due for the next job. Returns the items of each list Haiku classified.
 */
async function haikuStage(ctx: StepContext, run: string, a: { alone: Item[]; unsure: Item[]; impact: Due[]; jev: ReadonlyMap<string, JevImpact>; hashes: ReadonlyMap<string, string>; rated: Set<string> }, t: Tally, more: () => Promise<boolean>): Promise<{ haiku: number; haikuAlone: number }> {
  const { db } = ctx, t0 = new Date().toISOString();
  const asked = [...a.alone, ...a.unsure], answered = new Set<string>();
  let impacts = 0;
  for (let i = 0; i < Math.max(asked.length, a.impact.length); i += WAVE_ITEMS) {
    const on = !await ctx.cancelled() && (i >= asked.length || await more());
    if (i && !on) break;
    const verdicts = await haikuVerdicts(db, run, on ? asked.slice(i, i + WAVE_ITEMS) : [], HAIKU_PER_CALL);
    const impact = await impactGroup(db, a.impact.slice(i, i + WAVE_ITEMS), a.jev, a.rated);
    if (!verdicts.group.inputs.length && !impact.group.inputs.length) continue;
    await ctx.progress(`Haiku: asking about items ${i + 1} to ${Math.min(i + WAVE_ITEMS, asked.length)} of ${asked.length}`);
    const [v, p] = await askWave(db, [verdicts.group, impact.group], { cancelled: ctx.cancelled, log: ctx.log });
    t.sent(itemsRun(verdicts.group, v!));
    impact.close(p!);
    impacts += impact.out.haiku.size;
    for (const ref of verdicts.answered) answered.add(ref);
  }
  // An alone verdict carries the item's input hash, which keeps the item from being due for Jev until it changes, and replaces a Jev verdict of the
  // item's earlier text. A Jev row without a hash (older rows) is kept: it is current until the item changes.
  const alone = a.alone.filter((x) => answered.has(refOf(x)));
  const haikuAlone = alone.length ? (await markHaikuAlone(db, run, t0, new Map(alone.map((x) => [refOf(x), a.hashes.get(refOf(x))!])))).length : 0;
  const haiku = answered.size - alone.length;
  t.answered("haiku-alone", haikuAlone);
  t.answered("haiku", haiku);
  if (a.rated.size) {
    ctx.log(`Priority from the classify requests: ${a.rated.size} items saved (${impacts} by Haiku where Jev was unsure)`);
    // New rows get their reach now, as a prioritize pass gives its own.
    await rescoreReach(db);
  }
  return { haiku, haikuAlone };
}

type PassResult = { jev: number; due: number; haiku: number; haikuDue: number; haikuAlone: number; aloneDue: number; left: number; asked: number; limitedUntil?: number };

async function pass(ctx: StepContext, run: string, mode: "new" | "all"): Promise<PassResult> {
  const limit = Number(ctx.params.limit);
  ctx.usageRun(run);
  await ctx.progress("Finding items to classify");
  await fillClassHashes(ctx.db);
  const plans = await classifyPlans(ctx.db, run, byOfJob(ctx.job.requestedBy));
  const { open, due, hashes } = await jevItems(ctx.db, run, mode, plans);
  const todo = (await takersFirst(ctx.db, due, (x) => [x.repo], (x) => [x])).slice(0, limit);
  ctx.log(`run ${run}: ${open} open items, ${due.length} due for Jev, taking ${todo.length}`);
  const t = tally(ctx), more = sliceGuard(ctx);
  const ask = classifyExtras(plans, todo);
  const rated = new Set<string>(), hashed = (xs: Item[]): Due[] => xs.filter((x) => ask.priority.has(refOf(x))).map((x) => ({ ...x, hash: ask.priority.get(refOf(x))! }));
  const jevRes = await jevPass(ctx, run, todo, hashes, t, more, ask.extras, (chunk, r) => impactWrites(ctx.db, hashed(chunk), r.impact, rated)), jevDone = jevRes.done;
  // Items Jev did not answer because it is unavailable go to Haiku, which settles them. Items Jev rate-limited do not: Jev is up.
  const alone = await ctx.cancelled() || await jevAvailable(ctx.db) ? [] : todo.filter((x) => !jevDone.has(refOf(x)));
  const aloneRefs = new Set(alone.map(refOf));
  const unsure = await ctx.cancelled() ? [] : (await haikuItems(ctx.db, run, limit, plans, jevDone)).filter((x) => !aloneRefs.has(refOf(x)));
  ctx.log(`Haiku: ${alone.length ? `${alone.length} items alone while Jev is unavailable, ` : ""}${unsure.length} items where Jev is unsure of the type (under ${SURE * 100} %) or of a flag`);
  // Past the slice (with items left) the impact answers Jev is unsure of stay kept for the prioritize step.
  const late = due.length - jevDone.size - alone.length > 0 && await ctx.timeUp();
  // Calls an earlier run of the job paid for are taken in whatever the time.
  const earlier = ctx.job.resumes > 0 ? await resumedImpacts(ctx.db, ctx.job.id, new Map(plans.items.filter((p) => !jevRes.impact.has(`${p.facts.repo}#${p.facts.number}`)).map((p) => [`${p.facts.repo}#${p.facts.number}`, p.facts]))) : { items: [], impact: new Map<string, JevImpact>() };
  const { haiku, haikuAlone } = await haikuStage(ctx, run, { alone, unsure, impact: [...earlier.items, ...(late ? [] : hashed(todo))], jev: new Map([...jevRes.impact, ...earlier.impact]), hashes, rated }, t, more);
  if (alone.length) ctx.log(`Jev unavailable: Haiku classified ${haikuAlone} of ${alone.length} items`);
  const jev = jevDone.size, left = due.length - jev - haikuAlone;
  return { jev, due: due.length, haiku, haikuDue: unsure.length, haikuAlone, aloneDue: alone.length, left, asked: t.asked(), ...(jevRes.limitedUntil !== undefined && { limitedUntil: jevRes.limitedUntil }) };
}

/**
 * A job that sent items and got no answer at all (calls timing out, failing or answering badly) fails, so the failure backoff
 * spaces the retries and the health checks show it; with items left, a done job would be queued again at once. A job that ended
 * for Jev's rate-limit wait does not fail: its items wait for Jev, and the wait spaces the next calls.
 */
function failIfUnanswered(r: PassResult): void {
  if (!r.asked || r.left <= 0 || r.jev + r.haiku + r.haikuAlone > 0 || r.limitedUntil !== undefined) return;
  throw new Error(r.aloneDue ? `Haiku answered none of ${r.asked} items while Jev was unavailable (${r.left} left)` : `Jev answered none of ${r.asked} items (${r.left} left)`);
}

const aloneNote = (r: { haikuAlone: number; aloneDue: number }): string => (r.aloneDue ? `Jev unavailable: Haiku classified ${r.haikuAlone} items. ` : "");

/** The rate-limit line of a pass that ended for Jev's wait, as the summary's first sentence. */
function limitNote(r: PassResult): string {
  if (r.limitedUntil === undefined) return "";
  return jevRateLimitLine(r.limitedUntil) + ". ";
}

export async function classifyNew(ctx: StepContext): Promise<string> {
  const run = await classifyRun(ctx.db);
  if (!run) throw new Error("There is no classification run yet; start a classification pass first.");
  const r = await pass(ctx, run, "new");
  // New verdicts can put idle PRs on the automatic merge rule (the item core; nothing while it is off).
  // The automatic review of a PR in a repo whose Merge switch is on waits for its classification: the rule may take it.
  if (r.jev || r.haiku || r.haikuAlone) {
    const idle = new Map();
    await (await import("../item/auto-rule.ts")).emitAutoEligible(ctx.db, new Date().toISOString(), { idle }).catch(() => 0);
    await (await import("../item/auto-review.ts")).emitAutoReview(ctx.db, new Date().toISOString(), { idle }).catch(() => 0);
  }
  failIfUnanswered(r);
  if (!r.due && !r.haikuDue) return `Nothing to classify in run ${run}.`;
  return `Run ${run}: ${limitNote(r)}${aloneNote(r)}Jev classified ${r.jev} of ${r.due} new or changed items${r.left ? ` (${r.left} left for the next job)` : ""}; Haiku gave a second opinion on ${r.haiku} of ${r.haikuDue}.`;
}

export async function classifyAll(ctx: StepContext): Promise<string> {
  const run = String(ctx.params.run);
  const r = await pass(ctx, run, "all");
  failIfUnanswered(r);
  const complete = r.left === 0 && !await ctx.cancelled();
  if (complete) await setClassifyRun(ctx.db, run, "classify");
  return `Run ${run}: ${limitNote(r)}${aloneNote(r)}Jev classified ${r.jev} of ${r.due} items without a verdict${r.left ? ` (${r.left} left; start it again to continue)` : ""}; Haiku gave a second opinion on ${r.haiku} of ${r.haikuDue}.${complete ? " The run is now the current one." : ""}`;
}

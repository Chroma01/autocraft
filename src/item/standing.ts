// The standing yes: a person's merge approval says "carry this through to merge", so on a pull request a person approved AutoCraft
// takes its own recommendation instead of asking them again whether to do what it recommends: fix the regression its review found,
// resolve a conflict the way the task that asked recommends, run dropped work again, try a twice-failed step once more. The question
// is stored and answered like any other (by AUTO_RULE, By.via `auto`), so nothing it starts counts as a person's request, and the history shows what was taken. The sweep
// sends the answers, so a person has until then to answer first.
//
// It never decides what the approval did not cover: it takes work, never a merge past a finding, a close, a hold or a question to the
// author; never at a head the approval's review did not accept; and at most STANDING_ANSWERS_MAX times at one head under one approval, a
// repeated kind of question once, so work that does not get further reaches a person.
import type { Db } from "../db/index.ts";
import type { Command } from "../commands/contract.ts";
import { answersQuestion, applicable } from "../commands/apply.ts";
import { freshConfig, SETTINGS } from "../data/control/index.ts";
import { itemsInStates, loadItemRows, questionsOfMany } from "../data/item/index.ts";
import { approverConfirmed, AUTO_RULE, itemId, type Facts, type ItemEvent, type ItemKey, type ItemRow, type Question } from "./contract.ts";
import { emit } from "./events.ts";
import { loadFactsMany } from "./facts.ts";

/**
 * The standing answers one head of a pull request gets under one approval; the next question there is a person's. A repeated merge command
 * keeps the approval. One given after it was taken back, or in place of an approver whose access is lost or cannot be read, is a new
 * decision, and counts from the start.
 */
export const STANDING_ANSWERS_MAX = 3;
/** The answers one pass sends, oldest question first; the rest go in the next pass, so a backlog does not start all its work at once. */
export const STANDING_PER_PASS = 25;

/** Work a standing yes may run. A merge beside it needs no word: the approval stands. */
const WORK: ReadonlySet<Command["word"]> = new Set(["fix", "do", "answer", "update"]);
/** The rules of the decisions it takes; a decision with no rule is a task's own question. */
const RULES: ReadonlySet<string> = new Set(["regression", "verify", "dropped-work"]);
/** A recommended option that waits or stops instead of working: running the task again with it would only ask again. */
const NO_WORK = /^\W*(?:hold(?:s|ing)?|held|wait(?:s|ed|ing)?|stop(?:s|ped|ping)?|clos(?:e|es|ed|ing)|ask(?:s|ed|ing)?|leav(?:e|es|ing)\b.*\bunresolved)\b/i;

const personApproved = (row: Pick<ItemRow, "goal" | "approved">): boolean => row.goal === "merge" && row.approved !== null && row.approved.login !== AUTO_RULE;

/** What tells one kind of question from another at a head: a failed-twice question's task, a decision's rule; null: any task's own question. */
const kindOf = (q: Question): string | null => (q.cause.kind === "failed-twice" ? `failed-twice:${q.cause.task}` : q.cause.kind === "decision" ? q.cause.rule ?? null : null);

/**
 * What AutoCraft answers the item's open question with under a person's merge approval, or null when a person has to. `before`: the
 * item's questions so far. Pure.
 */
export function standingAnswer(f: Facts, before: readonly Question[]): Command[] | null {
  const q = f.question;
  const approved = f.row.approved;
  if (f.kind !== "pr" || !q || q.state !== "open" || !approved || !personApproved(f.row)) return null;
  const head = f.github.head;
  if (f.github.state !== "open" || f.github.draft || f.row.parked || f.row.acceptedHead !== head || !approverConfirmed(f.merge)) return null;
  if (q.cause.kind !== "decision" && q.cause.kind !== "failed-twice") return null;
  if (q.cause.head !== null && q.cause.head !== head) return null;
  if (q.cause.kind === "decision" && q.cause.rule !== undefined && !RULES.has(q.cause.rule)) return null;

  const taken = before.filter((x) => x.answer?.by.via === "auto" && x.answer.by.at >= approved.at && (x.cause.head === null || x.cause.head === head));
  const kind = kindOf(q);
  if (taken.length >= STANDING_ANSWERS_MAX || (kind !== null && taken.some((x) => kindOf(x) === kind))) return null;

  // A failed-twice question recommends nothing, or its task's own command: a yes gives the step its tries again.
  if (q.cause.kind === "failed-twice") return [{ word: "yes" }];
  const work = q.recommendation.filter((c) => c.word !== "merge");
  if (!answersQuestion(work) || !work.every((c) => WORK.has(c.word))) return null;
  if (work.some((c) => (c.word === "answer" || c.word === "do") && NO_WORK.test(c.instructions))) return null;
  // What a person's yes is refused for is not taken either: an update of a PR into another branch, a fix of a part it does not have.
  // An outside finding nobody confirmed becomes work only when a person names it (src/commands/apply.ts fix).
  if (work.some((c) => c.word === "fix" && c.parts?.some((n) => { const o = f.row.parts.find((p) => p.n === n)?.outside; return !!o && !o.access; }))) return null;
  if (!applicable(f.row, work, [], { base: f.github.base, defaultBranch: f.github.defaultBranch }).ok) return null;
  // The task's option is a model's, as a yes marks it too (src/commands/apply.ts expandAnswer). A dropped-work question repeats a person's
  // own words (or an option they chose, which its recommendation marks): they stay as the record has them.
  if (q.cause.kind === "decision" && q.cause.rule === "dropped-work") return work;
  return work.map((c) => (c.word === "answer" || c.word === "do" ? { ...c, chosen: true as const } : c));
}

/**
 * Answers the open questions a person's merge approval covers (standingAnswer). Returns how many were sent. `asking`: the items to look
 * at, as the sweep read them with its own work; their rows and facts are read here, so one that moved on since is left.
 */
export async function emitStandingAnswers(db: Db, now: string, o: { limit?: number; asking?: readonly ItemKey[] } = {}): Promise<number> {
  if (o.asking && !o.asking.length) return 0;
  const on = await freshConfig(db, [SETTINGS.coreV2.name, SETTINGS.pipelineEnabled.name]);
  if (!on.coreV2 || !on.pipelineEnabled) return 0;
  const asking = o.asking ? [...o.asking] : await itemsInStates(db, ["asking"]);
  if (!asking.length) return 0;
  const rows = await loadItemRows(db, asking);
  const items = asking.filter((k) => { const r = rows.get(itemId(k)); return r?.kind === "pr" && personApproved(r); });
  if (!items.length) return 0;
  const [facts, before] = await Promise.all([loadFactsMany(db, items, now), questionsOfMany(db, items)]);
  // The answer names the head it was judged at: the core takes it only there (By.head).
  const found = items.flatMap((item) => {
    const f = facts.get(itemId(item)), q = f?.question;
    const commands = f && q ? standingAnswer(f, before.get(itemId(item)) ?? []) : null;
    return f?.kind === "pr" && q && commands ? [{ item, q, commands, head: f.github.head }] : [];
  });
  const events = found.sort((a, b) => a.q.id - b.q.id).slice(0, o.limit ?? STANDING_PER_PASS).map((x): ItemEvent => ({
    item: x.item, at: now, kind: "answer", by: { login: AUTO_RULE, at: now, via: "auto", head: x.head }, questionId: x.q.id,
    text: "AutoCraft took its recommendation: the merge is approved", commands: x.commands,
  }));
  if (events.length) await emit(db, ...events);
  return events.length;
}

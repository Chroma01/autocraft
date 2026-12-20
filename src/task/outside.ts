// Outside findings in a fix-up (owner design, 2026-12-20): AutoCraft's reviews stay blind to other reviewers, but when a fix-up
// runs it lists the pull request's open outside findings beside its own parts: every unresolved review thread whose code is current
// and every review body by anyone but AutoCraft, bots and people alike, read live (src/task/review/discussion.ts outsideFindings).
// The session checks each one as a claim: it fixes a real one within the pull request's purpose, gives the reason with the file:line
// that shows it when it changes nothing, or makes it a follow-up when it is real but outside that purpose. The run's end adds each
// one it settled as an outside part (src/item/reduce.ts outsideEnds), which its fix-check checks with the fix-up's own parts, and a
// finding settled since its newest comment is not listed again. AutoCraft writes nothing in the outside threads themselves.
import type { Db } from "../db/index.ts";
import type { Part } from "../item/contract.ts";
import { insertListedOutside, loadListedOutside, maxOutsideN } from "../data/task/index.ts";
import { REVIEW_LENSES } from "../prompts/tasks.ts";
import { OUTSIDE_OUTCOMES, severityOf, type OutsideOutcome, type OutsidePart, type SessionReport, type Task } from "./contract.ts";
import type { InputDeps } from "./session.ts";

/** The characters of a not-changed reason kept on the part and in the record. */
export const OUTSIDE_REASON_CHARS = 1000;

/**
 * Whether an outside finding (GitHub id `id`, newest comment at `at`) is settled on the item: an outside part of it is being made
 * (planned), or was given its outcome since that comment.
 */
export const settledBy = (parts: readonly Part[]) => (id: string, at: string): boolean =>
  parts.some((p) => p.outside?.id === id && (p.state === "planned" || p.outside.at >= at));

/**
 * The outside findings fix task `task` lists: the ones its first try listed (outside_findings), so every try lists the same ones
 * under the same numbers; else those read live now that are not settled on the item, numbered after every part and outside
 * finding the item has had, and recorded. `inputs.item` reads them; an item read that gives none lists none.
 */
export async function listOutside(db: Db, task: Task, inputs: Pick<InputDeps, "item" | "parts">, at: string): Promise<OutsidePart[]> {
  const listed = await loadListedOutside(db, task.id);
  if (listed.length) return listed;
  const parts = await inputs.parts(db, task.item);
  const found = (await inputs.item(db, task.item, { settled: settledBy(parts) })).outside ?? [];
  if (!found.length) return [];
  const first = Math.max(0, ...parts.map((p) => p.n), await maxOutsideN(db, task.item)) + 1;
  const out = found.map((f, i) => ({ ...f, n: first + i }));
  await insertListedOutside(db, task.id, task.item, out, at);
  return out;
}

const OUTCOME_WORDS: Record<string, OutsideOutcome["outcome"]> = { fixed: "fixed", "not-changed": "not-changed", "not changed": "not-changed", "not_changed": "not-changed", "follow-up": "follow-up", "follow up": "follow-up", followup: "follow-up" };

/**
 * The outcome the report gives each listed outside part ("outside": [{"n", "outcome", "reason", "severity", "lens"}]): fixed,
 * not-changed (only with a reason, cut to OUTSIDE_REASON_CHARS) or follow-up; a lens only when it is one of the review's lenses.
 * A part with no readable outcome is left out: it stays unsettled, and the next fix-up lists it again.
 */
export function outsideOutcomes(r: SessionReport, listed: readonly OutsidePart[]): OutsideOutcome[] {
  if (!listed.length || !Array.isArray(r.outside)) return [];
  const given = new Map<number, Record<string, unknown>>();
  for (const x of r.outside as unknown[]) {
    const o = x as Record<string, unknown> | null;
    if (o && typeof o === "object" && typeof o.n === "number" && !given.has(o.n)) given.set(o.n, o);
  }
  return listed.flatMap((p): OutsideOutcome[] => {
    const o = given.get(p.n);
    const outcome = typeof o?.outcome === "string" ? OUTCOME_WORDS[o.outcome.trim().toLowerCase()] : undefined;
    if (!o || !outcome) return [];
    const reason = typeof o.reason === "string" ? o.reason.replace(/\s+/g, " ").trim().slice(0, OUTSIDE_REASON_CHARS) : "";
    if (outcome === "not-changed" && !reason) return [];
    const lens = typeof o.lens === "string" && (REVIEW_LENSES as readonly string[]).includes(o.lens.trim().toLowerCase()) ? o.lens.trim().toLowerCase() : undefined;
    const severity = outcome === "follow-up" ? severityOf(o.severity) : undefined;
    return [{ ...p, outcome, ...(reason && { reason }), ...(severity && { severity }), ...(lens && outcome !== "not-changed" && { lens }) }];
  });
}

/** Where an outside finding is, as the item history and the prompts name it. */
export const outsideWhere = (p: Pick<OutsidePart, "kind" | "login" | "file" | "line">): string =>
  `${p.kind === "thread" ? "review thread" : "review"} by ${p.login}${p.file ? ` on ${p.file}${p.line ? `:${p.line}` : ""}` : ""}`;

/** The lines the run's summary ends with: each listed outside part and its outcome, so the item history shows every one. */
export function outsideSummary(listed: readonly OutsidePart[], outcomes: readonly OutsideOutcome[]): string {
  if (!listed.length) return "";
  const by = new Map(outcomes.map((o) => [o.n, o]));
  const lines = listed.map((p) => {
    const o = by.get(p.n);
    const what = !o ? "no outcome given; listed again at the next fix-up" : o.outcome === "not-changed" ? `not changed: ${o.reason}` : o.outcome === "follow-up" ? "follow-up" : "fixed";
    return `- ${p.n} (${outsideWhere(p)}): ${what}`;
  });
  return `Outside findings:\n${lines.join("\n")}`;
}

/** Each outcome a report can give an outside part, for the prompt. */
export const OUTSIDE_OUTCOME_LIST = OUTSIDE_OUTCOMES.join(", ");

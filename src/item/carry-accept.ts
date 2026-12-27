// Which head a person accepted for a carry (src/item/carry.ts), and whether a refused push carries the PR now or on a person's yes: pure
// rules the reducer applies at a task's end and at an answer, and next() reads to offer only what a yes would do.
import { AUTO_RULE, startedByPerson, type By, type DroppedRefusal, type Facts, type ItemRow } from "./contract.ts";
import type { Task } from "../task/contract.ts";

/** What a carry needs of the PR's facts (carries): an open PR on the author's fork that AutoCraft did not open. */
export type CarryCtx = { app: boolean; editsOff: boolean; reviewed: readonly string[]; through: { from: string; to: string } | null };
export const carryCtx = (f: Facts | null): CarryCtx | null =>
  f?.kind === "pr" && f.github.fork && f.github.state === "open" && !f.github.ownHead
    ? { app: f.app === true, editsOff: !f.github.maintainerCanModify, reviewed: f.review.fullHeads ?? [], through: f.review.approvedThrough ?? null } : null;

/**
 * Whether a push GitHub refuses on the PR's branch carries the PR to a pull request of AutoCraft's own (src/item/carry.ts) instead of
 * stopping. A carry pushes the author's code to a branch of the base repository, where CI runs with the repository's secrets, so:
 * - the refusal lasts: a workflow change on a fork while AutoCraft writes as the GitHub App, or a fork that allows no edits by
 *   maintainers (any other refusal, such as an expired token or a rate limit, is asked as before);
 * - a person accepted the refused head (personAccepted): they approved the merge at it or at a head AutoCraft's own pushes
 *   alone led from to it, or started the work at it and a full review read it (the writer also refuses author commits that change workflows);
 * - the PR is open on the author's fork, carries nothing yet and was not opened by AutoCraft (a carrying PR, the pipeline
 *   account's fork), and a person started or approved it.
 */
export function carries(row: ItemRow, task: Pick<Task, "headAtStart">, rule: "fork-workflows" | "cannot-push" | "push-denied", c: CarryCtx | null): boolean {
  const head = task.headAtStart;
  if (!c || row.kind !== "pr" || row.carry !== null || row.carriedFrom || head === null || !startedByPerson(row)) return false;
  return refusalLasts(rule, c) && personAccepted(row, head, c);
}

/** Whether GitHub refuses such a push at every try: a workflow change on a fork from the GitHub App, or a fork that allows no edits. */
export const refusalLasts = (rule: "fork-workflows" | "cannot-push" | "push-denied", c: CarryCtx): boolean => (rule === "fork-workflows" ? c.app : c.editsOff);

/**
 * A person accepted `head`: it is the accepted head, and a person approved the merge at it, or started the work at it and a full
 * review read it (By.head). An approval also covers what AutoCraft itself pushed on the approved head under it (ReviewFacts
 * approvedThrough), as it does for the merge: a commit of anyone else on the way breaks that chain. A `do` or an answer that approves nothing moves neither, so they never accept a head; only a yes to a
 * refused push (acceptedOnYes) moves By.head without approving.
 */
function personAccepted(row: ItemRow, head: string, c: CarryCtx): boolean {
  if (row.acceptedHead !== head) return false;
  const at = (b: ItemRow["approved"]): boolean => !!b && b.login !== AUTO_RULE && b.head === head;
  const through = !!row.approved && row.approved.login !== AUTO_RULE && c.through?.to === head && c.through.from === row.approved.head;
  return at(row.approved) || through || (at(row.started) && c.reviewed.includes(head));
}

/**
 * The person's By a yes to a refused push at `head` records that head on (By.head), so personAccepted holds: the approval, or else a
 * start whose full review read the head; null when neither may (the head is not the accepted head, or no person approved or
 * started the work). A head nobody accepted stays uncarried: the accepted head must already be `head`.
 */
function yesAccepts(row: ItemRow, head: string, reviewed: readonly string[]): "approved" | "started" | null {
  if (row.acceptedHead !== head) return null;
  const person = (b: ItemRow["approved"]): boolean => !!b && b.login !== AUTO_RULE;
  if (person(row.approved)) return "approved";
  return person(row.started) && reviewed.includes(head) ? "started" : null;
}

/**
 * The row with `head` recorded on the By a yes accepts it on (yesAccepts), or null when a yes accepts nothing. A yes by another
 * person than that By's takes the By over (their login, time and surface), so the record names who accepted the head; the same
 * person's By keeps its time. `by`: who answered; absent (a question only read, carriesOnYes), the By keeps its login.
 */
export function acceptedOnYes(row: ItemRow, head: string, reviewed: readonly string[], by?: By): ItemRow | null {
  // An answer in the automatic rule's name is no person's.
  const which = by?.login === AUTO_RULE ? null : yesAccepts(row, head, reviewed);
  if (!which) return null;
  const was = row[which]!;
  const { head: _sent, ...answerer } = by ?? was;
  return { ...row, [which]: { ...(by && by.login !== was.login ? answerer : was), head } };
}

/** Whether a person's yes, accepting the refused head (acceptedOnYes), would carry the PR where the refusal alone does not. */
export function carriesOnYes(row: ItemRow, task: Pick<Task, "headAtStart">, rule: "fork-workflows" | "cannot-push" | "push-denied", c: CarryCtx | null): boolean {
  const head = task.headAtStart;
  if (head === null) return false;
  const yes = acceptedOnYes(row, head, c?.reviewed ?? []);
  return yes !== null && carries(yes, task, rule, c);
}

/** The refusals that dropped work (DroppedWork.refused) and still hold: the PR is at the refused head, and AutoCraft still cannot push there. */
export function refusedHere(f: Facts): DroppedRefusal[] {
  const c = carryCtx(f);
  return c ? (f.row.droppedWork ?? []).flatMap((d) => (d.refused && refusedAt(f, d.refused, c) ? [d.refused] : [])) : [];
}

const refusedAt = (f: Facts, r: DroppedRefusal, c: CarryCtx): boolean => f.kind === "pr" && f.github.head === r.head && refusalLasts(r.why, c);

/** The refusal among them whose head a person's yes would accept and carry the PR at now, or null. */
export const carryOffered = (f: Facts): DroppedRefusal | null => refusedHere(f).find((r) => carriesOnYes(f.row, { headAtStart: r.head }, r.why, carryCtx(f))) ?? null;

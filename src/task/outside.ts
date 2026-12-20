// Outside findings in a fix-up (owner design, 2026-12-20): AutoCraft's reviews stay blind to other reviewers, but when a fix-up
// runs it lists the pull request's open outside findings beside its own parts: every unresolved review thread whose code is current
// and every review body by anyone but AutoCraft, bots and people alike, read live (src/task/review/discussion.ts outsideFindings).
// The session checks each one as a claim: it fixes a real one within the pull request's purpose, gives the reason with the file:line
// that shows it when it changes nothing, or makes it a follow-up when it is real but outside that purpose. The run's end adds each
// one it settled as an outside part (src/item/reduce.ts outsideEnds), which its fix-check checks with the fix-up's own parts, and a
// finding settled since its newest comment is not listed again. AutoCraft writes nothing in the outside threads themselves.
//
// The merge of an approved pull request waits for a reading of its open outside findings at its head (outside_reads): a fix task's
// listing, the planner's outside-read effect (src/effects/writers.ts) and the merge train's landing (src/merge/train/land.ts) store
// one. A finding there that is neither settled nor listed by a fix task at its newest comment is fresh: it starts a fix-up even when
// AutoCraft's own review planned nothing (src/item/next.ts), and a fresh one at the landing takes the PR out of its car. After
// OUTSIDE_ROUNDS_MAX such fix-ups on code AutoCraft's own fix-ups wrote since the approval, the next one changes no file for
// outside findings (TaskTrigger.outsideLast): each becomes a reason or a follow-up, and a blocking one asks a person.
import type { Db } from "../db/index.ts";
import type { ItemKey, Part } from "../item/contract.ts";
import type { Querier } from "../mirror.ts";
import { ghRepo } from "../owners.ts";
import { ownLoginTest } from "../github/identity.ts";
import { insertListedOutside, loadListedOutside, maxOutsideN, saveOutsideRead } from "../data/task/index.ts";
import { REVIEW_LENSES } from "../prompts/tasks.ts";
import { findingClassOf } from "./review/blocking-ask.ts";
import { OUTSIDE_QUERY, openFindings, type LivePr } from "./review/discussion.ts";
import { OUTSIDE_OUTCOMES, severityOf, type OutsideOutcome, type OutsidePart, type SessionReport, type Task } from "./contract.ts";
import type { InputDeps } from "./session.ts";

/** The fix-ups for outside findings on code AutoCraft's own fix-ups wrote since the approval, after which the next changes no file for them. */
export const OUTSIDE_ROUNDS_MAX = 2;

/**
 * The open outside findings (`open`, a reading's [{id, at}]) that start a fix-up: not settled on the item (settledBy) and not
 * listed by a fix task at their newest comment (`listedAt`: each finding's newest comment when a fix task last listed it).
 */
export const freshOutside = (open: readonly { id: string; at: string }[], parts: readonly Part[], listedAt: ReadonlyMap<string, string>): string[] => {
  const settled = settledBy(parts);
  return open.filter((f) => !settled(f.id, f.at) && listedAt.get(f.id) !== f.at).map((f) => f.id);
};

/**
 * The fix-ups for outside findings that count toward OUTSIDE_ROUNDS_MAX: the fix tasks that listed any (`listing`), created after
 * the approval (`approvedAt`), that started at a head one of AutoCraft's own tasks pushed after the approval.
 */
export function outsideRounds(tasks: readonly Pick<Task, "id" | "kind" | "createdAt" | "endedAt" | "headAtStart" | "pushedHead">[], listing: ReadonlySet<number>, approvedAt: string): number {
  const pushed = new Set(tasks.flatMap((t) => (t.pushedHead !== null && (t.endedAt ?? t.createdAt) >= approvedAt ? [t.pushedHead] : [])));
  return tasks.filter((t) => t.kind === "fix" && listing.has(t.id) && t.createdAt >= approvedAt && t.headAtStart !== null && pushed.has(t.headAtStart)).length;
}

/**
 * Reads a pull request's open outside findings live (OUTSIDE_QUERY) and stores the reading at the head GitHub gives (`head` when
 * it gives none): `ok` with the findings, or, when the read fails, the failures in a row at `head` with the error. A read GitHub's
 * rate limit held back is thrown, as `limits` says (src/github/unsent.ts isRateLimited), and counts no failure.
 */
export async function readOutside(db: Db, q: Querier, item: ItemKey, head: string, at: string, limits?: (e: unknown) => boolean): Promise<{ ok: true; head: string; open: { id: string; at: string }[] } | { ok: false; failures: number; error: string }> {
  let pr: LivePr | null | undefined;
  try {
    const res = (await q.query(OUTSIDE_QUERY, { ...ghRepo(item.repo), number: item.number })) as { repository?: { pullRequest?: LivePr | null } | null } | null;
    pr = res?.repository?.pullRequest;
    if (!pr) throw new Error("the pull request was not returned");
  } catch (e) {
    if (limits?.(e)) throw e;
    const error = String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 200);
    return { ok: false, failures: await saveOutsideRead(db, item, head, null, at), error };
  }
  const own = await ownLoginTest(db, item.repo);
  const open = openFindings(pr, own).map((f) => ({ id: f.id, at: f.at }));
  const now = pr.headRefOid ?? head;
  await saveOutsideRead(db, item, now, open, at);
  return { ok: true, head: now, open };
}

/** The characters of a not-changed reason kept on the part and in the record. */
export const OUTSIDE_REASON_CHARS = 1000;
/** The characters of a follow-up's title and body, in the session's own words, that its part and issue take. */
export const OUTSIDE_TITLE_CHARS = 120;
export const OUTSIDE_BODY_CHARS = 4000;

/**
 * Whether an outside finding (GitHub id `id`, newest comment at `at`) is settled on the item: an outside part of it is being made
 * (planned), or was given its outcome since that comment.
 */
export const settledBy = (parts: readonly Part[]) => (id: string, at: string): boolean =>
  parts.some((p) => p.outside?.id === id && (p.state === "planned" || p.outside.at >= at));

/**
 * The outside findings fix task `task` lists. A task lists once: its first run reads them live, keeps those not settled on the item,
 * numbers them after every part and outside finding the item has had, and records them (none at all is recorded too). Every later
 * run of the task, a try or a continuation of its session, lists what was recorded, so no run adds a finding its session never saw.
 * A read that fails lists none: it is logged, and the next fix-up lists them. The first run's read is also the PR's outside
 * reading at the task's head (saveOutsideRead), a failed one counted as such.
 */
export async function listOutside(db: Db, task: Task, inputs: Pick<InputDeps, "item" | "parts">, at: string): Promise<OutsidePart[]> {
  const listed = await loadListedOutside(db, task.id);
  if (listed) return listed;
  const parts = await inputs.parts(db, task.item);
  const head = task.headAtStart;
  const found = await inputs.item(db, task.item, { settled: settledBy(parts) }).then(async (r) => {
    const outside = r.outside ?? [];
    if (head) await saveOutsideRead(db, task.item, head, r.open ?? outside, at);
    return outside;
  }, async (e: unknown) => {
    console.error(`core: outside findings of ${task.item.repo}#${task.item.number} not read for task ${task.id}; it lists none: ${e instanceof Error ? e.message : String(e)}`);
    if (head) await saveOutsideRead(db, task.item, head, null, at);
    return [];
  });
  const first = found.length ? Math.max(0, ...parts.map((p) => p.n), await maxOutsideN(db, task.item)) + 1 : 0;
  const out = found.map((f, i) => ({ ...f, n: first + i }));
  await insertListedOutside(db, task.id, task.item, out, at);
  return out;
}

const OUTCOME_WORDS: Record<string, OutsideOutcome["outcome"]> = { fixed: "fixed", "not-changed": "not-changed", "not changed": "not-changed", "not_changed": "not-changed", "follow-up": "follow-up", "follow up": "follow-up", followup: "follow-up" };

/**
 * The outcome the report gives each listed outside part ("outside": [{"n", "outcome", "reason", "severity", "lens", "title",
 * "body", "blocking"}]): fixed, not-changed (only with a reason, cut to OUTSIDE_REASON_CHARS) or follow-up (only with a title, its
 * issue's title in the session's words, and its body, or the reason when it gives none; the finding's own text is never filed); a
 * lens only when it is one of the review's lenses. A follow-up's "blocking" names its blocking class (findingClassOf); a word that
 * names none keeps it blocking with no class, and none or null makes it not blocking. A part with no readable outcome is left out: it stays unsettled, and the next fix-up lists
 * it again.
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
    const title = outcome === "follow-up" && typeof o.title === "string" ? cutText(o.title.replace(/\s+/g, " ").trim(), OUTSIDE_TITLE_CHARS) : "";
    if (outcome === "follow-up" && !title) return [];
    const body = outcome === "follow-up" ? cutText((typeof o.body === "string" ? o.body.trim() : "") || reason, OUTSIDE_BODY_CHARS) : "";
    const cls = outcome === "follow-up" && typeof o.blocking === "string" && o.blocking.trim() ? findingClassOf(o.blocking) : null;
    const blocking = cls === null ? {} : { blocking: true as const, ...(cls && { class: cls }) };
    return [{ ...p, outcome, ...(reason && { reason }), ...(severity && { severity }), ...(lens && outcome !== "not-changed" && { lens }), ...(title && { title }), ...(body && { body }), ...blocking }];
  });
}

const cutText = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** Where an outside finding is, as the item history and the prompts name it. */
export const outsideWhere = (p: Pick<OutsidePart, "kind" | "login" | "file" | "line">): string =>
  `${p.kind === "thread" ? "review thread" : "review"} by ${p.login}${p.file ? ` on ${p.file}${p.line ? `:${p.line}` : ""}` : ""}`;

/** The lines the run's summary ends with: each listed outside part and its outcome, so the item history shows every one. */
export function outsideSummary(listed: readonly OutsidePart[], outcomes: readonly OutsideOutcome[]): string {
  if (!listed.length) return "";
  const by = new Map(outcomes.map((o) => [o.n, o]));
  const lines = listed.map((p) => {
    const o = by.get(p.n);
    const what = !o ? "no outcome given; listed again at the next fix-up" : o.outcome === "not-changed" ? `not changed: ${o.reason}` : o.outcome === "follow-up" ? `follow-up: ${o.title}` : "fixed";
    return `- ${p.n} (${outsideWhere(p)}): ${what}`;
  });
  return `Outside findings:\n${lines.join("\n")}`;
}

/** Each outcome a report can give an outside part, for the prompt. */
export const OUTSIDE_OUTCOME_LIST = OUTSIDE_OUTCOMES.join(", ");

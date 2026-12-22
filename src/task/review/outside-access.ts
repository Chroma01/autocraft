// Whose reviews and review threads count as outside findings (src/task/outside.ts). A finding starts a session that changes code, so
// only two kinds of author may raise one: a person whose write access to the repository is confirmed (freshWrite, never GitHub's
// author association), and a reviewer app on the operator's list (SETTINGS.outsideReviewApps). Everyone else's words count for
// nothing here, and so does an author whose access cannot be read.
import { readConfig, SETTINGS } from "../../data/control/index.ts";
import type { Db } from "../../db/index.ts";
import type { OutsideSource, Part } from "../../item/contract.ts";
import { freshWrite, type WriteCheck } from "../../remote/permission.ts";
import { t } from "../../i18n/index.ts";
import type { DiscussionEntry, OutsidePart } from "../contract.ts";
import { outsideAuthors, type Author, type LivePr } from "./discussion.ts";

/** Who may raise an outside finding: the login it is kept under and why it counts; null for an author who may not. */
export type OutsideAccess = (author: Author | undefined) => { login: string; access: "write" | "app" } | null;
export type CheckWrite = (db: Db, login: string, repo: string) => Promise<WriteCheck>;

/** Permission checks sent to GitHub at once. */
const CHECKS_AT_ONCE = 8;
const APP_SUFFIX = "[bot]";
/** An app's account is kept as GitHub's REST API names it, `<name>[bot]`, which no person's login can be. */
const appName = (login: string): string => login.toLowerCase().replace(/\[bot\]$/, "");

async function listedApps(db: Db): Promise<ReadonlySet<string>> {
  return new Set((await readConfig(db, [SETTINGS.outsideReviewApps.name])).outsideReviewApps.map(appName));
}

/** The logins of `logins` (lower case) whose write access to `repo` is confirmed, each checked once. A check that fails confirms nothing and throws nothing. */
async function writersOf(db: Db, repo: string, logins: Iterable<string>, check: CheckWrite): Promise<Set<string>> {
  const all = [...new Set([...logins].map((l) => l.toLowerCase()))];
  const out = new Set<string>();
  for (let i = 0; i < all.length; i += CHECKS_AT_ONCE) {
    await Promise.all(all.slice(i, i + CHECKS_AT_ONCE).map(async (login) => {
      const w = await check(db, login, repo).catch((e: unknown): WriteCheck => ({ kind: "unknown", why: e instanceof Error ? e.message : String(e) }));
      if (w.kind === "yes") out.add(login);
      else if (w.kind !== "no") console.log(`core: the review words of ${login} on ${repo} do not count as outside findings: ${w.why}`);
    }));
  }
  return out;
}

/** The access of the authors of `pr`'s open reviews and threads (OutsideAccess), from one check per login. */
export async function outsideAccess(db: Db, repo: string, pr: LivePr, own: (login: string | null) => boolean, check: CheckWrite = freshWrite): Promise<OutsideAccess> {
  const apps = await listedApps(db);
  const authors = outsideAuthors(pr, own);
  // Only GitHub's account type tells an app from a person; a name never does.
  const people = authors.flatMap((a) => (a?.login && a.__typename !== "Bot" ? [a.login] : []));
  const writers = await writersOf(db, repo, people, check);
  return (a) => {
    if (!a?.login) return null;
    if (a.__typename === "Bot") return apps.has(appName(a.login)) ? { login: `${appName(a.login)}${APP_SUFFIX}`, access: "app" } : null;
    return writers.has(a.login.toLowerCase()) ? { login: a.login, access: "write" } : null;
  };
}

/** The findings of a task's stored listing whose author may still raise one, checked again: a listing keeps no proof of access. */
export async function stillCounted(db: Db, repo: string, listed: readonly Omit<OutsidePart, "access">[], check: CheckWrite = freshWrite): Promise<OutsidePart[]> {
  if (!listed.length) return [];
  const apps = await listedApps(db);
  const isApp = (login: string): boolean => login.endsWith(APP_SUFFIX);
  const writers = await writersOf(db, repo, listed.flatMap((p) => (isApp(p.login) ? [] : [p.login])), check);
  return listed.flatMap((p): OutsidePart[] => (isApp(p.login) ? (apps.has(appName(p.login)) ? [{ ...p, access: "app" }] : [])
    : writers.has(p.login.toLowerCase()) ? [{ ...p, access: "write" }] : []));
}

/**
 * The discussion a fix-up and its check read: of the reviews and review threads, only the words of people with confirmed write
 * access (an app's are never in a discussion). A writer's reply in someone else's thread heads what is left of it. The pull
 * request's plain comments stay.
 */
export async function writersDiscussion(db: Db, repo: string, entries: readonly DiscussionEntry[], check: CheckWrite = freshWrite): Promise<DiscussionEntry[]> {
  const reviews = (e: DiscussionEntry): boolean => e.kind === "review" || e.kind === "thread";
  const writers = await writersOf(db, repo, entries.filter(reviews).flatMap((e) => [e.author, ...(e.replies ?? []).map((r) => r.author)]), check);
  return entries.flatMap((e): DiscussionEntry[] => {
    if (!reviews(e)) return [e];
    const { replies: all, ...head } = e;
    const said = [{ author: e.author, body: e.body }, ...(all ?? [])].filter((r) => writers.has(r.author.toLowerCase()));
    if (!said.length) return [];
    const [first, ...replies] = said;
    return [{ ...head, ...first!, ...(replies.length && { replies }) }];
  });
}

/** Whether an outside part without a confirmed author would still be worked on: planned, or a follow-up not filed yet. */
export const uncounted = (p: Pick<Part, "outside" | "state" | "filedAs">): p is typeof p & { outside: OutsideSource } =>
  p.outside !== undefined && p.outside.access === undefined && (p.state === "planned" || (p.state === "listed" && p.filedAs === undefined));

/**
 * The parts with each uncounted one dropped, with the reason: it is neither fixed nor filed and holds no merge. It settles nothing
 * (OutsideSource.unconfirmed), so a live read that confirms its author lists the finding again. The same array when none is. Pure.
 */
export function countedParts(parts: Part[], at: string): Part[] {
  if (!parts.some(uncounted)) return parts;
  return parts.map((p) => {
    if (!uncounted(p)) return p;
    const { recommended: _r, verify: _v, ...rest } = p;
    return { ...rest, blocking: false, state: "dropped", droppedAt: at, droppedWhy: t("{login}'s write access to the repository is not confirmed, so this finding does not count", { login: p.outside.login }), outside: { ...p.outside, unconfirmed: true } };
  });
}

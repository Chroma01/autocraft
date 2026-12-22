// The discussion of an item as a session's prompt shows it: comments, formal reviews with their state and, on a pull request,
// the unresolved review threads with path, line and latest replies, read live from GitHub in one query (a read, never a write).
// Our own posts, bots and one-line bot commands are left out. Maintainers' words are kept first within the budget, so neither a
// noisy bot nor a long thread can push out a maintainer's instruction. All text here is written by others and is untrusted.
import { isBotCommand, isBotLogin } from "../../github/bots.ts";
import { cleanBody } from "../../github/counted.ts";
import type { DiscussionEntry, OutsideFinding } from "../contract.ts";
import type { OutsideAccess } from "./outside-access.ts";

/** Characters kept of an entry by anyone but a maintainer, and of a thread's reply. */
export const ENTRY_CHARS = 2000;
/** A maintainer's entry is kept whole up to this many characters; a longer one keeps its start and its end. */
export const MAINT_ENTRY_CHARS = 12_000;
/** The budget of maintainers' entries, taken first, and of everyone else's. */
export const MAINT_TOTAL = 30_000;
export const OTHERS_TOTAL = 30_000;
/** The fewest characters a shortened maintainer entry keeps: less tells the model nothing. */
const MIN_SHORTENED = 600;
/** The mark between the start and the end of an entry too long to show whole. */
export const MIDDLE_CUT = "[middle left out for length]";
/** Associations GitHub gives a repository's maintainers. */
const MAINTAINER_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"];

export const DISCUSSION_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      author { login }
      headRefOid
      comments(last: 100) { nodes { author { login __typename } authorAssociation createdAt body } }
      reviews(last: 100) { nodes { id url author { login __typename } authorAssociation createdAt submittedAt body state } }
      reviewThreads(last: 100) { nodes { id isResolved isOutdated path line originalLine
        head: comments(first: 1) { nodes { id url author { login __typename } authorAssociation createdAt publishedAt body } }
        tail: comments(last: 3) { nodes { id author { login __typename } authorAssociation createdAt publishedAt body } } } }
    }
  }
}`;

/**
 * The part of DISCUSSION_QUERY outside findings come from (outsideFindings), with the PR's head: the merge's live read of them
 * (src/task/outside.ts readOutside).
 */
export const OUTSIDE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefOid
      reviews(last: 100) { nodes { id url author { login __typename } authorAssociation createdAt submittedAt body state } }
      reviewThreads(last: 100) { nodes { id isResolved isOutdated path line originalLine
        head: comments(first: 1) { nodes { id url author { login __typename } authorAssociation createdAt publishedAt body } }
        tail: comments(last: 3) { nodes { id author { login __typename } authorAssociation createdAt publishedAt body } } } }
    }
  }
}`;

export type Author = { login?: string; __typename?: string } | null;
type Node = { id?: string; url?: string; author?: Author; authorAssociation?: string; createdAt?: string; submittedAt?: string | null; publishedAt?: string | null; body?: string; state?: string };
type ThreadNode = { id?: string; isResolved?: boolean; isOutdated?: boolean; path?: string; line?: number | null; originalLine?: number | null; head?: { nodes?: Node[] }; tail?: { nodes?: Node[] } };
/** The pull request as DISCUSSION_QUERY returns it. */
export type LivePr = { author?: Author; headRefOid?: string; comments?: { nodes?: Node[] }; reviews?: { nodes?: Node[] }; reviewThreads?: { nodes?: ThreadNode[] } };

/** A comment or review as the mirror holds it. */
export type MirrorComment = { author: string | null; association: string | null; at: string | null; body: string | null; kind: string | null; state: string | null };

/** Who wrote what: our own logins, the item's author, and the dashboard's operators and maintainers. */
export type Writers = { own: (login: string | null) => boolean; itemAuthor: string | null; staff: ReadonlySet<string> };

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)} [cut]` : s);
/** Whole up to `n` characters; a longer text keeps its start and its end, where a request and its conclusion usually are. */
export const clipEnds = (s: string, n: number): string => {
  if (s.length <= n) return s;
  const half = Math.max(0, Math.floor((n - MIDDLE_CUT.length - 2) / 2));
  return `${s.slice(0, half)} ${MIDDLE_CUT} ${s.slice(s.length - half)}`;
};

/** Whether an entry by `login` is left out: ours, a bot's, or a one-line command to a bot. */
function leftOut(w: Writers, login: string | null, typename: string | undefined, body: string): boolean {
  return !login || w.own(login) || typename === "Bot" || isBotLogin(login) || isBotCommand(body);
}

function maintainerOf(w: Writers, login: string, association: string | null | undefined): boolean {
  return login !== w.itemAuthor && (MAINTAINER_ASSOCIATIONS.includes(association ?? "") || w.staff.has(login.toLowerCase()));
}

function entryOf(w: Writers, kind: "comment" | "review", login: string, association: string | null | undefined, at: string | null | undefined, raw: string | null | undefined, state?: string | null): DiscussionEntry | null {
  const body = cleanBody(raw);
  if (!body) return null;
  const maintainer = maintainerOf(w, login, association);
  return {
    author: login, at: at ?? "", body: maintainer ? clipEnds(body, MAINT_ENTRY_CHARS) : clip(body, ENTRY_CHARS),
    ...(kind === "review" && { kind, ...(state && { state }) }), ...(maintainer && { maintainer }),
  };
}

/** The entries of a pull request read with DISCUSSION_QUERY: comments, review bodies and unresolved threads; resolved threads are left out. */
export function liveEntries(pr: LivePr, w: Writers): DiscussionEntry[] {
  const out: DiscussionEntry[] = [];
  const push = (e: DiscussionEntry | null): void => { if (e) out.push(e); };
  for (const n of pr.comments?.nodes ?? []) {
    const login = n.author?.login ?? null;
    if (!leftOut(w, login, n.author?.__typename, n.body ?? "")) push(entryOf(w, "comment", login!, n.authorAssociation, n.createdAt, n.body));
  }
  for (const n of pr.reviews?.nodes ?? []) {
    const login = n.author?.login ?? null;
    if (!leftOut(w, login, n.author?.__typename, n.body ?? "")) push(entryOf(w, "review", login!, n.authorAssociation, n.createdAt, n.body, n.state));
  }
  for (const t of pr.reviewThreads?.nodes ?? []) {
    const first = t.head?.nodes?.[0];
    // A thread on one of AutoCraft's own inline review comments is the discussion of its replies: the first reply kept heads it.
    const c = first && first.author?.login && w.own(first.author.login)
      ? (t.tail?.nodes ?? []).find((r) => r.id !== first.id && !leftOut(w, r.author?.login ?? null, r.author?.__typename, r.body ?? ""))
      : first;
    const login = c?.author?.login ?? null;
    if (!c || t.isResolved || leftOut(w, login, c.author?.__typename, c.body ?? "")) continue;
    const head = entryOf(w, "comment", login!, c.authorAssociation, c.createdAt, c.body);
    if (!head) continue;
    const tail = (t.tail?.nodes ?? []).filter((r) => r.id !== c.id && !leftOut(w, r.author?.login ?? null, r.author?.__typename, r.body ?? ""))
      .map((r) => ({ author: r.author!.login!, body: clip(cleanBody(r.body), ENTRY_CHARS / 2), maintainer: maintainerOf(w, r.author!.login!, r.authorAssociation) }))
      .filter((r) => r.body);
    // A maintainer's reply in someone else's thread ranks the thread as their own entry would.
    const maintainer = head.maintainer === true || tail.some((r) => r.maintainer);
    out.push({
      ...head, kind: "thread", path: t.path ?? "", line: t.line ?? t.originalLine ?? null, ...(t.isOutdated && { outdated: true }),
      ...(tail.length && { replies: tail.map(({ author, body }) => ({ author, body })) }), ...(maintainer && { maintainer }),
    });
  }
  return out;
}

/** The most outside findings a fix-up lists at once, and the characters of all their texts; the rest wait for the next fix-up. */
export const OUTSIDE_MAX = 30;
export const OUTSIDE_TOTAL = OTHERS_TOTAL;

/**
 * The outside findings of a pull request read with DISCUSSION_QUERY or OUTSIDE_QUERY (src/task/outside.ts) that are not settled,
 * oldest first, cut to OUTSIDE_MAX and OUTSIDE_TOTAL. `settled(id, at)`: the finding was given an outcome since its newest comment
 * (or is being made), so it is not listed again.
 */
export function outsideFindings(pr: LivePr, own: (login: string | null) => boolean, access: OutsideAccess, settled: (id: string, at: string) => boolean): OutsideFinding[] {
  const out: OutsideFinding[] = [];
  let used = 0;
  for (const f of openFindings(pr, own, access).filter((x) => !settled(x.id, x.at)).sort((a, b) => a.at.localeCompare(b.at))) {
    if (out.length >= OUTSIDE_MAX || used + f.text.length > OUTSIDE_TOTAL) break;
    used += f.text.length;
    out.push(f);
  }
  return out;
}

/**
 * Every open outside finding of a pull request: every unresolved review thread whose code is current and every submitted review
 * body with text that was neither dismissed nor an approval, by an author who may raise one (`access`, src/task/review/outside-access.ts).
 * A thread AutoCraft's own comment opened is its own finding's discussion, not an outside one. `at`: its newest comment that counts;
 * `posted`: when that comment became visible, which for one written in a draft review is the review's submission, after `at`;
 * a reply by anyone else is left out of the text and moves nothing. Each text cut to ENTRY_CHARS (a reply to half that). All text
 * here is untrusted.
 */
export function openFindings(pr: LivePr, own: (login: string | null) => boolean, access: OutsideAccess): OutsideFinding[] {
  const found: OutsideFinding[] = [];
  for (const { node: r, text } of openReviews(pr, own)) {
    const by = access(r.author);
    if (by) found.push({ id: r.id!, kind: "review", ...by, url: r.url ?? null, at: r.createdAt!, posted: r.submittedAt ?? r.createdAt!, text: clip(text, ENTRY_CHARS) });
  }
  for (const { node: t, first, text: said, replies: all } of openThreads(pr, own)) {
    const by = access(first.author);
    if (!by) continue;
    const replies = all.flatMap((r) => { const from = access(r.author); return from ? [{ ...r, from: from.login }] : []; });
    const at = [first.createdAt!, ...replies.map((r) => r.createdAt ?? "")].sort().at(-1)!;
    const posted = [first, ...replies].map((r) => r.publishedAt ?? r.createdAt ?? "").sort().at(-1)!;
    const text = [clip(said, ENTRY_CHARS), ...replies.map((r) => `reply by ${r.from}: ${clip(cleanBody(r.body), ENTRY_CHARS / 2)}`)].join("\n");
    const line = t.line ?? t.originalLine ?? null;
    found.push({ id: t.id!, kind: "thread", ...by, url: first.url ?? null, at, posted, ...(t.path && { file: t.path }), ...(t.path && line && { line }), text });
  }
  return found;
}

/** The authors whose access openFindings asks for: of every open review and thread, and of the threads' replies. */
export const outsideAuthors = (pr: LivePr, own: (login: string | null) => boolean): Author[] => [
  ...openReviews(pr, own).map((r) => r.node.author ?? null),
  ...openThreads(pr, own).flatMap((t) => [t.first.author ?? null, ...t.replies.map((r) => r.author ?? null)]),
];

/** The submitted reviews with text that still stand, by anyone but AutoCraft. */
function openReviews(pr: LivePr, own: (login: string | null) => boolean): { node: Node; text: string }[] {
  const out: { node: Node; text: string }[] = [];
  const by = (n: Node): string | null => n.author?.login ?? null;
  // A reviewer's earlier review no longer stands once their latest one is an approval.
  const latest = new Map<string, { at: string; state: string | undefined }>();
  for (const r of pr.reviews?.nodes ?? []) {
    const login = by(r);
    if (!login || !r.createdAt || r.state === "PENDING") continue;
    const seen = latest.get(login);
    if (!seen || r.createdAt >= seen.at) latest.set(login, { at: r.createdAt, state: r.state });
  }
  for (const r of pr.reviews?.nodes ?? []) {
    const login = by(r), body = cleanBody(r.body);
    if (!r.id || !login || own(login) || !body || isBotCommand(body) || !r.createdAt || r.state === "DISMISSED" || r.state === "PENDING" || r.state === "APPROVED") continue;
    const last = latest.get(login);
    if (last && last.state === "APPROVED" && last.at > r.createdAt) continue;
    out.push({ node: r, text: body });
  }
  return out;
}

/** The unresolved review threads on current code that someone but AutoCraft opened, with the replies by anyone but AutoCraft. */
function openThreads(pr: LivePr, own: (login: string | null) => boolean): { node: ThreadNode; first: Node; text: string; replies: Node[] }[] {
  const out: { node: ThreadNode; first: Node; text: string; replies: Node[] }[] = [];
  for (const t of pr.reviewThreads?.nodes ?? []) {
    const first = t.head?.nodes?.[0];
    const login = first?.author?.login, body = cleanBody(first?.body);
    if (!t.id || t.isResolved || t.isOutdated || !first || !login || own(login) || !body || !first.createdAt) continue;
    out.push({ node: t, first, text: body, replies: (t.tail?.nodes ?? []).filter((r) => r.id !== first.id && !own(r.author?.login ?? null) && cleanBody(r.body)) });
  }
  return out;
}

/** The entries of an item as the mirror holds them (an issue has no review threads). */
export function mirrorEntries(rows: readonly MirrorComment[], w: Writers): DiscussionEntry[] {
  return rows.flatMap((r) => {
    if (leftOut(w, r.author, undefined, r.body ?? "")) return [];
    const e = entryOf(w, r.kind === "review" ? "review" : "comment", r.author!, r.association, r.at, r.body, r.state);
    return e ? [e] : [];
  });
}

const size = (e: DiscussionEntry): number => e.body.length + (e.path?.length ?? 0) + (e.replies?.reduce((t, r) => t + r.body.length + r.author.length, 0) ?? 0) + 40;
const RANK = { thread: 0, review: 1, comment: 2, note: 3 } as const;

/**
 * The entries kept within the budget, oldest first: maintainers' entries (and threads they wrote in) first, newest first within
 * MAINT_TOTAL, one that no longer fits keeping its start and end in the room left; then everyone else's, threads before reviews
 * before comments, newest first within OTHERS_TOTAL. What was left out is named in a closing note, so the model knows the
 * discussion is not whole.
 */
export function fitDiscussion(entries: readonly DiscussionEntry[], o: { maintTotal?: number; othersTotal?: number } = {}): DiscussionEntry[] {
  const order = entries.map((e, i) => ({ e, i })).sort((a, b) => RANK[a.e.kind ?? "comment"] - RANK[b.e.kind ?? "comment"] || b.e.at.localeCompare(a.e.at) || b.i - a.i);
  const kept = new Map<number, DiscussionEntry>();
  let cutMaint = 0;
  const fill = (part: typeof order, budget: number, shorten: boolean): void => {
    let used = 0;
    for (const { e, i } of part) {
      const n = size(e);
      if (used + n <= budget) { used += n; kept.set(i, e); continue; }
      const room = budget - used - (n - e.body.length);
      if (shorten && room >= MIN_SHORTENED) {
        const s = { ...e, body: clipEnds(e.body, room) };
        used += size(s);
        kept.set(i, s);
      } else if (shorten) cutMaint++;
    }
  };
  // An outdated thread's code has changed since; it does not outrank anyone's current words.
  const first = (e: DiscussionEntry): boolean => e.maintainer === true && !e.outdated;
  fill(order.filter((x) => first(x.e)), o.maintTotal ?? MAINT_TOTAL, true);
  fill(order.filter((x) => !first(x.e)), o.othersTotal ?? OTHERS_TOTAL, false);
  const out = entries.flatMap((_e, i) => (kept.has(i) ? [kept.get(i)!] : [])).sort((a, b) => a.at.localeCompare(b.at));
  const dropped = entries.length - out.length;
  if (dropped) {
    out.push({
      kind: "note", author: "", at: "",
      body: `${dropped} more ${dropped === 1 ? "entry was" : "entries were"} left out for length${cutMaint ? `, ${cutMaint} of them by a maintainer` : ""}; read the item with the item tools for the rest.`,
    });
  }
  return out;
}

/** One entry as a prompt shows it: a header naming its kind, author, time and place, then its text and a thread's replies. */
export function entryText(e: DiscussionEntry): string {
  if (e.kind === "note") return `--- note: ${e.body}`;
  const who = `${e.author}${e.maintainer ? " (maintainer)" : ""}`;
  const at = e.at ? ` at ${e.at.slice(0, 16)}` : "";
  const head = e.kind === "review" ? `--- review by ${who}${at}${e.state ? `: ${e.state}` : ""}`
    : e.kind === "thread" ? `--- review thread by ${who}${at} on ${e.path}${e.line ? `:${e.line}` : ""}${e.outdated ? " (outdated: the code changed since)" : ""}`
      : `--- comment by ${who}${at}`;
  const replies = (e.replies ?? []).map((r) => `  reply by ${r.author}: ${r.body.replace(/\n/g, "\n  ")}`);
  return [head, e.body, ...replies].join("\n");
}

// The issue as a session that plans or implements it reads it: the title and body as they were at the maintainer's command, and
// the comments that stood then. Anyone may edit their own issue or comment on it, so what comes after the command must not decide
// what is built. GitHub keeps every revision of a body and every rename, so the text at the command is read back from there: an
// edit made between the command and AutoCraft reading it is left out too.
import type { Db } from "../db/index.ts";
import type { ItemKey, ItemRow } from "../item/contract.ts";
import type { Command } from "../commands/contract.ts";
import { lastWorkCommandAt } from "../data/item/index.ts";
import { InfraError } from "../effects/infra.ts";
import { ownLoginTest } from "../github/identity.ts";
import { withoutBotBlocks } from "../itemtools/server/bot-text.ts";
import { ghNameOf, ownerOf } from "../owners.ts";
import type { RunEnd, SessionInput } from "./contract.ts";
import { fitDiscussion, mirrorEntries, type Author } from "./review/discussion.ts";
import { gh } from "./review/diff.ts";
import { writersOf, type CheckWrite } from "./review/outside-access.ts";
import { freshWrite } from "../remote/permission.ts";

export const ISSUE_HISTORY_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      title body lastEditedAt
      userContentEdits(first: 100) { totalCount nodes { editedAt deletedAt diff } }
      timelineItems(first: 100, itemTypes: [RENAMED_TITLE_EVENT]) { filteredCount nodes { ... on RenamedTitleEvent { createdAt previousTitle } } }
      comments(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { author { login __typename } createdAt lastEditedAt body } }
    }
  }
}`;

type LiveComment = { author: Author; createdAt: string; lastEditedAt: string | null; body: string };
/** An issue as ISSUE_HISTORY_QUERY returns it, with the comments of every page. An edit's `diff` is the whole body at that revision. */
export type LiveIssue = {
  title: string; body: string; lastEditedAt: string | null;
  userContentEdits: { totalCount: number; nodes: { editedAt: string; deletedAt: string | null; diff: string | null }[] };
  timelineItems: { filteredCount: number; nodes: { createdAt: string; previousTitle: string }[] };
  comments: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: LiveComment[] };
};

/** What goes on with the issue once a maintainer says its text of now is the one to work from. */
type GoesOn = { then: "implement" | "plan"; thenMerge: boolean; instruction: string | null };

/** GitHub no longer gives the issue's text at the command: a revision was deleted, or lies past the ones it lists. */
export class IssueTextUnreadError extends Error {
  readonly goesOn: GoesOn;
  constructor(goesOn: GoesOn) {
    super("The issue was edited after the command, and GitHub no longer gives its text at the command, so nothing was started.");
    this.goesOn = goesOn;
  }
}

/** The end of a run whose issue has no readable text at the command: a maintainer reads it as it is now, and their answer is the new command. */
export function issueTextUnreadEnd(e: IssueTextUnreadError): RunEnd {
  const { then, thenMerge, instruction } = e.goesOn;
  const again: Command[] = then === "plan" ? [{ word: "plan", ...(instruction?.trim() && { instructions: instruction.trim() }) }] : [{ word: "implement", thenMerge }];
  return {
    end: "outcome", outcome: "needs-decision",
    result: {
      summary: e.message,
      question: {
        kind: "decision", text: `${e.message} Read the issue as it is now: should AutoCraft ${then} it from that text?`, recommendation: again,
        options: [{ label: `${then === "plan" ? "Plan" : "Implement"} it from its text as it is now`, commands: again }, { label: "Backlog", commands: [{ word: "backlog" }] }],
      },
    },
  };
}

const second = (iso: string): number => Math.floor(Date.parse(iso) / 1000);

/**
 * The title and body at `at`, or as filed with none; null when GitHub's history does not give them. `changed`: the issue reads
 * otherwise now. GitHub gives times in whole seconds, so an edit in the command's own second counts as after it. Pure.
 */
export function issueTextAt(live: Omit<LiveIssue, "comments">, at: string | null): { title: string; body: string; changed: boolean } | null {
  const before = (iso: string): boolean => at !== null && second(iso) < second(at);
  let body = live.body;
  if (live.lastEditedAt !== null && !before(live.lastEditedAt)) {
    const { nodes, totalCount } = live.userContentEdits;
    const newest = nodes.toSorted((a, b) => Date.parse(b.editedAt) - Date.parse(a.editedAt));
    // With every revision listed, the oldest is the body as filed.
    const then = newest.find((e) => before(e.editedAt)) ?? (nodes.length >= totalCount ? newest.at(-1) : undefined);
    if (!then || then.deletedAt !== null || then.diff === null) return null;
    body = then.diff;
  }
  const { nodes: renames, filteredCount } = live.timelineItems;
  const renamed = renames.toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).find((r) => !before(r.createdAt));
  if (!renamed && renames.length < filteredCount) return null;
  const title = renamed?.previousTitle ?? live.title;
  return { title, body, changed: title !== live.title || body !== live.body };
}

/** The issue with its history and every comment, read live; a failed read is infra (layer github). */
async function liveIssue(item: ItemKey): Promise<LiveIssue> {
  const { repo, number } = item;
  let issue: LiveIssue | null = null;
  for (let after: string | null = null; ;) {
    const r = await gh(["api", "graphql", "-f", `query=${ISSUE_HISTORY_QUERY}`, "-f", `owner=${ownerOf(repo)}`, "-f", `name=${ghNameOf(repo)}`, "-F", `number=${number}`, ...(after ? ["-f", `after=${after}`] : [])]);
    if (r.code !== 0) throw new InfraError("github", `the history of ${repo}#${number} could not be read: ${r.err.trim().split("\n")[0] || `gh exited ${r.code}`}`);
    const page: LiveIssue | null | undefined = (JSON.parse(r.out) as { data?: { repository?: { issue?: LiveIssue | null } | null } }).data?.repository?.issue;
    if (!page) throw new InfraError("github", `the history of ${repo}#${number} was not returned`);
    if (issue) issue.comments.nodes.push(...page.comments.nodes);
    else issue = page;
    after = page.comments.pageInfo.hasNextPage ? page.comments.pageInfo.endCursor : null;
    if (!after) return issue;
  }
}

/**
 * The issue as it was at the newest command or answer by which a person has it planned or implemented; as filed when nobody read
 * it first (an automatic start). A comment by someone without confirmed write access is given only when it was written and last
 * edited before then, and only the comments of people with that access are marked as a maintainer's.
 */
export async function pinnedIssue(db: Db, item: ItemKey, row: Pick<ItemRow, "approved"> | null, then: GoesOn["then"], instruction: string | null, o: { live?: LiveIssue; check?: CheckWrite } = {}): Promise<SessionInput["item"]> {
  const [live, at, own] = await Promise.all([o.live ?? liveIssue(item), lastWorkCommandAt(db, item), ownLoginTest(db, item.repo)]);
  const text = issueTextAt(live, at);
  if (!text) throw new IssueTextUnreadError({ then, thenMerge: !!row?.approved, instruction });
  const people = live.comments.nodes.filter((c) => c.author?.login && c.author.__typename !== "Bot");
  const staff = await writersOf(db, item.repo, people.map((c) => c.author!.login!), o.check ?? freshWrite);
  const stood = people.filter((c) => staff.has(c.author!.login!.toLowerCase()) || (at !== null && second(c.lastEditedAt ?? c.createdAt) < second(at)));
  const entries = mirrorEntries(stood.map((c) => ({ author: c.author!.login!, association: null, at: c.createdAt, body: c.body, kind: "comment", state: null })), { own, itemAuthor: null, staff });
  return { title: text.title, body: withoutBotBlocks(text.body), comments: fitDiscussion(entries), ...(text.changed && { changed: true as const }) };
}

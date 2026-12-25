// Reads PRs completely: all of one, or unknown. A part that could not be read must not look like "no hold" or "no change asked for".
import { AUTO_RULE } from "../item/contract.ts";
import { freshWrites } from "../remote/permission.ts";
import { graph, type Reach } from "./ask.ts";
import { known, unknown } from "./git.ts";
import type { Rows } from "./io.ts";
import type { Answer, Entry, PrRead } from "./types.ts";

type Node = {
  state: string; isDraft: boolean; baseRefName: string; headRefOid: string; updatedAt: string;
  asked: { nodes: ({ state: string; submittedAt: string | null; author: { login: string; __typename: string } | null } | null)[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } | null;
};
/** One page of the reviews of a PR that stand. */
export const reviews = (after: string | null) =>
  `asked: latestOpinionatedReviews(first: 100, writersOnly: true${after ? `, after: ${JSON.stringify(after)}` : ""}) { nodes { state submittedAt author { login __typename } } pageInfo { hasNextPage endCursor } }`;
const FIELDS = `{ state isDraft baseRefName headRefOid updatedAt ${reviews(null)} }`;
/** The part of a query that reads one PR. */
export const pullPart = (pr: number): string => `pullRequest(number: ${pr}) ${FIELDS}`;
const STATES: Record<string, PrRead["state"]> = { OPEN: "open", CLOSED: "closed", MERGED: "merged" };

/** The newest update GitHub has shown of each PR, so that an answer from a copy that lags is known to be old. */
const newest = new Map<string, number>();

/** Reads the further pages of reviews of the PRs that have more than one, all PRs together. */
async function restOfReviews(reach: Reach, nodes: Map<string, Answer<Node>>): Promise<void> {
  for (;;) {
    const more = [...nodes].flatMap(([alias, got]): [string, string][] => {
      const page = got.is === "known" ? got.value.asked?.pageInfo : undefined;
      return page?.hasNextPage && page.endCursor ? [[alias, `pullRequest(number: ${alias.slice(1)}) { ${reviews(page.endCursor)} }`]] : [];
    });
    if (!more.length) return;
    for (const [alias, page] of await graph<Pick<Node, "asked">>(reach, new Map(more))) {
      const before = nodes.get(alias)!;
      if (before.is !== "known") continue;
      nodes.set(alias, page.is !== "known" ? page : !page.value.asked ? unknown("a page of its reviews is missing in GitHub's answer")
        : known({ ...before.value, asked: { nodes: [...before.value.asked!.nodes, ...page.value.asked.nodes], pageInfo: page.value.asked.pageInfo } }));
    }
  }
}

function changesRequested(node: Node): PrRead["changesRequested"] | undefined {
  if (!node.asked || node.asked.pageInfo.hasNextPage) return undefined;
  let last: NonNullable<PrRead["changesRequested"]> | null = null;
  for (const review of node.asked.nodes) {
    if (!review) return undefined;
    const at = Date.parse(review.submittedAt ?? "");
    // A bot's finding is a finding, not a person who asks for changes.
    if (review.state !== "CHANGES_REQUESTED" || review.author?.__typename === "Bot") continue;
    if (Number.isNaN(at)) return undefined;
    if (!last || at > last.at) last = { by: review.author?.login ?? "ghost", at };
  }
  return last;
}

/** One complete read of the PR of each entry. `head`: the default branch, for whether it has the commit already. */
export async function readPulls(reach: Reach, rows: Rows, entries: readonly Entry[], head: Answer<{ sha: string }>, now: number): Promise<Map<number, Answer<PrRead>>> {
  const answers = new Map<number, Answer<PrRead>>();
  if (!entries.length) return answers;
  const { git } = reach;
  const people = [...new Set(entries.map((entry) => entry.approval.by).filter((login) => login !== AUTO_RULE))];
  const shas = [...new Set(entries.map((entry) => entry.sha))];
  // Its age counts from the question to GitHub, not from the start of the step that asks it.
  const at = reach.now?.() ?? now;
  const [nodes, writers, have] = await Promise.all([
    graph<Node>(reach, new Map(entries.map((entry) => [`p${entry.pr}`, pullPart(entry.pr)]))),
    freshWrites(reach.db, people, git.repo, reach.permission).catch((error: unknown) => String(error)),
    git.have(shas),
  ]);
  await restOfReviews(reach, nodes);
  const landed = head.is === "known" ? await git.among(head.value.sha, shas.filter((sha) => have.get(sha)?.is === "known")) : head;
  const headSha = head.is === "known" ? head.value.sha : null;
  for (const entry of entries) {
    const got = nodes.get(`p${entry.pr}`) ?? unknown("not read");
    if (got.is !== "known") { answers.set(entry.id, got); continue; }
    const node = got.value;
    const key = `${git.repo}#${entry.pr}`;
    const updated = Date.parse(node.updatedAt);
    const [state, changes, standing] = [STATES[node.state], changesRequested(node), rows.standing[entry.id]];
    const access = typeof writers === "string" ? { kind: "unknown", why: writers } as const : writers.get(entry.approval.by.toLowerCase());
    const exists = have.get(entry.sha)!;
    const missing = Object.entries({ state: !state, reviews: changes === undefined, "update time": Number.isNaN(updated), "draft mark": typeof node.isDraft !== "boolean", base: !node.baseRefName, head: !node.headRefOid }).flatMap(([part, gone]) => (gone ? [part] : []));
    if (!state || changes === undefined || missing.length) answers.set(entry.id, unknown(`GitHub's answer on PR ${entry.pr} lacks its ${missing.join(", ")}`));
    else if (updated < (newest.get(key) ?? 0)) answers.set(entry.id, unknown(`GitHub's answer on PR ${entry.pr} is older than what we know`));
    else if (!standing) answers.set(entry.id, unknown(`AutoCraft's own state of PR ${entry.pr} is not known`));
    else if (entry.approval.by !== AUTO_RULE && access?.kind !== "yes" && access?.kind !== "no") answers.set(entry.id, unknown(`whether ${entry.approval.by} may write is not known: ${access?.why ?? "no answer"}`));
    else {
      newest.set(key, updated);
      const { newer } = standing;
      const inDefault: Answer<boolean> = landed.is === "known" ? (exists.is === "known" ? known(landed.value.has(entry.sha)) : unknown("the commit is not here")) : landed;
      answers.set(entry.id, known({
        at, state, draft: node.isDraft, base: node.baseRefName, head: node.headRefOid, hold: standing.hold, changesRequested: changes,
        approval: standing.approval === "stands" && access?.kind === "no" ? "approver lost access" : standing.approval,
        newerApproval: newer === null ? null : { sha: newer, containsThis: await git.contains(newer, entry.sha) },
        commitExists: exists.is === "known" ? known(true) : exists.is === "refused" ? known(false) : exists,
        inDefault, onHead: headSha, without: inDefault.is === "known" && !inDefault.value ? headSha : rows.reads[entry.id]?.without ?? null,
      }));
    }
  }
  return answers;
}

// Who a car's merge commits name as author: the person who put the PR in the merge queue, under their GitHub noreply address so
// GitHub links the commit to their account. AutoCraft commits it and is its co-author (src/merge/train/build.ts, src/train/build.ts).
import * as access from "../../data/access/index.ts";
import type { Db } from "../../db/index.ts";
import type { Waiting } from "./types.ts";

export type Author = { name: string; email: string };

/** The commit author an access row stands for; undefined when there is none or it is bound to no GitHub id. */
export const authorOf = (row: access.AccessRow | undefined): Author | undefined =>
  row && row.github_id !== null && row.github_id !== undefined ? { name: row.login, email: `${Number(row.github_id)}+${row.login}@users.noreply.github.com` } : undefined;

/** The trailer that names AutoCraft beside another author of a merge commit it makes; empty when it is the author itself. */
export const coAuthorTrailer = (author: Author | undefined, who: Author): string => (author && author.email !== who.email ? `Co-authored-by: ${who.name} <${who.email}>` : "");

/**
 * By PR number, the author of the merge commit of each queued PR at its queued head: its approver, when their access row is bound to a GitHub id. A PR the
 * automatic merge rule approved (no approver), or an approver with no bound id, has none and its merge commit is AutoCraft's alone.
 * `known`: the approvers' access rows, read already.
 */
export async function queueAuthors(db: Db, queue: readonly Waiting[], known?: ReadonlyMap<string, access.AccessRow>): Promise<Map<number, Author & { head: string }>> {
  const rows = known ?? await access.loadAccess(db, [...new Set(queue.flatMap((w) => (w.approver ? [w.approver] : [])))]);
  const out = new Map<number, Author & { head: string }>();
  for (const w of queue) {
    const author = w.approver ? authorOf(rows.get(w.approver.toLowerCase())) : undefined;
    if (author) out.set(w.item.number, { head: w.head, ...author });
  }
  return out;
}

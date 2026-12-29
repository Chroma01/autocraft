// What may merge into which base: the default branch only.
import { applyLocal, loadRepos } from "../data/mirror/index.ts";
import type { Db } from "../db/index.ts";

async function defaultBranchOf(db: Db, repo: string): Promise<string | null> {
  return (await loadRepos(db, { names: [repo] })).get(repo)?.default_branch ?? null;
}

/** Why a PR may not merge into its current base, or null: it merges into the default branch only. */
export async function baseRefusal(db: Db, repo: string, liveBase: string): Promise<string | null> {
  const main = await defaultBranchOf(db, repo);
  return main && liveBase !== main ? `the base branch is ${liveBase}, not the default branch ${main}` : null;
}

/**
 * A live read at `head` found the PR on the base branch `to` where the mirror had `from`: the mirror takes it, unless it holds another
 * than `from` by now (a retarget read since). With the base, the item's read time moves forward to `startedAt`, when that live read
 * started, so a sync read that started before it and is saved later is dropped whole, as saveItems drops any older read, and does not
 * bring `from` back.
 */
export async function recordLiveBase(db: Db, item: { repo: string; number: number }, head: string, { from, to }: { from: string; to: string }, startedAt: Date): Promise<void> {
  await applyLocal(db, [{ kind: "base", repo: item.repo, number: item.number, baseRef: to, from, head, by: "github", readAt: startedAt.toISOString().replace(/\.\d+Z$/, "Z") }]);
}

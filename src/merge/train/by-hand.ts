// Car members merged by hand on GitHub at exactly their car head, in a repo that does not require up-to-date branches (PassCtx.byHand):
// their change is on the default branch already, so a car whose CI started keeps them, its CI and its place, and lands the others.
// The landing makes no write, event or merge record for them.
//
// What the car's merge onto the default branch does with such a change:
// - Merged with a merge commit: the default branch holds the PR's head, which the car's tip holds too. Git merges from there, so the
//   change counts as applied on both sides, and what the default branch did to it later stays.
// - Squashed or rebased: the default branch holds the change under other commits, so git sees it made twice since the car's base. The
//   same lines on both sides merge cleanly. Lines a later commit changed again conflict, and the car is rebuilt. Lines a later commit
//   put back as they were at the car's base look unchanged there, and a plain merge would bring the PR's change back.
// `landingTree` finds that last case: it merges again with the default branch marked as holding the PR's head, as a merge commit
// would have left it. Only when both merges give one tree does the car land; else it is rebuilt on the default branch.
import { loadItems, refKey } from "../../data/mirror/index.ts";
import { branchOf } from "../../github/fork.ts";
import type { BatchGit } from "../batch-git.ts";
import type { Car, CarMember, PassCtx, Train } from "./types.ts";

/** Whether car member `m` was merged by hand at its car head (PassCtx.byHand). */
export const mergedByHand = (ctx: Pick<PassCtx, "byHand">, m: Pick<CarMember, "number" | "head">): boolean => ctx.byHand?.get(m.number) === m.head;

/** Whether every member of `car` was merged by hand: it has nothing left to land. */
export const allByHand = (ctx: Pick<PassCtx, "byHand">, car: Pick<Car, "members">): boolean => car.members.length > 0 && car.members.every((m) => mergedByHand(ctx, m));

/** Car `car` with only the members it still lands; itself when it has none merged by hand, or no other. */
export function landingPart(ctx: Pick<PassCtx, "byHand">, car: Car): Car {
  const members = car.members.filter((m) => !mergedByHand(ctx, m));
  return !members.length || members.length === car.members.length ? car : { ...car, members };
}

/**
 * Whether car `car` may keep member `m` once it was merged by hand. Not when the car holds work of AutoCraft's for a PR's own landing,
 * whose post-merge review covers it: a resolution of `m`, or a CI fix (Car.carFixes; whose it is cannot be told, a merged PR's fix rows
 * are gone). The PR then leaves its car as any other that left the queue.
 */
export const mayStay = (car: Pick<Car, "carFixes">, m: Pick<CarMember, "resolved">): boolean => !car.carFixes.length && !m.resolved;

/** The members of the train's cars merged on GitHub into `branch` at their car heads (mayStay), by number, from the mirror. At most 1 read. */
export async function loadMergedByHand(ctx: PassCtx, train: Train, branch: string): Promise<Map<number, string>> {
  const queued = new Map(ctx.queue.map((w) => [w.item.number, w.head]));
  const left = train.cars.flatMap((c) => c.members.filter((m) => mayStay(c, m) && queued.get(m.number) !== m.head && ctx.paused?.get(m.number) !== m.head && ctx.riding?.get(m.number)?.head !== m.head));
  return new Map((await mergedInMirror(ctx, left, branch)).map((m) => [m.number, m.head]));
}

/** Those of `members` the mirror shows merged into `branch` at their car heads. 1 read, none for no members. */
export async function mergedInMirror(ctx: PassCtx, members: readonly CarMember[], branch: string): Promise<CarMember[]> {
  if (!members.length) return [];
  const prs = await loadItems(ctx.db, members.map((m) => ({ repo: ctx.repo, number: m.number })), "pr");
  return members.filter((m) => {
    const pr = prs.get(refKey(ctx.repo, m.number));
    return pr?.state === "MERGED" && pr.head_oid === m.head && pr.base_ref === branch;
  });
}

/**
 * Whether the default branch, read now, is no longer at `head`: a PR merged by hand after the pass read `head` is not on it, which says
 * nothing against its car. The next pass reads the new head. A head that cannot be read now counts as moved.
 */
export async function movedOffHead(ctx: PassCtx, head: string): Promise<boolean> {
  return await ctx.deps.mainHead(ctx.repo, await branchOf(ctx.db, ctx.repo)).catch(() => null) !== head;
}

/**
 * The tree of merging car tip `tip` onto the default branch at `main`, or null when it must not land there: the two conflict, or for
 * a member of `byHand` the merge would undo a later change of the default branch, or bring in a change that is not on it (see the
 * header). Throws when git cannot tell.
 */
export async function landingTree(git: BatchGit, main: string, tip: string, byHand: readonly CarMember[]): Promise<string | null> {
  const tree = await git.mergeTree(main, tip);
  if (tree === null) return null;
  const holds = async (head: string, commit: string): Promise<boolean> => {
    const r = await git.git(["merge-base", "--is-ancestor", head, commit]);
    if (r.code > 1) throw new Error(`the ancestry of ${head.slice(0, 7)} could not be read: ${r.stderr.replace(/\s+/g, " ").trim().slice(0, 160)}`);
    return r.code === 0;
  };
  const squashed: string[] = [];
  for (const m of byHand) {
    if (await holds(m.head, main)) continue;
    // The second merge below starts from the head only when the tip holds it.
    if (!await holds(m.head, tip)) return null;
    squashed.push(m.head);
  }
  if (!squashed.length) return tree;
  const parents = [main, ...squashed];
  const marked = await git.mergeCommit(`${main}^{tree}`, parents, "The default branch, holding the pull requests merged by hand", { name: "merge-train", email: "merge-train@localhost" }, await git.fixedDate(parents));
  return await git.mergeTree(marked, tip) === tree ? tree : null;
}

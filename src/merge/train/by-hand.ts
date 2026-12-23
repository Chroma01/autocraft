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
import { carFixesByIds } from "../../data/landing/index.ts";
import { loadItems, refKey } from "../../data/mirror/index.ts";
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
 * The members of the train's cars merged on GitHub into `branch` at their car heads, by number, from the mirror. Only members out of
 * the merge queue are read, all in one wave. One whose AutoCraft CI fix is in its car (Car.carFixes) is left out: that fix was made
 * for the PR's own landing, so the PR leaves its car as any other that left the queue.
 */
export async function loadMergedByHand(ctx: PassCtx, train: Train, branch: string): Promise<Map<number, string>> {
  const queued = new Map(ctx.queue.map((w) => [w.item.number, w.head]));
  const out = new Map<number, string>();
  const left = train.cars.flatMap((c) => c.members.filter((m) => queued.get(m.number) !== m.head && ctx.paused?.get(m.number) !== m.head));
  if (!left.length) return out;
  const fixes = train.cars.flatMap((c) => c.carFixes);
  const [prs, fixed] = await ctx.db.together(() => Promise.all([
    loadItems(ctx.db, left.map((m) => ({ repo: ctx.repo, number: m.number })), "pr"), carFixesByIds(ctx.db, fixes),
  ]));
  const withFix = new Set(fixed.map((f) => f.number));
  for (const m of left) {
    const pr = prs.get(refKey(ctx.repo, m.number));
    if (pr?.state === "MERGED" && pr.head_oid === m.head && pr.base_ref === branch && !withFix.has(m.number)) out.set(m.number, m.head);
  }
  return out;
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

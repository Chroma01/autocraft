// The commits a pass reads in its clone. Each process may have clones of its own, so the clone may be new, or another process built the
// car: what is missing is brought in before a car is judged or rebuilt on it. git shows a missing commit only as a command that failed,
// which a trace would read as a PR that changed nothing.
import { haveCommit, haveGithubCommit } from "../../build/clone-commit.ts";
import { JobEndedError } from "../../runner/job-scope.ts";
import type { Car, PassCtx } from "./types.ts";

/** git, the network or the store of kept commits failed on a red car's commits. That says nothing about the car: it waits for the next pass. */
export class CarUnreadError extends Error {
  constructor(cause: unknown) {
    super(String((cause as Error)?.message ?? cause).replace(/\s+/g, " ").slice(0, 200), { cause });
    this.name = "CarUnreadError";
  }
}

/** `work`, a red car's git reads, its failure thrown as CarUnreadError. */
export async function readingCar<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    if (e instanceof JobEndedError || e instanceof CarUnreadError) throw e;
    throw new CarUnreadError(e);
  }
}

/** The build's `haveBase` (build.ts): a base the clone lacks may be a car's tip that only the database or a branch on GitHub holds. */
export const baseLookup = (ctx: PassCtx) => (sha: string): Promise<boolean> => haveCommit(ctx.db, ctx.git, ctx.repo, sha);

/**
 * Brings the tip, base and members' heads of each of `cars` into the clone where it lacks them. The tip comes first, from the branch it
 * was pushed to: its history holds the others. A clone that has them all costs one git process, and the database is asked only for a tip
 * or a base GitHub's branch did not bring. A commit that is nowhere any more is logged and left out. Throws CarUnreadError when a
 * commit could not be read or fetched.
 */
export async function haveCars(ctx: PassCtx, cars: readonly Car[]): Promise<void> {
  await readingCar(async () => {
    const lacks = new Set(await ctx.git.missing(cars.flatMap((c) => [c.tip, c.base, ...c.members.map((m) => m.head)])));
    if (!lacks.size) return;
    const gone = new Set<string>();
    for (const c of cars) {
      if (lacks.has(c.tip) && !await ctx.git.haveCar({ id: c.id, commit_sha: c.tip, branch: c.branch, fork: c.fork }) && !await baseLookup(ctx)(c.tip)) gone.add(c.tip);
      if (lacks.has(c.base) && !await baseLookup(ctx)(c.base)) gone.add(c.base);
      for (const m of c.members) if (lacks.has(m.head) && !await haveGithubCommit(ctx.git, ctx.repo, m.head)) gone.add(m.head);
    }
    if (gone.size) ctx.log(`merge ${ctx.repo}: ${[...gone].map((s) => s.slice(0, 7)).join(", ")} of ${cars.map((c) => c.branch).join(", ")} can be fetched from nowhere any more; the cars are read without`);
  });
}

/** Brings the commit a red car's rebuild starts from into the clone, before the car's verdict is recorded. Throws CarUnreadError when it cannot. */
export async function haveRebuildBase(ctx: PassCtx, base: string): Promise<void> {
  await readingCar(async () => {
    if ((await ctx.git.missing([base])).length && !await baseLookup(ctx)(base)) throw new Error(`the car base ${base.slice(0, 7)} can be fetched from nowhere any more`);
  });
}

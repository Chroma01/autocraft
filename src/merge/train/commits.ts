// The commits a pass reads in its clone. Each process may have clones of its own, so the clone may be new, or another process built the
// car: what is missing is brought in before a car is judged or rebuilt on it. git shows a missing commit only as a command that failed,
// which a trace would read as a PR that changed nothing.
//
// When git, the network or the store of kept commits fails on a car's commits, that says nothing about the car: it waits for the next
// pass (CarUnreadError), at most redHoldMs from the first such pass (TrainMarks `unread`). After that it is handled without what
// could not be read.
import { haveCommit, haveGithubCommit } from "../../build/clone-commit.ts";
import { loadUnpushedAll } from "../../data/build/index.ts";
import { saveTrainMarks } from "../../data/merge/index.ts";
import { JobEndedError } from "../../runner/job-scope.ts";
import { redHoldMs } from "./outside.ts";
import type { Car, CarCiReading, PassCtx, Train } from "./types.ts";

/** The commits of car `car` (its id) could not be read or fetched: it waits for the next pass. */
export class CarUnreadError extends Error {
  readonly car: number;
  constructor(car: number, cause: unknown) {
    super(textOf(cause), { cause });
    this.name = "CarUnreadError";
    this.car = car;
  }
}
const textOf = (e: unknown): string => String((e as Error)?.message ?? e).replace(/\s+/g, " ").slice(0, 200);
const short = (sha: string): string => sha.slice(0, 7);

/** `work`, git reads car `car` waits for. A failure throws CarUnreadError while the car may wait, and gives `otherwise` after. */
export async function readingCar<T>(ctx: PassCtx, car: Car, otherwise: T, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    if (e instanceof JobEndedError) throw e;
    if (!await waitedLong(ctx, car)) throw new CarUnreadError(car.id, e);
    ctx.log(`  ${car.branch}: its commits could not be read for too long; it is handled without: ${textOf(e)}`);
    return otherwise;
  }
}

/** Notes that car `car` could not be read in this pass: whether it waited as long as it may. */
async function waitedLong(ctx: PassCtx, car: Car): Promise<boolean> {
  if (!ctx.marks) return false;
  const unread = (ctx.marks.unread ??= {}), now = ctx.now.toISOString();
  const had = unread[car.id];
  unread[car.id] = { since: had?.since ?? now, at: now };
  if (had) return ctx.now.getTime() - Date.parse(had.since) >= redHoldMs(ctx.params.ciMs);
  if (!ctx.dryRun) await saveTrainMarks(ctx.db, ctx.repo, ctx.marks, now);
  return false;
}

/**
 * Ends the waits of the cars that left the train, of those whose CI reads other than failed, and of `red`, whose turn this pass was; not
 * of one this pass failed to read. A car with no reading (one not started, or whose read failed) keeps its wait.
 */
export async function forgetUnread(ctx: PassCtx, train: Train, readings: ReadonlyMap<number, CarCiReading>, red: Car | undefined): Promise<void> {
  const unread = ctx.marks?.unread, now = ctx.now.toISOString();
  if (!unread) return;
  const over = Object.entries(unread).filter(([key, u]) => {
    const id = Number(key), state = readings.get(id)?.state;
    return !train.cars.some((c) => c.id === id) || (u.at !== now && (id === red?.id || (state !== undefined && state !== "failed")));
  });
  if (!over.length) return;
  for (const [id] of over) delete unread[id];
  if (!ctx.dryRun) await saveTrainMarks(ctx.db, ctx.repo, ctx.marks!, now);
}

/** The build's `haveBase` (build.ts): a base the clone lacks may be a car's tip that only the database or a branch on GitHub holds. */
export const baseLookup = (ctx: PassCtx) => (sha: string): Promise<boolean> => haveCommit(ctx.db, ctx.git, ctx.repo, sha);

/** Fetches car `c`'s tip from the branch it was pushed to, when the clone lacks it; false also when the fetch failed. */
const tipFromBranch = (ctx: PassCtx, c: Car): Promise<boolean> => ctx.git.haveCar({ id: c.id, commit_sha: c.tip, branch: c.branch, fork: c.fork });

/** Whether car `c`'s tip, which its branch did not give, can be had at all. Throws when a fetch failed, which does not show it is gone. */
async function tipElsewhere(ctx: PassCtx, c: Car, known?: Parameters<typeof haveCommit>[4]): Promise<boolean> {
  if (await haveCommit(ctx.db, ctx.git, ctx.repo, c.tip, known)) return true;
  const kept = await ctx.git.keptCommit(c.tip, c.fork ?? undefined, c.branch);
  if (kept === "unknown") throw new Error(`the tip ${short(c.tip)} of ${c.branch} could not be fetched`);
  return kept === "kept";
}

/**
 * Brings the tip, base and members' heads of each of `cars` into the clone where it lacks them, for car `car` (readingCar). The tip
 * comes first, from the branch it was pushed to: its history holds the others. A clone that has them all costs one git process, and the
 * database is read, once for all cars, only for tips and bases no branch brought. Returns the commits that are nowhere any more, or
 * null when they could not be read for too long.
 */
export async function haveCars(ctx: PassCtx, car: Car, cars: readonly Car[] = [car]): Promise<ReadonlySet<string> | null> {
  return await readingCar(ctx, car, null, async () => {
    const all = cars.flatMap((c) => [c.tip, c.base, ...c.members.map((m) => m.head)]);
    const gone = new Set<string>();
    let lacks = new Set(await ctx.git.missing(all));
    if (!lacks.size) return gone;
    for (const c of cars) if (lacks.has(c.tip)) await tipFromBranch(ctx, c);
    lacks = new Set(await ctx.git.missing(all));
    if (!lacks.size) return gone;
    const own = cars.flatMap((c) => [c.tip, c.base]).filter((s) => lacks.has(s));
    const known = own.length ? await loadUnpushedAll(ctx.db, ctx.repo, own) : new Map<string, null>();
    for (const c of cars) {
      if (lacks.has(c.tip) && !await tipElsewhere(ctx, c, known)) gone.add(c.tip);
      if (lacks.has(c.base) && !await haveCommit(ctx.db, ctx.git, ctx.repo, c.base, known)) gone.add(c.base);
      for (const m of c.members) if (lacks.has(m.head) && !await haveGithubCommit(ctx.git, ctx.repo, m.head)) gone.add(m.head);
    }
    if (gone.size) ctx.log(`  ${car.branch}: ${[...gone].map(short).join(", ")} can be fetched from nowhere any more; the cars are read without`);
    return gone;
  });
}

/**
 * Where a rebuild from car `car` up starts, brought into the clone: `base`, which may be the tip of a car below, or, when that is gone or could not be fetched for too long,
 * the default branch's accepted head, on which the whole stack is rebuilt (`whole`). Throws CarUnreadError when neither is to be had.
 */
export async function rebuildStart(ctx: PassCtx, train: Train, car: Car, base: string): Promise<{ base: string; whole: boolean }> {
  const have = async (sha: string): Promise<boolean> => !(await ctx.git.missing([sha])).length || await baseLookup(ctx)(sha);
  const below = train.cars.find((c) => c.tip === base);
  const haveBase = async (): Promise<boolean> => {
    if (!below) return await have(base);
    return !(await ctx.git.missing([base])).length || await tipFromBranch(ctx, below) || await tipElsewhere(ctx, below);
  };
  if (await readingCar(ctx, car, false, haveBase)) return { base, whole: false };
  const head = train.main?.sha;
  if (!head || head === base) throw new CarUnreadError(car.id, `the base ${short(base)} could not be fetched`);
  try {
    if (!await have(head)) throw new Error(`the default branch's head ${short(head)} could not be fetched`);
  } catch (e) {
    if (e instanceof JobEndedError) throw e;
    throw new CarUnreadError(car.id, e);
  }
  ctx.log(`  ${car.branch}: its base ${short(base)} can not be had any more; the cars are rebuilt on the default branch at ${short(head)}`);
  return { base: head, whole: true };
}

// What the step of a PR that merged or closed reads after next(): the branches of its conflict resolutions and car fixes, its car
// fixes, whether it is quiet, its tasks and the car that landed it. A round (src/item/batch.ts) reads them for all its PRs at once
// (loadEndedReads); a step of its own reads them one PR at a time.
import type { Db } from "../db/index.ts";
import { carFixesOfItems, resolutionBranchesOf, type CarFix } from "../data/landing/index.ts";
import { loadCars } from "../data/merge/index.ts";
import { loadQuiet } from "../data/security/index.ts";
import { tasksOfAll } from "../data/task/index.ts";
import type { Car } from "../merge/train/types.ts";
import type { Task } from "../task/contract.ts";
import { itemId, type ItemKey } from "./contract.ts";

export type EndedReads = {
  branches: { remote: string; branch: string }[];
  fixes: CarFix[];
  quiet: boolean;
  tasks: Task[];
  /** The cars asked for, by id; null for one that is not there. */
  cars: ReadonlyMap<number, Car | null>;
};

/** The reads of each of `items`, by its id, with `cars`: one wave of a statement per kind. */
export async function loadEndedReads(db: Db, items: readonly ItemKey[], cars: readonly number[]): Promise<Map<string, EndedReads>> {
  const [branches, fixes, quiet, tasks, found] = await db.together(() => Promise.all([
    resolutionBranchesOf(db, items), carFixesOfItems(db, items), loadQuiet(db, items.map(itemId)), tasksOfAll(db, items), loadCars(db, cars),
  ]));
  const of = new Map(cars.map((id) => [id, found.get(id) ?? null]));
  return new Map(items.map((i) => {
    const id = itemId(i);
    return [id, { branches: branches.get(id) ?? [], fixes: fixes.get(id) ?? [], quiet: quiet.has(id), tasks: tasks.get(id) ?? [], cars: of }];
  }));
}

/** What a merged or closed PR's car fixes tell its step: those the car that landed it was built with, and whether it has any row. */
export type CarFixesRead = { landed: { car: number; tip: string; commit: string }[]; any: boolean };

/** The PR's car fixes that car `car` (the one that landed it; null: none) was built with. */
export async function carFixesOf(db: Db, item: ItemKey, car: number | null, given?: EndedReads): Promise<CarFixesRead> {
  const { fixes, cars } = given && (car === null || given.cars.has(car)) ? given : (await loadEndedReads(db, [item], car === null ? [] : [car])).get(itemId(item))!;
  const ids = new Set((car !== null && cars.get(car)?.carFixes) || []);
  return { landed: fixes.filter((f) => ids.has(f.id)).map((f) => ({ car: f.car, tip: f.tip, commit: f.commit })), any: fixes.length > 0 };
}

/** The branches that hold the PR's conflict resolutions and car fixes, each with its repository, once each. */
export const resolutionBranches = async (db: Db, item: ItemKey, given?: EndedReads): Promise<EndedReads["branches"]> =>
  given ? given.branches : (await resolutionBranchesOf(db, [item])).get(itemId(item)) ?? [];

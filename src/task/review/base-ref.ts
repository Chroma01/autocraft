// The branch a task's pull request merges into, which its diff is against.
import { loadItems, refKey } from "../../data/mirror/index.ts";
import type { Db } from "../../db/index.ts";
import type { Task } from "../contract.ts";

/** The base branch of the task's pull request, as the mirror has it; null when it has none. */
export async function baseRefOf(db: Db, task: Pick<Task, "item">): Promise<string | null> {
  return (await loadItems(db, [task.item], "pr")).get(refKey(task.item.repo, task.item.number))?.base_ref ?? null;
}

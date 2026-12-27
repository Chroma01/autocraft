// What a commit of the line is made of: the entries it holds, and the merge commits that brought them.
import type { Reach } from "./ask.ts";
import type { Rows } from "./io.ts";
import type { Entry } from "./types.ts";

/** The entries that a commit holds beside the default branch, in order. */
export function chainOf(rows: Rows, sha: string): { on: string; entries: Entry[] } | null {
  let car = rows.cars.findLast((one) => one.tip.sha === sha);
  if (!car) return null;
  const ids: number[] = [];
  let on = car.on;
  for (; car; car = rows.cars.find((one) => one.id === car!.parent)) { ids.unshift(...car.members); on = car.on; }
  const all = [...rows.entries, ...rows.culprits];
  return { on, entries: ids.flatMap((id) => all.find((entry) => entry.id === id) ?? []) };
}

/** A commit on the way from one to the other: the commit it merged, if any, and the files it changed. */
export type Merge = { commit: string; merged: string | undefined; files: string[] };
/** The newest first. */
export async function mergesOf(reach: Reach, on: string, sha: string): Promise<Merge[]> {
  const log = await reach.git.git.must(["log", "-z", "--first-parent", "--diff-merges=first-parent", "--no-renames", "--name-only", "--format=%x1e%H%x1f%P%x1f", `${on}..${sha}`]);
  return log.split("\x1e").slice(1).map((one) => {
    const [commit = "", parents = "", files = ""] = one.split("\x1f");
    return { commit, merged: parents.split(" ")[1], files: files.split("\0").map((path) => path.replace(/^\n/, "")).filter(Boolean) };
  });
}

// What a commit of the line is made of: the entries it holds, and the merge commits that brought them.
import type { Reach } from "./ask.ts";
import type { Rows } from "./io.ts";
import type { Car, Entry } from "./types.ts";

/** The cars that a commit is made of and the entries that it holds beside the default branch, both from the bottom to the top. */
export function chainOf(rows: Rows, sha: string): { on: string; cars: Car[]; entries: Entry[] } | null {
  const cars: Car[] = [];
  for (let car = rows.cars.findLast((one) => one.tip.sha === sha); car; car = rows.cars.find((one) => one.id === car!.parent)) cars.unshift(car);
  if (!cars.length) return null;
  const all = [...rows.entries, ...rows.culprits];
  return { on: cars[0]!.on, cars, entries: cars.flatMap(({ members }) => members).flatMap((id) => all.find((entry) => entry.id === id) ?? []) };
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

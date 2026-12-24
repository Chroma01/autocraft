// Builds a car: one merge commit per entry, with the entry's commit as second parent, then a pin commit where dependency pins moved. A
// commit depends only on what it merges, so the same input gives the same commits in every clone.
import { GIT_READ_ERROR, repairClone } from "../build/clone-repair.ts";
import { known, unknown, type Change, type TrainGit } from "./git.ts";
import { hash, keyOf, Merger, pathsOf, type Merge } from "./merge-tree.ts";
import type { Answer, Built, BuildInput, Commit, Entry } from "./types.ts";

export type Placed = { entry: Entry; carSide: boolean };
/**
 * What the dependency pins of a car need. `commit`: a commit of `tree` on top. `conflict`: these entries' pins cannot be moved, so they
 * conflict like any other change. `wait`: these entries cannot be pinned now, and ride a later car.
 */
export type PinStep = { is: "none" } | { is: "commit"; tree: string; pin: string; message: string } | { is: "conflict"; entries: number[] } | { is: "wait"; entries: number[]; why: string };
export type BuildHelp = {
  /** The changes that resolve this conflict, if somebody made a resolution of it that is still good. */
  resolution(entry: Entry, key: string): Promise<Change[] | null>;
  personOnly(paths: string[]): boolean;
  /** The tree of a merge that conflicts only in pins, with the car's side of them; null for any other conflict. */
  pinOnly(onto: string, sha: string): Promise<string | null>;
  pins(car: { base: string; tip: string; placed: Placed[]; paths: Map<number, string[]> }): Promise<PinStep>;
};

const BUILD_MS = 4 * 60_000;
const SAVE_EVERY = 25;
const CAR_SIDE = "Its dependency pins take the car's side.";
const READ_ERROR = (text: string): boolean => GIT_READ_ERROR.test(text) || /collecting merge info failed|failure to merge|not something we can merge/i.test(text);

/**
 * Builds a car. Known also when it ran out of time: with what it placed. What a build has placed is kept in the clone under the name
 * of its input, so one that was killed goes on from there.
 */
export async function build(git: TrainGit, input: BuildInput, entries: readonly Entry[], help: BuildHelp, stopAt = Date.now() + BUILD_MS): Promise<Answer<Built>> {
  const merger = new Merger(git.git.dir, git.command);
  try {
    return await buildWith(git, merger, input, entries, help, stopAt);
  } catch (error) {
    return unknown(error);
  } finally {
    merger.close();
  }
}

async function buildWith(git: TrainGit, merger: Merger, input: BuildInput, entries: readonly Entry[], help: BuildHelp, stopAt: number): Promise<Answer<Built>> {
  const needed = [input.on, ...(input.sync ? [input.sync] : [])];
  const have = await git.have([...needed, ...entries.map((entry) => entry.sha)]);
  for (const sha of needed) if (have.get(sha)!.is !== "known") return unknown((have.get(sha) as { why?: string }).why ?? `GitHub has no commit ${sha}`);
  const commit = async (sha: string): Promise<Commit> => ({ sha, tree: await git.git.treeOf(sha) });
  let base = await commit(input.on);
  let sync: Commit | null = null;
  if (input.sync && !(await git.containedIn(input.on, [input.sync])).size) {
    const merge = await merger.merge(input.on, input.sync);
    if (!merge.clean) return unknown(`the default branch's ${input.sync} conflicts with ${input.on} in ${pathsOf(merge).slice(0, 5).join(", ")}`);
    sync = await commit(input.sync);
    base = { sha: await git.write(merge.tree, [input.on, input.sync], "Merge the default branch", await dateOf(git, input.sync)), tree: merge.tree };
  }
  const built: Built = { tip: base, base, sync, pin: null, placed: [], contained: [], conflicts: [] };
  if (input.probe !== null) {
    const message = `Test the commit under a failure\n\nThe failure was first seen at ${new Date(input.probe).toISOString()}.`;
    return known({ ...built, tip: { sha: await git.write(base.tree, [base.sha], message, input.probe), tree: base.tree } });
  }
  const contained = await git.containedIn(base.sha, entries.map((entry) => entry.sha).filter((sha) => have.get(sha)!.is === "known"));
  built.contained = entries.filter((entry) => contained.has(entry.sha)).map((entry) => entry.id);
  let wait = "";
  const open = entries.filter((entry) => {
    const got = have.get(entry.sha)!;
    if (got.is !== "known") wait = got.is === "unknown" ? got.why : got.reason;
    return got.is === "known" && !contained.has(entry.sha);
  });
  // Each pass leaves entries out or turns their pins into conflicts, so there are at most as many as there are entries.
  const plain = new Set<number>();
  const out = new Set<number>();
  for (;;) {
    const state = `refs/train/build/${hash(base.sha, ...input.resolutions, ...open.map(({ id, sha }) => (out.has(id) ? "" : `${sha}${plain.has(id) ? "!" : ""}`))).slice(0, 24)}`;
    const line = await place(git, merger, state, base, open.filter((entry) => !out.has(entry.id)), input.resolutions, plain, help, stopAt);
    const step = line.placed.length ? await help.pins({ base: base.sha, tip: line.tip.sha, placed: line.placed, paths: await pathsByEntry(git, base.sha, line) }) : ({ is: "none" } as const);
    if (step.is === "wait" || step.is === "conflict") {
      const set = step.is === "wait" ? out : plain;
      const fresh = step.entries.filter((id) => !set.has(id));
      if (!fresh.length) return unknown("the pins of these entries cannot be settled");
      for (const id of fresh) set.add(id);
      if (step.is === "wait") wait = step.why;
      continue;
    }
    let { tip } = line;
    if (step.is === "commit") {
      tip = { sha: await git.write(step.tree, [tip.sha], step.message, Math.max(...line.placed.map(({ entry }) => entry.approval.at))), tree: step.tree };
      built.pin = step.pin;
    }
    await git.git.git(["update-ref", "-d", state]);
    Object.assign(built, { tip, placed: line.placed.map(({ entry }) => entry.id) });
    for (const entry of line.skipped) {
      const merge = await merger.merge(tip.sha, entry.sha);
      const paths = pathsOf(merge);
      // One that merges here after all rides the next car.
      if (!merge.clean) built.conflicts.push({ entry: entry.id, key: keyOf(merge, tip.sha, entry.sha), personOnly: help.personOnly(paths) });
    }
    const nothing = !built.placed.length && !built.sync && !built.conflicts.length && !built.contained.length;
    return nothing ? unknown(wait || line.wait || "nothing could be placed in time") : known(built);
  }
}

async function dateOf(git: TrainGit, sha: string): Promise<number> {
  return 1000 * Number((await git.git.must(["log", "-1", "--format=%ct", sha])).trim());
}

/** Merges the entries in order on `base`. `skipped`: those that conflict. */
async function place(git: TrainGit, merger: Merger, state: string, base: Commit, entries: Entry[], resolutions: string[], plain: Set<number>, help: BuildHelp, stopAt: number) {
  const line = { tip: base, placed: [] as Placed[], skipped: [] as Entry[], wait: "" };
  let from = 0;
  const saved = await git.git.git(["log", "-z", "--first-parent", "--reverse", "--format=%H%x1f%P%x1f%B", state, `^${base.sha}`]);
  if (saved.code === 0 && !saved.signal) {
    const made = saved.stdout.split("\0").filter(Boolean).map((row) => row.split("\x1f"));
    const kept = new Map(made.map(([sha = "", parents = "", message = ""]) => [parents.split(" ")[1], { sha, carSide: message.includes(CAR_SIDE) }]));
    from = entries.findLastIndex((entry) => kept.has(entry.sha)) + 1;
    for (const entry of entries.slice(0, from)) {
      const had = kept.get(entry.sha);
      if (had) line.placed.push({ entry, carSide: had.carSide });
      else line.skipped.push(entry);
    }
    const last = made.at(-1)?.[0];
    if (last) line.tip = { sha: last, tree: await git.git.treeOf(last) };
  }
  const save = () => git.git.git(["update-ref", state, line.tip.sha]);
  for (const entry of entries.slice(from)) {
    if (Date.now() >= stopAt) { line.wait = "the build ran out of time"; break; }
    const merge = await readable(git, merger, line.tip.sha, entry);
    if (typeof merge === "string") { line.wait = merge; continue; }
    let tree = merge.clean ? merge.tree : null;
    let carSide = false;
    let note = "";
    if (!tree && !plain.has(entry.id)) carSide = (tree = await help.pinOnly(line.tip.sha, entry.sha)) !== null;
    if (!tree) {
      const key = keyOf(merge, line.tip.sha, entry.sha);
      const changes = resolutions.includes(key) ? await help.resolution(entry, key) : null;
      if (changes) {
        tree = await git.resolve(merge, changes);
        note = `\nWith AutoCraft's conflict resolution ${key.slice(0, 12)}.`;
      }
    }
    if (!tree) { line.skipped.push(entry); continue; }
    const message = `Merge pull request #${entry.pr}\n${note}${carSide ? `\n${CAR_SIDE}` : ""}`.trimEnd();
    line.tip = { sha: await git.write(tree, [line.tip.sha, entry.sha], message, entry.approval.at), tree };
    line.placed.push({ entry, carSide });
    if (line.placed.length % SAVE_EVERY === 0) await save();
  }
  if (line.placed.length) await save();
  return line;
}

/** A merge; when the clone lacks objects of the entry's commit, once more after a repair. A text: why this entry has to wait. */
async function readable(git: TrainGit, merger: Merger, onto: string, entry: Entry): Promise<Merge | string> {
  try {
    return await merger.merge(onto, entry.sha);
  } catch (error) {
    if (!READ_ERROR(String(error))) throw error;
    try {
      await repairClone(git.git, git.repo, entry.sha, { history: true });
      return await merger.merge(onto, entry.sha);
    } catch (again) {
      if (!READ_ERROR(String(again)) && !/^Error: git (fetch|pack-objects)/.test(String(again))) throw again;
      return `${entry.sha} cannot be read: ${String(again).slice(0, 200)}`;
    }
  }
}

/** What each placed entry changed in the car, by entry id. */
async function pathsByEntry(git: TrainGit, base: string, line: { tip: Commit; placed: Placed[] }): Promise<Map<number, string[]>> {
  const log = await git.git.must(["log", "-z", "--first-parent", "--diff-merges=first-parent", "--no-renames", "--name-only", "--format=%x1e%P%x1f", `${base}..${line.tip.sha}`]);
  const byMerged = new Map(log.split("\x1e").slice(1).map((one) => {
    const [parents = "", files = ""] = one.split("\x1f");
    return [parents.split(" ")[1], files.split("\0").map((path) => path.replace(/^\n/, "")).filter(Boolean)];
  }));
  return new Map(line.placed.map(({ entry }) => [entry.id, byMerged.get(entry.sha) ?? []]));
}

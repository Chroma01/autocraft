// Builds a car: one merge commit per entry, with the entry's commit as second parent, then a pin commit where dependency pins moved. A
// commit depends only on what it merges, so the same input gives the same commits in every clone.
import { GIT_READ_ERROR, repairClone } from "../build/clone-repair.ts";
import { coAuthorTrailer, type Author } from "../merge/train/authors.ts";
import { known, unknown, type TrainGit } from "./git.ts";
import { hash, keyOf, Merger, pathsOf, type Merge } from "./merge-tree.ts";
import type { Answer, Built, BuildInput, Commit, Entry } from "./types.ts";

/** `resolved`: with a stored resolution of its conflict, which may have taken the car's side of its dependency pins too. */
export type Placed = { entry: Entry; carSide: boolean; resolved: boolean };
/** Each placed entry with its commit in the car and the paths it changed there, in order. */
export type Line = { on: string; base: string; tip: string; placed: (Placed & { commit: string; paths: string[] })[] };
/**
 * What the dependency pins and the lockfile of a car need. `commit`: a commit of `tree` on top. `conflict`: the pins of these entries
 * cannot be moved, so they conflict like any other change. `broken`: no lockfile can be made with this entry's manifests on those before it.
 */
export type PinStep =
  | { is: "none" } | { is: "commit"; tree: string; pin: string | null; message: string } | { is: "conflict"; entries: number[] }
  | { is: "broken"; entry: number; key: string } | { is: "unknown"; why: string }
  /** The lockfile job gives no answer for so long that the car goes without these entries, and without any other that changes such a path. */
  | { is: "wait"; entries: number[]; needsLock: (path: string) => boolean; why: string };
/** `commit` has the files of an entry's merge into `base`, with the conflict resolved. */
export type Resolution = { base: string; commit: string };
export type BuildHelp = {
  /** Added to the names of an entry's conflicts: a resolution that broke a car is not used again, and the conflict is a new one. */
  mark(entry: Entry): string;
  /** The stored resolutions of this entry's commit, best first, with their commits in the clone. */
  resolutions(entry: Entry): Promise<Answer<Resolution[]>>;
  personOnly(paths: string[]): boolean;
  /** Who approved the entry, the author of its merge commit; undefined: AutoCraft is. */
  author(entry: Entry): Author | undefined;
  /** The tree of a merge that conflicts only in pins, with the car's side of them; null for any other conflict. `paths`: where it conflicts. */
  pinOnly(onto: string, sha: string, paths: string[]): Promise<string | null>;
  pins(car: Line): Promise<PinStep>;
  /** Is told of each entry that the build leaves for a later car, with the reason. */
  log?(line: string): void;
};

const PASS_MS = 4 * 60_000;
const SAVE_EVERY = 25;
/** In the messages of merge commits, from which a build that was stopped reads again how it placed each entry. */
const CAR_SIDE = "Its dependency pins take the car's side.";
const RESOLVED = "With AutoCraft's conflict resolution";
const READ_ERROR = (text: string): boolean => GIT_READ_ERROR.test(text) || /collecting merge info failed|failure to merge|not something we can merge/i.test(text);

/**
 * Builds a car. Known also when it ran out of time: with what it placed. What a build has placed is kept in the clone under the name
 * of its input, so one that was killed goes on from there.
 */
export async function build(git: TrainGit, input: BuildInput, entries: readonly Entry[], help: BuildHelp, passMs = PASS_MS): Promise<Answer<Built>> {
  const merger = new Merger(git.git.dir, git.command);
  try {
    return await buildWith(git, merger, input, entries, help, passMs);
  } catch (error) {
    return unknown(error);
  } finally {
    merger.close();
  }
}

async function buildWith(git: TrainGit, merger: Merger, input: BuildInput, entries: readonly Entry[], help: BuildHelp, passMs: number): Promise<Answer<Built>> {
  const started = Date.now();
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
    const date = await git.dateOf([input.sync]);
    if (date.is !== "known") return date;
    base = { sha: await git.write(merge.tree, [input.on, input.sync], "Merge the default branch", date.value), tree: merge.tree };
  }
  if (input.again !== undefined) base = { sha: await git.write(base.tree, [base.sha], "Build the car again\n\nThe runs of its commit do not count.", input.again), tree: base.tree };
  const built: Built = { tip: base, base, sync, pin: null, placed: [], contained: [], conflicts: [] };
  if (input.probe !== null) {
    const message = `Test the commit under a failure\n\nThe failure was first seen at ${new Date(input.probe).toISOString()}.`;
    return known({ ...built, tip: { sha: await git.write(base.tree, [base.sha], message, input.probe), tree: base.tree } });
  }
  const contained = await git.containedIn(base.sha, entries.map((entry) => entry.sha).filter((sha) => have.get(sha)!.is === "known"));
  built.contained = entries.filter((entry) => contained.has(entry.sha)).map((entry) => entry.id);
  /** Why an entry is left for a later car. */
  const left = new Map<number, string>();
  const open = entries.filter((entry) => {
    const got = have.get(entry.sha)!;
    if (got.is !== "known") left.set(entry.id, got.is === "unknown" ? got.why : got.reason);
    return got.is === "known" && !contained.has(entry.sha);
  });
  // Each pass leaves an entry out, or turns a pin or a resolution into a conflict, so there are at most three for each entry. Each has its own
  // time: with only what the pass before it left, it could place nothing, and the build would fail.
  const plain = new Set<number>();
  // Those whose stored resolutions lose a version that no pin commit brings back: they conflict, and only a new resolution counts then.
  const bare = new Set<number>();
  const out = new Set<number>();
  // Without one that has to wait, others merge that conflicted before. Those that need a lockfile too wait at once, not each time for a pass.
  let waits: Waits | null = null;
  for (;;) {
    // All that the merge commits are made of: the same commit approved again gives others.
    const state = `refs/train/build/${hash(base.sha, ...input.resolutions, ...open.map((entry) => (out.has(entry.id) ? "" : `${entry.sha} ${entry.pr} ${entry.approval.at} ${help.author(entry)?.email ?? ""}${plain.has(entry.id) ? "!" : ""}${bare.has(entry.id) ? "!" : ""}`)), waits ? "no lockfile" : "").slice(0, 24)}`;
    const line = await place(git, merger, state, base, open.filter((entry) => !out.has(entry.id)), { plain, bare, waits }, help, Date.now() + passMs, input.max);
    const step = await help.pins({ on: input.on, base: base.sha, tip: line.tip.sha, placed: await withPaths(git, base.sha, line) });
    if (step.is === "unknown") return unknown(step.why);
    if (step.is === "broken") {
      if (out.has(step.entry)) return unknown(`no lockfile can be made without entry ${step.entry} either`);
      out.add(step.entry);
      built.conflicts.push({ entry: step.entry, key: step.key, personOnly: false });
      continue;
    }
    if (step.is === "wait") {
      const fresh = step.entries.filter((id) => !out.has(id));
      if (!fresh.length) return unknown(step.why);
      for (const id of fresh) { out.add(id); left.set(id, step.why); }
      waits = step;
      continue;
    }
    if (step.is === "conflict") {
      const fresh = step.entries.filter((id) => !bare.has(id));
      if (!fresh.length) return unknown("the pins of these entries cannot be settled");
      for (const id of fresh) (plain.has(id) ? bare : plain).add(id);
      continue;
    }
    let { tip } = line;
    if (step.is === "commit") {
      const date = await git.dateOf([tip.sha]);
      if (date.is !== "known") return date;
      tip = { sha: await git.write(step.tree, [tip.sha], step.message, date.value), tree: step.tree };
      built.pin = step.pin;
    }
    await git.git.git(["update-ref", "-d", state]);
    Object.assign(built, { tip, placed: line.placed.map(({ entry }) => entry.id) });
    for (const [id, why] of line.left) left.set(id, why);
    const inside = await git.containedIn(tip.sha, line.skipped.map((entry) => entry.sha));
    for (const entry of line.skipped) {
      // A later entry's branch had merged it, with its conflict resolved.
      if (inside.has(entry.sha)) { built.contained.push(entry.id); continue; }
      const merge = await merger.merge(tip.sha, entry.sha);
      if (merge.clean) left.set(entry.id, "it conflicted where it came, and merges onto the finished car");
      else built.conflicts.push({ entry: entry.id, key: keyOf(merge, tip.sha, entry.sha) + help.mark(entry), personOnly: line.person.has(entry.id) || help.personOnly(pathsOf(merge)) });
    }
    const listed = [...built.placed, ...built.contained, ...built.conflicts.map((one) => one.entry), ...left.keys()].toSorted((x, y) => x - y);
    const given = entries.map((entry) => entry.id).toSorted((x, y) => x - y);
    if (listed.join() !== given.join()) return unknown(`the build lost count of its entries: given ${given.join(", ")}; listed ${listed.join(", ")}`);
    for (const [id, why] of left) help.log?.(`the build on ${input.on.slice(0, 8)} leaves entry ${id} for a later car: ${why}`);
    help.log?.(`the build on ${input.on.slice(0, 8)} placed ${built.placed.length} of ${entries.length} entries in ${Math.round((Date.now() - started) / 1000)} s, with ${built.conflicts.length} conflicts and ${left.size} left`);
    const nothing = !built.placed.length && !built.sync && !built.conflicts.length && !built.contained.length;
    return nothing ? unknown([...left.values()][0] ?? "nothing could be placed") : known(built);
  }
}

/**
 * The tree of merging `sha` into `onto` with one of its resolutions: git merges what the resolution changed on its base into `onto`, three
 * ways. Null when none merges clean, so that no change of the car is lost. "person": it writes a file that only a person may.
 */
export async function reuse(git: TrainGit, merger: Merger, onto: string, sha: string, resolutions: readonly Resolution[], help: { personOnly: BuildHelp["personOnly"]; pinOnly: BuildHelp["pinOnly"] | null }): Promise<{ tree: string; from: Resolution; carSide: boolean } | "person" | null> {
  let own: Merge | null = null;
  for (const from of resolutions) {
    // What the base had of `sha`'s own history is no change of the resolution. `onto` would count as having it, and lack its content.
    const said = await git.git.git(["merge-base", "--all", from.base, sha]);
    if (said.signal || said.code < 0 || said.code > 1) throw new Error(`git merge-base failed: ${said.stderr}`);
    const shared = said.stdout.split("\n").filter(Boolean);
    if ((await git.containedIn(onto, shared)).size < shared.length) continue;
    const [ours, theirs] = await Promise.all([onto, from.commit].map(async (one) => git.write(await git.git.treeOf(one), [from.base], "A side of a merge", 0)));
    const merge = await merger.merge(ours!, theirs!);
    const tree = merge.clean ? merge.tree : (await help.pinOnly?.(ours!, theirs!, pathsOf(merge))) ?? null;
    if (!tree) continue;
    own ??= await merger.merge(onto, sha);
    const written = (await git.git.must(["diff-tree", "-r", "-z", "--name-only", "--no-renames", own.tree, tree])).split("\0").filter(Boolean);
    return help.personOnly([...written, ...pathsOf(own)]) ? "person" : { tree, from, carSide: !merge.clean };
  }
  return null;
}

type Waits = Extract<PinStep, { is: "wait" }>;

/** Merges the entries in order on `base`. `skipped`: those that conflict. `left`: those it did not come to, with the reason. */
async function place(git: TrainGit, merger: Merger, state: string, base: Commit, entries: Entry[], { plain, bare, waits }: { plain: Set<number>; bare: Set<number>; waits: Waits | null }, help: BuildHelp, stopAt: number, max = Infinity) {
  const line = { tip: base, placed: [] as Placed[], skipped: [] as Entry[], left: new Map<number, string>(), person: new Set<number>() };
  let from = 0;
  const saved = await git.git.git(["log", "-z", "--first-parent", "--reverse", "--format=%H%x1f%P%x1f%B", state, `^${base.sha}`]);
  if (saved.code === 0 && !saved.signal) {
    const made = saved.stdout.split("\0").filter(Boolean).map((row) => row.split("\x1f"));
    const kept = new Map(made.map(([sha = "", parents = "", message = ""]) => [parents.split(" ")[1], { sha, carSide: message.includes(CAR_SIDE), resolved: message.includes(RESOLVED) }]));
    from = entries.findLastIndex((entry) => kept.has(entry.sha)) + 1;
    for (const entry of entries.slice(0, from)) {
      const had = kept.get(entry.sha);
      if (had) line.placed.push({ entry, carSide: had.carSide, resolved: had.resolved });
      // It conflicted, or needs a lockfile: which of the two was not saved, and a later car finds a conflict again.
      else if (waits) line.left.set(entry.id, waits.why);
      else line.skipped.push(entry);
    }
    const last = made.at(-1)?.[0];
    if (last) line.tip = { sha: last, tree: await git.git.treeOf(last) };
  }
  const save = () => git.git.git(["update-ref", state, line.tip.sha]);
  for (const entry of entries.slice(from)) {
    if (line.placed.length >= max) { line.left.set(entry.id, "the car is full"); continue; }
    if (Date.now() >= stopAt) { line.left.set(entry.id, "the build ran out of time"); continue; }
    const merge = await readable(git, merger, line.tip.sha, entry);
    if (typeof merge === "string") { line.left.set(entry.id, merge); continue; }
    let tree = merge.clean ? merge.tree : null;
    let carSide = false;
    let note = "";
    if (!tree && !plain.has(entry.id)) carSide = (tree = await help.pinOnly(line.tip.sha, entry.sha, pathsOf(merge))) !== null;
    if (!tree && !bare.has(entry.id)) {
      const stored = await help.resolutions(entry);
      if (stored.is !== "known") { line.left.set(entry.id, `its conflict resolution cannot be read: ${stored.is === "unknown" ? stored.why : stored.reason}`); continue; }
      const found = await reuse(git, merger, line.tip.sha, entry.sha, stored.value, { personOnly: help.personOnly, pinOnly: plain.has(entry.id) ? null : help.pinOnly });
      if (found === "person") line.person.add(entry.id);
      else if (found) {
        ({ tree, carSide } = found);
        note = `\n${RESOLVED} ${found.from.commit.slice(0, 12)}.`;
      }
    }
    if (!tree) { line.skipped.push(entry); continue; }
    if (waits && (carSide || (await git.git.must(["diff", "--name-only", "--no-renames", "-z", line.tip.tree, tree])).split("\0").some(waits.needsLock))) {
      line.left.set(entry.id, waits.why);
      continue;
    }
    const author = help.author(entry), trailer = coAuthorTrailer(author, git.who);
    const message = `Merge pull request #${entry.pr}\n${note}${carSide ? `\n${CAR_SIDE}` : ""}`.trimEnd() + (trailer && `\n\n${trailer}`);
    line.tip = { sha: await git.write(tree, [line.tip.sha, entry.sha], message, entry.approval.at, author), tree };
    line.placed.push({ entry, carSide, resolved: note !== "" });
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

async function withPaths(git: TrainGit, base: string, line: { tip: Commit; placed: Placed[] }): Promise<Line["placed"]> {
  if (!line.placed.length) return [];
  const log = await git.git.must(["log", "-z", "--first-parent", "--diff-merges=first-parent", "--no-renames", "--name-only", "--format=%x1e%H%x1f%P%x1f", `${base}..${line.tip.sha}`]);
  const byMerged = new Map(log.split("\x1e").slice(1).map((one) => {
    const [commit = "", parents = "", files = ""] = one.split("\x1f");
    return [parents.split(" ")[1], { commit, paths: files.split("\0").map((path) => path.replace(/^\n/, "")).filter(Boolean) }];
  }));
  return line.placed.map((one) => {
    const made = byMerged.get(one.entry.sha);
    if (!made) throw new Error(`the merge of ${one.entry.sha} is not in the car`);
    return { ...one, ...made };
  });
}

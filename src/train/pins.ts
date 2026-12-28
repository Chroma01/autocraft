// The dependency pins and the lockfile of a car. git merges Cargo.lock without a conflict into something that does not match the
// manifests, so the old train's sandbox job makes the lockfile again whenever a manifest or a lockfile changed. The same file back means
// that nothing is to do.
import { createTaskOnce } from "../build/tasks.ts";
import type { BatchGit } from "../merge/batch-git.ts";
import { commitsOn, defaultRepinEnv, locksOf, lockTask, pinnedTree, pinOnlyMerge, pinPathsChanged, pinsAt, planRepin, readLockTask, serverUpstreams, type RepinEnv, type Upstreams } from "../merge/train/repin.ts";
import type { PassCtx } from "../merge/train/types.ts";
import type { RepinTarget } from "../data/merge/index.ts";
import { firstHolding, highestNeeded, isAncestor } from "../deps/history.ts";
import { READERS } from "../deps/reader.ts";
import type { Db } from "../db/index.ts";
import { fixupDir, type Exec, type Git } from "../github/git.ts";
import { InfraError } from "../effects/infra.ts";
import type { Reach } from "./ask.ts";
import type { Line, PinStep } from "./build.ts";
import { hash } from "./merge-tree.ts";
import type { Job } from "./types.ts";

const LOOK_EVERY_MS = 10_000;
/** How long a build waits for one lockfile job, or tries again without an answer. After that the car goes without the entries that need a lockfile. */
const PATIENCE_MS = 15 * 60_000;
/** All jobs of one build together have this many times the patience: one that names the entry at fault asks for several. */
const JOBS_PATIENCE = 4;
/** Since when a build gets no answer about its lockfile, by the build's name. */
const silent = new Map<string, number>();
/** When each build that has no lockfile yet first asked for one, by the build's name. A build that failed is tried again under its name. */
const firstAsked = new Map<string, number>();
/** Makes the job's steps without moving a pin: no dependency has this name. */
const NO_MOVE: RepinTarget = { ecosystem: "cargo", upstream: "", slug: "", commit: "", crates: [] };
const cargo = READERS.find((reader) => reader.ecosystem === "cargo")!.repin!;
/** cargo's words when the manifests themselves do not fit together. Any other failure says nothing about a PR. */
const MANIFESTS_AT_FAULT = /failed to select a version|no matching package|failed to parse manifest|failed to load manifest|two packages named|cyclic package dependency|does not have (?:these|this|that) features?|perhaps a crate was (?:updated|removed)|multiple workspace roots|was not found in `workspace\.dependencies`/i;
const OUTSIDE = /failed to download|could not resolve|couldn't connect|connection|timed? ?out|spurious|http (?:status )?[45]\d\d|status code: [45]\d\d|ssl|failed to fetch|unable to update registry|no space left/i;
/** Whether a lockfile job failed because no lockfile fits the manifests, and not for a reason outside them. */
export const manifestsAtFault = (why: string): boolean => MANIFESTS_AT_FAULT.test(why) && !OUTSIDE.test(why);

/** Why no lockfile could be made for a conflict of this name, for the PR's comment. Another process says it in general words. */
const reasons = new Map<string, string>();
export const LOCK_KEY = "lockfile:";
export const lockReason = (key: string): string => reasons.get(key) ?? "cargo cannot make one Cargo.lock for its manifests together with those of the PRs before it.";

type Lock = { is: "same" } | { is: "made"; tree: string; pin: string | null; names: string } | { is: "uncovered"; entries: number[] } | { is: "broken"; why: string } | { is: "unknown"; why: string };

/** Makes the lockfile at `tip` with these pins; tests replace it. */
export type LockRun = (env: RepinEnv, tip: string, targets: RepinTarget[], until: number) => Promise<{ locks: Map<string, string> } | { broken: string } | { unknown: string }>;

export const sandboxLock: LockRun = async (env, tip, targets, until) => {
  const plan = { targets };
  const task = await lockTask(env, tip, plan);
  if ("why" in task) return { unknown: task.why };
  const { id } = await createTaskOnce(env.db, task, async (old) => (await env.jobs.read(old, locksOf(plan))).state === "passed");
  for (; Date.now() < until; await new Promise((next) => setTimeout(next, LOOK_EVERY_MS))) {
    const said = await readLockTask(env.db, id, locksOf(plan), () => {});
    if (said.state === "passed") return { locks: said.locks };
    if (said.state === "failed") return manifestsAtFault(said.why) ? { broken: said.why } : { unknown: said.why };
  }
  return { unknown: `the lockfile job ${id} has not ended` };
};

export function pinsOf(reach: Reach, { key: name }: Pick<Job, "key">, run: LockRun = sandboxLock, patienceMs = PATIENCE_MS) {
  const { repo } = reach.git;
  const last = () => (firstAsked.get(name) ?? Date.now()) + JOBS_PATIENCE * patienceMs;
  const patient = () => Math.min((silent.get(name) ?? Date.now()) + patienceMs, last());
  const git: BatchGit = reach.git.git;
  const isPart = (path: string) => path === cargo.lock || cargo.manifest(path);
  const env = (root: string, unread: string[]) => defaultRepinEnv({
    db: reach.db, repo: reach.git.repo, git, now: new Date(), dryRun: false, deps: { exec: reach.exec, root: fixupDir() },
    // Said only when the history of an upstream could not be fetched: the plan would then leave its pins as git merged them.
    log: (line: string) => { unread.push(line); },
  } as unknown as PassCtx, root, reach.git.who);

  /**
   * The line with the manifests and lockfiles that each resolved entry changes itself among its paths. A resolution may take the car's side of
   * its pins, and then its merge does not show that the entry needs another version.
   */
  async function withOwnPins(car: Line): Promise<Line> {
    const placed = await Promise.all(car.placed.map(async (one) => {
      if (!one.resolved) return one;
      const own = (await git.must(["diff", "--name-only", "--no-renames", "-z", `${car.base}...${one.entry.sha}`])).split("\0").filter(isPart);
      return { ...one, paths: [...new Set([...one.paths, ...own])] };
    }));
    return { ...car, placed };
  }

  /** The lockfile of the first `count` entries. `asIs`: no manifest changed, so without a pin to move the lockfile fits. */
  async function lockAt(car: Line, count: number, asIs = false): Promise<Lock> {
    const since = Date.now();
    const said = await askAt(car, count, asIs);
    if (said.is !== "unknown") silent.delete(name);
    else if (!silent.has(name)) silent.set(name, since);
    return said;
  }
  async function askAt(car: Line, count: number, asIs: boolean): Promise<Lock> {
    if (!firstAsked.has(name)) firstAsked.set(name, Date.now());
    const some = car.placed.slice(0, count);
    const tip = count === car.placed.length ? car.tip : some.at(-1)?.commit ?? car.base;
    const unread: string[] = [];
    const seams = await env(car.on, unread);
    const movers = some.filter((one) => one.carSide || one.paths.some(isPart));
    const idsOf = (which: (one: Line["placed"][number]) => boolean) => new Set(movers.filter(which).map((one) => one.entry.id));
    const members = movers.map((one) => ({ number: one.entry.id, head: one.entry.sha }));
    const plan = movers.length ? await planRepin(git, { base: car.base, tip, members, carSide: idsOf((one) => one.carSide), resolved: idsOf((one) => one.resolved) }, seams.upstreams) : { targets: [], uncovered: [] };
    if (unread.length) return { is: "unknown", why: unread[0]! };
    if (plan.uncovered.length) return { is: "uncovered", entries: plan.uncovered };
    if (asIs && !plan.targets.length) return { is: "same" };
    if (Date.now() > last()) return { is: "unknown", why: "the lockfile jobs of this car took too long" };
    const made = await run(seams, tip, plan.targets.length ? plan.targets : [NO_MOVE], Date.now() + patienceMs);
    if ("unknown" in made) return { is: "unknown", why: made.unknown };
    if ("broken" in made) return { is: "broken", why: made.broken };
    const tree = await pinnedTree(git, tip, plan.targets, [...made.locks].map(([path, content]) => ({ path, content })));
    if (tree === await git.treeOf(tip)) return { is: "same" };
    return { is: "made", tree, pin: plan.targets[0]?.commit ?? null, names: plan.targets.map((one) => `${one.upstream} to ${one.commit.slice(0, 8)}`).join(", ") };
  }

  const settle = async (car: Line): Promise<PinStep> => {
    if (car.tip === car.on) return { is: "none" };
    const changed = (await git.must(["diff", "--name-only", "--no-renames", "-z", car.on, car.tip])).split("\0").filter(Boolean);
    const asIs = !changed.some(isPart) && !car.placed.some((one) => one.carSide);
    if (asIs && !car.placed.some((one) => one.paths.some(isPart))) return { is: "none" };
    if (!(await git.must(["ls-tree", "--name-only", car.tip, "--", cargo.lock])).trim()) return { is: "none" };
    const whole = await lockAt(car, car.placed.length, asIs);
    if (whole.is === "same") return { is: "none" };
    if (whole.is === "unknown") return whole;
    if (whole.is === "uncovered") return { is: "conflict", entries: whole.entries };
    if (whole.is === "made") return { is: "commit", tree: whole.tree, pin: whole.pin, message: whole.names ? `Repin ${whole.names}` : cargo.lock };
    const under = await lockAt(car, 0);
    if (under.is === "unknown") return under;
    // The code under the entries is broken already: no entry is at fault, and CI will say what is wrong.
    if (under.is === "broken") return { is: "none" };
    // The entry at fault is the first with which it fails.
    const touching = car.placed.flatMap((one, at) => (one.carSide || one.paths.some(isPart) ? [at + 1] : []));
    if (!touching.length) return { is: "unknown", why: whole.why };
    let [good, bad, why] = [0, touching.length, whole.why];
    while (bad - good > 1) {
      const middle = (good + bad) >> 1;
      const half = await lockAt(car, touching[middle - 1]!);
      if (half.is === "unknown") return half;
      if (half.is === "uncovered") return { is: "conflict", entries: half.entries };
      if (half.is === "broken") [bad, why] = [middle, half.why];
      else good = middle;
    }
    const { entry } = car.placed[touching[bad - 1]! - 1]!;
    const key = `${LOCK_KEY}${hash(car.base, entry.sha).slice(0, 32)}`;
    reasons.set(key, `No Cargo.lock can be made for its manifests together with those of the PRs before it: ${why}`);
    return { is: "broken", entry: entry.id, key };
  };
  return async (line: Line): Promise<PinStep> => {
    const car = await withOwnPins(line);
    const step = await settle(car);
    if (step.is === "none" || step.is === "commit") for (const known of [firstAsked, silent]) known.delete(name);
    if (step.is !== "unknown" || Date.now() < patient()) return step;
    const entries = car.placed.filter((one) => one.carSide || one.paths.some(isPart)).map((one) => one.entry.id);
    if (entries.length) return { is: "wait", entries, needsLock: isPart, why: `no lockfile for it: ${step.why}` };
    // Only the default branch's own manifests are left: CI says whether its lockfile fits.
    reach.log?.(`merge train ${repo}: a car is built without its lockfile checked: ${step.why}`);
    return { is: "none" };
  };
}
const holdsPins = (path: string): boolean => READERS.some(({ repin }) => repin && (repin.lock === path || repin.manifest(path)));
export const pinOnlyOf = (reach: Reach) => async (onto: string, sha: string, paths: string[]): Promise<string | null> => (paths.every(holdsPins) ? pinOnlyMerge(reach.git.git, onto, sha) : null);

/**
 * The dependencies whose version a car on `base` sets for the commit `head` alone, each with the commit it sets: what a resolution of its
 * conflicts in `paths` need not choose. Empty when no pin conflicts, and for a pin the train cannot move.
 */
export async function setByCar(reach: { db: Db; exec: Exec; root: string; git: Git }, base: string, head: string, paths: readonly string[]): Promise<RepinTarget[]> {
  if (!paths.some(holdsPins)) return [];
  const unread: string[] = [];
  const upstreams = await serverUpstreams({ db: reach.db, deps: { exec: reach.exec, root: reach.root }, log: (line) => { unread.push(line.trim()); } });
  const { targets } = await planRepin(reach.git, { base, tip: base, members: [{ number: 0, head }], carSide: new Set([0]) }, upstreams);
  // Without the history the plan would leave the pin out, as one that the train cannot move.
  if (unread.length) throw new InfraError("github", unread[0]!);
  return targets;
}

/**
 * A tracked dependency that the two sides of a merge pin at different commits. `commit`: the one the merge pins, as a car would
 * (highestNeeded); null when a side's pin is not on the dependency's default branch. `onto`, `head`: the commits each side pins.
 */
export type PinDispute = { slug: string; upstream: string; commit: string | null; onto: string[]; head: string[] };

/** The upstreams' histories; one that cannot be read is GitHub's failure, never a missing answer. */
async function historyOf(up: Upstreams, name: string): Promise<{ git: Git; head: string }> {
  const h = await up.history(name);
  if (!h) throw new InfraError("github", `the default branch of ${name} could not be fetched`);
  return h;
}

/**
 * commitsOn with each short `rev` (a pin with no lockfile) as the full commit the upstream's clone has for it. One it has no commit for, or
 * several, stays `?<rev>`.
 */
async function fullCommits(git: Git, commits: readonly string[]): Promise<string[]> {
  const full = await Promise.all(commits.map(async (c) => {
    const short = /^\?([0-9a-f]{4,39})$/.exec(c)?.[1];
    if (!short) return c;
    const r = await git.git(["rev-parse", "--verify", "--quiet", `${short}^{commit}`]);
    const sha = r.stdout.trim();
    // A branch or tag of that name is another commit.
    return r.code === 0 && sha.startsWith(short) ? sha : c;
  }));
  return [...new Set(full)].sort();
}

/**
 * The pin disputes of merging `head` onto `onto` (merge base `base`) when a manifest or lockfile among `paths` conflicts: a tracked dependency
 * that both sides changed the pin of since `base`, to different commits. A pin that only one side changed is the merge's, as git's three-way
 * merge has it, so it is no dispute. A pin by branch or tag is none.
 */
export async function pinDisputes(git: Git, up: Upstreams, onto: string, head: string, paths: readonly string[], base: string): Promise<PinDispute[]> {
  if (!paths.some(holdsPins)) return [];
  const out: PinDispute[] = [];
  for (const reader of READERS.filter((r) => r.repin)) {
    const files = new Set(await pinPathsChanged(git, onto, head, reader));
    const [a, b, z] = await Promise.all([pinsAt(git, onto, reader, files), pinsAt(git, head, reader, files), pinsAt(git, base, reader, files)]);
    for (const slug of [...new Set(a.map((p) => p.repo))].sort()) {
      const upstream = up.tracked.get(slug);
      const written = [commitsOn(a, slug), commitsOn(b, slug)] as const;
      const first = commitsOn(z, slug).join();
      if (!upstream || !written[1].length || written[0].join() === written[1].join() || [...a, ...b].some((p) => p.repo === slug && p.how !== "rev")) continue;
      // Only one side moved it: that side's pin is the merge's.
      if (written[0].join() === first || written[1].join() === first) continue;
      const h = await historyOf(up, upstream);
      const [x, y, w] = [await fullCommits(h.git, written[0]), await fullCommits(h.git, written[1]), await fullCommits(h.git, commitsOn(z, slug))];
      // A short `rev` and the full commit it abbreviates are one pin.
      if (x.join() === y.join() || x.join() === w.join() || y.join() === w.join()) continue;
      out.push({ slug, upstream, commit: await highestNeeded(h.git, h.head, [...x, ...y]), onto: x, head: y });
    }
  }
  return out;
}

/**
 * What is wrong with the pins of merge `made` on the disputed dependencies: each is pinned once, by `rev`, at the commit the dispute names. Where it
 * names none, at a side's own pin, or at a commit of the first-parent history of the dependency's default branch that holds every pin
 * of either side that is on that branch; when one of the onto side's pins is not on it, only the onto side's own pin. A manifest or lockfile that cannot be read may hide a pin, so it is a problem too.
 */
export async function disputeProblems(git: Git, up: Upstreams, made: string, disputes: readonly PinDispute[]): Promise<string[]> {
  const out: string[] = [];
  for (const reader of READERS.filter((r) => r.repin)) {
    const names = new Set((await git.must(["ls-tree", "-r", "--name-only", "-z", made])).split("\0"));
    const files = new Set([...names].filter((p) => reader.repin!.manifest(p)));
    const pins = await pinsAt(git, made, reader, files, (path, why) => { if (names.has(path)) out.push(`the pins in ${path} cannot be checked: ${why}`); });
    for (const d of disputes) {
      // Both sides pin it by `rev`. A branch or tag moves, whatever commit the lockfile has for it now.
      const moving = pins.find((p) => p.repo === d.slug && p.how !== "rev");
      if (moving) { out.push(`${d.slug} must be pinned by \`rev\` in every manifest and the lockfile; the merge pins ${moving.how === "default" ? "its default branch" : `${moving.how} ${moving.ref ?? ""}`}`); continue; }
      const h = await historyOf(up, d.upstream);
      const has = async (sha: string) => /^[0-9a-f]{40}$/.test(sha) && (await h.git.git(["cat-file", "-e", `${sha}^{commit}`])).code === 0 && await isAncestor(h.git, sha, h.head);
      const onFirstParent = async (sha: string) => await has(sha) && await firstHolding(h.git, sha, h.head) === sha;
      const at = await fullCommits(h.git, commitsOn(pins, d.slug));
      const pinned = at.map((c) => c.slice(0, 12)).join(", ") || "no commit";
      if (d.commit !== null) {
        if (at.join() !== d.commit) out.push(`${d.slug} must be pinned at ${d.commit} in every manifest and the lockfile; the merge pins ${pinned}`);
        // The branch may have been rewritten since the session started; the next try works out the commit again.
        else if (!await onFirstParent(d.commit)) out.push(`${d.slug} is pinned at ${pinned}, which its default branch no longer has: the branch was rewritten during this try`);
        continue;
      }
      if (at.length !== 1) { out.push(`${d.slug} must be pinned at one commit in every manifest and the lockfile; the merge pins ${pinned}`); continue; }
      const c = at[0]!;
      if (c.startsWith("?")) { out.push(`${d.slug} is pinned at ${c.slice(1)}, which names no single commit of it: pin the full commit`); continue; }
      // A pin of the default branch's side that the dependency's branch does not hold cannot be shown to be preserved by any other commit, the
      // pull request's own pin included: only the default branch's own pin keeps its code compiling.
      const offBranch = [];
      for (const was of d.onto) if (!await has(was)) offBranch.push(was);
      if (offBranch.length) {
        if (!d.onto.includes(c)) out.push(`${d.slug} is pinned at ${pinned}, but the default branch's pin ${offBranch[0]!.slice(0, 12)} is not on its default branch, so it cannot be checked that another commit holds it: pin the default branch's own commit`);
        continue;
      }
      if (d.onto.includes(c) || d.head.includes(c)) continue;
      if (!await onFirstParent(c)) { out.push(`${d.slug} is pinned at ${pinned}, which is not on the first-parent history of its default branch`); continue; }
      for (const [side, pins] of [["the default branch's", d.onto], ["the pull request's", d.head]] as const) {
        for (const was of pins) if (await has(was) && !await isAncestor(h.git, was, c)) out.push(`${d.slug} is pinned at ${pinned}, which does not hold ${was.slice(0, 12)}, ${side} pin`);
      }
    }
  }
  return out;
}

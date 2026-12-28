// Commits in AutoCraft's clones (src/github/git.ts, the clones under fixupDir()). The processes may share one clone directory or each
// have their own, and a job may go on in another process than it began in, so a commit one process has is not taken to be in
// another's clone: it is fetched from GitHub (cloneWith).
//
// Some commits AutoCraft makes never reach GitHub: the merge commit a conflict or ci-fix workspace is seeded at, the tip of a merge
// train car whose CI has not started, an implementation whose push failed. They are kept in the database (`unpushed_commits`) as a git
// pack of the commit and the objects its parents do not have (keepUnpushed), and a clone that lacks one takes it from there, its
// parents first (restoreUnpushed); one the database cannot give it is fetched from GitHub like any other (restoreOrGet). git checks
// the pack as it takes it: its checksum, and each object's id from its content.
import { spawn } from "node:child_process";
import { CloneIncompleteError, githubRepairFetch, repairClone, type RepairFetch } from "./clone-repair.ts";
import { loadUnpushed, pruneUnpushed as pruneRows, saveUnpushed, touchUnpushed, type UnpushedCommit } from "../data/build/index.ts";
import type { Db } from "../db/index.ts";
import { InfraError } from "../effects/infra.ts";
import { EXEC_TIMEOUT_MS } from "../github/exec.ts";
import { exec, fixupDir, Git, GIT_ENV, gitDirEnv, HARDENING } from "../github/git.ts";
import { ghNameOf, ownerOf, slugOf } from "../owners.ts";

/** The largest pack of an unpushed commit that is kept. A merge's own objects are its merged files and their directories, usually a few KiB. */
export const UNPUSHED_MAX_BYTES = 8 * 1024 * 1024;
/** How long an unpushed commit no live workspace is based on is kept after it was last made or asked to be kept. */
export const UNPUSHED_KEEP_MS = 3 * 24 * 60 * 60_000;

/** Fetches commit `sha` of `repo` into AutoCraft's clone `g` as `refs/workspace/<ref>`; throws when the fetch fails. */
export type CommitFetch = (g: Git, repo: string, sha: string, ref: string) => Promise<void>;

/** A failed fetch of a commit as the caller reads it: one that does not say GitHub lacks the commit is the github layer's. */
const fetchFailure = (e: unknown): unknown => (commitGone(e) ? e : new InfraError("github", (e as Error).message, { cause: e }));

/** The commit fetch of AutoCraft's clones: the commit alone from GitHub. A failure that may pass throws InfraError("github"). */
export const githubCommitFetch: CommitFetch = async (g, repo, sha, ref) => {
  const url = `https://github.com/${slugOf(repo)}.git`;
  try {
    await g.must(["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", url, `+${sha}:refs/workspace/${ref}`]);
  } catch (e) {
    throw fetchFailure(e);
  }
};

/** The repair of a parent (restoreUnpushed): the repair's fetch from GitHub, its failures read as githubCommitFetch's. */
const githubParentRepair: RepairFetch = async (dir, repo, sha) => {
  try {
    await githubRepairFetch(dir, repo, sha);
  } catch (e) {
    throw fetchFailure(e);
  }
};

/** git's words, in a failed fetch of a commit, for a commit the server does not have. */
const COMMIT_GONE = /not our ref|couldn't find remote ref|unadvertised object|no such remote ref/i;

/** Whether a failed fetch of a commit (cloneWith, or the clone repair's fetch) says GitHub has no such commit. */
export const commitGone = (e: unknown): boolean => e instanceof Error && /^git fetch failed:/.test(e.message) && COMMIT_GONE.test(e.message);

/** Kept commits read before, null for one the database does not have. */
type KnownCommits = ReadonlyMap<string, UnpushedCommit | null>;

const holds = async (g: Git, sha: string): Promise<boolean> => (await g.git(["cat-file", "-e", `${sha}^{commit}`])).code === 0;
const lastLine = (s: string): string => s.trim().split("\n").filter((l) => l.trim()).pop() ?? "";

/** A local git command in the clone at `dir` with bytes in and out; `out` is null once it passed `maxOut` bytes, which ends the command. */
function gitBytes(dir: string, args: string[], input: string | Uint8Array, maxOut = Infinity): Promise<{ out: Buffer | null }> {
  return new Promise((ok, fail) => {
    const p = spawn("git", [...HARDENING, ...args], { env: { ...process.env, ...GIT_ENV, ...gitDirEnv(dir) }, stdio: ["pipe", "pipe", "pipe"], timeout: EXEC_TIMEOUT_MS });
    const chunks: Buffer[] = [];
    let size = 0, err = "";
    p.stdout.on("data", (d: Buffer) => {
      size += d.length;
      if (size > maxOut) p.kill();
      else chunks.push(d);
    });
    p.stderr.on("data", (d: Buffer) => (err = (err + d.toString("utf8")).slice(-4096)));
    p.on("error", fail);
    p.on("close", (code, signal) => {
      if (size > maxOut) ok({ out: null });
      else if (code === 0) ok({ out: Buffer.concat(chunks) });
      else fail(new Error(`git ${args[0]} failed: ${lastLine(err) || (signal ? `killed by ${signal}` : `exit ${code}`)}`));
    });
    p.stdin.on("error", () => {});
    p.stdin.end(input);
  });
}

/**
 * Keeps commit `sha` of `repo`, which the clone `g` holds and GitHub does not have, in the database. `on`: the commits it is packed
 * without (its parents when left out), which another process can get: on GitHub, or kept here themselves. False when it is not kept (a
 * pack over UNPUSHED_MAX_BYTES, or one git could not make), which is logged: only a process with this clone can read the commit then.
 */
export async function keepUnpushed(db: Db, g: Git, repo: string, sha: string, o: { on?: readonly string[]; log?: (line: string) => void } = {}): Promise<boolean> {
  const at = (): string => new Date().toISOString();
  if (await touchUnpushed(db, repo, sha, at())) return true;
  const log = o.log ?? ((line: string) => console.error(line));
  const lost = `the unpushed commit ${sha.slice(0, 8)} of ${repo} is not kept in the database, so only a process with this clone can read it`;
  let parents: string[], pack: Buffer | null;
  try {
    parents = o.on ? [...new Set(o.on)] : (await g.must(["rev-parse", `${sha}^@`])).split("\n").map((l) => l.trim()).filter(Boolean);
    pack = (await gitBytes(g.dir, ["pack-objects", "--revs", "--thin", "--delta-base-offset", "--stdout", "-q"], [sha, ...parents.map((p) => `^${p}`)].join("\n") + "\n", UNPUSHED_MAX_BYTES)).out;
  } catch (e) {
    log(`${lost}: ${(e as Error).message}`);
    return false;
  }
  if (!pack) {
    log(`${lost}: its pack is over ${UNPUSHED_MAX_BYTES / 1024 ** 2} MiB`);
    return false;
  }
  await saveUnpushed(db, { repo, sha, parents, pack }, at());
  return true;
}

/**
 * Puts commit `sha` of `repo` from the database into the clone `g`, which lacks it: first the commits it was packed without (from the
 * database, else with `fetch`; one the clone holds with objects missing is repaired with `repair`), then its pack, which git installs
 * whole. False when the database does not have it. Throws when a parent could not be fetched or repaired or git refused the pack.
 * `known`: rows the caller read already (loadUnpushedAll).
 */
export async function restoreUnpushed(db: Db, g: Git, repo: string, sha: string, fetch: CommitFetch = githubCommitFetch, repair: RepairFetch = githubParentRepair, known?: KnownCommits): Promise<boolean> {
  const c = known?.has(sha) ? known.get(sha) : await loadUnpushed(db, repo, sha);
  if (!c) return false;
  for (const [i, p] of c.parents.entries()) {
    if (await holds(g, p)) {
      // The pack leaves out what the parents have, and GitHub cannot repair this commit afterwards: a parent a fetch left
      // without some of its objects is made whole first.
      const { missing } = await repairClone(g, repo, p, { fetch: repair });
      if (missing.length) throw new CloneIncompleteError(repo, p, missing);
    } else {
      await restoreOrGet(db, g, repo, p, async () => { await fetch(g, repo, p, `parent-${i}`); return true; }, fetch, repair, known);
    }
  }
  await gitBytes(g.dir, ["index-pack", "--stdin", "--fix-thin"], c.pack);
  if ((await g.git(["cat-file", "-e", `${sha}^{commit}^{tree}`])).code !== 0) throw new Error(`the kept pack of ${repo}@${sha.slice(0, 8)} does not hold the commit`);
  return true;
}

/**
 * Puts commit `sha`, which the clone `g` lacks, into it: from the database (restoreUnpushed with `fetch` and `repair`), else with
 * `get`, which fetches it from GitHub and says whether the clone has it now. A restore that fails does not keep `get` from trying:
 * GitHub has some kept commits too (a car's tip once its CI start pushed it). The restore's error is thrown when GitHub does not
 * have the commit either; a fetch that failed for another reason throws its own.
 */
async function restoreOrGet(db: Db, g: Git, repo: string, sha: string, get: () => Promise<boolean>, fetch?: CommitFetch, repair?: RepairFetch, known?: KnownCommits): Promise<boolean> {
  let failed: { error: unknown } | null = null;
  try {
    if (await restoreUnpushed(db, g, repo, sha, fetch, repair, known)) return true;
  } catch (error) {
    failed = { error };
  }
  let got: boolean;
  try {
    got = await get();
  } catch (e) {
    throw failed && commitGone(e) ? failed.error : e;
  }
  if (!failed) return got;
  if (!got) throw failed.error;
  console.error(`the kept pack of ${repo}@${sha.slice(0, 8)} could not be restored, so the commit was fetched from GitHub: ${(failed.error as Error).message}`);
  return true;
}

/**
 * Whether the clone `g` of `repo` has commit `sha`, taken from the database or fetched from GitHub when it lacks it. Throws when
 * the database's copy could not be restored and the fetch brought none either, and InfraError("github") when the fetch failed
 * for a reason other than GitHub lacking the commit (false is only that).
 */
export async function haveCommit(db: Db, g: Git, repo: string, sha: string, known?: KnownCommits): Promise<boolean> {
  return await holds(g, sha) || await restoreOrGet(db, g, repo, sha, () => haveGithubCommit(g, repo, sha), undefined, undefined, known);
}

/** haveCommit for a commit GitHub has, such as a PR's head: the database is not asked for it. */
export async function haveGithubCommit(g: Git, repo: string, sha: string): Promise<boolean> {
  const r = await g.fetchCommitChecked(ownerOf(repo), ghNameOf(repo), sha);
  if (r.have) return true;
  if (r.failed === null) return false;
  const e = new Error(r.failed);
  if (commitGone(e)) return false;
  throw fetchFailure(e);
}

/**
 * AutoCraft's clone of `repo` with `sha`, which a clone that lacks it takes from the database, else fetches as refs/workspace/<ref>;
 * throws when neither gives it (restoreOrGet).
 */
export async function cloneWith(db: Db, repo: string, sha: string, ref = "base", fetch: CommitFetch = githubCommitFetch): Promise<Git> {
  const g = new Git(exec, fixupDir(), repo);
  await g.init();
  if (!await holds(g, sha)) await restoreOrGet(db, g, repo, sha, async () => { await fetch(g, repo, sha, ref); return true; }, fetch);
  return g;
}

/** Deletes the kept commits past UNPUSHED_KEEP_MS that no live workspace needs; returns how many. */
export const pruneUnpushed = (db: Db, nowMs = Date.now()): Promise<number> => pruneRows(db, new Date(nowMs - UNPUSHED_KEEP_MS).toISOString());

// Git for the train, in AutoCraft's bare clone: questions about commits, and the writing of them. Every answer is known, refused
// (GitHub says it has no such commit) or unknown: a killed process or a missing object says nothing about the code.
import { rm } from "node:fs/promises";
import { failReason } from "../github/exec.ts";
import type { BatchGit } from "../merge/batch-git.ts";
import { slugOf } from "../owners.ts";
import { hash, keyOf, Merger, pathsOf, type Merge } from "./merge-tree.ts";
import type { Answer, Commit } from "./types.ts";

export const known = <T>(value: T): Answer<T> => ({ is: "known", value });
export const refused = (reason: string): Answer<never> => ({ is: "refused", reason });
export const unknown = (why: unknown): Answer<never> => ({ is: "unknown", why: String((why as Error)?.message ?? why).replace(/\s+/g, " ").trim().slice(0, 300) });

/** One path of a resolved conflict: the file that takes the place of `was` (null: there is none). */
export type Change = { path: string; was: string | null; mode: string; blob: string | null };
const NO_COMMIT = /not our ref|couldn't find remote ref|unadvertised object/i;

export class TrainGit {
  readonly git: BatchGit;
  readonly repo: string;
  /** The fixed author and committer of every commit of the train. */
  private readonly who: { name: string; email: string };
  readonly command: string;
  constructor(git: BatchGit, repo: string, who: { name: string; email: string }, command = "git") {
    [this.git, this.repo, this.who, this.command] = [git, repo, who, command];
  }

  /** Brings these commits into the clone by id. Known: the clone has it. Refused: GitHub has no such commit. */
  async have(shas: readonly string[]): Promise<Map<string, Answer<true>>> {
    const answers = new Map<string, Answer<true>>(shas.map((sha) => [sha, known(true)]));
    try {
      const fetch = (some: string[]) =>
        this.git.git(["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", `https://github.com/${slugOf(this.repo)}.git`, ...some]);
      const lacks = await this.git.missing(shas);
      for (let at = 0; at < lacks.length; at += 200) {
        const some = lacks.slice(at, at + 200);
        let said = await fetch(some);
        // One commit that is gone fails the fetch of all, so then each is asked for alone.
        const oneByOne = some.length > 1 && !said.signal && NO_COMMIT.test(said.stderr);
        for (const sha of await this.git.missing(some)) {
          if (oneByOne) said = await fetch([sha]);
          if (oneByOne && !(await this.git.missing([sha])).length) continue;
          answers.set(sha, !said.signal && NO_COMMIT.test(said.stderr) ? refused(`GitHub has no commit ${sha}`) : unknown(`${sha} could not be fetched: ${failReason(said)}`));
        }
      }
    } catch (error) {
      for (const sha of shas) answers.set(sha, unknown(error));
    }
    return answers;
  }

  /** Whether `old` is in the history of `sha`. */
  async contains(sha: string, old: string): Promise<Answer<boolean>> {
    if (sha === old) return known(true);
    try {
      for (const answer of (await this.have([sha, old])).values()) if (answer.is !== "known") return answer;
      const said = await this.git.git(["merge-base", "--is-ancestor", old, sha]);
      return said.signal || said.code > 1 || said.code < 0 ? unknown(said.stderr || "git merge-base was killed") : known(said.code === 0);
    } catch (error) {
      return unknown(error);
    }
  }

  /** Which of `shas` are in the history of `sha`, with one walk. All must be in the clone. */
  async containedIn(sha: string, shas: readonly string[]): Promise<Set<string>> {
    if (!shas.length) return new Set();
    const outside = new Set((await this.git.must(["rev-list", "--stdin"], { input: `^${sha}\n${shas.join("\n")}\n` })).split("\n"));
    return new Set(shas.filter((one) => !outside.has(one)));
  }

  /** containedIn as an answer, for any commit `sha`. */
  async among(sha: string, shas: readonly string[]): Promise<Answer<Set<string>>> {
    try {
      const have = (await this.have([sha])).get(sha)!;
      return have.is === "known" ? known(await this.containedIn(sha, shas)) : have;
    } catch (error) {
      return unknown(error);
    }
  }

  /** The commit a branch is at on GitHub by git's own protocol, a second route beside the API; null: there is no such branch. */
  async remoteHead(branch: string): Promise<Answer<string | null>> {
    try {
      const said = await this.git.git(["ls-remote", `https://github.com/${slugOf(this.repo)}.git`, `refs/heads/${branch}`]);
      if (said.code !== 0 || said.signal) return unknown(`git ls-remote failed: ${failReason(said)}`);
      const sha = /^([0-9a-f]{40,64})\t/.exec(said.stdout)?.[1];
      return sha || !said.stdout.trim() ? known(sha ?? null) : unknown("git ls-remote gave an answer that does not parse");
    } catch (error) {
      return unknown(error);
    }
  }

  async commitOf(sha: string): Promise<Answer<Commit>> {
    try {
      const have = (await this.have([sha])).get(sha)!;
      return have.is === "known" ? known({ sha, tree: await this.git.treeOf(sha) }) : have;
    } catch (error) {
      return unknown(error);
    }
  }

  /** The newest commit time among these. */
  async dateOf(shas: readonly string[]): Promise<Answer<number>> {
    try {
      const times = (await this.git.must(["log", "--no-walk=unsorted", "--format=%ct", ...shas])).split("\n").filter(Boolean).map(Number);
      return times.length && times.every(Number.isFinite) ? known(1000 * Math.max(...times)) : unknown("the commit times could not be read");
    } catch (error) {
      return unknown(error);
    }
  }

  write(tree: string, parents: string[], message: string, at: number): Promise<string> {
    return this.git.mergeCommit(tree, parents, `${message}\n`, this.who, `${Math.max(0, Math.floor(at / 1000))} +0000`);
  }

  /** `tree` with these files in it. */
  private async withChanges(tree: string, changes: Change[]): Promise<string> {
    const env = { GIT_INDEX_FILE: `${this.git.dir}/train-${process.pid}-${hash(tree, String(performance.now())).slice(0, 16)}` };
    try {
      await this.git.must(["read-tree", tree], { env });
      const lines = changes.map(({ mode, blob, path }) => (blob ? `${mode} ${blob}\t${path}\0` : `0 ${"0".repeat(tree.length)}\t${path}\0`));
      await this.git.must(["update-index", "-z", "--index-info"], { env, input: lines.join("") });
      return (await this.git.must(["write-tree"], { env })).trim();
    } finally {
      await rm(env.GIT_INDEX_FILE, { force: true });
    }
  }

  /** The conflict of merging `sha` into `onto`, and what the tree `resolved` changes to resolve it. */
  async conflictOf(onto: string, sha: string, resolved: string | null): Promise<Answer<{ key: string; tree: string; clean: boolean; paths: string[]; changes: Change[] }>> {
    const merger = new Merger(this.git.dir, this.command);
    try {
      for (const answer of (await this.have([onto, sha])).values()) if (answer.is !== "known") return answer;
      const merge = await merger.merge(onto, sha);
      const paths = pathsOf(merge);
      const raw = resolved ? (await this.git.must(["diff-tree", "-r", "-z", "--raw", "--no-renames", "--full-index", merge.tree, resolved])).split("\0") : [];
      const changes: Change[] = [];
      for (let i = 0; i + 1 < raw.length; i += 2) {
        const [, mode = "", was = "", blob = ""] = raw[i]!.split(" ");
        const none = (id: string) => (/^0+$/.test(id) ? null : id);
        // Conflicting files are named by the key; any other file must be as it was.
        changes.push({ path: raw[i + 1]!, was: paths.includes(raw[i + 1]!) ? "" : none(was), mode, blob: none(blob) });
      }
      return known({ key: keyOf(merge, onto, sha), tree: merge.tree, clean: merge.clean, paths, changes });
    } catch (error) {
      return unknown(error);
    } finally {
      merger.close();
    }
  }

  /** The merge with this resolution. A file outside the conflict is changed only where it still is what the resolution changed. */
  async resolve(merge: Merge, changes: Change[]): Promise<string> {
    const others = changes.filter((change) => change.was !== "").map((change) => change.path);
    const rows = others.length ? (await this.git.must(["ls-tree", "-z", merge.tree, "--", ...others])).split("\0").filter(Boolean) : [];
    const now = new Map(rows.map((row) => [row.slice(row.indexOf("\t") + 1), row.split(/[ \t]/)[2]]));
    return this.withChanges(merge.tree, changes.filter((change) => change.was === "" || (now.get(change.path) ?? null) === change.was));
  }
}

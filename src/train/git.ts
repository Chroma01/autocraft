// Git for the train, in AutoCraft's bare clone: questions about commits, and the writing of them. Every answer is known, refused
// (GitHub says it has no such commit) or unknown: a killed process or a missing object says nothing about the code.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { failReason } from "../github/exec.ts";
import type { BatchGit } from "../merge/batch-git.ts";
import { slugOf } from "../owners.ts";
import { Merger } from "./merge-tree.ts";
import type { Answer, Commit } from "./types.ts";

export const known = <T>(value: T): Answer<T> => ({ is: "known", value });
export const refused = (reason: string): Answer<never> => ({ is: "refused", reason });
export const unknown = (why: unknown): Answer<never> => ({ is: "unknown", why: String((why as Error)?.message ?? why).replace(/\s+/g, " ").trim().slice(0, 300) });

const NO_COMMIT = /not our ref|couldn't find remote ref|unadvertised object/i;
const NAMED = /not our ref ([0-9a-f]{40,64})/i;

export class TrainGit {
  readonly git: BatchGit;
  readonly repo: string;
  /** The fixed committer of every commit of the train, and the author of those that `write` is given none for. */
  readonly who: { name: string; email: string };
  readonly command: string;
  private kept = "";
  constructor(git: BatchGit, repo: string, who: { name: string; email: string }, command = "git") {
    [this.git, this.repo, this.who, this.command] = [git, repo, who, command];
  }

  /**
   * Brings these commits into the clone by id. Known: the clone has it. Refused: GitHub has no such commit. In a shallow clone all are
   * unknown: git takes the commits at the cut for beginnings, so ancestors look like strangers and merges conflict that would not.
   */
  async have(shas: readonly string[]): Promise<Map<string, Answer<true>>> {
    if (existsSync(join(this.git.dir, "shallow"))) return new Map(shas.map((sha) => [sha, unknown(`the clone of ${this.repo} is shallow: without its whole history git's answers about it cannot be trusted`)]));
    const answers = new Map<string, Answer<true>>(shas.map((sha) => [sha, known(true)]));
    try {
      const fetch = (some: string[]) =>
        this.git.git(["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", `https://github.com/${slugOf(this.repo)}.git`, ...some]);
      const lacks = await this.git.missing(shas);
      for (let at = 0; at < lacks.length; at += 200) {
        let some = lacks.slice(at, at + 200);
        let said = await fetch(some);
        // One commit that is gone fails the fetch of all. GitHub names it, so the others are asked for without it.
        for (let gone; some.length > 1 && !said.signal && said.code !== 0 && some.includes(gone = NAMED.exec(said.stderr)?.[1] ?? ""); said = await fetch(some)) {
          answers.set(gone, refused(`GitHub has no commit ${gone}`));
          some = some.filter((sha) => sha !== gone);
        }
        // Where it names none, each is asked for alone.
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

  /** The files that `sha` changes since it left the history of `head`, as the pull request of `sha` shows them. A renamed file has both names. */
  async changed(head: string, sha: string): Promise<Answer<string[]>> {
    try {
      for (const answer of (await this.have([head, sha])).values()) if (answer.is !== "known") return answer;
      return known((await this.git.must(["diff", "--name-only", "--no-renames", "-z", `${head}...${sha}`])).split("\0").filter(Boolean));
    } catch (error) {
      return unknown(error);
    }
  }

  /** The newest commit that both histories have. */
  async parted(a: string, b: string): Promise<Answer<Commit>> {
    try {
      for (const answer of (await this.have([a, b])).values()) if (answer.is !== "known") return answer;
      return await this.commitOf((await this.git.must(["merge-base", a, b])).trim());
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

  /** Keeps the default branch's head under a ref. A fetch names what the clone has by its refs: without one it brings the whole history. */
  async keepHead(sha: string): Promise<void> {
    if (this.kept === sha) return;
    // Another process that sets it at the same time does as well.
    const said = await this.git.git(["update-ref", "refs/train/head", sha]);
    if (said.code === 0) this.kept = sha;
  }

  write(tree: string, parents: string[], message: string, at: number, author?: { name: string; email: string }): Promise<string> {
    return this.git.mergeCommit(tree, parents, `${message}\n`, this.who, `@${Math.max(0, Math.floor(at / 1000))} +0000`, author);
  }
  /** The tree of merging `sha` into `onto`, and whether they merge without a conflict. */
  async conflictOf(onto: string, sha: string): Promise<Answer<{ tree: string; clean: boolean }>> {
    const merger = new Merger(this.git.dir, this.command);
    try {
      for (const answer of (await this.have([onto, sha])).values()) if (answer.is !== "known") return answer;
      const { tree, clean } = await merger.merge(onto, sha);
      return known({ tree, clean });
    } catch (error) {
      return unknown(error);
    } finally {
      merger.close();
    }
  }
}

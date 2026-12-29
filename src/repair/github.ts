// GitHub's and git's side of a repair batch (src/repair/step.ts): heads are read live, merges are made in memory in the cached bare
// clone (no working tree, no code of the pull requests runs), and the writes go through src/github/write.ts.
import type { Db } from "../db/index.ts";
import { exec as realExec, fixupDir, type Exec } from "../github/git.ts";
import { InfraError } from "../effects/infra.ts";
import type { GuardedRepo } from "../github/guard.ts";
import { ghClosePr, ghDeleteOwnBranch, ghOpenPr, httpStatus, pushRepairBranch, type Writer } from "../github/write.ts";
import { forkOf } from "../github/fork.ts";
import { pipelineActor } from "../github/pipeline-account.ts";
import { liveOf } from "../github/guard.ts";
import { Client, type Querier } from "../mirror.ts";
import { BatchGit } from "../merge/batch-git.ts";
import { suspects } from "../merge/batch-blame.ts";
import type { Location } from "../core/failure-locations.ts";
import type { Resolution } from "../data/landing/index.ts";
import { loadRepos } from "../data/mirror/index.ts";
import { branchAt, changedFrom, failed, githubOf, grantOf, ownGrant, PR_URL, type CarryGithub, type CarryOpened } from "../item/carry.ts";
import { repairBranch, type ItemKey } from "../item/contract.ts";
import { ghNameOf, ownerOf, slugOf } from "../owners.ts";
import type { BatchMember } from "../data/repair/index.ts";

/** What a batch's step reads and writes outside the database. `item`: a member of the batch, whose approval grants the write. */
export type RepairGithub = Pick<CarryGithub, "openOn" | "mirror"> & {
  /** The heads on GitHub now of those of `numbers` that are open and no draft; one read, whatever their number. */
  liveHeads(db: Db, repo: string, numbers: readonly number[]): Promise<Map<number, string>>;
  /** The files the member's own commits change, from their merge base with the default branch at `base`. */
  authorChanges(db: Db, repo: string, base: string, member: BatchMember): Promise<string[]>;
  /** The default branch's head now. */
  mainHead(db: Db, repo: string): Promise<string>;
  /** The commit that merges `head` into `tip`, the same one at every try; null when they conflict. */
  merge(db: Db, repo: string, tip: string, member: BatchMember): Promise<string | null>;
  /**
   * The commit that merges the member into `tip` with a stored resolution of its conflict: one made onto `tip`, or one made onto a
   * commit `base` holds, when it merges into `tip` cleanly. Null: it does not fit.
   */
  mergeResolved(db: Db, repo: string, o: { base: string; tip: string; member: BatchMember; resolution: Resolution }): Promise<string | null>;
  /**
   * Pushes `sha` to the batch's branch with a lease on `expect`, where the batch left it (null: nowhere; `first`: wherever a try that
   * stored nothing left it). A branch at `sha` is left. `moveOnly`: a branch that does not exist is left so too, for it is not pushed
   * but put back where the batch stands.
   */
  push(db: Db, o: { item: ItemKey; id: number; sha: string; expect: string | null | "first"; moveOnly?: true }): Promise<void>;
  /**
   * Opens the batch's pull request; one a try before opened is given, for GitHub keeps one open per branch. The branch is first put at
   * `sha`, as `push` with `expect: "first"` does, under the same grant: one that a try that stopped left elsewhere does not open it.
   */
  open(db: Db, o: { item: ItemKey; id: number; sha: string; base: string; title: string; body: string }): Promise<CarryOpened>;
  /** Closes the batch's own pull request with `text`; one that is no longer open counts as closed. */
  closeOwn(db: Db, pr: ItemKey, text: string): Promise<void>;
  /**
   * Deletes the batch's branch, for a batch that ends before its pull request got the row whose merge or close deletes it. The write is
   * made under the approval of the first of `items` that still has one, else under the grant to clean up AutoCraft's own work; a branch
   * that is gone counts as deleted.
   */
  dropBranch(db: Db, repo: string, id: number, items: readonly ItemKey[]): Promise<void>;
  /** The members a failure at `locations` of the batch's pull request at `tip` (its head now, which may be past the batch's own) points at, each with why. */
  blame(db: Db, repo: string, o: { base: string; tip: string; members: readonly BatchMember[]; locations: readonly Location[] }): Promise<Map<number, string>>;
};

export function repairGithubOf(o: { exec?: Exec; root?: string; querier?: () => Querier } = {}): RepairGithub {
  const run = o.exec ?? realExec, root = o.root ?? fixupDir();
  let client: Querier | undefined;
  const querier = o.querier ?? (() => (client ??= new Client(1000, undefined, { waits: false })));
  const carry = githubOf({ exec: run, root, querier });
  // The seam lives for one job: the account does not change in it.
  const actors = new Map<string, ReturnType<typeof pipelineActor>>();
  const actorOf = (db: Db, repo: string): ReturnType<typeof pipelineActor> => actors.get(repo) ?? actors.set(repo, pipelineActor(db, repo, run)).get(repo)!;
  const gits = new Map<string, BatchGit>();
  const gitOf = (repo: string): BatchGit => gits.get(repo) ?? gits.set(repo, new BatchGit(run, root, repo)).get(repo)!;
  const w = (db: Db): Writer => ({ db, login: "repair" });
  const have = async (repo: string, sha: string): Promise<void> => {
    const git = gitOf(repo);
    if (!(await git.hasCommit(sha)) && !(await git.fetchCommit(ownerOf(repo), ghNameOf(repo), sha))) throw new InfraError("github", `${repo}: the commit ${sha.slice(0, 7)} could not be fetched`);
  };
  const commit = async (db: Db, repo: string, tree: string, tip: string, m: BatchMember): Promise<string> => {
    const git = gitOf(repo), parents = [tip, m.head];
    const { name, email } = await actorOf(db, repo);
    return await git.mergeCommit(tree, parents, `Merge pull request #${m.number}\n`, { name, email }, await git.fixedDate(parents));
  };
  /** Puts the batch's branch at `o.sha` on `fork` under `g`, as `RepairGithub.push` says. */
  const pushTo = async (db: Db, g: GuardedRepo, fork: string, { item, id, sha, expect, moveOnly }: Parameters<RepairGithub["push"]>[1]): Promise<void> => {
    const branch = repairBranch(id), at = await branchAt(run, fork, branch);
    if (at === sha || (moveOnly && at === null)) return;
    if (expect !== "first" && at !== expect) throw new Error(`the branch ${branch} is at ${at?.slice(0, 7) ?? "no commit"}, not where the batch left it`);
    const r = await pushRepairBranch(w(db), g, gitOf(item.repo), { repo: item.repo, remote: fork, branch, sha, expect: at });
    if (r.code !== 0) throw failed(`${item.repo}: the repair batch's branch was not pushed`, r);
  };
  return {
    openOn: carry.openOn, mirror: carry.mirror,

    async liveHeads(db, repo, numbers) {
      const read = await liveOf(db, querier()).heads!(repo, numbers);
      return new Map([...read].flatMap(([n, r]): [number, string][] => (r.state === "OPEN" && !r.draft ? [[n, r.head]] : [])));
    },

    async authorChanges(_db, repo, base, m) {
      // The base was fetched by an earlier job: a clone of this one has it only when it is warm.
      await have(repo, base);
      await have(repo, m.head);
      return await changedFrom(gitOf(repo), { repo, number: m.number }, { mainHead: base, main: "the default branch", head: m.head });
    },

    async mainHead(db, repo) {
      const branch = (await loadRepos(db, { names: [repo] })).get(repo)?.default_branch ?? "main";
      try { return await gitOf(repo).fetchMain(ownerOf(repo), ghNameOf(repo), branch); }
      catch (e) { throw e instanceof InfraError ? e : new InfraError("github", `${repo}: ${branch} could not be fetched: ${e instanceof Error ? e.message : String(e)}`); }
    },

    async merge(db, repo, tip, m) {
      await have(repo, tip);
      await have(repo, m.head);
      const tree = await gitOf(repo).mergeTree(tip, m.head);
      return tree === null ? null : await commit(db, repo, tree, tip, m);
    },

    async mergeResolved(db, repo, { base, tip, member, resolution: r }) {
      if (!r.commit) return null;
      const git = gitOf(repo);
      await have(repo, tip);
      await have(repo, member.head);
      const kept = await git.keptCommit(r.commit, r.remote, r.branch);
      if (kept === "unknown") throw new InfraError("github", `${repo}#${member.number}: its stored resolution could not be fetched`);
      if (kept === "gone") return null;
      if (r.base === tip) return await commit(db, repo, await git.treeOf(r.commit), tip, member);
      // Made onto a commit of the default branch the batch holds already: what it adds beyond the head is in the batch.
      const held = await git.git(["merge-base", "--is-ancestor", r.base, base]);
      if (held.code !== 0) return null;
      const tree = await git.mergeTree(tip, r.commit);
      return tree === null ? null : await commit(db, repo, tree, tip, member);
    },

    push: async (db, o) => {
      const g = await grantOf(db, o.item);
      await pushTo(db, g, await forkOf(w(db), g, run, (await actorOf(db, o.item.repo)).login, o.item.repo), o);
    },

    async open(db, { item, id, sha, base, title, body }) {
      const g = await grantOf(db, item), branch = repairBranch(id);
      const fork = await forkOf(w(db), g, run, (await actorOf(db, item.repo)).login, item.repo);
      await pushTo(db, g, fork, { item, id, sha, expect: "first" });
      const r = await ghOpenPr(w(db), g, run, "repair-pr", { repo: item.repo, target: `${item.repo}:${branch}`, base, head: `${fork.split("/")[0]}:${branch}`, title, body }, { by: "fixed" }, { branch, batch: id });
      const url = r.stdout.trim().split("\n").pop() ?? "", m = PR_URL.exec(url);
      if (r.code === 0 && m) return { number: Number(m[1]), url };
      // A create whose answer was lost may have opened it.
      const again = (await carry.openOn(db, item, branch))[0];
      if (again) return again.pr;
      throw failed(`${item.repo}: the repair batch's pull request was not opened`, r);
    },

    async closeOwn(db, pr, text) {
      const g = await ownGrant(db, pr.repo);
      if (!g) throw new InfraError("github", `${pr.repo}#${pr.number}: no grant to close AutoCraft's own pull request`);
      const r = await ghClosePr(w(db), g, run, { repo: pr.repo, number: pr.number }, { by: "fixed" }, text);
      if (r.code === 0) return;
      const state = await run("gh", ["pr", "view", String(pr.number), "--repo", slugOf(pr.repo), "--json", "state", "--jq", ".state"]);
      if (state.code !== 0 || state.stdout.trim() === "OPEN" || httpStatus(r) === 429) throw failed(`${pr.repo}#${pr.number}: the repair batch's pull request was not closed`, r);
    },

    async dropBranch(db, repo, id, items) {
      const branch = repairBranch(id);
      // The first member's approval that still stands; else the grant to clean up AutoCraft's own work, which needs none.
      let g: GuardedRepo | null = null;
      for (const item of items) {
        try { g = await grantOf(db, item); break; } catch (e) { if (e instanceof InfraError) throw e; }
      }
      g ??= await ownGrant(db, repo);
      if (!g) throw new Error(`${repo}: no grant to delete the repair batch's branch`);
      const fork = await forkOf(w(db), g, run, (await actorOf(db, repo)).login, repo);
      const r = await ghDeleteOwnBranch(w(db), g, run, { repo, remote: fork, branch }, { batch: id });
      if (r.code !== 0) throw failed(`${repo}: the repair batch's branch was not deleted`, r);
    },

    async blame(_db, repo, { base, tip, members, locations }) {
      for (const sha of [base, tip, ...members.map((m) => m.head)]) await have(repo, sha);
      return await suspects(gitOf(repo), { base_sha: base, commit_sha: tip }, members.map((m) => ({ number: m.number, head_oid: m.head })), locations);
    },
  };
}

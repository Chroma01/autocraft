// The train's writes to GitHub. Each may be repeated: it looks first at what is there, and a write whose answer was lost is found done
// by the next try. All go through src/github/write.ts.
import { guardRepo, guardTrain, type GuardedLand } from "../github/guard.ts";
import { failReason, type ExecResult } from "../github/exec.ts";
import { beginGroup, endGroup, ghCancelRuns, ghClosePr, ghDeleteOwnBranch, ghMergeLanding, ghMergeTrain, ghOpenPr, ghRerunMainFailed, ghTrainPrState, inGroup, openRunsAt, pushTrainBranch, type Writer } from "../github/write.ts";
import { AUTO_RULE } from "../item/contract.ts";
import { loadMergeCheck } from "../data/merge/index.ts";
import { FINAL_RERUN_REFUSAL } from "../merge/train/ci.ts";
import { landingCheck, mergeCheckOn, reopenMergeCheck } from "../merge/check.ts";
import { slugOf } from "../owners.ts";
import { graph, saidNo, type Reach } from "./ask.ts";
import { build } from "./build.ts";
import { finished } from "./attempts.ts";
import { readAttempts, runsOf } from "./checks-read.ts";
import { known, refused, unknown } from "./git.ts";
import { carBranch, type Rows } from "./io.ts";
import { isProbe, startProbe } from "./probe.ts";
import { FOR_GOOD } from "./retry.ts";
import { helpFor } from "./judge.ts";
import type { Action, Answer, Entry } from "./types.ts";
import { readHead } from "./world.ts";

/** A build that takes longer goes on beside the step, and the next try finds the commit here. */
const REBUILD_MS = 60_000;

type Of<D extends Action["do"]> = Extract<Action, { do: D }>;
type Pull = { number: number; state: string; headRefOid: string; isCrossRepository: boolean };

export class TrainWrites {
  private readonly reach: Reach;
  private readonly rows: Rows;
  private readonly w: Writer;
  constructor(reach: Reach, rows: Rows, writer: Partial<Writer> = {}) {
    [this.reach, this.rows, this.w] = [reach, rows, { db: reach.db, login: "train", ...writer }];
  }

  /** The entries a commit would land: those of its car and of the cars below. */
  private chain(sha: string): Entry[] {
    const ids: number[] = [];
    for (let car = this.rows.cars.find((one) => one.tip.sha === sha); car; car = this.rows.cars.find((one) => one.id === car!.parent)) ids.unshift(...car.members);
    return ids.flatMap((id) => this.rows.entries.find((entry) => entry.id === id && entry.state !== "landed") ?? []);
  }
  private async grant(entries: readonly Entry[], merge = false): Promise<Answer<GuardedLand>> {
    const got = await guardTrain(this.reach.db, this.rows.repo, entries.map((entry) => ({ number: entry.pr, head: entry.sha })), entries.some((entry) => entry.approval.by === AUTO_RULE), merge);
    return "refused" in got ? refused(got.refused) : known(got);
  }
  private said(result: ExecResult): Answer<null> {
    return result.code === 0 && !result.signal ? known(null) : saidNo(result);
  }

  /** The PRs of a commit's branch, the newest first. */
  private async pulls(sha: string): Promise<Answer<Pull[]>> {
    const said = await graph<{ nodes?: (Pull | null)[] }>(this.reach, new Map([["found", `pullRequests(headRefName: "${carBranch(sha)}", first: 20, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { number state headRefOid isCrossRepository } }`]]));
    const found = said.get("found")!;
    if (found.is !== "known") return found;
    const nodes = found.value.nodes;
    if (!Array.isArray(nodes) || nodes.includes(null)) return unknown("GitHub's answer on the PR is not complete");
    return known((nodes as Pull[]).filter((node) => !node.isCrossRepository && node.headRefOid === sha));
  }

  /** Makes sure the branch of a commit is on GitHub. Refused: it is there at another commit. */
  async push(sha: string, entries = this.chain(sha)): Promise<Answer<null>> {
    const { git } = this.reach;
    const there = await git.remoteHead(carBranch(sha));
    if (there.is !== "known") return there;
    if (there.value) return there.value === sha ? known(null) : refused(`the branch of ${sha} is at ${there.value}`);
    if ((await git.have([sha])).get(sha)!.is !== "known") {
      const made = await Promise.race([this.buildAgain(sha), new Promise<Answer<null>>((late) => setTimeout(late, REBUILD_MS, unknown(`${sha} is being built again`)).unref())]);
      if (made.is !== "known") return made;
    }
    const grant = await this.grant(entries);
    if (grant.is !== "known") return grant;
    const pushed = await pushTrainBranch(this.w, grant.value, git.git, { repo: this.rows.repo, branch: carBranch(sha), sha });
    // What the push said may be lost: the branch itself tells.
    const after = await git.remoteHead(carBranch(sha));
    if (after.is !== "known") return after;
    return after.value === sha ? known(null) : unknown(`the push of ${sha} did not arrive: ${failReason(pushed)}`);
  }

  /** Builds the commit of a car that is neither here nor on GitHub. The same input gives the same commit. */
  private async buildAgain(sha: string): Promise<Answer<null>> {
    const { cars, entries, jobs } = this.rows;
    const job = jobs.find((one) => one.kind === "build" && one.result?.tip.sha === sha);
    const car = cars.find((one) => one.tip.sha === sha);
    const input = job?.kind === "build" ? job.input : car?.kind === "train" ? { on: car.on, sync: car.sync?.sha ?? null, entries: car.members, probe: null, resolutions: jobs.flatMap((one) => (one.kind === "resolution" && one.result?.resolved ? [one.input.key] : [])) } : null;
    if (!input) return unknown(`${sha} is neither here nor on GitHub, and nothing says how it was built`);
    const some = input.entries.flatMap((id) => entries.find((entry) => entry.id === id) ?? []);
    if (some.length < input.entries.length) return unknown(`${sha} is neither here nor on GitHub, and an entry of it is gone`);
    const built = await build(this.reach.git, input, some, await helpFor(this.reach, some));
    if (built.is !== "known") return built;
    return built.value.tip.sha === sha ? known(null) : unknown(`building ${sha} again gave ${built.value.tip.sha}`);
  }

  async open({ sha, wait }: Of<"open">): Promise<Answer<null>> {
    if (isProbe(this.rows, sha)) return (await this.startProbe(sha, wait)) ?? known(null);
    const had = await this.pulls(sha);
    if (had.is !== "known") return had;
    if (had.value.some((pull) => pull.state !== "CLOSED")) return known(null);
    const pushed = await this.push(sha);
    if (pushed.is !== "known") return pushed;
    const entries = this.chain(sha);
    const grant = await this.grant(entries);
    if (grant.is !== "known") return grant;
    const car = this.rows.cars.find((one) => one.tip.sha === sha);
    const own = car?.members.length ?? 0;
    const title = `Merge train: ${own} pull request${own === 1 ? "" : "s"}`;
    const body = ["Tests these approved pull requests together, and lands them when it passes:", "",
      ...entries.map((entry) => `- #${entry.pr} at ${entry.sha}`)].join("\n").slice(0, 60_000);
    return this.said(await ghOpenPr(this.w, grant.value, this.reach.exec, "batch-pr", { repo: this.rows.repo, target: `${this.rows.repo}:${carBranch(sha)}`, base: this.rows.train.branch, head: carBranch(sha), title, body, once: `${sha}:${had.value.length}` }, { by: "fixed" }));
  }

  private async startProbe(sha: string, wait: string): Promise<Answer<null> | null> {
    const pushed = await this.push(sha);
    if (pushed.is !== "known") return pushed;
    const grant = await this.grant([]);
    return grant.is === "known" ? startProbe(this.reach, this.rows, this.w, grant.value, sha, wait) : grant;
  }

  async merge({ sha, pull, over }: Of<"merge">): Promise<Answer<null>> {
    const { db, exec } = this.reach;
    const { repo } = this.rows;
    const now = await this.pulls(sha);
    if (now.is !== "known") return now;
    const state = now.value.find((one) => one.number === pull)?.state;
    if (state === "MERGED") return known(null);
    if (state !== "OPEN") return state ? refused(`PR ${pull} is closed`) : unknown(`GitHub's answer does not have PR ${pull} at ${sha}`);
    const grant = await this.grant(this.chain(sha), true);
    if (grant.is !== "known") return grant;
    const land = () => (over.length ? this.landOver(sha, grant.value) : ghMergeTrain(this.w, grant.value, exec, { repo, number: pull, sha }).then((result) => this.said(result)));
    if (!await mergeCheckOn(db, repo)) return land();
    // A rule may let only a commit in that has AutoCraft's own merge check.
    const check = landingCheck(db, this.w, grant.value, exec, (await loadMergeCheck(db, repo, pull)) ?? null, { repo, number: pull, head: sha, text: "Merges now" });
    const group = await beginGroup(this.w, [check.planned]);
    const posted = await inGroup(group, check.post);
    await endGroup(this.w, group, { statements: check.rows(), locks: [] });
    const merged = posted.ok ? await land() : unknown(`the merge check could not be posted: ${posted.reason}`);
    if (merged.is === "refused") await reopenMergeCheck(db, this.w, grant.value, exec, { repo, number: pull, head: sha, prev: check.now() });
    return merged;
  }

  /**
   * Lands a car that fails only as the default branch does. GitHub does not merge a PR with a failed required check, so the merge commit is
   * made here and pushed onto the head it was made on; GitHub refuses the push when the default branch has moved.
   */
  private async landOver(sha: string, grant: GuardedLand): Promise<Answer<null>> {
    const { git } = this.reach;
    const head = await readHead(this.reach, this.rows);
    if (head.is !== "known") return head;
    // The PR may still read as open when the push of an earlier try arrived and its answer did not.
    const landed = await git.contains(head.value.sha, sha);
    if (landed.is !== "known" || landed.value) return landed.is === "known" ? known(null) : landed;
    const [merge, date] = [await git.conflictOf(head.value.sha, sha, null), await git.dateOf([head.value.sha, sha])];
    if (merge.is !== "known") return merge;
    if (date.is !== "known") return date;
    if (!merge.value.clean) return refused("it conflicts with the default branch");
    const text = `Merge ${grant.land.map(({ number }) => `#${number}`).join(", ")} into ${this.rows.train.branch}`;
    const commit = await git.write(merge.value.tree, [head.value.sha, sha], text, date.value);
    const pushed = await ghMergeLanding(this.w, grant, git.git, { repo: this.rows.repo, branch: this.rows.train.branch, expected: head.value.sha, tip: sha, merge: commit });
    if (pushed.code === 0 && !pushed.signal) return known(null);
    return !pushed.signal && /\[(remote )?rejected\]|stale info|protected branch|GH\d{3}/i.test(pushed.stderr) ? refused(failReason(pushed)) : unknown(failReason(pushed));
  }

  /** Runs these checks again, each only if the attempt named is still its last. Refused only when that can never be done (FOR_GOOD). */
  async rerun(action: Of<"rerun">): Promise<Answer<null>> {
    const answer = await this.runAgain(action);
    if (answer.is !== "refused" || answer.reason.startsWith(FOR_GOOD)) return answer;
    return FINAL_RERUN_REFUSAL.test(answer.reason) ? refused(`${FOR_GOOD}${answer.reason}`) : unknown(answer.reason);
  }
  private async runAgain({ sha, checks, wait }: Of<"rerun">): Promise<Answer<null>> {
    const { repo } = this.rows;
    const pushed = await this.push(sha);
    if (pushed.is !== "known") return pushed;
    const [runs, grant] = [await readAttempts(this.reach, sha), await this.grant(this.chain(sha))];
    if (runs.is !== "known") return runs;
    if (grant.is !== "known") return grant;
    const read = runs.value;
    const again = new Set<number>(), hung = new Set<number>();
    const never: string[] = [];
    let missing = false;
    for (const { name, attempt } of checks) {
      const last = (read.find((check) => check.name === name && check.app === "github-actions") ?? read.find((check) => check.name === name))?.attempts.at(-1);
      if (!last) { missing = true; continue; }
      if (last.attempt.n !== attempt) continue;
      const run = Number(/\/actions\/runs\/(\d+)/.exec(last.run.details_url ?? "")?.[1]);
      if (!run) { never.push(name); continue; }
      (finished(last.attempt) ? again : hung).add(run);
    }
    if (hung.size) {
      const ended = await this.cancelRuns(sha, [...hung]);
      return ended.is === "known" ? unknown("a check that hangs was cancelled; it runs again once GitHub has ended it") : ended;
    }
    for (const runId of again) {
      const result = await ghRerunMainFailed(this.w, grant.value, this.reach.exec, { repo, head: sha, runId });
      if (result.code !== 0 || result.signal) return this.said(result);
    }
    if (missing && !again.size) return (isProbe(this.rows, sha) ? await this.startProbe(sha, wait) : null) ?? this.start(sha, grant.value);
    return never.length && !again.size ? refused(`${FOR_GOOD}${never.join(", ")} is no job of GitHub Actions, so it cannot be run again from here`) : known(null);
  }

  /**
   * Starts a check that never appeared, once: its workflows again, or, when GitHub started none, the PR closed and opened again. GitHub
   * itself says whether that was done before: by the attempts of the runs, and by the PR's history.
   */
  private async start(sha: string, grant: GuardedLand): Promise<Answer<null>> {
    const { repo } = this.rows;
    const runs = await runsOf(this.reach, sha);
    if (runs.is !== "known") return runs;
    const here = runs.value.filter((run) => run.head_sha === sha);
    if (here.some((run) => run.status !== "completed")) return unknown("its workflows still run");
    const once = here.filter((run) => (run.run_attempt ?? 1) === 1);
    if (here.length && !once.length) return refused(`${FOR_GOOD}the check did not appear when all workflows ran again`);
    for (const { id } of once) {
      const result = await ghRerunMainFailed(this.w, grant, this.reach.exec, { repo, head: sha, runId: id, all: true });
      if (result.code !== 0 || result.signal) return this.said(result);
    }
    if (here.length) return known(null);
    const pulls = await this.pulls(sha);
    if (pulls.is !== "known") return pulls;
    const number = pulls.value.find((pull) => pull.state === "OPEN")?.number ?? pulls.value[0]?.number;
    if (!number) return unknown("it has no PR yet");
    // The total count of a timeline counts every event, whatever type was asked for.
    const past = (await graph<{ timelineItems?: { nodes?: unknown[] } }>(this.reach, new Map([["past", `pullRequest(number: ${number}) { timelineItems(itemTypes: [REOPENED_EVENT], first: 1) { nodes { __typename } } }`]]))).get("past")!;
    if (past.is !== "known") return past;
    const reopened = past.value.timelineItems?.nodes;
    if (!Array.isArray(reopened)) return unknown("GitHub's answer has no history of the PR");
    if (reopened.length) return refused(`${FOR_GOOD}GitHub started no workflow, also when the PR was opened again`);
    for (const state of ["closed", "open"] as const) {
      const result = await ghTrainPrState(this.w, grant, this.reach.exec, { repo, number, state });
      if (state === "open" && (result.code !== 0 || result.signal)) return this.said(result);
    }
    return known(null);
  }

  private async cancelRuns(sha: string, only: number[] | null): Promise<Answer<null>> {
    const { repo } = this.rows;
    const grant = await guardRepo(this.reach.db, repo, "close-own", "pipeline");
    if ("refused" in grant) return refused(grant.refused);
    const open = await openRunsAt(this.w, grant, this.reach.exec, { repo, head: sha });
    if ("off" in open) return saidNo(open.off);
    const done = await ghCancelRuns(this.w, grant, this.reach.exec, { repo, head: sha }, open.runs.filter((run) => !only || only.includes(run)));
    return "off" in done ? saidNo(done.off) : known(null);
  }
  cancel({ sha }: Of<"cancel">): Promise<Answer<null>> {
    return this.cancelRuns(sha, null);
  }

  /** Closes the PR that is still open, then deletes the branch. */
  async deleteBranch({ sha }: Of<"delete branch">): Promise<Answer<null>> {
    const { repo } = this.rows;
    const pulls = await this.pulls(sha);
    if (pulls.is !== "known") return pulls;
    const grant = await guardRepo(this.reach.db, repo, "close-own", "pipeline");
    if ("refused" in grant) return refused(grant.refused);
    for (const { number } of pulls.value.filter((pull) => pull.state === "OPEN")) {
      const closed = this.said(await ghClosePr(this.w, grant, this.reach.exec, { repo, number }, { by: "fixed" }, "Closing: the merge train does not need this test any more."));
      if (closed.is !== "known") return closed;
    }
    return this.said(await ghDeleteOwnBranch(this.w, grant, this.reach.exec, { repo, remote: slugOf(repo), branch: carBranch(sha) }));
  }
}

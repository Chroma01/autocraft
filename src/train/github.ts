// The train's writes to GitHub. Each may be repeated: it looks first at what is there, and a write whose answer was lost is found done
// by the next try. All go through src/github/write.ts.
import { guardRepo, guardTrain, guardTrainWrite, trainGates, type GuardedLand, type GuardedRepo, type TrainGates } from "../github/guard.ts";
import { githubIdentity, type GithubIdentity } from "../github/identity.ts";
import { failReason, type ExecResult } from "../github/exec.ts";
import { isUnsent } from "../github/unsent.ts";
import { beginGroup, endGroup, ghCancelRuns, ghClosePr, ghComment, ghDeleteOwnBranch, ghMergeLanding, ghMergeTrain, ghOpenPr, ghRerunRuns, ghTrainPrState, inGroup, openRunsAt, plannedWrite, pushTrainBranch, type PlannedWrite, type WriteGroup, type Writer } from "../github/write.ts";
import { AUTO_RULE } from "../item/contract.ts";
import { loadMergeCheck, mergeCheckRows } from "../data/merge/index.ts";
import { FINAL_RERUN_REFUSAL } from "../merge/train/ci.ts";
import { landingCheck, mergeCheckOn, reopenMergeCheck } from "../merge/check.ts";
import { slugOf } from "../owners.ts";
import { graph, saidNo, type Reach } from "./ask.ts";
import { build } from "./build.ts";
import { finished } from "./attempts.ts";
import { readAttempts, runsOf } from "./checks-read.ts";
import { known, refused, unknown } from "./git.ts";
import { carBranch, isDirect, type Rows } from "./io.ts";
import { isProbe, startProbe } from "./probe.ts";
import { FOR_GOOD, MISSING } from "./retry.ts";
import { helpFor } from "./judge.ts";
import type { Action, Answer, Entry, OutboxRow } from "./types.ts";
import { readHead } from "./world.ts";

/** A build that takes longer goes on beside the step, and the next try finds the commit here. */
const REBUILD_MS = 60_000;

/** The audit actions of a car's PR and of the train's comments, and what a PR is told that nobody needs any more. */
const OPENS = "batch-pr", TELLS = "train-comment", CLOSING = "Closing: the merge train does not need this test any more.";
const isAutomatic = (entry: Entry): boolean => entry.approval.by === AUTO_RULE;

/** A row of the outbox that is told on a PR. */
type Telling = OutboxRow & { pr: number };
type Of<D extends Action["do"]> = Extract<Action, { do: D }>;
type Pull = { number: number; state: string; headRefOid: string; baseRefName: string; isCrossRepository: boolean };
/** Reads the grant of a landing and makes the write with it. An answer that is not known: nothing was sent. */
type Send = (write: (grant: GuardedLand) => Promise<ExecResult>) => Promise<Answer<ExecResult>>;

export class TrainWrites {
  private readonly reach: Reach;
  private readonly rows: Rows;
  private readonly w: Writer;
  /** `identity`: the GitHub identity as just read; null: the first write reads it. */
  constructor(reach: Reach, rows: Rows, writer: Partial<Writer> = {}, identity: GithubIdentity | null = null) {
    [this.reach, this.rows, this.w] = [reach, rows, { db: reach.db, login: "train", identity: () => this.identityOf(), ...writer }];
    this.identity = identity && Promise.resolve(identity);
  }

  /** The entries a commit would land: those of its car and of the cars below. */
  private chain(sha: string): Entry[] {
    const ids: number[] = [];
    for (let car = this.rows.cars.find((one) => one.tip.sha === sha); car; car = this.rows.cars.find((one) => one.id === car!.parent)) ids.unshift(...car.members);
    return ids.flatMap((id) => this.rows.entries.find((entry) => entry.id === id && entry.state !== "landed") ?? []);
  }
  /** Read once for the writes of one step. None of them lands anything: a merge reads what it needs itself (landing). */
  private gates: Promise<TrainGates> | null = null;
  private gatesOf(): Promise<TrainGates> {
    return this.gates ??= this.withIdentity(() => trainGates(this.reach.db, this.rows.repo)).catch((error: unknown) => { this.gates = null; throw error; });
  }
  private identity: Promise<GithubIdentity> | null;
  private identityOf(): Promise<GithubIdentity> {
    return this.identity ??= githubIdentity(this.reach.db).catch((error: unknown) => { this.identity = null; throw error; });
  }
  /** What `read` reads, with the GitHub identity read anew beside it. */
  private async withIdentity<T>(read: () => Promise<T>): Promise<T> {
    const { db } = this.reach;
    const [value, identity] = await db.together(() => Promise.all([read(), githubIdentity(db)]));
    this.identity = Promise.resolve(identity);
    return value;
  }
  private async grant(entries: readonly Entry[]): Promise<Answer<GuardedRepo>> {
    const got = guardTrainWrite(await this.gatesOf(), this.rows.repo, entries.some(isAutomatic));
    return "refused" in got ? refused(got.refused) : known(got);
  }
  private async landing(entries: readonly Entry[]): Promise<Answer<GuardedLand>> {
    const got = await guardTrain(this.reach.db, this.rows.repo, entries.map((entry) => ({ number: entry.pr, head: entry.sha, approvedAt: entry.approval.at, newer: this.rows.standing[entry.id]?.newer ?? null })), entries.some(isAutomatic));
    return "refused" in got ? refused(got.refused) : known(got);
  }
  /** What a person approved is told also in a repo whose automatic work is off. */
  private async telling(pr: number): Promise<Answer<GuardedRepo>> {
    const { repo, entries, culprits } = this.rows;
    const person = [...entries, ...culprits].some((entry) => entry.pr === pr && !isAutomatic(entry));
    const repoGate = async () => (await this.gatesOf()).gate ?? { on: false, fix: false, merge: false, pipelineOn: false, mainFix: false };
    const got = await guardRepo(this.reach.db, repo, "comment", "pipeline", undefined, { members: person ? [{ ok: true }] : [], reads: { repoGate } });
    return "refused" in got ? refused(got.refused) : known(got);
  }

  /**
   * Runs the writes of one step as one group (src/github/write.ts beginGroup): the audit rows of those known beforehand begin in one insert, a
   * later one begins when it is made, and all results are recorded at the end. `within` runs a write in the group; work that outlives the step
   * must start outside it.
   */
  async together(actions: readonly Action[], comments: readonly Telling[], run: (within: <T>(fn: () => Promise<T>) => Promise<T>) => Promise<void>): Promise<void> {
    const failed = (error: unknown) => this.reach.log?.(`merge train ${this.rows.repo}: the audit of this step's writes: ${String(error)}`);
    let group: WriteGroup | null = null;
    // Without the group each write begins and ends its own row.
    if (actions.length || comments.length) group = await this.plan(actions, comments).then((rows) => beginGroup(this.w, rows)).catch((error: unknown) => { failed(error); return null; });
    try {
      await run((fn) => (group ? inGroup(group, fn) : fn()));
    } finally {
      if (group) await endGroup(this.w, group).catch(failed);
    }
  }

  /** The writes that these actions and comments make, as far as GitHub tells now. */
  private async plan(actions: readonly Action[], comments: readonly Telling[]): Promise<PlannedWrite[]> {
    const { repo } = this.rows, planned: Promise<PlannedWrite>[] = [];
    const about = actions.flatMap((one) => (one.do === "open" || one.do === "delete branch" ? [one] : []));
    const ending = actions.flatMap((one) => (one.do === "cancel" ? [one.sha] : []));
    const [seen, cleaning] = [about.length ? await this.pullsOf(about.map((one) => one.sha)) : new Map<string, Answer<Pull[]>>(), ending.length ? await this.cleaning() : null];
    this.seen = seen;
    if (cleaning?.is === "known") await Promise.all(ending.map(async (sha) => {
      const open = await openRunsAt(this.w, cleaning.value, this.reach.exec, { repo, head: sha });
      this.running.set(sha, open);
      if ("runs" in open) planned.push(...open.runs.map((run) => plannedWrite.cancel(this.w, cleaning.value, { repo, head: sha }, run)));
    }));
    for (const one of about) {
      const pulls = this.seen.get(one.sha)!;
      if (pulls.is !== "known") continue;
      const grant = one.do === "open" ? await this.grant(this.chain(one.sha)) : await this.cleaning();
      if (grant.is !== "known") continue;
      if (one.do === "open") {
        if (pulls.value.every((pull) => !this.counts(pull))) planned.push(plannedWrite.openPr(this.w, grant.value, OPENS, this.pullToOpen(one.sha, pulls.value.length)));
        continue;
      }
      for (const { number } of pulls.value.filter((pull) => pull.state === "OPEN")) planned.push(plannedWrite.closePr(this.w, grant.value, { repo, number }, { by: "fixed" }, CLOSING));
      planned.push(plannedWrite.deleteBranch(this.w, grant.value, "branch-delete", { repo, remote: slugOf(repo), branch: carBranch(one.sha) }));
    }
    for (const row of comments) {
      const grant = await this.telling(row.pr);
      if (grant.is === "known") planned.push(plannedWrite.comment(this.w, grant.value, TELLS, { repo, number: row.pr }, { by: "fixed" }, row.body, { trainKey: row.key }));
    }
    return Promise.all(planned);
  }

  /** Sends a row of the outbox. ghComment looks for the same text before it sends one again whose answer was lost. */
  async comment(row: Telling): Promise<Answer<null>> {
    const grant = await this.telling(row.pr);
    if (grant.is !== "known") return grant;
    return this.said(await ghComment(this.w, grant.value, this.reach.exec, TELLS, { repo: this.rows.repo, number: row.pr, pr: true }, { by: "fixed" }, row.body, { trainKey: row.key }));
  }
  private said(result: ExecResult): Answer<null> {
    return result.code === 0 && !result.signal ? known(null) : saidNo(result);
  }

  /** What the plan of this step read of the branches it writes to: each write uses it once. */
  private seen = new Map<string, Answer<Pull[]>>();
  private readonly running = new Map<string, Awaited<ReturnType<typeof openRunsAt>>>();
  /** The PRs of a commit's branch, the newest first. */
  private async pulls(sha: string): Promise<Answer<Pull[]>> {
    const seen = this.seen.get(sha);
    this.seen.delete(sha);
    return seen ?? (await this.pullsOf([sha])).get(sha)!;
  }
  private async pullsOf(shas: readonly string[]): Promise<Map<string, Answer<Pull[]>>> {
    const said = await graph<{ nodes?: (Pull | null)[] }>(this.reach, new Map(shas.map((sha, i) => [`found${i}`, `pullRequests(headRefName: "${carBranch(sha)}", first: 20, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { number state headRefOid baseRefName isCrossRepository } }`])));
    const read = (sha: string, i: number): Answer<Pull[]> => {
      const found = said.get(`found${i}`)!;
      if (found.is !== "known") return found;
      const nodes = found.value.nodes;
      if (!Array.isArray(nodes) || nodes.some((node) => !node?.baseRefName)) return unknown("GitHub's answer on the PR is not complete");
      return known((nodes as Pull[]).filter((node) => !node.isCrossRepository && node.headRefOid === sha));
    };
    return new Map(shas.map((sha, i) => [sha, read(sha, i)]));
  }

  /** The pull request with this number. Refused: its head is not this commit. */
  private async pullAt(number: number, sha: string): Promise<Answer<Pull[]>> {
    const found = (await graph<Pull>(this.reach, new Map([["own", `pullRequest(number: ${number}) { number state headRefOid baseRefName isCrossRepository }`]]))).get("own")!;
    if (found.is !== "known") return found;
    if (!found.value.state || !found.value.headRefOid || !found.value.baseRefName) return unknown("GitHub's answer on the PR is not complete");
    return found.value.headRefOid === sha ? known([found.value]) : refused(`the head of PR ${number} is ${found.value.headRefOid}, not ${sha}`);
  }

  private isOnDefault(pull: Pull): boolean {
    return pull.baseRefName === this.rows.train.branch;
  }
  /** Whether a PR stands for its commit: somebody may have turned one to another branch, and then the car needs a new one. */
  private counts(pull: Pull): boolean {
    return pull.state !== "CLOSED" && this.isOnDefault(pull);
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
      // That took a while.
      [this.gates, this.identity] = [null, null];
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
    const built = await build(this.reach.git, input, some, await helpFor(this.reach, some, { key: sha }));
    if (built.is !== "known") return built;
    return built.value.tip.sha === sha ? known(null) : unknown(`building ${sha} again gave ${built.value.tip.sha}`);
  }

  async open({ sha, wait }: Of<"open">): Promise<Answer<null>> {
    if (isProbe(this.rows, sha)) return (await this.startProbe(sha, wait)) ?? known(null);
    const had = await this.pulls(sha);
    if (had.is !== "known") return had;
    if (had.value.some((pull) => this.counts(pull))) return known(null);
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
    return this.said(await ghOpenPr(this.w, grant.value, this.reach.exec, OPENS, { ...this.pullToOpen(sha, had.value.length), title, body }, { by: "fixed" }));
  }
  private pullToOpen(sha: string, had: number) {
    return { repo: this.rows.repo, target: `${this.rows.repo}:${carBranch(sha)}`, base: this.rows.train.branch, head: carBranch(sha), once: `${sha}:${had}` };
  }

  private async startProbe(sha: string, wait: string): Promise<Answer<null> | null> {
    const pushed = await this.push(sha);
    if (pushed.is !== "known") return pushed;
    const grant = await this.grant([]);
    return grant.is === "known" ? startProbe(this.reach, this.rows, this.w, grant.value, sha, wait) : grant;
  }

  async merge({ sha, pull, over, onto }: Of<"merge">): Promise<Answer<null>> {
    const { db, exec } = this.reach;
    const { repo } = this.rows, entries = this.chain(sha);
    // The pull request of a contributor is read by its number: its branch is not ours, and has another name.
    const own = this.rows.cars.some((car) => car.tip.sha === sha && isDirect(car, this.rows.entries));
    // What failed there as the default branch does needs a car: only GitHub's own merge lands it.
    if (own && over.length) return refused(`${over.join(", ")} failed on it`);
    const now = own ? await this.pullAt(pull, sha) : await this.pulls(sha);
    if (now.is !== "known") return now;
    const found = now.value.find((one) => one.number === pull), state = found?.state;
    if (found && !this.isOnDefault(found)) return refused(`PR ${pull} is for ${found.baseRefName}, not for ${this.rows.train.branch}`);
    if (state === "MERGED") return known(null);
    if (state !== "OPEN") return state ? refused(`PR ${pull} is closed`) : unknown(`GitHub's answer does not have PR ${pull} at ${sha}`);
    const [grant, checkOn, posted] = await this.withIdentity(() => Promise.all([this.landing(entries), mergeCheckOn(db, repo), loadMergeCheck(db, repo, pull)]));
    if (grant.is !== "known") return grant;
    let maybeSent = false;
    // What comes before the write takes time, in which a hold or a withdrawn approval may arrive.
    const send: Send = async (write) => {
      const still = await this.landing(entries);
      if (still.is !== "known") return still;
      maybeSent = true;
      const result = await write(still.value).catch((error: unknown) => { maybeSent = !isUnsent(error); throw error; });
      maybeSent = result.sent !== false;
      return known(result);
    };
    const land = async (): Promise<Answer<null>> => {
      if (over.length) return this.landOver(sha, onto, entries, send);
      if (own) {
        // It was judged by what the default branch changed up to `onto`. GitHub's merge cannot name that head, so it is read once more.
        const head = await readHead(this.reach, this.rows);
        if (head.is !== "known") return unknown(`the default branch could not be read before the merge: ${head.is === "refused" ? head.reason : head.why}`);
        if (head.value.sha !== onto) return unknown("the default branch moved after the pull request was judged");
      }
      const result = await send((still) => ghMergeTrain(this.w, still, exec, { repo, number: pull, sha }));
      return result.is === "known" ? this.said(result.value) : result;
    };
    if (!checkOn) return land();
    // A rule may let only a commit in that has AutoCraft's own merge check.
    const check = landingCheck(db, this.w, grant.value, exec, posted ?? null, { repo, number: pull, head: sha, text: "Merges now" });
    // Its row comes first: should this process stop, a later step finds it and takes the success back (recheck).
    const group = await beginGroup(this.w, [check.planned], { statements: mergeCheckRows(db, check.intent), locks: [] });
    const done = await inGroup(group, check.post);
    const ended = await endGroup(this.w, group, { statements: done.ok || done.denied ? check.rows() : [], locks: [] }).then(() => null, (error: unknown) => unknown(error));
    if (!done.ok) {
      // GitHub may have it although its answer was lost. The run may be completed then, and only a new one is in progress again.
      if (!done.denied) await reopenMergeCheck(db, this.w, grant.value, exec, { repo, number: pull, head: sha, prev: null });
      return unknown(`the merge check could not be posted: ${done.reason}`);
    }
    const merged = ended ?? await land().catch((error: unknown) => unknown(error));
    // Its success would let anybody merge the PR. After a write whose answer was lost it stays: the commit may have landed.
    if (merged.is === "refused" || (merged.is === "unknown" && !maybeSent)) await reopenMergeCheck(db, this.w, grant.value, exec, { repo, number: pull, head: sha, prev: check.now() });
    return merged;
  }

  /** Puts the merge check of a car's PR back in progress. The success may be on GitHub although its row has no run, so it is always a new run. */
  async recheck(number: number, head: string): Promise<Answer<null>> {
    const { db, exec } = this.reach, grant = await this.cleaning();
    if (grant.is !== "known") return grant;
    return (await reopenMergeCheck(db, this.w, grant.value, exec, { repo: this.rows.repo, number, head, prev: null })) ? known(null) : unknown("the merge check could not be put back in progress");
  }

  /**
   * Lands a car that fails only as the default branch does. GitHub does not merge a PR with a failed required check, so the merge commit is
   * made here and pushed onto the head it was judged by (`onto`): a newer one may have repaired what the car fails. GitHub refuses the push
   * when the default branch has moved.
   */
  private async landOver(sha: string, onto: string | null, entries: readonly Entry[], send: Send): Promise<Answer<null>> {
    const { git } = this.reach;
    const head = await readHead(this.reach, this.rows);
    if (head.is !== "known") return head;
    // The PR may still read as open when the push of an earlier try arrived and its answer did not.
    const landed = await git.contains(head.value.sha, sha);
    if (landed.is !== "known" || landed.value) return landed.is === "known" ? known(null) : landed;
    if (head.value.sha !== onto) return unknown("the default branch moved after the car was judged");
    const [merge, date] = [await git.conflictOf(head.value.sha, sha), await git.dateOf([head.value.sha, sha])];
    if (merge.is !== "known") return merge;
    if (date.is !== "known") return date;
    if (!merge.value.clean) return refused("it conflicts with the default branch");
    const text = `Merge ${entries.map(({ pr }) => `#${pr}`).join(", ")} into ${this.rows.train.branch}`;
    const commit = await git.write(merge.value.tree, [head.value.sha, sha], text, date.value);
    const said = await send((still) => ghMergeLanding(this.w, still, git.git, { repo: this.rows.repo, branch: this.rows.train.branch, expected: head.value.sha, tip: sha, merge: commit }));
    if (said.is !== "known") return said;
    const pushed = said.value;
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
    const never: string[] = [], missing: string[] = [];
    for (const { name, attempt } of checks) {
      const last = (read.find((check) => check.name === name && check.app === "github-actions") ?? read.find((check) => check.name === name))?.attempts.at(-1);
      if (!last) { missing.push(name); continue; }
      if (last.attempt.n !== attempt) continue;
      const run = Number(/\/actions\/runs\/(\d+)/.exec(last.run.details_url ?? "")?.[1]);
      if (!run) { never.push(name); continue; }
      (finished(last.attempt) ? again : hung).add(run);
    }
    if (hung.size) {
      const ended = await this.cancelRuns(sha, [...hung]);
      return ended.is === "known" ? unknown("a check that hangs was cancelled; it runs again once GitHub has ended it") : ended;
    }
    const result = await ghRerunRuns(this.w, grant.value, this.reach.exec, { repo, head: sha, runIds: [...again] });
    if (result.code !== 0 || result.signal) return this.said(result);
    if (again.size) return known(null);
    const started = missing.length ? (isProbe(this.rows, sha) ? await this.startProbe(sha, wait) : null) ?? await this.start(sha, missing, grant.value) : known(null);
    if (!never.length || started.is === "unknown") return started;
    // This one is about checks that failed, so what it says of them must not be taken for the refusal of a missing one.
    const also = started.is === "refused" ? `; ${started.reason.replace(FOR_GOOD, "")}` : "";
    return refused(`${FOR_GOOD}${never.join(", ")} is no job of GitHub Actions, so it cannot be run again from here${also}`);
  }

  /**
   * Starts checks that never appeared, once: the workflows here that did not succeed run again, or, when GitHub started none at all, the PR
   * is closed and opened again. One that succeeded brings nothing new. GitHub itself says whether that was done before: by the attempts of
   * the runs, and by the PR's history.
   */
  private async start(sha: string, missing: string[], grant: GuardedRepo): Promise<Answer<null>> {
    const { repo } = this.rows;
    const runs = await runsOf(this.reach, sha);
    if (runs.is !== "known") return runs;
    const here = runs.value.filter((run) => run.head_sha === sha);
    if (here.some((run) => run.status !== "completed")) return unknown("its workflows still run");
    if (here.length) {
      const once = here.filter((run) => run.conclusion !== "success" && (run.run_attempt ?? 1) === 1);
      if (once.length) return this.said(await ghRerunRuns(this.w, grant, this.reach.exec, { repo, head: sha, runIds: once.map(({ id }) => id), all: true }));
      return refused(`${MISSING}${missing.map((name) => this.whyMissing(name)).join(" ")}`);
    }
    const pulls = await this.pulls(sha);
    if (pulls.is !== "known") return pulls;
    const own = pulls.value.filter((pull) => this.isOnDefault(pull));
    const number = own.find((pull) => pull.state === "OPEN")?.number ?? own[0]?.number;
    if (!number) return unknown("it has no PR yet");
    // The total count of a timeline counts every event, whatever type was asked for.
    const past = (await graph<{ timelineItems?: { nodes?: unknown[] } }>(this.reach, new Map([["past", `pullRequest(number: ${number}) { timelineItems(itemTypes: [REOPENED_EVENT], first: 1) { nodes { __typename } } }`]]))).get("past")!;
    if (past.is !== "known") return past;
    const reopened = past.value.timelineItems?.nodes;
    if (!Array.isArray(reopened)) return unknown("GitHub's answer has no history of the PR");
    if (reopened.length) return refused(`${MISSING}GitHub started no workflow, also when the PR was opened again`);
    for (const state of ["closed", "open"] as const) {
      const result = await ghTrainPrState(this.w, grant, this.reach.exec, { repo, number, state });
      if (state === "open" && (result.code !== 0 || result.signal)) return this.said(result);
    }
    return known(null);
  }

  /** Why nothing here can start this check, and what a person can do. */
  private whyMissing(name: string): string {
    const { repo, train } = this.rows, want = train.expected.find((one) => one.name === name);
    if (want && want.app !== "github-actions") return `"${name}" is no job of GitHub Actions, so it cannot be started from here.`;
    const paths = want?.paths ? `The car changes files that fit its "paths", or that could not be read; an operator can correct them` : `If only some cars need it, an operator can give it "paths"`;
    return `"${name}": GitHub did not start it for this car, and nothing is left to run again. ${paths} (merge expected --repo ${repo} set).`;
  }

  private async cancelRuns(sha: string, only: number[] | null): Promise<Answer<null>> {
    const { repo } = this.rows;
    const cleaning = await this.cleaning();
    if (cleaning.is !== "known") return cleaning;
    const grant = cleaning.value;
    const open = this.running.get(sha) ?? await openRunsAt(this.w, grant, this.reach.exec, { repo, head: sha });
    this.running.delete(sha);
    if ("off" in open) return saidNo(open.off);
    const done = await ghCancelRuns(this.w, grant, this.reach.exec, { repo, head: sha }, open.runs.filter((run) => !only || only.includes(run)));
    return "off" in done ? saidNo(done.off) : known(null);
  }
  cancel({ sha }: Of<"cancel">): Promise<Answer<null>> {
    return this.cancelRuns(sha, null);
  }

  private async cleaning(): Promise<Answer<GuardedRepo>> {
    const got = await guardRepo(this.reach.db, this.rows.repo, "close-own", "pipeline");
    return "refused" in got ? refused(got.refused) : known(got);
  }

  /** Closes the PR that is still open, then deletes the branch. */
  async deleteBranch({ sha }: Of<"delete branch">): Promise<Answer<null>> {
    const { repo } = this.rows;
    const pulls = await this.pulls(sha);
    if (pulls.is !== "known") return pulls;
    const cleaning = await this.cleaning();
    if (cleaning.is !== "known") return cleaning;
    const grant = cleaning.value;
    for (const { number } of pulls.value.filter((pull) => pull.state === "OPEN")) {
      const closed = this.said(await ghClosePr(this.w, grant, this.reach.exec, { repo, number }, { by: "fixed" }, CLOSING));
      if (closed.is !== "known") return closed;
    }
    return this.said(await ghDeleteOwnBranch(this.w, grant, this.reach.exec, { repo, remote: slugOf(repo), branch: carBranch(sha) }));
  }
}

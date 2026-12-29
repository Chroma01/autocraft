// The truth of the simulation: git, GitHub and the machines. Everything is a function of the seed and virtual time, and every past state can
// be read again, so an answer can be stale. A commit is the set of commits it contains, as a bit mask; its tree is the part that has content.
import type { Attempt, BuildInput, Built, Check, Entry, ExitReason, Failure, PrRead } from "../../../src/train/types.ts";

export const MIN = 60_000;
export const HOUR = 60 * MIN;
const APP = "github-actions";
/** A start by hand that does not show is made again after this long. */
const LOST_MS = 30 * MIN;

/** A number in [0, 1) that depends only on the text, so taking one event away moves no other. */
export function roll(text: string): number {
  let a = 0x9e3779b9;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  return ((a ^ (a >>> 15)) >>> 0) / 4294967296;
}

export type GitCommit = {
  sha: string; bit: bigint; has: bigint; tree: string;
  /** How a car's commit was made: `order` are the second parents of its merge commits. */
  made: { on: string; sync: string | null; order: string[]; pin: string | null } | null;
};
/** Something that fails when all of `needs` and nothing of `fix` is present: a test, or an error of the build, which hides the tests behind it. */
export type Defect = { needs: bigint; fix: bigint; check: string; test: string; build: boolean };
/** Two commits that do not merge without a resolution. */
export type Clash = { a: bigint; b: bigint; key: string; resolvable: boolean; personOnly: boolean; resolution: bigint };

export type PrState = {
  at: number; state: "open" | "closed" | "merged"; draft: boolean; base: string; head: string; hold: boolean; changes: number | null;
  approval: { sha: string; at: number; stands: PrRead["approval"] } | null; gone: boolean;
};
export type Pr = { n: number; log: PrState[]; needsPin: string | null };
type RealAttempt = { n: number; at: number; start: number | null; end: number; result: Attempt["state"]; failure: Failure | null; logLost: boolean;
  /** Every test it would have failed, also those it did not get to. */
  all: string[];
  /** The tree it tested, and whether it ran every test. */
  tree: string; full: boolean;
};
/** `has` is what it tests: a pull request's run tests the commit merged with the default branch of its opening, and reruns keep that. */
type Run = { sha: string; at: number; jobs: Map<string, RealAttempt[]>; foreign: Check[]; has: bigint;
  /** The commits whose files it chooses its tests by; null: it runs all. */
  changes: string[] | null;
};
/** `base`: the default branch at the opening. `again`: it was closed and opened again, so its run has a later one. */
export type CarPull = { number: number; sha: string; openedAt: number; closedAt: number; merged: boolean; base: GitCommit; again: boolean };

const JOBS = [
  { name: "build", min: 35, needs: null }, { name: "lint", min: 12, needs: null }, { name: "windows", min: 45, needs: null },
  { name: "test-1", min: 25, needs: "build" }, { name: "test-2", min: 27, needs: "build" }, { name: "test-3", min: 20, needs: "build" },
] as const;
export const TEST_JOBS = ["test-1", "test-2", "test-3", "windows"];
export const EXPECTED = JOBS.map((j) => ({ name: j.name as string, app: APP, usualMs: j.min * MIN }));

/** The run of a contributor's own pull request: GitHub tested its commit merged with `base`, the default branch of a while before. */
export type OwnRun = { at: number; base: GitCommit; checks: Check[] };

/** `ownCi`: pull requests have runs of their own, so that they may land without a car. */
export type WorldOptions = { seed: string; waitMs: number; machines: number; strict: boolean; ownCi?: boolean };
/** What breaks a job instead of its content. */
export type Infra = (sha: string, job: string, n: number, start: number) =>
  { kind: "setup" | "hang" | "cancelled" | "absent" } | { kind: "flaky"; test: string } | null;

export class World {
  readonly options: WorldOptions;
  readonly commits = new Map<string, GitCommit>();
  readonly defects: Defect[] = [];
  readonly clashes: Clash[] = [];
  readonly prs = new Map<number, Pr>();
  readonly runs = new Map<string, Run>();
  readonly ownRuns = new Map<string, OwnRun>();
  readonly pulls: CarPull[] = [];
  readonly main: { at: number; commit: GitCommit }[] = [];
  readonly branches = new Set<string>();
  readonly pins: string[] = [];
  infra: Infra = () => null;
  logLost: (key: string) => boolean = () => false;
  foreign: (sha: string) => Check[] = () => [];
  /** The job ends at its first failing test, and its log does not show the others. */
  stopsEarly: (key: string) => boolean = () => false;
  neverStarts: (sha: string) => boolean = () => false;
  /** Whether a change makes a pull request's run have a test it does not break. Some tests are reached by many changes, most by few. */
  reaches: (sha: string, test: string) => boolean = (sha, test) => roll(`${this.options.seed} ${sha} reaches ${test}`) < 0.5 * roll(`${this.options.seed} reached ${test}`) ** 2;
  /** GitHub tells of a change: a pull request's number, or null for anything else. */
  notify: (pr: number | null, at: number) => void = () => {};
  /** The run of a commit of the default branch: it starts when whoever moved the branch is done. */
  pushed: (sha: string) => void = () => {};
  private readonly dispatched = new Map<string, number>();
  stats = { runs: 0, reruns: 0, cancelled: 0, cancelledMs: 0 };
  /** Commits people put on the default branch: no pull request is guilty of them, also when its branch has them merged in. */
  foreigners = 1n;
  /** The pin commits of cars. */
  private repins = 0n;
  private bits = 0n;
  private content = 0n;
  private readonly trees = new Map<bigint, string>();
  private readonly free: number[];

  constructor(options: WorldOptions) {
    this.options = options;
    this.free = Array.from({ length: options.machines }, () => 0);
    this.main.push({ at: 0, commit: this.commit("main-0", 0n, true) });
  }

  // Git.

  commit(sha: string, parents: bigint, content: boolean, made: GitCommit["made"] = null): GitCommit {
    const old = this.commits.get(sha);
    if (old) return old;
    const bit = 1n << this.bits++;
    if (content) this.content |= bit;
    const has = parents | bit;
    const made_ = { sha, bit, has, tree: this.treeOf(has), made };
    this.commits.set(sha, made_);
    return made_;
  }
  private treeOf(has: bigint): string {
    const files = has & this.content;
    let tree = this.trees.get(files);
    if (!tree) this.trees.set(files, (tree = `tree-${this.trees.size}`));
    return tree;
  }
  get(sha: string): GitCommit {
    const found = this.commits.get(sha);
    if (!found) throw new Error(`no commit ${sha}`);
    return found;
  }
  contains(whole: GitCommit, part: string): boolean {
    return (whole.has & this.get(part).bit) !== 0n;
  }
  head(at = Infinity): GitCommit {
    let i = this.main.length - 1;
    while (i > 0 && this.main[i]!.at > at) i--;
    return this.main[i]!.commit;
  }
  /** The clashes that merging the two would meet. */
  clash(x: bigint, y: bigint): Clash[] {
    return this.clashes.filter((c) => ((x | y) & c.resolution) === 0n &&
      (((x & c.a) !== 0n && (y & c.b) !== 0n && (x & c.b) === 0n && (y & c.a) === 0n) || ((x & c.b) !== 0n && (y & c.a) !== 0n && (x & c.a) === 0n && (y & c.b) === 0n)));
  }
  /** Whether git merges the two. Two pin commits that do not know of each other change the same lines. */
  apart(x: bigint, y: bigint): boolean {
    return this.clash(x, y).length > 0 || ((x & ~y & this.repins) !== 0n && (y & ~x & this.repins) !== 0n);
  }
  /** What the default branch has that the commit lacks. */
  behind(tip: GitCommit, head: GitCommit): "nothing" | "commits" | "content" {
    const lacks = head.has & ~tip.has;
    return lacks === 0n ? "nothing" : (lacks & this.content) === 0n ? "commits" : "content";
  }
  broken(has: bigint): Defect[] {
    return this.defects.filter((d) => (has & d.needs) === d.needs && (has & d.fix) === 0n);
  }
  /** Null: git cannot make it, the sync itself conflicts. */
  build(input: BuildInput, entries: Entry[], limit: number): Built | null {
    const on = this.get(input.on);
    let base = on;
    if (input.sync && !this.contains(on, input.sync)) {
      const sync = this.get(input.sync);
      if (this.apart(on.has, sync.has)) return null;
      base = this.commit(`${on.sha}+${sync.sha}`, on.has | sync.has, false);
    }
    const out: Built = { tip: base, base: { sha: base.sha, tree: base.tree }, sync: null, pin: null, placed: [], contained: [], conflicts: [] };
    if (base !== on) out.sync = { sha: input.sync!, tree: this.get(input.sync!).tree };
    let has = base.has;
    const order: string[] = [];
    for (const e of entries) {
      if (out.placed.length >= Math.min(limit, input.max ?? Infinity)) break;
      const pr = this.get(e.sha);
      if ((has & pr.bit) !== 0n) { out.contained.push(e.id); continue; }
      const clashes = this.clash(has, pr.has);
      const open = clashes.find((c) => !input.resolutions.includes(c.key));
      if (open) { out.conflicts.push({ entry: e.id, key: open.key, personOnly: open.personOnly }); continue; }
      has |= pr.has;
      for (const c of clashes) has |= c.resolution;
      order.push(e.sha);
      out.placed.push(e.id);
    }
    const wanted = entries.filter((e) => out.placed.includes(e.id) && e.needsPin).map((e) => this.pins.indexOf(e.needsPin!));
    const pin = wanted.length ? this.pins[Math.max(...wanted)]! : null;
    if (pin && (has & this.get(pin).bit) === 0n) { out.pin = pin; has |= this.get(pin).has; }
    if (input.probe !== null || has !== base.has) {
      const name = `${input.probe === null ? "car" : `probe ${input.probe}`}(${base.sha}|${order.join(",")}|${input.resolutions.length ? has.toString(36) : ""}|${out.pin ?? ""})`;
      const short = `${input.probe === null ? "c" : "p"}${Math.floor(roll(name) * 2 ** 32).toString(36)}${Math.floor(roll(`${name}.`) * 2 ** 32).toString(36)}`;
      const made = this.commit(short, has, false, { on: on.sha, sync: out.sync?.sha ?? null, order, pin: out.pin });
      if (out.pin) this.repins |= made.bit;
      out.tip = { sha: made.sha, tree: made.tree };
    } else out.tip = out.base;
    if (!this.get(out.tip.sha).made) this.get(out.tip.sha).made = { on: on.sha, sync: out.sync?.sha ?? null, order, pin: out.pin };
    return out;
  }
  resolutionBit(key: string): bigint {
    return this.commit(`resolved ${key}`, 0n, true).bit;
  }

  // The default branch.

  moveMain(commit: GitCommit, at: number): void {
    this.main.push({ at, commit });
    this.pushed(commit.sha);
    for (const pr of this.prs.values()) if (this.state(pr).state === "open" && this.contains(commit, this.state(pr).head)) this.change(pr, at, { state: "merged" });
    this.notify(null, at);
  }
  outside(name: string, at: number, brings = 0n, content = true): GitCommit {
    const commit = this.commit(name, this.head().has | brings, content);
    if (content) this.foreigners |= commit.bit;
    this.moveMain(commit, at);
    return commit;
  }

  // Pull requests of people.

  state(pr: Pr, at = Infinity): PrState {
    let i = pr.log.length - 1;
    while (i > 0 && pr.log[i]!.at > at) i--;
    return pr.log[i]!;
  }
  change(pr: Pr, at: number, patch: Partial<PrState>): void {
    pr.log.push({ ...this.state(pr), ...patch, at });
    if (patch.approval && this.options.ownCi) this.testOwn(pr, patch.approval.sha, at);
    this.notify(pr.n, at);
  }
  /** Its CI has ended when it is approved. What GitHub merged it with may be up to 40 min older than that. */
  private testOwn(pr: Pr, sha: string, at: number): void {
    if (this.ownRuns.has(sha)) return;
    const base = this.head(at - roll(`${this.options.seed} own ${sha}`) * 40 * MIN), { has } = this.get(sha), broken = this.broken(has | base.has);
    const clashes = this.apart(has, base.has);
    this.ownRuns.set(sha, { at, base, checks: clashes ? [] : JOBS.map(({ name }): Check => {
      const tests = broken.filter((d) => d.check === name).map((d) => d.test);
      // Without the craft-libs commit it needs, it does not build.
      const failed = tests.length > 0 || (name === "build" && pr.needsPin !== null && !this.contains(this.get(sha), pr.needsPin));
      return { name, app: APP, attempts: [{ n: 1, state: failed ? "failed" : "success", startedAt: at - HOUR, endedAt: at, failure: failed ? { is: "known", value: { stage: "build", tests, complete: false } } : null }] };
    }) });
  }
  /** The files of these commits: one of its own for each, and one for each defect or conflict that takes several. */
  filesOf(commits: bigint): string[] {
    const own = [...this.commits.values()].filter(({ bit }) => (commits & bit & this.content) !== 0n).map(({ sha }) => sha);
    const isMany = (needs: bigint) => (needs & (needs - 1n)) !== 0n;
    return [...own, ...this.defects.filter(({ needs }) => isMany(needs) && (needs & commits) !== 0n).map(({ test }) => test), ...this.clashes.filter(({ a, b }) => ((a | b) & commits) !== 0n).map(({ key }) => key)];
  }
  /** GitHub merges a contributor's pull request, if it is still at this commit. */
  mergeOwn(pr: Pr, sha: string, at: number): string | null {
    const { state, base, head } = this.state(pr), tip = this.get(sha), main = this.head();
    if (state !== "open" || base !== "main") return "the pull request is not open";
    if (head !== sha) return "the head branch was modified";
    if (this.apart(tip.has, main.has)) return "the pull request conflicts with the base";
    if (this.options.strict && (main.has & ~tip.has) !== 0n) return "the head branch is not up to date with the base branch";
    this.moveMain(this.commit(`merge-${sha}-${this.main.length}`, main.has | tip.has, false), at);
    return null;
  }
  /** One complete read as it was at `at`, for an entry. */
  read(entry: Entry, at: number): PrRead {
    const s = this.state(this.prs.get(entry.pr)!, at);
    const newer = s.approval && s.approval.sha !== entry.sha && s.approval.at > entry.approval.at ? s.approval.sha : null;
    return {
      at, state: s.state, draft: s.draft, base: s.base, head: s.head, hold: s.hold ? { by: "kim", note: "wait" } : null,
      changesRequested: s.changes === null ? null : { by: "sam", at: s.changes }, approval: s.approval?.sha === entry.sha ? s.approval.stands : "stands",
      newerApproval: newer ? { sha: newer, containsThis: { is: "known", value: this.contains(this.get(newer), entry.sha) } } : null,
      commitExists: { is: "known", value: !s.gone }, inDefault: { is: "known", value: this.contains(this.head(at), entry.sha) },
    };
  }
  /** Why the entry must not land, as things stood in one state of its pull request. */
  reasons(s: PrState, entry: Pick<Entry, "sha" | "approval">): ExitReason[] {
    const out: ExitReason[] = [];
    if (s.hold) out.push("held");
    if (s.state === "closed") out.push("closed");
    if (s.draft) out.push("draft");
    if (s.changes !== null && s.changes > entry.approval.at) out.push("changes requested");
    if (s.approval?.sha === entry.sha && s.approval.stands !== "stands") out.push("approval gone");
    if (s.base !== "main") out.push("base changed");
    const newer = s.approval && s.approval.sha !== entry.sha && s.approval.at > entry.approval.at;
    if (s.gone || (newer && !this.contains(this.get(s.approval!.sha), entry.sha))) out.push("superseded");
    return out;
  }
  /** Every reason that was true at some moment between the two times. */
  reasonsBetween(entry: Entry, from: number, to: number): Set<ExitReason> {
    const log = this.prs.get(entry.pr)!.log;
    return new Set(log.filter((s, i) => s.at <= to && (log[i + 1]?.at ?? Infinity) >= from).flatMap((s) => this.reasons(s, entry)));
  }

  // Pull requests and CI of the cars.

  pull(sha: string, at: number): CarPull | null {
    const seen = this.pulls.filter((p) => p.sha === sha && p.openedAt <= at);
    return seen.find((p) => p.closedAt > at) ?? seen.find((p) => p.merged) ?? seen.at(-1) ?? null;
  }
  open(sha: string, at: number): string | null {
    if (!this.branches.has(sha)) return "the branch does not exist";
    if (this.pulls.some((p) => p.sha === sha && p.closedAt > at)) return "a pull request exists for this branch";
    this.pulls.push({ number: 100_000 + this.pulls.length, sha, openedAt: at, closedAt: Infinity, merged: false, base: this.head(), again: false });
    this.startPull(sha, at);
    return null;
  }
  private startPull(sha: string, at: number): void {
    const [{ has }, head] = [this.get(sha), this.head()];
    if (this.apart(has, head.has) || this.neverStarts(sha)) return;
    this.stats.runs++;
    const brings = has & ~head.has & this.content & ~this.foreigners;
    this.start(sha, at, has | head.has, [...this.commits.values()].filter((commit) => (brings & commit.bit) !== 0n).map((commit) => commit.sha));
  }
  /** Starts the workflows by hand on the commit's own branch, unless they were started: a run of every test on the commit itself. */
  dispatch(sha: string, at: number): string | null {
    if (!this.branches.has(sha)) return "the branch does not exist";
    if (this.runs.has(sha) || at - (this.dispatched.get(sha) ?? -Infinity) < LOST_MS) return null;
    this.dispatched.set(sha, at);
    if (this.neverStarts(sha)) return null;
    this.stats.runs++;
    this.startAll(sha, at);
    return null;
  }
  startAll(sha: string, at: number): void {
    this.start(sha, at, this.get(sha).has, null);
  }
  /** What the default branch had at the opening of the commit's pull requests that the commit lacks. */
  lacked(sha: string, at: number): "nothing" | "commits" | "content" {
    const tip = this.get(sha);
    const all = this.pulls.filter((p) => p.sha === sha && p.openedAt <= at)
      .map((p) => (!p.again ? this.behind(tip, p.base) : this.behind(tip, this.head(at)) === "nothing" ? "nothing" : "content"));
    return all.includes("content") ? "content" : (all.at(-1) ?? "nothing");
  }
  closePull(sha: string, at: number): void {
    const open = this.pulls.find((p) => p.sha === sha && p.closedAt > at);
    if (open) open.closedAt = at;
  }
  deleteBranch(sha: string, at: number): void {
    this.closePull(sha, at);
    this.branches.delete(sha);
  }
  merge(sha: string, at: number): string | null {
    const pull = this.pulls.find((p) => p.sha === sha && p.closedAt > at);
    if (!pull) return "the pull request is not open";
    const tip = this.get(sha);
    const head = this.head();
    if (this.apart(tip.has, head.has)) return "the pull request conflicts with the base";
    if (this.options.strict && (head.has & ~tip.has) !== 0n) return "the head branch is not up to date with the base branch";
    pull.closedAt = at;
    pull.merged = true;
    this.moveMain(this.commit(`merge-${sha}-${this.main.length}`, head.has | tip.has, false), at);
    return null;
  }

  private start(sha: string, at: number, has: bigint, changes: string[] | null): void {
    const run: Run = this.runs.get(sha) ?? { sha, at, jobs: new Map(), foreign: this.foreign(sha), has, changes };
    Object.assign(run, { has, changes });
    this.runs.set(sha, run);
    for (const job of JOBS) if (job.needs === null) this.schedule(run, job.name, at);
  }
  private runsTest(run: Run, test: string, needs: bigint): boolean {
    return run.changes?.some((sha) => (this.get(sha).bit & needs) !== 0n || this.reaches(sha, test)) ?? true;
  }
  private schedule(run: Run, name: string, at: number): void {
    const job = JOBS.find((j) => j.name === name)!;
    const attempts = run.jobs.get(name) ?? [];
    run.jobs.set(name, attempts);
    const n = attempts.length + 1;
    const key = `${this.options.seed} ${run.sha} ${name} ${n}`;
    const machine = this.free.indexOf(Math.min(...this.free));
    const start = Math.max(at + roll(`${key} wait`) * this.options.waitMs, this.free[machine]!);
    const infra = this.infra(run.sha, name, n, start);
    const took = job.min * MIN * (0.85 + 0.3 * roll(`${key} took`));
    const real: RealAttempt = { n, at, start, end: start + took, result: "success", failure: null, logLost: this.logLost(key), all: [], tree: this.treeOf(run.has), full: run.changes === null };
    const broken = this.broken(run.has).filter((d) => d.check === name && this.runsTest(run, d.test, d.needs));
    const tests = broken.map((d) => d.test);
    if (infra?.kind === "flaky" && this.runsTest(run, infra.test, 0n)) tests.push(infra.test);
    if (infra?.kind === "setup") Object.assign(real, { end: start + 15 * MIN, result: "failed", failure: { stage: "setup", tests: [], complete: false } });
    else if (infra?.kind === "hang") Object.assign(real, { end: start + 6 * HOUR, result: "timed out" });
    else if (infra?.kind === "cancelled") Object.assign(real, { end: start + took / 2, result: "cancelled" });
    else if (tests.length) {
      const stage = broken.some((d) => d.build) ? "build" : "tests";
      const all = [...new Set(tests)].toSorted();
      const early = this.stopsEarly(key);
      const place = (test: string) => roll(`${this.options.seed} runs ${test}`);
      const failure: Failure = { stage, tests: early ? all.toSorted((a, b) => place(a) - place(b)).slice(0, 1) : all, complete: stage === "tests" && !early };
      Object.assign(real, { end: start + took * (stage === "build" ? 0.8 : 1), result: "failed", failure, all });
    }
    this.free[machine] = real.end;
    if (infra?.kind === "absent") return;
    attempts.push(real);
    this.notify(null, real.end);
    for (const next of JOBS) {
      if (next.needs !== name || run.jobs.get(next.name)?.at(-1)?.result === "success") continue;
      if (real.result === "success") this.schedule(run, next.name, real.end);
      else {
        const list = run.jobs.get(next.name) ?? [];
        list.push({ n: list.length + 1, at: real.end, start: null, end: real.end, result: "skipped", failure: null, logLost: false, all: [], tree: real.tree, full: real.full });
        run.jobs.set(next.name, list);
      }
    }
  }
  /** GitHub refuses while the run goes on, and when the attempt is not the last one. */
  rerun(sha: string, checks: { name: string; attempt: number }[], at: number, probe = false): string | null {
    if (!this.branches.has(sha)) return "the branch does not exist";
    const run = this.runs.get(sha);
    if (!run && probe) return this.dispatch(sha, at);
    if (!run) {
      const pull = this.pulls.find((p) => p.sha === sha && p.closedAt > at);
      if (!pull) return "it has no open pull request";
      pull.again = true;
      this.startPull(sha, at);
      return null;
    }
    if ([...run.jobs.values()].some((list) => list.some((a) => a.end > at))) return "the workflow run is already running";
    if (checks.some((c) => (run.jobs.get(c.name)?.at(-1)?.n ?? 0) !== c.attempt)) return "the attempt is not the last one";
    const names = new Set<string>(checks.map((c) => c.name));
    for (const job of JOBS) if (names.has(job.name) && job.needs && run.jobs.get(job.needs)?.at(-1)?.result !== "success") names.add(job.needs);
    this.stats.reruns++;
    for (const job of JOBS) if (names.has(job.name) && !(job.needs && names.has(job.needs))) this.schedule(run, job.name, at);
    return null;
  }
  cancel(sha: string, at: number): void {
    const run = this.runs.get(sha);
    let cut = false;
    for (const [name, list] of run?.jobs ?? []) {
      for (const a of list) if (a.at <= at && a.end > at) { Object.assign(a, { end: at, result: "cancelled", failure: null }); cut = true; }
      run!.jobs.set(name, list.filter((a) => a.at <= at));
    }
    // The run of a commit that has landed with a car above it was not lost.
    if (!cut || this.contains(this.head(), sha)) return;
    this.stats.cancelled++;
    this.stats.cancelledMs += at - run!.at;
  }
  checks(sha: string, at: number): Check[] {
    const run = this.runs.get(sha), theirs = this.ownRuns.get(sha);
    if (!run && theirs) return theirs.at <= at ? theirs.checks : [];
    if (!run || run.at > at) return [];
    const own = [...run.jobs].map(([name, list]): Check => ({
      name, app: APP, workflow: ".github/workflows/ci.yml",
      attempts: list.filter((a) => a.at <= at).map((a): Attempt => {
        const state = a.end <= at ? a.result : a.start !== null && a.start <= at ? "running" : "queued";
        const failure = state !== "failed" ? null : a.logLost && at < a.end + HOUR ? ({ is: "unknown", why: "the log cannot be read" } as const)
          : ({ is: "known", value: a.failure! } as const);
        return { n: a.n, state, startedAt: a.start !== null && a.start <= at ? a.start : null, endedAt: a.end <= at ? a.end : null, failure, ...(a.full && { full: true }) };
      }),
    }));
    return [...run.foreign, ...own.filter((c) => c.attempts.length)];
  }
}

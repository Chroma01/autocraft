// The loop around decide: reads the world into a snapshot, writes intents in one guarded transaction, acts outside, writes the answers; and
// runs the jobs. Everything here is what a pod may do and know. Each `yield` is a boundary at which the pod can die.
import type {
  Action, Answer, BuildInput, Car, CarChecked, Check, Entry, Job, OutboxRow, Own, PrRead, Pull, Snapshot, Tip, Train, Verdict, Wait,
} from "../../../src/train/types.ts";
import { isCarCheck, signatureOf } from "../../../src/train/car-check-rules.ts";
import { isDirect } from "../../../src/train/io.ts";
import { asksOwn } from "../../../src/train/own.ts";
import { tried, unanswered } from "../../../src/train/retry.ts";
import { look } from "../../../src/train/view.ts";
import { Checker } from "./check.ts";
import { Faults } from "./faults.ts";
import { EXPECTED, HOUR, MIN, World, type GitCommit, type WorldOptions } from "./world.ts";

export type Decide = (snapshot: Snapshot, now: number) => Action[];
export type SimOptions = {
  seed: string; faults: string[]; scale: number; decide: Decide; world: Omit<WorldOptions, "seed">;
  /** When the load and the faults stop. */
  until: number; log?: (line: string) => void;
  /** What the model says instead of the right answer; null: it never answers. */
  model?: (right: Verdict) => Verdict | null;
  depth?: number; carCheck?: Train["carCheck"];
  /** The one boundary, counted over all pods, at which the pod is killed. */
  killAt?: number;
};
type Pod = { name: string; next: number; busy: boolean; token: number };
type Event = { at: number; seq: number; run: () => void };

const known = <T>(value: T): Answer<T> => ({ is: "known", value });
const unknown = (why: string): Answer<never> => ({ is: "unknown", why });
const later = (a: Event, b: Event) => a.at > b.at || (a.at === b.at && a.seq > b.seq);

export function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const part of Object.values(value)) freeze(part);
  }
  return value;
}

export class Sim {
  now = 0;
  steps = 0;
  boundaries = 0;
  readonly options: SimOptions;
  readonly world: World;
  readonly faults: Faults;
  readonly check: Checker;
  // The rows.
  train: Train;
  readonly entries = new Map<number, Entry>();
  readonly live = new Map<number, Entry>();
  /** The last entry of each pull request. */
  readonly newest = new Map<number, number>();
  readonly cars = new Map<string, Car>();
  readonly verdicts: Verdict[] = [];
  readonly jobs = new Map<string, Job>();
  readonly waits = new Map<string, Wait>();
  readonly outbox = new Map<string, OutboxRow>();
  /** The last known read of each live entry's pull request, and when GitHub last said that one changed. */
  private readonly reads = new Map<number, { read: Answer<PrRead>; seen: number }>();
  private readonly dirty = new Map<number, number>();
  /** How much of each commit's checks and pull request was seen, so that an older answer is known to be older. */
  private readonly seenChecks = new Map<string, number>();
  private readonly seenPull = new Map<string, number>();
  private seenHead: GitCommit;
  /** Heads of the default branch that were read as commits, because a live car stood on their tree. */
  private readonly heads = new Set<GitCommit>();
  /** Tips of finished builds: a branch that only a running build knows is nobody's leftover yet. */
  private readonly stored = new Set<string>();
  private readonly mergedBefore = new Set<string>();
  /** Commits of which the build pods found something that is not there, or the model gave a wrong answer about what they found. */
  readonly misjudged = new Set<string>();
  private readonly pods: Pod[];
  private readonly events: Event[] = [];
  private seq = 0;
  private lastEntry = 0;

  constructor(options: SimOptions) {
    this.options = options;
    this.world = new World({ ...options.world, seed: options.seed });
    this.faults = new Faults(options.seed, options.faults, options.scale, options.until);
    this.seenHead = this.world.head();
    this.train = {
      version: 1, format: 1, paused: false, losses: 0, branch: "main", depth: options.depth ?? 2, carSize: 1000, expected: EXPECTED, strict: known(options.world.strict), dailyLimit: null,
      ...(options.carCheck && { carCheck: options.carCheck }),
    };
    this.world.infra = this.faults.infra;
    this.world.foreign = this.faults.foreign;
    this.world.neverStarts = (sha) => this.faults.hits("norun", this.faults.nth(`run ${sha}`), this.now);
    this.world.logLost = (key) => this.faults.hits("loglost", key);
    this.world.stopsEarly = (key) => this.faults.hits("stopsearly", key);
    this.world.pushed = (sha) => { if (!this.faults.hits("unrun", sha)) this.at(this.now, () => this.world.startAll(sha, this.now)); };
    this.world.pushed(this.seenHead.sha);
    this.world.notify = (pr, at) => {
      for (const when of this.faults.hooks(String(pr), at)) {
        this.at(when, () => {
          if (pr !== null) this.dirty.set(pr, Math.max(this.dirty.get(pr) ?? 0, at));
          this.wake();
        });
      }
    };
    this.pods = (this.faults.rate("pods") ? ["a", "b"] : ["a"]).map((name) => ({ name, next: Infinity, busy: false, token: 0 }));
    this.check = new Checker(this);
    this.pods.forEach((pod, i) => this.plan(pod, 1000 + i * 25_000));
  }

  // Time.

  at(at: number, run: () => void): void {
    const event = { at: Math.max(at, this.now), seq: this.seq++, run };
    const heap = this.events;
    let i = heap.push(event) - 1;
    for (let up = (i - 1) >> 1; i > 0 && later(heap[up]!, event); i = up, up = (i - 1) >> 1) heap[i] = heap[up]!;
    heap[i] = event;
  }
  /** Runs until `done` says so, or the time is over. */
  run(end: number, done: () => boolean = () => false): void {
    const heap = this.events;
    while (heap.length && heap[0]!.at <= end && !done()) {
      const first = heap[0]!;
      const last = heap.pop()!;
      let i = 0;
      while (heap.length) {
        let down = 2 * i + 1;
        if (down + 1 < heap.length && later(heap[down]!, heap[down + 1]!)) down++;
        if (down >= heap.length || !later(last, heap[down]!)) break;
        heap[i] = heap[down]!;
        i = down;
      }
      if (heap.length) heap[i] = last;
      this.now = first.at;
      first.run();
    }
  }
  log(line: () => string): void {
    this.options.log?.(`${(this.now / HOUR).toFixed(3)} ${line()}`);
  }
  private plan(pod: Pod, at: number): void {
    pod.next = at;
    const token = ++pod.token;
    this.at(at, () => { if (pod.token === token) this.advance(pod, this.step(pod)); });
  }
  wake(): void {
    const pod = this.pods.find((p) => !p.busy);
    if (pod && pod.next > this.now + 10_000) this.plan(pod, this.now + 10_000);
  }
  private advance(pod: Pod, step: Generator<number, boolean>): void {
    pod.busy = true;
    const key = this.faults.nth(`boundary ${pod.name}`);
    const killed = ++this.boundaries === this.options.killAt || this.faults.hits("kill", key, this.now);
    if (killed || this.faults.hits("cut", key, this.now)) {
      pod.busy = false;
      this.log(() => `pod ${pod.name} ${killed ? "killed" : "cut"}`);
      this.plan(pod, this.now + MIN + (killed ? this.faults.roll(`down ${key}`) * 3 * MIN : 0));
      return;
    }
    const next = step.next();
    if (!next.done) { this.at(this.now + next.value, () => this.advance(pod, step)); return; }
    pod.busy = false;
    this.plan(pod, this.now + (next.value ? 500 : MIN));
  }

  // One step. True: the next one runs right away.

  private *step(pod: Pod): Generator<number, boolean> {
    this.steps++;
    const started = this.now;
    const snapshot = this.snapshot();
    yield 1000;
    if (this.train.version !== snapshot.train.version) return false;
    const actions = this.options.decide(snapshot, started);
    this.check.actions(snapshot, actions);
    if (!actions.length) return false;
    for (const action of actions) this.log(() => `${pod.name} ${describe(action)}`);
    for (const action of actions) this.intend(action);
    this.bump();
    const { version } = this.train;
    this.check.rows();
    const answers: { wait: string; last: NonNullable<Wait["last"]> }[] = [];
    let again = false;
    for (const action of actions) {
      if (!("wait" in action) || action.do === "wait" || action.do === "answered" || action.do === "tell") continue;
      yield 300;
      const answer = this.act(action);
      if (action.do === "read") again = true;
      if (answer.is === "known") continue;
      const text = answer.is === "refused" ? answer.reason : answer.why;
      this.log(() => `  ${action.do}: ${answer.is} ${text}`);
      answers.push({ wait: action.wait, last: { is: answer.is, text } });
    }
    yield 200;
    if (answers.length && this.train.version === version) {
      for (const { wait, last } of answers) this.waits.set(wait, unanswered(this.waits.get(wait)!, last, this.now));
      this.bump();
    }
    return again;
  }
  private bump(): void {
    this.train = { ...this.train, version: this.train.version + 1 };
  }
  private setEntry(entry: Entry): void {
    this.entries.set(entry.id, freeze(entry));
    if (entry.state === "waiting" || entry.state === "riding") this.live.set(entry.id, entry);
    else this.live.delete(entry.id);
  }
  admit(entry: Pick<Entry, "pr" | "sha" | "approval" | "needsPin">, cleared: string[] = []): void {
    const id = ++this.lastEntry;
    this.newest.set(entry.pr, id);
    // Whoever admits it read the pull request, so an answer from before that is known to be old.
    this.dirty.set(entry.pr, Math.max(this.dirty.get(entry.pr) ?? 0, this.world.state(this.world.prs.get(entry.pr)!).at));
    this.setEntry({ ...entry, id, seq: id, admittedAt: this.now, state: "waiting", carId: null, rode: false, out: null, cleared });
    this.log(() => `admitted ${id}: PR ${entry.pr} ${entry.sha}`);
    this.bump();
    this.wake();
  }
  private setCar(id: string, patch: Partial<Car>): void {
    this.cars.set(id, freeze({ ...this.cars.get(id)!, ...patch }));
  }
  private intend(action: Action): void {
    const entry = (id: number) => this.entries.get(id)!;
    if ("wait" in action && action.wait !== null && action.do !== "answered" && action.do !== "tell")
      this.waits.set(action.wait, tried(this.waits.get(action.wait), action.wait, this.now));
    if (action.do === "out") this.setEntry({ ...entry(action.entry), state: "out", out: action.exit });
    else if (action.do === "landed outside") this.setEntry({ ...entry(action.entry), state: "landed" });
    else if (action.do === "cars") {
      for (const { car, cause } of action.retire) this.setCar(car, { state: "retired", endCause: cause });
      for (const car of action.insert) {
        this.cars.set(car.id, freeze(structuredClone(car)));
        // An upper half keeps its commit, also with a member that was merged by hand meanwhile.
        for (const id of car.members) if (entry(id).state !== "landed") this.setEntry({ ...entry(id), state: "riding", carId: car.id, rode: true });
      }
      for (const id of action.waiting) this.setEntry({ ...entry(id), state: "waiting", carId: null });
      this.train = { ...this.train, losses: this.train.losses + action.losses };
    } else if (action.do === "car state") this.setCar(action.car, { state: action.to });
    else if (action.do === "landed") {
      for (const id of action.cars) {
        this.setCar(id, { state: "landed" });
        for (const member of this.cars.get(id)!.members) if (entry(member).state === "riding") this.setEntry({ ...entry(member), state: "landed" });
      }
      this.train = { ...this.train, losses: 0 };
    } else if (action.do === "admit again") this.admit(entry(action.culprit), action.cleared);
    else if (action.do === "verdict") this.verdicts.push(freeze(structuredClone(action.verdict)));
    else if (action.do === "answered") this.waits.delete(action.wait);
    else if (action.do === "job" && !this.jobs.has(action.job.key)) {
      this.jobs.set(action.job.key, freeze(structuredClone(action.job)));
      this.work(action.job.key);
    } else if (action.do === "tell") {
      if (!this.outbox.has(action.row.key)) { this.outbox.set(action.row.key, action.row); this.send(action.row.key, 1); }
      const wait = action.wait === null ? undefined : this.waits.get(action.wait);
      if (wait) this.waits.set(wait.what, { ...wait, toldAt: this.now });
    }
  }

  // Outside.

  private write(call: string, run: () => string | null): Answer<null> {
    const mode = this.faults.mode(call, this.now, "write");
    if (mode === "noanswer") return unknown("no answer");
    if (mode === "refused") return { is: "refused", reason: "403 not now" };
    if (mode === "lie") return known(null);
    const refused = run();
    if (mode === "doneerror") return this.faults.roll(`half ${call} ${this.now}`) < 0.5 ? unknown("502") : { is: "refused", reason: "405 not possible" };
    return refused === null ? known(null) : { is: "refused", reason: refused };
  }
  private act(action: Action): Answer<null> {
    const { world, check, now } = this;
    if (action.do !== "merge" && "sha" in action) check.touching(action.do, action.sha);
    switch (action.do) {
      case "read": return this.readPrs(action.entries.map((id) => this.entries.get(id)!));
      case "merge": return this.write("merge", () => {
        check.merging(action);
        const own = this.ownEntry(action.sha);
        if (own) return own.pr === action.pull ? world.mergeOwn(world.prs.get(own.pr)!, action.sha, now) : "no such pull request";
        return world.pull(action.sha, now)?.number === action.pull ? world.merge(action.sha, now) : "no such pull request";
      });
      // The commit is in git whatever happened to its branch: both push it first, create-only.
      case "open": return this.write("open", () => {
        world.branches.add(action.sha);
        const probe = this.isProbe(action.sha);
        const refused = probe ? world.dispatch(action.sha, now) : world.open(action.sha, now);
        if (!refused && !probe && this.faults.hits("pullclosed", this.faults.nth(`closed ${action.sha}`), now))
          this.at(now + this.faults.roll(`closed ${action.sha}`) * HOUR, () => { world.closePull(action.sha, this.now); this.wake(); });
        if (!refused && this.faults.hits("branchgone", this.faults.nth(`gone ${action.sha}`), now))
          this.at(now + this.faults.roll(`gone ${action.sha}`) * HOUR, () => { world.deleteBranch(action.sha, this.now); this.wake(); });
        return refused;
      });
      case "rerun": return this.write("rerun", () => { world.branches.add(action.sha); return world.rerun(action.sha, action.checks, now, this.isProbe(action.sha)); });
      case "cancel": return this.write("cancel", () => { check.cancelling(action.sha); world.cancel(action.sha, now); return null; });
      case "delete branch": return this.write("delete", () => { check.deleting(action.sha); world.deleteBranch(action.sha, now); return null; });
      default: return known(null);
    }
  }
  private isProbe(sha: string): boolean {
    return [...this.cars.values()].some((car) => car.kind === "probe" && car.tip.sha === sha);
  }
  /** The entry whose own commit this is, when a car of one lands or landed it. */
  private ownEntry(sha: string): Entry | undefined {
    const car = [...this.cars.values()].findLast((one) => one.tip.sha === sha && isDirect(one, one.members.map((id) => this.entries.get(id)!)));
    return car && this.entries.get(car.members[0]!);
  }
  private lag(call: string): number {
    return 10_000 + this.faults.roll(`lag ${call} ${this.now}`) * 8 * MIN;
  }
  private readPrs(entries: Entry[]): Answer<null> {
    let bad: Answer<null> = known(null);
    for (let i = 0; i < entries.length; i += 100) {
      const mode = this.faults.mode("prs", this.now, "read");
      const failed: Answer<never> | null = mode === "refused" ? { is: "refused", reason: "403" } : mode === "noanswer" || mode === "lie" ? unknown("no answer") : null;
      const at = mode === "stale" ? this.now - this.lag("prs") : this.now;
      for (const entry of entries.slice(i, i + 100)) {
        const before = this.reads.get(entry.id);
        const newest = Math.max(before?.seen ?? 0, this.dirty.get(entry.pr) ?? 0);
        const updated = this.world.state(this.world.prs.get(entry.pr)!, at).at;
        const answer = failed ?? (updated < newest ? unknown("older than what we know") : null);
        if (answer) {
          bad = answer;
          // What was read before still stands, unless GitHub said since that it changed.
          if (!before || before.seen < newest) this.reads.set(entry.id, { read: answer, seen: before?.seen ?? 0 });
        } else this.reads.set(entry.id, { read: known(freeze({ ...this.world.read(entry, at), at: this.now })), seen: updated });
      }
    }
    return bad;
  }
  private send(key: string, tries: number): void {
    this.at(this.now + Math.min(10 * MIN, 5_000 * 2 ** tries), () => {
      if (this.write(`send ${key}`, () => null).is === "known") this.outbox.set(key, { ...this.outbox.get(key)!, sentAt: this.now });
      else this.send(key, tries + 1);
    });
  }

  // The snapshot.

  private readHead(): Answer<GitCommit> {
    const mode = this.faults.mode("head", this.now, "read");
    if (mode === "refused") return { is: "refused", reason: "403" };
    if (mode === "noanswer" || mode === "lie") return unknown("no answer");
    const head = this.world.head(mode === "stale" ? this.now - this.lag("head") : this.now);
    if (this.world.contains(head, this.seenHead.sha)) return known((this.seenHead = head));
    // Not a descendant of the last one seen: only a second route can call it a rewind.
    const second = this.faults.mode("head by git", this.now, "read") === "ok" ? this.world.head() : null;
    return second === head ? known((this.seenHead = head)) : unknown("older than what we know");
  }
  private readTip(commit: GitCommit, head: Answer<GitCommit>): Tip {
    const { sha, tree } = commit;
    const mode = this.faults.mode("tip", this.now, "read");
    const behind: Tip["behind"] = head.is !== "known" ? head : this.faults.hits("clone", this.faults.nth("clone"), this.now) ? unknown("not in this clone")
      : known(this.world.behind(commit, head.value));
    if (mode === "noanswer" || mode === "refused") {
      const no: Answer<never> = mode === "refused" ? { is: "refused", reason: "403" } : unknown("no answer");
      return { sha, tree, pull: no, checks: no, conflict: no, behind };
    }
    const at = mode === "stale" ? this.now - this.lag("tip") : this.now;
    const probe = this.isProbe(sha), own = this.ownEntry(sha);
    if (own) {
      const pull = this.ownPull(own, at), isOld = pull.state === "merged" ? 0 : (this.seenPull.get(sha) ?? 0);
      if (pull.state === "merged") this.seenPull.set(sha, 1);
      return { sha, tree, behind, pull: isOld ? unknown("older than what we know") : known(pull), checks: known(this.world.checks(sha, at)), conflict: known(this.world.apart(commit.has, this.world.head(at).has)), inDefault: head.is === "known" ? known(this.world.contains(head.value, sha)) : head };
    }
    const [found, run] = [this.world.pull(sha, at), this.world.runs.get(sha)];
    const lacked: Pull["lacked"] = this.faults.hits("clone", this.faults.nth("clone"), this.now) ? unknown("not in this clone") : known(this.world.lacked(sha, at));
    const pull: Pull | null = probe ? (run && run.at <= at ? { number: 0, openedAt: run.at, lacked: known("nothing"), state: this.liveCars().some((car) => car.tip.sha === sha) ? "open" : "closed" } : null) : found && {
      number: found.number, openedAt: found.openedAt, lacked, state: found.closedAt > at ? "open" : found.merged ? "merged" : "closed",
    };
    const rank = pull ? pull.number * 2 + (pull.state === "open" ? 0 : 1) : 0;
    const all = this.world.checks(sha, at);
    const checks: Check[] = mode === "lie" ? all.slice(0, Math.floor(this.faults.roll(`half ${this.now} ${sha}`) * all.length)) : all;
    const progress = checks.flatMap((c) => c.attempts).reduce((sum, a) => sum + 1 + (a.startedAt === null ? 0 : 1) + (a.endedAt === null ? 0 : 2), 0);
    const oldPull = rank < (this.seenPull.get(sha) ?? 0);
    const oldChecks = progress < (this.seenChecks.get(sha) ?? 0);
    if (!oldPull) this.seenPull.set(sha, rank);
    if (!oldChecks) { this.seenChecks.set(sha, progress); this.check.sawChecks(sha, checks); }
    return {
      sha, tree, behind, pull: oldPull ? unknown("older than what we know") : known(pull), checks: oldChecks ? unknown("older than what we know") : known(checks),
      conflict: known(this.world.apart(commit.has, this.world.head(at).has)),
    };
  }
  private ownPull({ pr, sha }: Entry, at: number): Pull {
    const s = this.world.state(this.world.prs.get(pr)!, at), stands = s.head === sha && s.base === "main";
    return { number: pr, state: stands ? s.state : "closed", openedAt: 0, lacked: known("content"), theirs: true };
  }
  /** What is read of a waiting entry's own CI (src/train/own-read.ts). */
  private readOwn(entry: Entry, head: Answer<GitCommit>): Answer<Own> {
    const { world } = this, { pr, sha } = entry, mode = this.faults.mode("own", this.now, "read"), run = world.ownRuns.get(sha);
    if (mode === "refused") return { is: "refused", reason: "403" };
    if (mode === "noanswer" || mode === "lie" || !run) return unknown("no answer");
    if (head.is !== "known") return head;
    const at = mode === "stale" ? this.now - this.lag("own") : this.now, { log } = world.prs.get(pr)!, s = world.state(world.prs.get(pr)!, at), tip = world.get(sha), onto = head.value;
    // A log that cannot be read does not say what was tested, so all that the default branch has and the commit lacks counts.
    const left = world.main.map(({ commit }) => commit).findLast((commit) => world.contains(tip, commit.sha)) ?? world.main[0]!.commit;
    const isTold = !this.faults.hits("loglost", `own ${sha}`);
    if (!world.contains(onto, run.base.sha)) return unknown("the tested commit is gone");
    return known({
      head: s.head, base: s.base, turned: log.some(({ base }) => base !== "main"), shared: false, checks: world.checks(sha, at), pulled: EXPECTED.map(({ name }) => name), onto: onto.sha, tested: isTold ? run.base.sha : null,
      files: world.filesOf(tip.has & ~onto.has), since: world.filesOf(onto.has & ~(isTold ? run.base.has : tip.has)),
      tip: { sha, tree: tip.tree, pull: known(this.ownPull(entry, at)), conflict: known(world.apart(tip.has, onto.has)), behind: known(world.behind(tip, onto)) },
      from: { sha: left.sha, tree: left.tree },
    });
  }
  private snapshot(): Snapshot {
    const { world } = this;
    const cars = this.liveCars();
    const ids = new Set([...this.live.keys(), ...cars.flatMap((c) => c.members)]);
    const entries = [...ids].map((id) => this.entries.get(id)!).toSorted((a, b) => a.seq - b.seq);
    const due = entries.filter((e) => {
      const last = this.reads.get(e.id);
      if (!this.live.has(e.id)) return false;
      return !last || last.read.is !== "known" || (this.dirty.get(e.pr) ?? 0) > last.seen || last.read.value.at < this.now - 10 * MIN;
    });
    if (due.length) this.readPrs(due);
    const culprits = [...this.newest.values()].map((id) => this.entries.get(id)!).filter((e) => e.out?.reason === "culprit");
    const head = this.readHead();
    const tipShas = new Set(cars.map((c) => c.tip.sha));
    const leftovers = this.faults.mode("branches", this.now, "read") === "ok" ? [...world.branches].filter((sha) => !tipShas.has(sha) && this.stored.has(sha)) : [];
    const trees = new Set(cars.flatMap((c) => [c.base.tree, ...(c.sync ? [c.sync.tree] : [])]));
    const wanted = new Set([...tipShas, ...leftovers, ...this.verdicts.filter((v) => v.entries.some((id) => ids.has(id))).map((v) => v.sha), ...culprits.flatMap((e) => e.out?.failure?.sha ?? [])]);
    for (const car of this.cars.values()) if (trees.has(car.tip.tree)) wanted.add(car.tip.sha);
    // The default branch's own runs: of the commits that live cars stand on or have merged in, and of a head seen with such a tree.
    if (head.is === "known" && trees.has(head.value.tree)) this.heads.add(head.value);
    for (const { sha, tree } of this.heads) if (trees.has(tree) && world.runs.has(sha)) wanted.add(sha);
    for (const { sha } of cars.flatMap((c) => [c.base, ...(c.sync ? [c.sync] : [])])) if (world.runs.has(sha)) wanted.add(sha);
    const bottom = cars.find((c) => c.kind === "train" && !cars.some((b) => b.id === c.parent));
    const clone = this.faults.hits("clone", this.faults.nth("clone"), this.now);
    /** Work for entries that are gone is not read again. */
    const matters = (job: Job) => job.result === null || (job.kind === "build" ? !job.input.entries.length || job.input.entries.some((id) => ids.has(id))
      : job.kind === "resolution" ? ids.has(job.input.entry) : job.kind !== "line look" && wanted.has(job.input.sha));
    const asked = this.options.world.ownCi ? asksOwn({ train: this.train, cars, entries, jobs: [...this.jobs.values()], waits: [...this.waits.values()], seenHead: this.seenHead.sha }, this.now) : [];
    const day = Math.floor(this.now / (24 * HOUR));
    const snapshot: Snapshot = {
      train: Object.freeze(this.train), entries, weights: {}, culprits, cars,
      tips: [...wanted].map((sha) => this.readTip(world.get(sha), head)), verdicts: [...this.verdicts], jobs: [...this.jobs.values()].filter(matters), waits: [...this.waits.values()],
      told: [...this.outbox.keys()],
      prs: Object.fromEntries(entries.map((e) => [e.id, this.reads.get(e.id)?.read ?? unknown("not read")])),
      ...(asked.length && { own: Object.fromEntries(asked.map((id) => [id, this.readOwn(this.entries.get(id)!, head)])) }),
      head: head.is === "known" ? known({ sha: head.value.sha, tree: head.value.tree }) : head,
      rooted: !bottom ? known(true) : head.is !== "known" ? head : clone ? unknown("not in this clone") : known([bottom.on, ...cars.flatMap((c) => c.sync?.sha ?? [])].every((sha) => world.contains(head.value, sha))),
      landedToday: this.check.landings.filter((l) => Math.floor(l.at / (24 * HOUR)) === day).reduce((sum, l) => sum + l.prs, 0), leftovers,
    };
    // While a car fails only as the default branch did, the head's own run tells whether it still does.
    if (head.is === "known" && world.runs.has(head.value.sha) && !wanted.has(head.value.sha) && look(snapshot, this.now).line.some(({ reading }) => reading?.over.length))
      snapshot.tips.push(this.readTip(head.value, head));
    return Object.freeze(snapshot);
  }
  liveCars(): Car[] {
    return [...this.cars.values()].filter((c) => c.state === "testing" || c.state === "landing");
  }

  // Jobs. One without an answer is tried again by the retry rule.

  private work(key: string): void {
    const job = this.jobs.get(key)!;
    const what = `job:${key}`;
    const wait = tried(this.waits.get(what), what, this.now);
    this.waits.set(what, wait);
    const nth = `${key} try ${wait.tries}`;
    const again = (why: string) => {
      this.log(() => `${job.kind} ${wait.tries} got no answer: ${why}`);
      this.waits.set(what, unanswered(this.waits.get(what) ?? wait, { is: "unknown", text: why }, this.now));
      this.at(this.waits.get(what)!.nextAt, () => this.work(key));
    };
    const finish = (result: NonNullable<Job["result"]>) => {
      this.jobs.set(key, freeze({ ...job, result } as Job));
      this.waits.delete(what);
      this.bump();
      this.wake();
    };
    const roll = this.faults.roll(`takes ${nth}`);
    if (job.kind === "build") {
      const took = 20_000 + job.input.entries.reduce((sum, id) => sum + (this.mergedBefore.has(this.entries.get(id)!.sha) ? 100 : 2200), 0);
      this.at(this.now + took, () => {
        const built = this.build(job.input, nth);
        if (typeof built === "string") again(built);
        else { this.stored.add(built.tip.sha); finish(built); }
      });
    } else if (job.kind === "resolution") {
      this.at(this.now + 3 * MIN + roll * 7 * MIN, () => {
        const clash = this.world.clashes.find((c) => c.key === job.input.key)!;
        if (this.faults.hits("gitkilled", nth, this.now)) again("the sandbox was killed");
        else finish({ resolved: clash.resolvable && !clash.personOnly, why: clash.resolvable ? "resolved" : "both change the same rule" });
      });
    } else if (job.kind === "car check") {
      if (this.faults.hits("podlost", nth, this.now)) { this.at(this.now + 40 * MIN, () => again("the pod is gone")); return; }
      this.at(this.now + (this.faults.hits("podslow", nth, this.now) ? 100 : 6) * MIN + roll * 14 * MIN, () => {
        const { verdicts, ...checked } = this.podCheck(job.input);
        this.verdicts.push(...verdicts.map(freeze));
        finish(checked);
      });
    } else if (job.kind === "car read" || job.kind === "line look") again("this world has no such read");
    else if (this.faults.hits("silent", nth, this.now)) this.at(this.now + 30 * MIN, () => again("the model did not answer"));
    else {
      this.at(this.now + (this.faults.hits("slow", nth, this.now) ? 30 : 4) * MIN + roll * 6 * MIN, () => {
        const right = this.judge(job.input);
        const said = this.options.model ? this.options.model(right) : right;
        if (!said) { again("the model did not answer"); return; }
        this.verdicts.push(freeze(said));
        finish("verdict written");
      });
    }
  }
  private build(input: BuildInput, nth: string): NonNullable<Extract<Job, { kind: "build" }>["result"]> | string {
    if (this.faults.hits("gitkilled", nth, this.now)) return "git was killed";
    const entries = input.entries.map((id) => this.entries.get(id)!);
    const built = this.world.build(input, entries, this.faults.hits("shortbuild", nth, this.now) ? Math.ceil(entries.length / 2) : Infinity);
    if (!built) return "the sync conflicts with the line";
    for (const e of entries) this.mergedBefore.add(e.sha);
    if (built.tip.sha === input.on) return built;
    // The builder reads the branch back after the push, so only a push without an answer is left to go wrong.
    const mode = this.faults.mode("push", this.now, "write");
    if (mode === "ok" || mode === "doneerror") this.world.branches.add(built.tip.sha);
    return mode === "ok" ? built : "the push got no answer";
  }
  /** The entries of a car and of those below it. */
  chain(tip: string): Entry[] {
    const out: Entry[] = [];
    for (let car = [...this.cars.values()].findLast((c) => c.tip.sha === tip); car; car = car.parent === null ? undefined : this.cars.get(car.parent))
      out.unshift(...car.members.map((id) => this.entries.get(id)!));
    return out;
  }
  /**
   * The check in the build pods. It sees some of what breaks: half of the failures in what the car changes, as tests it runs, errors of the
   * build, and files that are not formatted. Those of the last kind git blames on the one entry that has a part in them.
   */
  private podCheck({ sha, on }: Extract<Job, { kind: "car check" }>["input"]): CarChecked & { verdicts: Verdict[] } {
    const { world } = this, tip = world.get(sha), changes = tip.has & ~world.get(on).has;
    const own = this.members(sha);
    const found = world.broken(tip.has).filter((d) => (d.needs & changes) !== 0n && this.faults.roll(`pod sees ${d.test}`) < 0.5);
    const isBuild = found.some((d) => d.build);
    const failed = found.filter((d) => d.build === isBuild).map((d): CarChecked["failed"][number] => {
      const step = d.build ? "lint" : this.faults.roll(`pod step ${d.test}`) < 0.3 ? "fmt" : "tests";
      return { step, file: `src/${d.test}rs`, line: 3, name: step === "fmt" ? "" : d.test, text: `${d.test} fails` };
    });
    const step = (["fmt", "lint", "tests"] as const)[Math.floor(this.faults.roll(`pod wrong step ${sha}`) * 3)]!;
    if (this.faults.hits("podwrong", sha, this.now)) {
      this.misjudged.add(sha);
      failed.push({ step, file: `src/phantom-${sha}.rs`, line: 1, name: step === "fmt" ? "" : `phantom-${sha}.`, text: "it is not there" });
    }
    const verdicts = failed.filter((one) => one.step === "fmt").flatMap((one): Verdict[] => {
      const defect = found.find((d) => one.file === `src/${d.test}rs`);
      const named = defect ? own.filter((e) => this.check.guilty(e, defect)) : own.slice(0, 1);
      return named.length === 1 ? [{ sha, signature: signatureOf([one]), cause: "entry", entries: [named[0]!.id], confidence: 1, reason: "it alone changes the file", source: "check", at: this.now }] : [];
    });
    return { ran: ["fmt", "lint", "tests"], failed, task: 1, verdicts };
  }
  private members(sha: string): Entry[] {
    return [...this.cars.values()].findLast((c) => c.tip.sha === sha)?.members.map((id) => this.entries.get(id)!) ?? [];
  }
  private judge({ sha, signature, check }: Extract<Job, { kind: "diagnosis" }>["input"]): Verdict {
    const ofPods = isCarCheck(signature);
    const chain = ofPods ? this.members(sha) : this.chain(sha);
    const key = `${sha} ${signature}`;
    const say = (cause: Verdict["cause"], entries: number[], confidence: number, reason: string): Verdict =>
      ({ sha, signature, cause, entries, confidence, reason, source: "model", at: this.now });
    if (this.faults.hits("unsure", key, this.now)) return say("unknown", [], 0.4, "cannot say");
    if (this.faults.hits("wrongoutside", key, this.now)) return say("outside", [], 0.9, "looks like the machine");
    if (this.faults.hits("strayentry", key, this.now)) return say("entry", [this.lastEntry + 50], 0.95, "names one that is not here");
    const errs = (fault: string) => chain.length > 0 && this.faults.hits(fault, key, this.now) && (ofPods ? !!this.misjudged.add(sha) : true);
    if (errs("wrongentry")) return say("entry", [chain[Math.floor(this.faults.roll(key) * chain.length)]!.id], 0.9, "a wrong name");
    if (ofPods && errs("podwrong")) return say("entry", [chain[0]!.id], 0.5, "perhaps this one");
    const guilty = this.world.broken(ofPods ? this.world.get(sha).has : this.world.runs.get(sha)?.has ?? this.world.get(sha).has).filter((d) => (ofPods || d.check === check) && signature.includes(d.test))
      // Everybody who needs a broken pin is named, otherwise the last one it takes.
      .flatMap((d) => (this.world.pins.some((pin) => this.world.get(pin).bit === d.needs) ? chain.filter((e) => this.check.guilty(e, d)) : chain.findLast((e) => this.check.guilty(e, d)) ?? []));
    return guilty.length ? say("entry", [...new Set(guilty.map((e) => e.id))], 0.95, "its change broke it") : say("outside", [], 0.9, "no pull request here did it");
  }
}

export function describe(action: Action): string {
  const { why, ...rest } = action;
  const short = (_: string, value: unknown) => (Array.isArray(value) && value.length > 12 && typeof value[0] !== "object" ? `${value.length} items` : value);
  return `${JSON.stringify(rest, short).slice(0, 700)} // ${why.slice(0, 200)}`;
}

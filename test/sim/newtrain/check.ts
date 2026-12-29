// What must hold, judged by the world and never by what the train believes. The numbers are the invariants of section 9.1 of the design.
import type { Action, Car, Check, Entry, Snapshot } from "../../../src/train/types.ts";
import { checkOf, isCarCheck, isOfCheck } from "../../../src/train/car-check-rules.ts";
import { isDirect } from "../../../src/train/io.ts";
import { CONFIDENT } from "../../../src/train/view.ts";
import type { Sim } from "./act.ts";
import { HOUR, MIN, type Defect } from "./world.ts";

export type Broken = { rule: string; at: number; text: string };
/** The longest a stale answer lags behind, with the minute a read counts as fresh and the step itself. */
const LAG = 10 * MIN;
const REASONS = ["held", "closed", "draft", "changes requested", "approval gone", "base changed", "superseded", "conflict", "culprit"];
const CAUSES = ["member out", "car below replaced", "split", "conflict", "probe read", "not landed"];
const ONCE = ["out", "landed outside", "cars", "landed", "admit again", "job", "verdict", "tell"];

export class Checker {
  readonly broken: Broken[] = [];
  readonly landings: { at: number; prs: number }[] = [];
  readonly waited: number[] = [];
  /** Exits and rebuilds for a conflict: what may cancel runs. */
  losses = 0;
  outs: Record<string, number> = {};
  longestIdle = 0;
  /** Pull requests that landed without a car. */
  alone = 0;
  /** Named by a wrong verdict of the model: these must be cleared. */
  readonly wronged: Entry[] = [];
  readonly wrongedByPods: Entry[] = [];
  /** The PRs of those that never can be. */
  readonly neverCleared: number[] = [];
  /** Taken out for what the build pods found: how many cause it, and how many do not. */
  readonly byPods = { right: 0, wrong: 0 };
  private idleSince: number | null = null;
  private readonly sim: Sim;
  private readonly once = new Set<string>();
  private readonly read = new Set<string>();

  constructor(sim: Sim) {
    this.sim = sim;
  }
  private fail(rule: string, text: string): void {
    this.sim.log(() => `BROKEN ${rule}: ${text}`);
    if (!this.broken.some((b) => b.rule === rule)) this.broken.push({ rule, at: this.sim.now, text });
  }

  /** Whether the entry brings something the failure needs. */
  guilty(entry: Entry, defect: Defect): boolean {
    const { world } = this.sim;
    const { has } = world.get(entry.sha);
    const pin = entry.needsPin === null ? 0n : world.get(entry.needsPin).has;
    const resolved = world.clashes.filter((c) => (has & (c.a | c.b)) !== 0n).reduce((sum, c) => sum | c.resolution, 0n);
    return (has & defect.fix) === 0n && ((has | pin | resolved) & defect.needs & ~world.foreigners) !== 0n;
  }

  /** How long a wait may be open before a person hears of it. For the head's own run that begins after the usual time of what it waits for. */
  private patience(what: string): number {
    if (!what.startsWith("still:")) return 45 * MIN;
    const checks = this.sim.world.checks(what.slice("still:".length), this.sim.now);
    const failed = this.sim.train.expected.filter((want) => checks.some((c) => c.name === want.name && c.app === want.app && c.attempts.findLast((a) => a.endedAt !== null)?.state === "failed"));
    return 45 * MIN + Math.max(0, ...failed.map((want) => want.usualMs));
  }

  /** Every step, before its actions are applied. */
  actions(snapshot: Snapshot, actions: Action[]): void {
    const { sim } = this;
    const { world, now } = sim;
    // Nobody is told of a head that is not tested yet: a car of the line tests it. Nor of the build pods, which hold up nothing.
    const ofCheck = new Set([...sim.jobs.values()].filter(isOfCheck).map(({ key }) => `job:${key}`));
    for (const wait of [...sim.waits.values()].filter(({ what }) => !what.startsWith("still:") && !ofCheck.has(what)))
      if (now - wait.firstAt > this.patience(wait.what) && wait.toldAt === null) this.fail("9 told", `nobody was told of ${wait.what}, open for ${Math.round((now - wait.firstAt) / MIN)} min`);
    if (!sim.live.size) this.idleSince = null;
    else this.longestIdle = Math.max(this.longestIdle, now - (this.idleSince ??= now));
    const out = new Set(actions.flatMap((a) => (a.do === "out" ? [a.entry] : [])));
    for (const action of actions) {
      if (ONCE.includes(action.do)) {
        const key = JSON.stringify(action);
        if (this.once.has(key)) this.fail("repeat", `the same action again: ${key.slice(0, 300)}`);
        this.once.add(key);
      }
      if (action.do === "out") this.out(action);
      if (action.do === "landed outside") {
        const entry = sim.entries.get(action.entry)!;
        if (!world.contains(world.head(), entry.sha) && world.state(world.prs.get(entry.pr)!).state !== "merged") this.fail("7 landed outside", `entry ${entry.id} is not in the default branch`);
      }
      if (action.do === "landed") {
        const cars = action.cars.map((id) => sim.cars.get(id)!);
        // The lower half of a split lands with the upper one, whose commit holds the same entries and not always the same commits.
        for (const car of cars) for (const id of car.members) if (!world.main.some((m) => world.contains(m.commit, sim.entries.get(id)!.sha))) this.fail("7 landed", `entry ${id} of car ${car.id} was never merged`);
        const landed = cars.flatMap((c) => c.members).map((id) => sim.entries.get(id)!).filter((e) => e.state === "riding");
        this.landings.push({ at: now, prs: landed.length });
        this.alone += cars.filter((car) => this.isOwn(car)).length;
        this.waited.push(...landed.map((e) => now - e.approval.at));
        if (landed.length) this.idleSince = null;
      }
      if (action.do === "cars") this.cars(action, snapshot, out);
    }
  }
  private out({ entry: id, exit }: Extract<Action, { do: "out" }>): void {
    const { world, now, entries } = this.sim;
    const entry = entries.get(id)!;
    this.losses++;
    this.outs[exit.reason] = (this.outs[exit.reason] ?? 0) + 1;
    if (!REASONS.includes(exit.reason) || !exit.evidence) this.fail("6 reason", `entry ${id} is out for "${exit.reason}", evidence "${exit.evidence}"`);
    if (!this.sim.live.has(id)) this.fail("5 final", `entry ${id} is ${entry.state} and goes out`);
    if (exit.reason === "conflict") {
      const { has } = world.get(entry.sha);
      const built = [...this.sim.jobs.values()].flatMap((job) => (job.kind === "build" && job.result ? [world.get(job.result.tip.sha)] : []));
      const met = [...world.main.map((m) => m.commit), ...built].reduce((sum, c) => sum | c.has, 0n);
      const real = world.clashes.some((c) => (!c.resolvable || c.personOnly) && (((has & c.a) !== 0n && (met & c.b) !== 0n) || ((has & c.b) !== 0n && (met & c.a) !== 0n)));
      if (!real) this.fail("false exit", `entry ${id} is out for a conflict that has a resolution or does not exist: ${exit.evidence}`);
    } else if (exit.reason === "culprit") {
      const { signature, source } = exit.failure!;
      if (isCarCheck(signature)) { this.outByPods(entry, exit.failure!); return; }
      const real = world.defects.some((d) => this.guilty(entry, d) && signature.includes(d.check) && signature.includes(d.test));
      if (real) return;
      if (source === "model") this.wronged.push(entry);
      else this.fail("false culprit", `entry ${id} is out by ${source} for ${signature.replaceAll("\n", " ")}, which it does not cause`);
    } else if (!world.reasonsBetween(entry, Math.min(entry.admittedAt, now), now).has(exit.reason))
      this.fail("false exit", `entry ${id} is out as "${exit.reason}", which was never true: ${exit.evidence}`);
  }
  /** The pods may be wrong, but only whom their evidence names goes out, and only when the repository says so. */
  private outByPods(entry: Entry, { sha, signature }: NonNullable<NonNullable<Entry["out"]>["failure"]>): void {
    const { sim } = this;
    const verdict = sim.verdicts.find((v) => v.sha === sha && v.signature === signature && v.entries.includes(entry.id) && v.confidence >= CONFIDENT);
    const job = checkOf([...sim.jobs.values()], sha);
    if (sim.train.carCheck !== "on" || !verdict || !job?.result?.failed.length) this.fail("6 pods", `entry ${entry.id} is out for ${signature.replaceAll("\n", " ")}, which nothing shows`);
    if (!sim.liveCars().some((c) => c.members.includes(entry.id))) this.fail("6 pods", `entry ${entry.id} is out by a check and rides in no car`);
    const real = sim.world.defects.some((d) => this.guilty(entry, d) && signature.includes(d.test));
    this.byPods[real ? "right" : "wrong"]++;
    if (!real && !sim.misjudged.has(sha)) this.fail("6 pods", `entry ${entry.id} is out for ${signature.replaceAll("\n", " ")}, which it does not cause, though neither the pods nor the model erred about ${sha}`);
    // Its commit is not tested any more, so only the same failure in a car without it can bring it back.
    if (!real) this.wrongedByPods.push(entry);
  }
  private cars(action: Extract<Action, { do: "cars" }>, snapshot: Snapshot, out: Set<number>): void {
    const { cars, world, entries, now } = this.sim;
    const retired = new Set(action.retire.map((r) => r.car));
    for (const { car: id, cause } of action.retire) {
      const car = cars.get(id);
      if (!car || !snapshot.cars.some((c) => c.id === id)) { this.fail("5 final", `car ${id} is not live and is retired`); continue; }
      const heads = world.main.filter((m, i) => m.at <= now && (world.main[i + 1]?.at ?? Infinity) >= now - LAG).map((m) => m.commit);
      const bottom = snapshot.cars.find((c) => c.kind === "train" && !snapshot.cars.some((b) => b.id === c.parent));
      if (cause === "conflict") this.losses++;
      // It fails with commits of the default branch, and those alone do not fail that way: git sees no conflict, and nobody can tell more yet.
      const together = snapshot.cars.some((c) => {
        const alone = c.sync && world.broken(world.get(c.sync.sha).has);
        return alone && world.checks(c.tip.sha, now).some((check) => check.attempts.some((a) => a.state === "failed" && a.failure?.is === "known"
          && a.failure.value.tests.some((test) => !alone.some((d) => d.test === test))));
      });
      // GitHub tested it with content of the default branch that it lacks, so its failure is compared with nothing.
      const mixed = snapshot.cars.some((c) => c.kind === "train" && world.lacked(c.tip.sha, now) === "content" && world.checks(c.tip.sha, now).some((check) => check.attempts.some((a) => a.state === "failed" || a.state === "timed out" || a.state === "cancelled")));
      // Whoever is left of it landed by hand, so nobody rides in it any more.
      const empty = car.members.length > 0 && !car.members.some((m) => this.sim.live.has(m));
      const real = cause === "member out" ? car.members.some((m) => out.has(m) || entries.get(m)!.state === "out")
        : cause === "car below replaced" ? car.parent !== null && retired.has(car.parent)
        : cause === "conflict" ? together || mixed || empty || heads.some((h) => world.apart(world.get(car.tip.sha).has, h.has) || (bottom && [bottom.on, ...snapshot.cars.flatMap((c) => c.sync?.sha ?? [])].some((sha) => !world.contains(h, sha))))
        : cause === "probe read" ? car.kind === "probe"
        // Its merge may have arrived although the answer was an error, and an old answer still shows the pull request open.
        : cause === "not landed" ? this.isOwn(car) && !world.contains(world.head(now - LAG), car.tip.sha)
        : world.checks(car.tip.sha, now).some((c) => c.attempts.some((a) => a.state === "failed" || a.state === "timed out" || a.state === "cancelled"));
      if (!CAUSES.includes(cause) || !real) this.fail("6 cause", `car ${id} is retired as "${cause}", which is not true`);
    }
    for (const car of action.insert) {
      if (cars.has(car.id)) this.fail("5 edited", `car ${car.id} exists and is written again`);
      if (car.kind === "train") this.contents(car, (id) => action.insert.find((c) => c.id === id) ?? (cars.get(id)?.state === "landed" ? undefined : cars.get(id)));
      for (const m of car.members) if (out.has(m) || entries.get(m)!.state === "out") this.fail("5 final", `entry ${m} is ${entries.get(m)!.state} and rides in the new car ${car.id}`);
    }
  }

  /**
   * What the tip merges since the line's root must be the members of the car and of those below it, in order. An upper half keeps a commit
   * of before the split, and what the lower half could not place on the head is now listed after it: there only the order may differ.
   */
  private contents(car: Car, find: (id: string) => Car | undefined): void {
    const { world, entries } = this.sim;
    // One that lands without a car is the commit of its only member, and nothing else is under way.
    if (this.isOwn(car)) {
      if (car.state !== "landing" || car.parent !== null || this.sim.liveCars().some((c) => c.kind === "train" && c.id !== car.id)) this.fail("1 contents", `car ${car.id} is a contributor's commit, and is tested or lands beside others`);
      return;
    }
    let bottom = car;
    const members = [...car.members];
    let kept = false;
    for (let c: Car | undefined = car; c; c = c.parent === null ? undefined : find(c.parent)) {
      if (c !== car) { members.unshift(...c.members); bottom = c; }
      kept ||= [...this.sim.cars.values()].some((old) => old.tip.sha === c.tip.sha && old.id !== c.id);
    }
    const root = world.get(bottom.on);
    const merged: string[] = [];
    for (let c = world.get(car.tip.sha); c.made && !world.contains(root, c.sha); c = world.get(c.made.on)) merged.unshift(...c.made.order);
    const wanted = members.map((m) => entries.get(m)!.sha).filter((sha) => !world.contains(root, sha));
    const list = (shas: string[]) => (kept ? shas.toSorted() : shas).join();
    if (list(merged.filter((sha) => !world.contains(root, sha))) !== list(wanted))
      this.fail("1 contents", `car ${car.id} and those below name ${wanted.length} members, its commit merges ${merged.length}, or in another order`);
  }

  private isOwn(car: Car): boolean {
    return isDirect(car, car.members.map((id) => this.sim.entries.get(id)!));
  }
  /** Nothing but the merge is ever done about a contributor's commit. */
  touching(what: string, sha: string): void {
    if (this.sim.world.ownRuns.has(sha)) this.fail("15 theirs", `"${what}" of ${sha}, the commit of a contributor's pull request`);
  }
  /** What the default branch changed since the commit that the pull request was tested with, as far as anybody can know it by now, is not in a file of its. */
  private sharesNothing(car: Car, known: bigint): void {
    const { world } = this.sim, tip = world.get(car.tip.sha), run = world.ownRuns.get(car.tip.sha);
    const mine = new Set(world.filesOf(tip.has & ~known)), both = run ? world.filesOf(known & ~run.base.has).filter((file) => mine.has(file)) : ["nothing was tested"];
    if (both.length) this.fail("16 shared file", `car ${car.id} lands without a car, and the default branch changed ${both.join(", ")} since its CI ran`);
  }

  /** After every transaction. */
  rows(): void {
    const { sim } = this;
    const cars = sim.liveCars();
    const line = cars.filter((c) => c.kind === "train");
    const byId = new Map(cars.map((c) => [c.id, c]));
    const bottoms = line.filter((c) => c.parent === null || !byId.has(c.parent));
    const parents = line.flatMap((c) => (c.parent !== null && byId.has(c.parent) ? [c.parent] : []));
    if (line.length && (bottoms.length !== 1 || new Set(parents).size !== parents.length)) this.fail("4 line", `the live cars are not one line: ${line.map((c) => `${c.id} on ${c.parent}`).join(", ")}`);
    for (const c of bottoms) if (c.parent !== null && sim.cars.get(c.parent)?.state !== "landed") this.fail("4 line", `car ${c.id} stands on ${c.parent}, which did not land`);
    for (const c of line) if (c.parent !== null && sim.cars.get(c.parent)?.tip.sha !== c.on) this.fail("4 line", `car ${c.id} is not built on its parent's tip`);
    const rides = new Map<number, string>();
    for (const car of line) for (const m of car.members) {
      if (rides.has(m)) this.fail("4 one car", `entry ${m} is in ${rides.get(m)} and ${car.id}`);
      rides.set(m, car.id);
    }
    for (const e of sim.live.values()) {
      if (e.state === "riding" ? rides.get(e.id) !== e.carId : rides.has(e.id) || e.carId !== null)
        this.fail("4 one car", `entry ${e.id} is ${e.state} with car ${e.carId}, and in the live car ${rides.get(e.id) ?? "none"}`);
    }
  }

  /** The merge call reaches GitHub. */
  merging(action: Extract<Action, { do: "merge" }>): void {
    const { sim } = this;
    const { world, now, entries } = sim;
    const car = sim.cars.get(action.car)!;
    if (car.tip.sha !== action.sha || car.kind !== "train") this.fail("1 contents", `the merge of ${action.sha} is not the tip of car ${car.id}`);
    const chain = [car];
    for (let c = car; c.parent !== null && sim.cars.get(c.parent)!.state !== "landed";) chain.push((c = sim.cars.get(c.parent)!));
    this.contents(car, (id) => (sim.cars.get(id)?.state === "landed" ? undefined : sim.cars.get(id)));
    if (chain.some((c) => c.state === "retired")) this.fail("1 contents", `the merge of car ${car.id} brings a retired car`);
    const inside = new Set(chain.flatMap((c) => c.members));
    for (const id of inside) {
      const entry = entries.get(id)!;
      if (world.contains(world.head(), entry.sha)) continue;
      const { log } = world.prs.get(entry.pr)!;
      const allowed = log.some((s, i) => (log[i + 1]?.at ?? Infinity) >= now - (sim.faults.on.has("stale") ? LAG : 1.5 * MIN) && s.at <= now && world.reasons(s, entry).length === 0);
      if (!allowed || entry.state === "out") this.fail("2 eligible", `entry ${id} is merged and may not land: ${world.reasons(world.state(world.prs.get(entry.pr)!), entry).join()} ${entry.state}`);
    }
    const root = new Set(chain.flatMap((c) => [c.base.tree, world.get(c.on).tree, ...(c.sync ? [c.sync.tree] : [])]));
    const checks = world.checks(car.tip.sha, now);
    if (this.isOwn(car)) {
      this.sharesNothing(car, world.head(now - (sim.faults.on.has("stale") ? LAG : 1.5 * MIN)).has);
      if (sim.train.expected.some((want) => checks.find((c) => c.name === want.name && c.app === want.app)?.attempts.at(-1)?.state !== "success")) this.fail("3 green", `car ${car.id} lands on a CI that is not green`);
      return;
    }
    for (const want of sim.train.expected) {
      const last = checks.find((c) => c.name === want.name && c.app === want.app)?.attempts.at(-1);
      if (last?.state === "success") continue;
      const real = world.runs.get(car.tip.sha)?.jobs.get(want.name)?.findLast((a) => a.at <= now);
      const tests = last?.state === "failed" && real?.failure?.stage === "tests" ? real.all : null;
      // Also a failure that its log does not show must be one of the default branch.
      const fails = (test: string) => [...world.runs.values()].some((run) =>
        run.jobs.get(want.name)?.some((a) => root.has(a.tree) && a.end <= now && a.failure?.stage === "tests" && a.failure.tests.includes(test)));
      // What the default branch has repaired for longer than anybody may take to see it, a landing must not break again.
      const seen = world.main.filter((m, i) => m.at <= now && (world.main[i + 1]?.at ?? Infinity) >= now - (sim.faults.on.has("stale") ? LAG : 1.5 * MIN)).map((m) => m.commit.has);
      const breaks = (has: bigint, test: string) => world.broken(has).some((d) => d.check === want.name && d.test === test);
      const again = tests?.filter((test) => breaks(world.get(car.tip.sha).has | world.head().has, test) && !seen.some((has) => breaks(has, test))) ?? [];
      if (again.length) this.fail("14 repaired", `car ${car.id} lands and breaks ${again.join()} of ${want.name}, which the default branch had repaired`);
      if (!tests || world.lacked(car.tip.sha, now) === "content" || !tests.every(fails)) this.fail("3 green", `car ${car.id} is merged with ${want.name} ${last?.state ?? "missing"}: ${tests?.join() ?? "it ran no tests"}`);
    }
  }
  sawChecks(sha: string, checks: Check[]): void {
    for (const c of checks) for (const a of c.attempts) if (a.failure?.is === "known") this.read.add(`${sha} ${c.name} ${a.n}`);
  }
  cancelling(sha: string): void {
    const { world, now } = this.sim;
    // A run that has ended meanwhile is not cancelled, and its logs stay.
    if (!world.checks(sha, now).some((c) => c.attempts.some((a) => a.endedAt === null))) return;
    // A log that nobody can read is no reason to keep the run for ever.
    // After an outage the last read may be an old one.
    for (const c of world.checks(sha, now - (this.sim.faults.on.has("stale") ? LAG : MIN))) for (const a of c.attempts)
      if (a.state === "failed" && a.failure?.is === "known" && !this.read.has(`${sha} ${c.name} ${a.n}`)) this.fail("8 unread", `the run of ${sha} is cancelled before the failure of ${c.name} was read`);
  }
  deleting(sha: string): void {
    if (this.sim.liveCars().some((c) => c.tip.sha === sha)) this.fail("branch", `the branch of a live car is deleted: ${sha}`);
  }

  pending(): Entry[] {
    return [...this.sim.live.values()];
  }
  end(bound: number): void {
    const { world, entries, live, faults } = this.sim;
    const late = this.pending();
    if (late.length) this.fail("10 lands", `${late.length} entries are still ${late[0]!.state} ${(bound / HOUR).toFixed(1)} h after the last fault, first ${late[0]!.id} of PR ${late[0]!.pr}`);
    const failedAt = (e: Entry) => Math.min(...[...(world.runs.get(e.out?.failure?.sha ?? "")?.jobs.values() ?? [])].flat().filter((a) => a.failure?.tests.length).map((a) => a.end));
    for (const e of this.wronged) {
      const again = [...entries.values()].some((o) => o.pr === e.pr && o.id > e.id);
      if (again || world.contains(world.head(), e.sha) || world.reasons(world.state(world.prs.get(e.pr)!), e).length) continue;
      // Known and accepted: another PR went out for the same failure, so it is gone and nothing can show who was innocent.
      const tests = (o: Entry) => entries.get(o.id)!.out?.failure?.signature.split("\n").slice(1) ?? [];
      // Accepted too: the default branch had the failure and was repaired before the run that showed it ended, and no run without the entry ever showed it.
      const goneBefore = world.defects.some((d) => tests(e).includes(d.test) && world.main.some((m) => world.broken(m.commit.has).includes(d))
        && world.main.some((m, i) => i > 0 && m.at < failedAt(e) && world.broken(world.main[i - 1]!.commit.has).includes(d) && !world.broken(m.commit.has).includes(d)));
      const shown = [...world.runs.values()].some((run) => (run.has & world.get(e.sha).bit) === 0n && [...run.jobs.values()].flat().some((a) => a.failure?.tests.some((name) => tests(e).includes(name))));
      if ((goneBefore && !shown) || [...entries.values()].some((o) => o.pr !== e.pr && tests(o).some((name) => tests(e).includes(name)))) this.neverCleared.push(e.pr);
      else this.fail("not cleared", `entry ${e.id} went out by a wrong verdict and never came back: ${e.sha}`);
    }
    for (const e of this.wrongedByPods) if (![...entries.values()].some((o) => o.pr === e.pr && o.id > e.id) && !world.contains(world.head(), e.sha)) this.neverCleared.push(e.pr);
    // A default branch that was rewound lost commits by the hand of a person.
    if (!faults.on.has("rewind")) for (const e of entries.values())
      if (e.state === "landed" && !live.has(e.id) && !world.contains(world.head(), e.sha) && world.state(world.prs.get(e.pr)!).state !== "merged") this.fail("7 landed", `entry ${e.id} is not in the default branch`);
    // An exit cancels at most the runs in progress, two. Counted in runs, because a job that hangs makes one long.
    if (world.stats.cancelled > this.losses * 2) this.fail("13 cancelled", `${world.stats.cancelled} cancelled runs for ${this.losses} exits and conflicts`);
  }
}

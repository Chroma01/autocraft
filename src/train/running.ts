// The jobs of the merge train under way in this process: each is held by it, runs beside the steps, and writes what it came to itself,
// since the pass that comes next may run in another process.
import { holdJobs, jobWait, keepResults } from "../data/train/index.ts";
import { outsideJob } from "../runner/job-scope.ts";
import type { Reach } from "./ask.ts";
import { isOfCheck } from "./car-check-rules.ts";
import { known, unknown } from "./git.ts";
import type { Result, Rows } from "./io.ts";
import type { Done } from "./judge.ts";
import { due } from "./retry.ts";
import type { Job, Wait } from "./types.ts";
import { usedBuilds } from "./view.ts";

/** The names of the jobs under way in this process. */
export type Runs = Set<string>;
/** A process that runs a job holds it for this long at a time, so that one that dies leaves it to the next soon. */
const HOLD_MS = 60_000;
/** Tries to write results, with pauses that double from a 60th of the hold to half of it: two and a half minutes in all. */
const WRITES = 10;

/** Whether anybody still waits for a job: one about an entry, a car or a conflict that is gone is not started again, unless the conflict is met again. The read of a red car is wanted without the car, a look at the line while the repo has it on. */
function wantedIn(rows: Rows): (job: Job) => boolean {
  const conflicts = new Set(usedBuilds(rows, rows.seenHead).flatMap(({ result }) => result.conflicts).map(({ entry, key }) => `${entry} ${key}`));
  const live = (id: number) => rows.entries.some((entry) => entry.id === id && (entry.state === "waiting" || entry.state === "riding"));
  return (job) => job.kind === "car read" ? !!rows.train.carRead : job.kind === "line look" ? !!rows.train.lineLook : isOfCheck(job) && !rows.train.carCheck ? false : job.kind === "build" ? job.input.entries.every(live) : job.kind === "resolution" ? live(job.input.entry) && conflicts.has(`${job.input.entry} ${job.input.key}`) : rows.cars.some((car) => car.tip.sha === job.input.sha);
}

/** What the jobs of a repo share: one hold and one write of results, so that what they cost the database does not grow with their number. */
type Under = { held: Map<string, number>; timer: NodeJS.Timeout | null; ended: Result[]; writing: Promise<void> | null };
/** By the process's runs, since each pass has an act of its own. */
const under = new WeakMap<Runs, Map<string, Under>>();

export class Running {
  private readonly reach: Reach;
  private readonly work: (reach: Reach, rows: Rows, job: Job) => Promise<Done>;
  private readonly runs: Runs;
  readonly holdMs: number;
  constructor(reach: Reach, work: Running["work"], runs: Runs = new Set(), holdMs = HOLD_MS) {
    [this.reach, this.work, this.runs, this.holdMs] = [reach, work, runs, holdMs];
  }
  private of(repo: string): Under {
    const mine = under.get(this.runs) ?? under.set(this.runs, new Map()).get(this.runs)!;
    return mine.get(repo) ?? mine.set(repo, { held: new Map(), timer: null, ended: [], writing: null }).get(repo)!;
  }

  /** The jobs that are wanted, due and not under way in this process, and the results that end the waits of those nobody wants. */
  due(rows: Rows, asked: readonly Job[], waits: ReadonlyMap<string, Wait>, now: number): { ready: Job[]; over: Result[] } {
    const stored = new Set(rows.jobs.map((job) => job.key)), wanted = wantedIn(rows);
    const open = [...rows.jobs, ...asked.filter((job) => !stored.has(job.key))].filter((job) => !job.result);
    // One look at the line at a time: the first that is open takes what happened until it asks, and the others wait for its end (line-look.ts).
    const look = open.find(({ kind }) => kind === "line look");
    return {
      ready: open.filter((job) => wanted(job) && (job.kind !== "line look" || job === look) && !this.runs.has(nameOf(rows.repo, job)) && due(waits.get(jobWait(job.key)), now)),
      over: open.filter((job) => !wanted(job) && waits.has(jobWait(job.key))).map((job) => ({ is: "wait", wait: jobWait(job.key), answer: known(null) })),
    };
  }

  /** Keeps the jobs claimed until `until` this process's own, from now until each has ended. */
  hold(repo: string, jobs: readonly Job[], until: number): void {
    const u = this.of(repo);
    for (const job of jobs) { u.held.set(job.key, until); this.runs.add(nameOf(repo, job)); }
    if (!u.held.size) return;
    // The hold outlives the pass that began it, as the work does.
    u.timer ??= outsideJob(() => setInterval(() => {
      const next = Date.now() + this.holdMs, from = new Map(u.held);
      void holdJobs(this.reach.db, repo, from, next).then((mine) => { for (const key of mine) if (u.held.get(key) === from.get(key)) u.held.set(key, next); })
        .catch((error: unknown) => this.reach.log?.(`merge train ${repo}: ${from.size} jobs are not held: ${String(error)}`));
    }, this.holdMs / 3));
    // The work keeps the process up, not the hold on it.
    u.timer.unref();
  }

  /** Runs jobs that are held. */
  start(rows: Rows, jobs: readonly Job[], wake: () => void): void {
    for (const job of jobs) {
      // The work outlives the pass, and must not end with its job.
      void outsideJob(() => this.run(rows, job, wake)).catch((error: unknown) => this.reach.log?.(`merge train ${rows.repo}: the end of ${job.kind} ${job.key} was not written: ${String(error)}`)).finally(() => this.runs.delete(nameOf(rows.repo, job)));
    }
  }

  private async run(rows: Rows, job: Job, wake: () => void): Promise<void> {
    const { repo } = rows, wait = jobWait(job.key), u = this.of(repo);
    const done = await this.work(this.reach, rows, job).catch((error: unknown): Done => unknown(error));
    if (done.is !== "known") this.reach.log?.(`merge train ${repo}: ${job.kind}: ${done.is === "refused" ? done.reason : done.why}`);
    const last: Result = { is: "wait", wait, answer: done.is === "known" ? known(null) : done };
    u.ended.push(...(done.is === "known" ? done.value : []), last);
    // One write at a time, or they would refuse each other's version; what ends meanwhile goes with the next.
    while (u.ended.includes(last)) await (u.writing ??= this.write(repo, u, wake).finally(() => { u.writing = null; }));
    // Held until its result is written, so that no other process does the work again meanwhile.
    u.held.delete(job.key);
    if (!u.held.size && u.timer) { clearInterval(u.timer); u.timer = null; }
  }

  /** Writes the results that wait; they stay until they are written or the tries are used up. */
  private async write(repo: string, u: Under, wake: () => void): Promise<void> {
    await new Promise<void>((next) => setImmediate(next));
    for (let tries = 1; ; tries++) {
      const batch = [...u.ended];
      const failed = await keepResults(this.reach.db, repo, batch, Date.now).then((written) => (written ? null : "other steps wrote first"), String);
      if (failed !== null && tries < WRITES) {
        await new Promise((next) => setTimeout(next, Math.min(this.holdMs / 60 * 2 ** (tries - 1), this.holdMs / 2)));
        continue;
      }
      if (failed !== null) this.reach.log?.(`merge train ${repo}: what ${batch.filter((one) => one.is === "wait").length} jobs came to was not written: ${failed}`);
      u.ended.splice(0, batch.length);
      return wake();
    }
  }
}

const nameOf = (repo: string, job: Job): string => `${repo}\n${job.key}`;

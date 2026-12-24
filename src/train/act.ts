// Carries out a step's actions, runs the jobs and sends the outbox. Never throws: a write that failed in a way nobody expected is
// unknown, and the next step tries it again by the retry rule.
import { claimJobs, claimWaits, holdJob, keepResults } from "../data/train/index.ts";
import { ghComment } from "../github/write.ts";
import { guardRepo } from "../github/guard.ts";
import { AUTO_RULE } from "../item/contract.ts";
import { outsideJob } from "../runner/job-scope.ts";
import { saidNo, type Reach } from "./ask.ts";
import { build } from "./build.ts";
import { known, refused, unknown } from "./git.ts";
import { TrainWrites } from "./github.ts";
import type { Act, Result, Rows } from "./io.ts";
import { diagnose, helpFor, resolve, type Done } from "./judge.ts";
import { readPulls } from "./pulls.ts";
import { due } from "./retry.ts";
import type { Action, Answer, Entry, Job, OutboxRow } from "./types.ts";
import { readHead } from "./world.ts";

/** When GitHub's write budget is short, the first ones get it. Pushes are part of builds, and comments come last. */
const ORDER = ["read", "merge", "open", "rerun", "cancel", "delete branch"] as const;
type Outside = Extract<Action, { do: (typeof ORDER)[number] }>;
const isOutside = (action: Action): action is Outside => (ORDER as readonly string[]).includes(action.do);

/** The names of the jobs under way in this process. */
export type Runs = Set<string>;
/** A process that runs a job holds it for this long at a time, so that one that dies leaves it to the next soon. */
const HOLD_MS = 60_000;
/** Comments of one step. Many PRs may go out at once, and the step must end; the others follow with the next ones. */
const COMMENTS = 10;
/** How long a comment is held by the process that sends it: longer than ten of them take. */
const SEND_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export type ActDeps = { reach: Reach; runs?: Runs; work?: typeof workOn; holdMs?: number };

/** Builds a car and pushes it, before any row names it. */
async function buildJob(reach: Reach, rows: Rows, job: Extract<Job, { kind: "build" }>): Promise<Done> {
  const entries = job.input.entries.map((id) => rows.entries.find((entry) => entry.id === id));
  if (entries.includes(undefined)) return unknown("an entry of this build is not in the train any more");
  const built = await build(reach.git, job.input, entries as Entry[], await helpFor(reach, entries as Entry[], job.requestedAt));
  if (built.is !== "known") return built;
  if (built.value.tip.sha !== job.input.on) {
    const pushed = await new TrainWrites(reach, rows).push(built.value.tip.sha, (entries as Entry[]).filter((entry) => built.value.placed.includes(entry.id)));
    if (pushed.is !== "known") return pushed;
  }
  return known([{ is: "job", key: job.key, result: built.value }]);
}

export async function workOn(reach: Reach, rows: Rows, job: Job): Promise<Done> {
  if (job.kind === "build") return buildJob(reach, rows, job);
  if (job.kind === "resolution") return resolve(reach, rows, job);
  const said = await diagnose(reach, rows, job);
  return said.is === "known" ? known([...said.value, { is: "job", key: job.key, result: "verdict written" }]) : said;
}

async function send(reach: Reach, rows: Rows, row: OutboxRow & { pr: number }): Promise<Answer<null>> {
  // What a person approved is told also in a repo whose automatic work is off.
  const person = [...rows.entries, ...rows.culprits].some((entry) => entry.pr === row.pr && entry.approval.by !== AUTO_RULE);
  const grant = await guardRepo(reach.db, rows.repo, "comment", "pipeline", undefined, { members: person ? [{ ok: true }] : [] });
  if ("refused" in grant) return refused(grant.refused);
  // ghComment looks for the same text before it sends one again whose answer was lost.
  const sent = await ghComment({ db: reach.db, login: "train" }, grant, reach.exec, "train-comment", { repo: rows.repo, number: row.pr, pr: true }, { by: "fixed" }, row.body, { trainKey: row.key });
  return sent.code === 0 && !sent.signal ? known(null) : saidNo(sent);
}

/** Whether anybody still waits for a job: one about an entry or a car that is gone is not started again. */
function wanted(rows: Rows, job: Job): boolean {
  const live = (id: number) => rows.entries.some((entry) => entry.id === id && (entry.state === "waiting" || entry.state === "riding"));
  return job.kind === "build" ? job.input.entries.every(live) : job.kind === "resolution" ? live(job.input.entry) : rows.cars.some((car) => car.tip.sha === job.input.sha);
}

/**
 * Whether a notice to the maintainers is over. The health page shows those that are not (src/data/train/health.ts): one about a wait until
 * the wait ends, one about a failure from outside on the day it names (it is told again the next day).
 */
function isOver(rows: Rows, row: OutboxRow, now: number): boolean {
  const wait = /^wait:(.+):\d+$/.exec(row.key)?.[1];
  if (wait !== undefined) return !rows.waits.some((one) => one.what === wait);
  const day = /^outside:(\d+):/.exec(row.key)?.[1];
  return day !== undefined && Math.floor(now / DAY_MS) > Number(day);
}

const retryAfter = (answer: Answer<null>): { retryAfter?: number } => {
  const seconds = Number(/retry[- ]after:? *(\d+)/i.exec(answer.is === "unknown" ? answer.why : "")?.[1]);
  return seconds ? { retryAfter: seconds * 1000 } : {};
};

export const actOf = (deps: ActDeps): Act => {
  const runs: Runs = deps.runs ?? new Set();
  const work = deps.work ?? workOn;
  const { reach, holdMs = HOLD_MS } = deps;

  /** One action, with the results it has beside its answer. */
  async function carryOut(rows: Rows, writes: TrainWrites, action: Outside, now: number): Promise<{ answer: Answer<null>; results: Result[] }> {
    if (action.do === "read") {
      const entries = rows.entries.filter((entry) => action.entries.includes(entry.id));
      const read = await readPulls(reach, rows, entries, await readHead(reach, rows), now);
      const bad = action.entries.flatMap((id) => { const answer = read.get(id) ?? unknown(`entry ${id} is not in the train`); return answer.is === "known" ? [] : [answer]; });
      return { answer: bad[0] ?? known(null), results: [...read].flatMap(([entry, answer]): Result[] => (answer.is === "known" ? [{ is: "read", entry, read: answer.value }] : [])) };
    }
    if (action.do === "delete branch") {
      const answer = await writes.deleteBranch(action);
      return { answer, results: answer.is === "known" ? [{ is: "branch gone", sha: action.sha }] : [] };
    }
    const answer = await (action.do === "merge" ? writes.merge(action) : action.do === "open" ? writes.open(action) : action.do === "rerun" ? writes.rerun(action) : writes.cancel(action));
    return { answer, results: [] };
  }

  /** Runs a job beside the steps. It writes its result itself, since the pass that comes next may run in another process. */
  async function start(rows: Rows, job: Job, held: number, wake: () => void): Promise<void> {
    const { repo } = rows;
    let until = held;
    const hold = setInterval(() => {
      const next = Date.now() + holdMs;
      void holdJob(reach.db, repo, job.key, until, next).then((mine) => { if (mine) until = next; }).catch((error: unknown) => reach.log?.(`merge train ${repo}: ${job.kind} ${job.key} is not held: ${String(error)}`));
    }, holdMs / 3);
    const wait = `job:${job.key}`;
    const done = await work(reach, rows, job).catch((error: unknown): Done => unknown(error));
    clearInterval(hold);
    if (done.is !== "known") reach.log?.(`merge train ${repo}: ${job.kind}: ${done.is === "refused" ? done.reason : done.why}`);
    await keepResults(reach.db, repo, done.is === "known" ? [...done.value, { is: "wait", wait, answer: known(null) }] : [{ is: "wait", wait, answer: done }], Date.now);
    wake();
  }

  /** Starts each job that is wanted, due and not under way in any process. */
  async function startJobs(rows: Rows, asked: readonly Job[], now: number, wake: () => void): Promise<Result[]> {
    const waits = new Map(rows.waits.map((wait) => [wait.what, wait]));
    const stored = new Set(rows.jobs.map((job) => job.key));
    const open = [...rows.jobs, ...asked.filter((job) => !stored.has(job.key))].filter((job) => !job.result);
    const nameOf = (key: string) => `${rows.repo}\n${key}`;
    const ready = open.filter((job) => wanted(rows, job) && !runs.has(nameOf(job.key)) && due(waits.get(`job:${job.key}`), now));
    const until = Date.now() + holdMs;
    const mine = await claimJobs(reach.db, rows.repo, ready.map((job) => job.key), Date.now(), until);
    for (const job of ready.filter((one) => mine.has(one.key))) {
      const name = nameOf(job.key);
      runs.add(name);
      // The work outlives the pass, and must not end with its job.
      void outsideJob(() => start(rows, job, until, wake)).catch((error: unknown) => reach.log?.(`merge train ${rows.repo}: the end of ${job.kind} ${job.key} was not written: ${String(error)}`)).finally(() => runs.delete(name));
    }
    return open.filter((job) => !wanted(rows, job) && waits.has(`job:${job.key}`)).map((job) => ({ is: "wait", wait: `job:${job.key}`, answer: known(null) }));
  }

  return {
    async perform(actions, before, now, wake) {
      // The cars this step has just made are not in the rows yet.
      const rows: Rows = { ...before, cars: [...before.cars, ...actions.flatMap((action) => (action.do === "cars" ? action.insert : []))] };
      const results: Result[] = [];
      const outside = actions.filter(isOutside).toSorted((a, b) => ORDER.indexOf(a.do) - ORDER.indexOf(b.do));
      const writes = new TrainWrites(reach, rows);
      for (const action of outside) {
        const { answer, results: more } = await carryOut(rows, writes, action, now).catch((error: unknown) => ({ answer: unknown(error), results: [] }));
        if (answer.is !== "known") reach.log?.(`merge train ${rows.repo}: ${action.do}: ${answer.is === "refused" ? answer.reason : answer.why}`);
        results.push(...more, { is: "wait", wait: action.wait, answer, ...retryAfter(answer) });
      }
      results.push(...await startJobs(rows, actions.flatMap((action) => (action.do === "job" ? [action.job] : [])), now, wake).catch((error: unknown): Result[] => { reach.log?.(`merge train ${rows.repo}: no job was started: ${String(error)}`); return []; }));
      const waits = new Map(rows.waits.map((wait) => [wait.what, wait]));
      const told = actions.flatMap((action) => (action.do === "tell" && !rows.told.includes(action.row.key) ? [action.row] : []));
      const all = [...rows.unsent, ...told];
      for (const row of all) if (row.pr === null && isOver(rows, row, now)) results.push({ is: "sent", key: row.key });
      const ready = all.flatMap((row) => (row.pr !== null && due(waits.get(`send:${row.key}`), now) ? [{ ...row, pr: row.pr }] : [])).slice(0, COMMENTS);
      // Two passes may run at once: each comment has one sender.
      const mine = await claimWaits(reach.db, rows.repo, ready.map((row) => `send:${row.key}`), Date.now(), Date.now() + SEND_MS).catch(() => new Set<string>());
      for (const row of ready.filter((one) => mine.has(`send:${one.key}`))) {
        const answer = await send(reach, rows, row).catch((error: unknown) => unknown(error));
        if (answer.is === "known") results.push({ is: "sent", key: row.key });
        results.push({ is: "wait", wait: `send:${row.key}`, answer, ...retryAfter(answer) });
      }
      return results;
    },
  };
};

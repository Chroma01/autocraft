// Carries out a step's actions, runs the jobs and sends the outbox. Never throws: a write that failed in a way nobody expected is
// unknown, and the next step tries it again by the retry rule.
import { ghComment } from "../github/write.ts";
import { guardRepo } from "../github/guard.ts";
import { AUTO_RULE } from "../item/contract.ts";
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

/** Work that outlives a step. `done` is null while it runs. */
type Run = { done: Done | null; endedAt: number };
export type Runs = Map<string, Run>;
const FORGET_MS = 10 * 60_000;

/** `runs`: the work under way in this process. `notice`: how a text reaches the maintainers when it belongs to no PR; without it, by the log. */
export type ActDeps = { reach: Reach; runs?: Runs; notice?: (repo: string, row: OutboxRow) => Promise<Answer<null>>; work?: typeof workOn };

/** Builds a car and pushes it, before any row names it. */
async function buildJob(reach: Reach, rows: Rows, job: Extract<Job, { kind: "build" }>): Promise<Done> {
  const entries = job.input.entries.map((id) => rows.entries.find((entry) => entry.id === id));
  if (entries.includes(undefined)) return unknown("an entry of this build is not in the train any more");
  const built = await build(reach.git, job.input, entries as Entry[], await helpFor(reach, entries as Entry[]));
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

async function send({ reach, notice }: ActDeps, rows: Rows, row: OutboxRow): Promise<Answer<null>> {
  if (row.pr === null) {
    // The health page shows long waits from their rows (src/data/train/health.ts). A notice that could not be sent would itself become a wait to tell of.
    if (notice) return notice(rows.repo, row);
    reach.log?.(`merge train ${rows.repo}: ${row.body}`);
    return known(null);
  }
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

const retryAfter = (answer: Answer<null>): { retryAfter?: number } => {
  const seconds = Number(/retry[- ]after:? *(\d+)/i.exec(answer.is === "unknown" ? answer.why : "")?.[1]);
  return seconds ? { retryAfter: seconds * 1000 } : {};
};

export const actOf = (deps: ActDeps): Act => {
  const runs: Runs = deps.runs ?? new Map();
  const work = deps.work ?? workOn;
  const { reach } = deps;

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

  /** The results of ended jobs, and a start for each job that is wanted, due and not under way. */
  function jobs(rows: Rows, asked: readonly Job[], now: number, wake: () => void): Result[] {
    const results: Result[] = [];
    const [mine, waits] = [`${rows.repo}\n`, new Map(rows.waits.map((wait) => [wait.what, wait]))];
    const stored = new Map(rows.jobs.map((job) => [job.key, job]));
    for (const [name, run] of runs) {
      if (!name.startsWith(mine) || !run.done) continue;
      const key = name.slice(mine.length);
      const job = stored.get(key);
      if (run.done.is !== "known") {
        // Told once: each telling writes one try.
        results.push({ is: "wait", wait: `job:${key}`, answer: run.done });
        runs.delete(name);
      } else if (job?.result || (!job && now - run.endedAt > FORGET_MS)) runs.delete(name);
      else results.push(...run.done.value, ...(waits.has(`job:${key}`) ? [{ is: "wait", wait: `job:${key}`, answer: known(null) } as const] : []));
    }
    const failedNow = new Set(results.flatMap((result) => (result.is === "wait" ? [result.wait] : [])));
    for (const job of [...rows.jobs, ...asked.filter((one) => !stored.has(one.key))]) {
      const [name, what] = [mine + job.key, `job:${job.key}`];
      if (!job.result && !wanted(rows, job)) {
        if (waits.has(what) && !failedNow.has(what)) results.push({ is: "wait", wait: what, answer: known(null) });
        continue;
      }
      if (job.result || runs.has(name) || failedNow.has(what) || !due(waits.get(what), now)) continue;
      const run: Run = { done: null, endedAt: 0 };
      runs.set(name, run);
      work(reach, rows, job).catch((error: unknown): Done => unknown(error)).then((done) => { [run.done, run.endedAt] = [done, Date.now()]; wake(); })
        .catch((error: unknown) => reach.log?.(`merge train ${rows.repo}: not woken after ${job.kind}: ${String(error)}`));
    }
    return results;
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
      results.push(...jobs(rows, actions.flatMap((action) => (action.do === "job" ? [action.job] : [])), now, wake));
      const waits = new Map(rows.waits.map((wait) => [wait.what, wait]));
      const told = actions.flatMap((action) => (action.do === "tell" && !rows.told.includes(action.row.key) ? [action.row] : []));
      for (const row of [...rows.unsent, ...told]) {
        if (!due(waits.get(`send:${row.key}`), now)) continue;
        const answer = await send(deps, rows, row).catch((error: unknown) => unknown(error));
        if (answer.is === "known") results.push({ is: "sent", key: row.key });
        if (answer.is !== "known" || waits.has(`send:${row.key}`)) results.push({ is: "wait", wait: `send:${row.key}`, answer, ...retryAfter(answer) });
      }
      return results;
    },
  };
};

// Carries out a step's actions, runs the jobs and sends the outbox. Never throws: a write that failed in a way nobody expected is
// unknown, and the next step tries it again by the retry rule.
import { claimWaits, jobWait } from "../data/train/index.ts";
import { EXEC_TIMEOUT_MS } from "../github/exec.ts";
import { GITHUB_IDENTITY_KEY, identityOf } from "../github/identity.ts";
import type { Writer } from "../github/write.ts";
import type { Reach } from "./ask.ts";
import { build } from "./build.ts";
import { checkJob } from "./car-blame.ts";
import { readCar } from "./car-read.ts";
import { lookAtLine } from "./line-look.ts";
import { known, unknown } from "./git.ts";
import { TrainWrites } from "./github.ts";
import type { Act, Result, Rows } from "./io.ts";
import { diagnose, helpFor, resolve, type Done } from "./judge.ts";
import { readPulls } from "./pulls.ts";
import { due, isNotAsked } from "./retry.ts";
import { Running, type Runs } from "./running.ts";
import type { Action, Answer, Entry, Job, OutboxRow } from "./types.ts";
import { isLive } from "./view.ts";
import { readHead } from "./world.ts";

/** When GitHub's write budget is short, the first ones get it. Pushes are part of builds, and comments come last. */
const ORDER = ["read", "merge", "open", "rerun", "cancel", "delete branch"] as const;
type Outside = Extract<Action, { do: (typeof ORDER)[number] }>;
const isOutside = (action: Action): action is Outside => (ORDER as readonly string[]).includes(action.do);

/** Comments of one step. Many PRs may go out at once, and the step must end; the others follow with the next ones. */
const COMMENTS = 10;
/** How long a comment is held by the process that sends it: longer than ten of them take. */
const SEND_MS = 10 * 60_000;
/** Another process may take a comment once its hold ends, so none is begun that may still be under way then. */
const LAST_SEND_MS = SEND_MS - EXEC_TIMEOUT_MS;
const DAY_MS = 24 * 60 * 60_000;

export type { Runs };
export type ActDeps = { reach: Reach; runs?: Runs; work?: typeof workOn; holdMs?: number; writer?: Partial<Writer> };

/** Builds a car and pushes it, before any row names it. */
async function buildJob(reach: Reach, rows: Rows, job: Extract<Job, { kind: "build" }>): Promise<Done> {
  const entries = job.input.entries.map((id) => rows.entries.find((entry) => entry.id === id));
  if (entries.includes(undefined)) return unknown("an entry of this build is not in the train any more");
  const built = await build(reach.git, job.input, entries as Entry[], await helpFor(reach, entries as Entry[], job));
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
  if (job.kind === "car check") return checkJob(reach, rows, job);
  if (job.kind === "car read") return readCar(reach, rows, job);
  if (job.kind === "line look") return lookAtLine(reach, rows, job);
  const said = await diagnose(reach, rows, job);
  return said.is === "known" ? known([...said.value, { is: "job", key: job.key, result: "verdict written" }]) : said;
}

/**
 * Whether a notice to the maintainers is over. The health page shows those that are not (src/data/train/health.ts): one about a wait until
 * the wait ends or nobody is asked for its answer, one about a conflict that no session works on until its entry
 * has landed or is out, since a car it rides in may go and leave it with the same conflict, one about a failure from outside on the day it
 * names (it is told again the next day).
 */
function isOver(rows: Rows, row: OutboxRow, now: number): boolean {
  const wait = /^wait:(.+):\d+$/.exec(row.key)?.[1];
  if (wait !== undefined) return !rows.waits.some((one) => one.what === wait && !isNotAsked(one));
  const entry = /^sessions:(\d+):/.exec(row.key)?.[1];
  if (entry !== undefined) return !rows.entries.some((one) => one.id === Number(entry) && isLive(one));
  const day = /^outside:(\d+):/.exec(row.key)?.[1];
  return day !== undefined && Math.floor(now / DAY_MS) > Number(day);
}

/** The merge check's successes that no landing goes on with: the process stopped, or the answer was lost. They would let anybody merge the PR. */
function lostSuccesses(rows: Rows, actions: readonly Action[]): Rows["successes"] {
  const back = new Set(actions.flatMap((action) => (action.do === "car state" && action.to === "testing" ? [action.car] : action.do === "cars" ? action.retire.map(({ car }) => car) : [])));
  const merged = new Set(actions.flatMap((action) => (action.do === "merge" ? [action.car] : action.do === "landed" ? action.cars : [])));
  const landing = new Set(rows.cars.filter((car) => merged.has(car.id) || (car.state === "landing" && !back.has(car.id))).map((car) => car.tip.sha));
  return rows.successes.filter(({ head }) => !landing.has(head));
}

const retryAfter = (answer: Answer<null>): { retryAfter?: number } => {
  const seconds = Number(/retry[- ]after:? *(\d+)/i.exec(answer.is === "unknown" ? answer.why : "")?.[1]);
  return seconds ? { retryAfter: seconds * 1000 } : {};
};

export const actOf = (deps: ActDeps): Act => {
  const { reach } = deps;
  const running = new Running(reach, deps.work ?? workOn, deps.runs, deps.holdMs);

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

  return {
    async perform(actions, before, now, wake) {
      // The cars this step has just made are not in the rows yet.
      const rows: Rows = { ...before, cars: [...before.cars, ...actions.flatMap((action) => (action.do === "cars" ? action.insert : []))] };
      const results: Result[] = [];
      const waits = new Map(rows.waits.map((wait) => [wait.what, wait]));
      const { ready, over } = running.due(rows, actions.flatMap((action) => (action.do === "job" ? [action.job] : [])), waits, now);
      const jobs = rows.cleaning ? [] : ready;
      results.push(...over);
      const told = actions.flatMap((action) => (action.do === "tell" && !rows.told.includes(action.row.key) ? [action.row] : []));
      const all = [...rows.unsent, ...told];
      for (const row of all) if (row.pr === null && isOver(rows, row, now)) results.push({ is: "sent", key: row.key });
      const lost = lostSuccesses(rows, actions);
      for (const { what } of rows.waits) if (what.startsWith("recheck:") && !lost.some(({ number }) => what === `recheck:${number}`)) results.push({ is: "wait", wait: what, answer: known(null) });
      const outside = actions.filter(isOutside).toSorted((a, b) => ORDER.indexOf(a.do) - ORDER.indexOf(b.do));
      // A landing and the reads before it do not wait for comments: they go out with a later step.
      const unsent = outside.some((action) => action.do === "read" || action.do === "merge") ? [] : all.flatMap((row) => (row.pr !== null && due(waits.get(`send:${row.key}`), now) ? [{ ...row, pr: row.pr }] : [])).slice(0, COMMENTS);
      // Two passes may run at once: each job has one process that runs it, each comment one that sends it.
      const from = Date.now(), until = from + running.holdMs;
      const { mine, setting } = await claimWaits(reach.db, rows.repo, [...jobs.map((job) => ({ what: jobWait(job.key), until })), ...unsent.map((row) => ({ what: `send:${row.key}`, until: from + SEND_MS }))], from, GITHUB_IDENTITY_KEY)
        .catch((error: unknown) => { reach.log?.(`merge train ${rows.repo}: no job was started and no comment sent: ${String(error)}`); return { mine: new Set<string>(), setting: undefined }; });
      const starting = jobs.filter((job) => mine.has(jobWait(job.key))), comments = unsent.filter((row) => mine.has(`send:${row.key}`));
      running.hold(rows.repo, starting, until);
      const writes = new TrainWrites(reach, rows, deps.writer, setting === undefined ? null : identityOf(setting));
      await writes.together(outside, comments, async (within) => {
        for (const { number, head } of lost) {
          const what = `recheck:${number}`;
          if (due(waits.get(what), now)) results.push({ is: "wait", wait: what, answer: await within(() => writes.recheck(number, head)).catch((error: unknown) => unknown(error)) });
        }
        for (const action of outside) {
          const { answer, results: more } = await within(() => carryOut(rows, writes, action, now)).catch((error: unknown) => ({ answer: unknown(error), results: [] }));
          if (answer.is !== "known") reach.log?.(`merge train ${rows.repo}: ${action.do}: ${answer.is === "refused" ? answer.reason : answer.why}`);
          results.push(...more, { is: "wait", wait: action.wait, answer, ...retryAfter(answer) });
        }
        running.start(rows, starting, wake);
        for (const row of comments) {
          if (Date.now() - from >= LAST_SEND_MS) break;
          const answer = await within(() => writes.comment(row)).catch((error: unknown) => unknown(error));
          if (answer.is === "known") results.push({ is: "sent", key: row.key });
          results.push({ is: "wait", wait: `send:${row.key}`, answer, ...retryAfter(answer) });
        }
      });
      return results;
    },
  };
};

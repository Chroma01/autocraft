// A look at the whole merge line: one model call per repo about what holds landings up (src/merge/train/line-look-ask.ts), when a car failed or
// landings slow down (line-look-rules.ts). One at a time: a look takes everything that happened until it asks, and what happens after that waits
// for the next one. Its answer, or why there is none, is the job's result, and nothing in the pipeline reads it. The call outlives the process
// that queued it, as the read of a red car does (car-read.ts).
import { jobWait, noteCall } from "../data/train/index.ts";
import type { Db } from "../db/index.ts";
import { causeLine, parseLineLook, stepLine, type LineLookAnswer, type LineLookAsk } from "../merge/train/line-look-ask.ts";
import { lookAtRead, queueRead, waitForRead, type QueuedRead } from "../merge/train/queued-read.ts";
import type { Reach } from "./ask.ts";
import { known } from "./git.ts";
import type { Rows } from "./io.ts";
import type { Done } from "./judge.ts";
import { lineLookAsk } from "./line-look-info.ts";
import type { Answer, Job, LineEvent, LineLook, LineLookCall } from "./types.ts";

const LOOK_EVERY_MS = 30_000;
/** So long after it was asked, an answer about the line is of no use any more. */
const WAIT_MS = 3 * 60 * 60_000;
/** Tries to find out about the line. */
const TRIES = 3;

/** What a look needs from outside; tests replace it. */
export type LineLooks = {
  about(reach: Reach, rows: Rows, events: readonly LineEvent[]): Promise<Answer<LineLookAsk>>;
  ask(db: Db, ask: LineLookAsk): Promise<number>;
  look(db: Db, asked: LineLookCall): Promise<QueuedRead<LineLookAnswer>>;
  every: number;
};
/** PRs that route the call to a runner that takes the repo. */
const ROUTING = 25;
export const modelLineLooks: LineLooks = {
  about: lineLookAsk,
  ask: (db, ask) => queueRead(db, "merge.line-look", [ask], ask.repo, ask.approved.slice(0, ROUTING)),
  look: (db, asked) => lookAtRead(db, asked.call, (text) => parseLineLook(text, asked)),
  every: LOOK_EVERY_MS,
};

type Look = Extract<Job, { kind: "line look" }>;

export async function lookAtLine(reach: Reach, rows: Rows, job: Look, looks: LineLooks = modelLineLooks): Promise<Done> {
  const say = (line: string) => reach.log?.(`merge train ${rows.repo}: look at the line: ${line}`);
  const asked = job.input.asked ?? await askNow();
  if ("is" in asked) return asked;
  if ("why" in asked) return end(asked);
  const { call, at, together } = asked;
  const read = await waitForRead(() => looks.look(reach.db, asked), at + WAIT_MS, looks.every);
  return end(typeof read === "string" ? { call, answer: null, why: read } : { call, answer: read.answer }, together);

  function end(result: LineLook, others: readonly string[] = []): Done {
    if (result.answer === null) say(`no answer: ${result.why}`);
    else for (const line of [...result.answer.holdsUp.map(causeLine), ...result.answer.steps.map((step) => `next: ${stepLine(step)}`)]) say(line.slice(0, 700));
    return known([job.key, ...others].map((key) => ({ is: "job", key, result: key === job.key ? result : { call: result.call, answer: null, why: "another look was asked about it too", with: job.key } })));
  }
  async function askNow(): Promise<LineLookCall | Extract<LineLook, { answer: null }> | Exclude<Answer<never>, { is: "known" }>> {
    const others = rows.jobs.filter((one): one is Look => one.kind === "line look" && !one.result && one.key !== job.key);
    const about = await looks.about(reach, rows, [job, ...others].flatMap(({ input }) => input.events));
    if (about.is !== "known") {
      // The retry rule counts the tries before this one.
      const tries = rows.waits.find(({ what }) => what === jobWait(job.key))?.tries ?? 0;
      return tries + 1 < TRIES ? about : { call: null, answer: null, why: `the state of the line could not be read in ${TRIES} tries: ${about.is === "refused" ? about.reason : about.why}` };
    }
    const { approved, shown, pins, waits } = about.value;
    const made: LineLookCall = { call: await looks.ask(reach.db, about.value), at: Date.now(), together: others.map(({ key }) => key), approved, shown, pins, waits };
    // Without the note only a restart asks again.
    await noteCall(reach.db, rows.repo, job, made).catch((error: unknown) => say(`its call was not noted: ${String(error)}`));
    return made;
  }
}

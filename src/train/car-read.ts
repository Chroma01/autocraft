// Why a red car failed: one model call for the car with all of its failures (src/merge/train/car-read-ask.ts), keyed by its tip. The answer,
// or why there is none, is the job's result: it is not asked twice, and the car may be gone by then.
import { carReadLine, parseCarRead, type CarReadAnswer, type CarReadAsk } from "../merge/train/car-read-ask.ts";
import { lookAtRead, queueRead, type QueuedRead } from "../merge/train/queued-read.ts";
import type { Db } from "../db/index.ts";
import type { Reach } from "./ask.ts";
import { carReadAsk } from "./car-read-info.ts";
import { known } from "./git.ts";
import type { Rows } from "./io.ts";
import type { Done } from "./judge.ts";
import type { Answer, CarRead, Job } from "./types.ts";

const LOOK_EVERY_MS = 30_000;
/** So long after it was asked for, the car's answer is of no use any more. */
const WAIT_MS = 3 * 60 * 60_000;

/** What the read needs from outside; tests replace it. */
export type CarReads = {
  about(reach: Reach, rows: Rows, sha: string): Promise<Answer<CarReadAsk | null>>;
  ask(db: Db, ask: CarReadAsk): Promise<number>;
  look(db: Db, call: number, ask: CarReadAsk): Promise<QueuedRead<CarReadAnswer>>;
  every: number;
};
export const modelCarReads: CarReads = {
  about: carReadAsk,
  ask: (db, ask) => queueRead(db, "merge.car-read", [ask], ask.repo, ask.members),
  look: (db, call, ask) => lookAtRead(db, call, (text) => parseCarRead(text, ask)),
  every: LOOK_EVERY_MS,
};

export async function readCar(reach: Reach, rows: Rows, job: Extract<Job, { kind: "car read" }>, reads: CarReads = modelCarReads): Promise<Done> {
  const { sha } = job.input, stop = job.requestedAt + WAIT_MS;
  const car = rows.cars.find((one) => one.tip.sha === sha), number = car && rows.numbers[car.id];
  const say = (line: string) => reach.log?.(`merge train ${rows.repo}: car read of ${number === undefined ? "" : `car ${number}, `}${sha.slice(0, 7)}: ${line}`);
  const end = (result: CarRead): Done => {
    if (result.answer === null) say(`no answer: ${result.why}`);
    else if (!result.answer.causes.length) say("it names no cause");
    else for (const cause of result.answer.causes) say(carReadLine(cause));
    return known([{ is: "job", key: job.key, result }]);
  };
  const none = (why: string, call: number | null = null, failures: CarRead["failures"] = []) => end({ call, failures, answer: null, why });
  if (Date.now() >= stop) return none("it could not be asked in time");
  const about = await reads.about(reach, rows, sha);
  // Tried again by the retry rule.
  if (about.is !== "known") return about;
  if (!about.value) return none("the car is gone, or nothing is known of its failure");
  const asked = about.value, failures = asked.failures.map(({ id, check, test }) => ({ id, check, test }));
  const call = await reads.ask(reach.db, asked);
  for (;; await new Promise((next) => setTimeout(next, reads.every))) {
    const read = await reads.look(reach.db, call, asked);
    if (read.state === "failed") return none(`the call failed: ${read.error.slice(0, 300)}`, call, failures);
    if (read.state === "done") return read.answer ? end({ call, failures, answer: read.answer }) : none("the reply could not be read", call, failures);
    if (Date.now() >= stop) return none("the call did not end in time", call, failures);
  }
}

// Who runs a job of the train. Passes run in several processes: the wait of a job (`job:<key>`) is held by the one that runs it, whose
// next try is not due while it does, and the result is written by the run itself.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import { retryRows } from "../../db/rows.ts";
import type { Result } from "../../train/io.ts";
import type { Job } from "../../train/types.ts";
import { maker } from "./cars.ts";
import { load } from "./load.ts";
import { store } from "./store.ts";

const JOB = "job:";
/** The wait that a job is held by. */
export const jobWait = (key: string): string => `${JOB}${key}`;

/**
 * Takes the waits that are due, so that one process at a time does what they stand for. `mine`: those it got. `setting`: the value of the
 * setting `key`, which the writes that follow need; undefined when nothing was claimed. 1 round trip.
 */
export async function claimWaits(db: Db, repo: string, claims: readonly { what: string; until: number }[], now: number, key: string): Promise<{ mine: Set<string>; setting?: string | null }> {
  if (!claims.length) return { mine: new Set() };
  const { k } = queryDb(db);
  const [take] = maker(db, repo).insert("train_waits", claims.map(({ what, until }) => ({ what, first_at: now, tries: 0, next_at: until })), { what: "text", first_at: "bigint", tries: "bigint", next_at: "bigint" },
    (oc) => oc.columns(["repo", "what"]).doUpdateSet((eb: any) => ({ next_at: eb.ref("excluded.next_at") })).where("train_waits.next_at", "<=", now));
  const [taken, value] = await retryRows(db, () => queryDb(db).batch([(take as any).returning("what"), k.selectFrom("main.settings").select("value").where("key", "=", key)], { rows: true }));
  return { mine: new Set(taken!.rows.map((row) => String(row.what))), setting: (value!.rows[0]?.value as string | undefined) ?? null };
}

/** Holds jobs longer, each from the time it was held until. Returns the keys that no other process has taken. 1 round trip. */
export async function holdJobs(db: Db, repo: string, held: ReadonlyMap<string, number>, until: number): Promise<Set<string>> {
  if (!held.size) return new Set();
  const [hold] = maker(db, repo).update("train_waits", "what", [...held].map(([key, from]) => ({ key: jobWait(key), from })), { key: "text", from: "bigint" }, () => ({ next_at: until }), (q) => q.whereRef("train_waits.next_at", "=", "v.from"));
  const [mine] = await retryRows(db, () => queryDb(db).batch([(hold as any).returning("what")], { rows: true }));
  return new Set(mine!.rows.map((row) => String(row.what).slice(JOB.length)));
}

/** Those of these jobs that have their wait still: a step ends the wait of a job that nobody wants any more. 1 statement. */
export async function waitedFor(db: Db, repo: string, keys: readonly string[]): Promise<Set<string>> {
  const q = queryDb(db);
  const rows = await q.all((q.k as any).selectFrom("train_waits").select("what").where("repo", "=", repo).where("what", "in", keys.map(jobWait)), { label: "train.waited-for" });
  return new Set(rows.map((row: any) => String(row.what).slice(JOB.length)));
}

type Asking = Extract<Job, { kind: "car read" | "line look" }>;
/** Notes the model call of a job in it while that is open. 1 statement. */
export async function noteCall<J extends Asking>(db: Db, repo: string, { key, input }: J, asked: NonNullable<J["input"]["asked"]>): Promise<void> {
  const note = maker(db, repo).update("train_jobs", "key", [{ key, input: JSON.stringify({ ...input, asked }) }], { key: "text", input: "text" }, (eb) => ({ input: eb.ref("v.input") }), (q) => q.where("train_jobs.result", "is", null));
  await retryRows(db, () => queryDb(db).batch(note));
}

/** Writes what a job came to, whichever step runs beside it. The first result stands. False: other steps were first each time, so its tries are not written. */
export async function keepResults(db: Db, repo: string, results: readonly Result[], now: () => number): Promise<boolean> {
  // A step that writes in between makes this one read the rows again; what the work came to is written also when none of the tries is first.
  for (let tries = 0; tries < 5; tries++) {
    const rows = await load(db, repo, now());
    if (!rows || await store.results(db, rows, results, now())) return true;
  }
  return false;
}

// Who runs a job of the train. Passes run in several processes: the wait of a job (`job:<key>`) is held by the one that runs it, whose
// next try is not due while it does, and the result is written by the run itself.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import type { Result } from "../../train/io.ts";
import { maker } from "./cars.ts";
import { load } from "./load.ts";
import { store } from "./store.ts";

const jobWait = (key: string): string => `job:${key}`;

/** Takes the jobs nobody runs until `until`; returns the keys it got. 1 statement. */
export async function claimJobs(db: Db, repo: string, keys: readonly string[], now: number, until: number): Promise<Set<string>> {
  return new Set([...await claimWaits(db, repo, keys.map(jobWait), now, until)].map((what) => what.slice(4)));
}

/** Takes the waits that are due, so that one process at a time does what they stand for; returns those it got. 1 statement. */
export async function claimWaits(db: Db, repo: string, whats: readonly string[], now: number, until: number): Promise<Set<string>> {
  if (!whats.length) return new Set();
  const { insert } = maker(db, repo);
  const [take] = insert("train_waits", whats.map((what) => ({ what, first_at: now, tries: 0, next_at: until })), { what: "text", first_at: "bigint", tries: "bigint", next_at: "bigint" },
    (oc) => oc.columns(["repo", "what"]).doUpdateSet((eb: any) => ({ next_at: eb.ref("excluded.next_at") })).where("train_waits.next_at", "<=", now));
  const rows = (await db.write(() => queryDb(db).all((take as any).returning("what"), { label: "train.claim" }))) as { what: string }[];
  return new Set(rows.map((row) => row.what));
}

/** Holds a job longer, from the time it was held until. False: another process has it. 1 statement. */
export async function holdJob(db: Db, repo: string, key: string, from: number, until: number): Promise<boolean> {
  const q = queryDb(db);
  const rows = await db.write(() => q.all(q.k.updateTable("train_waits").set({ next_at: until }).where("repo", "=", repo).where("what", "=", jobWait(key)).where("next_at", "=", from).returning("what"), { label: "train.hold" }));
  return rows.length > 0;
}

/** Writes what a job came to, whichever step runs beside it. The first result stands. */
export async function keepResults(db: Db, repo: string, results: readonly Result[], now: () => number): Promise<void> {
  // A step that writes in between makes this one read the rows again; what the work came to is written also when none of the tries is first.
  for (let tries = 0; tries < 5; tries++) {
    const rows = await load(db, repo, now());
    if (!rows || await store.results(db, rows, results, now())) return;
  }
}

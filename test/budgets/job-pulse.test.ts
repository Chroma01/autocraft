// What a job costs the database over its whole life, from its claim to the copy of its log, and while it runs long. A job worker
// (src/jobworker/main.ts) claims and runs the jobs; every round trip of its handle is counted, those of the worker's own passes and
// of the process's pulse (src/data/jobs/pulse.ts) included, which a job's own count (jobs.db_round_trips) leaves out. Postgres
// only: SQLite has no round trips.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { SCRATCH } from "../scratch.ts";
import { needsPg, testDatabase } from "../test-db.ts";
import { refreshWriteSettings } from "./budget.ts";

process.env.AUTOCRAFT_EXTRA_STEPS = fileURLToPath(new URL("./job-shell-steps.ts", import.meta.url));
const { saveSettings, settingsReading } = await import("../../src/data/control/index.ts");
const { readingMark } = await import("../../src/data/control/held.ts");
const { dispatchJobs, loadJobs } = await import("../../src/data/jobs/index.ts");
const { JobWorker } = await import("../../src/jobworker/main.ts");
const { routeConsoleToJobs } = await import("../../src/runner/job-scope.ts");
routeConsoleToJobs();

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "job-pulse-budget-"));
after(() => rmSync(dir, { recursive: true, force: true }));

async function world(room: number) {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  await saveSettings(db, [{ key: "job_host", value: "workers" }], "test");
  const lines: string[] = [];
  const worker = new JobWorker({ db, dbTarget: t.target, logs: join(dir, "logs"), holder: "pod-a:1", room, log: (l) => lines.push(l) });
  // The handle as a running service has it: listening, with its settings held.
  for (const end = Date.now() + 10_000; readingMark(db) === null; await sleep(20)) if (Date.now() > end) throw new Error("the handle does not listen on the settings channel");
  await settingsReading(db);
  const queue = async (step: string, n: number): Promise<number[]> => {
    const ids = (await db.all(db.k.insertInto("jobs").values(Array.from({ length: n }, (_, i) => ({ step, params: "{}", repo: `r${i}`, requested_by: "boss", requested_at: new Date().toISOString(), state: "queued" }))).returning("id"))).map((r) => Number(r.id));
    await dispatchJobs(db, ids.map((id) => ({ id, rank: id })));
    return ids;
  };
  /** The statements each round trip of `run` sent, from any code on the handle. */
  const sent = async (run: () => Promise<unknown>): Promise<string[]> => {
    await refreshWriteSettings(db);
    const out: string[] = [];
    const stop = db.observe((e) => { if (e.kind === "query") out.push(e.sql.replace(/\s+/g, " ").slice(0, 300)); });
    try { await run(); } finally { stop(); }
    return out;
  };
  const idle = async (): Promise<void> => { while (worker.host.running.size) await sleep(5); };
  return { db, worker, lines, queue, sent, idle, close: async () => { await worker.stop(); await t.close(); } };
}

test("a job that does nothing costs at most 3 round trips from its claim to its log's copy, beyond the pass that claims it", { skip: needsPg }, async () => {
  const w = await world(4);
  try {
    const life = async (n: number) => {
      const ids = await w.queue("idle-probe", n);
      const trips = await w.sent(async () => { assert.deepEqual(await w.worker.pass(), ids); await w.idle(); });
      for (const r of (await loadJobs(w.db, ids)).values()) assert.equal(r.state, "done", `${r.error}\n${w.lines.join("\n")}`);
      return trips;
    };
    await life(1);
    const pass = await w.sent(() => w.worker.pass());
    const one = await life(1);
    console.log(`a pass with no job: ${pass.length} round trips; with one job that does nothing: ${one.length}\n  ${one.join("\n  ")}`);
    assert.ok(one.length - pass.length <= 3, `a job that does nothing costs ${one.length - pass.length} round trips:\n${one.join("\n")}`);
  } finally {
    await w.close();
  }
});

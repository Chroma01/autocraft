// The pulse of a process's jobs (src/data/jobs/pulse.ts) and the write that ends a successful job (recordResult's `end`), on SQLite
// and, when a server is configured, Postgres: a job whose lease went to another holder writes nothing more, a cancel reaches a
// running job, what a failed pulse carried is stored by a later one, and one job's bad data or locked row holds up no other job.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { mock, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { queryDb } from "../src/db/query-db.ts";
import { sql } from "../src/db/sql.ts";
import type { Db } from "../src/db/index.ts";
import { keepLeases, leaseSafeUntil, loadJobItems, loadJobs, noteJobItem, openJobPulse, pulseTimes, recordResult, renewLeases, takeLeases, takenFrom, type JobRow } from "../src/data/jobs/index.ts";
import { both, renewHolds, seedJobs, withDb } from "./data/jobs-fixture.ts";
import { needsPg } from "./test-db.ts";

const LEASE = { holder: "pod-a:1", epoch: 1 };
const quiet = (): void => {};

/** `n` running jobs under LEASE, as their claims left them. */
async function running(db: Db, n = 1): Promise<number[]> {
  const ids = await seedJobs(db, Array.from({ length: n }, () => ({ state: "running" })));
  const q = queryDb(db);
  await q.run(q.k.updateTable("jobs").set({ held_by: LEASE.holder, hold_epoch: LEASE.epoch, held_until: "2000-01-01T00:00:00.000Z" }).where("id", "in", ids));
  return ids;
}
const rowOf = async (db: Db, id: number): Promise<JobRow> => (await loadJobs(db, [id])).get(id)!;
const itemsOf = async (db: Db, id: number) => ((await loadJobItems(db, [id])).get(id) ?? []).map((r) => r.number);
const open = async (db: Db, id: number) => openJobPulse(db, await rowOf(db, id), LEASE);

both("a job whose lease another holder took writes nothing more, and its host is told", async (db) => {
  const [id] = await running(db);
  const pulse = await open(db, id!);
  assert.deepEqual(await renewHolds(db, LEASE.holder, [{ id: id!, epoch: 1 }]), []);
  assert.ok((await rowOf(db, id!)).held_until! > "2020", "the pulse renews the lease");
  const q = queryDb(db);
  await q.run(q.k.updateTable("jobs").set({ held_by: "pod-b:1", hold_epoch: 2, held_until: "2001-01-01T00:00:00.000Z" }).where("id", "=", id!));
  pulse.handled(3);
  pulse.progress("late");
  await noteJobItem(db, id!, "app", 1, "late", quiet);
  const [lost] = await renewHolds(db, LEASE.holder, [{ id: id!, epoch: 1 }]);
  assert.equal(takenFrom(LEASE.holder, { id: id!, epoch: 1 }, lost!), true);
  assert.deepEqual(await pulse.end(), {}, "nor does its last write");
  const r = await rowOf(db, id!);
  assert.deepEqual([r.items, r.progress, r.held_until, await itemsOf(db, id!)], [null, null, "2001-01-01T00:00:00.000Z", []]);
  return null;
});

both("a cancel reaches a running job with the next pulse, which every waiting look shares", async (db) => {
  const [id] = await running(db);
  const { everyMs, staleMs } = pulseTimes;
  Object.assign(pulseTimes, { everyMs: 30, staleMs: 0 });
  const pulse = await open(db, id!);
  try {
    assert.equal(await pulse.cancelled(), false);
    const q = queryDb(db);
    await q.run(q.k.updateTable("jobs").set({ cancel_requested_at: "2026-01-01T00:00:00.000Z" }).where("id", "=", id!));
    // The first look may share a pulse sent before the cancel; the second comes from one sent after it.
    await pulse.cancelled();
    assert.deepEqual(new Set(await Promise.all(Array.from({ length: 50 }, () => pulse.cancelled()))), new Set([true]));
  } finally {
    Object.assign(pulseTimes, { everyMs, staleMs });
    await pulse.end();
  }
  return null;
});

both("what failed pulses carried is stored by the next one, under what the job noted since", async (db) => {
  const [id] = await running(db);
  const pulse = await open(db, id!);
  await renewLeases(db);
  pulse.handled(1);
  pulse.acted(1);
  await noteJobItem(db, id!, "app", 1, "first", quiet);
  const away = async (): Promise<never> => { throw new Error("the database is away"); };
  const down = db.dialect === "postgres" ? [mock.method(queryDb(db), "batch", away)] : [mock.method(db, "write", away)];
  try {
    await assert.rejects(renewLeases(db), /away/);
    pulse.handled(2);
    await noteJobItem(db, id!, "app", 2, "second", quiet);
    await assert.rejects(renewLeases(db), /away/);
  } finally {
    for (const m of down) m.mock.restore();
  }
  await renewLeases(db);
  const r = await rowOf(db, id!);
  assert.deepEqual([r.items, r.acted, await itemsOf(db, id!)], [2, 1, [1, 2]]);
  assert.deepEqual(await pulse.end(), {}, "nothing is left");
  return null;
});

both("a look that waits while pulses fail ends when its job leaves the pulse, though other jobs keep it going", async (db) => {
  const [stopped, other] = await running(db, 2);
  const pulses = [await open(db, stopped!), await open(db, other!)];
  await renewLeases(db);
  const times = { ...pulseTimes };
  Object.assign(pulseTimes, { staleMs: 0 });
  const away = async (): Promise<never> => { throw new Error("the database is away"); };
  const down = db.dialect === "postgres" ? mock.method(queryDb(db), "batch", away) : mock.method(db, "write", away);
  try {
    let ended = false;
    const look = pulses[0]!.cancelled().then(() => { ended = true; });
    pulses[1]!.progress("on");
    await assert.rejects(renewLeases(db), /away/);
    assert.equal(ended, false, "a failed pulse ends no look");
    pulses[0]!.drop();
    await look;
  } finally {
    down.mock.restore();
    Object.assign(pulseTimes, times);
  }
  await pulses[1]!.end();
  return null;
});

test("one job's data the database refuses, or its row another transaction holds, keeps no other job's lease and progress waiting", { skip: needsPg }, async () => {
  await withDb("postgres", async (db) => {
    const [bad, held, good] = await running(db, 3);
    const pulses = await Promise.all([bad!, held!, good!].map((id) => open(db, id)));
    await renewLeases(db);
    const q = queryDb(db);
    await q.run(q.k.updateTable("jobs").set({ held_until: "2000-01-01T00:00:00.000Z" }).where("id", "in", [bad!, held!, good!]));
    pulses[0]!.progress("bad");
    pulses[0]!.handled(2 ** 70);
    pulses[1]!.progress("held");
    pulses[2]!.progress("good");
    const errors = mock.method(console, "error", quiet);
    const holds = [bad!, held!, good!].map((id) => ({ id, epoch: 1 }));
    try {
      await db.write(async () => {
        await q.run(q.k.updateTable("jobs").set({ summary: "busy" }).where("id", "=", held!));
        assert.deepEqual(await renewHolds(db, LEASE.holder, holds), [], "a row that is locked is not lost");
      }, { rows: true });
    } finally {
      errors.mock.restore();
    }
    const at = async (id: number) => { const r = await rowOf(db, id); return [r.progress, r.held_until! > "2020"]; };
    assert.deepEqual(await at(bad!), [null, true]);
    assert.deepEqual(await at(good!), ["good", true]);
    assert.deepEqual(await at(held!), [null, false], "the locked row waits");
    pulses[0]!.progress("fine");
    pulses[0]!.handled(1);
    await renewHolds(db, LEASE.holder, holds);
    assert.deepEqual([await at(bad!), await at(held!)], [["fine", true], ["held", true]]);
    for (const p of pulses) await p.end();
  });
});

both("text cut inside an emoji, or with a NUL, is stored by the pulse", async (db) => {
  const [id] = await running(db);
  const pulse = await open(db, id!);
  await renewLeases(db);
  pulse.progress("cut \ud83d");
  await noteJobItem(db, id!, "app", 1, "a\0b \ud83d", quiet);
  await renewLeases(db);
  const r = await rowOf(db, id!);
  assert.deepEqual([r.progress, (await loadJobItems(db, [id!])).get(id!)!.map((i) => i.outcome)], ["cut \ufffd", ["a\ufffdb \ufffd"]]);
  await pulse.end();
  return null;
});

test("a pulse that gets no answer fails in time: its rows are stored once, and a waiting look at the cancel flag gets the next pulse's", { skip: needsPg }, async () => {
  await withDb("postgres", async (db) => {
    const [id] = await running(db);
    const times = { ...pulseTimes };
    Object.assign(pulseTimes, { everyMs: 30, staleMs: 0 });
    const pulse = await open(db, id!);
    const q = queryDb(db);
    try {
      await renewLeases(db);
      let look!: Promise<boolean>;
      // The job's own code, outside the transaction that holds the table: inside it, noteJobItem waits for the commit.
      const outside = AsyncLocalStorage.snapshot();
      await db.write(async () => {
        await q.run({ compile: () => sql`LOCK TABLE jobs IN ACCESS EXCLUSIVE MODE`.compile(q.k) });
        await q.run(q.k.updateTable("jobs").set({ cancel_requested_at: "2026-01-01T00:00:00.000Z" }).where("id", "=", id!));
        pulse.progress("half");
        await outside(() => noteJobItem(db, id!, "app", 1, "done", quiet));
        look = pulse.cancelled();
        void look.catch(quiet);
        // Short only while nothing can answer: a slow machine's answers get the usual time.
        pulseTimes.answerMs = 200;
        for (let i = 0; i < 2; i++) await assert.rejects(renewLeases(db), /no answer/);
        pulseTimes.answerMs = times.answerMs;
      }, { rows: true });
      assert.equal(await look, true);
      // The statements given up on run on their old connections once the table is free: while one holds the row, a pulse passes it over.
      for (let i = 0; i < 3_000 && !((await rowOf(db, id!)).progress === "half" && (await itemsOf(db, id!)).length); i++) await sleep(20);
      await pulse.end();
      assert.deepEqual([(await rowOf(db, id!)).progress, await itemsOf(db, id!)], ["half", [1]]);
    } finally {
      Object.assign(pulseTimes, times);
    }
  });
});

test("a run that cannot take the job queue's locks stores its result and leaves the end to its host", { skip: needsPg }, async () => {
  await withDb("postgres", async (db) => {
    const [id] = await running(db);
    const busy = mock.method(queryDb(db), "batch", async (): Promise<never> => { throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" }); });
    const errors = mock.method(console, "error", quiet);
    try {
      assert.equal(await recordResult(db, id!, { summary: "it's done" }, { end: LEASE }), false);
    } finally {
      busy.mock.restore();
      errors.mock.restore();
    }
    const r = await rowOf(db, id!);
    assert.deepEqual([r.state, r.summary], ["running", "it's done"]);
  });
});

both("a run ends its own job only under its lease, with no cancel, no stop error and nothing left behind; else its result alone is stored", async (db) => {
  const [clean, taken, cancelled, stopped, calling] = await running(db, 5);
  const q = queryDb(db);
  const change = (id: number, set: Record<string, unknown>) => q.run(q.k.updateTable("jobs").set(set as never).where("id", "=", id));
  await change(taken!, { hold_epoch: 2 });
  await change(cancelled!, { cancel_requested_at: "2026-01-01T00:00:00.000Z" });
  await change(stopped!, { error: "stopped: ran past 30 min" });
  await q.run(q.k.insertInto("remote_calls").values({ job_id: calling!, step: "review", stage: 1, prompt_id: "review.item", prompt_version: "v", tier: "top", effort: "high", asked_model: "opus", bundle: "{}", state: "queued", items: "[]", repo: "app", since: 1, seen_at: 1, queued_since: 1, max_attempts: 2, timeout_ms: 1_200_000 }));
  for (const id of [clean!, taken!, cancelled!, stopped!, calling!]) {
    await takeLeases(db, [`held:${id}`], { id, step: "review" });
    const ended = await recordResult(db, id, { summary: "it's done", patch: { progress: "half", items: 1, jobItems: [{ job_id: id, repo: "app", number: 1, outcome: "handled", at: "2026-01-01T00:00:00.000Z" }] } }, { end: LEASE });
    assert.equal(ended, id === clean, `job ${id}`);
    const r = await rowOf(db, id);
    assert.deepEqual([r.summary, r.items, await itemsOf(db, id)], ["it's done", 1, [1]]);
    assert.deepEqual([r.state, r.progress, r.held_by, r.ended_at !== null], id === clean ? ["done", null, null, true] : ["running", "half", LEASE.holder, false]);
    const leases = await q.all(q.k.selectFrom("work_leases").select("key").where("job_id", "=", id));
    assert.equal(leases.length, id === clean ? 0 : 1);
  }
  return null;
});

both("leaseSafeUntil is known from the claim or a renewal, and not for a lease the process does not keep or has lost", async (db) => {
  const [id] = await running(db);
  const lease = { id: id!, ...LEASE };
  assert.equal(leaseSafeUntil(db, lease), null);
  const at = performance.now();
  const off = keepLeases(db, { holder: LEASE.holder, holds: () => [{ id: id!, epoch: 1, at }], unrenewed: quiet, failed: quiet });
  try {
    const claimed = leaseSafeUntil(db, lease)!;
    await renewLeases(db);
    assert.ok(leaseSafeUntil(db, lease)! > claimed && claimed > at);
    assert.equal(leaseSafeUntil(db, { ...lease, epoch: 2 }), null);
    const q = queryDb(db);
    await q.run(q.k.updateTable("jobs").set({ hold_epoch: 2 }).where("id", "=", id!));
    await renewLeases(db);
    assert.equal(leaseSafeUntil(db, lease), null);
  } finally {
    off();
  }
  return null;
});

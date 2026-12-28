// The repos' merge lanes (src/data/merge/lanes.ts): who may claim a lane, and when it is due again after a pass.
import assert from "node:assert/strict";
import { test } from "node:test";
import { claimMergeLane, finishMergeLane, keepMergeLane, loadMergeLanes, wakeMergeLane, wakeMergeLanes, type LaneHolder } from "../src/data/merge/index.ts";
import { enqueue } from "../src/effects/outbox.ts";
import { setup } from "./helpers/queue-world.ts";

const at = (min: number): string => new Date(Date.parse("2026-01-02T00:00:00Z") + min * 60_000).toISOString();
const KINDS = ["request-merge", "leave-merge"];
/** Job `job` under claim `epoch` (its jobs.hold_epoch). */
const H = (job: number, epoch = 1): LaneHolder => ({ job, epoch });

/** Repo "app" with PR 1 in its merge queue, its lane due at minute 0, and merge jobs 1 and 2 running under claim 1. */
async function lanes() {
  const w = await setup(1);
  for (const id of [1, 2]) {
    await w.db.prepare("INSERT INTO jobs (id, step, params, requested_by, requested_at, state, hold_epoch) VALUES (?, 'merge', '{}', 'core', ?, 'running', 1)").run(id, at(0));
  }
  await wakeMergeLane(w.db, "app", at(0));
  const claim = (job: number, min: number, o: { epoch?: number; repo?: string } = {}) =>
    claimMergeLane(w.db, { holder: H(job, o.epoch), at: at(min), leaseUntil: at(min + 60), kinds: KINDS, faultStep: "fault", ...(o.repo ? { repo: o.repo } : {}) }).then((l) => l?.repo ?? null);
  const finish = (job: number, min: number, queued?: string[]) =>
    finishMergeLane(w.db, { repo: "app", holder: H(job), at: at(min), passMs: 1000, again: null, failed: false, pollAt: at(min + 1), ...(queued ? { queued } : {}) });
  const due = async () => (await loadMergeLanes(w.db)).find((l) => l.repo === "app")?.dueAt ?? null;
  const jobState = (id: number, state: string, epoch = 1) => w.db.prepare("UPDATE jobs SET state = ?, hold_epoch = ? WHERE id = ?").run(state, epoch, id);
  return { w, claim, finish, due, jobState };
}

test("a lane is held while its holder job runs, whatever the time, and is free once that job stops or its lease runs out", async () => {
  const { w, claim, jobState } = await lanes();
  assert.equal(await claim(1, 1), "app");
  await wakeMergeLane(w.db, "app", at(2));
  assert.equal(await claim(2, 30), null, "a running holder keeps its lane past the time a pass takes");
  assert.equal(await keepMergeLane(w.db, "app", H(1), at(90)), true, "the holder still holds it before its push");
  await jobState(1, "queued");
  assert.equal(await claim(2, 31), "app", "a holder sent back to the queue holds nothing");
  assert.equal(await keepMergeLane(w.db, "app", H(1), at(95)), false, "the old holder learns it lost the lane before it pushes");
  await wakeMergeLane(w.db, "app", at(32));
  await jobState(1, "running");
  assert.equal(await claim(1, 90), null, "job 2 holds the lane while it runs, within its lease");
  assert.equal(await claim(1, 92), "app", "past the lease even a holder whose job still reads running is taken to be gone");
});

test("a job that resumed, under its claim or a new one, takes back the lane it held, due or not, and no other job does", async () => {
  const { claim, jobState } = await lanes();
  assert.equal(await claim(1, 1), "app");
  assert.equal(await claim(2, 2), null, "another job does not take a held lane");
  assert.equal(await claim(1, 2, { repo: "app" }), "app", "the holder takes it back");
  await jobState(1, "running", 2);
  assert.equal(await claim(1, 3, { repo: "app", epoch: 2 }), "app", "and under its next claim");
});

test("after a pass the lane is due at a wake that came during it, at once for a PR queued after its read, else at the poll", async () => {
  const { w, claim, finish, due } = await lanes();
  await claim(1, 1);
  await wakeMergeLane(w.db, "app", at(2));
  assert.equal(await finish(1, 3), at(2), "a wake during the pass keeps the lane due");
  await claim(1, 3);
  assert.equal(await finish(1, 4, []), at(4), "a PR queued after the pass read its queue makes the lane due at once");
  await claim(1, 4);
  const marks = (await w.rows("SELECT number, merge_head, merge_queued_at FROM item_state WHERE repo = 'app'")).map((r) => `${r.number}@${r.merge_head}@${r.merge_queued_at}`);
  assert.equal(await finish(1, 5, marks), at(6), "a queue the pass read whole waits for the poll");
  assert.equal(await due(), at(6));
});

test("a merge wake of a repo no longer tracked is settled, so it does not keep asking for merge jobs", async () => {
  const { w } = await lanes();
  await enqueue(w.db, [{ item: { repo: "gone", number: 1 }, as: null, key: "leave-merge:gone#1:h:t", kind: "leave-merge", head: "h" }], at(0));
  await wakeMergeLanes(w.db, KINDS, at(1), at(1));
  const left = await w.rows("SELECT state FROM effects WHERE repo = 'gone'");
  assert.deepEqual(left.map((r) => r.state), ["done"]);
});

test("a job claimed again by another process holds nothing under its old claim: its lane is free and its old pass may not push", async () => {
  const { w, claim, jobState } = await lanes();
  assert.equal(await claim(1, 1), "app");
  await jobState(1, "running", 2);
  assert.equal(await keepMergeLane(w.db, "app", H(1, 1), at(5)), false, "the stalled process's pass learns it lost the lane before it pushes");
  await wakeMergeLane(w.db, "app", at(3));
  assert.equal(await claim(2, 4), "app", "the lane is free for any job once due");
});

test("a resumed job takes its own asleep lane before the due lanes of other repos, however many are due", async () => {
  const { w, claim } = await lanes();
  assert.equal(await claim(1, 1), "app");
  for (let i = 1; i <= 3; i++) {
    await w.db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES (?, 't', ?, 0)").run(`app${i}`, at(0));
    await wakeMergeLane(w.db, `app${i}`, at(0));
  }
  assert.equal(await claim(1, 2), "app");
});

test("a claim settles its repo's merge wakes: the pass reads what they tell, so they wake no second pass", async () => {
  const { w, claim, finish } = await lanes();
  await enqueue(w.db, [{ item: { repo: "app", number: 1 }, as: null, key: "request-merge:app#1:h:t", kind: "request-merge", head: "h" }], at(0));
  assert.equal(await claim(1, 1), "app");
  await wakeMergeLanes(w.db, KINDS, at(2), at(2));
  assert.equal(await finish(1, 3), at(4), "the poll, not the wake");
});

test("a repo whose queue changes during every pass is counted across jobs, and one pass without a change starts the count again", async () => {
  const { w, finish } = await lanes();
  const pass = async (job: number, min: number, queued?: string[]) => {
    const lane = await claimMergeLane(w.db, { holder: H(job), at: at(min), leaseUntil: at(min + 60), kinds: KINDS, faultStep: "fault" });
    await finishMergeLane(w.db, { repo: "app", holder: H(job), at: at(min), passMs: 1, again: null, failed: false, pollAt: at(min), queued: queued ?? [], repasses: lane!.repasses });
    return lane!.repasses;
  };
  assert.deepEqual([await pass(1, 1), await pass(2, 2), await pass(1, 3)], [0, 1, 2]);
  const seen = (await w.rows("SELECT number, merge_head, merge_queued_at FROM item_state WHERE repo = 'app'")).map((r) => `${r.number}@${r.merge_head}@${r.merge_queued_at}`);
  const lane = await claimMergeLane(w.db, { holder: H(2), at: at(4), leaseUntil: at(64), kinds: KINDS, faultStep: "fault" });
  assert.equal(lane?.repasses, 3);
  await finishMergeLane(w.db, { repo: "app", holder: H(2), at: at(4), passMs: 1, again: null, failed: false, pollAt: at(5), queued: seen, repasses: 3 });
  assert.equal(await pass(1, 5), 0);
  await finish(1, 6);
});

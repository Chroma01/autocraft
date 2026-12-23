// What a merge pass tells the items is lost by no end of the pass (src/item/merge-tell.ts): a stop, a lost lane, a killed process, or
// an item whose step fails.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { StoppedError } from "../src/agents/call.ts";
import { MergeLaneLost } from "../src/data/merge/index.ts";
import { claimDueInbox, mergeEventsKept } from "../src/data/item/index.ts";
import { drainInbox } from "../src/item/events.ts";
import { installFactsDeps } from "../src/item/facts.ts";
import { mergeTeller } from "../src/item/merge-tell.ts";
import type { MergeEvent } from "../src/merge/train/events.ts";
import { mergeStep } from "../src/runner/core-steps.ts";
import { setup, trainMerge } from "./helpers/queue-world.ts";
import { T1, type World } from "./world-db.ts";

const AT = new Date(T1).toISOString();
const later = (minutes: number): string => new Date(Date.parse(AT) + minutes * 60_000).toISOString();
const CAR = 7;
const noWrites = async () => ({ ok: true as const, result: null });

afterEach(() => installFactsDeps({}));

const started = (n: number): MergeEvent => ({ kind: "merge-started", item: { repo: "app", number: n }, head: `${n}`.padEnd(40, "a"), call: { by: "batch", batch: CAR } });
/** The PRs whose history holds their landing's start. */
const told = async (w: World): Promise<number[]> =>
  (await w.rows("SELECT number FROM item_events WHERE repo = 'app' AND event_key LIKE 'merge:started:%' ORDER BY number")).map((r) => Number(r.number));
const waiting = async (w: World): Promise<number> => (await w.rows("SELECT id FROM item_event_inbox")).length;

/** A merge job whose pass tells PRs 1..3 that their landing started, stores the first two, and ends with `end`. */
async function endsWith(end: Error): Promise<World> {
  const w = await setup(3);
  const merge = { run: async (_db: unknown, _repo: string, _job: unknown, apply: (e: MergeEvent) => Promise<void>, o: { kept: () => Promise<void> }) => {
    for (const n of [1, 2]) await apply(started(n));
    await o.kept();
    await apply(started(3));
    throw end;
  } } as never;
  await mergeStep(w.db, AT, { querier: null, merge, send: noWrites }).catch((e) => assert.equal(e, end));
  return w;
}

test("a pass that stops writes what it told", async () => {
  const w = await endsWith(new StoppedError("the pipeline was switched off"));
  assert.deepEqual(await told(w), [1, 2, 3]);
  assert.equal(await waiting(w), 0);
});

test("a pass that lost its lane writes nothing: what it stored is written by the repo's next pass, before that reads its queue", async () => {
  const w = await endsWith(new MergeLaneLost("app", { job: 1, epoch: null }, "car"));
  assert.deepEqual(await told(w), [], "another job's pass may have told them something newer");
  const merge = trainMerge();
  await w.db.prepare("UPDATE merge_lanes SET due_at = ?").run(AT);
  await mergeStep(w.db, AT, { querier: null, merge, send: noWrites });
  assert.deepEqual([...merge.told.keys()].length > 0, true, "the pass ran");
  assert.deepEqual(await told(w), [1, 2], "the third told of no write of the train's: the next pass decides it again");
  assert.equal(await waiting(w), 0);
});

test("with no further pass of the repo, the events a killed pass had stored are the item job's once its lane's lease is over", async () => {
  const w = await setup(2);
  const teller = mergeTeller(w.db, { now: () => AT, log: assert.fail });
  for (const n of [1, 2]) await teller.tell(started(n));
  await teller.kept();
  await drainInbox(w.db, later(30));
  assert.deepEqual(await told(w), [], "its pass may still run");
  await drainInbox(w.db, later(61));
  assert.deepEqual(await told(w), [1, 2]);
  assert.equal(await waiting(w), 0);
});

test("an item that cannot be written keeps its event for a retry and drops no other's", async () => {
  for (const write of ["applied", "finish"] as const) {
    const w = await setup(3);
    // PR 2 holds the one line of this kind the index lets it have: its step's own fails the write.
    await w.db.prepare("INSERT INTO item_events (repo, number, at, kind, state_after, line) VALUES ('app', 2, ?, 'merge-event', 'waiting', 'joined a car')").run(AT);
    await w.db.prepare("CREATE UNIQUE INDEX one_line_of_2 ON item_events (number) WHERE number = 2 AND kind = 'merge-event'").run();
    const teller = mergeTeller(w.db, { now: () => AT, log: () => {} });
    for (const n of [1, 2, 3]) await teller.tell(started(n));
    await teller[write]();
    // At the end of a pass, those the round could not take are the next item job's.
    await drainInbox(w.db, later(1));
    assert.deepEqual(await told(w), [1, 3], write);
    assert.equal(await waiting(w), 1, "PR 2's event waits for its retry");
    await w.db.prepare("DROP INDEX one_line_of_2").run();
    await drainInbox(w.db, "2099-01-01T00:00:00.000Z");
    assert.deepEqual(await told(w), [1, 2, 3], write);
    assert.equal(await waiting(w), 0);
  }
});

/** The handle as one whose writes fail after the first `n`, until `back`. */
function failsAfter(db: World["db"], n: number): { db: World["db"]; back: () => void } {
  let left = n;
  return {
    back: () => { left = Infinity; },
    db: new Proxy(db, {
      get: (t, k) => {
        const v = Reflect.get(t, k) as unknown;
        if (k === "write") return async (...a: unknown[]) => { if (left-- <= 0) throw new Error("the database is gone"); return await (v as (...a: unknown[]) => Promise<unknown>).apply(t, a); };
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    }),
  };
}

test("a landing's events are stored before they are written: a write that fails loses none, whether its pass goes on or is killed", async () => {
  for (const killed of [false, true]) {
    const w = await setup(2);
    const on = failsAfter(w.db, 1);
    const teller = mergeTeller(on.db, { now: () => AT, log: () => {} });
    for (const n of [1, 2]) await teller.tell(started(n));
    await teller.kept({ write: true });
    assert.deepEqual(await told(w), []);
    assert.equal(await waiting(w), 2);
    if (killed) assert.equal(await mergeTeller(w.db, { now: () => AT, log: assert.fail }).takeOver(await mergeEventsKept(w.db, "app")), true);
    else { on.back(); await teller.finish(); }
    assert.deepEqual(await told(w), [1, 2]);
    assert.equal(await waiting(w), 0);
  }
});

const refused = (reason: string): MergeEvent => ({ kind: "refused", item: { repo: "app", number: 1 }, head: "1".padEnd(40, "a"), reason, canClear: false });
const refusal = async (w: World): Promise<string | undefined> => JSON.parse(String((await w.rows("SELECT merge_refused FROM item_state WHERE number = 1"))[0]!.merge_refused))?.reason;

test("the next pass applies what a killed one stored, but not the rows an item job is applying, whose older refusal does not replace a newer one", async () => {
  const w = await setup(1);
  const old = mergeTeller(w.db, { now: () => AT, log: assert.fail });
  await old.tell(refused("old"));
  await old.kept();
  // A lane whose lease ran out: the rows are nearly due, and no item job has them.
  const next = mergeTeller(w.db, { now: () => later(58), log: assert.fail });
  assert.equal(await next.takeOver(await mergeEventsKept(w.db, "app")), true);
  assert.equal(await refusal(w), "old");
  assert.equal(await waiting(w), 0);

  await old.tell(refused("old again"));
  await old.kept();
  const read = await mergeEventsKept(w.db, "app");
  const claimed = await claimDueInbox(w.db, later(61), later(66), 10);
  assert.equal(claimed.length, 1);
  const pass = mergeTeller(w.db, { now: () => later(62), log: assert.fail });
  assert.equal(await pass.takeOver(read), false, "claimed after the pass read it");
  assert.equal(await pass.takeOver(await mergeEventsKept(w.db, "app")), false, "claimed before the pass read it");
  await pass.tell(refused("new"));
  await pass.finish();
  await drainInbox(w.db, later(67));
  assert.equal(await refusal(w), "new");
  assert.equal(await waiting(w), 0);
});

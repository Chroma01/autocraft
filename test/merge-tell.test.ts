// What a merge pass tells the items is lost by no end of the pass (src/item/merge-tell.ts): a stop, a lost lane, a killed process, or
// an item whose step fails.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { StoppedError } from "../src/agents/call.ts";
import { MergeLaneLost } from "../src/data/merge/index.ts";
import { drainInbox } from "../src/item/events.ts";
import { installFactsDeps } from "../src/item/facts.ts";
import { mergeTeller } from "../src/item/merge-tell.ts";
import type { MergeEvent } from "../src/merge/train/events.ts";
import { mergeStep } from "../src/runner/core-steps.ts";
import { setup } from "./helpers/queue-world.ts";
import { T1, type World } from "./world-db.ts";

const AT = new Date(T1).toISOString();
const later = (minutes: number): string => new Date(Date.parse(AT) + minutes * 60_000).toISOString();
const CAR = 7;

afterEach(() => installFactsDeps({}));

const started = (n: number): MergeEvent => ({ kind: "merge-started", item: { repo: "app", number: n }, head: `${n}`.padEnd(40, "a"), call: { by: "batch", batch: CAR } });
/** The PRs whose history holds their landing's start. */
const told = async (w: World): Promise<number[]> =>
  (await w.rows("SELECT number FROM item_events WHERE repo = 'app' AND event_key LIKE 'merge:started:%' ORDER BY number")).map((r) => Number(r.number));
const waiting = async (w: World): Promise<number> => (await w.rows("SELECT id FROM item_event_inbox")).length;

test("a pass that stops or loses its lane still writes the events it told", async () => {
  for (const end of [new StoppedError("the pipeline was switched off"), new MergeLaneLost("app", { job: 1, epoch: null }, "car")]) {
    const w = await setup(3);
    const merge = { run: async (_db: unknown, _repo: string, _job: unknown, apply: (e: MergeEvent) => Promise<void>) => {
      for (const n of [1, 2, 3]) await apply(started(n));
      throw end;
    } } as never;
    await mergeStep(w.db, AT, { querier: null, merge, send: async () => ({ ok: true, result: null }) }).catch((e) => assert.equal(e, end));
    assert.deepEqual(await told(w), [1, 2, 3], end.constructor.name);
    assert.equal(await waiting(w), 0);
  }
});

test("the events a killed pass had kept are the item job's, once the pass would have ended", async () => {
  const w = await setup(2);
  const teller = mergeTeller(w.db, { now: () => AT, log: assert.fail });
  for (const n of [1, 2]) await teller.tell(started(n));
  await teller.kept();
  assert.deepEqual(await told(w), [], "held until the end of the pass");
  await drainInbox(w.db, later(10));
  assert.deepEqual(await told(w), [], "a pass that still runs applies them itself");
  await drainInbox(w.db, later(20));
  assert.deepEqual(await told(w), [1, 2]);
  assert.equal(await waiting(w), 0);
});

test("an item that cannot be written keeps its event for the item job and drops no other's", async () => {
  for (const write of ["applied", "finish"] as const) {
    const w = await setup(3);
    await w.db.prepare("UPDATE item_state SET wait_detail = '{' WHERE number = 2").run();
    const teller = mergeTeller(w.db, { now: () => AT, log: () => {} });
    for (const n of [1, 2, 3]) await teller.tell(started(n));
    await teller[write]();
    // The unreadable row fails the load of the whole round: the others are written at once or by the next item job.
    await drainInbox(w.db, later(1));
    assert.deepEqual(await told(w), [1, 3], write);
    assert.equal(await waiting(w), 1, "the failed one waits for its retry");
    await w.db.prepare("UPDATE item_state SET wait_detail = NULL WHERE number = 2").run();
    await drainInbox(w.db, later(24 * 60));
    assert.deepEqual(await told(w), [1, 2, 3], write);
  }
});

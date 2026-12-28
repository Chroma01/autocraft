// What a failing item costs the items beside it: those of its joint write (src/item/joint.ts), the re-checks applied with its own
// (src/item/reduce.ts recheckAll), and what a process that ends after an item's write leaves in the inbox (src/item/events.ts).
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { itemId, type Event, type ItemEvent, type ItemKey } from "../src/item/contract.ts";
import { insertEventLine, insertEventLines, lockItemRowsApplied } from "../src/data/item/index.ts";
import { addInbox } from "../src/data/item/inbox.ts";
import { installFactsDeps } from "../src/item/facts.ts";
import { jointSteps, useSharedLockWait } from "../src/item/joint.ts";
import { depsOf, recheckAll, reduceEvents, type RecheckPart, type ReduceDeps } from "../src/item/reduce.ts";
import { forgetDomainSetting, itemDomain } from "../src/db/domains.ts";
import { defaultWriteMode } from "../src/db/write-mode.ts";
import { needsPg } from "./test-db.ts";
import { item, range, setup } from "./helpers/core-cost.ts";
import { T0, T1 } from "./world-db.ts";

afterEach(() => { installFactsDeps({}); useSharedLockWait(null); });

/** Serializable writes (AUTOCRAFT_PG_WRITE_MODE) take no writer or domain lock. */
const needsLocks = needsPg || (defaultWriteMode() === "serializable" && "about the writer and domain locks");
const note = (n: number): ItemEvent => ({ item: item(n), at: T0, key: `note:${n}`, kind: "note", by: { login: "mira", at: T0, via: "dashboard" }, text: `n${n}`, to: [] });
/** The history lines of the items `bad` fail with `error`. */
const failing = (bad: readonly number[], error: () => Error): Partial<ReduceDeps> => {
  const check = (k: ItemKey): void => { if (bad.includes(k.number)) throw error(); };
  return {
    insertEventLine: async (db, line, key) => { check(line.item); return await insertEventLine(db, line, key); },
    insertEventLines: async (db, lines) => { for (const l of lines) check(l.line.item); return await insertEventLines(db, lines); },
  };
};

test("items a statement of another item fails are applied or left to the next run, never failed", async () => {
  const w = await setup(24, "one");
  const bad = [3, 9, 14, 21];
  const deps = depsOf(failing(bad, () => Object.assign(new Error("violates a check constraint"), { code: "23514" })));
  let todo = range(1, 24);
  const failed: number[] = [];
  let runs = 0;
  for (; todo.length && runs < 10; runs++) {
    const done = await jointSteps(w.db, todo.map((n) => ({ u: { item: item(n), events: [note(n)], at: T0, kind: "note" as const } })), deps, { late: () => undefined });
    assert.ok(done.size > 0, "each run gets some items out of the way");
    failed.push(...todo.filter((n) => done.get(itemId(item(n)))?.ok === false));
    todo = todo.filter((n) => !done.has(itemId(item(n))));
  }
  assert.ok(runs > 1, "the first run left items after its failed writes");
  assert.deepEqual(failed.sort((a, b) => a - b), bad);
  assert.deepEqual((await w.rows("SELECT number FROM item_events WHERE kind = 'note' ORDER BY number")).map((r) => Number(r.number)), range(1, 24).filter((n) => !bad.includes(n)), "each other item once");
  w.close();
});

test("a re-check whose items fail one after another fails alone; the re-check beside it is applied", async () => {
  const w = await setup(5, "one");
  const waits = (n: number, ref: string) => w.db.prepare(`UPDATE item_state SET state = 'waiting', wait_kind = 'paused', wait_ref = ?, wait_since = ?, wait_detail = '{"by":"switch"}' WHERE number = ?`).run(ref, T0, n);
  for (const n of [1, 2, 3, 4]) await waits(n, "switch:app");
  await waits(5, "switch:lib");
  const of = (repo: string): RecheckPart => ({ event: { kind: "switch-changed", repo, at: T1, keys: [{ kind: "paused", ref: `switch:${repo}` }] } as RecheckPart["event"], after: null });
  const app = of("app"), lib = of("lib");
  const r = await recheckAll(w.db, [app, lib], { inParts: true }, failing([1, 2, 3], () => new Error("a rule of the repo throws")));
  assert.deepEqual([...r.failed.keys()], [app]);
  assert.equal(app.after, "app#2", "its retry goes on from the item that ended it");
  assert.equal(r.done, true);
  assert.ok(r.reduced.some((x) => itemId(x.item) === "app#5"));
  w.close();
});

test("the inbox row of an item event goes in the write that applies it, and a failed item keeps its row", async () => {
  const w = await setup(3, "one");
  const events = [1, 2, 3].map(note);
  const ids = await addInbox(w.db, events as Event[], T0, T0);
  await reduceEvents(w.db, events, failing([2], () => new Error("a rule throws")), { rowOf: (e) => ids[events.indexOf(e)] ?? null });
  assert.deepEqual((await w.rows("SELECT id FROM item_event_inbox")).map((r) => Number(r.id)), [ids[1]]);
  w.close();
});

const noted = async (w: Awaited<ReturnType<typeof setup>>): Promise<number[]> => (await w.rows("SELECT number FROM item_events WHERE kind = 'note' ORDER BY number")).map((r) => Number(r.number));
const units = (nums: readonly number[]) => nums.map((n) => ({ u: { item: item(n), events: [note(n)], at: T0, kind: "note" as const } }));
/** `n` PRs, with writes of one item beside writes of others. */
async function withDomains(n: number): ReturnType<typeof setup> {
  const w = await setup(n, "one");
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('writer_lock_domains', 'item')").run();
  forgetDomainSetting();
  return w;
}

test("an item another write holds keeps only itself waiting", { skip: needsLocks }, async () => {
  const w = await withDomains(4);
  useSharedLockWait(200);
  let held!: () => void, release!: () => void;
  const holds = new Promise<void>((r) => { held = r; }), free = new Promise<void>((r) => { release = r; });
  const other = w.db.write(async () => { await w.db.prepare("SELECT 1 AS one").get(); held(); await free; }, { locks: [itemDomain(item(4))] });
  await holds;
  try {
    const steps = jointSteps(w.db, units([1, 2, 3, 4]), depsOf(), { late: () => undefined });
    for (const end = Date.now() + 15_000; (await noted(w)).length < 3 && Date.now() < end;) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(await noted(w), [1, 2, 3], "the others are written while it is held");
    release();
    assert.ok([...(await steps).values()].every((r) => r.ok));
  } finally {
    release();
    await other;
  }
  assert.deepEqual(await noted(w), [1, 2, 3, 4]);
  w.close();
});

test("an item whose step needs the writer lock takes it in a write without the others", { skip: needsLocks }, async () => {
  const w = await withDomains(4);
  const writes: number[][] = [];
  const done = await jointSteps(w.db, units([1, 2, 3, 4]), depsOf({
    lockItemRowsApplied: async (db, items) => { writes.push(items.map((x) => x.item.number)); return await lockItemRowsApplied(db, items); },
    insertEventLine: async (db, line, key) => { if (line.item.number === 2) db.requireWriter("a test's state"); return await insertEventLine(db, line, key); },
    insertEventLines: async (db, lines) => { if (lines.some((l) => l.line.item.number === 2)) db.requireWriter("a test's state"); return await insertEventLines(db, lines); },
  }), { late: () => undefined });
  assert.ok(done.size === 4 && [...done.values()].every((r) => r.ok));
  assert.deepEqual(writes[1], [1, 3, 4], "the write goes again without it");
  assert.ok(writes.slice(2).every((x) => x.length === 1 && x[0] === 2), "and it goes alone");
  assert.deepEqual(await noted(w), [1, 2, 3, 4]);
  w.close();
});

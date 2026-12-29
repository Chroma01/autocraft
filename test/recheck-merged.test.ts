// Re-checks applied together (src/item/reduce.ts recheckAll, src/item/events.ts drainInbox): one that fails takes no other with it, a
// drain that stops leaves what it did not start due at once, and an item steps on its own reading of an upstream.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { itemId, type Event, type ItemKey } from "../src/item/contract.ts";
import { addInbox } from "../src/data/item/inbox.ts";
import { drainInbox } from "../src/item/events.ts";
import { installFactsDeps, preloadFactsMany } from "../src/item/facts.ts";
import { recheckAll, type RecheckPart } from "../src/item/reduce.ts";
import { T0, T1, world, type World } from "./world-db.ts";

afterEach(() => { installFactsDeps({}); });

/** PRs of `app` that wait on `kind` and `ref`, with the core on. */
async function waiting(prs: readonly { n: number; kind: string; ref: string; detail: unknown }[]): Promise<World> {
  const w = await (await world()).repo();
  installFactsDeps({ sensitive: async () => ({ reasons: [], mergeBase: "b".repeat(40) }), readHead: async () => ({ kind: "skip", why: "not read in this test" }) });
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  for (const p of prs) {
    await w.pr(p.n, { head: `${p.n}`.padEnd(40, "a"), author: `dev${p.n}` });
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, wait_kind, wait_ref, wait_since, wait_detail, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', ?, ?, ?, ?, ?)`).run(p.n, p.kind, p.ref, T0, JSON.stringify(p.detail), T0);
  }
  return w;
}
const item = (number: number): ItemKey => ({ repo: "app", number });
const switchOn: Event = { kind: "switch-changed", repo: "app", at: T0, keys: [{ kind: "paused", ref: "switch:app" }] };
const byPause = (n: number) => ({ n, kind: "paused", ref: "switch:app", detail: { by: "switch" } });

test("a default branch whose new state cannot be applied fails its own events; the other re-checks are applied", async () => {
  const w = await waiting([byPause(1), { n: 2, kind: "github", ref: "app#2", detail: { what: "mirror" } }]);
  const main = (repo: string, min: number): RecheckPart => ({
    event: { kind: "main-ci", repo, at: new Date(Date.parse(T0) + min * 60_000).toISOString(), head: "e".repeat(40), red: true, failing: [], keys: [{ kind: "ci", ref: `main:${repo}` }] }, after: null,
  });
  const app = main("app", 1), lib = main("lib", 1), libBefore = main("lib", 0), paused: RecheckPart = { event: switchOn, after: null };
  const r = await recheckAll(w.db, [app, libBefore, lib, paused], {}, {
    onMainCi: async (_db, repo) => { if (repo === "lib") throw new Error("lib is not read"); return item(2); },
  });
  assert.deepEqual(new Set(r.failed.keys()), new Set([lib, libBefore]));
  assert.deepEqual(r.reduced.map((x) => itemId(x.item)).sort(), ["app#1", "app#2"], "the red-main PR and the paused one were re-checked");
  w.close();
});

test("a drain that stops after its item events leaves the re-checks and runner changes due at once, and the next one applies them", async () => {
  const w = await waiting([byPause(1)]);
  await w.pr(2, { head: "2".padEnd(40, "a"), author: "dev2" });
  await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('app', 2, 'pr', 'idle', ?)").run(T0);
  await addInbox(w.db, [
    { item: item(2), at: T0, kind: "comment", author: "someone", commentId: "C-2" }, switchOn, { kind: "runner-changed", login: "mira", at: T0, keys: [{ kind: "runner", ref: "login:mira" }] },
  ], T0, T0);
  let asked = 0;
  assert.equal(await drainInbox(w.db, T1, undefined, { timeUp: async () => ++asked > 1 }), 1, "the item event");
  const left = await w.rows("SELECT event, next_at, tries FROM item_event_inbox ORDER BY id");
  assert.deepEqual(left.map((r) => [(JSON.parse(String(r.event)) as Event).kind, String(r.next_at) <= T1, Number(r.tries)]), [["switch-changed", true, 0], ["runner-changed", true, 0]]);
  assert.equal(await drainInbox(w.db, T1), 2);
  assert.deepEqual(await w.rows("SELECT id FROM item_event_inbox"), []);
  assert.deepEqual(await w.rows("SELECT number FROM item_state WHERE wait_kind = 'paused'"), []);
  w.close();
});

test("two items that read one upstream differently each step on their own reading", async () => {
  const w = await waiting([1, 2, 3].map((n) => ({ n, kind: "github", ref: "libs#7", detail: { what: "upstream" } })));
  const read = new Map([["app#1", "it is open"], ["app#2", null], ["app#3", "it is open"]]);
  const given = new Map<string, string | null | undefined>();
  await recheckAll(w.db, [{ event: { kind: "time-due", at: T1, keys: [] }, after: null }], {}, {
    waitsDue: async () => [1, 2, 3].map(item),
    readPins: async (_db, items) => new Map(items.map((k) => [itemId(k), new Map([["libs#7", read.get(itemId(k))!]])])),
    preloadFactsMany: async (db, items, now, o) => {
      for (const k of items) given.set(itemId(k), o?.pins?.get("libs#7"));
      return await preloadFactsMany(db, items, now, o);
    },
  });
  assert.deepEqual(given, read);
  w.close();
});

test("a drain takes a few steps of an item with a long queue, in order, and leaves the rest due at once", async () => {
  const w = await waiting([byPause(1)]);
  const note = (i: number): Event => ({ item: item(1), at: new Date(Date.parse(T0) + i * 1000).toISOString(), key: `note:${i}`, kind: "note", by: { login: "mira", at: T0, via: "dashboard" }, text: `n${i}`, to: [] });
  await addInbox(w.db, [1, 2, 3, 4, 5].map(note), T0, T0);
  const lines = async () => (await w.rows("SELECT event_key FROM item_events WHERE kind = 'note' ORDER BY id")).map((r) => r.event_key);
  assert.equal(await drainInbox(w.db, T1), 3);
  assert.deepEqual(await lines(), ["note:1", "note:2", "note:3"]);
  assert.equal(await drainInbox(w.db, T1), 2);
  assert.deepEqual(await lines(), [1, 2, 3, 4, 5].map((i) => `note:${i}`));
  w.close();
});

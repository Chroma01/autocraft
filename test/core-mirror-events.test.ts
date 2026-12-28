// What reaches the item core from the mirror and GitHub's limits: an event stored with its write is applied after the
// commit and survives a lost application; the sweep applies an end or reopening the mirror shows for a row in any state;
// a write GitHub's budget holds back counts no try; the pipeline's account follows whether AutoCraft works the item.
import assert from "node:assert/strict";
import { test } from "node:test";
import { testDatabase } from "./test-db.ts";
import type { Db } from "../src/db/index.ts";
import type { ItemKey, ItemRow } from "../src/item/contract.ts";
import { saveSettings, SETTINGS } from "../src/data/control/index.ts";
import { effectsOf, ensureItemRow, loadItemRow, writeItemRow } from "../src/data/item/index.ts";
import { addInbox } from "../src/data/item/inbox.ts";
import { reloadRepoOwners } from "../src/repos.ts";
import { TEST_OWNER } from "./helpers/repos.ts";
import { drainInbox, emit } from "../src/item/events.ts";
import { CURSOR_EVERY, sweep, type SweepCursor, type SweepDeps } from "../src/item/sweep.ts";
import { SWEPT_STATES } from "../src/item/contract.ts";
import { itemsInStates } from "../src/data/item/index.ts";
import { enqueue, runOutbox } from "../src/effects/outbox.ts";
import { WritePacedError } from "../src/github/write.ts";
import { assignmentEffect } from "../src/effects/assignment.ts";
import { onPermissionsChanged } from "../src/item/permissions.ts";
import { insertQuestion, loadQuestion } from "../src/data/item/index.ts";
import { addGateRecord, endRun, insertRun, insertTask, moveTask } from "../src/data/task/index.ts";
import { WORKFLOWS_REASON } from "../src/github/push-error.ts";

const START = "2026-12-01T08:00:00.000Z";
const at = (min: number) => new Date(Date.parse(START) + min * 60_000).toISOString();

/** The core on, one tracked repo, and PRs 1..n in the mirror, each with a core row patched by `rows`. */
async function world(t: Awaited<ReturnType<typeof testDatabase>>, rows: Record<number, { github: "OPEN" | "CLOSED" | "MERGED"; row: Partial<ItemRow> }>): Promise<Db> {
  const db = await t.open({ app: true });
  const { queryDb } = await import("../src/db/query-db.ts");
  const q = queryDb(db);
  await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: "1" }], "test");
  await q.run(q.k.insertInto("main.tracked_repos").values({ name: "app", added_by: "op", added_at: START, pipeline: 1 }));
  await q.run(q.k.insertInto("main.repos").values({ name: "app", owner: TEST_OWNER, default_branch: "main" }).onConflict((oc) => oc.column("name").doUpdateSet({ owner: TEST_OWNER, default_branch: "main" })));
  await reloadRepoOwners(db);
  for (const [n, r] of Object.entries(rows)) {
    const number = Number(n);
    await q.run(q.k.insertInto("main.items").values({ repo: "app", number, kind: "pr", state: r.github, title: `PR ${n}`, author: "someone", additions: 5, deletions: 0, head_oid: "a".repeat(40), head_ref: `b${n}`, head_repo: "someone/app", base_ref: "main", created_at: START, updated_at: START, ...(r.github === "MERGED" ? { merged_by: "maint" } : {}) }));
    const row = await ensureItemRow(db, { repo: "app", number }, "pr", START);
    if (Object.keys(r.row).length) assert.ok(await writeItemRow(db, { ...row, ...r.row }, row.version));
  }
  return db;
}

const key = (number: number): ItemKey => ({ repo: "app", number });
const by = { login: "maint", at: START, via: "github" as const };

test("an event stored with its write is applied after the commit, and one whose application was lost is applied by the item step", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await world(t, { 1: { github: "CLOSED", row: {} }, 2: { github: "CLOSED", row: {} } });
    const { queryDb } = await import("../src/db/query-db.ts");
    const q = queryDb(db);
    const stored = async () => (await q.all(q.k.selectFrom("main.item_event_inbox").select("id"))).length;

    let inside = -1;
    await db.write(async () => {
      await emit(db, { item: key(1), at: at(1), kind: "closed", by: null });
      inside = await stored();
    });
    assert.equal(inside, 1, "the event is stored in the emitter's transaction");
    assert.equal((await loadItemRow(db, key(1)))?.state, "closed", "applied once the write committed");
    assert.equal(await stored(), 0, "an applied event leaves no row");

    // A commit whose process ended before it applied its event: the item step applies it once the lease ran out.
    await db.write(() => addInbox(db, [{ item: key(2), at: at(2), kind: "closed", by: null }], at(2), at(7)));
    assert.equal(await drainInbox(db, at(3)), 0, "left to its own commit while the lease runs");
    assert.equal((await loadItemRow(db, key(2)))?.state, "idle");
    assert.equal(await drainInbox(db, at(8)), 1);
    assert.equal((await loadItemRow(db, key(2)))?.state, "closed");
    assert.equal(await stored(), 0);
  } finally {
    await t.close();
  }
});

test("the sweep applies the end or reopening the mirror shows, whatever the row's state", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await world(t, {
      1: { github: "CLOSED", row: {} },
      2: { github: "MERGED", row: { state: "parked", parked: { kind: "hold", by: "maint", at: START } } },
      3: { github: "OPEN", row: { state: "closed" } },
      4: { github: "OPEN", row: {} },
    });
    const r = await sweep(db, at(10));
    assert.equal((await loadItemRow(db, key(1)))?.state, "closed", "an idle row whose item closed");
    assert.equal((await loadItemRow(db, key(2)))?.state, "merged", "a parked row whose item merged");
    assert.equal((await loadItemRow(db, key(3)))?.state, "idle", "a closed row whose item is open again");
    assert.equal((await loadItemRow(db, key(4)))?.state, "idle", "a row the mirror agrees with is left");
    assert.deepEqual(r.corrected.map((c) => c.item.number).sort(), [1, 2, 3], "each counts as a missed event");
  } finally {
    await t.close();
  }
});

test("the sweep finds the broken invariants of resting rows from their live work, and gives an open item with no row one", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const head = "a".repeat(40);
    const db = await world(t, {
      1: { github: "OPEN", row: {} },
      2: { github: "OPEN", row: { state: "parked", parked: { kind: "backlog", by: "maint", at: START } } },
      3: { github: "OPEN", row: {} },
    });
    await insertTask(db, { item: key(1), kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [1] }, requestedBy: null, headAtStart: head }, at(1));
    await db.write(() => insertQuestion(db, { item: key(2), kind: "cannot", text: "AutoCraft cannot push", recommendation: [], options: [], cause: { kind: "cannot", head, rule: "cannot-push", detail: "no", taskId: 0 }, taskId: null, askedAt: at(1), inbox: ["maint"] }));
    const { queryDb } = await import("../src/db/query-db.ts");
    const q = queryDb(db);
    await q.run(q.k.insertInto("main.items").values({ repo: "app", number: 5, kind: "issue", state: "OPEN", title: "Issue 5", author: "someone", created_at: START, updated_at: START }));

    const r = await sweep(db, at(10));
    const found = r.violations.map((v) => `${v.item.number} ${v.invariant}`).sort();
    assert.deepEqual(found, ["1 I5", "2 I4", "5 I1"], "an idle row's live task, a parked row's open question, a missing row; the plain idle row is fine");
    assert.equal((await loadItemRow(db, key(5)))?.state, "idle", "the missing row is created idle");
    assert.deepEqual((await sweep(db, at(20))).violations.filter((v) => v.invariant === "I1"), [], "once created, it is not reported again");
  } finally {
    await t.close();
  }
});

test("a write GitHub's budget holds back stays pending with no try counted, and goes out once the budget frees", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await world(t, { 1: { github: "OPEN", row: { state: "working", goal: "review", started: by } } });
    await enqueue(db, [{ item: key(1), as: null, key: "comment:app#1:x", kind: "comment", body: "hello" }], at(0));
    const paced = await runOutbox(db, at(1), { send: async () => { throw new WritePacedError("app on org", 120_000); } });
    assert.equal(paced.paced, 1);
    const [held] = await effectsOf(db, key(1));
    assert.equal(held?.state, "pending");
    assert.equal(held?.tries, 0, "a held write is no failed try");
    assert.ok(held && held.nextAt > at(2), "sent again once the budget frees");

    // Held over and over: still no try, never failed for good.
    for (let i = 0; i < 6; i++) await runOutbox(db, at(5 + i * 5), { send: async () => { throw new WritePacedError("app on org", 120_000); } });
    assert.deepEqual((await effectsOf(db, key(1))).map((e) => [e.state, e.tries]), [["pending", 0]]);

    const sent = await runOutbox(db, at(60), { send: async () => ({ ok: true, result: { commentId: "1" } }) });
    assert.equal(sent.sent, 1);
    assert.equal((await effectsOf(db, key(1)))[0]?.state, "done");
  } finally {
    await t.close();
  }
});

test("the pipeline's account is assigned when AutoCraft takes up work and unassigned when the item stops for a person", () => {
  const item = key(1);
  const working = { state: "working" as const, wait: null, goal: "merge" as const };
  const ci = { state: "waiting" as const, wait: { kind: "ci" as const, ref: "head:h" as const, since: START, detail: { head: "h", running: 1, total: 2 } }, goal: "merge" as const };
  const author = { state: "waiting" as const, wait: { kind: "author" as const, ref: "login:someone" as const, since: START, detail: { what: "push" as const } }, goal: "merge" as const };
  const asking = { state: "asking" as const, wait: null, goal: "merge" as const };
  const parked = { state: "parked" as const, wait: null, goal: "merge" as const };
  const idle = { state: "idle" as const, wait: null, goal: null };
  const kind = (before: Parameters<typeof assignmentEffect>[1], after: Parameters<typeof assignmentEffect>[2]) => {
    const e = assignmentEffect(item, before, after, at(1));
    return e?.kind === "assignment" ? (e.assign ? "assign" : "unassign") : null;
  };
  assert.equal(kind(idle, working), "assign");
  assert.equal(kind(asking, ci), "assign", "an answer that sends it on");
  assert.equal(kind(working, ci), null, "still worked");
  for (const stop of [asking, parked, author]) assert.equal(kind(working, stop), "unassign", `stopped: ${stop.state}`);
  assert.equal(kind(idle, asking), null, "never worked: nothing of ours to take back");
});

test("a permissions change on the owner's repos withdraws a cannot-push question GitHub's permissions refusal asked, and resets the tries; nothing while the core is off", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const head = "a".repeat(40);
    const db = await world(t, { 1: { github: "OPEN", row: { state: "asking", goal: "merge", started: by, approved: by, acceptedHead: head } } });
    const task = await insertTask(db, { item: key(1), kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [1] }, requestedBy: null, headAtStart: head }, at(1));
    await moveTask(db, task.id, ["queued"], { state: "running", at: at(1) });
    const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: at(1) });
    await addGateRecord(db, run.id, { at: at(2), turn: 1, result: { pass: false, step: "push", problems: [{ step: "push", code: "push-denied", detail: WORKFLOWS_REASON }] } });
    const cannot = { rule: "cannot-push" as const, detail: WORKFLOWS_REASON };
    await endRun(db, run.id, { end: "outcome", outcome: "failed", why: "Nothing was pushed", cannot }, { at: at(2) });
    await moveTask(db, task.id, ["running"], { state: "done", at: at(2), outcome: "failed", tries: 1 });
    const q = await db.write(() => insertQuestion(db, { item: key(1), kind: "cannot", text: "AutoCraft cannot push", recommendation: [], options: [], cause: { kind: "cannot", head, ...cannot, taskId: task.id }, taskId: task.id, askedAt: at(2), inbox: ["maint"] }));

    await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: "0" }], "test");
    assert.equal(await onPermissionsChanged(db, TEST_OWNER, ["app"], at(5)), 0, "the core off: nothing is sent");
    assert.equal((await loadQuestion(db, q.id))?.state, "open");

    await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: "1" }], "test");
    assert.equal(await onPermissionsChanged(db, TEST_OWNER, ["app"], at(10)), 1);
    assert.equal((await loadQuestion(db, q.id))?.state, "withdrawn", "the refusal's cause is gone");
    const row = await loadItemRow(db, key(1));
    assert.notEqual(row?.state, "asking");
    assert.ok(row?.triesSince && row.triesSince > at(2), "the tries start again after the question");
  } finally {
    await t.close();
  }
});

test("a PR text the mirror sees saying it depends on another tracked repo's PR links them, and the other PR, which nobody started, asks the dependant's people", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await world(t, { 1: { github: "OPEN", row: { state: "working", goal: "merge", started: by, approved: by, acceptedHead: "a".repeat(40) } } });
    const { queryDb } = await import("../src/db/query-db.ts");
    const q = queryDb(db);
    await q.run(q.k.insertInto("main.tracked_repos").values({ name: "lib", added_by: "op", added_at: START, pipeline: 1 }));
    await q.run(q.k.insertInto("main.repos").values({ name: "lib", owner: TEST_OWNER, default_branch: "main", visibility: "public" }).onConflict((oc) => oc.column("name").doUpdateSet({ owner: TEST_OWNER })));
    await reloadRepoOwners(db);
    await q.run(q.k.insertInto("main.items").values({ repo: "lib", number: 7, kind: "pr", state: "OPEN", title: "PR 7", author: "someone", head_oid: "c".repeat(40), head_ref: "b7", head_repo: `${TEST_OWNER}/lib`, base_ref: "main", created_at: START, updated_at: START }));
    await ensureItemRow(db, { repo: "lib", number: 7 }, "pr", START);
    // The dependant's starter has write access to the upstream repo, so the question reaches their inbox.
    await q.run(q.k.insertInto("main.access").values({ login: "maint", role: "maintainer" }).onConflict((oc) => oc.column("login").doNothing()));
    await q.run(q.k.insertInto("main.repo_permissions").values({ login: "maint", repo: "lib", permission: "write", checked_at: START }));

    const { emitMirrorChanges, mirrorBefore } = await import("../src/mirror-events.ts");
    await db.write(async () => {
      const before = await mirrorBefore(db, [key(1)]);
      await q.run(q.k.updateTable("main.items").set({ body: "Depends on lib#7.", updated_at: at(1) }).where("repo", "=", "app").where("number", "=", 1));
      await emitMirrorChanges(db, [key(1)], before);
    });
    const { loadLinks } = await import("../src/data/deps/index.ts");
    assert.deepEqual((await loadLinks(db, [key(1)])).from.get("app#1")?.map((l) => `${l.on.repo}#${l.on.number}:${l.source}`), ["lib#7:body"]);
    const lib7 = await loadItemRow(db, { repo: "lib", number: 7 });
    assert.equal(lib7?.state, "asking", "the links-changed event reached the PR it depends on");
    const asked = (await q.all(q.k.selectFrom("main.questions").select(["kind", "inbox"]).where("repo", "=", "lib").where("number", "=", 7)))[0];
    assert.equal(asked?.kind, "recommendation");
    assert.deepEqual(JSON.parse(asked!.inbox), ["maint"], "in the inbox of the dependant's starter, who may answer it");
  } finally {
    await t.close();
  }
});

test("a sweep a restart interrupted goes on after the last item it saved, and its report counts the earlier run", async () => {
  const items = Array.from({ length: 60 }, (_, i) => key(i + 1));
  const row = (item: ItemKey) => ({ item, state: "asking", wait: null }) as unknown as ItemRow;
  const rerun: number[] = [];
  let stopAt = 40;
  const deps: Partial<SweepDeps> = {
    liftMergeBreakers: async () => [], rowsOffMirror: async () => [], liveRuns: async () => [], restingRowsWithWork: async () => [],
    openItemsWithoutRow: async () => [], ensureItemRows: async () => [] as never, mergeCallLive: async () => false,
    itemsInStates: async (_db, _states, o) => items.filter((k) => !o?.after || k.number > o.after.number).slice(0, o?.limit ?? 200),
    loadItemRow: async (_db, item) => row(item),
    loadItemRows: async (_db, page) => new Map(page.map((k) => [`${k.repo}#${k.number}`, row(k)])),
    liveTasksMany: async () => new Map(), openQuestionsOf: async () => new Map(),
    recheckItem: async (_db, item) => {
      if (item.number === stopAt) throw new Error("runner stopped");
      rerun.push(item.number);
      const missed = item.number === 3;
      return { after: missed ? "idle" : "asking", next: missed ? { type: "done", state: "idle" } : { type: "ask" } } as never;
    },
  };
  const db = { together: <T>(f: () => Promise<T>) => f() } as unknown as Db;
  let saved: SweepCursor | null = null;
  await assert.rejects(sweep(db, at(10), deps, { save: async (c) => { saved = structuredClone(c); } }));
  assert.ok(saved, "the interrupted run saved how far it got");
  const from = saved as SweepCursor;
  stopAt = 0;
  rerun.length = 0;
  const r = await sweep(db, at(12), deps, { from, save: async () => {} });
  assert.ok(rerun.every((n) => n > from.after.number), "nothing before the cursor runs again");
  assert.deepEqual([...new Set([...Array.from({ length: from.after.number }, (_, i) => i + 1), ...rerun])].length, items.length, "every item is re-run");
  assert.equal(r.checked, items.length, "the report counts the earlier run's re-runs");
  assert.deepEqual(r.corrected.map((c) => c.item.number), [3], "and keeps its corrections");
});

/** Fake sweep seams over `n` asking rows with no question (each an I4 fault once checked); `rerun` collects the items re-run in order. */
function fakeSweep(n: number) {
  const items = Array.from({ length: n }, (_, i) => key(i + 1));
  const row = (item: ItemKey) => ({ item, state: "asking", wait: null, version: 1 }) as unknown as ItemRow;
  const rerun: number[] = [];
  const preloads: number[][] = [];
  const given: (number | null)[] = [];
  const deps: Partial<SweepDeps> = {
    liftMergeBreakers: async () => [], rowsOffMirror: async () => [], liveRuns: async () => [], restingRowsWithWork: async () => [],
    openItemsWithoutRow: async () => [], ensureItemRows: async () => [] as never, mergeCallLive: async () => false,
    itemsInStates: async (_db, _states, o) => items.filter((k) => !o?.after || k.number > o.after.number).slice(0, o?.limit ?? 200),
    loadItemRow: async (_db, item) => row(item),
    loadItemRows: async (_db, page) => new Map(page.map((k) => [`${k.repo}#${k.number}`, row(k)])),
    liveTasksMany: async () => new Map(), openQuestionsOf: async () => new Map(),
    preloadFacts: async (_db, batch) => {
      preloads.push(batch.map((k) => k.number));
      return new Map(batch.map((k) => [`${k.repo}#${k.number}`, { item: k, row: row(k) } as never]));
    },
    recheckItem: async (_db, item, _at, o) => {
      rerun.push(item.number);
      given.push((o?.facts as { item?: ItemKey } | undefined)?.item?.number ?? null);
      return { after: "asking", next: { type: "ask" } } as never;
    },
  };
  const db = { together: <T>(f: () => Promise<T>) => f() } as unknown as Db;
  return { items, rerun, preloads, given, deps, db };
}

test("a sweep that used its time slice stops after a batch, and the next sweep job goes on after it, then from the first item up to where it began", async () => {
  const f = fakeSweep(60);
  const saves: (SweepCursor | null)[] = [];
  const save = async (c: SweepCursor | null) => { saves.push(structuredClone(c)); };
  const first = await sweep(f.db, at(10), f.deps, { timeUp: async () => true, save });
  assert.ok(f.rerun.length > 0 && f.rerun.length < f.items.length, "at least one batch, not every item");
  assert.equal(first.checked, f.rerun.length);
  assert.equal(first.full, undefined, "no pass ended");
  const cursor = saves.at(-1);
  assert.ok(cursor && first.resumeAfter, "it leaves a cursor");
  assert.equal(cursor.after.number, Math.max(...f.rerun));
  assert.deepEqual(f.preloads.flat(), f.rerun, "each batch's facts are preloaded once, before its re-runs");
  assert.deepEqual(f.given, f.rerun, "and each re-run gets its preloaded facts");
  assert.deepEqual([...new Set(first.violations.map((v) => v.item.number))].sort((a, b) => a - b), f.rerun, "only the rows it re-ran are checked");

  // A new job: its own counts, after the cursor; the faults the last sweep found on rows it does not re-run are kept.
  const done = new Set(f.rerun);
  f.rerun.length = 0;
  const next = cursor.after.number + 1;
  const earlier = [{ item: key(f.items.length), invariant: "I2" as const, detail: "earlier" }, { item: key(next), invariant: "I2" as const, detail: "earlier" }];
  const from = { after: cursor.after, checked: 0, corrected: [], since: cursor.since, began: cursor.after };
  const second = await sweep(f.db, at(20), f.deps, { from, timeUp: async () => true, earlier, save });
  assert.ok(f.rerun[0]! > cursor.after.number, "it starts after the cursor, not at the first item");
  assert.ok(f.rerun.every((x) => !done.has(x)), "nothing the first job re-ran");
  assert.ok(second.violations.some((v) => v.detail === "earlier" && v.item.number === f.items.length), "an earlier fault of a row it did not reach is kept");
  assert.ok(!second.violations.some((v) => v.detail === "earlier" && v.item.number === next), "one of a row it re-ran is checked afresh");

  // Its time left, a job goes past the last item to the first, once, and stops where it began.
  f.rerun.length = 0;
  const third = await sweep(f.db, at(30), f.deps, { from, save });
  assert.deepEqual([...f.rerun].sort((a, b) => a - b), f.items.map((k) => k.number), "every item once");
  assert.ok(f.rerun[0]! > cursor.after.number && f.rerun.at(-1) === cursor.after.number, "from after the cursor round to it");
  assert.equal(third.full?.since, cursor.since, "the pass the first job began ended");
  assert.equal(third.resumeAfter?.number, cursor.after.number, "the next job goes on where this one began");

  // A job from the first item that ends at the last leaves no cursor.
  const whole = await sweep(f.db, at(40), f.deps, { save });
  assert.ok(whole.full && whole.resumeAfter === null);
  assert.equal(saves.at(-1), null, "the cursor is dropped");
});

test("after a re-run that changed something, or a row written since the preload, the rest of the batch loads its own facts", async () => {
  const changed = fakeSweep(5);
  const recheck = changed.deps.recheckItem!;
  await sweep(changed.db, at(10), { ...changed.deps, recheckItem: async (db, item, now, o) => ({ ...await recheck(db, item, now, o), changed: item.number === 2 }) });
  assert.deepEqual(changed.given, [1, 2, null, null, null]);

  const written = fakeSweep(5);
  const load = written.deps.loadItemRow!;
  await sweep(written.db, at(10), { ...written.deps, loadItemRow: async (db, item) => ({ ...(await load(db, item))!, version: item.number === 3 ? 2 : 1 }) });
  assert.deepEqual(written.given, [1, 2, null, null, null]);
});

test("a re-check with preloaded facts uses them while the row has their version, and loads its own once the row changed", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await world(t, { 1: { github: "OPEN", row: { state: "working", goal: "review", started: by } } });
    const { recheckItem, REDUCE_DEPS } = await import("../src/item/reduce.ts");
    const { loadFactsMany } = await import("../src/item/facts.ts");
    // Settled first: a re-check that changes nothing ends on its read snapshot.
    for (let i = 0; i < 5 && (await recheckItem(db, key(1), at(1 + i), "sweep")).changed; i++);
    const pre = (await loadFactsMany(db, [key(1)], at(10))).get("app#1");
    assert.ok(pre);
    let loads = 0;
    const deps = { loadFacts: async (...a: Parameters<typeof REDUCE_DEPS.loadFacts>) => { loads++; return await REDUCE_DEPS.loadFacts(...a); } };
    await recheckItem(db, key(1), at(10), "sweep", { facts: pre, deps });
    assert.equal(loads, 0, "the preloaded facts hold");
    const row = (await loadItemRow(db, key(1)))!;
    assert.ok(await writeItemRow(db, { ...row, updatedAt: at(11) }, row.version));
    await recheckItem(db, key(1), at(12), "sweep", { facts: pre, deps });
    assert.ok(loads > 0, "a row changed since the preload: the step reads its facts afresh");
  } finally {
    await t.close();
  }
});

test("on the database, a sweep job stopped by its time slice leaves its cursor and the next job re-runs the items after it first", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const rows: Parameters<typeof world>[1] = {};
    for (let i = 1; i <= CURSOR_EVERY + 5; i++) rows[i] = { github: "OPEN", row: { state: "working", goal: "review", started: by } };
    const db = await world(t, rows);
    const { sweepStep } = await import("../src/runner/core-steps.ts");
    const { loadSweepCursor, loadSweepMark } = await import("../src/data/jobs/index.ts");
    // Settle the rows first: a sweep outside a job runs every item.
    await sweepStep(db, at(1));
    const swept = await itemsInStates(db, SWEPT_STATES);
    assert.ok(swept.length > CURSOR_EVERY, "more swept items than one batch");

    const timeUp = async () => true;
    await sweepStep(db, at(10), undefined, { job: { id: 101, resumes: 0 }, timeUp });
    const a = await loadSweepMark(db);
    const cursor = await loadSweepCursor(db);
    assert.ok(a?.resumeAfter && cursor?.jobId === 101, "job A leaves its cursor");
    assert.ok(a.checked < swept.length);

    await sweepStep(db, at(20), undefined, { job: { id: 102, resumes: 0 }, timeUp });
    const b = await loadSweepMark(db);
    assert.equal(b?.checked, swept.length - a.checked, "job B re-runs the rest, not job A's items again");
    assert.ok(b?.full, "and so ends the pass job A began");
    assert.equal(b.resumeAfter, undefined, "the next job starts at the first item");
    assert.equal(await loadSweepCursor(db), null, "the cursor is dropped");
  } finally {
    await t.close();
  }
});

test("a sweep batch's preloaded facts save the statements each re-run would read itself", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const rows: Parameters<typeof world>[1] = {};
    for (let i = 1; i <= CURSOR_EVERY; i++) rows[i] = { github: "OPEN", row: { state: "working", goal: "review", started: by } };
    const db = await world(t, rows);
    await sweep(db, at(1));
    const unbatched = await db.meter(() => sweep(db, at(2), { preloadFacts: async () => new Map() }));
    const batched = await db.meter(() => sweep(db, at(3)));
    assert.equal(batched.value.rerun, unbatched.value.rerun, "the same items re-run");
    assert.ok(batched.stats.statements < unbatched.stats.statements, `${batched.stats.statements} statements with the preload, ${unbatched.stats.statements} without`);
  } finally {
    await t.close();
  }
});

test("a PR the mirror sees for the first time links the open PRs whose text already named it, by number and link, and not a longer number", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await world(t, { 1: { github: "OPEN", row: {} }, 2: { github: "OPEN", row: {} } });
    const { queryDb } = await import("../src/db/query-db.ts");
    const q = queryDb(db);
    await q.run(q.k.insertInto("main.tracked_repos").values({ name: "lib", added_by: "op", added_at: START, pipeline: 1 }));
    await q.run(q.k.insertInto("main.repos").values({ name: "lib", owner: TEST_OWNER, default_branch: "main", visibility: "public" }).onConflict((oc) => oc.column("name").doUpdateSet({ owner: TEST_OWNER })));
    await reloadRepoOwners(db);
    await q.run(q.k.updateTable("main.items").set({ body: `Depends on https://github.com/${TEST_OWNER}/lib/pull/7 for the renderer.` }).where("repo", "=", "app").where("number", "=", 1));
    await q.run(q.k.updateTable("main.items").set({ body: "Depends on lib#70." }).where("repo", "=", "app").where("number", "=", 2));
    await q.run(q.k.insertInto("main.items").values({ repo: "lib", number: 7, kind: "pr", state: "OPEN", title: "PR 7", author: "someone", head_oid: "c".repeat(40), head_ref: "b7", head_repo: `${TEST_OWNER}/lib`, base_ref: "main", created_at: START, updated_at: START }));
    await ensureItemRow(db, { repo: "lib", number: 7 }, "pr", START);

    const { relinkNamers } = await import("../src/deps/links.ts");
    await db.write(() => relinkNamers(db, [{ repo: "lib", number: 7 }], at(1)));
    const { loadLinks } = await import("../src/data/deps/index.ts");
    const from = (await loadLinks(db, [key(1), key(2)])).from;
    assert.deepEqual(from.get("app#1")?.map((l) => `${l.on.repo}#${l.on.number}:${l.source}`), ["lib#7:body"]);
    assert.equal(from.get("app#2")?.length ?? 0, 0, "lib#70 does not name lib#7");
  } finally {
    await t.close();
  }
});

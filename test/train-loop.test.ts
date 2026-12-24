// The loop of the merge train on a real database (src/train/loop.ts, engine.ts, src/data/train), with GitHub, git and CI faked in memory.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, test } from "node:test";
import { REPO_SETTINGS, saveSettings } from "../src/data/control/index.ts";
import { getBatch, openBatch, updateBatches } from "../src/data/merge/index.ts";
import { admit, load, setEngine, store, type Loaded } from "../src/data/train/index.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import type { MergeAdapter, MergeEvent } from "../src/merge/adapter.ts";
import { queueText } from "../src/merge/cli.ts";
import { engineAdapter } from "../src/train/engine.ts";
import type { Parts } from "../src/train/parts.ts";
import type { Act, Result } from "../src/train/io.ts";
import type { Answer, Built, Check, PrRead } from "../src/train/types.ts";
import { T0, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => current?.close());

const MIN = 60_000;
const JOB = { id: 1, resumes: 0 };
const known = <T>(value: T): Answer<T> => ({ is: "known", value });
const hash = (...parts: unknown[]) => createHash("sha1").update(JSON.stringify(parts)).digest("hex");
const ENTRY = "in ('waiting','riding')";

/** GitHub, git and CI: a car's branch gets a pull request, its check succeeds unless `red` says otherwise, and a merge merges. */
function outside(o: { red?: (sha: string) => boolean } = {}) {
  const pulls = new Map<string, { number: number; state: "open" | "merged"; openedAt: number }>();
  const heads = new Map<number, string>();
  const merged: string[] = [], opened: string[] = [], jobs = new Set<string>();
  const main = { sha: "main0", tree: "tree-main0" };
  const gh = { now: Date.parse(T0) + 60 * MIN, pulls, heads, merged, opened, silent: false, landed: new Set<number>() };
  const checks = (sha: string): Check[] => {
    const pull = pulls.get(sha);
    if (!pull) return [];
    const red = o.red?.(sha) ?? false;
    return [{ name: "test", app: "github-actions", attempts: [{ n: 1, state: red ? "failed" : "success", startedAt: pull.openedAt, endedAt: pull.openedAt + 1, failure: red ? known({ stage: "tests", tests: ["t1"] }) : null }] }];
  };
  const act: Act = {
    async perform(actions, rows) {
      const results: Result[] = [];
      if (gh.silent) return results;
      for (const a of actions) {
        if (a.do === "job" && a.job.kind === "build" && !jobs.has(a.job.key)) {
          const { on, entries } = a.job.input;
          const sha = hash(on, entries);
          const result: Built = { tip: { sha, tree: `tree-${sha}` }, base: { sha: on, tree: `tree-${on}` }, sync: null, pin: null, placed: entries, contained: [], conflicts: [] };
          results.push({ is: "job", key: a.job.key, result });
        } else if (a.do === "open" && !pulls.has(a.sha)) {
          opened.push(a.sha);
          pulls.set(a.sha, { number: 900 + pulls.size, state: "open", openedAt: gh.now });
        } else if (a.do === "merge") {
          merged.push(a.sha);
          pulls.get(a.sha)!.state = "merged";
        } else if (a.do === "read") {
          for (const id of a.entries) results.push({ is: "read", entry: id, read: read(rows.entries.find((e) => e.id === id)!) });
        } else if (a.do === "delete branch") results.push({ is: "branch gone", sha: a.sha });
        if ("wait" in a && a.wait && a.do !== "wait" && a.do !== "answered" && a.do !== "tell") results.push({ is: "wait", wait: a.wait, answer: known(null) });
      }
      return [...results, ...rows.unsent.map((r) => ({ is: "sent", key: r.key }) as const)];
    },
  };
  const read = (e: { pr: number; sha: string }): PrRead => ({
    at: gh.now, state: "open", draft: false, base: "main", head: heads.get(e.pr) ?? e.sha, hold: null, changesRequested: null, approval: "stands", newerApproval: null, commitExists: known(true), inDefault: known(false),
  });
  const parts: Parts = {
    act, now: () => gh.now, strict: async () => false,
    world: {
      read: async (rows) => ({
        prs: Object.fromEntries(rows.entries.map((e) => [e.id, known({ ...(rows.reads[e.id] ?? read(e)), hold: rows.standing[e.id]?.hold ?? null })])),
        afterLanded: {}, head: known(main), rooted: known(true),
        tips: rows.tips.map((t) => ({ ...t, pull: known(pulls.get(t.sha) ?? null), checks: known(checks(t.sha)), conflict: known(false), behind: known("nothing") })),
      }),
    },
  };
  return { gh, parts };
}

/** Repo "app" with approved PRs in the core's merge queue. */
async function setup(numbers: number[], engine: "old" | "shadow" | "new") {
  const w = (current = await (await world()).repo());
  for (const n of numbers) {
    await w.pr(n);
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, wait_detail, merge_head, merge_mode, merge_queued_at, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', 'merge', 'mira', ?, ?, 'ci', 'queue:app', ?, ?, ?, 'batch', ?, ?)`).run(n, T0, `sha${n}`, T0, JSON.stringify({ head: `sha${n}`, running: [], failed: [] }), `sha${n}`, T0, T0);
  }
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  await use(w, engine);
  await saveSettings(w.db, [{ key: REPO_SETTINGS.mergeExpected.name, repo: "app", value: JSON.stringify([{ name: "test", app: "github-actions", usualMs: 10 * MIN }]) }], "test");
  return w;
}
const use = (w: World, engine: "old" | "shadow" | "new") => saveSettings(w.db, [{ key: REPO_SETTINGS.mergeEngine.name, repo: "app", value: engine === "old" ? null : engine }], "test");
const count = async (w: World, sql: string): Promise<number> => Number((await w.db.prepare(sql).get<{ n: number }>())!.n);

/** Runs passes a minute apart, collecting what the item core is told. */
async function passes(w: World, parts: Parts, gh: { now: number }, n: number, old?: MergeAdapter): Promise<MergeEvent[]> {
  const told: MergeEvent[] = [];
  const adapter = engineAdapter({ parts: async () => parts, log: () => {}, ...(old ? { old } : {}), drain: async () => { await w.db.prepare("UPDATE merge_batches SET state = 'superseded' WHERE train_car IS NULL").run(); } });
  for (let i = 0; i < n; i++, gh.now += MIN) await adapter.run(w.db, "app", JOB, async (e) => { told.push(e); }, { held: true });
  return told;
}

test("approved PRs ride in one car that lands with one merge, and the merge records, the queue page's rows and the item core all say so", async () => {
  const w = await setup([1, 2, 3], "new");
  const { gh, parts } = outside();
  const first = await passes(w, parts, gh, 4);
  assert.deepEqual(first.filter((e) => e.kind === "joined-car").map((e) => e.item.number), [1, 2, 3]);
  assert.match(await queueText(w.db, "app", new Date(gh.now)), /3 PRs queued, 1 car/, "the merge queue shows the car");
  gh.heads.set(3, "newer3");
  const told = [...first, ...await passes(w, parts, gh, 8)];
  assert.equal(gh.merged.length, 1);
  assert.deepEqual(told.filter((e) => e.kind === "merged").map((e) => e.item.number), [1, 2]);
  assert.ok(told.some((e) => e.kind === "left-car" && e.item.number === 3 && e.landed?.head === "sha3"), "a PR with newer commits stays open and is told that its approved version landed");
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM merges WHERE outcome = 'merged'"), 2);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM merge_batches WHERE state = 'merged' AND train_car IS NOT NULL"), 1);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM merge_batch_prs"), 3);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM train_entries WHERE state = 'landed'"), 3);
});

test("a step that read before another one wrote writes nothing, but what its finished work came to is kept", async () => {
  const w = await setup([1], "new");
  const { gh } = outside();
  await setEngine(w.db, "app", "new", gh.now);
  const [a, b] = [(await load(w.db, "app", gh.now))!, (await load(w.db, "app", gh.now))!];
  assert.equal(await admit(w.db, a, a.candidates, gh.now), true);
  assert.equal(await admit(w.db, b, b.candidates, gh.now), false);
  const rows = (await load(w.db, "app", gh.now))!;
  assert.equal(rows.entries.length, 1);
  const job = { key: "build:1", requestedAt: gh.now, kind: "build", input: { on: "main0", sync: null, entries: [1], probe: null, resolutions: [] }, result: null } as const;
  assert.equal(await store.intents(w.db, rows, [{ do: "job", why: "", job: { ...job, input: { ...job.input, entries: [1], resolutions: [] } } }], gh.now), true);
  assert.equal(await store.intents(w.db, rows, [{ do: "out", why: "", entry: rows.entries[0]!.id, exit: { reason: "held", evidence: "late", failure: null } }], gh.now), false);
  const built: Built = { tip: { sha: "t1", tree: "tt1" }, base: { sha: "main0", tree: "tm" }, sync: null, pin: null, placed: [1], contained: [], conflicts: [] };
  assert.equal(await store.results(w.db, rows, [{ is: "job", key: job.key, result: built }, { is: "head", sha: "stale" }], gh.now), false);
  const after = (await load(w.db, "app", gh.now))!;
  assert.deepEqual([after.entries[0]!.state, after.jobs[0]!.result, after.leftovers, after.seenHead], ["waiting", built, ["t1"], null]);
});

test("a process that dies after the intents, at any step, changes nothing about where the train ends", async () => {
  const w = await setup([1, 2], "new");
  const { gh, parts } = outside();
  for (let i = 0; i < 16; i++) {
    // Every other step dies before it acts: nothing outside happened, and no result is written.
    const dies: Parts = { ...parts, act: { perform: async () => { throw new Error("killed"); } } };
    await passes(w, i % 2 ? parts : dies, gh, 1).catch((e: Error) => assert.equal(e.message, "killed"));
    gh.now += 10 * MIN;
  }
  assert.equal(gh.merged.length, 1);
  assert.equal(gh.opened.length, 1);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM merges"), 2);
});

test("a hold takes the PR out with a reason and rebuilds its car without it; released, it comes back as a new entry", async () => {
  const w = await setup([1, 2], "new");
  const { gh, parts } = outside({ red: () => false });
  parts.world = { read: ((read) => async (rows, now) => { const r = await read(rows, now); return { ...r, tips: r.tips.map((t) => ({ ...t, checks: known([]) })) }; })(parts.world.read) };
  await passes(w, parts, gh, 5);
  await w.db.prepare("UPDATE item_state SET state = 'parked', wait_kind = NULL, wait_ref = NULL, wait_since = NULL, wait_detail = NULL, parked_kind = 'hold', parked_by = 'ola', parked_at = ?, merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL WHERE number = 1").run(new Date(gh.now).toISOString());
  const told = await passes(w, parts, gh, 5);
  assert.ok(told.some((e) => e.kind === "left-car" && e.item.number === 1 && e.reason.includes("ola")));
  const rows = (await load(w.db, "app", gh.now))!;
  assert.deepEqual([rows.cars.length, rows.cars[0]!.members.length, rows.train.losses], [1, 1, 1]);
  await w.db.prepare("UPDATE item_state SET state = 'waiting', wait_kind = 'ci', wait_ref = 'queue:app', wait_since = ?1, parked_kind = NULL, parked_by = NULL, parked_at = NULL, merge_head = 'sha1', merge_mode = 'batch', merge_queued_at = ?1 WHERE number = 1".replaceAll("?1", "'" + new Date(gh.now).toISOString() + "'")).run();
  await passes(w, parts, gh, 1);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM train_entries WHERE pr = 1"), 2);
});

test("a culprit goes out with an ejection the item core reads, and does not come back at the same commit", async () => {
  const w = await setup([1], "new");
  const { gh, parts } = outside();
  await passes(w, parts, gh, 4);
  const rows = (await load(w.db, "app", gh.now))!;
  const entry = rows.entries[0]!;
  assert.equal(entry.state, "riding");
  assert.equal(await store.intents(w.db, rows, [{ do: "out", why: "", entry: entry.id, exit: { reason: "culprit", evidence: "test\nt1\nit broke it", failure: { sha: rows.cars[0]!.tip.sha, signature: "test\nt1", source: "model" } } }], gh.now), true);
  await passes(w, parts, gh, 3);
  const later = (await load(w.db, "app", gh.now))!;
  assert.deepEqual([later.cars.length, later.culprits.length, later.tips.some((t) => t.sha === rows.cars[0]!.tip.sha)], [0, 1, true], "the commit it went out for is still read");
  assert.equal(await count(w, `SELECT COUNT(*) AS n FROM train_entries WHERE state ${ENTRY}`), 0);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM merge_ejections e JOIN merge_batches b ON b.id = e.batch_id WHERE e.number = 1 AND e.head = 'sha1' AND b.train_car IS NOT NULL"), 1);
});

test("the switch: the new train starts once the old one's cars ended, and the way back ends the new cars and leaves the approvals", async () => {
  const w = await setup([1], "new");
  const { gh, parts } = outside();
  const { id } = await openBatch(w.db, { repo: "app", baseSha: "main0", commitSha: "tip0", parentId: null, taskId: null, members: [{ number: 1, head_oid: "sha1" }], at: T0, build: null, runId: "old", prs: [1] });
  await updateBatches(w.db, "app", [{ id, at: T0, set: { state: "open", pr_number: 70, pr_url: "https://github.com/o/app/pull/70" } }]);
  await passes(w, parts, gh, 1);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM train_entries"), 0, "nothing starts beside a car of the old train");
  assert.equal((await getBatch(w.db, id))?.state, "superseded");
  await passes(w, parts, gh, 3);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM merge_batches WHERE state IN ('checking', 'open')"), 1);

  await use(w, "old");
  let ran = 0;
  const old: MergeAdapter = { run: async () => { ran++; return { events: [], batches: [] }; } };
  await passes(w, parts, gh, 3, old);
  assert.equal(ran, 3);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM merge_batches WHERE state IN ('checking', 'open')"), 0);
  assert.equal(await count(w, `SELECT COUNT(*) AS n FROM train_entries WHERE state ${ENTRY}`), 0);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM train_tips WHERE branch = 1"), 0, "the branches of its cars are cleaned up under the old train");
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM item_state WHERE merge_head IS NOT NULL"), 1);
});

test("the shadow stores nothing but its log row, and a broken invariant stops landings", async () => {
  const w = await setup([1, 2], "shadow");
  const { gh, parts } = outside();
  const old: MergeAdapter = { run: async () => ({ events: [], batches: [] }) };
  await passes(w, parts, gh, 2, old);
  const log = await w.db.prepare("SELECT details FROM audit WHERE action = 'merge-train-shadow'").all<{ details: string }>();
  assert.equal(log.length, 2);
  assert.match(log[0]!.details, /job .*build/);
  for (const table of ["train_state", "train_entries", "train_jobs", "train_waits"]) assert.equal(await count(w, `SELECT COUNT(*) AS n FROM ${table}`), 0, table);

  await use(w, "new");
  await passes(w, parts, gh, 4);
  // A row that names a car without the entry.
  await w.db.prepare("UPDATE train_cars SET members = '[]' WHERE state = 'testing'").run();
  await passes(w, parts, gh, 6);
  assert.equal(gh.merged.length, 0);
  assert.match(((await load(w.db, "app", gh.now)) as Loaded).violation ?? "", /rides in a car/);
});

test("only the automatic rule's PRs wait for the Merge switch", async () => {
  const w = await setup([1], "new");
  const { gh, parts } = outside();
  await passes(w, parts, gh, 1);
  assert.equal((await load(w.db, "app", gh.now))!.train.paused, false);
  await w.db.prepare("UPDATE tracked_repos SET merge_on = 0").run();
  assert.equal((await load(w.db, "app", gh.now))!.train.paused, false);
  await w.db.prepare("UPDATE train_entries SET approved_by = ?, approved_how = 'rule'").run(AUTO_RULE);
  assert.equal((await load(w.db, "app", gh.now))!.train.paused, true);
});

// The loop of the merge train on a real database (src/train/loop.ts, engine.ts, src/data/train), with GitHub, git and CI faked in memory.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, test } from "node:test";
import { REPO_SETTINGS, saveSettings, setStageLimit } from "../src/data/control/index.ts";
import { getBatch, loadOwnIntegration, loadTrain, openBatch, updateBatches } from "../src/data/merge/index.ts";
import { admit, load, loadTrainHealth, setEngine, store, type Loaded } from "../src/data/train/index.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import type { MergeAdapter, MergeEvent } from "../src/merge/adapter.ts";
import { queueText } from "../src/merge/cli.ts";
import { guardTrain } from "../src/github/guard.ts";
import { rememberRequired } from "../src/merge/required-checks.ts";
import { carCheckOf, EngineRefused, engineAdapter, engineText, expectedText, mergeEngineOf, setCarCheck, setCarRead, setExpected, setMergeEngine } from "../src/train/engine.ts";
import { jobKey } from "../src/train/view.ts";
import type { Parts } from "../src/train/parts.ts";
import type { Act, Result, Rows } from "../src/train/io.ts";
import { learned, withRequired, type Ran } from "../src/train/expected.ts";
import { toldOf } from "../src/train/told.ts";
import type { Action, Answer, Built, Car, Check, Own, PrRead } from "../src/train/types.ts";
import { T0, world, type World } from "./world-db.ts";
import { computeChecks } from "../src/health-checks.ts";
import { JobScope } from "../src/runner/job-scope.ts";
import { actOf } from "../src/train/act.ts";
import type { Reach } from "../src/train/ask.ts";
import type { Done } from "../src/train/judge.ts";

let current: World | null = null;
afterEach(() => current?.close());

const MIN = 60_000;
const JOB = { id: 1, resumes: 0 };
const known = <T>(value: T): Answer<T> => ({ is: "known", value });
const hash = (...parts: unknown[]) => createHash("sha1").update(JSON.stringify(parts)).digest("hex");
const ENTRY = "in ('waiting','riding')";

/** A read of a PR that nothing keeps from landing. */
const prRead = ({ sha }: { sha: string }, at: number): PrRead => ({ at, state: "open", draft: false, base: "main", head: sha, hold: null, changesRequested: null, approval: "stands", newerApproval: null, commitExists: known(true), inDefault: known(false) });

/** GitHub, git and CI: a car's branch gets a pull request, its check succeeds unless `red` says otherwise, and a merge merges. */
function outside(o: { red?: (sha: string) => boolean } = {}) {
  const pulls = new Map<string, { number: number; state: "open" | "merged"; openedAt: number; lacked: Answer<"nothing">; theirs?: true }>();
  const heads = new Map<number, string>();
  const merged: string[] = [], opened: string[] = [], jobs = new Set<string>();
  const main = { sha: "main0", tree: "tree-main0" };
  const gh = { now: Date.parse(T0) + 60 * MIN, pulls, heads, merged, opened, silent: false, landed: new Set<number>() };
  const checks = (sha: string): Check[] => {
    const pull = pulls.get(sha);
    if (!pull) return [];
    const red = o.red?.(sha) ?? false;
    return [{ name: "test", app: "github-actions", attempts: [{ n: 1, state: red ? "failed" : "success", startedAt: pull.openedAt, endedAt: pull.openedAt + 1, failure: red ? known({ stage: "tests", tests: ["t1"], complete: true }) : null }] }];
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
          pulls.set(a.sha, { number: 900 + pulls.size, state: "open", openedAt: gh.now, lacked: known("nothing") });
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
  const read = (e: { pr: number; sha: string }): PrRead => ({ ...prRead(e, gh.now), head: heads.get(e.pr) ?? e.sha });
  const parts: Parts = {
    act, now: () => gh.now, strict: async () => known(false),
    world: {
      read: async (rows) => ({
        prs: Object.fromEntries(rows.entries.map((e) => [e.id, known({ ...(rows.reads[e.id] ?? read(e)), hold: rows.standing[e.id]?.hold ?? null })])),
        head: known(main), rooted: known(true),
        tips: rows.tips.map((t) => ({ ...t, pull: known(pulls.get(t.sha) ?? null), checks: known(checks(t.sha)), conflict: known(false), behind: known("nothing") })),
      }),
    },
  };
  return { gh, parts };
}

/** What is read of a PR whose own CI passed. */
const ownOf = (sha: string, number: number, more: Partial<Own> = {}): Own => ({
  head: sha, base: "main", turned: false, shared: false, checks: [{ name: "test", app: "github-actions", attempts: [{ n: 1, state: "success", startedAt: 1, endedAt: 2, failure: null }] }], pulled: ["test"], onto: "main0", tested: "t0", files: [sha], since: [],
  tip: { sha, tree: `tree-${sha}`, pull: known({ number, state: "open", openedAt: 1, lacked: known("content"), theirs: true }), conflict: known(false), behind: known("content") }, from: { sha: "old0", tree: "tree-old0" }, ...more,
});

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
  await w.db.prepare("INSERT INTO outside_reads (repo, number, head, read_at, open) SELECT repo, number, merge_head, ?, '[]' FROM item_state").run(T0);
  rememberRequired("app", 0, new Set());
  await saveSettings(w.db, [{ key: REPO_SETTINGS.mergeExpected.name, repo: "app", value: JSON.stringify([{ name: "test", app: "github-actions", usualMs: 10 * MIN }]) }], "test");
  return w;
}
const use = (w: World, engine: "old" | "shadow" | "new") => saveSettings(w.db, [{ key: REPO_SETTINGS.mergeEngine.name, repo: "app", value: engine === "old" ? null : engine }], "test");
const count = async (w: World, sql: string): Promise<number> => Number((await w.db.prepare(sql).get<{ n: number }>())!.n);

/** Runs passes a minute apart, collecting what the item core is told. */
async function passes(w: World, parts: Parts, gh: { now: number }, n: number, old?: MergeAdapter, rechecked: number[] = []): Promise<MergeEvent[]> {
  const told: MergeEvent[] = [];
  const from = await count(w, "SELECT COALESCE(MAX(id), 0) AS n FROM item_event_inbox");
  const adapter = engineAdapter({ parts: async () => parts, log: () => {}, ...(old ? { old } : {}), drain: async () => { await w.db.prepare("UPDATE merge_batches SET state = 'superseded' WHERE train_car IS NULL").run(); } });
  for (let i = 0; i < n; i++, gh.now += MIN) await adapter.run(w.db, "app", JOB, undefined, { held: true });
  // The item core's inbox has what it is told.
  for (const r of await w.db.prepare("SELECT event FROM item_event_inbox WHERE id > ? ORDER BY id").all<{ event: string }>(from)) {
    const e = JSON.parse(r.event) as { kind: string; batch: number; event: MergeEvent };
    if (e.kind === "batch-changed") rechecked.push(e.batch); else told.push(e.event);
  }
  await w.db.prepare("DELETE FROM item_event_inbox").run();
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

test("a PR that a person makes urgent while it waits goes first in the next car", async () => {
  const w = await setup([1, 2, 3], "new"), { gh, parts } = outside();
  await passes(w, parts, gh, 1);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM train_entries WHERE state = 'waiting'"), 3);
  await w.db.prepare("UPDATE item_state SET weight = 10 WHERE number = 3").run();
  const told = await passes(w, parts, gh, 4);
  assert.deepEqual(told.filter((e) => e.kind === "joined-car").map((e) => e.item.number), [3, 1, 2]);
});

test("a car that passed and does not land says why on its row, written once, until it lands", async () => {
  const w = await setup([1], "new");
  const { gh, parts } = outside();
  let refuses = true;
  const act: Act = {
    perform: async (actions, ...rest) => {
      const merges = refuses ? actions.filter((a) => a.do === "merge") : [];
      return [...await parts.act.perform(actions.filter((a) => !merges.includes(a as never)), ...rest), ...merges.map((a) => ({ is: "wait", wait: a.wait, answer: { is: "refused", reason: "a review is missing" } }) as const)];
    },
  };
  const on = { ...parts, act };
  const row = async () => (await w.db.prepare("SELECT state, summary FROM merge_batches WHERE train_car IS NOT NULL").get<{ state: string; summary: string | null }>())!;
  const version = () => count(w, "SELECT version AS n FROM train_state");
  await setStageLimit(w.db, "merge", 0, "test");
  await passes(w, on, gh, 6);
  assert.match((await row()).summary ?? "", /daily limit/);
  assert.match(await queueText(w.db, "app", new Date(gh.now)), /does not land: the daily limit/);
  const before = await version();
  await passes(w, on, gh, 3);
  assert.equal(await version(), before, "a pass that learns nothing new writes nothing");
  await setStageLimit(w.db, "merge", null, "test");
  await passes(w, on, gh, 3);
  assert.match((await row()).summary ?? "", /GitHub refused the merge: a review is missing/);
  refuses = false;
  await passes(w, on, gh, 8);
  assert.deepEqual({ ...await row() }, { state: "merged", summary: null });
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

/** The world as `outside` has it with fresh reads of the PRs, and what is read of those whose own CI passed. */
const withOwn = (parts: Parts): Parts["world"] => ({ read: async (rows, now) => ({
  ...await parts.world.read(rows, now), prs: Object.fromEntries(rows.entries.map((e) => [e.id, known({ ...prRead(e, now), hold: rows.standing[e.id]?.hold ?? null, approval: rows.standing[e.id]?.approval ?? "stands" as const })])), ...(rows.asksOwn && { own: Object.fromEntries(rows.asksOwn.map(({ entry, shared }) => { const { pr, sha } = rows.entries.find(({ id }) => id === entry)!; return [entry, known(ownOf(sha, pr, { shared: shared === true }))]; })) }),
}) });

test("a PR that lands on its own CI lands once, wherever the process stops", async () => {
  for (const [at, acts] of [[0, false], [1, false], [1, true], [2, false], [2, true]] as const) {
    current?.close();
    const w = await setup([1], "new"), { gh, parts } = outside();
    gh.pulls.set("sha1", { number: 1, state: "open", openedAt: 1, lacked: known("nothing"), theirs: true });
    const world = withOwn(parts);
    for (let i = 0; i < 5; i++) {
      const dies: Act = { perform: async (...given) => { if (acts) await parts.act.perform(...given); throw new Error("killed"); } };
      await passes(w, { ...parts, world, act: i === at ? dies : parts.act }, gh, 1).catch((e: Error) => assert.equal(e.message, "killed"));
    }
    const rows = await w.db.prepare("SELECT c.state, c.tip_sha, b.pr_number, b.state AS shown, t.branch FROM train_cars c JOIN merge_batches b ON b.train_car = c.id JOIN train_tips t ON t.sha = c.tip_sha").all();
    assert.deepEqual([gh.merged, gh.opened, rows.map((r) => ({ ...r })), await count(w, "SELECT COUNT(*) AS n FROM merges")], [["sha1"], [], [{ state: "landed", tip_sha: "sha1", pr_number: null, shown: "merged", branch: 0 }], 1], `${at} ${acts}`);
  }
});

test("a push, a hold or a withdrawn approval in the last second keeps a PR from landing on its own CI, and nothing of the contributor's is touched", async () => {
  type Late = (w: World, pull: { head: string; state: string }) => Promise<unknown> | void;
  const push: Late = (_, pull) => { pull.head = hash("newer"); };
  const cases: { name: string; reads?: Late; writes?: Late; puts: number; lands?: true }[] = [
    { name: "nothing happens", puts: 1, lands: true },
    { name: "a push before the PR is read", reads: push, puts: 0 },
    { name: "a push after that", writes: push, puts: 1 },
    { name: "a hold", reads: (w) => w.db.prepare("UPDATE item_state SET state = 'parked', wait_kind = NULL, wait_ref = NULL, wait_since = NULL, wait_detail = NULL, parked_kind = 'hold', parked_by = 'ola', parked_at = ?, merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL").run(T0), puts: 0 },
    { name: "the approval is withdrawn", reads: (w) => w.db.prepare("UPDATE item_state SET goal = NULL, approved_by = NULL, approved_at = NULL, merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL").run(), puts: 0 },
  ];
  for (const { name, reads, writes, puts, lands } of cases) {
    current?.close();
    const w = await setup([1], "new"), { gh, parts } = outside(), sha = hash("pr"), head = hash("main"), pull = { head: sha, state: "OPEN" }, sent: string[] = [];
    await w.db.prepare("UPDATE item_state SET merge_head = ?, accepted_head = ?, wait_detail = ?").run(sha, sha, JSON.stringify({ head: sha, running: [], failed: [] }));
    await w.db.prepare("UPDATE items SET head_oid = ?").run(sha);
    await w.db.prepare("UPDATE outside_reads SET head = ?").run(sha);
    const exec: Reach["exec"] = async (cmd, args) => {
      const what = `${cmd} ${args.join(" ")}`;
      if (/git\/ref\/heads\/main$/.test(what)) return { code: 0, stdout: JSON.stringify({ object: { sha: head } }), stderr: "" };
      sent.push(what);
      if (!/-X PUT .*pulls\/1\/merge/.test(what)) return { code: 0, stdout: "{}", stderr: "" };
      await writes?.(w, pull);
      if (!what.includes(`sha=${pull.head}`)) return { code: 1, stdout: "", stderr: "gh: Head branch was modified (HTTP 409)" };
      pull.state = "MERGED";
      return { code: 0, stdout: '{"merged":true}', stderr: "" };
    };
    const querier = { async query(text: string) {
      assert.match(text, /own: pullRequest\(number: 1\)/);
      await reads?.(w, pull);
      return { repository: { own: { number: 1, state: pull.state, headRefOid: pull.head, baseRefName: "main", isCrossRepository: true } } };
    } };
    const reach = { db: w.db, exec, querier, git: { repo: "app", contains: async () => known(true), commitOf: async (at: string) => known({ sha: at, tree: "t" }), keepHead: async () => {} }, log: () => {} } as unknown as Reach, own = withOwn(parts), others: string[] = [];
    const world = { read: async (rows: Rows, now: number) => {
      const seen = await own.read(rows, now), state = pull.head !== sha ? "closed" as const : pull.state === "MERGED" ? "merged" as const : "open" as const;
      return { ...seen, head: known({ sha: head, tree: "t" }), tips: seen.tips.map((tip) => (tip.sha === sha ? { ...ownOf(sha, 1).tip, checks: known(ownOf(sha, 1).checks), pull: known({ number: 1, state, openedAt: 1, lacked: known("content" as const), theirs: true as const }) } : tip)) };
    } };
    const real = actOf({ reach, writer: { mint: async () => "ghs_app" } });
    const act: Act = { perform: async (actions, rows, now, wake) => {
      others.push(...actions.flatMap((a) => ("sha" in a && a.do !== "merge" ? [a.do] : [])));
      return [...await real.perform(actions.filter((a) => a.do === "merge" || a.do === "cars"), { ...rows, unsent: [] }, now, wake), ...await parts.act.perform(actions.filter((a) => a.do !== "merge"), rows, now, wake)];
    } };
    await passes(w, { ...parts, world, act }, gh, lands ? 5 : 3);
    const cars = await w.db.prepare("SELECT state, end_cause FROM train_cars").all();
    assert.deepEqual([pull.state, cars.map((r) => ({ ...r }))], lands ? ["MERGED", [{ state: "landed", end_cause: null }]] : ["OPEN", [{ state: "retired", end_cause: "not landed" }]], name);
    assert.deepEqual([sent.filter((what) => /-X PUT/.test(what)).length, sent.filter((what) => !/-X PUT/.test(what)), others], [puts, [], []], `${name}: no run, branch or pull request is changed but by the merge`);
    assert.equal((await loadOwnIntegration(w.db, ["app"])).size, 0, `${name}: it does not count as a pull request of ours`);
  }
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
  let red = false;
  const { gh, parts } = outside({ red: () => red });
  await passes(w, parts, gh, 4);
  const rows = (await load(w.db, "app", gh.now))!;
  const entry = rows.entries[0]!;
  assert.equal(entry.state, "riding");
  red = true;
  assert.equal(await store.intents(w.db, rows, [{ do: "out", why: "", entry: entry.id, exit: { reason: "culprit", evidence: "test\nt1\nit broke it", failure: { sha: rows.cars[0]!.tip.sha, signature: "test\nt1", source: "model" } } }], gh.now), true);
  await passes(w, parts, gh, 3);
  const later = (await load(w.db, "app", gh.now))!;
  assert.deepEqual([later.cars.length, later.culprits.length, later.tips.some((t) => t.sha === rows.cars[0]!.tip.sha)], [0, 1, true], "the commit it went out for is still read");
  assert.equal(await count(w, `SELECT COUNT(*) AS n FROM train_entries WHERE state ${ENTRY}`), 0);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM merge_ejections e JOIN merge_batches b ON b.id = e.batch_id WHERE e.number = 1 AND e.head = 'sha1' AND b.train_car IS NOT NULL"), 1);
});

test("with the car read `on` the rerun for the only PR, which its read took out, is still asked once nothing live is as old as the read", async () => {
  const w = await setup([1], "new");
  await setCarRead(w.db, "app", "on", "test");
  // Without the read, the time to start a rerun of so short a check is soon over.
  await saveSettings(w.db, [{ key: REPO_SETTINGS.mergeExpected.name, repo: "app", value: JSON.stringify([{ name: "test", app: "github-actions", usualMs: MIN }]) }], "test");
  let red = false;
  const { gh, parts } = outside({ red: () => red });
  const asked: Action[] = [], { perform } = parts.act;
  parts.act = { perform: (actions, ...rest) => { asked.push(...actions); return perform(actions, ...rest); } };
  await passes(w, parts, gh, 4);
  const rows = (await load(w.db, "app", gh.now))!;
  const sha = rows.cars[0]!.tip.sha;
  red = true;
  gh.now += 10 * MIN;
  const failures = [{ id: "F1", check: "test", test: "t1" }], key = jobKey({ kind: "car read", input: { sha } });
  const input = { sha, asked: { call: 1, members: [1], related: [], commits: [sha], failures, nonPublic: false } };
  assert.ok(await store.intents(w.db, rows, [{ do: "job", why: "", job: { key, requestedAt: gh.now, kind: "car read", input, result: null } }], gh.now));
  const cause = { failures: ["F1"], cause: "car_pr" as const, prs: [1], commits: [], why: "it", evidence: [], confidence: 0.9, step: null, stepConfidence: 0.9, missing: "" };
  assert.ok(await store.results(w.db, (await load(w.db, "app", gh.now))!, [{ is: "job", key, result: { call: 1, at: gh.now, failures, answer: { causes: [cause] } } }], gh.now));
  await passes(w, parts, gh, 3);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM train_entries WHERE state = 'out' AND out_reason = 'culprit'"), 1);
  assert.equal(await count(w, `SELECT COUNT(*) AS n FROM train_entries WHERE state ${ENTRY}`), 0);
  assert.ok(asked.some((act) => act.do === "rerun" && act.sha === sha));
  assert.ok(!asked.some((act) => act.do === "delete branch" && act.sha === sha), "the branch is kept for the rerun");
});

for (const back of ["old", "shadow"] as const) test(`the switch: the new train starts once the old one's cars ended, and the way back to ${back} ends the new cars and leaves the approvals`, async () => {
  const w = await setup([1], "new");
  const { gh, parts } = outside();
  const { id } = await openBatch(w.db, { repo: "app", baseSha: "main0", commitSha: "tip0", parentId: null, taskId: null, members: [{ number: 1, head_oid: "sha1" }], at: T0, build: null, runId: "old", prs: [1] });
  await updateBatches(w.db, "app", [{ id, at: T0, set: { state: "open", pr_number: 70, pr_url: "https://github.com/o/app/pull/70" } }]);
  await passes(w, parts, gh, 1);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM train_entries"), 0, "nothing starts beside a car of the old train");
  assert.equal((await getBatch(w.db, id))?.state, "superseded");
  await passes(w, parts, gh, 3);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM merge_batches WHERE state IN ('checking', 'open')"), 1);

  let ran = 0;
  const old: MergeAdapter = { run: async () => { ran++; return { events: [], batches: [] }; } };
  const dryRun = (value: string | null) => saveSettings(w.db, [{ key: REPO_SETTINGS.mergeDryRun.name, repo: "app", value }], "test");
  await use(w, back);
  await dryRun("on");
  await passes(w, parts, gh, 2, old);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM merge_batches WHERE state IN ('checking', 'open')"), 1, "dry run leaves its car alone");
  await dryRun(null);
  ran = 0;
  await passes(w, parts, gh, 3, old);
  assert.equal(ran, 3);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM merge_batches WHERE state IN ('checking', 'open')"), 0);
  assert.equal(await count(w, `SELECT COUNT(*) AS n FROM train_entries WHERE state ${ENTRY}`), 0);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM train_tips WHERE branch = 1"), 0, "the branches of its cars are cleaned up under the old train");
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM item_state WHERE merge_head IS NOT NULL"), 1);
  // Even a row that was left active is no car to the old train.
  await w.db.prepare("UPDATE merge_batches SET state = 'open' WHERE train_car IS NOT NULL").run();
  assert.deepEqual((await loadTrain(w.db, "app")).cars, []);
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

test("the shadow judges once whether a PR that landed alone, or one that waits, could land on its own CI, and does nothing else", async () => {
  const w = await setup([1, 2, 3], "shadow");
  const { gh, parts } = outside();
  // The old train lands #3 without a car in the first pass.
  const old: MergeAdapter = { run: async () => {
    if (!(await count(w, "SELECT COUNT(*) AS n FROM merge_batches"))) {
      const { id } = await openBatch(w.db, { repo: "app", baseSha: "main0", commitSha: "sha3", parentId: null, taskId: null, members: [{ number: 3, head_oid: "sha3" }], at: new Date(gh.now).toISOString(), build: null, runId: "old", prs: [3] });
      await updateBatches(w.db, "app", [{ id, at: new Date(gh.now).toISOString(), set: { state: "merged" } }]);
      await w.db.prepare("UPDATE item_state SET merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL, state = 'merged', wait_kind = NULL, wait_ref = NULL, wait_since = NULL, wait_detail = NULL WHERE number = 3").run();
    }
    return { events: [], batches: [] };
  } };
  const asked: Rows["asksOwn"][] = [], late = new Set(["sha2"]);
  const read = parts.world.read;
  parts.world = { read: async (rows, now) => {
    asked.push(rows.asksOwn);
    return { ...await read(rows, now), own: Object.fromEntries((rows.asksOwn ?? []).map(({ entry, shared, onto }) => {
      const { sha } = rows.entries.find(({ id }) => id === entry)!;
      return [entry, known(ownOf(sha, entry, { shared: shared === true, onto: onto ?? "main1", since: late.has(sha) ? [sha] : [] }))];
    })) };
  } };
  const own = async () => (await w.db.prepare("SELECT target, details FROM audit WHERE action = 'merge-train-shadow' AND target <> 'app' ORDER BY target").all<{ target: string; details: string }>())
    .map((r) => { const { pr, head, onto, tested, lands } = (JSON.parse(r.details) as { own: Record<string, unknown> }).own; return [r.target, pr, head, onto, tested, lands]; });
  await passes(w, parts, gh, 2, old);
  const first = [["app#1", 1, "sha1", "main1", "t0", true], ["app#3", 3, "sha3", "main0", "t0", true]];
  assert.deepEqual(await own(), first, "#2 waits for a yes");
  assert.deepEqual(asked.map((some) => some?.length), [3, 1], "what has its row is not read again");
  late.clear();
  await passes(w, parts, gh, 2, old);
  assert.deepEqual(await own(), [first[0], ["app#2", 2, "sha2", "main1", "t0", true], first[1]]);
  assert.deepEqual([gh.opened, gh.merged], [[], []]);
  await use(w, "old");
  await passes(w, parts, gh, 1, old);
  assert.equal(asked.length, 4, "a repo that is not in shadow is not read");
});

test("Merge switched off takes out only what the automatic rule approved, and it comes back when the core queues it again", async () => {
  const w = await setup([1, 2], "new");
  await w.db.prepare("UPDATE item_state SET approved_by = ? WHERE number = 1").run(AUTO_RULE);
  const { gh, parts } = outside();
  parts.world = { read: ((read) => async (rows, now) => { const r = await read(rows, now); return { ...r, tips: r.tips.map((t) => ({ ...t, checks: known([]) })) }; })(parts.world.read) };
  await w.db.prepare("UPDATE tracked_repos SET merge_on = 1").run();
  await passes(w, parts, gh, 4);
  const was = await w.db.prepare("SELECT value FROM settings WHERE key = 'pipeline_enabled'").get<{ value: string }>();
  await w.db.prepare("UPDATE settings SET value = 'off' WHERE key = 'pipeline_enabled'").run();
  await w.db.prepare("INSERT INTO settings (key, value) SELECT 'pipeline_enabled', 'off' WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = 'pipeline_enabled')").run();
  await passes(w, parts, gh, 1);
  const paused = (await load(w.db, "app", gh.now))!;
  assert.deepEqual([paused.train.paused, paused.entries.length], [true, 2], "the pipeline off is a pause: nobody goes out");
  await w.db.prepare("DELETE FROM settings WHERE key = 'pipeline_enabled'").run();
  if (was) await w.db.prepare("INSERT INTO settings (key, value) VALUES ('pipeline_enabled', ?)").run(was.value);
  await w.db.prepare("UPDATE tracked_repos SET merge_on = 0").run();
  await w.db.prepare("UPDATE item_state SET merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL WHERE number = 1").run();
  await passes(w, parts, gh, 5);
  const rows = (await load(w.db, "app", gh.now))!;
  assert.deepEqual([rows.entries.map((e) => e.pr), rows.cars.length, rows.train.paused], [[2], 1, false]);
  const out = await w.db.prepare("SELECT out_reason, out_evidence FROM train_entries WHERE pr = 1").get<{ out_reason: string; out_evidence: string }>();
  assert.equal(out!.out_reason, "held");
  assert.match(out!.out_evidence, /Merge is off/);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM train_outbox WHERE pr = 1"), 0, "no comment on each PR");
  assert.equal((await loadTrainHealth(w.db, gh.now)).find((t) => t.repo === "app")?.switchedOff, 1);
  gh.now += 60 * MIN;
  await w.db.prepare("UPDATE item_state SET merge_head = 'sha1', merge_mode = 'batch', merge_queued_at = ? WHERE number = 1").run(T0);
  await passes(w, parts, gh, 1);
  assert.equal(await count(w, `SELECT COUNT(*) AS n FROM train_entries WHERE pr = 1 AND state ${ENTRY}`), 0, "nothing returns that the core has not queued anew");
  await w.db.prepare("UPDATE tracked_repos SET merge_on = 1").run();
  await w.db.prepare("UPDATE item_state SET merge_head = 'sha1', merge_mode = 'batch', merge_queued_at = ? WHERE number = 1").run(new Date(gh.now).toISOString());
  await passes(w, parts, gh, 1);
  assert.equal(await count(w, `SELECT COUNT(*) AS n FROM train_entries WHERE pr = 1 AND state ${ENTRY}`), 1);
});

test("a process that dies right after the intents loses no event: the next pass tells it, with the number of the car it made", async () => {
  const w = await setup([1], "new");
  const { gh, parts } = outside();
  await setEngine(w.db, "app", "new", gh.now);
  const first = (await load(w.db, "app", gh.now))!;
  await admit(w.db, first, first.candidates, gh.now);
  const rows = (await load(w.db, "app", gh.now))!;
  const commit = { sha: "tip1", tree: "tt1" }, main = { sha: "main0", tree: "tree-main0" };
  const car: Car = { id: `${rows.train.version}.1`, kind: "train", parent: null, members: [rows.entries[0]!.id], tip: commit, createdAt: gh.now, replaces: null, on: "main0", sync: null, pin: null, base: main, state: "testing", endCause: null };
  const actions: Action[] = [{ do: "cars", why: "", retire: [], insert: [car], waiting: [], losses: 0 }];
  assert.equal(await store.intents(w.db, rows, actions, gh.now, toldOf(rows, actions, {})), true);
  const rechecked: number[] = [], told = await passes(w, parts, gh, 1, undefined, rechecked);
  const id = await count(w, "SELECT id AS n FROM merge_batches WHERE train_car IS NOT NULL");
  assert.ok(rechecked.includes(id), "who waits for the car is re-checked");
  assert.deepEqual(told.filter((e) => e.kind === "joined-car").map((e) => [e.item.number, e.car, e.place.car]), [[1, id, id]]);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM train_told"), 0);
});

test("an approved PR joins only once other reviewers' findings are read at its commit and the core has judged them", async () => {
  const w = await setup([1, 2, 3], "new");
  const { gh, parts } = outside();
  await w.db.prepare("DELETE FROM outside_reads WHERE number = 1").run();
  await w.db.prepare("UPDATE outside_reads SET head = 'older' WHERE number = 2").run();
  await passes(w, parts, gh, 2);
  assert.deepEqual((await load(w.db, "app", gh.now))!.entries.map((e) => e.pr), [3]);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM effects WHERE kind = 'outside-read' AND number IN (1, 2)"), 2, "each read is asked for once");
  await w.db.prepare("UPDATE effects SET state = 'done' WHERE number = 1").run();
  await w.db.prepare("INSERT INTO outside_reads (repo, number, head, read_at, open) VALUES ('app', 1, 'sha1', ?, '[]')").run(T0);
  await passes(w, parts, gh, 1);
  assert.deepEqual((await load(w.db, "app", gh.now))!.entries.map((e) => e.pr), [3, 1]);
});

test("jobs that still say something are loaded: a day of diagnoses, and the tests of what a live car stands on; a deleted branch counts again once its commit is a car", async () => {
  const w = await setup([1], "new");
  const { gh, parts } = outside();
  await passes(w, parts, gh, 4);
  const rows = (await load(w.db, "app", gh.now))!;
  const car = rows.cars[0]!, old = gh.now - 30 * 60 * MIN, day = gh.now - 20 * 60 * MIN;
  const probe = (on: string) => JSON.stringify({ on, sync: null, entries: [], probe: 5, resolutions: [] });
  const tested = JSON.stringify({ tip: { sha: "probe1", tree: car.base.tree }, base: car.base, sync: null, pin: null, placed: [], contained: [], conflicts: [] });
  const jobs: [string, string, string, number, string | null][] = [
    ["d-day", "diagnosis", JSON.stringify({ sha: "gone", signature: "test\nt1", check: "test" }), day, null], ["d-old", "diagnosis", JSON.stringify({ sha: "gone", signature: "test\nt1", check: "test" }), old, null],
    ["p-base", "build", probe(car.base.sha), old, tested], ["p-other", "build", probe("other"), old, tested],
  ];
  for (const j of jobs) await w.db.prepare("INSERT INTO train_jobs (repo, key, kind, input, requested_at, result) VALUES ('app', ?, ?, ?, ?, ?)").run(...j);
  assert.deepEqual((await load(w.db, "app", gh.now))!.jobs.map((j) => j.key).filter((key) => /^[dp]-/.test(key)).toSorted(), ["d-day", "p-base"]);

  assert.equal(await store.results(w.db, rows, [{ is: "branch gone", sha: car.tip.sha }], gh.now), true);
  const next = (await load(w.db, "app", gh.now))!;
  assert.ok(next.jobs.some((j) => j.kind === "build" && j.result?.tip.sha === car.tip.sha), "the build says how the commit is made again");
  assert.equal(await store.intents(w.db, next, [{ do: "cars", why: "", retire: [{ car: car.id, cause: "split" }], insert: [{ ...car, id: `${next.train.version}.1` }], waiting: [], losses: 0 }], gh.now), true);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM train_tips WHERE branch = 1"), 1);
});

test("the engine command says that a switch is not over while a pass holds the lane or the new engine still has the repo", async () => {
  const w = await setup([], "old");
  assert.equal(await engineText(w.db, "app"), "old");
  await w.db.prepare("INSERT INTO jobs (id, step, params, requested_by, requested_at, state, hold_epoch) VALUES (77, 'merge', '{}', 'core', ?, 'running', 1)").run(T0);
  await w.db.prepare("INSERT INTO merge_lanes (repo, holder_job, holder_epoch, lease_until) VALUES ('app', 77, 1, '2999-01-01T00:00:00.000Z')").run();
  assert.match(await engineText(w.db, "app"), /^old \(a merge pass is under way/);
  await setEngine(w.db, "app", "new", Date.parse(T0));
  await w.db.prepare("UPDATE jobs SET state = 'done' WHERE id = 77").run();
  assert.match(await engineText(w.db, "app"), /^old \(the new one still runs/);
});

test("no engine but the old one runs a repo without the operator's list of checks, and a proposal sets nothing", async () => {
  const w = await setup([1], "old");
  await saveSettings(w.db, [{ key: REPO_SETTINGS.mergeExpected.name, repo: "app", value: null }], "test");
  const { parts } = outside();
  for (const engine of ["shadow", "new"] as const) await assert.rejects(setMergeEngine(w.db, "app", engine, "ola", async () => parts), (e) => e instanceof EngineRefused && /no list of checks/.test(e.message));
  await expectedText(w.db, "app", true);
  await assert.rejects(setMergeEngine(w.db, "app", "new", "ola", async () => parts), /no list of checks/);
  await setExpected(w.db, "app", '[{"name":"test","app":"github-actions","usualMs":600000},{"name":"win / test","app":"github-actions","usualMs":600000,"maySkip":true}]', "ola");
  assert.match(await expectedText(w.db, "app"), /win \/ test .*may be skipped/);
  const withPaths = (paths: unknown) => setExpected(w.db, "app", JSON.stringify([{ name: "test", app: "github-actions", usualMs: 600000, paths }]), "ola");
  for (const paths of [["docs/**", "!docs/a.md"], ["/docs/**"], [], "docs/**"]) await assert.rejects(withPaths(paths), /no ! pattern/);
  await withPaths(["docs/**"]);
  assert.deepEqual((await load(w.db, "app", Date.parse(T0)))!.train.expected.map(({ paths }) => paths), [["docs/**"]]);
  const set = (merges: Answer<boolean>) => setMergeEngine(w.db, "app", "new", "ola", async () => parts, async () => merges);
  await assert.rejects(set(known(false)), /does not allow merge commits/);
  await assert.rejects(set({ is: "unknown", why: "HTTP 502" }), /could not be read/);
  assert.equal(await mergeEngineOf(w.db, "app"), "old");
  await set(known(true));
  assert.equal(await mergeEngineOf(w.db, "app"), "new");

  const ran = (...names: string[]): Ran[] => names.map((name) => ({ name, app: "github-actions", ran: true, ms: 10 * MIN }));
  const all = learned([ran("test", "new", "lint"), ran("test", "new"), ran("test", "lint")], () => false);
  assert.deepEqual(all.map((c) => c.name), ["test", "new"], "one that only some cars ran is not proposed");
  assert.deepEqual(learned([ran("test")], () => false), [], "one landing does not tell what every car runs");
  assert.deepEqual(withRequired(all, ["gate"], []).map((c) => c.name), ["test", "new", "gate"]);
});

test("the health page says when the cars of the old train hold the switch up, and only then", async () => {
  const w = await setup([1], "old");
  const since = Date.parse(T0), switching = async () => (await loadTrainHealth(w.db, since + 20 * MIN)).find((t) => t.repo === "app")?.switching ?? null;
  await w.db.prepare("INSERT INTO audit (at, login, action, target, details) VALUES (?, 'ola', 'merge-engine', 'app', ?)").run(T0, JSON.stringify({ was: "old", engine: "new" }));
  assert.equal(await switching(), null, "no car is left");
  await w.db.prepare("INSERT INTO merge_batches (repo, branch, state, base_sha, commit_sha, created_at, updated_at) VALUES ('app', 'integration-app-1', 'open', 'base', 'tip', ?, ?)").run(T0, T0);
  assert.deepEqual(await switching(), { since, cars: 1 });
  await setEngine(w.db, "app", "new", since);
  assert.equal(await switching(), null);
});

test("the grant to land reads the items again: a hold, a withdrawn approval or an event not yet taken refuses it", async () => {
  const w = await setup([1, 2], "new");
  await w.db.prepare("DELETE FROM item_event_inbox").run();
  const at = Date.parse(T0);
  const land = [{ number: 1, head: "sha1", approvedAt: at, newer: null }, { number: 2, head: "sha2", approvedAt: at, newer: null as string | null }];
  const refused = async () => { const g = await guardTrain(w.db, "app", land, false); return "refused" in g ? g.refused : null; };
  assert.equal(await refused(), null);
  const event = (kind: string) => w.db.prepare("INSERT INTO item_event_inbox (event, event_key, next_at, created_at) VALUES (?, ?, ?, ?)").run(JSON.stringify({ item: { repo: "app", number: 2 }, at: T0, kind }), kind, T0, T0);
  await event("merge-event");
  assert.equal(await refused(), null, "the train's own event says nothing of the approval");
  await event("command");
  assert.match((await refused())!, /not handled yet/);
  await w.db.prepare("DELETE FROM item_event_inbox").run();
  await w.db.prepare("UPDATE item_state SET merge_head = 'sha2b' WHERE number = 2").run();
  assert.match((await refused())!, /approved at sha2b since/);
  land[1]!.newer = "sha2b";
  assert.equal(await refused(), null, "the step knew of the later approval and lands the earlier one");
  await w.db.prepare("UPDATE item_state SET merge_head = 'sha2' WHERE number = 2").run();
  await w.db.prepare("UPDATE item_state SET approved_by = NULL, approved_at = NULL WHERE number = 2").run();
  assert.match((await refused())!, /not approved/);
  await w.db.prepare("UPDATE item_state SET state = 'parked', wait_kind = NULL, wait_ref = NULL, wait_since = NULL, wait_detail = NULL, merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL, parked_kind = 'hold', parked_by = 'ola', parked_at = ? WHERE number = 1").run(T0);
  assert.match((await refused())!, /held by ola/);
});

test("the grant to land a repair batch's pull request reads its members: one that left, or has an event not taken, refuses it", async () => {
  const w = await setup([1, 2], "new");
  await w.db.prepare("DELETE FROM item_event_inbox").run();
  const batch = JSON.stringify({ kind: "batch", id: 7, members: [2] }), member = JSON.stringify({ kind: "member", head: "sha2", at: T0, by: { login: "ola", at: T0, via: "github" }, batch: 7, pr: 1, asked: null });
  await w.db.prepare("UPDATE item_state SET repair = ? WHERE number = 1").run(batch);
  await w.db.prepare("UPDATE item_state SET repair = ? WHERE number = 2").run(member);
  const land = [{ number: 1, head: "sha1", approvedAt: Date.parse(T0), newer: null }];
  const refused = async () => { const g = await guardTrain(w.db, "app", land, false); return "refused" in g ? g.refused : null; };
  assert.equal(await refused(), null, "its members still hold");
  await w.db.prepare("INSERT INTO item_event_inbox (event, event_key, next_at, created_at) VALUES (?, ?, ?, ?)").run(JSON.stringify({ item: { repo: "app", number: 2 }, at: T0, kind: "command" }), "hold", T0, T0);
  assert.match((await refused())!, /an event of .*2, a member of its repair batch, is not handled yet/);
  await w.db.prepare("DELETE FROM item_event_inbox").run();
  await w.db.prepare("UPDATE item_state SET repair = NULL WHERE number = 2").run();
  assert.match((await refused())!, /2 left its repair batch/);
});

test("switched back while a car lands: what GitHub merged is recorded first, then the other cars end", async () => {
  const w = await setup([1], "new");
  const { gh, parts } = outside();
  // The merge happens, but its answer and the pull request's new state do not arrive.
  let lost = true;
  const { read } = parts.world;
  parts.world = { read: async (rows, now) => { const r = await read(rows, now); return lost && gh.merged.length ? { ...r, tips: r.tips.map((t) => ({ ...t, pull: { is: "unknown" as const, why: "no answer" } })) } : r; } };
  for (let i = 0; i < 10 && !gh.merged.length; i++) await passes(w, parts, gh, 1);
  assert.equal((await load(w.db, "app", gh.now))!.cars[0]!.state, "landing");
  await use(w, "old");
  let ran = 0;
  const old: MergeAdapter = { run: async () => { ran++; return { events: [], batches: [] }; } };
  await passes(w, parts, gh, 1, old);
  assert.deepEqual([ran, await count(w, "SELECT COUNT(*) AS n FROM merges")], [0, 0], "nobody knows yet, so the old train waits");
  lost = false;
  await passes(w, parts, gh, 3, old);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM merges WHERE outcome = 'merged'"), 1);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM merge_batches WHERE state = 'merged'"), 1);
  assert.ok(ran > 0);
});

test("a conflict in a file only a person may write asks a person, and the PR returns only with a new approval", async () => {
  const w = await setup([1], "new");
  const { gh, parts } = outside();
  await setEngine(w.db, "app", "new", gh.now);
  const first = (await load(w.db, "app", gh.now))!;
  await admit(w.db, first, first.candidates, gh.now);
  const rows = { ...(await load(w.db, "app", gh.now))!, seenHead: "main0" };
  const actions: Action[] = [{ do: "out", why: "", entry: rows.entries[0]!.id, exit: { reason: "conflict", evidence: "it conflicts in a file that only a person may write", failure: null } }];
  const told = toldOf(rows, actions, {});
  assert.deepEqual(told.events.map((e) => [e.kind, e.kind === "refused" && e.canClear]), [["refused", false]]);
  assert.equal(await store.intents(w.db, rows, actions, gh.now, told), true);
  await w.db.prepare("UPDATE item_state SET merge_queued_at = ?").run(new Date(gh.now + MIN).toISOString());
  gh.now += 2 * MIN;
  await passes(w, parts, gh, 1);
  assert.equal((await load(w.db, "app", gh.now))!.entries.length, 0);
  await w.db.prepare("UPDATE item_state SET approved_at = ?").run(new Date(gh.now).toISOString());
  await passes(w, parts, gh, 1);
  assert.equal((await load(w.db, "app", gh.now))!.entries.length, 1);
});

test("the default branch's own run tells what fails without a red car: it is read like a car's, and is none", async () => {
  const play = async (ran: boolean) => {
    current?.close();
    const w = await setup([1, 2], "new");
    const { gh, parts } = outside({ red: (sha) => sha === gh.opened[0] });
    const read = parts.world.read;
    const run = (at: number, red: boolean, n = 1): Check["attempts"][number] => ({ n, state: red ? "failed" : "success", startedAt: at, endedAt: at + MIN, failure: red ? known({ stage: "tests", tests: ["t1"], complete: true }) : null, ...(!red && { full: true }) });
    parts.world.read = async (rows, now) => {
      const seen = await read(rows, now);
      const since = gh.pulls.get(gh.opened[0] ?? "")?.openedAt ?? 0;
      const checks = (sha: string, was: Check[]): Check[] => (sha === gh.opened[0] ? [{ ...was[0]!, attempts: [run(since, true), run(since + MIN, true, 2)] }] : sha === "main0" && ran ? [{ name: "test", app: "github-actions", attempts: [run(since + MIN, false)] }] : was);
      return { ...seen, tips: seen.tips.map((t) => ({ ...t, checks: t.checks.is === "known" ? known(checks(t.sha, t.checks.value)) : t.checks })) };
    };
    await passes(w, parts, gh, 6);
    const rows = (await load(w.db, "app", gh.now))!;
    assert.deepEqual([rows.tips.some((t) => t.sha === "main0"), rows.leftovers.includes("main0"), gh.pulls.has("main0")], [true, false, false]);
    await passes(w, parts, gh, 30);
    const probes = await count(w, "SELECT COUNT(*) AS n FROM train_jobs WHERE kind = 'build' AND input LIKE '%\"on\":\"main0\"%' AND input NOT LIKE '%\"probe\":null%'");
    assert.equal(await count(w, "SELECT COUNT(*) AS n FROM train_tips WHERE sha = 'main0' AND branch = 1"), 0);
    // Once no car stands on it and the head has moved on, it is not read any more.
    await w.db.prepare("UPDATE train_state SET seen_head = 'main1'").run();
    await w.db.prepare("UPDATE train_cars SET state = 'retired', end_cause = 'split'").run();
    assert.equal((await load(w.db, "app", gh.now))!.tips.some((t) => t.sha === "main0"), false);
    return probes;
  };
  assert.deepEqual([await play(true), await play(false) > 0], [0, true]);
});

test("the head last seen is loaded with its checks, as no car's commit, until the head moves on", async () => {
  const w = await setup([1], "new");
  const { gh, parts } = outside();
  await passes(w, parts, gh, 4);
  const rows = (await load(w.db, "app", gh.now))!;
  const none = known<null>(null), checks: Check[] = [{ name: "test", app: "github-actions", attempts: [{ n: 1, state: "success", startedAt: 1, endedAt: 2, failure: null, full: true }] }];
  const tip = { sha: "main1", tree: "tree-main1", pull: none, checks: known(checks), conflict: known(false), behind: known("nothing" as const) };
  const branches = await count(w, "SELECT COUNT(*) AS n FROM train_tips WHERE branch = 1");
  assert.equal(await store.results(w.db, rows, [{ is: "tip", tip }, { is: "head", sha: "main1" }], gh.now), true);
  const next = (await load(w.db, "app", gh.now))!;
  assert.deepEqual([next.tips.find((t) => t.sha === "main1")?.checks, next.leftovers.includes("main1")], [known(checks), false]);
  assert.equal(await count(w, "SELECT COUNT(*) AS n FROM train_tips WHERE branch = 1"), branches);
  assert.equal(await store.results(w.db, next, [{ is: "head", sha: "main2" }], gh.now), true);
  assert.equal((await load(w.db, "app", gh.now))!.tips.some((t) => t.sha === "main1"), false);
});

/** The train's rows with PR 1 as an entry, and the act of a process of its own. */
async function acting() {
  const w = await setup([1], "new");
  await setEngine(w.db, "app", "new", Date.now());
  const rows = async () => (await load(w.db, "app", Date.now()))!;
  const first = await rows();
  await admit(w.db, first, first.candidates, Date.now());
  const reach = { db: w.db, querier: {}, git: {}, log: () => {} } as unknown as Reach;
  return { w, rows, reach };
}

test("a conflict is worked on while its base is in use, and again when it is met again; its entry keeps its place and rides on a base without it", async () => {
  const w = await setup([1], "new"), { gh, parts } = outside(), asked: string[] = [];
  const reach = { db: w.db, querier: {}, git: {}, log: () => {} } as unknown as Reach;
  const met: Record<string, string> = { main0: "one", main1: "other", main2: "one" };
  let head = "main0";
  const act: Act = {
    async perform(actions, rows, now, wake) {
      const isAsk = (a: Action) => a.do === "job" && a.job.kind === "resolution";
      const did = (await parts.act.perform(actions.filter((a) => !isAsk(a)), rows, now, wake)).map((one): Result => {
        const result = one.is === "job" ? (one.result as Built) : null, key = met[result?.base.sha ?? ""];
        return result && key ? { ...one, result: { ...result, tip: result.base, placed: [], conflicts: result.placed.map((entry) => ({ entry, key, personOnly: false })) } } as Result : one;
      });
      const own = actOf({ reach, work: async (_, __, job) => { if (job.kind === "resolution") asked.push(job.input.key); return new Promise<Done>(() => {}); } });
      return [...did, ...await own.perform(actions.filter(isAsk), { ...rows, unsent: [] }, now, wake)];
    },
  };
  const world = { read: async (rows: Rows, now: number) => ({ ...await parts.world.read(rows, now), head: known({ sha: head, tree: `tree-${head}` }) }) };
  const at = async (sha: string) => {
    head = sha;
    const told = await passes(w, { ...parts, act, world }, gh, 5);
    const waits = await w.db.prepare("SELECT what FROM train_waits WHERE what LIKE 'job:%'").all();
    return [waits.length, told.map((event) => event.kind), await w.db.prepare("SELECT id, state FROM train_entries").all()];
  };
  const waiting = [1, [], [{ id: 1, state: "waiting" }]];
  assert.deepEqual([await at("main0"), await at("main1"), await at("main2")], [waiting, waiting, waiting]);
  assert.deepEqual(asked, ["one", "other", "one"]);
  const [waits, , entries] = await at("main3");
  assert.deepEqual([waits, entries, asked.length], [0, [{ id: 1, state: "landed" }], 3]);
});

test("what a job came to is kept and the job held until it is written, also when the pass that began it was cut", async (t) => {
  const { w, rows, reach } = await acting();
  const job = { key: "k", requestedAt: Date.now(), kind: "build" as const, input: { on: "main0", sync: null, entries: [], probe: null, resolutions: [] }, result: null };
  assert.equal(await store.intents(w.db, await rows(), [{ do: "job", why: "", job }], Date.now()), true);
  const later = (ms: number) => new Promise((done) => setTimeout(done, ms));
  let end: (done: Done) => void = () => {}, wake = () => {}, started = 0;
  const work = () => { started++; return new Promise<Done>((done) => { end = done; }); };
  const woken = new Promise<void>((done) => { wake = done; });
  const process = async () => actOf({ reach, holdMs: 600, work }).perform([], await rows(), Date.now(), wake);
  const pass = new JobScope(1, () => {});
  await pass.run(process);
  pass.end({ cut: true });
  const wait = async () => await w.db.prepare("SELECT tries, next_at, last FROM train_waits WHERE what = 'job:k'").get<{ tries: number; next_at: number; last: string }>();
  await later(900);
  assert.ok((await wait())!.next_at > Date.now(), "the hold goes on without the pass");

  // The rows cannot be read for longer than one hold, and then other steps are first five times in a row.
  const together = w.db.together.bind(w.db);
  let down = true, first = 5;
  t.mock.method(w.db, "together", async (fn: () => Promise<unknown>) => {
    if (down) throw new Error("no connection");
    const got = await together(fn);
    if (first-- > 0) await w.db.prepare("UPDATE train_state SET version = version + 1").run();
    return got;
  });
  end({ is: "unknown", why: "killed" });
  await later(900);
  assert.ok((await wait())!.next_at > Date.now(), "nobody does the work again meanwhile");
  down = false;
  await woken;
  t.mock.restoreAll();
  const { tries, next_at, last } = (await wait())!;
  assert.deepEqual([tries, JSON.parse(last).text, next_at > Date.now() + 10_000], [1, "killed", true]);
  await process();
  assert.equal(started, 1);
});

test("a merge check left as passed by a pass that stopped is taken back, tried again while GitHub fails, and stays while its car lands", async () => {
  const { w, rows, reach } = await acting(), TIP = "a".repeat(40);
  await w.db.prepare("INSERT INTO merge_batches (repo, branch, state, base_sha, commit_sha, train_car, pr_number, created_at, updated_at) VALUES ('app', 'b', 'open', 'base', ?, 'c1', 900, ?, ?)").run(TIP, T0, T0);
  await w.db.prepare("INSERT INTO merge_checks (repo, number, head, status, text, final, updated_at) VALUES ('app', 900, ?, 'success', 'Merges now', 0, ?)").run(TIP, T0);
  const posted: string[] = [];
  let down = true;
  const exec: Reach["exec"] = async (_cmd, args, opts) => {
    if (!args.some((arg) => arg.includes("/check-runs"))) return { code: 0, stdout: "{}", stderr: "" };
    posted.push((JSON.parse(String(opts?.input)) as { status: string }).status);
    return down ? { code: 1, stdout: "", stderr: "HTTP 502" } : { code: 0, stdout: '{"id":78}', stderr: "" };
  };
  const car: Car = { id: "c1", kind: "train", parent: null, members: [], tip: { sha: TIP, tree: "t" }, createdAt: 0, replaces: null, on: "base", sync: null, pin: null, base: { sha: "base", tree: "b" }, state: "landing", endCause: null };
  const pass = async (cars: Car[], at = Date.now(), actions: Action[] = []) => { const now = { ...await rows(), cars }; await store.results(w.db, now, await actOf({ reach: { ...reach, exec }, writer: { mint: async () => "ghs_app" } }).perform(actions, now, at, () => {}), at); };
  // The car was made anew at the same commit, with the PR of the one before.
  await w.db.prepare("INSERT INTO merge_batches (repo, branch, state, base_sha, commit_sha, train_car, pr_number, created_at, updated_at) VALUES ('app', 'b0', 'superseded', 'base', ?, 'c0', 900, ?, ?)").run(TIP, T0, T0);
  await pass([car]);
  assert.deepEqual([posted, (await rows()).successes.length], [[], 1], "its merge was asked for");
  await pass([{ ...car, state: "testing" }], Date.now(), [{ do: "landed", cars: ["c1"], why: "" }]);
  assert.deepEqual(posted, [], "this step records it as landed");
  await w.db.prepare("UPDATE merge_batches SET state = 'merged' WHERE train_car = 'c1'").run();
  assert.deepEqual((await rows()).successes, [], "a landed car's check stays");
  await w.db.prepare("UPDATE merge_batches SET state = 'open' WHERE train_car = 'c1'").run();
  await pass([]);
  await pass([]);
  assert.deepEqual([posted.length, (await rows()).successes.length], [1, 1], "the next try waits");
  down = false;
  await pass([], Date.now() + 60 * MIN);
  const after = await rows();
  assert.deepEqual([posted, after.successes, after.waits.filter((one) => one.what.startsWith("recheck:"))], [["in_progress", "in_progress"], [], []]);
});

test("a comment is sent only while no other process may have taken it", async (t) => {
  const { w, rows, reach } = await acting();
  await w.db.prepare("INSERT INTO train_outbox (repo, key, pr, body, made_at) VALUES ('app', 'a', 1, 'first', 1), ('app', 'b', 1, 'second', 2)").run();
  const real = Date.now, said: string[] = [];
  let late = 0;
  t.mock.method(Date, "now", () => real() + late);
  const exec: Reach["exec"] = async (_cmd, args, opts) => {
    if (args[1] === "comment") { said.push(String(opts?.input)); late += 9 * MIN; }
    return { code: 0, stdout: "https://github.com/x/y/pull/1#issuecomment-1", stderr: "" };
  };
  const pass = async () => { const now = await rows(); await store.results(w.db, now, await actOf({ reach: { ...reach, exec }, writer: { mint: async () => "ghs_app" } }).perform([], now, Date.now(), () => {}), Date.now()); };
  await pass();
  assert.deepEqual([said.length, (await rows()).unsent.map((row) => row.key)], [1, ["b"]]);
  late += 9 * MIN;
  await pass();
  assert.deepEqual([said.length, (await rows()).unsent], [2, []]);
});

test("a reading of the findings that came too early for a review is made again, once, however far GitHub's clock is ahead", async () => {
  const w = await setup([1], "new");
  const { gh, parts } = outside();
  const at = (ms: number) => new Date(ms).toISOString(), review = gh.now + 5 * MIN;
  const read = (ms: number) => w.db.prepare("UPDATE outside_reads SET read_at = ?").run(at(ms));
  const asked = () => count(w, "SELECT COUNT(*) AS n FROM effects WHERE kind = 'outside-read'");
  await w.db.prepare("INSERT INTO comments (repo, number, id, kind, author, created_at, body) VALUES ('app', 1, 'r1', 'review', 'mira', ?, '')").run(at(review));
  await read(gh.now);
  await passes(w, parts, gh, 5);
  assert.equal(await asked(), 0, "a reading made now would come too early as well");
  await passes(w, parts, gh, 3);
  assert.equal(await asked(), 1);
  await w.db.prepare("UPDATE effects SET state = 'done'").run();
  await read(review + 1_000);
  await passes(w, parts, gh, 2);
  assert.equal(await asked(), 2, "that reading was too early too");
  await w.db.prepare("UPDATE effects SET state = 'done'").run();
  await read(gh.now);
  await passes(w, parts, gh, 1);
  assert.deepEqual([await asked(), (await load(w.db, "app", gh.now))!.entries.length], [2, 1]);
});

test("an approved version that reaches the default branch outside the train is told as landed while its PR goes on", async () => {
  for (const before of [1, 4]) {
    current?.close();
    const w = await setup([1], "new");
    const { gh, parts } = outside();
    await passes(w, parts, gh, before);
    assert.equal((await load(w.db, "app", gh.now))!.entries[0]!.state, before === 1 ? "waiting" : "riding");
    const { read } = parts.world;
    parts.world.read = async (rows, now) => {
      const seen = await read(rows, now);
      return { ...seen, prs: Object.fromEntries(Object.entries(seen.prs).map(([id, one]) => [id, one.is === "known" ? known({ ...one.value, head: "newer1", inDefault: known(true), without: "before" }) : one])) };
    };
    const told = await passes(w, parts, gh, 1);
    assert.deepEqual(told.flatMap((e) => (e.kind === "left-car" && e.landed ? [[e.landed.head, e.landed.sha, e.landed.base, e.landed.now]] : [])), [["sha1", "main0", before === 1 ? "before" : "main0", "newer1"]], "the merge is looked for in what the default branch has now");
  }
});

test("while the item core is off, health does not report that nothing lands", async () => {
  const w = await setup([1], "new");
  const said = async () => (await computeChecks(w.db, Date.parse(T0) + 24 * 60 * MIN)).filter((c) => /^merge-train:(stalled|oldest):app$/.test(c.id)).length;
  assert.equal(await said(), 2);
  await w.db.prepare("UPDATE settings SET value = '0' WHERE key = 'core_v2'").run();
  assert.equal(await said(), 0);
});

test("a repo's cars are checked in the build pods only when its setting says so, and what that finds is stored", async () => {
  const w = await setup([1, 2], "new");
  const { gh, parts } = outside();
  const asked = () => count(w, "SELECT COUNT(*) AS n FROM train_jobs WHERE kind = 'car check'");
  await setCarCheck(w.db, "app", "on", "test");
  await setCarCheck(w.db, "app", "off", "test");
  await passes(w, parts, gh, 3);
  assert.equal(await asked(), 0);
  await setCarCheck(w.db, "app", "on", "test");
  assert.equal(await carCheckOf(w.db, "app"), "on");
  await w.db.prepare("UPDATE train_cars SET state = 'testing', ended_at = NULL").run();
  const rows = (await load(w.db, "app", gh.now))!;
  assert.equal(rows.train.carCheck, "on");
  const { sha } = rows.cars[0]!.tip, job = { key: "check", requestedAt: gh.now, kind: "car check", input: { sha, on: "base" }, result: null } as const;
  assert.ok(await store.intents(w.db, rows, [{ do: "job", job, why: "" }], gh.now));
  const checked = { ran: ["fmt" as const], failed: [{ step: "fmt" as const, file: "a.rs", line: 1, name: "", text: "-a" }], task: 1 };
  const verdict = { sha, signature: "\nfmt: a.rs", cause: "entry" as const, entries: [1], confidence: 1, reason: "r", source: "check" as const, at: gh.now };
  assert.ok(await store.results(w.db, (await load(w.db, "app", gh.now))!, [{ is: "job", key: "check", result: checked }, { is: "verdict", verdict }], gh.now));
  const after = (await load(w.db, "app", gh.now))!;
  assert.deepEqual([after.jobs.find((one) => one.kind === "car check")?.result, after.verdicts.at(-1)], [checked, verdict]);
});

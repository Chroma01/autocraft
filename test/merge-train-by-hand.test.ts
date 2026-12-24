// Members of a car merged by hand on GitHub (src/merge/train/by-hand.ts), in a repo that does not require up-to-date branches: the car
// keeps its CI and lands the others, and no landing undoes a later change of the default branch. Git is real, with real trees and a
// local bare repository standing in for GitHub; GitHub's reads and the car CI are faked, and the
// items, which have no checks here, are not told of the landing's live reads.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { exec as realExec, type Exec } from "../src/github/exec.ts";
import { BatchGit } from "../src/merge/batch-git.ts";
import { loadTrain, openBurst, saveMainMark, updateCars } from "../src/data/merge/train.ts";
import { buildCar } from "../src/merge/train/build.ts";
import { trainPass } from "../src/merge/train/pass.ts";
import type { CarCi, CarCiReading, Waiting } from "../src/merge/train/types.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

const REPO = "app";
const T0 = "2026-12-01T10:00:00.000Z";
const NOW = "2026-12-01T11:00:00.000Z";
const WHO = { name: "t", email: "t@example.com" };
const GREEN: CarCiReading = { state: "green", runs: [], first: null, at: T0, ended: true };
const PENDING: CarCiReading = { ...GREEN, state: "pending", ended: false };
const FAILED: CarCiReading = { ...GREEN, state: "failed", first: { runId: 7, job: "test", at: T0 } };
let n = 0;

/** File `a` has PR 1's line between others, `b` is PR 2's. */
const a = (line: string): string => `one\ntwo\n${line}\nfour\nfive\n`;
const BASE = { a: a("base"), b: "base\n" };

/**
 * PRs 1 and 2 in open cars as `layers` says, on the default branch at `m0`. `hand`: PR 1 was merged by hand and `later`, when given,
 * is what `a` holds after a later commit there (`laterB`: what `b` holds). The mirror shows it merged at `mirrorHead` (default: its car head).
 */
async function world(o: { layers: number[][]; hand: "merge" | "squash"; later?: string; laterB?: string; mirrorHead?: string; byHand?: number[]; queued?: number[]; carFixes?: number[]; resolved?: boolean }) {
  const dir = join(SCRATCH, `by-hand-${process.pid}-${++n}`);
  mkdirSync(dir, { recursive: true });
  const db = await connectDb(join(dir, "db.sqlite"));
  await db.run(db.k.insertInto("tracked_repos").values({ name: REPO, pipeline: 1, fix_on: 1, merge_on: 1 }).onConflict((oc) => oc.doNothing()));
  await putRepos(db, { name: REPO, default_branch: "main" });
  await db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1'), ('pipeline_enabled', '1')").run();
  const remote = join(dir, "remote.git");
  assert.equal((await realExec("git", ["init", "--bare", "--quiet", "-b", "main", remote])).code, 0);
  const exec: Exec = async (cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "api" && args[1] === "user") return { code: 0, stdout: JSON.stringify({ login: "box", id: 7, node_id: "U_box" }), stderr: "" };
    if (cmd === "gh") throw new Error(`unexpected gh call: gh ${args.join(" ")}`);
    const out: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-c" && /^(protocol\.file\.allow|safe\.bareRepository)=/.test(args[i + 1] ?? "")) { i++; continue; }
      out.push(args[i] === "https://github.com/home-org/app.git" ? remote : args[i]!);
    }
    return realExec(cmd, out, opts);
  };
  const git = new BatchGit(exec, join(dir, "cache"), REPO);
  await git.init();
  const commit = async (files: Record<string, string>, ...parents: string[]): Promise<string> => {
    const rows: string[] = [];
    for (const [name, text] of Object.entries(files)) rows.push(`100644 blob ${(await git.must(["hash-object", "-w", "--stdin"], { input: text })).trim()}\t${name}\n`);
    const tree = (await git.must(["mktree"], { input: rows.join("") })).trim();
    return await git.mergeCommit(tree, parents, `files ${Object.keys(files).join()}`, WHO, "1700000000 +0000");
  };
  const m0 = await commit(BASE);
  const heads = new Map([[1, await commit({ ...BASE, a: a("PR 1") }, m0)], [2, await commit({ ...BASE, b: "PR 2\n" }, m0)]]);
  const layers: { carFixes?: number[]; base: string; tip: string; members: { number: number; head: string; resolved: boolean }[] }[] = [];
  let base = m0;
  for (const l of o.layers) {
    const members = l.map((number) => ({ number, head: heads.get(number)!, resolved: !!o.resolved && number === 1 }));
    const { tip } = await buildCar(git, { repo: REPO, base, prs: members, who: WHO, resolution: async () => null });
    layers.push({ base, tip, members, ...(o.carFixes ? { carFixes: o.carFixes } : {}) });
    base = tip;
  }
  const cars = await openBurst(db, layers.map((l) => ({ repo: REPO, below: null, root: m0, state: "open" as const, ...l })), T0, "test");
  await updateCars(db, REPO, cars.map((c, i) => ({ id: c.id, at: T0, set: { pr: { number: 901 + i, url: `https://github.com/home-org/app/pull/${901 + i}` }, fork: "home-org/app", prAt: T0 } })));
  await saveMainMark(db, REPO, { sha: m0, by: "train", at: T0 });

  const byHand = o.byHand ?? [1];
  let main = m0;
  for (const number of byHand) {
    const tree = (await git.mergeTree(main, heads.get(number)!))!;
    main = await git.mergeCommit(tree, o.hand === "merge" ? [main, heads.get(number)!] : [main], `PR ${number} by hand`, WHO, "1700000001 +0000");
  }
  if (o.later !== undefined || o.laterB !== undefined) main = await commit({ a: o.later ?? a("PR 1"), b: o.laterB ?? BASE.b }, main);
  await git.must(["push", "--quiet", "https://github.com/home-org/app.git", `${main}:refs/heads/main`]);
  const state = (number: number): string => (byHand.includes(number) ? "MERGED" : "OPEN");
  const queued = o.queued ?? [1, 2].filter((x) => !byHand.includes(x));
  for (const [number, head] of heads) {
    await db.prepare("INSERT INTO items (repo, number, kind, title, state, head_oid, base_ref, url, created_at, updated_at) VALUES ('app', ?, 'pr', 't', ?, ?, 'main', '', ?, ?)")
      .run(number, state(number), number === 1 && o.mirrorHead ? o.mirrorHead : head, T0, T0);
    await db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, merge_head, merge_mode, merge_queued_at, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', 'merge', ?, ?, ?, 'ci', 'queue:app', ?, ?, ?, ?, ?)`).run(number, AUTO_RULE, T0, head, T0, ...(queued.includes(number) ? [head, "batch", T0] : [null, null, null]), T0);
  }
  const waiting: Waiting[] = queued.map((number) => ({ item: { repo: REPO, number }, head: heads.get(number)!, approver: null, queuedAt: T0, rank: {} as Waiting["rank"], redMain: null, resolution: null }));
  const querier = {
    query: async (q: string) => {
      if (q.includes("latestOpinionatedReviews")) return { repository: { pullRequest: { reviewDecision: null, latestOpinionatedReviews: { totalCount: 0, nodes: [] } } } };
      if (q.includes("reviewThreads")) return { repository: { pullRequest: { reviews: { nodes: [] }, reviewThreads: { nodes: [] } } } };
      const numbers = [...q.matchAll(/pullRequest\(number: (\d+)\)/g)].map((m) => Number(m[1]));
      return { repository: Object.fromEntries(numbers.map((x) => [`pr${x}`, heads.has(x) ? { number: x, state: state(x), isDraft: false, headRefOid: heads.get(x), mergeable: "MERGEABLE", maintainerCanModify: false } : null])) };
    },
    spent: 0, remaining: 5000,
  };
  const calls: string[] = [];
  const old = new Set(cars.map((c) => c.id));
  const remoteMain = async (): Promise<string> => (await realExec("git", ["--git-dir", remote, "rev-parse", "refs/heads/main"])).stdout.trim();
  const show = async (what: string): Promise<string> => (await realExec("git", ["--git-dir", remote, "show", what])).stdout;
  /** One pass: the cars from before read as `was` says, rebuilt ones as `rebuilt`. */
  const pass = async (was: CarCiReading = GREEN, rebuilt: CarCiReading = PENDING, firstHead?: string) => {
    let reads = 0;
    const ci: CarCi = {
      start: async (car) => { calls.push("start"); return { ok: true, pr: { number: 950 + car.id, url: `https://github.com/home-org/app/pull/${950 + car.id}` }, fork: "home-org/app", at: NOW }; },
      read: async (car) => (old.has(car.id) ? was : rebuilt), failing: async () => [], rerunFailed: async () => { calls.push("rerun"); return "started"; },
      cancel: async () => { calls.push("cancel"); return true; }, close: async () => { calls.push("close"); }, tipGreen: async () => ({ green: false, why: "", pending: true }), upToDate: async () => false,
    };
    return await trainPass(db, REPO, waiting, { log: () => {}, failure: { culprit: null, readLog: async () => null, newFailuresOf: async () => [{ id: "test a", check: "ci" }], rebuild: { build: buildCar, who: WHO } } },
      { exec, querier: querier as never, now: () => new Date(NOW), root: dirname(git.dir), tell: async () => {}, mainHead: async () => (firstHead !== undefined && reads++ === 0 ? firstHead : await remoteMain()), ci });
  };
  const members = async () => (await loadTrain(db, REPO)).cars.map((c) => c.members.map((m) => m.number));
  const recorded = async () => (await db.k.selectFrom("merges").select("number").orderBy("number").execute()).map((r) => r.number);
  return { db, m0, main, calls, pass, remoteMain, show, members, recorded };
}

const numbersOf = (events: { kind: string; item: { number: number } }[], kind: string): number[] => events.filter((e) => e.kind === kind).map((e) => e.item.number);

test("a car whose member was merged by hand, by merge commit or squash, keeps its CI and lands the others only", async () => {
  // `queued`: the item core has not read the merge yet, so only the landing's live read finds it.
  for (const o of [{ hand: "merge" as const }, { hand: "squash" as const }, { hand: "squash" as const, queued: [1, 2] }]) {
    const w = await world({ layers: [[1, 2]], ...o });
    const { events } = await w.pass();
    const landed = await w.remoteMain();
    assert.equal(await w.show(`${landed}^1:a`), a("PR 1"), "landed on the default branch the PR was merged onto");
    assert.equal(await w.show(`${landed}^2:b`), "PR 2\n", "with the car's own tip");
    assert.deepEqual([await w.show(`${landed}:a`), await w.show(`${landed}:b`)], [a("PR 1"), "PR 2\n"]);
    assert.deepEqual(w.calls, [], "no car was rebuilt or cancelled");
    assert.deepEqual([numbersOf(events, "merge-started"), numbersOf(events, "merged"), numbersOf(events, "left-car")], [[2], [2], []]);
    assert.deepEqual(await w.recorded(), [2], "only the other PR counts as landed by the train");
    assert.doesNotMatch(await w.show(landed), /#1\b/);
    assert.deepEqual((await w.db.k.selectFrom("merge_batch_prs").select("number").execute()).map((r) => r.number), [2], "the landed car lists what it landed");
    await w.db.close();
  }
});

test("a change made on the default branch after the merge by hand is never undone by the car's landing", async () => {
  // The default branch put the PR's line back as it was, or changed it again.
  for (const later of [a("base"), a("changed again")]) {
    const kept = await world({ layers: [[1, 2]], hand: "merge", later });
    await kept.pass();
    assert.notEqual(await kept.remoteMain(), kept.main, "after a merge commit the car lands");
    assert.deepEqual([await kept.show("main:a"), await kept.show("main:b")], [later, "PR 2\n"]);
    await kept.db.close();

    const w = await world({ layers: [[1, 2]], hand: "squash", later });
    await w.pass();
    assert.equal(await w.remoteMain(), w.main, "after a squash the car does not land as it is");
    assert.deepEqual(await w.members(), [[2]], "it is rebuilt on the default branch without the merged PR");
    await w.pass(GREEN, GREEN);
    assert.deepEqual([await w.show("main:a"), await w.show("main:b")], [later, "PR 2\n"]);
    await w.db.close();
  }
});

test("a car whose PRs were all merged by hand ends without a landing, and a car above it keeps its CI", async () => {
  const all = await world({ layers: [[1], [2]], hand: "squash", byHand: [1, 2] });
  const { events } = await all.pass();
  assert.equal(await all.remoteMain(), all.main);
  assert.deepEqual(await all.members(), []);
  assert.deepEqual([numbersOf(events, "merged"), await all.recorded(), all.calls.includes("start")], [[], [], false]);
  await all.db.close();

  const above = await world({ layers: [[1], [2]], hand: "squash" });
  await above.pass(PENDING);
  assert.deepEqual([await above.members(), above.calls], [[[1], [2]], []], "both cars stay while the upper one runs");
  await above.pass();
  assert.deepEqual([await above.show("main:a"), await above.show("main:b"), await above.recorded()], [a("PR 1"), "PR 2\n", [2]]);
  const states = (await above.db.k.selectFrom("merge_batches").select("state").orderBy("id").execute()).map((r) => r.state);
  assert.deepEqual(states, ["superseded", "merged"]);
  await above.db.close();
});

test("a car that conflicts with the default branch does not wait for cars below it that have nothing left to land", async () => {
  const w = await world({ layers: [[1], [2]], hand: "merge", laterB: "later\n" });
  const { events } = await w.pass(PENDING);
  assert.deepEqual(await w.members(), []);
  assert.ok(numbersOf(events, "needs-resolution").includes(2));
  await w.db.close();
});

test("a member merged at another head than its car's leaves the car", async () => {
  const w = await world({ layers: [[1, 2]], hand: "squash", mirrorHead: "f".repeat(40) });
  const { events } = await w.pass();
  assert.equal(await w.remoteMain(), w.main);
  assert.deepEqual([await w.members(), numbersOf(events, "left-car")], [[[2]], [1]]);
  await w.db.close();
});

test("a red car with a member merged by hand is rebuilt without it, and nothing is ejected or asked of the merged PR", async () => {
  const w = await world({ layers: [[2, 1]], hand: "merge" });
  const { events } = await w.pass(FAILED);
  assert.deepEqual(await w.members(), [[2]]);
  assert.deepEqual(events.filter((e) => e.kind === "ejected" || e.kind === "needs-car-fix"), []);
  assert.ok(!w.calls.includes("rerun"));
  await w.db.close();
});

test("a merge by hand that goes in after the pass read the default branch costs the car nothing: the next pass lands it", async () => {
  // The merge is found by the landing's live read, or by the pass's own read of the mirror.
  for (const queued of [[1, 2], [2]]) {
    const w = await world({ layers: [[1, 2]], hand: "squash", queued });
    await w.pass(GREEN, PENDING, w.m0);
    assert.deepEqual([await w.remoteMain(), await w.members(), w.calls], [w.main, [[1, 2]], []], "the car waits as it is");
    // The item core read PR 2 meanwhile, without the CI facts this test leaves out: it stays queued.
    await w.db.prepare("UPDATE item_state SET merge_head = accepted_head, merge_mode = 'batch', merge_queued_at = ? WHERE number = 2").run(T0);
    await w.pass();
    assert.deepEqual([await w.show("main:a"), await w.show("main:b"), await w.recorded(), w.calls], [a("PR 1"), "PR 2\n", [2], []]);
    await w.db.close();
  }
});

test("a merge by hand rebuilds the car when it holds AutoCraft's own CI fix or resolution, which no landing of that PR would have reviewed", async () => {
  // The fix's row is gone, as it is once its PR merged.
  for (const o of [{ carFixes: [5] }, { resolved: true }]) {
    for (const queued of [[2], [1, 2]]) {
      const w = await world({ layers: [[1, 2]], hand: "merge", queued, ...o });
      await w.pass();
      assert.equal(await w.remoteMain(), w.main);
      assert.deepEqual(await w.members(), [[2]]);
      await w.db.close();
    }
  }
});

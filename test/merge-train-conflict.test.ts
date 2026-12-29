// Landing of the merge train when a car conflicts with the default branch, and its CI on a car's own pull request (src/merge/train/land.ts,
// ci.ts, pass.ts): a conflict above the bottom car waits while the cars below land, then is rebuilt on the default branch's head, once.
// Git is real (a bare cache pushing to a local bare repository standing in for GitHub); GitHub's reads and the car CI are faked.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { type Exec } from "../src/github/exec.ts";
import { EMPTY_TREE } from "../src/github/git.ts";
import type { CiFailure } from "../src/task/ci-logs.ts";
import { loadCars, loadTrain, openBurst, saveMainMark, updateCars } from "../src/data/merge/train.ts";
import { insertTask, moveTask } from "../src/data/task/index.ts";
import { runQueue } from "../src/merge/adapter.ts";
import { culpritAsk } from "../src/merge/train/culprit.ts";
import { land } from "../src/merge/train/land.ts";
import { trainPass } from "../src/merge/train/pass.ts";
import { CAR_FIX_NOTE, CONFLICT_NOTE, githubCarCi, PAUSED_NOTE, SILENT_NOTE } from "../src/merge/train/ci.ts";
import { rememberRequired } from "../src/merge/required-checks.ts";
import { madeWithOthers } from "../src/merge/train/resolve.ts";
import type { MergeEvent } from "../src/merge/train/events.ts";
import { buildCar, type BuildInput } from "../src/merge/train/build.ts";
import type { Car, CarCi, CarCiReading, Riding, TrainDeps, Waiting } from "../src/merge/train/types.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import { addCarFix } from "../src/data/landing/index.ts";
import { request } from "../src/commands/request.ts";
import { type Db } from "./helpers/raw-db.ts";
import { REPO, T0, world, queue, querier, fakeCi, type W, twoCars, merged, success, hold, pause } from "./helpers/train-land.ts";

/**
 * PRs 1 to 4 with real files, and an outside push `head` on m0 that conflicts with PR 2. Car 1 (PR 1) stands on m0; `stack` puts car 2
 * (PRs 2 and 3) on it. PR 4 waits in no car.
 */
async function conflictWorld() {
  const w = await world();
  const who = { name: "t", email: "t@example.com" };
  const files = async (f: Record<string, string>, ...parents: string[]): Promise<string> => {
    let rows = "";
    for (const [name, text] of Object.entries(f)) rows += `100644 blob ${(await w.git.must(["hash-object", "-w", "--stdin"], { input: text })).trim()}\t${name}\n`;
    return await w.git.mergeCommit((await w.git.must(["mktree"], { input: rows })).trim(), parents, "files", who, "1700000000 +0000");
  };
  const base = { a: "base\n", b: "base\n", c: "base\n", d: "base\n" };
  const m0 = await files(base);
  const head = await files({ ...base, a: "pushed\n" }, m0);
  const heads = new Map<number, string>();
  for (const [number, name] of [[1, "b"], [2, "a"], [3, "c"], [4, "d"]] as const) heads.set(number, await files({ ...base, [name]: `PR ${number}\n` }, m0));
  const waiting = await queue(w.db, [...heads].map(([number, h]) => ({ number, head: h })));
  /** An open car of `numbers` on `on`, in a stack whose root is m0. */
  const car = async (numbers: number[], on: string, below: number | null): Promise<{ id: number; tip: string }> => {
    const prs = numbers.map((number) => ({ number, head: heads.get(number)! }));
    const { tip } = await buildCar(w.git, { repo: REPO, base: on, prs, who, resolution: async () => null });
    const [c] = await openBurst(w.db, [{ repo: REPO, base: on, tip, below, root: m0, members: prs.map((p) => ({ ...p, resolved: false })), state: "open" }], T0, "test");
    await updateCars(w.db, REPO, [{ id: c!.id, at: T0, set: { pr: { number: 900 + numbers[0]!, url: `https://github.com/home-org/app/pull/${900 + numbers[0]!}` }, fork: "home-org/app", prAt: T0 } }]);
    return { id: c!.id, tip };
  };
  const one = await car([1], m0, null);
  await saveMainMark(w.db, REPO, { sha: m0, by: "train", at: T0 });
  await w.pushMain(head);
  const { ci, calls } = fakeCi();
  /** The merge checks onto `head` and the CI calls of the last pass. */
  const last = { checks: 0, calls };
  const exec: Exec = async (cmd, args, opts) => {
    if (args.includes("merge-tree") && args.includes(head)) last.checks++;
    return w.exec(cmd, args, opts);
  };
  /** The cars on which a required check never reports. */
  const unreported = new Set<number>();
  /** The cars whose pull request CI did not run, with a required check missing, while another check failed with test t1. */
  const untested = new Set<number>();
  /** The cars no check reported on, with whether GitHub finds that their PR conflicts with the default branch. */
  const noRun = new Map<number, boolean>();
  /** GitHub and the cars' CI: `green`, `red`: as `pass` says. */
  const depsOf = (green: number[], red: number[]): TrainDeps => ({
    exec, querier: querier(heads) as never, afterLanding: querier(heads) as never, now: () => new Date(Date.parse(T0) + 60 * 60_000), root: dirname(w.git.dir), mainHead: () => w.remoteMain(),
    permission: async () => ({ kind: "ok", permission: "write" }),
    ci: {
      ...ci, upToDate: async () => false, failing: async () => [{ id: "t1", check: "gate" }],
      read: async (c) => (noRun.has(c.id) ? { state: "none", runs: [], first: null, at: T0, ended: false, conflicts: noRun.get(c.id)! }
        : untested.has(c.id) ? { state: "failed", runs: [], first: { runId: 1, job: "gate", at: T0 }, at: T0, ended: false, unreported: ["build"], untested: true }
        : green.includes(c.id) ? { state: "green", runs: [], first: null, at: T0, ended: true }
        : red.includes(c.id) ? { state: "failed", runs: [], first: { runId: 1, job: "gate", at: T0 }, at: T0, ended: true }
          : unreported.has(c.id) ? { state: "pending", runs: [], first: null, at: T0, ended: false, unreported: ["gate"] }
          : { state: "pending", runs: [], first: null, at: T0, ended: false }),
    },
  });
  /** One pass; `green`: the cars whose CI is green, `red`: those whose CI ended red with test t1 only; the others still run. `paused`: PRs a merge pause holds; `riding`: the versions that ride after a push. */
  const pass = async (queued: number[], green: number[] = [], red: number[] = [], paused?: ReadonlyMap<number, string>, riding?: readonly Riding[]) => {
    last.checks = 0;
    calls.length = 0;
    const { events } = await trainPass(w.db, REPO, waiting.filter((x) => queued.includes(x.item.number)), { log: () => {}, ...(paused ? { paused } : {}), ...(riding ? { riding } : {}), failure: { rebuild: { build: buildCar, who } } }, depsOf(green, red));
    return events;
  };
  /** One pass over the queue, the pauses and the riding versions as the items store them, `green` as `pass` says. */
  const queuePass = async (green: number[] = []) => {
    const events: MergeEvent[] = [];
    await runQueue(w.db, REPO, { id: 1, resumes: 0 } as never, { train: depsOf(green, []), log: () => {}, failure: { rebuild: { build: buildCar, who } }, apply: async (e) => { events.push(e); } });
    return events;
  };
  const cars = async () => (await loadTrain(w.db, REPO)).cars.map((c) => ({ id: c.id, base: c.base, prs: c.members.map((m) => m.number) }));
  /** The default branch's CI at `sha` as the poll stored it, each head newer than the one before; a red head fails test t1. */
  let polls = 0;
  const mainCi = async (sha: string, state: "red" | "running" | "green") => {
    const at = new Date(Date.parse(T0) + ++polls * 1000).toISOString();
    const failed = state === "red";
    await w.db.prepare(`INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, committed_at, first_seen_at, state_changed_at, updated_at) VALUES ('app', ?, 'main', ?, ?, '[]', ?, ?, ?, ?)
      ON CONFLICT (repo, head_sha) DO UPDATE SET state = excluded.state`).run(sha, state, failed ? '[{"name":"gate"}]' : "[]", at, at, at, at);
    if (failed) await w.db.prepare("INSERT INTO main_ci_failures (repo, head_sha, state, keys, reason, read_at) VALUES ('app', ?, 'read', ?, NULL, ?)")
      .run(sha, JSON.stringify({ gate: { steps: [], tests: ["t1"], summary: null, bad: null, runId: 1 } }), T0);
  };
  /** PR `number` was pushed to since: its version in car `car` rides there, out of the queue. `redMain`: what it is to repair; `by`: who approved it. */
  const ride = async (o: { redMain?: Waiting["redMain"]; number?: number; car?: number; by?: string } = {}): Promise<Riding> => {
    const number = o.number ?? 1, car = o.car ?? one.id;
    const approved = { login: o.by ?? AUTO_RULE, at: T0, via: "auto" as const };
    const mark = { car, head: heads.get(number)!, at: T0, approved, since: T0, settled: [], outside: null, newer: [], listed: [], asked: [], fullReview: false };
    await w.db.prepare("UPDATE item_state SET approved_by = ?, merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL, merge_riding = ? WHERE repo = 'app' AND number = ?").run(approved.login, JSON.stringify(mark), number);
    return { ...waiting.find((x) => x.item.number === number)!, redMain: o.redMain ?? null, car, ride: mark };
  };
  return { w, files, base, m0, head, heads, one, car, stack: () => car([2, 3], one.tip, one.id), pass, queuePass, cars, last, mainCi, unreported, untested, noRun, ride };
}

test("a car above the bottom that conflicts with the default branch waits while the cars below keep their CI and land, then is rebuilt", async () => {
  const { w, head, one, stack, pass, cars, last } = await conflictWorld();
  await pass([1]);
  assert.deepEqual((await cars()).map((c) => c.id), [one.id], "the car merges onto the new head and stays");
  assert.equal((await loadTrain(w.db, REPO)).main?.sha, head);
  await pass([1]);
  assert.equal(last.checks, 0, "the same head and top tip are not checked again");

  const two = await stack();
  for (const [green, checked] of [[[], true], [[two.id], false]] as const) {
    await pass([1, 2, 3, 4], [...green]);
    assert.equal(last.checks > 0, checked, "the conflict is looked for once per head and top tip");
    assert.deepEqual((await cars()).map((c) => c.id), [one.id, two.id], "both cars stay, and PR 4 is not stacked on them");
    assert.deepEqual(last.calls, [], "no CI is started, cancelled or closed");
    assert.equal(await w.remoteMain(), head, "the conflicting car does not land, green or not");
  }

  const landing = await pass([1, 2, 3, 4], [one.id, two.id]);
  assert.deepEqual(landing.filter((e) => e.kind === "merged").map((e) => e.item.number), [1]);
  assert.deepEqual((await cars()).map((c) => c.id), [two.id]);
  const landed = await w.remoteMain();
  const rebuilt = await pass([2, 3, 4], [two.id]);
  const after = await cars();
  assert.ok(!after.some((c) => c.id === two.id));
  assert.deepEqual([after[0]!.base, after[0]!.prs], [landed, [3]], "rebuilt on the landed head without the PR that conflicts with it");
  assert.ok(rebuilt.some((e) => e.kind === "needs-resolution" && e.item.number === 2));
  await w.db.close();
});

test("a PR that leaves the bottom car while a car above it conflicts with the default branch rebuilds the train on that branch's head, triage or not", async () => {
  for (const triage of [false, true]) {
    const { w, head, one, stack, pass, cars } = await conflictWorld();
    const two = await stack();
    await pass([1, 2, 3]);
    assert.deepEqual((await cars()).map((c) => c.id), [one.id, two.id]);
    if (triage) await updateCars(w.db, REPO, [{ id: two.id, at: T0, set: { fixAt: T0, summary: `${CAR_FIX_NOTE}; it waits` } }]);
    await pass([2, 3]);
    assert.deepEqual((await cars()).map((c) => [c.base, c.prs]), [[head, [3]]]);
    await w.db.close();
  }
});

test("a car red only with what the default branch failed when it was built is rebuilt on that branch's head once its CI ended without it, and only once", async () => {
  for (const above of [false, true]) {
    const { w, m0, head, one, stack, pass, cars, mainCi } = await conflictWorld();
    const queued = above ? [1, 2, 3] : [1];
    if (above) await stack();
    await mainCi(m0, "red");
    await mainCi(head, "running");
    await pass(queued, [], [one.id]);
    await pass(queued, [], [one.id]);
    assert.equal((await cars())[0]!.id, one.id, "the head may still fail the same while its CI runs");

    await mainCi(head, "green");
    await pass(queued, [], [one.id]);
    const rebuilt = await cars();
    assert.deepEqual(rebuilt.map((c) => c.prs), above ? [[1], [3]] : [[1]], "the car above without the PR that conflicts with the head");
    assert.equal(rebuilt[0]!.base, head);
    const again = rebuilt[0]!.id;
    await pass(queued, [], [again]);
    await pass(queued, [], [again]);
    assert.equal((await cars())[0]!.id, again, "the same failure on the head is the car's own: it is not rebuilt for it again");
    await w.db.close();
  }
});

test("a car that conflicts with the default branch does not wait for a car below that is held up: the train is rebuilt on that branch's head", async () => {
  for (const why of ["pause", "unreported", "hold"] as const) {
    const { w, head, heads, one, stack, pass, cars, unreported } = await conflictWorld();
    const two = await stack();
    const paused = why === "pause" ? new Map([[1, heads.get(1)!]]) : undefined;
    if (paused) {
      await pass([2, 3], [], [], paused);
      assert.deepEqual((await cars()).map((c) => c.id), [one.id, two.id], "the pause may end before the paused car's CI does");
      await pass([], [one.id], [], heads);
      assert.deepEqual((await cars()).map((c) => c.id), [one.id, two.id], "with every PR paused a rebuild would start nothing");
    }
    if (why === "unreported") {
      unreported.add(one.id);
      await pass([1, 2, 3]);
    }
    if (why === "hold") {
      await updateCars(w.db, REPO, [{ id: one.id, at: T0, set: { firstFailedAt: "2026-12-01T09:00:00.000Z" } }]);
      await pass([], [], [], heads);
      assert.deepEqual((await cars()).map((c) => c.id), [one.id, two.id], "with every PR paused a rebuild would start nothing");
    }
    await pass(paused ? [2, 3] : [1, 2, 3], paused ? [one.id] : [], [], paused);
    assert.deepEqual((await cars()).map((c) => c.prs), paused ? [[3]] : [[1], [3]], why);
    assert.equal((await cars())[0]!.base, head);
    await w.db.close();
  }
});

test("a car that holds only an approved version pushed to since holds nothing up: a switch or a check that never reports ends the wait of a conflict above it, and a repaired default branch rebuilds it", async () => {
  for (const why of ["switch", "unreported", "repaired"] as const) {
    const { w, m0, head, heads, one, stack, pass, cars, mainCi, unreported, ride } = await conflictWorld();
    const riding = [await ride()];
    const others = new Map([[2, heads.get(2)!], [3, heads.get(3)!]]);
    let events: MergeEvent[];
    if (why === "repaired") {
      await mainCi(m0, "red");
      await mainCi(head, "green");
      events = await pass([], [], [one.id], undefined, riding);
    } else {
      const two = await stack();
      if (why === "unreported") unreported.add(one.id);
      await pass(why === "switch" ? [2, 3] : [], [], [], why === "switch" ? undefined : others, riding);
      assert.deepEqual((await cars()).map((c) => c.id), [one.id, two.id], "the push takes the version out of no car");
      if (why === "switch") await w.db.prepare("UPDATE tracked_repos SET merge_on = 0 WHERE name = ?").run(REPO);
      events = why === "switch" ? await pass([2, 3], [one.id], [], undefined, riding) : await pass([], [], [], others, riding);
    }
    // The rebuild leaves out a version a switch holds, as it leaves out a paused PR; any other goes along onto the new head.
    assert.equal(events.some((e) => e.kind === "left-car" && e.item.number === 1), why === "switch", why);
    assert.deepEqual((await cars()).map((c) => [c.base, c.prs]), [[head, [why === "switch" ? 3 : 1]]], why);
    assert.equal(await w.remoteMain(), head);
    await w.db.close();
  }
});

test("a car that holds only an approved version pushed to since, and whose CI does not run, does not land it and is rebuilt with it", async () => {
  for (const why of ["conflict", "conflict over", "bound", "other checks"] as const) {
    const { w, m0, head, one, pass, cars, mainCi, untested, noRun, ride } = await conflictWorld();
    const riding = [await ride()];
    // The default branch fails the same test, so the other checks alone would let the car land.
    await mainCi(m0, "red");
    await mainCi(head, "red");
    if (why === "other checks") {
      untested.add(one.id);
      const early = new Date(Date.parse(T0) + 55 * 60_000).toISOString();
      await updateCars(w.db, REPO, [{ id: one.id, at: T0, set: { prAt: early } }]);
      await pass([], [], [one.id], undefined, riding);
      assert.deepEqual((await cars()).map((c) => c.id), [one.id], "it waits for its CI until the report bound");
      assert.equal(await w.remoteMain(), head, "no pull request CI ran on the tip");
      await updateCars(w.db, REPO, [{ id: one.id, at: T0, set: { prAt: T0 } }]);
    } else noRun.set(one.id, why === "conflict");
    if (why === "conflict over") await updateCars(w.db, REPO, [{ id: one.id, at: T0, set: { summary: CONFLICT_NOTE } }]);
    const events = await pass([], [], [], undefined, riding);
    assert.ok(!events.some((e) => e.kind === "left-car"), why);
    const [car, ...more] = await cars();
    assert.deepEqual([car!.id === one.id, car!.prs, more, await w.remoteMain()], [false, [1], [], head], why);
    await w.db.close();
  }
});

/** Turns the repo's Merge switch or the global switch off or on. */
const flip = (db: Db, which: "repo" | "global", on: boolean) => (which === "repo"
  ? db.prepare("UPDATE tracked_repos SET merge_on = ? WHERE name = ?").run(on ? 1 : 0, REPO)
  : db.prepare("UPDATE settings SET value = ? WHERE key = 'pipeline_enabled'").run(on ? "1" : "0"));

test("with every PR held by a switch or a merge pause, approved versions pushed to since stay in their cars below a conflict, and land once the switch is on", async () => {
  for (const which of ["repo", "global"] as const) {
    const { w, head, heads, one, car, queuePass, cars, ride } = await conflictWorld();
    const two = await car([3, 4], one.tip, one.id);
    const three = await car([2], two.tip, two.id);
    for (const [number, on] of [[1, one], [3, two], [4, two]] as const) await ride({ number, car: on.id });
    await pause(w.db, 2, heads.get(2)!);
    await flip(w.db, which, false);
    const green = [one.id, two.id];
    for (let i = 0; i < 2; i++) assert.deepEqual(await queuePass(green), []);
    assert.deepEqual((await cars()).map((c) => c.id), [one.id, two.id, three.id], "a rebuild would end the cars and start none");
    assert.equal(await w.remoteMain(), head);

    await flip(w.db, which, true);
    const landed = (await queuePass(green)).filter((e) => e.kind === "merged" || (e.kind === "left-car" && e.landed)).map((e) => e.item.number);
    assert.deepEqual(landed.sort(), [1, 3, 4]);
    assert.notEqual(await w.remoteMain(), head);
    await w.db.close();
  }
});

test("a car whose CI does not start is not rebuilt while a switch holds its approved version and a merge pause the PRs above, and is once the switch is on", async () => {
  const { w, heads, one, car, queuePass, cars, noRun, ride } = await conflictWorld();
  const two = await car([3], one.tip, one.id);
  // Only PRs 1 and 3 are there: nothing waits in the queue.
  await w.db.prepare("DELETE FROM item_state WHERE number IN (2, 4)").run();
  await ride();
  await pause(w.db, 3, heads.get(3)!);
  noRun.set(one.id, false);
  await flip(w.db, "repo", false);
  for (let i = 0; i < 2; i++) await queuePass([two.id]);
  assert.deepEqual((await cars()).map((c) => c.id), [one.id, two.id]);
  await flip(w.db, "repo", true);
  await queuePass([two.id]);
  assert.deepEqual((await cars()).map((c) => [c.id === one.id, c.prs]), [[false, [1]]], "the version goes along into the rebuilt car");
  await w.db.close();
});

test("a switch does not hold an approved version a person approved", async () => {
  const { w, head, one, queuePass, ride } = await conflictWorld();
  await w.db.prepare("DELETE FROM item_state WHERE number <> 1").run();
  await ride({ by: "maint" });
  await flip(w.db, "repo", false);
  await queuePass([one.id]);
  assert.notEqual(await w.remoteMain(), head);
  await w.db.close();
});

test("a red-main PR's approved version that still fails what it is to repair does not land after a push either", async () => {
  for (const redMain of [null, [{ id: "t1", check: "gate" }]]) {
    const { w, m0, head, one, pass, mainCi, ride } = await conflictWorld();
    await mainCi(m0, "red");
    await mainCi(head, "red");
    await pass([], [], [one.id], undefined, [await ride({ redMain })]);
    assert.equal(await w.remoteMain() === head, redMain !== null);
    await w.db.close();
  }
});

test("a car whose CI has not run yet is not held up by its missing required check: a conflict above it does not rebuild it before the report bound", async () => {
  const { w, m0, head, one, stack, pass, cars, mainCi, untested } = await conflictWorld();
  const two = await stack();
  await mainCi(m0, "red");
  untested.add(one.id);
  await updateCars(w.db, REPO, [{ id: one.id, at: T0, set: { prAt: new Date(Date.parse(T0) + 55 * 60_000).toISOString() } }]);
  await pass([1, 2, 3]);
  assert.deepEqual((await cars()).map((c) => c.id), [one.id, two.id]);
  await updateCars(w.db, REPO, [{ id: one.id, at: T0, set: { prAt: T0 } }]);
  await pass([1, 2, 3]);
  assert.equal((await cars())[0]!.base, head, "at the bound its rebuild goes on the default branch's head, which ends the conflict too");
  await w.db.close();
});

test("a car whose CI could not start because it conflicts with the default branch is rebuilt, not failed, when a later head ends the conflict past its report bound", async () => {
  const { w, files, base, head, one, stack, pass, cars, noRun } = await conflictWorld();
  const two = await stack();
  await w.db.prepare("UPDATE merge_batches SET silent_rebuilt = 1 WHERE id = ?").run(two.id);
  noRun.set(two.id, false);
  const row = async () => (await loadTrain(w.db, REPO)).cars[1]!;
  await pass([1, 2, 3]);
  const noted = await row();
  assert.equal(noted.id, two.id);
  assert.ok(noted.summary?.startsWith(CONFLICT_NOTE), "the car says why no CI runs on it");
  // Another wait's note stands.
  await updateCars(w.db, REPO, [{ id: two.id, at: T0, set: { summary: `${PAUSED_NOTE} (car)` } }]);
  await pass([1, 2, 3]);
  assert.ok((await row()).summary?.startsWith(PAUSED_NOTE));
  await updateCars(w.db, REPO, [{ id: two.id, at: T0, set: { summary: noted.summary } }]);

  await w.pushMain(await files(base, head));
  const events = await pass([1, 2, 3]);
  assert.ok(!events.some((e) => e.kind === "ejected" || e.kind === "left-car"));
  const after = await cars();
  assert.deepEqual(after.map((c) => c.prs), [[1], [2, 3]]);
  assert.equal(after[0]!.id, one.id, "the car below keeps its CI");
  assert.notEqual(after[1]!.id, two.id);
  assert.equal((await row()).silentRebuilt, false, "this is not its one rebuild at the report bound");
  await w.db.close();
});

test("a car whose CI did not start is not rebuilt while a merge pause holds every PR, and is once the pause ends", async () => {
  for (const conflicts of [true, false]) {
    const { w, head, heads, one, pass, cars, noRun } = await conflictWorld();
    noRun.set(one.id, conflicts);
    for (let i = 0; i < 2; i++) await pass([], [], [], heads);
    assert.deepEqual((await cars()).map((c) => c.id), [one.id], "a rebuild would end the car and start none");
    await pass([1]);
    const [car, ...rest] = (await loadTrain(w.db, REPO)).cars;
    assert.deepEqual([car!.members.map((m) => m.number), rest.length], [[1], 0]);
    assert.notEqual(car!.id, one.id);
    assert.deepEqual([car!.base === head, car!.silentRebuilt], [conflicts, !conflicts]);
    await w.db.close();
  }
});

test("a car whose CI did not start does not fail at its second report bound while a merge pause holds every PR, and does once the pause ends", async () => {
  const { w, heads, one, pass, cars, noRun } = await conflictWorld();
  await w.db.prepare("UPDATE merge_batches SET silent_rebuilt = 1 WHERE id = ?").run(one.id);
  noRun.set(one.id, false);
  const row = async () => (await loadCars(w.db, [one.id])).get(one.id)!;
  for (let i = 0; i < 2; i++) await pass([], [], [], heads);
  assert.deepEqual([(await cars()).map((c) => c.id), (await row()).firstFailedAt], [[one.id], null], "it waits for the pause to end");
  await pass([1]);
  assert.equal((await row()).ciReruns, 1, "handled as a failed car of one");
  await w.db.close();
});

test("a car paused for a red car's triage does not fail at its report bound, and runs its CI on a new PR once the triage ended", async () => {
  const { w, m0, heads, one, car, pass, cars, noRun } = await conflictWorld();
  const two = await car([3], one.tip, one.id);
  await w.db.prepare("UPDATE merge_batches SET silent_rebuilt = 1 WHERE id = ?").run(two.id);
  // No CI ran on it when it was paused.
  noRun.set(two.id, false);
  const at = "2026-12-01T10:30:00.000Z";
  const task = await insertTask(w.db, { item: { repo: REPO, number: 1 }, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger: { carFix: { car: one.id, tip: one.tip, base: m0, prs: [1] } }, requestedBy: null, headAtStart: heads.get(1)! }, at);
  await updateCars(w.db, REPO, [
    { id: one.id, at, set: { fixAt: at, fixTask: task.id, summary: `${CAR_FIX_NOTE}; it waits` } },
    { id: two.id, at, set: { summary: `${PAUSED_NOTE} (car)` } },
  ]);
  await pass([1, 3], [], [one.id]);
  const paused = (await loadCars(w.db, [two.id])).get(two.id)!;
  assert.deepEqual([(await cars()).map((c) => c.id), paused.firstFailedAt], [[one.id, two.id], null], "it waits for the triage");

  await moveTask(w.db, task.id, ["queued"], { state: "done", at, outcome: "nothing-to-do", result: { summary: "a flake", carTriage: { verdict: "flake", culprits: [], why: "the runner ran out of disk", ran: null } } });
  const events = await pass([1, 3], [], [one.id]);
  assert.ok(!events.some((e) => e.kind === "ejected" || e.kind === "left-car"));
  const [below, above] = (await loadTrain(w.db, REPO)).cars;
  assert.equal(below!.id, one.id);
  assert.deepEqual([above!.members.map((m) => m.number), above!.parentId, above!.silentRebuilt], [[3], two.id, false], "it is back, with its one rebuild at the bound still to come");
  assert.notEqual(above!.pr?.number, paused.pr!.number, "on a new PR, since nothing starts CI on one that did not change");
  await w.db.close();
});

test("a car red for longer than the Red car hold that lands in this pass is not rebuilt for a conflict above it", async () => {
  const { w, m0, head, one, stack, pass, cars, mainCi } = await conflictWorld();
  const two = await stack();
  await mainCi(m0, "red");
  await mainCi(head, "red");
  await updateCars(w.db, REPO, [{ id: one.id, at: T0, set: { firstFailedAt: "2026-12-01T09:00:00.000Z" } }]);
  const events = await pass([1, 2, 3], [], [one.id]);
  assert.deepEqual(events.filter((e) => e.kind === "merged").map((e) => e.item.number), [1]);
  assert.deepEqual((await cars()).map((c) => c.id), [two.id]);
  await w.db.close();
});

test("a default branch repaired and then moved at every pass, faster than its CI, gets one rebuild of the car that waits for the repair", async () => {
  const { w, files, base, m0, head, heads, one, pass, cars, mainCi } = await conflictWorld();
  await mainCi(m0, "red");
  await mainCi(head, "green");
  await pass([], [], [one.id], heads);
  assert.equal((await cars())[0]!.id, one.id, "with every PR paused a rebuild would only end the car");
  const seen = new Set<number>();
  let main = head;
  for (let i = 0; i < 4; i++) {
    main = await files({ ...base, a: "pushed\n", d: `move ${i}\n` }, main);
    await w.pushMain(main);
    await mainCi(main, "running");
    if (i === 0) {
      // Red with another failure while its other checks still run: it says nothing of the repair, and the repaired head below it does.
      await w.db.prepare("UPDATE main_ci SET state = 'red', checks = ? WHERE head_sha = ?").run(JSON.stringify([{ name: "lint", state: "failure", url: null }, { name: "gate", state: "pending", url: null }]), main);
      await w.db.prepare("INSERT INTO main_ci_failures (repo, head_sha, state, keys, reason, read_at) VALUES (?, ?, 'read', ?, NULL, ?)").run(REPO, main, JSON.stringify({ lint: { steps: [], tests: ["t9"], summary: null, bad: null, runId: 2 } }), T0);
    }
    await pass([1], [], [one.id]);
    const [car, ...rest] = await cars();
    assert.deepEqual([car!.prs, rest.length], [[1], 0]);
    if (i === 0) assert.equal(car!.base, main, "rebuilt on the newest head");
    seen.add(car!.id);
  }
  assert.deepEqual([seen.size, seen.has(one.id)], [1, false]);
  await w.db.close();
});

test("a triage's fix of the bottom car is in its rebuild while a car above conflicts with the default branch, and no car is stacked on the rebuilt cars in that pass", async () => {
  const { w, files, base, m0, heads, one, stack, pass, cars } = await conflictWorld();
  await stack();
  await pass([1, 2, 3, 4]);
  const at = "2026-12-01T10:30:00.000Z";
  const task = await insertTask(w.db, { item: { repo: REPO, number: 1 }, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger: { carFix: { car: one.id, tip: one.tip, base: m0, prs: [1] } }, requestedBy: null, headAtStart: heads.get(1)! }, at);
  await moveTask(w.db, task.id, ["queued"], { state: "done", at, outcome: "pushed", result: { summary: "fixed" } });
  await addCarFix(w.db, REPO, { number: 1, head: heads.get(1)!, base: m0, tip: one.tip, commit: await files({ ...base, b: "PR 1 fixed\n" }, m0), jobs: ["gate"], remote: null, branch: null, car: one.id, at, taskId: task.id });
  await updateCars(w.db, REPO, [{ id: one.id, at, set: { fixAt: at, fixTask: task.id, summary: `${CAR_FIX_NOTE}; it waits` } }]);
  await pass([1, 2, 3, 4], [], [one.id]);
  const after = (await loadTrain(w.db, REPO)).cars;
  assert.deepEqual(after.map((c) => c.members.map((m) => m.number)), [[1], [2, 3]], "PR 4 is not stacked on the conflicting car");
  assert.notEqual(after[0]!.id, one.id);
  assert.equal(await w.git.must(["show", `${after[0]!.tip}:b`]), "PR 1 fixed\n");
  await pass([1, 2, 3, 4]);
  assert.deepEqual((await cars()).map((c) => c.id), after.map((c) => c.id), "the conflict is found again, and the fixed car keeps its CI");
  await w.db.close();
});

test("a triage's fix does not go with a car whose approved version was pushed to since: the version stays in its car, and the car does not wait for the fix", async () => {
  for (const pushed of [3, 4]) {
    const { w, files, base, heads, one, car, pass, cars, ride } = await conflictWorld();
    const two = await car([3, 4], one.tip, one.id);
    const on = (await w.git.must(["rev-parse", `${two.tip}^1`])).trim();
    const at = "2026-12-01T10:30:00.000Z";
    const task = await insertTask(w.db, { item: { repo: REPO, number: 4 }, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger: { carFix: { car: two.id, tip: two.tip, base: on, prs: [3, 4] } }, requestedBy: null, headAtStart: heads.get(4)! }, at);
    await moveTask(w.db, task.id, ["queued"], { state: "done", at, outcome: "pushed", result: { summary: "fixed" } });
    const commit = await files({ ...base, b: "PR 1\n", c: "PR 3\n", d: "PR 4 fixed\n" }, on);
    await addCarFix(w.db, REPO, { number: 4, head: heads.get(4)!, base: on, tip: two.tip, commit, jobs: ["gate"], remote: null, branch: null, car: two.id, at, taskId: task.id });
    await updateCars(w.db, REPO, [{ id: two.id, at, set: { fixAt: at, fixTask: task.id, summary: `${CAR_FIX_NOTE}; it waits` } }]);

    const events = await pass([1, 3, 4].filter((n) => n !== pushed), [], [two.id], undefined, [await ride({ number: pushed, car: two.id })]);
    const train = (await loadTrain(w.db, REPO)).cars;
    if (pushed === 3) {
      assert.deepEqual((await cars()).map((c) => c.prs), [[1], [3, 4]]);
      assert.ok(!events.some((e) => e.kind === "left-car"), "no PR leaves");
      assert.equal(await w.git.must(["show", `${train[1]!.tip}:d`]), "PR 4\n", "without the fix");
    }
    const holds = train.find((c) => c.members.some((m) => m.number === 4)) ?? train.find((c) => c.id === two.id);
    assert.ok(!holds?.summary?.startsWith(CAR_FIX_NOTE), `it does not wait for the fix: ${holds?.summary}`);
    await w.db.close();
  }
});

test("once the PR that conflicts with the default branch leaves the queue, its car is rebuilt without it on the car below, which keeps its CI", async () => {
  const { one, stack, pass, cars, w } = await conflictWorld();
  await stack();
  await pass([1, 2, 3]);
  await pass([1, 3]);
  const after = await cars();
  assert.deepEqual(after.map((c) => [c.base, c.prs]), [[after[0]!.base, [1]], [one.tip, [3]]]);
  assert.equal(after[0]!.id, one.id);
  const landing = await pass([1, 3], after.map((c) => c.id));
  assert.deepEqual(landing.filter((e) => e.kind === "merged").map((e) => e.item.number).sort(), [1, 3], "nothing conflicts any more");
  await w.db.close();
});

test("a car whose PR GitHub finds in conflict, so no CI starts, waits for the cars below, and is rebuilt on the default branch's head as the bottom car", async () => {
  const w = await world();
  const { m0, cars, waiting, heads } = await twoCars(w);
  // AutoCraft's own merge of both cars onto the new head is clean: only GitHub finds a conflict.
  const head = await w.commit("someone else's push", m0);
  await w.pushMain(head);
  const { ci, calls } = fakeCi();
  const build = async (_git: unknown, input: BuildInput) => {
    const tip = await w.commit(`car on ${input.base.slice(0, 7)}`, input.base, ...input.prs.map((p) => p.head));
    return { tip, merged: input.prs.map((p) => ({ number: p.number, head: p.head, commit: tip, resolved: false })), unresolved: [], later: [] };
  };
  const running = { state: "pending" as const, runs: [], first: null, at: T0, ended: false };
  const stuck = { ...running, state: "none" as const, untested: true as const, conflicts: true };
  let reading: (id: number) => CarCiReading = () => running;
  const pass = async () => {
    const r = await trainPass(w.db, REPO, waiting, { log: () => {}, failure: { rebuild: { build: build as never, who: { name: "t", email: "t@example.com" } } } }, {
      exec: w.exec, querier: querier(heads) as never, now: () => new Date(Date.parse(T0) + 60_000), root: dirname(w.git.dir), mainHead: () => w.remoteMain(),
      ci: { ...ci, upToDate: async () => false, read: async (car) => reading(car.id) },
    });
    assert.ok(!r.events.some((e) => e.kind === "ejected" || e.kind === "left-car"), "no PR is blamed or leaves");
    return (await loadTrain(w.db, REPO)).cars;
  };
  const [a, b] = cars;
  reading = (id) => (id === b!.id ? stuck : running);
  const waits = await pass();
  assert.deepEqual(waits.map((c) => c.id), [a!.id, b!.id], "the upper car waits and the car below keeps its CI");
  assert.ok(waits[1]!.summary?.startsWith(CONFLICT_NOTE));

  // The conflict is gone before the cars below landed: the car's CI starts on a new PR, at once.
  reading = (id) => (id === b!.id ? { ...stuck, conflicts: false } : running);
  const restarted = await pass();
  assert.equal(restarted[0]!.id, a!.id);
  assert.notEqual(restarted[1]!.id, b!.id);
  assert.ok(calls.some((c) => c.op === "close" && c.car === b!.id), "the PR no CI started on is closed");

  reading = (id) => (id === a!.id ? stuck : running);
  const rebuilt = await pass();
  assert.equal(rebuilt[0]!.base, head, "the bottom car is rebuilt on the default branch's head");
  assert.deepEqual(rebuilt.flatMap((c) => c.members.map((m) => m.number)).sort(), [1, 2]);
  assert.ok(rebuilt.every((c) => c.state === "open"), "and its CI starts in the same pass");
  reading = () => stuck;
  assert.deepEqual((await pass()).map((c) => c.id), rebuilt.map((c) => c.id), "a car on the head cannot conflict with it: it is not rebuilt again");
  await w.db.close();
});

/**
 * `n` stacked open cars of one PR each, read by the real CI side, on a default branch whose head has `workflow` as its one workflow file
 * (none when null). `gh` is what GitHub shows: a review bot's check on every commit, each integration PR, and the workflow runs: by
 * default those GitHub starts (`started`: tips with a run) when a PR that merges opens or gets a new head, while `actions` is on. `asMain`: the bot's failure is one the default branch has too; else whether it is new is not known.
 */
async function realCi(w: W, workflow: string | null, required: readonly string[] = [], n = 2) {
  const m0 = await w.commit("base");
  await saveMainMark(w.db, REPO, { sha: m0, by: "train", at: T0 });
  // The same base and heads give the same commit, as the car builder's do.
  const merge = (base: string, prs: readonly { number: number; head: string }[]) => w.commit(`Merge ${prs.map((p) => `#${p.number}`).join()}`, base, ...prs.map((p) => p.head));
  const prs: { number: number; head: string }[] = [], tips = [m0];
  for (let i = 1; i <= n; i++) {
    prs.push({ number: i, head: await w.commit(`pr ${i}`, m0) });
    tips.push(await merge(tips[i - 1]!, [prs[i - 1]!]));
  }
  const cars = await openBurst(w.db, prs.map((p, i) => ({ repo: REPO, base: tips[i]!, tip: tips[i + 1]!, below: null, root: m0, members: [{ ...p, resolved: false }], state: "open" as const })), T0, "test");
  await updateCars(w.db, REPO, cars.map((c, i) => ({ id: c.id, at: T0, set: { pr: { number: 901 + i, url: `https://github.com/home-org/app/pull/${901 + i}` }, fork: "home-org/app", prAt: T0 } })));
  const waiting = await queue(w.db, prs);
  const heads = new Map(prs.map((p) => [p.number, p.head]));
  let tree = EMPTY_TREE;
  if (workflow !== null) {
    const blob = (await w.git.must(["hash-object", "-w", "--stdin"], { input: workflow })).trim();
    tree = (await w.git.must(["mktree"], { input: `100644 blob ${blob}\tci.yml\n` })).trim();
    for (const dir of ["workflows", ".github"]) tree = (await w.git.must(["mktree"], { input: `040000 tree ${tree}\t${dir}\n` })).trim();
  }
  const head = await w.git.mergeCommit(tree, [m0], "someone else's push", { name: "t", email: "t@example.com" }, "1700000000 +0000");
  await w.pushMain(head);
  const started = new Set<string>();
  const gh = {
    bot: "success" as string | null, asMain: false, actions: true, now: Date.parse(T0) + 60_000, started,
    runs: (tip: string): object[] => (started.has(tip) ? [{ status: "in_progress", conclusion: null }] : []),
    pr: (_number: number): { state?: string; mergeable: boolean | null } => ({ mergeable: true }),
  };
  const open = new Map(cars.map((c, i) => [c.branch, { number: 901 + i, tip: c.tip }]));
  const ok = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
  const exec: Exec = async (cmd, args, opts) => {
    if (cmd !== "gh" || args[1] === "user") return w.exec(cmd, args, opts);
    const path = args[1] ?? "";
    const tip = /head_sha=([0-9a-f]{40})/.exec(path)?.[1];
    if (tip) return ok({ workflow_runs: gh.runs(tip).map((r) => ({ id: 1, name: "CI", workflow_id: 1, event: "pull_request", head_sha: tip, created_at: T0, ...r })) });
    if (path.includes("/jobs?")) return ok({ jobs: [] });
    if (path.includes("/check-runs?")) return ok({ check_runs: [{ name: "Review bot", status: gh.bot ? "completed" : "in_progress", conclusion: gh.bot, completed_at: gh.bot ? T0 : null }] });
    if (path.endsWith("/status")) return ok({ statuses: [] });
    if (path.includes("/rules/branches/")) return ok([{ type: "required_status_checks", parameters: { required_status_checks: required.map((context) => ({ context })) } }]);
    const pr = Number(/\/pulls\/(\d+)$/.exec(path)?.[1]);
    if (pr) return ok({ head: { sha: [...open.values()].find((p) => p.number === pr)?.tip }, ...gh.pr(pr) });
    return { code: 1, stdout: "", stderr: "HTTP 404: Not Found" };
  };
  const build = async (_git: unknown, input: BuildInput) => {
    const tip = await merge(input.base, input.prs);
    return { tip, merged: input.prs.map((p) => ({ number: p.number, head: p.head, commit: tip, resolved: false })), unresolved: [], later: [] };
  };
  // The rules of an earlier test's repo of the same name are not remembered.
  rememberRequired(REPO, 0, null);
  const deps = { exec, querier: querier(heads) as never, afterLanding: querier(heads) as never, now: () => new Date(gh.now), root: dirname(w.git.dir), mainHead: () => w.remoteMain() };
  const real = githubCarCi(w.db, deps, { log: () => {} });
  let next = 950;
  const start: CarCi["start"] = async (car) => {
    const had = open.get(car.branch);
    const pr = { number: had?.number ?? next++, tip: car.tip };
    if (had?.tip !== car.tip && gh.actions && gh.pr(pr.number).mergeable) started.add(car.tip);
    open.set(car.branch, pr);
    return { ok: true, pr: { number: pr.number, url: `https://github.com/home-org/app/pull/${pr.number}` }, fork: "home-org/app", at: new Date(gh.now).toISOString() };
  };
  const pass = async () => {
    const r = await trainPass(w.db, REPO, waiting, { log: () => {}, failure: { culprit: null, readLog: async () => null, ...(gh.asMain ? { newFailuresOf: async () => [] } : {}), rebuild: { build: build as never, who: { name: "t", email: "t@example.com" } } } }, {
      // No car can have its failed jobs rerun: nothing ran.
      ...deps, ci: { ...fakeCi().ci, start, rerunFailed: async () => "used", upToDate: async () => false, read: real.read, readAll: real.readAll!, tipGreen: real.tipGreen },
    });
    const of = (kind: MergeEvent["kind"]) => r.events.flatMap((e) => (e.kind === kind && "item" in e ? [e.item.number] : [])).sort();
    return { merged: of("merged"), ejected: of("ejected"), cars: (await loadTrain(w.db, REPO)).cars, idle: !!r.idle };
  };
  return { gh, pass, cars, heads, head, green: (tip: string) => real.tipGreen(REPO, tip, head) };
}
const CI_FILE = "name: CI\non:\n  pull_request:\njobs: {}\n";

test("a tip only a review bot passed does not land before its pull request CI ran, also when GitHub says its PR merges", async () => {
  const w = await world();
  const { gh, pass, cars, heads, head, green } = await realCi(w, CI_FILE);
  for (const mergeable of [null, true]) {
    gh.pr = () => ({ mergeable });
    const r = await pass();
    assert.deepEqual([r.merged, r.cars.map((c) => c.id)], [[], cars.map((c) => c.id)], "the cars wait as they are");
    assert.ok(r.cars.every((c) => c.summary?.startsWith(SILENT_NOTE)), "under the CI report bound");
  }
  for (const other of [{ status: "completed", conclusion: "skipped" }, { event: "dynamic", status: "completed", conclusion: "success" }]) {
    gh.runs = () => [other];
    assert.deepEqual((await pass()).merged, [], "a skipped run and a code scan's are not its CI");
  }
  assert.equal(await w.remoteMain(), head);
  gh.runs = () => [];
  assert.equal((await green(heads.get(1)!)).green, false, "nor does a lone PR");
  gh.runs = () => [{ status: "completed", conclusion: "success" }];
  assert.deepEqual((await pass()).merged, [1, 2]);
  await w.db.close();
});

test("in a repo with no pull request workflow a car lands on its other checks, and by AutoCraft's own build when they were all skipped", async () => {
  for (const [workflow, bot] of [[null, "success"], [null, "skipped"], ["on:\n  push:\n    branches: [main]\n", "success"]] as const) {
    const w = await world();
    const { gh, pass, heads, green } = await realCi(w, workflow);
    gh.bot = bot;
    assert.equal((await green(heads.get(1)!)).green, bot === "success");
    assert.deepEqual((await pass()).merged, [1, 2], `${workflow ? "a push workflow" : "no workflow"}, bot ${bot}`);
    await w.db.close();
  }
});

test("a car whose conflict GitHub works out again keeps its note, and once its PR merges it is rebuilt on a new PR, which is not its one silent rebuild", async () => {
  for (const [bot, required] of [["skipped", []], ["success", ["test"]]] as const) {
    const w = await world();
    const { gh, pass, cars } = await realCi(w, CI_FILE, [...required]);
    gh.bot = bot;
    // Past the CI report bound: only the note tells the car from one no check reported on.
    gh.now = Date.parse(T0) + 5 * 3_600_000;
    const lower = cars[0]!.tip;
    gh.runs = (tip) => (tip === lower ? [{ status: "in_progress", conclusion: null }] : []);
    for (const mergeable of [false, null]) {
      gh.pr = () => ({ mergeable });
      const r = await pass();
      assert.deepEqual(r.cars.map((c) => c.id), cars.map((c) => c.id));
      assert.ok(r.cars[1]!.summary?.startsWith(CONFLICT_NOTE), `mergeable ${mergeable}`);
      if (mergeable === null) assert.equal(r.idle, false, "the next pass asks again");
    }
    gh.pr = () => ({ mergeable: true });
    const { cars: [a, b], merged } = await pass();
    assert.equal(a!.id, cars[0]!.id);
    assert.ok(b!.id !== cars[1]!.id && b!.pr!.number !== 902, "the car is rebuilt on a new PR");
    assert.equal(b!.silentRebuilt, false);
    // The rebuilt tip can be the same commit, with the bot's old result on it.
    assert.deepEqual([merged, (await pass()).merged], [[], []], "and does not land before its CI ran");
    await w.db.close();
  }
});

test("when the conflict of several cars is gone, each gets a new PR and its CI, and none has used its one silent rebuild", async () => {
  for (const required of [[], ["test"]]) {
    const w = await world();
    const { gh, pass, cars } = await realCi(w, CI_FILE, required, 4);
    gh.started.add(cars[0]!.tip);
    gh.pr = () => ({ mergeable: false });
    assert.ok((await pass()).cars.slice(1).every((c) => c.summary?.startsWith(CONFLICT_NOTE)));
    gh.pr = () => ({ mergeable: true });
    const after = (await pass()).cars;
    assert.deepEqual(after.map((c) => c.tip), cars.map((c) => c.tip), "nothing changed in the cars, so only a new PR starts their CI");
    assert.equal(after[0]!.id, cars[0]!.id);
    assert.ok(after.every((c) => gh.started.has(c.tip) && !c.silentRebuilt), required.join());
    await w.db.close();
  }
});

test("a car whose CI never starts is rebuilt once at the report bound and fails at the next, whatever other checks say", async () => {
  // The bot passed, failed (as on the default branch, or not known), never ended, or a required check is missing.
  for (const [bot, required, asMain] of [["success", []], ["skipped", []], ["failure", []], ["failure", [], true], [null, []], ["success", ["test"]], ["failure", ["test"], true]] as const) {
    const w = await world();
    const { gh, pass, cars } = await realCi(w, CI_FILE, required);
    const what = `bot ${bot}${asMain ? " as main" : ""}, required ${required.join() || "none"}`;
    gh.asMain = !!asMain;
    gh.bot = bot;
    gh.actions = false;
    const waits = (await pass()).cars;
    assert.deepEqual(waits.map((c) => c.id), cars.map((c) => c.id), what);
    assert.ok(waits[0]!.summary?.startsWith(SILENT_NOTE), what);
    gh.now += 5 * 3_600_000;
    const again = (await pass()).cars;
    assert.ok(again.every((c) => c.silentRebuilt && c.pr!.number >= 950), `${what}: rebuilt on new PRs`);
    const out = new Set<number>();
    for (let i = 0; i < 12 && out.size < 2; i++) {
      gh.now += 5 * 3_600_000;
      const r = await pass();
      assert.deepEqual(r.merged, [], what);
      for (const n of r.ejected) out.add(n);
    }
    assert.ok(out.has(1), `${what}: the car fails`);
    await w.db.close();
  }
});

test("a car whose conflict GitHub never works out again is rebuilt on a new PR once the report bound is over", async () => {
  const w = await world();
  const { gh, pass, cars } = await realCi(w, CI_FILE);
  gh.started.add(cars[0]!.tip);
  gh.pr = () => ({ mergeable: false });
  await pass();
  gh.pr = () => ({ mergeable: null });
  gh.now += 5 * 3_600_000;
  assert.equal((await pass()).cars[1]!.id, cars[1]!.id, "the bound counts from when the answer went away");
  gh.now += 5 * 3_600_000;
  const b = (await pass()).cars[1]!;
  assert.ok(b.id !== cars[1]!.id && b.pr!.number >= 950);
  await w.db.close();
});

test("a car GitHub keeps finding in conflict, also on the default branch's head, is not rebuilt for ever: it fails", async () => {
  const w = await world();
  const { gh, pass, head } = await realCi(w, CI_FILE);
  gh.pr = () => ({ mergeable: false });
  assert.equal((await pass()).cars[0]!.base, head);
  const out: number[] = [];
  for (let i = 0; i < 6 && !out.length; i++) {
    gh.now += 5 * 3_600_000;
    out.push(...(await pass()).ejected);
  }
  assert.deepEqual(out, [1]);
  await w.db.close();
});

test("a car whose integration PR was closed before its CI ran waits under the CI report bound and is then rebuilt once", async () => {
  const w = await world();
  const { gh, pass, cars } = await realCi(w, CI_FILE);
  gh.pr = () => ({ state: "closed", mergeable: null });
  assert.ok((await pass()).cars.every((c) => c.summary?.startsWith(SILENT_NOTE)), "the car says what it waits for");
  gh.now = Date.parse(T0) + 5 * 3_600_000;
  const r = await pass();
  assert.deepEqual(r.merged, []);
  assert.ok(r.cars[0]!.id !== cars[0]!.id && r.cars[0]!.silentRebuilt, "rebuilt at the bound");
  await w.db.close();
});

test("a car fix applies only on the commits it was made on", async () => {
  const w = await world();
  const m0 = await w.commit("base");
  const [p1, p2, p3] = [await w.commit("pr 1", m0), await w.commit("pr 2", m0), await w.commit("pr 3", m0)];
  /** A fix of PR 2 in a car of PRs 1 and 2 on `base`, with a repin between them. */
  const fixOn = async (base: string) => await w.commit("fix", await w.commit("Merge #2", await w.commit("Repin up to 1234567", await w.commit("Merge #1", base, p1)), p2));
  const refused = async (commit: string, base: string) => await madeWithOthers(w.git, { commit, head: p2, remote: null, branch: null }, base);
  const car = await w.commit("Merge #1 again", await w.commit("Merge #3", m0, p3), p1);
  const fix = await fixOn(m0);
  assert.equal(await refused(fix, car), null);
  assert.equal(await refused(fix, await w.commit("Merge #1", m0, await w.commit("pr 1 grew", p1))), null, "a new head on top of the old one holds it");
  assert.ok(await refused(fix, await w.commit("Merge #1", m0, await w.commit("pr 1 rewritten", m0))), "a new head without the old one does not");

  const direct = await w.commit("pushed to main", m0);
  assert.equal(await refused(await fixOn(direct), await w.commit("Merge #1", direct, p1)), null);
  assert.ok(await refused(await fixOn(direct), car), "a commit the default branch no longer has");

  const gone = "1".repeat(40);
  const text = (await w.git.must(["cat-file", "commit", fix])).replace(/^parent .*$/m, `parent ${gone}`);
  const broken = (await w.git.must(["hash-object", "-t", "commit", "-w", "--stdin"], { input: text })).trim();
  assert.ok(await refused(broken, car), "a history the cache does not hold");
  assert.ok(await refused(gone, car), "a fix commit the cache does not hold");
  await w.db.close();
});

test("the culprit read gets each PR's own diff from the clone", async () => {
  const w = await world();
  const commitOf = async (text: string, ...parents: string[]): Promise<string> => {
    const dir = dirname(w.git.dir);
    writeFileSync(join(dir, "a.txt"), text);
    const blob = (await w.git.must(["hash-object", "-w", "--no-filters", join(dir, "a.txt")])).trim();
    const index = { env: { GIT_INDEX_FILE: join(dir, `index-${text.trim()}`) } };
    await w.git.must(["update-index", "--add", "--cacheinfo", `100644,${blob},a.txt`], index);
    const tree = (await w.git.must(["write-tree"], index)).trim();
    const who = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
    return (await w.git.must(["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", text], { env: who })).trim();
  };
  const base = await commitOf("old\n");
  const head = await commitOf("new\n", base);
  const car = { id: 1, repo: REPO, base, tip: head, members: [{ number: 1, head }] } as unknown as Car;
  const failure = { head, checks: [{ name: "ci", steps: [{ job: "ci", step: "test", tail: "test a ... FAILED" }] }] } as unknown as CiFailure;
  const ask = await culpritAsk(w.db, w.git, car, [], new Map([[1, failure]]));
  assert.deepEqual(ask?.prs.map((p) => p.files), [["a.txt"]]);
  assert.match(ask!.prs[0]!.diff, /-old\n\+new/);
});


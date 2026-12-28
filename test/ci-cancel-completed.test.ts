// A cancel of a workflow run that ended between the read and the cancel (GitHub: HTTP 409, "... that is completed" or "... that is
// not in progress"), or that GitHub has not queued yet ("... that has not been queued yet"), counts as done rather than a failed
// write (src/github/write.ts cancelRun), for a CI restart and for the cleanup of an ended car; every other refusal still fails.
// A run of an ended car that its cancel does not end is force-cancelled by a later merge pass (src/merge/train/ci.ts endRuns).
import assert from "node:assert/strict";
import { test } from "node:test";
import { guardCoreRuns, guardRepo } from "../src/github/guard.ts";
import { ghCancelOwnRuns, ghRestartRuns } from "../src/github/write.ts";
import type { Exec, ExecResult } from "../src/github/git.ts";
import { openBurst, updateCars, type CarWithRuns } from "../src/data/merge/index.ts";
import { githubCarCi, RUN_END_GRACE_MS } from "../src/merge/train/ci.ts";
import { firstReads } from "../src/merge/train/reads.ts";
import type { Querier } from "../src/mirror.ts";
import { ensureItemRow } from "../src/data/item/index.ts";
import { setCallContext } from "../src/agents/call.ts";
import { coreOn } from "./helpers/core.ts";
import { world } from "./world-db.ts";

const sha = (c: string) => c.repeat(40);
const HEAD = sha("a");
const ok = (v: unknown = {}): ExecResult => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
const COMPLETED_409: ExecResult = { code: 1, stdout: "", stderr: "gh: Cannot cancel a workflow run that is completed. (HTTP 409)" };
const NOT_IN_PROGRESS_409: ExecResult = { code: 1, stdout: "", stderr: "gh: Cannot cancel a workflow run that is not in progress. (HTTP 409)" };
const NOT_QUEUED_409: ExecResult = { code: 1, stdout: "", stderr: "gh: Cannot cancel a workflow run that has not been queued yet. (HTTP 409)" };
/** Both wordings GitHub gives a cancel of a run that has already ended. */
const ENDED_409 = [COMPLETED_409, NOT_IN_PROGRESS_409];
type Run = { id: number; status: string; conclusion?: string | null; run_attempt?: number };

/** A fake gh: the run list at `head` is `reads[k]` on the k-th read (the last one after that), each run's cancel answers from `cancels`. */
function fakeGh(head: string, reads: Run[][], cancels: Record<number, ExecResult>) {
  let k = 0;
  const calls: string[] = [];
  const exec: Exec = async (_cmd, args) => {
    const path = args.find((a) => a.startsWith("repos/")) ?? "";
    calls.push(path);
    if (path.includes("/actions/runs?head_sha=")) return ok({ workflow_runs: reads[Math.min(k++, reads.length - 1)]!.map((r) => ({ head_sha: head, ...r })) });
    const cancel = /actions\/runs\/(\d+)\/(?:force-)?cancel$/.exec(path);
    if (cancel) return cancels[Number(cancel[1])] ?? ok();
    if (/actions\/runs\/\d+\/rerun$/.test(path)) return ok();
    return { code: 1, stdout: "", stderr: `unexpected ${path}` };
  };
  return { exec, calls };
}

const cancelRows = async (db: Awaited<ReturnType<typeof world>>["db"]) =>
  (await db.prepare("SELECT details FROM audit WHERE action = 'ci-cancel' ORDER BY rowid").all() as { details: string }[]).map((r) => JSON.parse(r.details) as Record<string, unknown>);

async function prWorld() {
  const w = await (await (await world()).repo()).pr(1, { head: HEAD });
  await coreOn(w.db);
  await ensureItemRow(w.db, { repo: "app", number: 1 }, "pr", new Date().toISOString());
  const g = await guardCoreRuns(w.db, { repo: "app", number: 1 }, "cifix", HEAD, null);
  assert.ok(!("refused" in g), JSON.stringify(g));
  return { db: w.db, g };
}

test("a CI restart counts a run that completed before its cancel as done: no failed row, not cancelled, not rerun, not waiting", async () => {
  for (const ended of ENDED_409) {
    const { db, g } = await prWorld();
    const gh = fakeGh(HEAD, [
      [{ id: 1, status: "in_progress" }, { id: 2, status: "queued" }],
      [{ id: 1, status: "completed", conclusion: "success" }, { id: 2, status: "completed", conclusion: "cancelled" }],
    ], { 1: ended });
    const r = await ghRestartRuns({ db, login: "core" }, gh.exec, g);
    assert.ok(!("off" in r), `${ended.stderr}: ${JSON.stringify(r)}`);
    assert.deepEqual(r.cancelled, [2], ended.stderr);
    assert.deepEqual(r.rerun, [2], `only the run that ended cancelled is rerun: ${ended.stderr}`);
    assert.deepEqual(r.waiting, [], ended.stderr);
    const rows = await cancelRows(db);
    assert.ok(rows.every((d) => d.state === "done" && d.error === undefined), `${ended.stderr}: ${JSON.stringify(rows)}`);
    assert.equal(rows.find((d) => d.run === 1)?.completed, true, ended.stderr);
    assert.notEqual(rows.find((d) => d.run === 2)?.completed, true, ended.stderr);
  }
});

test("a CI restart whose only open run completed before its cancel reads the runs again and leaves nothing waiting", async () => {
  const { db, g } = await prWorld();
  const gh = fakeGh(HEAD, [[{ id: 1, status: "in_progress" }], [{ id: 1, status: "completed", conclusion: "failure" }]], { 1: COMPLETED_409 });
  const r = await ghRestartRuns({ db, login: "core" }, gh.exec, g);
  assert.ok(!("off" in r), JSON.stringify(r));
  assert.deepEqual({ cancelled: r.cancelled, rerun: r.rerun, waiting: r.waiting }, { cancelled: [], rerun: [], waiting: [] });
  assert.equal(gh.calls.filter((c) => c.includes("/actions/runs?head_sha=")).length, 2);
});

test("a cancel refused otherwise (a 409 in none of those wordings, a 403) is still a failed write", async () => {
  for (const refusal of [
    { code: 1, stdout: "", stderr: "gh: Conflict (HTTP 409)" },
    { code: 1, stdout: "", stderr: "gh: Resource not accessible by integration (HTTP 403)" },
  ]) {
    const { db, g } = await prWorld();
    const gh = fakeGh(HEAD, [[{ id: 1, status: "in_progress" }]], { 1: refusal });
    const r = await ghRestartRuns({ db, login: "core" }, gh.exec, g);
    assert.ok("off" in r, refusal.stderr);
    const rows = await cancelRows(db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.state, "failed");
    assert.ok(typeof rows[0]!.error === "string" && rows[0]!.error.length > 0);
    assert.notEqual(rows[0]!.completed, true);
    assert.notEqual(rows[0]!.notQueued, true);
  }
});

test("an ended car's cleanup goes on past a run that completed before its cancel and reports only the runs it cancelled", async () => {
  for (const ended of ENDED_409) {
    const w = await (await world()).repo();
    const tip = sha("b");
    const [car] = await openBurst(w.db, [{ repo: "app", base: sha("0"), tip, below: null, root: sha("0"), members: [{ number: 5, head: sha("5"), resolved: false }] }], "2026-12-01T10:00:00.000Z", "t");
    const g = await guardRepo(w.db, "app", "close-own", "pipeline");
    assert.ok(!("refused" in g), ended.stderr);
    const gh = fakeGh(tip, [[{ id: 1, status: "in_progress" }, { id: 2, status: "queued" }, { id: 3, status: "completed", conclusion: "success" }]], { 1: ended });
    const r = await ghCancelOwnRuns({ db: w.db, login: "batch" }, g, gh.exec, { id: car!.id, repo: "app", commit_sha: tip });
    assert.deepEqual(r, { cancelled: [2] }, ended.stderr);
    const rows = await cancelRows(w.db);
    assert.deepEqual(rows.map((d) => [d.run, d.state, d.completed ?? false, d.error ?? null]), [[1, "done", true, null], [2, "done", false, null]], ended.stderr);
  }
});

test("a CI restart goes on past an unqueued run, cancels and reruns the rest, and leaves the unqueued run waiting", async () => {
  const { db, g } = await prWorld();
  const gh = fakeGh(HEAD, [
    [{ id: 1, status: "requested" }, { id: 2, status: "queued" }],
    [{ id: 1, status: "requested" }, { id: 2, status: "completed", conclusion: "cancelled" }],
  ], { 1: NOT_QUEUED_409 });
  const r = await ghRestartRuns({ db, login: "core" }, gh.exec, g);
  assert.ok(!("off" in r), JSON.stringify(r));
  assert.deepEqual(r.cancelled, [2]);
  assert.deepEqual(r.rerun, [2]);
  assert.deepEqual(r.waiting, [1]);
  const rows = await cancelRows(db);
  assert.ok(rows.every((d) => d.state === "done" && d.error === undefined), JSON.stringify(rows));
  assert.equal(rows.find((d) => d.run === 1)?.notQueued, true);
  assert.notEqual(rows.find((d) => d.run === 1)?.completed, true);
  assert.notEqual(rows.find((d) => d.run === 2)?.notQueued, true);
});

test("an ended car's cleanup goes on past an unqueued run without a failed write and cancels the remaining open runs", async () => {
  const w = await (await world()).repo();
  const tip = sha("c");
  const [car] = await openBurst(w.db, [{ repo: "app", base: sha("0"), tip, below: null, root: sha("0"), members: [{ number: 5, head: sha("5"), resolved: false }] }], "2026-12-01T10:00:00.000Z", "t");
  const g = await guardRepo(w.db, "app", "close-own", "pipeline");
  assert.ok(!("refused" in g));
  const gh = fakeGh(tip, [[{ id: 1, status: "requested" }, { id: 2, status: "queued" }, { id: 3, status: "completed", conclusion: "success" }]], { 1: NOT_QUEUED_409 });
  const r = await ghCancelOwnRuns({ db: w.db, login: "batch" }, g, gh.exec, { id: car!.id, repo: "app", commit_sha: tip });
  assert.deepEqual(r, { cancelled: [2] });
  const rows = await cancelRows(w.db);
  assert.deepEqual(rows.map((d) => [d.run, d.state, d.notQueued ?? false, d.completed ?? false, d.error ?? null]), [[1, "done", true, false, null], [2, "done", false, false, null]]);
});

test("a resumed job resends the cancel for an unqueued run instead of replaying notQueued", async () => {
  const { db, g } = await prWorld();
  const t0 = Date.parse("2026-12-01T10:00:00.000Z");
  const t1 = Date.parse("2026-12-01T10:01:00.000Z");
  await db.prepare("INSERT INTO jobs (id, step, params, requested_by, state, requested_at, started_at, resumes) VALUES (7, 'effects', '{}', 'pipeline', 'running', ?, ?, 0)")
    .run(new Date(t0).toISOString(), new Date(t0).toISOString());

  const firstGh = fakeGh(HEAD, [[{ id: 1, status: "requested" }], [{ id: 1, status: "requested" }]], { 1: NOT_QUEUED_409 });
  const ctx = { jobId: 7, step: "effects", stage: 0, cancelled: async () => false };
  setCallContext(ctx);
  try {
    const first = await ghRestartRuns({ db, login: "core", now: () => t0 }, firstGh.exec, g);
    assert.ok(!("off" in first), JSON.stringify(first));
    assert.deepEqual(first.waiting, [1]);
    assert.equal((await cancelRows(db))[0]?.writeKey, undefined, "notQueued does not record a once writeKey");

    // Same job resumes after a restart: run 1 is now queued and must be cancelled rather than replayed as notQueued.
    await db.prepare("UPDATE jobs SET resumes = 1, started_at = ? WHERE id = 7").run(new Date(t1).toISOString());
    const secondGh = fakeGh(HEAD, [[{ id: 1, status: "queued" }], [{ id: 1, status: "completed", conclusion: "cancelled" }]], {});
    const second = await ghRestartRuns({ db, login: "core", now: () => t1 }, secondGh.exec, g);
    assert.ok(!("off" in second), JSON.stringify(second));
    assert.deepEqual(second.cancelled, [1]);
    assert.deepEqual(second.rerun, [1]);
    assert.deepEqual(second.waiting, []);
    assert.ok(secondGh.calls.some((c) => c.endsWith("/actions/runs/1/cancel")), "resumed job sends the cancel request again");
  } finally {
    setCallContext(null);
  }
});

/** An app with cars at `tips`, all pushed and running their CI, and merge passes (their reads and endRuns) at a time and with a GitHub given to each. */
async function trainWorld(tips: string[]) {
  const w = await (await world()).repo();
  const T0 = Date.parse("2026-12-01T10:00:00.000Z");
  const at = new Date(T0).toISOString();
  const cars = await openBurst(w.db, tips.map((tip, i) => ({ repo: "app", base: sha("0"), tip, below: null, root: sha("0"), state: "open" as const, members: [{ number: 5 + i, head: sha("5"), resolved: false }] })), at, "t");
  await updateCars(w.db, "app", cars.map((c) => ({ id: c.id, at, set: { fork: "someone/app" } })));
  const end = (id: number, state: "superseded" | "merged") => updateCars(w.db, "app", [{ id, at, set: { state } }]);
  const cancel = async (id: number, tip: string, exec: Exec) => {
    const g = await guardRepo(w.db, "app", "close-own", "pipeline");
    assert.ok(!("refused" in g));
    return await ghCancelOwnRuns({ db: w.db, login: "batch", now: () => T0 }, g, exec, { id, repo: "app", commit_sha: tip });
  };
  const pass = async (ms: number, exec: Exec, given?: CarWithRuns[]) => {
    const now = new Date(T0 + ms);
    const ci = githubCarCi(w.db, { exec, querier: {} as Querier, now: () => now, root: "", mainHead: async () => null });
    return await ci.endRuns!(given ?? (await firstReads(w.db, "app", now)).withRuns);
  };
  const forced = async () => (await w.db.prepare("SELECT details FROM audit WHERE action = 'ci-force-cancel' ORDER BY rowid").all() as { details: string }[]).map((r) => JSON.parse(r.details) as Record<string, unknown>);
  return { db: w.db, cars, end, cancel, pass, forced };
}

const REFUSED_403: ExecResult = { code: 1, stdout: "", stderr: "gh: Resource not accessible by integration (HTTP 403)" };

test("an ended car's run still open after its cancel is force-cancelled once by a later pass, and a refusal only ends the tries", async () => {
  for (const refusal of [undefined, COMPLETED_409, REFUSED_403]) {
    const old = sha("b"), live = sha("c");
    const w = await trainWorld([old, live]);
    const open: Run[] = [{ id: 1, status: "in_progress" }];
    await w.end(w.cars[0]!.id, "superseded");
    await w.cancel(w.cars[0]!.id, old, fakeGh(old, [open], {}).exec);
    const gh = fakeGh(old, [open], refusal ? { 1: refusal } : {});
    assert.equal(await w.pass(RUN_END_GRACE_MS / 2, gh.exec), true, "a pass right after the cancel leaves it time and asks for another");
    assert.equal(gh.calls.length, 0);
    for (const n of [2, 4, 6]) await w.pass(RUN_END_GRACE_MS * n, gh.exec);
    assert.deepEqual(gh.calls.filter((c) => c.endsWith("cancel")).map((c) => c.split("/runs/")[1]), ["1/force-cancel"], refusal?.stderr ?? "accepted");
    assert.ok(!gh.calls.some((c) => c.includes(live)), "the live car's runs are not even read");
    assert.deepEqual((await w.forced()).map((d) => [d.run, d.head, d.state]), [[1, old, refusal === REFUSED_403 ? "failed" : "done"]]);
    const read = gh.calls.length;
    assert.equal(await w.pass(RUN_END_GRACE_MS * 8, gh.exec), false);
    assert.equal(gh.calls.length, read, "a car with no run left to end costs no read of GitHub");
  }
});

test("a run is never force-cancelled at a tip an active or landed car has, and is cancelled first when no cancel was sent", async () => {
  const tip = sha("b");
  const open: Run[] = [{ id: 1, status: "queued" }];
  const w = await trainWorld([tip, tip]);
  await w.cancel(w.cars[0]!.id, tip, fakeGh(tip, [open], {}).exec);
  const gh = fakeGh(tip, [open], {});
  const sent = () => gh.calls.filter((c) => c.endsWith("cancel")).map((c) => c.split("/runs/")[1]);
  await w.pass(RUN_END_GRACE_MS * 2, gh.exec);
  await w.end(w.cars[0]!.id, "superseded");
  await w.pass(RUN_END_GRACE_MS * 3, gh.exec);
  await w.end(w.cars[1]!.id, "merged");
  await w.pass(RUN_END_GRACE_MS * 4, gh.exec);
  assert.equal(gh.calls.length, 0, "no car of the train, and none that shares its tip, is looked at");

  const y = await trainWorld([tip]);
  await y.end(y.cars[0]!.id, "superseded");
  await y.cancel(y.cars[0]!.id, tip, fakeGh(tip, [open], {}).exec);
  const { withRuns } = await firstReads(y.db, "app", new Date("2026-12-01T10:01:00.000Z"));
  assert.equal(withRuns.length, 1);
  await openBurst(y.db, [{ repo: "app", base: sha("0"), tip, below: null, root: sha("0"), state: "open", members: [{ number: 5, head: sha("5"), resolved: false }] }], "2026-12-01T10:01:00.000Z", "u");
  await y.pass(RUN_END_GRACE_MS * 2, gh.exec, withRuns);
  assert.deepEqual(sent(), [], "nor is a run cancelled when its tip became another car's after the pass's reads");

  const x = await trainWorld([tip]);
  await x.end(x.cars[0]!.id, "superseded");
  assert.equal(await x.pass(RUN_END_GRACE_MS * 2, gh.exec), true);
  assert.deepEqual(sent(), ["1/cancel"]);
  await x.pass(RUN_END_GRACE_MS * 4, gh.exec);
  assert.deepEqual(sent(), ["1/cancel", "1/force-cancel"]);
});

test("a cancel GitHub refused for the moment is sent again, not followed by a force-cancel, and a failed call ends the step", async () => {
  const limited: ExecResult = { code: 1, stdout: "", stderr: "gh: API rate limit exceeded (HTTP 403)" };
  const a = sha("b"), b = sha("c");
  for (const refusal of [limited, { code: 1, stdout: "", stderr: "gh: Bad Gateway (HTTP 502)" }]) {
    const w = await trainWorld([a, b]);
    for (const c of w.cars) await w.end(c.id, "superseded");
    let failing: "read" | "send" | null = "send";
    const calls: string[] = [];
    const exec: Exec = async (_cmd, args) => {
      const path = args.find((x) => x.startsWith("repos/")) ?? "";
      const head = /head_sha=(.{40})/.exec(path)?.[1];
      calls.push(head ? "read" : path.split("/runs/")[1]!);
      if (failing === (head ? "read" : "send")) return refusal;
      return ok(head ? { workflow_runs: [{ id: head === a ? 1 : 2, head_sha: head, status: "in_progress" }] } : {});
    };
    const step = async (n: number) => { calls.length = 0; const again = await w.pass(RUN_END_GRACE_MS * n, exec); return { again, calls: [...calls] }; };
    assert.deepEqual(await step(2), { again: true, calls: ["read", "read", "2/cancel"] }, "the newest car's cancel fails, and the other's is not tried");
    failing = "read";
    assert.deepEqual(await step(4), { again: false, calls: ["read"] }, "a failed read asks for no other pass");
    failing = null;
    assert.deepEqual(await step(6), { again: true, calls: ["read", "read", "2/cancel", "1/cancel"] }, refusal.stderr);
    assert.deepEqual(await step(8), { again: false, calls: ["read", "read", "2/force-cancel", "1/force-cancel"] });
  }
});

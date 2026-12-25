// The jobs of a model (src/train/judge.ts). The conflicts a merge train waits for are asked of the real item core: its reducer and next()
// start the sessions, which the tests end by hand.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { addResolution } from "../src/data/landing/index.ts";
import { moveTask, tasksOf } from "../src/data/task/index.ts";
import { REPO_SETTINGS, saveSettings } from "../src/data/control/index.ts";
import { testRedirect } from "../src/db/role.ts";
import { exec } from "../src/github/git.ts";
import { BatchGit } from "../src/merge/batch-git.ts";
import type { Reach } from "../src/train/ask.ts";
import { TrainGit } from "../src/train/git.ts";
import type { Rows } from "../src/train/io.ts";
import { diagnose, resolve } from "../src/train/judge.ts";
import type { CulpritAsk } from "../src/merge/train/culprit-ask.ts";
import type { Entry, Job } from "../src/train/types.ts";
import { T0, world, type World } from "./world-db.ts";

const EVERY = 30;
let close: (() => unknown)[] = [];
const cleanUp = async () => { for (const one of close.splice(0)) await one(); };
afterEach(cleanUp);

/** Queued PRs 1 to n, which all write the same line. `car(x)`: a commit that writes it too. `job` waits for the resolution of a PR's conflict with one. */
async function setup(n: number) {
  const w: World = await (await world()).repo(), dir = mkdtempSync(join(tmpdir(), "train-conflicts-"));
  close.push(() => w.close(), () => rmSync(dir, { recursive: true, force: true }));
  const { db } = w, prs = Array.from({ length: n }, (_, i) => i + 1);
  const clone = new BatchGit(exec, dir, "app");
  await clone.init();
  let mark = 0;
  const commit = (text: string, parent?: string): string => {
    const env = { ...process.env, GIT_DIR: clone.dir }, ref = `refs/heads/c${++mark}`;
    execFileSync("git", ["fast-import", "--quiet"], { env, input: `commit ${ref}\ncommitter A <a@example.com> ${1_700_000_000 + mark} +0000\ndata 1\nc\n${parent ? `from ${parent}\n` : ""}M 100644 inline a.txt\ndata ${text.length}\n${text}\n` });
    return execFileSync("git", ["rev-parse", ref], { env, encoding: "utf8" }).trim();
  };
  const main = commit("main\n"), heads = new Map(prs.map((pr) => [pr, commit(`pr ${pr}\n`, main)])), head = (pr: number) => heads.get(pr)!;
  const car = (text: string) => commit(`car ${text}\n`, main);
  for (const pr of prs) await w.pr(pr, { head: head(pr) });
  await db.run(db.k.insertInto("item_state").values(prs.map((pr) => ({
    repo: "app", number: pr, kind: "pr", state: "waiting", goal: "merge", approved_by: "mira", approved_at: T0, accepted_head: head(pr), wait_kind: "ci", wait_ref: "queue:app", wait_since: T0,
    wait_detail: JSON.stringify({ head: head(pr), running: [], failed: [] }), merge_head: head(pr), merge_mode: "batch", merge_queued_at: T0, updated_at: T0,
  })) as never));
  await db.prepare("UPDATE items SET base_ref = 'main'").run();
  // A review of each has ended, or the core starts one before anything else.
  for (const pr of prs) await db.prepare("INSERT INTO tasks (repo, number, kind, scope, head_at_start, state, outcome, result, created_at, ended_at) VALUES ('app', ?, 'review', 'full', ?, 'done', 'replied', ?, ?, ?)")
    .run(pr, head(pr), JSON.stringify({ summary: "fine", findings: [], reviewedHead: head(pr) }), T0, T0);
  await db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  await saveSettings(db, [{ key: REPO_SETTINGS.mergeEngine.name, repo: "app", value: "new" }], "test");
  const entries = prs.map((pr) => ({ id: pr, pr, sha: head(pr), seq: pr, state: "waiting" }) as Entry);
  const jobs: Job[] = [];
  const git = new TrainGit(clone, "app", { name: "AutoCraft", email: "autocraft@example.com" });
  /** One process of the service. A killed one hears nothing of the database any more. */
  const processOf = () => {
    let dead = false;
    const own = new Proxy(db, { get: (at, name) => { const is = Reflect.get(at, name, at); return dead ? () => new Promise(() => {}) : typeof is === "function" ? is.bind(at) : is; } });
    return { reach: { db: own, git, log: () => {} } as unknown as Reach, kill: () => { dead = true; } };
  };
  const only = processOf();
  const job = (pr: number, base: string, { reach } = only): Promise<string> => {
    const key = `${base}@${head(pr)}`, requestedAt = Date.now() - 1;
    jobs.push({ key: `build:${key}`, requestedAt, kind: "build", input: {}, result: { tip: { sha: base }, conflicts: [{ entry: pr, key }] } } as unknown as Job);
    const rows = { repo: "app", entries, jobs } as unknown as Rows;
    return resolve(reach, rows, { key: `resolution:${key}`, requestedAt, kind: "resolution", input: { entry: pr, key }, result: null } as never, EVERY).then((done) => JSON.stringify(done));
  };
  const sessions = async (pr: number) => (await tasksOf(db, { repo: "app", number: pr })).filter((task) => task.kind === "conflict");
  const until = async <T>(what: string, read: () => Promise<T | undefined | false>): Promise<T> => {
    for (const stop = Date.now() + 20_000; Date.now() < stop; await new Promise((next) => setTimeout(next, EVERY))) { const got = await read(); if (got) return got; }
    throw new Error(`not seen: ${what}`);
  };
  /** A session ends with its merge onto its base. */
  const end = async (task: { id: number; trigger: { base?: string | null } }, pr: number) => {
    await addResolution(db, { repo: "app", number: pr, head: head(pr) }, { base: task.trigger.base!, commit: commit(`pr ${pr} on ${task.trigger.base}\n`, task.trigger.base!), taskId: task.id, at: new Date().toISOString() });
    await moveTask(db, task.id, ["queued", "running"], { state: "done", at: new Date().toISOString(), outcome: "pushed", result: { summary: "resolved" } });
  };
  return { db, git, main, head, car, job, processOf, sessions, until, end };
}

test("a PR whose second conflict comes while its first session runs gets a second session, on the second base", async () => {
  const t = await setup(1);
  const [one, two] = [t.car("one"), t.car("two")];
  const first = t.job(1, one);
  const running = await t.until("the first session", async () => (await t.sessions(1))[0]);
  const second = t.job(1, two);
  await new Promise((next) => setTimeout(next, 5 * EVERY));
  assert.deepEqual((await t.sessions(1)).map((task) => task.trigger.base), [one]);
  await t.end(running, 1);
  assert.match(await first, /"resolved":true/);
  const next = await t.until("the second session", async () => (await t.sessions(1))[1]);
  assert.equal(next.trigger.base, two);
  await t.end(next, 1);
  assert.match(await second, /"resolved":true/);
  assert.equal((await t.sessions(1)).length, 2);
});

test("a process that dies between two rounds leaves the conflict to the next one, which starts no session twice", async () => {
  const t = await setup(1);
  const [one, two] = [t.car("one"), t.car("two")], [first, next] = [t.processOf(), t.processOf()];
  void t.job(1, one, first);
  void t.job(1, two, first);
  const running = await t.until("the first session", async () => (await t.sessions(1))[0]);
  first.kill();
  const other = running.trigger.base === one ? two : one;
  await t.end(running, 1);
  assert.match(await t.job(1, running.trigger.base!, next), /"resolved":true/);
  const [again, twice] = [t.job(1, other, next), t.job(1, other, t.processOf())];
  const last = await t.until("the second session", async () => (await t.sessions(1))[1]);
  await new Promise((later) => setTimeout(later, 5 * EVERY));
  await t.end(last, 1);
  for (const done of [again, twice]) assert.match(await done, /"resolved":true/);
  assert.equal((await t.sessions(1)).length, 2);
});

test("a conflict whose sessions end without a resolution that fits goes to a person after two", async () => {
  const t = await setup(1), base = t.car("one");
  const done = t.job(1, base);
  for (const i of [0, 1]) {
    const session = await t.until(`session ${i + 1}`, async () => (await t.sessions(1))[i]);
    await moveTask(t.db, session.id, ["queued", "running"], { state: "done", at: new Date().toISOString(), outcome: "nothing-to-do", result: { summary: "nothing" } });
  }
  assert.match(await done, /"resolved":false/);
  assert.equal((await t.sessions(1)).length, 2);
});

test("a round over many conflicts costs the database what a round over one does", { skip: testRedirect() ? false : "round trips are counted on Postgres only" }, async () => {
  const cost = async (n: number) => {
    const t = await setup(n), base = t.car("one");
    const all: Promise<string>[] = [];
    // Not the queries of this file, which wait for the sessions.
    let asked = 0;
    const stop = t.db.observe((e) => { if (e.kind === "query" && !e.site.includes("train-conflicts")) asked++; }, { sites: true });
    for (let pr = 1; pr <= n; pr++) all.push(t.job(pr, base));
    await t.until("every session", async () => Number((await t.db.prepare("SELECT count(*) AS n FROM tasks WHERE kind = 'conflict'").get<{ n: number }>())!.n) === n);
    stop();
    for (let pr = 1; pr <= n; pr++) await t.end((await t.sessions(pr))[0]!, pr);
    await Promise.all(all);
    await cleanUp();
    return asked;
  };
  await cost(1);
  const [one, many] = [await cost(1), await cost(50)];
  if (process.env.TRIPS) console.error(`asking for 1 conflict: ${one} round trips; for 50: ${many}`);
  // Another round may begin before this test has seen the sessions.
  assert.ok(many <= one + 2, `${many} round trips for 50 conflicts, ${one} for one`);
});

test("the model reads the log of the run that failed as asked, not of a rerun that failed in another way", async () => {
  const t = await setup(1), env = { ...process.env, GIT_DIR: t.git.git.dir, GIT_AUTHOR_NAME: "A", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "A", GIT_COMMITTER_EMAIL: "a@example.com" };
  const sha = execFileSync("git", ["commit-tree", `${t.head(1)}^{tree}`, "-p", t.main, "-p", t.head(1), "-m", "car"], { env, encoding: "utf8" }).trim();
  const run = (id: number) => ({ id, name: "test", status: "completed", conclusion: "failure", started_at: `2026-01-02T0${id}:00:00Z`, completed_at: `2026-01-02T0${id}:30:00Z`, app: { slug: "github-actions" }, check_suite: { id: 1 } });
  const answer = (path: string): unknown => {
    if (path.includes("check-runs")) return { total_count: 2, check_runs: [run(1), run(2)] };
    if (path.includes("actions/runs")) return { total_count: 0, workflow_runs: [] };
    const test = path.includes("/jobs/1") ? "one" : "two";
    return path.endsWith("/logs") ? `2026-01-02T00:00:00Z ##[group]Run tests\n        FAIL [   0.246s] (1/9) app a::${test}\n     Summary [ 1.0s] 9 tests run: 8 passed, 1 failed\n##[error]Process completed with exit code 1.` : { steps: [{ name: "Run tests", conclusion: "failure" }] };
  };
  const exec = async (_: string, args: string[]) => { const said = answer(args[1]!); return { code: 0, stdout: typeof said === "string" ? said : JSON.stringify(said), stderr: "", signal: null }; };
  const rows = { repo: "app", entries: [{ id: 1, pr: 1, sha: t.head(1), seq: 1 }], culprits: [], cars: [{ id: "1.1", parent: null, members: [1], tip: { sha }, on: t.main }] } as unknown as Rows;
  const asked: string[] = [];
  const calls = { ask: async (_: unknown, ask: CulpritAsk) => asked.push(...ask.checks.flatMap(({ steps }) => steps.map(({ tail }) => /a::(\w+)/.exec(tail)![1]!))), read: async () => ({ state: "done", answer: null }) as never };
  const said = async (test: string) => (await diagnose({ db: t.db, git: t.git, exec, log: () => {} } as unknown as Reach, rows, { input: { sha, check: "test", signature: `test\na::${test}` } } as never, calls)).is;
  assert.deepEqual([await said("one"), await said("two"), await said("three"), asked], ["known", "known", "unknown", ["one", "two"]]);
});

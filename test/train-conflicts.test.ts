// The jobs of a model (src/train/judge.ts). The conflicts a merge train waits for are asked of the real item core: its reducer and next()
// start the sessions, which the tests end by hand.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { addResolution } from "../src/data/landing/index.ts";
import { insertQuestion } from "../src/data/item/index.ts";
import { insertRun, moveTask, noteRun, tasksOf } from "../src/data/task/index.ts";
import { claimWaits, jobWait } from "../src/data/train/index.ts";
import { REPO_SETTINGS, saveSettings } from "../src/data/control/index.ts";
import { testRedirect } from "../src/db/role.ts";
import { exec } from "../src/github/git.ts";
import { BatchGit } from "../src/merge/batch-git.ts";
import type { Reach } from "../src/train/ask.ts";
import { TrainGit } from "../src/train/git.ts";
import type { Rows } from "../src/train/io.ts";
import { build } from "../src/train/build.ts";
import { decide } from "../src/train/decide.ts";
import { actOf } from "../src/train/act.ts";
import { diagnose, helpFor, resolve, type Done } from "../src/train/judge.ts";
import type { CulpritAsk } from "../src/merge/train/culprit-ask.ts";
import type { Action, Built, Entry, Job, Snapshot, Wait } from "../src/train/types.ts";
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
  const held = new Set<string>();
  /** The waits that a step holds jobs by. */
  const hold = async (...keys: string[]) => {
    await claimWaits(db, "app", keys.map((key) => ({ what: jobWait(key), until: Date.now() })), Date.now(), "none");
    for (const key of keys) held.add(key);
  };
  const keyOf = (pr: number, base: string) => `${base}@${head(pr)}`;
  const job = (pr: number, base: string, { reach } = only): Promise<string> => {
    const key = keyOf(pr, base), requestedAt = Date.now() - 1;
    jobs.push({ key: `build:${key}`, requestedAt, kind: "build", input: { on: "main" }, result: { tip: { sha: base }, placed: [], conflicts: [{ entry: pr, key }] } } as unknown as Job);
    const rows = { repo: "app", entries, jobs, waits: [], cars: [], seenHead: "main" } as unknown as Rows;
    const start = () => resolve(reach, rows, { key: `resolution:${key}`, requestedAt, kind: "resolution", input: { entry: pr, key }, result: null } as never, EVERY);
    return (held.has(`resolution:${key}`) ? start() : hold(`resolution:${key}`).then(start)).then((done) => JSON.stringify(done));
  };
  const sessions = async (pr: number) => (await tasksOf(db, { repo: "app", number: pr })).filter((task) => task.kind === "conflict");
  const until = async <T>(what: string, read: () => Promise<T | undefined | false>): Promise<T> => {
    for (const stop = Date.now() + 20_000; Date.now() < stop; await new Promise((next) => setTimeout(next, EVERY))) { const got = await read(); if (got) return got; }
    throw new Error(`not seen: ${what}`);
  };
  /** The model is asked for the task's work. */
  const ask = async (task: { id: number }) => {
    const run = await insertRun(db, { taskId: task.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: new Date().toISOString() });
    await noteRun(db, run.id, { callId: `${task.id}` });
  };
  /** A session ends with its merge onto its base. */
  const end = async (task: { id: number; trigger: { base?: string | null } }, pr: number) => {
    await addResolution(db, { repo: "app", number: pr, head: head(pr) }, { base: task.trigger.base!, commit: commit(`pr ${pr} on ${task.trigger.base}\n`, task.trigger.base!), taskId: task.id, at: new Date().toISOString() });
    await moveTask(db, task.id, ["queued", "running"], { state: "done", at: new Date().toISOString(), outcome: "pushed", result: { summary: "resolved" } });
  };
  return { db, git, main, head, car, commit, reach: only.reach, job, keyOf, hold, processOf, sessions, until, ask, end };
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

test("a conflict that nobody waits for any more ends without an answer, and its session's work answers it when it is met again", async () => {
  const t = await setup(1), base = t.car("one"), first = t.job(1, base);
  const session = await t.until("the session", async () => (await t.sessions(1))[0]);
  await t.db.prepare("DELETE FROM train_waits").run();
  assert.deepEqual(JSON.parse(await first), { is: "known", value: [] });
  await t.end(session, 1);
  await t.hold(`resolution:${t.keyOf(1, base)}`);
  assert.match(await t.job(1, base), /"resolved":true/);
  assert.equal((await t.sessions(1)).length, 1);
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

test("sessions that a gate could refuse for the commit they worked on count towards no limit: the conflict gets two more, and the question of one ends", async () => {
  const t = await setup(1), base = t.car("one");
  const ended = async (at: number, outcome: "failed" | "needs-decision" | "nothing-to-do", o: { before?: true } = {}) => {
    const session = await t.until(`session ${at + 1}`, async () => (await t.sessions(1))[at]);
    // As next() started them before the gate told the two apart.
    if (o.before) await t.db.prepare("UPDATE tasks SET trigger = ? WHERE id = ?").run(JSON.stringify({ batchResolve: true, base }), session.id);
    await t.ask(session);
    await moveTask(t.db, session.id, ["queued", "running"], { state: "done", at: new Date().toISOString(), outcome, ...(outcome === "failed" && { tries: 2 }), result: { summary: "does not compile" } });
    return session;
  };
  const done = t.job(1, base);
  await ended(0, "failed", { before: true });
  const asked = await t.until("session 2", async () => (await t.sessions(1))[1]);
  const question = await insertQuestion(t.db, { item: { repo: "app", number: 1 }, taskId: asked.id, kind: "decision", text: "Rename it?", recommendation: [], options: [], cause: { kind: "decision", head: t.head(1), taskId: asked.id }, askedAt: new Date().toISOString(), inbox: ["mira"] });
  await ended(1, "needs-decision", { before: true });
  await ended(2, "nothing-to-do");
  assert.equal((await t.db.prepare("SELECT state FROM questions WHERE id = ?").get(question.id) as { state: string }).state, "withdrawn");
  await ended(3, "nothing-to-do");
  assert.match(await done, /"resolved":false/);
  assert.equal((await t.sessions(1)).length, 4);
});

test("sessions the gate refused only for their tests before it judged tests by the file count towards no limit; a refusal for anything else, or by the new judgement, counts", async () => {
  const t = await setup(1), base = t.car("one");
  const refused = (...problems: string[]) => `the gate refused the change 3 times: ${problems.join("; ")}`;
  const cfg = "src/lib.rs: src/lib.rs:4 changes `#[cfg(test)]` on mod units_tests, which decides whether tests are compiled";
  const tests = [cfg, "test module `a_tests` is removed, renamed or no longer under cfg(test)", "test `x` is removed or no longer marked as a test"];
  const ended = async (at: number, summary: string, o: { before?: true } = {}) => {
    const session = await t.until(`session ${at + 1}`, async () => (await t.sessions(1))[at]);
    assert.ok(session.trigger.ownFaults && session.trigger.testsByFile, JSON.stringify(session.trigger));
    // As next() started them before the gate judged tests by the file.
    if (o.before) await t.db.prepare("UPDATE tasks SET trigger = ? WHERE id = ?").run(JSON.stringify({ batchResolve: true, base, ownFaults: true }), session.id);
    await t.ask(session);
    await moveTask(t.db, session.id, ["queued", "running"], { state: "done", at: new Date().toISOString(), outcome: "failed", tries: 1, result: { summary } });
  };
  const done = t.job(1, base);
  await ended(0, refused(tests[0]!), { before: true });
  await ended(1, refused(...tests), { before: true });
  await ended(2, refused("src/lib.rs: src/lib.rs:3 adds `#[allow(dead_code)]`, which switches a lint off", tests[2]!), { before: true });
  await ended(3, refused(...tests));
  assert.match(await done, /"resolved":false/);
  assert.equal((await t.sessions(1)).length, 4);
});

/** PR 1 as an entry that waits, and what decide and the builds make of it on a head of the default branch. */
function waiting(t: Awaited<ReturnType<typeof setup>>) {
  const known = <T>(value: T) => ({ is: "known", value }) as const, hour = Date.now() - 3_600_000;
  const one: Entry = { id: 1, pr: 1, sha: t.head(1), seq: 1, admittedAt: hour, approval: { by: "mira", at: hour, how: "person" }, needsPin: null, state: "waiting", carId: null, rode: false, out: null, cleared: [] };
  const jobs: Job[] = [], waits: Wait[] = [], told: string[] = [];
  const decided = async (on: string): Promise<Action[]> => {
    const tree = await t.git.git.must(["rev-parse", `${on}^{tree}`]), now = Date.now();
    return decide({
      train: { version: 1, format: 1, paused: false, losses: 0, branch: "main", depth: 2, carSize: 25, expected: [], strict: known(false), dailyLimit: null },
      entries: [one], weights: {}, culprits: [], cars: [], tips: [], verdicts: [], jobs, waits, told, head: known({ sha: on, tree }), rooted: known(true), landedToday: 0, leftovers: [],
      prs: { 1: known({ at: now, state: "open", draft: false, base: "main", head: t.head(1), hold: null, changesRequested: null, approval: "stands", newerApproval: null, commitExists: known(true), inDefault: known(false) }) },
    } as Snapshot, now);
  };
  const asked = async <K extends Job["kind"]>(kind: K, on: string) => (await decided(on)).flatMap((act) => (act.do === "job" && act.job.kind === kind ? [act.job as Extract<Job, { kind: K }>] : []))[0]!;
  const built = async (on: string): Promise<Built> => {
    const job = await asked("build", on), result = await build(t.git, job.input, [one], await helpFor(t.reach, [one], job));
    assert.ok(result.is === "known");
    jobs.push({ ...job, result: result.value });
    return result.value;
  };
  const rows = (on: string) => ({ repo: "app", entries: [one], jobs, waits, cars: [], seenHead: on, unsent: [], told: [], successes: [] }) as unknown as Rows;
  const start = async (job: Extract<Job, { kind: "resolution" }>, on: string) => { await t.hold(job.key); return { done: resolve(t.reach, rows(on), job, EVERY) }; };
  /** The wait of a job an hour after it was first asked for, with what the job came to. */
  const old = (job: Job, done: Done): Wait => { assert.ok(done.is === "refused"); return { what: jobWait(job.key), firstAt: hour, tries: 1, nextAt: 0, toldAt: null, last: { is: "refused", text: done.reason } }; };
  const rides = async (on: string) => {
    assert.deepEqual((await built(on)).placed, [1]);
    assert.deepEqual((await decided(on)).flatMap((act) => (act.do === "cars" ? act.insert.map((car) => [car.on, car.members]) : [])), [[on, [1]]]);
  };
  return { jobs, waits, told, decided, asked, built, rows, start, old, rides };
}
const nothing = { state: "done", outcome: "nothing-to-do", result: { summary: "nothing" } } as const;

test("an entry whose PR has a newer commit asks for no session and nobody hears of its wait, and it rides once a later base takes it", async () => {
  const t = await setup(1), taken = t.car("one"), w = waiting(t);
  await t.db.prepare("UPDATE items SET head_oid = ? WHERE number = 1").run("e".repeat(40));
  assert.equal((await w.built(taken)).conflicts.length, 1);
  const job = await w.asked("resolution", taken);
  w.jobs.push(job);
  w.waits.push(w.old(job, await (await w.start(job, taken)).done));
  assert.deepEqual(await t.db.prepare("SELECT line FROM item_events WHERE kind = 'merge-event' AND number = 1").all(), []);
  assert.deepEqual((await w.decided(taken)).filter((act) => act.do === "tell" || act.do === "out"), []);
  // A notice that was sent before closes.
  const notice = { key: `wait:${jobWait(job.key)}:1`, pr: null, body: "", sentAt: null };
  const did = await actOf({ reach: t.reach }).perform([], { ...w.rows(taken), jobs: [], unsent: [notice] }, Date.now(), () => {});
  assert.deepEqual(did, [{ is: "sent", key: notice.key }]);
  await w.rides(t.commit("main\n", taken));
});

test("a conflict that two bases left without a resolution gets no further session: maintainers hear it once, and its entry waits for a base that takes it", async () => {
  const t = await setup(1), w = waiting(t), bases = [t.car("one"), t.car("one"), t.car("one")];
  let last: Done | null = null, job: Awaited<ReturnType<typeof w.asked<"resolution">>> | undefined;
  for (const [i, base] of bases.entries()) {
    await w.built(base);
    if (!job) w.jobs.push(job = await w.asked("resolution", base));
    const { done } = await w.start(job, base), session = await t.until(`session ${i + 1}`, async () => (await t.sessions(1))[i]);
    assert.equal(session.trigger.base, base);
    // Each base but the last goes out of use before its task ends. The first finds its base gone before the model is asked, which is no try.
    if (i > 0) await t.ask(session);
    if (i < 2) { await t.db.prepare("DELETE FROM train_waits").run(); await done; }
    await moveTask(t.db, session.id, ["queued", "running"], { ...nothing, ...(i === 0 ? { result: { summary: "gone", carBase: { base, why: "gone", detail: "" } } } : {}), at: new Date().toISOString() });
    last = await done;
  }
  w.waits.push(w.old(job!, last!));
  assert.equal((await t.sessions(1)).length, 3);
  const heard = async () => (await w.decided(bases[2]!)).flatMap((act) => (act.do === "tell" || act.do === "out" ? [act] : []));
  const [tell] = await heard();
  assert.ok(tell?.do === "tell" && tell.row.pr === null && /No more are started/.test(tell.row.body));
  w.told.push(tell.row.key);
  // Another base has a wait of its own.
  w.waits[0]!.firstAt++;
  assert.deepEqual(await heard(), []);
  await w.rides(t.commit("main\n", bases[2]));
});

test("the notice about a conflict without a session left stays while its entry rides, since its car may be retired, and closes once the entry has landed or is out", async () => {
  const t = await setup(1), w = waiting(t), notice = { key: "sessions:1:k", pr: null, body: "", sentAt: null };
  const did = (state: Entry["state"]) => actOf({ reach: t.reach }).perform([], { ...w.rows(t.main), entries: [{ id: 1, state } as Entry], unsent: [notice] }, Date.now(), () => {});
  const closed = [{ is: "sent", key: notice.key }];
  assert.deepEqual([await did("waiting"), await did("riding"), await did("landed"), await did("out")], [[], [], closed, closed]);
});

test("a base that takes no resolution is told once, and a session whose work it refused counts as one of the conflict's two", async () => {
  const t = await setup(1), w = waiting(t), told: string[] = [];
  let job: Awaited<ReturnType<typeof w.asked<"resolution">>> | undefined, seen = 0;
  /** The conflict is met on a new base, and its next `n` tasks end there with the base refused. */
  const meet = async (n: number, why: "gone" | "unbuildable") => {
    const base = t.car("one");
    await w.built(base);
    if (!job) w.jobs.push(job = await w.asked("resolution", base));
    const { done } = await w.start(job, base);
    for (let i = 0; i < n; i++) {
      const task = await t.until(`task ${seen + 1}`, async () => (await t.sessions(1))[seen]);
      seen++;
      if (why === "unbuildable") await t.ask(task);
      // The base goes out of use before its only session ends.
      if (n === 1) { await t.db.prepare("DELETE FROM train_waits").run(); await done; }
      await moveTask(t.db, task.id, ["queued", "running"], { ...nothing, result: { summary: why, carBase: { base, why, detail: "too large" } }, at: new Date().toISOString() });
    }
    const said = await done;
    if (said.is === "refused") w.waits.splice(0, 1, w.old(job, said));
    for (const act of await w.decided(base)) {
      assert.notEqual(act.do, "out");
      if (act.do === "tell") { told.push(act.row.body); w.told.push(act.row.key); }
    }
  };
  await meet(2, "gone");
  assert.equal(told.length, 1);
  assert.match(told[0]!, /takes no resolution/);
  await meet(1, "unbuildable");
  await meet(1, "unbuildable");
  await meet(0, "unbuildable");
  assert.match(JSON.stringify(w.waits[0]!.last), /no session is left/);
  assert.deepEqual([(await t.sessions(1)).length, told.length], [4, 1]);
});

test("a resolution with which a build met the conflict again counts no more: another session is asked for, and its work goes into the next build", async () => {
  const t = await setup(1), w = waiting(t), [one, two, three] = [t.car("one"), t.car("one"), t.car("one")];
  const { key } = (await w.built(one)).conflicts[0]!, first = await w.asked("resolution", one);
  await t.end({ id: 0, trigger: { base: one } }, 1);
  assert.match(JSON.stringify(await (await w.start(first, one)).done), /"resolved":true/);
  w.jobs.push({ ...first, result: { resolved: true, why: "" } });
  const again = await w.asked("build", two), tip = { sha: two, tree: "" };
  const met: Built = { tip, base: tip, sync: null, pin: null, placed: [], contained: [], conflicts: [{ entry: 1, key, personOnly: false }] };
  assert.deepEqual(again.input.resolutions, [key]);
  w.jobs.push({ ...again, result: met });
  const next = await w.asked("resolution", two), { done } = await w.start(next, two);
  const session = await t.until("the session", async () => (await t.sessions(1))[0]);
  assert.equal(session.trigger.base, two);
  await t.end(session, 1);
  assert.match(JSON.stringify(await done), /"resolved":true/);
  assert.deepEqual((await w.asked("build", three)).input.resolutions, []);
  w.jobs.push({ ...next, result: { resolved: true, why: "" } });
  // Also on the same base, where the build before had the same entries.
  const [same, later] = [await w.asked("build", two), await w.asked("build", three)];
  assert.deepEqual([same.key === again.key, same.input.resolutions, later.input.resolutions], [false, [next.key], [next.key]]);
  w.jobs.push({ ...same, result: met });
  assert.equal((await w.asked("resolution", two)).input.after, same.key);
});

test("a round over many conflicts costs the database what a round over one does", { skip: testRedirect() ? false : "round trips are counted on Postgres only" }, async () => {
  const cost = async (n: number) => {
    const t = await setup(n), base = t.car("one");
    const all: Promise<string>[] = [];
    // As in a step, the jobs all start at once.
    await t.hold(...Array.from({ length: n }, (_, i) => `resolution:${t.keyOf(i + 1, base)}`));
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

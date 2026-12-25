// The conflicts a merge train waits for (src/train/judge.ts resolve), asked of the real item core: its reducer and next() start the
// sessions, which the tests end by hand. git is faked.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { addResolution } from "../src/data/landing/index.ts";
import { moveTask, tasksOf } from "../src/data/task/index.ts";
import { REPO_SETTINGS, saveSettings } from "../src/data/control/index.ts";
import { testRedirect } from "../src/db/role.ts";
import type { Reach } from "../src/train/ask.ts";
import { known } from "../src/train/git.ts";
import type { Rows } from "../src/train/io.ts";
import { resolve } from "../src/train/judge.ts";
import type { Entry, Job } from "../src/train/types.ts";
import { T0, world, type World } from "./world-db.ts";

const EVERY = 30;
const sha = (letter: string, n: number) => `${n}`.padStart(8, "0").padEnd(40, letter);
let w: World | null = null;
afterEach(() => w?.close());

/** Queued PRs 1 to n whose entries conflict with cars; `job` waits for the resolution of the conflict of a PR with a car's base. */
async function setup(n: number) {
  w = await (await world()).repo();
  const { db } = w, prs = Array.from({ length: n }, (_, i) => i + 1);
  for (const pr of prs) await w.pr(pr, { head: sha("a", pr) });
  await db.run(db.k.insertInto("item_state").values(prs.map((pr) => ({
    repo: "app", number: pr, kind: "pr", state: "waiting", goal: "merge", approved_by: "mira", approved_at: T0, accepted_head: sha("a", pr), wait_kind: "ci", wait_ref: "queue:app", wait_since: T0,
    wait_detail: JSON.stringify({ head: sha("a", pr), running: [], failed: [] }), merge_head: sha("a", pr), merge_mode: "batch", merge_queued_at: T0, updated_at: T0,
  })) as never));
  await db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  await saveSettings(db, [{ key: REPO_SETTINGS.mergeEngine.name, repo: "app", value: "new" }], "test");
  const entries = prs.map((pr) => ({ id: pr, pr, sha: sha("a", pr), seq: pr, state: "waiting" }) as Entry);
  const jobs: Job[] = [];
  // A resolution fits the conflict it was made for: the one with its base.
  const git = { repo: "app", git: { keptCommit: async () => "kept" }, conflictOf: async (base: string, head: string) => known({ clean: false, key: `${base}@${head}`, changes: [] }) };
  const reach = { db, git, log: () => {} } as unknown as Reach;
  const job = (pr: number, base: string): Promise<string> => {
    const key = `${base}@${sha("a", pr)}`, requestedAt = Date.now() - 1;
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
    await addResolution(db, { repo: "app", number: pr, head: sha("a", pr) }, { base: task.trigger.base!, commit: sha("c", task.id), taskId: task.id, at: new Date().toISOString() });
    await moveTask(db, task.id, ["queued", "running"], { state: "done", at: new Date().toISOString(), outcome: "pushed", result: { summary: "resolved" } });
  };
  return { db, reach, job, sessions, until, end };
}

test("a PR whose second conflict comes while its first session runs gets a second session, on the second base", async () => {
  const t = await setup(1);
  const [one, two] = [sha("d", 1), sha("d", 2)];
  const first = t.job(1, one);
  const running = await t.until("the first session", async () => (await t.sessions(1))[0]);
  const second = t.job(1, two);
  await new Promise((next) => setTimeout(next, 5 * EVERY));
  assert.deepEqual((await t.sessions(1)).map((task) => task.trigger.base), [one]);
  await t.end(running, 1);
  assert.match(await first, /"resolved":true/);
  const next = await t.until("the second session", async () => (await t.sessions(1))[1]);
  assert.equal(next.trigger.base, two);
  // A process that died after it asked asks again: the core has heard it.
  await new Promise((later) => setTimeout(later, 5 * EVERY));
  await t.end(next, 1);
  assert.match(await second, /"resolved":true/);
  assert.equal((await t.sessions(1)).length, 2);
});

test("a round over many conflicts costs the database what a round over one does", { skip: testRedirect() ? false : "round trips are counted on Postgres only" }, async () => {
  const cost = async (n: number) => {
    const t = await setup(n);
    const all: Promise<string>[] = [];
    const trips = async (run: () => Promise<unknown>) => (await t.db.meter(run)).stats.roundTrips;
    const asked = await trips(async () => {
      for (let pr = 1; pr <= n; pr++) all.push(t.job(pr, sha("d", 1)));
      await t.until("every session", async () => Number((await t.db.prepare("SELECT count(*) AS n FROM tasks WHERE kind = 'conflict'").get<{ n: number }>())!.n) === n);
    });
    for (let pr = 1; pr <= n; pr++) await t.end((await t.sessions(pr))[0]!, pr);
    await Promise.all(all);
    await w!.close(); w = null;
    return asked;
  };
  await cost(1);
  const [one, many] = [await cost(1), await cost(16)];
  console.error(`asking for 1 conflict: ${one} round trips; for 16: ${many}`);
  assert.ok(many <= one + 10, `${many} round trips for 16 conflicts, ${one} for one`);
});

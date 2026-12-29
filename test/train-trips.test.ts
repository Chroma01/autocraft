// What a merge job of the new train costs in database round trips: whole jobs through the job shell, with the real loop, world, act and
// audited GitHub writes. git and GitHub are faked. Round trips exist on Postgres only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadJobs, parseDbSites, topSitesText } from "../src/data/jobs/index.ts";
import { REPO_SETTINGS, saveSettings } from "../src/data/control/index.ts";
import { openBatch, updateBatches, wakeMergeLane } from "../src/data/merge/index.ts";
import { JOB_TRIPS_LIMIT } from "../src/db/path-meter.ts";
import { testRedirect } from "../src/db/role.ts";
import type { Exec, ExecResult } from "../src/github/git.ts";
import { rememberRequired } from "../src/merge/required-checks.ts";
import { actOf } from "../src/train/act.ts";
import type { Reach } from "../src/train/ask.ts";
import { engineAdapter } from "../src/train/engine.ts";
import { known } from "../src/train/git.ts";
import type { Built } from "../src/train/types.ts";
import { worldOf } from "../src/train/world.ts";
import { UNREAD } from "../src/data/train/cars.ts";
import { carBranch } from "../src/train/io.ts";
import { current as step } from "./budgets/job-worlds.ts";
import { warmHandle } from "./budgets/budget.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { T0, world } from "./world-db.ts";

process.env.AUTOCRAFT_EXTRA_STEPS = fileURLToPath(new URL("./budgets/job-worlds.ts", import.meta.url));
const { runJobScoped } = await import("../src/runner/exec.ts");
const { JobScope, routeConsoleToJobs } = await import("../src/runner/job-scope.ts");
const { mergeStep } = await import("../src/runner/core-steps.ts");
routeConsoleToJobs();

const MIN = 60_000;
const skip = testRedirect() ? false : "round trips are counted on Postgres only";
const hash = (...parts: unknown[]) => createHash("sha1").update(JSON.stringify(parts)).digest("hex");
const ok = (value: unknown): ExecResult => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
const commit = (n: number) => hash("pr", n);
const close: (() => Promise<unknown>)[] = [];
afterEach(async () => { step.run = null; for (const one of close.splice(0)) await one(); });

/** GitHub and git over the commits that a test makes; every check of a car's commit ends as `ci` says. */
function outside(ci: { state: "success" | "failure" | "running" | null }) {
  const main = { sha: hash("main") }, landed = new Set<string>();
  /** The contributors' pull requests that landed without a car. */
  const alone: number[] = [];
  const pulls: { number: number; ref: string; head: string; state: string }[] = [];
  const said: string[] = [];
  const exec: Exec = async (cmd, args) => {
    const what = `${cmd} ${args.join(" ")}`;
    said.push(what);
    if (/git\/ref\/heads\/main$/.test(what)) return ok({ object: { sha: main.sha } });
    if (/-X (POST|PATCH) .*check-runs/.test(what)) return ok({ id: 7 });
    if (/check-runs/.test(what)) {
      const runs = ci.state === null ? [] : [{ id: 1, name: "test", status: ci.state === "running" ? "in_progress" : "completed", conclusion: ci.state === "running" ? null : ci.state, started_at: new Date(Date.now() - 20 * MIN).toISOString(), completed_at: ci.state === "running" ? null : new Date(Date.now() - 10 * MIN).toISOString(), details_url: "https://github.com/x/y/actions/runs/1/job/1", app: { slug: "github-actions" }, check_suite: { id: 1 } }];
      return ok({ total_count: runs.length, check_runs: runs });
    }
    if (/^gh pr create/.test(what)) {
      const ref = args[args.indexOf("--head") + 1]!;
      pulls.push({ number: 900 + pulls.length, ref, head: ref.split("/")[1]!, state: "OPEN" });
      return ok("https://github.com/x/y/pull/900");
    }
    const at = /actions\/runs\?head_sha=(\w+)/.exec(what)?.[1];
    if (at) return ok({ total_count: 2, workflow_runs: [1, 2].map((n) => ({ id: Number.parseInt(at.slice(0, 6), 16) * 10 + n, status: "in_progress", head_sha: at, event: "pull_request", check_suite_id: n })) });
    if (/PUT .*\/merge/.test(what)) {
      const pull = pulls.find((one) => what.includes(`/pulls/${one.number}/merge`)), own = Number(/\/pulls\/(\d+)\/merge/.exec(what)![1]), head = pull?.head ?? commit(own);
      if (pull) pull.state = "MERGED"; else alone.push(own);
      landed.add(head);
      main.sha = hash("main", head);
      return ok({ merged: true });
    }
    return ok(/comment/.test(what) ? "https://github.com/x/y/pull/1#issuecomment-1" : {});
  };
  const querier = {
    spent: 0, remaining: null,
    async query(text: string) {
      const parts: Record<string, unknown> = {};
      for (const [, alias, kind, arg] of text.matchAll(/(\w+): (pullRequest|pullRequests|object)\(\w+: "?([^",)]+)/g)) {
        if (kind === "object") parts[alias!] = { status: null };
        else if (kind === "pullRequests") parts[alias!] = { nodes: pulls.filter((pull) => pull.ref === arg).map((pull) => ({ number: pull.number, state: pull.state, createdAt: T0, headRefOid: pull.head, isCrossRepository: false, mergeable: "MERGEABLE", baseRefName: "main", turns: { nodes: [] } })) };
        else parts[alias!] = { number: Number(arg), createdAt: T0, mergeable: "MERGEABLE", isCrossRepository: true, state: alone.includes(Number(arg)) ? "MERGED" : "OPEN", isDraft: false, baseRefName: "main", headRefOid: commit(Number(arg)), updatedAt: T0, turns: { nodes: [] }, asked: { nodes: [], pageInfo: { hasNextPage: false } } };
      }
      return { repository: parts } as never;
    },
  };
  const git = {
    repo: "app", async have(shas: string[]) { return new Map(shas.map((sha) => [sha, known(null)])); }, commitOf: async (sha: string) => known({ sha, tree: `tree-${sha}` }),
    contains: async (_: string, sha: string) => known(sha === main.sha || landed.has(sha)), among: async () => known(new Set<string>()), changed: async (_: string, sha: string) => known([sha]), conflictOf: async (onto: string) => known({ tree: `tree-${onto}`, clean: true }), parted: async () => known({ sha: hash("main"), tree: "t" }), keepHead: async () => {}, remoteHead: async (ref: string) => known(ref.split("/")[1] ?? main.sha), git: {},
  };
  return { exec, querier, git, pulls, alone, said };
}

/** Repo "app" run by the new train, with `n` approved PRs. `pass` runs one whole merge job and tells what it cost. */
async function setup(n: number, o: { conflicts?: number; person?: boolean; check?: boolean; shadow?: boolean } = {}) {
  const w = await (await world()).repo(), prs = Array.from({ length: n }, (_, i) => i + 1);
  const { db } = w;
  for (const pr of prs) await w.pr(pr, { head: commit(pr) });
  if (n) await db.run(db.k.insertInto("item_state").values(prs.map((pr) => ({
    repo: "app", number: pr, kind: "pr", state: "waiting", goal: "merge", approved_by: "mira", approved_at: T0, accepted_head: commit(pr), wait_kind: "ci", wait_ref: "queue:app", wait_since: T0,
    wait_detail: JSON.stringify({ head: commit(pr), running: [], failed: [] }), merge_head: commit(pr), merge_mode: "batch", merge_queued_at: T0, updated_at: T0,
  })) as never));
  await db.prepare("UPDATE items SET base_ref = 'main'").run();
  await db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  await db.prepare("INSERT INTO outside_reads (repo, number, head, read_at, open) SELECT repo, number, merge_head, ?, '[]' FROM item_state").run(T0);
  rememberRequired("app", 0, new Set());
  await saveSettings(db, [
    { key: REPO_SETTINGS.mergeEngine.name, repo: "app", value: o.shadow ? "shadow" : "new" },
    { key: REPO_SETTINGS.mergeExpected.name, repo: "app", value: JSON.stringify([{ name: "test", app: "github-actions", usualMs: 10 * MIN }]) },
    ...(o.check ? [{ key: REPO_SETTINGS.mergeCheck.name, repo: "app", value: "on" }] : []),
  ], "test");
  const own = await connectDb(await testRedirect()!(w.file), { idleConnectionMs: 0 });
  close.push(async () => { await own.close(); w.close(); });
  const ci: { state: "success" | "failure" | "running" | null } = { state: null };
  const github = outside(ci);
  const reach: Reach = { db: own, exec: github.exec, querier: github.querier as never, git: github.git as never, permission: async () => ({ kind: "ok", permission: "write" }) as never, log: (line) => console.log(line) };
  const clock = { now: Date.now() };
  const act = actOf({ reach, writer: { mint: async () => "ghs_app" }, async work(_, rows, job) {
    if (job.kind !== "build") return new Promise(() => {});
    const { on, entries } = job.input, sha = hash(on, entries), bad = entries.slice(entries.length - (o.conflicts ?? 0));
    const result: Built = { tip: { sha, tree: `tree-${sha}` }, base: { sha: on, tree: `tree-${on}` }, sync: null, pin: null, placed: entries.filter((id) => !bad.includes(id)), contained: [], conflicts: bad.map((entry) => ({ entry, key: `k${entry}`, paths: ["a.txt"], withEntries: [], personOnly: !!o.person })) as never };
    return known([{ is: "job", key: job.key, result }]);
  } });
  const adapter = engineAdapter({ old: { run: async () => ({ events: [], batches: [] }) }, parts: async () => ({ act, world: worldOf(reach), now: () => clock.now, strict: async () => known(false) }), log: (line) => console.log(line) });
  await warmHandle(own);
  let id = 0;
  const pass = async (): Promise<{ trips: number; log: string; text: string }> => {
    const now = new Date().toISOString();
    await wakeMergeLane(db, "app", T0);
    await db.prepare("UPDATE merge_lanes SET due_at = ?, holder_job = NULL, lease_until = NULL").run(T0);
    await db.prepare("DELETE FROM jobs").run();
    id = Number((await db.get(db.k.insertInto("jobs").values({ step: "merge", params: "{\"repo\":\"app\"}", repo: "app", requested_by: "op", requested_at: now, state: "running", started_at: now }).returning("id")))!.id);
    step.run = async (ctx) => {
      const r = await mergeStep(ctx.db, now, { merge: adapter }, { job: { id, resumes: 0, epoch: null } as never, repo: "app", log: ctx.log });
      return r.note ?? "";
    };
    let log = "";
    const scope = new JobScope(id, (t) => { log += t; });
    const trace: string[] = [];
    const stop = process.env.TRIPS ? own.observe((e) => { if (e.kind === "query") trace.push(`${e.site.replace(/\(?file:\S*\/(?=src\/)/, "")} | ${e.sql.replace(/\s+/g, " ").slice(0, 150)}`); }, { sites: true }) : () => {};
    const code = await runJobScoped(id, { db: own, scope, deadlineMin: null }).done;
    scope.end({ cut: false });
    await own.settled();
    stop();
    assert.equal(code, 0, log);
    const row = (await loadJobs(db, [id])).get(id)!, trips = Number(row.db_round_trips);
    if (process.env.TRIPS) console.error(`== ${trips} trips\n${log}${trace.map((t, i) => `  ${i + 1} ${t}`).join("\n")}`);
    clock.now += MIN;
    return { trips, log, text: `${trips} round trips: ${topSitesText(parseDbSites(row.db_sites), 12)}\n${log}` };
  };
  return { w, db, own, reach, ci, github, clock, pass };
}

/** Runs jobs until one did `last`, or a car landed; every one of them must stay within the limit. Tells what they did, with what each cost. */
async function live(t: Awaited<ReturnType<typeof setup>>, name: string, last: string): Promise<Set<string>> {
  const all = new Set<string>();
  for (let i = 0; i < 14 && !all.has(last); i++) {
    const { trips, log, text } = await t.pass();
    const did = new Set([...log.matchAll(/merge train app: ([a-z ]+) \{/g)].map(([, what]) => what!));
    for (const what of did) all.add(what);
    if (did.has("open")) t.ci.state = "success";
    console.error(`${name}, job ${i + 1}: ${trips} round trips: ${[...did].join(", ") || "nothing"}`);
    assert.ok(trips <= JOB_TRIPS_LIMIT, `${name}, job ${i + 1}: ${text}`);
  }
  return all;
}

test("no job of a car's life costs more round trips than a job may, with few PRs and with many", { skip }, async () => {
  for (const o of [{ n: 3 }, { n: 3, check: true }, { n: 224 }]) {
    const did = await live(await setup(o.n, o), JSON.stringify(o), "delete branch");
    for (const what of ["job", "cars", "open", "merge", "landed", "delete branch"]) assert.ok(did.has(what), `no job did "${what}"`);
  }
});

test("nor does one whose build met many conflicts, for sessions or for people", { skip }, async () => {
  for (const conflicts of [16, 50]) {
    const did = await live(await setup(conflicts + 10, { conflicts }), `${conflicts} conflicts`, "open");
    assert.ok(did.has("open"), "no car was made of the others");
  }
  const t = await setup(60, { conflicts: 50, person: true });
  const did = await live(t, "50 PRs out", "delete branch");
  assert.ok(did.has("tell") && did.has("out"), [...did].join());
  assert.ok(t.github.said.filter((what) => /comment/.test(what)).length > 10, "comments were sent");
});

test("nor does one that cancels the runs of many commits, or deletes many branches with an open pull request", { skip }, async () => {
  const t = await setup(0);
  for (let n = 1; n <= 8; n++) {
    const sha = hash("old", n);
    await t.db.prepare("INSERT INTO train_tips (repo, sha, tree, answers, branch) VALUES ('app', ?, 't', ?, 1)").run(sha, JSON.stringify(UNREAD));
    t.github.pulls.push({ number: 800 + n, ref: carBranch(sha), head: sha, state: "OPEN" });
  }
  t.ci.state = "running";
  assert.ok((await live(t, "8 commits", "cancel")).has("cancel"));
  t.ci.state = "success";
  assert.ok((await live(t, "8 branches", "delete branch")).has("delete branch"));
});

test("nor does one that lands a PR on its own CI while two others could", { skip }, async () => {
  for (const check of [false, true]) {
    const t = await setup(3, { check });
    t.ci.state = "success";
    let reads = 0;
    for (let i = 0; i < 14 && t.github.alone.length < 3; i++) {
      const { trips, text, log } = await t.pass();
      if (/merge train app: read \{/.test(log)) reads++;
      // A step with more to do is followed by the next at once; every third one comes a minute later, when the reads of the PRs are old.
      if (i % 3) t.clock.now -= MIN;
      console.error(`without a car${check ? ", with the merge check" : ""}, job ${i + 1}: ${trips} round trips, ${t.github.alone.length} landed`);
      assert.ok(trips <= JOB_TRIPS_LIMIT, text);
    }
    assert.deepEqual([t.github.alone.toSorted(), t.github.pulls, reads > 0], [[1, 2, 3], [], true]);
  }
});

test("nor does the shadow that judges which PRs could land without a car", { skip }, async () => {
  const t = await setup(3, { shadow: true });
  const { id } = await openBatch(t.db, { repo: "app", baseSha: hash("main"), commitSha: commit(4), parentId: null, taskId: null, members: [{ number: 4, head_oid: commit(4) }], at: new Date().toISOString(), build: null, runId: "old", prs: [4] });
  await updateBatches(t.db, "app", [{ id, at: new Date().toISOString(), set: { state: "merged" } }]);
  const { trips, text } = await t.pass();
  assert.match(text, /#4 could/);
  console.error(`the shadow: ${trips} round trips`);
  assert.ok(trips <= JOB_TRIPS_LIMIT, text);
});

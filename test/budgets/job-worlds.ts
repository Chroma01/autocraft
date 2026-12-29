// The world of each job type for test/budgets/job-trips.test.ts: `k` items for one job of the step, and what stands in for GitHub,
// Jev, the models and the workspaces while it runs. The test runs the job whole, through the job shell (src/runner/exec.ts), and
// the loaded steps are this module's (AUTOCRAFT_EXTRA_STEPS): a step runs its own `run` unless its world gives one, which calls the
// same function with fakes for what the registry's entry would reach outside the process.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setRunner } from "../../src/classify/run.ts";
import { grantWrite } from "../helpers/writers.ts";
import { fakeTaskRunner, reportingTaskRunner } from "../fake-runner.ts";
import { withLocalNotify } from "../helpers/local-notify.ts";
import { putRepos } from "../helpers/repos.ts";
import { repairMemberPr } from "../helpers/repair-git.ts";
import { coreOn, coreRows } from "../helpers/core.ts";
import { setup, trainDeps } from "../helpers/queue-world.ts";
import type { Db } from "../helpers/raw-db.ts";
import { validating } from "../gql.ts";
import { OPERATOR, T0, T1, tmpdir, world, type World } from "../world-db.ts";
import { github, waiting } from "./ci-read-world.ts";
import { runDupeCompare, type CompareDeps } from "../../src/dupes/compare.ts";
import type { CompareIssues, ComparePrs } from "../../src/dupes/group.ts";
import { runDupes } from "../../src/dupes/index.ts";
import { defaultCheckDeps } from "../../src/dupes/check.ts";
import { embedItems, toBlob } from "../../src/embed/store.ts";
import type { VectorIndex } from "../../src/embed/vectors.ts";
import { setEvalRepo } from "../../src/eval/schedule.ts";
import { runEval } from "../../src/eval/run.ts";
import { runGroom } from "../../src/groom/index.ts";
import { fillClassHashes, fillEmbedHashes, SCHEME_ID } from "../../src/itemhash.ts";
import { applyLabels, ensureLabels } from "../../src/labels/github.ts";
import { ALL_LABELS } from "../../src/labels/set.ts";
import { pollMainCi } from "../../src/mainci/index.ts";
import { INFRA_RECHECK_MS } from "../../src/item/contract.ts";
import { installFactsDeps } from "../../src/item/facts.ts";
import { codeVersion } from "../../src/runner/core-health.ts";
import { ciReadStep, mergeStep, taskStep } from "../../src/runner/core-steps.ts";
import { installEffectWriters } from "../../src/effects/outbox.ts";
import { queueMergeCheckEffects, writeMergeCheck } from "../../src/merge/check.ts";
import { runQueue } from "../../src/merge/adapter.ts";
import { BatchGit } from "../../src/merge/batch-git.ts";
import type { TrainDeps } from "../../src/merge/train/types.ts";
import { exec as realExec, type Exec } from "../../src/github/exec.ts";
import { EMPTY_TREE } from "../../src/github/git.ts";
import { openBurst, saveMainMark, updateCars } from "../../src/data/merge/train.ts";
import { classifyRun, setClassifyRun } from "../../src/data/triage/index.ts";
import { endRun, insertRun, insertTask, loadSteerRecord, loadTask, moveTask, updateSession } from "../../src/data/task/index.ts";
import { REPO_SETTINGS, saveSettings, setRepoSwitches, writeSetting } from "../../src/data/control/index.ts";
import { MESSAGE_PREFIX, readMessage, request, type RequestStore } from "../../src/commands/request.ts";
import type { KindModule } from "../../src/task/contract.ts";
import { sessionDeps, type SessionDeps } from "../../src/task/session.ts";
import type { WorkspaceDeps } from "../../src/task/workspace.ts";
import { relayWorkspaceCall, WorkspaceServer } from "../../src/build/workspace-relay.ts";
import { steerKeptReviews, steerReviewDeps } from "../../src/task/review/steer.ts";
import { claimCall, enqueueCall, parseClaim, STEER_HELPER } from "../../src/remote/calls.ts";
import { PROTOCOL_VERSION } from "../../src/remote/protocol.ts";
import { createToken } from "../../src/dash/mcp/tokens.ts";
import type { Querier } from "../../src/mirror.ts";
import { STEPS, type Params, type StepContext, type StepDef } from "../../src/runner/steps.ts";

export interface JobWorld {
  w: Pick<World, "db" | "file">;
  params: Params;
  /** The step's run with fakes for what is outside the process; absent: the registry's own. */
  run?: (ctx: StepContext) => Promise<string>;
  /** Asserts that the job did its work on every item. */
  did(): Promise<void>;
  close?(): Promise<void>;
}

/** The step's run of the world being measured. */
export const current: { run: StepDef["run"] | null } = { run: null };
export const steps: StepDef[] = STEPS.map((s) => ({ ...s, run: (ctx) => (current.run ?? s.run)(ctx) }));

/** Claims made: a process answers a repeated request id with its first lease, also on another database. */
let claims = 0;
/** The worlds of the main-ci job made so far. */
let worlds = 0;
/** GitHub's answer for the checks of a red head: one failed check, with no log to read. */
const redChecks = async (): Promise<string> => JSON.stringify({ check_runs: [{ id: 1, name: "gate / test", status: "completed", conclusion: "failure", started_at: T1 }] });
const AT = new Date(T1).toISOString();
const ns = (k: number): number[] => Array.from({ length: k }, (_, i) => i + 1);
const headOf = (i: number): string => `${i}`.padEnd(40, "a");
const count = async (w: Pick<World, "db">, sql: string): Promise<number> => Number((await w.db.prepare(sql).get() as { n: unknown }).n);
/** Two maintainers' Task Runners with room for every call at once. */
const room = async (db: Db): Promise<void> => { for (const login of ["bob", "carol"]) await reportingTaskRunner(db, login, 60, "maintainer"); };
/** A `jev` on PATH that is never run, and its answer to every request. */
function jev(answers: unknown): () => void {
  const dir = tmpdir("jev"), path = process.env.PATH;
  writeFileSync(join(dir, "jev"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  process.env.PATH = `${dir}:${path}`;
  const off = setRunner(async () => ({ code: 0, stderr: "", stdout: JSON.stringify({ answers, usage: { input_tokens: 10, output_tokens: 1 } }) }));
  return () => { off(); process.env.PATH = path; };
}

/** k open issues no classifier has read, in a repo with a classification run. */
const classify = (run: string, params: Params) => async (k: number): Promise<JobWorld> => {
  const w = await (await world()).repo();
  await setClassifyRun(w.db, "r1", "test");
  await w.db.run(w.db.k.insertInto("items").values(ns(k).map((number) => ({ repo: "app", number, kind: "issue", state: "OPEN", title: `Crash ${number}`, body: "It crashes.", author: "someone", created_at: T0, updated_at: T0 }))));
  await fillEmbedHashes(w.db);
  await fillClassHashes(w.db);
  await room(w.db);
  const off = jev({
    type: { choice: "bugfix", confidence: 0.97, probabilities: { bugfix: 0.97, feature: 0.03 } }, security: { noul: 0.05 }, needs_decision: { noul: 0.05 },
    impact: { choice: "P2", probabilities: { P2: 0.97, P3: 0.03 } },
  });
  return { w, params, did: async () => assert.equal(await count(w, `SELECT count(DISTINCT number) AS n FROM classifications WHERE run_id = '${run}' AND classifier = 'jev'`), k, "every issue has a verdict"), close: async () => off() };
};

/** A GitHub whose items are open with no labels and which applies every label write. `labels`: whether the repo has the label set. */
const labelGithub = (labels: boolean): Querier => validating({
  spent: 0, remaining: 5000,
  async query(query: string, vars: Record<string, unknown>) {
    if (query.startsWith("mutation")) {
      const out: Record<string, unknown> = {};
      for (let i = 0; `i${i}` in vars; i++) out[`m${i}`] = { labelable: { updatedAt: T0, labels: { nodes: (vars[`l${i}`] as string[]).map((id) => ({ name: id.slice(2) })) } } };
      return query.includes("createLabel") ? { createLabel: { label: { id: "L:new", name: "new" } } } : out;
    }
    if (query.includes("issueOrPullRequest")) {
      const nums = [...query.matchAll(/n(\d+): issueOrPullRequest/g)].map((m) => Number(m[1]));
      return { repository: Object.fromEntries(nums.map((n) => [`n${n}`, { id: `P${n}`, state: "OPEN", updatedAt: T0, labels: { nodes: [] } }])) };
    }
    return { repository: { id: "R", ...Object.fromEntries(ALL_LABELS.map((l, i) => [`l${i}`, labels ? { id: `L:${l.name}`, name: l.name } : null])) } };
  },
});

/** Git against a local bare repository that stands in for GitHub's. */
function localGit(remote: string): Exec {
  return async (cmd, args, opts) => {
    if (cmd === "gh") return args[1] === "user" ? { code: 0, stdout: JSON.stringify({ login: "box", id: 7, node_id: "U_box" }), stderr: "" } : { code: 1, stdout: "", stderr: `no gh in this world: ${args.join(" ")}` };
    const out: string[] = [];
    for (let i = 0; i < args.length; i++) {
      // The cache's hardening forbids local transports; the stand-in is one.
      if (args[i] === "-c" && /^(protocol\.file\.allow|safe\.bareRepository)=/.test(args[i + 1] ?? "")) { i++; continue; }
      out.push(/^https:\/\/github\.com\/.*\/app\.git$/.test(args[i]!) ? remote : args[i]!);
    }
    return await realExec(cmd, out, opts);
  };
}

/** A green car of k queued PRs on the default branch: the job lands it. */
async function greenCar(k: number): Promise<JobWorld> {
  const w = await setup(k);
  await saveSettings(w.db, [{ key: REPO_SETTINGS.mergeCheck.name, repo: "app", value: "off" }], "test");
  const root = tmpdir("job-trips-git"), remote = join(root, "remote.git"), exec = localGit(remote);
  assert.equal((await realExec("git", ["init", "--bare", "--quiet", "-b", "main", remote])).code, 0);
  const git = new BatchGit(exec, root, "app");
  await git.init();
  const env = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  const commit = async (msg: string, ...parents: string[]): Promise<string> => (await git.must(["commit-tree", EMPTY_TREE, ...parents.flatMap((p) => ["-p", p]), "-m", msg], { env })).trim();
  const base = await commit("base");
  await git.must(["push", "--quiet", remote, `${base}:refs/heads/main`]);
  let tip = base;
  const heads = new Map<number, string>();
  for (const i of ns(k)) {
    const head = await commit(`pr ${i}`, base), was = headOf(i);
    heads.set(i, head);
    tip = await commit(`Merge #${i}`, tip, head);
    await w.db.run(w.db.k.updateTable("items").set({ head_oid: head }).where("number", "=", i));
    await w.db.run(w.db.k.updateTable("pr_checks").set({ head_oid: head }).where("number", "=", i));
    await w.db.run(w.db.k.updateTable("outside_reads").set({ head }).where("head", "=", was));
    await w.db.run(w.db.k.updateTable("item_state").set({ accepted_head: head, merge_head: head, wait_detail: JSON.stringify({ head, running: 0, total: 1 }) }).where("number", "=", i));
  }
  await saveMainMark(w.db, "app", { sha: base, by: "train", at: T0 });
  const [car] = await openBurst(w.db, [{ repo: "app", base, tip, below: null, root: base, members: ns(k).map((number) => ({ number, head: heads.get(number)!, resolved: false })), state: "open" }], T0, "test");
  await updateCars(w.db, "app", [{ id: car!.id, at: T0, set: { pr: { number: 901, url: "https://github.com/home-org/app/pull/901" }, fork: "home-org/app", prAt: T0 } }]);
  const querier = {
    spent: 0, remaining: 5000,
    query: async (q: string) => {
      if (q.includes("latestOpinionatedReviews")) return { repository: { pullRequest: { reviewDecision: null, latestOpinionatedReviews: { totalCount: 0, nodes: [] } } } };
      if (q.includes("reviewThreads")) return { repository: { pullRequest: { reviews: { nodes: [] }, reviewThreads: { nodes: [] } } } };
      return { repository: Object.fromEntries([...q.matchAll(/pullRequest\(number: (\d+)\)/g)].map(([, n]) => [`pr${n}`, { number: Number(n), state: "OPEN", isDraft: false, headRefOid: heads.get(Number(n)), mergeable: "MERGEABLE", maintainerCanModify: false }])) };
    },
  } as unknown as Querier;
  const none = trainDeps();
  const remoteMain = async (): Promise<string> => (await realExec("git", ["--git-dir", remote, "rev-parse", "refs/heads/main"])).stdout.trim();
  const train: TrainDeps = {
    ...none, exec, querier, root, mainHead: remoteMain,
    ci: { ...none.ci!, read: async () => ({ state: "green", ended: true, runs: [], first: null, at: T0 }), tipGreen: async () => ({ green: true }) },
  };
  return {
    w, params: {},
    run: async (ctx) => {
      const r = await mergeStep(ctx.db, AT, {
        querier: null, send: async () => ({ ok: true as const, result: null }),
        merge: { run: (db, repo, job, apply, o) => runQueue(db, repo, job, { train, log: ctx.log, ...(apply && { apply }), ...o }) },
      }, { job: { id: ctx.job.id, resumes: 0, epoch: null }, log: ctx.log, timeUp: ctx.timeUp });
      return r.note ?? `${r.did} merge events`;
    },
    did: async () => {
      assert.equal(await remoteMain(), tip, "the car landed");
      assert.equal(await count(w, "SELECT count(*) AS n FROM merges"), k, "every PR of the car is recorded merged");
    },
  };
}

export const WORLDS: Readonly<Record<string, (k: number) => Promise<JobWorld>>> = {
  "classify-new": classify("r1", { limit: 5000 }),
  "classify-all": classify("r2", { run: "r2", limit: 5000 }),

  embed: async (k) => {
    const w = await (await world()).repo();
    for (const i of ns(k)) await w.issue(i, { title: `crash ${i}` });
    return {
      w, params: {},
      run: async (ctx) => `embedded ${(await embedItems(ctx.db, { id: "m", dim: 2, embed: async (texts) => texts.map(() => new Float32Array([1, 0])) })).embedded} items`,
      did: async () => assert.equal(await count(w, "SELECT count(*) AS n FROM item_embeddings"), k),
    };
  },

  // The label set is fixed: `k` changes nothing in this job.
  "labels-ensure": async () => {
    const w = await (await world()).repo();
    let made = 0;
    const gh = labelGithub(false);
    return {
      w, params: { repo: "app" },
      run: async (ctx) => { made = (await ensureLabels(gh, "app", true, { db: ctx.db, login: OPERATOR }, async () => {}, { operator: OPERATOR })).length; return `created ${made} labels`; },
      did: async () => assert.equal(made, ALL_LABELS.length),
    };
  },

  "labels-apply": async (k) => {
    const w = await (await world()).repo();
    for (const i of ns(k)) await w.pr(i);
    await w.db.run(w.db.k.updateTable("items").set({ embed_hash: "h", class_hash: "c", class_scheme: SCHEME_ID }).where("repo", "=", "app"));
    await w.db.run(w.db.k.insertInto("item_priority").values(ns(k).map((number) => ({ repo: "app", number, text_hash: "h", impact: "P2", score: 0, model: "jev", at: T0 }))));
    await setClassifyRun(w.db, "r1", "test");
    let labelled = 0;
    return {
      w, params: { repo: "app" },
      run: async (ctx) => { labelled = (await applyLabels(ctx.db, labelGithub(true), "app", { runId: (await classifyRun(ctx.db))!, apply: true, by: "pipeline", wait: async () => {}, onLabeled: ctx.handled })).labeled; return `labelled ${labelled}`; },
      did: async () => assert.equal(labelled, k),
    };
  },

  // k repos whose default branch just turned red, each with its failures to read. The poll remembers what it sent per repo in the
  // process, so every world names its repos anew.
  "main-ci": async (k) => {
    const w = await world(), n = ++worlds, repos = ns(k).map((i) => `red${n}-${i}`);
    await putRepos(w.db, repos.map((name) => ({ name, visibility: "public", default_branch: "main", synced_at: T0 })));
    await w.db.run(w.db.k.insertInto("tracked_repos").values(repos.map((name) => ({ name, added_by: "t", added_at: T0, pipeline: 1 }))));
    await writeSetting(w.db, "core_v2", "1");
    const client = {
      spent: 0, remaining: null,
      query: async (q: string, vars: Record<string, string>) => (q.includes("defaultBranchRef")
        ? Object.fromEntries(Object.keys(vars).map((key) => [`r${key.slice(1)}`, { defaultBranchRef: { name: "main", target: {
          oid: key.slice(1).padEnd(40, "b"), committedDate: T1, messageHeadline: "Change",
          statusCheckRollup: { contexts: { nodes: [{ __typename: "CheckRun", name: "gate / test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: null, checkSuite: null }] } },
        } } }]))
        : {}),
    } as unknown as Querier;
    return {
      w, params: {},
      run: async (ctx) => `read ${(await pollMainCi(ctx.db, client, undefined, ctx.log, redChecks)).repos} repos`,
      did: async () => assert.equal(await count(w, "SELECT count(*) AS n FROM main_ci_failures"), k, "every red head's failures are read"),
    };
  },

  prioritize: async (k) => {
    const w = await (await world()).repo();
    for (const i of ns(k)) await w.issue(i, { title: `crash ${i}` });
    await setClassifyRun(w.db, "r1", "test");
    await fillEmbedHashes(w.db);
    await fillClassHashes(w.db);
    // Classified at their present text: the classify job, which asks the priority too, is not due.
    await w.db.prepare("UPDATE classifications SET input_hash = (SELECT class_hash FROM items i WHERE i.repo = classifications.repo AND i.number = classifications.number)").run();
    await room(w.db);
    const off = jev({ impact: { choice: "P2", probabilities: { P2: 0.97, P3: 0.03 } } });
    return { w, params: {}, did: async () => assert.equal(await count(w, "SELECT count(*) AS n FROM item_priority WHERE impact = 'P2'"), k), close: async () => off() };
  },

  // 2k embedded issues never scanned, 2i-1 and 2i alike: the job scans them and checks the k pairs it finds.
  dupes: async (k) => {
    const w = await (await world()).repo();
    for (const i of ns(2 * k)) await w.issue(i, { title: `crash ${i}` });
    await fillEmbedHashes(w.db);
    await room(w.db);
    const hashes = await w.db.all(w.db.k.selectFrom("items").select(["number", "embed_hash"]).where("repo", "=", "app"));
    await w.db.run(w.db.k.insertInto("item_embeddings").values(hashes.map((r) => ({ repo: "app", number: Number(r.number), model: "m", hash: r.embed_hash!, vec: toBlob(new Float32Array([1])), at: T0 }))));
    const index = {
      embedder: { id: "m" }, ready: async () => {}, vectorOf: async (_db: Db, _repo: string, n: number) => new Float32Array([n]),
      nearest: async (_db: Db, v: Float32Array) => [{ repo: "app", number: v[0]! % 2 ? v[0]! + 1 : v[0]! - 1, score: 0.95 }],
    } as unknown as VectorIndex;
    // Jev is sure no pair is a duplicate.
    const off = jev(Object.fromEntries(ns(200).map((i) => [`same_${i}`, { noul: 0.01 }])));
    return {
      w, params: {},
      run: async (ctx) => { const r = await runDupes(ctx.db, { limit: 2000, onHandled: ctx.handled, cancelled: ctx.cancelled, by: "pipeline" }, ctx.log, { index, check: defaultCheckDeps(ctx.db) }); return `scanned ${r.scanned}, checked ${r.checked}`; },
      did: async () => assert.equal(await count(w, "SELECT count(*) AS n FROM duplicate_pairs WHERE checked_at IS NOT NULL"), k, "every pair is checked"),
      close: async () => off(),
    };
  },

  rank: async (k) => {
    const w = await (await world()).repo();
    for (const i of ns(k)) await w.issue(i, { impact: "P2" });
    return { w, params: {}, did: async () => assert.equal(await count(w, "SELECT count(*) AS n FROM item_rank"), k) };
  },

  "dupes-compare": async (k) => {
    const w = await (await world()).repo(), repos = ns(k).map((i) => `dup${i}`);
    await room(w.db);
    await putRepos(w.db, repos.map((name) => ({ name, visibility: "public", default_branch: "main" })));
    await w.db.run(w.db.k.insertInto("tracked_repos").values(repos.map((name) => ({ name, added_by: "t", added_at: T0, pipeline: 0 }))));
    await setRepoSwitches(w.db, repos.map((repo) => ({ repo, on: true })), "t");
    await w.db.run(w.db.k.insertInto("items").values(repos.flatMap((repo) => [1, 2].map((number) => ({ repo, number, kind: "issue", state: "OPEN", title: `crash in ${repo}`, body: "when empty", author: "someone", created_at: T0, updated_at: T0 })))));
    await fillEmbedHashes(w.db);
    const hashes = new Map((await w.db.all(w.db.k.selectFrom("items").select(["repo", "number", "embed_hash"]))).map((r) => [`${r.repo}#${r.number}`, r.embed_hash!]));
    await w.db.run(w.db.k.insertInto("duplicate_pairs").values(repos.map((repo) => ({ repo, a: 1, b: 2, a_hash: hashes.get(`${repo}#1`)!, b_hash: hashes.get(`${repo}#2`)!, similarity: 0.9, verdict: "duplicate", by_operator: 0, created_at: T0 }))));
    const deps: CompareDeps = {
      fetchDiff: async () => ({ ok: false, error: "no diff" }) as never, now: () => new Date(),
      ask: (async (_id: string, _model: string, input: ComparePrs | CompareIssues) => {
        const numbers = ("issues" in input ? input.issues : input.prs).map((i) => Number(i.ref.slice(1))), keep = Math.min(...numbers);
        return { text: JSON.stringify({ keep, reason: "oldest", summary: null, why: null, others: numbers.filter((n) => n !== keep).map((number) => ({ number, adds: [] })) }), usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: null } };
      }) as CompareDeps["ask"],
    };
    return {
      w, params: {},
      run: async (ctx) => `${(await runDupeCompare(ctx.db, { limit: 200, onHandled: ctx.handled }, ctx.log, deps)).compared} compared`,
      did: async () => assert.equal(await count(w, "SELECT count(DISTINCT repo) AS n FROM dupe_groups"), k),
    };
  },

  // k model calls that waited in the queue while a Task Runner was idle, each of another step: k causes to look at.
  eval: async (k) => {
    const w = await (await world()).repo(), now = Date.now();
    await setEvalRepo(w.db, "app", OPERATOR);
    await w.db.run(w.db.k.insertInto("remote_helpers").values({ token_id: 1, login: "maintainer", readiness: "ready", harness: "claude", models: "{}", reserve: "{}", reported_at: now, slots: 2, busy: 0 }));
    const since = now - 45 * 60_000;
    await w.db.run(w.db.k.insertInto("remote_calls").values(ns(k).map((i) => ({
      id: i, step: `step${i}`, stage: 7, prompt_id: `step${i}.patch`, prompt_version: "v", tier: "top", effort: "high", asked_model: "opus", bundle: "{}", state: "queued",
      items: JSON.stringify([{ repo: "app", number: 4 }]), repo: "app", since, seen_at: now, queued_since: since, max_attempts: 2, timeout_ms: 1_200_000,
    }))));
    let groups = 0;
    return {
      w, params: { repo: "app" },
      run: async (ctx) => {
        const r = await runEval(ctx.db, { repo: "app", by: { operator: OPERATOR }, onHandled: ctx.handled, stopping: ctx.stopping }, ctx.log, {
          now: () => now, runnerFreshMs: 10 * 60_000, checks: async () => [], checkout: async () => null,
          ask: async () => ({ value: { real_defect: false, severity: "low", title: "Intended wait", cause: "A documented wait.", evidence: [], fix: "" }, model: "opus" }),
        });
        ctx.usageRun(r.runId);
        groups = r.groups;
        return `${r.groups} groups, ${r.investigated} investigated`;
      },
      did: async () => assert.ok(groups >= k, `${groups} causes of ${k}`),
    };
  },

  // k issues AutoCraft filed, each done by a merged pull request: the job closes every one.
  groom: async (k) => {
    const w = await (await world()).repo();
    await writeSetting(w.db, "app_slugs", JSON.stringify(["autocraft-app"]));
    for (const i of ns(k)) {
      await w.db.prepare("INSERT INTO items (repo, number, kind, state, title, body, author, created_at, updated_at) VALUES ('app', ?, 'issue', 'OPEN', ?, 'Return None.', 'autocraft-app', ?, ?)").run(i, `Follow-up ${i}`, T0, T0);
      await w.db.prepare(`INSERT INTO items (repo, number, kind, state, title, body, author, created_at, updated_at, merged_at, base_ref, closing_issues, head_oid)
        VALUES ('app', ?, 'pr', 'MERGED', 'Fix', '', 'regular', ?, ?, ?, 'main', ?, ?)`).run(1000 + i, T1, T1, T1, JSON.stringify([i]), `sha${i}`);
    }
    const dir = tmpdir("groom-checkout");
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src/table.rs"), "// line\n".repeat(20));
    let checked = 0;
    return {
      w, params: { repo: "app" },
      run: async (ctx) => {
        const r = await runGroom(ctx.db, { repo: "app", sweep: false, by: { operator: OPERATOR }, onHandled: ctx.handled, stopping: ctx.stopping }, ctx.log, {
          now: () => new Date("2026-02-01T00:00:00.000Z"), querier: w.gh.querier, gh: async () => ({ code: 1, out: "", err: "no reads" }),
          exec: async (_c, args) => ({ code: 0, stdout: `https://github.com/home-org/app/issues/${args[2]}#issuecomment-1\n`, stderr: "" }),
          diffOf: async () => ({ ok: true, text: "diff --git a/src/table.rs b/src/table.rs\n" }), checkout: async () => dir,
          confirm: async () => ({ value: { verdict: "done", evidence: [{ path: "src/table.rs", line: 12, change: "returns None" }], missing: [] }, model: "claude-sonnet" }),
        });
        ctx.usageRun(r.runId);
        checked = r.checked;
        return `${checked} checked`;
      },
      did: async () => assert.ok(checked >= Math.min(k, 10), `${checked} issues were checked`),
    };
  },

  // k waits whose time came due.
  item: async (k) => {
    const w = await (await world()).repo();
    installFactsDeps({ sensitive: async () => ({ reasons: [], mergeBase: "b".repeat(40) }), readHead: async () => ({ kind: "skip", why: "not read in this test" }) });
    const at = (ms: number): string => new Date(Date.parse(T0) + ms).toISOString();
    const health = { releasedFor: [codeVersion()], layers: {}, releases: [] };
    await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1'), ('core_health', ?), ('core_due_at', ?)").run(JSON.stringify(health), at(INFRA_RECHECK_MS / 2));
    for (const i of ns(k)) {
      await w.pr(i, { head: headOf(i), author: `dev${i}` });
      await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, accepted_head, wait_kind, wait_ref, wait_since, wait_until, wait_detail, updated_at)
        VALUES ('app', ?, 'pr', 'waiting', 'merge', 'op', ?, 'github', ?, 'backoff', 'review', ?, ?, '{}', ?)`).run(i, T0, headOf(i), T0, T1, T0);
    }
    return { w, params: {}, did: async () => assert.equal(await count(w, `SELECT count(*) AS n FROM item_state WHERE wait_kind = 'backoff' AND wait_until = '${T1}'`), 0, "every wait due was re-checked") };
  },

  // A review task on an item with k comments: its session is asked twice (the first reply is no report) on a Task Runner that makes
  // k tool calls, served outside the job as the pool's tool host serves them. The workspace is ready at once.
  task: async (k) => {
    const w = await (await world()).repo(), head = headOf(1), now = new Date().toISOString(), db = withLocalNotify(w.db);
    installFactsDeps({ sensitive: async () => ({ reasons: [], mergeBase: "b".repeat(40) }), readHead: async () => ({ kind: "skip", why: "not read in this test" }) });
    await saveSettings(db, [{ key: "core_v2", value: "1" }, { key: "workspace_tool_host", value: "pool" }], "test");
    await w.pr(1, { head, author: "dev1" });
    await db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, accepted_head, updated_at)
      VALUES ('app', 1, 'pr', 'working', 'merge', 'op', ?, 'github', ?, ?)`).run(T0, head, T0);
    await db.run(db.k.insertInto("comments").values(ns(k).map((i) => ({ repo: "app", number: 1, id: `C${i}`, author: "someone", body: `Comment ${i}`, created_at: T0 }))));
    await db.prepare("INSERT INTO build_envs (id, label, kind, enabled, slots, key_hash, created_at) VALUES ('pods', 'pods', 'kubernetes', 1, 8, 'k', ?)").run(T0);
    const ws = Number((await db.get(db.k.insertInto("workspaces").values({ repo: "app", base_sha: head, env_id: "pods", state: "ready", state_at: now, created_at: now, updated_at: now }).returning("id")))!.id);
    const workspace: WorkspaceDeps = {
      async workspaceFor(d, s, seed) {
        await updateSession(d, s.id, { workspaceId: String(ws), head: seed.ref ?? head });
        s.workspaceId = String(ws);
        s.head = seed.ref ?? head;
        return { id: String(ws), repo: s.item.repo, head: s.head };
      },
      async placeInputs() {}, async readChange() { return null; }, async releaseWorkspace() {},
    };
    const inputs: SessionDeps["inputs"] = {
      item: async () => ({ title: "Change", body: "", comments: [] }), parts: async () => [], question: async () => null, standing: async () => null, repoDocs: async () => [],
      reference: async () => false, isPr: async () => false, ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false, consumers: async () => [],
    };
    const review: KindModule = {
      kind: "review", seed: () => ({ at: "head", ref: null }), prompt: () => "Review the change.", scopeSentence: () => null,
      end: (_t, r) => ({ end: "outcome", outcome: r.outcome, result: { summary: r.summary } }) as never,
    };
    let asked = 0;
    const runner = await fakeTaskRunner(db, async (b) => {
      if (asked++) return { text: JSON.stringify({ outcome: "replied", summary: "Looks right." }), sessionId: `s-${b.callId}` };
      const runId = Number((await db.get(db.k.selectFrom("remote_calls").select("run_id").where("id", "=", b.callId)))!.run_id);
      const server = await WorkspaceServer.open(db, b.callId);
      try {
        for (const i of ns(k)) await relayWorkspaceCall(db, { id: b.callId, runId }, "read", { path: `src/${i}.rs` }, { live: async () => true });
      } finally {
        await server?.end();
      }
      return { text: "I looked at the change.", sessionId: `s-${b.callId}` };
    }, "op", "operator", {
      helperVersion: STEER_HELPER,
      // The runner takes a call once the job's wait has looked at it queued, so the wait's reads do not depend on which comes first (none while no call is queued: a claim sent just before the call was queued would take it unseen).
      claimWhen: async () => {
        const queued = await db.get(db.k.selectFrom("remote_calls").select("room_seen_at").where("state", "=", "queued").orderBy("id", "desc").limit(1));
        return queued != null && queued.room_seen_at !== null;
      },
    });
    const task = await insertTask(db, { item: { repo: "app", number: 1 }, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: head }, T1);
    return {
      w, params: { repo: "app", number: 1, task: task.id, login: "op" },
      run: async (ctx) => {
        const r = await taskStep(ctx.db, new Date().toISOString(), { kinds: { review }, session: { ...sessionDeps, workspace, inputs }, probe: async () => new Map() },
          { taskId: task.id, login: "op", item: { repo: "app", number: 1 }, job: { id: ctx.job.id, resumes: 0 }, log: ctx.log });
        return r.note ?? `${r.did} ran`;
      },
      did: async () => { assert.equal((await loadTask(db, task.id))?.state, "done"); assert.equal(asked, 2, "the session was asked twice"); },
      close: async () => await runner.stop(),
    };
  },

  // One message sent for k pull requests, which Jev and Haiku read.
  read: async (k) => {
    const w = await (await world()).repo(), sent = new Date(Date.parse(T0) + 3_600_000).toISOString();
    for (const i of ns(k)) await w.pr(i);
    await coreOn(w.db);
    await coreRows(w.db);
    const store: Partial<RequestStore> = { refusal: async () => null, talk: async () => ({ state: "own", changes: true }) };
    const items = ns(k).map((number) => ({ repo: "app", number }));
    const r = await request(w.db, { actor: { login: OPERATOR, githubId: null }, on: null, items, text: "please park all of these for now", via: "discord", replyTo: "discord:1/2/3" },
      { replyLater: true, refuseWithoutRunner: true, readers: { choose: async () => null, translate: async () => "no-runner", score: async () => null }, store, now: () => sent });
    assert.equal(r.kind, "waiting");
    const key = r.kind === "waiting" ? r.said : "";
    return {
      w, params: { repo: "app", number: 1, message: key.slice(MESSAGE_PREFIX.length) },
      run: async (ctx) => await readMessage(ctx.db, { item: { repo: "app", number: 1 }, key }, {
        readers: { choose: async () => null, translate: async () => ({ plan: { kind: "skills", skills: [{ skill: "hold" }], weight: null }, confidence: 0.9 }), score: async () => 0.97 },
        store, now: () => new Date(Date.parse(sent) + 60_000).toISOString(),
      }),
      did: async () => {
        assert.equal(await count(w, "SELECT count(*) AS n FROM item_state WHERE parked_kind = 'hold'"), k, "the hold applied to every pull request");
        assert.ok(await count(w, "SELECT count(*) AS n FROM item_events WHERE kind = 'reply'") > 0, "the message is answered");
      },
    };
  },

  // A kept review with k live calls in its workspace.
  steer: async (k) => {
    const w = await (await world()).repo(), from = "a".repeat(40), to = "b".repeat(40), now = new Date().toISOString(), item = { repo: "app", number: 1 };
    await writeSetting(w.db, "call_steering", "1");
    await w.pr(1, { head: from });
    // A Task Runner that states no number of slots takes four calls at once.
    const callers = await Promise.all(ns(Math.ceil(k / 4)).map(async (i) => {
      const login = `runner${i}`;
      await w.db.run(w.db.k.insertInto("access").values({ login, role: "maintainer" }));
      await grantWrite(w.db, login);
      return { tokenId: (await createToken(w.db, login, "helper", { kind: "runner" })).row.id, login, role: "maintainer" as const };
    }));
    const task = await insertTask(w.db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: from }, now);
    assert.ok(await moveTask(w.db, task.id, ["queued"], { state: "running", at: now }));
    const ws = Number((await w.db.get(w.db.k.insertInto("workspaces").values({ repo: "app", base_sha: from, env_id: "pods", state: "ready", state_at: now, created_at: now, updated_at: now }).returning("id")))!.id);
    const run = await insertRun(w.db, { taskId: task.id, try: 1, runner: { login: "runner1", helper: null }, callId: null, workspaceId: String(ws), claimedAt: now });
    for (let i = 0; i < k; i++) {
      const id = await enqueueCall(w.db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [item], level: 2, maxAttempts: 3, bundle: {
        promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 600, maxTurns: 10, stdin: "review it", system: null, mounts: [], mcpServers: [], keepSession: false, hints: { claude: { args: ["-p", "--output-format", "stream-json", "--verbose"] } },
      } });
      const claim = await claimCall(w.db, callers[Math.floor(i / 4)]!, parseClaim({ requestId: `job-trips-steer-${String(++claims).padStart(5, "0")}`, protocol: PROTOCOL_VERSION, helperVersion: STEER_HELPER, harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" }, steer: true }), async () => true);
      assert.equal(claim.lease?.id, id);
      await w.db.run(w.db.k.updateTable("remote_calls").set({ workspace_id: ws }).where("id", "=", id));
    }
    return {
      w, params: { ...item, task: task.id, head: to },
      run: async (ctx) => {
        await steerKeptReviews(ctx.db, item, [task.id], to, { ...steerReviewDeps, enabled: async () => true, ready: async () => true, place: async () => {}, log: ctx.log, delta: async () => ({ from, to, base: "main", delta: "diff --git a/a b/a\n" }) });
        return "steered";
      },
      did: async () => assert.equal((await loadSteerRecord(w.db, run.id))?.calls.length, k, "every live call got the note"),
    };
  },

  merge: greenCar,

  // k approved PRs of four repos whose CI ended since their last read.
  "ci-read": async (k) => {
    const w = await waiting(k);
    return {
      w, params: {},
      run: async (ctx) => `${(await ciReadStep(ctx.db, new Date().toISOString(), { querier: github(() => "MERGEABLE") }, { log: ctx.log, timeUp: ctx.timeUp })).did} pull requests read`,
      did: async () => {
        assert.equal(await count(w, "SELECT count(*) AS n FROM pr_checks WHERE mergeable = 'MERGEABLE'"), k, "every PR is read");
        assert.equal(await count(w, "SELECT count(*) AS n FROM item_event_inbox"), 0, "every reading was applied");
      },
    };
  },

  effects: async (k) => {
    const w = await setup(k);
    let runs = 0;
    const exec: Exec = async () => ({ code: 0, stdout: JSON.stringify({ id: ++runs }), stderr: "" });
    installEffectWriters({ "merge-check": (db, e, row, batch) => writeMergeCheck(db, e, row, { exec, mint: async () => "installation-token", ...(batch && { batch }) }) });
    await queueMergeCheckEffects(w.db, AT);
    return { w, params: {}, did: async () => assert.equal(runs, k, "every check is created"), close: async () => installEffectWriters({}) };
  },

  status: async (k) => {
    const w = await setup(k);
    return { w, params: {}, did: async () => assert.ok(await count(w, "SELECT count(*) AS n FROM effects WHERE kind = 'merge-check'") >= k, "every PR's check is queued") };
  },

  // k PRs approved for merge whose rows missed the event that starts their work: the sweep moves each.
  sweep: async (k) => {
    const w = await (await world()).repo();
    installFactsDeps({ sensitive: async () => ({ reasons: [], mergeBase: "b".repeat(40) }), readHead: async () => ({ kind: "skip", why: "not read in this test" }) });
    await writeSetting(w.db, "core_v2", "1");
    for (const i of ns(k)) {
      await w.pr(i, { head: headOf(i), author: `dev${i}`, ci: "pending" });
      await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, accepted_head, updated_at)
        VALUES ('app', ?, 'pr', 'working', 'merge', 'op', ?, 'github', ?, ?)`).run(i, T0, headOf(i), T0);
    }
    await w.db.run(w.db.k.updateTable("items").set({ base_ref: "main" }).where("repo", "=", "app"));
    return { w, params: {}, did: async () => assert.equal(await count(w, `SELECT count(*) AS n FROM item_state WHERE updated_at <> '${T0}'`), k, `every PR's step ran: ${JSON.stringify((await w.rows("SELECT state, wait_kind, updated_at FROM item_state LIMIT 2")))}`) };
  },

  // k PRs sent with `batch and fix` a minute ago: the job forms their batches. The jobs that move a batch on: test/budgets/repair-jobs.test.ts.
  repair: async (k) => {
    const w = await (await world()).repo();
    installFactsDeps({ sensitive: async () => ({ reasons: [], mergeBase: "b".repeat(40) }), readHead: async () => ({ kind: "skip", why: "not read in this test" }) });
    await writeSetting(w.db, "core_v2", "1");
    for (const i of ns(k)) await repairMemberPr(w, i, headOf(i), null);
    const did = async (): Promise<void> => {
      const formed = (await w.rows("SELECT members FROM repair_batches") as { members: string }[]).flatMap((b) => JSON.parse(b.members) as unknown[]);
      assert.equal(formed.length, k, "every PR sent is in a batch");
      assert.equal(await count(w, "SELECT count(*) AS n FROM item_event_inbox"), k, "and is told so");
    };
    return { w, params: {}, did };
  },

  // k tasks that ended in the last week, each with its job.
  estimates: async (k) => {
    const w = await (await world()).repo();
    const now = Date.now(), ago = (min: number): string => new Date(now - min * 60_000).toISOString();
    for (const i of ns(k)) {
      await w.pr(i, { head: headOf(i) });
      const t = await insertTask(w.db, { item: { repo: "app", number: i }, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: headOf(i) }, ago(90));
      const r = await insertRun(w.db, { taskId: t.id, try: 1, runner: { login: "op", helper: null }, callId: null, workspaceId: null, claimedAt: ago(80) });
      await endRun(w.db, r.id, { end: "outcome", outcome: "replied", result: { summary: "Looked." } }, { at: ago(60) });
      assert.ok(await moveTask(w.db, t.id, ["queued"], { state: "done", at: ago(60), outcome: "replied", result: { summary: "Looked." } }));
      await w.db.run(w.db.k.insertInto("jobs").values({ step: "task", params: JSON.stringify({ repo: "app", number: i, task: t.id }), repo: "app", requested_by: "core", requested_at: ago(81), state: "done", started_at: ago(80), ended_at: ago(60) }));
    }
    return { w, params: {}, did: async () => assert.ok(await count(w, "SELECT count(*) AS n FROM resource_estimates") > 0, "the tasks were measured") };
  },
};

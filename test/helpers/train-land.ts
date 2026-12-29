// The world of the merge train's landing tests (test/merge-train-land.test.ts, test/merge-train-conflict.test.ts): a bare repository
// standing in for GitHub, its queue, live reads and car CI, as the tests need them.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Transient } from "../../src/mirror.ts";
import { exec as realExec, type Exec } from "../../src/github/exec.ts";
import { EMPTY_TREE } from "../../src/github/git.ts";
import { BatchGit } from "../../src/merge/batch-git.ts";
import { openBurst, saveMainMark, updateCars } from "../../src/data/merge/train.ts";
import { land } from "../../src/merge/train/land.ts";
import { saveMergeCheck } from "../../src/data/merge/checks.ts";
import type { MergeEvent } from "../../src/merge/train/events.ts";
import type { CarCi, PassCtx, Waiting } from "../../src/merge/train/types.ts";
import { AUTO_RULE } from "../../src/item/contract.ts";
import { SCRATCH } from "../scratch.ts";
import { connectDb, type Db } from "./raw-db.ts";
import { putRepos } from "./repos.ts";

export const REPO = "app";
export const T0 = "2026-12-01T10:00:00.000Z";
let n = 0;

/** The box account `gh api user` answers with, for the rebuilt cars' merge commits. */
export const BOX_USER = JSON.stringify({ login: "box", id: 7, node_id: "U_box" });

/**
 * A local bare repository standing in for GitHub's `home-org/app`, and an exec that sends the cache's pushes there. The gh CLI
 * never runs: `gh api user` answers as the box account and any other gh call fails the test.
 */
export function remoteExec(remote: string): Exec {
  return async (cmd, args, opts) => {
    if (cmd === "gh") {
      if (args[0] === "api" && args[1] === "user") return { code: 0, stdout: BOX_USER, stderr: "" };
      throw new Error(`unexpected gh call in the test: gh ${args.join(" ")}`);
    }
    const out: string[] = [];
    for (let i = 0; i < args.length; i++) {
      // The cache's hardening forbids local transports; the stand-in remote is one.
      if (args[i] === "-c" && /^(protocol\.file\.allow|safe\.bareRepository)=/.test(args[i + 1] ?? "")) { i++; continue; }
      out.push(args[i] === "https://github.com/home-org/app.git" ? remote : args[i]!);
    }
    return realExec(cmd, out, opts);
  };
}

export async function world() {
  const dir = join(SCRATCH, `land-${process.pid}-${++n}`);
  mkdirSync(dir, { recursive: true });
  const db = await connectDb(join(dir, "db.sqlite"));
  // The queued PRs are the automatic merge rule's: their landing needs the pipeline and the repo's Merge switch on.
  await db.run(db.k.insertInto("tracked_repos").values({ name: REPO, pipeline: 1, fix_on: 1, merge_on: 1 }).onConflict((oc) => oc.doNothing()));
  await putRepos(db, { name: REPO, default_branch: "main" });
  await db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1'), ('pipeline_enabled', '1')").run();
  const remote = join(dir, "remote.git");
  const exec = remoteExec(remote);
  if ((await realExec("git", ["init", "--bare", "--quiet", "-b", "main", remote])).code !== 0) throw new Error("no remote");
  const git = new BatchGit(exec, join(dir, "cache"), REPO);
  await git.init();
  const who = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_COMMITTER_DATE: "1700000000 +0000", GIT_AUTHOR_DATE: "1700000000 +0000" };
  const commit = async (msg: string, ...parents: string[]) => (await git.must(["commit-tree", EMPTY_TREE, ...parents.flatMap((p) => ["-p", p]), "-m", msg], { env: who })).trim();
  const remoteMain = async () => (await realExec("git", ["--git-dir", remote, "rev-parse", "refs/heads/main"])).stdout.trim();
  const pushMain = async (sha: string) => { const r = await exec("git", ["-c", `safe.bareRepository=explicit`, "push", "--quiet", "--force", "https://github.com/home-org/app.git", `${sha}:refs/heads/main`], { env: { GIT_DIR: git.dir } }); assert.equal(r.code, 0, r.stderr); };
  return { db, dbPath: join(dir, "db.sqlite"), git, exec, commit, remoteMain, pushMain };
}

/** PRs queued at their heads, as the item core keeps them while they ride in a car. */
export async function queue(db: Db, prs: { number: number; head: string }[]): Promise<Waiting[]> {
  for (const p of prs) {
    await db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, merge_head, merge_mode, merge_queued_at, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', 'merge', ?, ?, ?, 'ci', 'queue:app', ?, ?, 'batch', ?, ?)`).run(p.number, AUTO_RULE, T0, p.head, T0, p.head, T0, T0);
  }
  return prs.map((p) => ({ item: { repo: REPO, number: p.number }, head: p.head, approver: null, queuedAt: T0, rank: {} as Waiting["rank"], redMain: null, resolution: null }));
}

/** A writer's latest review: submitted at `at`, started at `started` (a pending review's start; default `at`). */
export type LiveReview = { login: string; state: string; at: string; started?: string };

/**
 * GitHub's live read of each PR: open at the head the test says (a function: the head at each read in turn), and the latest
 * formal review of each writer (none unless given).
 */
export const querier = (heads: Map<number, string | ((read: number) => string)>, reviews: Map<number, LiveReview[] | "fail"> = new Map(), limited = false, outside: Map<number, unknown[] | "fail"> = new Map()) => {
  const reads = new Map<number, number>();
  return {
    query: async (q: string, vars?: { number?: number }) => {
      // A client that does not wait fails below its reserve (src/mirror.ts).
      if (limited) throw new Transient("rate limit reserve: 10 points left, reserve 1000");
      if (q.includes("latestOpinionatedReviews")) {
        const given = reviews.get(vars?.number ?? 0) ?? [];
        if (given === "fail") throw new Error("GitHub did not answer");
        const nodes = given.map((r) => ({ id: `R-${r.login}`, author: { login: r.login }, authorAssociation: "MEMBER", createdAt: r.started ?? r.at, submittedAt: r.at, state: r.state }));
        return { repository: { pullRequest: { reviewDecision: "CHANGES_REQUESTED", latestOpinionatedReviews: { totalCount: nodes.length, nodes } } } };
      }
      // Other reviewers' open findings, read beside the reviews: the review threads the test gives (none unless given).
      if (q.includes("reviewThreads")) {
        const threads = outside.get(vars?.number ?? 0) ?? [];
        if (threads === "fail") throw new Error("GitHub did not answer");
        return { repository: { pullRequest: { reviews: { nodes: [] }, reviewThreads: { nodes: threads } } } };
      }
      const answer = (number: number) => {
        const n = (reads.get(number) ?? 0) + 1;
        reads.set(number, n);
        const h = heads.get(number);
        return { number, state: "OPEN", isDraft: false, headRefOid: typeof h === "function" ? h(n) : h, mergeable: "MERGEABLE", maintainerCanModify: false };
      };
      return { repository: Object.fromEntries([...q.matchAll(/pullRequest\(number: (\d+)\)/g)].map((m) => [`pr${m[1]}`, answer(Number(m[1]))])) };
    },
    spent: 0, remaining: 5000,
  };
};

export function fakeCi() {
  const calls: { op: string; car: number }[] = [];
  let next = 900;
  const ci: CarCi = {
    start: async (car) => { calls.push({ op: "start", car: car.id }); next++; return { ok: true, pr: { number: next, url: `https://github.com/home-org/app/pull/${next}` }, fork: "home-org/app", at: T0 }; },
    read: async () => { throw new Error("not read here"); },
    failing: async () => [],
    rerunFailed: async () => "started" as const,
    cancel: async (car) => { calls.push({ op: "cancel", car: car.id }); return true; },
    close: async (car) => { calls.push({ op: "close", car: car.id }); },
    tipGreen: async () => ({ green: true }),
  };
  return { ci, calls };
}

export type W = Awaited<ReturnType<typeof world>>;

/** Two stacked open cars: car 1 holds PR 1 on `main`, car 2 holds PR 2 on car 1's tip. */
export async function twoCars(w: W) {
  const m0 = await w.commit("base");
  await w.pushMain(m0);
  await saveMainMark(w.db, REPO, { sha: m0, by: "train", at: T0 });
  const pr1 = await w.commit("pr 1", m0);
  const pr2 = await w.commit("pr 2", m0);
  const c1 = await w.commit("Merge #1", m0, pr1);
  const c2 = await w.commit("Merge #2", c1, pr2);
  const [a, b] = await openBurst(w.db, [
    { repo: REPO, base: m0, tip: c1, below: null, root: m0, members: [{ number: 1, head: pr1, resolved: false }], state: "open" },
    { repo: REPO, base: c1, tip: c2, below: null, root: m0, members: [{ number: 2, head: pr2, resolved: false }], state: "open" },
  ], T0, "test");
  await updateCars(w.db, REPO, [a!, b!].map((c, i) => ({ id: c.id, at: T0, set: { pr: { number: 901 + i, url: `https://github.com/home-org/app/pull/${901 + i}` }, fork: "home-org/app", prAt: T0 } })));
  const waiting = await queue(w.db, [{ number: 1, head: pr1 }, { number: 2, head: pr2 }]);
  return { m0, c1, c2, cars: [a!, b!], waiting, heads: new Map([[1, pr1], [2, pr2]]) };
}

export function ctxOf(w: W, waiting: Waiting[], heads: Map<number, string | ((read: number) => string)>, ci: CarCi, events: MergeEvent[], git: PassCtx["git"] = w.git, reviews?: Map<number, LiveReview[] | "fail">, outside?: Map<number, unknown[] | "fail">): PassCtx {
  const now = new Date(T0);
  return {
    db: w.db, repo: REPO, ci, git, params: {} as PassCtx["params"], queue: waiting, now, dryRun: false, log: () => {},
    emit: async (e) => { events.push(e); },
    deps: { exec: w.exec, querier: querier(heads, reviews, false, outside) as never, now: () => now, root: "", mainHead: async () => null },
  };
}

export const merged = async (db: Db) => (await db.k.selectFrom("merges").select(["number", "outcome"]).orderBy("number").execute()).map((r) => r.number);

export const success = (db: Db, number: number, head: string) =>
  saveMergeCheck(db, { repo: REPO, number, head, checkId: "70", status: "success", text: "AutoCraft's merge train lands this commit", final: false, updatedAt: T0 });

/** A hold, as the item core stores it: the PR is parked and out of the merge queue. */
export const hold = async (db: Db, number: number) => {
  await db.prepare("UPDATE item_state SET state = 'parked', parked_kind = 'hold', parked_by = 'mira', parked_at = ?, wait_kind = NULL, wait_ref = NULL, wait_since = NULL, wait_detail = NULL, merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL, merge_paused = NULL WHERE repo = 'app' AND number = ?").run(T0, number);
};

/** A merge pause (the repo's switch), as the item core stores it: out of the merge queue, marked paused at the head it was queued at. */
export const pause = async (db: Db, number: number, head: string) => {
  await db.prepare("UPDATE item_state SET wait_kind = 'paused', wait_ref = 'switch:app', wait_since = ?, wait_detail = ?, merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL, merge_paused = ? WHERE repo = 'app' AND number = ?")
    .run(T0, JSON.stringify({ by: "switch", step: "merge" }), JSON.stringify({ head, at: T0 }), number);
};


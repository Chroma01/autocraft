// The merge train's own part of one pass over repo "app" (src/merge/adapter.ts runQueue, the train and the real car CI, over a fake
// GitHub and git): a pass that rebuilds a car after one of its PRs left, and a pass that lands a car. Its events are counted and go
// nowhere, so what is measured is what the train itself reads and writes. For test/budgets/merge-train.test.ts.
import assert from "node:assert/strict";
import { setCallContext } from "../../src/agents/call.ts";
import { savePermissions } from "../../src/data/access/index.ts";
import { claimMergeLane, MERGE_LANE_LEASE_MS, wakeMergeLane } from "../../src/data/merge/lanes.ts";
import { addCarRepin } from "../../src/data/merge/repins.ts";
import { openBurst, saveMainMark, updateCars } from "../../src/data/merge/train.ts";
import type { Db } from "../../src/db/index.ts";
import type { ExecResult } from "../../src/github/exec.ts";
import { runQueue, type ApplyMergeEvent } from "../../src/merge/adapter.ts";
import type { RebuildOptions } from "../../src/merge/train/outside.ts";
import type { TrainDeps } from "../../src/merge/train/types.ts";
import type { Querier } from "../../src/mirror.ts";
import { JobScope } from "../../src/runner/job-scope.ts";
import { slugOf } from "../../src/owners.ts";
import { queuedSetup } from "./queue-world.ts";
import { T0, tmpdir, type World } from "../world-db.ts";

export const MAIN = "e".repeat(40);
/** The tip and the branch of the car the world starts with. */
export const TIP = "c".repeat(40);
const FIRST_BRANCH = `integration-app-${T0.slice(0, 10).replace(/-/g, "")}-1`;
/** The tip of the car a rebuild builds of PR `first` and those after it. */
const tipOn = (first: number): string => `${first}`.padEnd(40, "d");
const JOB = 4000;
/** The clock of the pass: a while after the PRs were approved and their car started. */
export const PASS_AT = new Date(Date.parse(T0) + 30 * 60_000);
/** The head PR `n` is queued at. */
export const headOf = (n: number): string => `${n}`.padEnd(40, "a");

/** PRs 1..n queued, in `cars` stacked cars whose CI runs on their open integration PRs; the merge lane is held by the running job JOB. */
export async function carWorld(n: number, cars = 1): Promise<World> {
  const w = await queuedSetup(n);
  const at = new Date(T0).toISOString();
  // The top car's tip is TIP.
  const tipAt = (i: number): string => (i === cars - 1 ? TIP : `${i}`.padEnd(40, "c"));
  const size = Math.ceil(n / cars);
  const opened = await openBurst(w.db, Array.from({ length: cars }, (_, c) => ({
    repo: "app", base: c ? tipAt(c - 1) : MAIN, tip: tipAt(c), below: null, root: MAIN, state: "open" as const,
    members: Array.from({ length: Math.min(size, n - c * size) }, (_, i) => ({ number: c * size + i + 1, head: headOf(c * size + i + 1), resolved: false })),
  })), at, "test");
  await updateCars(w.db, "app", opened.map((car, i) => ({ id: car.id, at, set: { pr: { number: 9000 + i, url: `https://github.com/o/app/pull/${9000 + i}` }, fork: "box/app", prAt: at } })));
  await saveMainMark(w.db, "app", { sha: MAIN, by: "train", at });
  // Read just now: how old a permission is goes by the wall clock.
  await savePermissions(w.db, [{ login: "maint", repo: "app", permission: "write", checkedAt: new Date().toISOString() }] as never);
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('pipeline_login', 'box') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run();
  await w.db.prepare("INSERT INTO jobs (id, step, params, requested_by, state, requested_at, started_at) VALUES (?, 'merge', '{}', 'pipeline', 'running', ?, ?)").run(JOB, T0, T0);
  await wakeMergeLane(w.db, "app", at);
  const lane = await claimMergeLane(w.db, { holder: { job: JOB, epoch: null }, at: PASS_AT.toISOString(), leaseUntil: new Date(PASS_AT.getTime() + MERGE_LANE_LEASE_MS).toISOString(), kinds: ["none"], faultStep: "merge" });
  assert.ok(lane, "the job holds the repo's lane");
  return w;
}

/** The one car of `w` waits for the lockfile of its repin (build task 900): its CI has not started, and it has no integration PR yet. */
export async function awaitLockfile(db: World["db"]): Promise<void> {
  await db.prepare("UPDATE merge_batches SET state = 'checking', pr_number = NULL, pr_url = NULL, pr_at = NULL, fork = NULL").run();
  await db.prepare("INSERT INTO build_tasks (id, step, repo, head_sha, requires, plan, state, queued_at) VALUES (900, 'repin', 'app', ?, '{}', '[]', 'running', ?)").run(TIP, PASS_AT.toISOString());
  await addCarRepin(db, { repo: "app", from: TIP, plan: { targets: [], movers: [] }, taskId: 900, state: "pending", at: PASS_AT.toISOString() });
}

/** The lockfile is there: the repin commit `tip` is the car's new tip. */
export async function lockfileDone(db: World["db"], tip: string): Promise<void> {
  await db.prepare("UPDATE merge_car_repins SET state = 'done', commit_sha = ?").run(tip);
}

/** PR `n`, in car 1, was pushed to: its approved version rides there, out of the queue. */
export async function rideOn(db: World["db"], n: number): Promise<void> {
  const ride = { car: 1, head: headOf(n), at: T0, approved: { login: "maint", at: T0, via: "github" }, since: T0, settled: [], outside: null, newer: [], listed: [], asked: [], fullReview: false };
  await db.prepare("UPDATE item_state SET merge_riding = ?, merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL WHERE repo = 'app' AND number = ?").run(JSON.stringify(ride), n);
}

/** PR `n` leaves the merge queue. */
export async function leaveQueue(db: World["db"], n: number): Promise<void> {
  await db.prepare("UPDATE item_state SET state = 'idle', goal = NULL, wait_kind = NULL, wait_ref = NULL, wait_since = NULL, wait_detail = NULL, merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL WHERE repo = 'app' AND number = ?").run(n);
}

/**
 * `green`: the cars' CI is green, else it runs. `silent`: no CI ever runs on the cars. `during`: run while the pass works, once a rebuild builds its cars and once a landing
 * reads a PR's reviews. `pushFails`: whether GitHub refuses a push of this refspec. `createFails`: what every PR creation fails with.
 * `heads`: the PRs GitHub shows at another head than headOf. `back`: what lands holds those heads (commits were taken back). `threads`: the review threads of a PR. `apply`: takes each event the pass tells.
 * `ended`: when the green CI ended (T0). `lost`: PR heads GitHub no longer has, which a rebuild cannot build.
 * `calls`: where the pass's GitHub writes go, for a caller that reads them after a pass that throws.
 */
export type PassOptions = { green: boolean; silent?: boolean; log?: (l: string) => void; during?: () => Promise<void>; pushFails?: (refspec: string) => boolean; createFails?: string; calls?: Calls; heads?: ReadonlyMap<number, string>; threads?: ReadonlyMap<number, unknown[]>; back?: boolean; ended?: string; lost?: ReadonlySet<string>; apply?: ApplyMergeEvent };

/** What the fake GitHub was asked to change, in order. */
export type Calls = { writes: string[] };

/** GitHub and git as the pass sees them: one run at every tip, green or going on; pushes and PR edits succeed. */
function outside(green: boolean, calls: Calls, o: Pick<PassOptions, "silent" | "during" | "pushFails" | "createFails" | "heads" | "threads" | "back" | "ended"> = {}): Pick<TrainDeps, "exec" | "querier"> {
  const ok = (v: unknown): ExecResult => ({ code: 0, stdout: typeof v === "string" ? v : JSON.stringify(v), stderr: "" });
  const missing: ExecResult = { code: 1, stdout: "", stderr: "HTTP 404: Not Found" };
  /** The open integration PR of each branch: the started car's, and those the pass opens. */
  const prs = new Map<string, number>([[FIRST_BRANCH, 9000]]);
  const urlOf = (n: number): string => `https://github.com/o/app/pull/${n}\n`;
  const run = { status: green ? "completed" : "in_progress", conclusion: green ? "success" : null };
  const exec: TrainDeps["exec"] = async (cmd, args) => {
    if (cmd !== "gh") {
      const of = args.indexOf("--is-ancestor");
      if (of >= 0 && !o.back && [...(o.heads?.values() ?? [])].includes(args[of + 1]!)) return { code: 1, stdout: "", stderr: "" };
      if (args.includes("push") && o.pushFails?.(args[args.length - 1]!)) return { code: 1, stdout: "", stderr: "the remote end hung up unexpectedly" };
      if (args.includes("push")) calls.writes.push(`push ${args[args.length - 1]}`);
      return ok("");
    }
    const path = args[1] ?? "";
    if (args[0] === "pr") {
      const branch = args[args.indexOf("--head") + 1]!.split(":").pop()!;
      if (args[1] === "list") return ok(prs.has(branch) ? urlOf(prs.get(branch)!) : "");
      calls.writes.push(`pr ${args[1]}`);
      if (args[1] !== "create") return ok(urlOf(Number(args[2])));
      if (o.createFails) return { code: 1, stdout: "", stderr: o.createFails };
      prs.set(branch, 9000 + prs.size);
      return ok(urlOf(prs.get(branch)!));
    }
    if (path === "user") return ok({ login: "box", id: 7, node_id: "U_box" });
    if (o.silent && /actions\/runs\?head_sha=|commits\/\w+\/check-runs/.test(path)) return ok({ workflow_runs: [], check_runs: [] });
    if (/actions\/runs\?head_sha=/.test(path)) {
      const sha = /head_sha=(\w+)/.exec(path)![1];
      return ok({ workflow_runs: [{ id: 5, name: "CI", workflow_id: 1, event: "pull_request", ...run, head_sha: sha, created_at: T0, run_started_at: T0, updated_at: o.ended ?? T0 }] });
    }
    if (/commits\/\w+\/check-runs/.test(path)) return ok({ check_runs: [{ name: "test", ...run, started_at: T0, completed_at: green ? o.ended ?? T0 : null, details_url: "https://github.com/o/app/actions/runs/5/job/1" }] });
    if (/commits\/\w+\/status/.test(path)) return ok({ statuses: [] });
    if (/actions\/runs\/\d+\/jobs/.test(path)) return ok({ jobs: [] });
    if (path.includes("/rules/branches/")) return ok([]);
    const pr = Number(/\/pulls\/(\d+)$/.exec(path)?.[1]);
    if (pr) return ok({ state: "open", user: { login: "box" }, head: { ref: [...prs].find(([, n]) => n === pr)?.[0], repo: { full_name: "box/app" } } });
    if (/\/check-runs/.test(args.join(" "))) { calls.writes.push("check-run"); return ok({ id: 77 }); }
    if (args.includes("--jq") && args.includes(".parent.full_name")) return ok(slugOf("app"));
    return missing;
  };
  const querier: Querier = {
    spent: 0, remaining: 5000,
    async query(q: string, vars?: { number?: number }) {
      if (q.includes("reviewThreads")) return { repository: { pullRequest: { author: null, headRefOid: vars?.number === undefined ? undefined : o.heads?.get(vars.number) ?? headOf(vars.number), comments: { nodes: [] }, reviews: { nodes: [] }, formal: { nodes: [] }, reviewThreads: { nodes: o.threads?.get(vars?.number ?? 0) ?? [] } } } };
      if (q.includes("latestOpinionatedReviews")) await o.during?.();
      if (q.includes("latestOpinionatedReviews")) return { repository: { pullRequest: { reviewDecision: null, latestOpinionatedReviews: { nodes: [] } } } };
      const nums = [...q.matchAll(/pr(\d+): pullRequest\(number: \d+\)/g)].map((m) => Number(m[1]));
      return { repository: Object.fromEntries(nums.map((n) => [`pr${n}`, { number: n, state: "OPEN", isDraft: false, headRefOid: o.heads?.get(n) ?? headOf(n), mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", maintainerCanModify: true, isCrossRepository: false, commits: { nodes: [{ commit: { oid: o.heads?.get(n) ?? headOf(n), checkSuites: { nodes: [] }, statusCheckRollup: null } }] } }])) };
    },
  } as unknown as Querier;
  return { exec, querier };
}

/** One pass of the held lane in job JOB; what it told, by kind, and what it wrote to GitHub. */
export async function onePass(db: Db, o: PassOptions): Promise<{ told: Map<string, number>; calls: Calls }> {
  const calls: Calls = o.calls ?? { writes: [] };
  const told = new Map<string, number>();
  const tell = (kind: string, n = 1): void => { told.set(kind, (told.get(kind) ?? 0) + n); };
  const train: TrainDeps = {
    ...outside(o.green, calls, o), now: () => PASS_AT, root: tmpdir("merge-train-git"), mainHead: async () => MAIN,
    writer: { mint: async () => "installation-token" }, permission: async () => ({ kind: "ok", permission: "write" }),
    tell: async (events) => tell("outside-read", events.length),
  };
  const rebuild: RebuildOptions = {
    who: { name: "bot", email: "bot@example.test" },
    // Each PR's resolution and car fix are looked up, as a build does.
    build: async (_git, i) => {
      await o.during?.();
      for (const p of i.prs) { await i.resolution(p.number, p.head, i.base); await i.fix?.(p.number, p.head, i.base); }
      const prs = i.prs.filter((p) => !o.lost?.has(p.head));
      return {
        tip: prs.length ? tipOn(prs[0]!.number) : i.base, merged: prs.map((p) => ({ ...p, commit: `m${p.number}`, resolved: false })), unresolved: [],
        later: i.prs.filter((p) => o.lost?.has(p.head)).map((p) => ({ ...p, why: "its head is not on GitHub any more" })),
      };
    },
  };
  await new JobScope(JOB, () => {}).run(async () => {
    setCallContext({ jobId: JOB, step: "merge", stage: 6, cancelled: async () => false });
    await runQueue(db, "app", { id: JOB, resumes: 0 } as never, { train, held: true, log: o.log ?? (() => {}), failure: { rebuild }, apply: async (e) => { tell(e.kind); await o.apply?.(e); } });
  });
  return { told, calls };
}

// The round-trip budget of a whole task job: a fix-up claimed for its Task Runner, whose
// workspace is requested and started while the job is parked, whose model call is queued and answered while it is parked again, and
// which ends with the session's report. The job runs three times under one id, each through the job shell; what the launcher and
// the Task Runner do in between is on a handle of its own. The units are the input files the harness places in the pod (one CI log
// per failing check): a task with a hundred costs what a task with one costs.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// Production reads an item's facts in one query.
process.env.AUTOCRAFT_FACTS_ONE_QUERY = "1";
process.env.AUTOCRAFT_EXTRA_STEPS = fileURLToPath(new URL("./task-job-steps.ts", import.meta.url));
const { allocation, setCallContext } = await import("../../src/agents/call.ts");
const { recordNoFetch } = await import("../../src/build/workspace-fetch.ts");
const { createEnv } = await import("../../src/build/envs.ts");
const { holderId } = await import("../../src/build/holder.ts");
const { moveWorkspace } = await import("../../src/build/workspaces.ts");
const { guardedApi } = await import("../../src/build/kube-api.ts");
const { saveSettings } = await import("../../src/data/control/settings.ts");
const { insertTask, loadTask } = await import("../../src/data/task/index.ts");
const { assertFence } = await import("../../src/db/fence.ts");
const { STEER_HELPER, claimCall, submitCall } = await import("../../src/remote/calls.ts");
const { PROTOCOL_VERSION } = await import("../../src/remote/protocol.ts");
const { runJobScoped } = await import("../../src/runner/exec.ts");
const { JobScope, routeConsoleToJobs } = await import("../../src/runner/job-scope.ts");
const { PARKED_EXIT } = await import("../../src/runner/park.ts");
const { KINDS } = await import("../../src/task/kinds/index.ts");
const { sessionDeps } = await import("../../src/task/session.ts");
const { placeInputs, releaseWorkspace, workspaceAsIs, workspaceFor } = await import("../../src/task/workspace.ts");
const { reportingTaskRunner } = await import("../fake-runner.ts");
const { coreRows } = await import("../helpers/core.ts");
const { connectDb } = await import("../helpers/raw-db.ts");
const { putRepos } = await import("../helpers/repos.ts");
const { grantWrite } = await import("../helpers/writers.ts");
const { tmpdir } = await import("../world-db.ts");
const { expectBudget } = await import("./budget.ts");
const { world } = await import("./task-job-steps.ts");
import type { ExecOptions, ExecResult, KPod, KubeApi } from "../../src/build/kube-api.ts";
import type { Db } from "../../src/db/index.ts";
import type { SessionDeps } from "../../src/task/session.ts";
import type { WorkspaceDeps, WorkspaceEnv } from "../../src/task/workspace.ts";

routeConsoleToJobs();
after(() => setCallContext(null));

const item = { repo: "demo", number: 9 };
const HEAD = "1".repeat(40);
const LOGIN = "op";
const REPORT = JSON.stringify({ outcome: "nothing-to-do", summary: "The parts are made at this head." });
/** Round trips of the whole job on Postgres. The limit of every job is 20; until a task job is there, this number only goes down. */
const TRIPS = 65;

/** The cluster: every workspace's pod runs, and the helper takes each input. */
const kube = (placed: string[]): KubeApi => ({
  async listPods(_ns: string, selector: string): Promise<KPod[]> {
    const id = selector.split("craft.build/workspace=")[1]!;
    return [{ metadata: { name: `ws-${id}`, labels: { "craft.build/workspace": id } }, status: { phase: "Running" } } as KPod];
  },
  async exec(_ns: string, _pod: string, _c: string, argv: string[], _o: ExecOptions): Promise<ExecResult> {
    assert.equal(argv[1], "put", argv.join(" "));
    placed.push(argv[2]!);
    return { exitCode: 0, stdout: Buffer.from("WS ok\n"), stderr: Buffer.alloc(0), truncated: false };
  },
}) as unknown as KubeApi;

const inputsOf = (k: number): SessionDeps["inputs"] => ({
  item: async () => ({ title: "Change", body: "", comments: [{ author: LOGIN, at: "2026-01-01T00:00:00Z", kind: "review", body: "Rename it." }] as never }),
  repoDocs: async () => [], reference: async () => false, prDiff: async () => null,
  ciLogs: async () => Array.from({ length: k }, (_, i) => ({ check: `check-${i}`, text: `error ${i}` })),
});

test("a task job that parks for its workspace and for its model call costs no more for a hundred inputs than for one", { timeout: 600_000 }, async () => {
  const { one } = await expectBudget("task job", async (k) => {
    allocation.pollMs = 10;
    const file = join(tmpdir("budget-task-job"), "t.db");
    const db = await connectDb(file);
    // What the launcher, the job host and the Task Runner do, outside the measured handle.
    const outside = await connectDb(file);
    const now = new Date().toISOString();
    await saveSettings(db, [{ key: "core_v2", value: "1" }, { key: "runner_park", value: "1" }, { key: "workspace_tool_host", value: "pool" }, { key: "pipeline_enabled", value: "1" }], "test");
    await putRepos(db, { name: item.repo, owner: "home-org", visibility: "public" });
    await db.run(db.k.insertInto("tracked_repos").values({ name: item.repo, pipeline: 1 }).onConflict((oc) => oc.doNothing()));
    await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 4, settings: { image: "autocraft:test", workspaceSlots: 4, toolchainImages: { "rust-stable": "toolchain:test" } } }, "op");
    await db.run(db.k.insertInto("items").values({ repo: item.repo, number: item.number, kind: "pr", state: "OPEN", title: "t", body: "b", author: "alice", head_oid: HEAD, created_at: now, updated_at: now }));
    await coreRows(db);
    await db.run(db.k.updateTable("item_state").set({ goal: "merge", state: "waiting", approved_by: LOGIN, approved_at: now, approved_via: "github", started_by: LOGIN, started_at: now, started_via: "github", accepted_head: HEAD, seen_head: HEAD, wait_kind: "runner", wait_ref: `login:${LOGIN}`, wait_since: now, wait_detail: JSON.stringify({ task: "fix" }) }));
    const tokenId = await reportingTaskRunner(db, LOGIN, 4);
    await grantWrite(db, LOGIN);
    const task = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: "Fix it.", trigger: {}, requestedBy: { login: LOGIN, at: now, via: "github" }, headAtStart: HEAD }, now);
    const jobId = Number((await db.get(db.k.insertInto("jobs").values({ step: "task", params: JSON.stringify({ ...item, task: task.id, login: LOGIN }), repo: item.repo, requested_by: "core", requested_at: now, state: "queued" }).returning("id")))!.id);
    const placed: string[] = [];
    const env = (on: Db, stop?: () => Promise<void>): WorkspaceEnv => ({ db: on, api: guardedApi(kube(placed), () => assertFence(on)), log: () => {}, sourceBytes: async () => 1000, ...(stop && { stop }) });
    const workspace: WorkspaceDeps = {
      workspaceFor: (d, s, seed, stop, run) => workspaceFor(d, s, seed, env(d, stop), run),
      workspaceAsIs: (d, s, id, row) => workspaceAsIs(d, s, id, env(d), row),
      placeInputs: (d, ws, input, files, kept) => placeInputs(d, ws, input, files, env(d).api, kept),
      async readChange() { return null; },
      releaseWorkspace,
    };
    world.deps = { kinds: { fix: { ...KINDS.fix, beforeRun: undefined } }, session: { ...sessionDeps, workspace, inputs: inputsOf(k) } };
    let log = "", ran = false;
    const row = async () => (await outside.get(outside.k.selectFrom("jobs").select(["state", "wake_key", "hold_epoch"]).where("id", "=", jobId)))!;
    /** Claims the job and runs it once, as a worker does. */
    const attempt = async (on: Db): Promise<number> => {
      const epoch = Number((await row()).hold_epoch) + 1;
      await outside.run(outside.k.updateTable("jobs").set({ state: "running", started_at: new Date().toISOString(), held_by: holderId(), held_until: "2999-01-01T00:00:00.000Z", hold_epoch: epoch }).where("id", "=", jobId).where("state", "=", "queued"));
      const scope = new JobScope(jobId, (t) => { log += t; }, { holder: holderId(), epoch });
      const code = await runJobScoped(jobId, { db: on, scope, deadlineMin: null }).done;
      scope.end({ cut: false });
      return code;
    };
    return {
      db, file,
      run: async (on) => {
        assert.equal(await attempt(on), PARKED_EXIT, log);
        assert.match((await row()).wake_key!, /\|workspace:\d+\|/, log);
        // The launcher starts the workspace, which wakes the job.
        const ws = Number((await outside.get(outside.k.selectFrom("workspaces").select("id").where("state", "=", "requested")))!.id);
        await recordNoFetch(outside, ws, "/work/src");
        assert.ok(await moveWorkspace(outside, ws, ["requested"], "ready", { pod: `ws-${ws}`, pvc: `ws-${ws}`, base_commit: HEAD }));
        assert.equal((await row()).state, "queued");
        assert.equal(await attempt(on), PARKED_EXIT, log);
        assert.match((await row()).wake_key!, /\|call:\d+\|/, log);
        const lease = (await claimCall(outside, { tokenId, login: LOGIN, role: "operator" }, { requestId: `c-${k}-${Math.random()}`, protocol: PROTOCOL_VERSION, helperVersion: STEER_HELPER, harness: "claude", harnessVersion: "2.1", tiers: { top: "opus", mid: "sonnet", small: "haiku" } }, async () => true)).lease!;
        assert.ok(lease, "the Task Runner takes the call");
        assert.deepEqual(await submitCall(outside, lease.secret, { ok: true, text: REPORT, model: "claude-sonnet-4-5", usage: { inputTokens: 10, outputTokens: 2 } }), { accepted: true });
        assert.equal(await attempt(on), 0, log);
        ran = true;
      },
      close: async () => {
        const done = (await loadTask(db, task.id))!;
        await outside.close();
        await db.close();
        if (!ran) return;
        assert.equal(done.state, "done", log);
        assert.equal(done.outcome, "nothing-to-do", log);
        assert.equal(placed.length, k, "every input is in the pod");
      },
    };
  }, { perUnit: 0 });
  if (one.roundTrips > 0) assert.ok(one.roundTrips <= TRIPS, `the job costs ${one.roundTrips} round trips, at most ${TRIPS}`);
});

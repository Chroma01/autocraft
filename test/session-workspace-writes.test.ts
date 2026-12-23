// The writes a task run makes for its workspace (src/task/workspace.ts): the request of one, which reaches the workspace row, the
// session and the run together or not at all, and the calls of the inputs it places, which end whatever happens to a file.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createEnv } from "../src/build/envs.ts";
import { KubeError, type KubeApi } from "../src/build/kube-api.ts";
import { endSessionRow, insertRun, insertSession, insertTask } from "../src/data/task/index.ts";
import { InfraError } from "../src/effects/infra.ts";
import { loadOwners, resetOwners } from "../src/owners.ts";
import { INPUT_DIR, placeInputs, workspaceFor, type Seed } from "../src/task/workspace.ts";
import { testDatabase } from "./test-db.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const SHA = "a".repeat(40);

async function setup() {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  loadOwners(() => ({ rows: [{ name: "demo", owner: "acme" }], home: "acme" }));
  await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 4, settings: { image: "autocraft:test", workspaceSlots: 4, toolchainImages: { "rust-stable": "toolchain:test" } } }, "op");
  return { t, db };
}

test("a workspace request reaches the workspace, the session and the run together, and nothing once the session ended", async () => {
  const { t, db } = await setup();
  try {
    const item = { repo: "demo", number: 7 };
    const task = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: SHA }, NOW);
    const run = await insertRun(db, { taskId: task.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: NOW });
    const env = { db, api: {} as KubeApi, log: () => {}, sourceBytes: async () => 0 };
    const look = async (): Promise<never> => { throw new Error("requested"); };
    const session = () => insertSession(db, { item, form: "push", workspaceId: null, head: null, lastCallId: null, startedAt: NOW });
    const requested = async () => (await db.get(db.k.selectFrom("task_runs").select("requested_workspace_id").where("id", "=", run.id)))!.requested_workspace_id;
    const workspaces = () => db.all(db.k.selectFrom("workspaces").select(["id", "state", "base_sha", "toolchain", "owner"]));

    const ended = await session();
    await endSessionRow(db, ended.id, NOW);
    await assert.rejects(workspaceFor(db, ended, { at: "head", ref: SHA } as Seed, env, { run: run.id, look }), /ended meanwhile/);
    assert.deepEqual(await workspaces(), []);
    assert.equal(await requested(), null);

    const live = await session();
    await assert.rejects(workspaceFor(db, live, { at: "head", ref: SHA } as Seed, env, { run: run.id, look }), /^Error: requested$/);
    const [ws] = await workspaces();
    assert.deepEqual({ ...ws, id: 0 }, { id: 0, state: "requested", base_sha: SHA, toolchain: "rust-stable", owner: `item session ${live.id}` });
    const row = (await db.get(db.k.selectFrom("item_sessions").select(["workspace_id", "head"]).where("id", "=", live.id)))!;
    assert.deepEqual([row.workspace_id, row.head, await requested()], [String(ws!.id), SHA, String(ws!.id)]);
  } finally {
    resetOwners();
    await t.close();
  }
});

test("an input that cannot be written names itself, and no call of the files after it stays running", async () => {
  const { t, db } = await setup();
  try {
    const files = [1, 2, 3].map((n) => ({ path: `${INPUT_DIR}/${n}.log`, text: `log ${n}` }));
    /** Places the files in a new workspace whose second put does `second`. */
    const place = async (second: () => { stdout: string }) => {
      const id = Number((await db.get(db.k.insertInto("workspaces").values({ repo: "demo", base_sha: SHA, env_id: "pods", state: "ready", pod: "ws-pod", state_at: NOW, created_at: NOW, updated_at: NOW }).returning("id")))!.id);
      let puts = 0;
      const api = {
        listPods: async () => [{ metadata: { name: "ws-pod", labels: { "craft.build/workspace": String(id) } }, status: { phase: "Running" } }],
        exec: async () => ({ exitCode: 0, stdout: Buffer.from(++puts === 2 ? second().stdout : "WS ok\n"), stderr: Buffer.alloc(0), truncated: false }),
      } as unknown as KubeApi;
      const error = await placeInputs(db, { id: String(id), repo: "demo", head: SHA }, { task: { id: 1 } as never }, files, api).then(() => null, (e: unknown) => e as Error);
      const calls = (await db.all(db.k.selectFrom("workspace_calls").select(["state", "args", "result"]).where("workspace_id", "=", id).orderBy("id")));
      assert.deepEqual(calls.map((c) => [(JSON.parse(c.args) as { input: string }).input, c.state]), [[files[0]!.path, "done"], [files[1]!.path, "failed"], [files[2]!.path, "failed"]]);
      assert.equal(puts, 2, "the file after the failed one is not put");
      return { error, results: calls.map((c) => c.result ?? "") };
    };
    const refused = await place(() => ({ stdout: "WS error io no space left\n" }));
    assert.ok(refused.error instanceof InfraError && refused.error.layer === "workspace", String(refused.error));
    assert.match(refused.error.message, /2\.log could not be written: io: no space left/);
    assert.match(refused.results[1]!, /no space left/);
    assert.match(refused.results[2]!, /2\.log could not be written before it/);

    const unstarted = await place(() => { throw new KubeError(500, "the node did not answer"); });
    assert.match(unstarted.error!.message, /the node did not answer/);
    assert.match(unstarted.results[1]!, /the node did not answer/);
  } finally {
    resetOwners();
    await t.close();
  }
});

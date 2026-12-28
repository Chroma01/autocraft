// The workspace tool host (workspace_tool_host = pool): a leased model call's tool calls are served by the holder of the
// workspace's serve lease while no job waits for the call, in order and once each with two hosts competing; a lease whose
// holder ran out or exited is taken over, its shells re-attached and its other running calls failed; one workspace whose
// earlier run's kill hangs holds back neither another workspace's calls nor, past its wait limit, its own.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { allocation } from "../src/agents/call.ts";
import { addLogin } from "../src/access.ts";
import { queueWorkspaceCall } from "../src/build/workspace-call.ts";
import { adoptSeedFetches } from "../src/build/workspace-fetch.ts";
import { IDLE_RELEASE_MS, startWorkspaceHost, WorkspaceHost } from "../src/build/workspace-host.ts";
import { CALL_CHANNEL, relayWorkspaceCall, type ToolSession } from "../src/build/workspace-relay.ts";
import { WAIT_LIMIT } from "../src/build/workspace-tools.ts";
import { saveSettings } from "../src/data/control/index.ts";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { takePaths } from "../src/db/path-meter.ts";
import { awaitCall, claimCall, submitCall, type Caller } from "../src/remote/calls.ts";
import { PROTOCOL_VERSION } from "../src/remote/protocol.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { withLocalNotify } from "./helpers/local-notify.ts";
import { putRepos } from "./helpers/repos.ts";
import { SCRATCH } from "./scratch.ts";
import { grantWrite } from "./helpers/writers.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "workspace-host-"));

/** The pid of a process that has exited. */
const deadPid = async (): Promise<number> => {
  const c = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((r) => c.once("exit", r));
  return c.pid!;
};

describe("workspace tool host", async () => {
  const db = await connectDb(join(dir, "t.db"));
  let caller: Caller;
  let claims = 0;

  before(async () => {
    allocation.pollMs = 10;
    await addLogin(db, "cli", "bob", "maintainer", null);
    await grantWrite(db, "bob");
    const now = new Date().toISOString();
    await putRepos(db, { name: "photocraft", owner: "home-org", visibility: "public" });
    await db.run(db.k.insertInto("items").values({ repo: "photocraft", number: 7, kind: "issue", state: "OPEN", title: "t", body: "b", author: "alice", created_at: now, updated_at: now }));
    caller = { tokenId: (await createToken(db, "bob", "helper", { kind: "runner" })).row.id, login: "bob", role: "maintainer" };
    await saveSettings(db, [{ key: "workspace_tool_host", value: "pool" }], "test");
  });
  after(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const request = (workspaceId: number) => ({ workspaceId, promptId: "workspace.try", promptVersion: "1", model: "opus", tier: "top" as const, effort: "medium" as const, stdin: "x", timeoutSeconds: 600, maxTurns: 50, items: [{ repo: "photocraft", number: 7 }], servers: ["items"] });

  /** A ready workspace with a leased session call bound to it. */
  const session = async (): Promise<{ ws: number; id: number; secret: string; runId: number | null }> => {
    const now = new Date().toISOString();
    const ws = Number((await db.get(db.k.insertInto("workspaces").values({ repo: "photocraft", base_sha: "a".repeat(40), env_id: "k", state: "ready", state_at: now, created_at: now, updated_at: now }).returning("id")))!.id);
    await queueWorkspaceCall(db, request(ws));
    const r = await claimCall(db, caller, { requestId: `ws-host-claim-${++claims}`, protocol: PROTOCOL_VERSION, helperVersion: "1.3.7", harness: "claude", harnessVersion: "2", tiers: { top: "opus" } }, async () => true);
    assert.ok(r.lease, JSON.stringify(r));
    const runId = (await db.get(db.k.selectFrom("remote_calls").select("run_id").where("id", "=", r.lease.id)))!.run_id;
    return { ws, id: r.lease.id, secret: r.lease.secret, runId };
  };

  /** A session stand-in that settles its row itself, as WorkspaceSession does, and records the rows it ran. */
  const recording = (ran: { row: number; tool: string; by: string }[], by: string, hold?: (tool: string, row: number) => Promise<void>): ToolSession => ({
    call: async (tool, _args, row) => {
      ran.push({ row, tool, by });
      await hold?.(tool, row);
      const result = { text: `${tool} ran by ${by}` };
      await db.run(db.k.updateTable("workspace_calls").set({ state: "done", result: JSON.stringify(result), finished_at: new Date().toISOString() }).where("id", "=", row));
      return result;
    },
  });
  const lease = async (ws: number) => (await db.get(db.k.selectFrom("workspaces").select(["served_by", "served_until"]).where("id", "=", ws)))!;
  const live = async () => true;

  test("calls are served in order and once each while no job waits, the waiting job serves none, and an idle lease is given up", { timeout: 120_000 }, async () => {
    const s = await session();
    const ran: { row: number; tool: string; by: string }[] = [];
    const ac = new AbortController();
    const a = startWorkspaceHost(db, ac.signal, { holder: `${hostname()}:${process.pid}-a`, sessionOf: () => recording(ran, "a"), accepting: () => true });
    const b = startWorkspaceHost(db, ac.signal, { holder: `${hostname()}:${process.pid}-b`, sessionOf: () => recording(ran, "b"), accepting: () => true });
    try {
      // No job waits for the model call: the host serves its tool calls alone.
      const tools = ["shell", "read", "glob", "grep", "write"];
      const out = await Promise.all(tools.map((t) => relayWorkspaceCall(db, s, t, {}, { live })));
      assert.ok(out.every((o) => !o.isError), JSON.stringify(out));
      const rows = (await db.all(db.k.selectFrom("workspace_calls").select("id").where("workspace_id", "=", s.ws).orderBy("id"))).map((r) => Number(r.id));
      assert.deepEqual(ran.map((r) => r.row).sort((x, y) => x - y), rows, "each call ran exactly once");
      assert.equal(new Set(ran.map((r) => r.by)).size, 1, "one holder serves the workspace");
      for (let i = 1; i < ran.length; i++) if (ran[i - 1]!.by === ran[i]!.by && ran[i - 1]!.row > ran[i]!.row) assert.fail(`row ${ran[i]!.row} started before ${ran[i - 1]!.row}`);
      const holder = (await lease(s.ws)).served_by;
      assert.ok(holder === a.holder || holder === b.holder);
      const counted = takePaths().find((p) => p.scope === "tool-host");
      assert.ok((counted?.units ?? 0) > 0 && counted!.statements > 0, "the host's calls and statements count under tool-host");

      // A job that waits in pool mode reads the call and runs nothing itself.
      const waiting = awaitCall(db, s.id, { workspace: () => ({ call: async () => assert.fail("the waiting job served a tool call") }) });
      assert.equal((await relayWorkspaceCall(db, s, "glob", {}, { live })).isError, undefined);
      await submitCall(db, s.secret, { ok: true, text: "done", model: "claude-opus-4-5", usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1 });
      assert.equal((await waiting).state, "done");

      // With the call over and nothing running, the holder gives the workspace up once it has been idle long enough.
      const host = holder === a.holder ? a : b;
      await host.tick();
      await host.tick(Date.now() + IDLE_RELEASE_MS + 1);
      assert.deepEqual(host.held, []);
      assert.equal((await lease(s.ws)).served_by, null);
    } finally {
      ac.abort();
    }
  });

  test("a free workspace goes to the host holding fewer: one holding more waits before it takes one", { timeout: 120_000 }, async () => {
    const mine = new Set<number>();
    const count = (h: WorkspaceHost | undefined) => (h?.held ?? []).filter((id) => mine.has(id)).length;
    let a: WorkspaceHost | undefined, b: WorkspaceHost | undefined;
    // As a pool worker yields (src/runner/worker-main.ts): per workspace held beyond the fewest the other host holds.
    const yieldOf = (self: () => WorkspaceHost | undefined, other: () => WorkspaceHost | undefined) => () => Math.max(0, count(self()) - count(other())) * 3_000;
    const ac = new AbortController();
    a = startWorkspaceHost(db, ac.signal, { holder: `${hostname()}:${process.pid}-sa`, sessionOf: () => recording([], "a"), accepting: () => true, yieldMs: yieldOf(() => a, () => b) });
    // b is the slower to take: without the wait a would take every workspace.
    const slow = async () => { await new Promise((r) => setTimeout(r, 100)); return true; };
    b = startWorkspaceHost(db, ac.signal, { holder: `${hostname()}:${process.pid}-sb`, sessionOf: () => recording([], "b"), accepting: slow, yieldMs: yieldOf(() => b, () => a) });
    try {
      for (let i = 0; i < 4; i++) {
        const s = await session();
        mine.add(s.ws);
        assert.equal((await relayWorkspaceCall(db, s, "read", {}, { live })).isError, undefined);
        // The model call ends; its workspace stays held until idle, so it still counts.
        await submitCall(db, s.secret, { ok: true, text: "done", model: "claude-opus-4-5", usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1 });
      }
      assert.deepEqual([count(a), count(b)], [2, 2], "the four workspaces spread over both hosts");
    } finally {
      ac.abort();
    }
  });

  test("a session goes on at another host as soon as its holder gives the workspace up", { timeout: 120_000 }, async () => {
    const s = await session();
    const bus = withLocalNotify(db);
    const ran: { row: number; tool: string; by: string }[] = [];
    const first = new WorkspaceHost(bus, { holder: `${hostname()}:${process.pid}-ga`, sessionOf: () => recording(ran, "first"), accepting: () => true });
    const add = async () => { await db.run(db.k.insertInto("workspace_calls").values({ workspace_id: s.ws, run_id: s.runId, tool: "read", args: "{}", state: "queued", created_at: new Date().toISOString() })); };
    const served = async (n: number) => { for (let i = 0; i < 6_000 && ran.length < n; i++) await new Promise((r) => setTimeout(r, 10)); };
    await add();
    await first.wake(s.ws);
    await served(1);
    const ac = new AbortController();
    const was = allocation.pollMs;
    allocation.pollMs = 5_000;
    try {
      startWorkspaceHost(bus, ac.signal, { holder: `${hostname()}:${process.pid}-gb`, sessionOf: () => recording(ran, "second"), accepting: () => true });
      // Its first pass finds the workspace held; the next call's wake is then left to the holder, which stops before it serves it.
      await new Promise((r) => setTimeout(r, 200));
      await add();
      await bus.notify(CALL_CHANNEL, String(s.ws));
      await new Promise((r) => setTimeout(r, 200));
      assert.deepEqual(ran.map((r) => r.by), ["first"], "a workspace held elsewhere is left alone");
      await first.close();
      await served(2);
      assert.deepEqual(ran.map((r) => r.by), ["first", "second"]);
    } finally {
      allocation.pollMs = was;
      ac.abort();
      await submitCall(db, s.secret, { ok: true, text: "done", model: "claude-opus-4-5", usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1 });
    }
  });

  test("a host stopped while a pass runs stops when that pass ends, not after the wait behind it", { timeout: 120_000 }, async () => {
    const s = await session();
    const ran: { row: number; tool: string; by: string }[] = [];
    let asked = false;
    let open = (): void => {};
    const gate = new Promise<void>((r) => { open = r; });
    const ac = new AbortController();
    await db.run(db.k.insertInto("workspace_calls").values({ workspace_id: s.ws, run_id: s.runId, tool: "read", args: "{}", state: "queued", created_at: new Date().toISOString() }));
    // The first pass finds the queued call's workspace free and waits for the host to be allowed to take it.
    const host = startWorkspaceHost(withLocalNotify(db), ac.signal, { holder: `${hostname()}:${process.pid}-ab`, sessionOf: () => recording(ran, "ab"), accepting: async () => { asked = true; await gate; return true; } });
    try {
      for (let i = 0; i < 1_000 && !asked; i++) await new Promise((r) => setTimeout(r, 10));
      assert.ok(asked, "the first pass is under way");
      // The abort comes while that pass runs: no wait is set for it to end.
      ac.abort();
      open();
      for (let i = 0; i < 500 && (host.held.length || !ran.length); i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(ran.length, 1, "the pass served the call");
      assert.deepEqual(host.held, [], "the stopped host holds nothing");
    } finally {
      ac.abort();
      open();
      await submitCall(db, s.secret, { ok: true, text: "done", model: "claude-opus-4-5", usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1 });
    }
  });

  test("a release that comes while a pass reads the leases is not forgotten", { timeout: 120_000 }, async () => {
    const s = await session();
    const ran: { row: number; tool: string; by: string }[] = [];
    const add = async () => { await db.run(db.k.insertInto("workspace_calls").values({ workspace_id: s.ws, run_id: s.runId, tool: "read", args: "{}", state: "queued", created_at: new Date().toISOString() })); };
    const a = new WorkspaceHost(db, { holder: `${hostname()}:${process.pid}-ra`, sessionOf: () => recording(ran, "a"), accepting: () => true });
    await add();
    await a.wake(s.ws);
    for (let i = 0; i < 6_000 && !ran.length; i++) await new Promise((r) => setTimeout(r, 10));
    // The other host's first read has its answer, which it gets only once the holder is gone.
    let read: () => void = () => {}, answer: () => void = () => {};
    const isRead = new Promise<void>((r) => { read = r; }), answered = new Promise<void>((r) => { answer = r; });
    let first = true;
    const slow = new Proxy(db, { get: (t, k) => {
      const v = Reflect.get(t, k) as unknown;
      if (typeof v !== "function") return v;
      if (k !== "get" || !first) return (v as (...x: unknown[]) => unknown).bind(t);
      return async (...x: unknown[]) => {
        first = false;
        const r = await (v as (...y: unknown[]) => Promise<unknown>).apply(t, x);
        read();
        await answered;
        return r;
      };
    } });
    const b = new WorkspaceHost(slow, { holder: `${hostname()}:${process.pid}-rb`, sessionOf: () => recording(ran, "b"), accepting: () => true });
    const pass = b.tick();
    await isRead;
    for (let i = 0; i < 6_000 && !await db.get(db.k.selectFrom("workspace_calls").select("id").where("workspace_id", "=", s.ws).where("state", "=", "done")); i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 20));
    await a.close();
    assert.equal((await lease(s.ws)).served_by, null);
    await b.freed(s.ws);
    answer();
    await pass;
    await add();
    await b.wake(s.ws);
    for (let i = 0; i < 6_000 && ran.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(ran.map((r) => r.by), ["a", "b"], "the next call's wake takes the workspace");
    await b.close();
    await submitCall(db, s.secret, { ok: true, text: "done", model: "claude-opus-4-5", usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1 });
  });

  test("a held workspace is kept while a later model call waits in the queue, and its idle time starts over with each call", { timeout: 120_000 }, async () => {
    /** Resolves once every call of the workspace ran. */
    const allServed = async (ws: number) => {
      const open = async () => await db.get(db.k.selectFrom("workspace_calls").select("id").where("workspace_id", "=", ws).where("state", "in", ["queued", "running"]));
      for (const end = Date.now() + 60_000; await open() && Date.now() < end;) await new Promise((r) => setTimeout(r, 10));
      // The host's own record of the call ends just after its row.
      await new Promise((r) => setTimeout(r, 100));
    };
    for (const named of [true, false]) {
      const s = await session();
      const host = new WorkspaceHost(db, { holder: `${hostname()}:${process.pid}-k${named}`, sessionOf: () => recording([], "k"), accepting: () => true });
      await db.run(db.k.insertInto("workspace_calls").values({ workspace_id: s.ws, run_id: s.runId, tool: "read", args: "{}", state: "queued", created_at: new Date().toISOString() }));
      await host.wake(s.ws);
      await allServed(s.ws);
      const at = Date.now();
      await submitCall(db, s.secret, { ok: true, text: "done", model: "claude-opus-4-5", usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1 });
      await host.tick(at);
      // The next call names its workspace, or only the workspace names it.
      const next = await queueWorkspaceCall(db, request(s.ws));
      if (!named) await db.run(db.k.updateTable("remote_calls").set({ workspace_id: null }).where("id", "=", next));
      await db.run(db.k.updateTable("workspaces").set({ remote_call_id: named ? null : next }).where("id", "=", s.ws));
      await host.tick(at + IDLE_RELEASE_MS + 1);
      assert.deepEqual(host.held, [s.ws], "kept for the queued call");
      await db.run(db.k.updateTable("remote_calls").set({ state: "done" }).where("id", "=", next));
      await host.tick(at + IDLE_RELEASE_MS + 2);
      // A call whose turn starts, uses a tool and ends between two passes, just before the idle time is over.
      const brief = await queueWorkspaceCall(db, request(s.ws)), runId = 100_000 + brief;
      await db.run(db.k.updateTable("remote_calls").set({ state: "leased", run_id: runId }).where("id", "=", brief));
      await db.run(db.k.insertInto("workspace_calls").values({ workspace_id: s.ws, run_id: runId, tool: "read", args: "{}", state: "queued", created_at: new Date().toISOString() }));
      await host.wake(s.ws);
      await allServed(s.ws);
      await db.run(db.k.updateTable("remote_calls").set({ state: "done" }).where("id", "=", brief));
      await host.tick(at + 2 * IDLE_RELEASE_MS);
      await host.tick(at + 2 * IDLE_RELEASE_MS + 3);
      assert.deepEqual(host.held, [s.ws], "the idle time began again when that call ended");
      await host.tick(at + 3 * IDLE_RELEASE_MS + 1);
      assert.deepEqual(host.held, []);
    }
  });

  test("another machine's lease that runs out over a running shell is taken over at once, by a pass or by a call's wake", { timeout: 120_000 }, async () => {
    const gone = "elsewhere:7";
    const left = async (untilMs: number): Promise<{ ws: number; runId: number | null; secret: string; shell: number }> => {
      const s = await session();
      const now = new Date().toISOString();
      const shell = Number((await db.get(db.k.insertInto("workspace_calls")
        .values({ workspace_id: s.ws, n: 1, run_id: s.runId, tool: "shell", args: "{}", state: "running", created_at: now, started_at: now, held_by: gone }).returning("id")))!.id);
      await db.run(db.k.updateTable("workspaces").set({ served_by: gone, served_until: new Date(untilMs).toISOString() }).where("id", "=", s.ws));
      return { ...s, shell };
    };
    const ran: { row: number; tool: string; by: string }[] = [];
    const has = async (row: number) => { for (let i = 0; i < 6_000 && !ran.some((r) => r.row === row); i++) await new Promise((r) => setTimeout(r, 10)); return ran.some((r) => r.row === row); };
    const woken = await left(Date.now() - 1000);
    const host = new WorkspaceHost(db, { holder: `${hostname()}:${process.pid}-xa`, sessionOf: () => recording(ran, "xa"), accepting: () => true });
    await host.wake(woken.ws);
    assert.ok(await has(woken.shell), "the wake's take re-attaches the shell");
    const was = allocation.pollMs;
    allocation.pollMs = 10_000;
    const ac = new AbortController();
    try {
      const passed = await left(Date.now() + 1000);
      startWorkspaceHost(withLocalNotify(db), ac.signal, { holder: `${hostname()}:${process.pid}-xb`, sessionOf: () => recording(ran, "xb"), accepting: () => true });
      assert.ok(await has(passed.shell), "the pass at the lease's end re-attaches the shell");
      await submitCall(db, passed.secret, { ok: true, text: "done", model: "claude-opus-4-5", usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1 });
    } finally {
      allocation.pollMs = was;
      ac.abort();
      await host.close();
      await submitCall(db, woken.secret, { ok: true, text: "done", model: "claude-opus-4-5", usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1 });
    }
  });

  test("a lease whose holder ran out or exited is taken over: shells re-attach, other running calls fail, queued ones run", { timeout: 120_000 }, async () => {
    const s = await session();
    const ran: { row: number; tool: string; by: string }[] = [];
    const now = new Date().toISOString();
    const add = async (tool: string, state: string, n: number | null) => Number((await db.get(db.k.insertInto("workspace_calls")
      .values({ workspace_id: s.ws, n, run_id: s.runId, tool, args: "{}", state, created_at: now, started_at: state === "running" ? now : null }).returning("id")))!.id);
    const shell = await add("shell", "running", 1);
    const read = await add("read", "running", null);
    const glob = await add("glob", "queued", null);
    // Another machine's holder is waited out until its lease runs out.
    await db.run(db.k.updateTable("workspaces").set({ served_by: "elsewhere:1", served_until: new Date(Date.now() + 60_000).toISOString() }).where("id", "=", s.ws));
    const c = new WorkspaceHost(db, { holder: `${hostname()}:${process.pid}-c`, sessionOf: () => recording(ran, "c"), accepting: () => true });
    await c.tick();
    assert.deepEqual([c.held, ran], [[], []]);
    await db.run(db.k.updateTable("workspaces").set({ served_until: new Date(Date.now() - 1000).toISOString() }).where("id", "=", s.ws));
    await c.tick();
    assert.deepEqual(c.held, [s.ws]);
    for (let i = 0; i < 6_000 && ran.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(ran.map((r) => r.row).sort((x, y) => x - y), [shell, glob], "the started shell re-attaches and the queued call runs");
    const failed = await db.get(db.k.selectFrom("workspace_calls").select(["state", "result"]).where("id", "=", read));
    assert.equal(failed!.state, "failed");
    assert.match(failed!.result!, /outcome is unknown/);

    // A holder on this machine whose process exited is taken over at once, lease or not.
    const s2 = await session();
    const hung = new Set<number>();
    const gone = `${hostname()}:${await deadPid()}`;
    const d = new WorkspaceHost(db, { holder: gone, sessionOf: () => recording(ran, "d", async (_tool, row) => {
      await db.run(db.k.updateTable("workspace_calls").set({ n: 1 }).where("id", "=", row));
      hung.add(row);
      await new Promise(() => {});
    }), accepting: () => true });
    const first = relayWorkspaceCall(db, s2, "shell", { command: "cargo build" }, { live });
    for (let i = 0; i < 6_000 && !hung.size; i++) {
      await d.tick();
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(hung.size, 1, "the first holder started the command");
    assert.equal((await lease(s2.ws)).served_by, gone);
    let taken = false;
    void first.finally(() => { taken = true; });
    for (let i = 0; i < 6_000 && !taken; i++) {
      await c.tick();
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(c.held.includes(s2.ws), "the exited holder's lease is taken over before it runs out");
    assert.equal((await first).text, "shell ran by c", "the command's call is answered by the new holder");
    // The new holder serves the session's next calls.
    const next = relayWorkspaceCall(db, s2, "read", {}, { live });
    let answered = false;
    void next.finally(() => { answered = true; });
    for (let i = 0; i < 6_000 && !answered; i++) {
      await c.tick();
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal((await next).text, "read ran by c");
    await c.close();
    assert.equal((await lease(s2.ws)).served_by, null, "a closed host gives its leases up");
  });
  test("a workspace whose earlier run's kill hangs holds back neither another workspace's calls nor, past its wait limit, its own", { timeout: 120_000 }, async () => {
    const a = await session(), b = await session();
    const ran: { row: number; tool: string; by: string }[] = [];
    let stopping = 0;
    // A's kill of its earlier run's shells never returns (an exec that hangs).
    const hanging: ToolSession = { ...recording(ran, "a"), stopShells: async () => { stopping++; return await new Promise<number>(() => {}); } };
    const host = new WorkspaceHost(db, { holder: `${hostname()}:${process.pid}-f`, sessionOf: (_db, id) => (id === a.ws ? hanging : recording(ran, "b")), accepting: () => true });
    const serveUntil = async (p: Promise<unknown>): Promise<void> => {
      let done = false;
      void p.finally(() => { done = true; });
      for (let i = 0; i < 6_000 && !done; i++) {
        await host.tick();
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    const was = WAIT_LIMIT.ms;
    WAIT_LIMIT.ms = 8_000;
    try {
      const first = relayWorkspaceCall(db, a, "shell", { command: "cargo build" }, { live });
      await serveUntil(first);
      assert.equal((await first).text, "shell ran by a");
      // The pod ran it; then A's model call goes on under a new lease, whose calls wait for the earlier run's shells to be killed.
      const shell = Number((await db.get(db.k.selectFrom("workspace_calls").select("id").where("workspace_id", "=", a.ws)))!.id);
      await db.run(db.k.updateTable("workspace_calls").set({ n: 1 }).where("id", "=", shell));
      const next = a.runId! + 1000;
      await db.run(db.k.updateTable("remote_calls").set({ run_id: next }).where("id", "=", a.id));
      const waiting = relayWorkspaceCall(db, { id: a.id, runId: next }, "read", {}, { live });
      const other = relayWorkspaceCall(db, b, "read", {}, { live });
      await serveUntil(other);
      assert.equal((await other).text, "read ran by b", "the other workspace's call is served");
      for (let i = 0; i < 100 && !stopping; i++) {
        await host.tick();
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(stopping, 1, "A's kill has started");
      const open = await db.get(db.k.selectFrom("workspace_calls").select("state").where("workspace_id", "=", a.ws).where("tool", "=", "read"));
      assert.equal(open!.state, "running", "while A's call still waits for it");
      await serveUntil(waiting);
      const r = await waiting;
      assert.ok(r.isError && /not run: .*still being stopped/.test(r.text), r.text);
      assert.ok(!ran.some((x) => x.tool === "read" && x.by === "a"), "A's call did not run before the kill");
    } finally {
      WAIT_LIMIT.ms = was;
      await host.close();
      for (const c of [a, b]) await submitCall(db, c.secret, { ok: true, text: "done", model: "claude-opus-4-5", usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1 });
    }
  });

  test("rows a live process runs (the job serving the workspace when the setting moved to pool) are left to it, and taken over once it exits", { timeout: 120_000 }, async () => {
    const s = await session();
    const ran: { row: number; tool: string; by: string }[] = [];
    const job = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    const holder = `${hostname()}:${job.pid}`;
    const now = new Date().toISOString();
    const shell = Number((await db.get(db.k.insertInto("workspace_calls")
      .values({ workspace_id: s.ws, n: 1, run_id: s.runId, tool: "shell", args: "{}", state: "running", created_at: now, started_at: now, held_by: holder }).returning("id")))!.id);
    const seed = Number((await db.get(db.k.insertInto("workspace_calls")
      .values({ workspace_id: s.ws, n: null, run_id: null, tool: "seed", args: JSON.stringify({ fetch: "/work/src" }), state: "running", created_at: now, started_at: now, deadline_at: now, held_by: holder }).returning("id")))!.id);
    // A new tool call of the session brings the workspace to the host.
    const glob = Number((await db.get(db.k.insertInto("workspace_calls")
      .values({ workspace_id: s.ws, n: null, run_id: s.runId, tool: "glob", args: "{}", state: "queued", created_at: now }).returning("id")))!.id);
    const e = new WorkspaceHost(db, { holder: `${hostname()}:${process.pid}-e`, sessionOf: () => recording(ran, "e"), accepting: () => true });
    const rowsRan = () => ran.map((r) => r.row);
    try {
      await e.tick();
      assert.deepEqual(e.held, [s.ws]);
      for (let i = 0; i < 6_000 && !ran.length; i++) await new Promise((r) => setTimeout(r, 10));
      await adoptSeedFetches(db, {} as never, s.ws);
      const rows = async () => await db.all(db.k.selectFrom("workspace_calls").select(["id", "state", "held_by", "deadline_at"]).where("id", "in", [shell, seed]).orderBy("id"));
      assert.deepEqual(await rows(), [{ id: shell, state: "running", held_by: holder, deadline_at: null }, { id: seed, state: "running", held_by: holder, deadline_at: now }], "the live job's rows are not touched");
      assert.deepEqual(rowsRan(), [glob], "the new call runs");
      job.kill("SIGKILL");
      await new Promise((r) => job.once("exit", r));
      for (let i = 0; i < 6_000 && ran.length < 2; i++) {
        await e.tick();
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.deepEqual(rowsRan(), [glob, shell], "the exited job's shell re-attaches to the host");
    } finally {
      job.kill("SIGKILL");
      await e.close();
    }
  });
});

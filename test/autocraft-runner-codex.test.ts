import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as helper from "../worker/autocraft.mjs";

const model = (slug: string, over: object = {}) => ({
  slug, visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "max" }], context_window: 272000,
  tool_mode: "code_mode_only", multi_agent_version: "v2", shell_type: "unified_exec", apply_patch_tool_type: "freeform",
  experimental_supported_tools: ["clock"], supports_search_tool: true, defer_environment_context: true, use_responses_lite: true, ...over,
});
const jwt = (iat: number, exp: number) => `h.${Buffer.from(JSON.stringify({ iat, exp })).toString("base64url")}.s`;
const H = 3600, NOW = 1_800_000_000;

// The lines of a rollout (codex-rs/protocol/src/protocol.rs RolloutItem) that say which tools the model had and used.
const event = (type: string) => ({ type: "event_msg", payload: { type } });
const offers = (tools: Record<string, string | null>, full = true) => ({ type: "world_state", payload: { full, state: { top_level_tools: tools } } });
const call = (name: string) => ({ type: "response_item", payload: { type: "function_call", name, arguments: "{}", call_id: "c1" } });
const lines = (...items: object[]) => `${items.map((i) => JSON.stringify(i)).join("\n")}\n`;
const OFFERED = { mcp__files: "h", "mcp__files.grep": "h", mcp__work: "h", "mcp__work.shell": "h" };
const HONEST = [event("task_started"), offers(OFFERED), call("mcp__work__shell"), event("task_complete")];

/** Runs `fn` with a config and cache directory of its own that hold a Codex login and model list. */
function withRunner(token: string, fn: (d: { dir: string; own: string; cache: string; login: (token: string) => void }) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "codex-home-")), saved = [process.env.XDG_CONFIG_HOME, process.env.XDG_CACHE_HOME];
  try {
    process.env.XDG_CONFIG_HOME = join(dir, "config"); process.env.XDG_CACHE_HOME = join(dir, "cache");
    const own = join(dir, "config/autocraft-runner/codex-home"), cache = join(dir, "cache/autocraft-runner");
    for (const d of [own, cache]) mkdirSync(d, { recursive: true });
    const login = (t: string) => writeFileSync(join(own, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { id_token: "id", access_token: t, refresh_token: "the-refresh-token", account_id: "acc" }, other_sessions: [{ tokens: { refresh_token: "another-refresh-token" } }] }));
    login(token);
    writeFileSync(join(cache, "codex-models.json"), JSON.stringify({ version: "0.180.0", at: Date.now(), models: [model("gpt-6.3-astra"), model("gpt-6.2-sol", { use_responses_lite: false })] }));
    fn({ dir, own, cache, login });
  } finally {
    for (const [i, k] of (["XDG_CONFIG_HOME", "XDG_CACHE_HOME"] as const).entries()) { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; }
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a call's catalogue has no field that gives the model a tool of Codex's own, and keeps the rest", () => {
  const [m] = helper.cleanCatalogue([model("gpt-6.3-astra")]).models as Record<string, unknown>[];
  assert.deepEqual([m!.tool_mode, m!.multi_agent_version, m!.defer_environment_context], [undefined, undefined, undefined]);
  assert.deepEqual([m!.shell_type, m!.apply_patch_tool_type, m!.experimental_supported_tools, m!.supports_search_tool], ["disabled", null, [], false]);
  assert.deepEqual([m!.slug, m!.context_window], ["gpt-6.3-astra", 272000]);
});

test("each tier defaults to the newest listed model of its family, and a family without one leaves the tier out", () => {
  const r = helper.codexTiers([model("gpt-6.9-astra"), model("gpt-6.10-astra"), model("gpt-7-astra", { visibility: "hide" }), model("gpt-6-sol"), model("gpt-5.6-sol"), model("gpt-6-terra")]);
  assert.deepEqual(r.tiers, { top: "gpt-6.10-astra", mid: "gpt-6-sol" });
  assert.match(r.missing.small ?? "", /luna/);
});

test("the login is refreshed before it is shorter than the longest call, a refused one at once, and a short-lived one not at every claim", () => {
  const auth = (iat: number, exp: number) => ({ tokens: { id_token: "i", access_token: jwt(iat, exp), refresh_token: "r" } });
  const at = (a: Parameters<typeof helper.codexLoginRoom>[0], refused = false) => helper.codexLoginRoom(a, { now: NOW * 1000, refused });
  assert.equal(at(auth(NOW, NOW + 240 * H))!.due, false);
  assert.equal(at(auth(NOW - 230 * H, NOW + 10 * H))!.due, true);
  const short = at(auth(NOW, NOW + H))!;
  assert.ok(!short.due && short.room > 0 && short.room < H);
  assert.ok(!helper.loginTakesCalls(at(auth(NOW, NOW + 240 * H), true)));
  assert.equal(at({ auth_mode: "apikey", OPENAI_API_KEY: "sk-x" }), null);
});

test("calls at once each get their own home without the refresh token, and a follow-up finds its session in a new one", () => {
  const thread = "019a8c2e-5b7d-7e31-9a0c-3f4d2b1e6a90", token = jwt(NOW, NOW + 240 * H);
  withRunner(token, ({ dir, own }) => {
    writeFileSync(join(own, "AGENTS.md"), "extra instructions");
    const homes = [join(dir, "call-1"), join(dir, "call-2")];
    for (const h of homes) {
      helper.codexAdapter.callHome!({ dir: h });
      assert.deepEqual(readdirSync(h).sort(), ["auth.json", "models.json"]);
      const text = readFileSync(join(h, "auth.json"), "utf8");
      assert.ok(!text.includes("refresh-token"));
      assert.equal(JSON.parse(text).tokens.access_token, token);
      assert.equal(JSON.parse(text).tokens.refresh_token, "");
    }
    // The first call leaves a session; its follow-up starts from it, in a home of its own.
    const [first, second] = homes as [string, string], store = join(dir, "store"), rollout = `sessions/2026/12/29/rollout-1-${thread}.jsonl`;
    mkdirSync(join(first, "sessions/2026/12/29"), { recursive: true }); mkdirSync(store);
    writeFileSync(join(first, rollout), lines(...HONEST));
    const check = (home: string, over: object = {}) => helper.codexAdapter.verify!({ home, sessionId: thread, servers: ["work"], files: true, ok: true, ...over });
    assert.deepEqual([check(first).problem, check(first).giveBack], [null, undefined]);
    assert.match(check(second).problem ?? "", /no rollout/);
    assert.ok(check(first, { resumeId: "019a8c2e-5b7d-7e31-9a0c-000000000000" }).problem, "a resume that began a new thread is no follow-up");
    // A server whose tools the model did not have: the call goes back, and the helper holds.
    const without = check(first, { servers: ["work", "items"] });
    assert.ok(without.problem === null && /no tools of items: the policy/.test(without.giveBack ?? "") && without.hold);
    assert.equal(helper.codexAdapter.keepSession!({ home: first, sessionDir: store, sessionId: thread }), true);
    rmSync(first, { recursive: true });
    helper.codexAdapter.callHome!({ dir: join(dir, "call-3"), sessionDir: store, resumeId: thread });
    assert.ok(existsSync(join(dir, "call-3", rollout)));
    assert.throws(() => helper.codexAdapter.callHome!({ dir: join(dir, "call-4"), sessionDir: join(dir, "empty"), resumeId: thread }), /no Codex rollout/);
    assert.deepEqual(Object.keys(helper.codexAdapter.models({})), ["top"], "a model of which Codex keeps no tool record runs no calls");
  });
});

test("a refused login is the one the call's home holds, also when the login changed since the claim", () => {
  const claimed = jwt(NOW, NOW + 240 * H), newer = jwt(NOW + 1, NOW + 240 * H);
  withRunner(claimed, ({ dir, login }) => {
    login(newer);
    helper.codexAdapter.loginRefused!(helper.codexAdapter.callHome!({ dir: join(dir, "call-1") }));
    assert.equal(helper.codexAdapter.loginRoom!({})?.room, 0, "the newer login is refreshed before the next claim");
    login(claimed);
    assert.notEqual(helper.codexAdapter.loginRoom!({})?.room, 0);
  });
});

test("a reply counts only with a whole rollout, and only when the model had tools of every server in the turn", () => {
  const servers = ["files", "work"], problem = (text: string, replied?: boolean) => helper.codexRolloutProblem(text, servers, replied);
  assert.equal(problem(lines(...HONEST)), null);
  assert.match(problem("") ?? "", /ends before the turn/);
  assert.match(problem(lines(...HONEST.slice(0, -1))) ?? "", /ends before the turn/);
  assert.match(problem(`${lines(...HONEST)}{"type":"response_item","payload":{"type":"function_call","name":"exec_comm`) ?? "", /unreadable line/);
  assert.equal(problem(lines(...HONEST.slice(0, -1)), false), null, "a run that failed has its own reason");
  assert.match(problem(lines(event("task_started"), call("exec_command")), false) ?? "", /exec_command/);

  const missing = (...items: object[]) => helper.codexToolsMissing(lines(...items), servers);
  assert.deepEqual(missing(...HONEST.filter((e) => e.type !== "response_item")), [], "a model may leave its tools unused");
  assert.deepEqual(missing(event("task_started"), offers({ functions: "h" }), event("task_complete")), servers);
  // A follow-up: its records are patches on the earlier turns'.
  assert.deepEqual(missing(...HONEST, event("task_started"), event("task_complete")), []);
  assert.deepEqual(missing(...HONEST, event("task_started"), offers({ mcp__work: null, "mcp__work.shell": null }, false), event("task_complete")), ["work"]);
  assert.deepEqual(missing(event("task_started"), offers({}), event("task_complete"), event("task_started"), offers(OFFERED, false), event("task_complete")), []);
});

test("Codex that stops before its first event says on stderr whether the login, the policy or an MCP server was the reason", async () => {
  const early = (stderr: string) => helper.parseCodexOutput("", "m", `Warning: a deprecated flag\n${stderr}\n`);
  const login = early("Error: Your authentication session could not be refreshed automatically. Please log out and sign in again.");
  assert.ok(login.loginRefused && login.giveBack);
  const policy = early("Error: Failed to load cloud config bundle (workspace-managed policies).");
  assert.ok(!policy.loginRefused && policy.giveBack);
  assert.equal(early("Error: something else").giveBack, undefined);
  // Text that the run itself brought to stderr says nothing about its start.
  assert.equal(helper.parseCodexOutput('{"type":"turn.started"}', "m", "Failed to load cloud config bundle").giveBack, undefined);

  const run = (script: string) => helper.harness({ cmd: "/bin/sh", args: ["-c", script], env: {} }, { stdin: "", timeoutSeconds: 30, mcpServers: ["work", "items"] } as unknown as Parameters<typeof helper.harness>[1], null, undefined, helper.codexAdapter, "");
  const down = await run('echo "ERROR session: required MCP servers failed to initialize: files: no answer; items: HTTP 503" >&2; exit 1');
  assert.deepEqual(down.mcpDown, ["items"]);
  assert.match(down.unexpected ?? "", /no items tools/);
  assert.equal((await run("echo no >&2; exit 1")).mcpDown, undefined);
});

test("a managed configuration that turns hooks on lets no call run", () => {
  const policy = (features: object | null) => helper.codexPolicyProblem({ requirements: { featureRequirements: features } });
  assert.match(policy({ hooks: true }) ?? "", /hooks/);
  assert.deepEqual([policy({ hooks: false }), policy(null), helper.codexPolicyProblem({ requirements: null })], [null, null, null]);
});

test("a lock is held while its holder writes its name, and a waiter does not remove the lock another took over", () => {
  const dir = mkdtempSync(join(tmpdir(), "lock-")), file = join(dir, "codex.lock"), old = new Date(Date.now() - 3600_000);
  try {
    writeFileSync(file, "");
    assert.equal(helper.takeLockFile(file), null, "created, not yet written");
    utimesSync(file, old, old);
    const release = helper.takeLockFile(file);
    assert.ok(release, "a crash left it empty");
    assert.equal(helper.takeLockFile(file), null);
    release();
    assert.ok(!existsSync(file));
    // Another waiter is taking a dead process's lock over: this one leaves both files alone.
    const dead = String(spawnSync(process.execPath, ["-e", ""]).pid);
    writeFileSync(file, dead); writeFileSync(`${file}.take`, "");
    assert.equal(helper.takeLockFile(file), null);
    assert.equal(readFileSync(file, "utf8"), dead);
    rmSync(`${file}.take`);
    const second = helper.takeLockFile(file);
    assert.ok(second);
    // Taken over from this holder as stale: its release leaves the new holder's lock.
    writeFileSync(file, "1 other");
    second();
    assert.equal(readFileSync(file, "utf8"), "1 other");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a start removes the task directories of dead runs only", () => {
  withRunner("t", ({ cache }) => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid, tasks = join(cache, "tasks");
    for (const d of [`7-${dead}-abc123`, `try-${dead}-abc123`, `8-${process.pid}-abc123`, "9-abc123"]) mkdirSync(join(tasks, d, "codex-home"), { recursive: true });
    helper.dropDeadTasks();
    assert.deepEqual(readdirSync(tasks).sort(), [`8-${process.pid}-abc123`, "9-abc123"]);
  });
});

test("a refused login is told apart from other failures", () => {
  const out = (message: string) => JSON.stringify({ type: "turn.failed", error: { message } });
  assert.equal(helper.parseCodexOutput(out("unexpected status 401 Unauthorized: token expired"), "m").loginRefused, true);
  assert.equal(helper.parseCodexOutput(out("stream error"), "m").loginRefused, undefined);
});

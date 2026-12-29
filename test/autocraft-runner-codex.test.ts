import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as helper from "../worker/autocraft.mjs";

const model = (slug: string, over: object = {}) => ({
  slug, visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "max" }], context_window: 272000,
  tool_mode: "code_mode_only", multi_agent_version: "v2", shell_type: "unified_exec", apply_patch_tool_type: "freeform",
  experimental_supported_tools: ["clock"], supports_search_tool: true, defer_environment_context: true, ...over,
});
const jwt = (iat: number, exp: number) => `h.${Buffer.from(JSON.stringify({ iat, exp })).toString("base64url")}.s`;
const H = 3600, NOW = 1_800_000_000;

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
  const dir = mkdtempSync(join(tmpdir(), "codex-home-")), saved = [process.env.XDG_CONFIG_HOME, process.env.XDG_CACHE_HOME];
  const thread = "019a8c2e-5b7d-7e31-9a0c-3f4d2b1e6a90";
  try {
    process.env.XDG_CONFIG_HOME = join(dir, "config"); process.env.XDG_CACHE_HOME = join(dir, "cache");
    const own = join(dir, "config/autocraft-runner/codex-home"), cache = join(dir, "cache/autocraft-runner");
    for (const d of [own, cache]) mkdirSync(d, { recursive: true });
    const token = jwt(NOW, NOW + 240 * H);
    writeFileSync(join(own, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { id_token: "id", access_token: token, refresh_token: "the-refresh-token", account_id: "acc" }, other_sessions: [{ tokens: { refresh_token: "another-refresh-token" } }] }));
    writeFileSync(join(own, "AGENTS.md"), "extra instructions");
    writeFileSync(join(cache, "codex-models.json"), JSON.stringify({ version: "0.180.0", at: Date.now(), models: [model("gpt-6.3-astra")] }));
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
    const [first, second] = homes as [string, string], store = join(dir, "store");
    mkdirSync(join(first, "sessions/2026/12/29"), { recursive: true }); mkdirSync(store);
    writeFileSync(join(first, `sessions/2026/12/29/rollout-1-${thread}.jsonl`), JSON.stringify({ type: "response_item", payload: { type: "function_call", name: "mcp__work__shell", arguments: "{}", call_id: "c1" } }));
    const verify = (home: string, resumeId?: string, ok = true) => helper.codexAdapter.verify!({ home, sessionId: thread, servers: ["work"], ok, ...(resumeId && { resumeId }) }).problem;
    assert.equal(verify(first), null);
    assert.match(verify(second) ?? "", /no rollout/);
    assert.ok(verify(first, "019a8c2e-5b7d-7e31-9a0c-000000000000"), "a resume that began a new thread is no follow-up");
    assert.equal(helper.codexAdapter.keepSession!({ home: first, sessionDir: store, sessionId: thread }), true);
    rmSync(first, { recursive: true });
    helper.codexAdapter.callHome!({ dir: join(dir, "call-3"), sessionDir: store, resumeId: thread });
    assert.ok(existsSync(join(dir, `call-3/sessions/2026/12/29/rollout-1-${thread}.jsonl`)));
    assert.throws(() => helper.codexAdapter.callHome!({ dir: join(dir, "call-4"), sessionDir: join(dir, "empty"), resumeId: thread }), /no Codex rollout/);
  } finally {
    for (const [i, k] of (["XDG_CONFIG_HOME", "XDG_CACHE_HOME"] as const).entries()) { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a refused login is told apart from other failures", () => {
  const out = (message: string) => JSON.stringify({ type: "turn.failed", error: { message } });
  assert.equal(helper.parseCodexOutput(out("unexpected status 401 Unauthorized: token expired"), "m").loginRefused, true);
  assert.equal(helper.parseCodexOutput(out("stream error"), "m").loginRefused, undefined);
});

// Which Task Runners lease a workspace call (src/remote/view.ts workspaceGap), and which harness goes on with its session.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { WORKSPACE_SERVER } from "../src/build/workspace-tools.ts";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { saveSettings } from "../src/data/control/index.ts";
import { dropSnapshotCache } from "../src/data/runners/snapshot-cache.ts";
import { bundleOf, claimCall, enqueueCall, submitCall } from "../src/remote/calls.ts";
import { parseStatus, storeStatus } from "../src/remote/helpers.ts";
import { PROTOCOL_VERSION, type HarnessId, type Tier } from "../src/remote/protocol.ts";
import { queueView } from "../src/remote/queue-view.ts";
import { callTaskTool, taskLease } from "../src/remote/tools.ts";
import { ITEM_SERVER } from "../src/itemtools/index.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";

mkdirSync(SCRATCH, { recursive: true });

test("a helper older than the workspace minimum leaves the workspace call queued and says why", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "remote-workspace-helper-")), "t.db"));
  await db.run(db.k.insertInto("access").values({ login: "olga", role: "operator" }));
  const tokenId = (await createToken(db, "olga", "helper", { kind: "runner" })).row.id;
  await storeStatus(db, tokenId, "olga", parseStatus({ slots: 1, busy: 0, readiness: "ready", harness: "claude", models: { top: "opus" }, reserve: { fiveHour: 0, weekly: 0 } }));
  const id = await enqueueCall(db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number: 1 }], level: 0, maxAttempts: 1,
    bundle: { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 600, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [WORKSPACE_SERVER], keepSession: false, hints: {} } });
  let n = 0;
  const claim = async (helperVersion: string) => await claimCall(db, { tokenId, login: "olga", role: "operator" },
    { requestId: `ws-helper-${++n}`, protocol: PROTOCOL_VERSION, helperVersion, harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" } }, async () => true);

  const old = await claim("1.3.6");
  assert.equal(old.lease, null);
  assert.ok(!old.lease && /1\.3\.7/.test(old.reason ?? ""), "the empty reply names the minimum helper");
  const current = await claim("1.3.7");
  assert.equal(current.lease?.id, id);
  await db.close();
});

const MODELS: Record<HarnessId, Record<Tier, string>> = {
  claude: { top: "opus", mid: "sonnet", small: "haiku" }, codex: { top: "gpt-6.3-astra", mid: "gpt-6.2-sol", small: "gpt-6-luna" },
};

/** One operator with one runner credential, whose helper's harness and version each claim names. */
async function oneRunner(name: string) {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, name)), "t.db"));
  await db.run(db.k.insertInto("access").values({ login: "olga", role: "operator" }));
  const tokenId = (await createToken(db, "olga", "helper", { kind: "runner" })).row.id;
  let n = 0;
  const report = async (harness: HarnessId, helperVersion: string) => await storeStatus(db, tokenId, "olga", parseStatus({ slots: 3, busy: 0, readiness: "ready", harness, models: MODELS[harness], reserve: { fiveHour: 0, weekly: 0 }, helperVersion }));
  return {
    db, report,
    queue: async (o: { tier?: Tier; parentId?: number; servers?: string[]; workspaceTools?: string[]; stdin?: string; withoutSubagents?: { section: string; text: string } } = {}): Promise<number> => await enqueueCall(db, {
      promptId: "review.opus", promptVersion: "1", tier: o.tier ?? "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number: 1 }], level: 0, maxAttempts: 3, forLogin: "olga", boundSlot: true, workspaceId: 1,
      ...(o.parentId !== undefined && { parentId: o.parentId }),
      bundle: { promptId: "review.opus", promptVersion: "1", tier: o.tier ?? "top", effort: "medium", timeoutSeconds: 600, maxTurns: null, stdin: o.stdin ?? "x", system: null, mounts: [], mcpServers: o.servers ?? [WORKSPACE_SERVER], keepSession: true, hints: {},
        ...(o.workspaceTools && { workspaceTools: o.workspaceTools }), ...(o.withoutSubagents && { withoutSubagents: o.withoutSubagents }) },
    }),
    claim: async (harness: HarnessId, helperVersion: string, sessions: number[] = []) => {
      await report(harness, helperVersion);
      return await claimCall(db, { tokenId, login: "olga", role: "operator" }, { requestId: `ws-${name}${++n}`, protocol: PROTOCOL_VERSION, helperVersion, harness, harnessVersion: "1", tiers: MODELS[harness], sessions }, async () => true);
    },
    why: async (id: number) => (await queueView(db, Date.now(), true)).calls.find((c) => c.id === id)?.why.text ?? "",
    stateOf: async (id: number) => (await db.get(db.k.selectFrom("remote_calls").select(["state", "error"]).where("id", "=", id)))!,
    codexWorkspaces: async (value: string) => {
      await saveSettings(db, [{ key: "codex_workspaces", value }], "olga", { action: "setting", target: "codex_workspaces", details: { value } });
      dropSnapshotCache(db);
    },
  };
}

test("a Codex runner leases a workspace call of each tier from 1.17.0 on, and none while the setting is off; the wait says why", async () => {
  const r = await oneRunner("codex-tiers-");
  for (const tier of ["small", "mid", "top"] as const) {
    const id = await r.queue({ tier });
    const old = await r.claim("codex", "1.16.9");
    assert.equal(old.lease, null, tier);
    assert.match(old.lease ? "" : old.reason ?? "", /1\.17\.0/);
    assert.match(await r.why(id), /1\.17\.0/);
    assert.equal((await r.claim("codex", "1.17.0")).lease?.id, id, tier);
  }
  const id = await r.queue();
  await r.codexWorkspaces("0");
  assert.equal((await r.claim("codex", "1.17.0")).lease, null);
  assert.match(await r.why(id), /codex_workspaces/);
  await r.db.close();
});

test("a follow-up goes only to the harness that holds its session: any other claim of that runner sends it to a fresh session", async () => {
  const r = await oneRunner("codex-followup-");
  const answered = async (): Promise<number> => {
    const id = await r.queue();
    const got = await r.claim("codex", "1.17.0");
    assert.equal(got.lease?.id, id);
    await submitCall(r.db, got.lease!.secret, { ok: true, text: "the report", model: "gpt-6.3-astra", sessionId: `s${id}`, usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 5 });
    return id;
  };
  const parent = await answered();
  const next = await r.queue({ parentId: parent });
  assert.equal((await r.claim("claude", "1.17.0", [parent])).lease, null, "the runner's user moved it to Claude Code");
  assert.match((await r.stateOf(next)).error ?? "", /^withdrawn for a fresh session: .*codex/);

  const second = await r.queue({ parentId: parent });
  assert.equal((await r.claim("codex", "1.17.0", [parent])).lease?.id, second);

  const third = await r.queue({ parentId: await answered() });
  await r.codexWorkspaces("0");
  assert.equal((await r.claim("codex", "1.17.0", [third - 1])).lease, null);
  assert.match((await r.stateOf(third)).error ?? "", /^withdrawn for a fresh session: /, "it does not wait for a runner that takes no workspace calls");
  await r.db.close();
});

test("the part of a prompt on subagents reads for the harness that got the call, in the bundle and in the stored prompt, and a retry on the other reads its own", async () => {
  const r = await oneRunner("codex-solo-");
  const id = await r.queue({ stdin: "Start.\n\nUse your $& reviewers.\n\nEnd.", withoutSubagents: { section: "Use your $& reviewers.", text: "Do each $& pass yourself." } });
  const texts: string[] = [];
  for (const harness of ["codex", "claude"] as const) {
    const got = await r.claim(harness, "1.17.0");
    assert.equal(got.lease?.id, id);
    const b = (await bundleOf(r.db, got.lease!.secret))!;
    assert.equal("withoutSubagents" in b, false);
    texts.push(b.stdin);
    await r.db.run(r.db.k.updateTable("remote_calls").set({ state: "queued", lease_secret_hash: null, token_id: null }).where("id", "=", id));
  }
  assert.deepEqual(texts, ["Start.\n\nDo each $& pass yourself.\n\nEnd.", "Start.\n\nUse your $& reviewers.\n\nEnd."]);
  await r.db.close();
});

test("a turn that may use no tools gets none from any server", async () => {
  const r = await oneRunner("codex-no-tools-");
  await r.queue({ servers: [ITEM_SERVER, WORKSPACE_SERVER], workspaceTools: [] });
  const secret = (await r.claim("codex", "1.17.0")).lease!.secret;
  const out = await callTaskTool(r.db, (await taskLease(r.db, secret))!, secret, ITEM_SERVER, "item", { repo: "photocraft", number: 1 });
  assert.equal(out.isError, true);
  assert.match(out.text, /^refused/);
  await r.db.close();
});

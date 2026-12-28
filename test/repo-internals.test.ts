// Someone GitHub gives write on one repo sees that repo's internals only, adds a Task Runner that takes that repo's calls, and keeps
// it without a dashboard session for as long as GitHub says write. Base prompts stay the operator's.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { addLogin } from "../src/access.ts";
import { loadCredential, savePermissions } from "../src/data/access/index.ts";
import { apiRoutes } from "../src/dash/api/index.ts";
import * as promptsApi from "../src/dash/api/prompts.ts";
import * as runnersApi from "../src/dash/api/runners.ts";
import { handleMcp, type McpEnv } from "../src/dash/mcp/index.ts";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { loadConfig } from "../src/dash/server/config.ts";
import { startServer } from "../src/dash/server/index.ts";
import { FakeProvider } from "../src/dash/server/provider.ts";
import type { Req } from "../src/dash/types.ts";
import { enqueueCall } from "../src/remote/calls.ts";
import { refreshLevels, type PermissionFn } from "../src/remote/permission.ts";
import { ROUTES } from "../src/remote/protocol.ts";
import { sha256hex } from "../src/dash/server/crypto.ts";
import { itemRow } from "./data/mirror-fixture.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "repo-internals-"));
const permsFile = join(dir, "perms.json");
writeFileSync(permsFile, JSON.stringify({ mia: { app: "write", lib: "read" } }));
const db = await connectDb(join(dir, "t.db"));
const provider = new FakeProvider(permsFile);
let url = "", close: () => Promise<void>;
const T = "2026-12-05T00:00:00Z";

before(async () => {
  await db.run(db.k.deleteFrom("tracked_repos"));
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "app" }, { name: "lib" }]));
  await putRepos(db, [{ name: "app", visibility: "public" }, { name: "lib", visibility: "public" }]);
  await addLogin(db, "cli", "boss", "operator", null);
  await addLogin(db, "cli", "mia", "maintainer", null);
  await savePermissions(db, [{ login: "mia", repo: "app", permission: "write", checkedAt: new Date().toISOString() }, { login: "mia", repo: "lib", permission: "read", checkedAt: new Date().toISOString() }]);
  await db.write(async () => {
    for (const [i, repo] of ["app", "lib"].entries()) {
      await db.run(db.k.insertInto("main.items").values(itemRow(repo, 4, { kind: "pr", author: "carol", head_oid: "c4", updated_at: T, title: "Quiet landing fix" }) as never));
      await db.run(db.k.insertInto("main.item_state").values({ repo, number: 4, kind: "pr", state: "idle", updated_at: T } as never));
      // Each repo's #4 lands a security finding by the quiet route, and a failed job handled it.
      await db.run(db.k.insertInto("main.security_findings").values({ repo, number: 1, scan_id: i + 1, area: "a", title: "t", severity: "high", refs: "[]", reach: "r", impact: "i", created_at: T, updated_at: T, state: "landing", fingerprint: repo, fix_pr: 4 } as never));
      await db.prepare("INSERT INTO jobs (id, step, params, requested_by, requested_at, state, started_at, ended_at, repo, error) VALUES (?, 'fixup', '{}', 'pipeline', ?, 'failed', ?, ?, ?, 'the log says why')").run(i + 1, T, T, T, repo);
    }
  });
  const config = loadConfig({ AUTOCRAFT_DEV_AUTH: "1", AUTOCRAFT_LISTEN: "127.0.0.1:0", AUTOCRAFT_DB: join(dir, "t.db"), AUTOCRAFT_DEV_PERMS: permsFile });
  const s = await startServer({ config, db, provider, routes: apiRoutes() });
  url = s.url;
  close = s.close;
});
after(async () => {
  await close();
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

const mia = { login: "mia", role: "maintainer" as const, canWrite: async (repo: string) => repo === "app", canRead: async () => true };
const req = (over: Partial<Req> = {}): Req => ({ user: mia, params: {}, query: new URLSearchParams(), json: {}, method: "POST", ...over }) as unknown as Req;

test("internals and a quiet pull request of a repo the person cannot write are hidden in the API and in MCP", async () => {
  const start = await fetch(new URL("/auth/signin", url), { redirect: "manual" });
  const state = start.headers.getSetCookie().find((c) => c.startsWith("__Host-craft_oauth="))!.split(";")[0]!;
  const auth = await fetch(new URL(`${start.headers.get("location")}&login=mia`, url), { redirect: "manual" });
  const done = await fetch(new URL(auth.headers.get("location")!, url), { headers: { cookie: state }, redirect: "manual" });
  const cookie = done.headers.getSetCookie().find((c) => c.startsWith("__Host-craft_session=") && !/Max-Age=0/.test(c))!.split(";")[0]!;
  const get = async <T>(path: string): Promise<T> => await (await fetch(new URL(path, url), { headers: { cookie, accept: "application/json" } })).json() as T;
  const me = await get<{ levels: Record<string, string>; credentials: { held: boolean } }>("/api/me");
  assert.deepEqual([me.levels, me.credentials.held], [{ app: "write", lib: "read" }, true]);
  type Job = { error: string | null; items: { outcome: string | null }[] };
  assert.equal((await get<Job>("/api/pipeline/jobs/1")).error, "the log says why");
  assert.equal((await get<Job>("/api/pipeline/jobs/2")).error, "failed");

  const env: McpEnv = { db, baseUrl: null, credential: "connector", canAnswer: false, expensive: () => 0, commandItems: () => 0, user: async () => mia as never };
  const call = async (name: string, args: unknown): Promise<string> => ((await handleMcp(env, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as { result: { content: { text: string }[] } }).result.content[0]!.text;
  assert.match(await call("get_item", { item: "app#4" }), /"head": "c4"/);
  assert.doesNotMatch(await call("get_item", { item: "lib#4" }), /"head"/);
  const jobs = await call("list_jobs", {});
  assert.equal(jobs.split("the log says why").length - 1, 1, jobs);
});

test("a writer of one repo adds a Task Runner that takes that repo's calls only, and keeps it with no session while GitHub says write", async () => {
  // The gate of adding a Task Runner lets mia through to the code lookup, and refuses one who writes nothing.
  await assert.rejects(runnersApi.approve(db, req({ json: { code: "none", agent: false, answer: false } })), { status: 404 });
  await addLogin(db, "cli", "rex", "maintainer", null);
  await assert.rejects(runnersApi.approve(db, req({ user: { ...mia, login: "rex", canWrite: async () => false }, json: { code: "none", agent: false, answer: false } } as never)), { status: 403 });

  const { token } = await createToken(db, "mia", "runner", { kind: "runner" });
  let n = 0;
  const claim = async (): Promise<number | null> => {
    const r = await fetch(`${url}${ROUTES.claim}`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ requestId: `internals-${++n}-0000`, protocol: 4, helperVersion: "1.2.0", harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" } }),
    });
    assert.equal(r.status, 200);
    return ((await r.json()) as { lease: { id: number } | null }).lease?.id ?? null;
  };
  const enqueue = (repo: string): Promise<number> => enqueueCall(db, {
    promptId: "review.opus", promptVersion: "t", tier: "top", effort: "high", askedModel: "opus", items: [{ repo, number: 4 }], level: 2, maxAttempts: 2,
    bundle: { promptId: "review.opus", promptVersion: "t", tier: "top", effort: "high", timeoutSeconds: 600, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} },
  });
  await enqueue("lib");
  assert.equal(await claim(), null);
  const app = await enqueue("app");
  assert.equal(await claim(), app);

  // Hours later, with no dashboard session: the levels are read again through the App.
  await db.run(db.k.deleteFrom("sessions"));
  let answer = "write";
  const github: PermissionFn = async (d, login, repo) => {
    const permission = repo === "app" ? answer : "read";
    await savePermissions(d, [{ login, repo, permission, checkedAt: new Date().toISOString() }]);
    return { kind: "ok", permission };
  };
  const later = async () => {
    const old = new Date(Date.now() - 3 * 3_600_000).toISOString();
    await db.run(db.k.updateTable("access").set({ source: "github", source_checked_at: old }).where("login", "=", "mia"));
    await db.run(db.k.updateTable("repo_permissions").set({ checked_at: old }));
    const found = await loadCredential(db, sha256hex(token), "token_hash", { refresh: (login) => refreshLevels(db, login, github) });
    return found && "caller" in found ? found.caller : null;
  };
  assert.equal((await later())?.login, "mia");
  answer = "read";
  assert.equal(await later(), null);
});

test("the base prompts refuse a writer who is not an operator", async () => {
  await assert.rejects(promptsApi.save(db, req({ params: { id: "task.fix" }, json: { body: "x" } })), { status: 403 });
});

// A person an operator lowered on one repo is refused there and keeps their rights on the others, whichever surface asks: the
// dashboard, a command and a Task Runner's claim.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { AccessError, addLogin, lowerLevel, restoreLevel } from "../src/access.ts";
import { createEnv } from "../src/build/envs.ts";
import { createWorkspace, moveWorkspace } from "../src/build/workspaces.ts";
import { savePermissions } from "../src/data/access/index.ts";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { mayRunRepo } from "../src/dash/repo-access.ts";
import { loadConfig } from "../src/dash/server/config.ts";
import { startServer } from "../src/dash/server/index.ts";
import { FakeProvider } from "../src/dash/server/provider.ts";
import { createSession, loadSession, makeUser, userForLogin } from "../src/dash/server/sessions.ts";
import { TokenBox } from "../src/dash/server/crypto.ts";
import { actRefusal } from "../src/github/identity.ts";
import { enqueueCall } from "../src/remote/calls.ts";
import { appWrite, writeAccess, type PermissionFn } from "../src/remote/permission.ts";
import { ROUTES } from "../src/remote/protocol.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "repo-lowering-"));
const permsFile = join(dir, "perms.json");
writeFileSync(permsFile, JSON.stringify({ mia: { app: "write", lib: "write" }, boss: { app: "admin" } }));
const db = await connectDb(join(dir, "t.db"));
const provider = new FakeProvider(permsFile);
let url = "", close: () => Promise<void>;

/** Both repos as GitHub answers for mia just now: cached for the surfaces with no session. */
const fresh = () => savePermissions(db, ["app", "lib"].map((repo) => ({ login: "mia", repo, permission: "write", checkedAt: new Date().toISOString() })));

before(async () => {
  await db.run(db.k.deleteFrom("tracked_repos"));
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "app" }, { name: "lib" }]));
  await db.run(db.k.insertInto("settings").values({ key: "github_identity", value: "app" }));
  await putRepos(db, [{ name: "app", visibility: "private" }, { name: "lib", visibility: "private" }]);
  await addLogin(db, "cli", "boss", "operator", null);
  await addLogin(db, "cli", "mia", "maintainer", null);
  const s = await startServer({ config: loadConfig({ AUTOCRAFT_DEV_AUTH: "1", AUTOCRAFT_LISTEN: "127.0.0.1:0", AUTOCRAFT_DB: join(dir, "t.db"), AUTOCRAFT_DEV_PERMS: permsFile }), db, provider, routes: [] });
  url = s.url;
  close = s.close;
});
after(async () => {
  await close();
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("the dashboard's rule and its reads refuse the lowered repo only, with a session and without one", async () => {
  const box = new TokenBox("a session key for this test only");
  const id = await createSession(db, box, "mia", { access: "t", expiresAt: null, refresh: null, refreshExpiresAt: null }, undefined);
  const session = (await loadSession(db, id))!;
  provider.permission = async () => "write";
  const user = () => makeUser(db, box, provider, session, true);
  assert.equal(await mayRunRepo(user(), "app"), true);
  await lowerLevel(db, "boss", "mia", "app", "none");
  assert.deepEqual([await mayRunRepo(user(), "app"), await user().canRead("app"), await mayRunRepo(user(), "lib")], [false, false, true]);
  await lowerLevel(db, "boss", "mia", "app", "read");
  assert.deepEqual([await user().canWrite("app"), await user().canRead("app")], [false, true]);
  await db.run(db.k.deleteFrom("sessions"));
  await fresh();
  const token = await userForLogin(db, box, provider, "mia", "maintainer", false);
  assert.deepEqual([await token.canWrite("app"), await token.canRead("app"), await token.canWrite("lib")], [false, true, true]);
  assert.equal(await restoreLevel(db, "boss", "mia", "app"), true);
  assert.equal(await (await userForLogin(db, box, provider, "mia", "maintainer", false)).canWrite("app"), true);
});

test("a command is refused on the lowered repo only; GitHub failing to answer is neither a yes nor a no, and an operator is not lowered", async () => {
  await db.run(db.k.deleteFrom("repo_permissions"));
  const writes: PermissionFn = async () => ({ kind: "ok", permission: "write" });
  const fails: PermissionFn = async () => ({ kind: "error", why: "GitHub is down" });
  await lowerLevel(db, "boss", "mia", "app", "read");
  const command = (login: string, repo: string, ask: PermissionFn) => actRefusal(db, { login, canWrite: writeAccess(db, login, ask).canWrite }, repo);
  assert.deepEqual([await command("mia", "app", writes), await command("mia", "lib", writes)], ["no-write", null]);
  assert.deepEqual([(await appWrite(db, "mia", "app", writes)).kind, (await appWrite(db, "mia", "lib", writes)).kind, (await appWrite(db, "mia", "lib", fails)).kind], ["no", "yes", "error"]);
  const unknown = writeAccess(db, "mia", fails);
  assert.deepEqual([await unknown.canWrite("lib"), await unknown.writeError("lib")], [false, "GitHub is down"]);
  assert.equal(await writeAccess(db, "mia", fails).writeError("app"), null, "the lowering answers without GitHub");
  await assert.rejects(lowerLevel(db, "boss", "boss", "app", "read"), AccessError);
  await assert.rejects(lowerLevel(db, "boss", "mia", "elsewhere", "read"), AccessError);
  assert.equal(await command("boss", "app", writes), null);
  await restoreLevel(db, "boss", "mia", "app");
});

test("a Task Runner is handed calls of the other repo only, and a call it holds goes back to the queue when its user is lowered", async () => {
  await fresh();
  const { token } = await createToken(db, "mia", "runner", { kind: "runner" });
  let n = 0;
  const claim = async (wait?: number): Promise<number | null> => {
    const r = await fetch(`${url}${ROUTES.claim}`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ requestId: `lowering-${++n}-0000`, protocol: 4, helperVersion: "1.2.0", harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" }, ...(wait && { wait }) }),
    });
    assert.equal(r.status, 200);
    return ((await r.json()) as { lease: { id: number } | null }).lease?.id ?? null;
  };
  const enqueue = (repo: string): Promise<number> => enqueueCall(db, {
    promptId: "review.opus", promptVersion: "t", tier: "top", effort: "high", askedModel: "opus", items: [{ repo, number: 1 }], level: 2, maxAttempts: 2,
    bundle: { promptId: "review.opus", promptVersion: "t", tier: "top", effort: "high", timeoutSeconds: 600, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} },
  });
  const app = await enqueue("app");
  assert.equal(await claim(), app);
  await lowerLevel(db, "boss", "mia", "app", "read");
  assert.equal((await db.get(db.k.selectFrom("remote_calls").select("state").where("id", "=", app)))!.state, "queued");
  await fresh();
  assert.equal(await claim(), null);
  const lib = await enqueue("lib");
  assert.equal(await claim(), lib);
  // Lowered while a claim waits: the call that comes then is not handed out.
  await restoreLevel(db, "boss", "mia", "app");
  await db.run(db.k.deleteFrom("remote_calls"));
  await db.run(db.k.updateTable("remote_helpers").set({ idle_claim_at: null }));
  const held = claim(4);
  for (const end = Date.now() + 10_000; !(await db.get(db.k.selectFrom("remote_helpers").select("idle_claim_at").where("idle_claim_at", "is not", null))); await sleep(20)) assert.ok(Date.now() < end, "the claim was not held");
  await lowerLevel(db, "boss", "mia", "app", "read");
  await fresh();
  await enqueue("app");
  assert.equal(await held, null);
});

test("lowering a person closes their workspaces on that repo only, whatever case the operator types their login in", async () => {
  await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test" } }, "boss");
  const open = async (repo: string): Promise<number> => {
    const id = await createWorkspace(db, { repo, baseSha: "a".repeat(40), envId: "pods", owner: "agent:mia" });
    await moveWorkspace(db, id, ["requested"], "ready", { pod: `ws-${id}` });
    return id;
  };
  const [app, lib] = [await open("app"), await open("lib")];
  const state = async (id: number): Promise<string> => (await db.get(db.k.selectFrom("workspaces").select("state").where("id", "=", id)))!.state;
  await lowerLevel(db, "boss", "MIA", "app", "read");
  assert.deepEqual([await state(app), await state(lib)], ["ended", "ready"]);
  await restoreLevel(db, "boss", "mia", "app");
});

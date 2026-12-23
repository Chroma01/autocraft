// Where the GitHub App cannot read a repo, a maintainer's credential keeps working while they have a live dashboard session: the
// refresh of their levels reads the permission through the session. Without a session, once the last check is over an hour old, it lapses.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { addLogin } from "../src/access.ts";
import { savePermissions } from "../src/data/access/index.ts";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { loadConfig } from "../src/dash/server/config.ts";
import { TokenBox } from "../src/dash/server/crypto.ts";
import { startServer } from "../src/dash/server/index.ts";
import { FakeProvider } from "../src/dash/server/provider.ts";
import { createSession, refreshSessionLevels } from "../src/dash/server/sessions.ts";
import { ROUTES } from "../src/remote/protocol.ts";
import { clearPermissionCache } from "../src/remote/permission.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "session-levels-"));
const permsFile = join(dir, "perms.json");
writeFileSync(permsFile, JSON.stringify({ mia: { app: "write" } }));
const db = await connectDb(join(dir, "t.db"));
const provider = new FakeProvider(permsFile);
const config = loadConfig({ AUTOCRAFT_DEV_AUTH: "1", AUTOCRAFT_LISTEN: "127.0.0.1:0", AUTOCRAFT_DB: join(dir, "t.db"), AUTOCRAFT_DEV_PERMS: permsFile });
let url = "", close: () => Promise<void>;

before(async () => {
  await db.run(db.k.deleteFrom("tracked_repos"));
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "app" }]));
  // No owner: the App cannot read the repo.
  await putRepos(db, [{ name: "app", visibility: "private" }]);
  await addLogin(db, "cli", "mia", "maintainer", null);
  const s = await startServer({ config, db, provider, routes: [] });
  url = s.url;
  close = s.close;
});
after(async () => {
  await close();
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a maintainer's Task Runner claim passes with a live session though the App cannot read the repo, and is refused without one", async () => {
  const { token } = await createToken(db, "mia", "runner", { kind: "runner" });
  // The last permission check is over an hour old.
  await savePermissions(db, [{ login: "mia", repo: "app", permission: "write", checkedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() }]);
  let n = 0;
  const claim = async (): Promise<number> => (await fetch(`${url}${ROUTES.claim}`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ requestId: `session-levels-${++n}-0000`, protocol: 4, helperVersion: "1.2.0", harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" } }),
  })).status;
  assert.equal(await claim(), 401, "no session, no App: nothing reads the level");
  clearPermissionCache();
  // The session's token is no one the fake provider issued: it answers for it.
  provider.permission = async () => "write";
  await createSession(db, new TokenBox(config.secrets.sessionKey), "mia", { access: "t", expiresAt: null, refresh: null, refreshExpiresAt: null }, undefined);
  assert.equal(await claim(), 200, "the session reads it");
});

test("the dashboard's pass reads the levels of maintainers with a live session the App cannot read, so the periodic sweep finds them fresh", async () => {
  await savePermissions(db, [{ login: "mia", repo: "app", permission: "write", checkedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() }]);
  clearPermissionCache();
  provider.permission = async () => "write";
  await refreshSessionLevels(db);
  const row = await db.get(db.k.selectFrom("repo_permissions").select("checked_at").where("login", "=", "mia").where("repo", "=", "app"));
  assert.ok(Date.now() - Date.parse(row!.checked_at) < 60_000, "the level was read again through the session");
});

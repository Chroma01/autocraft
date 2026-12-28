// An operator's agent reads, lowers and restores a person's level on a repo through the MCP tools, audited as the Access page's
// are; anyone else's agent is refused and changes nothing.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { addLogin, peopleLevels, removeLogin } from "../src/access.ts";
import { savePermissions } from "../src/data/access/index.ts";
import { apiRoutes } from "../src/dash/api/index.ts";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { loadConfig } from "../src/dash/server/config.ts";
import { startServer } from "../src/dash/server/index.ts";
import { FakeProvider } from "../src/dash/server/provider.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "access-levels-"));
const permsFile = join(dir, "perms.json");
writeFileSync(permsFile, JSON.stringify({ mia: { app: "write" }, boss: { app: "admin" } }));
const db = await connectDb(join(dir, "t.db"));
let url = "", close: () => Promise<void>;

before(async () => {
  await db.run(db.k.deleteFrom("tracked_repos"));
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "app" }]));
  await db.run(db.k.insertInto("settings").values({ key: "github_identity", value: "app" }));
  await putRepos(db, [{ name: "app", visibility: "private" }]);
  await addLogin(db, "cli", "boss", "operator", null);
  await addLogin(db, "cli", "mia", "maintainer", null);
  await savePermissions(db, [{ login: "mia", repo: "app", permission: "write", checkedAt: new Date().toISOString() }]);
  const s = await startServer({ config: loadConfig({ AUTOCRAFT_DEV_AUTH: "1", AUTOCRAFT_LISTEN: "127.0.0.1:0", AUTOCRAFT_DB: join(dir, "t.db"), AUTOCRAFT_DEV_PERMS: permsFile }), db, provider: new FakeProvider(permsFile), routes: apiRoutes({}) });
  url = s.url;
  close = s.close;
});
after(async () => {
  await close();
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The tool's text and whether the call failed, as the login's command token. */
async function agent(login: string): Promise<(name: string, args: Record<string, unknown>) => Promise<{ failed: boolean; text: string }>> {
  const { token } = await createToken(db, login, "t", { canAnswer: true });
  return async (name, args) => {
    const r = await fetch(`${url}/mcp`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const body = (await r.json()) as { error?: { message: string }; result?: { isError?: boolean; content: { text: string }[] } };
    return { failed: !!(body.error || body.result?.isError), text: body.error?.message ?? body.result!.content[0]!.text };
  };
}
const audited = async () => (await db.all(db.k.selectFrom("audit").select(["login", "action", "details"]).where("action", "in", ["access-lower", "access-restore"]).orderBy("action"))).map((r) => [r.login, r.action, /"via":"mcp"/.test(r.details ?? "")]);

test("an operator's agent lowers a person on a repo and restores them, audited as through MCP", async () => {
  const boss = await agent("boss");
  assert.equal((await boss("lower_access", { login: "mia", repo: "app", level: "read" })).failed, false);
  assert.match((await boss("get_access_levels", { login: "mia" })).text, /app: read \(lowered to read; GitHub: write\)/);
  assert.equal((await boss("restore_access", { login: "mia", repo: "app" })).failed, false);
  assert.doesNotMatch((await boss("get_access_levels", { login: "mia" })).text, /lowered/);
  assert.deepEqual(await audited(), [["boss", "access-lower", true], ["boss", "access-restore", true]]);
});

test("a person an operator removed from the access list is at none on every repo, whether or not GitHub's level was read", async () => {
  await addLogin(db, "cli", "gone", "maintainer", null);
  await removeLogin(db, "cli", "gone");
  await db.prepare("DELETE FROM repo_permissions WHERE login = 'gone'").run();
  const [gone] = await peopleLevels(db, [{ login: "gone", role: null }]);
  assert.deepEqual(gone!.repos.map((r) => [r.repo, r.level, r.source]), [["app", "none", null]]);
});

test("the agent of someone who is not an operator neither reads nor changes levels", async () => {
  const before = await audited();
  const mia = await agent("mia");
  for (const [name, args] of [["get_access_levels", { login: "boss" }], ["lower_access", { login: "boss", repo: "app", level: "none" }], ["restore_access", { login: "mia", repo: "app" }]] as const) {
    const r = await mia(name, args);
    assert.equal(r.failed, true, name);
    assert.match(r.text, /operator/i, name);
  }
  assert.deepEqual(await audited(), before);
});

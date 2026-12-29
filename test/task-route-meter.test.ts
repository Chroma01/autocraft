// The helper routes run on a database handle of their own (src/dash/index.ts): what a request does there counts under `mcp-task`.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { addLogin } from "../src/access.ts";
import { apiRoutes } from "../src/dash/api/index.ts";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { loadConfig } from "../src/dash/server/config.ts";
import { startServer } from "../src/dash/server/index.ts";
import { FakeProvider } from "../src/dash/server/provider.ts";
import { connectDb } from "../src/db/open.ts";
import { resetPathsForTests, takePaths } from "../src/db/path-meter.ts";
import { ROUTES } from "../src/remote/protocol.ts";
import { grantWrite } from "./helpers/writers.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "task-route-meter-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("a request on the helper routes' own handle counts its statements under mcp-task", async () => {
  const file = join(dir, "t.db"), perms = join(dir, "perms.json");
  writeFileSync(perms, "{}");
  const db = await connectDb(file), remoteDb = await connectDb(file);
  await addLogin(db, "cli", "bob", "maintainer", null);
  await grantWrite(db, "bob");
  const { token } = await createToken(db, "bob", "helper", { kind: "runner" });
  const config = loadConfig({ AUTOCRAFT_DEV_AUTH: "1", AUTOCRAFT_LISTEN: "127.0.0.1:0", AUTOCRAFT_DB: file, AUTOCRAFT_DEV_PERMS: perms });
  const s = await startServer({ config, db, remoteDb, provider: new FakeProvider(perms), routes: apiRoutes() });
  try {
    resetPathsForTests();
    const r = await fetch(`${s.url}${ROUTES.status}`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ readiness: "ready", harness: "claude", models: { top: "opus" }, reserve: { fiveHour: 20, weekly: 20 }, slots: 1, busy: 0 }),
    });
    assert.equal(r.status, 200);
    let row = takePaths().find((p) => p.scope === "mcp-task");
    // The count is noted just after the reply goes out.
    for (let i = 0; i < 6_000 && !row; i++) {
      await new Promise((f) => setTimeout(f, 10));
      row = takePaths().find((p) => p.scope === "mcp-task");
    }
    assert.equal(row?.units, 1);
    assert.ok(row.statements >= 2, `${row.statements} statements: the credential's read and the status write`);
  } finally {
    await s.close();
    for (const c of [remoteDb, db]) await c.close();
  }
});

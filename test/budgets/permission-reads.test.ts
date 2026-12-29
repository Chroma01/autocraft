// The round-trip budget of a write-access check of many logins on one repo (src/remote/permission.ts freshWrites), as an outside
// review with many commenters asks for: the stored levels are read once, GitHub is asked per login, its answers are stored in one
// write, and the levels are read once more for a lowering made meanwhile.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { appPermissions, clearPermissionCache, freshPermissions, githubLevels } from "../../src/remote/permission.ts";
import { connectDb } from "../helpers/raw-db.ts";
import { putRepos } from "../helpers/repos.ts";
import { tmpdir } from "../world-db.ts";
import { expectBudget } from "./budget.ts";

test("checking a hundred logins' write access costs the round trips of checking one", async () => {
  const srv = createServer((_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ permission: "write", role_name: "write" })); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const deps = { mint: async () => "tok", apiBase: `http://127.0.0.1:${(srv.address() as AddressInfo).port}` };
  try {
    const { one } = await expectBudget("write access of many logins", async (k) => {
      const file = join(tmpdir("budget-permission-reads"), "t.db");
      const db = await connectDb(file);
      await putRepos(db, { name: "app", owner: "acme" });
      const logins = Array.from({ length: k }, (_, i) => `user-${i}`);
      return {
        db, file,
        run: async (on) => {
          clearPermissionCache();
          const levels = { ...githubLevels(), live: async (d: typeof on, pairs: readonly { login: string; repo: string }[]) => {
            const read = await appPermissions(d, pairs, deps);
            return new Map([...read].map(([key, p]) => [key, p.kind === "ok" ? { kind: "level" as const, level: "write" as const } : { kind: "unknown" as const, why: p.kind }] as const));
          } };
          const checks = await freshPermissions(levels, on, logins, "app", "act");
          assert.equal([...checks.values()].filter((c) => c.kind === "yes").length, k);
        },
        close: () => db.close(),
      };
    }, { perUnit: 0 });
    if (one.roundTrips > 0) assert.ok(one.roundTrips <= 4, `${one.roundTrips} round trips`);
  } finally { srv.close(); }
});

// A person lowered on a repo takes no lease on it, even from a claim whose write check came before the lowering; the calls they hold
// there go back to the queue, and a restore is not undone by a cleanup that runs after it. Each case runs on SQLite, and on Postgres
// when AUTOCRAFT_TEST_PG_URL names a server.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Db, Dialect } from "../../src/db/index.ts";
import { queryDb } from "../../src/db/query-db.ts";
import { grantWrite } from "../helpers/writers.ts";
import { TEST_PG_URL, testDatabase, type TestDatabase } from "../test-db.ts";
import { enqueueCalls } from "../../src/data/runners/calls-queue.ts";
import { loadLeaseSource, returnLeasesOn } from "../../src/data/runners/calls-claim.ts";
import { leaseCall } from "../../src/data/runners/calls-lease.ts";
import { clearRepoLimit, setRepoLimit } from "../../src/data/access/index.ts";
import type { LeaseRequest, NewCall } from "../../src/data/runners/types.ts";
import { packPrompt } from "../../src/data/inference/types.ts";

const dialects: Dialect[] = TEST_PG_URL ? ["sqlite", "postgres"] : ["sqlite"];
const NOW = 1_700_000_000_000;

const call = (repo: string, n: number): NewCall => ({
  promptId: "classify.sonnet", promptVersion: "1", tier: "mid", effort: "medium", askedModel: "m", level: 0, maxAttempts: 2,
  bundle: { stdin: "x", timeoutSeconds: 60, mcpServers: [], hints: {} } as unknown as NewCall["bundle"],
  items: [{ repo, number: n }], job: { jobId: null, step: "classify", stage: 0, cls: 0, repo },
});

async function fresh(dialect: Dialect): Promise<{ t: TestDatabase; db: Db; runner: { tokenId: number; login: string } }> {
  const t = await testDatabase("", dialect);
  const db = await t.open({ app: true });
  const q = queryDb(db);
  await q.run(q.k.insertInto("main.tracked_repos").values([{ name: "app" }, { name: "lib" }]).onConflict((oc) => oc.doNothing()));
  await q.run(q.k.insertInto("main.access").values({ login: "user1", role: "maintainer" }).onConflict((oc) => oc.doNothing()));
  const r = await q.get(q.k.insertInto("main.mcp_tokens").values({ login: "user1", token_hash: "h1", created_at: "2026-01-01T00:00:00Z", expires_at: "2099-01-01T00:00:00Z", kind: "runner", can_agent: 1 }).returning("id"));
  await grantWrite(db, "user1", ["app", "lib"]);
  return { t, db, runner: { tokenId: Number(r!.id), login: "user1" } };
}

const lease = async (db: Db, a: { tokenId: number; login: string }, id: number) => await leaseCall(db, {
  id, caller: { ...a, role: "maintainer" } as LeaseRequest["caller"], claim: { harness: "claude", harnessVersion: "1" }, model: "m", now: NOW, caps: { perRunner: null, interactive: null }, started: false, clearIdle: false,
  source: (await loadLeaseSource(db, id))!, prompt: packPrompt("p", (x) => x), rewrite: null, live: () => true,
});

for (const dialect of dialects) {
  test(`a lease is refused on a repo its login is lowered on, and taken on another (${dialect})`, async () => {
    const { t, db, runner } = await fresh(dialect);
    try {
      const [onApp, onLib] = await enqueueCalls(db, [call("app", 1), call("lib", 2)], NOW);
      await setRepoLimit(db, "boss", { login: runner.login, repo: "app", level: "read" });
      assert.equal(await lease(db, runner, onApp!), null, "a claim that passed its write check before the lowering");
      const taken = await lease(db, runner, onLib!);
      assert.ok(typeof taken === "object" && taken !== null);
    } finally { await t.close(); }
  });

  test(`returning the leases of a lowering takes the lowered repo's only, and none once the person is restored (${dialect})`, async () => {
    const { t, db, runner } = await fresh(dialect);
    try {
      const [onApp, onLib] = await enqueueCalls(db, [call("app", 1), call("lib", 2)], NOW);
      for (const id of [onApp!, onLib!]) assert.ok(await lease(db, runner, id));
      const state = async (id: number) => (await queryDb(db).get(queryDb(db).k.selectFrom("main.remote_calls").select("state").where("id", "=", id)))!.state;
      // A cleanup that runs after the restore leaves the lease alone.
      await setRepoLimit(db, "boss", { login: runner.login, repo: "app", level: "read" });
      await clearRepoLimit(db, "boss", runner.login, "app");
      assert.deepEqual(await returnLeasesOn(db, runner.login, "app", "test"), []);
      assert.equal(await state(onApp!), "leased");
      await setRepoLimit(db, "boss", { login: runner.login, repo: "app", level: "read" });
      assert.deepEqual(await returnLeasesOn(db, runner.login, "app", "test"), [onApp]);
      assert.deepEqual([await state(onApp!), await state(onLib!)], ["queued", "leased"]);
    } finally { await t.close(); }
  });
}

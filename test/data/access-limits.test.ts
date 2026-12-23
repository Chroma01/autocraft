// Levels operators lowered (src/data/access/limits.ts): set and lifted with an audit row, read with the cached permissions in every
// shape, never an operator's, and carried to an account's new login.
import assert from "node:assert/strict";
import type { Db } from "../../src/db/index.ts";
import { queryDb } from "../../src/db/query-db.ts";
import * as access from "../../src/data/access/index.ts";
import { canActExpr } from "../../src/data/access/fragments.ts";
import { lastAnswer } from "../../src/permissions/model.ts";
import { both } from "./app-db.ts";

const NOW = Date.parse("2026-01-01T12:00:00.000Z"), iso = (msAgo: number): string => new Date(NOW - msAgo).toISOString();
const MIN = 60_000;

async function seed(db: Db, people: Record<string, "operator" | "maintainer">): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.insertInto("main.access").values(Object.entries(people).map(([login, role]) => ({ login, role, added_by: "t", added_at: iso(0) }))));
}
const write = (login: string, repo: string, msAgo = MIN) => ({ login, repo, permission: "maintain", checkedAt: iso(msAgo) });

both("a limit is set, changed and lifted once each, with an audit row; an operator gets none", async ({ db }) => {
  await seed(db, { Mia: "maintainer", Op: "operator" });
  const set = (login: string, level: "read" | "none") => access.setRepoLimit(db, "op", { login, repo: "app", level });
  assert.deepEqual([await set("mia", "read"), await set("MIA", "read"), await set("mia", "none"), await set("op", "none")], ["set", "same", "set", "operator"]);
  assert.deepEqual((await access.listRepoLimits(db)).map((l) => [l.login, l.repo, l.level, l.by]), [["Mia", "app", "none", "op"]]);
  assert.deepEqual([await access.clearRepoLimit(db, "op", "mia", "app"), await access.clearRepoLimit(db, "op", "mia", "app")], [true, false]);
  const q = queryDb(db);
  assert.deepEqual((await q.all(q.k.selectFrom("main.audit").select(["action", "target"]))).map((r) => `${r.action} ${r.target}`).sort(), ["access-lower Mia", "access-lower Mia", "access-restore Mia"]);
});

both("every reader of the cached permissions gives the lowered level, also for a pair GitHub was never asked about, and none for an operator", async ({ db }) => {
  await seed(db, { Mia: "maintainer", Op: "maintainer" });
  await access.savePermissions(db, [write("Mia", "app"), write("Mia", "lib"), write("Op", "app")]);
  for (const [login, repo] of [["mia", "app"], ["mia", "new"], ["op", "app"], ["op", "new"]] as const) await access.setRepoLimit(db, "boss", { login, repo, level: "read" });
  await access.setRole(db, "boss", "op", "operator");
  await access.savePermissions(db, [write("Op", "app")]);
  const pairs = ["mia", "op"].flatMap((login) => ["app", "lib", "new"].map((repo) => ({ login, repo })));
  const want = { "mia app": "no", "mia lib": "yes", "mia new": "no", "op app": "yes", "op lib": "unknown", "op new": "unknown" };
  const got = (level: (login: string, repo: string) => Parameters<typeof lastAnswer>[0]) => Object.fromEntries(pairs.map((p) => [`${p.login} ${p.repo}`, lastAnswer(level(p.login, p.repo), "act")]));
  const byPair = await access.loadPermissions(db, pairs), byLogin = await access.loadPermissionsOfLogins(db, ["MIA", "OP"]);
  const of = new Map(await Promise.all(["mia", "op"].map(async (l) => [l, await access.loadPermissionsOf(db, l)] as const)));
  const some = new Map(await Promise.all(["mia", "op"].map(async (l) => [l, await access.loadPermissionsForRepos(db, l, ["app", "lib", "new"])] as const)));
  assert.deepEqual(got((l, r) => byPair.get(access.permKey(l, r))), want);
  assert.deepEqual(got((l, r) => byLogin.get(l)?.find((x) => x.repo === r)), want);
  assert.deepEqual(got((l, r) => of.get(l)!.get(r)), want);
  assert.deepEqual(got((l, r) => some.get(l)!.get(r)), want);
  assert.deepEqual([...await access.loadPermissionDenials(db, ["Mia", "Op"], NOW)].map(([k]) => k).sort(), [access.permKey("mia", "app"), access.permKey("mia", "new")]);
});

both("an approval by someone lowered afterwards no longer stands, in code and in SQL; an unconfirmed permission is unknown", async ({ db }) => {
  await seed(db, { Mia: "maintainer", Ann: "maintainer", Old: "maintainer", Op: "operator" });
  const q = queryDb(db);
  await q.run(q.k.insertInto("main.settings").values({ key: "github_identity", value: "app" }));
  // Longer ago than a no counts, still within what a yes does; and past both.
  await access.savePermissions(db, [write("Mia", "app", 30 * MIN), write("Mia", "lib", 30 * MIN), write("Ann", "app"), write("Op", "app"), write("Old", "app", 90 * MIN)]);
  const pairs = [["mia", "app"], ["mia", "lib"], ["ann", "app"], ["op", "app"], ["old", "app"]].map(([login, repo]) => ({ login: login!, repo: repo! }));
  const stand = async () => [...(await access.standings(db, pairs, { identity: "app", now: NOW })).values()];
  const inSql = async () => await Promise.all(pairs.map(async (p) => !!(await q.get(q.k.selectNoFrom((eb) => canActExpr(db, eb, eb.val(p.login), eb.val(p.repo), iso(access.HOLD_MAX)).as("may"))))!.may));
  assert.deepEqual(await stand(), ["yes", "yes", "yes", "yes", "unknown"]);
  assert.deepEqual(await inSql(), [true, true, true, true, false]);
  for (const login of ["mia", "op"]) await access.setRepoLimit(db, "boss", { login, repo: "app", level: "read" });
  assert.deepEqual(await stand(), ["no", "yes", "yes", "yes", "unknown"]);
  assert.deepEqual(await inSql(), [false, true, true, true, false]);
});

both("an account that signs in under a new login keeps its limits", async ({ db }) => {
  await access.addLoginByWrite(db, { login: "mia", githubId: 7, repos: ["app"] });
  await access.setRepoLimit(db, "op", { login: "mia", repo: "app", level: "read" });
  assert.equal((await access.addLoginByWrite(db, { login: "mia-2", githubId: 7, repos: ["app"] })).result, "added");
  assert.deepEqual([...await access.loadLoweredOf(db, "mia-2")], [["app", "read"]]);
});

both("a lowered person whose row lapsed with no write access is still lowered when the account signs in under another login", async ({ db }) => {
  await access.addLoginByWrite(db, { login: "mia", githubId: 7, repos: ["app"] });
  await access.setRepoLimit(db, "op", { login: "mia", repo: "app", level: "none" });
  assert.ok(await access.removeLogin(db, access.GITHUB_WRITE, "mia", { lapsed: "no-write" }));
  assert.equal((await access.addLoginByWrite(db, { login: "mia-2", githubId: 7, repos: ["app"] })).result, "added");
  assert.deepEqual([...await access.loadLoweredOf(db, "mia-2")], [["app", "none"]]);
  // The old row is gone: restoring the person on the new login lifts the limit for good.
  assert.deepEqual((await access.listRepoLimits(db)).map((l) => l.login), ["mia-2"]);
  assert.equal(await access.clearRepoLimit(db, "op", "mia-2", "app"), true);
  assert.deepEqual(await access.listRepoLimits(db), []);
});

both("a limit left under a login applies to the account it was set for, not to another account that takes the login", async ({ db }) => {
  await access.addLoginByWrite(db, { login: "mia", githubId: 7, repos: ["app"] });
  await access.setRepoLimit(db, "op", { login: "mia", repo: "app", level: "read" });
  assert.ok(await access.removeLogin(db, access.GITHUB_WRITE, "mia", { lapsed: "no-write" }));
  // Another account takes the login: the old limit is not its own.
  assert.equal((await access.addLoginByWrite(db, { login: "mia", githubId: 8, repos: ["app"] })).result, "added");
  assert.deepEqual([...await access.loadLoweredOf(db, "mia")], []);
  // Lowering the new account replaces the old account's row, and does not become the old account's limit.
  assert.equal(await access.setRepoLimit(db, "op", { login: "mia", repo: "app", level: "read" }), "set");
  assert.deepEqual([...await access.loadLoweredOf(db, "mia")], [["app", "read"]]);
  await access.setRepoLimit(db, "op", { login: "mia", repo: "app", level: "none" });
  // The first account comes back under another login: it carries nothing of the second's.
  assert.equal((await access.addLoginByWrite(db, { login: "mia-2", githubId: 7, repos: ["app"] })).result, "added");
  assert.deepEqual([[...await access.loadLoweredOf(db, "mia")], [...await access.loadLoweredOf(db, "mia-2")]], [[["app", "none"]], []]);
});

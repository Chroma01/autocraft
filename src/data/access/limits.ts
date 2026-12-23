// The levels operators lowered people to, one per person and repo (repo_level_limits). A row caps what the level source says
// (src/permissions/model.ts); it never raises a level and never applies to an operator, so a row left from before a login became one
// counts again only when the login stops being one. The rows outlive the login's access row: signing in again does not lift a limit, and
// a row follows the GitHub account to its new login when it signs in under another one (roles.ts removeLogin, addLoginByWrite), and
// does not apply to another account that takes the login (limitCounts).
import type { Expression, SqlBool } from "kysely";
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import type { LoweredLevel } from "../../permissions/model.ts";
import { addAudit } from "../control/audit.ts";
import type { Login, PermKey } from "./types.ts";

export type RepoLimit = { login: string; repo: string; level: LoweredLevel; by: string; at: string };

/**
 * The limit row whose login column is `loginCol` (its `github_id` is the column beside it) was left by another GitHub account than the
 * one that holds the login now: its access row is bound to an account, and the row was marked with a different one (removeLogin); an unmarked row
 * compares unequal to nothing.
 */
const leftByAnother = (db: Db, eb: kx.AnyEb, loginCol: string): Expression<SqlBool> => {
  const idCol = loginCol.replace(/login$/, "github_id");
  return eb.exists(kx.schemaEb(eb).selectFrom("main.access as la").select(eb.lit(1).as("one")).where(kx.ciEq(db, "la.login", kx.exprOf(eb, loginCol)))
    .where("la.github_id", "is not", null).where((e: kx.AnyEb) => e("la.github_id", "!=", kx.exprOf(e, idCol))));
};

/** The login in `loginCol` is no operator and is not another GitHub account than the one the limit was set for, so a limit on it counts. */
export const limitCounts = (db: Db, eb: kx.AnyEb, loginCol: string): Expression<SqlBool> =>
  eb.and([
    eb.not(eb.exists(kx.schemaEb(eb).selectFrom("main.access as lo").select(eb.lit(1).as("one")).where(kx.ciEq(db, "lo.login", kx.exprOf(eb, loginCol))).where("lo.role", "=", "operator"))),
    eb.not(leftByAnother(db, eb, loginCol)),
  ]);

/** The ON clause that joins `main.repo_level_limits as l` to a login and a repo column. */
export const limitOn = (db: Db, loginCol: string, repoCol: string) => (j: any): any =>
  j.on(kx.ciEq(db, "l.login", loginCol)).onRef("l.repo", "=", repoCol).on((eb: kx.AnyEb) => limitCounts(db, eb, "l.login"));

/** The level each pair is lowered to, by permKey; a pair that is not lowered has no entry. */
export async function loadLowered(db: Db, pairs: readonly { login: Login; repo: string }[]): Promise<Map<PermKey, LoweredLevel>> {
  const out = new Map<PermKey, LoweredLevel>();
  const q = queryDb(db);
  for (const part of kx.chunks(pairs)) {
    for (const r of await q.all(q.k.selectFrom("main.repo_level_limits as l").select(["l.login", "l.repo", "l.level"])
      .where(kx.tupleIn(db, ["l.login", "l.repo"], part.map((p) => [p.login, p.repo]), ["citext", "text"])).where((eb) => limitCounts(db, eb, "l.login")))) {
      out.set(`${r.login.toLowerCase()}\n${r.repo}`, r.level as LoweredLevel);
    }
  }
  return out;
}

/** The repos a login is lowered on. */
export async function loadLoweredOf(db: Db, login: Login): Promise<Map<string, LoweredLevel>> {
  const q = queryDb(db);
  return new Map((await q.all(q.k.selectFrom("main.repo_level_limits as l").select(["l.repo", "l.level"])
    .where((eb) => kx.ciEq(db, "l.login", eb.val(login))).where((eb) => limitCounts(db, eb, "l.login")))).map((r) => [r.repo, r.level as LoweredLevel]));
}

/** Every limit, by login without case and repo; an operator's too, which does not count while they are one. */
export async function listRepoLimits(db: Db): Promise<RepoLimit[]> {
  const q = queryDb(db);
  return (await q.all(q.k.selectFrom("main.repo_level_limits").select(["login", "repo", "level", "set_by", "set_at"]).orderBy(kx.nocase(db, "login")).orderBy("repo")))
    .map((r) => ({ login: r.login, repo: r.repo, level: r.level as LoweredLevel, by: r.set_by, at: r.set_at }));
}

const limitOf = async (db: Db, login: Login, repo: string) => {
  const q = queryDb(db);
  return await q.get(q.k.selectFrom("main.repo_level_limits").select(["login", "level"]).where((eb) => kx.ciEq(db, "login", eb.val(login))).where("repo", "=", repo)
    .where((eb) => eb.not(leftByAnother(db, eb, "repo_level_limits.login"))));
};

/**
 * Lowers the login on the repo, or changes the level it is lowered to, audited; "same" when it is so already (a limit another GitHub
 * account left under the login does not count, and is replaced), "operator" (and nothing written) for an operator.
 */
export async function setRepoLimit(db: Db, by: string, l: { login: Login; repo: string; level: LoweredLevel }, o: { via?: string } = {}, at: string = new Date().toISOString()): Promise<"set" | "same" | "operator"> {
  const q = queryDb(db);
  return await db.write(async () => {
    const row = await q.get(q.k.selectFrom("main.access").select(["login", "role"]).where((eb) => kx.ciEq(db, "login", eb.val(l.login))));
    if (row?.role === "operator") return "operator";
    const was = await limitOf(db, l.login, l.repo);
    if (was?.level === l.level) return "same";
    const login = row?.login ?? was?.login ?? l.login;
    // A person with an access row now holds the limit: a mark left by an account that held the login before goes (limitOf passed it over).
    await q.run(q.k.insertInto("main.repo_level_limits").values({ login, repo: l.repo, level: l.level, set_by: by, set_at: at })
      .onConflict((oc) => oc.columns(["login", "repo"]).doUpdateSet((eb) => ({ ...kx.excluded(["level", "set_by", "set_at"])(eb), ...(row && { github_id: null }) }))));
    await addAudit(db, [{ login: by, action: "access-lower", target: login, details: { repo: l.repo, to: l.level, ...(was ? { from: was.level } : {}), ...(o.via && { via: o.via }) }, at }]);
    return "set";
  });
}

/** Lifts the login's limit on the repo, audited; false when there is none. */
export async function clearRepoLimit(db: Db, by: string, login: Login, repo: string, o: { via?: string } = {}): Promise<boolean> {
  const q = queryDb(db);
  return await db.write(async () => {
    const was = await limitOf(db, login, repo);
    if (!was) return false;
    await q.run(q.k.deleteFrom("main.repo_level_limits").where((eb) => kx.ciEq(db, "login", eb.val(login))).where("repo", "=", repo));
    await addAudit(db, [{ login: by, action: "access-restore", target: was.login, details: { repo, from: was.level, ...(o.via && { via: o.via }) } }]);
    return true;
  });
}

/** Copies an account's limits from its earlier login to the one it signs in under now; a limit the new login has stays. Joins the caller's transaction. */
export async function copyRepoLimits(db: Db, from: Login, to: Login): Promise<void> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.repo_level_limits").select(["repo", "level", "set_by", "set_at"]).where((eb) => kx.ciEq(db, "login", eb.val(from))));
  if (rows.length) await q.run(q.k.insertInto("main.repo_level_limits").values(rows.map((r) => ({ ...r, login: to }))).onConflict((oc) => oc.doNothing()));
}

/**
 * Moves to `to` the limits of the GitHub account `githubId` that sit under another login (removeLogin marked them with the account when
 * that login's row went): each is inserted for `to` unless `to` has a limit on the repo already, and the old row is deleted either way,
 * so a limit an operator lifts later does not come back from it. Joins the caller's transaction.
 */
export async function moveRepoLimits(db: Db, githubId: number, to: Login): Promise<void> {
  const q = queryDb(db);
  const old = (eb: kx.AnyEb) => eb("github_id", "=", githubId);
  const rows = await q.all(q.k.selectFrom("main.repo_level_limits").select(["login", "repo", "level", "set_by", "set_at"]).where(old).where((eb) => eb.not(kx.ciEq(db, "login", eb.val(to)))));
  if (!rows.length) return;
  // Two earlier logins that lowered the person on one repo: the stricter limit is inserted first, and the other finds the repo taken.
  rows.sort((a, b) => Number(a.level !== "none") - Number(b.level !== "none"));
  await q.run(q.k.insertInto("main.repo_level_limits").values(rows.map((r) => ({ ...r, login: to }))).onConflict((oc) => oc.doNothing()));
  await q.run(q.k.deleteFrom("main.repo_level_limits").where(old).where((eb) => eb.not(kx.ciEq(db, "login", eb.val(to)))));
}

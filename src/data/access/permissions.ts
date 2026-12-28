// People's levels on repos as last read (GitHub's words in repo_permissions, capped by limits.ts) and the act rule (M03 access-a).
import type { AliasableExpression, AliasedExpression, Expression, SqlBool } from "kysely";
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { retryRows } from "../../db/rows.ts";
import { GITHUB_WRITE_WORDS, levelOfGithub } from "../../permissions/github-words.ts";
import { answerOf, loweredBelow, type LoweredLevel, type RepoLevel } from "../../permissions/model.ts";
import { resolveKeys, type KeySource } from "../keys.ts";
import { limitCounts, limitOn } from "./limits.ts";
import type { ActFacts, ActIdentity, ActRefusal, ActVerdict, Login, PermKey, Role, Standing } from "./types.ts";

export const PERM_READ_TTL = 10 * 60_000;
export const PERM_WRITE_TTL = 60_000;
/** A write permission older than this is read again, so it stays younger than `PERM_READ_TTL` while GitHub answers. */
export const REFRESH_AFTER = PERM_READ_TTL - 2 * 60_000;
/** How long after GitHub last confirmed it a write permission still counts for work under way, while it is read again. */
export const HOLD_MAX = 60 * 60_000;

/** The key of a (login, repo) pair in the maps of this file: the login lower-cased. */
export const permKey = (login: string, repo: string): PermKey => `${login.toLowerCase()}\n${repo}`;

/** A cached permission with the level an operator lowered the pair to and, from permissionsOfQuery, the login's cap; one of them is set. */
type LevelRow = { login: string | null; repo: string | null; permission: string | null; checked_at: string | null; lowered: string | null; cap?: string | null };

const levelOf = (r: Pick<LevelRow, "permission" | "checked_at" | "lowered" | "cap">): RepoLevel => ({
  source: r.permission !== null && r.checked_at !== null ? { level: levelOfGithub(r.permission), checkedAt: r.checked_at } : null, lowered: r.lowered as RepoLevel["lowered"],
  ...(r.cap && { cap: r.cap as LoweredLevel }),
});

/**
 * The most the access list leaves a login on any repo (RepoLevel.cap), over `main.access as ac` and `main.access_blocks as ab` left-joined on it:
 * `read` for a viewer, `none` for one an operator removed. Null otherwise: a row GitHub write access added that no session confirmed
 * lately, or a login with no row that no operator removed, says nothing of the level.
 */
const accessCap = (eb: kx.AnyEb): AliasableExpression<string | null> =>
  eb.case().when("ac.role", "=", "viewer").then("read").when(eb.and([eb("ac.login", "is", null), eb("ab.login", "is not", null)])).then("none").end();

/** The level of each login in `logins` (a table named `w` with columns login and repo) on its repo; rows for permissionsFrom. */
export const permissionsOfQuery = (db: Db, logins: AliasedExpression<{ login: string | null; repo: string | null }, "w">) =>
  queryDb(db).k.selectFrom(logins).leftJoin("main.repo_permissions as p", (j) => j.onRef("p.repo", "=", "w.repo").on(kx.ciEq(db, "p.login", "w.login")))
    .leftJoin("main.repo_level_limits as l", limitOn(db, "w.login", "w.repo"))
    .leftJoin("main.access as ac", (j) => j.on(kx.ciEq(db, "ac.login", "w.login"))).leftJoin("main.access_blocks as ab", (j) => j.on(kx.ciEq(db, "ab.login", "w.login")))
    .select((eb) => ["w.login", "w.repo", "p.permission", "p.checked_at", "l.level as lowered", accessCap(eb).as("cap")])
    .where((eb) => eb.or([eb("p.login", "is not", null), eb("l.login", "is not", null), eb(accessCap(eb), "is not", null)]))
    .$castTo<LevelRow>();

/** Adds permissionsOfQuery's rows to `out`, by permKey. */
export function permissionsFrom(rows: readonly LevelRow[], out = new Map<PermKey, RepoLevel>()): Map<PermKey, RepoLevel> {
  for (const r of rows) if (r.login !== null && r.repo !== null) out.set(permKey(r.login, r.repo), levelOf(r));
  return out;
}

/** What is known of each pair's level: the cached permission, what an operator lowered and the access list's cap. A pair with none of them has no entry. */
export async function loadPermissions(db: Db, pairs: readonly { login: Login; repo: string }[]): Promise<Map<PermKey, RepoLevel>> {
  const out = new Map<PermKey, RepoLevel>();
  for (const part of kx.chunks(pairs)) {
    permissionsFrom(await queryDb(db).all(permissionsOfQuery(db, kx.valuesTable(db, part.map((p) => ({ login: p.login, repo: p.repo })), { login: "citext", repo: "text" }, "w"))), out);
  }
  return out;
}

/** The levels of the rows `where` picks in both tables (`t` is the table's alias): the cached permissions, and the limits of pairs that have none. */
function levelRows(db: Db, where: (eb: kx.AnyEb, t: "p" | "l") => Expression<SqlBool>) {
  const k = queryDb(db).k;
  return k.selectFrom("main.repo_permissions as p").leftJoin("main.repo_level_limits as l", limitOn(db, "p.login", "p.repo"))
    .select(["p.login", "p.repo", "p.permission", "p.checked_at", "l.level as lowered"]).where((eb) => where(eb, "p")).$castTo<LevelRow>()
    .unionAll(k.selectFrom("main.repo_level_limits as l")
      .select((eb) => ["l.login", "l.repo", eb.cast<string | null>(eb.lit(null), "text").as("permission"), eb.cast<string | null>(eb.lit(null), "text").as("checked_at"), "l.level as lowered"])
      .where((eb) => where(eb, "l")).where((eb) => limitCounts(db, eb, "l.login"))
      .where((eb) => eb.not(eb.exists(eb.selectFrom("main.repo_permissions as lp").select(eb.lit(1).as("one")).where(kx.ciEq(db, "lp.login", "l.login")).whereRef("lp.repo", "=", "l.repo"))))
      .$castTo<LevelRow>());
}

/** Every known level of those logins, by lower-cased login. */
export async function loadPermissionsOfLogins(db: Db, logins: readonly Login[]): Promise<Map<string, (RepoLevel & { repo: string })[]>> {
  const out = new Map<string, (RepoLevel & { repo: string })[]>();
  for (const part of kx.chunks(logins)) {
    for (const r of await queryDb(db).all(levelRows(db, (_, t) => kx.inList(db, `${t}.login`, part, "citext")))) {
      const k = r.login!.toLowerCase();
      const list = out.get(k);
      const l = { repo: r.repo!, ...levelOf(r) };
      if (list) list.push(l);
      else out.set(k, [l]);
    }
  }
  return out;
}

/** One person, many repos (a session's visible repos). */
export async function loadPermissionsForRepos(db: Db, login: Login, repos: string[]): Promise<Map<string, RepoLevel>> {
  const out = new Map<string, RepoLevel>();
  for (const part of kx.chunks(repos)) {
    for (const r of await queryDb(db).all(levelRows(db, (eb, t) => eb.and([kx.ciEq(db, `${t}.login`, eb.val(login)), kx.inList(db, `${t}.repo`, part)])))) out.set(r.repo!, levelOf(r));
  }
  return out;
}

const byRepo = (rows: readonly LevelRow[]): Map<string, RepoLevel> => new Map(rows.map((r) => [r.repo!, levelOf(r)]));

/** Every known level of one login, by repo. */
export async function loadPermissionsOf(db: Db, login: Login): Promise<Map<string, RepoLevel>> {
  return byRepo(await queryDb(db).all(levelRows(db, (eb, t) => kx.ciEq(db, `${t}.login`, eb.val(login)))));
}

/** Every known level of the login a session belongs to, by repo, without knowing the login yet. */
export async function loadPermissionsOfSession(db: Db, idHash: string): Promise<Map<string, RepoLevel>> {
  return byRepo(await queryDb(db).all(levelRows(db, (eb, t) => eb(`${t}.login`, "in", eb.selectFrom("main.sessions").select("login").where("id_hash", "=", idHash)))));
}

/** Batched upsert in one write, one statement per 500 rows. A pair listed twice (in any letter case of the login) keeps its last row. A row checked later than the one given stays: several reads of a pair may end out of order. */
export async function savePermissions(db: Db, rows: { login: Login; repo: string; permission: string; checkedAt: string }[]): Promise<void> {
  const last = new Map<PermKey, (typeof rows)[number]>();
  for (const r of rows) last.set(permKey(r.login, r.repo), r);
  if (!last.size) return;
  const q = queryDb(db);
  // Values read from GitHub beforehand: only the rows' own locks, taken in one order.
  const rowsByKey = [...last].sort(([x], [y]) => (x < y ? -1 : 1)).map(([, r]) => ({ login: r.login, repo: r.repo, permission: r.permission, checked_at: r.checkedAt }));
  await retryRows(db, () => q.batch(kx.batches(rowsByKey).map((part) => q.k.insertInto("main.repo_permissions").values(part)
    .onConflict((oc) => oc.columns(["login", "repo"]).doUpdateSet(kx.excluded(["permission", "checked_at"]))
      .where((eb) => eb.or([eb("main.repo_permissions.checked_at", "is", null), eb("main.repo_permissions.checked_at", "<=", eb.ref("excluded.checked_at"))])))), { rows: true }));
}

/** Batched delete. */
export async function endPermissions(db: Db, logins: Login[]): Promise<number> {
  if (!logins.length) return 0;
  const q = queryDb(db);
  let n = 0;
  for (const part of kx.chunks(logins)) n += Number((await q.run(q.k.deleteFrom("main.repo_permissions").where(kx.inList(db, "login", part, "citext")))).changes);
  return n;
}

/** A pair that may not write; `checkedAt` is when GitHub said so, null when an operator lowered it, which no clock ends. */
export type Denial = { checkedAt: string | null };

/** The pairs that may not write, of the logins or repos `where` picks: cached rows below write checked within PERM_READ_TTL, and lowered ones. */
function denialRows(db: Db, nowMs: number, where: (eb: kx.AnyEb) => Expression<SqlBool>) {
  const k = queryDb(db).k;
  return k.selectFrom("main.repo_permissions").select(["login", "repo", "checked_at"]).where("checked_at", ">", new Date(nowMs - PERM_READ_TTL).toISOString())
    .where("permission", "not in", [...GITHUB_WRITE_WORDS]).where(where).$castTo<{ login: string; repo: string; checked_at: string | null }>()
    .unionAll(k.selectFrom("main.repo_level_limits").select((eb) => ["login", "repo", eb.cast<string | null>(eb.lit(null), "text").as("checked_at")])
      .where(where).where((eb) => limitCounts(db, eb, "repo_level_limits.login")));
}

/**
 * The pairs that may not write now (Task Runner claim snapshot). Given logins, theirs; given `{ runners: true }`, those of every login
 * with a live Task Runner credential (one statement, so the snapshot reads it in its own wave); given item keys, those of every login
 * on the repos of those items.
 */
export async function loadPermissionDenials(db: Db, logins: Login[] | { runners: true } | KeySource, nowMs: number): Promise<Map<PermKey, Denial>> {
  const q = queryDb(db);
  if (!Array.isArray(logins) && "runners" in logins) return runnerDenialsOf(await q.all(runnerDenialsQuery(db, nowMs)));
  if (Array.isArray(logins) && logins.every((l) => typeof l === "string")) {
    const rows = [];
    for (const part of kx.chunks(logins as Login[])) rows.push(...await q.all(denialRows(db, nowMs, () => kx.inList(db, "login", part, "citext"))));
    return runnerDenialsOf(rows);
  }
  const keys = logins as KeySource;
  if (Array.isArray(keys) && !keys.length) return new Map();
  return runnerDenialsOf(await q.all(denialRows(db, nowMs, (eb) => eb("repo", "in", eb.selectFrom(resolveKeys(db, keys, "kr")).select("kr.repo")))));
}

/** The query of loadPermissionDenials for `{ runners: true }`, for a statement that reads it beside its own; runnerDenialsOf maps its rows. */
export function runnerDenialsQuery(db: Db, nowMs: number) {
  const nowIso = new Date(nowMs).toISOString();
  return denialRows(db, nowMs, (eb) => eb("login", "in", eb.selectFrom("main.mcp_tokens").select("login").where("kind", "=", "runner").where("expires_at", ">", nowIso)));
}

/** The denials of runnerDenialsQuery's rows, as loadPermissionDenials gives them: a lowered pair's never ends. Pure. */
export function runnerDenialsOf(rows: readonly Record<string, unknown>[]): Map<PermKey, Denial> {
  const out = new Map<PermKey, Denial>();
  for (const r of rows) {
    const k = permKey(r.login as string, r.repo as string);
    if (out.get(k)?.checkedAt !== null) out.set(k, { checkedAt: r.checked_at as string | null });
  }
  return out;
}

/** One LEFT JOIN of the pairs to `access`, `repo_permissions` and the limits; the only database read of the act rule. */
export async function loadActFacts(db: Db, pairs: { login: string | null; repo: string }[]): Promise<Map<PermKey, ActFacts>> {
  const out = new Map<PermKey, ActFacts>();
  const named = new Map<PermKey, { login: string; repo: string }>();
  for (const p of pairs) {
    if (p.login === null) out.set(permKey("", p.repo), { login: null, role: null, githubId: null, perm: null });
    else named.set(permKey(p.login, p.repo), { login: p.login, repo: p.repo });
  }
  const q = queryDb(db);
  for (const part of kx.chunks([...named.values()])) {
    const rows = await q.all(q.k.selectFrom(kx.valuesTable(db, part, { login: "citext", repo: "text" }, "p"))
      .leftJoin("main.access as a", (j) => j.on(kx.ciEq(db, "a.login", "p.login")))
      .leftJoin("main.repo_permissions as rp", (j) => j.on(kx.ciEq(db, "rp.login", "p.login")).onRef("rp.repo", "=", "p.repo"))
      .leftJoin("main.repo_level_limits as l", limitOn(db, "p.login", "p.repo"))
      .select(["l.level as lowered", "p.login as login", "p.repo as repo", "a.role as role", "a.github_id as github_id", "rp.permission as permission", "rp.checked_at as checked_at"]));
    for (const r of rows) {
      if (r.login === null || r.repo === null) continue;
      out.set(permKey(r.login, r.repo), {
        login: r.login, role: (r.role as Role | null) ?? null, githubId: r.github_id === null || r.github_id === undefined ? null : Number(r.github_id),
        perm: levelOf(r),
      });
    }
  }
  return out;
}

/** The set form for the planner and bulk commands; never calls GitHub. `why: "stale"` tells the caller to re-read the permission. */
export async function canActMany(db: Db, pairs: { login: string | null; repo: string }[], o: { identity: ActIdentity; mode: "cached"; maxAgeMs: number; now?: number }): Promise<Map<PermKey, ActVerdict>> {
  const facts = await loadActFacts(db, pairs);
  const now = o.now ?? Date.now();
  const out = new Map<PermKey, ActVerdict>();
  for (const p of pairs) {
    const key = permKey(p.login ?? "", p.repo);
    const f = facts.get(key) ?? { login: p.login, role: null, githubId: null, perm: null };
    const write = answerOf(f.perm, "act", { yesMs: o.maxAgeMs, noMs: o.maxAgeMs, now });
    out.set(key, decideAct(f, write === "yes" ? "cached" : write, o.identity));
  }
  return out;
}

/** The request form, in the order of today's `actRefusal`: login, role, the live write check, then the identity. */
export async function canAct(db: Db, actor: { login: string | null; canWrite(repo: string): Promise<boolean> }, repo: string, o: { identity: ActIdentity }): Promise<ActRefusal | null> {
  const facts: ActFacts = actor.login === null ? { login: null, role: null, githubId: null, perm: null } : (await loadActFacts(db, [{ login: actor.login, repo }])).get(permKey(actor.login, repo))!;
  // The identity check comes last: with "app" here only the login and the role can refuse.
  const early = decideAct(facts, "yes", "app");
  if (!early.ok) return early.why as ActRefusal;
  const write = !loweredBelow(facts.perm?.lowered, "act") && await actor.canWrite(repo).catch(() => false);
  const v = decideAct(facts, write ? "yes" : "no", o.identity);
  return v.ok ? null : v.why as ActRefusal;
}

/** The act rule over loaded facts: login, role, write access, then the identity, in that order. */
export function decideAct(facts: ActFacts, write: "yes" | "no" | "unknown" | "cached", identity: ActIdentity): ActVerdict {
  if (!facts.login || facts.role === null) return { ok: false, why: "no-login" };
  if (facts.role !== "operator" && facts.role !== "maintainer") return { ok: false, why: "no-role" };
  if (write === "no") return { ok: false, why: "no-write" };
  if (write === "unknown") return { ok: false, why: "stale" };
  if (identity !== "app") return { ok: false, why: "box-identity" };
  return { ok: true, role: facts.role, basis: write === "yes" ? "live" : "cached" };
}

/**
 * Whether an approval a person gave, or work they started, still counts for the repo: the act rule (an operator's or maintainer's AutoCraft
 * role, write access, the app identity) over what GitHub last answered. The write permission is the pipeline's to keep fresh.
 * "unknown" when GitHub has not confirmed it within HOLD_MAX, or never answered: the caller keeps the
 * state, carries nothing out and waits for the read; also while writes go out as the box account, which the act rule lets nobody use. "no"
 * only on the role, on an operator's lowering or on GitHub's own answer within PERM_READ_TTL.
 */
export function standing(facts: ActFacts | undefined, identity: ActIdentity, now: number = Date.now()): Standing {
  if (!facts || !decideAct(facts, "yes", "app").ok || loweredBelow(facts.perm?.lowered, "act")) return "no";
  if (identity !== "app") return "unknown";
  return answerOf(facts.perm, "act", { yesMs: HOLD_MAX, noMs: PERM_READ_TTL, now });
}

/** `standing` of each pair, with one read. */
export async function standings(db: Db, pairs: { login: string; repo: string }[], o: { identity: ActIdentity; now?: number }): Promise<Map<PermKey, Standing>> {
  const facts = await loadActFacts(db, pairs);
  return new Map(pairs.map((p) => { const k = permKey(p.login, p.repo); return [k, standing(facts.get(k), o.identity, o.now)]; }));
}

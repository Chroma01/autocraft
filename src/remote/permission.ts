// A login's write permission for helper claims, read through the GitHub App's installation token so that a helper keeps
// working after the user's dashboard session has ended. One cache per login and repo is shared by all slots and helpers.
import { AppError, call, GITHUB_API } from "../github/app.ts";
import { installationToken } from "../github/install-token.ts";
import type { Db } from "../db/index.ts";
import { HOLD_MAX, loadLowered, loadPermissions, loadPermissionsForRepos, permKey, REFRESH_AFTER, PERM_READ_TTL, PERM_WRITE_TTL, savePermissions } from "../data/access/index.ts";
import { loadRepos } from "../data/mirror/index.ts";
import { loadTrackedRepos } from "../data/control/index.ts";
import { GITHUB_WRITE_WORDS, levelOfGithub } from "../permissions/github-words.ts";
import { answerOf, atLeast, loweredBelow, REPO_PERMISSIONS, type LoweredLevel, type RepoPermission } from "../permissions/model.ts";
import type { LevelSource } from "../permissions/source.ts";
import { outsideJob } from "../runner/job-scope.ts";
import { t } from "../i18n/index.ts";
import { ghNameOf } from "../owners.ts";

export const APP_PERMISSION_TTL = 60_000;

export type AppPermission =
  | { kind: "ok"; permission: string }
  /** No app token for the repo's owner (app not registered or installed, repo unknown), or GitHub answered 404: the caller uses another source. */
  | { kind: "unavailable" }
  /** GitHub could not be asked (error, rate limit). */
  | { kind: "error"; why: string };

export type PermissionDeps = { mint?: (owner: string) => Promise<string>; apiBase?: string; now?: () => number };

const cache = new Map<string, { at: number; value: AppPermission }>();
const inflight = new Map<string, Promise<AppPermission>>();

/** Test hook: forget every cached answer. */
export function clearPermissionCache(): void { cache.clear(); inflight.clear(); }

/** `login`'s permission on `repo` from the GitHub App: cached 60 s, concurrent lookups share one request. Written to repo_permissions. */
export function appPermission(db: Db, login: string, repo: string, deps: PermissionDeps = {}): Promise<AppPermission> {
  const now = deps.now ?? Date.now;
  const key = `${login.toLowerCase()}\0${repo}`;
  const hit = cache.get(key);
  if (hit && now() - hit.at < APP_PERMISSION_TTL) return Promise.resolve(hit.value);
  let p = inflight.get(key);
  if (!p) {
    p = outsideJob(() => lookup(db, login, repo, deps)).then((value) => {
      // An error is not kept: the next claim asks again.
      if (value.kind !== "error") cache.set(key, { at: now(), value });
      return value;
    }).finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}

async function lookup(db: Db, login: string, repo: string, deps: PermissionDeps): Promise<AppPermission> {
  const row = (await loadRepos(db, { names: [repo] })).get(repo);
  if (!row?.owner) return { kind: "unavailable" };
  let token: string;
  try {
    token = await (deps.mint ?? ((o) => installationToken(o)))(row.owner);
  } catch {
    return { kind: "unavailable" };
  }
  try {
    const r = await call(deps.apiBase ?? GITHUB_API, `/repos/${encodeURIComponent(row.owner)}/${encodeURIComponent(ghNameOf(repo))}/collaborators/${encodeURIComponent(login)}/permission`, token) as { permission?: unknown; role_name?: unknown };
    const role = typeof r.role_name === "string" ? r.role_name : "";
    const permission = (GITHUB_WRITE_WORDS as readonly string[]).includes(role) ? role : typeof r.permission === "string" ? r.permission : "none";
    await savePermissions(db, [{ login, repo, permission, checkedAt: new Date().toISOString() }]);
    return { kind: "ok", permission };
  } catch (e) {
    // A 404 does not prove the user lacks access: the installation may not see the repo, or the login may have been renamed.
    // A collaborator without access is answered 200 with permission "none". The session decides instead.
    if (e instanceof AppError && e.status === 404) return { kind: "unavailable" };
    return { kind: "error", why: `GitHub permission check failed: ${(e as Error).message}` };
  }
}

/**
 * A login's write access to a repo: decided, unknown because GitHub failed, or unread because nothing could read it (the app cannot
 * ask for the repo and no check is recent enough). Unknown and unread carry the reason.
 */
export type WriteCheck = { kind: "yes" } | { kind: "no" } | { kind: "unknown"; why: string } | { kind: "unread"; why: string };
export type PermissionFn = (db: Db, login: string, repo: string) => Promise<AppPermission>;

/** The reason of an unread write check: the GitHub App cannot read the permission and no cached check is young enough. */
export function unreadWhy(login: string, repo: string): string {
  return t("the GitHub App cannot read {login}'s permission on {repo} and no check of it is under {minutes} minutes old; sign in to the dashboard to read it", { login, repo, minutes: PERM_READ_TTL / 60_000 });
}

/** GitHub as the source of levels: the cached rows of repo_permissions, and a live read through the GitHub App. */
export const githubLevels = (permission: PermissionFn = (d, l, r) => appPermission(d, l, r)): LevelSource => ({
  cached: loadPermissions,
  live: async (db, login, repo) => {
    const app = await permission(db, login, repo).catch((e: Error): AppPermission => ({ kind: "error", why: e.message }));
    return app.kind === "ok" ? { kind: "level", level: levelOfGithub(app.permission) } : app.kind === "error" ? { kind: "unknown", why: app.why } : { kind: "unread", why: unreadWhy(login, repo) };
  },
});

/**
 * Whether a login holds a repo permission now, for a surface with no dashboard session to read its level with: an operator's lowering
 * decides first, then a cached level younger than PERM_WRITE_TTL, else the source is asked, which refreshes the cache. When nothing
 * can ask it, a cached level within PERM_READ_TTL decides, and with none it is unread, not a no. When it fails, the answer is
 * unknown, never a no.
 */
export async function freshPermission(source: LevelSource, db: Db, login: string, repo: string, p: RepoPermission): Promise<WriteCheck> {
  const known = async () => (await source.cached(db, [{ login, repo }])).get(permKey(login, repo));
  const within = (l: Awaited<ReturnType<typeof known>>, ms: number): WriteCheck | null => {
    const a = answerOf(l, p, { yesMs: ms, noMs: ms, now: Date.now() });
    return a === "unknown" ? null : { kind: a };
  };
  const had = await known();
  const recent = within(had, PERM_WRITE_TTL);
  if (recent) return recent;
  const now = await source.live(db, login, repo);
  if (now.kind === "level") return { kind: atLeast(now.level, REPO_PERMISSIONS[p]) ? "yes" : "no" };
  if (now.kind === "unknown") return now;
  // Nothing can tell: a dashboard sign-in reads it again.
  return within(await known(), PERM_READ_TTL) ?? now;
}

/** Write access for a command (Discord, an agent) from GitHub: `act` on the repo, as freshPermission answers it. */
export const freshWrite = (db: Db, login: string, repo: string, permission?: PermissionFn): Promise<WriteCheck> => freshPermission(githubLevels(permission), db, login, repo, "act");

/**
 * Whether GitHub grants write on the repo now, through the GitHub App, and no operator lowered the login there: for a check that
 * takes no cached yes. The lowering is read beside GitHub's answer, unless the caller read it just before (`lowered`).
 */
export async function appWrite(db: Db, login: string, repo: string, permission: PermissionFn = (d, l, r) => appPermission(d, l, r), lowered?: LoweredLevel | null): Promise<{ kind: "yes" | "no" | "unavailable" } | { kind: "error"; why: string }> {
  const [app, limit] = await Promise.all([permission(db, login, repo).catch((e: Error): AppPermission => ({ kind: "error", why: e.message })),
    lowered !== undefined ? lowered : loadLowered(db, [{ login, repo }]).then((m) => m.get(permKey(login, repo)) ?? null)]);
  if (loweredBelow(limit, "act")) return { kind: "no" };
  return app.kind === "ok" ? { kind: levelOfGithub(app.permission) === "write" ? "yes" : "no" } : app;
}

/** `canWrite` and `writeError` of a command actor from `freshWrite`, one check per repo. */
export function writeAccess(db: Db, login: string, permission?: PermissionFn): { canWrite: (repo: string) => Promise<boolean>; writeError: (repo: string) => Promise<string | null> } {
  const memo = new Map<string, Promise<WriteCheck>>();
  const check = (repo: string): Promise<WriteCheck> => {
    let p = memo.get(repo);
    if (!p) memo.set(repo, (p = freshWrite(db, login, repo, permission)));
    return p;
  };
  return {
    canWrite: async (repo) => (await check(repo)).kind === "yes",
    writeError: async (repo) => { const w = await check(repo); return w.kind === "unknown" || w.kind === "unread" ? w.why : null; },
  };
}

/**
 * Reads again, through the GitHub App, a login's levels on the tracked repos that are due: a write older than REFRESH_AFTER, anything
 * else older than half of HOLD_MAX, or never read. It keeps the rights of someone with a credential and no dashboard session.
 */
export async function refreshLevels(db: Db, login: string, permission: PermissionFn = (d, l, r) => appPermission(d, l, r)): Promise<void> {
  const repos = [...(await loadTrackedRepos(db)).keys()];
  const known = await loadPermissionsForRepos(db, login, repos);
  const now = Date.now();
  const due = repos.filter((repo) => {
    const s = known.get(repo)?.source;
    return !s || now - Date.parse(s.checkedAt) >= (s.level === "write" ? REFRESH_AFTER : HOLD_MAX / 2);
  });
  await Promise.all(due.map((repo) => permission(db, login, repo)));
}

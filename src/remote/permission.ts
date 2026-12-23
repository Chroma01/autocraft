// A login's write permission for helper claims, read through the GitHub App's installation token so that a helper keeps
// working after the user's dashboard session has ended. One cache per login and repo is shared by all slots and helpers.
import { AppError, call, GITHUB_API } from "../github/app.ts";
import { AppNotInstalledError, AppNotRegisteredError, installationToken } from "../github/install-token.ts";
import { isRateLimited } from "../github/unsent.ts";
import type { Db } from "../db/index.ts";
import { HOLD_MAX, loadLowered, loadPermissions, loadPermissionsForRepos, permKey, REFRESH_AFTER, PERM_READ_TTL, PERM_WRITE_TTL, savePermissions } from "../data/access/index.ts";
import { loadRepos } from "../data/mirror/index.ts";
import { loadTrackedRepos } from "../data/control/index.ts";
import { GITHUB_WRITE_WORDS, levelOfGithub } from "../permissions/github-words.ts";
import { answerOf, atLeast, lastAnswer, loweredBelow, refusedByOperator, REPO_PERMISSIONS, type LoweredLevel, type RepoPermission } from "../permissions/model.ts";
import type { LevelSource } from "../permissions/source.ts";
import { outsideJob } from "../runner/job-scope.ts";
import { t } from "../i18n/index.ts";
import { ghNameOf } from "../owners.ts";

export const APP_PERMISSION_TTL = 60_000;

export type AppPermission =
  | { kind: "ok"; permission: string }
  /**
   * No app token for the repo's owner (app not registered or installed, repo unknown), or GitHub answered 404: the caller uses another
   * source. `failed`: the token could not be made just now, and why, so a later try may read it. `notFound`: GitHub answered 404.
   */
  | { kind: "unavailable"; failed?: string; notFound?: true; limited?: true }
  /** GitHub could not be asked (error, rate limit). `limited`: GitHub's rate limit refused the read. */
  | { kind: "error"; why: string; limited?: true };

/** Whether GitHub's rate limit refused what threw `e`. */
const limited = (e: unknown): { limited?: true } => ((e instanceof AppError && e.rateLimited) || isRateLimited(e) ? { limited: true } : {});

export type PermissionDeps = { mint?: (owner: string) => Promise<string>; apiBase?: string; now?: () => number };

/**
 * Reads a login's level on one repo through its newest live dashboard session and saves it (src/dash/server/sessions.ts readThroughSession);
 * set by the dashboard server, which holds the session keys. It does not throw.
 */
export type SessionRead = (db: Db, login: string, repo: string) => Promise<void>;
let sessionRead: SessionRead | null = null;
/** Sets the session read of this process (null: none); only the one that is set is cleared by `clear`. */
export function setSessionRead(read: SessionRead | null, clear?: SessionRead): void {
  if (read !== null || clear === sessionRead) sessionRead = read;
}

const cache = new Map<string, { at: number; value: AppPermission }>();
const inflight = new Map<string, Promise<AppPermission>>();
/** The last refreshLeaseLevels of each login, by lower-cased login. */
const leaseReads = new Map<string, { at: number; read: Promise<void> }>();

/** Test hook: forget every cached answer. */
export function clearPermissionCache(): void { cache.clear(); inflight.clear(); leaseReads.clear(); }

/** `login`'s permission on `repo` from the GitHub App: cached 60 s, concurrent lookups share one request. Written to repo_permissions. */
export function appPermission(db: Db, login: string, repo: string, deps: PermissionDeps = {}): Promise<AppPermission> {
  const now = deps.now ?? Date.now;
  const key = `${login.toLowerCase()}\0${repo}`;
  const hit = cache.get(key);
  if (hit && now() - hit.at < APP_PERMISSION_TTL) return Promise.resolve(hit.value);
  let p = inflight.get(key);
  if (!p) {
    p = outsideJob(() => lookup(db, login, repo, deps)).then((value) => {
      // A failure is not kept: the next claim asks again.
      if (value.kind !== "error" && !(value.kind === "unavailable" && value.failed)) cache.set(key, { at: now(), value });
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
  } catch (e) {
    if (e instanceof AppNotRegisteredError || e instanceof AppNotInstalledError) return { kind: "unavailable" };
    return { kind: "unavailable", failed: (e as Error).message, ...limited(e) };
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
    if (e instanceof AppError && e.status === 404) return { kind: "unavailable", notFound: true };
    return { kind: "error", why: `GitHub permission check failed: ${(e as Error).message}`, ...limited(e) };
  }
}

/**
 * A login's write access to a repo: decided, unknown because GitHub failed, or unread because nothing could read it (the app cannot
 * ask for the repo and no check is recent enough). Unknown and unread carry the reason. `stranger`: GitHub answered that it
 * knows no permission of the login, and no earlier check, however old, found write access; `limited`: GitHub's rate limit held the read back.
 */
export type WriteCheck = { kind: "yes" } | { kind: "no" } | { kind: "unknown"; why: string; limited?: true } | { kind: "unread"; why: string; stranger?: true; limited?: true };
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
    if (app.kind === "ok") return { kind: "level", level: levelOfGithub(app.permission) };
    const limit = app.limited && { limited: true as const };
    if (app.kind === "error") return { kind: "unknown", why: app.why, ...limit };
    return { kind: "unread", why: `${unreadWhy(login, repo)}${app.failed ? ` (${app.failed})` : ""}`, ...(app.notFound && { notFound: true as const }), ...limit };
  },
});

/**
 * Whether a login holds a repo permission now, for a surface with no dashboard session to read its level with: an operator's lowering,
 * a viewer's role and an operator's removal from the access list decide first (read again after the source answered), then a cached level younger than PERM_WRITE_TTL, else the source is asked, which refreshes the cache. When nothing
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
  const after = await known();
  // Lowered, demoted or removed while the source was asked.
  if (refusedByOperator(after, p)) return { kind: "no" };
  if (now.kind === "level") return { kind: atLeast(now.level, REPO_PERMISSIONS[p]) ? "yes" : "no" };
  if (now.kind === "unknown") return now;
  const read = within(after, PERM_READ_TTL);
  if (read) return read;
  // Nothing can tell: a dashboard sign-in reads it again.
  const { notFound, ...unread } = now;
  return { ...unread, ...(notFound && lastAnswer(after, p) !== "yes" && { stranger: true as const }) };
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
 * else older than half of HOLD_MAX, or never read. It keeps the rights of someone with a credential and no dashboard session; for a repo
 * the App cannot read, it asks the login's live dashboard session, when it has one (setSessionRead).
 */
export async function refreshLevels(db: Db, login: string, permission: PermissionFn = (d, l, r) => appPermission(d, l, r)): Promise<void> {
  const repos = [...(await loadTrackedRepos(db)).keys()];
  const known = await loadPermissionsForRepos(db, login, repos);
  const now = Date.now();
  const due = repos.filter((repo) => {
    const s = known.get(repo)?.source;
    return !s || now - Date.parse(s.checkedAt) >= (s.level === "write" ? REFRESH_AFTER : HOLD_MAX / 2);
  });
  // Where the App cannot read a repo (not registered or installed for its owner, or GitHub answers 404), the login's live dashboard
  // session can: it reads the level and saves it, so a credential of someone who writes there does not lapse with the last visit.
  await Promise.all(due.map(async (repo) => {
    if ((await permission(db, login, repo)).kind === "unavailable") await sessionRead?.(db, login, repo);
  }));
}

/**
 * refreshLevels for a lease under way or a credential, whose heartbeats, tool calls and requests all ask while GitHub cannot
 * confirm the user: one read per login every APP_PERMISSION_TTL, shared by everything that asks meanwhile. A failed read is logged: the stored levels decide.
 */
export function refreshLeaseLevels(db: Db, login: string): Promise<void> {
  const key = login.toLowerCase();
  const last = leaseReads.get(key);
  if (last && Date.now() - last.at < APP_PERMISSION_TTL) return last.read;
  const read = outsideJob(() => refreshLevels(db, login)).catch((e: unknown) => console.error(`levels of ${login}: ${(e as Error).message}`));
  leaseReads.set(key, { at: Date.now(), read });
  return read;
}

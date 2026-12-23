import type { Role, User } from "../types.ts";
import { randomToken, sha256hex, type TokenBox } from "./crypto.ts";
import { refreshShared, usableAccess } from "./token-refresh.ts";
import type { Provider, Tokens } from "./provider.ts";
import { isRepoKey } from "../../owners.ts";
import * as access from "../../data/access/index.ts";
import { PERM_READ_TTL, PERM_WRITE_TTL, OPERATOR_SESSION_MAX, SESSION_MAX, SESSION_TTL, sessionEndsAt } from "../../data/access/index.ts";
import type { Sealed } from "../../data/access/index.ts";
import type { Db } from "../../db/index.ts";
import { githubLevels, refreshLeaseLevels, writeAccess } from "../../remote/permission.ts";
import { levelOfGithub } from "../../permissions/github-words.ts";
import { answerOf, atLeast, loweredBelow, REPO_PERMISSIONS, type Answer, type Level, type RepoLevel, type RepoPermission } from "../../permissions/model.ts";

// A session also ends SESSION_MAX after sign-in however active it is; operators' sessions are shorter.
export { PERM_READ_TTL, PERM_WRITE_TTL, OPERATOR_SESSION_MAX, SESSION_MAX, SESSION_TTL, sessionEndsAt };

export type Session = {
  rowid: number;
  idHash: string;
  login: string;
  role: Role;
  csrf: string;
  tokenEnc: string | null;
  /** GitHub write access added the row (access.source `github`): when GitHub last confirmed that write access. Decides no right. */
  added?: { checkedAt: string | null };
};

// sessions.token_enc holds the sealed JSON of the whole Tokens set, so the
// refresh token and expiry times are encrypted the same way as the access token.
export const sealTokens = (box: TokenBox, t: Tokens, idHash: string): string => box.seal(JSON.stringify(t), idHash);

export function openTokens(box: TokenBox, sealed: string | null, idHash: string): Tokens | null {
  const plain = sealed ? box.open(sealed, idHash) : null;
  if (!plain) return null;
  try {
    return JSON.parse(plain) as Tokens;
  } catch {
    return null;
  }
}

export async function createSession(db: Db, box: TokenBox, login: string, tokens: Tokens, userAgent: string | undefined): Promise<string> {
  const id = randomToken(32);
  const idHash = sha256hex(id);
  const now = new Date();
  await access.addSession(db, {
    idHash, login, csrf: randomToken(32), sealedTokens: sealTokens(box, tokens, idHash) as Sealed, now: now.toISOString(),
    expiresAt: new Date(now.getTime() + SESSION_TTL).toISOString(), userAgent: (userAgent ?? "").slice(0, 300) || null,
  });
  return id;
}

// A session counts only while its login is still on the access list; the
// role comes from the list, not the session, so it is always current.
export async function loadSession(db: Db, id: string | undefined): Promise<Session | null> {
  if (!id || id.length > 100) return null;
  const idHash = sha256hex(id);
  const row = await access.loadSession(db, idHash);
  if (!row?.role) return null;
  return {
    rowid: row.rowid, idHash, login: row.login, role: row.role, csrf: row.csrf, tokenEnc: row.token_enc,
    ...(row.source === "github" ? { added: { checkedAt: row.source_checked_at } } : {}),
  };
}

/** A login's known levels, by repo: GitHub's last answers and what an operator lowered. */
export type CachedPermissions = ReadonlyMap<string, RepoLevel>;

/** The cached permissions of the session's login; empty without one. Read alongside loadSession, whose answer says whether they count. */
export async function loadSessionPermissions(db: Db, id: string | undefined): Promise<CachedPermissions> {
  return !id || id.length > 100 ? new Map() : await access.loadPermissionsOfSession(db, sha256hex(id));
}

/** The most sessions KnownSessions keeps. */
const KNOWN_SESSIONS_MAX = 5000;

/**
 * Sessions this process has read lately, with their role then. A hint only: it decides what a request reads ahead alongside its
 * session row, which still decides what it may do. A cookie that names no session is never in it.
 */
export class KnownSessions {
  #roles = new Map<string, Role>();

  roleOf(id: string | undefined): Role | undefined {
    return id ? this.#roles.get(sha256hex(id)) : undefined;
  }

  /** Records what reading the session of cookie `id` answered. */
  note(id: string | undefined, session: Session | null): void {
    if (!id) return;
    const key = session?.idHash ?? sha256hex(id);
    this.#roles.delete(key);
    if (!session) return;
    this.#roles.set(key, session.role);
    if (this.#roles.size > KNOWN_SESSIONS_MAX) this.#roles.delete(this.#roles.keys().next().value!);
  }
}

export async function deleteSession(db: Db, id: string): Promise<void> {
  await access.endSession(db, sha256hex(id));
}

export async function pruneExpired(db: Db): Promise<void> {
  await access.pruneExpired(db, Date.now());
}

// One refresh per session at a time in this process; refreshShared serialises refreshes of the login across processes.
const refreshing = new Map<string, Promise<string | null | undefined>>();

// Returns a usable access token: null when the session can no longer get one
// (and has been ended), undefined after a transient failure. `mirror`: the
// session holds a GitHub App token, shared with the login's user_tokens row.
export async function accessToken(db: Db, box: TokenBox, provider: Provider, idHash: string, mirror: boolean, rejected?: string): Promise<string | null | undefined> {
  const row = await access.loadSessionSealed(db, idHash);
  if (!row) return null;
  const t = openTokens(box, row.sealed, idHash);
  if (!t) return null;
  if (usableAccess(t, rejected)) return t.access;
  let p = refreshing.get(idHash);
  if (!p) {
    p = refreshShared(db, box, provider, row.login, { kind: "session", idHash }, { rejected, heal: mirror })
      .then((r) => (r.ok ? r.tokens.access : r.transient ? undefined : null))
      .finally(() => refreshing.delete(idHash));
    refreshing.set(idHash, p);
  }
  return p;
}

/**
 * The User an agent token stands for (src/dash/mcp/). A token carries no GitHub token of its own, so permission checks
 * use the login's newest live dashboard session, as that session's own requests would. Without one, only a cached
 * permission young enough for the request counts, and anything else reads as no permission: the repo is hidden
 * unless public, and a pick is shown as `none`. A read without a session reads a level older than PERM_READ_TTL again through the
 * GitHub App, so a person with only a credential keeps what GitHub grants them.
 */
export async function userForLogin(db: Db, box: TokenBox, provider: Provider, login: string, role: Role, forWrite: boolean): Promise<User> {
  // A read's checks take every cached permission; a write's are few and read when they come.
  const [live, cachedAll] = await Promise.all([access.loadLiveSessionsOf(db, login), forWrite ? undefined : access.loadPermissionsOf(db, login)]);
  const s = live.find((x) => Date.now() < sessionEndsAt(x.created_at, role));
  if (s) return makeUser(db, box, provider, { rowid: s.rowid, idHash: s.id_hash, login: s.login, role, csrf: s.csrf, tokenEnc: s.token_enc }, forWrite, false, cachedAll);
  const permissions = permissionsOnce(db, login, cachedAll);
  const within = (l: RepoLevel | undefined, p: RepoPermission): Answer => answerOf(l, p, { yesMs: PERM_READ_TTL, noMs: PERM_READ_TTL, now: Date.now() });
  const cached = async (repo: string, p: RepoPermission): Promise<Answer> => {
    const known = (await permissions()).get(repo);
    const had = within(known, p);
    if (had !== "unknown" || role === "viewer") return had;
    const live = (await githubLevels().live(db, [{ login, repo }])).get(access.permKey(login, repo))!;
    return live.kind === "level" ? within({ source: { level: live.level, checkedAt: new Date().toISOString() }, lowered: known?.lowered ?? null }, p) : had;
  };
  // With no session, a write's permission comes from the GitHub App when the cached one is over a minute old.
  if (forWrite) {
    const write = writeAccess(db, login);
    return {
      login, role,
      canWrite: write.canWrite,
      canRead: async (repo) => await cached(repo, "see") === "yes",
      permissionError: write.writeError,
    };
  }
  return {
    login, role,
    canWrite: async (repo) => await cached(repo, "act") === "yes",
    canRead: async (repo) => await cached(repo, "see") === "yes",
    permissionError: async (repo) => await cached(repo, "act") === "unknown" ? `${login} has no live dashboard session to read the permission on ${repo} from GitHub` : null,
  };
}

/**
 * Reads the login's level on `repo` through its newest live dashboard session, which saves it (the permission rows its credentials count
 * on, src/remote/permission.ts refreshLevels); nothing without a live session. A failed read saves nothing and is logged, never thrown.
 */
export async function readThroughSession(db: Db, box: TokenBox, provider: Provider, login: string, repo: string): Promise<void> {
  try {
    const role = (await access.loadAccess(db, [login])).get(login.toLowerCase())?.role;
    if (!role || role === "viewer") return;
    const s = (await access.loadLiveSessionsOf(db, login)).find((x) => Date.now() < sessionEndsAt(x.created_at, role));
    if (s) await makeUser(db, box, provider, { rowid: s.rowid, idHash: s.id_hash, login: s.login, role, csrf: s.csrf, tokenEnc: s.token_enc }, true, false).canWrite(repo);
  } catch (e) {
    console.error(`permission read through the session of ${login} on ${repo}: ${(e as Error).message}`);
  }
}

/**
 * Reads again the levels of every maintainer who has a live dashboard session (src/remote/permission.ts refreshLeaseLevels): those the
 * GitHub App cannot read are read through the session, which the periodic process, holding no session key, cannot do. Its sweep
 * (src/access.ts sweepUnconfirmed) then finds them fresh. One failing login is logged and the others go on.
 */
export async function refreshSessionLevels(db: Db, now: number = Date.now()): Promise<void> {
  const logins = new Map<string, string>();
  for (const s of await access.listSessions(db, now)) if (s.role === "maintainer") logins.set(s.login.toLowerCase(), s.login);
  for (const login of logins.values()) await refreshLeaseLevels(db, login);
}

/** Reads a login's cached permissions at the first call, unless given; a failed read is tried again. */
function permissionsOnce(db: Db, login: string, given?: CachedPermissions): () => Promise<CachedPermissions> {
  let read: Promise<CachedPermissions> | undefined = given && Promise.resolve(given);
  return () => {
    if (!read) {
      read = access.loadPermissionsOf(db, login);
      void read.catch(() => { read = undefined; });
    }
    return read;
  };
}

/** Whether `login` had write permission on `repo` at its last successful check, made less than `maxAgeMs` ago, and no operator lowered it. */
export async function cachedWrite(db: Db, login: string, repo: string, maxAgeMs: number): Promise<boolean> {
  const row = (await access.loadPermissions(db, [{ login, repo }])).get(access.permKey(login, repo));
  return answerOf(row, "act", { yesMs: maxAgeMs, noMs: maxAgeMs, now: Date.now() }) === "yes";
}

type PermRow = Parameters<typeof access.savePermissions>[1][number];

/** A GitHub permission read: the permission, or why it could not be told. */
type Read = { permission: string } | { why: string };

// Permission reads in flight in this process, by session and repo: concurrent requests of one session share one GitHub read and save.
const checking = new Map<string, Promise<Read>>();

// `forWrite` is true on POST requests: a handler that calls canWrite there is
// about to write, so the cached permission must be at most a minute old.
// `cached` holds the login's cached permissions when the caller has read them already; else they are read at the first check, all at once.
// A request's checks that read GitHub save their answers together: the last read to finish writes every row in one savePermissions
// call, so parallel checks make one upsert instead of one each. A failed save is logged and the check still answers GitHub's
// permission. A check of a repo that a concurrent request of the same session is reading from GitHub waits for that read instead.
export function makeUser(db: Db, box: TokenBox, provider: Provider, s: Session, forWrite: boolean, mirrorUserTokens = false, cached?: CachedPermissions): User {
  const memo = new Map<string, Promise<Level | null>>();
  const permissions = permissionsOnce(db, s.login, cached);
  const failed = new Map<string, string>();
  const fail = (repo: string, why: string): null => {
    failed.set(repo, why);
    return null;
  };
  const logged = (repo: string, why: string): string => {
    console.error(`permission check ${s.login} ${repo}: ${why}`);
    return why;
  };
  // This request's save batch: its GitHub reads still running, and the rows of those that finished. The flush ends with the last read.
  let reading = 0;
  let batch: { rows: PermRow[]; saved: Promise<void>; flush: () => void } | undefined;
  const flushIfDone = (): void => {
    if (reading > 0 || !batch) return;
    const b = batch;
    batch = undefined;
    b.flush();
  };
  const save = (repo: string, permission: string): Promise<void> => {
    if (!batch) {
      const rows: PermRow[] = [];
      let flush!: () => void;
      const saved = new Promise<void>((resolve) => {
        flush = () => {
          void access.savePermissions(db, rows).catch((e: unknown) => {
            console.error(`permission save ${s.login}: ${rows.length} rows: ${(e as Error)?.message ?? String(e)}`);
          }).finally(resolve);
        };
      });
      batch = { rows, saved, flush };
    }
    batch.rows.push({ login: s.login, repo, permission, checkedAt: new Date().toISOString() });
    return batch.saved;
  };
  // Asks GitHub for the permission, then waits for this request's batch to save it; logs a failure once, with its reason.
  const read = async (repo: string): Promise<Read> => {
    const failure = (why: string): Read => ({ why: logged(repo, why) });
    reading++;
    let permission: string;
    let ok = false;
    try {
      const noToken = (t: string | null | undefined): Read => failure(t === null ? `${s.login}'s dashboard session has ended; sign in again` : `${s.login}'s GitHub token could not be refreshed (GitHub did not answer)`);
      let token = await accessToken(db, box, provider, s.idHash, mirrorUserTokens);
      if (!token) return noToken(token);
      permission = await provider.permission(token, repo);
      if (permission === "unauthorized") {
        token = await accessToken(db, box, provider, s.idHash, mirrorUserTokens, token);
        if (!token) return noToken(token);
        permission = await provider.permission(token, repo);
        if (permission === "unauthorized") return failure(`GitHub refused ${s.login}'s token`);
      }
      ok = true;
    } catch (e) {
      return failure(`GitHub permission check failed: ${(e as Error).message}`);
    } finally {
      reading--;
      // A failed read saves nothing, but may be the last read the batch waits for.
      if (!ok) flushIfDone();
    }
    const saved = save(repo, permission);
    flushIfDone();
    await saved;
    return { permission };
  };
  // The user's level on the repo from GitHub (cached), or null when it can't be told (the reason goes in `failed`).
  const check = async (repo: string): Promise<Level | null> => {
    if (!isRepoKey(repo)) return fail(repo, logged(repo, `${repo} is not a repo name`));
    const maxAge = forWrite ? PERM_WRITE_TTL : PERM_READ_TTL;
    const known = (await permissions()).get(repo)?.source;
    if (known && Date.now() - Date.parse(known.checkedAt) < maxAge) return known.level;
    const key = `${s.idHash}\n${repo}`;
    let shared = checking.get(key);
    if (!shared) {
      const p = read(repo);
      checking.set(key, (shared = p));
      const done = (): void => { if (checking.get(key) === p) checking.delete(key); };
      void p.then(done, done);
    }
    const r = await shared;
    if ("why" in r) return fail(repo, r.why);
    failed.delete(repo);
    return levelOfGithub(r.permission);
  };
  // What an operator lowered decides before GitHub is asked.
  const holds = async (repo: string, p: RepoPermission): Promise<boolean> => {
    if (loweredBelow((await permissions()).get(repo)?.lowered, p)) return false;
    let l = memo.get(repo);
    if (!l) memo.set(repo, (l = check(repo)));
    const level = await l;
    return level !== null && atLeast(level, REPO_PERMISSIONS[p]);
  };
  return {
    login: s.login,
    role: s.role,
    canWrite: (repo) => holds(repo, "act"),
    canRead: (repo) => holds(repo, "see"),
    permissionError: async (repo) => failed.get(repo) ?? null,
  };
}

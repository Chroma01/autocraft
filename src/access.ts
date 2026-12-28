// The dashboard's access list. The Access API and the CLI both write through
// these functions, so every change ends the login's sessions and is audited.
import type { Role } from "./dash/types.ts";
import * as access from "./data/access/index.ts";
import { AccessRefused } from "./data/access/index.ts";
import type { AccessRow } from "./data/access/index.ts";
import type { Db } from "./db/index.ts";
import { openDb } from "./db/open.ts";
import { closeLoginWorkspaces, OWNER_PREFIX } from "./build/agent-workspaces.ts";
import { loadLiveOwnerRepos } from "./data/build/index.ts";
import { answerOf, capped, type Level, type LoweredLevel, type RepoLevel } from "./permissions/model.ts";
import { keyOrWritten, shownRepo } from "./owners.ts";
import { githubLevels, refreshLevels, type PermissionFn } from "./remote/permission.ts";
import { loadTrackedRepos } from "./data/control/index.ts";
import { dropSnapshotCache, returnLeasesOn } from "./data/runners/index.ts";
import { audit } from "./dash/audit.ts";
import { workspacesPermission } from "./dash/mcp/tokens.ts";

export type { AccessRow };

export const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

export const ROLES: readonly Role[] = ["operator", "maintainer", "viewer"];
export const isRole = (v: unknown): v is Role => (ROLES as readonly unknown[]).includes(v);

export class AccessError extends Error {}

/** The module refuses with a reason; the dashboard and the CLI show its message as an AccessError. */
async function refusing<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (e instanceof AccessRefused) throw new AccessError(e.message);
    throw e;
  }
}

export const listAccess = access.listAccess;

// The access entry's GitHub id is stored when the entry is added (or, for an
// entry added without one, at the first sign-in). Sign-ins must present the
// same id: a login that was renamed or released and taken by someone else is
// not the person who was added.
export const checkGithubId = access.bindGithubId;

export async function getAccess(db: Db, login: string): Promise<AccessRow | undefined> {
  return (await access.loadAccess(db, [login])).get(login.toLowerCase());
}

export async function addLogin(db: Db, by: string, login: string, role: Role, note: string | null, githubId: number | null = null): Promise<void> {
  if (!LOGIN.test(login)) throw new AccessError(`not a GitHub login: ${JSON.stringify(login)}`);
  if (!isRole(role)) throw new AccessError(`role must be ${ROLES.join(", ")}`);
  await refusing(() => access.addLogin(db, by, { login, role, note, githubId }));
}

export type AccessWriteOptions = { keepOperator?: boolean };

/** Ends the login's workspaces (on `repo`, when given) once it may no longer use them, so nothing it started keeps running; audited when there were any. */
async function closeWorkspaces(db: Db, by: string, login: string, repo?: string): Promise<void> {
  const closed = await closeLoginWorkspaces(db, login, repo);
  if (closed.length) await audit(db, by, "access-workspaces-closed", login, { workspaces: closed, ...(repo !== undefined && { repo }) });
}

/** An operator's removal: it also blocks the login, so GitHub write access does not add it again until an operator adds it. */
export async function removeLogin(db: Db, by: string, login: string, opts: AccessWriteOptions = {}): Promise<void> {
  const removed = await refusing(() => access.removeLogin(db, by, login, { ...opts, block: true }));
  await closeWorkspaces(db, by, removed.login);
}

/** Removes a login GitHub write access added, once GitHub grants it write access to no tracked repo; false when the row is gone or an operator's. */
export async function removeLapsed(db: Db, login: string): Promise<boolean> {
  const removed = await access.removeLogin(db, access.GITHUB_WRITE, login, { lapsed: "no-write" });
  if (removed) await closeWorkspaces(db, access.GITHUB_WRITE, removed.login);
  return !!removed;
}

/**
 * The periodic sweep. Ends the sessions (audited) of every `github` row GitHub has not confirmed for HOLD_MAX; the row stays, and a
 * sign-in that GitHub confirms goes on with it, one that GitHub answers with no write on any tracked repo removes it
 * (src/dash/server/write-access.ts). Closes each person's agent workspaces on the repos where they no longer hold `workspace`: their
 * levels are read again first, and one GitHub has not confirmed for HOLD_MAX counts for nothing. It also returns the calls that Task
 * Runners hold for a login on a repo an operator lowered them on (lowerLevel), which a lowering cut short leaves. The number of
 * logins it ended something of.
 */
export async function sweepUnconfirmed(db: Db, nowMs: number = Date.now(), permission?: PermissionFn): Promise<number> {
  const before = new Date(nowMs - access.HOLD_MAX).toISOString();
  const ended = new Set<string>();
  // One login's failure leaves the others to this pass; it is tried again on the next.
  const each = async (login: string, f: () => Promise<boolean>): Promise<void> => {
    try {
      if (await f()) ended.add(login.toLowerCase());
    } catch (e) {
      console.error(`access sweep: ${login}: ${(e as Error).message}`);
    }
  };
  for (const r of await access.unconfirmedLogins(db, before)) {
    if (r.sessions) await each(r.login, async () => await access.endUnconfirmedSessions(db, r.login, before) > 0);
  }
  const owned = await loadLiveOwnerRepos(db, OWNER_PREFIX);
  const rows = await access.loadAccess(db, [...owned.keys()].map((o) => o.slice(OWNER_PREFIX.length)));
  for (const [owner, repos] of owned) {
    const login = owner.slice(OWNER_PREFIX.length);
    const role = rows.get(login.toLowerCase())?.role;
    if (role === "operator") continue;
    await each(login, async () => {
      if (role === "maintainer") await refreshLevels(db, login, permission);
      const levels = await access.loadPermissionsForRepos(db, login, repos);
      const lost = repos.filter((repo) => role !== "maintainer" || answerOf(levels.get(repo), "workspace", { yesMs: access.HOLD_MAX, noMs: access.HOLD_MAX, now: nowMs }) !== "yes");
      for (const repo of lost) await closeWorkspaces(db, access.GITHUB_WRITE, login, repo);
      return lost.length > 0;
    });
  }
  for (const l of await access.listRepoLimits(db)) {
    await each(l.login, async () => (await returnLeasesOn(db, l.login, l.repo, `returned to the queue: an operator lowered ${l.login} on ${l.repo}`)).length > 0);
  }
  return ended.size;
}

/** Adds a login by GitHub write access (access.addLoginByWrite) and closes the workspaces of the account's earlier logins it removed. */
export async function addLoginByWrite(db: Db, row: { login: string; githubId: number; repos: readonly string[] }): Promise<"added" | "blocked" | "exists" | "renamed"> {
  const r = await access.addLoginByWrite(db, row);
  for (const login of r.moved) await closeWorkspaces(db, access.GITHUB_WRITE, login);
  return r.result;
}

export async function setRole(db: Db, by: string, login: string, role: Role, opts: AccessWriteOptions = {}): Promise<boolean> {
  if (!isRole(role)) throw new AccessError(`role must be ${ROLES.join(", ")}`);
  const r = await refusing(() => access.setRole(db, by, login, role, opts));
  if (r.changed && role === "viewer") await closeWorkspaces(db, by, r.login);
  return r.changed;
}

/**
 * Grants or turns off the login's workspaces permission (the MCP Connector's workspace tools), which operators and maintainers
 * have by default until it is turned off; false when it already was so. Turning it off closes the login's workspaces: their
 * queued calls are refused and their running builds and commands stop.
 */
export async function setWorkspaces(db: Db, by: string, login: string, on: boolean): Promise<boolean> {
  const r = await refusing(() => access.setWorkspaces(db, by, login, on));
  if (!on) await closeWorkspaces(db, by, r.login);
  return r.changed;
}

/**
 * Lowers a person on one tracked repo to `read` or `none`, whatever GitHub grants them: from then on every check of their level there
 * answers the lower of the two (src/permissions/model.ts), approvals they gave stop counting, their agent workspaces on the repo close
 * and the calls their Task Runners hold for it go back to the queue (a lease written from an earlier check is refused when it is
 * written or, when it read the limit before this committed, returned by the cleanup that waits for it; sweepUnconfirmed returns what a
 * cut-short lowering left). False when they were lowered so already. An operator cannot be
 * lowered. Only operators call this and restoreLevel: the dashboard route, the MCP tools and the CLI check the role.
 */
export async function lowerLevel(db: Db, by: string, login: string, repo: string, level: unknown, o: { via?: string } = {}): Promise<boolean> {
  if (!LOGIN.test(login)) throw new AccessError(`not a GitHub login: ${JSON.stringify(login)}`);
  if (level !== "read" && level !== "none") throw new AccessError("a person can be lowered to read or none");
  if (!(await loadTrackedRepos(db, [repo])).has(repo)) throw new AccessError(`${repo} is not a tracked repo`);
  const r = await access.setRepoLimit(db, by, { login, repo, level }, o);
  if (r === "operator") throw new AccessError(`${login} is an operator, who cannot be lowered on a repo`);
  dropSnapshotCache(db);
  // A workspace's owner keeps the case of the stored login, which the typed one may not.
  await closeWorkspaces(db, by, (await getAccess(db, login))?.login ?? login, repo);
  await returnLeasesOn(db, login, repo, `returned to the queue: an operator lowered ${login} on ${repo}`);
  return r === "set";
}

/** Lifts what lowerLevel set, so the person's level on the repo is GitHub's again; false when they were not lowered there. */
export async function restoreLevel(db: Db, by: string, login: string, repo: string, o: { via?: string } = {}): Promise<boolean> {
  const lifted = await access.clearRepoLimit(db, by, login, repo, o);
  if (lifted) dropSnapshotCache(db);
  return lifted;
}

/**
 * One person on one repo: the level that counts (null: not read from GitHub yet), GitHub's as AutoCraft last read it, and what an
 * operator lowered them to.
 */
export type RepoAccess = { repo: string; level: Level | null; source: Level | null; lowered: LoweredLevel | null };
export type PersonLevels = { login: string; role: Role | null; repos: RepoAccess[] };

/** The level that counts (src/permissions/model.ts): an operator writes everywhere, the access list caps a viewer and a removed person, and a lowering caps the rest. */
function accessOf(repo: string, role: Role | null, known: RepoLevel | undefined): RepoAccess {
  const source = known?.source?.level ?? null;
  if (role === "operator") return { repo, level: "write", source, lowered: null };
  const lowered = known?.lowered ?? null;
  const own = source && capped(source, known?.cap);
  // A lowering or the access list's removal to none counts whether or not GitHub's level was ever read.
  return { repo, level: lowered === "none" || known?.cap === "none" ? "none" : own && capped(own, lowered), source, lowered };
}

/** Every person's level on every tracked repo, from one read of what is already known. */
export async function peopleLevels(db: Db, people: readonly { login: string; role: Role | null }[]): Promise<PersonLevels[]> {
  const repos = [...(await loadTrackedRepos(db)).keys()].sort();
  const known = await githubLevels().cached(db, people.flatMap((p) => repos.map((repo) => ({ login: p.login, repo }))));
  return people.map(({ login, role }) => ({ login, role, repos: repos.map((repo) => accessOf(repo, role, known.get(access.permKey(login, repo)))) }));
}

/** One person's levels, after reading again from GitHub those that are due (an operator's decide nothing, so they are left). */
export async function personLevels(db: Db, login: string, permission?: PermissionFn): Promise<PersonLevels> {
  if (!LOGIN.test(login)) throw new AccessError(`not a GitHub login: ${JSON.stringify(login)}`);
  const row = await getAccess(db, login);
  const role = (row?.role ?? null) as Role | null;
  if (role !== "operator") await refreshLevels(db, row?.login ?? login, permission);
  return (await peopleLevels(db, [{ login: row?.login ?? login, role }]))[0]!;
}

/** personLevels as lines, for the CLI and MCP. */
export function levelsText(p: PersonLevels): string {
  const lines = p.repos.map((r) => `  ${shownRepo(r.repo)}: ${r.level ?? "not read"}${r.lowered ? ` (lowered to ${r.lowered}; GitHub: ${r.source ?? "not read"})` : ""}`);
  return [`${p.login}${p.role ? ` (${p.role})` : " (not on the access list)"}`, ...(lines.length ? lines : ["  no tracked repos"])].join("\n");
}

export type AgentLimits = access.AgentLimits;
/** The range of an operator's per-login limit of agents' live workspaces or build pods at once (the settings' range). */
export const AGENT_LIMIT = { min: 1, max: 1000 } as const;

/** One limit as given: a whole number in AGENT_LIMIT, or null or 0 to clear it (the instance setting applies); undefined leaves it. */
export function agentLimitOf(v: unknown, what: string): number | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === 0) return null;
  if (typeof v !== "number" || !Number.isInteger(v) || v < AGENT_LIMIT.min || v > AGENT_LIMIT.max) throw new AccessError(`${what} must be a whole number from ${AGENT_LIMIT.min} to ${AGENT_LIMIT.max}, or null or 0 for the instance setting`);
  return v;
}

/**
 * Sets an operator's per-login limits of the login's agents (`workspaces`: live agent workspaces, `builds`: agent build pods at
 * once), each a whole number from 1 to 1000, or null or 0 to clear it so the instance setting applies; a field left out stays.
 * Audited as `access-agent-limits`. Only operators call this: the dashboard route and the MCP tools check the role.
 */
export async function setAgentLimits(db: Db, by: string, login: string, limits: { workspaces?: unknown; builds?: unknown }, o?: { via?: string }): Promise<{ changed: boolean; login: string; limits: AgentLimits }> {
  const workspaces = agentLimitOf(limits.workspaces, "workspaces");
  const builds = agentLimitOf(limits.builds, "builds");
  if (workspaces === undefined && builds === undefined) throw new AccessError("give workspaces or builds");
  return await refusing(() => access.setAgentLimits(db, by, login, { ...(workspaces !== undefined && { workspaces }), ...(builds !== undefined && { builds }) }, o));
}

export const operatorCount = access.countOperators;

const USAGE = "usage: autocraft-server access list | add <login> [--operator|--maintainer] [--note TEXT] | remove <login> | role <login> operator|maintainer|viewer | workspaces <login> on|off | limits <login> [--workspaces N|default] [--builds N|default] | levels <login> | lower <login> <repo> read|none | restore <login> <repo>";

/** A CLI limit: a whole number, or `default` for the instance setting. */
function cliLimit(v: string | undefined, flag: string): number | null {
  if (v === "default") return null;
  if (v === undefined || !/^\d{1,4}$/.test(v) || Number(v) === 0) throw new AccessError(`${flag} needs a whole number from ${AGENT_LIMIT.min} to ${AGENT_LIMIT.max}, or default\n${USAGE}`);
  return Number(v);
}

const limitText = (v: number | null): string => (v === null ? "default" : String(v));

async function run(args: string[]): Promise<void> {
  const [sub, login, ...rest] = args;
  const db = await openDb();
  try {
    switch (sub) {
      case "list": {
        const rows = await listAccess(db);
        const blocks = await access.listAccessBlocks(db);
        if (!rows.length) console.log("access list is empty");
        for (const r of rows) {
          const via = r.source === "github" ? "  via GitHub write" : "";
          const ws = workspacesPermission({ role: r.role as Role, workspaces: r.workspaces, workspaces_off: r.workspaces_off });
          const wsText = ws === "granted" ? "  workspaces" : ws === "default" ? "  workspaces by default" : ws === "off" ? "  workspaces off" : "";
          const limits = `${r.agent_workspaces_max !== null ? `  workspaces max ${Number(r.agent_workspaces_max)}` : ""}${r.agent_build_slots_max !== null ? `  builds max ${Number(r.agent_build_slots_max)}` : ""}`;
          console.log(`${r.login.padEnd(40)} ${r.role.padEnd(10)} added ${r.added_at?.slice(0, 10) ?? "-"} by ${r.added_by ?? "-"}${via}${wsText}${limits}${r.note ? `  ${r.note}` : ""}`);
        }
        for (const b of blocks) console.log(`${b.login.padEnd(40)} ${"blocked".padEnd(10)} removed ${b.at.slice(0, 10)} by ${b.by}; GitHub write access does not add it again`);
        return;
      }
      case "add": {
        if (!login) break;
        let role: Role = "viewer";
        let note: string | null = null;
        for (let i = 0; i < rest.length; i++) {
          if (rest[i] === "--operator") role = "operator";
          else if (rest[i] === "--maintainer") role = "maintainer";
          else if (rest[i] === "--note" && i + 1 < rest.length) note = rest[++i]!;
          else throw new AccessError(`unknown argument ${rest[i]}\n${USAGE}`);
        }
        await addLogin(db, "cli", login, role, note);
        console.log(`added ${login} as ${role}`);
        return;
      }
      case "remove":
        if (!login) break;
        await removeLogin(db, "cli", login);
        console.log(`removed ${login}; their sessions are ended`);
        return;
      case "role": {
        const role = rest[0];
        if (!login || !isRole(role)) break;
        await setRole(db, "cli", login, role);
        console.log(`${login} is ${role}; their sessions are ended`);
        return;
      }
      case "workspaces": {
        const on = rest[0];
        if (!login || rest.length !== 1 || (on !== "on" && on !== "off")) break;
        const changed = await setWorkspaces(db, "cli", login, on === "on");
        console.log(`${login} ${changed ? "now" : "already"} ${on === "on" ? "has" : "lacks"} the workspaces permission${on === "off" ? " (turned off, also for an operator or maintainer, who have it by default); their workspaces are closed" : ""}`);
        return;
      }
      case "levels": {
        if (!login || rest.length) break;
        console.log(levelsText(await personLevels(db, login)));
        return;
      }
      case "lower": {
        const [repo, level] = rest;
        if (!login || !repo || rest.length !== 2) break;
        const changed = await lowerLevel(db, "cli", login, keyOrWritten(repo), level, { via: "cli" });
        console.log(`${login} ${changed ? "is now" : "was already"} lowered to ${level} on ${repo}. This limits AutoCraft only, not GitHub.`);
        return;
      }
      case "restore": {
        const [repo] = rest;
        if (!login || !repo || rest.length !== 1) break;
        console.log((await restoreLevel(db, "cli", login, keyOrWritten(repo), { via: "cli" })) ? `restored ${login} on ${repo}` : `${login} is not lowered on ${repo}`);
        return;
      }
      case "limits": {
        if (!login || !rest.length) break;
        const limits: { workspaces?: number | null; builds?: number | null } = {};
        for (let i = 0; i < rest.length; i++) {
          if (rest[i] === "--workspaces") limits.workspaces = cliLimit(rest[++i], "--workspaces");
          else if (rest[i] === "--builds") limits.builds = cliLimit(rest[++i], "--builds");
          else throw new AccessError(`unknown argument ${rest[i]}\n${USAGE}`);
        }
        const r = await setAgentLimits(db, "cli", login, limits, { via: "cli" });
        console.log(`${r.login} ${r.changed ? "now has" : "already had"} live agent workspaces ${limitText(r.limits.workspaces)}, agent build pods at once ${limitText(r.limits.builds)} (default: the instance setting)`);
        return;
      }
    }
    throw new AccessError(USAGE);
  } catch (e) {
    if (!(e instanceof AccessError)) throw e;
    console.error(e.message);
    process.exitCode = 1;
  } finally {
    await db.close();
  }
}

export const commands = {
  access: { summary: "dashboard access list: list | add <login> [--operator|--maintainer] [--note] | remove <login> | role <login> operator|maintainer|viewer | workspaces <login> on|off | limits <login> [--workspaces N|default] [--builds N|default] | levels <login> | lower <login> <repo> read|none | restore <login> <repo>", run },
};

// Who may run a repo: an operator, or a maintainer with GitHub write permission on it (read live, cached per session).
// Per-repo and per-item actions use this; instance-wide AutoCraft internals stay operator-only.
import type { Db } from "../db/index.ts";
import { loadTrackedRepos } from "../data/control/index.ts";
import { answerOf, holdsInstance, REPO_PERMISSIONS, type RepoPermission } from "../permissions/model.ts";
import { HOLD_MAX, loadPermissionsForRepos } from "../data/access/index.ts";
import type { User } from "./types.ts";

/**
 * Whether the user holds a repo permission (src/permissions/model.ts): an operator always; for one that needs write, a maintainer who may
 * write to the repo; for one that needs read, anyone who may read it. `see` on a public repo is not asked here (src/dash/api/visible.ts).
 */
export async function may(user: Pick<User, "role" | "canRead" | "canWrite">, p: RepoPermission, repo: string): Promise<boolean> {
  if (user.role === "operator") return true;
  if (REPO_PERMISSIONS[p] === "read") return await user.canRead(repo).catch(() => false);
  return user.role === "maintainer" && await user.canWrite(repo).catch(() => false);
}

export const mayRunRepo = (user: Pick<User, "role" | "canRead" | "canWrite">, repo: string): Promise<boolean> => may(user, "act", repo);

/**
 * Of `repos`, those the user holds `p` on. Levels are read together; where the source cannot answer now, its last answer counts for
 * HOLD_MAX.
 */
export async function reposWith(db: Db, user: Pick<User, "login" | "role" | "canRead" | "canWrite" | "permissionError">, p: RepoPermission, repos: readonly string[]): Promise<Set<string>> {
  const held = await Promise.all(repos.map((r) => may(user, p, r)));
  const out = new Set(repos.filter((_, i) => held[i]));
  if (user.role !== "maintainer") return out;
  const failed = await Promise.all(repos.map(async (r) => !out.has(r) && !!(await user.permissionError?.(r))));
  const unread = repos.filter((_, i) => failed[i]);
  if (unread.length) {
    const last = await loadPermissionsForRepos(db, user.login, unread);
    const now = Date.now();
    for (const r of unread) if (answerOf(last.get(r), p, { yesMs: HOLD_MAX, noMs: HOLD_MAX, now }) === "yes") out.add(r);
  }
  return out;
}

/** `credentials` (src/permissions/model.ts): agent tokens, CLI logins and Task Runners; `aggregates` is held by the same people. */
export async function holdsCredentials(db: Db, user: Parameters<typeof reposWith>[1]): Promise<boolean> {
  if (user.role === "operator") return true;
  if (user.role !== "maintainer") return false;
  return holdsInstance({ operator: false, writes: (await reposWith(db, user, "takeCalls", [...(await loadTrackedRepos(db)).keys()])).size > 0 }, "credentials");
}

/** Who may change the instance-wide prompts. A repo's guidance is per repo instead (mayRunRepo). */
export const mayEditBasePrompts = (user: Pick<User, "role">): boolean => holdsInstance({ operator: user.role === "operator", writes: false }, "basePrompts");

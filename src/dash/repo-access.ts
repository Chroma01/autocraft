// Who may run a repo: an operator, or a maintainer with GitHub write permission on it (read live, cached per session).
// Per-repo and per-item actions use this; instance-wide AutoCraft internals stay operator-only.
import type { Db } from "../db/index.ts";
import { loadTrackedRepos } from "../data/control/index.ts";
import { REPO_PERMISSIONS, type RepoPermission } from "../permissions/model.ts";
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
 * Who may change the instance-wide prompts: an operator, or a maintainer an operator added with write permission on at least
 * one tracked repo that is on. A repo's guidance is per repo instead (mayRunRepo).
 */
export async function mayEditBasePrompts(db: Db, user: Pick<User, "role" | "auto" | "canWrite">): Promise<boolean> {
  if (user.role === "operator") return true;
  if (user.role !== "maintainer" || user.auto) return false;
  for (const r of (await loadTrackedRepos(db)).values()) if (r.on && await user.canWrite(r.name).catch(() => false)) return true;
  return false;
}

// Who may use the operators' control panel (command-panel.ts), and for which repo. Viewing a repo's control view needs a code-linked
// Discord account with the role operator or maintainer, and `see` on the repo (maySee). Changing a repo (pull or release its break, switch AutoCraft) also needs
// live GitHub write access on that repo: the same rule as the repo settings' write (`mayRunRepo` on the dashboard, `writeAccess` here).
// A repo name from a component or modal is trusted only once it is a tracked repo.
import { mayRunCommands, codeLoginOf } from "./links.ts";
import type { DiscordKeys } from "./keys.ts";
import type { Db } from "../db/index.ts";
import { loadTrackedRepos } from "../data/control/index.ts";
import { loadRepos } from "../data/mirror/index.ts";
import { HOLD_MAX, loadAccess, permKey } from "../data/access/index.ts";
import { answerOf } from "../permissions/model.ts";
import { freshPermission, githubLevels, writeAccess } from "../remote/permission.ts";
import type { PermissionFn } from "../remote/permission.ts";
import { shownRepo } from "../owners.ts";

export type Access = { ok: true; login: string } | { ok: false; why: string };

export const NOT_LINKED = "Your Discord account is not linked to an AutoCraft login. On the dashboard, make a link code, then send `/autocraft account action:link code:<code>` here.";
export const NO_ROLE = "The control panel is for operators and maintainers. Your AutoCraft login has neither role, so this is refused.";

/**
 * Whether the login may see a tracked repo (`see`, src/permissions/model.ts): an operator every one, everyone a public one, others by
 * their level there, a lowering included. While the source cannot answer, its last answer counts for HOLD_MAX.
 */
export async function maySee(db: Db, login: string, repo: string, permission?: PermissionFn): Promise<boolean> {
  const [rows, repos] = await Promise.all([loadAccess(db, [login]), loadRepos(db, { names: [repo] })]);
  if (rows.get(login.toLowerCase())?.role === "operator" || repos.get(repo)?.visibility?.toLowerCase() === "public") return true;
  const source = githubLevels(permission);
  const now = await freshPermission(source, db, login, repo, "see");
  if (now.kind === "yes" || now.kind === "no") return now.kind === "yes";
  const last = (await source.cached(db, [{ login, repo }])).get(permKey(login, repo));
  return answerOf(last, "see", { yesMs: HOLD_MAX, noMs: HOLD_MAX, now: Date.now() }) === "yes";
}

/**
 * The sender's permission for a control action: `repo` null for the code-linked login and its role alone (a view also needs maySee), a tracked repo name for
 * an action on it (also live GitHub write access there). Refusals say why, for the ephemeral reply.
 */
export async function commandAccess(db: Db, keys: DiscordKeys, discordUserId: string | null, repo: string | null, permission?: PermissionFn): Promise<Access> {
  const login = discordUserId ? await codeLoginOf(db, keys, discordUserId) : null;
  if (!login) return { ok: false, why: NOT_LINKED };
  if (!await mayRunCommands(db, keys, discordUserId!, login)) return { ok: false, why: NO_ROLE };
  if (repo === null) return { ok: true, login };
  if (!(await loadTrackedRepos(db, [repo])).has(repo)) return { ok: false, why: `${shownRepo(repo)} is not a tracked repo.` };
  const write = writeAccess(db, login, permission);
  if (await write.canWrite(repo)) return { ok: true, login };
  const unknown = await write.writeError(repo);
  if (unknown) return { ok: false, why: `AutoCraft could not confirm your write access to ${repo} on GitHub just now (${unknown}). Try again later.` };
  return { ok: false, why: `You have no write access to ${repo} on GitHub, so you cannot change it from here.` };
}

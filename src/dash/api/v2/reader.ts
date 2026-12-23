// What one v2 dashboard reader may see of stored text: an operator reads all of it, anyone else none that names a repo hidden from
// them. What shows how the work ran (runners, orders, raw errors) follows `internals` on the item's repo, as quiet pull requests do.
import type { HiddenRepos } from "../../../hidden-sql.ts";
import type { Db } from "../../../db/index.ts";
import type { Req } from "../../types.ts";
import { blankIfHidden, hiddenRepos, internalRepos, quietHidden } from "../visible.ts";

export type Reader = {
  /** The reader sees the internals of some repo: what names no item follows this. */
  staff: boolean;
  /** Whether the reader sees the internals of `repo`: what belongs to one item follows this. */
  inside(repo: string): boolean;
  hidden: HiddenRepos; /** Quiet pull requests as `repo#number` the reader may not see (scanRepos). */ quiet: Set<string>;
  /** Whether the reader may read the text: an operator reads all of it, anyone else none that names a repo hidden from them. */
  sees(text: string | null | undefined): boolean;
};

export async function readerOf(db: Db, req: Req): Promise<Reader> {
  const operator = req.user.role === "operator";
  const inside = operator ? new Set<string>() : await internalRepos(db, req);
  const staff = operator || inside.size > 0;
  const hidden = await hiddenRepos(db, req);
  return { staff, inside: (repo) => operator || inside.has(repo), hidden, quiet: await quietHidden(db, req), sees: (text) => operator || !text || blankIfHidden(text, hidden) !== "" };
}

// A person GitHub gives write access, as repo_permissions records it: what a token or Task Runner needs beside its access row.
import { savePermissions } from "../../src/data/access/index.ts";
import { loadTrackedRepos } from "../../src/data/control/index.ts";
import type { Db } from "../../src/db/index.ts";
import { queryDb } from "../../src/db/query-db.ts";

/** Dated far ahead, so it stays confirmed whatever clock a test runs on. */
const CONFIRMED = "2999-01-01T00:00:00.000Z";

/** Write on `repos`, or on every tracked repo, for `login`; with none tracked, `app` is tracked first. */
export async function grantWrite(db: Db, login: string, repos?: string[]): Promise<void> {
  let on = repos ?? [...(await loadTrackedRepos(db)).keys()];
  if (!on.length) {
    await queryDb(db).run(queryDb(db).k.insertInto("main.tracked_repos").values({ name: "app" }));
    on = ["app"];
  }
  await savePermissions(db, on.map((repo) => ({ login, repo, permission: "write", checkedAt: CONFIRMED })));
}

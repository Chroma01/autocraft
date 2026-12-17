// The landing's live read of a pull request's labels (src/merge/changes-requested.ts liveGateChecked): a needs-author label holds
// the landing, its removal lets it go, and a read that fails holds nothing. The same read carries the writers' reviews.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Querier } from "../src/mirror.ts";
import { liveGateChecked } from "../src/merge/changes-requested.ts";
import { NEEDS_AUTHOR_LABEL } from "../src/merge/needs-author.ts";
import { reloadRepoOwners } from "../src/repos.ts";
import { putRepos } from "./helpers/repos.ts";
import { testDatabase } from "./test-db.ts";

const REPO = "widget";

const AT = "2026-11-29T10:00:00.000Z";

/** A querier that answers the PR's live read with the labels it is given, or fails when `fail` is set. */
function querier(labels: string[], fail = false): Querier {
  return {
    query: async () => {
      if (fail) throw new Error("GitHub is down");
      return { repository: { pullRequest: { latestOpinionatedReviews: { nodes: [] }, labels: { nodes: labels.map((name) => ({ name })) } } } };
    },
  } as unknown as Querier;
}

test("a PR labelled needs-author does not land, and lands once the label is removed", async () => {
  const tdb = await testDatabase();
  const db = await tdb.open({ app: true });
  await putRepos(db, { name: REPO, visibility: "public" });
  await reloadRepoOwners(db);
  const labelled = await liveGateChecked(db, querier([NEEDS_AUTHOR_LABEL, "bug"]), REPO, 10530, () => {}, { at: AT });
  assert.ok("blocked" in labelled && labelled.blocked !== null, "held while the label is on");
  assert.ok("blocked" in labelled && labelled.blocked!.includes(NEEDS_AUTHOR_LABEL), "the reason names the label");
  const cleared = await liveGateChecked(db, querier(["bug"]), REPO, 10530, () => {}, { at: AT });
  assert.deepEqual(cleared, { blocked: null });
  await tdb.close();
});

test("a failed live read holds nothing it can count as a clear read: the landing waits for the read, and the failure is counted", async () => {
  const tdb = await testDatabase();
  const db = await tdb.open({ app: true });
  await putRepos(db, { name: REPO, visibility: "public" });
  await reloadRepoOwners(db);
  const r = await liveGateChecked(db, querier([], true), REPO, 10530, () => {}, { at: AT });
  assert.ok("failures" in r && r.failures >= 1, "a failed read is no clear read");
  await tdb.close();
});

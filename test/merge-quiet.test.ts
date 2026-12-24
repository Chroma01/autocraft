// The quiet check of a merge pass (src/merge/train/quiet.ts): its text stays while nothing a pass acts on changed, differs once any of
// it did, and is null while a car needs a pass whatever changed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { quietText } from "../src/merge/train/quiet.ts";
import type { Querier } from "../src/mirror.ts";
import { setup } from "./helpers/queue-world.ts";
import { T0 } from "./world-db.ts";

const TIP = "c".repeat(40);

/** Repo "app" with PR 1 queued in a car whose CI runs; `gh`: what GitHub answers. */
async function running() {
  const w = await setup(1);
  await w.db.prepare(`INSERT INTO merge_batches (id, repo, branch, state, base_sha, commit_sha, pr_number, burst_id, created_at, updated_at)
    VALUES (1, 'app', 'integration-app-1', 'open', ?, ?, 90, 1, ?, ?)`).run("b".repeat(40), TIP, T0, T0);
  const gh = { main: "m".repeat(40), checks: { SUCCESS: 1, IN_PROGRESS: 2 } as Record<string, number> };
  const querier = { query: async () => ({ a0: {
    main: { target: { oid: gh.main } },
    c0: { checkSuites: { totalCount: 1 }, statusCheckRollup: { contexts: { totalCount: 3, checkRunCountsByState: Object.entries(gh.checks).map(([state, count]) => ({ state, count })), statusContextCountsByState: [] } } },
  } }) } as unknown as Querier;
  return { w, gh, text: () => quietText(w.db, "app", querier) };
}

test("the text repeats while nothing changed, and differs after a check ended, the default branch moved, a PR's queue row, a switch or a setting changed", async () => {
  const { w, gh, text } = await running();
  const seen = [await text()];
  assert.ok(seen[0]);
  assert.equal(await text(), seen[0]);
  const changes: (() => unknown)[] = [
    () => { gh.checks = { SUCCESS: 2, IN_PROGRESS: 1 }; },
    () => { gh.main = "n".repeat(40); },
    () => w.db.prepare("UPDATE item_state SET merge_queued_at = '2026-01-03T00:00:00.000Z' WHERE repo = 'app'").run(),
    () => w.db.prepare("INSERT INTO settings (key, value) VALUES ('merge_runs:app', '2')").run(),
    // The switches that hold the automatic rule's approved versions, which their items do not show.
    () => w.db.prepare("INSERT INTO settings (key, value) VALUES ('pipeline_enabled', 'drain') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(),
    () => w.db.prepare("UPDATE tracked_repos SET merge_on = 1 - merge_on WHERE name = 'app'").run(),
    () => w.db.prepare("INSERT INTO tasks (repo, number, kind, pushes, state, created_at) VALUES ('app', 1, 'conflict', 1, 'running', ?)").run(T0),
  ];
  for (const change of changes) {
    await change();
    const now = await text();
    assert.ok(now && !seen.includes(now), String(change));
    seen.push(now);
  }
});

test("a car whose checks all ended, that failed a check, reported none or carries a note always gets its pass", async () => {
  const { w, gh, text } = await running();
  for (const checks of [{ SUCCESS: 3 }, { SUCCESS: 1, FAILURE: 1, IN_PROGRESS: 1 }, {}]) {
    gh.checks = checks as Record<string, number>;
    assert.equal(await text(), null, JSON.stringify(checks));
  }
  gh.checks = { IN_PROGRESS: 1 };
  assert.ok(await text());
  await w.db.prepare("UPDATE merge_batches SET summary = 'waits for a repin'").run();
  assert.equal(await text(), null);
});

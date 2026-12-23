// The round-trip budget of a CI read job (src/runner/core-steps.ts ciReadStep, src/item/ci-poll.ts readCi) over PRs of several
// repos whose CI ended: the readings are stored together, reach the reducer as one page, and their unknown mergeable states are
// counted together, so neither the PRs nor their repos add a round trip.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { installFactsDeps } from "../../src/item/facts.ts";
import { readCi } from "../../src/item/ci-poll.ts";
import { READS_BEFORE_REQUEST, REQUESTS_PER_READ } from "../../src/merge/mergeable.ts";
import type { Querier } from "../../src/mirror.ts";
import { ciReadStep } from "../../src/runner/core-steps.ts";
import { putRepos } from "../helpers/repos.ts";
import { T0, world } from "../world-db.ts";
import { asJob, expectBudget } from "./budget.ts";

/** Round trips a job may need, whatever it reads. */
const JOB_TRIPS = 20;
/** Statements each further PR adds: its step's writes (row, history line, task, effect), which go in one message. */
const PER_PR = 4;
const REPOS = ["app", "app2", "app3", "app4"];
const headOf = (n: number): string => `${n}`.padEnd(40, "a");

afterEach(() => { installFactsDeps({}); });

/** With the facts loaded in one query, as production has them: PRs 1..k spread over REPOS, each approved and waiting for the CI at its head, last read long ago while it was pending. */
async function waiting(k: number) {
  const w = await (await world()).repo();
  installFactsDeps({ sensitive: async () => [], readHead: async () => ({ kind: "skip", why: "not read in this test" }), oneQuery: true });
  await putRepos(w.db, REPOS.map((name) => ({ name, visibility: "public", default_branch: "main" })));
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  for (const r of REPOS.slice(1)) await w.db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES (?, 'op', ?, 1)").run(r, T0);
  for (let i = 1; i <= k; i++) {
    const repo = REPOS[i % REPOS.length]!;
    await w.pr(i, { head: headOf(i), ci: "pending", mergeable: "UNKNOWN" });
    await w.db.prepare("UPDATE items SET base_ref = 'main', ci_state = 'SUCCESS', repo = ? WHERE number = ?").run(repo, i);
    await w.db.prepare("UPDATE pr_checks SET repo = ? WHERE number = ?").run(repo, i);
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, accepted_head, seen_head, wait_kind, wait_ref, wait_since, wait_detail, updated_at)
      VALUES (?, ?, 'pr', 'waiting', 'merge', 'op', ?, 'github', ?, ?, 'ci', ?, ?, ?, ?)`).run(repo, i, T0, headOf(i), headOf(i), `head:${headOf(i)}`, T0, JSON.stringify({ head: headOf(i), running: 1, total: 1 }), T0);
  }
  return w;
}

/** GitHub: every PR asked for is green at its head; `mergeable` says its state. */
function github(mergeable: () => string): Querier {
  return { spent: 0, remaining: 5000, query: async (text: string) => {
    const data: Record<string, unknown> = { rateLimit: { cost: 1, remaining: 5000, resetAt: new Date(Date.now() + 3_600_000).toISOString() } };
    for (const [, alias, body] of text.matchAll(/(a\d+): repository\([^)]*\) \{([\s\S]*?)(?=a\d+: repository\(|$)/g))
      data[alias!] = Object.fromEntries([...body!.matchAll(/pr(\d+): pullRequest/g)].map(([, n]) => [`pr${n}`, {
        number: Number(n), state: "OPEN", isDraft: false, headRefOid: headOf(Number(n)), mergeable: mergeable(), mergeStateStatus: "CLEAN", maintainerCanModify: true, isCrossRepository: false,
        commits: { nodes: [{ commit: { oid: headOf(Number(n)), checkSuites: { nodes: [] }, statusCheckRollup: { contexts: { nodes: [{ __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS", checkSuite: null }] } } } }] },
      }]));
    return data;
  } } as unknown as Querier;
}

test("a CI read job stays within a job's round trips, whatever the number of PRs and repos", async () => {
  const { many } = await expectBudget("ci read", async (k) => {
    const w = await waiting(k);
    return { db: w.db, file: w.file, run: async (on) => {
      const r = await asJob(on, () => ciReadStep(on, new Date().toISOString(), { querier: github(() => "MERGEABLE") }));
      assert.equal(r.did, k, "every PR is read");
      assert.deepEqual(await w.rows("SELECT id FROM item_event_inbox"), [], "every reading was applied");
    } };
  }, { perUnit: PER_PR, tripsPerUnit: 0 });
  assert.ok(many.roundTrips <= JOB_TRIPS, `${many.roundTrips} round trips`);
});

test("a CI read that asks GitHub for the mergeable states of many PRs stores the answers with its readings", async () => {
  const { many } = await expectBudget("ci read, unknown mergeable states", async (k) => {
    const w = await waiting(k);
    for (let i = 1; i <= k; i++) await w.db.prepare("INSERT INTO lane_state (kind, step, repo, value, at) VALUES ('mark', ?, ?, ?, ?)")
      .run(`mergeable-unknown:${i}`, REPOS[i % REPOS.length]!, JSON.stringify({ head: headOf(i), since: new Date().toISOString(), reads: READS_BEFORE_REQUEST - 1, requested: false, stuck: false }), T0);
    return { db: w.db, file: w.file, run: async (on) => {
      let state = "UNKNOWN", asked = 0;
      const gh = github(() => state);
      await asJob(on, () => readCi(on, () => gh, new Date().toISOString(), () => {}, async () => { asked++; state = "MERGEABLE"; return state; }));
      assert.equal(asked, Math.min(k, REQUESTS_PER_READ));
      assert.equal((await w.rows("SELECT number FROM pr_checks WHERE mergeable = 'MERGEABLE'")).length, asked, "the answers are stored");
    } };
  }, { perUnit: PER_PR, tripsPerUnit: 0 });
  assert.ok(many.roundTrips <= JOB_TRIPS, `${many.roundTrips} round trips`);
});

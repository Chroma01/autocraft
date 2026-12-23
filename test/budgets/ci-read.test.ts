// The round-trip budget of a CI read job (src/runner/core-steps.ts ciReadStep, src/item/ci-poll.ts readCi) over PRs of several
// repos whose CI ended: the readings are stored together, reach the reducer as one page, and their unknown mergeable states are
// counted together, so neither the PRs nor their repos add a round trip.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { installFactsDeps } from "../../src/item/facts.ts";
import { readCi } from "../../src/item/ci-poll.ts";
import { READS_BEFORE_REQUEST, REQUESTS_PER_READ } from "../../src/merge/mergeable.ts";
import { ciReadStep } from "../../src/runner/core-steps.ts";
import { T0 } from "../world-db.ts";
import { asJob, expectBudget } from "./budget.ts";
import { github, headOf, REPOS, waiting } from "./ci-read-world.ts";

/** Round trips a job may need, whatever it reads. */
const JOB_TRIPS = 20;
/** Statements each further PR adds: its step's writes (row, history line, task, effect), which go in one message. */
const PER_PR = 4;

afterEach(() => { installFactsDeps({}); });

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

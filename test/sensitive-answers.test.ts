// The automatic merge rule's sensitive-content check: its answers are stored for every process, and a check that is only not read yet
// takes no PR out of its merge car, while nothing lands before it is answered.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { sensitiveRules, type SensitiveRead } from "../src/core/sensitive-read.ts";
import { loadItemRow, loadSensitiveAnswers, mergePausedRows, saveSensitiveAnswers } from "../src/data/item/index.ts";
import { guardLand, type Live } from "../src/github/guard.ts";
import { reduceRound } from "../src/item/batch.ts";
import { AUTO_RULE, type ItemKey } from "../src/item/contract.ts";
import { forgetFactsCaches, installFactsDeps } from "../src/item/facts.ts";
import { carWorld } from "./helpers/train-world.ts";
import { T0, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => { current?.close(); current = null; installFactsDeps({}); forgetFactsCaches(); });

const ITEM: ItemKey = { repo: "app", number: 1 };
const HEAD = "1".padEnd(40, "a");
const at = (min: number): string => new Date(Date.parse(T0) + min * 60_000).toISOString();
const README = ["changes the README"];

/** PRs the automatic rule approved, 1 and 2, in a merge car whose CI runs; `says` is what a read of a head from GitHub gives. */
async function ruleCar() {
  const w = (current = await carWorld(2));
  forgetFactsCaches();
  await w.db.prepare("UPDATE item_state SET approved_by = ?, approved_via = 'auto' WHERE repo = 'app'").run(AUTO_RULE);
  await w.db.prepare("UPDATE tracked_repos SET fix_on = 1, merge_on = 1 WHERE name = 'app'").run();
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('pipeline_enabled', '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run();
  // The final review of each head states the type, and the pre-merge review of a rule-approved PR covers it.
  const result = JSON.stringify({ change: { publicApi: false, defaultChange: false, feature: false } });
  await w.db.prepare("UPDATE tasks SET result = ? WHERE repo = 'app'").run(result);
  for (const n of [1, 2]) {
    await w.db.prepare(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, result, created_at, ended_at)
      VALUES ('app', ?, 'review', 'pre-merge', 0, '{}', ?, 'done', 'replied', ?, ?, ?)`).run(n, `${n}`.padEnd(40, "a"), result, T0, T0);
  }
  const github: { says: Awaited<ReturnType<SensitiveRead>>; reads: number } = { says: [], reads: 0 };
  installFactsDeps({ readHead: async () => ({ kind: "skip", why: "not read in this test" }), sensitive: async () => { github.reads++; return github.says; } });
  const recheck = async (min: number, number = 1) => {
    const [out] = (await reduceRound(w.db, [{ item: { repo: "app", number }, events: [], at: at(min), kind: "sweep" }])).values();
    if (!out?.ok) throw out?.error ?? new Error("no outcome");
    return (await loadItemRow(w.db, { repo: "app", number }))!;
  };
  const live: Live = Object.assign(async () => ({ state: "OPEN" as const, head: HEAD, draft: false, mergeable: "MERGEABLE" }), {});
  const lands = async () => !("refused" in await guardLand(w.db, "app", [{ number: 1, head: HEAD }], live));
  return { w, github, recheck, lands };
}

test("an answer one process read is used by another without a read of GitHub", async () => {
  const { w, github, recheck } = await ruleCar();
  assert.equal((await recheck(1)).mergeQueued?.head, HEAD);
  assert.equal(github.reads, 1);

  // Another process: nothing in memory, and GitHub refuses every read.
  forgetFactsCaches();
  github.says = null;
  assert.equal((await recheck(2)).mergeQueued?.head, HEAD, "the stored answer keeps it queued");
  assert.equal(github.reads, 1);

  // The answer is of that head alone.
  await w.db.prepare("UPDATE items SET head_oid = ? WHERE repo = 'app' AND number = 1").run("9".repeat(40));
  await recheck(3);
  assert.equal(github.reads, 2);
});

test("a check that is not read yet leaves the PR in its car, which does not land before the answer", async () => {
  const { w, github, recheck, lands } = await ruleCar();
  const left = async () => (await w.db.prepare("SELECT id FROM effects WHERE kind = 'leave-merge'").all()).length;
  for (const [min, says] of [[1, null], [2, { diffError: "HTTP 502" }]] as const) {
    github.says = says as typeof github.says;
    const row = await recheck(min);
    assert.equal(row.state, "waiting");
    assert.equal(row.mergeQueued, null);
    assert.equal((await mergePausedRows(w.db, "app")).get(1), HEAD, `kept in its car: ${JSON.stringify(row.wait)}`);
    assert.equal(await left(), 0);
    assert.equal(await lands(), false, "nothing lands unread");
  }
  // The history keeps why the re-check made it wait.
  const [event] = await w.db.prepare("SELECT data FROM item_events WHERE repo = 'app' AND number = 1 AND kind = 'sweep' ORDER BY id").all() as { data: string }[];
  assert.equal(JSON.parse(event!.data).wait.detail.what, "sensitive");

  github.says = [];
  const back = await recheck(10);
  assert.equal(back.mergeQueued?.head, HEAD);
  assert.equal(await lands(), true);

  // A PR with no place in the queue gets none while its check is unread.
  await w.db.prepare("UPDATE item_state SET merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL WHERE repo = 'app' AND number = 2").run();
  github.says = null;
  const out = await recheck(11, 2);
  assert.deepEqual([out.state, out.mergeQueued, out.mergePaused ?? null], ["waiting", null, null]);
});

test("an answer with reasons takes the PR out of its car, also after a time unread", async () => {
  const { github, recheck, lands } = await ruleCar();
  github.says = null;
  await recheck(1);
  github.says = README;
  const row = await recheck(2);
  assert.deepEqual([row.state, row.mergeQueued, row.mergePaused ?? null], ["asking", null, null]);
  assert.equal(await lands(), false);
});

test("an answer of earlier rules keeps a PR in its car until the head is read again, and lets none into one", async () => {
  const { w, github, recheck, lands } = await ruleCar();
  const earlier = { head: HEAD, base: "main", rules: "earlier", reasons: [] as string[], at: at(0) };
  await saveSensitiveAnswers(w.db, [{ item: ITEM, answer: earlier }, { item: { repo: "app", number: 2 }, answer: { ...earlier, head: "2".padEnd(40, "a") } }]);
  github.says = null;
  assert.equal((await recheck(1)).mergeQueued?.head, HEAD);
  assert.equal(await lands(), true);
  assert.equal(github.reads, 1, "the head is read by the new rules");
  // Queued and in no car, it keeps its place and joins no car before the read.
  await w.db.prepare("UPDATE merge_batches SET state = 'superseded' WHERE repo = 'app'").run();
  const waits = await recheck(1, 2);
  assert.deepEqual([waits.mergeQueued, waits.mergePaused?.head], [null, "2".padEnd(40, "a")]);

  github.says = README;
  assert.equal((await recheck(2)).state, "asking", "the new rules' answer counts once it is there");
  assert.deepEqual((await loadSensitiveAnswers(w.db, [ITEM])).get("app#1"), { head: HEAD, base: "main", rules: sensitiveRules(), reasons: README, at: at(2) });
});

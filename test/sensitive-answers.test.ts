// The automatic merge rule's sensitive-content check: its answers are stored for every process, and a check that is only not read yet
// takes no PR out of its merge car, while nothing lands before it is answered.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { sensitiveRules, type SensitiveRead } from "../src/core/sensitive-read.ts";
import { loadItemRow, loadSensitive, mergePausedRows, saveSensitive } from "../src/data/item/index.ts";
import { guardLand, type Live } from "../src/github/guard.ts";
import { reduceRound } from "../src/item/batch.ts";
import { AUTO_RULE, type ItemKey } from "../src/item/contract.ts";
import { forgetFactsCaches, installFactsDeps } from "../src/item/facts.ts";
import { sensitiveReasonsOf } from "../src/item/auto-rule.ts";
import { cachedDiff, dropGithubDiff } from "../src/task/review/diff.ts";
import { carWorld } from "./helpers/train-world.ts";
import { T0, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => { current?.close(); current = null; installFactsDeps({}); forgetFactsCaches(); });

const ITEM: ItemKey = { repo: "app", number: 1 };
const HEAD = "1".padEnd(40, "a");
const at = (min: number): string => new Date(Date.parse(T0) + min * 60_000).toISOString();
const LIMITED = { diffError: "HTTP 403: API rate limit exceeded" };
const README = ["changes the README"];
const MERGE_BASE = "b".repeat(40);
/** What a read that found `reasons` gives. */
const found = (reasons: string[]) => ({ reasons, mergeBase: MERGE_BASE });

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
  const github: { says: Awaited<ReturnType<SensitiveRead>>; reads: number } = { says: found([]), reads: 0 };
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
  github.says = LIMITED;
  assert.equal((await recheck(2)).mergeQueued?.head, HEAD, "the stored answer keeps it queued");
  assert.equal(github.reads, 1);

  // The answer is of that head alone.
  await w.db.prepare("UPDATE items SET head_oid = ? WHERE repo = 'app' AND number = 1").run("9".repeat(40));
  await recheck(3);
  assert.equal(github.reads, 2);
});

test("an answer read at another merge base than the head's diff now has, or stored without one, does not count: the head is read again and the rule waits", async () => {
  const { w, github, recheck, lands } = await ruleCar();
  const moved = "d".repeat(40);
  const rule = async (says: Awaited<ReturnType<SensitiveRead>>) => {
    let reads = 0;
    const reasons = await sensitiveReasonsOf([{ item: ITEM, head: HEAD, base: "main" }], await loadSensitive(w.db, [ITEM]), async () => { reads++; return says; }, at(3), []);
    return { reads, reasons: reasons.get("app#1") };
  };
  assert.equal((await recheck(1)).mergeQueued?.head, HEAD);
  assert.deepEqual(await rule(LIMITED), { reads: 0, reasons: [] });
  try {
    // A review reads the diff after the base branch gained commits the head holds: the same head and branch, another merge base.
    await cachedDiff("app", 1, HEAD, "main", async () => ({ ok: true, text: "", mergeBase: moved }));
    github.says = LIMITED;
    assert.deepEqual(await rule(LIMITED), { reads: 1, reasons: undefined }, "the rule takes up nothing on it");
    assert.equal((await recheck(2)).mergeQueued, null);
    assert.equal(github.reads, 2, "the head is read again");
    assert.equal(await lands(), false, "nothing lands on the earlier answer, though it had no reasons");

    github.says = { reasons: [], mergeBase: moved };
    assert.equal((await recheck(10)).mergeQueued?.head, HEAD);
    assert.equal((await loadSensitive(w.db, [ITEM])).get("app#1")?.answer?.mergeBase, moved);
    await recheck(11);
    assert.equal(github.reads, 3, "the answer at the diff's merge base holds");

    await w.db.prepare("UPDATE sensitive_answers SET merge_base = NULL WHERE number = 1").run();
    forgetFactsCaches();
    github.says = LIMITED;
    assert.equal((await recheck(12)).mergeQueued, null, "an answer from before merge bases were stored is none");
    assert.deepEqual(await rule(LIMITED), { reads: 1, reasons: undefined });
  } finally {
    dropGithubDiff("app", 1, HEAD, "main");
  }
});

test("a check that is not read yet leaves the PR in its car, which does not land before the answer", async () => {
  const { w, github, recheck, lands } = await ruleCar();
  const left = async () => (await w.db.prepare("SELECT id FROM effects WHERE kind = 'leave-merge'").all()).length;
  for (const [min, says] of [[1, LIMITED], [2, { error: "Cargo.toml: HTTP 502" }]] as const) {
    github.says = says;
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

  github.says = found([]);
  const back = await recheck(10);
  assert.equal(back.mergeQueued?.head, HEAD);
  assert.equal(await lands(), true);

  // A PR with no place in the queue gets none while its check is unread.
  await w.db.prepare("UPDATE item_state SET merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL WHERE repo = 'app' AND number = 2").run();
  github.says = LIMITED;
  const out = await recheck(11, 2);
  assert.deepEqual([out.state, out.mergeQueued, out.mergePaused ?? null], ["waiting", null, null]);
});

test("an answer with reasons takes the PR out of its car, also after a time unread", async () => {
  const { github, recheck, lands } = await ruleCar();
  github.says = LIMITED;
  await recheck(1);
  github.says = found(README);
  const row = await recheck(2);
  assert.deepEqual([row.state, row.mergeQueued, row.mergePaused ?? null], ["asking", null, null]);
  assert.equal(await lands(), false);
});

test("an answer with reasons is read again after a sweep's interval, so a reason that is gone stops counting; an older answer with none does not stand in for it", async () => {
  const { w, github, recheck } = await ruleCar();
  const other = { repo: "app", number: 2 }, head = "2".padEnd(40, "a");
  assert.equal((await recheck(1)).mergeQueued?.head, HEAD);
  // Another process reads both heads later and finds reasons; this one still has its own answer with none of the first in memory.
  const later = { base: "main", mergeBase: MERGE_BASE, rules: sensitiveRules(), reasons: README, at: at(2) };
  await saveSensitive(w.db, [{ item: ITEM, answer: { ...later, head: HEAD } }, { item: other, answer: { ...later, head } }]);
  const rule = async (min: number) => {
    let reads = 0;
    const reasons = await sensitiveReasonsOf([{ item: ITEM, head: HEAD, base: "main" }], await loadSensitive(w.db, [ITEM]), async () => { reads++; return found([]); }, at(min), []);
    return { reads, reasons: reasons.get("app#1") };
  };
  assert.deepEqual(await rule(11), { reads: 0, reasons: README });

  github.says = LIMITED;
  assert.equal((await recheck(13)).state, "asking", "the reasons hold while the head cannot be read again");
  assert.equal(github.reads, 2);

  // As after the parent of a stacked PR landed: the same head and base branch, and nothing to look at any more.
  assert.deepEqual(await rule(13), { reads: 1, reasons: [] });
  github.says = { reasons: [], mergeBase: MERGE_BASE };
  const freed = await recheck(13, 2);
  assert.deepEqual([freed.state === "asking", freed.mergeQueued?.head], [false, head], "nobody is asked about a reason that is gone");
  await recheck(30, 2);
  assert.equal(github.reads, 3, "an answer with no reasons holds longer");
});

test("an answer of earlier rules keeps a PR in its car until the head is read again, and lets none into one", async () => {
  const { w, github, recheck, lands } = await ruleCar();
  const earlier = { head: HEAD, base: "main", mergeBase: MERGE_BASE, rules: "earlier", reasons: [] as string[], at: at(0) };
  await saveSensitive(w.db, [{ item: ITEM, answer: earlier }, { item: { repo: "app", number: 2 }, answer: { ...earlier, head: "2".padEnd(40, "a") } }]);
  github.says = LIMITED;
  assert.equal((await recheck(1)).mergeQueued?.head, HEAD);
  assert.equal(await lands(), true);
  assert.equal(github.reads, 1, "the head is read by the new rules");
  // Queued and in no car, it keeps its place and joins no car before the read.
  await w.db.prepare("UPDATE merge_batches SET state = 'superseded' WHERE repo = 'app'").run();
  const waits = await recheck(1, 2);
  assert.deepEqual([waits.mergeQueued, waits.mergePaused?.head], [null, "2".padEnd(40, "a")]);

  github.says = found(README);
  assert.equal((await recheck(2)).state, "asking", "the new rules' answer counts once it is there");
  assert.deepEqual((await loadSensitive(w.db, [ITEM])).get("app#1")?.answer, { head: HEAD, base: "main", mergeBase: MERGE_BASE, rules: sensitiveRules(), reasons: README, at: at(2) });
});

test("a check GitHub's rate limit keeps unread holds the car for half an hour, whichever process reads, and then leaves it", async () => {
  const { w, github, recheck } = await ruleCar();
  github.says = LIMITED;
  for (const min of [1, 11, 21, 30]) {
    forgetFactsCaches();
    const row = await recheck(min);
    assert.equal(row.mergePaused?.head, HEAD, `kept after ${min} minutes`);
    assert.ok(row.wait?.kind === "github" && row.wait.detail.until === at(31), "the wait says until when");
  }
  forgetFactsCaches();
  const row = await recheck(31);
  assert.deepEqual([row.state, row.mergeQueued, row.mergePaused ?? null], ["waiting", null, null]);
  assert.equal((await w.db.prepare("SELECT id FROM effects WHERE kind = 'leave-merge'").all()).length, 1, "the train is told, so the others land");
  assert.equal((await recheck(41)).state, "waiting", "nobody is asked about GitHub's limit");
  github.says = found([]);
  assert.equal((await recheck(51)).mergeQueued?.head, HEAD, "it joins the queue again once the check is read");
});

test("failed reads of the diff count across processes, the third asks a person, and a reset of the tries or an answer starts the count again", async () => {
  const { w, github, recheck } = await ruleCar();
  const unread = async () => (await loadSensitive(w.db, [ITEM])).get("app#1")?.unread;
  const failures = async () => { const u = await unread(); return u ? u.diffs + u.others : undefined; };
  github.says = { diffError: "HTTP 404" };
  for (const [min, count, state] of [[1, 1, "waiting"], [3, 2, "waiting"], [4, 2, "waiting"], [9, 3, "asking"]] as const) {
    forgetFactsCaches();
    const row = await recheck(min);
    assert.deepEqual([row.state, await failures()], [state, count], `after ${min} minutes`);
    assert.equal(row.mergePaused?.head === HEAD, state === "waiting", "it stays in its car until a person is asked");
  }
  assert.equal(github.reads, 3, "no read during a backoff");
  await w.db.prepare("UPDATE item_state SET tries_since = ? WHERE repo = 'app' AND number = 1").run(at(10));
  await recheck(11);
  assert.equal(await failures(), 1);
  github.says = found([]);
  await recheck(13);
  assert.equal(await unread(), null);
});

test("a check that fails beside the diff leaves the car like any other, and asks a person only after two hours", async () => {
  const { w, github, recheck } = await ruleCar();
  // The reader's own exception, as a manifest GitHub does not give.
  installFactsDeps({ readHead: async () => ({ kind: "skip", why: "not read in this test" }), sensitive: async () => { github.reads++; throw new Error("unexpected token"); } });
  for (let min = 1; min < 121; min += 10) {
    forgetFactsCaches();
    const row = await recheck(min);
    assert.deepEqual([row.state, row.mergePaused?.head === HEAD], ["waiting", min < 31], `after ${min} minutes`);
  }
  assert.ok(github.reads > 3, "it is read on");
  assert.equal((await recheck(125)).state, "asking");
  const [q] = await w.db.prepare("SELECT text FROM questions WHERE repo = 'app' AND number = 1 AND state = 'open'").all() as { text: string }[];
  assert.match(q!.text, /unexpected token/);

  // The read goes on beside the question, and an answer ends it: nobody has to.
  const reads = github.reads;
  assert.equal((await recheck(141)).state, "asking");
  assert.equal(github.reads, reads + 1);
  installFactsDeps({ readHead: async () => ({ kind: "skip", why: "not read in this test" }), sensitive: async () => found([]) });
  forgetFactsCaches();
  const row = await recheck(157);
  assert.equal(row.mergeQueued?.head, HEAD, "it is back in the queue");
  assert.deepEqual(await w.db.prepare("SELECT state FROM questions WHERE repo = 'app' AND number = 1").all(), [{ state: "withdrawn" }]);
});

test("only failures of the diff itself count toward its question", async () => {
  const { github, recheck } = await ruleCar();
  for (const [min, says, state] of [[1, { error: "HTTP 502" }, "waiting"], [3, { error: "HTTP 502" }, "waiting"], [9, { diffError: "too large" }, "waiting"], [25, { diffError: "too large" }, "waiting"], [41, { diffError: "too large" }, "asking"]] as const) {
    github.says = says;
    assert.equal((await recheck(min)).state, state, `after ${min} minutes`);
  }
});

test("a stored answer that does not read as a list of reasons is none", async () => {
  const { w, github, recheck } = await ruleCar();
  await recheck(1);
  for (const reasons of ["not json", "null", '{"a":1}', "[1]"]) {
    forgetFactsCaches();
    github.says = LIMITED;
    await w.db.prepare("UPDATE sensitive_answers SET reasons = ?, unread = NULL WHERE number = 1").run(reasons);
    const row = await recheck(2);
    assert.deepEqual([row.mergeQueued, row.mergePaused?.head], [null, HEAD], reasons);
  }
});

test("a late answer about a head the PR has left does not replace the answer of its head", async () => {
  const { w } = await ruleCar();
  const answer = (head: string, min: number) => ({ item: ITEM, answer: { head, base: "main", mergeBase: MERGE_BASE, rules: sensitiveRules(), reasons: [], at: at(min) } });
  await saveSensitive(w.db, [answer(HEAD, 1)]);
  await saveSensitive(w.db, [answer("0".repeat(40), 2)]);
  assert.equal((await loadSensitive(w.db, [ITEM])).get("app#1")?.answer?.head, HEAD);
  await w.db.prepare("UPDATE items SET head_oid = ? WHERE repo = 'app' AND number = 1").run("9".repeat(40));
  await saveSensitive(w.db, [answer("9".repeat(40), 0)]);
  assert.equal((await loadSensitive(w.db, [ITEM])).get("app#1")?.answer?.head, "9".repeat(40));
});

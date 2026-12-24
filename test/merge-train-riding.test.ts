// A PR pushed to by its author while its merge car runs, over the real item core, train, guard and writes and a fake GitHub: the car
// lands the version that was approved and tested, and the PR stays open with the newer commits, which go through their own review.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { loadItemRow } from "../src/data/item/index.ts";
import { loadTrain } from "../src/data/merge/index.ts";
import { installFactsDeps } from "../src/item/facts.ts";
import { recheckItem, reduceItem } from "../src/item/reduce.ts";
import { views } from "../src/item/view.ts";
import { forgetTold } from "../src/merge/train/pass.ts";
import type { MergeEvent } from "../src/merge/train/events.ts";
import { statusText } from "../src/prstatus/status.ts";
import { versionOf, type LivePr } from "../src/task/review/discussion.ts";
import { asJob } from "./budgets/budget.ts";
import { carWorld, headOf, leaveQueue, onePass, PASS_AT, TIP } from "./helpers/train-world.ts";
import type { World } from "./world-db.ts";

afterEach(() => { installFactsDeps({}); forgetTold(); });

const PR = { repo: "app", number: 1 };
const NEW = "f".repeat(40);
const at = (min: number): string => new Date(PASS_AT.getTime() + min * 60_000).toISOString();
const row = async (w: World) => (await loadItemRow(w.db, PR))!;

/** The mirror shows PR 1 at `head`, green there. */
async function mirrorAt(w: World, head: string): Promise<void> {
  await w.db.prepare("UPDATE items SET head_oid = ? WHERE repo = 'app' AND number = 1").run(head);
  await w.db.prepare("UPDATE pr_checks SET head_oid = ? WHERE repo = 'app' AND number = 1").run(head);
}

/** The author pushes to PR 1, and the item core hears of it. */
async function push(w: World): Promise<void> {
  await mirrorAt(w, NEW);
  await reduceItem(w.db, { item: PR, at: at(1), kind: "head-moved", head: NEW, own: false } as never);
}

/** One merge pass with GitHub showing PR 1 at the new head; its events go to the item core. */
async function pass(w: World, green: boolean): Promise<{ events: MergeEvent[]; writes: string[] }> {
  const events: MergeEvent[] = [];
  const { calls } = await asJob(w.db, () => onePass(w.db, {
    green, heads: new Map([[1, NEW]]), ...(process.env.LOG ? { log: console.log } : {}),
    apply: async (event) => { events.push(event); await reduceItem(w.db, { item: event.item, at: at(5), kind: "merge-event", event }); },
  }));
  return { events, writes: calls.writes };
}

const members = async (w: World) => (await loadTrain(w.db, "app")).cars.map((c) => c.members.map((m) => `${m.number}@${m.head[0]}${m.head.at(-1)}`));

test("a car lands the approved version of a PR its author pushed to, and the PR stays open with the new commits in review", async () => {
  const w = await carWorld(2);
  await push(w);
  const pushed = await row(w);
  assert.equal(pushed.mergeQueued, null, "the new head is not queued");
  assert.equal(pushed.mergeRiding?.head, headOf(1), "the approved version rides on");
  assert.deepEqual(await w.rows("SELECT scope, head_at_start FROM tasks WHERE number = 1 AND state = 'queued'"), [{ scope: "delta", head_at_start: NEW }], "the new commits are reviewed meanwhile");

  const running = await pass(w, false);
  assert.deepEqual(running.writes, [], "the push restarts no CI");
  const landed = await pass(w, true);
  assert.ok(landed.writes.some((x) => x.startsWith(`push ${TIP}:`)), "the tested tip lands");
  assert.deepEqual(landed.events.filter((e) => e.kind === "merged").map((e) => e.item.number), [2]);

  const after = await row(w);
  assert.notEqual(after.state, "merged");
  assert.deepEqual([after.goal, after.acceptedHead, after.mergeRiding ?? null, after.mergeLanded?.head], ["merge", headOf(1), null, headOf(1)], "the review range starts at the landed head");
  assert.deepEqual(await w.rows("SELECT state FROM items WHERE number = 1"), [{ state: "OPEN" }]);
  assert.deepEqual(await w.rows("SELECT number FROM merges ORDER BY number"), [{ number: 2 }], "no merge of the PR is recorded");
  assert.deepEqual((await w.rows("SELECT target, details FROM audit WHERE action = 'merge-version'")).map((r) => [r.target, JSON.parse(r.details as string).head]), [["app#1", headOf(1)]]);
  const [view] = (await views(w.db, [PR])).values();
  assert.match(statusText(view!, { slug: null, base: null }).line, new RegExp(`approved version at ${headOf(1).slice(0, 7)} was merged`));
  await w.db.close();
});

test("a push the mirror does not show yet does not hold the landing back, nor count as merged", async () => {
  const w = await carWorld(2);
  const landed = await pass(w, true);
  assert.ok(landed.writes.some((x) => x.startsWith(`push ${TIP}:`)));
  assert.deepEqual(landed.events.filter((e) => e.kind === "merged").map((e) => e.item.number), [2]);
  await w.db.close();
});

test("a hold after the push takes the riding version out of its car", async () => {
  const w = await carWorld(2);
  await push(w);
  await reduceItem(w.db, { item: PR, at: at(2), key: "comment:1", kind: "command", by: { login: "maint", at: at(2), via: "github" }, commands: [{ word: "hold" }], text: "hold" });
  assert.equal((await row(w)).mergeRiding ?? null, null);
  assert.equal((await w.rows("SELECT id FROM effects WHERE kind = 'leave-merge'")).length, 1, "the pass is woken to take it out");
  const { events, writes } = await pass(w, false);
  assert.ok(!writes.some((x) => x.includes(TIP)), "the car that holds it does not land");
  assert.deepEqual(events.filter((e) => e.kind === "left-car").map((e) => e.item.number), [1]);
  assert.deepEqual((await members(w)).flat().map((m) => m[0]), ["2"], "the car is rebuilt without it");
  await w.db.close();
});

test("the reviewed new head waits for the car that holds the old one, and joins the queue once that car ended", async () => {
  const w = await carWorld(2);
  await push(w);
  // The delta review accepted the new commits, and the reviews the merge needs cover the new head.
  await w.db.prepare("UPDATE tasks SET state = 'done', outcome = 'replied', result = '{\"accepted\":true}', ended_at = ? WHERE number = 1 AND scope = 'delta'").run(at(2));
  await w.db.prepare("UPDATE item_state SET accepted_head = ? WHERE number = 1").run(NEW);
  await w.db.prepare("INSERT INTO outside_reads (repo, number, head, read_at, open, failures) VALUES ('app', 1, ?, ?, '[]', 0) ON CONFLICT (repo, number) DO UPDATE SET head = excluded.head").run(NEW, at(2));
  await recheckItem(w.db, PR, at(3), "recheck");
  const waits = await row(w);
  assert.equal(waits.mergeQueued, null, "one version rides at a time");
  assert.ok(waits.wait?.kind === "ci" && waits.wait.detail.approvedHead === headOf(1), "it waits for the car of the approved version");
  await pass(w, false);
  assert.deepEqual((await members(w)).flat(), ["1@1a", "2@2a"], "no second car takes the new head");

  // The car is rebuilt for another PR: the old version leaves with it, and the new head is queued.
  await leaveQueue(w.db, 2);
  const { events } = await pass(w, false);
  assert.deepEqual(events.filter((e) => e.kind === "left-car").map((e) => e.item.number).sort(), [1, 2]);
  assert.ok(!(await members(w)).flat().includes("1@1a"), "no rebuilt car tests the old version");
  assert.deepEqual([(await row(w)).mergeRiding ?? null, (await row(w)).mergeQueued?.head], [null, NEW]);
  await w.db.close();
});

test("a landed version is judged by the findings on it: those on newer commits are left out, one the push outdated still counts", async () => {
  const thread = (id: string, commit: string, isOutdated = false) => ({ id, isOutdated, head: { nodes: [{ id: `${id}c`, originalCommit: { oid: commit } }] } });
  const pr: LivePr = { headRefOid: NEW, reviews: { nodes: [{ id: "r-old", commit: { oid: "h0" } }, { id: "r-new", commit: { oid: NEW } }] }, reviewThreads: { nodes: [thread("at", "h1", true), thread("before", "h0", true), thread("new", NEW)] } };
  const v = await versionOf(pr, "h1", async (c) => c === "h0");
  assert.deepEqual(v.reviews!.nodes!.map((r) => r.id), ["r-old"]);
  assert.deepEqual(v.reviewThreads!.nodes!.map((x) => [x.id, x.isOutdated]), [["at", false], ["before", true]]);
});

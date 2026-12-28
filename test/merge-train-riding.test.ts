// A PR pushed to by its author while it is in a merge car, before or after the car's CI started or while the car is rebuilt, over the real item core, train, guard and writes and a fake GitHub: the car
// lands the version that was approved and tested, and the PR stays open with the newer commits, which go through their own review.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { sensitiveRules, type SensitiveRead } from "../src/core/sensitive-read.ts";
import { loadItemRow, loadSensitive, saveSensitive } from "../src/data/item/index.ts";
import { countMerges, loadTrain, savePrHeadFailures } from "../src/data/merge/index.ts";
import { forgetFactsCaches, installFactsDeps } from "../src/item/facts.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import { recheckItem, reduceItem } from "../src/item/reduce.ts";
import { landedOf, ofLanded } from "../src/item/riding.ts";
import { views } from "../src/item/view.ts";
import { forgetTold } from "../src/merge/train/pass.ts";
import type { MergeEvent } from "../src/merge/train/events.ts";
import { statusText } from "../src/prstatus/status.ts";
import { versionOf, type LivePr } from "../src/task/review/discussion.ts";
import { asJob } from "./budgets/budget.ts";
import { awaitLockfile, carWorld, headOf, leaveQueue, lockfileDone, onePass, PASS_AT, TIP } from "./helpers/train-world.ts";
import type { World } from "./world-db.ts";

afterEach(() => { installFactsDeps({}); forgetFactsCaches(); forgetTold(); });

const PR = { repo: "app", number: 1 };
const NEW = "f".repeat(40);
const at = (min: number): string => new Date(PASS_AT.getTime() + min * 60_000).toISOString();
const row = async (w: World) => (await loadItemRow(w.db, PR))!;

/** The mirror shows PR 1 at `head`, green there. */
async function mirrorAt(w: World, head: string): Promise<void> {
  await w.db.prepare("UPDATE items SET head_oid = ?, maintainer_can_modify = 1 WHERE repo = 'app' AND number = 1").run(head);
  await w.db.prepare("UPDATE pr_checks SET head_oid = ? WHERE repo = 'app' AND number = 1").run(head);
}

/** The author pushes to PR 1, and the item core hears of it. */
async function push(w: World): Promise<void> {
  await mirrorAt(w, NEW);
  await reduceItem(w.db, { item: PR, at: at(1), kind: "head-moved", head: NEW, own: false } as never);
}

/** One merge pass with GitHub showing PR 1 at `head`; its events go to the item core. */
async function pass(w: World, green: boolean, head = NEW, o: { threads?: ReadonlyMap<number, unknown[]>; back?: boolean; silent?: boolean; lost?: ReadonlySet<string>; during?: () => Promise<void> } = {}): Promise<{ events: MergeEvent[]; writes: string[] }> {
  const events: MergeEvent[] = [];
  const { calls } = await asJob(w.db, () => onePass(w.db, {
    green, heads: new Map([[1, head]]), ...o, ...(process.env.LOG ? { log: console.log } : {}),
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
  await w.db.prepare("INSERT INTO item_reads (repo, number, synced_at) VALUES ('app', 1, ?) ON CONFLICT (repo, number) DO UPDATE SET synced_at = excluded.synced_at").run(at(0));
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

test("the reviewed new head waits for the car that holds the old one, also once it is rebuilt, and goes on by itself once that car landed", async () => {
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

  await leaveQueue(w.db, 2);
  await pass(w, false);
  assert.deepEqual(await members(w), [["1@1a"]], "the rebuilt car holds the approved version alone");
  assert.equal((await row(w)).mergeQueued, null, "and the new head still waits");
  await pass(w, true);
  // The landing read the checks of the new head again, and GitHub shows none yet.
  const landed = await row(w);
  assert.deepEqual([landed.mergeLanded?.head, landed.mergeRiding ?? null, landed.wait?.ref], [headOf(1), null, `head:${NEW}`], "then the new head waits for its own CI alone");
  await w.db.close();
});

const REPINNED = "9".repeat(40);

test("a push while a car waits for its lockfile keeps the car, which then tests and lands the approved version", async () => {
  const w = await carWorld(2);
  await awaitLockfile(w.db);
  await push(w);
  assert.equal((await row(w)).mergeRiding?.head, headOf(1));
  const waits = await pass(w, false);
  assert.deepEqual([waits.writes, waits.events.filter((e) => e.kind === "left-car" || e.kind === "joined-car"), await members(w)], [[], [], [["1@1a", "2@2a"]]], "the car waits on as it is");
  await lockfileDone(w.db, REPINNED);
  const started = await pass(w, false);
  assert.ok(started.writes.some((x) => x.startsWith(`push ${REPINNED}:`)), "its CI starts on the repinned tip");
  assert.deepEqual((await loadTrain(w.db, "app")).cars.map((c) => [c.id, c.state]), [[1, "open"]], "no other car was built");
  const landed = await pass(w, true);
  assert.ok(landed.writes.includes(`push ${REPINNED}:refs/heads/main`));
  assert.deepEqual([(await row(w)).mergeLanded?.head, (await row(w)).mergeRiding ?? null], [headOf(1), null]);
  await w.db.close();
});

test("a push the item core has not heard of yet does not keep a car from starting", async () => {
  const w = await carWorld(2);
  await awaitLockfile(w.db);
  await lockfileDone(w.db, REPINNED);
  assert.ok((await pass(w, false)).writes.some((x) => x.startsWith(`push ${REPINNED}:`)));
  await push(w);
  assert.ok((await pass(w, true)).writes.includes(`push ${REPINNED}:refs/heads/main`));
  await w.db.close();
});

test("an approval withdrawn while the car waits for its lockfile takes the riding version out, also by a writer that leaves its mark", async () => {
  const release = (w: World) => command(w, 4, { word: "release" });
  const old = (set: string) => (w: World) => w.db.prepare(`UPDATE item_state SET ${set} WHERE repo = 'app' AND number = 1`).run();
  // The last: a process that does not know the ride queued the newer head beside it.
  for (const ends of [release, old(UNGRANTED["a withdrawn approval"]!), old(`merge_head = '${NEW}', merge_mode = 'direct', merge_queued_at = '${at(3)}'`)]) {
    const w = await carWorld(2);
    await awaitLockfile(w.db);
    await push(w);
    await ends(w);
    await lockfileDone(w.db, REPINNED);
    const { events, writes } = await pass(w, false);
    assert.ok(!writes.some((x) => x.includes(REPINNED)), "the car that holds it does not start");
    assert.deepEqual(events.filter((e) => e.kind === "left-car").map((e) => e.item.number), [1]);
    assert.deepEqual(await members(w), [["2@2a"]]);
    await w.db.close();
  }
});

test("a car rebuilt because another PR left it takes the approved version along and lands it", async () => {
  for (const waits of [false, true]) {
    const w = await carWorld(3);
    if (waits) await awaitLockfile(w.db);
    await push(w);
    await leaveQueue(w.db, 2);
    const rebuilt = await pass(w, false);
    assert.deepEqual(rebuilt.events.filter((e) => e.kind === "left-car").map((e) => e.item.number), [2]);
    const [car] = (await loadTrain(w.db, "app")).cars;
    assert.deepEqual([await members(w), car!.state, (await row(w)).mergeRiding?.car], [[["1@1a", "3@3a"]], "open", car!.id], "it rides in the rebuilt car alone, whose CI starts");
    const landed = await pass(w, true);
    assert.ok(landed.writes.includes(`push ${car!.tip}:refs/heads/main`));
    assert.deepEqual([(await row(w)).mergeLanded?.head, (await row(w)).mergeRiding ?? null], [headOf(1), null]);
    await w.db.close();
  }
});

test("what comes while a car is rebuilt counts: a push keeps the approved version in the new car, a hold keeps the new car from starting", async () => {
  for (const what of ["push", "hold"]) {
    const w = await carWorld(3);
    if (what === "hold") await push(w);
    await leaveQueue(w.db, 2);
    let sent = false;
    const during = async (): Promise<void> => {
      if (sent) return;
      sent = true;
      await (what === "push" ? push(w) : command(w, 4, { word: "hold" }));
    };
    const { writes } = await pass(w, false, NEW, { during });
    const [car] = (await loadTrain(w.db, "app")).cars;
    assert.deepEqual([sent, car!.id === 1, (await row(w)).mergeRiding?.car], [true, false, what === "push" ? car!.id : undefined]);
    assert.equal(writes.some((x) => x.startsWith("push ")), what === "push");
    await pass(w, false);
    assert.deepEqual(await members(w), what === "push" ? [["1@1a", "3@3a"]] : [["3@3a"]]);
    await w.db.close();
  }
});

test("an approved version whose commit is gone from GitHub leaves the car at its rebuild, and the others go on", async () => {
  const w = await carWorld(3);
  await push(w);
  await leaveQueue(w.db, 2);
  const { events } = await pass(w, false, NEW, { lost: new Set([headOf(1)]) });
  assert.deepEqual(events.filter((e) => e.kind === "left-car").map((e) => e.item.number).sort(), [1, 2]);
  assert.deepEqual([await members(w), (await row(w)).mergeRiding ?? null], [[["3@3a"]], null]);
  await w.db.close();
});

test("an approved version whose car had its one rebuild and whose CI never starts is ejected, and the new head goes on without it", async () => {
  const w = await carWorld(1);
  await push(w);
  const began = new Date(PASS_AT.getTime() - 24 * 60 * 60_000).toISOString();
  await w.db.prepare("UPDATE merge_batches SET silent_rebuilt = 1, pr_at = ?, created_at = ?").run(began, began);
  const { events, writes } = await pass(w, false, NEW, { silent: true });
  assert.deepEqual(events.filter((e) => e.kind === "ejected").map((e) => [e.item.number, e.head]), [[1, headOf(1)]]);
  assert.ok(!writes.some((x) => x.startsWith(`push ${TIP}:`)), "its CI never ran, so it does not land");
  const after = await row(w);
  assert.deepEqual([after.mergeRiding ?? null, after.goal, after.approved?.login], [null, "merge", "maint"]);
  assert.deepEqual(await w.rows("SELECT scope, head_at_start FROM tasks WHERE number = 1 AND state = 'queued'"), [{ scope: "delta", head_at_start: NEW }], "the ejected version starts no work: the new head's review goes on");

  await w.db.prepare("UPDATE tasks SET state = 'done', outcome = 'replied', result = '{\"accepted\":true}', ended_at = ? WHERE number = 1 AND scope = 'delta'").run(at(6));
  await w.db.prepare("UPDATE item_state SET accepted_head = ? WHERE number = 1").run(NEW);
  await w.db.prepare("INSERT INTO outside_reads (repo, number, head, read_at, open, failures) VALUES ('app', 1, ?, ?, '[]', 0) ON CONFLICT (repo, number) DO UPDATE SET head = excluded.head").run(NEW, at(6));
  await recheckItem(w.db, PR, at(7), "recheck");
  assert.equal((await row(w)).mergeQueued?.head, NEW, "the ejection is of the old version");
  await w.db.close();
});

test("the approved version is judged by what was open on it, whatever the newer commits outdated, resolved or dismissed", async () => {
  const thread = (id: string, commit: string, createdAt: string, more: object = {}) => ({ id, isOutdated: false, isResolved: false, ...more, head: { nodes: [{ id: `${id}c`, createdAt, originalCommit: { oid: commit } }] } });
  const EARLY = at(-60), LATE = at(10);
  const pr: LivePr = {
    headRefOid: NEW,
    reviews: { nodes: [
      { id: "dismissed", state: "DISMISSED", createdAt: LATE, commit: { oid: "h1" } }, { id: "on-new", state: "COMMENTED", createdAt: LATE, commit: { oid: NEW } },
      { id: "approves-new", state: "APPROVED", createdAt: LATE, commit: { oid: "unknown" } },
    ] },
    reviewThreads: { nodes: [
      thread("outdated", "h1", LATE, { isOutdated: true }), thread("replaced", "gone", EARLY, { isOutdated: true }), thread("resolved", "h1", LATE, { isResolved: true }),
      thread("closed-before", "h0", EARLY, { isOutdated: true }), thread("unknown", "between", LATE), thread("on-new", NEW, LATE),
    ] },
  };
  // The reading at the approved version was taken before LATE and did not have `closed-before` open.
  const v = await versionOf(pr, { head: "h1", at: at(0), newer: [NEW], within: async (c) => c === "h0", closed: (id, posted) => id === "closed-before" && posted === EARLY });
  assert.deepEqual(v.reviews!.nodes!.map((r) => [r.id, r.state]), [["dismissed", "COMMENTED"]]);
  assert.deepEqual(v.reviewThreads!.nodes!.map((x) => [x.id, x.isOutdated || x.isResolved]), [["outdated", false], ["replaced", false], ["resolved", false], ["closed-before", true], ["unknown", false]]);
});

const UNGRANTED: Record<string, string> = {
  "a hold": "parked_kind = 'hold', parked_by = 'maint', parked_at = '2026-01-01T00:00:00Z', state = 'parked', wait_kind = NULL, wait_ref = NULL, wait_since = NULL, wait_detail = NULL",
  "a release": "goal = NULL, approved_by = NULL, approved_at = NULL, started_by = NULL, started_at = NULL, state = 'idle', wait_kind = NULL, wait_ref = NULL, wait_since = NULL, wait_detail = NULL",
  "a withdrawn approval": "approved_by = NULL, approved_at = NULL",
  "a release with a new approval after it": "approved_at = '2026-06-01T00:00:00Z'",
  "a request for a full review": "full_review = 1",
};
for (const [what, set] of Object.entries(UNGRANTED)) {
  test(`${what} by a writer that leaves the riding mark in place still keeps the version from landing`, async () => {
    const w = await carWorld(2);
    await push(w);
    await w.db.prepare(`UPDATE item_state SET ${set} WHERE repo = 'app' AND number = 1`).run();
    assert.equal((await row(w)).mergeRiding?.head, headOf(1), "the mark is still there");
    const { writes } = await pass(w, true);
    assert.ok(!writes.some((x) => x.includes(TIP)), "the car that holds it does not land");
    await w.db.close();
  });
}

const say = (w: World, min: number, head: string | null, ...commands: object[]) =>
  reduceItem(w.db, { item: PR, at: at(min), key: `comment:${min}`, kind: "command", by: { login: "maint", at: at(min), via: "github" }, commands, text: "x", ...(head ? { head } : {}) } as never);
const command = (w: World, min: number, ...commands: object[]) => say(w, min, null, ...commands);
const DO = { word: "do", instructions: "rename the flag", form: "push" };
const REVIEW_AND_MERGE = { word: "merge", fullReview: true };
const RELEASE_AND_MERGE = [{ word: "release" }, { word: "merge", fullReview: false }];

test("a release and a new merge command in one message withdraw the approval the version rides on", async () => {
  const w = await carWorld(2);
  await push(w);
  await command(w, 4, ...RELEASE_AND_MERGE);
  assert.deepEqual([(await row(w)).approved?.at, (await row(w)).mergeRiding ?? null], [at(4), null]);
  const { events, writes } = await pass(w, true);
  assert.ok(!writes.some((x) => x.startsWith(`push ${TIP}:`)), "the new approval is of the newer commits");
  assert.deepEqual(events.filter((e) => e.kind === "left-car").map((e) => e.item.number), [1]);
  await w.db.close();
});

const WITHDRAWN: [string, boolean, object[]][] = [["a hold", false, [{ word: "hold" }]], ["a hold on a riding version", true, [{ word: "hold" }]], ["a release and a new approval of a riding version", true, RELEASE_AND_MERGE]];
for (const [what, rides, commands] of WITHDRAWN) {
  test(`${what} that comes while the landing reads GitHub, after its guard passed, stops it`, async () => {
    const w = await carWorld(2);
    if (rides) await push(w);
    let sent = false;
    const during = async (): Promise<void> => { if (!sent) { sent = true; await command(w, 4, ...commands); } };
    const { writes } = await pass(w, true, rides ? NEW : headOf(1), { during });
    assert.ok(sent && !writes.some((x) => x.startsWith(`push ${TIP}:`)));
    await w.db.close();
  });
}

test("a person who takes over the automatic rule's approval keeps the version landing, on their own", async () => {
  const w = await carWorld(2);
  await w.db.prepare("UPDATE item_state SET approved_by = ?, started_by = ? WHERE number = 1").run(AUTO_RULE, AUTO_RULE);
  await push(w);
  assert.equal((await row(w)).mergeRiding?.approved.login, AUTO_RULE);
  await command(w, 4, { word: "merge", fullReview: false });
  assert.deepEqual([(await row(w)).mergeRiding?.head, (await row(w)).mergeRiding?.approved.login], [headOf(1), "maint"]);
  const { writes } = await pass(w, true);
  assert.ok(writes.some((x) => x.startsWith(`push ${TIP}:`)));
  assert.equal((await row(w)).mergeLanded?.head, headOf(1));
  await w.db.close();
});

test("a force-push back to the approved version leaves it landing, and work or a full review a maintainer asks for on it takes it out", async () => {
  for (const asks of [null, DO, REVIEW_AND_MERGE]) {
    const w = await carWorld(2);
    await push(w);
    // The newer head was accepted, so the approved one owes a review again: the branch going back starts AutoCraft's own work.
    await w.db.prepare("UPDATE item_state SET accepted_head = ? WHERE number = 1").run(NEW);
    await mirrorAt(w, headOf(1));
    await reduceItem(w.db, { item: PR, at: at(3), kind: "head-moved", head: headOf(1), own: false } as never);
    assert.equal((await row(w)).mergeRiding?.head ?? (await row(w)).mergeQueued?.head, headOf(1));
    if (asks) await command(w, 4, asks);
    const { events, writes } = await pass(w, !asks, headOf(1));
    assert.equal(writes.some((x) => x.startsWith(`push ${TIP}:`)), !asks);
    assert.deepEqual(events.filter((e) => e.kind === (asks ? "left-car" : "merged")).map((e) => e.item.number), asks ? [1] : [1, 2]);
    await w.db.close();
  }
});

test("a push while the car lands changes nothing of what a maintainer asked for during the landing", async () => {
  for (const [commands, stays] of [[[], true], [[{ word: "do", instructions: "why?", form: "read-only" }], true], [[DO], false], [[REVIEW_AND_MERGE], false], [RELEASE_AND_MERGE, false]] as [object[], boolean][]) {
    for (const pushes of [false, true]) {
      const w = await carWorld(2);
      const tell = (min: number, event: object) => reduceItem(w.db, { item: PR, at: at(min), kind: "merge-event", event } as never);
      await tell(1, { kind: "merge-started", item: PR, head: headOf(1), call: { by: "batch", batch: 1 } });
      if (commands.length) await command(w, 1, ...commands);
      if (pushes) await push(w);
      await tell(3, { kind: "refused", item: PR, head: headOf(1), reason: "HTTP 502", canClear: true, batch: 1 });
      const { writes } = await pass(w, true, pushes ? NEW : headOf(1));
      assert.equal(writes.some((x) => x.startsWith(`push ${TIP}:`)), stays, `${JSON.stringify(commands)}, pushed: ${pushes}`);
      await w.db.close();
    }
  }
});

test("work asked for by a maintainer who was shown the approved version takes it out, although newer commits came since", async () => {
  for (const [shown, rides] of [[NEW, true], [headOf(1), false]] as const) {
    const w = await carWorld(2);
    await push(w);
    await say(w, 4, shown, DO);
    assert.equal(!!(await row(w)).mergeRiding, rides);
    await w.db.close();
  }
});

test("what a maintainer asked for on the newer commits and is still open keeps the approved version from landing once the branch is back at it", async () => {
  for (const asks of [DO, REVIEW_AND_MERGE]) {
    const w = await carWorld(2);
    await push(w);
    await command(w, 3, asks);
    assert.equal((await row(w)).mergeRiding?.head, headOf(1));
    await mirrorAt(w, headOf(1));
    await reduceItem(w.db, { item: PR, at: at(4), kind: "head-moved", head: headOf(1), own: false } as never);
    const { writes } = await pass(w, true, headOf(1));
    assert.ok(!writes.some((x) => x.startsWith(`push ${TIP}:`)), asks.word);
    await w.db.close();
  }
});

/** A review of the newer commits ended with a blocker, planned for fixing. */
async function blockerPlanned(w: World, scope: "delta" | "full"): Promise<void> {
  await w.db.prepare("DELETE FROM tasks WHERE number = 1 AND state = 'queued'").run();
  await w.db.prepare("INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, result, created_at, ended_at) VALUES ('app', 1, 'review', ?, 0, '{}', ?, 'done', 'replied', '{\"accepted\":true}', ?, ?)").run(scope, NEW, at(3), at(3));
  const part = { n: 1, title: "Leaks the token", detail: "x", source: "review", blocking: true, severity: "high", file: "a.rs", line: 1, state: "planned" };
  await w.db.prepare("UPDATE item_state SET accepted_head = ?, parts = ? WHERE number = 1").run(NEW, JSON.stringify([part]));
}

/** The author puts the branch back to the approved version. */
async function goBack(w: World, min: number): Promise<void> {
  await mirrorAt(w, headOf(1));
  await reduceItem(w.db, { item: PR, at: at(min), kind: "head-moved", head: headOf(1), own: false } as never);
}

const FIX = { word: "fix", parts: [1] };
const FIX_ASKED: [string, string, (w: World) => Promise<unknown>][] = [
  ["the branch is back at the approved version", headOf(1), async (w) => {
    await goBack(w, 4);
    assert.equal((await row(w)).mergeRiding?.head, headOf(1), "the review of the newer commits alone keeps nothing from landing");
    await command(w, 5, FIX);
  }],
  ["the maintainer was shown the approved version", NEW, (w) => say(w, 5, headOf(1), FIX)],
  ["the branch goes back to the approved version after it", headOf(1), async (w) => {
    await command(w, 4, FIX);
    assert.equal((await row(w)).mergeRiding?.head, headOf(1), "work on the newer commits");
    await goBack(w, 5);
  }],
];
for (const [when, head, asks] of FIX_ASKED) {
  test(`a fix a maintainer asks for of a part a review had planned keeps the approved version from landing when ${when}`, async () => {
    const w = await carWorld(2);
    await push(w);
    await blockerPlanned(w, "delta");
    await asks(w);
    assert.equal((await row(w)).mergeRiding ?? null, null);
    const { writes } = await pass(w, true, head);
    assert.ok(!writes.some((x) => x.startsWith(`push ${TIP}:`)));
    await w.db.close();
  });
}

test("a blocker a full review asked for found in the newer commits keeps the approved version from landing only once the branch is back at it", async () => {
  for (const back of [false, true]) {
    const w = await carWorld(2);
    await push(w);
    await command(w, 2, REVIEW_AND_MERGE);
    await blockerPlanned(w, "full");
    await recheckItem(w.db, PR, at(4), "recheck");
    assert.equal((await row(w)).mergeRiding?.head, headOf(1), "it judges another version");
    if (back) await goBack(w, 5);
    const { writes } = await pass(w, true, back ? headOf(1) : NEW);
    assert.equal(writes.some((x) => x.startsWith(`push ${TIP}:`)), !back);
    await w.db.close();
  }
});

test("work and a full review asked for on the newer commits leave the approved version in its car", async () => {
  const w = await carWorld(2);
  await push(w);
  await command(w, 4, REVIEW_AND_MERGE);
  await command(w, 5, DO);
  assert.equal((await row(w)).mergeRiding?.head, headOf(1));
  await w.db.close();
});

test("a question a runner answers leaves the approved version landing, and is answered to the end", async () => {
  const w = await carWorld(2);
  await push(w);
  await command(w, 4, { word: "do", instructions: "why this flag?", form: "read-only" });
  await w.db.prepare("UPDATE tasks SET state = 'running' WHERE number = 1 AND kind = 'do'").run();
  await recheckItem(w.db, PR, at(5), "recheck");
  assert.deepEqual([(await row(w)).state, (await row(w)).mergeRiding?.head], ["working", headOf(1)]);
  const { writes } = await pass(w, true);
  assert.ok(writes.some((x) => x.startsWith(`push ${TIP}:`)));
  assert.deepEqual([(await row(w)).mergeLanded?.head, await w.rows("SELECT state FROM tasks WHERE number = 1 AND kind = 'do'")], [headOf(1), [{ state: "running" }]]);
  await w.db.close();
});

test("the PR's own CI failing at the newer commits leaves the approved version landing; failing at that version again takes it out", async () => {
  for (const head of [NEW, headOf(1)]) {
    const w = await carWorld(2);
    await push(w);
    if (head !== NEW) await mirrorAt(w, head);
    await w.db.prepare("UPDATE item_state SET accepted_head = ? WHERE number = 1").run(head);
    await w.db.prepare("UPDATE pr_checks SET overall = 'failure', checks = ? WHERE repo = 'app' AND number = 1").run(JSON.stringify([{ name: "test", state: "failure" }]));
    await w.db.prepare("UPDATE tasks SET state = 'done', outcome = 'replied', result = '{\"accepted\":true}', ended_at = ? WHERE number = 1 AND scope = 'delta'").run(at(2));
    // The log names a test, and its run is no pull request run: the failure is the PR's own.
    await savePrHeadFailures(w.db, { repo: "app", headSha: head, state: "read", keys: { test: { steps: [], tests: ["parses_flag"], summary: null, bad: null, runId: null, run: null } }, reason: null, readAt: at(4) });
    await recheckItem(w.db, PR, at(5), "recheck");
    if (head === NEW) assert.equal((await w.rows("SELECT id FROM tasks WHERE number = 1 AND kind = 'ci-fix' AND state = 'queued'")).length, 1, "the newer commits get their CI fix meanwhile");
    const { writes } = await pass(w, true, head);
    assert.equal(writes.some((x) => x.startsWith(`push ${TIP}:`)), head === NEW);
    await w.db.close();
  }
});

test("content the automatic rule leaves to a person keeps the approved version from landing only once the branch is back at it", async () => {
  for (const head of [NEW, headOf(1)]) {
    const w = await carWorld(2);
    await w.db.prepare("UPDATE item_state SET approved_by = ?, started_by = ? WHERE number = 1").run(AUTO_RULE, AUTO_RULE);
    forgetFactsCaches();
    await push(w);
    assert.equal((await row(w)).mergeRiding?.head, headOf(1));
    // The check reads the heads again, with rules or workflows that now find something.
    forgetFactsCaches();
    installFactsDeps({ sensitive: async () => ({ reasons: ["changes the README"], mergeBase: "b".repeat(40) }) });
    await mirrorAt(w, head);
    await w.db.prepare("UPDATE item_state SET accepted_head = ? WHERE number = 1").run(head);
    await recheckItem(w.db, PR, at(5), "recheck");
    const { writes } = await pass(w, true, head);
    assert.equal(writes.some((x) => x.startsWith(`push ${TIP}:`)), head === NEW);
    await w.db.close();
  }
});

/** A world whose PR 1 the automatic rule approved; `check` is what a read of a head's content from GitHub gives, by head. */
async function ruleWorld(check: (head: string) => Awaited<ReturnType<SensitiveRead>>): Promise<World> {
  const w = await carWorld(2);
  await w.db.prepare("UPDATE item_state SET approved_by = ?, started_by = ? WHERE number = 1").run(AUTO_RULE, AUTO_RULE);
  forgetFactsCaches();
  installFactsDeps({ sensitive: async (_repo, _number, head) => check(head) });
  return w;
}
const answerOf = (head: string, reasons: string[], min: number, rules = sensitiveRules()) => ({ item: PR, answer: { head, base: "main", mergeBase: "b".repeat(40), rules, reasons, at: at(min) } });
const LIMITED = { diffError: "HTTP 403: API rate limit exceeded" };

test("a branch back at the riding version whose content check cannot be read again does not hold the car", async () => {
  let says: Awaited<ReturnType<SensitiveRead>> = { reasons: [], mergeBase: "b".repeat(40) };
  const w = await ruleWorld(() => says);
  await push(w);
  await recheckItem(w.db, PR, at(2), "recheck");
  assert.equal((await loadSensitive(w.db, [PR])).get("app#1")?.answer?.head, NEW, "the newer commits' answer took the place of the approved version's");
  says = LIMITED;
  forgetFactsCaches();
  await mirrorAt(w, headOf(1));
  await reduceItem(w.db, { item: PR, at: at(3), kind: "head-moved", head: headOf(1), own: false } as never);
  const back = await row(w);
  assert.deepEqual([back.mergeRiding?.head, back.mergePaused ?? null], [headOf(1), null], "it rides on, unpaused");
  const { writes } = await pass(w, true, headOf(1));
  assert.ok(writes.some((x) => x.startsWith(`push ${TIP}:`)), "it was queued on an answer with no reasons, and none is known since");
  await w.db.close();
});

test("an approved version whose content is known to need a person never lands after a push, whenever that was found", async () => {
  // Found before the push, by a process whose step did not go through; the newer commits have none of it.
  for (const rules of [sensitiveRules(), "earlier"]) {
    const w = await ruleWorld(() => ({ reasons: [], mergeBase: "b".repeat(40) }));
    await saveSensitive(w.db, [answerOf(headOf(1), ["changes the README"], 0, rules)]);
    await push(w);
    assert.equal((await row(w)).mergeRiding ?? null, null, "no ride starts");
    assert.equal((await pass(w, true)).writes.some((x) => x.startsWith(`push ${TIP}:`)), false);
    await w.db.close();
  }
  // Found while it rides, and the landing comes before the item's next step.
  const w = await ruleWorld(() => ({ reasons: [], mergeBase: "b".repeat(40) }));
  await push(w);
  assert.equal((await row(w)).mergeRiding?.head, headOf(1));
  await saveSensitive(w.db, [answerOf(headOf(1), ["changes the README"], 2), ]);
  await saveSensitive(w.db, [answerOf(NEW, [], 3)]);
  assert.equal((await pass(w, true)).writes.some((x) => x.startsWith(`push ${TIP}:`)), false, "the landing refuses it by itself");
  await recheckItem(w.db, PR, at(6), "recheck");
  assert.equal((await row(w)).mergeRiding ?? null, null);
  await w.db.close();
});

test("the reasons known of a riding version stay known whatever later heads are found to have", async () => {
  const w = await ruleWorld(() => ({ reasons: [], mergeBase: "b".repeat(40) }));
  await push(w);
  const next = "e".repeat(40), readme = ["changes the README"];
  const barred = async () => (await loadSensitive(w.db, [PR])).get("app#1")?.barred;
  for (const a of [answerOf(NEW, readme, 2), answerOf(headOf(1), readme, 2), answerOf(NEW, readme, 3)]) await saveSensitive(w.db, [a]);
  assert.deepEqual(await barred(), [headOf(1), NEW]);
  assert.equal((await pass(w, true)).writes.some((x) => x.startsWith(`push ${TIP}:`)), false, "the landing refuses it");
  await saveSensitive(w.db, [answerOf(next, [], 4)]);
  assert.deepEqual(await barred(), [headOf(1), NEW], "an answer about another head clears none");
  await mirrorAt(w, NEW);
  await saveSensitive(w.db, [answerOf(NEW, [], 5)]);
  assert.deepEqual(await barred(), [headOf(1)], "one with no reasons clears its own head");
  // The list is bounded, and the newest stay.
  const many = Array.from({ length: 25 }, (_, i) => `${i + 10}`.padEnd(40, "0"));
  for (const [i, h] of many.entries()) await saveSensitive(w.db, [answerOf(h, readme, 6 + i)]);
  assert.deepEqual(await barred(), many.slice(-20));
  await w.db.close();
});

test("only a read of the checks newer than the mirror's shows a push", async () => {
  for (const [read, rides] of [[at(-10), false], [at(10), true]] as const) {
    const w = await carWorld(2);
    await w.db.prepare("INSERT INTO item_reads (repo, number, synced_at) VALUES ('app', 1, ?) ON CONFLICT (repo, number) DO UPDATE SET synced_at = excluded.synced_at").run(at(0));
    await w.db.prepare("UPDATE pr_checks SET head_oid = ?, fetched_at = ? WHERE repo = 'app' AND number = 1").run(NEW, read);
    await recheckItem(w.db, PR, at(11), "recheck");
    assert.equal(!!(await row(w)).mergeRiding, rides);
    await w.db.close();
  }
});

test("a finding on the approved version keeps it from landing, also once work on the newer commits settled or resolved it", async () => {
  const w = await carWorld(2);
  await push(w);
  const leak = { id: "T1", isResolved: true, resolvedBy: { login: "maint" }, isOutdated: true, path: "a.rs", line: 3, head: { nodes: [{ id: "C1", author: { login: "maint", __typename: "User" }, createdAt: at(1), publishedAt: at(1), body: "this leaks the token", originalCommit: { oid: headOf(1) } }] }, tail: { nodes: [] } };
  const part = { n: 1, source: "outside", title: "x", detail: "x", blocking: false, state: "fixed", fixedAt: NEW, outside: { id: "T1", kind: "thread", login: "maint", access: "write", url: null, at: at(1) } };
  await w.db.prepare("UPDATE item_state SET parts = ? WHERE number = 1").run(JSON.stringify([part]));
  const { events, writes } = await pass(w, true, NEW, { threads: new Map([[1, [leak]]]) });
  assert.ok(!writes.some((x) => x.startsWith(`push ${TIP}:`)));
  assert.deepEqual(events.filter((e) => e.kind === "left-car").map((e) => e.item.number), [1]);
  await w.db.close();
});

test("a PR closed after its approved version landed gets the post-merge review of that version, which counts toward the daily limit", async () => {
  const w = await carWorld(2);
  await push(w);
  await pass(w, true);
  assert.equal(await countMerges(w.db, { since: "2026-01-01T00:00:00.000Z" }), 2);
  await w.db.prepare("INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, pushed_head, created_at, ended_at) VALUES ('app', 1, 'fix', NULL, 1, '{}', 'h0', 'done', 'pushed', ?, ?, ?)").run(headOf(1), at(-5), at(-4));
  await w.db.prepare("UPDATE items SET state = 'CLOSED' WHERE number = 1").run();
  await reduceItem(w.db, { item: PR, at: at(20), kind: "closed" } as never);
  const landed = (await row(w)).mergeLanded!;
  assert.deepEqual((await w.rows("SELECT head_at_start, trigger FROM tasks WHERE number = 1 AND scope = 'post-merge'")).map((t) => [t.head_at_start, JSON.parse(t.trigger as string).landed]), [[landed.sha, headOf(1)]]);
  await w.db.close();
});

test("a PR closed with a command after its approved version landed has that version's post-merge review and follow-ups, none of the newer commits", async () => {
  const w = await carWorld(2);
  const part = (n: number, title: string, state: string, more: object = {}) => ({ n, title, detail: title, source: "review", blocking: false, severity: "medium", file: `${n}.rs`, line: 1, state, ...more });
  const setParts = (parts: object[]) => w.db.prepare("UPDATE item_state SET parts = ? WHERE number = 1").run(JSON.stringify(parts));
  const task = (kind: string, head: string, pushed: string | null, min: number, title: string) =>
    w.db.prepare("INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, result, pushed_head, created_at, ended_at) VALUES ('app', 1, ?, NULL, 1, '{}', ?, 'done', 'pushed', ?, ?, ?, ?)")
      .run(kind, head, JSON.stringify({ summary: "x", followUps: [{ title, body: title }] }), pushed, at(min), at(min));
  await setParts([part(1, "Cache the parsed theme", "listed")]);
  await task("fix", "h0", headOf(1), -5, "Split the loader module");
  await push(w);
  await setParts([part(1, "Cache the parsed theme", "fixed", { fixedAt: NEW }), part(2, "Bound the retry queue", "listed")]);
  await task("fix", NEW, "9".repeat(40), 3, "Document the retry queue");
  await pass(w, true);
  await command(w, 19, { word: "close" });
  assert.equal((await row(w)).approved, null);
  await w.db.prepare("UPDATE items SET state = 'CLOSED' WHERE number = 1").run();
  await reduceItem(w.db, { item: PR, at: at(20), kind: "closed" } as never);
  assert.equal((await w.rows("SELECT id FROM tasks WHERE number = 1 AND scope = 'post-merge'")).length, 1);
  const filed = (await w.rows("SELECT payload FROM effects WHERE kind = 'open-issue'")).map((e) => JSON.parse(e.payload as string).title as string);
  assert.deepEqual(filed.sort(), ["Cache the parsed theme", "Split the loader module"]);
  await w.db.close();
});

test("a PR whose author only took commits back is recorded merged: the landing holds everything its branch has", async () => {
  const w = await carWorld(2);
  await push(w);
  const { events } = await pass(w, true, NEW, { back: true });
  assert.deepEqual(events.filter((e) => e.kind === "merged").map((e) => e.item.number), [1, 2]);
  assert.deepEqual(await w.rows("SELECT number FROM merges ORDER BY number"), [{ number: 1 }, { number: 2 }]);
  assert.equal((await row(w)).state, "merged");
  await w.db.close();
});

test("a version that landed after its row lost the ride keeps its own approval, and the newer head's work is not its", async () => {
  const w = await carWorld(1);
  const before = await row(w);
  const landed = { head: headOf(1), sha: "s", base: "b", approved: { login: before.approved!.login, at: before.approved!.at }, since: at(7), now: NEW };
  assert.deepEqual(landedOf({ ...before, mergeRiding: null }, 1, landed, at(9)).approved, before.approved);
  const again = { ...before, mergeRiding: null, approved: { ...before.approved!, login: "ola", at: at(8), head: NEW } };
  const version = landedOf(again, 1, landed, at(9)), { approved, newer } = version;
  assert.deepEqual([approved?.login, approved?.head, newer], [before.approved!.login, headOf(1), [NEW]]);
  const task = (headAtStart: string, createdAt: string) => ({ pushedHead: null, headAtStart, result: null, createdAt });
  assert.ok(ofLanded(version, task(headOf(1), at(8))));
  assert.ok(!ofLanded(version, task("a head between the two", at(8))), "nor is the work on a head that came and went");
  assert.ok(ofLanded(version, task("an earlier fix under the same approval", at(6))));
  await w.db.close();
});

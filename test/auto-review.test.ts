// The automatic review (src/item/auto-review.ts): with Review on, a PR nobody started gets one review of AutoCraft's own when it
// becomes ready for review, if its author is a writer, a trusted user or a listed contributor. A stranger's PR is skipped, a draft
// waits until marked ready, the decision is kept once per PR, a later push gets no review, and a maintainer's `review` still runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setRepoSwitches } from "../src/data/control/index.ts";
import { ensureItemRow } from "../src/data/item/index.ts";
import { addTrustedUser } from "../src/data/access/trusted.ts";
import { autoReviewPlan } from "../src/item/auto-review.ts";
import { applyEvent } from "../src/item/reduce.ts";
import { reviewPost } from "../src/task/kinds/review.ts";
import { AUTO_REVIEW_KEY, AUTO_RULE, type Facts, type ItemEvent, type ItemRow } from "../src/item/contract.ts";
import type { Task, TaskResult } from "../src/task/contract.ts";
import { OPERATOR, world } from "./world-db.ts";

type W = Awaited<ReturnType<Awaited<ReturnType<typeof world>>["repo"]>>;

const ready = (w: W, n: number, kind: "opened" | "draft-changed", at = new Date().toISOString()) =>
  w.db.prepare("INSERT INTO item_events (repo, number, at, kind, event_key, state_after, line) VALUES ('app', ?, ?, ?, ?, 'idle', '')")
    .run(n, at, kind, kind === "opened" ? null : `draft:false:sha${n}`);
const decided = (w: W, n: number) =>
  w.db.prepare("INSERT INTO item_events (repo, number, at, kind, event_key, state_after, line) VALUES ('app', ?, ?, 'auto-review', ?, 'working', '')").run(n, new Date().toISOString(), AUTO_REVIEW_KEY);
const numbers = (p: { take: { item: { number: number } }[]; skip: { number: number }[] }) =>
  ({ take: p.take.map((c) => c.item.number).sort(), skip: p.skip.map((k) => k.number).sort() });

test("a ready PR by a writer, a trusted user or a listed contributor is reviewed once; a stranger's is skipped, a draft waits until ready", async () => {
  const w = await (await world()).repo();
  await setRepoSwitches(w.db, [{ repo: "app", on: false, switch: "merge" }], OPERATOR);
  await w.pr(1); // "regular": allowed on the Contributors list
  await w.pr(2, { author: "wren", authorId: 20 });
  await w.pr(3, { author: "tara", authorId: 30 });
  await w.pr(4, { author: "stranger", authorId: 40 });
  await w.pr(5, { author: "wren", authorId: 20 });
  await w.pr(6, { author: "wren", authorId: 20 });
  await w.db.prepare("UPDATE items SET is_draft = 1 WHERE repo = 'app' AND number = 5").run();
  await addTrustedUser(w.db, OPERATOR, { repo: "app", githubId: 30, login: "tara" });
  for (let n = 1; n <= 6; n++) await ensureItemRow(w.db, { repo: "app", number: n }, "pr", new Date().toISOString());
  for (const n of [1, 2, 3, 4, 5]) await ready(w, n, "opened");
  // PR 6 was opened before Review went on, and is never marked ready again: turning Review on reviews no PR already open.
  await ready(w, 6, "opened", "2020-01-01T00:00:00Z");

  const reads: string[] = [];
  const permission = async (_repo: string, login: string) => (reads.push(login), login === "wren" ? "write" : "read");
  assert.deepEqual(numbers(await autoReviewPlan(w.db, { permission })), { take: [1, 2, 3], skip: [4] });
  assert.deepEqual(reads.sort(), ["stranger", "wren"], "only authors neither trusted nor listed have their permission read, once each");

  // Each decision is kept: the PRs decided get no second one, whatever ready marks follow.
  for (const n of [1, 2, 3, 4]) await decided(w, n);
  await ready(w, 2, "draft-changed");
  assert.deepEqual(numbers(await autoReviewPlan(w.db, { permission })), { take: [], skip: [] });

  // The draft gets its review once marked ready.
  await w.db.prepare("UPDATE items SET is_draft = 0 WHERE repo = 'app' AND number = 5").run();
  await ready(w, 5, "draft-changed");
  assert.deepEqual(numbers(await autoReviewPlan(w.db, { permission })), { take: [5], skip: [] });

  // With Review off nothing is reviewed on its own.
  await setRepoSwitches(w.db, [{ repo: "app", on: false }], OPERATOR);
  assert.deepEqual(numbers(await autoReviewPlan(w.db, { permission })), { take: [], skip: [] });
});

const ITEM = { repo: "app", number: 2 };
const T = "2026-12-18T10:00:00.000Z";
const idle: ItemRow = {
  item: ITEM, kind: "pr", state: "idle", goal: null, fullReview: false, started: null, approved: null, acceptedHead: null, seenHead: null,
  weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, triesSince: null, wait: null,
  parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: T,
};
const facts = (review: Record<string, unknown> = {}) => ({
  kind: "pr", item: ITEM, now: T, github: { head: "h1", author: "wren" }, runner: { review: { ready: true } }, live: { pushing: null, readOnly: [] },
  review: { headAccepted: true, fullCovered: false, finalCovered: false, reviewDone: false, lastReviewTaskId: null, recommendation: null, recommendationTaskId: null, ...review },
}) as unknown as Facts;
const push = (head: string): ItemEvent => ({ item: ITEM, at: T, kind: "head-moved", head, own: false, pusher: "wren" });

test("the automatic review is AutoCraft's own goal review; a push after it releases the PR, and a maintainer's review still runs", () => {
  const taken = applyEvent(idle, { item: ITEM, at: T, key: AUTO_REVIEW_KEY, kind: "auto-review" }, { facts: facts() });
  assert.equal(taken.goal, "review");
  assert.equal(taken.started?.login, AUTO_RULE, "started by AutoCraft's own actor, so the switches gate it as automatic work");
  assert.equal(taken.approved, null, "nothing is approved for merge");
  assert.equal(applyEvent(idle, { item: ITEM, at: T, key: AUTO_REVIEW_KEY, kind: "auto-review", skipped: "author" }, { facts: facts() }).goal, null, "a skip starts nothing");

  assert.equal(applyEvent(taken, push("h2"), { facts: facts() }).goal, "review", "a push before the review ended: the one review reads the new head");
  const released = applyEvent(taken, push("h2"), { facts: facts({ recommendationTaskId: 9, fullHeads: ["h1"] }) });
  assert.equal(released.goal, null, "a push after the review gets no automatic review");
  assert.equal(released.started, null);

  const mira = { login: "mira", at: T, via: "github" as const };
  const asked = applyEvent(released, { item: ITEM, at: T, key: "comment:9", kind: "command", by: mira, commands: [{ word: "review" }], text: "review" } as ItemEvent);
  assert.equal(asked.goal, "review");
  assert.equal(asked.started?.login, "mira", "a maintainer's review is theirs");
});

test("the automatic review's post says later pushes are reviewed on request, before its recommendation", () => {
  const task = { id: 3, item: ITEM, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "abcdef1234" } as unknown as Task;
  const r = { summary: "Looks right.", findings: [], recommendation: { text: "merge after CI passes.", commands: [{ word: "merge", fullReview: false }] } } as unknown as TaskResult;
  const standing = { goal: "review" as const, started: { login: AUTO_RULE, at: T, via: "auto" as const }, approved: null };
  const post = reviewPost(task, r, { ...standing, autoReview: { mention: "craftbot" } });
  const lines = post.trim().split("\n").filter(Boolean);
  assert.match(lines.at(-1)!, /^Recommendation:/, "the recommendation stays last");
  assert.equal(lines.at(-2), "Later pushes are reviewed when a maintainer comments `@craftbot review`.");
  assert.match(lines.at(-3)!, /^Reviewed at/);
  assert.doesNotMatch(reviewPost(task, r, standing), /Later pushes/, "a review a person asked for has no such line");
});

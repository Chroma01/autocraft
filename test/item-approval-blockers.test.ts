// Approval plans the listed blocking parts of an item (the reducer's applyIntent): a blocker the review found before the approval
// is planned when the approval comes, so the fix runs before the merge. Deliberate demotions and drops stay, and a re-approval adds
// nothing. Pure: no store, the event applied to a row.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AUTO_RULE, type Facts, type ItemEvent, type ItemRow, type Part } from "../src/item/contract.ts";
import { applyEvent } from "../src/item/reduce.ts";

const T0 = "2026-11-29T10:00:00.000Z";
const MIRA = { login: "mira", at: T0, via: "github" as const };
const ITEM = { repo: "acme/widget", number: 7 };

function row(parts: Part[], over: Partial<ItemRow> = {}): ItemRow {
  return {
    item: ITEM, kind: "pr", state: "idle", goal: "review", fullReview: false, started: null, approved: null, acceptedHead: "aaa1111", seenHead: null,
    weight: 5, parts, authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, triesSince: null, wait: null,
    parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: T0, ...over,
  };
}

const part = (n: number, over: Partial<Part> = {}): Part => ({ n, title: `Part ${n}`, source: "review", blocking: false, state: "listed", ...over });

/** The row after a person's `merge` command (the approval a merge command gives). */
const mergeBy = (r: ItemRow, by = MIRA): ItemRow => applyEvent(r, { item: ITEM, at: T0, kind: "command", by, commands: [{ word: "merge", fullReview: false }], text: "merge" } as ItemEvent);

const stateOf = (r: ItemRow, n: number): string | undefined => r.parts.find((p) => p.n === n)?.state;

test("a blocking part listed before the approval is planned when a person's merge approves the item; the others stay listed", () => {
  const r = mergeBy(row([part(1, { blocking: true, title: "Regression: drops the last row" }), part(2, { title: "Rename the helper" })]));
  assert.equal(r.approved?.login, MIRA.login);
  assert.equal(stateOf(r, 1), "planned", "the known regression is fixed before the merge");
  assert.equal(stateOf(r, 2), "listed", "a non-blocking part is still a follow-up");
});

test("a blocking part at a placement stays listed (it goes upstream), and so does one whose fix failed twice", () => {
  const placed = part(1, { blocking: true, placement: { upstream: "acme/core", issueIn: "upstream" } as Part["placement"] });
  const twice = part(2, { blocking: true, checkFailed: 2 });
  const r = mergeBy(row([placed, twice]));
  assert.equal(stateOf(r, 1), "listed");
  assert.equal(stateOf(r, 2), "listed");
});

test("a dropped blocking part stays dropped through the approval", () => {
  const r = mergeBy(row([part(1, { blocking: true, state: "dropped" })]));
  assert.equal(stateOf(r, 1), "dropped");
});

test("a rule approval keeps a stop part listed for the person's answer, and a person's merge keeps it too (Merge as is)", () => {
  const stop = part(1, { blocking: true, stop: "regression" as Part["stop"] });
  const plain = part(2, { blocking: true });
  // The automatic rule approved the item: the stop part waits for a person, the plain blocker is fixed before the merge.
  const ruled = row([stop, plain], { goal: "merge", approved: { login: AUTO_RULE, at: T0, via: "auto" }, started: { login: AUTO_RULE, at: T0, via: "auto" } });
  // "Merge as is": a person's merge answers the rule's question; the approval moves to the person and changes no part's state.
  const answered = mergeBy(ruled);
  assert.equal(answered.approved?.login, MIRA.login);
  assert.equal(stateOf(answered, 1), "listed", "the deliberate demotion stays");
  assert.equal(stateOf(answered, 2), "listed", "nothing is planned again on a re-approval");
});

test("planning at the approval happens once: a second merge plans nothing more and changes no state", () => {
  const once = mergeBy(row([part(1, { blocking: true })]));
  const again = mergeBy(once);
  assert.deepEqual(again.parts, once.parts);
});

test("an approval of a review-goal issue (not a pull request) plans nothing", () => {
  const issue = row([part(1, { blocking: true })], { kind: "issue" });
  const r = applyEvent(issue, { item: ITEM, at: T0, kind: "command", by: MIRA, commands: [{ word: "merge", fullReview: false }], text: "merge" } as ItemEvent);
  assert.equal(stateOf(r, 1), "listed");
});

test("the automatic rule's approval plans a plain blocker found before it, and leaves a stop part listed for a person", () => {
  // A rule start: the runner can review the item now (ruleTakesUp), so the rule starts it and gives its approval at once.
  const facts = { kind: "pr", github: { head: "h1" }, runner: { review: { ready: true } } } as unknown as Facts;
  const auto = { item: ITEM, at: T0, key: "auto-eligible:h1", kind: "auto-eligible" } as ItemEvent;
  const idle = row([part(1, { blocking: true }), part(2, { blocking: true, stop: "regression" as Part["stop"] })], { goal: null });
  const r = applyEvent(idle, auto, { facts });
  assert.equal(r.approved?.login, AUTO_RULE, "the rule approved the item");
  assert.equal(stateOf(r, 1), "planned", "the plain blocker is fixed before the merge");
  assert.equal(stateOf(r, 2), "listed", "a stop part waits for a person's answer, as addFindings leaves it");
});

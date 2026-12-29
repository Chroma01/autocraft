// What a repair batch member's row does with the events that reach it (src/item/reduce.ts repairStands, commandIntent) and what its
// batch's pull request takes over from it (src/repair/step.ts partsOf).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { By, Facts, ItemEvent, ItemRow, Part, Question } from "../src/item/contract.ts";
import { applyIntent } from "../src/item/reduce.ts";
import { partsOf, waitsFor } from "../src/repair/step.ts";
import { addInbox, ensureItemRow, removeInboxEvents, writeItemRow } from "../src/data/item/index.ts";
import { batchRowOf } from "../src/data/repair/index.ts";
import { testDatabase } from "./test-db.ts";

const T0 = "2026-12-01T08:00:00.000Z", COMMENT = "2026-12-01T08:00:00.000Z", PROCESSED = "2026-12-01T08:07:00.000Z";
const item = { repo: "org/app", number: 4 };
const by = (login: string, at: string): By => ({ login, at, via: "github" });

function row(patch: Partial<ItemRow> = {}): ItemRow {
  return {
    item, kind: "pr", state: "asking", goal: "merge", fullReview: false, started: by("amy", T0), approved: by("amy", T0), acceptedHead: null, seenHead: null, weight: 5,
    parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, triesSince: T0, wait: null,
    parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 0, updatedAt: T0, ...patch,
  };
}
const member = (r: ItemRow): ItemRow => ({ ...r, repair: { kind: "member", head: "", at: COMMENT, by: by("amy", T0), batch: null, pr: null, asked: null } });
const part = (n: number, patch: Partial<Part> = {}): Part => ({ n, title: `part ${n}`, source: "review", blocking: true, state: "planned", ...patch });

test("`batch and fix` in a comment older than its processing keeps the tries the question that is given back relies on", () => {
  const event: ItemEvent = { kind: "command", item, at: PROCESSED, key: "c1", by: by("bob", COMMENT), text: "batch and fix", commands: [{ word: "batch-and-fix" }] };
  const out = applyIntent(row({ triesSince: "2026-11-30T08:00:00.000Z" }), event, { facts: null }).row;
  assert.equal(out.repair?.kind, "member");
  assert.equal(out.triesSince, "2026-11-30T08:00:00.000Z");
  assert.equal(out.approved?.login, "bob", "the sender approves, whoever approved before");
});

test("a yes to a proposed `batch and fix` puts the pull request into the batch and keeps it there", () => {
  const q: Question = {
    id: 7, item, kind: "recommendation", text: "batch and fix?", recommendation: [{ word: "batch-and-fix" }], options: [],
    cause: { kind: "recommendation", head: null, taskId: null, proposal: { from: "bob", via: "github" } }, taskId: null, askedAt: T0, inbox: ["bob"], state: "open",
  };
  const facts = { kind: "pr", item, question: q, github: { head: null }, review: {}, links: {}, merge: {}, live: { pushing: null, readOnly: [] } } as unknown as Facts;
  const event: ItemEvent = { kind: "answer", item, at: PROCESSED, key: "a1", by: by("bob", PROCESSED), questionId: 7, text: "yes", commands: [{ word: "yes" }], yes: true };
  const out = applyIntent(row({ approved: null, started: null, goal: null }), event, { facts }).row;
  assert.equal(out.repair?.kind, "member");
  assert.equal(out.goal, "merge");
});

test("a merge answer keeps the member in its batch, a full review asked with the merge takes it out", () => {
  const plain: ItemEvent = { kind: "command", item, at: PROCESSED, key: "m1", by: by("bob", PROCESSED), text: "merge", commands: [{ word: "merge", fullReview: false }] };
  assert.equal(applyIntent(member(row()), plain, { facts: null }).row.repair?.kind, "member");
  const full: ItemEvent = { item, at: PROCESSED, key: "m2", kind: "command", by: by("bob", PROCESSED), text: "review and merge", commands: [{ word: "merge", fullReview: true }] };
  assert.equal(applyIntent(member(row()), full, { facts: null }).row.repair ?? null, null);
});

test("the batch's pull request takes the member's planned parts and the blockers that hold its merge, without the fresh check", () => {
  const r = row({
    parts: [
      part(1), part(2, { state: "listed", verify: { want: "accept", head: "h", by: "bob", at: T0, verdict: "confirmed" } }), part(3, { state: "listed", stop: "regression" }),
      part(4, { state: "listed", stop: "regression", accepted: { login: "bob", at: T0 } }), part(5, { state: "listed", blocking: false }),
    ],
  });
  const out = partsOf([r]);
  assert.deepEqual(out.map((p) => p.n), [1, 2, 3]);
  assert.ok(out.every((p) => p.state === "planned" && p.verify === undefined));
  assert.deepEqual(out.map((p) => p.title), ["#4: part 1", "#4: part 2", "#4: part 3"]);
});

test("the listed blockers a batch's pull request took over are marked as the batch's while it holds the member, and unmarked when it gives the member back", () => {
  const blocker = part(2, { state: "listed", verify: { want: "accept", head: "h", by: "bob", at: T0, verdict: "confirmed" } });
  const start = { ...member(row({ parts: [part(1), blocker, part(3, { state: "listed", blocking: false })] })) };
  const held: ItemEvent = { kind: "repair-held", item, at: PROCESSED, key: "h1", batch: 7, from: null, head: "", pr: 9, carried: [2, 3] };
  const told = applyIntent(start, held, { facts: null }).row;
  assert.deepEqual(told.parts.map((p) => p.inBatch), [undefined, 7, undefined], "only the part that holds the merge is the batch's");
  const ended: ItemEvent = { kind: "repair-ended", item, at: PROCESSED, key: "e1", batch: 7, head: "", why: "it could not be repaired" };
  assert.ok(applyIntent(told, ended, { facts: null }).row.parts.every((p) => p.inBatch === undefined));
  assert.ok(partsOf([told]).every((p) => p.inBatch === undefined), "the batch's own part carries no mark");
});

test("a batch's pull request whose row holds no batch is told from one whose `repair-opened` is not applied yet, however long ago it opened", async () => {
  const t = await testDatabase();
  try {
    const db = await t.open({ app: true });
    const pr = { repo: "org/app", number: 9 };
    const opened: ItemEvent = { kind: "repair-opened", item: pr, at: T0, key: "repair-opened:3", batch: 3, head: "h", members: [4], by: by("amy", T0), fullReview: false, weight: 5, parts: [] };
    await addInbox(db, [opened], T0, T0);
    assert.equal(await batchRowOf(db, pr, 3), "opening", "its event waits in the inbox");
    await db.run(db.k.updateTable("main.item_event_inbox").set({ failed_at: T0 }));
    assert.equal(await batchRowOf(db, pr, 3), "failed", "the reducer gave up on it: no wait");
    await removeInboxEvents(db, [opened]);
    const r = await ensureItemRow(db, pr, "pr", T0);
    assert.equal(await batchRowOf(db, pr, 3), "unbatched", "reopened: the row holds no batch");
    assert.ok(await writeItemRow(db, { ...r, state: "merged", repair: { kind: "batch", id: 3, members: [4] } }, r.version));
    assert.equal(await batchRowOf(db, pr, 3), "ended", "merged before the mirror shows it");
  } finally {
    await t.close();
  }
});

test("a member retargeted off the default branch without a new commit leaves its batch; a retarget onto it does not", () => {
  const facts = { kind: "pr", item, github: { head: null, defaultBranch: "main" }, review: {}, links: {}, merge: {}, live: { pushing: null, readOnly: [] } } as unknown as Facts;
  const retarget = (base: string): ItemEvent => ({ kind: "base-changed", item, at: PROCESSED, key: `b:${base}`, base });
  assert.equal(applyIntent(member(row()), retarget("release"), { facts }).row.repair ?? null, null);
  assert.equal(applyIntent(member(row()), retarget("main"), { facts }).row.repair?.kind, "member");
});

test("a pull request that waits for another that has not landed stays out of a batch, whichever way its text or head says it", () => {
  const link = (state: "open" | "merged" | "closed" | "unknown", source: "body" | "manifest" | "after", hold?: true) =>
    ({ item: { repo: "org/other", number: 12 }, source, state, pin: null, head: null, atHead: false, repinRan: false, ...(hold ? { hold } : {}) });
  const facts = (...waitsOn: ReturnType<typeof link>[]) => ({ kind: "pr", item, links: { waitsOn } }) as unknown as Facts;
  assert.match(waitsFor(facts(link("open", "body", true)))!, /org\/other#12/, "a line of its own: Depends on");
  assert.match(waitsFor(facts(link("open", "body")))!, /org\/other#12/, "a sentence that says it needs one");
  assert.ok(waitsFor(facts(link("closed", "manifest"))), "a pin its head has on one");
  assert.equal(waitsFor(facts(link("merged", "body"))), null, "one that landed");
  assert.equal(waitsFor(facts(link("unknown", "body"))), null);
  assert.equal(waitsFor(facts()), null);
});

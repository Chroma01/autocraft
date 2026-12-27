// The standing yes (src/item/standing.ts): on a PR a person approved for merge AutoCraft takes its own recommendation, within limits,
// and hands everything the approval did not cover to a person.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureItemRow, insertQuestion, loadItemRow, loadQuestion, writeItemRow } from "../src/data/item/index.ts";
import { AUTO_RULE, changedSinceApproval, type Cause, type Facts, type ItemKey, type ItemRow, type PrFacts, type Question } from "../src/item/contract.ts";
import { emitStandingAnswers, standingAnswer, STANDING_ANSWERS_MAX } from "../src/item/standing.ts";
import type { Command } from "../src/commands/contract.ts";
import { itemEvents } from "../src/dash/api/v2/events.ts";
import { coreOn } from "./helpers/core.ts";
import { world } from "./world-db.ts";

const NOW = "2026-11-29T10:00:00.000Z";
const ITEM: ItemKey = { repo: "app", number: 1 };
const MIRA = { login: "mira", at: "2026-11-29T09:00:00.000Z", via: "github" as const };
const MERGE: Command = { word: "merge", fullReview: false };
const KEEP: Command = { word: "answer", instructions: "Keep both sides." };

const question = (cause: Partial<Cause>, recommendation: Command[], over: Partial<Question> = {}): Question => ({
  id: 9, item: ITEM, kind: "decision", text: "Which side?", recommendation, options: [], cause: { kind: "decision", head: "h1", taskId: 41, ...cause } as Cause,
  taskId: 41, askedAt: NOW, inbox: [], state: "open", ...over,
});
const facts = (q: Question, row: Partial<ItemRow> = {}, over: { github?: object; merge?: object } = {}): Facts => ({
  kind: "pr", item: ITEM, question: q, row: { goal: "merge", approved: MIRA, acceptedHead: "h1", parked: null, ...row },
  github: { state: "open", draft: false, head: "h1", ...over.github }, merge: { approverCanWrite: true, ...over.merge },
}) as unknown as PrFacts;
const taken = (q: Question, id: number): Question => ({ ...q, id, state: "answered", answer: { by: { login: "mira", at: NOW, via: "auto" }, text: "", commands: [] } });

test("on a PR a person approved, AutoCraft takes the work it recommends and leaves the merge to the approval", () => {
  assert.deepEqual(standingAnswer(facts(question({ rule: "regression" } as Partial<Cause>, [{ word: "fix", parts: [2] }, MERGE])), []), [{ word: "fix", parts: [2] }]);
  assert.deepEqual(standingAnswer(facts(question({}, [KEEP])), []), [{ ...KEEP, chosen: true }], "a task's own question, in words marked as a model's");
  assert.deepEqual(standingAnswer(facts(question({ kind: "failed-twice", task: "fix" } as Partial<Cause>, [])), []), [{ word: "yes" }]);
});

test("what the approval did not cover stays a person's", () => {
  const q = question({}, [KEEP]);
  const none = (f: Facts, why: string) => assert.equal(standingAnswer(f, []), null, why);
  none(facts(q, { approved: { ...MIRA, login: AUTO_RULE } }), "the automatic rule approved it");
  none(facts(q, { goal: "review" }), "no merge was asked for");
  none(facts(q, { acceptedHead: "h0" }), "commits nobody accepted");
  none(facts(q, {}, { github: { head: "h2" } }), "the question is about another head");
  none(facts(q, {}, { merge: { approverCanWrite: false } }), "the approver lost their access");
  none(facts(question({ rule: "regression" } as Partial<Cause>, [MERGE])), "a merge over a finding");
  none(facts(question({ rule: "review-objection" } as Partial<Cause>, [KEEP])), "a reviewer objects");
  none(facts(question({ kind: "cannot", rule: "protected-file" } as Partial<Cause>, [KEEP])), "only a person can");
  for (const c of [{ word: "close" }, { word: "hold" }, { word: "ask-author" }, { word: "drop", part: 1 }] as Command[]) none(facts(question({}, [c])), c.word);
  none(facts(question({}, [{ word: "answer", instructions: "Hold: wait until the other pull request is merged." }])), "an option that only waits");
});

test("a question that comes back reaches a person: the same kind once, any kind up to the limit, counted at one head", () => {
  const twice = question({ kind: "failed-twice", task: "fix" } as Partial<Cause>, []);
  assert.equal(standingAnswer(facts(twice), [taken(twice, 1)]), null, "the step got its second round");
  const own = question({}, [KEEP]);
  const before = Array.from({ length: STANDING_ANSWERS_MAX }, (_, i) => taken(own, i + 1));
  assert.notEqual(standingAnswer(facts(own), before.slice(1)), null);
  assert.equal(standingAnswer(facts(own), before), null);
  const elsewhere = before.map((x) => ({ ...x, cause: { ...x.cause, head: "h0" } as Cause }));
  assert.notEqual(standingAnswer(facts(own), elsewhere), null, "another head's answers do not count");
  // Dropped work names no head: its answer counts at the head it was given at.
  const dropped = question({ rule: "dropped-work", head: null } as Partial<Cause>, [{ word: "do", instructions: "rename it", form: "push" }]);
  const at = (head: string) => { const x = taken(dropped, 1); return [{ ...x, answer: { ...x.answer!, by: { ...x.answer!.by, head } } }]; };
  assert.equal(standingAnswer(facts(dropped), at("h1")), null);
  assert.notEqual(standingAnswer(facts(dropped), at("h0")), null);
});

test("a conflict merge that ran on an option AutoCraft took is reviewed before the merge", () => {
  const merged = { pushes: true, kind: "conflict" as const, state: "done" as const, pushedHead: "h2", createdAt: NOW, endedAt: NOW };
  assert.equal(changedSinceApproval({ approved: MIRA }, [{ ...merged, requestedBy: { ...MIRA, via: "auto" } }]), true);
  assert.equal(changedSinceApproval({ approved: MIRA }, [{ ...merged, requestedBy: MIRA }]), false);
});

test("the pass answers through the core: the part is planned, the approval and the head its person saw stay as they were, and a second pass sends nothing", async () => {
  const w = await (await world()).repo();
  await coreOn(w.db);
  for (const n of [1, 2]) {
    await w.pr(n, { head: `h${n}` });
    const item = { repo: "app", number: n };
    await ensureItemRow(w.db, item, "pr", NOW);
    const row = (await loadItemRow(w.db, item))!;
    const by = n === 1 ? { ...MIRA, head: "h0" } : { ...MIRA, login: AUTO_RULE, via: "auto" as const };
    await writeItemRow(w.db, {
      ...row, state: "asking", goal: "merge", started: by, approved: by, acceptedHead: `h${n}`, seenHead: "h0",
      parts: [{ n: 1, title: "Drops the last row", source: "review", blocking: true, state: "listed", stop: "regression" }],
    }, row.version);
  }
  const ask = async (n: number) => (await insertQuestion(w.db, {
    item: { repo: "app", number: n }, kind: "decision", text: "Fix first?", recommendation: [{ word: "fix", parts: [1] }, MERGE], options: [],
    cause: { kind: "decision", head: `h${n}`, taskId: null, rule: "regression" }, taskId: null, askedAt: NOW, inbox: ["mira"],
  })).id;
  const [person, rule] = [await ask(1), await ask(2)];

  assert.equal(await emitStandingAnswers(w.db, new Date().toISOString()), 1);
  const answered = await loadQuestion(w.db, person);
  assert.deepEqual([answered?.state, answered?.answer?.by.via], ["answered", "auto"]);
  assert.equal((await loadQuestion(w.db, rule))?.state, "open", "the automatic rule's approval is no person's");
  const row = (await loadItemRow(w.db, ITEM))!;
  assert.equal(row.parts[0]?.state, "planned");
  assert.deepEqual([row.approved?.login, row.approved?.head, row.seenHead], ["mira", "h0", "h0"], "nobody saw a newer head");
  const lines = await w.rows("SELECT actor, line FROM item_events WHERE number = 1 AND kind = 'answer'") as { actor: string | null; line: string }[];
  assert.equal(lines[0]?.actor ?? null, null, "the history shows AutoCraft's act, not the approver's");
  const shown = (await itemEvents(w.db, { user: { login: "op", role: "operator" }, inside: () => true } as never, ITEM, { before: null, limit: 50 })).entries.find((e) => e.kind === "said");
  assert.equal(shown?.kind === "said" && shown.actor, "AutoCraft");
  assert.equal(await emitStandingAnswers(w.db, new Date().toISOString()), 0);
});

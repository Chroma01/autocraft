// The standing yes (src/item/standing.ts): on a PR a person approved for merge AutoCraft takes its own recommendation, within limits,
// and hands everything the approval did not cover to a person.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureItemRow, insertQuestion, loadItemRow, loadQuestion, writeItemRow } from "../src/data/item/index.ts";
import { AUTO_RULE, askedByPerson, changedSinceApproval, type Cause, type Facts, type ItemKey, type ItemRow, type PrFacts, type Question } from "../src/item/contract.ts";
import type { Task } from "../src/task/contract.ts";
import { emitStandingAnswers, standingAnswer, STANDING_ANSWERS_MAX } from "../src/item/standing.ts";
import { sweep } from "../src/item/sweep.ts";
import { applyCommands } from "../src/commands/apply.ts";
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
  kind: "pr", item: ITEM, question: q, row: { item: ITEM, goal: "merge", approved: MIRA, acceptedHead: "h1", parked: null, parts: [{ n: 2, title: "Drops the last row", state: "listed" }], ...row },
  github: { state: "open", draft: false, head: "h1", ...over.github }, merge: { approverCanWrite: true, approverWriteKnown: true, ...over.merge },
}) as unknown as PrFacts;
const taken = (q: Question, id: number): Question => ({ ...q, id, state: "answered", answer: { by: { login: AUTO_RULE, at: NOW, via: "auto" }, text: "", commands: [] } });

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
  for (const instructions of ["Hold: wait until the other pull request is merged.", "Waiting for issue 12 to land.", "Holding off until the author replies.", "Closing it as superseded.", "Waited for the author.", "Stopped here and asked the author."])
    none(facts(question({}, [{ word: "answer", instructions }])), instructions);
  none(facts(q, {}, { merge: { approverWriteKnown: undefined } }), "no stored check says the approver may merge");
  none(facts(q, {}, { merge: { approverUnread: { login: "mira", failures: 3, at: NOW } } }), "the approver's access cannot be read");
});

test("it takes no work a person's own yes would be refused, or that only a person may decide", () => {
  const none = (f: Facts, why: string) => assert.equal(standingAnswer(f, []), null, why);
  const stacked = { github: { base: "feature", defaultBranch: "main" } };
  const updateAndFix: Command[] = [{ word: "update" }, { word: "fix", parts: [2] }];
  none(facts(question({}, updateAndFix), {}, stacked), "an update of a pull request into another branch");
  assert.deepEqual(standingAnswer(facts(question({}, updateAndFix), {}, { github: { base: "main", defaultBranch: "main" } }), []), updateAndFix);
  none(facts(question({}, [{ word: "fix", parts: [7] }])), "a part the item does not have");
  const outside = { n: 3, title: "A reviewer's note", state: "listed", outside: { id: "t1", login: "lee", url: null, at: NOW, text: "x" } };
  none(facts(question({}, [{ word: "fix", parts: [3] }]), { parts: [outside] } as Partial<ItemRow>), "an outside finding nobody confirmed");
  const confirmed = { ...outside, outside: { ...outside.outside, access: "write" } };
  assert.notEqual(standingAnswer(facts(question({}, [{ word: "fix", parts: [3] }]), { parts: [confirmed] } as Partial<ItemRow>), []), null, "one whose author has write access");
  // The words of dropped work are the person's, or an option they chose: the recommendation says which, and the answer keeps it.
  const rename: Command = { word: "do", instructions: "rename it", form: "push" };
  const dropped = (c: Command) => question({ rule: "dropped-work", head: null } as Partial<Cause>, [c]);
  assert.deepEqual(standingAnswer(facts(dropped(rename)), []), [rename]);
  assert.deepEqual(standingAnswer(facts(dropped({ ...rename, chosen: true })), []), [{ ...rename, chosen: true }]);
});

test("a question that comes back reaches a person: the same kind once, any kind up to the limit, counted at one head", () => {
  const twice = question({ kind: "failed-twice", task: "fix" } as Partial<Cause>, []);
  assert.equal(standingAnswer(facts(twice), [taken(twice, 1)]), null, "the step got its second round");
  const own = question({}, [KEEP]);
  const before = Array.from({ length: STANDING_ANSWERS_MAX }, (_, i) => taken(own, i + 1));
  assert.notEqual(standingAnswer(facts(own), before.slice(1)), null);
  assert.equal(standingAnswer(facts(own), before), null);
  assert.notEqual(standingAnswer(facts(own, { approved: { ...MIRA, at: "2026-11-29T11:00:00.000Z" } }), before), null, "a person who took the approval back and approved again decided anew");
  const elsewhere = before.map((x) => ({ ...x, cause: { ...x.cause, head: "h0" } as Cause }));
  assert.notEqual(standingAnswer(facts(own), elsewhere), null, "another head's answers do not count");
  const dropped = question({ rule: "dropped-work", head: null } as Partial<Cause>, [{ word: "do", instructions: "rename it", form: "push" }]);
  assert.equal(standingAnswer(facts(dropped), [taken(dropped, 1)]), null, "a question about no head counts at every head");
});

test("a conflict merge that ran on an option AutoCraft took is reviewed before the merge", () => {
  const merged = { pushes: true, kind: "conflict" as const, state: "done" as const, pushedHead: "h2", createdAt: NOW, endedAt: NOW };
  const own = { login: AUTO_RULE, at: NOW, via: "auto" as const };
  assert.equal(changedSinceApproval({ approved: MIRA }, [{ ...merged, requestedBy: own, trigger: { chose: "Keep both sides." } }]), true);
  assert.equal(changedSinceApproval({ approved: MIRA }, [{ ...merged, requestedBy: own, trigger: { update: "k" } }]), false, "a plain update it took changes nothing");
  assert.equal(changedSinceApproval({ approved: MIRA }, [{ ...merged, requestedBy: MIRA, trigger: { chose: "x" } }]), false);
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

  await w.db.run(w.db.k.deleteFrom("main.repo_permissions").where("login", "=", "mira"));
  assert.equal(await emitStandingAnswers(w.db, new Date().toISOString()), 0, "no stored check says the approver may merge");
  await w.db.run(w.db.k.insertInto("main.repo_permissions").values({ login: "mira", repo: "app", permission: "write", checked_at: new Date().toISOString() }));
  // Only what the sweep reads counts here: its re-runs would withdraw the made-up questions.
  const { asking } = await sweep(w.db, new Date().toISOString(), { recheckRound: async () => new Map() });
  assert.equal(await emitStandingAnswers(w.db, new Date().toISOString(), { asking }), 1, "on what the sweep read");
  const answered = await loadQuestion(w.db, person);
  assert.deepEqual([answered?.state, answered?.answer?.by.via, answered?.answer?.by.login], ["answered", "auto", AUTO_RULE], "no person's answer");
  assert.equal((await loadQuestion(w.db, rule))?.state, "open", "the automatic rule's approval is no person's");
  const row = (await loadItemRow(w.db, ITEM))!;
  assert.equal(row.parts[0]?.state, "planned");
  // The work of an answer is AutoCraft's own, and leaves the hold of work a person asked for; only sending that work again ends it.
  const dropped = [{ by: "mira", words: "rename it", why: "it failed", at: NOW }];
  const answer = (q: Question, commands: Command[]) => applyCommands({ ...row, droppedWork: dropped }, commands, { login: AUTO_RULE, at: NOW, via: "auto" },
    { question: q, head: "h1", live: { pushing: null, readOnly: [] }, author: "lee" } as unknown as Parameters<typeof applyCommands>[3]);
  const kept = answer(question({}, [KEEP]), [{ ...KEEP, chosen: true }]);
  assert.deepEqual([kept.tasks.length, kept.tasks.every((x) => !askedByPerson(x)), kept.row.droppedWork], [1, true, dropped]);
  assert.deepEqual(kept.tasks.map((x) => x.trigger.routeAs), ["fix"], "its work routes to the runners that take fix-ups, not only the approver's");
  // Neither does it end the wait a person set on other work, which a person's own answer does.
  const waits = { ...row, after: [{ repo: "app", number: 7 }] };
  const waiting = (login: string) => applyCommands(waits, [{ ...KEEP, chosen: true }], { login, at: NOW, via: login === AUTO_RULE ? "auto" : "github" },
    { question: question({}, [KEEP]), head: "h1", live: { pushing: null, readOnly: [] }, author: "lee", holds: [{ source: "after", item: { repo: "app", number: 7 } }] } as unknown as Parameters<typeof applyCommands>[3]);
  assert.deepEqual([waiting(AUTO_RULE).row.after, waiting("mira").row.after], [waits.after, undefined]);
  // A wait a person sets after AutoCraft's answer queued work takes that work back too, to start once the item has landed; their own queued work goes on.
  const queued = (requestedBy: Task["requestedBy"]) => ({ task: { id: 61, item: ITEM, kind: "do", scope: "push", pushes: true, instruction: "x", trigger: { chose: "Keep both sides." }, requestedBy } as unknown as Task, claimed: false });
  const waitFor = (requestedBy: Task["requestedBy"]) => applyCommands(row, [{ word: "after", on: [{ repo: "app", number: 7 }] }], MIRA,
    { question: null, head: "h1", live: { pushing: queued(requestedBy), readOnly: [] }, author: "lee", holds: [] } as unknown as Parameters<typeof applyCommands>[3]);
  const own = waitFor({ login: AUTO_RULE, at: NOW, via: "auto" }), persons = waitFor(MIRA);
  assert.deepEqual([own.cancel, own.row.requests.map((x) => [x.kind, x.trigger.chose, x.headAtStart])], [[61], [["do", "Keep both sides.", null]]]);
  assert.deepEqual([persons.cancel, persons.row.requests], [[], []]);
  const again = answer(question({ rule: "dropped-work", head: null } as Partial<Cause>, []), [{ word: "do", instructions: "rename it", form: "push", chosen: true }]);
  assert.deepEqual([again.tasks.map((x) => x.trigger.owed), again.row.droppedWork], [dropped, null], "the record moves to the task that runs the work again");
  const asker = { id: 41, item: ITEM, kind: "do", scope: "push", pushes: true, instruction: "rename it", trigger: {}, requestedBy: MIRA } as unknown as Task;
  for (const option of [{ ...KEEP, chosen: true }, { word: "do", instructions: "Rename it everywhere.", form: "push", chosen: true }, { word: "update" }] as Command[]) {
    const rerun = applyCommands(row, [option], { login: AUTO_RULE, at: NOW, via: "auto" },
      { question: question({}, [option]), asker, head: "h1", live: { pushing: null, readOnly: [] }, author: "lee" } as unknown as Parameters<typeof applyCommands>[3]);
    assert.deepEqual(rerun.tasks.map((x) => [askedByPerson(x), x.trigger.owed?.by, x.trigger.owed?.words]), [[false, "mira", "rename it"]], `work of theirs that asked a question stays theirs: ${option.word}`);
  }
  const after = applyCommands(row, [{ word: "update" }, { word: "do", instructions: "Then rename it.", form: "push", chosen: true }], { login: AUTO_RULE, at: NOW, via: "auto" },
    { question: question({}, []), asker, head: "h1", live: { pushing: null, readOnly: [] }, author: "lee" } as unknown as Parameters<typeof applyCommands>[3]);
  assert.deepEqual([...after.tasks, ...after.row.requests].map((x) => [x.kind, x.trigger.owed?.words]), [["conflict", undefined], ["do", "rename it"]], "the work after an update owes it, not the update");
  // An update beside a fix does not run the asker's work: its record stays on the row, and the merge keeps waiting for it.
  const beside = applyCommands({ ...row, droppedWork: dropped }, [{ word: "update" }, { word: "fix", parts: [1] }], { login: AUTO_RULE, at: NOW, via: "auto" },
    { question: question({}, []), asker, head: "h1", live: { pushing: null, readOnly: [] }, author: "lee" } as unknown as Parameters<typeof applyCommands>[3]);
  assert.deepEqual([[...beside.tasks, ...beside.row.requests].map((x) => [x.kind, x.trigger.owed]), beside.row.droppedWork], [[["conflict", undefined]], dropped]);
  // The asker's task ended by asking, so the row holds no record yet: the answer makes one, since nothing runs that work.
  const unrecorded = applyCommands(row, [{ word: "update" }, { word: "fix", parts: [1] }], { login: AUTO_RULE, at: NOW, via: "auto" },
    { question: question({}, []), asker, head: "h1", live: { pushing: null, readOnly: [] }, author: "lee" } as unknown as Parameters<typeof applyCommands>[3]);
  assert.deepEqual([[...unrecorded.tasks, ...unrecorded.row.requests].map((x) => x.trigger.owed), unrecorded.row.droppedWork?.map((d) => [d.by, d.words])], [[undefined], [["mira", "rename it"]]], "the merge keeps waiting for the work no task runs");
  // Try again of a task a chosen answer ran again is that answer: the task runs again with its own instruction and the option.
  const rerunning = { ...asker, instruction: "rename it\n\nmira chose the recommended option of the open question.", trigger: { chose: "Keep both sides.", asked: "Which side?" } } as unknown as Task;
  const tryAgain: Command = { word: "answer", instructions: "Keep both sides.", chosen: true };
  for (const login of [AUTO_RULE, "mira"]) {
    const again2 = applyCommands(row, [tryAgain], { login, at: NOW, via: login === AUTO_RULE ? "auto" : "github" },
      { question: question({ kind: "failed-twice", task: "do" } as Partial<Cause>, [tryAgain]), asker: rerunning, head: "h1", live: { pushing: null, readOnly: [] }, author: "lee" } as unknown as Parameters<typeof applyCommands>[3]);
    const task = [...again2.tasks, ...again2.row.requests][0];
    assert.deepEqual([task?.kind, task?.instruction?.startsWith("rename it"), task?.trigger.chose], ["do", true, "Keep both sides."], `the retry keeps the task's own instruction: ${login}`);
    assert.doesNotMatch(again2.line, /automatic merge rule/, `the history names AutoCraft for its own answer: ${login}`);
  }
  assert.deepEqual([row.approved?.login, row.approved?.head, row.seenHead], ["mira", "h0", "h0"], "nobody saw a newer head");
  const lines = await w.rows("SELECT actor, line FROM item_events WHERE number = 1 AND kind = 'answer'") as { actor: string | null; line: string }[];
  assert.equal(lines[0]?.actor ?? null, null, "the history shows AutoCraft's act, not the approver's");
  const shown = (await itemEvents(w.db, { user: { login: "op", role: "operator" }, inside: () => true } as never, ITEM, { before: null, limit: 50 })).entries.find((e) => e.kind === "said");
  assert.equal(shown?.kind === "said" && shown.actor, "AutoCraft");
  assert.equal(await emitStandingAnswers(w.db, new Date().toISOString()), 0);
});

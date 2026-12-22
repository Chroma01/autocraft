// Whose reviews count as outside findings (src/task/review/outside-access.ts), read live and from what is stored already.
import assert from "node:assert/strict";
import { test } from "node:test";
import { savePermissions } from "../src/data/access/index.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { insertListedOutside, insertTask, loadOutsideReads } from "../src/data/task/index.ts";
import type { Db } from "../src/db/index.ts";
import { queryDb } from "../src/db/query-db.ts";
import type { Part } from "../src/item/contract.ts";
import type { Querier } from "../src/mirror.ts";
import type { OutsidePart } from "../src/task/contract.ts";
import { freshOutside, listOutside, readOutside } from "../src/task/outside.ts";
import type { LivePr } from "../src/task/review/discussion.ts";
import { outsideAccess, writersDiscussion } from "../src/task/review/outside-access.ts";
import { testDatabase } from "./test-db.ts";

const item = { repo: "app", number: 7 };
const HEAD = "1".repeat(40);
const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 10, min)).toISOString();
type By = { login: string; __typename?: string };
const person = (login: string): By => ({ login, __typename: "User" });
const app = (login: string): By => ({ login, __typename: "Bot" });
const thread = (id: string, by: By, replies: By[] = [], association = "NONE") => ({
  id, isResolved: false, isOutdated: false, path: "src/a.rs", line: 3,
  head: { nodes: [{ id: `${id}c`, url: null as unknown as string, author: by, authorAssociation: association, createdAt: at(0), body: `Claim ${id}` }] },
  tail: { nodes: replies.map((r, i) => ({ id: `${id}r${i}`, author: r, authorAssociation: association, createdAt: at(30 + i), body: `Reply by ${r.login}` })) },
});
const review = (id: string, by: By) => ({ id, url: null as unknown as string, author: by, authorAssociation: "MEMBER", createdAt: at(0), body: `Claim ${id}`, state: "CHANGES_REQUESTED" });
const querier = (pr: LivePr) => ({ query: async () => ({ repository: { pullRequest: { headRefOid: HEAD, ...pr } } }) }) as unknown as Querier;

/** `mira` can write, `sam` can only read; nothing can read anyone else's permission. */
async function withDb(run: (db: Db) => Promise<void>): Promise<void> {
  const t = await testDatabase();
  try {
    const db = await t.open({ app: true });
    const checkedAt = new Date().toISOString();
    await savePermissions(db, [{ login: "mira", repo: item.repo, permission: "write", checkedAt }, { login: "sam", repo: item.repo, permission: "read", checkedAt }]);
    await run(db);
  } finally {
    await t.close();
  }
}

test("only a person with confirmed write access and a listed app raise outside findings, and only their replies reopen one", () => withDb(async (db) => {
  const pr: LivePr = {
    reviews: { nodes: [review("R-mira", person("mira")), review("R-sam", person("sam")), review("R-stranger", person("stranger"))] },
    reviewThreads: { nodes: [
      thread("mira", person("mira")), thread("sam", person("sam"), [], "MEMBER"), thread("stranger", person("stranger"), [person("mira")]),
      thread("listed", app("coderabbitai"), [person("sam"), app("other-reviewer")]), thread("other", app("other-reviewer")),
      thread("lookalike", person("coderabbitai")), thread("suffix", person("coderabbitai[bot]")),
    ] },
  };
  const read = async (p: LivePr) => { const r = await readOutside(db, querier(p), item, HEAD, at(60)); assert.ok(r.ok, "an unread permission fails no read"); return r.open; };
  const open = await read(pr);
  assert.deepEqual(open.map((f) => f.id).sort(), ["R-mira", "listed", "mira"]);
  assert.deepEqual((await loadOutsideReads(db, [item])).get("app#7")!.open!.map((f) => f.id).sort(), ["R-mira", "listed", "mira"], "the stored reading holds the same");

  // Settled at its own comment: a reply by someone without write access starts nothing, one by a writer does.
  const settled: Part[] = [{ n: 1, title: "t", source: "outside", blocking: false, state: "fixed", outside: { id: "listed", login: "coderabbitai[bot]", access: "app", url: null, at: at(0), text: "" } }];
  assert.ok(!freshOutside(open, settled).some((f) => f.id === "listed"));
  const answered = await read({ reviewThreads: { nodes: [thread("listed", app("coderabbitai"), [person("sam"), person("mira")])] } });
  assert.deepEqual(freshOutside(answered, settled).map((f) => f.id), ["listed"]);

  await writeSetting(db, "outside_review_apps", "[]");
  assert.deepEqual((await read(pr)).map((f) => f.id).sort(), ["R-mira", "mira"], "an empty list counts no app");
}));

test("a permission check that fails counts its author out and stops nothing; each login is checked once", () => withDb(async (db) => {
  const asked: string[] = [];
  const pr: LivePr = { reviewThreads: { nodes: [thread("a", person("Mira"), [person("mira")]), thread("b", person("lee")), thread("c", person("zoe"))] } };
  const access = await outsideAccess(db, item.repo, pr, () => false, async (_db, login) => {
    asked.push(login);
    if (login === "lee") throw new Error("GitHub did not answer");
    return login === "zoe" ? { kind: "unknown", why: "rate limit" } : { kind: "yes" };
  });
  assert.deepEqual(asked.sort(), ["lee", "mira", "zoe"]);
  assert.deepEqual(["Mira", "lee", "zoe"].map((l) => access(person(l))?.access ?? null), ["write", null, null]);
}));

test("a fix-up's discussion keeps only writers' words of the reviews and threads", () => withDb(async (db) => {
  const said = await writersDiscussion(db, item.repo, [
    { author: "sam", at: at(0), body: "Do it my way", kind: "review", state: "CHANGES_REQUESTED" },
    { author: "sam", at: at(1), body: "And here", kind: "thread", path: "src/a.rs", line: 3, replies: [{ author: "stranger", body: "Yes" }, { author: "mira", body: "Leave this as it is" }] },
    { author: "mira", at: at(2), body: "Rename it", kind: "review" },
  ]);
  assert.deepEqual(said.map((e) => [e.author, e.body, e.replies]), [["mira", "Leave this as it is", undefined], ["mira", "Rename it", undefined]]);
}));

test("a stored reading that does not say why its findings count, and a stored listing by someone without write access, count for nothing", () => withDb(async (db) => {
  const old = { id: "T1", at: at(0), kind: "thread", login: "mira", url: null };
  await queryDb(db).run(queryDb(db).k.insertInto("main.outside_reads").values({ repo: item.repo, number: item.number, head: HEAD, read_at: at(1), open: JSON.stringify([old]), failures: 0 }));
  assert.deepEqual((await loadOutsideReads(db, [item])).get("app#7")!.open, []);

  const task = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [], outsideOnly: true }, requestedBy: null, headAtStart: HEAD }, at(1));
  const listed = (["mira", "sam", "coderabbitai[bot]", "coderabbitai"]).map((login, i): OutsidePart => ({ id: `L${i}`, n: i + 1, kind: "thread", login, access: "write", url: null, at: at(0), text: "Claim" }));
  await insertListedOutside(db, task.id, item, listed, at(1));
  const never = async (): Promise<never> => { throw new Error("a listed task reads nothing"); };
  const again = await listOutside(db, task, { item: never, parts: never }, at(2));
  assert.deepEqual(again.parts.map((p) => p.login), ["mira", "coderabbitai[bot]"]);
}));

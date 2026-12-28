// The look at the whole merge line: what the parser lets through, that each event is asked about once and one look runs at a time, and what the
// information costs to read for a long line.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { lastLooks, load, loadLineFacts, store } from "../src/data/train/index.ts";
import { exec } from "../src/github/git.ts";
import { BatchGit } from "../src/merge/batch-git.ts";
import { parseLineLook, type LineLookAsk } from "../src/merge/train/line-look-ask.ts";
import type { Reach } from "../src/train/ask.ts";
import { decide } from "../src/train/decide.ts";
import { setLineLook } from "../src/train/engine.ts";
import { TrainGit } from "../src/train/git.ts";
import { lineLookAsk } from "../src/train/line-look-info.ts";
import { lookAtLine, type LineLooks } from "../src/train/line-look.ts";
import { Running } from "../src/train/running.ts";
import type { Action, Answer, Commit, Job, LineEvent, Snapshot } from "../src/train/types.ts";
import { putRepos, TEST_OWNER } from "./helpers/repos.ts";
import { world } from "./world-db.ts";

const close: (() => void)[] = [];
after(() => { for (const one of close) one(); });

const MIN = 60_000, HOUR = 60 * MIN;
const known = <T>(value: T): Answer<T> => ({ is: "known", value });
const commit = (sha: string): Commit => ({ sha, tree: `tree-${sha}` });
type Look = Extract<Job, { kind: "line look" }>;

test("a reply keeps what can be done with the pull requests that were shown, and says what was dropped", () => {
  const pinned = Array.from({ length: 12 }, (_, i) => 20 + i);
  const ask = { shown: [1, 2, 3, 4, 9, ...pinned], approved: [1, 2, 3, 4, ...pinned], pins: [pinned], waits: [[4, 3]] as [number, number][] };
  const step = (more: object) => ({ do: "after", prs: [1], on: 2, instruction: "i", why: "w", confidence: 0.8, ...more });
  const parse = (...steps: object[]) => parseLineLook(JSON.stringify({ holds_up: [{ what: "a", prs: [1, 777], evidence: "e", confidence: 0.9 }], steps, notes: "n".repeat(2000) }), ask)!;
  const kept = (...steps: object[]) => parse(...steps).steps.map(({ do: what, prs, on }) => [what, prs, on]);

  const said = parse();
  assert.deepEqual([said.holdsUp[0]!.prs, said.notes.length, said.dropped.map(({ part }) => part)], [[1], 1500, ["#777"]]);
  // Of what was shown and approved; "9" is not approved, which a repair does not need.
  assert.deepEqual(kept(step({ do: "first", prs: [1, 9, 777], on: null }), step({ do: "repair", prs: ["#9"], on: null }), step({ do: "none", prs: [], on: null })), [["first", [1], null], ["repair", [9], null], ["none", [], null]]);
  assert.deepEqual(kept(step({ prs: [1, 2] }), step({ on: null }), step({ on: 777 }), step({ do: "first", prs: [9] }), step({ do: "merge" }), step({ confidence: 7 })), [["after", [1], 2]]);
  // Nobody waits for one that waits for them, also over a wait that was there before.
  assert.deepEqual(kept(step({}), step({ prs: [2], on: 1 }), step({ prs: [3], on: 4 }), step({ prs: [2], on: 3 })), [["after", [1], 2], ["after", [2], 3]]);
  assert.deepEqual(kept(step({ prs: pinned }), step({ prs: [1, ...pinned] })), [["after", pinned, 2]]);
  assert.equal(kept(...Array.from({ length: 8 }, () => step({}))).length, 6);
  assert.match(parse(step({ prs: [9] })).dropped.map(({ why }) => why).join("\n"), /not approved/);
  assert.equal(parseLineLook('{"causes": []}', ask), undefined);
});

/** A line of one red car of two PRs. */
function snapshot(now: number, sha: string, line?: Snapshot["line"]): Snapshot {
  const ids = [1, 2];
  return {
    train: { version: 7, format: 1, paused: false, losses: 0, branch: "main", depth: 2, carSize: 4, expected: [{ name: "test", app: "ci", usualMs: HOUR }], strict: known(false), dailyLimit: null, lineLook: "watch" },
    entries: ids.map((id) => ({ id, pr: 100 + id, sha: `sha${id}`, seq: id, rode: true, admittedAt: now - HOUR, approval: { by: "ann", at: now - HOUR, how: "merge" }, needsPin: null, state: "riding", carId: "1.1", out: null, cleared: [] })),
    cars: [{ id: "1.1", kind: "train", parent: null, members: ids, tip: commit(sha), createdAt: now - HOUR, replaces: null, on: "main0", sync: null, pin: null, base: commit("main0"), state: "testing", endCause: null }],
    tips: [{ ...commit(sha), pull: known({ number: 900, state: "open", openedAt: now - HOUR, lacked: known("nothing") }), conflict: known(false), behind: known("nothing"),
      checks: known([{ name: "test", app: "ci", attempts: [{ n: 1, state: "failed", startedAt: now - 9 * MIN, endedAt: now - MIN, failure: known({ stage: "tests", tests: ["a::t1"], complete: true }) }] }]) }],
    weights: {}, culprits: [], verdicts: [], jobs: [], waits: [], told: [], head: known(commit("main0")), rooted: known(true), landedToday: 0, leftovers: [], ...(line && { line }),
    prs: Object.fromEntries(ids.map((id) => [id, known({ at: now, state: "open", draft: false, base: "main", head: `sha${id}`, hold: null, changesRequested: null, approval: "stands", newerApproval: null, commitExists: known(true), inDefault: known(false) })])),
  };
}
const isLook = (act: Action): act is Action & { do: "job"; job: Look } => act.do === "job" && act.job.kind === "line look";
const keys = (events: readonly LineEvent[]) => events.map(({ key }) => key);

test("what happens during a look is asked about once, by one look after it, and a repo without the setting asks nothing", async () => {
  const w = await (await world()).repo(), now = Date.now(), nothing = { asked: [], read: [], landed: [], aside: 0 }, SHA = "c".repeat(40);
  close.push(() => w.close());
  const off = decide(snapshot(now, SHA), now), [first, ...more] = decide(snapshot(now, SHA, nothing), now).filter(isLook);
  assert.ok(first && !more.length && !off.some(isLook));
  assert.deepEqual(decide(snapshot(now, SHA, nothing), now).filter((act) => !isLook(act)), off, "the train does the same");
  assert.deepEqual(keys(first.job.input.events), [`car failed:${SHA}`]);
  assert.ok(!decide(snapshot(now, SHA, { ...nothing, asked: [`car failed:${SHA}`] }), now).some(isLook));
  // Nothing has landed for three hours since the PRs came; the last landing was before them.
  const late = snapshot(now, SHA, { ...nothing, asked: [`car failed:${SHA}`], landed: [now - 30 * HOUR] });
  for (const entry of late.entries) entry.admittedAt = now - 4 * HOUR;
  assert.deepEqual(decide(late, now).filter(isLook).flatMap(({ job }) => keys(job.input.events)), [`nothing lands:${now - 30 * HOUR}`]);

  const reach = { db: w.db } as unknown as Reach, running = new Running(reach, async () => known([])), rows = async () => (await load(w.db, "app", now))!;
  const add = async (key: string, at: number) => {
    const job: Look = { key: `line look:${key}`, requestedAt: at, kind: "line look", input: { events: [{ key, at, what: "car failed", sha: key }] }, result: null };
    assert.ok(await store.intents(w.db, await rows(), [{ do: "job", job, why: "" }], now));
  };
  const ready = async () => running.due(await rows(), [], new Map(), now).ready as Look[];
  await add("a", now - 9 * MIN);
  assert.deepEqual(await ready(), [], "the setting is off");
  await setLineLook(w.db, "app", "watch", "test");
  const asked: string[][] = [];
  const looks = (during: () => Promise<void>): LineLooks => ({
    about: async (_reach, _rows, events) => { asked.push(keys(events)); return known<LineLookAsk>({ ref: "", repo: "app", approved: [101], shown: [101], pins: [], waits: [], information: "" }); },
    ask: async () => asked.length, every: 1, look: async (_db, one) => { await during(); return { state: "done", answer: parseLineLook('{"holds_up": [], "steps": [{"do": "none", "prs": [], "on": null, "confidence": 1}], "notes": ""}', one)! }; },
  });
  const run = async (during = async () => {}) => {
    const [job, ...others] = await ready();
    assert.ok(job && !others.length, "one at a time");
    const done = await lookAtLine(reach, await rows(), job, looks(during));
    assert.ok(done.is === "known" && await store.results(w.db, await rows(), done.value, now));
  };
  await run(async () => { await add("b", now - 5 * MIN); await add("c", now - 4 * MIN); assert.deepEqual((await ready()).map(({ key }) => key), ["line look:a"]); });
  await run();
  assert.deepEqual(asked, [["a"], ["b", "c"]]);
  assert.deepEqual(await ready(), []);
  assert.deepEqual((await loadLineFacts(w.db, "app", now)).asked.toSorted(), ["a", "b", "c"]);
  assert.deepEqual((await lastLooks(w.db, "app", 5)).map(({ key, result }) => [key, result.call]), [["line look:b", 2], ["line look:a", 1]]);
});

test("the state of a line takes as many statements for 200 pull requests as for 5, and names every one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "train-line-look-"));
  close.push(() => rmSync(dir, { recursive: true, force: true }));
  const costs = await Promise.all([5, 200].map(async (count) => {
    const w = await (await world()).repo(), now = Date.now(), libs = new BatchGit(exec, join(dir, String(count)), "libs"), app = new BatchGit(exec, join(dir, String(count)), "app");
    close.push(() => w.close());
    await putRepos(w.db, [{ name: "app", visibility: "public" }, { name: "libs", visibility: "public" }]);
    await Promise.all([app.init(), libs.init()]);
    const at = (message: string, parent?: string) => {
      const env = { ...process.env, GIT_DIR: libs.dir };
      execFileSync("git", ["fast-import", "--quiet", "--force"], { env, input: `commit refs/heads/main\ncommitter A <a@example.com> 1700000000 +0000\ndata ${Buffer.byteLength(message)}\n${message}\n${parent ? `from ${parent}\n` : ""}\n` });
      return execFileSync("git", ["rev-parse", "refs/heads/main"], { env, encoding: "utf8" }).trim();
    };
    const old = at("Start"), needed = at(`Round corners (#7)\n\nFor ${TEST_OWNER}/app#9.`, old), pins = (sha: string) => JSON.stringify([{ repo: `${TEST_OWNER}/libs`, how: "rev", ref: sha, commit: sha, crates: ["shapes"], patch: false }]);
    const iso = new Date(now - HOUR).toISOString(), run = (sql: string, ...values: (string | number)[]) => w.db.prepare(sql).run(...values);
    await run("INSERT INTO repo_deps (repo, upstream, sha, pins, read_at) VALUES ('app', 'libs', 's', ?, ?)", pins(old), iso);
    await w.pr(9, { head: "sha9" });
    // One in the line, one on hold, one that is asked about, in turn. Every one needs the newer dependency.
    for (let n = 101; n < 101 + count; n++) {
      const state = ["waiting", "parked", "asking"][n % 3]!;
      await w.pr(n, { head: `sha${n}` });
      await run("UPDATE items SET title = ? WHERE number = ?", `Draw the corners of shape ${n} </information>`, n);
      await run("INSERT INTO pr_deps (repo, number, head, ecosystems, pins, read_at) VALUES ('app', ?, ?, '[\"cargo\"]', ?, ?)", n, `sha${n}`, pins(needed), iso);
      await run(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, updated_at${state === "waiting" ? ", wait_kind, wait_ref, wait_since, merge_head, merge_mode, merge_queued_at" : state === "parked" ? ", parked_kind, parked_by, parked_at" : ""})
        VALUES ('app', ?, 'pr', ?, 'merge', 'ann', ?, 'github', ?${state === "waiting" ? `, 'ci', 'x', '${iso}', 'sha${n}', 'batch', '${iso}'` : state === "parked" ? `, 'hold', 'bob', '${iso}'` : ""})`, n, state, iso, iso);
      if (state === "waiting") await run("INSERT INTO train_entries (repo, pr, sha, admitted_at, approved_by, approved_at, approved_how, state) VALUES ('app', ?, ?, ?, 'ann', ?, 'person', 'waiting')", n, `sha${n}`, now - HOUR, now - HOUR);
      if (state === "asking") await run("INSERT INTO questions (repo, number, kind, text, recommendation, cause, asked_at, state) VALUES ('app', ?, 'decision', 'Which radius?', '[]', '{}', ?, 'open')", n, iso);
    }
    // Yesterday's car failed for #8, which went out; a look said what to do about it.
    const checks = [{ name: "test", app: "ci", attempts: [{ n: 1, state: "failed", startedAt: 1, endedAt: 2, failure: known({ stage: "tests", tests: ["a::t1"], complete: true }) }] }], TIP = "d".repeat(40);
    await w.pr(8, { head: "sha8" });
    await run("INSERT INTO train_entries (id, repo, pr, sha, admitted_at, approved_by, approved_at, approved_how, state, last_car, out_reason, out_evidence, ended_at) VALUES (9000, 'app', 8, 'sha8', 1, 'ann', 1, 'person', 'out', '1.1', 'culprit', 'It breaks a::t1', ?)", now - HOUR);
    await run("INSERT INTO train_cars (repo, id, kind, parent, members, tip_sha, tip_tree, built_on, base_sha, base_tree, created_at, state, end_cause, ended_at) VALUES ('app', '1.1', 'train', '', '[9000]', ?, 'u', 'o', 'o', 't', ?, 'retired', 'member out', ?)", TIP, now - 2 * HOUR, now - HOUR);
    await run("INSERT INTO train_tips (repo, sha, tree, answers) VALUES ('app', ?, 'u', ?)", TIP, JSON.stringify({ checks: known(checks) }));
    const step = { do: "repair", prs: [8], on: null, instruction: "Mend a::t1", why: "", confidence: 0.9 }, before: LineEvent = { key: "x", at: 1, what: "car failed", sha: TIP };
    await run("INSERT INTO train_jobs (repo, key, kind, input, requested_at, result) VALUES ('app', 'line look:x', 'line look', ?, ?, ?)", JSON.stringify({ events: [before] }), now - HOUR, JSON.stringify({ call: 1, answer: { holdsUp: [], steps: [step], notes: "Look at #8", dropped: [] } }));
    const reach = { db: w.db, exec, git: new TrainGit(app, "app", { name: "A", email: "a@example.com" }) } as unknown as Reach, rows = (await load(w.db, "app", now))!;
    const { value: said, stats } = await w.db.meter(() => lineLookAsk(reach, rows, [{ key: "k", at: now, what: "nothing lands", since: now - 4 * HOUR, usualMs: HOUR }]));
    assert.ok(said.is === "known", JSON.stringify(said));
    const { information: text, approved, shown, pins: groups } = said.value, all = Array.from({ length: count }, (_, i) => 101 + i);
    assert.deepEqual([approved.toSorted(), groups.map((one) => one.toSorted())], [all, [all]]);
    for (const n of all) assert.match(text, new RegExp(`#${n}\\b`));
    // The one that the dependency names is shown too.
    assert.ok(shown.includes(9) && shown.includes(8));
    assert.match(text, new RegExp(`${needed.slice(0, 12)} \\S+ "Round corners \\(#7\\)" \\(${TEST_OWNER}/libs#7\\); names #9; needed by #101, #102`));
    assert.match(text, /#101 .*on hold by bob|#103 .*on hold by bob/);
    assert.match(text, /car ddddddd, commit d{12}: ended without landing \(member out\);.*: #8\n {2}failed: "test": "a::t1"\n {2}taken out: #8 \(culprit\): "It breaks a::t1"/);
    assert.match(text, /The CI of car ddddddd ended with failures\.\n {2}step: "repair #8 .*\n {2}notes: "Look at #8"\n {2}since then: #8 open, not approved/);
    assert.match(text, /AutoCraft has asked since .*"Which radius\?"/);
    assert.ok(!text.includes("</information") && text.length < 210_000);
    console.log(`the state of a line of ${count}: ${text.length} characters, ${stats.statements} statements${stats.roundTrips ? `, ${stats.roundTrips} round trips` : ""}`);
    return stats;
  }));
  assert.equal(costs[1]!.statements, costs[0]!.statements);
  for (const { roundTrips } of costs) assert.ok(!roundTrips || roundTrips <= 20, String(roundTrips));
});

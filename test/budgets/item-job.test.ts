// The round trips of whole item and sweep jobs (src/runner/core-steps.ts itemStep, src/item/sweep.ts), over worlds that hold the
// cases that cost most: pull requests the automatic rule approved whose sensitive content this or no process has read, inbox rows of every
// kind beside due waits, and steps that stop tasks. A job makes the same round trips whatever the number of its items.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { AUTO_RULE, INFRA_RECHECK_MS, type Event } from "../../src/item/contract.ts";
import { FACTS_CHUNK } from "../../src/data/item/facts-query.ts";
import { addInbox } from "../../src/data/item/inbox.ts";
import { bindTaskSession, insertRun, insertSession, insertTask, moveTask } from "../../src/data/task/index.ts";
import { queueWorkspaceCall } from "../../src/build/workspace-call.ts";
import { createTask } from "../../src/build/tasks.ts";
import { LINT_STEP } from "../../src/task/build-check.ts";
import { drainInbox } from "../../src/item/events.ts";
import { forgetFactsCaches, installFactsDeps, shadowFacts } from "../../src/item/facts.ts";
import { sweep } from "../../src/item/sweep.ts";
import { codeVersion } from "../../src/runner/core-health.ts";
import { itemStep } from "../../src/runner/core-steps.ts";
import { addPr, item, range, settled } from "../helpers/core-cost.ts";
import { T0, T1, world, type World } from "../world-db.ts";
import { asJob, expectBudget, K } from "./budget.ts";

// The budget counts one way's statements: the shadow check loads the facts both ways and is left off here.
shadowFacts(null);

afterEach(() => { installFactsDeps({}); });

/** `most`: what the path takes today. A whole job may make 20 (the owner's limit), of which its heartbeats, claim and end take a few outside these paths. */
const holds = (name: string, trips: number, most: number): void => { if (trips) assert.ok(trips <= most, `${name}: ${trips} round trips at ${K} items, at most ${most}`); };

// Answers read from GitHub go with the round's write. This sweep has none, so storing them is the one round trip it makes more.
for (const stored of [true, false]) test(`a sweep in a new process of pull requests the automatic rule approved ${stored ? "uses the stored answers about" : "reads"} their content and takes no step of its own for each`, async () => {
  const { many } = await expectBudget(`sweep, ${stored ? "stored" : "unread"} content`, async (k) => {
    const w = await settled(k);
    await w.db.prepare("UPDATE item_state SET approved_by = ? WHERE repo = 'app'").run(AUTO_RULE);
    let read = 0;
    installFactsDeps({ sensitive: async () => { read++; return { reasons: [], mergeBase: "b".repeat(40) }; }, readHead: async () => ({ kind: "skip", why: "not read in this test" }), oneQuery: true });
    return {
      db: w.db, file: w.file,
      warm: async (on) => {
        for (let i = 0; i < 3; i++) await sweep(on, T1);
        if (!stored) await w.db.prepare("DELETE FROM sensitive_answers").run();
      },
      run: async (on) => {
        forgetFactsCaches();
        read = 0;
        const report = await sweep(on, T1);
        assert.equal(read, stored ? 0 : k, "a head is read once for all processes");
        assert.equal(report.checked, k, "the sweep re-runs every item");
        assert.deepEqual(report.corrected, [], "and corrects none");
      },
    };
  }, { perUnit: 0, chunk: FACTS_CHUNK });
  holds("sweep", many.roundTrips, stored ? 5 : 6);
});

/**
 * Open PR `n` with a fix that runs: a run and a session in a workspace, the model call bound to it, and the gate's lint build. Then
 * the PR closes, in the mirror.
 */
async function closedAtWork(w: World, n: number): Promise<void> {
  const head = `${n}`.padEnd(40, "a"), ref = item(n);
  await addPr(w, n, true);
  const task = await insertTask(w.db, { item: ref, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: head }, T0);
  await moveTask(w.db, task.id, ["queued"], { state: "running", at: T0 });
  const ws = String((await w.db.prepare("INSERT INTO workspaces (repo, base_sha, env_id, state, state_at, created_at, updated_at) VALUES ('app', ?, 'pods', 'ready', ?, ?, ?) RETURNING id").get(head, T0, T0, T0))!.id);
  const session = await insertSession(w.db, { item: ref, form: "push", workspaceId: ws, head, lastCallId: null, startedAt: T0 });
  await bindTaskSession(w.db, task.id, session.id);
  await insertRun(w.db, { taskId: task.id, try: 1, runner: { login: "mira", helper: null }, callId: null, workspaceId: ws, claimedAt: T0 });
  await queueWorkspaceCall(w.db, { workspaceId: Number(ws), promptId: "workspace.try", promptVersion: "1", model: "opus", tier: "top", effort: "medium", stdin: "x", timeoutSeconds: 600, maxTurns: 50, items: [ref] });
  await createTask(w.db, { step: LINT_STEP, repo: "app", number: n, headSha: head, baseSha: head, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: [{ name: "t", cmd: ["true"], network: "none", timeoutSec: 60 }] });
  await w.db.prepare("UPDATE items SET state = 'CLOSED', closed_at = ? WHERE repo = 'app' AND number = ?").run(T0, n);
  await w.db.prepare("UPDATE pr_checks SET state = 'CLOSED' WHERE repo = 'app' AND number = ?").run(n);
}
const closes = (nums: readonly number[]): Event[] => nums.map((n) => ({ item: item(n), at: T0, kind: "closed", by: "someone" }));
/** That each of the `k` closed PRs' work ended: its task, its call, its session with its workspace and its build. */
async function ended(w: World, k: number): Promise<void> {
  const n = async (from: string): Promise<number> => Number((await w.rows(`SELECT count(*) AS n FROM ${from}`))[0]!.n);
  assert.deepEqual(await Promise.all(["item_state WHERE state = 'closed'", "tasks WHERE state = 'cancelled'", "remote_calls WHERE state = 'failed'", "item_sessions WHERE state = 'ended'",
    "workspaces WHERE state = 'ended'", "build_tasks WHERE state = 'cancelled'"].map(n)), [k, k, k, k, k, k]);
}

test("a hundred closed pull requests whose tasks stop cost the round trips of one", async () => {
  const { many } = await expectBudget("steps that stop tasks", async (k) => {
    const w = await (await world()).repo();
    installFactsDeps({ sensitive: async () => ({ reasons: [], mergeBase: "b".repeat(40) }), readHead: async () => ({ kind: "skip", why: "not read in this test" }), oneQuery: true });
    await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
    for (const n of range(1, k)) await closedAtWork(w, n);
    await addInbox(w.db, closes(range(1, k)), T0, T0);
    return {
      db: w.db, file: w.file,
      run: async (on) => {
        assert.equal(await asJob(on, () => drainInbox(on, T1)), k, "every event is applied");
      },
      check: () => ended(w, k),
    };
  }, { perUnit: STOP_STATEMENTS, tripsPerUnit: 0, chunk: FACTS_CHUNK });
  holds("steps that stop tasks", many.roundTrips, 10);
});
/** Statements each such step adds to the write: its task's move with the wake, its row and its history line. The work the tasks hold ends in statements for all. */
const STOP_STATEMENTS = 5;

test("an item job with inbox rows of every kind and due waits makes at most twenty round trips", async () => {
  const at = (ms: number) => new Date(Date.parse(T0) + ms).toISOString();
  const now = at(INFRA_RECHECK_MS + 60_000);
  const { many } = await expectBudget("item job", async (k) => {
    const w = await (await world()).repo();
    installFactsDeps({ sensitive: async () => ({ reasons: [], mergeBase: "b".repeat(40) }), readHead: async () => ({ kind: "skip", why: "not read in this test" }), oneQuery: true });
    const health = { releasedFor: [codeVersion()], layers: {}, releases: [] };
    await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1'), ('core_health', ?), ('core_due_at', ?)").run(JSON.stringify(health), T0);
    // Groups of k: a comment each, a wait on the repo's switch, a backoff that ended, a red default branch's head each, and a PR that closed while its fix ran.
    const waiting = async (n: number, kind: string, ref: string, until: string | null, detail: unknown) => {
      await addPr(w, n, false);
      await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, wait_kind, wait_ref, wait_since, wait_until, wait_detail, updated_at)
        VALUES ('app', ?, 'pr', 'waiting', ?, ?, ?, ?, ?, ?)`).run(n, kind, ref, T0, until, JSON.stringify(detail), T0);
    };
    for (const n of range(1, k)) await addPr(w, n, true);
    for (const n of range(k + 1, k)) await waiting(n, "paused", "switch:app", null, { by: "switch" });
    for (const n of range(2 * k + 1, k)) await waiting(n, "backoff", `task:${n}`, at(60_000), {});
    for (const n of range(3 * k + 1, k)) await closedAtWork(w, n);
    await addInbox(w.db, [
      ...closes(range(3 * k + 1, k)),
      ...range(1, k).map((n): Event => ({ item: item(n), at: T0, kind: "comment", author: "someone", commentId: `C-${n}` })),
      ...range(1, k).map((i): Event => ({ kind: "switch-changed", repo: "app", at: at(i), keys: [{ kind: "paused", ref: "switch:app" }] })),
      ...range(1, k).map((i): Event => ({ kind: "main-ci", repo: "app", at: at(i), head: `${i}`.padEnd(40, "e"), red: true, failing: [], keys: [{ kind: "ci", ref: "main:app" }] })),
    ], T0, T0);
    return {
      db: w.db, file: w.file,
      run: async (on) => {
        await asJob(on, () => itemStep(on, now, { probe: async () => new Map() }));
      },
      check: async () => {
        assert.deepEqual(await w.rows("SELECT id FROM item_event_inbox"), [], "every event was applied");
        assert.deepEqual(await w.rows("SELECT number FROM item_state WHERE state = 'waiting' AND wait_kind IN ('paused', 'backoff')"), [], "every wait ended");
        await ended(w, k);
      },
    };
  }, { perUnit: ITEM_STATEMENTS, tripsPerUnit: 0, chunk: FACTS_CHUNK });
  holds("item job", many.roundTrips, 20);
});
/** Statements the items that write add to their writes: each of the two whose wait ended its row and its history line, and the one that closed STOP_STATEMENTS. */
const ITEM_STATEMENTS = 4 + STOP_STATEMENTS;

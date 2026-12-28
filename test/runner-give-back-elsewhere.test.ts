// A task's fresh first turn bound to a full Task Runner goes back after the give-back wait while another Task Runner would take the
// task now, so routing binds it there instead of waiting out the queue limit; with no room elsewhere it stays, and a follow-up turn
// stays bound to the runner that holds its session.
import assert from "node:assert/strict";
import { test } from "node:test";
import { queryDb } from "../src/db/query-db.ts";
import { dropSnapshotCache } from "../src/data/runners/snapshot-cache.ts";
import { ensureItemRow } from "../src/data/item/index.ts";
import { GIVE_BACK_AFTER_MS, giveBackCheck, roomElsewhere, tiersFor } from "../src/runner/core-route.ts";
import { rebindsWhenFull } from "../src/task/session.ts";
import { resetTries, retryRule } from "../src/task/retry.ts";
import { GIVEN_BACK, type Task } from "../src/task/contract.ts";
import { both, NOW, seedCall, seedRunners } from "./data/runners-helpers.ts";

const HOLD = 30 * 60_000;
const ITEM = { repo: "org/b", number: 1 };
const task: Task = {
  id: 1, item: ITEM, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {} as Task["trigger"], requestedBy: null, headAtStart: "h",
  state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null,
  createdAt: new Date(NOW).toISOString(), endedAt: null,
};

/** u0 with its one slot running a call; u1 with room. Both offer every tier and report and claim at the look's time (`at`). */
async function world(db: Parameters<typeof queryDb>[0]) {
  const q = queryDb(db);
  const [fullToken, other] = await seedRunners(db, 2);
  await q.run(q.k.updateTable("main.remote_helpers").set({ models: JSON.stringify({ top: "claude-opus-4", mid: "claude-sonnet-4", small: "claude-haiku-4" }) }).where("token_id", "in", [fullToken!, other!]));
  await q.run(q.k.updateTable("main.remote_helpers").set({ slots: 1 }).where("token_id", "=", fullToken!));
  await seedCall(db, { state: "leased", tokenId: fullToken!, userLogin: "u0", tier: "top" });
  await ensureItemRow(db, ITEM, "pr", new Date(NOW).toISOString());
  const at = async (ms: number) => {
    await q.run(q.k.updateTable("main.remote_helpers").set({ reported_at: ms, idle_claim_at: ms }).where("token_id", "in", [fullToken!, other!]));
    await q.run(q.k.updateTable("main.remote_calls").set({ heartbeat_at: ms }).where("state", "=", "leased"));
    dropSnapshotCache(db);
  };
  return { q, fullToken: fullToken!, other: other!, at };
}

const turnTier = () => tiersFor(task.kind, task.scope)[0]!;

both("a fresh first turn bound to a full runner goes back after the give-back wait while another runner has room, with no cool-off, and is bound again at once", async ({ db }) => {
  const { q, fullToken, at } = await world(db);
  const late = NOW + GIVE_BACK_AFTER_MS;
  await at(NOW);
  const first = giveBackCheck(db, "u0", ITEM.repo, turnTier(), "slots", HOLD, false, roomElsewhere(db, task, "u0"));
  const followUp = giveBackCheck(db, "u0", ITEM.repo, turnTier(), "slots", HOLD);
  assert.equal(await first(NOW, 0), null, "the give-back wait has only started");
  assert.equal(first.unable(), true, "the job keeps looking instead of parking");
  assert.equal(await followUp(NOW, 0), null);
  await at(late);
  const back = await first(late, GIVE_BACK_AFTER_MS);
  assert.match(back ?? "", /u0's Task Runner is full .*another Task Runner has room/);
  assert.equal(await followUp(late, GIVE_BACK_AFTER_MS), null, "a turn without the check of other runners stays bound");
  await first.gaveBack(5000, late);
  assert.equal(await q.get(q.k.selectFrom("main.remote_runner_cooloffs").select("token_id").where("token_id", "=", fullToken)), undefined, "a full runner is not at fault");
  const tries = { ...resetTries("h", null), infra: 2 }, now = new Date(late).toISOString();
  const d = retryRule(tries, { end: "infra", layer: "runner", error: `${GIVEN_BACK} ${back}` }, now);
  assert.ok(d.type === "backoff" && d.until === now && d.infraFailures === tries.infra, JSON.stringify(d));
});

both("a fresh first turn stays with its full runner while no other runner would take the task: full too, or Manual only", async ({ db }) => {
  const { q, other, at } = await world(db);
  const kept = async (label: string) => {
    await at(NOW);
    const check = giveBackCheck(db, "u0", ITEM.repo, turnTier(), "slots", HOLD, false, roomElsewhere(db, task, "u0"));
    assert.equal(await check(NOW, 0), null, label);
    await at(NOW + GIVE_BACK_AFTER_MS + 15_000);
    assert.equal(await check(NOW + GIVE_BACK_AFTER_MS + 15_000, GIVE_BACK_AFTER_MS + 15_000), null, label);
    assert.equal(check.unable(), false, label);
  };
  await q.run(q.k.insertInto("main.user_settings").values({ login: "u1", key: "manual_only", value: "1", updated_at: new Date(NOW).toISOString() }));
  await kept("the other runner is Manual only");
  await q.run(q.k.deleteFrom("main.user_settings").where("login", "=", "u1"));
  await q.run(q.k.updateTable("main.remote_helpers").set({ slots: 1 }).where("token_id", "=", other));
  await seedCall(db, { state: "leased", tokenId: other, userLogin: "u1", tier: "top" });
  await kept("the other runner is full too");
});

both("time on a full runner counts nothing toward the give-back wait of a runner that then stops taking calls", async ({ db }) => {
  const { q, fullToken, at } = await world(db);
  const check = giveBackCheck(db, "u0", ITEM.repo, turnTier(), "slots", HOLD, false, roomElsewhere(db, task, "u0"));
  await at(NOW);
  assert.equal(await check(NOW, 0), null);
  const stopped = NOW + GIVE_BACK_AFTER_MS;
  await q.run(q.k.updateTable("main.remote_helpers").set({ readiness: "paused" }).where("token_id", "=", fullToken));
  await at(stopped);
  assert.equal(await check(stopped, GIVE_BACK_AFTER_MS), null, "the runner has only just stopped taking calls");
  await at(stopped + GIVE_BACK_AFTER_MS);
  assert.match((await check(stopped + GIVE_BACK_AFTER_MS, 2 * GIVE_BACK_AFTER_MS)) ?? "", /can no longer take it \(not-ready\)/);
});

test("only a run's first call, fresh and in a slot, may go back for room elsewhere: no follow-up, later call, specialist pass, or own or interactive lane", () => {
  const turn = {}, fresh = { id: 7, parentId: null };
  assert.equal(rebindsWhenFull(turn, "slots", fresh, null), true);
  assert.equal(rebindsWhenFull(turn, "slots", fresh, "7"), true, "the run's first call, also one taken back or replacing a follow-up");
  assert.equal(rebindsWhenFull(turn, "slots", fresh, "6"), false, "a later call: the run's work so far would be given up");
  assert.equal(rebindsWhenFull(turn, "slots", { id: 7, parentId: 6 }, "7"), false, "a follow-up's session lives on its runner");
  assert.equal(rebindsWhenFull(turn, "slots", undefined, null), false, "a call that could not be read");
  assert.equal(rebindsWhenFull({ pass: true }, "slots", fresh, "7"), false, "a sequential specialist pass");
  assert.equal(rebindsWhenFull({ pass: true, sibling: { login: "u1" } }, "slots", fresh, null), false);
  assert.equal(rebindsWhenFull(turn, "own", fresh, null), false);
  assert.equal(rebindsWhenFull(turn, "interactive", fresh, null), false);
});

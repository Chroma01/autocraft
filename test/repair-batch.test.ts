// `batch and fix` (src/repair) in the simulated world: pull requests merged together on AutoCraft's branch, repaired in one pull request
// of its own and landed by the merge train, and what one that cannot be repaired does (the other ways out: repair-batch-ends.test.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { at, failed, live, pushes, repairWorld, sound, stateOf, stuck, told, WHO, type RepairWorld } from "./helpers/repair-world.ts";
import { SIM_MENTION } from "./sim/world.ts";

test("pull requests sent together land in one pull request of AutoCraft's own and all end merged", async () => {
  await repairWorld({ prs: 3, titles: { 2: "Thanks @octo and @org/team, Fixes #12 `x`" } }, async (w, r) => {
    sound(r);
    assert.deepEqual(w.opened.map((o) => o.members), [[1, 2, 3]]);
    for (const n of [1, 2, 3, w.opened[0]!.number]) assert.equal(stateOf(r, n), "merged", told(r));
    const body = w.opened[0]!.body;
    assert.ok(body.includes("`Thanks @octo and @org/team, Fixes #12 x`"), `a title is shown in a code span: ${body}`);
    assert.ok(!/(^|[^`])@\w/.test(body.replace(/`[^`]*`/g, "")), "nobody is notified by the description");
    assert.ok(!/(fix|fixes|close|closes)\s+#\d+/i.test(body.replace(/`[^`]*`/g, "")), "the description closes no issue");
    assert.equal(await live(w), 0);
  });
});

test("a pull request that failed twice keeps its question until the batch holds it; its red CI is fixed on the batch's branch", async () => {
  let before: string | null = null, during: string | null = "", wait = "";
  await repairWorld({
    prs: 2,
    before: async (w, prs) => { await stuck(w, prs[0]!); w.world.clock.at(w.world.clock.ms() + 119 * 60_000, async () => { before = await w.question(1); }); },
    ci: () => [{ outcome: "pushed", summary: "Fixed the ruler." }],
    then: [{ at: 4, act: async (w) => { during = await w.question(1); wait = JSON.stringify((await w.row(1)).wait); } }],
  }, async (w, r) => {
    sound(r);
    assert.ok(before, "it asked before the command");
    assert.equal(during, null, "its question closed once the batch held it");
    assert.match(wait, new RegExp(`"pr":${w.opened[0]!.number}`), "it says where it is being fixed");
    for (const n of [1, 2, w.opened[0]!.number]) assert.equal(stateOf(r, n), "merged", told(r));
    assert.deepEqual(pushes(r, "ci-fix"), [w.opened[0]!.number], "the CI fix went to the batch's pull request only");
  });
});

test("a blocking finding a member still has is fixed on the batch's branch before it lands", async () => {
  await repairWorld({
    prs: 2,
    before: async (w, prs) => {
      w.world.runners.script(prs[0]!, "review", [{ outcome: "replied", summary: "It breaks the ruler.", findings: [{ title: "The ruler jumps", detail: "It skips a tick.", blocking: true, file: "src/lib.rs", line: 3 }], accepted: true }]);
      w.world.runners.script(prs[0]!, "fix", [failed, failed]);
      await w.world.github.comment(prs[0]!, WHO, `${SIM_MENTION} review and merge`);
    },
  }, async (w, r) => {
    sound(r);
    assert.deepEqual(pushes(r, "fix"), [w.opened[0]!.number]);
    for (const n of [1, 2]) assert.equal(stateOf(r, n), "merged", told(r));
  });
});

test("a conflicting member is resolved onto the batch and lands with it", async () => {
  await repairWorld({ prs: 3, before: async (w, prs) => w.world.github.pair(prs[0]!, prs[2]!, "textual") }, async (w, r) => {
    sound(r);
    assert.deepEqual(w.opened.map((o) => o.members), [[1, 2, 3]]);
    assert.ok(w.world.state.resolutions.size > 0, "a conflict task resolved it");
    for (const n of [1, 2, 3]) assert.equal(stateOf(r, n), "merged", told(r));
  });
});

test("a member whose conflict cannot be resolved leaves alone with the reason, and the rest land", async () => {
  let row: Awaited<ReturnType<RepairWorld["row"]>>;
  await repairWorld({
    prs: 3,
    before: async (w, prs) => { w.world.github.pair(prs[0]!, prs[2]!, "textual"); w.world.runners.script(prs[2]!, "conflict", [failed, failed]); },
    then: [{ at: 30, act: async (w) => { row = await w.row(3); } }],
  }, async (w, r) => {
    sound(r);
    assert.deepEqual(w.opened.map((o) => o.members), [[1, 2]]);
    for (const n of [1, 2]) assert.equal(stateOf(r, n), "merged", told(r));
    assert.equal(row.repair ?? null, null, "it is no batch's any more");
    assert.ok(row.approved, "its approval stands");
    const said = w.world.state.q;
    const lines = await said.all(said.k.selectFrom("main.item_events").select("line").where("number", "=", 3).where("kind", "=", "repair-ended"));
    assert.match(lines[0]?.line ?? "", /could not be resolved/);
  });
});

test("a repair that fails twice drops the member the failure points at, and the others land", async () => {
  const blamed: number[][] = [];
  await repairWorld({
    prs: 3, ci: (m) => (m.includes(2) ? [failed, failed] : null), blame: (m) => { blamed.push(m); return m.includes(2) ? new Map([[2, "its line fails"]]) : new Map(); },
  }, async (w, r) => {
    sound(r);
    assert.deepEqual(w.opened[0]!.members, [1, 2, 3]);
    assert.ok(w.opened.length >= 2, told(r));
    assert.deepEqual(blamed[0], [1, 2, 3], "the failure's line was read for the members");
    for (const o of w.opened.slice(1)) assert.ok(!o.members.includes(2), `${o.members.join(",")} holds the member the failure points at`);
    for (const n of [1, 3]) assert.equal(stateOf(r, n), "merged", told(r));
    assert.equal(stateOf(r, w.opened[0]!.number), "closed");
    assert.equal(await live(w), 0);
  });
});

test("a repair that names no member halves the set until the failing one is alone and gets back its question, never the same set twice", async () => {
  await repairWorld({
    prs: 4, ci: (m) => (m.includes(3) ? [failed, failed] : null), settle: 5 * 60,
    before: async (w, prs) => stuck(w, prs[2]!),
  }, async (w, r) => {
    sound(r);
    const sets = w.opened.map((o) => o.members.join(","));
    assert.equal(new Set(sets).size, sets.length, `a set was built twice: ${sets.join(" | ")}`);
    assert.ok(sets.includes("3"), sets.join(" | "));
    for (const n of [1, 2, 4]) assert.equal(stateOf(r, n), "merged", told(r));
    assert.equal(stateOf(r, 3), "asking", told(r));
    assert.match((await w.question(3))!, /^A repair batch gave this pull request back: /);
    assert.equal(await live(w), 0);
  });
});

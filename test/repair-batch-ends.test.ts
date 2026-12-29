// How a repair batch (src/repair) ends or loses a member in the simulated world: a push, a hold, a close, a refused member, a job that dies.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InfraError } from "../src/effects/infra.ts";
import { waitLine } from "../src/item/line.ts";
import { loadItemRow, writeItemRow } from "../src/data/item/index.ts";
import type { LinkFacts } from "../src/item/contract.ts";
import { at, DIED, live, repairWorld, sound, stateOf, stuck, told, WHO } from "./helpers/repair-world.ts";
import { SIM_MENTION } from "./sim/world.ts";

test("a member its author pushes to, or a person holds, leaves the open batch, which merges nothing; the rest land in a new one", async () => {
  for (const act of ["push", "hold"] as const) {
    await repairWorld({
      prs: 3,
      then: [{ at: 5, act: async (w) => { await (act === "push" ? w.world.github.push(at(2), "contributor") : w.world.github.comment(at(2), WHO, `${SIM_MENTION} hold`)); } }],
    }, async (w, r) => {
      sound(r);
      assert.deepEqual(w.opened.map((o) => o.members), [[1, 2, 3], [1, 3]], act);
      assert.equal(stateOf(r, w.opened[0]!.number), "closed", told(r));
      for (const n of [1, 3]) assert.equal(stateOf(r, n), "merged", told(r));
      if (act === "hold") assert.equal(stateOf(r, 2), "parked", told(r));
      assert.equal(await live(w), 0);
    });
  }
});

test("the batch's pull request stops merging the moment a member leaves, before the repair job runs", async () => {
  let wait = "";
  await repairWorld({ prs: 2, then: [{ at: 4, act: async (w) => {
    await w.world.github.comment(at(2), WHO, `${SIM_MENTION} hold`);
    const row = await w.row(w.opened[0]!.number);
    wait = `${row.state} ${JSON.stringify(row.wait?.detail)} ${row.mergeQueued}`;
  } }] }, async (_w, r) => {
    sound(r);
    assert.match(wait, /^waiting .*"what":"repair".*"left":\[2\].* null$/);
  });
});

test("a pull request a writer requested changes on is no part of a batch, also when the review comes once the batch is open", async () => {
  for (const reviewed of [new Set([2]), new Set<number>()]) {
    const early = reviewed.size > 0;
    await repairWorld({ prs: 3, reviewed, settle: 60, ci: (m) => (!early && m.includes(2) ? [] : null), ...(!early && { then: [{ at: 5, act: async () => { reviewed.add(2); } }] }) }, async (w, r) => {
      sound(r);
      assert.deepEqual(w.opened.map((o) => o.members), early ? [[1, 3]] : [[1, 2, 3], [1, 3]], told(r));
      for (const n of [1, 3]) assert.equal(stateOf(r, n), "merged", told(r));
    });
  }
});

test("a member that comes to wait for a pull request of a repository its viewers may not see leaves without that pull request named", async () => {
  const links = new Map<number, Partial<LinkFacts>>();
  const secret = { repo: "hidden-org/secret", number: 7 };
  await repairWorld({
    prs: 2, links,
    before: async (w, prs) => stuck(w, prs[0]!),
    then: [{ at: 5, act: async () => {
      links.set(1, { hidden: [secret.repo], waitsOn: [{ item: secret, source: "body", state: "open", pin: null, head: null, atHead: false, repinRan: false }] });
    } }],
  }, async (w, r) => {
    sound(r);
    assert.deepEqual(w.opened.map((o) => o.members), [[1, 2], [2]], told(r));
    const q = w.world.state.q;
    const plan = (await q.get(q.k.selectFrom("main.repair_batches").select("plan").where("pr", "=", w.opened[0]!.number)))?.plan ?? "";
    const why = (JSON.parse(plan) as { why: string }).why, asked = (await w.question(1)) ?? "";
    assert.match(why, /^#1 left: it waits for a private repository's item/, "the plan's reason");
    assert.match(asked, /^A repair batch gave this pull request back: it waits for a private repository's item/, "the member's question");
    for (const text of [why, asked]) assert.ok(!text.includes(secret.repo), `the hidden repository is not named: ${text}`);
  });
});

test("closing the batch's pull request gives every member back", async () => {
  await repairWorld({ prs: 2, settle: 30, then: [{ at: 4, act: async (w) => { await w.world.github.close(at(w.opened[0]!.number), WHO); } }] }, async (w, r) => {
    sound(r);
    assert.equal(w.opened.length, 1, "it is not opened again");
    for (const n of [1, 2]) assert.equal((await w.row(n)).repair ?? null, null, told(r));
    assert.equal(await live(w), 0);
  });
});

test("a member whose own commits change a workflow is refused, and its commits reach no branch of AutoCraft's", async () => {
  await repairWorld({ prs: 2, settle: 60, changes: (n) => (n === 2 ? [".github/workflows/ci.yml"] : ["src/lib.rs"]) }, async (w, r) => {
    sound(r);
    assert.deepEqual(w.opened.map((o) => o.members), [[1]]);
    const said = w.world.state.q;
    const lines = await said.all(said.k.selectFrom("main.item_events").select("line").where("number", "=", 2).where("kind", "=", "repair-ended"));
    assert.match(lines[0]?.line ?? "", /\.github\/workflows\/ci\.yml/);
  });
});

test("a job that dies after any of its writes opens no second pull request and loses no member", async () => {
  let writes = 0;
  await repairWorld({ prs: 2 }, async (_w, _r, n) => { writes = n; });
  assert.ok(writes >= 4, `${writes} writes`);
  await Promise.all(Array.from({ length: writes }, (_, i) => i + 1).map((dieAfter) => repairWorld({ prs: 2, dieAfter }, async (w, r) => {
    sound(r);
    assert.deepEqual(w.opened.map((o) => o.members), [[1, 2]], `after write ${dieAfter}`);
    for (const n of [1, 2]) assert.equal(stateOf(r, n), "merged", `after write ${dieAfter}${told(r)}`);
  })));
});

test("a batch's pull request that is released ends the batch, and every member gets its place back", async () => {
  await repairWorld({ prs: 2, settle: 60, then: [{ at: 4, act: async (w) => { await w.world.github.comment(at(w.opened[0]!.number), WHO, `${SIM_MENTION} release`); } }] }, async (w, r) => {
    sound(r);
    assert.equal(w.opened.length, 1, "it is not opened again");
    for (const n of [1, 2]) assert.equal((await w.row(n)).repair ?? null, null, told(r));
    assert.equal(await live(w), 0);
  });
});

test("a batch that a member leaves before its pull request opens deletes its branch", async () => {
  await repairWorld({
    prs: 3, settle: 60,
    afterPush: async (w) => { await w.world.github.comment(at(2), WHO, `${SIM_MENTION} hold`); },
  }, async (w, r) => {
    sound(r);
    assert.ok(w.deleted.includes("autocraft/repair-1"), `${w.deleted.join(",")}${told(r)}`);
    assert.equal(await live(w), 0);
  });
});

test("a batch whose close GitHub keeps refusing gives every member back, and its pull request merges nothing", async () => {
  await repairWorld({
    prs: 3, settle: 240, closeRefused: true,
    then: [{ at: 5, act: async (w) => { await w.world.github.push(at(2), "contributor"); } }],
  }, async (w, r) => {
    sound(r);
    assert.equal(await live(w), 0, "the batch is over");
    for (const n of [1, 3]) assert.equal((await w.row(n)).repair ?? null, null, `#${n} is no batch's any more${told(r)}`);
    const batch = w.opened[0]!.number;
    assert.equal(stateOf(r, batch), "waiting", told(r));
    assert.ok(!(await w.row(batch)).mergeQueued, "the pull request is not in the merge queue");
    const wait = (await w.row(batch)).wait?.detail as { what?: string; abandoned?: true; reason?: string } | undefined;
    assert.ok(wait?.what === "repair" && wait.abandoned && wait.reason, `its wait says AutoCraft gave up closing it: ${JSON.stringify(wait)}`);
    const said = waitLine((await w.row(batch)).wait!);
    assert.match(said, /could not close this repair batch's pull request/);
    assert.match(said, /A maintainer closes it/);
    assert.doesNotMatch(said, /AutoCraft closes this pull request/);
  });
});

test("a job that dies after a member's resolved merge is pushed while no member is merged, then that member leaves: the others are still built", async () => {
  await repairWorld({
    prs: 3, settle: 120, baseConflicts: [1, 2, 3],
    afterPush: async (w) => {
      await w.world.github.comment(at(1), WHO, `${SIM_MENTION} hold`);
      throw new InfraError("github", DIED);
    },
  }, async (w, r) => {
    sound(r);
    assert.deepEqual(w.opened.map((o) => o.members), [[2, 3]], told(r));
    assert.ok(w.deleted.includes("autocraft/repair-1"), "the branch that held the member that left is deleted, not moved");
    for (const n of [2, 3]) assert.equal(stateOf(r, n), "merged", told(r));
    assert.equal(stateOf(r, 1), "parked", told(r));
  });
});

test("a member merged by hand while its batch is open files the blocker the batch took over once the batch ends without landing", async () => {
  let marked: number | undefined;
  const confirmed = { n: 1, title: "The ruler jumps", source: "review" as const, blocking: true, class: "regression" as const, stop: "regression" as const, state: "listed" as const, verify: { want: "accept" as const, head: "", by: WHO, at: "2026-12-01T08:00:00.000Z", verdict: "confirmed" as const } };
  await repairWorld({
    prs: 2, settle: 60,
    then: [
      { at: -1, act: async (w) => { const row = (await loadItemRow(w.db, at(1)))!; assert.ok(await writeItemRow(w.db, { ...row, parts: [confirmed] }, row.version)); } },
      { at: 4, act: async (w) => { marked = (await w.row(1)).parts[0]?.inBatch; await w.world.github.mergeByHand(at(1), WHO); } },
      { at: 8, act: async (w) => { await w.world.github.close(at(w.opened[0]!.number), WHO); } },
    ],
  }, async (w, r) => {
    sound(r);
    assert.ok(marked !== undefined, "the batch took the blocker over");
    assert.equal(stateOf(r, 1), "merged", told(r));
    const q = w.world.state.q;
    const filed = await q.all(q.k.selectFrom("main.effects").select("payload").where("number", "=", 1).where("kind", "=", "open-issue"));
    assert.ok(filed.some((e) => (JSON.parse(String(e.payload)) as { part?: number }).part === 1), `the blocker is filed: ${told(r)}`);
  });
});

test("the last member of a batch leaves after its resolved merge was pushed: its branch is deleted before the member is stored as gone, so a failed delete is tried again", async () => {
  await repairWorld({
    prs: 1, settle: 120, baseConflicts: [1], dropFailsOnce: true,
    afterPush: async (w) => {
      await w.world.github.comment(at(1), WHO, `${SIM_MENTION} hold`);
      throw new InfraError("github", DIED);
    },
  }, async (w, r) => {
    sound(r);
    assert.deepEqual(w.deleted, ["autocraft/repair-1"], told(r));
    assert.equal(await live(w), 0);
    assert.equal(stateOf(r, 1), "parked", told(r));
  });
});

test("a job that dies after any of its writes, the deletion of a batch's branch included, still deletes the branch of a batch its last member left", async () => {
  const scenario = { prs: 1, settle: 120, baseConflicts: [1], afterPush: async (w: Parameters<NonNullable<Parameters<typeof repairWorld>[0]["afterPush"]>>[0]) => {
    await w.world.github.comment(at(1), WHO, `${SIM_MENTION} hold`);
    throw new InfraError("github", DIED);
  } };
  let writes = 0;
  await repairWorld(scenario, async (_w, _r, n) => { writes = n; });
  assert.ok(writes >= 2, `${writes} writes`);
  for (let dieAfter = 1; dieAfter <= writes; dieAfter++) {
    await repairWorld({ ...scenario, dieAfter }, async (w, r) => {
      sound(r);
      assert.ok(w.deleted.includes("autocraft/repair-1"), `after write ${dieAfter}: ${w.deleted.join(",")}${told(r)}`);
      assert.equal(await live(w), 0, `after write ${dieAfter}`);
    });
  }
});

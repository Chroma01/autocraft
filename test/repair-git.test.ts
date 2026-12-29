// The git side of a repair batch (src/repair/github.ts) on a real repository: the authors' commits stay in, a repeated merge is the same
// commit, and a stored resolution is taken only where it fits.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureItemRow, writeItemRow } from "../src/data/item/index.ts";
import { setCallContext } from "../src/agents/call.ts";
import { JobScope } from "../src/runner/job-scope.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { repairGit } from "./helpers/repair-git.ts";

const AT = "2026-12-01T10:00:00.000Z";
test("a repair batch keeps the authors' commits, is the same commit at every try, and takes a resolution only where it fits", async () => {
  const db = await connectDb(":memory:");
  try {
    const { git, commit, gh } = await repairGit(db);
    const main = await commit([], { "a.txt": "one\ntwo\nthree\n" });
    const a = await commit([main], { "a.txt": "ONE-A\ntwo\nthree\n" });
    const b = await commit([main], { "a.txt": "ONE-B\ntwo\nthree\n" });
    const tip = (await gh.merge(db, "app", main, { number: 1, head: a }))!;
    assert.equal(tip, await gh.merge(db, "app", main, { number: 1, head: a }), "a retry makes the same commit");
    assert.equal((await git.must(["rev-parse", `${tip}^2`])).trim(), a, "the member's head is the second parent");
    assert.equal(await gh.merge(db, "app", tip, { number: 2, head: b }), null, "the second one conflicts");

    const settled = "ONE-A-B\ntwo\nthree\n";
    const onTip = await commit([b, tip], { "a.txt": settled });
    const at = { base: main, tip, member: { number: 2, head: b } };
    const with2 = (await gh.mergeResolved(db, "app", { ...at, resolution: { commit: onTip, base: tip, at: AT } }))!;
    assert.equal(await git.must(["cat-file", "blob", `${with2}:a.txt`]), settled);
    assert.equal((await git.must(["rev-parse", `${with2}^1`, `${with2}^2`])).trim(), `${tip}\n${b}`, "the author's head lands, not the resolution's commit");

    const ci = await commit([main], { ".github/workflows/ci.yml": "on: push\n" });
    assert.deepEqual(await gh.authorChanges(db, "app", main, { number: 3, head: ci }), [".github/workflows/ci.yml"]);
    assert.deepEqual(await gh.authorChanges(db, "app", ci, { number: 1, head: a }), ["a.txt"], "the default branch's own later changes are not the author's");

    // Made onto a commit the batch does not hold: what it adds beyond the head is not in the batch.
    const elsewhere = await commit([main], { "other.txt": "x\n" });
    const stray = await commit([b, elsewhere], { "a.txt": settled, "other.txt": "x\n" });
    assert.equal(await gh.mergeResolved(db, "app", { ...at, resolution: { commit: stray, base: elsewhere, at: AT } }), null);
  } finally {
    await db.close();
  }
});

test("a batch's branch is pushed only while a person's approval of a member stands, and only over where the batch left it", async () => {
  const db = await connectDb(":memory:");
  try {
    const { commit, gh, refs, pushes } = await repairGit(db);
    const main = await commit([], { "a.txt": "one\n" }), next = await commit([main], { "a.txt": "two\n" });
    const item = { repo: "app", number: 1 }, branch = "autocraft/repair-5";
    const row = await ensureItemRow(db, item, "pr", AT);
    await assert.rejects(gh.push(db, { item, id: 5, sha: main, expect: "first" }), "nobody approved it");
    assert.equal(pushes.length, 0);
    const by = { login: "mira", at: AT, via: "github" as const, head: main };
    assert.ok(await writeItemRow(db, { ...row, state: "working", goal: "merge", started: by, approved: by }, row.version));
    await gh.push(db, { item, id: 5, sha: main, expect: "first" });
    assert.equal(refs.get(branch), main);
    assert.ok(pushes[0]!.some((x) => x === `--force-with-lease=refs/heads/${branch}:`), "the first push creates the branch only");
    await gh.push(db, { item, id: 5, sha: main, expect: null });
    assert.equal(pushes.length, 1, "a retry of a push that went through pushes nothing");
    await assert.rejects(gh.push(db, { item, id: 5, sha: next, expect: next }), /not where the batch left it/);
    assert.equal(refs.get(branch), main, "someone else's commit on the branch is not overwritten");
    await gh.push(db, { item, id: 5, sha: next, expect: "first", moveOnly: true });
    assert.equal(refs.get(branch), next, "a branch that is there is put back where the batch stands");
    await gh.push(db, { item, id: 6, sha: main, expect: "first", moveOnly: true });
    assert.equal(refs.get("autocraft/repair-6"), undefined, "one that is not there is not made");
  } finally {
    await db.close();
  }
});

test("a resumed run of a job puts the branch back to a commit the job's first run pushed back to: that push is not taken for the first one's", async () => {
  const db = await connectDb(":memory:");
  try {
    const { commit, gh, refs } = await repairGit(db);
    const tip = await commit([], { "a.txt": "one\n" }), x = await commit([tip], { "a.txt": "x\n" }), z = await commit([tip], { "b.txt": "z\n" });
    const item = { repo: "app", number: 1 }, branch = "autocraft/repair-5";
    const row = await ensureItemRow(db, item, "pr", AT);
    const by = { login: "mira", at: AT, via: "github" as const, head: tip };
    assert.ok(await writeItemRow(db, { ...row, state: "working", goal: "merge", started: by, approved: by }, row.version));
    const started = new Date(Date.now() - 60_000).toISOString();
    const job = Number((await db.get(db.k.insertInto("jobs").values({ step: "repair", params: "{}", requested_by: "pipeline", requested_at: started, state: "running", started_at: started }).returning("id")))!.id);
    const run = (resumes: number, fn: () => Promise<void>) => new JobScope(job, () => {}).run(async () => {
      setCallContext({ jobId: job, step: "repair", stage: 0, cancelled: async () => false, resumed: resumes > 0 });
      await fn();
    });
    // A job that died after a member's merge x was pushed, and before it was stored: x is on the branch.
    refs.set(branch, x);
    await run(0, async () => {
      await gh.push(db, { item, id: 5, sha: tip, expect: "first" });
      await gh.push(db, { item, id: 5, sha: z, expect: tip });
    });
    assert.equal(refs.get(branch), z, "the first run pushed the next member's merge before it died");
    await db.run(db.k.updateTable("jobs").set({ resumes: 1, started_at: new Date(Date.now() + 60_000).toISOString() }).where("id", "=", job));
    await run(1, async () => {
      await gh.push(db, { item, id: 5, sha: tip, expect: "first" });
    });
    assert.equal(refs.get(branch), tip, "the member that left is off the branch again");
  } finally {
    await db.close();
  }
});

test("a batch's branch is deleted under the grant to clean up AutoCraft's own work when no member's approval stands any more", async () => {
  const db = await connectDb(":memory:");
  try {
    const { commit, gh, refs } = await repairGit(db);
    const tip = await commit([], { "a.txt": "one\n" });
    const item = { repo: "app", number: 1 }, branch = "autocraft/repair-5";
    await ensureItemRow(db, item, "pr", AT);
    refs.set(branch, tip);
    await assert.rejects(gh.push(db, { item, id: 5, sha: tip, expect: "first" }), "nobody approved it: the member's grant does not push");
    await gh.dropBranch(db, "app", 5, [item]);
    assert.equal(refs.has(branch), false);
    await gh.dropBranch(db, "app", 5, [item]);
  } finally {
    await db.close();
  }
});

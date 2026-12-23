// Commits AutoCraft made that GitHub does not have (src/build/clone-commit.ts): a process with another clone seeds a workspace from
// one, and one a live workspace is based on is not deleted.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type CommitFetch, haveCommit, keepUnpushed, pruneUnpushed, UNPUSHED_KEEP_MS } from "../src/build/clone-commit.ts";
import { withArchive } from "../src/build/workspace-launch.ts";
import { createWorkspace, endWorkspace } from "../src/build/workspaces.ts";
import { exec, Git } from "../src/github/git.ts";
import { loadOwners, resetOwners } from "../src/owners.ts";
import { testDatabase } from "./test-db.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "unpushed-"));
const WHO = { name: "t", email: "t@example.invalid" };
const plain = (cwd: string, ...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();

/** What GitHub has: a base commit and two branches from it that change the same file. */
const hub = join(dir, "hub");
mkdirSync(hub);
plain(hub, "init", "-q", "-b", "main");
const commit = (text: string): string => {
  writeFileSync(join(hub, "a.txt"), text);
  plain(hub, "add", "-A");
  plain(hub, "commit", "-qm", text.trim());
  return plain(hub, "rev-parse", "HEAD");
};
writeFileSync(join(hub, "same.txt"), "unchanged\n".repeat(200));
const base = commit("base\n");
const main = commit("main side\n");
plain(hub, "checkout", "-q", "-b", "pr", base);
const head = commit("pr side\n");

const fetches: string[] = [];
/** The commit fetch, from `hub` in place of GitHub. */
const fetchHub: CommitFetch = async (g, _repo, sha, ref) => {
  fetches.push(sha);
  plain(dir, "-c", "protocol.file.allow=always", `--git-dir=${g.dir}`, "fetch", "-q", "--no-tags", `file://${hub}`, `+${sha}:refs/workspace/${ref}`);
};

test("a merge commit made in one clone seeds a workspace from another, empty clone, also when its parent was never pushed either", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const a = new Git(exec, join(dir, "job-worker"), "app");
    await a.init();
    for (const sha of [main, head]) await fetchHub(a, "app", sha, "x");
    const m = await a.mergeTreeOf(head, main);
    assert.equal(m.clean, false);
    const seed = await a.commitMerge(m.tree, [head, main], "seed\n", WHO);
    // A second merge on top of it, whose parent only the database has.
    const above = await a.commitMerge(await a.withFiles(m.tree, [{ path: "b.txt", mode: "100644", content: "above\n" }], join(dir, "index")), [seed, main], "above\n", WHO);
    for (const sha of [seed, above]) assert.ok(await keepUnpushed(db, a, "app", sha));

    fetches.length = 0;
    process.env.AUTOCRAFT_FIXUP_DIR = join(dir, "launcher");
    const tar = await withArchive(db, "app", above, 1024 ** 3, async (src) => {
      const chunks: Buffer[] = [];
      for await (const c of src.open()) chunks.push(c);
      return Buffer.concat(chunks).toString("latin1");
    }, { commitFetch: fetchHub });
    for (const text of ["<<<<<<<", "main side", "pr side", "above", "unchanged"]) assert.ok(tar.includes(text), text);
    assert.deepEqual([...fetches].sort(), [head, main].sort(), "only the commits GitHub has are fetched from it");
    assert.ok(await haveCommit(db, new Git(exec, join(dir, "launcher"), "app"), "app", seed));
  } finally {
    await t.close();
  }
});

test("an old unpushed commit stays while a live workspace is based on it, with the commits it needs", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  loadOwners(() => ({ rows: [{ name: "app", owner: "acme" }], home: "acme" }));
  await db.run(db.k.insertInto("build_envs").values({ id: "k", label: "cluster", kind: "kubernetes", enabled: 1, slots: 4, key_hash: "none", created_at: new Date().toISOString(),
    settings: JSON.stringify({ image: "x", toolchainImages: { "rust-stable": "y" }, workspaceSlots: 4 }) }));
  try {
    const g = new Git(exec, join(dir, "prune"), "app");
    await g.init();
    await fetchHub(g, "app", head, "x");
    const tree = (await g.must(["rev-parse", `${head}^{tree}`])).trim();
    const below = await g.commit(tree, head, "below\n", WHO);
    const used = await g.commit(tree, below, "used\n", WHO);
    const unused = await g.commit(tree, head, "unused\n", WHO);
    for (const sha of [below, used, unused]) assert.ok(await keepUnpushed(db, g, "app", sha));
    const ws = await createWorkspace(db, { repo: "app", baseSha: used, envId: "k", owner: "test" });
    const later = Date.now() + UNPUSHED_KEEP_MS + 60_000;
    assert.equal(await pruneUnpushed(db), 0, "nothing is old yet");
    assert.equal(await pruneUnpushed(db, later), 1, "only the commit no workspace needs");
    assert.ok(await keepUnpushed(db, new Git(exec, dir, "no-clone"), "app", used, { log: () => {} }), "the workspace's base is still there");
    await endWorkspace(db, ws);
    assert.equal(await pruneUnpushed(db, later), 2);
  } finally {
    resetOwners();
    await t.close();
  }
});

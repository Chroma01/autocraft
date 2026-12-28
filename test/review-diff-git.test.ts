// A PR diff GitHub does not serve after reading the pull request is read from git; one GitHub could not read the pull request for is not.
import { test } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { SCRATCH } from "./scratch.ts";
import { exec } from "../src/github/exec.ts";
import { Git } from "../src/github/git.ts";
import { loadOwners } from "../src/owners.ts";
import { cachedOrGit, gitPrDiff, landedVersionDiff, orGit } from "../src/task/review/own-diffs.ts";
import { diffCacheDir, ghDiff, type DiffAt, type DiffResult } from "../src/task/review/diff.ts";
import { diffSize, RULE_LINE_CAP } from "../src/core/diff-size.ts";
import { sensitiveReader } from "../src/core/sensitive-read.ts";

const diff = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n";

/** A git reader that records the commits it was asked for. */
function gitStub(r: DiffResult): { fromGit: typeof gitPrDiff; asked: DiffAt[] } {
  const asked: DiffAt[] = [];
  return { asked, fromGit: async (_repo, _number, at) => { asked.push(at); return r; } };
}

test("a failed compare at a known head and base is read from git, and a diff neither gives names both reasons", async () => {
  const at = { head: "c".repeat(40), base: "d".repeat(40) };
  const compare404 = async (): Promise<DiffResult> => ({ ok: false, tooLarge: false, error: "gh: Not Found (HTTP 404)", at });

  const git = gitStub({ ok: true, text: diff });
  assert.deepEqual(await cachedOrGit("demo", 1, at.head, "main", compare404, git.fromGit), { ok: true, text: diff });
  assert.deepEqual(git.asked, [at]);
  // The live head (no head given) takes the same way.
  assert.deepEqual(await orGit(compare404, gitStub({ ok: true, text: diff }).fromGit)("demo", 2), { ok: true, text: diff });

  const gone = await cachedOrGit("demo", 3, at.head, "main", compare404, gitStub({ ok: false, tooLarge: false, error: "commit gone" }).fromGit);
  assert.ok(!gone.ok && !gone.tooLarge && gone.error.includes("HTTP 404") && gone.error.includes("commit gone"), JSON.stringify(gone));
});

test("a pull request GitHub could not read is a read failure as it is, without asking git", async () => {
  const unread: DiffResult = { ok: false, tooLarge: false, error: "the pull request: gh: Not Found (HTTP 404)" };
  const git = gitStub({ ok: true, text: diff });
  assert.deepEqual(await cachedOrGit("demo", 4, "e".repeat(40), "main", async () => unread, git.fromGit), unread);
  assert.deepEqual(await orGit(async () => unread, git.fromGit)("demo", 5), unread);
  assert.deepEqual(git.asked, []);
});

test("a head GitHub found moved on stays a move through the cached read a review makes, without asking git", async () => {
  const moved: DiffResult = { ok: false, tooLarge: false, error: "head moved to ccccccc since eeeeeee", moved: "c".repeat(40) };
  const git = gitStub({ ok: true, text: diff });
  assert.deepEqual(await cachedOrGit("demo", 6, "e".repeat(40), "main", async () => moved, git.fromGit), moved);
  assert.deepEqual(git.asked, []);
});

test("a head GitHub found moved on stays marked through orGit, without asking git", async () => {
  const moved: DiffResult = { ok: false, tooLarge: false, error: "head moved to ccccccc since eeeeeee", moved: "c".repeat(40) };
  const git = gitStub({ ok: true, text: diff });
  assert.deepEqual(await orGit(async () => moved, git.fromGit)("demo", 7, "e".repeat(40)), moved);
  assert.deepEqual(git.asked, []);
});

test("what one version of a pull request landed is its own merge's change, without the other pull requests of the car", async () => {
  loadOwners(() => ({ rows: [{ name: "app", owner: "acme" }], home: "acme" }));
  const git = new Git(exec, join(SCRATCH, `landed-${process.pid}`), "app");
  await git.init();
  const who = { name: "t", email: "t@example.com" };
  const tree = async (...files: string[]): Promise<string> => {
    const blobs = await Promise.all(files.map(async (f) => `100644 blob ${(await git.must(["hash-object", "-w", "--stdin"], { input: `${f}\n` })).trim()}\t${f}`));
    return (await git.must(["mktree"], { input: `${blobs.join("\n")}\n` })).trim();
  };
  const commit = async (t: string, ...parents: string[]): Promise<string> => await git.commitMerge(t, parents, "c", who, "1700000000 +0000");
  const main = await commit(await tree("base"));
  const [one, two] = [await commit(await tree("base", "one"), main), await commit(await tree("base", "two"), main)];
  const first = await commit(await tree("base", "one"), main, one);
  const car = await commit(await tree("base", "one", "two"), first, two);
  const r = await landedVersionDiff("app", car, one, undefined, git);
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.match(r.text, /b\/one/);
  assert.doesNotMatch(r.text, /b\/two/);
  const ff = await landedVersionDiff("app", one, one, main, git);
  assert.ok(ff.ok && /b\/one/.test(ff.text), "a version the default branch fast-forwarded to is read against where it left the branch");
  assert.equal((await landedVersionDiff("app", main, one, undefined, git)).ok, false, "a commit without that merge gives no diff");
});

test("a head's cached diff is that against its base branch: another base is read again, and a cached file that names none is not used", async () => {
  const head = "f".repeat(40), dir = join(diffCacheDir(), "demo");
  const git = async () => { throw new Error("GitHub serves the diff"); };
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `7-${head}.diff`), "of any base");
  const read: string[] = [];
  const compare = async (_repo: string, _number: number, _head?: string, base?: string): Promise<DiffResult> => { read.push(base!); return { ok: true, text: `against ${base}` }; };
  for (const base of ["release/1", "main", "release/1", "main"]) assert.deepEqual(await cachedOrGit("demo", 7, head, base, compare, git), { ok: true, text: `against ${base}` });
  assert.deepEqual(read, ["release/1", "main"], "each is read once");
});

test("a diff of a pull request GitHub shows on another base branch than the wanted one is not read", async () => {
  loadOwners(() => ({ rows: [{ name: "demo", owner: "acme" }], home: "acme" }));
  const head = "a".repeat(40), bin = join(SCRATCH, "gh-bin"), path = process.env.PATH;
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "gh"), `#!/bin/sh\ncase "$*" in *pulls/8*) echo "${head} release/1 open ${"b".repeat(40)}";; *--jq*) echo "${"c".repeat(40)} 1 1";; *) echo "diff --git a/a.ts b/a.ts";; esac\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${path}`;
  try {
    assert.equal((await ghDiff("demo", 8, head, "release/1")).ok, true);
    const other = await ghDiff("demo", 8, head, "main");
    assert.ok(!other.ok && /base branch is release\/1, not main/.test(other.error), JSON.stringify(other));
  } finally {
    process.env.PATH = path;
  }
});

test("a pull request whose branch has the default branch merged in, and whose stored base is older, has the size of its own change", async () => {
  loadOwners(() => ({ rows: [{ name: "demo", owner: "acme" }], home: "acme" }));
  const git = new Git(exec, join(SCRATCH, `merged-main-${process.pid}`), "demo");
  await git.init();
  const who = { name: "t", email: "t@example.com" };
  const tree = async (files: Record<string, string>): Promise<string> => {
    const blobs = await Promise.all(Object.entries(files).map(async ([f, text]) => `100644 blob ${(await git.must(["hash-object", "-w", "--stdin"], { input: text })).trim()}\t${f}`));
    return (await git.must(["mktree"], { input: `${blobs.join("\n")}\n` })).trim();
  };
  const commit = async (files: Record<string, string>, ...parents: string[]): Promise<string> => await git.commitMerge(await tree(files), parents, "c", who, "1700000000 +0000");
  const start = { "main.rs": "fn main() {}\n" }, fix = { "fix.rs": "a\nb\nc\n" };
  const big = { "big.rs": Array.from({ length: 2 * RULE_LINE_CAP }, (_, i) => `const N${i}: u32 = ${i};`).join("\n") + "\n" };
  // The PR forked at `stored`, the base commit GitHub keeps for it; the default branch then gained `big`, and the PR merged it in.
  const stored = await commit(start);
  const own = await commit({ ...start, ...fix }, stored);
  const main = await commit({ ...start, ...big }, stored);
  const head = await commit({ ...start, ...fix, ...big }, own, main);
  const ownSize = diffSize(await git.diffText(stored, own)).lines;
  assert.ok(diffSize(await git.diffText(stored, head)).lines > RULE_LINE_CAP, "against the stored base, the default branch's changes would count as the PR's");

  // GitHub: the compare of the default branch with the head gives its merge base, and the diff is of that (here PR 9). For PR 10 GitHub
  // refuses the diff, and git diffs the head against its merge base with the default branch it fetched.
  const bin = join(SCRATCH, `gh-merged-${process.pid}`), path = process.env.PATH;
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "own.diff"), await git.diffText(main, head));
  writeFileSync(join(bin, "stored.diff"), await git.diffText(stored, head));
  writeFileSync(join(bin, "gh"), `#!/bin/sh
case "$*" in
  *pulls/9*|*pulls/10*) echo "${head} main open ${stored}";;
  *compare/main...*) if [ -f ${bin}/refuse ]; then echo "HTTP 406: too_large" >&2; exit 1; fi; echo "${main} 1 3";;
  *compare/${main}...*) cat ${bin}/own.diff;;
  *compare/${stored}...*) cat ${bin}/stored.diff;;
  *) exit 1;;
esac
`, { mode: 0o755 });
  class Fetched extends Git {
    override async fetchBase(): Promise<string> { return main; }
    override async fetchPr(): Promise<string> { return head; }
    override async fetchCommit(): Promise<boolean> { return true; }
  }
  const fetched = new Fetched(exec, join(SCRATCH, `merged-main-${process.pid}`), "demo");
  process.env.PATH = `${bin}:${path}`;
  try {
    const d = await ghDiff("demo", 9, head, "main");
    assert.ok(d.ok, JSON.stringify(d));
    assert.equal(diffSize(d.text).lines, ownSize);
    assert.deepEqual(await sensitiveReader()("demo", 9, head, "main"), [], "no question about the size of the default branch's changes");

    writeFileSync(join(bin, "refuse"), "");
    const g = await gitPrDiff("demo", 10, { head, branch: "main" }, fetched);
    assert.ok(g.ok, JSON.stringify(g));
    assert.equal(diffSize(g.text).lines, ownSize);
    assert.deepEqual(await sensitiveReader({ git: (repo, number, at) => gitPrDiff(repo, number, at, fetched) })("demo", 10, head, "main"), []);
  } finally {
    process.env.PATH = path;
  }
});

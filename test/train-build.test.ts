// The train's builds against a real repository.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { exec, type Exec } from "../src/github/git.ts";
import { loadOwners } from "../src/owners.ts";
import { BatchGit } from "../src/merge/batch-git.ts";
import { build, type BuildHelp } from "../src/train/build.ts";
import { TrainGit } from "../src/train/git.ts";
import type { Answer, BuildInput, Entry } from "../src/train/types.ts";

const root = mkdtempSync(join(tmpdir(), "train-build-"));
after(() => rmSync(root, { recursive: true, force: true }));
const who = { name: "AutoCraft", email: "autocraft@example.com" };
const lines = (n: number, change: Record<number, string> = {}) => Array.from({ length: n }, (_, i) => `${change[i] ?? `line ${i}`}\n`).join("");
const help: BuildHelp = { mark: () => "", resolution: async () => null, personOnly: () => false, pinOnly: async () => null, pins: async () => ({ is: "none" }) };
const value = <T>(answer: Answer<T>): T => { assert.equal(answer.is, "known", JSON.stringify(answer)); return (answer as { value: T }).value; };
let clones = 0;
loadOwners(() => ({ rows: Array.from({ length: 20 }, (_, i) => ({ name: `repo-${i}`, owner: "acme" })), home: "acme" }));

/** A clone with a default branch commit and one commit for each of `prs`, made of the files each changes. */
async function clone(prs: Record<string, string>[], run: Exec = exec, command?: string) {
  const name = `repo-${++clones}`;
  const git = new BatchGit(run, root, name);
  await git.init();
  const at = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: git.dir, encoding: "utf8", env: { ...process.env, GIT_DIR: git.dir } }).trim();
  const commit = (files: Record<string, string>, parent: string | null, mark: number) => {
    const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
    const changes = Object.entries(files).map(([path, text]) => `M 100644 inline ${path}\n${data(text)}`).join("");
    execFileSync("git", ["fast-import", "--quiet", "--force"], { cwd: git.dir, env: { ...process.env, GIT_DIR: git.dir }, input:
      `commit refs/heads/c${mark}\ncommitter A <a@example.com> ${1_700_000_000 + mark} +0000\n${data(`c${mark}`)}${parent ? `from ${parent}\n` : ""}${changes}\n` });
    return at("rev-parse", `refs/heads/c${mark}`);
  };
  const main = commit({ "a.txt": lines(40), "b.txt": lines(5) }, null, 0);
  const entries = prs.map((files, i): Entry => ({
    id: i + 1, pr: 100 + i, sha: commit(files, main, i + 1), seq: i + 1, admittedAt: 0, approval: { by: "a", at: 1_700_000_100_000 + i * 1000, how: "" },
    needsPin: null, state: "waiting", carId: null, out: null, cleared: [],
  }));
  const input: BuildInput = { on: main, sync: null, entries: entries.map((e) => e.id), probe: null, resolutions: [] };
  return { train: new TrainGit(git, name, who, command), entries, input, main, commit, at };
}
const apart = Array.from({ length: 30 }, (_, i) => ({ [`new-${i}.txt`]: `${i}\n` }));

test("the same input gives the same commits in another clone, and a part of it the same commits on the way", async () => {
  const [one, two] = [await clone(apart), await clone(apart)];
  const built = value(await build(one.train, one.input, one.entries, help));
  assert.deepEqual(value(await build(two.train, two.input, two.entries, help)), built);
  assert.equal(built.placed.length, 30);
  const half = value(await build(two.train, two.input, two.entries.slice(0, 10), help));
  assert.equal(two.at("rev-parse", `${built.tip.sha}~20`), half.tip.sha);
});

test("a build killed on the way answers unknown, and the next one goes on from what it had placed", async () => {
  let merges = 0, die = true;
  const c = await clone(apart, async (cmd, args, opts) => {
    if (args.includes("commit-tree") && ++merges === 28 && die) return { code: 1, stdout: "", stderr: "", signal: "SIGKILL" };
    return exec(cmd, args, opts);
  });
  assert.equal((await build(c.train, c.input, c.entries, help)).is, "unknown");
  [merges, die] = [0, false];
  const built = value(await build(c.train, c.input, c.entries, help));
  assert.ok(merges < 10);
  const fresh = await clone(apart);
  assert.deepEqual(built, value(await build(fresh.train, fresh.input, fresh.entries, help)));
});

test("a merge process that is killed is unknown, not a conflict", async () => {
  const shim = join(root, "git-killed");
  writeFileSync(shim, "#!/bin/sh\nkill -9 $$\n");
  chmodSync(shim, 0o755);
  const c = await clone(apart.slice(0, 2), exec, shim);
  assert.equal((await build(c.train, c.input, c.entries, help)).is, "unknown");
});

test("a conflict is named by its contents; its resolution applies where the contents are the same, on another commit too", async () => {
  const c = await clone([{ "a.txt": lines(40, { 5: "one" }) }, { "a.txt": lines(40, { 5: "two" }) }, { "c.txt": "c\n" }]);
  // The fourth had merged the second and resolved the conflict; the fifth is nowhere.
  const four = { ...c.entries[0]!, id: 4, pr: 104, sha: c.at("commit-tree", c.at("rev-parse", `${c.entries[1]!.sha}^{tree}`), "-p", c.commit({ "a.txt": lines(40, { 5: "one" }) }, c.entries[0]!.sha, 49), "-p", c.entries[1]!.sha, "-m", "m") };
  const told: string[] = [];
  const every = value(await build(c.train, c.input, [...c.entries, four, { ...four, id: 5, sha: "5".repeat(40) }], { ...help, log: (line) => { told.push(line); } }));
  assert.deepEqual([every.placed, every.contained, every.conflicts], [[1, 3, 4], [2], []], "each entry is in one list, or left for later with its reason");
  assert.match(told.join("\n"), /^the build on \w+ leaves entry 5 for a later car: 5+ could not be fetched/);
  const built = value(await build(c.train, c.input, c.entries, help));
  assert.deepEqual([built.placed, built.conflicts.map((x) => x.entry)], [[1, 3], [2]]);
  const { key } = built.conflicts[0]!;
  const resolved = c.commit({ "a.txt": lines(40, { 5: "one and two" }) }, built.tip.sha, 50);
  const found = value(await c.train.conflictOf(built.tip.sha, c.entries[1]!.sha, `${resolved}^{tree}`));
  assert.equal(found.key, key);
  const main = c.commit({ "d.txt": "d\n" }, c.main, 51);
  const again = value(await build(c.train, { ...c.input, on: main, resolutions: [key] }, c.entries, { ...help, resolution: async (_, asked) => (asked === key ? found.changes : null) }));
  assert.deepEqual([again.placed, again.conflicts], [[1, 2, 3], []]);
  assert.equal(c.at("show", `${again.tip.sha}:a.txt`), lines(40, { 5: "one and two" }).trim());
  assert.equal(c.at("show", `${again.tip.sha}:d.txt`), "d");
});

test("the default branch is merged first, and what it already has is contained", async () => {
  const c = await clone(apart.slice(0, 3));
  const main = c.commit({}, c.entries[0]!.sha, 60);
  const built = value(await build(c.train, { ...c.input, sync: main }, c.entries, help));
  assert.deepEqual([built.sync?.sha, built.contained, built.placed], [main, [1], [2, 3]]);
  assert.equal(value(await c.train.contains(built.tip.sha, main)), true);
});

test("a commit nobody can bring is unknown, and the build goes on without its entry", async () => {
  const c = await clone(apart.slice(0, 2), async (cmd, args, opts) => (args.includes("fetch") ? { code: 128, stdout: "", stderr: "fatal: unable to access: timed out" } : exec(cmd, args, opts)));
  const lost = { ...c.entries[0]!, sha: "1".repeat(40) };
  assert.deepEqual(value(await build(c.train, c.input, [lost, c.entries[1]!], help)).placed, [2]);
  assert.equal((await build(c.train, c.input, [lost], help)).is, "unknown");
  assert.equal((await c.train.contains(c.main, lost.sha)).is, "unknown");
});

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
import { known, TrainGit } from "../src/train/git.ts";
import type { Answer, BuildInput, Entry } from "../src/train/types.ts";

const root = mkdtempSync(join(tmpdir(), "train-build-"));
after(() => rmSync(root, { recursive: true, force: true }));
const who = { name: "AutoCraft", email: "autocraft@example.com" };
const lines = (n: number, change: Record<number, string> = {}) => Array.from({ length: n }, (_, i) => `${change[i] ?? `line ${i}`}\n`).join("");
const help: BuildHelp = { mark: () => "", resolutions: async () => ({ is: "known", value: [] }), personOnly: () => false, author: () => undefined, pinOnly: async () => null, pins: async () => ({ is: "none" }) };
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
    needsPin: null, state: "waiting", carId: null, rode: false, out: null, cleared: [],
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
  const again = value(await build(two.train, { ...two.input, again: 1_700_000_000_000 }, two.entries, help));
  assert.deepEqual([again.tip.tree, again.placed, again.tip.sha === built.tip.sha], [built.tip.tree, built.placed, false], "the same content in another commit");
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

test("a pass that the pins ask for has its own time, whatever the pass before it used", async (t) => {
  const c = await clone(apart);
  const ms = 3_000;
  let passes = 0;
  // The clock moves only when the pins use up the first pass's time, so a slow machine's git uses none of the second's.
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const pins: BuildHelp["pins"] = async () => {
    if (++passes > 1) return { is: "none" };
    clock += ms;
    return { is: "conflict", entries: [c.entries[0]!.id] };
  };
  const built = value(await build(c.train, c.input, c.entries, { ...help, pins }, ms));
  assert.equal(passes, 2);
  assert.ok(built.placed.length > 0);
});

test("a merge process that is killed is unknown, not a conflict", async () => {
  const shim = join(root, "git-killed");
  writeFileSync(shim, "#!/bin/sh\nkill -9 $$\n");
  chmodSync(shim, 0o755);
  const c = await clone(apart.slice(0, 2), exec, shim);
  assert.equal((await build(c.train, c.input, c.entries, help)).is, "unknown");
});

test("each entry is in one list, or left for later with its reason", async () => {
  const c = await clone([{ "a.txt": lines(40, { 5: "one" }) }, { "a.txt": lines(40, { 5: "two" }) }, { "c.txt": "c\n" }]);
  // The fourth had merged the second and resolved the conflict; the fifth is nowhere.
  const four = { ...c.entries[0]!, id: 4, pr: 104, sha: c.at("commit-tree", c.at("rev-parse", `${c.entries[1]!.sha}^{tree}`), "-p", c.commit({ "a.txt": lines(40, { 5: "one" }) }, c.entries[0]!.sha, 49), "-p", c.entries[1]!.sha, "-m", "m") };
  const told: string[] = [];
  const every = value(await build(c.train, c.input, [...c.entries, four, { ...four, id: 5, sha: "5".repeat(40) }], { ...help, log: (line) => { told.push(line); } }));
  assert.deepEqual([every.placed, every.contained, every.conflicts], [[1, 3, 4], [2], []], "each entry is in one list, or left for later with its reason");
  assert.match(told.join("\n"), /^the build on \w+ leaves entry 5 for a later car: 5+ could not be fetched/);
});

test("the resolutions made on one car all go into the next, and one that would lose a change is not used", async () => {
  const text = (five: string, thirty: string) => ({ "a.txt": lines(40, { 5: five, 30: thirty }) });
  const c = await clone([text("one", "one"), { "a.txt": lines(40, { 5: "two" }) }, { "a.txt": lines(40, { 30: "three" }) }, { "d.txt": "d\n" }]);
  // The fifth is made on top of the fourth.
  const five = { ...c.entries[1]!, id: 5, pr: 105, sha: c.commit({ "a.txt": lines(40, { 5: "five" }) }, c.entries[3]!.sha, 60) };
  const first = value(await build(c.train, c.input, [...c.entries, five], help));
  assert.deepEqual([first.placed, first.conflicts.map((x) => x.entry)], [[1, 4], [2, 3, 5]]);
  const on = first.tip.sha, answers = (made: Record<number, Record<string, string>>): BuildHelp => {
    const commits = Object.fromEntries(Object.entries(made).map(([id, files]) => [id, c.commit(files, on, 70 + Number(id))]));
    return { ...help, resolutions: async ({ id }) => known(commits[id] ? [{ base: on, commit: commits[id] }] : []) };
  };
  const good = answers({ 2: text("one and two", "one"), 3: text("one", "one and three"), 5: text("one and five", "one") });
  const at = (tip: string) => ["a.txt", "d.txt"].map((path) => c.at("show", `${tip}:${path}`));
  const both = [text("one and two", "one and three")["a.txt"].trim(), "d"];
  const next = value(await build(c.train, { ...c.input, on }, c.entries.slice(1, 3), good));
  assert.deepEqual([next.placed, next.conflicts, at(next.tip.sha)], [[2, 3], [], both]);
  const again = value(await build(c.train, { ...c.input, on: c.commit({ "d.txt": "d\n" }, c.main, 61) }, c.entries.slice(0, 3), good));
  assert.deepEqual([again.placed, again.conflicts, at(again.tip.sha)], [[1, 2, 3], [], both], "also on a commit the sessions never saw");

  const clash = value(await build(c.train, { ...c.input, on }, c.entries.slice(1, 3), answers({ 2: text("one and two", "two too"), 3: text("one", "one and three") })));
  assert.deepEqual([clash.placed, clash.conflicts.map((x) => x.entry)], [[2], [3]], "both changed one line, so a session is asked");
  const without = value(await build(c.train, c.input, [c.entries[0]!, five], good));
  assert.deepEqual([without.placed, without.conflicts.map((x) => x.entry)], [[1], [5]], "the resolution's base had the fourth, which this car lacks");
});

test("in a shallow clone nothing is known, least of all a conflict", async () => {
  const c = await clone([{ "a.txt": lines(40, { 5: "one" }) }]);
  writeFileSync(join(c.train.git.dir, "shallow"), `${c.main}\n`);
  const answer = await build(c.train, c.input, c.entries, help);
  assert.match(answer.is === "unknown" ? answer.why : "", /is shallow/);
});

test("the default branch is merged first, and what it already has is contained", async () => {
  const c = await clone(apart.slice(0, 3));
  const main = c.commit({}, c.entries[0]!.sha, 60);
  const built = value(await build(c.train, { ...c.input, sync: main }, c.entries, help));
  assert.deepEqual([built.sync?.sha, built.contained, built.placed], [main, [1], [2, 3]]);
  assert.equal(value(await c.train.contains(built.tip.sha, main)), true);
});

test("a full car leaves the others for later, and one that is left out for another reason takes no room", async () => {
  const c = await clone([{ "a.txt": lines(40, { 5: "one" }) }, { "a.txt": lines(40, { 5: "two" }) }, ...apart.slice(0, 3)]);
  const lost = { ...c.entries[0]!, sha: "f".repeat(40) };
  const built = value(await build(c.train, { ...c.input, max: 2 }, [lost, ...c.entries.slice(1)], help));
  assert.deepEqual([built.placed, built.conflicts], [[2, 3], []]);
  const met = value(await build(c.train, { ...c.input, max: 2 }, c.entries, help));
  assert.deepEqual([met.placed, met.conflicts.map((one) => one.entry)], [[1, 3], [2]]);
});

test("a commit nobody can bring is unknown, and the build goes on without its entry", async () => {
  const c = await clone(apart.slice(0, 2), async (cmd, args, opts) => (args.includes("fetch") ? { code: 128, stdout: "", stderr: "fatal: unable to access: timed out" } : exec(cmd, args, opts)));
  const lost = { ...c.entries[0]!, sha: "1".repeat(40) };
  assert.deepEqual(value(await build(c.train, c.input, [lost, c.entries[1]!], help)).placed, [2]);
  assert.equal((await build(c.train, c.input, [lost], help)).is, "unknown");
  assert.equal((await c.train.contains(c.main, lost.sha)).is, "unknown");
});

test("commits that are gone are named, and the others come without a fetch for each", async () => {
  const from = await clone(apart.slice(0, 6));
  let fetches = 0;
  const gone = ["1", "2"].map((digit) => digit.repeat(40));
  const to = await clone([], async (cmd, args, opts) => {
    if (!args.includes("fetch")) return exec(cmd, args, opts);
    fetches++;
    const named = gone.find((sha) => args.includes(sha));
    if (named) return { code: 128, stdout: "", stderr: `fatal: remote error: upload-pack: not our ref ${named}` };
    const wanted = args.filter((arg) => /^[0-9a-f]{40}$/.test(arg));
    execFileSync("git", ["unpack-objects", "-q"], { cwd: to.train.git.dir, env: { ...process.env, GIT_DIR: to.train.git.dir }, input:
      execFileSync("git", ["pack-objects", "--revs", "--stdout", "-q"], { cwd: from.train.git.dir, env: { ...process.env, GIT_DIR: from.train.git.dir }, input: `${wanted.join("\n")}\n` }) });
    return { code: 0, stdout: "", stderr: "" };
  });
  const shas = from.entries.map((entry) => entry.sha);
  const got = await to.train.have([gone[0]!, ...shas, gone[1]!]);
  assert.deepEqual([shas.map((sha) => got.get(sha)!.is), gone.map((sha) => got.get(sha)!.is), fetches], [shas.map(() => "known"), ["refused", "refused"], 3]);
});

test("what a build placed is not used again for a new approval of the same commit, which gives other merge commits", async () => {
  const [one, two] = [await clone(apart.slice(0, 3)), await clone(apart.slice(0, 3))];
  assert.equal((await build(one.train, one.input, one.entries, { ...help, pins: async () => ({ is: "unknown", why: "no answer" }) })).is, "unknown");
  const again = one.entries.map((entry) => ({ ...entry, approval: { ...entry.approval, at: entry.approval.at + 60_000 } }));
  assert.deepEqual(value(await build(one.train, one.input, again, help)), value(await build(two.train, two.input, again, help)));
});

// The check of a car in a build pod: which tests it picks, what it reads in the logs, and what it says when the pod does not end well.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, mock, test } from "node:test";
import { storeArtifact, tempPath } from "../src/build/artifacts.ts";
import { createTask } from "../src/build/tasks.ts";
import { taskEnded } from "../src/data/build/ended.ts";
import { loadTasks } from "../src/data/build/index.ts";
import { jobWait } from "../src/data/train/index.ts";
import { exec } from "../src/github/git.ts";
import { BatchGit } from "../src/merge/batch-git.ts";
import type { Reach } from "../src/train/ask.ts";
import { checkJob } from "../src/train/car-blame.ts";
import { checkCar, planOf, profileOf } from "../src/train/car-check.ts";
import { fmtFailures, lintFailures, newErrors, resultsOf, testFailures } from "../src/train/car-logs.ts";
import { PACKAGES_MAX, testsOf, treeOf, type Line, type Sources } from "../src/train/car-tests.ts";
import { FORMAT_EACH_SCRIPT, IMAGE_CARGO, IMAGE_RUSTUP } from "../src/task/lint/format.ts";
import { TrainGit } from "../src/train/git.ts";
import type { Rows } from "../src/train/io.ts";
import type { CarChecked } from "../src/train/types.ts";
import { world } from "./world-db.ts";
import { sqliteOnly } from "./test-db.ts";

let close: (() => void)[] = [];
afterEach(() => { for (const one of close) one(); close = []; });

const lines = (file: string, ...text: string[]): Line[] => text.map((one, i) => ({ file, at: i + 1, text: one }));
const ROOT = lines("Cargo.toml", "[workspace]", 'members = ["crates/*"]', 'exclude = ["crates/fuzz"]');
const selected = ({ marks, ...tree }: Sources) => testsOf(marks, treeOf(tree));
const UI = lines("crates/ui/Cargo.toml", "[package]", 'name = "photo-ui"', "[lib]", 'path = "src/facade.rs"');
/** Whether the filters pick a test, by the regular expressions in them. */
const picks = (filters: readonly string[], name: string) => filters.some((one) => [...one.matchAll(/test\(\/(.*?)\/\)/g)].some(([, re]) => new RegExp(re!).test(name)));

test("the tests of a changed file are found by its module, also where another file names it", () => {
  const { targets, filters, files, left } = selected({
    manifests: [...ROOT, ...UI], roots: ["crates/ui/tests/it/main.rs"],
    mounts: lines("crates/ui/src/panels/layers.rs", '#[path = "layers_empty_tests.rs"]', "#[cfg(test)]", "mod empty_tests;"),
    marks: [
      ...lines("crates/ui/src/panels/layers_empty_tests.rs", "#[test]"),
      ...lines("crates/ui/src/canvas/mod.rs", "mod draw {", "mod tests {", "    #[tokio::test(flavor = \"current_thread\")]"),
      ...lines("crates/ui/tests/it/brush.rs", "#[test]"),
      // Support code that no test binary is built from, a file without a crate, and one without a test.
      ...lines("crates/ui/tests/common/mod.rs", "#[test]"), ...lines("scripts/x.rs", "#[test]"), ...lines("crates/ui/src/a.rs", "mod tests {", "    // #[test]"),
    ],
  });
  // Of single packages, Cargo would build the dependencies again with fewer features than the warm target has.
  assert.deepEqual(targets, ["--workspace", "--lib", "--bins", "--test=it"]);
  assert.deepEqual(files.map((one) => one.file).toSorted(), ["crates/ui/src/canvas/mod.rs", "crates/ui/src/panels/layers_empty_tests.rs", "crates/ui/tests/it/brush.rs"]);
  assert.equal(left, 0);
  for (const name of ["panels::layers::empty_tests::it_works", "canvas::tests::deep::draws", "brush::paints"]) assert.ok(picks(filters, name), name);
  for (const name of ["panels::layers::tests::other", "canvas::draw::tests::x", "canvas::tests_more::x", "brush::inner::x"]) assert.ok(!picks(filters, name), name);
});

test("a car with too many test files runs some of them and says how many it leaves out", () => {
  const all = Array.from({ length: 12 }, (_, i) => `c${i}`);
  const { files, left } = selected({
    manifests: [...ROOT, ...all.flatMap((name) => lines(`crates/${name}/Cargo.toml`, "[package]", `name = "${name}"`))], roots: [], mounts: [],
    marks: all.flatMap((name) => Array.from({ length: 100 }, (_, i) => lines(`crates/${name}/src/t${i}.rs`, "#[test]")).flat()),
  });
  assert.ok(new Set(files.map((one) => one.pkg)).size <= PACKAGES_MAX && files.length > 0);
  assert.equal(files.length + left, 1200);
});

test("tests that Cargo's workspace does not build are left out, or Cargo refuses the whole run", () => {
  const crates: Sources = {
    manifests: [
      ...ROOT, ...UI, ...lines("crates/fuzz/Cargo.toml", "[package]", 'name = "fuzz"'), ...lines("crates/own/Cargo.toml", "[package]", 'name = "own"', "[workspace]"), ...lines("tools/gen/Cargo.toml", "[package]", 'name = "gen"'),
      ...lines("crates/cli/Cargo.toml", "[package]", 'name = "cli"', "autotests = false", "[[test]]", 'name = "gpu"', 'required-features = ["gpu"]', "[[test]]", 'name = "it"'),
    ],
    roots: ["crates/cli/tests/it/main.rs", "crates/cli/tests/gpu.rs", "crates/cli/tests/off.rs"], mounts: [],
    marks: ["crates/fuzz/src/a.rs", "crates/own/src/a.rs", "tools/gen/src/a.rs", "crates/cli/tests/gpu.rs", "crates/cli/tests/off.rs", "crates/cli/tests/it/a.rs"].flatMap((file) => lines(file, "#[test]")),
  };
  const { files, targets, outside } = selected(crates);
  assert.deepEqual([files.map((one) => one.binary), targets, outside.length], [["cli::it"], ["--workspace", "--test=it"], 5]);
  // It also refuses a name that needs features in another package.
  const gated = lines("crates/gpu/Cargo.toml", "[package]", 'name = "gpu"', "[[test]]", 'name = "it"', 'required-features = ["gpu"]');
  assert.deepEqual(selected({ ...crates, manifests: [...crates.manifests, ...gated] }).targets, ["--workspace", "--tests"]);
});

test("files that mount each other in loops and fans cost a bounded number of steps", () => {
  const all = Array.from({ length: 30 }, (_, i) => `crates/ui/src/m${i}.rs`);
  // Each of them mounts all of them: the ways through are 30 to the power of any depth.
  const mounts = all.flatMap((file) => all.flatMap((_, i) => lines(file, `#[path = "m${i}.rs"]`, `mod x${i};`)).map((line, at) => ({ ...line, at })));
  const { files } = selected({ manifests: [...ROOT, ...UI], roots: [], mounts, marks: all.flatMap((file) => lines(file, "#[test]")) });
  assert.ok(files.length <= all.length * 50);
});

test("the repository's profile is used unless it tries a failed test again by itself", () => {
  assert.equal(profileOf("[profile.ci]\nfail-fast = false\n"), "ci");
  assert.equal(profileOf("[profile.ci]\nretries = 2\n"), "default");
  assert.equal(profileOf("[profile.default]\n"), "default");
});

test("formatting: the first difference of each file that was asked for, and not what a file says", () => {
  const diff = "diff -uN a/crates/ui/src/a.rs b/crates/ui/src/a.rs\n--- a/crates/ui/src/a.rs\t2026-01-01\n+++ b/crates/ui/src/a.rs\t2026-01-01\n@@ -10,5 +10,5 @@\n fn a() {\n     x();\n-  b()\n+    b()\n diff -uN a/crates/ui/src/other.rs b/crates/ui/src/other.rs\n"
    + "diff -uN a/crates/ui/src/not_asked.rs b/crates/ui/src/not_asked.rs\n@@ -1 +1 @@\n-x\n+y\n";
  const found = fmtFailures(diff, new Set(["crates/ui/src/a.rs", "crates/ui/src/other.rs"]));
  assert.deepEqual(found.map(({ file, line }) => [file, line]), [["crates/ui/src/a.rs", 12]]);
  assert.match(found[0]!.text, /^@@ -10,5 .*\n fn a\(\)/);
});

test("a log made of the heads of failures is read in one go", () => {
  const many = 400_000;
  assert.ok(lintFailures("error: x\n --> crates/a/src/lib.rs:1:1\n".repeat(many)).length <= 1);
  assert.ok(lintFailures(Array.from({ length: many }, (_, i) => `error: x${i}\n --> crates/a/src/lib.rs:1:1\n`).join("")).length < many);
  assert.ok(testFailures(`     Summary [   1.0s] 1 tests run\n${"  TRY 2 FAIL [   0.003s] (2/6) a b\n".repeat(many)}`, []).length < many);
  assert.deepEqual(lintFailures("error: no place\n".repeat(many)), []);
});

test("lint: errors with a place in the repository, once each, and no warnings or errors of dependencies", () => {
  const error = "\u001b[0m\u001b[1m\u001b[38;5;9merror[E0609]\u001b[0m: no field `x` on type `Doc`\n  \u001b[0m--> crates/doc/src/lib.rs:7:9\n   |\n7  |     doc.x\n   |         ^ unknown field\n\n";
  const log = `    Checking doc v0.1.0\nwarning: unused import\n --> crates/doc/src/b.rs:1:5\n\n${error}error: could not compile \`doc\` (lib) due to 1 previous error\n${error}`
    + "error: this expression creates a reference\n   --> crates/ui/src/c.rs:3:4\n    |\n    = help: for further information visit https://rust-lang.github.io/rust-clippy/rust-1.100.0/index.html#needless_borrow\n    = note: `-D clippy::needless-borrow` implied by `-D warnings`\n\n"
    + "error[E0432]: unresolved import\n --> /cache/cargo/registry/src/index/dep-1.0.0/src/lib.rs:1:5\n\nerror: linking with `cc` failed: exit status: 1\n";
  assert.deepEqual(lintFailures(log).map(({ file, line, name }) => [file, line, name]), [["crates/doc/src/lib.rs", 7, "E0609"], ["crates/ui/src/c.rs", 3, "clippy::needless_borrow"]]);
  assert.match(lintFailures(log)[0]!.text, /^error\[E0609\]: no field[^]*unknown field$/);
});

/** As nextest 0.9.150 prints it. */
const NEXTEST = `  TRY 1 FAIL [   0.003s] (───) photo-ui panels::layers::empty_tests::boom
  TRY 1 FAIL [   0.004s] (───) photo-ui panels::layers::empty_tests::flaky
  TRY 2 PASS [   0.003s] (4/6) photo-ui panels::layers::empty_tests::flaky
────────────
     Summary [   4.006s] 6 tests run: 2 passed (1 flaky), 2 failed, 1 timed out, 0 skipped
  TRY 2 FAIL [   0.003s] (2/6) photo-ui panels::layers::empty_tests::boom
  stdout ───

    running 1 test
      TRY 2 FAIL [   0.001s] (1/1) photo-ui tests::somebody_elses

  stderr ───

    thread 'panels::layers::empty_tests::boom' (2899475) panicked at crates/ui/src/panels/layers_empty_tests.rs:2:78:
    assertion \`left == right\` failed: ${"long ".repeat(400)}

  TRY 2 ABRT [   1.096s] (5/6) photo-ui::it brush::paints
   TRY 2 TMT [   2.002s] (6/6) photo-ui::it brush::hangs
error: test run failed
`;
const BOOM = "crates/ui/src/panels/layers_empty_tests.rs";

test("tests: those that failed twice, with the file that holds them, and not what a test printed", () => {
  const files = [{ file: BOOM, pkg: "photo-ui", binary: "photo-ui", match: ["panels::layers::empty_tests::[^:]+$"], sure: true }];
  const found = testFailures(NEXTEST, files);
  assert.deepEqual(found.map(({ file, line, name }) => [file, line, name]), [[BOOM, 2, "photo-ui panels::layers::empty_tests::boom"], [null, null, "photo-ui::it brush::paints"]]);
  assert.match(found[0]!.text, /^thread '.*\nassertion/);
  assert.ok(found[0]!.text.length <= 1000);
  assert.deepEqual(testFailures("error: could not compile `photo-ui` (lib test) due to 1 previous error\n", files), []);
});

test("what is quoted in public has the repository's paths, and no other path, credential or terminal code", () => {
  const key = `ghp_${"a1B2".repeat(9)}`, said = (text: string) => testFailures(`     Summary [   1.0s] 1 tests run: 1 failed\n  TRY 2 FAIL [   0.003s] (1/1) photo-ui a::x\n  stderr ───\n${text.replace(/^/gm, "    ")}\n`, [{ file: "crates/ui/src/a.rs", pkg: "photo-ui", binary: "photo-ui", match: ["a::"], sure: true }])[0]!;
  for (const root of ["/src", "/home/runner/_work/photo/photo"]) {
    const { file, line, text } = said(`thread 'a::x' (1) panicked at ${root}/crates/ui/src/a.rs:3:4:\n\u001b[1;31mno\u001b[0m \u001b]8;;http://x\u0007file://${root}/a.png\u001b]8;;\u0007 (${root}/target/debug/x) \u202e\u009b2J${key}\n   at /rustc/abc/library/core/src/panicking.rs:1\n   at /cache/cargo/registry/src/index-1/dep-1.0.0/src/lib.rs:2 /tmp/ab/out.txt`);
    assert.deepEqual([file, line], ["crates/ui/src/a.rs", 3]);
    assert.equal(text, "thread 'a::x' (1) panicked at crates/ui/src/a.rs:3:4:\nno a.png (target/debug/x) [hidden]\n   at …/panicking.rs:1\n   at dep-1.0.0/src/lib.rs:2 …/out.txt");
  }
  // An error without a code is named by its words.
  const [lint] = lintFailures(`error: cannot read /cache/x/y.bin with token=${key}\n --> /src/crates/ui/src/a.rs:1:1\n`);
  assert.deepEqual([lint!.file, lint!.name], ["crates/ui/src/a.rs", "cannot read …/y.bin with token=[hidden]"]);
});

test("a failed test that may be in another file names a file only by the place of its panic", () => {
  const log = (name: string, at = "crates/ui/src/help.rs") => `     Summary [   1.0s] 1 tests run: 1 failed\n  TRY 2 FAIL [   0.003s] (1/1) photo-ui ${name}\n  stderr ───\n    thread 'x' (1) panicked at ${at}:3:4:\n    no\n`;
  const file = (name: string, match: string[], sure = true) => ({ file: name, pkg: "photo-ui", binary: "photo-ui", match, sure });
  const said = (text: string, ...files: ReturnType<typeof file>[]) => testFailures(text, files)[0]!.file;
  const a = file("crates/ui/src/a.rs", ["a::tests::"]);
  assert.equal(said(log("a::tests::x"), a), a.file);
  // A module below the inline one may be a file of its own; the roots of a library and a program share their names; two files may fit.
  assert.equal(said(log("a::tests::deep::x"), a), null);
  assert.equal(said(log("a::tests::x"), { ...a, sure: false }), null);
  assert.equal(said(log("a::tests::x"), a, file("crates/ui/src/b.rs", ["a::tests::[^:]+$"])), null);
  assert.equal(said(log("a::tests::deep::x", a.file), a), a.file);
});

async function setup() {
  const w = await (await world()).repo(), dir = mkdtempSync(join(tmpdir(), "train-car-check-"));
  close.push(() => { w.close(); rmSync(dir, { recursive: true, force: true }); });
  const clone = new BatchGit(exec, dir, "app"), env = { ...process.env, GIT_DIR: clone.dir };
  await clone.init();
  const commit = (ref: string, files: Record<string, string>, parent?: string, merged?: string): string => {
    const changes = Object.entries(files).map(([path, text]) => `M 100644 inline ${path}\ndata ${Buffer.byteLength(text)}\n${text}\n`).join("");
    execFileSync("git", ["fast-import", "--quiet"], { env, input: `commit ${ref}\ncommitter A <a@example.com> 1700000000 +0000\ndata 1\nc\n${parent ? `from ${parent}\n` : ""}${merged ? `merge ${merged}\n` : ""}${changes}` });
    return execFileSync("git", ["rev-parse", ref], { env, encoding: "utf8" }).trim();
  };
  const main = commit("refs/heads/main", { "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n', "crates/ui/Cargo.toml": '[package]\nname = "photo-ui"\n', "crates/ui/src/lib.rs": "mod panels;\n", "crates/ui/src/panels/layers.rs": '#[cfg(test)]\n#[path = "layers_empty_tests.rs"]\nmod empty_tests;\n' });
  const sha = commit("refs/heads/car", { [BOOM]: "#[test]\nfn boom() {}\n" }, main);
  const reach = { db: w.db, git: new TrainGit(clone, "app", { name: "A", email: "a@example.com" }) } as unknown as Reach;
  const rows = { repo: "app", cars: [{ id: "c", parent: null, on: main, members: [], tip: { sha } }], entries: [], culprits: [], jobs: [], seenHead: main } as unknown as Rows;
  await w.db.prepare("INSERT INTO train_waits (repo, what, first_at, tries, next_at) VALUES ('app', ?, 0, 1, 0)").run(jobWait("k"));
  const check = (tip = sha) => checkCar(reach, rows, { key: "k", requestedAt: 0, kind: "car check", input: { sha: tip, on: main }, result: null });
  /** Ends the check's build task as a pod does. */
  const end = async (state: string, logs: Record<string, string> = {}, step = "car-check") => {
    let id: number | undefined;
    while (id === undefined) {
      await new Promise((next) => setTimeout(next, 5));
      id = (await w.db.prepare("SELECT id FROM build_tasks WHERE step = ? AND state = 'queued'").get(step))?.id as number | undefined;
    }
    await w.db.prepare("UPDATE build_tasks SET state = 'running' WHERE id = ?").run(id);
    for (const [name, text] of Object.entries(logs)) { const path = await tempPath(id); writeFileSync(path, text); await storeArtifact(w.db, id, name, path); }
    await w.db.prepare("UPDATE build_tasks SET state = ?, ended_at = ?, summary = 'the pod is gone' WHERE id = ?").run(state, new Date().toISOString(), id);
    await taskEnded(w.db, [id]);
    return (await loadTasks(w.db, [id])).get(id)!;
  };
  return { w, check, end, main, sha, commit, reach, rows };
}

/** As nextest prints a run without second tries. */
const ONCE = (status: string, name = "panels::layers::empty_tests::boom") => `    Starting 1 tests across 1 binaries\n${status.padStart(12)} [   0.004s] (1/1) photo-ui ${name}\n     Summary [   0.005s] 1 tests run\n`;

test("a check says what failed; a pod that did not end well says nothing about the car", async () => {
  const { w, check, end, main, sha } = await setup();
  const lost = check();
  await end("lost", { "format.txt": `diff -uN a/${BOOM} b/${BOOM}\n@@ -1 +1 @@\n-x\n+y\n` });
  assert.equal((await lost).is, "unknown");

  const running = check(), below = end("done", { "tests.txt": `${ONCE("PASS")}\ncar-check exit 0\n` }, "car-check-base");
  const task = await end("done", { "lint.txt": "error: failed to run custom build command\n\ncar-check exit 101\n", "tests.txt": `${NEXTEST}\ncar-check exit 100\n` });
  assert.deepEqual([task.headSha, task.baseSha, task.hasPatch], [sha, main, false]);
  assert.ok(task.plan.at(-1)!.cmd.includes("--workspace"));
  const said = await running, base = await below;
  assert.equal(said.is, "known", JSON.stringify(said));
  const { ran, failed, task: id } = (said as { value: { ran: string[]; failed: { file: string | null; name: string }[]; task: number } }).value;
  // The lint failed in a way that names nothing: it did not pass either.
  assert.deepEqual([ran, id, failed[0]!.file, failed[0]!.name], [["fmt", "tests"], task.id, BOOM, "photo-ui panels::layers::empty_tests::boom"]);
  // Of the car's own tests only the one that failed runs again, below the car, and work that people wait for goes first.
  assert.deepEqual([base.headSha, base.plan.map((step) => step.name)], [main, ["fetch deps", "tests"]]);
  assert.ok(picks(base.plan[1]!.cmd, "panels::layers::empty_tests::boom") && !picks(base.plan[1]!.cmd, "panels::layers::empty_tests::boom_too"));
  assert.ok(task.priority < 0 && base.priority < 0);

  // Another process that asks again reads the same task, and cancels what was left open for a car that is gone.
  const left = await createTask(w.db, { step: "car-check", repo: "app", headSha: "a".repeat(40), plan: task.plan });
  assert.equal(((await check()) as { value: { task: number } }).value.task, task.id);
  assert.equal((await loadTasks(w.db, [left])).get(left)!.state, "cancelled");
});

test("from the pod to the verdict: only the PR that broke the formatting is named, and not the one that changed a file which was not formatted before", async () => {
  const { w, end, main, commit, reach, rows } = await setup();
  const old = "crates/ui/src/old.rs", good = "crates/ui/src/good.rs", fresh = "crates/ui/src/fresh.rs";
  const on = commit("refs/heads/base", { [old]: "fn  a() {}\n", [good]: "fn b() {}\n" }, main);
  const files: Record<string, string>[] = [{ [old]: "fn  a() {}\nfn  c() {}\n" }, { [good]: "fn  b() {}\n" }, { [fresh]: "fn  d() {}\n" }];
  const prs = files.map((files, i) => ({ files, sha: commit(`refs/heads/pr${i}`, files, on) }));
  const tip = prs.reduce((below, { files, sha }) => commit("refs/heads/line", files, below, sha), on);
  const line = { ...rows, train: { carCheck: "on" }, seenHead: on, cars: [{ id: "c", parent: null, on, members: [1, 2, 3], tip: { sha: tip } }], entries: prs.map(({ sha }, i) => ({ id: i + 1, pr: 101 + i, sha })) } as unknown as Rows;
  const job = { key: "k", requestedAt: 0, kind: "car check", input: { sha: tip, on }, result: null } as const;
  const logs = { "format.txt": [old, good, fresh].map((file) => `diff -uN a/${file} b/${file}\n@@ -1 +1 @@\n-fn  x() {}\n+fn x() {}\n`).join(""), "lint.txt": "\ncar-check exit 0\n" };

  // Without the word of the second pod nobody is named, and the next try does not check the car again.
  const lost = checkJob(reach, line, job);
  const first = await end("done", logs);
  const base = await end("lost", {}, "car-check-base");
  assert.equal((await lost).is, "unknown");
  assert.equal(base.headSha, on);
  // A new file cannot have been unformatted before.
  assert.equal(base.plan[0]!.cmd.at(-1), `${old} ${good}`);

  const running = checkJob(reach, line, job);
  await end("done", { "formatted.txt": `${good}\n` }, "car-check-base");
  const done = await running;
  assert.ok(done.is === "known", JSON.stringify(done));
  assert.deepEqual(done.value.flatMap((one) => (one.is === "verdict" ? [one.verdict.entries] : [])).toSorted(), [[2], [3]]);
  const result = done.value.flatMap((one) => (one.is === "job" ? [one.result as CarChecked] : []))[0]!;
  assert.deepEqual([result.task, result.failed.map(({ file }) => file).toSorted()], [first.id, [fresh, good]]);
  assert.equal((await w.db.prepare("SELECT COUNT(*) AS n FROM build_tasks WHERE step = 'car-check'").get())!.n, 1);
});

test("what fails on the commit below the car too is nobody's", async () => {
  const { check, end } = await setup();
  const lint = (...names: string[]) => names.map((name) => `error: ${name}\n --> crates/ui/src/lib.rs:1:1\n\n`).join("");
  const mine = check();
  await end("done", { "lint.txt": `${lint("old", "new")}\ncar-check exit 101\n`, "tests.txt": `${NEXTEST}\ncar-check exit 100\n` });
  await end("done", { "lint.txt": `${lint("old")}\ncar-check exit 101\n`, "tests.txt": `${ONCE("FAIL")}\ncar-check exit 100\n` }, "car-check-base");
  const done = await mine;
  assert.ok(done.is === "known", JSON.stringify(done));
  const { failed, others } = done.value;
  assert.deepEqual([failed.map(({ name }) => name), others?.map(({ name }) => name).toSorted()], [["new"], ["old", "photo-ui panels::layers::empty_tests::boom", "photo-ui::it brush::paints"]]);
});

test("without an answer from below a step blames nobody, and the other step still counts", async () => {
  const { check, end } = await setup(), running = check();
  await end("done", { "lint.txt": "error: new\n --> crates/ui/src/lib.rs:1:1\n\ncar-check exit 101\n", "tests.txt": `${NEXTEST}\ncar-check exit 100\n` });
  await end("done", { "lint.txt": "error: new\n\ncar-check exit 124\n", "tests.txt": `${ONCE("PASS")}\ncar-check exit 0\n` }, "car-check-base");
  const done = await running;
  assert.deepEqual(done.is === "known" && done.value.failed.map(({ step }) => step), ["tests"]);
});

test("an error below that the car does not have may have hidden others, so none is called new", () => {
  const log = (...names: string[]) => names.map((name) => `error: ${name}\n --> crates/ui/src/a.rs:1:1\n\n`).join("") + "error: could not compile `photo-ui` (lib) due to 1 previous error\n";
  const isNew = (here: string, below: string) => { const say = newErrors(here, below); return say && lintFailures(here).filter(say).map(({ name }) => name); };
  assert.deepEqual(isNew(log("a", "b"), log("a")), ["b"]);
  assert.equal(isNew(log("b"), log("a")), null);
  assert.equal(isNew(log("b"), "error: could not compile `photo-core` (lib) due to 2 previous errors\n"), null);
});

test("a failed test in a binary that the commit below does not have is new and blames nobody, and no second pod is asked", async () => {
  const { check, end, commit, main, rows } = await setup();
  const file = "crates/new/src/a.rs", sha = commit("refs/heads/fresh", { "crates/new/Cargo.toml": '[package]\nname = "fresh"\n', "crates/new/src/lib.rs": "mod a;\n", [file]: "#[test]\nfn x() {}\n" }, main);
  rows.cars[0]!.tip.sha = sha;
  const running = check(sha);
  await end("done", { "lint.txt": "\ncar-check exit 0\n", "tests.txt": `     Summary [   1.0s] 1 tests run: 1 failed\n  TRY 2 FAIL [   0.003s] (1/1) fresh a::x\n\ncar-check exit 100\n` });
  const done = await running;
  assert.ok(done.is === "known", JSON.stringify(done));
  assert.deepEqual([done.value.failed, done.value.others?.map((one) => [one.file, one.isNew])], [[], [[file, true]]]);
});

test("a failed test counts only when the second pod says that it passed below, and one that is not there is new", async () => {
  const said = async (below: string) => {
    const { check, end } = await setup(), running = check();
    await end("done", { "lint.txt": "\ncar-check exit 0\n", "tests.txt": `${NEXTEST}\ncar-check exit 100\n` });
    await end("done", { "tests.txt": below }, "car-check-base");
    const done = await running;
    assert.ok(done.is === "known", JSON.stringify(done));
    return [done.value.failed.map(({ file }) => file), done.value.others?.filter(({ isNew }) => isNew).map(({ file }) => file)];
  };
  assert.deepEqual(await said(`${ONCE("SLOW")}${ONCE("PASS")}\ncar-check exit 0\n`), [[BOOM], []]);
  assert.deepEqual(await said("    Starting 0 tests across 1 binaries\n\ncar-check exit 0\n"), [[], [BOOM]]);
  // Without an answer nobody knows whether it is new.
  assert.deepEqual(await said("error: could not compile `photo-ui`\n\ncar-check exit 101\n"), [[], []]);
});

test("the second pod's log: a test that passed in each binary that has it, and one that is only slow or not there", () => {
  const { seen, passed } = resultsOf(["PASS", "SLOW"].map((status) => ONCE(status, "a::fine")).join("") + ONCE("SLOW", "a::hangs") + ONCE("PASS", "a::twice") + ONCE("FAIL", "a::twice"));
  assert.deepEqual([[...seen], [...passed]], [["photo-ui a::fine", "photo-ui a::hangs", "photo-ui a::twice"], ["photo-ui a::fine"]]);
});

test("a check that takes too long is given up with nothing run, and no other run is queued for it", { skip: sqliteOnly("the hours this test lets pass also end a connection to Postgres") }, async () => {
  const { w, check } = await setup();
  await createTask(w.db, { step: "car-check-base", repo: "app", headSha: "b".repeat(40), plan: [{ name: "x", cmd: ["true"], network: "none", timeoutSec: 60 }] });
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() + 1000 });
  try {
    let done: Awaited<ReturnType<typeof check>> | undefined;
    void check().then((answer) => { done = answer; });
    const isQueued = async () => (await w.db.prepare("SELECT id FROM build_tasks WHERE step = 'car-check'").get()) !== undefined;
    while (!done && !(await isQueued())) await new Promise((next) => setImmediate(next));
    for (let i = 0; i < 100_000 && !done; i++) { mock.timers.tick(60_000); await new Promise((next) => setImmediate(next)); }
    assert.ok(done?.is === "known", JSON.stringify(done));
    assert.deepEqual([done.value.ran, done.value.failed], [[], []]);
  } finally { mock.timers.reset(); }
  // What another process left for a car that is gone went with it.
  assert.deepEqual((await w.db.prepare("SELECT step, state FROM build_tasks ORDER BY id").all()).map(({ step, state }) => [step, state]), [["car-check-base", "cancelled"], ["car-check", "cancelled"]]);
});

test("a check whose build tasks always fail is given up, and says nothing about the car", async () => {
  const { w, check, end } = await setup();
  for (const state of ["failed", "lost"]) {
    const running = check();
    await end(state);
    assert.equal((await running).is, "unknown");
  }
  const done = await check();
  assert.deepEqual(done.is === "known" && [done.value.ran, done.value.failed], [[], []]);
  assert.equal((await w.db.prepare("SELECT COUNT(*) AS n FROM build_tasks").get())!.n, 2);
});

const RUSTFMT = [process.env["CARGO_HOME"] ?? join(homedir(), ".cargo"), process.env["RUSTUP_HOME"] ?? join(homedir(), ".rustup")] as const;
/** The pod's script, on this machine and in the folder `dir`. */
const formatterIn = (dir: string) => FORMAT_EACH_SCRIPT.replaceAll(IMAGE_CARGO, RUSTFMT[0]).replaceAll(IMAGE_RUSTUP, RUSTFMT[1]).replaceAll("/tmp/w", `${dir}/w`).replaceAll(" /src", ` ${dir}/src`).replaceAll("/out/", `${dir}/out/`);
test("a file is called unformatted only when both rustfmt on the file alone and cargo fmt say so", { skip: !existsSync(join(RUSTFMT[0], "bin/cargo-fmt")) && "no rustfmt" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "train-car-fmt-"));
  close.push(() => rmSync(dir, { recursive: true, force: true }));
  // The order of imports differs between the editions, and a crate of 2021 has files of a crate of 2024 as modules.
  const by2021 = "use a::{b, zz, Zz, A};\n", by2024 = "use a::{A, Zz, b, zz};\n", bad = "fn  a() {}\n", crate = (name: string, edition: string) => `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "${edition}"\n`;
  const files: Record<string, string> = {
    "Cargo.toml": '[workspace]\nmembers = ["old", "new"]\nresolver = "2"\n', "rustfmt.toml": "tab_spaces = 2\n",
    "old/Cargo.toml": crate("old", "2021"), "old/src/lib.rs": `#[path = "../../new/src/lent.rs"]\nmod lent;\n#[path = "../../new/src/own.rs"]\nmod own;\n${bad}`,
    "new/Cargo.toml": crate("new", "2024"), "new/src/lib.rs": "#[rustfmt::skip]\nmod gen_;\nmod deep;\nmod own;\n", "new/src/main.rs": "mod part;\nfn main() {\n  part::a();\n}\n",
    "new/src/gen_.rs": bad, "new/src/orphan.rs": bad, "new/src/lent.rs": by2021, "new/src/own.rs": by2024, "new/src/broken.rs": "fn (\n",
    "new/src/deep/mod.rs": "mod er;\n", "new/src/deep/er.rs": bad, "new/src/part.rs": bad, "new/tests/it.rs": bad, "new/examples/show.rs": bad,
  };
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, "src", path)), { recursive: true }); writeFileSync(join(dir, "src", path), text); }
  mkdirSync(join(dir, "out"));
  const asked = Object.keys(files).filter((path) => path.endsWith(".rs"));
  execFileSync("sh", ["-c", formatterIn(dir), "fmt", asked.join(" ")], { stdio: "pipe" });
  const said = (name: string) => readFileSync(join(dir, "out", name), "utf8");
  assert.deepEqual(fmtFailures(said("format.txt"), new Set(asked)).map(({ file }) => file).toSorted(), ["new/examples/show.rs", "new/src/deep/er.rs", "new/src/part.rs", "new/tests/it.rs", "old/src/lib.rs"]);
  assert.deepEqual(said("formatted.txt").trim().split("\n").toSorted(), ["new/src/deep/mod.rs", "new/src/lib.rs", "new/src/main.rs"]);
  // Hidden by an attribute, in no crate, formatted by the edition of one of its crates only, and not Rust.
  assert.deepEqual([...said("fmt-err.txt").matchAll(/^@@ (.*)$/gm)].map(([, file]) => file).toSorted(), ["new/src/broken.rs", "new/src/gen_.rs", "new/src/lent.rs", "new/src/orphan.rs", "new/src/own.rs"]);
  for (const [path, text] of Object.entries(files)) assert.equal(readFileSync(join(dir, "src", path), "utf8"), text);
});

test("where cargo fmt cannot read the workspace no file is judged", { skip: !existsSync(join(RUSTFMT[0], "bin/cargo-fmt")) && "no rustfmt" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "train-car-fmt-"));
  close.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "out"));
  writeFileSync(join(dir, "src/Cargo.toml"), '[workspace]\nmembers = ["gone"]\n');
  writeFileSync(join(dir, "src/a.rs"), "fn  a() {}\n");
  writeFileSync(join(dir, "src/b.rs"), "fn b() {}\n");
  execFileSync("sh", ["-c", formatterIn(dir), "fmt", "a.rs b.rs"], { stdio: "pipe" });
  assert.deepEqual(["format.txt", "formatted.txt", "fmt-err.txt"].map((name) => existsSync(join(dir, "out", name))), [false, false, true]);
});

test("without a changed test the pod runs no tests", () => {
  assert.deepEqual(planOf(selected({ marks: [], mounts: [], manifests: UI, roots: [] }), "ci", ["src/a.rs"]).map((step) => step.name), ["fetch deps", "fmt", "lint"]);
});

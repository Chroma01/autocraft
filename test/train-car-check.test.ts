// The check of a car in a build pod: which tests it picks, what it reads in the logs, and what it says when the pod does not end well.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { storeArtifact, tempPath } from "../src/build/artifacts.ts";
import { loadTasks, wakeWaiters } from "../src/data/build/index.ts";
import { exec } from "../src/github/git.ts";
import { BatchGit } from "../src/merge/batch-git.ts";
import type { Reach } from "../src/train/ask.ts";
import { checkCar, planOf, profileOf } from "../src/train/car-check.ts";
import { fmtFailures, lintFailures, testFailures } from "../src/train/car-logs.ts";
import { PACKAGES_MAX, testsOf, type Line } from "../src/train/car-tests.ts";
import { TrainGit } from "../src/train/git.ts";
import type { Rows } from "../src/train/io.ts";
import { world } from "./world-db.ts";

let close: (() => void)[] = [];
afterEach(() => { for (const one of close) one(); close = []; });

const lines = (file: string, ...text: string[]): Line[] => text.map((one, i) => ({ file, at: i + 1, text: one }));
const UI = lines("crates/ui/Cargo.toml", "[package]", 'name = "photo-ui"', "[lib]", 'path = "src/facade.rs"');
/** Whether the filters pick a test, by the regular expressions in them. */
const picks = (filters: readonly string[], name: string) => filters.some((one) => [...one.matchAll(/test\(\/(.*?)\/\)/g)].some(([, re]) => new RegExp(re!).test(name)));

test("the tests of a changed file are found by its module, also where another file names it", () => {
  const { packages, targets, filters, files, left } = testsOf({
    manifests: UI, roots: ["crates/ui/tests/it/main.rs"],
    mounts: lines("crates/ui/src/panels/layers.rs", '#[path = "layers_empty_tests.rs"]', "#[cfg(test)]", "mod empty_tests;"),
    marks: [
      ...lines("crates/ui/src/panels/layers_empty_tests.rs", "#[test]"),
      ...lines("crates/ui/src/canvas/mod.rs", "mod draw {", "mod tests {", "    #[tokio::test(flavor = \"current_thread\")]"),
      ...lines("crates/ui/tests/it/brush.rs", "#[test]"),
      // Support code that no test binary is built from, a file without a crate, and one without a test.
      ...lines("crates/ui/tests/common/mod.rs", "#[test]"), ...lines("scripts/x.rs", "#[test]"), ...lines("crates/ui/src/a.rs", "mod tests {", "    // #[test]"),
    ],
  });
  assert.deepEqual(packages, ["photo-ui"]);
  assert.deepEqual(targets, ["--lib", "--bins", "--test=it"]);
  assert.deepEqual(files.map((one) => one.file).toSorted(), ["crates/ui/src/canvas/mod.rs", "crates/ui/src/panels/layers_empty_tests.rs", "crates/ui/tests/it/brush.rs"]);
  assert.equal(left, 0);
  for (const name of ["panels::layers::empty_tests::it_works", "canvas::tests::deep::draws", "brush::paints"]) assert.ok(picks(filters, name), name);
  for (const name of ["panels::layers::tests::other", "canvas::draw::tests::x", "canvas::tests_more::x", "brush::inner::x"]) assert.ok(!picks(filters, name), name);
});

test("a car with too many test files runs some of them and says how many it leaves out", () => {
  const all = Array.from({ length: 12 }, (_, i) => `c${i}`);
  const { packages, files, left } = testsOf({
    manifests: all.flatMap((name) => lines(`crates/${name}/Cargo.toml`, "[package]", `name = "${name}"`)), roots: [], mounts: [],
    marks: all.flatMap((name) => Array.from({ length: 100 }, (_, i) => lines(`crates/${name}/src/t${i}.rs`, "#[test]")).flat()),
  });
  assert.ok(packages.length <= PACKAGES_MAX && files.length > 0);
  assert.equal(files.length + left, 1200);
});

test("the repository's profile is used unless it tries a failed test again by itself", () => {
  assert.equal(profileOf("[profile.ci]\nfail-fast = false\n"), "ci");
  assert.equal(profileOf("[profile.ci]\nretries = 2\n"), "default");
  assert.equal(profileOf("[profile.default]\n"), "default");
});

test("formatting: the first difference of each file, by its path in the repository", () => {
  const log = "Diff in /home/runner/_work/app/app/crates/ui/src/a.rs:12:\n fn a() {\n-  b()\n+    b()\n }\nDiff in /home/runner/_work/app/app/crates/ui/src/a.rs:40:\n-x\nDiff in \u001b[1m/src/build.rs:1:\u001b[0m\n-y\n+z\n";
  assert.deepEqual(fmtFailures(log).map(({ file, line }) => [file, line]), [["crates/ui/src/a.rs", 12], ["build.rs", 1]]);
  assert.match(fmtFailures(log)[0]!.text, /^Diff in .*\n fn a\(\) \{\n- {2}b\(\)/);
  assert.deepEqual(fmtFailures("error: 'cargo-fmt' is not installed for the toolchain\n"), []);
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
  const files = [{ file: BOOM, pkg: "photo-ui", binary: "photo-ui", match: ["panels::layers::empty_tests::[^:]+$"] }];
  const found = testFailures(NEXTEST, files);
  assert.deepEqual(found.map(({ file, line, name }) => [file, line, name]), [[BOOM, 2, "panels::layers::empty_tests::boom"], [null, null, "brush::paints"]]);
  assert.match(found[0]!.text, /^thread '.*\nassertion/);
  assert.ok(found[0]!.text.length <= 1000);
  assert.deepEqual(testFailures("error: could not compile `photo-ui` (lib test) due to 1 previous error\n", files), []);
});

async function setup() {
  const w = await (await world()).repo(), dir = mkdtempSync(join(tmpdir(), "train-car-check-"));
  close.push(() => { w.close(); rmSync(dir, { recursive: true, force: true }); });
  const clone = new BatchGit(exec, dir, "app"), env = { ...process.env, GIT_DIR: clone.dir };
  await clone.init();
  const commit = (ref: string, files: Record<string, string>, parent?: string): string => {
    const changes = Object.entries(files).map(([path, text]) => `M 100644 inline ${path}\ndata ${Buffer.byteLength(text)}\n${text}\n`).join("");
    execFileSync("git", ["fast-import", "--quiet"], { env, input: `commit ${ref}\ncommitter A <a@example.com> 1700000000 +0000\ndata 1\nc\n${parent ? `from ${parent}\n` : ""}${changes}` });
    return execFileSync("git", ["rev-parse", ref], { env, encoding: "utf8" }).trim();
  };
  const main = commit("refs/heads/main", { "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n', "crates/ui/Cargo.toml": '[package]\nname = "photo-ui"\n', "crates/ui/src/lib.rs": "mod panels;\n", "crates/ui/src/panels/layers.rs": '#[cfg(test)]\n#[path = "layers_empty_tests.rs"]\nmod empty_tests;\n' });
  const sha = commit("refs/heads/car", { [BOOM]: "#[test]\nfn boom() {}\n" }, main);
  const reach = { db: w.db, git: new TrainGit(clone, "app", { name: "A", email: "a@example.com" }) } as unknown as Reach;
  const rows = { repo: "app", cars: [{ id: "c", parent: null, on: main, members: [], tip: { sha } }], entries: [], culprits: [], jobs: [], seenHead: main } as unknown as Rows;
  const check = () => checkCar(reach, rows, { key: "k", requestedAt: 0, kind: "car check", input: { sha, on: main }, result: null });
  /** Ends the check's build task as a pod does. */
  const end = async (state: string, logs: Record<string, string> = {}) => {
    let id: number | undefined;
    while (id === undefined) {
      await new Promise((next) => setTimeout(next, 5));
      id = (await w.db.prepare("SELECT id FROM build_tasks WHERE step = 'car-check' AND state = 'queued'").get())?.id as number | undefined;
    }
    await w.db.prepare("UPDATE build_tasks SET state = 'running' WHERE id = ?").run(id);
    for (const [name, text] of Object.entries(logs)) { const path = await tempPath(id); writeFileSync(path, text); await storeArtifact(w.db, id, name, path); }
    await w.db.prepare("UPDATE build_tasks SET state = ?, ended_at = ?, summary = 'the pod is gone' WHERE id = ?").run(state, new Date().toISOString(), id);
    wakeWaiters();
    return (await loadTasks(w.db, [id])).get(id)!;
  };
  return { check, end, main, sha };
}

test("a check says what failed; a pod that did not end well says nothing about the car", async () => {
  const { check, end, main, sha } = await setup();
  const lost = check();
  await end("lost", { "fmt.txt": `Diff in /src/${BOOM}:1:\n-x\n\ncar-check exit 1\n` });
  assert.equal((await lost).is, "unknown");

  const running = check();
  const task = await end("done", { "fmt.txt": "\ncar-check exit 0\n", "lint.txt": "error: failed to run custom build command\n\ncar-check exit 101\n", "tests.txt": `${NEXTEST}\ncar-check exit 100\n` });
  assert.deepEqual([task.headSha, task.baseSha, task.hasPatch], [sha, main, false]);
  assert.ok(task.plan.at(-1)!.cmd.includes("--package=photo-ui"));
  const said = await running;
  assert.equal(said.is, "known", JSON.stringify(said));
  const { ran, failed, task: id } = (said as { value: { ran: string[]; failed: { file: string | null; name: string }[]; task: number } }).value;
  // The lint failed in a way that names nothing: it did not pass either.
  assert.deepEqual([ran, id, failed[0]!.file, failed[0]!.name], [["fmt", "tests"], task.id, BOOM, "panels::layers::empty_tests::boom"]);

  // Another process that asks again reads the same task.
  assert.equal(((await check()) as { value: { task: number } }).value.task, task.id);
});

test("without a changed test the pod runs no tests", () => {
  assert.deepEqual(planOf(testsOf({ marks: [], mounts: [], manifests: UI, roots: [] }), "ci").map((step) => step.name), ["fetch deps", "fmt", "lint"]);
});

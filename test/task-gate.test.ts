// The gate (design 3.2): a refusal names every problem the harness steps find, only a change they pass reaches lint, the push
// check and the push, an exception holds only for what the instruction names, a held, cancelled or goal-less item gets no push,
// and the real push goes to the PR's branch with the lease on the task's head only under the item core's grant.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { test } from "node:test";
import { SCRATCH } from "./scratch.ts";
import { sqliteOnly } from "./test-db.ts";
import { connectDb, type Db as RawDb } from "./helpers/raw-db.ts";
import type { Db } from "../src/db/index.ts";
import { ensureItemRow, insertQuestion, writeItemRow } from "../src/data/item/index.ts";
import { insertTask, moveTask } from "../src/data/task/index.ts";
import { changeContext, dependencies, gate, lease, mechanical, pushPrHead, type GateDeps } from "../src/task/gate.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { createTask, MAX_PATCH_BYTES } from "../src/build/tasks.ts";
import { cancelTasks, failQueuedTasks, loadTasks, type TaskRecord } from "../src/data/build/index.ts";
import { awaitBuildTask, errorLines, GateCannot, licencesOnPod, LINT_STEP, lintOnPod, newErrors, readBuildTest } from "../src/task/build-check.ts";
import { storeArtifact, tempPath } from "../src/build/artifacts.ts";
import { taskEnded } from "../src/data/build/ended.ts";
import { InfraError } from "../src/effects/infra.ts";
import { lintPlan } from "../src/task/lint/index.ts";
import type { Exec } from "../src/github/git.ts";
import { FORK_WORKFLOWS_REASON } from "../src/github/push-error.ts";
import { reloadRepoOwners } from "../src/repos.ts";
import type { TreeReader } from "../src/task/protected.ts";
import { deniedPush, type GateInput, type Task, type TaskKind } from "../src/task/contract.ts";
import type { By, Facts, ItemRow, Question } from "../src/item/contract.ts";
import type { SessionReport } from "../src/task/contract.ts";
import { applyCommands, withAnswers } from "../src/commands/apply.ts";
import { applyIntent } from "../src/item/reduce.ts";
import { fixKind } from "../src/task/kinds/fix.ts";
import { trackRepo } from "./helpers/repos.ts";

const BASE = "a".repeat(40), MOVED = "b".repeat(40), PUSHED = "c".repeat(40);
const AT = "2026-11-29T00:00:00Z";
const MIRA: By = { login: "mira", at: AT, via: "github" };

const MANIFEST = "[package]\nname = \"app\"\n\n[dependencies]\nserde = \"1\"\n";
/** A tree per commit: the base, and the commit the session made on it. */
function tree(commit: Record<string, string>, base: Record<string, string> = { "Cargo.toml": MANIFEST, "src/lib.rs": "" }): TreeReader {
  const at: Record<string, Record<string, string>> = { [BASE]: base, [PUSHED]: { ...base, ...commit } };
  return {
    git: async (args) => ({ code: 0, stdout: Object.keys(at[args[3]!] ?? {}).join("\n") }),
    file: async (sha, path) => (at[sha]?.[path] !== undefined ? { ok: true, content: at[sha]![path]! } : { ok: false }),
  };
}

/** A Rust file whose change drops one test's attribute and function, ignores another and silences a lint split over lines. */
const LIB = [
  "@@ -10,14 +10,13 @@ mod tests {",
  "     use super::*;",
  "-    #[test]",
  "-    fn parses_empty() {",
  "-        assert!(parse(\"\").is_ok());",
  "-    }",
  "+    #[",
  "+        // a comment between the parts",
  "+        allow(dead_code)",
  "+    ]",
  "+    fn helper() {}",
  "     #[test]",
  "+    #[ignore]",
  "     fn parses_long() {",
  "         assert!(parse(\"aaaa\").is_ok());",
  "     }",
  " }",
].join("\n");
const ROUNDTRIP = { path: "tests/roundtrip.rs", status: "deleted", patch: "@@ -1,2 +0,0 @@\n-#[test]\n-fn roundtrip() {}" } as const;
const REGEX = { path: "Cargo.toml", status: "modified", patch: "@@ -4,2 +4,3 @@ [dependencies]\n [dependencies]\n serde = \"1\"\n+regex = \"1\"" } as const;
const WITH_REGEX = { "Cargo.toml": `${MANIFEST}regex = "1"\n` };

const taskOf = (kind: TaskKind, instruction: string | null = null, requestedBy: By | null = null): Task => ({
  id: 1, item: { repo: "app", number: 7 }, kind, scope: kind === "do" ? "push" : null, pushes: true, instruction, trigger: {}, requestedBy,
  headAtStart: BASE, state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: 1,
  createdAt: AT, endedAt: null,
});
const input = (t: Task, diff: GateInput["diff"]): GateInput => ({ task: t, repo: "app", base: BASE, commit: PUSHED, diff, scopeSentence: "Fixes parts 1 and nothing else." });

function deps(calls: string[], files: Record<string, string> = {}, licence: string | null = "MIT OR Apache-2.0"): GateDeps {
  return {
    tree: async () => tree(files),
    lint: async () => { calls.push("lint"); return []; },
    pushCheck: async () => { calls.push("push-check"); return []; },
    push: async () => { calls.push("push"); return { ok: true, head: PUSHED }; },
    licences: async (_i, crates) => { calls.push("licences"); return new Map(crates.map((c) => [c, licence])); },
    npmLicences: async (_i, packages) => { calls.push("npm-licences"); return new Map(packages.map((p) => [p.name, licence])); },
  };
}

/** A PR at `head` whose row has goal merge from mira at BASE, and a running task of `kind`. */
async function world(head: string, kind: TaskKind, o: { requestedBy?: By | null; instruction?: string | null; row?: Partial<ItemRow> } = {}): Promise<{ db: Db; task: Task }> {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "gate-")), "t.db"));
  await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid) VALUES ('app', 7, 'pr', 'OPEN', 't', 'b', ?)").run(head);
  const row = await ensureItemRow(db, { repo: "app", number: 7 }, "pr", AT);
  await writeItemRow(db, { ...row, state: "working", goal: "merge", started: MIRA, approved: MIRA, acceptedHead: BASE, ...o.row }, row.version);
  const spec = { item: { repo: "app", number: 7 }, kind, scope: kind === "do" ? "push" as const : null, pushes: true, instruction: o.instruction ?? null, trigger: {}, requestedBy: o.requestedBy ?? null, headAtStart: BASE };
  const t = await insertTask(db, spec, AT);
  await moveTask(db, t.id, ["queued"], { state: "running", at: AT });
  return { db, task: { ...t, state: "running" } };
}

const codes = (ps: { code: string; path?: string }[]): string[] => ps.map((p) => `${p.code}${p.path ? ` ${p.path}` : ""}`);

test("a refusal names every problem the harness finds, and nothing past it runs", async () => {
  const calls: string[] = [];
  const w = await world(MOVED, "ci-fix");
  const r = await gate(w.db, input(w.task, [{ path: ".github/workflows/ci.yml", status: "modified", patch: "@@ -1 +1 @@\n-on: push\n+on: pull_request" }, { path: "src/lib.rs", status: "modified", patch: LIB }, ROUNDTRIP, REGEX]), deps(calls, WITH_REGEX));
  assert.equal(r.pass, false);
  if (r.pass) return;
  assert.equal(r.step, "lease", "the first step that refused");
  for (const want of ["head-moved", "protected-path .github/workflows/ci.yml", "test-deleted tests/roundtrip.rs", "test-deleted", "allow-attribute src/lib.rs", "test-ignored src/lib.rs", "dependency-kind Cargo.toml"])
    assert.ok(codes(r.problems).includes(want), `${want} named in ${codes(r.problems).join(", ")}`);
  assert.ok(r.problems.some((p) => p.code === "test-deleted" && p.detail.includes("parses_empty")), "the deleted test is named");
  assert.ok(!r.problems.some((p) => p.detail.includes("roundtrip()")), "a deleted test file is named once, as the file");
  assert.deepEqual(calls, [], "no pod, model call or push for a refused change");

  // The same test change asked for in so many words, at the current head, by a maintainer's instruction: it passes every step and pushes.
  const say = "Remove the test parses_empty, delete tests/roundtrip.rs, add #[allow(dead_code)] on helper, ignore parses_long and add regex";
  const ok = await world(BASE, "do", { requestedBy: MIRA, instruction: say });
  const pass = await gate(ok.db, input(ok.task, [{ path: "src/lib.rs", status: "modified", patch: LIB }, ROUNDTRIP, REGEX]), deps(calls, WITH_REGEX));
  assert.equal(pass.pass, true, JSON.stringify(pass));
  assert.deepEqual(calls, ["licences", "lint", "push-check", "push"]);

  // A licence off the allowed list is named in the same refusal as a moved head, before the build pod and the push check.
  calls.length = 0;
  const g = await world(MOVED, "do", { requestedBy: MIRA, instruction: "add regex" });
  const gpl = await gate(g.db, input(g.task, [REGEX]), deps(calls, WITH_REGEX, "GPL-3.0-only"));
  assert.ok(!gpl.pass && gpl.step === "lease" && gpl.problems.some((p) => p.code === "dependency-licence" && p.detail.includes("regex")), JSON.stringify(gpl));
  assert.deepEqual(calls, ["licences"]);
});

test("an exception holds only for the lint, test, file or module the instruction names", async () => {
  const refused = async (kind: TaskKind, instruction: string, diff: GateInput["diff"], files: Record<string, string>, want: string[]) => {
    const i = input(taskOf(kind, instruction, MIRA), diff);
    const ctx = await changeContext(tree(files), i);
    const found = [...mechanical(i, ctx), ...await dependencies(i, deps([], files), ctx, {} as Db)];
    for (const w of want) assert.ok(codes(found).includes(w), `"${instruction}": ${w} named in ${codes(found).join(", ")}`);
  };
  const rs = (patch: string) => [{ path: "src/lib.rs", status: "modified" as const, patch }];
  const lints = `${MANIFEST}\n[lints.clippy]\nall = "allow"\n`;
  await refused("do", "use expect() instead of unwrap", rs("@@ -1,0 +1,1 @@\n+#![allow(clippy::all)]"), {}, ["allow-attribute src/lib.rs"]);
  await refused("do", "fix the clippy warnings, do not allow lints", [{ path: "Cargo.toml", status: "modified", patch: "@@ -5,0 +6,3 @@\n+\n+[lints.clippy]\n+all = \"allow\"" }], { "Cargo.toml": lints }, ["allow-attribute Cargo.toml"]);
  await refused("do", "do not allow dead_code", rs("@@ -1,0 +1,1 @@\n+#[allow(dead_code)]"), {}, ["allow-attribute src/lib.rs"]);
  await refused("do", "fix the test; ignore the formatting nits", rs(LIB), {}, ["test-ignored src/lib.rs"]);
  await refused("do", "remove the unused import in the tests module", [...rs(LIB), ROUNDTRIP], {}, ["test-deleted tests/roundtrip.rs", "test-deleted"]);
  // A noun asks for the deletion only when no verb before it keeps the file.
  for (const keep of ["avoid the deletion of tests/roundtrip.rs", "revert the removal of tests/roundtrip.rs", "prevent any deletion of tests/roundtrip.rs"])
    await refused("do", keep, [ROUNDTRIP], {}, ["test-deleted tests/roundtrip.rs"]);
  // Tests switched off without deleting them: a conditional ignore, an unlisted test module, a test cfg rewritten.
  await refused("fix", "fix part 1", rs("@@ -1,3 +1,4 @@\n #[test]\n+#[cfg_attr(windows, ignore)]\n fn parses_long() {\n }"), {}, ["test-ignored src/lib.rs"]);
  await refused("fix", "fix part 1", rs("@@ -1,2 +1,1 @@\n pub fn parse() {}\n-mod tests;"), {}, ["test-deleted"]);
  await refused("fix", "fix part 1", rs("@@ -1,3 +1,3 @@\n-#[cfg(test)]\n+#[cfg(any())]\n mod tests {\n }"), {}, ["test-deleted src/lib.rs"]);
  await refused("fix", "fix part 1", rs("@@ -1,3 +1,3 @@\n-#[cfg(test)]\n+#[cfg(feature = \"never\")]\n mod checks {\n }"), {}, ["test-deleted src/lib.rs", "test-deleted"]);
  // A build script named by the manifest, a dotted workspace dependency, a source out of the repository.
  await refused("fix", "fix part 1", [
    { path: "Cargo.toml", status: "modified", patch: "@@ -2,1 +2,2 @@\n name = \"app\"\n+build = \"src/gen.rs\"" }, { path: "src/gen.rs", status: "added", patch: "@@ -0,0 +1 @@\n+fn main() {}" },
  ], { "Cargo.toml": MANIFEST.replace("name = \"app\"\n", "name = \"app\"\nbuild = \"src/gen.rs\"\n"), "src/gen.rs": "fn main() {}" }, ["protected-path src/gen.rs", "protected-path Cargo.toml"]);
  await refused("ci-fix", "make CI pass", [{ path: "Cargo.toml", status: "modified", patch: "@@ -1,2 +1,3 @@\n serde = \"1\"\n+serde_json.workspace = true" }], { "Cargo.toml": `${MANIFEST}serde_json.workspace = true\n` }, ["dependency-kind Cargo.toml"]);
  await refused("do", "add the x crate", [{ path: "Cargo.toml", status: "modified", patch: "@@ -5,1 +5,2 @@\n serde = \"1\"\n+x = { path = \"../../x\" }" }], { "Cargo.toml": `${MANIFEST}x = { path = "../../x" }\n` }, ["protected-path Cargo.toml"]);
});

test("a merge of the default branch is judged only on what it adds beyond both parents", async () => {
  const MAIN = "d".repeat(40);
  const crate = (name: string) => ({ [`crates/${name}/Cargo.toml`]: `[package]\nname = "${name}"\n`, [`crates/${name}/build.rs`]: "fn main() {}" });
  const head = { "Cargo.toml": MANIFEST, "src/lib.rs": "" }, main = { ...head, ...crate("fonts"), "Cargo.toml": `${MANIFEST}regex = "1"\n` };
  const merged = (extra: Record<string, string>): TreeReader => {
    const at: Record<string, Record<string, string>> = { [BASE]: head, [MAIN]: main, [PUSHED]: { ...main, ...extra } };
    return {
      git: async (args) => ({ code: 0, stdout: Object.keys(at[args[3]!] ?? {}).join("\n") }),
      file: async (sha, path) => (at[sha]?.[path] !== undefined ? { ok: true, content: at[sha]![path]! } : { ok: false }),
    };
  };
  const found = async (kind: TaskKind, extra: Record<string, string>, diff: GateInput["diff"], parents: string[] = [MAIN]) => {
    const i: GateInput = { ...input(taskOf(kind), diff), parents };
    const ctx = await changeContext(merged(extra), i);
    return codes([...mechanical(i, ctx), ...await dependencies(i, deps([]), ctx, {} as Db)]);
  };
  // A build script and a dependency only the default branch has pass; judged against the PR head alone they are refused.
  assert.deepEqual(await found("update", {}, []), []);
  assert.ok((await found("update", {}, [], [])).includes("protected-path crates/fonts/build.rs"));
  const resolved = [{ path: "Cargo.toml", status: "modified" as const, patch: "@@ -5,1 +5,2 @@\n serde = \"1\"\n+regex = \"1\"" }];
  assert.deepEqual(await found("conflict", {}, resolved), []);
  // A build script or a dependency neither parent has is still refused.
  assert.ok((await found("update", crate("gen"), [])).includes("protected-path crates/gen/build.rs"));
  assert.ok((await found("conflict", { "Cargo.toml": `${main["Cargo.toml"]}x = "1"\n` }, resolved)).includes("dependency-kind Cargo.toml"));
});

test("a conflict resolution that settles pins may pin a tracked repo at a commit neither side pins, and changes no other dependency", async () => {
  const MAIN = "d".repeat(40), [A, B, C] = ["1", "2", "3"].map((x) => x.repeat(40)) as [string, string, string];
  const man = (rev: string, more = "", repo = "acme/craft-libs") => `[package]\nname = "app"\n\n[dependencies]\ncraft-core = { git = "https://github.com/${repo}", rev = "${rev}" }\n${more}`;
  const lock = (rev: string, ...more: string[]) => `version = 4\n\n[[package]]\nname = "craft-core"\nversion = "0.1.0"\nsource = "git+https://github.com/acme/craft-libs?rev=${rev}#${rev}"\n`
    + more.map((n) => `\n[[package]]\nname = "${n}"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`).join("");
  const at: Record<string, Record<string, string>> = { [BASE]: { "Cargo.toml": man(A), "Cargo.lock": lock(A) }, [MAIN]: { "Cargo.toml": man(B), "Cargo.lock": lock(B, "itoa") } };
  const run = async (toml: string, cargoLock: string, o: { settles?: boolean; licence?: string } = {}) => {
    const files: Record<string, Record<string, string>> = { ...at, [PUSHED]: { "Cargo.toml": toml, "Cargo.lock": cargoLock } };
    const reader: TreeReader = {
      git: async (args) => ({ code: 0, stdout: Object.keys(files[args[3]!] ?? {}).join("\n") }),
      file: async (sha, path) => (files[sha]?.[path] !== undefined ? { ok: true, content: files[sha]![path]! } : { ok: false }),
    };
    const i: GateInput = {
      ...input(taskOf("conflict"), [{ path: "Cargo.toml", status: "modified", patch: "" }, { path: "Cargo.lock", status: "modified", patch: "" }]), parents: [MAIN],
      ...(o.settles === false ? {} : { settlesPins: ["acme/craft-libs"] }),
    };
    const asked: string[] = [];
    const d = { ...deps([]), licences: async (_i: GateInput, crates: string[]) => { asked.push(...crates); return new Map(crates.map((c) => [c, o.licence ?? "MIT"])); } };
    const ctx = await changeContext(reader, i, { tracked: new Set(["acme/craft-libs"]) });
    return { found: codes([...mechanical(i, ctx), ...await dependencies(i, d, ctx, {} as Db)]), asked };
  };
  assert.deepEqual(await run(man(C), lock(C, "itoa")), { found: [], asked: [] });
  assert.ok((await run(man(C), lock(C, "itoa"), { settles: false })).found.includes("dependency-kind Cargo.toml"), "only a resolution told to settle pins");
  assert.ok((await run(man(C, 'x = "1"\n'), lock(C, "itoa"))).found.includes("dependency-kind Cargo.toml"), "another dependency");
  assert.ok((await run(man(C, "", "evil/craft-libs"), lock(C, "itoa"))).found.includes("dependency-kind Cargo.toml"), "another source");
  const added = await run(man(C), lock(C, "itoa", "left-pad"), { licence: "GPL-3.0" });
  assert.deepEqual([added.asked, added.found], [["left-pad"], ["dependency-licence"]], "a package neither side's lockfile has");
});

test("a test the default branch removed, or a test renamed with its body, is not a test the change deletes", async () => {
  const MAIN = "d".repeat(40), FORK = "e".repeat(40);
  const page = (tests: string) => `pub fn page() {}\n\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn kept() { assert!(true); }\n${tests}}\n`;
  const dropped = "\n    #[test]\n    fn dropped_on_main() { assert_eq!(1, 1); }\n";
  const drop = [{ path: "src/pages.rs", status: "modified" as const, patch: `@@ -5,6 +5,3 @@ mod tests {\n     #[test]\n     fn kept() { assert!(true); }\n-\n-    #[test]\n-    fn dropped_on_main() { assert_eq!(1, 1); }\n }` }];
  const deleted = async (sides: Record<string, Record<string, string>>, diff: GateInput["diff"], parents?: string[]) => {
    const reader: TreeReader = {
      // FORK is the merge base of the PR head and the default branch; a test without it has none that git could find.
      git: async (args) => args[0] === "merge-base" ? (sides[FORK] ? { code: 0, stdout: `${FORK}\n` } : { code: 1, stdout: "" })
        : { code: args[0] === "cat-file" ? 1 : 0, stdout: Object.keys(sides[args[3]!] ?? {}).join("\n") },
      file: async (sha, path) => (sides[sha]?.[path] !== undefined ? { ok: true, content: sides[sha]![path]! } : { ok: false }),
    };
    const i: GateInput = { ...input(taskOf("conflict"), diff), ...(parents && { parents }) };
    return mechanical(i, await changeContext(reader, i)).filter((p) => p.code === "test-deleted").map((p) => p.detail);
  };
  const head = { "Cargo.toml": MANIFEST, "src/pages.rs": page(dropped) }, main = { ...head, "src/pages.rs": page("") };
  // A merge whose resolution keeps the default branch's removal deletes nothing; the same change made on the PR alone does.
  assert.deepEqual(await deleted({ [BASE]: head, [MAIN]: main, [FORK]: head, [PUSHED]: main }, drop, [MAIN]), []);
  assert.ok((await deleted({ [BASE]: head, [PUSHED]: main }, drop)).some((d) => d.includes("dropped_on_main")));
  // A merge that drops a test the default branch still has deletes it.
  assert.ok((await deleted({ [BASE]: head, [MAIN]: head, [FORK]: head, [PUSHED]: main }, drop, [MAIN])).some((d) => d.includes("dropped_on_main")));
  // A test the PR added, which the default branch never had, is not the default branch's removal: dropping it deletes it. So does
  // a merge whose merge base git could not give.
  assert.ok((await deleted({ [BASE]: head, [MAIN]: main, [FORK]: main, [PUSHED]: main }, drop, [MAIN])).some((d) => d.includes("dropped_on_main")));
  assert.ok((await deleted({ [BASE]: head, [MAIN]: main, [PUSHED]: main }, drop, [MAIN])).some((d) => d.includes("dropped_on_main")));

  // A rename that keeps the test's body deletes nothing; a rename that also changes what the test checks does.
  const named = (name: string, check: string) => ({ "Cargo.toml": MANIFEST, "src/lib.rs": `#[test]\nfn ${name}() {\n    assert_eq!(parse("a"), ${check});\n}\n` });
  const rename = (check: string) => [{ path: "src/lib.rs", status: "modified" as const, patch: `@@ -1,4 +1,4 @@\n #[test]\n-fn old_name() {\n-    assert_eq!(parse("a"), Ok(1));\n+fn new_name() {\n+    assert_eq!(parse("a"), ${check});\n }` }];
  assert.deepEqual(await deleted({ [BASE]: named("old_name", "Ok(1)"), [PUSHED]: named("new_name", "Ok(1)") }, rename("Ok(1)")), []);
  assert.ok((await deleted({ [BASE]: named("old_name", "Ok(1)"), [PUSHED]: named("new_name", "parse(\"a\")") }, rename("parse(\"a\")"))).some((d) => d.includes("old_name")));

  // A test file moved keeps its tests only where they still run: another test path passes; a new file outside the test paths
  // (no `mod` line compiles it), or a same-named test with another body in a file that was already there, does not.
  const src = "#[test]\nfn roundtrip() {\n    assert_eq!(parse(\"a\"), Ok(1));\n}\n";
  const gone = { path: "tests/roundtrip.rs", status: "deleted" as const, patch: "@@ -1,4 +0,0 @@\n-#[test]\n-fn roundtrip() {\n-    assert_eq!(parse(\"a\"), Ok(1));\n-}" };
  const added = (path: string) => ({ path, status: "added" as const, patch: "@@ -0,0 +1,4 @@\n+#[test]\n+fn roundtrip() {\n+    assert_eq!(parse(\"a\"), Ok(1));\n+}" });
  const moved = (to: string) => deleted({ [BASE]: { "Cargo.toml": MANIFEST, "tests/roundtrip.rs": src }, [PUSHED]: { "Cargo.toml": MANIFEST, [to]: src } }, [gone, added(to)]);
  assert.deepEqual(await moved("tests/parse/roundtrip.rs"), []);
  assert.ok((await moved("src/roundtrip.rs")).some((d) => d.includes("tests/roundtrip.rs")));
  const own = "#[test]\nfn roundtrip() {\n    assert_eq!(1, 1);\n}\n";
  const edit = { path: "src/lib.rs", status: "modified" as const, patch: "@@ -1,4 +1,5 @@\n #[test]\n fn roundtrip() {\n     assert_eq!(1, 1);\n+    assert_eq!(2, 2);\n }" };
  const withOwn = { "Cargo.toml": MANIFEST, "src/lib.rs": own };
  assert.ok((await deleted({ [BASE]: { ...withOwn, "tests/roundtrip.rs": src }, [PUSHED]: { ...withOwn, "src/lib.rs": `${own}// edited\n` } }, [gone, edit])).some((d) => d.includes("tests/roundtrip.rs")));
});

test("a conflict resolution may give a test module the cfg line one side has it under, and no other", async () => {
  const MAIN = "d".repeat(40), FORK = "e".repeat(40);
  const lib = (...mods: string[]) => ["pub mod page;", ...mods, "pub fn last() {}", ""].join("\n");
  const under = (name: string, cfg = "test") => `#[cfg(${cfg})]\nmod ${name};`;
  type Sides = { ours: string; theirs: string; fork: string; result: string };
  const refusals = async (s: Sides, patch: string, kind: TaskKind = "conflict", bases = [FORK]) => {
    const at: Record<string, string> = { [BASE]: s.ours, [MAIN]: s.theirs, [FORK]: s.fork, [PUSHED]: s.result };
    const reader: TreeReader = {
      git: async (args) => args[0] === "merge-base" ? { code: 0, stdout: `${bases.join("\n")}\n` } : { code: args[0] === "cat-file" ? 1 : 0, stdout: "Cargo.toml\nsrc/lib.rs" },
      file: async (sha, path) => (path === "src/lib.rs" ? { ok: true, content: at[sha]! } : path === "Cargo.toml" ? { ok: true, content: MANIFEST } : { ok: false }),
    };
    const i: GateInput = { ...input(taskOf(kind), [{ path: "src/lib.rs", status: "modified", patch }]), parents: [MAIN] };
    return mechanical(i, await changeContext(reader, i)).map((p) => p.detail);
  };
  const [a, b] = [under("a_tests"), under("b_tests")];
  const both: Sides = { ours: lib(a), theirs: lib(b), fork: lib(), result: lib(a, b) };
  const swapped = { ...both, result: lib(b, a) };
  // The shared attribute line above the markers: the added line falls on whichever module comes second.
  const shared = (first: string, second: string, cfg = "test") => `@@ -1,8 +1,6 @@\n pub mod page;\n #[cfg(test)]\n-<<<<<<< ours\n-mod a_tests;\n-=======\n-mod b_tests;\n->>>>>>> theirs\n+mod ${first};\n+#[cfg(${cfg})]\n+mod ${second};\n pub fn last() {}`;
  assert.deepEqual(await refusals(both, shared("a_tests", "b_tests")), []);
  assert.deepEqual(await refusals(swapped, shared("b_tests", "a_tests")), []);
  // The attribute line inside the markers, on both sides.
  const inside = "@@ -1,9 +1,6 @@\n pub mod page;\n-<<<<<<< ours\n #[cfg(test)]\n mod a_tests;\n-=======\n #[cfg(test)]\n mod b_tests;\n->>>>>>> theirs\n pub fn last() {}";
  assert.deepEqual(await refusals(both, inside), []);
  // A module all sides have as it is, which the diff shows under the added line.
  const old = under("old_tests"), pushedDown = "@@ -1,7 +1,6 @@\n pub mod page;\n #[cfg(test)]\n-<<<<<<< ours\n mod a_tests;\n-=======\n->>>>>>> theirs\n+#[cfg(test)]\n mod old_tests;\n pub fn last() {}";
  assert.deepEqual(await refusals({ ours: lib(a, old), theirs: lib(old), fork: lib(old), result: lib(a, old) }, pushedDown), []);

  const refused = async (s: Sides, patch: string, target: string, kind?: TaskKind) => {
    const found = await refusals(s, patch, kind);
    assert.ok(found.some((d) => d.includes("decides whether tests are compiled") && d.includes(target)), `${target}: ${JSON.stringify(found)}`);
  };
  // A condition neither side has, and an attribute on a module neither side has it on.
  await refused({ ...swapped, result: lib(b, under("a_tests", "any()")) }, shared("b_tests", "a_tests", "any()"), "mod a_tests");
  await refused({ ...swapped, result: lib(b, `#[cfg(any())]\n${a}`) }, shared("b_tests", "a_tests"), "mod a_tests");
  const bare = lib("mod render;"), hidden = "@@ -1,3 +1,4 @@\n pub mod page;\n+#[cfg(test)]\n mod render;\n pub fn last() {}";
  await refused({ ours: bare, theirs: bare, fork: bare, result: lib(under("render")) }, hidden, "mod render");
  // The attribute dropped from a module both sides, or only the pull request, has under it.
  const dropped = "@@ -1,4 +1,3 @@\n pub mod page;\n-#[cfg(test)]\n mod a_tests;\n pub fn last() {}";
  for (const theirs of [lib(a), lib()]) await refused({ ours: lib(a), theirs, fork: theirs, result: lib("mod a_tests;") }, dropped, "mod a_tests");
  // Two modules get their line, and a third loses its own: the hunk counts one added line, on a module that is right.
  const lost = "@@ -1,10 +1,8 @@\n pub mod page;\n #[cfg(test)]\n-<<<<<<< ours\n mod a_tests;\n-#[cfg(test)]\n mod c_tests;\n-=======\n+#[cfg(test)]\n mod b_tests;\n->>>>>>> theirs\n+#[cfg(test)]\n mod old_tests;\n pub fn last() {}";
  await refused({ ours: lib(a, under("c_tests"), old), theirs: lib(b, old), fork: lib(old), result: lib(a, "mod c_tests;", b, old) }, lost, "mod old_tests");
  // A module one side deleted brought back.
  const padded = (first: string, last: string) => lib(first, "pub fn mid() {}", last);
  await refused({ ours: padded(a, "mod o;"), theirs: padded("", "mod q;"), fork: padded(a, ""), result: padded(a, "mod o;\nmod q;") }, "@@ -1,2 +1,4 @@\n pub mod page;\n+#[cfg(test)]\n+mod a_tests;\n pub fn mid() {}", "mod a_tests");
  // The whole file, or a product impl, put under an attribute; a bare test that swaps with its namesake in a module, or moves into
  // a module under an attribute.
  const t = "#[test]\nfn t() {}", hiddenT = `#[cfg(windows)]\n${t}`;
  const swaps = shared("b_tests", "a_tests"), impl = "impl Keys {\n}", w = `#[cfg(windows)]\nmod w {\n${t}\n}`;
  await refused({ ...swapped, result: `#![cfg(windows)]\n${swapped.result}` }, swaps, "mod a_tests");
  await refused({ ours: lib(a, impl), theirs: lib(b, impl), fork: lib(impl), result: lib(b, a, `#[cfg(test)]\n${impl}`) }, swaps, "mod a_tests");
  const inBoth = (outer: string, inner: string) => [outer, `mod y {\n${inner}\n}`];
  for (const [had, has] of [[inBoth(t, hiddenT), inBoth(hiddenT, t)], [[t, w.replace(t, "")], [w]]] as const) {
    await refused({ ours: lib(a, ...had), theirs: lib(b, ...had), fork: lib(...had), result: lib(b, a, ...has) }, swaps, "mod a_tests");
  }
  // A test that leaves a module under an attribute.
  const wide = (had: string[], has: string[], theirs = had) => refused({ ours: lib(a, ...had), theirs: lib(b, ...theirs), fork: lib(...had), result: lib(b, a, ...has) }, swaps, "mod a_tests");
  await wide([w], [t, w.replace(t, "")]);
  // Product code that moves into a module only tests compile.
  const product = "pub fn product() {}", hiddenMod = (inner: string) => `#[cfg(test)]\nmod hidden {\n${inner}\n}`;
  await wide([product, hiddenMod("")], [hiddenMod(product)]);
  // Two tests of one name that swap their attributes.
  const pair = (first: string, second: string) => [`#[cfg(${first})]\n#[test]\nfn t() { one(); }`, `#[cfg(${second})]\n#[test]\nfn t() { two(); }`];
  await wide(pair("unix", "windows"), pair("windows", "unix"));
  // Two match arms of one pattern under an attribute, whose guards or bodies swap.
  const arms = (first: string, second: string) => [`fn pick(e: E) {\n    match e {\n        #[cfg(test)]\n        E::A { x } if x < 0 => ${first},\n        E::A { x } if x > 0 => ${second},\n        _ => none(),\n    }\n}`];
  await wide(arms("none()", "save(x)"), arms("save(x)", "none()"));
  // An item one side deleted, brought back without its attribute.
  await wide(["#[cfg(unix)]\npub struct Product;"], ["pub struct Product;"], []);
  // A test module that moves into an arm of a macro, or into a macro that drops it.
  for (const into of [(x: string) => `cfg_if! {\n    if #[cfg(any())] {\n    } else {\n${x}\n    }\n}`, (x: string) => `skip! {\n${x}\n}`]) await wide([old, into("")], [into(old)]);
  // An item with its own attribute that moves between two blocks of one name, of which one is under an attribute.
  const step = '#[cfg(any(test, feature = "sim"))]\npub fn step() {}', inImpl = (inner: string) => `impl Keys {\n${inner}\n}`;
  await wide([inImpl(step), `#[cfg(test)]\n${inImpl("")}`], [inImpl(""), `#[cfg(test)]\n${inImpl(step)}`]);
  // Two merge bases: what a side added or removed cannot be told.
  assert.ok((await refusals(swapped, swaps, "conflict", [FORK, "f".repeat(40)])).some((d) => d.includes("mod a_tests")));
  // A name declared twice, whose attributes cannot be told apart, and a task that resolves no conflict.
  const twice = `mod unix {\n    mod a_tests;\n}`;
  await refused({ ...swapped, ours: lib(twice, a), result: lib(twice, b, a) }, shared("b_tests", "a_tests"), "mod a_tests");
  await refused(swapped, shared("b_tests", "a_tests"), "mod a_tests", "ci-fix");
});

test("a resolution's test modules and test functions are judged by the file it leaves: per declaration, under cfg(test) as on their own side, each once, and none lost", async () => {
  const MAIN = "d".repeat(40), FORK = "e".repeat(40), dir = mkdtempSync(join(SCRATCH, "merge-"));
  const at = (name: string) => join(dir, name);
  const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" }).stdout;
  /**
   * `big`: another Rust file of the change, which the clone cannot give on any side (over its size limit); `hidden`: src/lib.rs on the
   * default branch, which the clone cannot give; `kind`: the task's kind; `chose`: the words of the option a person's yes chose.
   */
  type Row = { big?: true; hidden?: true; kind?: TaskKind; chose?: string; moved?: { ours: string; result: string } };
  const BIG = "src/generated.rs", MOVED = "src/moved.rs";
  /** What the gate says of a resolution whose session starts at the file git leaves, markers and all. */
  const refusals = async (fork: string, ours: string, theirs: string, result: string, o: Row = {}) => {
    const sides: Record<string, string> = { fork, ours, theirs, result };
    for (const [name, text] of Object.entries(sides)) writeFileSync(at(name), text);
    writeFileSync(at("seed"), git("merge-file", "-p", "ours", "fork", "theirs"));
    const patch = git("diff", "--no-index", "--no-color", "seed", "result").split("\n").slice(4).join("\n");
    const shas: Record<string, string> = { [BASE]: ours, [MAIN]: theirs, [FORK]: fork, [PUSHED]: result };
    // A file the clone has but cannot give is there for `cat-file -e`.
    const there = (spec: string | undefined) => !!spec && (spec.endsWith(`:${BIG}`) || (spec === `${MAIN}:src/lib.rs`));
    // A file only the pull request has, and the resolution has or lacks: absent on the default branch and at the merge base.
    const movedTo: Record<string, string> = o.moved ? { [BASE]: o.moved.ours, [PUSHED]: o.moved.result } : {};
    const reader: TreeReader = {
      git: async (args) => (args[0] === "merge-base" ? { code: 0, stdout: `${FORK}\n` } : args[0] === "cat-file" ? { code: there(args[2]) ? 0 : 1, stdout: "" } : { code: 0, stdout: "Cargo.toml\nsrc/lib.rs" }),
      file: async (sha, path) => (path === "src/lib.rs" && !(o.hidden && sha === MAIN) ? { ok: true, content: shas[sha]! } : path === MOVED && movedTo[sha] !== undefined ? { ok: true, content: movedTo[sha]! } : path === "Cargo.toml" ? { ok: true, content: MANIFEST } : { ok: false }),
    };
    // The hunks of that file change a line that names no test.
    const diff: GateInput["diff"] = [{ path: "src/lib.rs", status: "modified", patch }, ...(o.big ? [{ path: BIG, status: "modified" as const, patch: "@@ -1 +1 @@\n-pub const N: u8 = 1;\n+pub const N: u8 = 2;" }] : []),
      ...(o.moved ? [{ path: MOVED, status: "modified" as const, patch: "@@ -1 +1 @@\n-pub mod page;\n+pub mod page;" }] : [])];
    const i: GateInput = { ...input({ ...taskOf(o.kind ?? "conflict"), trigger: o.chose ? { chose: o.chose } : {} }, diff), parents: [MAIN] };
    return mechanical(i, await changeContext(reader, i)).map((p) => p.detail);
  };
  const file = (...parts: string[]) => ["pub mod page;", ...parts, "pub fn last() {}", ""].join("\n");
  /** The same file under an inner lint attribute that one side adds to it. */
  const linted = (...parts: string[]) => `#![allow(clippy::module_inception)]\n${file(...parts)}`;
  const under = (name: string) => `#[cfg(test)]\n#[path = "${name}.rs"]\nmod ${name};`, [a, b, c] = [under("a_tests"), under("b_tests"), under("c_tests")];
  const inline = (...tests: string[]) => `#[cfg(test)]\nmod tests {\n    use super::*;\n${tests.map((name) => `    #[test]\n    fn ${name}() {}\n`).join("")}}`;
  const helper = (body: string) => `#[cfg(test)]\nfn helper() -> u8 { ${body} }`;
  const m = (name: string) => `#[cfg(test)]\nmod ${name};`;
  /** A test module of test functions; `t` one of them, with its body. */
  const tests = (...fns: string[]) => file(`#[cfg(test)]\nmod tests {\n    use super::*;\n${fns.join("")}}`);
  const t = (name: string, body = "assert!(true);") => `    #[test]\n    fn ${name}() {\n        ${body}\n    }\n`;
  /** A file of one test at its top, as an integration test is. */
  const top = (body: string) => `#[test]\nfn a() {\n    ${body}\n}\n`;
  // Both sides add a test of one name, which git leaves in the conflict on both sides.
  const twice = [tests(t("a")), tests(t("a"), t("x", "one();"), t("p")), tests(t("a"), t("q"), t("x", "one();")), tests(t("a"), t("q"), t("x", "one();"), t("p"))] as const;
  // Each side replaces test `t` of the merge base by one of its own.
  const replaced = (keep: "ours" | "theirs") => {
    const [ours, theirs] = [tests(t("a"), t("x", "mine();"), t("z")), tests(t("a"), t("y", "theirs();"), t("z"))];
    return [tests(t("a"), t("t", "old();"), t("z")), ours, theirs, keep === "ours" ? ours : theirs] as const;
  };
  // Each side replaces `t`, and the side named also adds `x2` there; the resolution keeps only the other side's replacement.
  const replacedAndAdded = (adds: "ours" | "theirs") => {
    const fork = tests(t("a"), t("t", "old();"), t("z"));
    const [ours, theirs] = [tests(t("a"), t("x", "mine();"), t("z")), tests(t("a"), t("y", "theirs();"), t("z"))];
    return adds === "ours"
      ? [fork, tests(t("a"), t("x", "mine();"), t("x2", "more();"), t("z")), theirs, theirs] as const
      : [fork, ours, tests(t("a"), t("y", "theirs();"), t("y2", "more();"), t("z")), ours] as const;
  };
  // The pull request adds `x` and `w` where the default branch adds `y`; the resolution keeps `y` alone.
  const dropped = (...ours: string[]) => [tests(t("a")), tests(t("a"), ...ours), tests(t("a"), t("y", "two();")), tests(t("a"), t("y", "two();"))] as const;
  // The resolution keeps the pull request's `x` and drops the default branch's `y` (its attribute keeps the dropped one in the hunk).
  const keptX = [tests(t("a")), tests(t("a"), t("x", "one();")), tests(t("a"), t("y", "two();").replace("    #[test]", "    #[should_panic]\n    #[test]")), tests(t("a"), t("x", "one();"))] as const;
  // The pull request takes test module `tests` out of src/lib.rs into src/moved.rs while the default branch changes `t` in it; the
  // resolution drops it from src/lib.rs, and keeps it in src/moved.rs or not. The hunks of src/moved.rs name no test.
  const moved = (keep: boolean, o: Row = {}) => [tests(t("a"), t("t", "old();")), tests(t("a")), tests(t("a"), t("t", "new();")), tests(t("a")), { ...o, moved: { ours: tests(t("t", "old();")), result: keep ? tests(t("t", "old();")) : file() } }] as const;
  const option = "Keep the default branch's test `y` and drop the pull request's test `x`, which it replaces.";
  const cases: [what: string, passes: boolean, fork: string, ours: string, theirs: string, result: string, o?: Row][] = [
    ["one attribute line shared by two new modules", true, file(), file("#[cfg(test)]\nmod a_tests;"), file("#[cfg(test)]\nmod b_tests;"), file("#[cfg(test)]\nmod a_tests;\n#[cfg(test)]\nmod b_tests;")],
    ["a module both sides add, which the marked file has twice", true, file(c), file(a, b, c), file(b, c), file(a, b, c)],
    ["an inline module both sides add tests to, below new modules", true, file(inline("old")), file(a, helper("1"), inline("old", "one")), file(b, inline("old", "two")), file(a, b, helper("1"), inline("old", "one", "two"))],
    ["a module one side deletes beside one the other adds", true, file(a, c), file(a, b, c), file(c), file(b, c)],
    ["a module out of cfg(test)", false, file(), file(a), file(b), file(a, "mod b_tests;")],
    ["a module lost", false, file(c), file(a, c), file(b, c), file(b, c)],
    ["product code under cfg(test)", false, file("mod render;"), file(a, "mod render;"), file(b, "mod render;"), file(a, b, "#[cfg(test)]\nmod render;")],
    ["product code moved into a module only tests compile", false, file("pub fn product() {}", inline("old")), file(a, "pub fn product() {}", inline("old")), file(b, "pub fn product() {}", inline("old")), file(b, a, inline("old").replace("use super::*;", "pub fn product() {}"))],
    // 1. Both sides add a test module at one place: the cfg line git leaves once outside the conflict is given to both.
    ["case 1, beside a file the clone cannot give", true, file(), file(m("entry_alerts_tests")), file(m("units_tests")), file(m("entry_alerts_tests"), m("units_tests")), { big: true }],
    ["case 1, the pull request's module second, in a file the default branch puts under an inner lint attribute", true, file(), file(m("units_tests")), linted(m("entry_alerts_tests")), linted(m("entry_alerts_tests"), m("units_tests"))],
    // 2. Both sides declare one module or test, and the resolution keeps one.
    ["case 2, a module in the conflict and in the list git merged, beside a file the clone cannot give", true, file(m("c_tests")), file(m("a_tests"), m("c_tests")), file(m("b_tests"), m("c_tests"), m("a_tests")), file(m("a_tests"), m("b_tests"), m("c_tests")), { big: true }],
    ["case 2, a module twice in the conflict, in a file the pull request puts under an inner lint attribute", true, file(), linted(m("a_tests"), m("x_tests")), file(m("b_tests"), m("a_tests")), linted(m("a_tests"), m("b_tests"), m("x_tests"))],
    ["case 2, a test function twice in the conflict", true, ...twice],
    ["case 2, a test function twice in the conflict, beside a file the clone cannot give", true, ...twice, { big: true }],
    // 3. rustfmt sorts the list: the pull request's module moves below the default branch's, and the attribute lines with it.
    ["case 3, a sorted list", true, file(m("b_tests"), m("d_tests")), file(m("b_tests"), m("z_tests"), m("d_tests")), linted(m("b_tests"), m("c_tests"), m("d_tests")), linted(m("b_tests"), m("c_tests"), m("d_tests"), m("z_tests")), { big: true }],
    // 4. Both sides replace one test: the version of either side takes the other's place.
    ["case 4, the default branch's replacement kept", true, ...replaced("theirs")],
    ["case 4, the pull request's replacement kept", true, ...replaced("ours")],
    // 5. The option a person chose names the test the resolution drops.
    ["case 5, the chosen option names the test", true, ...dropped(t("x", "one();")), { chose: option }],
    ["case 5, a second test the chosen option does not name", false, ...dropped(t("x", "one();"), t("w", "three();")), { chose: option }],
    ["case 5, the chosen option keeps `y`, and the resolution drops it and keeps `x`", false, ...keptX, { chose: option }],
    ["case 5, the chosen option drops `x` and takes `y`, and the resolution drops `y`", false, ...keptX, { chose: "Drop the pull request's test `x` and take the default branch's test `y`." }],
    ["case 5, the chosen option drops `x`, not `y`, and the resolution drops `y`", false, ...keptX, { chose: "Drop `x`, not `y`." }],
    ["case 5, the chosen option drops `x` rather than `y`, and the resolution drops `y`", false, ...keptX, { chose: "Drop `x` rather than `y`." }],
    ["case 5, the chosen option names the test in a clause about the test", true, ...dropped(t("x", "one();")), { chose: "Drop the test that the pull request adds, `x`, and use the default branch's `y`." }],
    ["case 5, the option's words in a task that resolves no conflict", false, ...dropped(t("x", "one();")), { chose: option, kind: "ci-fix" }],
    // What stays refused.
    ["a test function one side adds, missing", false, ...dropped(t("x", "one();"))],
    ["case 4, the pull request also adds a test beside its replacement, the default branch's replacement kept alone", false, ...replacedAndAdded("ours")],
    ["case 4, the default branch also adds a test beside its replacement, the pull request's replacement kept alone", false, ...replacedAndAdded("theirs")],
    ["case 4, three tests for the one the pull request took out, the default branch's replacement kept alone", false, tests(t("a"), t("t", "old();"), t("z")), tests(t("a"), t("x", "one();"), t("w", "two();"), t("v", "three();"), t("z")), tests(t("a"), t("y", "theirs();"), t("z")), tests(t("a"), t("y", "theirs();"), t("z"))],
    ["case 4, a test both sides added taken for the replacement of the one the pull request lost", false, tests(t("a"), t("t", "old();")), tests(t("a"), t("c", "both();"), t("x", "one();")), tests(t("a"), t("c", "both();")), tests(t("a"), t("c", "both();"))],
    ["case 4, a test the default branch kept under a new attribute, the pull request's replacement missing", false, tests(t("a"), t("t", "old();"), t("z")), tests(t("a"), t("x", "one();"), t("z")), tests(t("a"), t("t", "old();").replace("#[test]", "#[test]\n    #[should_panic]"), t("z")), tests(t("a"), t("t", "old();").replace("#[test]", "#[test]\n    #[should_panic]"), t("z"))],
    ["case 4, a test the default branch kept under a new attribute beside a new test of its own, the pull request's replacement missing", false, tests(t("a"), t("t", "old();"), t("z")), tests(t("a"), t("x", "one();"), t("z")), tests(t("a"), t("t", "old();").replace("#[test]", "#[test]\n    #[should_panic]"), t("y", "two();"), t("z")), tests(t("a"), t("t", "old();").replace("#[test]", "#[test]\n    #[should_panic]"), t("y", "two();"), t("z"))],
    ["a test the pull request replaced while the default branch kept it, its replacement missing", false, tests(t("a"), t("t", "old();"), t("z")), tests(t("a"), t("x", "new();"), t("z")), tests(t("a"), t("t", "changed();"), t("z")), tests(t("a"), t("t", "changed();"), t("z"))],
    ["a test both sides change, emptied", false, tests(t("a", "one();")), tests(t("a", "two();")), tests(t("a", "three();")), tests(t("a", ""))],
    ["a test both sides change, emptied, in a file of tests alone, whose hunk names no module", false, top("one();"), top("two();"), top("three();"), top("")],
    ["a helper both sides change, emptied", true, top("one();").replace("#[test]\n", ""), top("two();").replace("#[test]\n", ""), top("three();").replace("#[test]\n", ""), top("").replace("#[test]\n", "")],
    ["a placeholder the merge base has empty, which the default branch fills in, left empty", false, tests(t("a", "")), tests(t("a", "")), tests(t("a", "one();")), tests(t("a", ""))],
    ["a test both sides add, empty on the pull request and with a body on the default branch, left empty", false, tests(t("a")), tests(t("a"), t("x", "")), tests(t("a"), t("x", "one();")), tests(t("a"), t("x", ""))],
    ["a test both sides add, empty on one side, kept with the body", true, tests(t("a")), tests(t("a"), t("x", "")), tests(t("a"), t("x", "one();")), tests(t("a"), t("x", "one();"))],
    ["a test the default branch empties, kept so", true, tests(t("a", "one();")), tests(t("a", "two();")), tests(t("a", "")), tests(t("a", ""))],
    ["a test no longer marked as a test", false, tests(t("a")), tests(t("a"), t("x", "one();")), tests(t("a"), t("y", "two();")), tests(t("a"), "    fn x() {\n        one();\n    }\n", t("y", "two();"))],
    ["a test ignored", false, tests(t("a")), tests(t("a"), t("x", "one();")), tests(t("a"), t("y", "two();")), tests(t("a"), t("x", "one();").replace("#[test]", "#[test]\n    #[ignore]"), t("y", "two();"))],
    // The pull request moved its test module from src/lib.rs into src/moved.rs; the default branch changed test `t` there.
    ["a test module the pull request moved to another changed file, kept there", true, ...moved(true)],
    ["a test module the pull request moved to another changed file, dropped there by the resolution", false, ...moved(false)],
    ["a test module the pull request moved to another changed file, dropped there, beside a file the clone cannot give", false, ...moved(false, { big: true })],
    ["case 2, a test function twice, in a task that resolves no conflict", false, ...twice, { kind: "ci-fix" }],
    ["case 2, a test function twice, in a file the clone cannot give on the default branch", false, ...twice, { hidden: true }],
    ["case 2, a module twice in the conflict, in a task that resolves no conflict", false, file(), file(m("a_tests"), m("x_tests")), file(m("b_tests"), m("a_tests")), file(m("a_tests"), m("b_tests"), m("x_tests")), { kind: "ci-fix" }],
  ];
  for (const [what, passes, ...files] of cases) {
    const found = await refusals(...files);
    assert.equal(found.length === 0, passes, `${what}: ${JSON.stringify(found)}`);
  }
});

test("a yes to a conflict session's recommended option that drops a test it names: the gate takes the choice for that test, and the session runs again judged as the train's", async () => {
  const MAIN = "d".repeat(40), FORK = "e".repeat(40), CAR = "f".repeat(40);
  const asker: Task = { ...taskOf("conflict"), id: 40, state: "done", outcome: "needs-decision", trigger: { batchResolve: true, base: CAR } };
  const question: Question = {
    id: 9, item: asker.item, kind: "decision", text: "Both sides replace test t: which to keep?", options: [], cause: { kind: "decision", head: BASE, taskId: 40 }, taskId: 40, askedAt: AT, inbox: ["mira"], state: "open",
    recommendation: [{ word: "answer", instructions: "Keep the default branch's test `y` and drop the pull request's test `x`, which it replaces." }],
  };
  const row = { item: asker.item, kind: "pr", state: "asking", goal: "merge", fullReview: false, started: MIRA, approved: MIRA, acceptedHead: BASE, seenHead: null, weight: 5, parts: [],
    authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [],
    carry: null, afterReview: null, version: 1, updatedAt: AT } as unknown as ItemRow;
  const a = applyCommands(row, [{ word: "yes" }], MIRA, { question, head: BASE, seenHead: null, live: { pushing: null, readOnly: [] }, asker });
  const spec = [...a.tasks, ...a.row.requests][0]!;
  assert.equal(spec.kind, "conflict");
  assert.ok(spec.trigger.chose?.includes("`x`") && spec.trigger.ownFaults && spec.trigger.testsByFile, JSON.stringify(spec.trigger));
  const lib = (...fns: string[]) => `#[cfg(test)]\nmod tests {\n${fns.map((n) => `    #[test]\n    fn ${n}() {\n        ${n}();\n    }\n`).join("")}}\n`;
  const patch = "@@ -1,13 +1,7 @@\n #[cfg(test)]\n mod tests {\n     #[test]\n-<<<<<<< ours\n-    fn x() {\n-        x();\n-    }\n-    #[test]\n-    fn w() {\n-        w();\n-    }\n-=======\n     fn y() {\n         y();\n     }\n->>>>>>> theirs\n }";
  const judged = async (ours: string) => {
    const shas: Record<string, string> = { [BASE]: ours, [MAIN]: lib("y"), [FORK]: "", [PUSHED]: lib("y") };
    const reader: TreeReader = {
      git: async (args) => (args[0] === "merge-base" ? { code: 0, stdout: `${FORK}\n` } : { code: args[0] === "cat-file" ? 1 : 0, stdout: "Cargo.toml\nsrc/lib.rs" }),
      file: async (sha, path) => (path === "src/lib.rs" ? { ok: true, content: shas[sha]! } : path === "Cargo.toml" ? { ok: true, content: MANIFEST } : { ok: false }),
    };
    const ran: Task = { ...taskOf("conflict", spec.instruction, spec.requestedBy), trigger: spec.trigger };
    const i: GateInput = { ...input(ran, [{ path: "src/lib.rs", status: "modified", patch: ours.includes("fn w") ? patch : patch.replace(/-    #\[test\]\n-    fn w\(\) \{\n-        w\(\);\n-    \}\n/, "") }]), parents: [MAIN] };
    return mechanical(i, await changeContext(reader, i)).filter((p) => p.code === "test-deleted").map((p) => p.detail);
  };
  assert.deepEqual(await judged(lib("x")), []);
  // The option names `x` only: a second test it drops is still refused.
  const both = await judged(lib("x", "w"));
  assert.ok(both.some((d) => d.includes("`w`")) && !both.some((d) => d.includes("`x`")), JSON.stringify(both));
});

test("a cancelled task, a held item or a goal nobody set gets no push", async () => {
  const calls: string[] = [];
  const clean = [{ path: "src/lib.rs", status: "modified" as const, patch: "@@ -1 +1 @@\n-old\n+new" }];
  const held = await world(BASE, "fix", { row: { state: "parked", parked: { kind: "hold", by: "mira", at: AT } } });
  await moveTask(held.db, held.task.id, ["running"], { state: "cancelled", at: AT });
  const r = await gate(held.db, input(held.task, clean), deps(calls));
  assert.ok(!r.pass && r.step === "lease", JSON.stringify(r));
  for (const want of ["task-ended", "item-parked"]) assert.ok(codes(r.problems).includes(want), `${want} named in ${codes(r.problems).join(", ")}`);
  const idle = await world(BASE, "fix", { row: { state: "idle", goal: null, started: null, approved: null, acceptedHead: null } });
  const n = await gate(idle.db, input(idle.task, clean), deps(calls));
  assert.ok(!n.pass && codes(n.problems).includes("no-goal") && codes(n.problems).includes("head-not-accepted"), JSON.stringify(n));
  assert.deepEqual(calls, []);
});

test("the push goes to the PR's branch with the lease on the task's head, and a moved head, an ended task or the core off pushes nothing", async () => {
  const clean = [{ path: "src/lib.rs", status: "modified" as const, patch: "@@ -1 +1 @@\n-old\n+new" }];
  const { db, task } = await world(BASE, "fix");
  const raw = db as unknown as RawDb;
  await raw.prepare("UPDATE items SET head_repo = 'someone/app', head_ref = 'feature' WHERE repo = 'app' AND number = 7").run();
  await raw.prepare("INSERT INTO repos (name, owner, default_branch) VALUES ('app', 'acme', 'main')").run();
  await reloadRepoOwners(db);
  const pushes: string[][] = [];
  const exec: Exec = async (_cmd, args) => {
    if (args.includes("push")) pushes.push(args);
    return { code: 0, stdout: "", stderr: "" };
  };
  const root = mkdtempSync(join(SCRATCH, "gate-push-"));
  const at = (head: string) => ({ exec, root, live: async () => ({ state: "OPEN" as const, head, draft: false, mergeable: "MERGEABLE" }) });

  const off = await pushPrHead(db, input(task, clean), at(BASE));
  assert.ok(!off.ok && /core is off/.test(off.detail), JSON.stringify(off));
  await writeSetting(db, "core_v2", "1");
  const moved = await pushPrHead(db, input(task, clean), at(MOVED));
  assert.ok(!moved.ok && /moved/.test(moved.detail), JSON.stringify(moved));
  assert.equal(pushes.length, 0);

  const r = await pushPrHead(db, input(task, clean), at(BASE));
  assert.deepEqual(r, { ok: true, head: PUSHED });
  assert.equal(pushes.length, 1);
  assert.ok(pushes[0]!.includes(`--force-with-lease=refs/heads/feature:${BASE}`) && pushes[0]!.includes(`${PUSHED}:refs/heads/feature`), pushes[0]!.join(" "));
  const own = await raw.prepare("SELECT from_oid, to_oid, action FROM own_pushes WHERE repo = 'app' AND number = 7").all() as { from_oid: string; to_oid: string; action: string }[];
  assert.deepEqual(own, [{ from_oid: BASE, to_oid: PUSHED, action: "fixup-push" }]);

  // GitHub refuses workflow changes on a fork's branch whatever the app's permissions: the reason names who can push them.
  const refusing: Exec = async (_cmd, args) => args.includes("push")
    ? { code: 1, stdout: "", stderr: "! [remote rejected] feature (refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission)" }
    : { code: 0, stdout: "", stderr: "" };
  const wf = await pushPrHead(db, input(task, clean), { ...at(BASE), exec: refusing });
  assert.ok(!wf.ok && wf.denied && wf.detail === FORK_WORKFLOWS_REASON, JSON.stringify(wf));

  await moveTask(db, task.id, ["running"], { state: "cancelled", at: AT });
  const ended = await pushPrHead(db, input(task, clean), at(BASE));
  assert.ok(!ended.ok && /cancelled/.test(ended.detail), JSON.stringify(ended));
  assert.equal(pushes.length, 1);
});

test("in the read-only mode the gate's push is refused with the mode's reason, not as a lasting denial or infra to retry, and git pushes nothing", async () => {
  const clean = [{ path: "src/lib.rs", status: "modified" as const, patch: "@@ -1 +1 @@\n-old\n+new" }];
  const { db, task } = await world(BASE, "fix");
  const raw = db as unknown as RawDb;
  await raw.prepare("UPDATE items SET head_repo = 'someone/app', head_ref = 'feature' WHERE repo = 'app' AND number = 7").run();
  await raw.prepare("INSERT INTO repos (name, owner, default_branch) VALUES ('app', 'acme', 'main')").run();
  await reloadRepoOwners(db);
  await writeSetting(db, "core_v2", "1");
  const pushes: string[][] = [];
  const exec: Exec = async (_cmd, args) => {
    if (args.includes("push")) pushes.push(args);
    return { code: 0, stdout: "", stderr: "" };
  };
  const root = mkdtempSync(join(SCRATCH, "gate-push-"));
  const live = async () => ({ state: "OPEN" as const, head: BASE, draft: false, mergeable: "MERGEABLE" });
  const calls: string[] = [];
  process.env.AUTOCRAFT_GITHUB_READ_ONLY = "1";
  let r: Awaited<ReturnType<typeof gate>>;
  try {
    r = await gate(db, input(task, clean), { ...deps(calls), push: async (i, d) => await pushPrHead(d, i, { exec, root, live }) });
  } finally {
    delete process.env.AUTOCRAFT_GITHUB_READ_ONLY;
  }
  assert.ok(!r.pass && r.step === "push" && !r.infra, JSON.stringify(r));
  assert.deepEqual(codes(r.problems), ["push-refused"]);
  assert.equal(deniedPush(r), null);
  assert.match(r.problems[0]!.detail, /read-only evaluation/);
  assert.equal(pushes.length, 0);
});

test("a rate-limited live read before a task's push is a refusal, not an error that ends the run", async () => {
  const clean = [{ path: "src/lib.rs", status: "modified" as const, patch: "@@ -1 +1 @@\n-old\n+new" }];
  const { db, task } = await world(BASE, "fix");
  await writeSetting(db, "core_v2", "1");
  const pushes: string[][] = [];
  const exec: Exec = async (_cmd, args) => {
    if (args.includes("push")) pushes.push(args);
    return { code: 0, stdout: "", stderr: "" };
  };
  const live = async () => { throw new Error("secondary rate limit"); };
  const r = await pushPrHead(db, input(task, clean), { exec, root: mkdtempSync(join(SCRATCH, "gate-push-")), live });
  assert.ok(!r.ok && /live read failed/.test(r.detail), JSON.stringify(r));
  assert.equal(pushes.length, 0);
});

/**
 * The id of the build task that `linted` queues. It polls until the task is there, however long a loaded server takes: a caller that
 * gave up earlier would never end the task, and `linted` would wait for that end for ever. Throws when `linted` ends with no task queued.
 */
const queuedBy = async (db: Db, linted: Promise<unknown>): Promise<number> => {
  let ended: { with: unknown } | null = null;
  void linted.then((r) => { ended = { with: r }; }, (e: unknown) => { ended = { with: e }; });
  for (;;) {
    const before = ended as { with: unknown } | null;
    const { id } = await (db as unknown as RawDb).prepare("SELECT max(id) AS id FROM build_tasks WHERE state = 'queued'").get() as { id: number | null };
    if (id !== null) return id;
    assert.ok(!before, `the lint ended without queueing a build task: ${String(before?.with)}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

test("a merge's lint task checks out the default-branch parent and gets the change from it, not from the PR head", { timeout: 60_000 }, async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "gate-")), "t.db"));
  await trackRepo(db, "app");
  await (db as unknown as RawDb).prepare("INSERT INTO repos (name, owner, default_branch) VALUES ('app', 'acme', 'main')").run();
  await reloadRepoOwners(db);
  const MAIN = "d".repeat(40);
  const tree: TreeReader = {
    git: async (args) => ({
      code: 0,
      stdout: args[0] === "ls-remote" ? `${MAIN}\tHEAD\n` : args[0] === "diff" ? `diff --git a/src/lib.rs b/src/lib.rs\n# ${args.slice(-2).join("..")}\n` : "",
    }),
    file: async () => ({ ok: false }),
  };
  const rs = { path: "src/lib.rs", status: "modified" as const, patch: "diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-a\n+b" };
  const sent = async (i: GateInput) => {
    const linted = lintOnPod(db, i, tree).catch(() => []);
    const id = await queuedBy(db, linted);
    const t = (await loadTasks(db, [id], { patch: true })).get(id)!;
    await cancelTasks(db, { ids: [id] }, "mira");
    await linted;
    return { head: t.headSha, patch: t.patch };
  };
  assert.deepEqual(await sent({ ...input(taskOf("ci-fix"), [rs]), parents: [MAIN] }), { head: MAIN, patch: `diff --git a/src/lib.rs b/src/lib.rs\n# ${MAIN}..${PUSHED}\n` });
  assert.deepEqual(await sent(input(taskOf("fix"), [rs])), { head: BASE, patch: `diff --git a/src/lib.rs b/src/lib.rs\n# ${BASE}..${PUSHED}\n` });
});

/** The tree the lint tests patch: one `.rs` file changed. */
const lintTree = (): TreeReader => ({
  git: async (args) => ({ code: 0, stdout: args[0] === "ls-remote" ? `${"d".repeat(40)}\tHEAD\n` : args[0] === "diff" ? "diff --git a/src/lib.rs b/src/lib.rs\n" : "" }),
  file: async () => ({ ok: false }),
});
const lintFile = { path: "src/lib.rs", status: "modified" as const, patch: "diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-a\n+b" };
const freshLintDb = async (): Promise<Db> => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "gate-")), "t.db"));
  await trackRepo(db, "app");
  await (db as unknown as RawDb).prepare("INSERT INTO repos (name, owner, default_branch) VALUES ('app', 'acme', 'main')").run();
  await reloadRepoOwners(db);
  return db;
};
/**
 * Runs the lint on `i`, ends its task as failed with clippy stopped as `clippy` says (or with `only` as its results, and `log` as
 * the log of its first step), and returns the task and what the lint threw.
 */
const runLint = async (db: Db, i: GateInput, clippy: Record<string, unknown>, only?: Record<string, unknown>[], log?: string): Promise<{ id: number; thrown: unknown }> => {
  const linted = lintOnPod(db, i, lintTree()).then(() => null, (e: unknown) => e);
  const id = await queuedBy(db, linted);
  const [fetch, format] = lintPlan(["src/lib.rs"])!.map((s) => s.name);
  const results = only ?? [{ step: fetch, exitCode: 0, durationMs: 1000, timedOut: false }, { step: format, exitCode: 0, durationMs: 1000, timedOut: false }, { step: "clippy", exitCode: null, durationMs: 3_600_000, timedOut: false, ...clippy }];
  if (log !== undefined) await (db as unknown as RawDb).prepare("INSERT INTO build_task_logs (task_id, seq, step, chunk) VALUES (?, 1, ?, ?)").run(id, String(results[0]!.step), log);
  await (db as unknown as RawDb).prepare("UPDATE build_tasks SET state = 'failed', results = ?, ended_at = ? WHERE id = ?").run(JSON.stringify(results), new Date().toISOString(), id);
  await taskEnded(db, [id]);
  return { id, thrown: await linted };
};
const isInfra = (e: unknown): boolean => e instanceof InfraError && e.layer === "lint";
const isLintTimeout = (e: unknown): boolean => e instanceof GateCannot && e.cannot.rule === "lint-timeout";
/** Runs the lint on `i`, ends its task as failed before any step with `summary` (the pod's refusal), and returns it and what the lint threw. */
const runLintRefused = async (db: Db, i: GateInput, summary: string): Promise<{ id: number; thrown: unknown }> => {
  const linted = lintOnPod(db, i, lintTree()).then(() => null, (e: unknown) => e);
  const id = await queuedBy(db, linted);
  await failQueuedTasks(db, [{ id, summary }], new Date().toISOString());
  return { id, thrown: await linted };
};

test("a lint step stopped for time is infra the first time and a person's question the second at the same head; a memory kill stays infra", { timeout: 120_000 }, async () => {
  const i = input(taskOf("fix"), [lintFile]);
  const db = await freshLintDb();
  const first = await runLint(db, i, { timedOut: true });
  assert.ok(first.thrown instanceof InfraError && first.thrown.layer === "lint", String(first.thrown));
  const second = await runLint(db, i, { timedOut: true });
  assert.ok(second.id !== first.id, "the second try runs a lint task of its own");
  assert.ok(second.thrown instanceof GateCannot && second.thrown.cannot.rule === "lint-timeout", String(second.thrown));
  const detail = (second.thrown as GateCannot).cannot.detail;
  for (const want of ["clippy", String(first.id), String(second.id)]) assert.ok(detail.includes(want), `${want} named in ${detail}`);

  // Out of memory, also on a step marked timed out: infra every time, never a question.
  const oom = await freshLintDb();
  for (const clippy of [{ oomKilled: true }, { oomKilled: true, timedOut: true }]) {
    const r = await runLint(oom, i, clippy);
    assert.ok(r.thrown instanceof InfraError && r.thrown.layer === "lint", String(r.thrown));
  }
});

test("a lint time-out asks only for a step that ran to its cap, and a fetch time-out is a network failure", { timeout: 120_000 }, async () => {
  const i = input(taskOf("fix"), [lintFile]);
  const db = await freshLintDb();
  // Stopped long before the plan's cap: a lost pod or a lower step limit, so the cap is not known and it never asks.
  for (let n = 0; n < 3; n++) assert.ok(isInfra((await runLint(db, i, { timedOut: true, durationMs: 60_000 })).thrown), `try ${n + 1} of a step stopped early`);
  // The dependency fetch stopped for time is a network failure however often it repeats, not a question about the lint's cap.
  const fetchDb = await freshLintDb();
  const fetchName = lintPlan(["src/lib.rs"])![0]!.name;
  for (let n = 0; n < 3; n++) {
    const r = await runLint(fetchDb, i, {}, [{ step: fetchName, exitCode: null, durationMs: 900_000, timedOut: true }]);
    assert.ok(r.thrown instanceof InfraError && r.thrown.layer === "network", `try ${n + 1}: ${String(r.thrown)}`);
  }
});

test("a fetch cargo refused for a lock file stale at the pod base asks a person once, and an unreachable registry stays a network failure", { timeout: 120_000 }, async () => {
  const i = input(taskOf("fix"), [lintFile]);
  const fetchName = lintPlan(["src/lib.rs"])![0]!.name;
  const failed = [{ step: fetchName, exitCode: 101, durationMs: 1000, timedOut: false }];
  const refusal = "error: cannot update the lock file /src/Cargo.lock because --locked was passed to prevent this";
  const stale = await runLint(await freshLintDb(), i, {}, failed, `    Updating crates.io index\n${refusal}\n`);
  assert.ok(!(stale.thrown instanceof InfraError), `not retried as infra: ${String(stale.thrown)}`);
  assert.ok(stale.thrown instanceof GateCannot && stale.thrown.cannot.rule === "stale-lock", String(stale.thrown));
  const detail = (stale.thrown as GateCannot).cannot.detail;
  for (const want of [BASE.slice(0, 8), refusal, String(stale.id)]) assert.ok(detail.includes(want), `${want} named in ${detail}`);

  const down = await runLint(await freshLintDb(), i, {}, failed, "error: failed to download from `https://index.crates.io/config.json`\n");
  assert.ok(down.thrown instanceof InfraError && down.thrown.layer === "network", String(down.thrown));
});

test("a change the pod refuses or cannot apply to its base asks a person once, not a retry as infra", { timeout: 120_000 }, async () => {
  const i = input(taskOf("fix"), [lintFile]);
  // The pod's summary for a refused or unapplied patch: the task ends with no step run, so the lint reads it from the summary.
  for (const summary of ["patch does not apply: error: patch failed: src/lib.rs:1", "patch refused: patch has binary content"]) {
    const r = await runLintRefused(await freshLintDb(), i, summary);
    assert.ok(r.thrown instanceof GateCannot && r.thrown.cannot.rule === "patch-unbuildable", `${summary}: ${String(r.thrown)}`);
    const detail = (r.thrown as GateCannot).cannot.detail;
    for (const want of [BASE.slice(0, 8), String(r.id), summary]) assert.ok(detail.includes(want), `${want} named in ${detail}`);
    assert.equal((r.thrown as GateCannot).cannot.defaultHead, undefined, "a fix's patch base is the PR's head: no default head is recorded");
  }
  // An issue's implementation records the default-branch head it was seeded at (its base), which the question holds on.
  const seeded = await runLintRefused(await freshLintDb(), input(taskOf("implement"), [lintFile]), "patch refused: patch has binary content");
  assert.ok(seeded.thrown instanceof GateCannot && seeded.thrown.cannot.defaultHead === BASE, String(seeded.thrown));
  // A CI fix merges the commit its CI named, so a default-branch move changes nothing for it: none is recorded.
  const ciFix = await runLintRefused(await freshLintDb(), { ...input(taskOf("ci-fix"), [lintFile]), parents: ["b".repeat(40)] }, "patch refused: patch has binary content");
  assert.ok(ciFix.thrown instanceof GateCannot && ciFix.thrown.cannot.defaultHead === undefined, String(ciFix.thrown));
  // One that merged the default branch's tip (the CI named no commit the branch holds) records it: the next try merges the new tip.
  const tip = await runLintRefused(await freshLintDb(), { ...input(taskOf("ci-fix"), [lintFile]), parents: ["b".repeat(40)], followsDefault: true }, "patch refused: patch has binary content");
  assert.ok(tip.thrown instanceof GateCannot && tip.thrown.cannot.defaultHead === "b".repeat(40), String(tip.thrown));
});

test("a build task that ran no step because the pod refused its patch reads as lost with the patch flag; a source download cut short does not", async () => {
  const db = await freshLintDb();
  const read = (summary: string) => readBuildTest(db, { id: 9, headSha: BASE, state: "failed", results: [], summary } as unknown as TaskRecord);
  const refused = await read("patch refused: patch touches a symlink or special file");
  assert.ok(refused.kind === "lost" && refused.patch === true, JSON.stringify(refused));
  const cut = await read("source download failed: HTTP 502");
  assert.ok(cut.kind === "lost" && cut.patch === undefined, JSON.stringify(cut));
});

test("a merge's lint time-outs count per PR head, not per default-branch parent", { timeout: 120_000 }, async () => {
  const db = await freshLintDb();
  const spec = { item: { repo: "app", number: 7 }, kind: "update" as const, scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null };
  const H1 = "1".repeat(40), H2 = "2".repeat(40);
  let last: number | null = null;
  const started = async (head: string): Promise<GateInput> => {
    // One task of the item is live at a time: the one before ends first.
    if (last !== null) await moveTask(db, last, ["queued"], { state: "done", at: new Date().toISOString(), outcome: "failed", result: null });
    await new Promise((r) => setTimeout(r, 5));
    const task = await insertTask(db, { ...spec, headAtStart: head }, new Date().toISOString());
    last = task.id;
    await new Promise((r) => setTimeout(r, 5));
    return { ...input(task, [lintFile]), base: head, parents: [MOVED] };
  };
  // Two PR heads on one default-branch commit: each head's first time-out backs off, its second asks.
  const a = await runLint(db, await started(H1), { timedOut: true });
  assert.ok(isInfra(a.thrown), String(a.thrown));
  const b = await runLint(db, await started(H2), { timedOut: true });
  assert.ok(isInfra(b.thrown), `a first time-out at a new head backs off: ${String(b.thrown)}`);
  const c = await runLint(db, await started(H2), { timedOut: true });
  assert.ok(isLintTimeout(c.thrown), String(c.thrown));
  const detail = (c.thrown as GateCannot).cannot.detail;
  assert.ok(detail.includes(H2.slice(0, 8)) && !detail.includes(MOVED.slice(0, 8)) && detail.includes(String(b.id)) && !detail.includes(String(a.id)), `the head and the earlier task at it named in ${detail}`);
});

test("a resolution for a car is not refused for what the car's commit fails by itself, which one build task per commit tells every session", { timeout: 120_000 }, async () => {
  const db = await freshLintDb(), raw = db as unknown as RawDb, CAR = "d".repeat(40);
  const error = (message: string, line: number, code = "E0428") =>
    JSON.stringify({ reason: "compiler-message", message: { level: "error", message, code: { code }, spans: [{ file_name: "src/dialog.rs", line_start: line, line_end: line, is_primary: true }], rendered: `error[${code}]: ${message}` } });
  const [twice, mine] = [(line: number) => error("the name `alert` is defined multiple times", line), error("cannot find value `gone` in this scope", 9, "E0425")];
  const linted = (number: number) => {
    const task = { ...taskOf("conflict"), item: { repo: "app", number }, trigger: { batchResolve: true as const, base: CAR } };
    return lintOnPod(db, { ...input(task, [lintFile]), parents: [CAR] }, lintTree(), { butBase: true });
  };
  /** The queued tasks of a step, once there are `n`, each ended with what clippy said. */
  const end = async (step: string, n: number, said: (number: number | null) => string[]) => {
    const queued = async () => await raw.prepare("SELECT id, number FROM build_tasks WHERE state = 'queued' AND step = ?").all(step) as { id: number; number: number | null }[];
    for (const stop = Date.now() + 20_000; (await queued()).length < n && Date.now() < stop;) await new Promise((r) => setTimeout(r, 5));
    const rows = await queued();
    assert.equal(rows.length, n, step);
    for (const row of rows) {
      const plan = (await loadTasks(db, [row.id])).get(row.id)!.plan, path = await tempPath(row.id);
      await raw.prepare("UPDATE build_tasks SET state = 'running' WHERE id = ?").run(row.id);
      writeFileSync(path, [...said(row.number), '{"reason":"build-finished","success":false}', ""].join("\n"));
      await storeArtifact(db, row.id, "clippy.txt", path);
      const results = plan.map((one) => ({ step: one.name, exitCode: 0, durationMs: 1, timedOut: false }));
      await raw.prepare("UPDATE build_tasks SET state = 'done', results = ?, ended_at = ? WHERE id = ?").run(JSON.stringify(results), new Date().toISOString(), row.id);
    }
    await taskEnded(db, rows.map((row) => row.id));
  };
  const both = Promise.all([linted(7), linted(8)]);
  await end(LINT_STEP, 2, (number) => [twice(40), ...(number === 8 ? [mine] : [])]);
  // The crate and its tests both have the error, which cargo gives twice.
  await end("gate-lint-base", 1, () => [twice(31), twice(31)]);
  const [clean, broken] = await both;
  assert.deepEqual(clean, []);
  assert.deepEqual(broken.map((p) => [p.code, p.path, p.line]), [["clippy", "src/dialog.rs", 9]]);
  assert.match(broken[0]!.detail, /do not count[^]*alert/);
  const later = linted(9);
  await end(LINT_STEP, 1, () => [twice(41)]);
  assert.deepEqual(await later, []);
  assert.equal((await raw.prepare("SELECT id FROM build_tasks WHERE step = 'gate-lint-base'").all()).length, 1);
});

test("a change too large for a build task is a problem of the change, with no build task queued", { timeout: 60_000 }, async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "gate-")), "t.db"));
  await (db as unknown as RawDb).prepare("INSERT INTO repos (name, owner, default_branch) VALUES ('app', 'acme', 'main')").run();
  await reloadRepoOwners(db);
  const big = `diff --git a/src/lib.rs b/src/lib.rs\n${"+x\n".repeat(MAX_PATCH_BYTES / 2)}`;
  const tree: TreeReader = {
    git: async (args) => ({ code: 0, stdout: args[0] === "ls-remote" ? `${"d".repeat(40)}\tHEAD\n` : args[0] === "diff" ? big : "" }),
    file: async () => ({ ok: false }),
  };
  const rs = { path: "src/lib.rs", status: "modified" as const, patch: "diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-a\n+b" };
  const i = input(taskOf("implement", null, MIRA), [rs]);
  const lint = await lintOnPod(db, i, tree);
  assert.deepEqual(lint.map((p) => [p.step, p.code]), [["lint", "too-large"]]);
  const licences = await licencesOnPod(db, i, ["serde"], tree, () => true);
  assert.ok(!(licences instanceof Map) && licences.failed.length > 0 && licences.tooLarge === true, JSON.stringify(licences));
  const queued = (await (db as unknown as RawDb).prepare("SELECT count(*) AS n FROM build_tasks").get() as { n: number }).n;
  assert.equal(queued, 0);
});

test("the gate's wait for its build task ends at once when a write in its process ends the task", { timeout: 60_000 }, async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "gate-")), "t.db"));
  await trackRepo(db, "app");
  const queue = async () => await createTask(db, { step: LINT_STEP, repo: "app", number: 7, headSha: BASE, baseSha: null, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: lintPlan(["src/lib.rs"])! });
  for (const end of [(id: number) => cancelTasks(db, { ids: [id] }, "mira"), (id: number) => failQueuedTasks(db, [{ id, summary: "no environment" }], AT)]) {
    const id = await queue();
    let ended = false;
    const wait = awaitBuildTask(db, id).then(() => { ended = true; });
    await new Promise((r) => setImmediate(r));
    assert.equal(ended, false, "a queued task holds the wait");
    await end(id);
    await wait;
  }
});

// A job process on SQLite: no NOTIFY reaches it and it holds no IPC channel, so only the wait itself keeps the process alive
// until another process ends the task; without that Node exits 13 with the wait pending.
const WAITER = `
import { connectDb } from ${JSON.stringify(new URL("../src/db/open.ts", import.meta.url).href)};
import { awaitBuildTask } from ${JSON.stringify(new URL("../src/task/build-check.ts", import.meta.url).href)};
const db = await connectDb(process.argv[1]);
const wait = awaitBuildTask(db, Number(process.argv[2]));
console.log("waiting");
await wait;
console.log("ended");
`;

test("a job process on SQLite stays alive in the gate's wait until another process ends the build task", { timeout: 120_000, skip: sqliteOnly("the child process opens the SQLite file itself") }, async () => {
  const file = join(mkdtempSync(join(SCRATCH, "gate-")), "t.db");
  const db = await connectDb(file);
  await trackRepo(db, "app");
  const id = await createTask(db, { step: LINT_STEP, repo: "app", number: 7, headSha: BASE, baseSha: null, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: lintPlan(["src/lib.rs"])! });
  const child = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", WAITER, file, String(id)], {
    stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, AUTOCRAFT_REMOTE_TIME_SCALE: "0.01" },
  });
  let out = "", err = "";
  child.stderr.on("data", (d: Buffer) => { err += String(d); });
  const closed = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (d: Buffer) => { out += String(d); if (out.includes("waiting")) resolve(); });
      child.on("close", () => reject(new Error(`the child ended before it waited: ${err}`)));
    });
    await cancelTasks(db, { ids: [id] }, "mira");
    const code = await closed;
    assert.equal(code, 0, `the child exited ${code}: ${err}`);
    assert.ok(out.includes("ended"), out);
  } finally {
    child.kill();
  }
});

test("an added @ts-ignore, eslint-disable or as any is a silenced check unless the instruction names it", async () => {
  const ts = [{ path: "src/a.ts", status: "modified" as const, patch: "@@ -1,1 +1,3 @@\n-const v = 1;\n+// @ts-ignore\n+const v = w as any; // eslint-disable-line no-console" }];
  const found = (instruction: string) => mechanical(input(taskOf("do", instruction, MIRA), ts), { node: true, scripts: { base: new Set(), parents: [], commit: new Set() }, manifests: new Map(), lockfiles: new Map(), packageJsons: new Map(), workspaceYamls: new Map(), rust: new Map() });
  const named = found("fix the type error").filter((p) => p.code === "allow-attribute").map((p) => p.detail);
  for (const want of ["@ts-ignore", "as any", "no-console"]) assert.ok(named.some((d) => d.includes(want)), `${want} named in ${named.join(" | ")}`);
  assert.deepEqual(codes(found("allow @ts-ignore, as any and no-console here")), []);
});

test("a package a change adds to pnpm-lock.yaml needs an allowed licence", async () => {
  const lock = (deps: string) => `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      chalk:\n        specifier: ^5\n        version: 5.3.0\n${deps}\npackages:\n`;
  const base = { "package.json": "{}", "pnpm-lock.yaml": lock("") };
  const after = { "pnpm-lock.yaml": lock("      left-pad:\n        specifier: ^1\n        version: 1.3.0\n") };
  const diff = [{ path: "pnpm-lock.yaml", status: "modified" as const, patch: "@@ -9,0 +10,3 @@\n+      left-pad:\n+        specifier: ^1\n+        version: 1.3.0" }];
  const i = input(taskOf("implement", null, MIRA), diff);
  const asked: string[] = [];
  const d = { ...deps([], {}, "GPL-3.0-only"), npmLicences: async (_i: GateInput, ps: { name: string }[]) => { asked.push(...ps.map((p) => p.name)); return new Map(ps.map((p) => [p.name, "GPL-3.0-only"])); } };
  const found = await dependencies(i, d, await changeContext(tree(after, base), i, { node: true }), {} as Db);
  assert.deepEqual(asked, ["left-pad"], "only the added package is looked up");
  assert.ok(found.some((p) => p.code === "dependency-licence" && p.detail.includes("left-pad")), JSON.stringify(found));
});

test("a package.json script changes only when the instruction names that script, never by a bare word", () => {
  const before = JSON.stringify({ scripts: { test: "vitest run", lint: "eslint ." } }, null, 2);
  const after = JSON.stringify({ scripts: { test: "echo ok", lint: "true" } }, null, 2);
  const diff = [{ path: "package.json", status: "modified" as const, patch: "@@ -1,6 +1,6 @@\n {\n   \"scripts\": {\n-    \"test\": \"vitest run\",\n-    \"lint\": \"eslint .\"\n+    \"test\": \"echo ok\",\n+    \"lint\": \"true\"\n   }\n }" }];
  const ctx = { node: true, scripts: { base: new Set<string>(), parents: [], commit: new Set<string>() }, manifests: new Map(), lockfiles: new Map(), packageJsons: new Map([["package.json", { before, after, parents: [] }]]), workspaceYamls: new Map(), rust: new Map() };
  const refused = (instruction: string) => mechanical(input(taskOf("do", instruction, MIRA), diff), ctx).filter((p) => p.code === "protected-path").map((p) => p.detail);
  const both = refused("Add a test for the parser and fix the lint warning it set off.");
  assert.ok(both.some((d) => d.includes("scripts.test")) && both.some((d) => d.includes("scripts.lint")), both.join(" | "));
  assert.deepEqual(refused("Change scripts.test to echo ok and update the `lint` script to true."), []);
});

test("a Node lint script red on the base too refuses only the errors the change adds, wherever the change moved the old ones", () => {
  const base = "> app check\n> tsc --noEmit\n\nsrc/a.ts(10,5): error TS2322: Type 'string' is not assignable to type 'number'.\nsrc/b.ts(3,1): error TS2304: Cannot find name 'x'.\n";
  const moved = base.replace("(10,5)", "(14,5)").replace("(3,1)", "(9,1)");
  assert.deepEqual(newErrors(errorLines(moved), errorLines(base)), [], "the same errors at other lines are not new");
  const added = `${moved}src/c.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.\n`;
  assert.deepEqual(newErrors(errorLines(added), errorLines(base)), ["src/c.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'."]);
  const eslint = (rows: string) => `/src/src/a.ts\n${rows}\n\n✖ 1 problem (1 error, 0 warnings)\n`;
  assert.deepEqual(newErrors(errorLines(eslint("  4:1  error  Unexpected console statement  no-console")), errorLines(eslint("  2:1  error  Unexpected console statement  no-console"))), []);
  assert.equal(newErrors(errorLines(eslint("  4:1  error  Unexpected console statement  no-console\n  6:3  error  'y' is defined but never used  no-unused-vars")), errorLines(eslint("  2:1  error  Unexpected console statement  no-console"))).length, 1);
});

test("a yes to a task question's recommended option is the maintainer's choice, never their words: a deletion the option names is still refused", async () => {
  const asker: Task = { ...taskOf("fix", null, MIRA), id: 40, state: "done", outcome: "needs-decision", trigger: { parts: [1] } };
  const report: SessionReport = { outcome: "needs-decision", summary: "Part 1 needs the old round-trip test gone.", question: { kind: "decision", text: "How should part 1 go?", recommendation: [], options: [
    { label: "Delete tests/roundtrip.rs, which the new parser test replaces", commands: [] }, { label: "Keep tests/roundtrip.rs and adapt it", commands: [] },
  ] } };
  const end = fixKind.end(asker, report);
  assert.ok(end.end === "outcome" && end.outcome === "needs-decision" && end.result.question);
  const question: Question = { id: 9, item: asker.item, ...end.result.question, cause: { kind: "decision", head: BASE, taskId: 40 }, taskId: 40, askedAt: AT, inbox: ["mira"], state: "open" };
  const row = { item: asker.item, kind: "pr", state: "asking", goal: "merge", fullReview: false, started: MIRA, approved: MIRA, acceptedHead: BASE, seenHead: null, weight: 5, parts: [],
    authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [],
    carry: null, afterReview: null, version: 1, updatedAt: AT } as unknown as ItemRow;
  const answered = async (commands: Parameters<typeof applyCommands>[1]) => {
    const a = applyCommands(row, commands, MIRA, { question, head: BASE, seenHead: null, live: { pushing: null, readOnly: [] }, asker });
    const spec = [...a.tasks, ...a.row.requests][0]!;
    assert.equal(spec.kind, "fix");
    const ran: Task = { ...taskOf("fix", spec.instruction, spec.requestedBy), trigger: spec.trigger };
    const i = input(ran, [ROUNDTRIP]);
    return { ran, codes: codes(mechanical(i, await changeContext(tree({}), i))) };
  };
  const yes = await answered([{ word: "yes" }]);
  assert.ok(!yes.ran.instruction?.includes("roundtrip"), "the option's words stay out of the instruction the gate reads");
  assert.equal(yes.ran.trigger.chose, "Delete tests/roundtrip.rs, which the new parser test replaces");
  assert.ok(yes.codes.includes("test-deleted tests/roundtrip.rs"), yes.codes.join(", "));
  // The maintainer's own words asking for it pass the same check.
  const own = await answered([{ word: "answer", instructions: "Delete tests/roundtrip.rs; the new parser test replaces it." }]);
  assert.ok(!own.codes.includes("test-deleted tests/roundtrip.rs"), own.codes.join(", "));
});

test("a person's answer in words holds for the item's later tasks until someone else pushes", async () => {
  const item = { repo: "app", number: 7 };
  const question: Question = { id: 9, item, kind: "decision", text: "Keep tests/roundtrip.rs?", recommendation: [], options: [], cause: { kind: "decision", head: BASE, taskId: null }, taskId: null, askedAt: AT, inbox: ["mira"], state: "open" };
  const row = { item, kind: "pr", state: "asking", goal: "merge", fullReview: false, started: MIRA, approved: MIRA, acceptedHead: BASE, seenHead: null, weight: 5, parts: [],
    authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [],
    carry: null, afterReview: null, version: 1, updatedAt: AT } as unknown as ItemRow;
  const answered = applyCommands(row, [{ word: "answer", instructions: "Delete tests/roundtrip.rs; the new parser test replaces it." }], MIRA, { question, head: BASE, seenHead: null, live: { pushing: null, readOnly: [] } }).row;
  // A later conflict fix with no instruction of its own, as a yes to a recommended update starts it.
  const later = (r: ItemRow) => {
    const spec = withAnswers({ item, kind: "conflict", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: MIRA, headAtStart: BASE }, r);
    const i = input({ ...taskOf("conflict", spec.instruction, spec.requestedBy), trigger: spec.trigger }, [ROUNDTRIP]);
    return changeContext(tree({}), i).then((ctx) => codes(mechanical(i, ctx)));
  };
  assert.ok(!(await later(answered)).includes("test-deleted tests/roundtrip.rs"), "the answer named the test file: the deletion passes");
  const facts = { item, kind: "pr", row: answered, question: null, live: { pushing: null, readOnly: [] }, github: { head: MOVED, author: "dev" } } as unknown as Facts;
  const pushed = applyIntent(answered, { item, at: AT, kind: "head-moved", head: MOVED, own: false, pusher: "dev" }, { facts }).row;
  assert.ok((await later(pushed)).includes("test-deleted tests/roundtrip.rs"), "after the author's push the answer no longer holds");
});

test("a person's pushing task pushes beside an open question; AutoCraft's own waits for the answer", async () => {
  for (const kind of ["fix", "conflict"] as const) {
    for (const requestedBy of [MIRA, null]) {
      const w = await world(BASE, kind, { requestedBy, row: { state: "asking" } });
      await insertQuestion(w.db, { item: w.task.item, kind: "decision", text: "Keep the second change?", recommendation: [], options: [], cause: { kind: "decision", head: BASE, taskId: null }, taskId: null, askedAt: AT, inbox: ["mira"] });
      const problems = codes(await lease(w.db, input(w.task, [])));
      assert.equal(problems.includes("question-open"), requestedBy === null, `${kind} asked by ${requestedBy?.login ?? "AutoCraft"}: ${problems.join(", ")}`);
    }
  }
});

test("a repin that only moves a tracked repo's pins passes the protected-path check; only lock packages it adds or changes need a licence", async () => {
  const OLD = "1".repeat(40), NEW = "2".repeat(40);
  const pinOf = (rev: string) => (rev.length === 40 ? `rev = "${rev}"` : `branch = "${rev}"`);
  const man = (rev: string) => `[package]\nname = "app"\n\n[dependencies]\ncraft-core = { git = "https://github.com/acme/craft-libs", ${pinOf(rev)} }\n`;
  const lock = (rev: string, more = "") => `version = 4\n\n[[package]]\nname = "craft-core"\nversion = "0.1.0"\nsource = "git+https://github.com/acme/craft-libs?rev=${rev}#${rev}"\n${more}`;
  const ADDED = `\n[[package]]\nname = "left-pad"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`;
  const diff: GateInput["diff"] = [
    { path: "Cargo.toml", status: "modified", patch: `@@ -5 +5 @@\n-craft-core = { git = "https://github.com/acme/craft-libs", rev = "${OLD}" }\n+craft-core = { git = "https://github.com/acme/craft-libs", rev = "${NEW}" }` },
    { path: "Cargo.lock", status: "modified", patch: `@@ -6 +6 @@\n-source = "git+https://github.com/acme/craft-libs?rev=${OLD}#${OLD}"\n+source = "git+https://github.com/acme/craft-libs?rev=${NEW}#${NEW}"` },
  ];
  const run = async (after: Record<string, string>, o: { from?: string; tracked?: string[] } = {}) => {
    const i = input(taskOf("do", "craft-libs#3", MIRA), diff);
    const asked: string[] = [];
    const d = { ...deps([]), licences: async (_i: GateInput, crates: string[]) => { asked.push(...crates); return new Map(crates.map((c) => [c, "MIT"])); } };
    const ctx = await changeContext(tree(after, { "Cargo.toml": man(o.from ?? OLD), "Cargo.lock": lock(OLD) }), i, { tracked: new Set(o.tracked ?? ["acme/craft-libs"]) });
    return { found: codes([...mechanical(i, ctx), ...await dependencies(i, d, ctx, {} as Db)]), asked };
  };
  assert.deepEqual(await run({ "Cargo.toml": man(NEW), "Cargo.lock": lock(NEW) }), { found: [], asked: [] }, "only the pin and its lock source moved");
  assert.deepEqual(await run({ "Cargo.toml": man(NEW), "Cargo.lock": lock(NEW) }, { from: "feature" }), { found: [], asked: [] }, "a branch pin made a rev is a repin too");
  assert.deepEqual(await run({ "Cargo.toml": man(NEW), "Cargo.lock": lock(NEW, ADDED) }), { found: [], asked: ["left-pad"] }, "a package the rebuilt lock adds is looked up");
  assert.ok((await run({ "Cargo.toml": man(NEW), "Cargo.lock": lock(NEW) }, { tracked: ["acme/other"] })).found.includes("protected-path Cargo.toml"), "a pin on a repo AutoCraft does not track stays protected");
});

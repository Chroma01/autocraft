// The train's reads and writes against a GitHub that is a real repository behind a fake `gh`, and that can break any answer.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { exec, HARDENING, type Exec, type ExecResult } from "../src/github/git.ts";
import { BatchGit } from "../src/merge/batch-git.ts";
import type { Querier } from "../src/mirror.ts";
import { actOf } from "../src/train/act.ts";
import type { Reach } from "../src/train/ask.ts";
import { REPO_SETTINGS, saveSettings } from "../src/data/control/index.ts";
import { addResolution } from "../src/data/landing/index.ts";
import { loadOwnIntegration } from "../src/data/merge/index.ts";
import { admit, claimWaits, jobWait, load, setEngine, sharedHeads, store } from "../src/data/train/index.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import { idlePrs } from "../src/item/auto-rule.ts";
import { planLabels } from "../src/labels/plan.ts";
import { slugOf } from "../src/owners.ts";
import { build, type BuildHelp } from "../src/train/build.ts";
import { known, TrainGit, unknown } from "../src/train/git.ts";
import { TrainWrites } from "../src/train/github.ts";
import { decide } from "../src/train/decide.ts";
import { anyPathFits } from "../src/core/path-globs.ts";
import { mergeCommitsAllowed } from "../src/train/parts.ts";
import { attemptsOf } from "../src/train/checks-read.ts";
import { carBranch, type Rows, type Shared } from "../src/train/io.ts";
import { failureOf, ranAll, readFailure, repeatsOthers } from "../src/train/logs.ts";
import { helpFor, resolve, verdictOf, type Done } from "../src/train/judge.ts";
import { pinOnlyOf, pinsOf, setByCar } from "../src/train/pins.ts";
import { ownLanding, tipOfOwn } from "../src/train/own.ts";
import type { Action, Answer, Car, Entry, Job, Own, Tip } from "../src/train/types.ts";
import { worldOf } from "../src/train/world.ts";
import { world, type World } from "./world-db.ts";

const NOW = Date.parse("2026-01-02T00:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
let close: (() => void)[] = [];
afterEach(() => { for (const one of close) one(); close = []; });
const ok = (value: unknown): ExecResult => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
const no = (status: number, text = "no"): ExecResult => ({ code: 1, stdout: "", stderr: `gh: ${text} (HTTP ${status})` });
const value = <T>(answer: Answer<T> | undefined): T => { assert.equal(answer?.is, "known", JSON.stringify(answer)); return (answer as { value: T }).value; };
type Pull = { number: number; ref: string; head: string; state: string; base?: string; /** The branch it is for, where that is not main. */ into?: string; /** It was for another branch for a while. */ turns?: boolean };
type Run = { id: number; name: string; conclusion: string | null; started: number; undated?: boolean; /** Of its workflow run; 1 unless given. */ suite?: number };

async function setup() {
  const w: World = await (await world()).repo();
  const dir = mkdtempSync(join(tmpdir(), "train-world-"));
  close.push(() => { w.close(); rmSync(dir, { recursive: true, force: true }); });
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  const bare = join(dir, "github.git");
  const at = (args: string[], input = "") => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8", input, env: { ...process.env, GIT_DIR: bare } }).trim();
  execFileSync("git", ["init", "-q", "--bare", bare]);
  at(["config", "uploadpack.allowAnySHA1InWant", "true"]);
  let mark = 0;
  const commit = (ref: string, files: Record<string, string>, parent?: string) => {
    const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
    at(["fast-import", "--quiet", "--force"], `commit ${ref}\ncommitter A <a@example.com> ${1_700_000_000 + ++mark} +0000\n${data(`c${mark}`)}${parent ? `from ${parent}\n` : ""}${Object.entries(files).map(([path, text]) => `M 100644 inline ${path}\n${data(text)}`).join("")}\n`);
    return at(["rev-parse", ref]);
  };
  const github = { /** PRs that nobody objects to, by number, with their heads. */ reads: new Map<number, string>(), pulls: [] as Pull[], runs: [] as Run[], calls: [] as string[], log: "", older: null as string | null, workflows: [] as { id: number; status: string; head_sha: string; run_attempt: number; conclusion?: string; event?: string; path?: string; check_suite_id?: number; created_at?: string }[], reopened: 0, break: (_what: string): ExecResult | "lost" | null => null };
  const main = () => at(["rev-parse", "refs/heads/main"]);
  const answer = (args: string[]): ExecResult => {
    const what = args.join(" ");
    if (/git\/ref\/heads\/main$/.test(what)) return ok({ object: { sha: github.older ?? main() } });
    if (/-X (POST|PATCH) .*check-runs/.test(what)) return ok({ id: 77 });
    if (/check-runs/.test(what)) return ok({ total_count: github.runs.length, check_runs: github.runs.map((run) => ({ id: run.id, name: run.name, status: run.conclusion ? "completed" : "in_progress", conclusion: run.conclusion, started_at: iso(run.started), completed_at: run.conclusion && !run.undated ? iso(run.started + 60_000) : null, details_url: `https://github.com/x/y/actions/runs/${run.id}/job/${run.id}`, app: { slug: "github-actions" }, check_suite: { id: run.suite ?? 1 } })) });
    if (/\/logs --allow-escape-sequences$/.test(what)) return ok(github.log);
    if (/actions\/jobs\//.test(what)) return ok({ steps: [{ name: "Run tests", conclusion: "failure" }] });
    if (/^run rerun/.test(what)) return ok("");
    const deleted = /DELETE .*git\/refs\/heads\/(\S+)/.exec(what);
    if (deleted) return ok(at(["update-ref", "-d", `refs/heads/${deleted[1]}`]));
    const dispatched = /POST .*workflows\/(\S+)\/dispatches -f ref=(\S+)/.exec(what);
    if (dispatched?.[1] === "docs.yml") return no(422, "Workflow does not have 'workflow_dispatch' trigger");
    if (dispatched) {
      github.workflows.push({ id: 700 + github.workflows.length, status: "in_progress", head_sha: at(["rev-parse", `refs/heads/${dispatched[2]}`]), run_attempt: 1, event: "workflow_dispatch", path: `.github/workflows/${dispatched[1]}@${dispatched[2]}`, check_suite_id: 1, created_at: iso(NOW) });
      return ok("");
    }
    if (/actions\/runs\?head_sha/.test(what)) return ok({ total_count: github.workflows.length, workflow_runs: github.workflows });
    if (/PATCH .*pulls\/\d+ -f state=/.test(what)) return ok({});
    if (/actions\/runs\/\d+( |$)/.test(what)) return ok({ head_sha: github.pulls[0]!.head, status: "completed", conclusion: "failure", run_attempt: 1 });
    if (/^pr create/.test(what)) {
      const ref = args[args.indexOf("--head") + 1]!;
      if (github.pulls.some((pull) => pull.ref === ref && pull.state === "OPEN" && !pull.into)) return no(422, "a pull request already exists");
      github.pulls.push({ number: 900 + github.pulls.length, ref, head: at(["rev-parse", `refs/heads/${ref}`]), state: "OPEN", base: main() });
      return ok("https://github.com/x/y/pull/900");
    }
    if (/PUT .*\/merge/.test(what)) {
      const pull = github.pulls.find((one) => what.includes(`/pulls/${one.number}/merge`))!;
      if (pull.state !== "OPEN" || !what.includes(`sha=${pull.head}`)) return no(405, "Pull Request is not mergeable");
      const tree = at(["merge-tree", "--write-tree", main(), pull.head]);
      at(["update-ref", "refs/heads/main", at(["commit-tree", tree, "-p", main(), "-p", pull.head, "-m", "merge"])]);
      pull.state = "MERGED";
      return ok({ merged: true });
    }
    return no(404, `the fake has no answer for ${what}`);
  };
  const run: Exec = async (cmd, args, opts) => {
    const local = [...args];
    if (cmd === "git") local.splice(HARDENING.length, 0, "-c", "protocol.file.allow=always", "-c", `url.file://${bare}.insteadOf=https://github.com/${slug}.git`);
    const what = `${cmd} ${(cmd === "git" ? args.slice(HARDENING.length) : args).join(" ")}`;
    github.calls.push(what);
    const broken = github.break(what);
    if (broken && broken !== "lost") return broken;
    const said = cmd === "git" ? await exec(cmd, local, opts) : answer(args);
    return broken ? no(502) : said;
  };
  const querier: Querier = {
    spent: 0, remaining: null,
    async query(text) {
      const broken = github.break("graphql");
      if (broken) throw new Error("502");
      const parts: Record<string, unknown> = {};
      for (const [, alias, kind, arg] of text.matchAll(/(\w+): (pullRequest|pullRequests|object)\(\w+: "?([^",)]+)/g)) {
        if (kind === "pullRequest" && text.includes("REOPENED_EVENT")) parts[alias!] = { timelineItems: { nodes: Array.from({ length: github.reopened }, () => ({ __typename: "ReopenedEvent" })) } };
        else if (kind === "pullRequest" && (alias!.startsWith("o") || alias!.length > 40)) { const pull = github.pulls.find(({ number }) => number === Number(arg))!; parts[alias!] = { number: pull.number, state: pull.state, createdAt: iso(NOW), mergeable: "MERGEABLE", isCrossRepository: true, headRefOid: pull.head, baseRefName: pull.into ?? "main", turns: { nodes: pull.turns ? [{}] : [] } }; }
        else if (kind === "object") parts[alias!] = { status: null };
        else if (kind === "pullRequests") parts[alias!] = { nodes: github.pulls.filter((pull) => pull.ref === arg).map((pull) => ({ number: pull.number, state: pull.state, createdAt: iso(NOW), headRefOid: pull.head, baseRefName: pull.into ?? "main", isCrossRepository: false, mergeable: "MERGEABLE", baseRefOid: pull.base, timelineItems: { nodes: Array.from({ length: github.reopened }, () => ({})) }, turns: { nodes: pull.turns ? [{}] : [] } })) };
        else if (github.reads.has(Number(arg))) parts[alias!] = { state: "OPEN", isDraft: false, baseRefName: "main", headRefOid: github.reads.get(Number(arg)), updatedAt: iso(NOW), asked: { nodes: [], pageInfo: { hasNextPage: false } } };
        else if (Number(arg) !== 404) parts[alias!] = { state: "OPEN", isDraft: false, baseRefName: "main", headRefOid: "x", updatedAt: iso(NOW), asked: { nodes: [{ state: "CHANGES_REQUESTED", submittedAt: iso(5000), author: { login: "rev", __typename: "User" } }], pageInfo: { hasNextPage: false } } };
      }
      return { repository: parts } as never;
    },
  };
  const { slugOf } = await import("../src/owners.ts");
  const slug = slugOf("app");
  const git = new BatchGit(run, join(dir, "clones"), "app");
  const reach: Reach = { db: w.db, exec: run, querier, git: new TrainGit(git, "app", { name: "A", email: "a@example.com" }), permission: async () => ({ kind: "ok", permission: "write" }) };
  const base = commit("refs/heads/main", { "a.txt": "a\n" });
  const entry = (id: number, files: Record<string, string>, pr = 100 + id): Entry => ({ id, pr, sha: commit(`refs/pull/${id}/head`, files, base), seq: id, admittedAt: 0, approval: { by: "Mira", at: 1000, how: "person" }, needsPin: null, state: "riding", carId: "c1", rode: true, out: null, cleared: [] });
  const rowsOf = (entries: Entry[], tips: Tip[] = [], cars: Car[] = []): Rows => ({
    repo: "app", train: { version: 1, format: 1, paused: false, losses: 0, branch: "main", depth: 2, carSize: 1000, expected: [{ name: "test", app: "github-actions", usualMs: 60_000 }], strict: { is: "known", value: false }, dailyLimit: null },
    entries, weights: {}, culprits: [], cars, tips, verdicts: [], jobs: [], waits: [], told: [], landedToday: 0, leftovers: [], reads: {}, changed: {},
    standing: Object.fromEntries(entries.map((one) => [one.id, { hold: null, approval: "stands", newer: null }])), numbers: {}, violation: null, expected: { checks: [], required: null } as unknown as Rows["expected"], seenHead: base, unsent: [], successes: [],
  });
  /** A car of these entries, built and with its rows. */
  const ride = async (entries: Entry[], probe: number | null = null) => {
    const help: BuildHelp = { mark: () => "", resolutions: async () => ({ is: "known", value: [] }), personOnly: () => false, author: () => undefined, pinOnly: async () => null, pins: async () => ({ is: "none" }) };
    const built = value(await build(reach.git, { on: base, sync: null, entries: entries.map((one) => one.id), probe, resolutions: [] }, entries, help));
    const car: Car = { id: "c1", kind: "train", parent: null, members: built.placed, tip: built.tip, createdAt: 0, replaces: null, on: base, sync: null, pin: null, base: built.base, state: "testing", endCause: null };
    const unread = { is: "unknown", why: "not read" } as const;
    return { sha: built.tip.sha, rows: rowsOf(entries, [{ ...built.tip, pull: unread, checks: unread, conflict: unread, behind: unread }], [car]) };
  };
  return { w, github, reach, base, main, commit, entry, ride, rowsOf, at, slug };
}

/** The item core has the PR approved for merge. */
const approve = async (w: World, pr: number): Promise<void> => {
  const at = iso(NOW);
  await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, wait_kind, wait_ref, wait_since, updated_at) VALUES ('app', ?, 'pr', 'waiting', 'merge', 'mira', ?, 'ci', 'queue:app', ?, ?)").run(pr, at, at, at);
};

test("a complete read is known: the PR, the head, and each attempt of a check with the tests its log names", async () => {
  const s = await setup();
  const { rows, sha } = await s.ride([s.entry(1, { "b.txt": "b\n" })]);
  s.github.pulls.push({ number: 900, ref: carBranch(sha), head: sha, state: "OPEN" });
  s.github.runs.push({ id: 5, name: "test", conclusion: "failure", started: NOW }, { id: 7, name: "test", conclusion: "failure", started: NOW }, { id: 9, name: "test", conclusion: null, started: NOW + 90_000 });
  s.github.log = "2026-01-02T00:00:00Z ##[group]Run tests\n2026-01-02T00:00:00Z failures:\n2026-01-02T00:00:00Z     parse::empty\n2026-01-02T00:00:00Z \n2026-01-02T00:00:00Z test result: FAILED. 3 passed; 1 failed;\n2026-01-02T00:00:00Z ##[error]Process completed with exit code 101.\n";
  const seen = await worldOf(s.reach).read(rows, NOW);
  assert.equal(value(seen.head).sha, s.base);
  assert.equal(value(seen.rooted), true);
  const read = value(seen.prs[1]);
  assert.deepEqual([read.state, read.approval, read.changesRequested?.by, value(read.inDefault), value(read.commitExists)], ["open", "stands", "rev", false, true]);
  // Read to be in a default branch that was rewound since: it is read again.
  const again = value((await worldOf(s.reach).read({ ...rows, reads: { 1: { ...read, inDefault: known(true), onHead: "gone" } } }, NOW)).prs[1]);
  assert.deepEqual([value(again.inDefault), again.without], [false, s.base]);
  const [tip] = seen.tips;
  assert.deepEqual([value(tip!.conflict), value(tip!.behind), value(tip!.pull)?.number], [false, "nothing", 900]);
  const [check] = value(tip!.checks);
  assert.deepEqual(check!.attempts.map((one) => [one.n, one.state]), [[1, "failed"], [2, "running"]], "the copy that a rerun of other jobs makes is no attempt");
  assert.deepEqual(value(check!.attempts[0]!.failure!), { stage: "tests", tests: ["parse::empty"], complete: false });
  // The run for the push and the one for the pull request are both needed; one that is started again replaces the one before it.
  const state = (...given: [suite: number, conclusion: string][]) => attemptsOf(given.map(([suite, conclusion], id) => ({ id, name: "test", status: "completed", conclusion, started_at: iso(id), completed_at: iso(id + 1), app: { slug: "github-actions" }, check_suite: { id: suite } })), (suite) => (suite === 3 ? "2" : `${suite}`))[0]!.attempts.at(-1)!.attempt.state;
  assert.deepEqual([state([1, "failure"], [2, "success"]), state([2, "success"], [1, "failure"]), state([1, "success"], [2, "failure"], [3, "success"])], ["failed", "failed", "success"]);
  // A label starts a run whose jobs are all skipped: the check that ran keeps its result. A skip alone never becomes a success.
  assert.deepEqual([state([1, "failure"], [2, "skipped"]), state([1, "success"], [2, "skipped"]), state([1, "skipped"])], ["failed", "success", "skipped"]);
  const nextest = (summary: string) => `     Starting 5502 tests across 52 binaries (27721 tests skipped)\n        FAIL [   0.246s] ( 731/5502) app a::b\n     Summary [ 803.081s] ${summary}\nerror: test run failed`;
  const whole = (tail: string) => failureOf("test", { steps: [{ job: "test", step: "Run tests", tail }] });
  assert.deepEqual(whole(nextest("5502 tests run: 5501 passed, 1 failed, 27721 skipped")), { stage: "tests", tests: ["a::b"], complete: true });
  assert.equal(whole(nextest("731/5502 tests run: 730 passed, 1 failed, 27721 skipped\nwarning: 4771/5502 tests were not run due to test failure")).complete, false);
  // A step that was skipped after the failure may have run more tests; one that keeps house may not.
  const after = async (name: string) => value(await readFailure({ ...s.reach, exec: async (_, args) => ok(args[1]!.endsWith("/logs") ? `2026-01-02T00:00:00Z ##[group]Run tests\n${nextest("5502 tests run: 5501 passed, 1 failed")}\n##[error]Process completed with exit code 1.` : { steps: [{ name: "Run tests", conclusion: "failure" }, { name, conclusion: "skipped" }] }) }, sha, { id: 5, name: "test", app: { slug: "github-actions" } } as never)).complete;
  assert.deepEqual([await after("Trim the cache entry to this build"), await after("Doc tests"), await after("Post-merge tests")], [true, false, false]);
  assert.deepEqual([ranAll("error: 1 target failed:"), ranAll("error: test failed, to rerun pass `--lib`")], [true, false]);
  const broken = (line: number, dir: string) => failureOf("build", { steps: [{ job: "build", step: "Build", tail: `error[E0308]: mismatched types\n  --> ${dir}crates/a/src/lib.rs:${line}:5\nerror: could not compile \`a\` (lib) due to 1 previous error` }] });
  assert.deepEqual(broken(3, ""), { stage: "build", tests: ["crates/a/src/lib.rs: error[E0308]: mismatched types"], complete: false });
  // A CI script that goes on after a failed step names what is wrong, as long as its tests ran, nothing else failed and the step checked everything.
  const script = (tests: string, end: string, last = "advisories FAILED, bans ok, licenses ok, sources ok") => failureOf("gate", { steps: [{ job: "gate", step: "Gate", tail: `     Starting 9 tests across 2 binaries\n     Summary [ 1.0s] ${tests}\n=== ci: deny ===\nerror[vulnerability]: a bad crate\n${last}\n${end}` }] });
  const denied = script("9 tests run: 9 passed", "CI: 10 of 11 steps passed, FAILED: deny");
  assert.deepEqual(denied, { stage: "tests", tests: ["deny: error[vulnerability]: a bad crate"], complete: true });
  for (const early of [script("4/9 tests run: 4 passed", "CI: 10 of 11 steps passed, FAILED: deny"), script("9 tests run: 9 passed", "CI: 9 of 11 steps passed, FAILED: deny"), script("9 tests run: 9 passed", "CI: 9 of 11 steps passed, FAILED: deny, layers"), script("9 tests run: 9 passed", ""),
    script("9 tests run: 9 passed", "CI: 10 of 11 steps passed, FAILED: wasm", "error: could not compile `a`")])
    assert.deepEqual([early.stage, early.complete], ["build", false]);
  assert.deepEqual(broken(90, "/home/runner/work/x/x/"), broken(3, ""), "the same error reads the same on another line and machine");
});

test("a test that panicked and passed is no failure of the job; one that failed, or has no result, is", () => {
  const E = "\u001b";
  const nextest = (result: string, module: string, name: string) => `${E}[32;1m        ${result}${E}[0m [   0.335s] (301/366) ${E}[35;1mphotocraft-ui-egui${E}[0m ${E}[36m${module}${E}[0m${E}[36m::${E}[0m${E}[34;1m${name}${E}[0m`;
  const panicked = (test: string) => `    thread '${test}' (13340) panicked at crates/ui-egui/src/dialogs/camera_raw_gpu.rs:270:9:\n    empty: the proxy has no pixels`;
  const [gpu, points] = ["dialogs::camera_raw_gpu::gpu_tests", "tools::type_tool::traditional_points_tests"];
  const tail = [
    nextest("PASS", gpu, "off_by_refuses_an_empty_proxy"), panicked(`${gpu}::off_by_refuses_an_empty_proxy`),
    "test health::tests::a_short_readback_is_refused - should panic ... ok", panicked("health::tests::a_short_readback_is_refused"),
    // Two test binaries have a test of this name.
    nextest("PASS", "tests", "it_opens"), nextest("FAIL", "tests", "it_opens"), panicked("tests::it_opens"),
    nextest("FAIL", points, "a_typed_size_and_leading_store_traditional_points"), panicked(`${points}::a_typed_size_and_leading_store_traditional_points`),
    panicked("tests::it_never_ended"),
    "error: test run failed",
  ].join("\n");
  assert.deepEqual(failureOf("test", { steps: [{ job: "test", step: "Run tests", tail }] }).tests, ["tests::it_never_ended", "tests::it_opens", `${points}::a_typed_size_and_leading_store_traditional_points`]);

  // Of one name in two binaries, the one that did not pass counts, whatever word nextest has for its end, also when it did not panic.
  const line = (status: string, counter: string, binary: string, test: string) => `${status.padStart(12)} [   0.006s] ${counter} ${binary} ${test}`;
  const failing = (...lines: string[]) => failureOf("test", { steps: [{ job: "test", step: "Run tests", tail: lines.join("\n") }] }).tests;
  const base = line("FAIL", "(1/9)", "c", "tests::base_red");
  assert.deepEqual(failing(base, line("SIGTERM", "(3/9)", "b", "tests::terms"), panicked("tests::terms"), line("PASS", "(6/9)", "a", "tests::terms")), ["tests::base_red", "tests::terms"]);
  assert.deepEqual(failing(base, line("PASS", "(3/9)", "a", "tests::aborts"), line("TRY 1 ABRT", "(───)", "b", "tests::aborts"), panicked("tests::aborts"), line("TRY 2 ABRT", "(8/9)", "b", "tests::aborts"), panicked("tests::aborts")), ["tests::aborts", "tests::base_red"]);
  // Without capture a test's output follows its START line, and the job may stop before the result.
  assert.deepEqual(failing(base, line("PASS", "(3/9)", "a", "tests::same"), "       START             b tests::same", panicked("tests::same")), ["tests::base_red", "tests::same"]);
  assert.deepEqual(failing(base, line("SIGTERM", "(3/9)", "b", "tests::terms"), line("TRY 1 FAIL", "(───)", "b", "tests::flaky"), line("TRY 2 PASS", "(4/9)", "b", "tests::flaky")), ["tests::base_red", "tests::terms"]);
});

test("a broken, short or old answer is unknown, and none makes the read throw", async () => {
  const s = await setup();
  const { rows, sha } = await s.ride([s.entry(1, { "b.txt": "b\n" }), s.entry(2, { "c.txt": "c\n" }, 404)]);
  s.github.pulls.push({ number: 900, ref: carBranch(sha), head: sha, state: "OPEN" });
  s.github.runs.push({ id: 5, name: "test", conclusion: "success", started: NOW });
  const read = async (broken: (what: string) => ExecResult | null, from = rows) => { s.github.break = broken; return worldOf(s.reach).read(from, NOW); };
  const whole = await read(() => null);
  assert.deepEqual([whole.prs[1]!.is, whole.prs[2]!.is], ["known", "unknown"], "a PR that GitHub's answer leaves out is unknown");
  for (const reply of [no(502), ok("<html>"), ok(""), ok({}), ok({ total_count: 2, check_runs: [] }), { code: 1, stdout: "", stderr: "", signal: "SIGKILL" }, no(403, "API rate limit exceeded")])
    assert.equal((await read((what) => (what.includes("check-runs") ? reply : null))).tips[0]!.checks.is, "unknown", JSON.stringify(reply));
  const dead = await read((what) => (what === "graphql" || what.startsWith("gh ") || /fetch|merge-base/.test(what) ? { code: 1, stdout: "", stderr: "", signal: "SIGTERM" } : null));
  assert.deepEqual([dead.head.is, dead.rooted.is, dead.tips[0]!.pull.is, dead.tips[0]!.behind.is, dead.prs[1]!.is], Array(5).fill("unknown"));
  const later = { ...rows, tips: whole.tips };
  assert.deepEqual((await read((what) => (what.includes("check-runs") ? no(502) : null), later)).tips[0]!.checks, whole.tips[0]!.checks, "a run that has ended keeps its result");
  s.github.runs.push({ id: 9, name: "test", conclusion: null, started: NOW + 90_000 });
  const gone = { ...rows, cars: [], tips: [{ ...whole.tips[0]!, pull: { is: "known", value: { number: 900, state: "closed", openedAt: NOW, lacked: { is: "known", value: "nothing" } } } } satisfies Tip] };
  const attempts = async (from: Rows) => value((await read(() => null, from)).tips[0]!.checks)[0]!.attempts.length;
  const culprit: Entry = { ...rows.entries[0]!, state: "out", out: { reason: "culprit", evidence: "", failure: { sha, signature: "test", source: "model" } } };
  assert.deepEqual([await attempts(gone), await attempts({ ...gone, culprits: [culprit] })], [1, 2], "the commit a culprit went out for is read on");
  const running = { ...rows, tips: (await read(() => null, later)).tips };
  s.github.runs = [];
  assert.equal((await read(() => null, running)).tips[0]!.checks.is, "unknown", "checks we saw are gone from the answer");
  const moved = s.commit("refs/heads/main", { "z.txt": "z\n" }, s.base);
  s.github.older = s.base;
  assert.equal((await read(() => null, { ...rows, seenHead: moved })).head.is, "unknown", "the API still has the old head");
  s.at(["update-ref", "refs/heads/main", s.base]);
  assert.equal(value((await read(() => null, { ...rows, seenHead: moved })).head).sha, s.base, "git says so too: a rewind");
});

test("the audit has each write of a step before GitHub does, and the process after one that died makes only those that were not made", async () => {
  const s = await setup();
  const { rows, sha } = await s.ride([s.entry(1, { "b.txt": "b\n" })]);
  const comments = ["sent", "not sent"].map((body, i) => ({ key: `k${i}`, pr: 101, body, sentAt: null }));
  const said: string[] = [];
  const exec: Exec = async (cmd, args, opts) => {
    if (args[1] === "comment") { said.push(String(opts?.input)); return ok("https://github.com/x/y/pull/101#issuecomment-1"); }
    if (args.some((arg) => arg.includes("/comments?"))) return ok(said.map((body) => JSON.stringify({ url: "https://github.com/x/y/pull/101#issuecomment-1", body, by: "autocraft[bot]", at: new Date().toISOString() })).join("\n"));
    return s.reach.exec(cmd, args, opts);
  };
  const open = { do: "open", why: "", car: "c1", sha, wait: "w" } as const;
  const process = () => new TrainWrites({ ...s.reach, exec }, rows);
  const audit = async () => (await s.w.db.prepare("SELECT action, details FROM audit WHERE action IN ('batch-pr', 'train-comment') ORDER BY rowid").all<{ action: string; details: string }>()).map((row) => `${row.action} ${(JSON.parse(row.details) as { state: string }).state}`);
  const first = process();
  let before: string[] = [];
  await new Promise<void>((dead) => {
    void first.together([open], comments, async (within) => {
      before = [...await audit(), `${s.github.pulls.length} PRs`];
      await within(() => first.open(open));
      await within(() => first.comment(comments[0]!));
      dead();
      await new Promise(() => {});
    });
  });
  assert.deepEqual(before, ["batch-pr started", "train-comment started", "train-comment started", "0 PRs"]);
  assert.deepEqual(await audit(), before.slice(0, 3), "what the dead process came to is not known");
  const next = process();
  await next.together([open], comments, async (within) => {
    for (const write of [() => next.open(open), ...comments.map((row) => () => next.comment(row))]) assert.equal((await within(write)).is, "known");
  });
  assert.deepEqual([s.github.pulls.length, said.length], [1, 2]);
});

test("writes whose answers were lost are found done: one branch, one PR, one merge", async () => {
  const s = await setup();
  const { rows, sha } = await s.ride([s.entry(1, { "b.txt": "b\n" })]);
  await approve(s.w, rows.entries[0]!.pr);
  const writes = new TrainWrites(s.reach, rows);
  const open = { do: "open", why: "", car: "c1", sha, wait: "w" } as const;
  s.github.break = (what) => (/^git push|^gh pr create/.test(what) ? "lost" : null);
  assert.equal((await writes.open(open)).is, "unknown");
  assert.equal((await writes.open(open)).is, "known");
  assert.equal(s.at(["rev-parse", `refs/heads/${carBranch(sha)}`]), sha);
  assert.equal(s.github.pulls.length, 1);
  const merge = { do: "merge" as const, why: "", car: "c1", pull: 900, sha, over: [] as string[], onto: null as string | null, wait: "w" } satisfies Action;
  s.github.break = (what) => (/\/merge /.test(what) ? "lost" : null);
  assert.equal((await writes.merge(merge)).is, "unknown");
  const landed = s.main();
  assert.equal((await writes.merge(merge)).is, "known");
  assert.equal(s.main(), landed);
  assert.equal(s.github.calls.filter((what) => /\/merge /.test(what)).length, 1);
  s.at(["update-ref", "-d", `refs/heads/${carBranch(sha)}`]);
  s.github.runs.push({ id: 5, name: "test", conclusion: "failure", started: NOW });
  const rerun = { do: "rerun" as const, why: "", sha, checks: [{ name: "test", attempt: 1 }], wait: "w" };
  assert.equal((await new TrainWrites(s.reach, { ...rows, cars: [] }).rerun(rerun)).is, "known", "a commit whose car is retired runs again");
  assert.equal(s.at(["rev-parse", `refs/heads/${carBranch(sha)}`]), sha, "its branch is pushed again first");
  assert.equal(s.github.calls.filter((what) => /^gh run rerun 5 --failed/.test(what)).length, 1);
  // A check that never appears: only a workflow that did not succeed runs again, once, and then nothing helps.
  const start = { ...rerun, checks: [{ name: "lint", attempt: 0 }] };
  const restarts = (run: number) => s.github.calls.filter((what) => what.startsWith(`gh run rerun ${run} --repo`)).length;
  const ended = (id: number, conclusion: string) => ({ id, status: "completed", conclusion, head_sha: sha, run_attempt: 1 });
  s.github.workflows = [ended(5, "success")];
  assert.match(JSON.stringify(await writes.rerun(start)), /"refused","reason":"for good: .*lint.*paths.*merge expected/);
  s.github.workflows.push(ended(6, "failure"));
  assert.equal((await writes.rerun(start)).is, "known");
  s.github.workflows[1]!.run_attempt = 2;
  assert.match(JSON.stringify(await writes.rerun(start)), /"refused","reason":"for good: /);
  assert.deepEqual([restarts(5), restarts(6)], [0, 1]);
  s.github.workflows = [];
  assert.equal((await writes.rerun(start)).is, "known", "GitHub started no workflow, so the PR is opened again");
  s.github.reopened = 1;
  assert.equal((await writes.rerun(start)).is, "refused");
  s.at(["update-ref", `refs/heads/${carBranch(sha)}`, s.base]);
  assert.equal((await writes.push(sha)).is, "refused", "the branch is at another commit");

  // A car that fails only as the default branch does lands by a merge onto the head it was made on, and not when that head moved.
  const two = await setup();
  const over = await two.ride([two.entry(1, { "b.txt": "b\n" })]);
  await approve(two.w, over.rows.entries[0]!.pr);
  const again = new TrainWrites(two.reach, over.rows);
  await again.open({ ...open, sha: over.sha });
  two.github.break = (what) => { if (/^git push/.test(what)) two.commit("refs/heads/main", { "z.txt": "z\n" }, two.base); return null; };
  const judged = { ...merge, sha: over.sha, over: ["test"], onto: two.main() };
  assert.notEqual((await again.merge(judged)).is, "known");
  const moved = two.main();
  two.github.break = () => null;
  assert.equal((await again.merge(judged)).is, "unknown", "the head that came since may have repaired what the car fails");
  assert.equal(two.main(), moved);
  assert.equal((await again.merge({ ...judged, onto: moved })).is, "known");
  assert.equal(two.at(["log", "-1", "--format=%P", "refs/heads/main"]), `${moved} ${over.sha}`);
  const landedOnce = two.main();
  assert.equal(two.github.pulls[0]!.state, "OPEN", "GitHub has not noticed the merge yet");
  assert.equal((await again.merge({ ...judged, onto: moved })).is, "known");
  assert.equal(two.main(), landedOnce, "what the default branch has is not merged again");
});

test("a PR that somebody turned to another branch lands nothing, and its commit stays marked", async () => {
  const s = await setup();
  const { rows, sha } = await s.ride([s.entry(1, { "b.txt": "b\n" })]);
  await approve(s.w, rows.entries[0]!.pr);
  const writes = new TrainWrites(s.reach, rows);
  const open = { do: "open", why: "", car: "c1", sha, wait: "w" } as const;
  const seen = async () => { const pull = value((await worldOf(s.reach).read(rows, NOW)).tips[0]!.pull)!; return [pull.number, pull.state]; };
  await writes.open(open);
  assert.deepEqual(await seen(), [900, "open"]);
  s.github.pulls[0]!.into = "release";
  assert.deepEqual(await seen(), [900, "closed"]);
  assert.equal((await writes.merge({ do: "merge", why: "", car: "c1", pull: 900, sha, over: [], onto: null, wait: "w" })).is, "refused");
  assert.equal(s.main(), s.base);
  s.github.pulls[0]!.state = "MERGED";
  assert.deepEqual(await seen(), [900, "closed"], "merged there, it is no landing");
  assert.equal((await writes.open(open)).is, "known");
  assert.deepEqual(await seen(), [901, "open"]);
  const pull = value((await worldOf(s.reach).read(rows, NOW)).tips[0]!.pull)!;
  assert.equal(pull.turned, true, "the runs of the old one may have tested the other branch");
});

test("a PR that was turned to another branch and back between two reads is marked too", async () => {
  const s = await setup();
  const { rows, sha } = await s.ride([s.entry(1, { "b.txt": "b\n" })]);
  await approve(s.w, rows.entries[0]!.pr);
  await new TrainWrites(s.reach, rows).open({ do: "open", why: "", car: "c1", sha, wait: "w" });
  const seen = async () => { const { turned, lacked } = value((await worldOf(s.reach).read(rows, NOW)).tips[0]!.pull)!; return [turned, lacked.is === "known" ? lacked.value : lacked.is]; };
  assert.deepEqual(await seen(), [undefined, "nothing"]);
  s.github.pulls[0]!.turns = true;
  assert.deepEqual(await seen(), [true, "content"], "its runs may be of the other branch");
});

test("a check that ended at no known time makes the answer incomplete: its order among the runs is not known", async () => {
  const s = await setup();
  const { rows, sha } = await s.ride([s.entry(1, { "b.txt": "b\n" })]);
  const checks = async (undated: boolean) => {
    s.github.runs = [{ id: 5, name: "test", conclusion: "success", started: NOW, undated }];
    return (await worldOf(s.reach).read(rows, NOW)).tips.find((one) => one.sha === sha)!.checks.is;
  };
  assert.deepEqual([await checks(false), await checks(true)], ["known", "unknown"]);
});

test("a hold that comes while a landing is prepared stops it, and the merge check is taken back when nothing was sent", async () => {
  const s = await setup();
  const { rows, sha } = await s.ride([s.entry(1, { "b.txt": "b\n" })]);
  await approve(s.w, rows.entries[0]!.pr);
  await saveSettings(s.w.db, [{ key: REPO_SETTINGS.mergeCheck.name, repo: "app", value: "on" }], "test");
  const checks: string[] = [], runs: boolean[] = [];
  let onSuccess = async () => {}, lost = false;
  const exec: Exec = async (cmd, args, opts) => {
    if (args.some((arg) => arg.endsWith("/check-runs") || arg.includes("/check-runs/")) && opts?.input) {
      checks.push((JSON.parse(String(opts.input)) as { status: string }).status);
      runs.push(args.some((arg) => arg.endsWith("/check-runs")));
      if (checks.at(-1) === "completed") await onSuccess();
      if (checks.at(-1) === "completed" && lost) { await s.reach.exec(cmd, args, opts); return no(502); }
    }
    return s.reach.exec(cmd, args, opts);
  };
  const writes = new TrainWrites({ ...s.reach, exec }, rows, { mint: async () => "t" });
  await writes.open({ do: "open", why: "", car: "c1", sha, wait: "w" });
  const merge = { do: "merge" as const, why: "", car: "c1", pull: 900, sha, over: [] as string[], onto: null as string | null, wait: "w" };
  const approved = (by: string | null) => s.w.db.prepare("UPDATE item_state SET approved_by = ?").run(by);
  for (const over of [[], ["test"]]) {
    onSuccess = async () => { await approved(null); };
    assert.equal((await writes.merge({ ...merge, over, onto: s.base })).is, "refused");
    assert.equal(s.main(), s.base);
    assert.deepEqual(checks.splice(0), ["completed", "in_progress"]);
    await approved("mira");
  }
  const kept = () => s.w.db.prepare("SELECT status FROM merge_checks WHERE number = 900").get<{ status: string }>();
  onSuccess = async () => { assert.equal((await kept())?.status, "success", "it is recorded before GitHub has it, for a step that comes after a stop"); };
  lost = true;
  assert.equal((await writes.merge(merge)).is, "unknown", "GitHub's answer to the check was lost");
  assert.deepEqual([checks.splice(0).at(-1), s.main()], ["in_progress", s.base]);
  assert.equal(runs.at(-1), true, "a run that may be completed is not reopened: a new one is made");
  lost = false;
  assert.equal((await writes.merge({ ...merge, over: ["test"], onto: sha })).is, "unknown", "the default branch is not where the car was judged");
  assert.deepEqual(checks.splice(0), ["completed", "in_progress"]);
  s.github.break = (what) => (/\/merge /.test(what) ? "lost" : null);
  assert.equal((await writes.merge(merge)).is, "unknown");
  assert.notEqual(s.main(), s.base);
  assert.deepEqual(checks, ["completed"], "it may have landed");
});

test("a repo takes merge commits only when its settings, its rules and its branch protection all say so", async () => {
  const pr = (...allowedMergeMethods: string[]) => ({ type: "PULL_REQUEST", parameters: { allowedMergeMethods } });
  const ask = async (allowed: unknown, classic: unknown, rules: unknown[], totalCount = rules.length) =>
    mergeCommitsAllowed("app", { spent: 0, remaining: null, query: async () => ({ repository: { allowed, branch: { refUpdateRule: classic, rules: { totalCount, nodes: rules } } } }) as never });
  assert.deepEqual(await ask(true, null, [pr("MERGE", "SQUASH"), { type: "DELETION", parameters: null }]), known(true));
  for (const no of [ask(false, null, []), ask(true, { requiresLinearHistory: true }, []), ask(true, null, [pr("SQUASH")]), ask(true, null, [{ type: "REQUIRED_LINEAR_HISTORY" }])]) assert.deepEqual(await no, known(false));
  for (const short of [ask(undefined, null, []), ask(true, undefined, []), ask(true, null, [], 1), ask(true, null, [{ type: "PULL_REQUEST" }])]) assert.equal((await short).is, "unknown");
});

test("a probe is started by hand on its own branch, each workflow once, and is taken down with its runs", async () => {
  const s = await setup();
  const { rows: before, sha } = await s.ride([], NOW);
  const probe: Car = { ...before.cars[0]!, kind: "probe" };
  const checks = (file: string): Tip["checks"] => known([{ name: "test", app: "github-actions", attempts: [], workflow: file }]);
  const rows = (file = ".github/workflows/ci.yml"): Rows => ({ ...before, cars: [probe], tips: [...before.tips, { ...before.tips[0]!, sha: "f".repeat(40), checks: checks(file) }] });
  const open = { do: "open", why: "", car: "c1", sha, wait: `open:${sha}` } as const;
  const starts = () => s.github.calls.filter((what) => /dispatches/.test(what)).length;
  const at = (now: number) => new TrainWrites(s.reach, rows(), { now: () => now });
  assert.equal((await new TrainWrites(s.reach, { ...rows(), tips: before.tips }).open(open)).is, "unknown", "no run has shown the workflow of the check");
  // The request is lost on its way: it may still have arrived, so it is made again only when no run has shown.
  s.github.break = (what) => (/dispatches/.test(what) ? no(502) : null);
  const now = Date.now();
  assert.equal((await at(now).open(open)).is, "unknown");
  s.github.break = () => null;
  assert.equal((await at(now + 60_000).open(open)).is, "unknown");
  assert.equal(starts(), 1);
  assert.equal((await at(now + 5 * 60_000).open(open)).is, "known");
  assert.deepEqual([starts(), s.github.workflows.length], [2, 1]);
  // The rows know nothing of the run yet, as after a crash.
  assert.equal((await at(now + 90 * 60_000).open(open)).is, "known");
  assert.equal(starts(), 2);
  s.github.runs.push({ id: 700, name: "test", conclusion: "success", started: NOW });
  const read = async (from: Rows) => (await worldOf(s.reach).read(from, NOW)).tips[0]!;
  const tip = await read(rows());
  assert.deepEqual(value(tip.pull), { number: 0, state: "open", openedAt: NOW, lacked: known("nothing") });
  const [check] = value(tip.checks);
  assert.deepEqual([check!.workflow, check!.attempts[0]!.full], [".github/workflows/ci.yml", true]);
  const over: Rows = { ...rows(), cars: [], tips: [tip] };
  assert.equal(value((await read(over)).pull)!.state, "closed");
  assert.equal((await new TrainWrites(s.reach, over).deleteBranch({ do: "delete branch", why: "", sha, wait: "w" })).is, "known");
  assert.equal(s.at(["for-each-ref", `refs/heads/${carBranch(sha)}`]), "");
  // A workflow that nobody can start by hand: said for good, and not asked again.
  const docs = rows(".github/workflows/docs.yml");
  const never = await new TrainWrites(s.reach, docs).open(open);
  assert.match(JSON.stringify(never), /"refused","reason":"for good: /);
  const waits: Rows["waits"] = [{ what: open.wait, firstAt: now, tries: 1, nextAt: 0, toldAt: null, last: { is: "refused", text: (never as { reason: string }).reason } }];
  const asked = starts();
  assert.equal((await new TrainWrites(s.reach, { ...docs, waits }).open(open)).is, "refused");
  assert.equal(starts(), asked);
});

test("a car lands without a check whose paths it does not touch, also once a car below has landed them, and else waits for it", async () => {
  const s = await setup();
  const approved = (id: number, files: Record<string, string>): Entry => ({ ...s.entry(id, files), approval: { by: "Mira", at: NOW, how: "person" } });
  const paths = ["book/**", "*.md"];
  const lands = async (rows: Rows, tips = rows.tips) => {
    rows.train.expected = [{ name: "test", app: "github-actions", usualMs: 60_000 }, { name: "book", app: "github-actions", usualMs: 60_000, paths }];
    const outside = await worldOf(s.reach).read({ ...rows, tips }, NOW);
    return { tips: outside.tips, lands: decide({ ...rows, ...outside, train: { ...rows.train, strict: known(false) } }, NOW).some((act) => act.do === "merge") };
  };
  const ride = async (files: Record<string, string>, id: number) => {
    const made = await s.ride([approved(id, files)]);
    s.github.pulls.push({ number: 900 + id, ref: carBranch(made.sha), head: made.sha, state: "OPEN", base: s.base });
    return made;
  };
  s.github.runs.push({ id: 5, name: "test", conclusion: "success", started: NOW });
  assert.equal((await lands((await ride({ "src/book/b.txt": "b\n", "src/a.md": "a\n" }, 1)).rows)).lands, true);

  const { rows, sha } = await ride({ "book/.toc": "b\n" }, 2);
  s.github.break = (what) => (/^git diff/.test(what) ? no(1) : null);
  const blind = await lands(rows);
  assert.deepEqual([blind.lands, blind.tips.find((tip) => tip.sha === sha)!.touches], [false, undefined], "nobody knows what it changes");
  s.github.break = () => null;
  const read = await lands(rows);
  assert.deepEqual([read.lands, read.tips.find((tip) => tip.sha === sha)!.touches!.map(({ any }) => any)], [false, [true]]);
  // The car below lands what fitted.
  const below = s.commit("refs/heads/below", { "book/.toc": "b\n" }, s.base), upper = s.commit("refs/heads/upper", { "c.txt": "c\n" }, below);
  const tip = { sha: upper, tree: s.at(["rev-parse", `${upper}^{tree}`]) };
  const above: Rows = { ...rows, tips: [{ ...rows.tips[0]!, ...tip }], cars: rows.cars.map((car) => ({ ...car, tip })) };
  const touches = async () => (await worldOf(s.reach).read(above, NOW)).tips.find((one) => one.sha === upper)!.touches!.map(({ any }) => any);
  assert.deepEqual(await touches(), [true]);
  s.commit("refs/heads/main", {}, below);
  assert.deepEqual(await touches(), [false]);
});

test("paths fit files as in a workflow's filter", () => {
  const fit = (pattern: string, ...files: string[]) => files.map((file) => anyPathFits([pattern], [file]));
  assert.deepEqual(fit("docs/**", "docs/a.md", "docs/.x/a", "docs", "a/docs/b"), [true, true, false, false]);
  assert.deepEqual(fit("**/docs/**", "docs/a", "a/.b/docs/c", "adocs/c"), [true, true, false]);
  assert.deepEqual(fit("*.md", "README.md", "a/README.md", "READMEXmd"), [true, false, false]);
  assert.deepEqual(fit(".github/workflows/docs.yml", ".github/workflows/docs.yml", "a/.github/workflows/docs.yml"), [true, false]);
});

test("a car's PR tells what the default branch had at its opening that the car lacks, and keeps that answer", async () => {
  const s = await setup();
  const { rows, sha } = await s.ride([s.entry(1, { "b.txt": "b\n" })]);
  s.github.pulls.push({ number: 900, ref: carBranch(sha), head: sha, state: "OPEN", base: s.base });
  const read = async (from = rows) => (await worldOf(s.reach).read(from, NOW)).tips[0]!;
  const lacked = async (from = rows) => value((await read(from)).pull)!.lacked;
  assert.deepEqual(await lacked(), known("nothing"));
  const same = s.commit("refs/heads/main", {}, s.base);
  const moved = s.commit("refs/heads/main", { "z.txt": "z\n" }, same);
  s.github.pulls[0]!.base = same;
  assert.deepEqual(await lacked(), known("commits"));
  s.github.pulls[0]!.base = moved;
  const tip = await read();
  assert.deepEqual(value(tip.pull)!.lacked, known("content"));
  s.github.break = (what) => (/merge-tree|merge-base/.test(what) ? { code: 1, stdout: "", stderr: "", signal: "SIGKILL" } : null);
  assert.equal((await lacked()).is, "unknown");
  s.github.break = () => null;
  s.github.pulls[0]!.base = s.base;
  assert.deepEqual(await lacked({ ...rows, tips: [tip] }), known("content"), "GitHub names another base after the merge");
  s.github.reopened = 1;
  assert.deepEqual(await lacked(), known("content"), "opened again, it is tested with a later head");
});

test("the head is read as a commit of its own while a live car stands on the same code", async () => {
  const s = await setup();
  const { rows } = await s.ride([s.entry(1, { "b.txt": "b\n" })]);
  const merged = s.commit("refs/heads/main", {}, s.base);
  s.github.runs.push({ id: 5, name: "test", conclusion: "success", started: NOW });
  s.github.workflows = [{ id: 5, status: "completed", head_sha: merged, run_attempt: 1, event: "push", path: ".github/workflows/ci.yml", check_suite_id: 1 }];
  const tipOf = async (sha: string) => (await worldOf(s.reach).read(rows, NOW)).tips.find((tip) => tip.sha === sha);
  const tip = await tipOf(merged);
  assert.deepEqual([value(tip!.pull), value(tip!.checks)[0]!.attempts[0]!.full], [null, true]);
  assert.equal(await tipOf(s.commit("refs/heads/main", { "z.txt": "z\n" }, merged)), undefined);
});

test("the head is read while a car fails only as its base does, and the log of its failure once", async () => {
  const s = await setup();
  const { rows, sha } = await s.ride([s.entry(1, { "b.txt": "b\n" })]);
  const moved = s.commit("refs/heads/main", { "z.txt": "z\n" }, s.base);
  const car = rows.cars[0]!;
  const unread = unknown("not read");
  const from: Rows = { ...rows, seenHead: moved, expected: { checks: rows.train.expected, required: [] }, tips: [...rows.tips, { ...car.base, pull: unread, checks: unread, conflict: unread, behind: unread }] };
  s.github.pulls.push({ number: 900, ref: carBranch(sha), head: sha, state: "OPEN", base: s.base });
  s.github.runs.push({ id: 5, name: "test", conclusion: "failure", started: NOW });
  s.github.log = "2026-01-02T00:00:00Z ##[group]Run tests\n2026-01-02T00:00:00Z      Starting 5502 tests across 52 binaries\n2026-01-02T00:00:00Z         FAIL [   0.246s] ( 1/5502) app a::b\n2026-01-02T00:00:00Z      Summary [ 803.081s] 5502 tests run: 5501 passed, 1 failed, 0 skipped\n2026-01-02T00:00:00Z error: test run failed\n2026-01-02T00:00:00Z ##[error]Process completed with exit code 100.\n";
  const read = async (some: Tip[]) => {
    const before = s.github.calls.length;
    const { tips } = await worldOf(s.reach).read({ ...from, tips: some }, NOW);
    const calls = s.github.calls.slice(before);
    return { tips, asked: calls.filter((what) => what.includes(`commits/${moved}/check-runs`)).length, logs: calls.filter((what) => what.includes("/logs")).length };
  };
  const first = await read(from.tips);
  assert.deepEqual([first.tips.length, first.asked], [2, 0], "nothing is known to fail yet");
  const second = await read(first.tips);
  assert.deepEqual([second.tips.length, second.asked, second.logs], [3, 1, 1]);
  const third = await read(second.tips);
  assert.deepEqual([third.asked, third.logs], [1, 0]);
  const green = second.tips.map((tip): Tip => (tip.sha === sha ? { ...tip, checks: known([]) } : tip));
  assert.equal((await read(green)).asked, 0, "no car needs it any more");
});

test("the lockfile is made again when a manifest changed, and the entry whose manifests allow none is named", async () => {
  const s = await setup();
  const lock = (text: string) => ({ locks: new Map([["Cargo.lock", text]]) });
  const base = s.commit("refs/heads/main", { "Cargo.toml": "[workspace]\n", "Cargo.lock": "0\n" }, s.base);
  const entries = [1, 2, 3, 4].map((id) => ({ ...s.entry(id, {}), sha: s.commit(`refs/pull/${id}/head`, id === 1 ? { "x.txt": "x\n" } : { [`crates/c${id}/Cargo.toml`]: `[package]\nname = "c${id}"\n` }, base) }));
  let builds = 0;
  const made = async (run: Parameters<typeof pinsOf>[2], some = entries, key = `build ${++builds}`, patienceMs?: number) => {
    const help: BuildHelp = { mark: () => "", resolutions: async () => ({ is: "known", value: [] }), personOnly: () => false, author: () => undefined, pinOnly: async () => null, pins: pinsOf(s.reach, { key }, run, patienceMs) };
    return build(s.reach.git, { on: base, sync: null, entries: some.map((one) => one.id), probe: null, resolutions: [] }, some, help);
  };
  const same = value(await made(async () => lock("0\n")));
  const other = value(await made(async () => lock("1\n")));
  assert.equal((await s.reach.git.git.must(["log", "-1", "--format=%P", other.tip.sha])).trim(), same.tip.sha);
  assert.equal(value(await made(async () => lock("1\n"))).tip.sha, other.tip.sha);
  assert.equal((await made(async () => ({ unknown: "the sandbox was lost" }))).is, "unknown");
  assert.equal(value(await made(async () => { throw new Error("not asked"); }, entries.slice(0, 1))).placed.length, 1);
  const late = value(await made(async () => ({ unknown: "the sandbox was lost" }), entries, "late", 0));
  assert.deepEqual([late.placed, late.conflicts], [[1], []], "after 15 minutes the car goes without the entries that need a lockfile");
  assert.equal((await made(async () => ({ unknown: "the sandbox was lost" }), entries.slice(1), "late", 0)).is, "unknown", "and those alone wait on");
  // The second conflicts with the first, and the third with the second: each would merge once the one before it is left out.
  const chain = [2, 3, 4].map((id) => ({ ...s.entry(id, {}), sha: s.commit(`refs/pull/${id}/chain`, { "Cargo.toml": `[workspace]\nresolver = "${id}"\n` }, base) }));
  const chained = value(await made(async () => ({ unknown: "the sandbox was lost" }), [entries[0]!, ...chain], "chain", 0));
  assert.deepEqual([chained.placed, chained.conflicts], [[1], []], "all that need a lockfile are left out");
  const slow = value(await made(async (_env, _tip, _targets, until) => (until - Date.now() > 8 * 60_000 ? lock("0\n") : { unknown: "the job has not ended" })));
  assert.equal(slow.placed.length, 4, "a job has the time that one takes, also after others gave no answer");
  assert.equal(value(await made(async () => lock("0\n"), entries.slice(1))).placed.length, 3);
  const has3 = async (tip: string) => (await s.reach.git.git.must(["ls-tree", "-r", "--name-only", tip])).includes("crates/c3/");
  const broken = value(await made(async (_env, tip) => (await has3(tip) ? { broken: "failed to select a version" } : lock("0\n"))));
  assert.deepEqual([broken.placed, broken.conflicts.map((one) => one.entry)], [[1, 2, 4], [3]]);
});

test("a resolution that takes the car's side of the dependency pins does not lose the newer version that the entry needs", async () => {
  const s = await setup();
  const before = process.env.AUTOCRAFT_FIXUP_DIR;
  process.env.AUTOCRAFT_FIXUP_DIR = mkdtempSync(join(tmpdir(), "train-upstream-"));
  close.push(() => { rmSync(process.env.AUTOCRAFT_FIXUP_DIR!, { recursive: true, force: true }); if (before === undefined) delete process.env.AUTOCRAFT_FIXUP_DIR; else process.env.AUTOCRAFT_FIXUP_DIR = before; });
  const { slugOf } = await import("../src/owners.ts");
  // The repository is its own upstream, so that the fake GitHub has the history of the versions.
  const versions: string[] = [];
  for (const text of ["0", "1", "2"]) versions.push(s.commit("refs/heads/main", { "version.txt": text }, versions.at(-1) ?? s.base));
  const files = (version: number, b: string) => ({ "Cargo.toml": `[dependencies]\nlib = { git = "https://github.com/${slugOf("app")}", rev = "${versions[version]}" }\n`, "Cargo.lock": `${version}\n`, "b.txt": b });
  const old = s.commit("refs/heads/main", files(0, "old\n"), versions[2]);
  const base = s.commit("refs/heads/main", files(1, "main\n"), old);
  const entry = { ...s.entry(1, {}), sha: s.commit("refs/pull/1/head", files(2, "pull\n"), old) };
  const resolution = { base, commit: s.commit("refs/resolved/1", { "b.txt": "both\n" }, base) };
  await s.reach.git.git.must(["fetch", "--quiet", "--no-tags", `https://github.com/${slugOf("app")}.git`, "+refs/resolved/1:refs/resolved/1"]);
  const built = async (key: string, one = entry) => {
    const help: BuildHelp = {
      mark: () => "", resolutions: async () => known([resolution]), personOnly: () => false, author: () => undefined, pinOnly: pinOnlyOf(s.reach),
      pins: pinsOf(s.reach, { key }, async () => ({ locks: new Map([["Cargo.lock", "made\n"]]) })),
    };
    return value(await build(s.reach.git, { on: base, sync: null, entries: [1], probe: null, resolutions: [] }, [one], help));
  };
  const car = await built("first"), again = await built("goes on from the saved merges");
  assert.deepEqual([car.placed, car.pin], [[1], versions[2]]);
  assert.match(await s.reach.git.git.must(["show", `${car.tip.sha}:Cargo.toml`]), new RegExp(versions[2]!));
  assert.equal(await s.reach.git.git.must(["show", `${car.tip.sha}:b.txt`]), "both\n");
  assert.equal(again.tip.sha, car.tip.sha);
  // The session that makes such a resolution is told so.
  const told = await setByCar({ db: s.reach.db, exec: s.reach.exec, root: process.env.AUTOCRAFT_FIXUP_DIR!, git: s.reach.git.git }, base, entry.sha, ["Cargo.toml", "b.txt"]);
  assert.deepEqual(told.map((one) => one.commit), [versions[2]]);
  // The train cannot move a pin on a commit that is not on the default branch: a resolution without it does not count.
  const aside = { ...s.entry(1, {}), sha: s.commit("refs/pull/1/head", { ...files(2, "pull\n"), "Cargo.toml": files(2, "")["Cargo.toml"].replace(versions[2]!, s.commit("refs/heads/aside", { "version.txt": "aside" }, versions[0])) }, old) };
  const lost = await built("a version that is lost", aside);
  assert.deepEqual([lost.placed, lost.conflicts.map((one) => one.entry)], [[], [1]]);
});

test("a build that goes on after it was stopped tells an entry that waits for a lockfile from a conflict", async () => {
  const s = await setup();
  const files: Record<string, string>[] = [{ "Cargo.toml": "one\n" }, { "Cargo.toml": "two\n", "y.txt": "two\n" }, { "y.txt": "three\n" }];
  const entries = files.map((changed, i) => ({ ...s.entry(i + 1, {}), sha: s.commit(`refs/pull/${i + 1}/head`, changed, s.base) }));
  const wait: Awaited<ReturnType<BuildHelp["pins"]>> = { is: "wait", entries: [1], needsLock: (path) => path === "Cargo.toml", why: "no lockfile" };
  const run = (...steps: Awaited<ReturnType<BuildHelp["pins"]>>[]) => build(s.reach.git, { on: s.base, sync: null, entries: [1, 2, 3], probe: null, resolutions: [] }, entries,
    { mark: () => "", resolutions: async () => known([]), personOnly: () => false, author: () => undefined, pinOnly: async () => null, pins: async () => steps.shift()! });
  assert.equal((await run(wait, { is: "unknown", why: "stopped" })).is, "unknown");
  const resumed = value(await run(wait, { is: "none" }));
  assert.deepEqual([resumed.placed, resumed.conflicts], [[3], []]);
  assert.deepEqual(value(await run(wait, { is: "none" })), resumed, "as one that was never stopped");
});

test("a model names only entries of the car, and only those it is sure of", () => {
  const entries = [{ id: 1, pr: 101 }, { id: 2, pr: 102 }] as Entry[];
  const say = (...suspects: [number, number][]) => verdictOf({ suspects: suspects.map(([number, confidence]) => ({ number, confidence, why: "w" })), flake: null }, entries, { sha: "s", signature: "g", check: "c" }, 0);
  assert.deepEqual([say([101, 0.9], [102, 0.3]).entries, say([101, 0.9], [102, 0.3]).confidence], [[1], 0.9]);
  const doubt = (flake: number, ...suspects: [number, number][]) => {
    const answer = { suspects: suspects.map(([number, confidence]) => ({ number, confidence, why: "w" })), flake: { confidence: flake, why: "f" } };
    const { cause, entries: named, confidence } = verdictOf(answer, entries, { sha: "s", signature: "g", check: "c" }, 0);
    return [cause, named, confidence];
  };
  assert.deepEqual(doubt(0.05, [101, 0.3], [102, 0.6]), ["entry", [2], 0.6], "a doubt about chance hides no likelier suspect");
  assert.deepEqual(doubt(0.05), ["unknown", [], 0], "that it is hardly chance is no answer that it is");
  assert.deepEqual(doubt(0.9, [101, 0.3]), ["outside", [], 0.9]);
  assert.deepEqual([say([999, 0.95]).cause, say().cause, verdictOf(null, entries, { sha: "s", signature: "g", check: "c" }, 0).cause], ["unknown", "unknown", "unknown"]);
});

test("a resolution that the item core had made on the default branch is used in a car, and no session is asked again", async () => {
  const s = await setup();
  const text = (...changed: [number, string][]) => ({ "a.txt": Array.from({ length: 40 }, (_, i) => `${changed.find(([at]) => at === i)?.[1] ?? i}\n`).join("") });
  const start = s.commit("refs/heads/main", text(), s.base);
  const [one, two] = [text([30, "one"]), text([5, "two"])].map((files, i) => ({ ...s.entry(i + 1, {}), state: "waiting" as const, sha: s.commit(`refs/pull/${i + 1}/head`, files, start) }));
  const head = s.commit("refs/heads/main", text([5, "main"]), start);
  const input = { on: head, sync: null, entries: [1, 2], probe: null, resolutions: [] };
  const none: BuildHelp = { mark: () => "", resolutions: async () => known([]), personOnly: () => false, author: () => undefined, pinOnly: async () => null, pins: async () => ({ is: "none" }) };
  const met = value(await build(s.reach.git, input, [one!, two!], none));
  assert.deepEqual([met.placed, met.conflicts.map((conflict) => conflict.entry)], [[1], [2]]);
  await addResolution(s.reach.db, { repo: "app", number: two!.pr, head: two!.sha }, { base: head, commit: s.commit("refs/heads/resolved", text([5, "main and two"]), head), remote: s.slug, branch: "resolved", taskId: 1, at: iso(NOW) });

  const rows = { ...s.rowsOf([one!, two!]), seenHead: head, jobs: [{ kind: "build" as const, key: "b", requestedAt: NOW, input, result: met }] };
  const job = { kind: "resolution" as const, key: "r", requestedAt: NOW, input: { entry: 2, key: met.conflicts[0]!.key }, result: null };
  await claimWaits(s.reach.db, "app", [{ what: jobWait("r"), until: NOW }], NOW, "none");
  assert.deepEqual(value(await resolve(s.reach, rows, job)), [{ is: "job", key: "r", result: { resolved: true, why: "resolved by a session" } }]);
  const car = value(await build(s.reach.git, input, [one!, two!], await helpFor(s.reach, [one!, two!], job)));
  assert.deepEqual([car.placed, car.conflicts], [[1, 2], []]);
  assert.equal(await s.reach.git.git.must(["show", `${car.tip.sha}:a.txt`]), text([5, "main and two"], [30, "one"])["a.txt"]);

  await addResolution(s.reach.db, { repo: "app", number: one!.pr, head: one!.sha }, { base: start, commit: one!.sha, remote: s.slug, branch: "resolved", taskId: 2, at: iso(NOW) });
  const { git } = s.reach, have = git.have.bind(git);
  let fetches = 0;
  git.have = (shas) => { fetches++; return have(shas); };
  const { resolutions } = await helpFor(s.reach, [one!, two!], job);
  assert.deepEqual([value(await resolutions(one!)).length, value(await resolutions(two!)).length, fetches], [1, 1, 1], "one fetch brings those of all entries");
});

test("a merge commit names who approved the PR as its author, with AutoCraft as co-author, and building it again gives the same commit", async () => {
  const s = await setup();
  await s.w.db.prepare("INSERT INTO access (login, role, github_id) VALUES ('Ann', 'maintainer', 7), ('unbound', 'maintainer', NULL)").run();
  const entries = ["ann", AUTO_RULE, "unbound"].map((by, i) => { const entry = s.entry(i + 1, { [`new-${i}.txt`]: "x\n" }); return { ...entry, approval: { ...entry.approval, by } }; });
  const input = { on: s.base, sync: null, entries: [1, 2, 3], probe: null, resolutions: [] };
  const make = async () => value(await build(s.reach.git, input, entries, await helpFor(s.reach, entries, { key: "b" })));
  const car = await make();
  assert.deepEqual(car.placed, [1, 2, 3]);
  const show = async (sha: string) => (await s.reach.git.git.must(["show", "-s", "--format=%an <%ae>%n%cn <%ce>%n%(trailers:key=Co-authored-by,valueonly)", sha])).trim().split("\n");
  const { who } = s.reach.git, bot = `${who.name} <${who.email}>`;
  assert.deepEqual(await show(`${car.tip.sha}~2`), ["Ann <7+Ann@users.noreply.github.com>", bot, bot]);
  assert.deepEqual(await show(`${car.tip.sha}~1`), [bot, bot], "the automatic merge rule is nobody");
  assert.deepEqual(await show(car.tip.sha), [bot, bot], "nor is an account with no GitHub id");
  assert.equal((await make()).tip.sha, car.tip.sha);
});

test("a job runs in one of the processes: another one waits for it, reads its result from the rows, and takes over when it dies", async (t) => {
  const s = await setup();
  // The hold lasts by a clock the test moves, so a machine that delays a renewal does not let it lapse.
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  await saveSettings(s.reach.db, [{ key: REPO_SETTINGS.mergeEngine.name, repo: "app", value: "new" }], "test");
  await setEngine(s.reach.db, "app", "new", NOW);
  const job: Job = { key: "k", requestedAt: Date.now(), kind: "build", input: { on: s.base, sync: null, entries: [], probe: null, resolutions: [] }, result: null };
  const rows = async () => (await load(s.reach.db, "app", Date.now()))!;
  await admit(s.reach.db, await rows(), [{ pr: 1, sha: s.base, approval: { by: "mira", at: 1000, how: "person" }, needsPin: null }], NOW);
  const first = await rows();
  assert.equal(await store.intents(s.reach.db, first, [{ do: "job", why: "", job }], Date.now()), true);
  let started = 0;
  const process = (work: () => Promise<Done>) => {
    const act = actOf({ reach: s.reach, holdMs: 1000, work: () => { started++; return work(); } });
    // Ends with the pass; `ended`, once a job that it started has written its result.
    return async () => { let wake = () => {}; const ended = new Promise<void>((done) => { wake = done; }); await act.perform([], await rows(), Date.now(), wake); return { ended }; };
  };
  const later = (ms: number) => new Promise((done) => setTimeout(done, ms));
  let end: (done: Done) => void = () => {};
  const [one, two] = [process(() => new Promise((done) => { end = done; })), process(async () => known([{ is: "job", key: "k", result }]))];
  const result = { tip: { sha: s.base, tree: "t" }, base: { sha: s.base, tree: "t" }, sync: null, pin: null, placed: [], contained: [], conflicts: [] };
  const { ended } = await one();
  let woken = "runs";
  void ended.then(() => { woken = "ended"; });
  // Almost at the end of the first hold, it is renewed; past that end, the other process looks.
  clock += 900;
  const renewed = async () => (await rows()).waits.find((wait) => wait.what === "job:k")!.nextAt >= clock + 1000;
  for (let looks = 1; !await renewed(); looks++) {
    assert.ok(looks < 500, "the hold is renewed");
    await later(20);
  }
  clock += 600;
  await two();
  assert.deepEqual([woken, started], ["runs", 1], "it is held for as long as it runs");
  end(unknown("killed"));
  await ended;
  const failed = (await rows()).waits.find((wait) => wait.what === "job:k")!;
  assert.deepEqual([failed.tries, failed.last?.text, failed.nextAt > Date.now() + 10_000], [1, "killed", true], "its try is written by itself");
  await s.w.db.prepare("UPDATE train_waits SET next_at = 0").run();
  const again = await two();
  assert.equal(started, 2, "the other one takes it over");
  await again.ended;
  const done = await rows();
  assert.deepEqual([started, done.jobs[0]!.result, done.waits], [2, result, []]);
});

test("a car's own PR is reviewed, labelled, triaged and queued by nobody, also before the train has read its number", async () => {
  const s = await setup();
  const own = (await loadOwnIntegration(s.reach.db, ["app"])).size;
  await s.w.pr(77);
  const label = async () => (await planLabels(s.reach.db, "app")).some((row) => row.number === 77);
  const idle = async () => (await idlePrs(s.reach.db, "app", [{ repo: "app", number: 77 }])).length;
  await s.w.db.prepare("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('app', 77, 'pr', 'idle', ?)").run(iso(NOW));
  assert.deepEqual([own, await idle()], [0, 1]);
  // Anybody may name a branch so, in a fork or in the repo itself: a car of that branch has a row.
  const from = (repo: string) => s.w.db.prepare("UPDATE items SET head_ref = ?, head_repo = ? WHERE number = 77").run(carBranch(s.base), repo);
  await from("someone/app");
  assert.deepEqual([(await loadOwnIntegration(s.reach.db, ["app"])).size, await idle()], [0, 1]);
  await from(slugOf("app"));
  assert.deepEqual([(await loadOwnIntegration(s.reach.db, ["app"])).size, await idle()], [0, 1]);
  await s.w.db.prepare("INSERT INTO merge_batches (repo, branch, state, base_sha, commit_sha, train_car, created_at, updated_at) VALUES ('app', ?, 'checking', 'base', ?, 'c1', ?, ?)").run(carBranch(s.base), s.base, iso(NOW), iso(NOW));
  assert.deepEqual([[...await loadOwnIntegration(s.reach.db, ["app"])], await label(), await idle()], [["app#77"], false, 0]);
});

test("a log that only says how other jobs ended is told from one with an error of its own", () => {
  const step = (...printed: string[]) => repeatsOthers(["##[group]Run echo", "test=failure", "##[endgroup]", ...printed, "##[error]Process completed with exit code 1."].map((line) => `2026-01-02T00:00:00.0Z ${line}`).join("\n"));
  assert.deepEqual([step("lint=success build=cancelled test=failure"), step("##[error]test 3/4 (linux) did not pass", "test 4/4 (linux) did not run: the change selects none of its tests")], [["build", "test"], ["test 3/4 (linux)"]]);
  assert.deepEqual([step(), step("lint=success"), step("test=failure", "disk full"), step("##[group]docs", "disk full", "##[endgroup]", "test=failure")], [[], [], [], []]);
});

test("a PR lands on its own CI only when every check succeeded for the pull request, and nothing that matters to it changed on the default branch since the commit that was tested", async () => {
  const s = await setup();
  const before = s.commit("refs/heads/main", { "early.txt": "1\n" }, s.base), tested = s.commit("refs/heads/main", { "between.txt": "1\n" }, before), stranger = s.commit("refs/heads/other", { "x.txt": "1\n" }, s.base);
  s.commit("refs/heads/main", { "late.txt": "1\n", "sub/Cargo.lock": "1\n" }, tested);
  type Case = {
    files?: string[]; runs?: { name?: string; conclusion?: string | null; event?: string; tested?: string | null; /** The head that its log names. */ of?: string }[]; pull?: Partial<Pull>; shared?: Shared; maySkip?: boolean; rode?: boolean; others?: number; paths?: string[]; readAt?: number;
  };
  let id = 0, seenLast: { rows: Rows; entry: Entry; own: Own } | null = null;
  const said = async (o: Case): Promise<string> => {
    const entry: Entry = { ...s.entry(++id, Object.fromEntries((o.files ?? ["own.txt"]).map((path) => [path, "mine\n"]))), state: "waiting", carId: null, rode: !!o.rode };
    s.github.pulls = [{ number: entry.pr, ref: "topic", head: entry.sha, state: "OPEN", ...o.pull }];
    s.github.reads.set(entry.pr, entry.sha);
    const runs = (o.runs ?? [{}]).map((run, i) => ({ name: "test", conclusion: "success" as string | null, event: "pull_request", tested: tested as string | null, of: entry.sha, ...run, id: 1000 * id + i }));
    s.github.runs = runs.map((run) => ({ id: run.id, name: run.name, conclusion: run.conclusion, started: NOW - 600_000 + run.id, suite: run.id }));
    s.github.workflows = runs.map((run) => ({ id: run.id, status: "completed", head_sha: entry.sha, run_attempt: 1, event: run.event, check_suite_id: run.id }));
    s.github.break = (what) => {
      const run = runs.find((one) => what.includes(`actions/jobs/${one.id}/logs`));
      return run ? ok(run.tested ? `2026-01-01T00:00:00Z HEAD is now at 1234567 Merge ${run.of} into ${run.tested}\n2026-01-01T00:00:01Z HEAD is now at 7654321 Merge ${entry.sha} into ${s.main()}\n` : "2026-01-01T00:00:00Z nothing\n") : null;
    };
    const others = Array.from({ length: o.others ?? 0 }, (_, i): Entry => ({ ...entry, id: 1000 + i, pr: 2000 + i }));
    const rows: Rows = { ...s.rowsOf([entry, ...others]), asksOwn: [{ entry: entry.id, shared: o.shared ?? false }] };
    rows.train.expected = [{ name: "test", app: "github-actions", usualMs: 60_000, ...(o.maySkip && { maySkip: true }) }, ...(o.paths ? [{ name: "docs", app: "github-actions", usualMs: 60_000, paths: o.paths }] : [])];
    const seen = await worldOf(s.reach).read(rows, NOW), answer = ownLanding({ ...rows, ...seen }, entry, o.readAt ?? NOW);
    seenLast = { rows, entry, own: value(seen.own![entry.id]) };
    return answer.is === "car" ? answer.why : answer.is;
  };
  const cases: [string, Case, RegExp][] = [
    ["green for the pull request", {}, /^yes$/],
    ["green for the push alone", { runs: [{ event: "push" }] }, /did not run for the pull request/],
    ["green for pull_request_target alone", { runs: [{ event: "pull_request_target" }] }, /did not run for the pull request/],
    ["green for both", { runs: [{ event: "push" }, {}] }, /^yes$/],
    ["green for the pull request, red for the push", { runs: [{ event: "push", conclusion: "failure" }, {}] }, /no success of test/],
    ["the check is missing", { runs: [{ name: "lint" }] }, /no success of test/],
    ["the check was skipped, as a car's may be", { runs: [{ conclusion: "skipped" }], maySkip: true }, /no success of test/],
    ["the run waits for approval", { runs: [{ conclusion: "action_required" }] }, /no success of test/],
    ["the check still runs", { runs: [{ conclusion: null }] }, /no success of test/],
    ["a check for other files is not there", { paths: ["docs/**"] }, /^yes$/],
    ["a check for its files is not there", { paths: ["own.*"] }, /no success of docs/],
    ["it was for another branch for a while", { pull: { turns: true } }, /another branch/],
    ["a second PR has the same commit", { shared: true }, /another pull request/],
    ["a closed PR had the same commit, and the log says what was tested", { shared: "closed" }, /^yes$/],
    ["a closed PR had the same commit, and the log does not say what was tested", { shared: "closed", runs: [{ tested: null }] }, /another pull request/],
    ["it has newer commits", { pull: { head: s.base } }, /not the approved commit/],
    ["it was in a car", { rode: true }, /in a car before/],
    ["three wait", { others: 2 }, /^yes$/],
    ["four wait", { others: 3 }, /4 PRs wait/],
    ["its read is old", { readAt: NOW + 120_000 }, /^stale$/],
    ["its file changed before the tested commit", { files: ["early.txt"] }, /^yes$/],
    ["its file changed in the tested commit", { files: ["between.txt"] }, /^yes$/],
    ["its file changed after it", { files: ["late.txt"] }, /changed late\.txt/],
    ["both changed a manifest or lockfile", { files: ["Cargo.toml"] }, /changed sub\/Cargo\.lock/],
    ["the log does not say what was tested", { files: ["between.txt"], runs: [{ tested: null }] }, /changed between\.txt since it left/],
    ["the log names a commit that is not on the default branch", { files: ["between.txt"], runs: [{ tested: stranger }] }, /the default branch does not have/],
    ["one of two logs names such a commit, and the other says nothing", { runs: [{ tested: null }, { tested: stranger }] }, /the default branch does not have/],
    ["the log names another commit of the pull request", { runs: [{ of: s.base }] }, /tested the commit/],
    ["two runs tested different commits", { files: ["between.txt"], runs: [{}, { tested: before }] }, new RegExp(`changed between\\.txt since ${before}`)],
  ];
  for (const [name, o, expected] of cases) assert.match(await said(o), expected, name);
  const last = s.main();
  s.commit("refs/heads/main", { ".github/workflows/ci.yml": "on: push\n" }, last);
  assert.match(await said({}), /changed \.github\/workflows\/ci\.yml/);
  assert.equal(await said({ runs: [{ tested: s.main() }] }), "yes");

  // It lands: from now on its pull request and commit are read as a car's are, and GitHub merges it while it is at that commit.
  const { rows, entry, own } = seenLast! as { rows: Rows; entry: Entry; own: Own }, { sha } = entry, [pull] = s.github.pulls, riding: Entry = { ...entry, state: "riding", carId: "c1" };
  const car: Car = { id: "c1", kind: "train", parent: null, members: [entry.id], tip: { sha, tree: own.tip.tree }, createdAt: NOW, replaces: null, on: own.from.sha, sync: null, pin: null, base: own.from, state: "landing", endCause: null };
  assert.equal(own.from.sha, s.base);
  const { asksOwn: _, ...landing } = { ...rows, entries: [riding], cars: [car], tips: [tipOfOwn(own, rows.train)] };
  const seen = async () => (await worldOf(s.reach).read(landing, NOW)).tips.find((tip) => tip.sha === sha)!;
  const state = async () => { const found = value((await seen()).pull)!; return [found.number, found.state]; };
  const merge = (onto = s.main()) => new TrainWrites(s.reach, landing, { mint: async () => "t" }).merge({ do: "merge", why: "", car: "c1", pull: entry.pr, sha, over: [], onto, wait: "w" });
  assert.deepEqual([await state(), (await seen()).inDefault], [[entry.pr, "open"], known(false)]);
  pull!.head = s.base;
  assert.deepEqual([await state(), (await merge()).is], [[entry.pr, "closed"], "refused"], "a push is seen");
  pull!.head = sha;
  await approve(s.w, entry.pr);
  s.github.calls.length = 0;
  assert.deepEqual([(await merge(last)).is, pull!.state], ["unknown", "OPEN"], "the default branch moved after it was judged");
  assert.equal((await merge()).is, "known");
  assert.deepEqual([pull!.state, await state(), s.github.calls.filter((what) => /-X |git push|pr create|run (rerun|cancel)/.test(what)).length], ["MERGED", [entry.pr, "merged"], 1], "the merge is all that is written");
  assert.equal((await merge()).is, "known", "a merge whose answer was lost is found done");
  s.github.pulls = [];
  assert.deepEqual([(await seen()).pull.is, (await seen()).inDefault], ["unknown", known(true)], "the default branch tells when GitHub does not show the pull request");
  await s.w.pr(entry.pr, { head: sha });
  await s.w.pr(778, { head: sha });
  await s.w.db.prepare("UPDATE items SET state = 'CLOSED' WHERE number = 778").run();
  assert.deepEqual(await sharedHeads(s.w.db, "app", [entry]), new Map([[entry.id, "closed"]]));
});

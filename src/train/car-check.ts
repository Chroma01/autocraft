// The check of a car in a build pod: its formatting, the repository's lint and the tests in the files it changes. It says what failed; it
// never says that a car may land. The code under test runs only in the pod, as the gate's lint does (src/task/build-check.ts).
import { readFile } from "node:fs/promises";
import { absolute } from "../build/artifacts.ts";
import { createTask, createTaskOnce, REUSE_ENDED_MS, warmKeyOf } from "../build/tasks.ts";
import { isRustToolchain, repoToolchain } from "../build/toolchain-choice.ts";
import { repoPath } from "../core/failure-locations.ts";
import { CAR_BASE_STEP, CAR_CHECK_STEP, CAR_PRIORITY, cancelTasks, loadArtifactFiles, loadStepTasksIn, loadTasks, loadTaskStates, onTaskEnded, TERMINAL, type NewTask, type TaskState } from "../data/build/index.ts";
import { waitedFor } from "../data/train/index.ts";
import type { Db } from "../db/index.ts";
import { FORMAT_ARTIFACT, FORMAT_EACH_SCRIPT, FORMATTED_ARTIFACT } from "../task/lint/format.ts";
import { FORMAT_ERR_ARTIFACT } from "../task/lint/index.ts";
import { CLIPPY_COMMAND } from "../worker/rust-targets.ts";
import { rustPlan } from "../worker/rust.ts";
import type { Reach } from "./ask.ts";
import { fmtFailures, lintFailures, newErrors, resultsOf, testFailures, testKey, type TestFailure } from "./car-logs.ts";
import { GREP, ROOTS, runOfTests, testsOf, treeOf, type Line, type Selection, type TestRun } from "./car-tests.ts";
import { chainOf } from "./chain.ts";
import { known, unknown } from "./git.ts";
import type { Rows } from "./io.ts";
import type { Answer, CarChecked, Job } from "./types.ts";

type Step = CarChecked["ran"][number];
const STEPS: readonly Step[] = ["fmt", "lint", "tests"];
const LOOK_EVERY_MS = 60_000;
/** A car that waits longer than this for its check has long had GitHub's answer. */
const WAIT_MS = 3 * 60 * 60_000;
const FAILED_MAX = 50;
/** Changed Rust files that are looked at for tests: their names are arguments of one git command. */
const LOOKED_MAX = 2000;
const LOG_BYTES = 4_000_000;
/** Of the names of files in one argument of a step, which holds 32,768 characters, and such arguments. */
const NAMES_CHARS = 30_000, NAMES_MAX = 10;
const artifactOf = (step: Step): string => (step === "fmt" ? FORMAT_ARTIFACT : `${step}.txt`);
const ARTIFACTS: readonly string[] = [...STEPS.map(artifactOf), FORMAT_ERR_ARTIFACT];
const EXIT = /\ncar-check exit (\d+)( cut)?\n$/;
/** Tries of a build task that ends without a result. One that cannot end well would take a pod every few minutes while the car lives. */
const TRIES = 2;

/** A command is stopped so long before its step's limit: a step that reaches its limit fails the task, and the results of the others are lost. */
const SPARE_SEC = 120;

/**
 * A step that ends well whatever its command came to, or the steps after it would not run. Its artifact is the command's output and then
 * its exit status, so an output that was cut short does not read as a result. `cut`: the output was too long, and its beginning is gone.
 */
const stepOf = (name: Step, timeoutSec: number, command: string, args: readonly string[] = []) => ({
  name, network: "none" as const, timeoutSec, artifacts: [artifactOf(name)],
  cmd: ["sh", "-c", [
    `timeout -k 10 ${timeoutSec - SPARE_SEC} ${command} > /tmp/car-check.txt 2>&1; s=$?`,
    // An artifact with a zero byte or broken UTF-8 is refused, and a test may print either.
    `{ tail -c ${LOG_BYTES} /tmp/car-check.txt | tr -d '\\000' | iconv -c -f UTF-8 -t UTF-8; printf '\\ncar-check exit %s%s\\n' "$s" "$([ "$(wc -c < /tmp/car-check.txt)" -le ${LOG_BYTES} ] || echo ' cut')"; } > /out/${artifactOf(name)}`,
    "tail -n 60 /tmp/car-check.txt", 'echo "exit $s"', "exit 0",
  ].join("\n"), name, ...args],
});

/** The names as arguments, for the formatter's script, which takes them apart at the spaces. Those beyond the limit are left out. */
function namesOf(files: readonly string[]): string[] {
  const names: string[] = [];
  for (const file of files) {
    const last = names.length - 1;
    if (last >= 0 && names[last]!.length + file.length < NAMES_CHARS) names[last] += ` ${file}`;
    else if (names.length < NAMES_MAX) names.push(file);
    else break;
  }
  return names;
}

// The image's rustfmt, as the gate runs it: `cargo fmt` in the checkout may be an alias that a pull request wrote.
const fmtStep = (files: readonly string[], artifacts: string[]): NewTask["plan"][number] =>
  ({ name: "fmt", cmd: ["sh", "-c", FORMAT_EACH_SCRIPT, "fmt", ...namesOf(files)], network: "none", timeoutSec: 600, bare: true, artifacts });
const lintStep = stepOf("lint", 3600, CLIPPY_COMMAND.replace(" -- ", " --keep-going -- "));
/** `profile`: nextest's, from the repository. */
const testStep = (run: TestRun, profile: string, how: string) => stepOf("tests", 3600, `cargo nextest run --offline --locked --no-fail-fast --no-tests=pass --success-output=never --color=never ${how} "$@"`,
  [`--profile=${profile}`, ...run.packages.map((one) => `--package=${one}`), ...run.targets, ...run.filters.map((one) => `--filterset=${one}`)]);

/** `formatted`: the files whose formatting is checked. `--retries` goes before every retry setting of a repository, so each failure is tried twice. */
export const planOf = (tests: Selection, profile: string, formatted: readonly string[]): NewTask["plan"] => [
  rustPlan({ test: false })[0]!,
  ...(formatted.length ? [fmtStep(formatted, [FORMAT_ARTIFACT, FORMAT_ERR_ARTIFACT])] : []),
  lintStep,
  ...(tests.files.length ? [testStep(tests, profile, "--retries=1 --failure-output=final --final-status-level=fail")] : []),
];

/** What of a car's failures there is on the commit below it. A test that fails once there may fail in any car, so it gets no second try. */
const basePlanOf = (files: readonly string[], lint: boolean, tests: TestRun | null, profile: string): NewTask["plan"] => [
  ...(lint || tests ? [rustPlan({ test: false })[0]!] : []),
  ...(files.length ? [fmtStep(files, [FORMATTED_ARTIFACT])] : []),
  ...(lint ? [lintStep] : []),
  ...(tests ? [testStep(tests, profile, "--retries=0 --failure-output=never --status-level=pass --final-status-level=fail")] : []),
];

/** The repository's profile for CI, which ends a test that hangs, unless the file has retries of its own. */
export const profileOf = (config: string): string => (/^\[profile\.ci\]\s*$/m.test(config) && !/^\s*retries\s*=/m.test(config) ? "ci" : "default");

/** The tasks of a step that are open, and those at this commit that ended of late. */
const tasksAt = (db: Db, { repo, step, headSha }: NewTask) => loadStepTasksIn(db, repo, step, headSha, new Date(Date.now() - REUSE_ENDED_MS).toISOString());
const isOpen = ({ state }: { state: TaskState }) => !TERMINAL.includes(state);
const hasFailed = ({ state }: { state: TaskState }) => state === "failed" || state === "lost";

/**
 * The build task of the check. A process that starts again, or a car whose root moved since a car below it landed, finds the task of the
 * same tip. Open tasks at commits that no car has any more, or that no car's check is about, which a process that stopped has left, are
 * cancelled, but none queued after `began`: that may be for a car which these rows do not have yet. `givenUp`: it is the last of the tries
 * that failed.
 */
async function taskOf(db: Db, rows: Rows, task: NewTask, on: string, began: number): Promise<{ id: number; givenUp: boolean }> {
  const [there, below] = await db.together(() => Promise.all([tasksAt(db, task), tasksAt(db, { ...task, step: CAR_BASE_STEP, headSha: on })]));
  const tips = new Set([task.headSha, ...rows.cars.map((car) => car.tip.sha)]);
  const bases = new Set([on, ...rows.jobs.flatMap((job) => (job.kind === "car check" && !job.result && tips.has(job.input.sha) ? [job.input.on] : []))]);
  const left = (some: typeof there, wanted: ReadonlySet<string>) => some.filter((one) => isOpen(one) && one.queuedAt <= began && !wanted.has(one.head)).map((one) => one.id);
  await cancel(db, [...left(there, tips), ...left(below, bases)]);
  const own = there.filter((one) => one.head === task.headSha), use = own.find((one) => isOpen(one) || one.state === "done"), failed = own.filter(hasFailed);
  if (use) return { id: use.id, givenUp: false };
  return failed.length >= TRIES ? { id: failed[0]!.id, givenUp: true } : { id: await createTask(db, task), givenUp: false };
}
const cancel = (db: Db, ids: number[]) => cancelTasks(db, { ids }, "batch", () => "Cancelled: the merge train does not wait for this check any more.");

/**
 * Waits for the task's end, which is a signal; the look between is for one that got lost, and for a check that nobody waits for any more.
 * True: the task was cancelled since the wait was too long.
 */
async function endOf(db: Db, repo: string, key: string, id: number): Promise<boolean> {
  const stop = Date.now() + WAIT_MS;
  let ended = false, wake = () => {};
  const off = onTaskEnded(db, (one) => { if (one === id) { ended = true; wake(); } });
  try {
    for (;;) {
      const [states, waited] = await db.together(() => Promise.all([loadTaskStates(db, [id]), waitedFor(db, repo, [key])]));
      const state = states.get(id)?.state;
      if (ended || !state || TERMINAL.includes(state)) return false;
      const isWaited = waited.has(key);
      if (Date.now() >= stop || !isWaited) { await cancel(db, [id]); return isWaited; }
      let timer: NodeJS.Timeout | undefined;
      await new Promise<void>((next) => { wake = next; timer = setTimeout(next, LOOK_EVERY_MS); });
      clearTimeout(timer);
      if (ended) return false;
    }
  } finally {
    off();
  }
}

/** Waits for a task and reads the texts that it returned, by name. Null: it took too long, and another try would only take as long again. */
async function logsOf(db: Db, repo: string, key: string, id: number, names: readonly string[]): Promise<Answer<Map<string, string> | null>> {
  const isLate = await endOf(db, repo, key, id);
  const [tasks, files] = await db.together(() => Promise.all([loadTasks(db, [id]), loadArtifactFiles(db, names.map((name) => ({ taskId: id, name })))]));
  const ended = tasks.get(id);
  if (!ended) return unknown("the build task of the check is gone");
  if (isLate && ended.state === "cancelled") return known(null);
  // Its steps end well whatever they find, so any other end is the pod's.
  if (ended.state !== "done") return unknown(`build task ${id} of the check ${ended.state}: ${ended.summary ?? "no reason given"}`);
  const logs = new Map<string, string>();
  for (const name of names) {
    const file = files.get(`${id}/${name}`), path = file ? absolute(file) : null;
    // The code under test runs where the artifact is written, so its size is not the step's word.
    if (path) logs.set(name, (await readFile(path, "utf8")).slice(-LOG_BYTES));
  }
  return known(logs);
}

type Logs = ReadonlyMap<string, string>;
type Found = CarChecked["failed"][number] | TestFailure;
/** The output of a step, and the exit status of its command. Null: the step did not end well. */
function outputOf(logs: Logs, step: "lint" | "tests"): { log: string; exit: string; isCut: boolean } | null {
  const log = logs.get(artifactOf(step)) ?? "", [, exit, cut] = EXIT.exec(log.slice(-100)) ?? [];
  return exit === undefined ? null : { log, exit, isCut: cut !== undefined };
}

/** What the logs say. A step that failed in a way that nobody can read is left out of `ran`: it did not pass, and it names nothing. */
function checkedOf(logs: Logs, tests: Selection, formatted: readonly string[], changed: ReadonlySet<string>): { ran: Step[]; failed: Found[] } {
  const ran: Step[] = [], failed: Found[] = [];
  const add = (step: Step, passed: boolean, found: Found[]) => { if (passed || found.length) ran.push(step); failed.push(...found); };
  // The formatter's step has no output when all is well, and names the files that it could not read apart.
  if (formatted.length) add("fmt", !logs.has(FORMAT_ARTIFACT) && !logs.has(FORMAT_ERR_ARTIFACT), fmtFailures(logs.get(FORMAT_ARTIFACT) ?? "", new Set(formatted)));
  for (const step of ["lint", "tests"] as const) {
    const said = outputOf(logs, step);
    if (said) add(step, said.exit === "0", said.exit === "0" ? [] : step === "lint" ? lintFailures(said.log) : testFailures(said.log, tests.files));
  }
  const isOwn = (one: { file: string | null }) => Number(one.file !== null && changed.has(one.file));
  return { ran, failed: failed.toSorted((a, b) => isOwn(b) - isOwn(a)).slice(0, FAILED_MAX) };
}

/** `key`: of the job. `id`: of the build task that checked the car. `task`: what the second one has in common with it. */
type Checked = { key: string; id: number; task: Pick<NewTask, "repo" | "baseSha" | "requires" | "priority">; on: string; sha: string };

/**
 * Which of the failures the car has brought: those that a second pod does not find on the commit below it. A failure may be the pod's own,
 * as a test that needs a real GPU, or a lint that is newer than the repository's. Where that pod has no answer for a step, nobody has
 * brought what failed in it. A test counts only when that pod says that it passed there: one that is not there may be new, and need what
 * the pods do not have. Those are `fresh`.
 */
async function broughtOf(reach: Reach, car: Checked, failed: readonly Found[], logs: Logs, log: (line: string) => void): Promise<Answer<{ brought: ReadonlySet<Found>; fresh: ReadonlySet<Found> }>> {
  const { db, git } = reach, { key, id, task, on, sha } = car, brought = new Set<Found>(), fresh = new Set<Found>();
  // A file that the car adds cannot have been unformatted before.
  const added = new Set(failed.some(({ step }) => step === "fmt") ? (await git.git.must(["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", on, sha])).split("\0") : []);
  const isAdded = ({ step, file }: Found) => step === "fmt" && file !== null && added.has(file);
  const named = failed.flatMap((one) => ("test" in one && one.test && one.file !== null ? [{ one, test: one.test }] : []));
  const tree = named.length ? treeOf({ mounts: [], manifests: await grep(reach, on, GREP.manifests, MANIFESTS), roots: await rootsAt(reach, on) }) : null;
  const isThere = ({ test }: (typeof named)[number]) => !!tree?.crateWith(test.pkg, test.binary);
  for (const one of failed.filter(isAdded)) brought.add(one);
  for (const each of named) if (!isThere(each)) fresh.add(each.one);
  const older = failed.filter((one) => one.step === "fmt" && !isAdded(one)), lint = failed.filter(({ step }) => step === "lint"), again = named.filter(isThere);
  if (!older.length && !lint.length && !again.length) return known({ brought, fresh });

  const run = tree && again.length ? runOfTests(again.map(({ test }) => test), tree) : null;
  const plan = basePlanOf(older.flatMap(({ file }) => file ?? []), lint.length > 0, run, run ? await profileAt(reach, on) : "");
  const base: NewTask = { ...task, step: CAR_BASE_STEP, headSha: on, plan, ...((lint.length || run) && { warm: { key: warmKeyOf(task.repo), role: "use" } }) };
  const unchecked = () => {
    log(`${on.slice(0, 8)} could not be checked, so nobody is blamed for what may have failed there too`);
    return known({ brought, fresh });
  };
  // Another car on the same commit has its own tries.
  if ((await tasksAt(db, base)).filter((one) => one.head === on && one.id > id && hasFailed(one)).length >= TRIES) return unchecked();
  const { id: baseId } = await createTaskOnce(db, base, async () => true);
  const answer = await logsOf(db, task.repo, key, baseId, [FORMATTED_ARTIFACT, artifactOf("lint"), artifactOf("tests")]);
  if (answer.is !== "known") return answer;
  const below = answer.value;
  if (!below) return unchecked();

  const fine = new Set((below.get(FORMATTED_ARTIFACT) ?? "").split("\n"));
  for (const one of older) if (one.file !== null && fine.has(one.file)) brought.add(one);
  const linted = outputOf(below, "lint"), tested = outputOf(below, "tests");
  const isNew = linted?.exit === "0" ? () => true : linted?.exit === "101" && !linted.isCut ? newErrors(logs.get(artifactOf("lint")) ?? "", linted.log) : null;
  if (isNew) for (const one of lint) if (isNew(one)) brought.add(one);
  // nextest ends with 100 when a test has failed. After any other end, or in a log without its beginning, a test may lack its line for that.
  const results = tested && !tested.isCut && (tested.exit === "0" || tested.exit === "100") ? resultsOf(tested.log) : null;
  if (results) for (const { one, test } of again) {
    const name = testKey(test);
    if (results.passed.has(name)) brought.add(one);
    else if (!results.seen.has(name)) fresh.add(one);
  }
  const rest = failed.filter((one) => !brought.has(one) && !fresh.has(one));
  if (rest.length) log(`${rest.length} failures are not shown to be the car's, as build task ${baseId} says of ${on.slice(0, 8)}: ${rest.slice(0, 5).map(({ file, name }) => file ?? name).join(", ")}`);
  return known({ brought, fresh });
}

/** What `git grep` prints for a pattern in files at `sha`. */
async function grepped({ git }: Reach, sha: string, pattern: string, paths: readonly string[], args: readonly string[]): Promise<string> {
  const said = await git.git.git(["grep", "-z", "-I", "--no-color", ...args, "-E", "-e", pattern, sha, "--", ...paths]);
  if (said.signal || said.code > 1 || said.code < 0) throw new Error(`git grep failed: ${said.stderr}`);
  return said.stdout;
}
/** The lines that fit, and the `after` lines that follow each. */
async function grep(reach: Reach, sha: string, pattern: string, paths: readonly string[], after = 0): Promise<Line[]> {
  return (await grepped(reach, sha, pattern, paths, ["-n", `-A${after}`])).split("\n").flatMap((line) => {
    const [name, at, ...text] = line.split("\0");
    return name?.startsWith(`${sha}:`) && at ? [{ file: name.slice(sha.length + 1), at: Number(at), text: text.join("\0") }] : [];
  });
}
const MANIFESTS = [":(glob)**/Cargo.toml"];
const rootsAt = async (reach: Reach, sha: string): Promise<string[]> => (await grepped(reach, sha, "^", ROOTS, ["-l"])).split("\0").map((name) => name.slice(sha.length + 1));
async function profileAt({ git }: Reach, sha: string): Promise<string> {
  const config = await git.git.file(sha, ".config/nextest.toml");
  return config.ok ? profileOf(config.content) : "default";
}

/** Checks the car whose tip is `input.sha`. Without Rust in the car there is nothing to run: `ran` is empty and `task` is 0. */
export async function checkCar(reach: Reach, rows: Rows, { key, input }: Extract<Job, { kind: "car check" }>): Promise<Answer<CarChecked>> {
  const { db, git } = reach, { sha, on } = input, { repo } = git, began = Date.now();
  const log = (line: string) => reach.log?.(`merge train ${repo}: check of ${sha.slice(0, 8)}: ${line}`);
  try {
    // The pod takes its environment from this commit, so it must be the default branch's own and not a PR's.
    const root = chainOf(rows, sha)?.on;
    if (!root) return unknown(`no car has the commit ${sha} any more`);
    if (!rows.seenHead) return unknown("the default branch was not seen yet");
    const trusted = await git.contains(rows.seenHead, root);
    if (trusted.is !== "known") return trusted;
    if (!trusted.value) return unknown(`${root} is not in the default branch as it was last seen`);
    const changed = await git.changed(on, sha);
    if (changed.is !== "known") return changed;
    const { toolchain } = await repoToolchain(db, repo);
    const manifests = isRustToolchain(toolchain) ? await grep(reach, sha, GREP.manifests, MANIFESTS) : [];
    if (!manifests.some((line) => line.file === "Cargo.toml") || !changed.value.some((path) => /\.(?:rs|toml)$|(?:^|\/)Cargo\.lock$/.test(path))) return known({ ran: [], failed: [], task: 0 });

    const rust = (await git.git.must(["diff", "--name-only", "--no-renames", "--diff-filter=d", "-z", on, sha])).split("\0").filter((path) => path.endsWith(".rs"));
    const marks = rust.length ? await grep(reach, sha, GREP.marks, rust.slice(0, LOOKED_MAX).map((path) => `:(literal)${path}`)) : [];
    const mounts = rust.length ? await grep(reach, sha, GREP.mounts, ["*.rs"], 3) : [];
    const roots = rust.length ? await rootsAt(reach, sha) : [];
    const tree = treeOf({ mounts, manifests, roots }), tests = testsOf(marks, tree);
    // A file at a place where no crate has modules is a fixture. Whether a crate really reaches one of the others, only the pod's `cargo fmt` knows.
    const formatted = rust.slice(0, LOOKED_MAX).filter((path) => repoPath(path) === path && tree.placesOf(path).length);
    const left = tests.left + Math.max(0, rust.length - LOOKED_MAX);
    if (left) log(`it changes too many files: the tests of ${tests.files.length} of them run, and ${left} files are left out`);
    if (tests.outside.length) log(`the tests of ${tests.outside.length} files do not run, since Cargo's workspace does not have them: ${tests.outside.slice(0, 5).join(", ")}`);

    const task = { repo, baseSha: root, requires: { os: "linux" as const, toolchains: [toolchain] }, priority: CAR_PRIORITY };
    const { id, givenUp } = await taskOf(db, rows, {
      ...task, step: CAR_CHECK_STEP, headSha: sha, warm: { key: warmKeyOf(repo), role: "use" },
      plan: planOf(tests, await profileAt(reach, sha), formatted),
    }, on, began);
    const nothing = (why: string): Answer<CarChecked> => {
      log(`${why}: nothing ran`);
      return known({ ran: [], failed: [], task: id });
    };
    if (givenUp) return nothing(`its build tasks end without a result, the last one is ${id}`);
    const answer = await logsOf(db, repo, key, id, ARTIFACTS);
    if (answer.is !== "known") return answer;
    const logs = answer.value;
    if (!logs) return nothing(`build task ${id} did not end in ${WAIT_MS / 3_600_000} hours`);
    const { ran, failed } = checkedOf(logs, tests, formatted, new Set(changed.value));
    log(`build task ${id} ran ${ran.join(", ") || "no step to its end"}, with ${failed.length} failures`);
    const whose = await broughtOf(reach, { key, id, task, on, sha }, failed, logs, log);
    if (whose.is !== "known") return whose;
    const { brought, fresh } = whose.value;
    const plain = (some: Found[]) => some.map(({ step, file, line, name, text }) => ({ step, file, line, name, text }));
    const isNew = (one: Found) => fresh.has(one);
    const others = [...plain(failed.filter(isNew)).map((one) => ({ ...one, isNew: true as const })), ...plain(failed.filter((one) => !brought.has(one) && !isNew(one)))];
    return known({ ran, failed: plain(failed.filter((one) => brought.has(one))), ...(others.length && { others }), task: id });
  } catch (error) {
    return unknown(error);
  }
}

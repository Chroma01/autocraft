// The check of a car in a build pod: its formatting, the repository's lint and the tests in the files it changes. It says what failed; it
// never says that a car may land. The code under test runs only in the pod, as the gate's lint does (src/task/build-check.ts).
import { readFile } from "node:fs/promises";
import { absolute } from "../build/artifacts.ts";
import { createTask, createTaskOnce, REUSE_ENDED_MS, warmKeyOf } from "../build/tasks.ts";
import { isRustToolchain, repoToolchain } from "../build/toolchain-choice.ts";
import { repoPath } from "../core/failure-locations.ts";
import { CAR_BASE_STEP, CAR_CHECK_STEP, cancelTasks, loadArtifactFiles, loadStepTasksIn, loadTasks, loadTaskStates, onTaskEnded, TERMINAL, type NewTask } from "../data/build/index.ts";
import { waitedFor } from "../data/train/index.ts";
import type { Db } from "../db/index.ts";
import { FORMAT_ARTIFACT, FORMAT_SCRIPT } from "../task/lint/format.ts";
import { FORMAT_ERR_ARTIFACT } from "../task/lint/index.ts";
import { CLIPPY_COMMAND } from "../worker/rust-targets.ts";
import { rustPlan } from "../worker/rust.ts";
import type { Reach } from "./ask.ts";
import { fmtFailures, lintFailures, testFailures } from "./car-logs.ts";
import { GREP, ROOTS, testsOf, treeOf, type Line, type Selection } from "./car-tests.ts";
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
/** The files that the formatter leaves as they are, a line each. */
const FORMATTED = "formatted.txt";
const EXIT = /\ncar-check exit (\d+)\n$/;

/** A command is stopped so long before its step's limit: a step that reaches its limit fails the task, and the results of the others are lost. */
const SPARE_SEC = 120;

/**
 * A step that ends well whatever its command came to, or the steps after it would not run. Its artifact is the command's output and then
 * its exit status, so an output that was cut short does not read as a result.
 */
const stepOf = (name: Step, timeoutSec: number, command: string, args: readonly string[] = []) => ({
  name, network: "none" as const, timeoutSec, artifacts: [artifactOf(name)],
  cmd: ["sh", "-c", [
    `timeout -k 10 ${timeoutSec - SPARE_SEC} ${command} > /tmp/car-check.txt 2>&1; s=$?`,
    // An artifact with a zero byte or broken UTF-8 is refused, and a test may print either.
    `{ tail -c ${LOG_BYTES} /tmp/car-check.txt | tr -d '\\000' | iconv -c -f UTF-8 -t UTF-8; printf '\\ncar-check exit %s\\n' "$s"; } > /out/${artifactOf(name)}`,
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
const fmtStep = (files: readonly string[], artifacts: string[], after = ""): NewTask["plan"][number] =>
  ({ name: "fmt", cmd: ["sh", "-c", FORMAT_SCRIPT + after, "fmt", ...namesOf(files)], network: "none", timeoutSec: 600, bare: true, artifacts });
/** Lists the files that are formatted. That a file is not in the formatter's difference proves nothing: an artifact that is too large is dropped. */
export const basePlanOf = (files: readonly string[]): NewTask["plan"] =>
  [fmtStep(files, [FORMATTED], `; for f in $files; do if cmp -s "a/$f" "b/$f" && ! grep -qxF "@@ $f" fmt-err.txt; then printf '%s\\n' "$f" >> /out/${FORMATTED}; fi; done`)];

/** `formatted`: the files whose formatting is checked. `profile`: nextest's, from the repository. `--retries` goes before every retry setting of a repository, so each failure is tried twice. */
export function planOf(tests: Selection, profile: string, formatted: readonly string[]): NewTask["plan"] {
  const args = [`--profile=${profile}`, ...tests.packages.map((one) => `--package=${one}`), ...tests.targets, ...tests.filters.map((one) => `--filterset=${one}`)];
  return [
    rustPlan({ test: false })[0]!,
    ...(formatted.length ? [fmtStep(formatted, [FORMAT_ARTIFACT, FORMAT_ERR_ARTIFACT])] : []),
    stepOf("lint", 3600, CLIPPY_COMMAND.replace(" -- ", " --keep-going -- ")),
    ...(tests.files.length ? [stepOf("tests", 3600, 'cargo nextest run --offline --locked --no-fail-fast --retries=1 --no-tests=pass --failure-output=final --success-output=never --final-status-level=fail --color=never "$@"', args)] : []),
  ];
}

/** The repository's profile for CI, which ends a test that hangs, unless the file has retries of its own. */
export const profileOf = (config: string): string => (/^\[profile\.ci\]\s*$/m.test(config) && !/^\s*retries\s*=/m.test(config) ? "ci" : "default");

/**
 * The build task of the check. A process that starts again, or a car whose root moved since a car below it landed, finds the task of the
 * same tip. Open checks of commits that no car has any more, which a process that stopped has left, are cancelled, but none queued after
 * `began`: that may be the check of a car which these rows do not have yet.
 */
async function taskOf(db: Db, rows: Rows, task: NewTask, began: number): Promise<number> {
  const there = await loadStepTasksIn(db, task.repo, CAR_CHECK_STEP, task.headSha, new Date(Date.now() - REUSE_ENDED_MS).toISOString());
  const tips = new Set([task.headSha, ...rows.cars.map((car) => car.tip.sha)]);
  await cancel(db, there.filter((one) => one.open && one.queuedAt <= began && !tips.has(one.head)).map((one) => one.id));
  return there.find((one) => one.head === task.headSha)?.id ?? await createTask(db, task);
}
const cancel = (db: Db, ids: number[]) => cancelTasks(db, { ids }, "batch", () => "Cancelled: the merge train does not wait for this check any more.");

/** Waits for the task's end, which is a signal; the look between is for one that got lost, and for a check that nobody waits for any more. */
async function endOf(db: Db, repo: string, key: string, id: number): Promise<void> {
  const stop = Date.now() + WAIT_MS;
  let ended = false, wake = () => {};
  const off = onTaskEnded(db, (one) => { if (one === id) { ended = true; wake(); } });
  try {
    for (;;) {
      const [states, waited] = await db.together(() => Promise.all([loadTaskStates(db, [id]), waitedFor(db, repo, [key])]));
      const state = states.get(id)?.state;
      if (ended || !state || TERMINAL.includes(state)) return;
      if (Date.now() >= stop || !waited.has(key)) { await cancel(db, [id]); return; }
      // It may have ended while the rows were read.
      if (ended) return;
      let timer: NodeJS.Timeout | undefined;
      await new Promise<void>((next) => { wake = next; timer = setTimeout(next, LOOK_EVERY_MS); });
      clearTimeout(timer);
      if (ended) return;
    }
  } finally {
    off();
  }
}

/** Waits for a task and reads the texts that it returned, by name. */
async function logsOf(db: Db, repo: string, key: string, id: number, names: readonly string[]): Promise<Answer<Map<string, string>>> {
  await endOf(db, repo, key, id);
  const [tasks, files] = await db.together(() => Promise.all([loadTasks(db, [id]), loadArtifactFiles(db, names.map((name) => ({ taskId: id, name })))]));
  const ended = tasks.get(id);
  if (!ended) return unknown("the build task of the check is gone");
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

/** What the logs say. A step that failed in a way that nobody can read is left out of `ran`: it did not pass, and it names nothing. */
function checkedOf(task: number, logs: ReadonlyMap<string, string>, tests: Selection, formatted: readonly string[], changed: ReadonlySet<string>): CarChecked {
  const ran: Step[] = [], failed: CarChecked["failed"] = [];
  const add = (step: Step, passed: boolean, found: CarChecked["failed"]) => { if (passed || found.length) ran.push(step); failed.push(...found); };
  // The formatter's step has no output when all is well, and names the files that it could not read apart.
  if (formatted.length) add("fmt", !logs.has(FORMAT_ARTIFACT) && !logs.has(FORMAT_ERR_ARTIFACT), fmtFailures(logs.get(FORMAT_ARTIFACT) ?? "", new Set(formatted)));
  for (const step of ["lint", "tests"] as const) {
    const log = logs.get(artifactOf(step)) ?? "", exit = EXIT.exec(log.slice(-100))?.[1];
    if (exit !== undefined) add(step, exit === "0", exit === "0" ? [] : step === "lint" ? lintFailures(log) : testFailures(log, tests.files));
  }
  const isOwn = (one: { file: string | null }) => Number(one.file !== null && changed.has(one.file));
  return { ran, failed: failed.toSorted((a, b) => isOwn(b) - isOwn(a)).slice(0, FAILED_MAX), task };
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
    const manifests = isRustToolchain(toolchain) ? await grep(reach, sha, GREP.manifests, [":(glob)**/Cargo.toml"]) : [];
    if (!manifests.some((line) => line.file === "Cargo.toml") || !changed.value.some((path) => /\.(?:rs|toml)$|(?:^|\/)Cargo\.lock$/.test(path))) return known({ ran: [], failed: [], task: 0 });

    const rust = (await git.git.must(["diff", "--name-only", "--no-renames", "--diff-filter=d", "-z", on, sha])).split("\0").filter((path) => path.endsWith(".rs"));
    const marks = rust.length ? await grep(reach, sha, GREP.marks, rust.slice(0, LOOKED_MAX).map((path) => `:(literal)${path}`)) : [];
    const mounts = rust.length ? await grep(reach, sha, GREP.mounts, ["*.rs"], 3) : [];
    const roots = rust.length ? (await grepped(reach, sha, "^", ROOTS, ["-l"])).split("\0").map((name) => name.slice(sha.length + 1)) : [];
    const tree = treeOf({ mounts, manifests, roots }), tests = testsOf(marks, tree);
    // A file that no crate has as a module may be a fixture, and `cargo fmt` does not look at it.
    const formatted = rust.slice(0, LOOKED_MAX).filter((path) => repoPath(path) === path && tree.placesOf(path).length);
    const left = tests.left + Math.max(0, rust.length - LOOKED_MAX);
    if (left) log(`it changes too many files: the tests of ${tests.files.length} of them run, and ${left} files are left out`);
    if (tests.outside.length) log(`the tests of ${tests.outside.length} files do not run, since Cargo's workspace does not have them: ${tests.outside.slice(0, 5).join(", ")}`);
    const config = await git.git.file(sha, ".config/nextest.toml");

    const task = { repo, baseSha: root, requires: { os: "linux" as const, toolchains: [toolchain] } };
    const id = await taskOf(db, rows, {
      ...task, step: CAR_CHECK_STEP, headSha: sha, warm: { key: warmKeyOf(repo), role: "use" },
      plan: planOf(tests, config.ok ? profileOf(config.content) : "default", formatted),
    }, began);
    const logs = await logsOf(db, repo, key, id, ARTIFACTS);
    if (logs.is !== "known") return logs;
    const checked = checkedOf(id, logs.value, tests, formatted, new Set(changed.value));
    log(`build task ${id} ran ${checked.ran.join(", ") || "no step to its end"}, with ${checked.failed.length} failures`);

    // Whoever changes a file that was not formatted before did not break it. Few cars have such a file, so only those cost a second task.
    const added = new Set(checked.failed.some(({ step }) => step === "fmt") ? (await git.git.must(["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", on, sha])).split("\0") : []);
    const older = checked.failed.flatMap(({ step, file }) => (step === "fmt" && file !== null && !added.has(file) ? [file] : []));
    if (!older.length) return known(checked);
    const base = await createTaskOnce(db, { ...task, step: CAR_BASE_STEP, headSha: on, plan: basePlanOf(older) }, async () => true);
    const before = await logsOf(db, repo, key, base.id, [FORMATTED]);
    if (before.is !== "known") return before;
    const fine = new Set((before.value.get(FORMATTED) ?? "").split("\n")), unproven = new Set(older.filter((file) => !fine.has(file)));
    if (unproven.size) log(`not formatted in ${on.slice(0, 8)} already, as build task ${base.id} says: ${[...unproven].slice(0, 5).join(", ")}`);
    return known({ ...checked, failed: checked.failed.filter(({ step, file }) => step !== "fmt" || file === null || !unproven.has(file)) });
  } catch (error) {
    return unknown(error);
  }
}

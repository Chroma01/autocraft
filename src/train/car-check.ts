// The check of a car in a build pod: its formatting, the repository's lint and the tests in the files it changes. It says what failed; it
// never says that a car may land. The code under test runs only in the pod, as the gate's lint does (src/task/build-check.ts).
import { readFile } from "node:fs/promises";
import { absolute } from "../build/artifacts.ts";
import { createTaskOnce, warmKeyOf } from "../build/tasks.ts";
import { isRustToolchain, repoToolchain } from "../build/toolchain-choice.ts";
import { CAR_CHECK_STEP, cancelTasks, loadArtifactFiles, loadTasks, type NewTask, type TaskRecord } from "../data/build/index.ts";
import { waitedFor } from "../data/train/index.ts";
import type { Db } from "../db/index.ts";
import { awaitBuildTask } from "../task/build-check.ts";
import { CLIPPY_COMMAND } from "../worker/rust-targets.ts";
import { rustPlan } from "../worker/rust.ts";
import type { Reach } from "./ask.ts";
import { fmtFailures, lintFailures, testFailures } from "./car-logs.ts";
import { GREP, ROOTS, testsOf, type Line, type Selection } from "./car-tests.ts";
import { known, unknown } from "./git.ts";
import type { Rows } from "./io.ts";
import { chainOf } from "./judge.ts";
import type { Answer, CarChecked, Job } from "./types.ts";

type Step = CarChecked["ran"][number];
const STEPS: readonly Step[] = ["fmt", "lint", "tests"];
const LOOK_EVERY_MS = 60_000;
/** A car that waits longer than this for its check has long had GitHub's answer. */
const WAIT_MS = 3 * 60 * 60_000;
const FAILED_MAX = 50;
/** Changed Rust files that are looked at for tests: their names are arguments of one git command. */
const LOOKED_MAX = 2000;
const LOG_BYTES = 8_000_000;
const artifactOf = (step: Step): string => `${step}.txt`;
const EXIT = /\ncar-check exit (\d+)\n$/;

/**
 * A step that ends well whatever its command came to, or the steps after it would not run. Its artifact is the command's output and then
 * its exit status, so an output that was cut short does not read as a result.
 */
const stepOf = (name: Step, timeoutSec: number, command: string, args: readonly string[] = []) => ({
  name, network: "none" as const, timeoutSec, artifacts: [artifactOf(name)],
  cmd: ["sh", "-c", [
    `${command} > /tmp/car-check.txt 2>&1; s=$?`,
    // An artifact with a zero byte or broken UTF-8 is refused, and a test may print either.
    `{ tail -c ${LOG_BYTES} /tmp/car-check.txt | tr -d '\\000' | iconv -c -f UTF-8 -t UTF-8; printf '\\ncar-check exit %s\\n' "$s"; } > /out/${artifactOf(name)}`,
    "tail -n 60 /tmp/car-check.txt", 'echo "exit $s"', "exit 0",
  ].join("\n"), name, ...args],
});

/** `profile`: nextest's, from the repository. `--retries` goes before every retry setting of a repository, so each failure is tried twice. */
export function planOf(tests: Selection, profile: string): NewTask["plan"] {
  const args = [`--profile=${profile}`, ...tests.packages.map((one) => `--package=${one}`), ...tests.targets, ...tests.filters.map((one) => `--filterset=${one}`)];
  return [
    rustPlan({ test: false })[0]!,
    stepOf("fmt", 600, "cargo fmt --all -- --check"),
    stepOf("lint", 3600, CLIPPY_COMMAND.replace(" -- ", " --keep-going -- ")),
    ...(tests.files.length ? [stepOf("tests", 3600, 'cargo nextest run --offline --locked --no-fail-fast --retries=1 --no-tests=pass --failure-output=final --success-output=never --final-status-level=fail --color=never "$@"', args)] : []),
  ];
}

/** The repository's profile for CI, which ends a test that hangs, unless the file has retries of its own. */
export const profileOf = (config: string): string => (/^\[profile\.ci\]\s*$/m.test(config) && !/^\s*retries\s*=/m.test(config) ? "ci" : "default");

/** The pod's work as the train sees it: the task ended, with the text of each artifact it returned. */
export type Pod = (task: NewTask, wanted: () => Promise<boolean>) => Promise<{ task: Pick<TaskRecord, "id" | "state" | "summary">; logs: Map<string, string> } | null>;

const podOf = (db: Db): Pod => async (task, wanted) => {
  // A process that starts again finds the task it queued before, also when that has ended.
  const { id } = await createTaskOnce(db, task, async () => true);
  const stop = Date.now() + WAIT_MS;
  const look = async () => {
    if (Date.now() < stop && await wanted()) return;
    await cancelTasks(db, { ids: [id] }, "batch", () => "Cancelled: the merge train does not wait for this check any more.");
  };
  const timer = setInterval(() => void look().catch(() => {}), LOOK_EVERY_MS);
  try {
    await awaitBuildTask(db, id);
  } finally {
    clearInterval(timer);
  }
  const [tasks, files] = await db.together(() => Promise.all([loadTasks(db, [id]), loadArtifactFiles(db, STEPS.map((step) => ({ taskId: id, name: artifactOf(step) })))]));
  const ended = tasks.get(id);
  if (!ended) return null;
  const logs = new Map<string, string>();
  for (const step of STEPS) {
    const file = files.get(`${id}/${artifactOf(step)}`), path = file ? absolute(file) : null;
    if (path) logs.set(artifactOf(step), await readFile(path, "utf8"));
  }
  return { task: ended, logs };
};

/** What the logs prove. A step that failed in a way that nobody can read is left out of `ran`: it did not pass, and it names nothing. */
function checkedOf(task: number, logs: ReadonlyMap<string, string>, tests: Selection, changed: ReadonlySet<string>): CarChecked {
  const ran: Step[] = [], failed: CarChecked["failed"] = [];
  for (const step of STEPS) {
    const log = logs.get(artifactOf(step)) ?? "", exit = EXIT.exec(log)?.[1];
    if (exit === undefined) continue;
    const found = exit === "0" ? [] : step === "fmt" ? fmtFailures(log) : step === "lint" ? lintFailures(log) : testFailures(log, tests.files);
    if (exit === "0" || found.length) ran.push(step);
    failed.push(...found);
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
export async function checkCar(reach: Reach, rows: Rows, { key, input }: Extract<Job, { kind: "car check" }>, pod: Pod = podOf(reach.db)): Promise<Answer<CarChecked>> {
  const { db, git } = reach, { sha, on } = input, { repo } = git;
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

    const rust = changed.value.filter((path) => path.endsWith(".rs"));
    const marks = rust.length ? await grep(reach, sha, GREP.marks, rust.slice(0, LOOKED_MAX).map((path) => `:(literal)${path}`)) : [];
    const mounts = marks.length ? await grep(reach, sha, GREP.mounts, ["*.rs"], 3) : [];
    const roots = marks.length ? (await grepped(reach, sha, "^", ROOTS, ["-l"])).split("\0").map((name) => name.slice(sha.length + 1)) : [];
    const tests = testsOf({ marks, mounts, manifests, roots });
    if (tests.left || rust.length > LOOKED_MAX) log(`it changes too many files: the tests of ${tests.files.length} of them run, and ${tests.left + Math.max(0, rust.length - LOOKED_MAX)} files are left out`);
    const config = await git.git.file(sha, ".config/nextest.toml");

    const ended = await pod({
      step: CAR_CHECK_STEP, repo, headSha: sha, baseSha: root, requires: { os: "linux", toolchains: [toolchain] }, warm: { key: warmKeyOf(repo), role: "use" },
      plan: planOf(tests, config.ok ? profileOf(config.content) : "default"),
    }, async () => (await waitedFor(db, repo, [key])).has(key));
    if (!ended) return unknown("the build task of the check is gone");
    // Its steps end well whatever they find, so any other end is the pod's.
    if (ended.task.state !== "done") return unknown(`build task ${ended.task.id} of the check ${ended.task.state}: ${ended.task.summary ?? "no reason given"}`);
    const checked = checkedOf(ended.task.id, ended.logs, tests, new Set(changed.value));
    log(`build task ${checked.task} ran ${checked.ran.join(", ") || "no step to its end"}, with ${checked.failed.length} failures`);
    return known(checked);
  } catch (error) {
    return unknown(error);
  }
}

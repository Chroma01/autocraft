// What a failed job's log says: how far the job came, and the tests that failed. A job that proves nothing must not look like one that
// ran its tests, since only those make a baseline.
import { CI_CHECK_NAME } from "../autoci/report.ts";
import { compareRead, headFailures } from "../mainci/no-new.ts";
import { parseJobLog, type FailedCheck, type FailedStep, type JobStep } from "../task/ci-logs.ts";
import type { ExecResult } from "../github/exec.ts";
import { api, repoPath, saidNo, type Reach } from "./ask.ts";
import { known, unknown } from "./git.ts";
import type { Answer, Failure } from "./types.ts";

/** A check run as GitHub's REST API gives it. */
export type CheckRun = {
  id: number; name: string; status: string; conclusion: string | null; started_at: string | null; completed_at: string | null; details_url?: string | null;
  app?: { slug?: string } | null; check_suite?: { id?: number } | null; output?: { title?: string | null; summary?: string | null; text?: string | null } | null;
};
type FailedLog = { steps: FailedStep[]; cut?: boolean; /** Test steps after the failed one never ran, or may not have. */ unrun?: boolean };

const SETUP_STEP = /^\s*(set ?up\b|checkout\b|check out\b|install\b|download\b|restore\b|cache\b|configure\b|initiali[sz]e\b|log ?in\b|run actions\/|post\b|complete job)/i;

const TEST_STEP = /test|check|lint|clippy|build|doc/i;
/** Steps that only keep house, whatever they are about: "Trim the cache entry to this build". */
const HOUSE_STEP = /^(trim|save|upload|restore|clear|delete|prune|record the|post (run|set ?up))\b/i;

/** The log of a job. The id of a check run of GitHub Actions is the id of its job. */
const readLog = (reach: Reach, job: number): Promise<ExecResult> => reach.exec("gh", ["api", repoPath(reach, `actions/jobs/${job}/logs`), "--allow-escape-sequences"]);

/** The first commit that a job checks out: the pull request merged with its base, whose subject names both. */
const CHECKED_OUT = /^\S+ HEAD is now at [0-9a-f]+ (?:Merge ([0-9a-f]{40,64}) into ([0-9a-f]{40,64})\s*$)?/m;
/** Which commit this job of a pull request tested, merged with which one of the branch it is for. Null: its log does not say. */
export async function testedOnto(reach: Reach, job: number): Promise<{ head: string; onto: string } | null> {
  const log = await readLog(reach, job);
  const [, head, onto] = (log.code === 0 && !log.signal && CHECKED_OUT.exec(log.stdout)) || [];
  return head && onto ? { head, onto } : null;
}

/** The failed steps of a check run, with their logs. */
export async function failedSteps(reach: Reach, sha: string, run: CheckRun, cap = Infinity): Promise<Answer<FailedLog>> {
  try {
    if (run.app?.slug !== "github-actions") {
      const own = run.name === CI_CHECK_NAME ? await compareRead(reach.db, reach.git.repo, sha).ownLog?.({ name: run.name, checkId: run.id }) : null;
      // It ends at the step that failed, and nothing here says whether more tests were to come after that.
      if (own) return own.bad ? unknown(own.bad) : known({ steps: own.steps, cut: own.cut, unrun: true });
      return known({ steps: [{ job: run.name, step: run.name, tail: [run.output?.title, run.output?.summary, run.output?.text].filter(Boolean).join("\n") }] });
    }
    const job = await api<{ steps?: JobStep[] }>(reach, repoPath(reach, `actions/jobs/${run.id}`));
    if (job.is !== "known") return job;
    const steps = job.value.steps ?? [];
    const log = await readLog(reach, run.id);
    // A machine that was lost leaves no failed step, and often no log.
    if (!steps.some((step) => step.conclusion === "failure")) return known({ steps: [] });
    if (log.code !== 0 || log.signal) return unknown(`the log could not be read: ${String(Object.values(saidNo(log)).at(-1))}`);
    if (!log.stdout.trim()) return unknown("the log is empty");
    const failed = parseJobLog(run.name, log.stdout, steps, cap);
    const after = steps.slice(steps.findIndex((step) => step.conclusion === "failure") + 1);
    return known({ steps: failed, unrun: after.some((step) => step.conclusion === "skipped" && TEST_STEP.test(step.name ?? "") && !HOUSE_STEP.test(step.name ?? "")), cut: failed.reduce((sum, step) => sum + step.tail.length, 0) >= cap });
  } catch (error) {
    return unknown(error);
  }
}

export async function readFailure(reach: Reach, sha: string, run: CheckRun): Promise<Answer<Failure>> {
  const log = await failedSteps(reach, sha, run);
  return log.is === "known" ? known(failureOf(run.name, log.value)) : log;
}

export function failureOf(name: string, log: FailedLog): Failure {
  if (!log.steps.length) return { stage: "setup", tests: [], complete: false };
  const check: FailedCheck = { name, conclusion: "failure", runId: null, steps: log.steps, ...(log.cut && { cut: true }) };
  const read = headFailures({ head: "", checks: [check] })[name]!;
  // Tests failed and not all of them can be named: named ones alone would compare as a smaller failure than it is.
  if (read.bad || read.steps.some((step) => step.crash)) return { stage: "tests", tests: [], complete: false };
  if (read.tests.length) return { stage: "tests", tests: read.tests.toSorted(), complete: !log.cut && !log.unrun && log.steps.every((step) => ranAll(step.tail)) };
  const outside = read.signals?.infra && !read.signals.build;
  if (outside || log.steps.every((step) => SETUP_STEP.test(step.step))) return { stage: "setup", tests: [], complete: false };
  const errors = buildErrors(log.steps.map((step) => step.tail).join("\n"));
  // The tests all ran and passed, and so did every other step: these errors are all that is wrong, as the names of failed tests would be.
  const only = !log.cut && !log.unrun && log.steps.length === 1 && errors.length ? onlyFailedStep(log.steps[0]!.tail) : null;
  if (only) return { stage: "tests", tests: errors.map((error) => `${only}: ${error}`), complete: true };
  return { stage: "build", tests: errors, complete: false, ...(!errors.length && { repeats: !log.cut && !log.unrun && log.steps.length === 1 ? repeatsOthers(log.steps[0]!.tail) : [] }) };
}

const RESULTS = /^([\w-]+=(success|failure|cancelled|skipped)(\s+|$))+$/;
/** A shard that has no tests for this change. */
const NOT_NEEDED = / did not run: the change selects none of its tests$/;
/**
 * The jobs that did not end well, when all that a step prints is how other jobs ended: "lint=success test=failure" or "test 3/4 (linux) did
 * not pass". Empty when it prints anything else, or names none.
 */
export function repeatsOthers(text: string): string[] {
  const lines = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").split(/\r?\n/).map((line) => line.replace(/^\d{4}-\d\d-\d\dT\S+Z /, "").trim()).filter(Boolean);
  // The one group is the command itself: a group of its own could hide an error.
  const end = lines.indexOf("##[endgroup]");
  if (end < 0 || !lines[0]!.startsWith("##[group]Run ") || lines.filter((line) => line.startsWith("##[group]")).length > 1) return [];
  const printed = lines.slice(end + 1).map((line) => line.replace(/^##\[error\]/, "")).filter((line) => !/^Process completed with exit code 1\.?$/.test(line) && !NOT_NEEDED.test(line));
  const named = printed.map((line) => (RESULTS.test(line) ? [...line.matchAll(/([\w-]+)=(?:failure|cancelled)\b/g)].map((found) => found[1]!) : /^(.+) did not pass$/.exec(line)?.slice(1) ?? null));
  return named.includes(null) ? [] : named.flatMap((one) => one ?? []);
}

/**
 * Whether a test log proves that all its tests ran: each nextest run ended with a summary that counts every test it began with (one that
 * stopped says "120/5502 tests run"), and cargo test ended as only `--no-fail-fast` does.
 */
export function ranAll(text: string): boolean {
  const lines = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  const begun = [...lines.matchAll(/^.*?\bStarting (\d+) tests? across/gm)].map((found) => found[1]);
  const ended = [...lines.matchAll(/^.*?\bSummary \[[^\]]*\] +(\d+)(\/\d+)? tests? run:/gm)].map((found) => (found[2] ? "stopped" : found[1]));
  if (/tests? (was|were) not run|error: test failed, to rerun pass/.test(lines)) return false;
  if (begun.length !== ended.length || begun.some((count, at) => count !== ended[at])) return false;
  return begun.some((count) => count !== "0") || /error: \d+ targets? failed:/.test(lines);
}

/** What cargo deny ends with once it has checked everything. A compiler, unlike it, stops at the first crate with an error. */
const DENIED = /^(?:\S+Z )?(?=.*\bFAILED\b)advisories \w+, bans \w+, licenses \w+, sources \w+[ \t\r]*$/m;
/**
 * The step of a CI script that failed, when the log proves that nothing else can be wrong: all tests ran, the script ran every step and
 * only this one failed ("CI: 10 of 11 steps passed, FAILED: deny"), and the step checked everything it checks.
 */
export function onlyFailedStep(text: string): string | null {
  const lines = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  const [, passed, all, step] = [...lines.matchAll(/^(?:\S+Z )?CI: (\d+) of (\d+) steps passed, FAILED: ([\w-]+)[ \t\r]*$/gm)].at(-1) ?? [];
  return step && Number(passed) === Number(all) - 1 && DENIED.test(lines) && !/could not compile/.test(lines) && ranAll(text) ? step : null;
}

/** Errors that only say that there were errors. */
const SUMMARY = /^(could not compile|aborting due to|process completed|build failed|\d+ errors?\b|command (failed|`)|ci failed at|recipe .* failed|process didn't exit successfully)/i;
/** The directory of the checkout differs between machines. */
const CHECKOUT = /(?:[A-Za-z]:)?[\\/](?:\S*[\\/])?(?:_?work|a)[\\/][^\\/\s]+[\\/][^\\/\s]+[\\/]/g;

/** The errors a failed build names, as file and message, worded the same in every run: no line numbers, times or paths of the machine. */
export function buildErrors(text: string): string[] {
  const lines = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").split(/\r?\n/).map((line) => line.replace(CHECKOUT, "").trim());
  const same = (words: string) => words.replace(/\b\d+(\.\d+)?\s?(ms|s|secs?|seconds?|minutes?)\b/g, "").replace(/(\.\w+):\d+(:\d+)?/g, "$1").replace(/\s+/g, " ").trim().slice(0, 200);
  const found = lines.flatMap((line, at) => {
    const [, code = "", message = ""] = /^error(\[\w+\])?: (.+)$/.exec(line) ?? [];
    if (message && !SUMMARY.test(message)) {
      const next = lines.slice(at + 1, at + 8);
      const end = next.findIndex((one) => /^(error|warning)(\[\w+\])?: /.test(one));
      const file = (end < 0 ? next : next.slice(0, end)).map((one) => /^--> (.+?):\d+:\d+$/.exec(one)?.[1]).find(Boolean);
      return [same(`${file ? `${file.replaceAll("\\", "/")}: ` : ""}error${code}: ${message}`)];
    }
    // rustfmt, then the TypeScript compiler.
    const [, unformatted] = /^Diff in (.+?):\d+:?$/.exec(line) ?? [];
    if (unformatted) return [same(`${unformatted}: not formatted`)];
    const [, script, words] = /^(\S+?)[(:]\d+[,:]\d+\)?(?: -|:) (error .+)$/.exec(line) ?? [];
    return script && words ? [same(`${script}: ${words}`)] : [];
  });
  return [...new Set(found)].toSorted();
}

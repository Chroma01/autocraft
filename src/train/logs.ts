// What a failed job's log says: how far the job came, and the tests that failed. A job that proves nothing must not look like one that
// ran its tests, since only those make a baseline.
import { CI_CHECK_NAME } from "../autoci/report.ts";
import { compareRead, headFailures, COMPARE_CAP } from "../mainci/no-new.ts";
import { parseJobLog, type FailedCheck, type FailedStep, type JobStep } from "../task/ci-logs.ts";
import { api, repoPath, saidNo, type Reach } from "./ask.ts";
import { known, unknown } from "./git.ts";
import type { Answer, Failure } from "./types.ts";

/** A check run as GitHub's REST API gives it. */
export type CheckRun = {
  id: number; name: string; status: string; conclusion: string | null; started_at: string | null; completed_at: string | null; details_url?: string | null;
  app?: { slug?: string } | null; check_suite?: { id?: number } | null; output?: { title?: string | null; summary?: string | null; text?: string | null } | null;
};
type FailedLog = { steps: FailedStep[]; cut?: boolean; bad?: string };

const SETUP_STEP = /^\s*(set ?up\b|checkout\b|check out\b|install\b|download\b|restore\b|cache\b|configure\b|initiali[sz]e\b|log ?in\b|run actions\/|post\b|complete job)/i;

/** The failed steps of a check run, with their logs. */
export async function failedSteps(reach: Reach, sha: string, run: CheckRun, cap = COMPARE_CAP): Promise<Answer<FailedLog>> {
  try {
    if (run.app?.slug !== "github-actions") {
      const own = run.name === CI_CHECK_NAME ? await compareRead(reach.db, reach.git.repo, sha).ownLog?.({ name: run.name, checkId: run.id }) : null;
      if (own) return own.bad ? unknown(own.bad) : known({ steps: own.steps, cut: own.cut });
      return known({ steps: [{ job: run.name, step: run.name, tail: [run.output?.title, run.output?.summary, run.output?.text].filter(Boolean).join("\n") }] });
    }
    // The id of a check run of GitHub Actions is the id of its job.
    const job = await api<{ steps?: JobStep[] }>(reach, repoPath(reach, `actions/jobs/${run.id}`));
    if (job.is !== "known") return job;
    const steps = job.value.steps ?? [];
    const log = await reach.exec("gh", ["api", repoPath(reach, `actions/jobs/${run.id}/logs`)]);
    // A machine that was lost leaves no failed step, and often no log.
    if (!steps.some((step) => step.conclusion === "failure")) return known({ steps: [] });
    if (log.code !== 0 || log.signal) return unknown(`the log could not be read: ${String(Object.values(saidNo(log)).at(-1))}`);
    if (!log.stdout.trim()) return unknown("the log is empty");
    const failed = parseJobLog(run.name, log.stdout, steps, cap);
    return known({ steps: failed, cut: failed.reduce((sum, step) => sum + step.tail.length, 0) >= cap });
  } catch (error) {
    return unknown(error);
  }
}

export async function readFailure(reach: Reach, sha: string, run: CheckRun): Promise<Answer<Failure>> {
  const log = await failedSteps(reach, sha, run);
  return log.is === "known" ? known(failureOf(run.name, log.value)) : log;
}

export function failureOf(name: string, log: FailedLog): Failure {
  if (!log.steps.length) return { stage: "setup", tests: [] };
  const check: FailedCheck = { name, conclusion: "failure", runId: null, steps: log.steps, ...(log.cut && { cut: true }) };
  const read = headFailures({ head: "", checks: [check] })[name]!;
  // Tests failed and not all of them can be named: named ones alone would compare as a smaller failure than it is.
  if (read.bad || read.steps.some((step) => step.crash)) return { stage: "tests", tests: [] };
  if (read.tests.length) return { stage: "tests", tests: read.tests.toSorted() };
  const outside = read.signals?.infra && !read.signals.build;
  return { stage: outside || log.steps.every((step) => SETUP_STEP.test(step.step)) ? "setup" : "build", tests: [] };
}

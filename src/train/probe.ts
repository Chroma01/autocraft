// A probe's run: the workflows of the expected checks, started on the probe's own branch. A pull request would be no test, since its run
// chooses jobs and tests by the files it changes, and a probe changes none.
import type { GuardedRepo } from "../github/guard.ts";
import { beginInGroup, ghStartTrainRun, plannedWrite, type Writer } from "../github/write.ts";
import { saidNo, type Reach } from "./ask.ts";
import { fileOf, runsOf } from "./checks-read.ts";
import { known, refused, unknown } from "./git.ts";
import { carBranch, type Rows } from "./io.ts";
import { FOR_GOOD } from "./retry.ts";
import type { Answer, Pull, Tip } from "./types.ts";

/** A start that GitHub took and that never showed is made again after this long. */
const LOST_MS = 30 * 60_000;
/** What GitHub answers when a workflow has no such trigger, or needs an input we do not know. */
const NO_TRIGGER = /workflow_dispatch|required input/i;

export const isProbe = (rows: Rows, sha: string): boolean => rows.cars.some((car) => car.kind === "probe" && car.tip.sha === sha);

/** The workflow files that run the expected checks, as the runs of the train's commits show them. */
function workflowsOf(rows: Rows): string[] {
  const names = new Set(rows.train.expected.map((check) => check.name).concat(rows.expected.checks.map((check) => check.name)));
  const checks = rows.tips.flatMap((tip) => (tip.checks.is === "known" ? tip.checks.value : []));
  return [...new Set(checks.flatMap((check) => (names.has(check.name) && check.workflow ? [check.workflow] : [])))].toSorted();
}

/** Starts each workflow that has no run on the probe yet. Null: all have one. */
export async function startProbe(reach: Reach, rows: Rows, w: Writer, grant: GuardedRepo, sha: string, wait: string): Promise<Answer<null> | null> {
  const files = workflowsOf(rows);
  if (!files.length) return unknown("no run has shown yet which workflows the expected checks belong to");
  const runs = await runsOf(reach, sha);
  if (runs.is !== "known") return runs;
  const lacking = files.filter((file) => !runs.value.some((run) => run.event === "workflow_dispatch" && fileOf(run) === file));
  if (!lacking.length) return null;
  const waited = rows.waits.find((one) => one.what === wait);
  if (waited?.last?.is === "refused" && waited.last.text.startsWith(FOR_GOOD)) return refused(waited.last.text);
  const now = (w.now ?? Date.now)();
  const nth = Math.floor((now - (waited?.firstAt ?? now)) / LOST_MS);
  const starts = lacking.map((workflow) => ({ repo: rows.repo, branch: carBranch(sha), sha, workflow, nth }));
  await beginInGroup(w, await Promise.all(starts.map((one) => plannedWrite.startTrainRun(w, grant, one))));
  let worst: Answer<null> = known(null);
  for (const start of starts) {
    // It throws while an earlier start may still show. The other workflows do not wait for that.
    const no = await ghStartTrainRun(w, grant, reach.exec, start).then((sent) => (sent.code === 0 && !sent.signal ? null : saidNo(sent)), unknown);
    if (!no) continue;
    const why = no.is === "refused" ? no.reason : no.is === "unknown" ? no.why : "";
    // One that may still start is worth another try, whatever GitHub said of the others.
    if (worst.is !== "unknown") worst = no.is === "refused" && NO_TRIGGER.test(why) ? refused(`${FOR_GOOD}${start.workflow} cannot be started by hand, so nothing tests the code under the cars: ${why}`) : unknown(why);
  }
  return worst;
}

/** What stands in the place of a probe's pull request: its first run, open until the probe is no car any more. Null: the commit is no probe. */
export async function runOfProbe(reach: Reach, rows: Rows, tip: Tip): Promise<Tip["pull"] | null> {
  const [live, before] = [isProbe(rows, tip.sha), tip.pull.is === "known" ? tip.pull.value : null];
  const state: Pull["state"] = live ? "open" : "closed";
  if (before) return before.number === 0 ? known({ ...before, state }) : null;
  if (!live) return null;
  const runs = await runsOf(reach, tip.sha);
  if (runs.is !== "known") return runs;
  const times = runs.value.filter((run) => run.event === "workflow_dispatch").map((run) => Date.parse(run.created_at)).filter(Number.isFinite);
  return known(times.length ? { number: 0, state, openedAt: Math.min(...times), lacked: known("nothing") } : null);
}

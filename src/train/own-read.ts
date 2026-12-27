// Reads what decides whether a PR can land on its own CI (own.ts): its checks, the commit of the default branch that these tested it with, and
// the files that changed on both sides. Nothing here waits or tries again: what cannot be read now is unknown.
import { recalledRequired } from "../merge/required-checks.ts";
import { graph, type Reach } from "./ask.ts";
import { checksOf, readAttempts, statusPart, type Ran, type Statuses } from "./checks-read.ts";
import { withRequired } from "./expected.ts";
import { known, unknown } from "./git.ts";
import type { Rows } from "./io.ts";
import { testedOnto } from "./logs.ts";
import { notPassed } from "./own.ts";
import type { Answer, Commit, Own } from "./types.ts";

type Node = { headRefOid: string; baseRefName: string; turns: { nodes: unknown[] } };
const pullPart = (pr: number): [alias: string, part: string] => [`o${pr}`, `pullRequest(number: ${pr}) { headRefOid baseRefName turns: timelineItems(itemTypes: [BASE_REF_CHANGED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT], first: 1) { nodes { __typename } } }`];

/** What the logs of a workflow run said, by repo, PR head and check suite. A rerun tests the same commit, so each run is asked once. */
const testedIn = new Map<string, Promise<string | null>>();
const KEPT = 1000;
/** Jobs of one run whose logs are read until one names the commit. */
const LOGS = 3;

export async function readOwn(reach: Reach, rows: Rows, asked: NonNullable<Rows["asksOwn"]>, head: Answer<Commit>): Promise<Record<number, Answer<Own>>> {
  const all = asked.flatMap((one) => { const entry = rows.entries.find(({ id }) => id === one.entry); return entry ? [{ ...one, ...entry }] : []; });
  const said = await graph<object>(reach, new Map(all.flatMap(({ pr, sha }) => [pullPart(pr), statusPart(sha)])));
  return Object.fromEntries(await Promise.all(all.map(async ({ id, pr, sha, shared, onto }): Promise<[number, Answer<Own>]> => {
    const base = onto ? known(onto) : head.is === "known" ? known(head.value.sha) : head;
    const [pull, statuses] = [said.get(`o${pr}`) as Answer<Node>, said.get(`s${sha}`) as Answer<Statuses>];
    return [id, await readOne(reach, rows, { sha, shared }, base, pull, statuses).catch(unknown)];
  })));
}

async function readOne(reach: Reach, rows: Rows, { sha, shared }: { sha: string; shared: boolean }, base: Answer<string>, pull: Answer<Node>, statuses: Answer<Statuses>): Promise<Answer<Own>> {
  if (base.is !== "known") return base;
  if (pull.is !== "known") return pull;
  if (statuses.is !== "known") return statuses;
  const { headRefOid, baseRefName, turns } = pull.value, onto = base.value;
  if (!headRefOid || !baseRefName || !Array.isArray(turns?.nodes)) return unknown("GitHub's answer on the PR is not complete");
  const [read, files] = await Promise.all([readAttempts(reach, sha), reach.git.changed(onto, sha)]);
  if (read.is !== "known") return read;
  if (files.is !== "known") return files;
  const checks = checksOf(read.value, statuses.value);
  const passed = read.value.flatMap(({ name, app, attempts }) => {
    const ran = app === "github-actions" ? attempts.filter(({ attempt, event }) => event === "pull_request" && attempt.state === "success") : [];
    return ran.length ? [{ name, app, ran }] : [];
  });
  const own = { head: headRefOid, base: baseRefName, turned: turns.nodes.length > 0, shared, checks, pulled: passed.map(({ name }) => name), onto, files: files.value };
  const required = recalledRequired(rows.repo)?.names ?? rows.expected.required ?? [];
  const train = { ...rows.train, expected: withRequired(rows.train.expected, [...required], [{ checks: known(checks) }]) };
  // The logs are long: they are read only where the answer turns on them.
  const isWanted = headRefOid === sha && !notPassed(own, train);
  const tested = isWanted ? await oldestTested(reach, sha, onto, passed.filter((check) => train.expected.some((want) => want.name === check.name && want.app === check.app)).flatMap(({ ran }) => ran)) : null;
  const since = await reach.git.changed(tested ?? sha, onto);
  return since.is === "known" ? known({ ...own, tested, since: since.value }) : since;
}

/** The oldest commit of the default branch that these jobs tested the PR merged with. Null: one of their runs does not say, or names a commit that is not in the history of `onto`. */
async function oldestTested(reach: Reach, sha: string, onto: string, jobs: readonly Ran[]): Promise<string | null> {
  const holds = async (commit: string, old: string) => { const said = await reach.git.contains(commit, old); return said.is === "known" && said.value; };
  const bases = await Promise.all([...Map.groupBy(jobs, ({ run }) => run.check_suite?.id ?? 0)].map(([suite, all]) => {
    const key = `${reach.git.repo}@${sha}:${suite}`, before = testedIn.get(key);
    if (before) return before;
    if (testedIn.size >= KEPT) testedIn.delete(testedIn.keys().next().value!);
    const reading = firstNamed(reach, sha, all).catch(() => null);
    testedIn.set(key, reading);
    return reading;
  }));
  let oldest: string | null = null;
  for (const base of new Set(bases)) {
    if (base === null || !(await holds(onto, base))) return null;
    if (oldest === null || (await holds(oldest, base))) oldest = base;
    else if (!(await holds(base, oldest))) return null;
  }
  return oldest;
}

async function firstNamed(reach: Reach, sha: string, jobs: readonly Ran[]): Promise<string | null> {
  for (const { run } of jobs.slice(0, LOGS)) {
    const base = await testedOnto(reach, run.id, sha);
    if (base) return base;
  }
  return null;
}

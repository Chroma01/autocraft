// Reads what decides whether a PR can land on its own CI (own.ts): its checks, the commit of the default branch that these tested it with, and
// the files that changed on both sides. Nothing here waits or tries again: what cannot be read now is unknown.
import { recalledRequired } from "../merge/required-checks.ts";
import { graph, type Reach } from "./ask.ts";
import { checksOf, readAttempts, statusPart, type Ran, type Statuses } from "./checks-read.ts";
import { withRequired } from "./expected.ts";
import { known, unknown } from "./git.ts";
import type { Rows, Shared } from "./io.ts";
import { testedOnto } from "./logs.ts";
import { notPassed } from "./own.ts";
import type { Answer, Commit, Own, Pull, Tip } from "./types.ts";

/** A PR that may land, or is landing, at its own commit. */
export type OwnPull = { number: number; state: string; createdAt: string; mergeable: string; headRefOid: string; baseRefName: string; turns: { nodes: unknown[] } };
export const ownPullPart = (pr: number): string => `pullRequest(number: ${pr}) { number state createdAt mergeable headRefOid baseRefName turns: timelineItems(itemTypes: [BASE_REF_CHANGED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT], first: 1) { nodes { __typename } } }`;

/** What the PR is to a landing of its commit `sha`. GitHub tested the two merged with the default branch of that time, so the runs are not of the commit alone. */
export function pullOfOwn(said: Answer<OwnPull>, sha: string, branch: string): Answer<Pull> {
  if (said.is !== "known") return said;
  const { number, state, createdAt, headRefOid, baseRefName, turns } = said.value;
  if (!number || !state || !headRefOid || !baseRefName || !Array.isArray(turns?.nodes)) return unknown("GitHub's answer on the PR is not complete");
  const stands = headRefOid === sha && baseRefName === branch;
  return known({ number, state: stands && state === "MERGED" ? "merged" : stands && state === "OPEN" ? "open" : "closed", openedAt: Date.parse(createdAt), lacked: known("content"), ...(turns.nodes.length ? { turned: true } : {}), theirs: true });
}

/** How a commit stands to one of the default branch (world.ts). `clashes`: GitHub says that it conflicts. */
type Against = (tip: Commit, head: string, clashes: boolean) => Promise<Pick<Tip, "conflict" | "behind">>;

/** What the logs of a workflow run said, by repo, PR head and check suite. A rerun tests the same commit, so each run is asked once. */
const testedIn = new Map<string, ReturnType<typeof testedOnto>>();
const KEPT = 1000;
/** Jobs of one run whose logs are read until one names the commit. */
const LOGS = 3;

export async function readOwn(reach: Reach, rows: Rows, asked: NonNullable<Rows["asksOwn"]>, head: Answer<Commit>, against: Against): Promise<Record<number, Answer<Own>>> {
  const all = asked.flatMap((one) => { const entry = rows.entries.find(({ id }) => id === one.entry); return entry ? [{ ...one, ...entry }] : []; });
  const said = await graph<object>(reach, new Map(all.flatMap(({ pr, sha }): [string, string][] => [[`o${pr}`, ownPullPart(pr)], statusPart(sha)])));
  return Object.fromEntries(await Promise.all(all.map(async ({ id, pr, sha, shared, onto }): Promise<[number, Answer<Own>]> => {
    const base = onto ? known(onto) : head.is === "known" ? known(head.value.sha) : head;
    const [pull, statuses] = [said.get(`o${pr}`) as Answer<OwnPull>, said.get(`s${sha}`) as Answer<Statuses>];
    return [id, await readOne(reach, rows, { sha, shared }, base, pull, statuses, against).catch(unknown)];
  })));
}

async function readOne(reach: Reach, rows: Rows, { sha, shared }: { sha: string; shared: Shared }, base: Answer<string>, said: Answer<OwnPull>, statuses: Answer<Statuses>, against: Against): Promise<Answer<Own>> {
  if (base.is !== "known") return base;
  const pull = pullOfOwn(said, sha, rows.train.branch), onto = base.value;
  if (said.is !== "known" || pull.is !== "known") return pull as Answer<never>;
  if (statuses.is !== "known") return statuses;
  const { headRefOid, baseRefName, mergeable } = said.value;
  const [read, files, commit, from] = await Promise.all([readAttempts(reach, sha), reach.git.changed(onto, sha), reach.git.commitOf(sha), reach.git.parted(onto, sha)]);
  if (read.is !== "known") return read;
  if (files.is !== "known") return files;
  if (commit.is !== "known") return commit;
  if (from.is !== "known") return from;
  const checks = checksOf(read.value, statuses.value);
  const passed = read.value.flatMap(({ name, app, attempts }) => {
    const ran = app === "github-actions" ? attempts.filter(({ attempt, event }) => event === "pull_request" && attempt.state === "success") : [];
    return ran.length ? [{ name, app, ran }] : [];
  });
  const own = { head: headRefOid, base: baseRefName, turned: !!pull.value.turned, shared: shared === true, checks, pulled: passed.map(({ name }) => name), onto, files: files.value };
  const required = recalledRequired(rows.repo)?.names ?? rows.expected.required ?? [];
  const train = { ...rows.train, expected: withRequired(rows.train.expected, [...required], [{ checks: known(checks) }]) };
  // The logs are long: they are read only where the answer turns on them.
  const isWanted = headRefOid === sha && !notPassed(own, train);
  const tested = isWanted ? await oldestTested(reach, sha, onto, passed.filter((check) => train.expected.some((want) => want.name === check.name && want.app === check.app)).flatMap(({ ran }) => ran)) : known({ tested: null });
  if (tested.is !== "known") return tested;
  const [since, stands] = await Promise.all([reach.git.changed(tested.value.tested ?? sha, onto), against(commit.value, onto, mergeable === "CONFLICTING")]);
  return since.is === "known" ? known({ ...own, ...tested.value, shared: shared === true || (isWanted && shared === "closed" && !tested.value.tested), since: since.value, tip: { ...commit.value, pull, ...stands }, from: from.value }) : since;
}

/**
 * The oldest commit of the default branch that these jobs tested the PR merged with. Null: one of their runs does not say. `strange`: one says
 * that it tested another commit, or merged with one that is not in the history of `onto`.
 */
async function oldestTested(reach: Reach, sha: string, onto: string, jobs: readonly Ran[]): Promise<Answer<Pick<Own, "tested" | "strange">>> {
  const said = await Promise.all([...Map.groupBy(jobs, ({ run }) => run.check_suite?.id ?? 0)].map(([suite, all]) => {
    const key = `${reach.git.repo}@${sha}:${suite}`, before = testedIn.get(key);
    if (before) return before;
    if (testedIn.size >= KEPT) testedIn.delete(testedIn.keys().next().value!);
    const reading = firstNamed(reach, all).catch(() => null);
    testedIn.set(key, reading);
    return reading;
  }));
  const named = said.filter((one) => one !== null), other = named.find(({ head }) => head !== sha);
  if (other) return known({ tested: null, strange: `the commit ${other.head}` });
  let oldest: string | null = null, isLine = true;
  for (const base of new Set(named.map((one) => one.onto))) {
    const holds = await reach.git.contains(onto, base);
    if (holds.is === "unknown") return holds;
    if (holds.is === "refused" || !holds.value) return known({ tested: null, strange: `it merged with ${base}, which the default branch does not have` });
    const [later, earlier] = oldest === null ? [known(true), known(false)] : [await reach.git.contains(oldest, base), await reach.git.contains(base, oldest)];
    if (later.is === "known" && later.value) oldest = base;
    else if (earlier.is !== "known" || !earlier.value) isLine = false;
  }
  return known({ tested: isLine && named.length === said.length ? oldest : null });
}

async function firstNamed(reach: Reach, jobs: readonly Ran[]): Promise<Awaited<ReturnType<typeof testedOnto>>> {
  for (const { run } of jobs.slice(0, LOGS)) {
    const said = await testedOnto(reach, run.id);
    if (said) return said;
  }
  return null;
}

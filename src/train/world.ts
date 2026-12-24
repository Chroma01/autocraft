// Reads what only the outside knows: the default branch, the state of each commit of the train, the PRs. Never throws: what could not be
// read completely, or is older than what we know, is unknown.
import { api, graph, repoPath, type Reach } from "./ask.ts";
import { finished, readChecks, type Statuses } from "./checks-read.ts";
import { known, unknown } from "./git.ts";
import { carBranch, type Outside, type Rows, type World } from "./io.ts";
import { readPulls } from "./pulls.ts";
import type { Answer, Commit, Pull, Tip } from "./types.ts";

const READ_AGAIN_MS = 10 * 60_000;
/** GitHub's copies may lag behind its own webhook. */
const LAG_MS = 30_000;

type PullNode = { number: number; state: string; createdAt: string; headRefOid: string; isCrossRepository: boolean; mergeable: string };
type Pulls = { nodes?: (PullNode | null)[] };

/** The default branch's head. One that does not hold the head seen before is a rewind only when git and the API both name it. */
export async function readHead(reach: Reach, rows: Rows): Promise<Answer<Commit>> {
  const { git } = reach;
  const ref = await api<{ object?: { sha?: string } }>(reach, repoPath(reach, `git/ref/heads/${rows.train.branch}`));
  if (ref.is !== "known") return ref;
  const sha = ref.value.object?.sha;
  if (!sha || !/^[0-9a-f]{40,64}$/.test(sha)) return unknown("GitHub's answer on the default branch has no commit");
  if (rows.seenHead && sha !== rows.seenHead) {
    const holds = await git.contains(sha, rows.seenHead);
    if (holds.is === "unknown") return holds;
    // Refused: the commit seen before is gone from GitHub and from here, as after a rewind.
    if (holds.is === "refused" || !holds.value) {
      const second = await git.remoteHead(rows.train.branch);
      if (second.is !== "known") return second;
      if (second.value !== sha) return unknown("GitHub's answer on the default branch is older than what we know");
    }
  }
  return git.commitOf(sha);
}

/** Whether the default branch holds what the line stands on. "No" needs git and GitHub's own comparison to agree. */
async function readRooted(reach: Reach, rows: Rows, head: Answer<Commit>): Promise<Answer<boolean>> {
  if (head.is !== "known") return head;
  const line = rows.cars.filter((car) => car.kind === "train");
  const bottom = line.find((car) => !line.some((below) => below.id === car.parent));
  for (const sha of new Set([...(bottom ? [bottom.on] : []), ...line.flatMap((car) => (car.sync ? [car.sync.sha] : []))])) {
    const holds = await reach.git.contains(head.value.sha, sha);
    if (holds.is === "known" && holds.value) continue;
    if (holds.is === "unknown") return holds;
    const said = await api<{ status?: string }>(reach, repoPath(reach, `compare/${head.value.sha}...${sha}?per_page=1`));
    const apart = said.is === "known" ? said.value.status === "ahead" || said.value.status === "diverged" : said.is === "refused" && holds.is === "refused";
    return apart ? known(false) : unknown(`git and GitHub do not agree whether the default branch holds ${sha}`);
  }
  return known(true);
}

function pullOf(tip: Tip, answer: Answer<Pulls>): { pull: Tip["pull"]; clashes: boolean } {
  const no = (pull: Tip["pull"]) => ({ pull, clashes: false });
  if (answer.is !== "known") return no(answer);
  const nodes = answer.value.nodes;
  if (!Array.isArray(nodes) || nodes.some((node) => !node?.number || !node.state || !node.headRefOid)) return no(unknown("GitHub's answer on the PR is not complete"));
  const own = (nodes as PullNode[]).filter((node) => !node.isCrossRepository && node.headRefOid === tip.sha).toSorted((a, b) => b.number - a.number);
  const node = own.find((one) => one.state === "MERGED") ?? own.find((one) => one.state === "OPEN") ?? own[0];
  const before = tip.pull.is === "known" ? tip.pull.value : null;
  if (!node) return no(before ? unknown("GitHub's answer does not have the PR we know") : known(null));
  const state: Pull["state"] = node.state === "MERGED" ? "merged" : node.state === "OPEN" ? "open" : "closed";
  if (before && state !== "merged" && (node.number < before.number || before.state === "merged")) return no(unknown("GitHub's answer on the PR is older than what we know"));
  return { pull: known({ number: node.number, state, openedAt: Date.parse(node.createdAt) }), clashes: node.mergeable === "CONFLICTING" };
}

async function againstHead(reach: Reach, tip: Tip, head: Answer<Commit>, clashes: boolean): Promise<Pick<Tip, "conflict" | "behind">> {
  if (head.is !== "known") return { conflict: head, behind: head };
  const holds = await reach.git.contains(tip.sha, head.value.sha);
  if (holds.is === "known" && holds.value) return { conflict: known(false), behind: known("nothing") };
  const merge = holds.is === "known" ? await reach.git.conflictOf(tip.sha, head.value.sha, null) : holds;
  if (merge.is !== "known") return { conflict: merge, behind: merge };
  if (!merge.value.clean) return { conflict: known(true), behind: known("content") };
  // git merges them, so GitHub's word is of another head: nothing lands on it, and no car is rebuilt for it.
  const conflict = clashes ? unknown("GitHub reports a conflict that git does not find") : known(false);
  return { conflict, behind: known(merge.value.tree === tip.tree ? "commits" : "content") };
}

const hasEnded = (tip: Tip): boolean =>
  tip.checks.is === "known" && tip.checks.value.length > 0
  && tip.checks.value.every((check) => check.attempts.every((one) => finished(one) && (!one.failure || one.failure.is === "known")));

const settled = (tip: Tip): boolean => tip.pull.is === "known" && tip.pull.value !== null && tip.pull.value.state !== "open" && hasEnded(tip);

async function readTips(reach: Reach, rows: Rows, head: Answer<Commit>): Promise<Tip[]> {
  // The commit a culprit went out for is tested once more, also when its car and its PR are gone.
  const live = new Set([...rows.cars.map((car) => car.tip.sha), ...rows.culprits.flatMap((entry) => entry.out?.failure?.sha ?? [])]);
  // The run of any other commit whose PR is closed does not change any more.
  const open = rows.tips.filter((tip) => live.has(tip.sha) || !settled(tip));
  const said = await graph<object>(reach, new Map(open.flatMap((tip): [string, string][] => [
    [`p${tip.sha}`, `pullRequests(headRefName: "${carBranch(tip.sha)}", first: 20) { nodes { number state createdAt headRefOid isCrossRepository mergeable } }`],
    [`s${tip.sha}`, `object(oid: "${tip.sha}") { ... on Commit { status { contexts { context state createdAt } } } }`],
  ])));
  const wanted = new Set([...rows.train.expected, ...rows.expected.checks].map((check) => check.name).concat(rows.expected.required ?? []));
  const read = new Map(await Promise.all(open.map(async (tip): Promise<[string, Tip]> => {
    const { pull, clashes } = pullOf(tip, said.get(`p${tip.sha}`) as Answer<Pulls>);
    const [now, state] = await Promise.all([readChecks(reach, tip, said.get(`s${tip.sha}`) as Answer<Statuses>, wanted), againstHead(reach, tip, head, clashes)]);
    // A run that has ended keeps its result, also while GitHub does not answer.
    const checks = now.is !== "known" && hasEnded(tip) ? tip.checks : now;
    return [tip.sha, { sha: tip.sha, tree: tip.tree, pull, checks, ...state }];
  })));
  return rows.tips.map((tip) => read.get(tip.sha) ?? tip);
}

const isLive = (entry: Rows["entries"][number]) => entry.state === "waiting" || entry.state === "riding";

async function readAfter(reach: Reach, rows: Rows): Promise<Outside["afterLanded"]> {
  const numbers = [...new Set(rows.entries.filter(isLive).flatMap((entry) => entry.after))];
  const said = await graph<{ __typename: string; state: string }>(reach, new Map(numbers.map((n) => [`a${n}`, `issueOrPullRequest(number: ${n}) { __typename ... on Issue { state } ... on PullRequest { state } }`])));
  return Object.fromEntries(numbers.map((n) => {
    const one = said.get(`a${n}`) ?? unknown("not read");
    return [n, one.is === "known" ? known(one.value.state === (one.value.__typename === "PullRequest" ? "MERGED" : "CLOSED")) : one];
  }));
}

async function readDue(reach: Reach, rows: Rows, head: Answer<Commit>, now: number): Promise<Outside["prs"]> {
  const changedSince = (pr: number, at: number) => (rows.changed[pr] ?? 0) > at - LAG_MS;
  const due = rows.entries.filter(isLive).filter((entry) => { const had = rows.reads[entry.id]; return !had || now - had.at >= READ_AGAIN_MS || changedSince(entry.pr, had.at); });
  const fresh = await readPulls(reach, rows, due, head, now);
  return Object.fromEntries(rows.entries.map((entry) => {
    const [had, got] = [rows.reads[entry.id], fresh.get(entry.id)];
    // What was read before still stands when it cannot be read now, unless the PR changed since.
    if (got && (got.is === "known" || !had || changedSince(entry.pr, had.at))) return [entry.id, got];
    return [entry.id, had ? known(had) : unknown("not read yet")];
  }));
}

/** What a step knows when the outside could not be asked at all. */
export function nothingRead(rows: Rows, why: unknown): Outside {
  const no = unknown(why);
  return {
    head: no, rooted: no, tips: rows.tips.map(({ sha, tree }) => ({ sha, tree, pull: no, checks: no, conflict: no, behind: no })),
    afterLanded: Object.fromEntries(rows.entries.flatMap((entry) => entry.after.map((n) => [n, no]))), prs: Object.fromEntries(rows.entries.map((entry) => [entry.id, no])),
  };
}

export const worldOf = (reach: Reach): World => ({
  async read(rows, now) {
    const lost = <K extends keyof Outside>(part: K) => (error: unknown): Outside[K] => { reach.log?.(`merge train ${rows.repo}: ${part} could not be read: ${String(error)}`); return nothingRead(rows, error)[part]; };
    const head = await readHead(reach, rows).catch(lost("head"));
    const [rooted, tips, afterLanded, prs] = await Promise.all([
      readRooted(reach, rows, head).catch(lost("rooted")), readTips(reach, rows, head).catch(lost("tips")),
      readAfter(reach, rows).catch(lost("afterLanded")), readDue(reach, rows, head, now).catch(lost("prs")),
    ]);
    return { head, rooted, tips, afterLanded, prs };
  },
});

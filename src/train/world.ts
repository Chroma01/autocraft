// Reads what only the outside knows: the default branch, the state of each commit of the train, the PRs. Never throws: what could not be
// read completely, or is older than what we know, is unknown.
import { anyPathFits } from "../core/path-globs.ts";
import { api, graph, repoPath, type Reach } from "./ask.ts";
import { readChecks, statusPart, type Statuses } from "./checks-read.ts";
import { callerOf, finished, neededOn, samePaths } from "./attempts.ts";
import { readChecks as readingOf } from "./checks.ts";
import { withRequired } from "./expected.ts";
import { known, unknown } from "./git.ts";
import { carBranch, type Outside, type Rows, type World } from "./io.ts";
import { runOfProbe } from "./probe.ts";
import { ownPullPart, pullOfOwn, readOwn, type OwnPull } from "./own-read.ts";
import { readPulls } from "./pulls.ts";
import type { Answer, Car, Commit, PrRead, Pull, Tip } from "./types.ts";
import { excused } from "./view.ts";

const READ_AGAIN_MS = 10 * 60_000;
/** GitHub's copies may lag behind its own webhook. */
const LAG_MS = 30_000;

type PullNode = { number: number; state: string; createdAt: string; headRefOid: string; isCrossRepository: boolean; mergeable: string; baseRefName: string; baseRefOid: string; timelineItems: { nodes: unknown[] }; turns: { nodes: unknown[] } };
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
  const head = await git.commitOf(sha);
  if (head.is === "known") await git.keepHead(sha);
  return head;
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

/** The runs of an earlier PR of the same commit still count, so what that one lacked does too. */
const isContent = (lacked: Pull["lacked"] | undefined): boolean => lacked?.is === "known" && lacked.value === "content";
type Found = { pull: Tip["pull"]; clashes: boolean; node?: PullNode };
function pullOf(tip: Tip, answer: Answer<Pulls>, branch: string): Found {
  const no = (pull: Tip["pull"]): Found => ({ pull, clashes: false });
  if (answer.is !== "known") return no(answer);
  const nodes = answer.value.nodes;
  if (!Array.isArray(nodes) || nodes.some((node) => !node?.number || !node.state || !node.headRefOid || !node.baseRefName || !node.turns?.nodes)) return no(unknown("GitHub's answer on the PR is not complete"));
  const own = (nodes as PullNode[]).filter((node) => !node.isCrossRepository && node.headRefOid === tip.sha).toSorted((a, b) => b.number - a.number);
  // One that somebody turned to another branch lands nothing, whatever becomes of it: it is as good as closed, and the car gets a new one.
  const stands = (state: string) => own.find((one) => one.state === state && one.baseRefName === branch);
  const node = stands("MERGED") ?? stands("OPEN") ?? own[0];
  const before = tip.pull.is === "known" ? tip.pull.value : null;
  if (!node) return no(before ? unknown("GitHub's answer does not have the PR we know") : known(null));
  const state: Pull["state"] = node.baseRefName !== branch ? "closed" : node.state === "MERGED" ? "merged" : node.state === "OPEN" ? "open" : "closed";
  if (before && state !== "merged" && (node.number < before.number || before.state === "merged")) return no(unknown("GitHub's answer on the PR is older than what we know"));
  const lacked = (before?.number === node.number || isContent(before?.lacked) ? before?.lacked : null) ?? unknown("not read yet");
  // The other branch may be gone again when we read: the runs of that time are of it all the same.
  const turned = before?.turned || own.some((one) => one.baseRefName !== branch || one.turns.nodes.length);
  return { pull: known({ number: node.number, state, openedAt: Date.parse(node.createdAt), lacked, ...(turned ? { turned } : {}) }), clashes: node.mergeable === "CONFLICTING", node };
}

/** Whether the default branch has this commit. One that GitHub does not have is in the history of no commit that GitHub has. */
async function inDefault({ git }: Reach, sha: string, head: Answer<Commit>): Promise<Answer<boolean>> {
  if (head.is !== "known") return head;
  const holds = await git.contains(head.value.sha, sha);
  return holds.is === "refused" && (await git.have([sha])).get(sha)?.is === "refused" ? known(false) : holds;
}

/** The same for a commit that lands without a car: its pull request is read by number, since many branches may have the commit. */
function foundOwn(tip: Tip, answer: Answer<OwnPull>, branch: string): Found {
  const pull = pullOfOwn(answer, tip.sha, branch), before = tip.pull.is === "known" ? tip.pull.value : null;
  if (pull.is === "known" && before?.state === "merged" && pull.value.state !== "merged") return { pull: unknown("GitHub's answer on the PR is older than what we know"), clashes: false };
  return { pull, clashes: answer.is === "known" && answer.value.mergeable === "CONFLICTING" };
}

/**
 * Fills in what the default branch had at the opening that the commit lacks: GitHub names that head as the base of the PR until it is
 * merged. A PR that was opened again is tested with a later head that nobody names, so only a commit that holds them all lacks nothing.
 */
async function withLacked(reach: Reach, tip: Tip, { pull, node }: Found, behind: Tip["behind"], branch: string): Promise<Tip["pull"]> {
  if (pull.is !== "known" || !pull.value || !node) return pull;
  const reopened = node.timelineItems?.nodes?.length;
  const of = (lacked: Tip["behind"]) => known({ ...pull.value!, lacked });
  if (isContent(pull.value.lacked)) return pull;
  // That branch is not the default one, whatever this commit lacks of it.
  if (pull.value.turned) return of(known("content"));
  if (reopened === undefined) return of(unknown("GitHub's answer has no history of the PR"));
  if (reopened) return of(behind.is === "known" && behind.value !== "nothing" ? known("content") : behind);
  if (pull.value.lacked.is === "known" || node.state === "MERGED") return pull;
  if (!node.baseRefOid) return of(unknown("GitHub's answer does not name the base of the PR"));
  const { behind: lacked } = await against(reach, tip, node.baseRefOid, false);
  // GitHub has no such commit any more, so it is in the history of no commit that GitHub has.
  const isGone = lacked.is === "refused" && (await reach.git.have([node.baseRefOid])).get(node.baseRefOid)?.is === "refused";
  return of(isGone ? known("content") : lacked);
}

/** How a commit stands to another one of the default branch. `clashes`: GitHub says that it conflicts. */
async function against(reach: Reach, tip: Commit, head: string, clashes: boolean): Promise<Pick<Tip, "conflict" | "behind">> {
  const holds = await reach.git.contains(tip.sha, head);
  if (holds.is === "known" && holds.value) return { conflict: known(false), behind: known("nothing") };
  const merge = holds.is === "known" ? await reach.git.conflictOf(tip.sha, head) : holds;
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

/** The parts of a query that read one car: its PR and its commit's statuses. */
export const tipParts = (sha: string): [string, string][] => [
  [`p${sha}`, `pullRequests(headRefName: "${carBranch(sha)}", first: 20) { nodes { number state createdAt headRefOid isCrossRepository mergeable baseRefName baseRefOid timelineItems(itemTypes: [REOPENED_EVENT], first: 1) { nodes { __typename } } turns: timelineItems(itemTypes: [BASE_REF_CHANGED_EVENT], first: 1) { nodes { __typename } } } }`],
  statusPart(sha),
];

/** Whether a car of the line fails only as the default branch did: it lands only while the head fails that way too. */
function passesOver(rows: Rows, now: number): boolean {
  const cars = rows.cars.filter((car) => car.kind === "train");
  const upTo = (car: Car): Car[] => { const below = cars.find((one) => one.id === car.parent); return [...(below ? upTo(below) : []), car]; };
  const train = { ...rows.train, expected: withRequired(rows.expected.checks, rows.expected.required ?? [], rows.tips) };
  return cars.some((car) => {
    const tip = rows.tips.find(({ sha }) => sha === car.tip.sha);
    if (tip?.checks.is !== "known" || tip.pull.is !== "known") return false;
    return readingOf(tip.checks.value, tip.pull.value, neededOn(tip, train), excused(rows.tips, upTo(car), train), now, () => false).over.length > 0;
  });
}

/**
 * Whether a car changes files that only some checks are for (see Tip). A "no" stands. A "yes" is read again once the default branch has
 * moved: a car below may have landed what fitted, and then GitHub does not start the check for a pull request opened after that.
 */
async function touchesOf({ git }: Reach, tip: Tip, rows: Rows, head: Answer<Commit>): Promise<Tip["touches"]> {
  if (!rows.cars.some((car) => car.kind === "train" && car.tip.sha === tip.sha)) return tip.touches;
  const lists = rows.train.expected.flatMap(({ paths }) => (paths ? [paths] : [])).filter((paths, at, all) => all.findIndex((one) => samePaths(one, paths)) === at);
  const had = lists.flatMap((paths) => tip.touches?.find((one) => samePaths(one.paths, paths)) ?? []);
  if (head.is !== "known" || (had.length === lists.length && had.every((one) => !one.any || one.head === head.value.sha))) return had;
  const files = await git.changed(head.value.sha, tip.sha);
  if (files.is !== "known") return had;
  return lists.map((paths) => had.find((one) => !one.any && samePaths(one.paths, paths)) ?? { paths, head: head.value.sha, any: anyPathFits(paths, files.value) });
}

async function readTips(reach: Reach, rows: Rows, head: Answer<Commit>, now: number): Promise<Tip[]> {
  // The commit a culprit went out for is tested once more, also when its car and its PR are gone.
  const stoodOn = new Set(rows.cars.flatMap((car) => [car.base.tree, ...(car.sync ? [car.sync.tree] : [])]));
  // A landing makes a merge commit with the tree of the car that landed, and only its run on the default branch leaves no test out.
  const isOver = passesOver(rows, now);
  const isWanted = head.is === "known" && (isOver || stoodOn.has(head.value.tree)) && !rows.tips.some((tip) => tip.sha === head.value.sha);
  const unread = unknown("not read yet");
  const tips: Tip[] = isWanted ? [...rows.tips, { ...head.value, pull: unread, checks: unread, conflict: unread, behind: unread }] : rows.tips;
  const live = new Set([...rows.cars.map((car) => car.tip.sha), ...rows.culprits.flatMap((entry) => entry.out?.failure?.sha ?? [])]);
  // Nobody asks now what a head says that no car stands on.
  const isIdle = (tip: Tip) => tip.sha === rows.seenHead && !rows.leftovers.includes(tip.sha) && !stoodOn.has(tip.tree) && !(isOver && head.is === "known" && head.value.sha === tip.sha);
  // The run of any other commit whose PR is closed does not change any more.
  const open = tips.filter((tip) => live.has(tip.sha) || (!settled(tip) && !isIdle(tip)));
  /** The number of the contributor's pull request, for a commit that lands or landed without a car. */
  const theirs = (tip: Tip) => (tip.pull.is === "known" && tip.pull.value?.theirs ? tip.pull.value.number : null);
  const said = await graph<object>(reach, new Map(open.flatMap((tip): [string, string][] => { const pr = theirs(tip); return pr === null ? tipParts(tip.sha) : [[`p${tip.sha}`, ownPullPart(pr)], statusPart(tip.sha)]; })));
  const wanted = new Set([...rows.train.expected, ...rows.expected.checks].map((check) => check.name).concat(rows.expected.required ?? []));
  for (const { name, maySkip } of rows.train.expected) if (maySkip) wanted.add(callerOf(name));
  const read = new Map(await Promise.all(open.map(async (tip): Promise<[string, Tip]> => {
    const probe = await runOfProbe(reach, rows, tip);
    const found: Found = probe ? { pull: probe, clashes: false } : theirs(tip) !== null ? foundOwn(tip, said.get(`p${tip.sha}`) as Answer<OwnPull>, rows.train.branch) : pullOf(tip, said.get(`p${tip.sha}`) as Answer<Pulls>, rows.train.branch);
    const [now, state, touches] = await Promise.all([
      readChecks(reach, tip, said.get(`s${tip.sha}`) as Answer<Statuses>, wanted),
      head.is === "known" ? against(reach, tip, head.value.sha, found.clashes) : { conflict: head, behind: head },
      touchesOf(reach, tip, rows, head),
    ]);
    const pull = await withLacked(reach, tip, found, state.behind, rows.train.branch);
    // A run that has ended keeps its result, also while GitHub does not answer.
    const checks = now.is !== "known" && hasEnded(tip) ? tip.checks : now;
    return [tip.sha, { sha: tip.sha, tree: tip.tree, pull, checks, ...state, ...(touches?.length && { touches }), ...(theirs(tip) !== null && { inDefault: await inDefault(reach, tip.sha, head) }) }];
  })));
  return tips.map((tip) => read.get(tip.sha) ?? tip);
}

const isLive = (entry: Rows["entries"][number]) => entry.state === "waiting" || entry.state === "riding";

async function readDue(reach: Reach, rows: Rows, head: Answer<Commit>, now: number): Promise<Outside["prs"]> {
  const changedSince = (pr: number, at: number) => (rows.changed[pr] ?? 0) > at - LAG_MS;
  // The default branch may have been rewound since it was read to have the commit.
  const isPast = (had: PrRead) => had.inDefault.is === "known" && had.inDefault.value && (head.is !== "known" || had.onHead !== head.value.sha);
  const due = rows.entries.filter(isLive).filter((entry) => { const had = rows.reads[entry.id]; return !had || now - had.at >= READ_AGAIN_MS || changedSince(entry.pr, had.at) || isPast(had); });
  const fresh = await readPulls(reach, rows, due, head, now);
  return Object.fromEntries(rows.entries.map((entry) => {
    const [had, got] = [rows.reads[entry.id], fresh.get(entry.id)];
    // What was read before still stands when it cannot be read now, unless the PR changed since.
    if (got && (got.is === "known" || !had || changedSince(entry.pr, had.at))) return [entry.id, got];
    return [entry.id, had ? known(isPast(had) ? { ...had, inDefault: unknown("the default branch has another head than when it was read") } : had) : unknown("not read yet")];
  }));
}

/** What a step knows when the outside could not be asked at all. */
export function nothingRead(rows: Rows, why: unknown): Outside {
  const no = unknown(why);
  return {
    head: no, rooted: no, tips: rows.tips.map(({ sha, tree }) => ({ sha, tree, pull: no, checks: no, conflict: no, behind: no })),
    prs: Object.fromEntries(rows.entries.map((entry) => [entry.id, no])), ...(rows.asksOwn && { own: Object.fromEntries(rows.asksOwn.map(({ entry }) => [entry, no])) }),
  };
}

export const worldOf = (reach: Reach): World => ({
  async read(rows, now) {
    const lost = <K extends keyof Outside>(part: K) => (error: unknown): Outside[K] => { reach.log?.(`merge train ${rows.repo}: ${part} could not be read: ${String(error)}`); return nothingRead(rows, error)[part]; };
    const head = await readHead(reach, rows).catch(lost("head"));
    const [rooted, tips, prs, own] = await Promise.all([
      readRooted(reach, rows, head).catch(lost("rooted")), readTips(reach, rows, head, now).catch(lost("tips")),
      readDue(reach, rows, head, now).catch(lost("prs")), rows.asksOwn?.length ? readOwn(reach, rows, rows.asksOwn, head, (tip, onto, clashes) => against(reach, tip, onto, clashes)).catch(lost("own")) : undefined,
    ]);
    return { head, rooted, tips, prs, ...(own && { own }) };
  },
});

// The PR's own diff at two of its heads, for a review of the commits after an accepted head (src/task/kinds/review.ts): each head diffed against
// its merge base with the base branch, as GitHub shows a PR's diff. Read from git in AutoCraft's clone of the repo, GitHub's compare when git
// cannot say; never from a cache that a new runner process lacks.
import { BASE_NAME } from "../../core/rules.ts";
import { exec, fixupDir, Git } from "../../github/git.ts";
import { ghRepo, slugOf } from "../../owners.ts";
import { sharedName } from "../../sandbox/command.ts";
import { cachedDiff, dropGithubDiff, gh, ghDiff, type DiffAt, type DiffFetcher, type DiffResult } from "./diff.ts";

/** `before`: the PR's own diff at the earlier head; `after`: at the later one. */
export type OwnDiffs = { ok: true; before: string; after: string } | { ok: false; error: string };
/** The PR's own diffs at `from` and `to`, both against the base branch `baseRef`. */
export type OwnDiffReader = (repo: string, number: number, baseRef: string, from: string, to: string) => Promise<OwnDiffs>;

const SHA = /^[0-9a-f]{40}$/;
const errorOf = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 300);

/**
 * The own diffs of `from` and `to` from commits in the cache: each against its merge base with `baseTip`. A merge of the base branch moves a
 * head's merge base with it, so the base branch's changes stay out of the head's own diff, as they stay out of GitHub's diff of the PR.
 */
export async function ownDiffsAt(git: Git, from: string, to: string, baseTip: string): Promise<OwnDiffs> {
  try {
    const before = await git.diffText((await git.must(["merge-base", from, baseTip])).trim(), from);
    const after = await git.diffText((await git.must(["merge-base", to, baseTip])).trim(), to);
    return { ok: true, before, after };
  } catch (e) { return { ok: false, error: errorOf(e) }; }
}

/**
 * The own diffs from git: the base branch, the PR's head ref and each commit fetched into AutoCraft's clone, which the
 * review's checkout uses too. A head the PR no longer has (a force-push) is fetched by its id. No size limit: the diff is computed locally.
 */
export async function gitOwnDiffs(repo: string, number: number, baseRef: string, from: string, to: string, git = new Git(exec, fixupDir(), repo)): Promise<OwnDiffs> {
  if (!sharedName(repo) || !BASE_NAME.test(baseRef) || !SHA.test(from) || !SHA.test(to)) return { ok: false, error: "unusable repository, branch or commit name" };
  try {
    const { owner: org, name: ghName } = ghRepo(repo);
    const baseTip = await git.fetchBase(org, ghName, baseRef);
    // The head ref brings the PR's history in one fetch; a commit it lacks is fetched by its id below.
    await git.fetchPr(org, ghName, number).catch(() => null);
    for (const sha of [from, to]) if (!(await git.fetchCommit(org, ghName, sha))) return { ok: false, error: `commit ${sha.slice(0, 7)} could not be fetched` };
    return await ownDiffsAt(git, from, to, baseTip);
  } catch (e) { return { ok: false, error: errorOf(e) }; }
}

/** GitHub's compare of the base branch with `head`: the head's own diff. Fails over GitHub's limits (300 files; a cut diff is refused). */
export async function ghOwnDiff(repo: string, baseRef: string, head: string): Promise<DiffResult> {
  const path = `repos/${slugOf(repo)}/compare/${baseRef}...${head}`;
  const count = await gh(["api", path, "--jq", ".files | length"]);
  if (count.code !== 0) return { ok: false, tooLarge: /too_large|too large|406/i.test(count.err), error: count.err.trim().slice(0, 300) };
  const files = Number(count.out.trim());
  if (!Number.isFinite(files) || files >= 300) return { ok: false, tooLarge: true, error: "the compare is at GitHub's limit of 300 files" };
  const diff = await gh(["api", "-H", "Accept: application/vnd.github.diff", path]);
  if (diff.code !== 0) return { ok: false, tooLarge: /too_large|too large|406/i.test(diff.err), error: diff.err.trim().slice(0, 300) };
  if ((diff.out.match(/^diff --git /gm) ?? []).length < files) return { ok: false, tooLarge: true, error: "the compared diff was cut short" };
  return { ok: true, text: diff.out };
}

/** The own diffs from git, or from GitHub's compare when git cannot read them (both from one source, so their hunks line up). */
export const roundOwnDiffs: OwnDiffReader = async (repo, number, baseRef, from, to) => {
  const g = await gitOwnDiffs(repo, number, baseRef, from, to);
  if (g.ok) return g;
  const [b, a] = await Promise.all([ghOwnDiff(repo, baseRef, from), ghOwnDiff(repo, baseRef, to)]);
  if (b.ok && a.ok) return { ok: true, before: b.text, after: a.text };
  const failed = !b.ok ? b.error : !a.ok ? a.error : "";
  return { ok: false, error: `git: ${g.error}; GitHub: ${failed}` };
};

/**
 * Whether `name` is a branch name git takes in a ref (git check-ref-format), such as `release+ci`: no control or space character, none
 * of `~ ^ : ? * [ \\`, no `..`, `@{` or `//`, no component that starts with `.` or ends with `.lock`, and no leading or trailing `/` or
 * trailing `.`. Not BASE_NAME's allowlist, which a PR's base branch may be outside of. Never `:`, so it cannot shape a refspec.
 */
export function isRefBranch(name: string): boolean {
  if (!name || name.length > 255 || name === "@" || name.includes("..") || name.includes("@{") || name.includes("//") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return false;
  for (const ch of name) { const c = ch.codePointAt(0)!; if (c <= 0x20 || c === 0x7f || "~^:?*[\\".includes(ch)) return false; }
  return name.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));
}

/**
 * The PR's diff from git when GitHub does not serve it: `head` against its merge base with the base branch as it is now (`branch`,
 * fetched now) or with the commit `base`, as GitHub's compare of the two would show it, from AutoCraft's clone of the repo. No size
 * limit: the diff is computed locally.
 */
export async function gitPrDiff(repo: string, number: number, at: DiffAt, git = new Git(exec, fixupDir(), repo)): Promise<DiffResult> {
  const usable = "branch" in at ? isRefBranch(at.branch) : SHA.test(at.base);
  if (!sharedName(repo) || !SHA.test(at.head) || !usable) return { ok: false, tooLarge: false, error: "unusable repository, branch or commit name" };
  try {
    const { owner: org, name: ghName } = ghRepo(repo);
    const base = "branch" in at ? await git.fetchBase(org, ghName, at.branch) : at.base;
    await git.fetchPr(org, ghName, number).catch(() => null);
    for (const sha of "branch" in at ? [at.head] : [base, at.head]) if (!(await git.fetchCommit(org, ghName, sha))) return { ok: false, tooLarge: false, error: `commit ${sha.slice(0, 7)} could not be fetched` };
    const mergeBase = (await git.must(["merge-base", base, at.head])).trim();
    return { ok: true, text: await git.diffText(mergeBase, at.head), mergeBase };
  } catch (e) { return { ok: false, tooLarge: false, error: errorOf(e) }; }
}

/**
 * `fetch` with git in its place when GitHub read the pull request at the wanted head but did not serve its diff (`at`: over its size
 * limit or a failed compare). A diff neither gives is a read failure (`tooLarge` false), since no size makes a diff unreadable, and
 * keeps `at`, which tells it from a pull request GitHub did not give at that head.
 * A head that moved stays marked (`moved`), and so does another base branch (`retargeted`), so the caller does not take it for an unreadable diff.
 */
export const orGit = (fetch: DiffFetcher, fromGit: typeof gitPrDiff = gitPrDiff): DiffFetcher => async (repo, number, head, base) => {
  const r = await fetch(repo, number, head, base);
  if (r.ok) return r;
  if (!r.at) return { ok: false, tooLarge: false, error: r.error, ...(r.moved !== undefined && { moved: r.moved }), ...(r.retargeted && { retargeted: r.retargeted }) };
  const g = await fromGit(repo, number, r.at);
  return g.ok ? g : { ok: false, tooLarge: false, error: `GitHub does not serve the diff (${r.error}); git: ${g.error}`, at: r.at };
};

/**
 * The PR's diff at `head` against the branch `base`, GitHub's or git's (orGit) when GitHub read the pull request but did not serve its
 * diff, each cached by both in its own file. A diff of GitHub's still cached when git's is read is one GitHub no longer gives (its merge
 * base moved), so it goes: the cache holds one valid diff, whose merge base is the recorded one (diff.ts recordedMergeBase).
 */
export async function cachedOrGit(repo: string, number: number, head: string, base: string, fetch: DiffFetcher = ghDiff, fromGit: typeof gitPrDiff = gitPrDiff): Promise<DiffResult> {
  const r = await cachedDiff(repo, number, head, base, fetch);
  if (r.ok || (!r.tooLarge && !r.at)) return r;
  const g = await cachedDiff(repo, number, head, base, orGit(async () => r, fromGit), "git");
  if (g.ok) dropGithubDiff(repo, number, head, base);
  return g;
}

/** The PR's diff at `head` (the live head when none) against `base` (the live one when none), GitHub's or git's (orGit), cached when both are given. */
export const prDiffOrGit: DiffFetcher = async (repo, number, head, base) =>
  head && base ? await cachedOrGit(repo, number, head, base) : await orGit(ghDiff)(repo, number, head, base);

/**
 * The diff of AutoCraft's CI fix of a merge train car: `commit` against the car tip it was made on, from git (each commit fetched by
 * its id when the cache lacks it), else GitHub's compare of the two.
 */
export async function carFixDiff(repo: string, tip: string, commit: string, git = new Git(exec, fixupDir(), repo)): Promise<DiffResult> {
  if (!sharedName(repo) || !SHA.test(tip) || !SHA.test(commit)) return { ok: false, tooLarge: false, error: "unusable repository or commit name" };
  let fromGit = "";
  try {
    const { owner: org, name: ghName } = ghRepo(repo);
    const missing = [];
    for (const sha of [tip, commit]) if (!(await git.fetchCommit(org, ghName, sha))) missing.push(sha.slice(0, 7));
    if (!missing.length) return { ok: true, text: await git.diffText(tip, commit) };
    fromGit = `commits ${missing.join(", ")} could not be fetched`;
  } catch (e) { fromGit = errorOf(e); }
  const r = await gh(["api", "-H", "Accept: application/vnd.github.diff", `repos/${slugOf(repo)}/compare/${tip}...${commit}`]);
  return r.code === 0 ? { ok: true, text: r.out } : { ok: false, tooLarge: false, error: `git: ${fromGit}; GitHub: ${r.err.trim().slice(0, 200)}` };
}

/**
 * What the merge of version `head` of a PR landed: the diff of its merge commit against that commit's first parent, from git. The merge
 * commit is the one in the history of `sha`, the default branch's commit the landing made, whose second parent is `head`. A landing that
 * fast-forwarded to `head` made none: the version's diff is then against where it left `base`, the default branch before the landing.
 */
export async function landedVersionDiff(repo: string, sha: string, head: string, base?: string, git = new Git(exec, fixupDir(), repo)): Promise<DiffResult> {
  if (!sharedName(repo) || !SHA.test(sha) || !SHA.test(head)) return { ok: false, tooLarge: false, error: "unusable repository or commit name" };
  try {
    const { owner: org, name: ghName } = ghRepo(repo);
    if (!(await git.fetchCommit(org, ghName, sha))) return { ok: false, tooLarge: false, error: `commit ${sha.slice(0, 7)} could not be fetched` };
    const merges = (await git.must(["rev-list", "--merges", "--parents", `${head}..${sha}`])).split("\n").map((l) => l.trim().split(" "));
    const merge = merges.find(([, , second]) => second === head);
    if (!merge && base && SHA.test(base) && (await git.git(["merge-base", "--is-ancestor", head, sha])).code === 0) {
      const from = (await git.must(["merge-base", base, head])).trim();
      if (from !== head) return { ok: true, text: await git.diffText(from, head) };
    }
    if (!merge) return { ok: false, tooLarge: false, error: `${sha.slice(0, 7)} holds no merge of ${head.slice(0, 7)}` };
    return { ok: true, text: await git.diffText(merge[1]!, merge[0]!) };
  } catch (e) { return { ok: false, tooLarge: false, error: errorOf(e) }; }
}

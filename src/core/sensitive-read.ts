// What the automatic merge rule reads beside a PR's labels: the sensitive-content reasons of its diff at one head
// (src/core/sensitive.ts), with the whole files and the default branch's workflow steps the check reads beside the diff.
// Reads GitHub through gh. An answer is stored with the version of the rules that gave it (src/data/item/sensitive.ts), so a head is
// read once, whatever process asks, until the rules change, the answer is SENSITIVE_ANSWER_MS old (one with reasons:
// SENSITIVE_REASONS_MS) or the head's diff has another merge base.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { knownOwner, slugOf } from "../owners.ts";
import { diffCacheDir, gh, ghDiff, isDeletedFile, isNewFile, recordedMergeBase, splitDiff, type DiffFetcher } from "../task/review/diff.ts";
import { lockfileNeedsWhole } from "./lockfiles.ts";
import { sensitiveReasons } from "./sensitive.ts";
import { cachedOrGit, gitPrDiff, orGit } from "../task/review/own-diffs.ts";
import { mayBeRun, mergeSteps, workflowSteps, type WorkflowSteps } from "./workflow-runs.ts";

/**
 * The reasons a PR's head stays outside the automatic rule (empty: none), with the merge base of the diff they were read from; `diffError` when GitHub gave the pull request at the head,
 * and neither it nor git gave the diff; `error` when GitHub did not give the pull request at that head or what the check reads beside the
 * diff, or the check could not judge it (facts.ts counts and bounds both).
 */
export type SensitiveRead = (repo: string, number: number, head: string, base: string) => Promise<{ reasons: string[]; mergeBase: string } | { diffError: string } | { error: string }>;

const MANIFEST = /(^|\/)Cargo\.toml$/;
const PACKAGE_JSON = /(^|\/)package\.json$/;
/** Over this many files to read whole, or workflows to read, the check counts the rest unread (stricter, never looser). */
const MAX_WHOLE_FILES = 100;
const MAX_WORKFLOWS = 50;
/** How long a workflows listing serves the reads of other PRs of the repo. */
const LISTING_TTL_MS = 10 * 60_000;

/**
 * How long an answer holds: which files the default branch's workflows run is part of the check, and those workflows change while
 * the head does not.
 */
export const SENSITIVE_ANSWER_MS = 24 * 60 * 60_000;
/**
 * How long an answer with reasons holds: the sweep's interval. Its reasons are those of the diff against the head's merge base, which
 * moves while the head and the branch's name stay (a stacked PR whose parent lands), and nothing else may read that diff again. So the
 * head is read again, which checks the merge base of its cached diff (cachedDiff), before a reason that may be gone goes on keeping the
 * PR from the rule. A head read again costs GitHub only that check (the pull request and its compare), since the head's files are kept by
 * commit (fileAtHead), the diff is cached and the default branch's name and workflows are listed once per repo (LISTING_TTL_MS).
 */
export const SENSITIVE_REASONS_MS = 10 * 60_000;

const listings = new Map<string, { at: number; entries: [string, string][] }>();
const defaults = new Map<string, { at: number; name: string }>();

let rules: string | undefined;
/**
 * The version of the check's rules: a digest of this file, the files of src/core it imports, however far, and the files those import
 * directly (the diff parser). A deploy that changes one of them has every head checked again; no other deploy does.
 */
export function sensitiveRules(): string {
  if (rules !== undefined) return rules;
  const src = resolve(import.meta.dirname, "..");
  const files = new Map<string, string>();
  const add = (file: string): void => {
    if (files.has(file)) return;
    const text = readFileSync(file, "utf8");
    files.set(file, text);
    if (dirname(file) !== import.meta.dirname) return;
    for (const [, path] of text.matchAll(/^import .* from "(\.[^"]+)";$/gm)) add(resolve(dirname(file), path!));
  };
  add(import.meta.filename);
  const h = createHash("sha256");
  for (const [file, text] of [...files].sort(([a], [b]) => (a < b ? -1 : 1))) h.update(relative(src, file)).update("\0").update(text).update("\0");
  rules = h.digest("hex").slice(0, 16);
  return rules;
}

/** Whether an answer still holds: given by the rules this process runs, and not SENSITIVE_ANSWER_MS old (with reasons: SENSITIVE_REASONS_MS). */
export const answerHolds = (a: { rules: string; at: string; reasons: readonly string[] }, now: string): boolean =>
  a.rules === sensitiveRules() && Date.parse(now) - Date.parse(a.at) < (a.reasons.length ? SENSITIVE_REASONS_MS : SENSITIVE_ANSWER_MS);

/**
 * Whether a stored answer is of `head` against the branch `base` and of the diff that is valid now: `recorded` is the merge base recorded
 * with it (recordedMergeBase). Where this process's cache holds no such diff, nothing says that the merge base moved.
 */
export const answerIsOf = (a: { head: string; base: string; mergeBase: string }, head: string, base: string, recorded: string | null): boolean =>
  a.head === head && a.base === base && (recorded === null || a.mergeBase === recorded);

/**
 * The changed files the check reads whole at the head: edited Cargo and npm manifests (an added or deleted one is whole in the
 * diff), and lockfiles whose hunks change a checksum of a package they do not name.
 */
export function wholeFilesOf(text: string): string[] {
  return splitDiff(text).filter((f) => f.body.length > 0 && !isNewFile(f) && !isDeletedFile(f) && (MANIFEST.test(f.path) || PACKAGE_JSON.test(f.path) || lockfileNeedsWhole(f))).map((f) => f.path);
}

/**
 * A file's text at `head`, read once: a commit's tree does not change, so a head that is read again (an answer with reasons is, every
 * SENSITIVE_REASONS_MS) costs GitHub no read of its files, only the check of its diff's merge base (cachedDiff). `err` when GitHub could not be read.
 */
async function fileAtHead(repo: string, slug: string, head: string, path: string): Promise<{ text: string } | { err: string }> {
  const dir = join(diffCacheDir(), repo), f = join(dir, `head-${head}-${createHash("sha256").update(path).digest("hex").slice(0, 16)}.txt`);
  try { if (existsSync(f)) return { text: readFileSync(f, "utf8") }; } catch { /* read again */ }
  const c = await gh(["api", "-H", "Accept: application/vnd.github.raw", `repos/${slug}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${head}`]);
  if (c.code !== 0) return { err: c.err };
  try {
    mkdirSync(dir, { recursive: true });
    const tmp = `${f}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    writeFileSync(tmp, c.out);
    renameSync(tmp, f);
  } catch { /* the text is used, and read again next time */ }
  return { text: c.out };
}

/** The repo's default branch's name, one read per repo within LISTING_TTL_MS (as its workflows listing); `err` when GitHub could not be read. */
async function defaultBranch(slug: string): Promise<{ name: string } | { err: string }> {
  const hit = defaults.get(slug);
  if (hit && Date.now() - hit.at < LISTING_TTL_MS) return hit;
  const branch = await gh(["api", `repos/${slug}`, "--jq", ".default_branch"]);
  if (branch.code !== 0 || !branch.out.trim()) return { err: branch.err };
  defaults.set(slug, { at: Date.now(), name: branch.out.trim() });
  return { name: branch.out.trim() };
}

/** The workflow files (blob sha, path) at the head of `ref`, one listing per repo and branch within LISTING_TTL_MS; `err` when GitHub could not be read. */
async function workflowListing(slug: string, ref: string): Promise<{ entries: [string, string][] } | { err: string }> {
  const key = `${slug}@${ref}`, hit = listings.get(key);
  if (hit && Date.now() - hit.at < LISTING_TTL_MS) return hit;
  const ls = await gh(["api", `repos/${slug}/contents/.github/workflows?ref=${encodeURIComponent(ref)}`, "--jq", '.[] | select(.type == "file") | "\\(.sha) \\(.path)"']);
  let entries: [string, string][];
  if (ls.code === 0) entries = ls.out.split("\n").map((l) => l.split(" ") as [string, string]).filter(([sha, p]) => /^[0-9a-f]{40}$/.test(sha) && /\.ya?ml$/i.test(p ?? ""));
  else if (/\b404\b|Not Found/i.test(ls.err)) entries = [];
  else return { err: ls.err };
  listings.set(key, { at: Date.now(), entries });
  return { entries };
}

/**
 * The run steps of the workflows at the head of `ref` (what runs after a merge), each file's steps cached by blob. Null over
 * MAX_WORKFLOWS (left unread); `err` when GitHub could not be read.
 */
async function workflowStepsAt(repo: string, slug: string, ref: string): Promise<{ steps: WorkflowSteps | null } | { err: string }> {
  const listing = await workflowListing(slug, ref);
  if ("err" in listing) return listing;
  const { entries } = listing;
  if (entries.length > MAX_WORKFLOWS) return { steps: null };
  const dir = join(diffCacheDir(), repo);
  const all: WorkflowSteps[] = [];
  for (const [sha] of entries) {
    const f = join(dir, `workflow-${sha}.json`);
    try { if (existsSync(f)) { all.push(JSON.parse(readFileSync(f, "utf8")) as WorkflowSteps); continue; } } catch { /* read again */ }
    const c = await gh(["api", "-H", "Accept: application/vnd.github.raw", `repos/${slug}/git/blobs/${sha}`]);
    if (c.code !== 0) return { err: c.err };
    const steps = workflowSteps(c.out);
    mkdirSync(dir, { recursive: true });
    const tmp = `${f}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(steps));
    renameSync(tmp, f);
    all.push(steps);
  }
  return { steps: mergeSteps(all) };
}

/**
 * The real reader: the diff at `head` against the branch `base` (cached by both), the head's text of the files read whole and the workflow steps of the
 * repo's default branch. A diff GitHub does not serve is read from git (cachedOrGit). A diff cached before merge bases were recorded names
 * none, and may be against an old base: it is read afresh.
 */
export function sensitiveReader(o: { diff?: DiffFetcher; git?: typeof gitPrDiff } = {}): SensitiveRead {
  const fetch = o.diff ?? ghDiff, fromGit = o.git ?? gitPrDiff;
  return async (repo, number, head, base) => {
    const org = knownOwner(repo);
    if (org === null) return { error: `the owner of ${repo} is not known` };
    const cached = await cachedOrGit(repo, number, head, base, fetch, fromGit);
    const d = cached.ok && !cached.mergeBase ? await orGit(fetch, fromGit)(repo, number, head, base) : cached;
    if (!d.ok) return d.at ? { diffError: d.error } : { error: d.error };
    if (!d.mergeBase) return { error: "the diff's merge base is not known" };
    const slug = slugOf(repo);
    const unread = (what: string, r: { err: string }) => ({ error: `${what}: ${r.err.trim().replace(/\s+/g, " ").slice(0, 200) || "GitHub gave no answer"}` });
    const files: Record<string, string> = {};
    for (const path of wholeFilesOf(d.text).slice(0, MAX_WHOLE_FILES)) {
      const c = await fileAtHead(repo, slug, head, path);
      if ("err" in c) return unread(path, c);
      files[path] = c.text;
    }
    let runs: WorkflowSteps | null = { runs: [], actions: [] };
    if (splitDiff(d.text).some((f) => mayBeRun(f.path) || mayBeRun(f.oldPath))) {
      const branch = await defaultBranch(slug);
      if ("err" in branch) return unread("the default branch's name", branch);
      // A workflow set left unread counts every script-like path as run by CI.
      const steps = await workflowStepsAt(repo, slug, branch.name);
      if ("err" in steps) return unread("the default branch's workflows", steps);
      runs = steps.steps;
    }
    return { reasons: sensitiveReasons(d.text, org, { files, runs }), mergeBase: d.mergeBase };
  };
}

/** `read`, whose exceptions are `error` too, and which logs why a head gave no answer. */
export async function readLogged(read: SensitiveRead, repo: string, number: number, head: string, base: string): ReturnType<SensitiveRead> {
  const r = await read(repo, number, head, base).catch((e: unknown) => ({ error: `the check failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300) }));
  if (!("reasons" in r)) console.error(`sensitive-content check of ${repo}#${number} at ${head.slice(0, 7)} not read: ${"error" in r ? r.error : r.diffError}`);
  return r;
}

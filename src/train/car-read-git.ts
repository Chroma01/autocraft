// What git says for the read of a failed car: commits with their files and diffs, the source of what failed, and the git dependencies that a
// diff moves. Each question is one process, or one for a bounded batch. Texts are as people wrote them: car-read-text.ts fences them. A diff
// is as long as its author likes: no more is read than there is room for, and of one that is too long the files that failed and the manifests.
import { failReason, type Git } from "../github/git.ts";
import { leafOf, type Seen } from "./car-read-failures.ts";

/** Consecutive changed lines of one file. `isNew`: the commit adds the file. */
export type Hunk = { path: string; text: string; isNew: boolean };
export type Change = {
  sha: string; parents: string[]; author: string; at: string; subject: string; body: string;
  files: { path: string; added: string; deleted: string }[];
  /** Null: not read. */
  hunks: Hunk[] | null;
  /** The diff is too long: `hunks` are those of the closest files alone, or null when these are too long too. */
  partly?: true;
  /** Hunks that keepHunks left out of `hunks`. */
  dropped?: number;
  /** Of the pull request that it merged, where the mirror has it: a merge commit may name only the number. */
  title?: string;
};
/** What a merge commit has that the automatic merge of its parents has not; null: too long to read. */
export type Resolution = Hunk[] | null;
export type Diff = Pick<Change, "hunks" | "partly" | "dropped">;
/** Bytes of diffs that may still be read: of whole ones, and of the closest files of those that are too long. */
export type Room = { whole: { left: number }; close: { left: number } };
export const roomOf = (whole: number): Room => ({ whole: { left: whole }, close: { left: whole / 2 } });

/** Blobs over this size are not compared line by line. */
const BIG = ["-c", "core.bigFileThreshold=4m"];
const PLAIN = ["--no-renames", "--no-ext-diff", "--no-textconv"];
/** Commits whose diffs one process reads, and files of a commit over which its diff is not read. */
const BATCH = 40, FILES_MAX = 1000;
/** Bytes of the diffs that one process gives, and of one commit or pull request. */
const TOGETHER = 8 * 1024 * 1024, ALONE = 4 * 1024 * 1024;
/** Git merges again for each commit asked about. */
const REMERGE_MS = 180_000;

/** The files and hunks of a diff. A line of a file never begins a line of a diff: it has a sign or a space before it. */
export function hunksOf(diff: string): Hunk[] {
  const out: Hunk[] = [];
  let path = "", isNew = false, lines: string[] | null = null;
  const end = () => { if (lines && path) out.push({ path, isNew, text: lines.join("\n") }); lines = null; };
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) { end(); path = ""; isNew = false; }
    else if (line.startsWith("@@")) { end(); lines = [line]; }
    else if (lines) lines.push(line);
    else if (line.startsWith("new file mode ")) isNew = true;
    else if (/^(?:---|\+\+\+) "?[ab]\//.test(line)) path = line.slice(4).replace(/^"?[ab]\//, "").replace(/"?\t?$/, "");
  }
  end();
  return out;
}

/** Commits as `git log` lists them for these arguments, each against its first parent. */
export async function changesOf(git: Git, args: readonly string[]): Promise<Change[]> {
  const words = (await git.must(["log", "-z", "--first-parent", "--diff-merges=first-parent", ...PLAIN, "--numstat", "--format=%H%x00%P%x00%an%x00%cs%x00%s%x00%b", ...args])).split("\0");
  const out: Change[] = [];
  for (let i = 0; i + 5 < words.length;) {
    const [sha, parents, author, at, subject, body] = words.slice(i, i += 6) as [string, string, string, string, string, string];
    const files: Change["files"] = [];
    for (let row; (row = /^\n?(\d+|-)\t(\d+|-)\t([^]+)$/.exec(words[i] ?? "")); i++) files.push({ path: row[3]!, added: row[1]!, deleted: row[2]! });
    out.push({ sha, parents: parents.split(" ").filter(Boolean), author, at, subject, body: body.trim(), files, hunks: null });
  }
  return out;
}

export const literal = (paths: Iterable<string>): string[] => ["--", ...[...paths].map((path) => `:(literal)${path}`)];

/** Null: it is longer than `most` bytes. */
async function outputWithin(git: Git, args: readonly string[], most: number, timeoutMs?: number): Promise<string | null> {
  if (most <= 0) return null;
  const said = await git.git([...BIG, ...args], { maxOut: most, ...(timeoutMs && { timeoutMs }) });
  if (said.over) return null;
  if (said.code !== 0 || said.signal) throw new Error(`git ${args[0]} failed: ${failReason(said)}`);
  return said.stdout;
}

/**
 * The hunks that `git show` gives of each of these commits; null: too long. Commits that are too long together are read in halves. Only git
 * itself begins a line with the mark.
 */
async function shown(git: Git, shas: readonly string[], args: readonly string[], room: { left: number }, paths: readonly string[] | null = null, timeoutMs?: number): Promise<Map<string, Hunk[] | null>> {
  const said = await outputWithin(git, ["show", ...PLAIN, ...args, "--format=%x1e%H", ...shas, ...(paths ? literal(paths) : [])], Math.min(shas.length > 1 ? TOGETHER : ALONE, room.left), timeoutMs);
  if (said !== null) {
    room.left -= said.length;
    const found = new Map(`\n${said}`.split("\n\x1e").slice(1).map((one) => [one.split("\n", 1)[0]!, hunksOf(one)]));
    return new Map(shas.map((sha) => [sha, found.get(sha) ?? []]));
  }
  if (shas.length === 1 || room.left <= 0) return new Map(shas.map((sha) => [sha, null]));
  const half = shas.length >> 1, first = await shown(git, shas.slice(0, half), args, room, paths, timeoutMs);
  return new Map([...first, ...(await shown(git, shas.slice(half), args, room, paths, timeoutMs))]);
}

/**
 * Reads the hunks of these commits. Of those that are too long, change very many files or find no room it reads the files in `close` and the
 * manifests. `onlyClose`: of every commit the files in `close` alone.
 */
export async function readHunks(git: Git, changes: readonly Change[], room: Room, close: ReadonlySet<string>, onlyClose = false): Promise<void> {
  const whole = onlyClose ? [] : changes.filter(({ files }) => files.length <= FILES_MAX);
  for (let at = 0; at < whole.length; at += BATCH) {
    const batch = whole.slice(at, at + BATCH), found = await shown(git, batch.map(({ sha }) => sha), ["--diff-merges=first-parent"], room.whole);
    for (const one of batch) one.hunks = found.get(one.sha)!;
  }
  const rest = changes.filter(({ hunks }) => !hunks);
  for (let at = 0; at < rest.length; at += BATCH) {
    const batch = rest.slice(at, at + BATCH), paths = closest(batch.flatMap(({ files }) => files.map(({ path }) => path)), close, onlyClose);
    const found = paths.length ? await shown(git, batch.map(({ sha }) => sha), ["--diff-merges=first-parent"], room.close, paths) : null;
    for (const one of batch) {
      one.hunks = found ? found.get(one.sha)! : [];
      if (!onlyClose) one.partly = true;
    }
  }
}
const closest = (paths: readonly string[], close: ReadonlySet<string>, only = false): string[] => [...new Set(paths)].filter((path) => close.has(path) || (!only && DEPENDENCIES.test(path) && !LOCK.test(path))).slice(0, 500);

/**
 * Leaves at most `max` hunks in all of these changes together: first those of the files in `close` and of the manifests, then the others,
 * and the lockfiles last. Where not all of a kind fit, each change keeps as many as another, or all that it has.
 */
export function keepHunks(changes: readonly Diff[], close: ReadonlySet<string>, max: number): void {
  if (changes.reduce((sum, { hunks }) => sum + (hunks?.length ?? 0), 0) <= max) return;
  const kindOf = ({ path }: Hunk) => (LOCK.test(path) ? 2 : close.has(path) || DEPENDENCIES.test(path) ? 0 : 1), kept = new Set<Hunk>();
  const kinds = changes.map(({ hunks }) => { const of: Hunk[][] = [[], [], []]; for (const hunk of hunks ?? []) of[kindOf(hunk)]!.push(hunk); return of; });
  for (const kind of [0, 1, 2]) for (const [i, own] of kinds.map((of) => of[kind]!).toSorted((a, b) => a.length - b.length).entries()) {
    for (const hunk of own.slice(0, Math.floor((max - kept.size) / (changes.length - i)))) kept.add(hunk);
  }
  for (const one of changes) {
    const all = one.hunks?.length ?? 0;
    if (one.hunks) one.hunks = one.hunks.filter((hunk) => kept.has(hunk));
    if (one.hunks && one.hunks.length < all) one.dropped = all - one.hunks.length;
  }
}

/** The hunks between two commits, in `paths` only if given; of a diff that is too long those of the files in `close` and of the manifests. */
export async function diffOf(git: Git, range: readonly string[], room: Room, close: ReadonlySet<string>, paths: readonly string[] | null = null): Promise<Diff> {
  const read = async (some: readonly string[] | null, left: { left: number }): Promise<Hunk[] | null> => {
    const said = await outputWithin(git, ["diff", ...PLAIN, ...range, ...(some ? literal(some) : [])], Math.min(ALONE, left.left));
    left.left -= said?.length ?? 0;
    return said === null ? null : hunksOf(said);
  };
  const hunks = await read(paths, room.whole);
  if (hunks) return { hunks };
  const some = closest(paths ?? (await git.must(["diff", "--no-renames", "--name-only", "-z", ...range])).split("\0"), close);
  return { hunks: some.length ? await read(some, room.close) : [], partly: true };
}

/** What each of these merges says differently from an automatic one; null: git could not say. */
export async function resolutionsIn(git: Git, merges: readonly string[], room: Room): Promise<Map<string, Resolution> | null> {
  return merges.length ? shown(git, merges, ["--remerge-diff"], room.whole, null, REMERGE_MS).catch(() => null) : new Map();
}

/** Lockfiles: what they say is in the list of dependencies. */
export const LOCK = /(?:^|\/)(?:Cargo\.lock|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|uv\.lock|poetry\.lock|go\.sum)$/;
export const DEPENDENCIES = /(?:^|\/)(?:Cargo\.(?:toml|lock)|package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|go\.mod|pyproject\.toml|uv\.lock|poetry\.lock|requirements[\w-]*\.txt)$/;
const GITHUB = /github\.com[/:]([\w.-]{1,40})\/([\w.-]{1,100})(.*)$/;

/** A dependency on a repository of GitHub, as `owner/name`, that these hunks move from one commit to another. */
export type Move = { slug: string; from: string; to: string };
export function movesIn(hunks: readonly Hunk[]): Move[] {
  const pins = new Map<string, { "+": Map<string, number>; "-": Map<string, number> }>();
  for (const { path, text } of hunks) {
    if (!DEPENDENCIES.test(path)) continue;
    for (const line of text.split("\n")) {
      const sign = line[0];
      if (sign !== "+" && sign !== "-") continue;
      const [, owner, name = "", rest = ""] = GITHUB.exec(line.slice(0, 1000)) ?? [];
      // A lockfile names the branch or tag that was asked for too, and ends with the commit.
      const sha = owner && (/#([0-9a-f]{40})\b/.exec(rest) ?? /\b([0-9a-f]{40})\b/.exec(rest))?.[1];
      if (!sha) continue;
      const slug = `${owner}/${name.replace(/\.git$/, "")}`.toLowerCase(), own = pins.get(slug) ?? { "+": new Map(), "-": new Map() };
      pins.set(slug, own);
      own[sign].set(sha, (own[sign].get(sha) ?? 0) + 1);
    }
  }
  const most = (all: Map<string, number>) => [...all].toSorted((a, b) => b[1] - a[1])[0]?.[0];
  return [...pins].flatMap(([slug, own]) => { const from = most(own["-"]), to = most(own["+"]); return from && to && from !== to ? [{ slug, from, to }] : []; });
}

export type Source = { path: string; /** The part of the file that matters, with line numbers. */ shown: string; /** The test or function alone. */ own: string; /** Why there is none. */ missing?: string };
/** Characters of the source of one failure; a file that is shorter is shown whole. */
const SOURCE = 14_000, WHOLE = 9000;
const DEFINITION = /^(\s*)(?:(?:pub|export|default|async|static|const|unsafe|private|public|protected|internal|override|final|suspend)(?:\([\w: ]{0,30}\))? +){0,6}(?:fn|def|func|fun|function|class) +\*?(\w+)|^(\s*)(?:export +)?(?:const|let|var) +(\w+) *= *(?:async *)?(?:function\b|\(|\w+ *=>)/;
const DEFINED = `(^|[^A-Za-z0-9_])(fn|def|func|fun|function|test|it|describe)[ ("'\`]+`;
const pad = (line: string) => /^\s*/.exec(line)![0].length;

/** The lines of what begins at line `at` (from 0), with the comments and attributes above it: up to the bracket at its own depth, or as long as lines are deeper. */
function extent(lines: readonly string[], at: number): [from: number, to: number] {
  let from = at, to = at;
  while (from > 0 && /^\s*(?:\/\/|#|\/?\*|@)/.test(lines[from - 1]!)) from--;
  const depth = pad(lines[at]!), last = Math.min(lines.length, at + 400);
  if (/[;}]\s*$/.test(lines[at]!)) return [from, at];
  const closes = lines.slice(at + 1, last).findIndex((line) => pad(line) === depth && /^\s*[})]/.test(line) && !/[{(]\s*$/.test(line));
  if (closes >= 0 && !/^\s*(?:async +)?def /.test(lines[at]!)) return [from, at + 1 + closes];
  for (let i = at + 1; i < last && (!lines[i]!.trim() || pad(lines[i]!) > depth); i++) if (lines[i]!.trim()) to = i;
  return [from, to];
}

/** The part of a file around a line (from 1): the function there, the start of the file and what the function calls in it. */
export function sourceAt(path: string, text: string, line: number): Source {
  const lines = text.split("\n").map((one) => one.slice(0, 300)), at = Math.min(Math.max(0, line - 1), lines.length - 1);
  const numbered = (from: number, to: number) => lines.slice(from, to + 1).map((one, i) => `${from + i + 1}: ${one}`).join("\n");
  const starts = lines.flatMap((one, i) => { const found = DEFINITION.exec(one); return found ? [{ name: found[2] ?? found[4]!, i }] : []; });
  const near = starts.findLast(({ i }) => i <= at), around = near && extent(lines, near.i);
  // The line itself may begin a test that is no function: test("...", () => {.
  const own: [number, number] = around && around[1] >= at ? around : /\(\s*["'`]/.test(lines[at]!) ? extent(lines, at) : [Math.max(0, at - 40), Math.min(lines.length - 1, at + 40)];
  const main = lines.slice(own[0], own[1] + 1).join("\n");
  if (text.length <= WHOLE) return { path, shown: numbered(0, lines.length - 1), own: main };
  const parts: [number, number][] = [own], byName = Map.groupBy(starts, ({ name }) => name), seen = new Set<string>();
  let size = numbered(...own).length;
  const add = (part: [number, number]) => {
    const length = numbered(...part).length;
    if (size + length > SOURCE || parts.some(([from, to]) => part[0] <= to && part[1] >= from)) return;
    parts.push(part);
    size += length;
  };
  add([0, Math.min(own[0] - 1, (starts[0]?.i ?? 60) - 1, 60)].map((one) => Math.max(0, one)) as [number, number]);
  for (let i = 0; i < parts.length && size < SOURCE; i++) for (const name of new Set(lines.slice(parts[i]![0], parts[i]![1] + 1).join("\n").match(/\w+/g))) {
    if (seen.has(name) || (i === 1 && parts[1]![0] === 0)) continue;
    seen.add(name);
    for (const start of byName.get(name)?.slice(0, 3) ?? []) add(extent(lines, start.i));
  }
  return { path, shown: parts.toSorted((a, b) => a[0] - b[0]).map((part) => numbered(...part)).join("\n[...]\n").slice(0, 2 * SOURCE), own: main };
}

/**
 * The source of each failure at `sha`: of a test the place where a file defines its name, else the first place that the log names.
 * `searched`: whether git could look for the names.
 */
export async function sourcesOf(git: Git, sha: string, all: readonly Seen[]): Promise<{ sources: (Source | null)[]; searched: boolean }> {
  const files = new Set((await git.must(["ls-tree", "-r", "-z", "--name-only", sha])).split("\0"));
  const byBase = Map.groupBy(files, (path) => path.slice(path.lastIndexOf("/") + 1));
  // A tool that runs in a folder of the repository names files from there.
  const inTree = (path: string): string[] => { if (files.has(path)) return [path]; const same = (byBase.get(path.slice(path.lastIndexOf("/") + 1)) ?? []).filter((one) => one.endsWith(`/${path}`)); return same.length === 1 ? same : []; };
  const leaves = [...new Set(all.flatMap(({ test }) => (test === null || /^\S+: (?:error|not formatted)/.test(test) ? [] : [leafOf(test).slice(0, 200)])))].filter((leaf) => leaf.length > 2);
  const defined = new Map<string, { path: string; line: number }[]>();
  let searched = true;
  if (leaves.length) {
    const said = await git.git(["grep", "-I", "-z", "-n", "-o", "-E", ...leaves.flatMap((leaf) => ["-e", `${DEFINED}${leaf.replace(/[.[\]{}()\\*+?^$|]/g, "\\$&")}([^A-Za-z0-9_]|$)`]), sha]);
    // Git ends with 1 when it finds nothing.
    searched = !said.signal && said.code <= 1;
    for (const row of said.stdout.split("\n")) {
      const [at = "", line = "", text = ""] = row.split("\0");
      const leaf = leaves.find((one) => text.endsWith(one) || text.slice(0, -1).endsWith(one)), own = leaf === undefined ? null : defined.get(leaf) ?? [];
      if (own) defined.set(leaf!, own), own.push({ path: at.slice(sha.length + 1), line: Number(line) });
    }
  }
  const read = new Map<string, ReturnType<Git["file"]>>();
  const fileOf = (path: string) => read.get(path) ?? read.set(path, git.file(sha, path)).get(path)!;
  const sources = await Promise.all(all.map(async ({ test, places }) => {
    const named = places.flatMap(({ file, line }) => inTree(file).map((path) => ({ path, line }))), hits = test === null ? [] : defined.get(leafOf(test).slice(0, 200)) ?? [];
    const words = test?.split(/\W+/) ?? [], fits = (path: string) => words.filter((word) => word.length > 2 && path.includes(word)).length;
    const hit = hits.find(({ path }) => named.some((place) => place.path === path)) ?? (test && !named.length ? hits.toSorted((a, b) => fits(b.path) - fits(a.path))[0] : undefined);
    const place = hit ?? named[0], file = place && await fileOf(place.path);
    if (!file) return null;
    return file.ok ? sourceAt(place.path, file.content, place.line ?? 1) : { path: place.path, shown: "", own: "", missing: file.reason };
  }));
  return { sources, searched };
}

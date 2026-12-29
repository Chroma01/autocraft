// What failed in the jobs of a car, by the names that src/train reads from a log (logs.ts failureOf), each with what its log says of it and
// the places it names. A log is untrusted in its size and shape too: a line is cut before a regular expression sees it, and the work for one
// name does not grow with how often the log repeats it.
import { posix } from "node:path";
import { repoPath } from "../core/failure-locations.ts";
import { pacer, type Pace } from "../loop-sections.ts";
import { scrub } from "../runner/scrub.ts";
import { plain } from "./car-logs.ts";
import { buildErrors } from "./logs.ts";

/** A failed attempt of a check. `names`: what failed in it, empty when the log names nothing. `log`: of its failed steps (`cut`: only their end), or why there is none. */
export type FailedJob = { check: string; attempt: number; state: string; names: string[]; log: { text: string; cut?: boolean } | { missing: string }; startedAt: number | null; endedAt: number | null };
export type Place = { file: string; line: number | null };
/** `jobs`: the attempts that show it. `check`: of the first. */
export type Seen = { check: string; test: string | null; checks: string[]; jobs: string[]; text: string; places: Place[] };

/** Failures that are asked about. A car that breaks more of them has few causes, and these show them. */
export const FAILURES_MAX = 60;
/** Characters of all the failures' texts together, and of one at most and at least. */
const TEXTS = 40_000, TEXT_MAX = 2600, TEXT_MIN = 500;
/** Characters of a line that are looked at for what it is, and that are read of the lines of one failure together: the two values of an assertion can be long. */
const HEAD = 500, OWN = 100_000;
/** Characters of one credential at most. */
const SECRET = 4000;
const LINE_CUT = " [the rest of this line is cut]";
/** Mentions of one name that are compared, and lines after each. */
const MENTIONS = 20, BLOCK = 80;
/** Errors of a build that are looked at in one log. */
const ERRORS = 5000;
/** Lines after which the event loop may turn. */
const PACED = 1000;
const BARE_LINES = 60, BARE_CHARS = 1500;

/** Where the output of one test ends: a result line of the runner, or the head of the next part. */
const END = /^\s*(?:(?:TRY \d+ )?[A-Z][A-Z+ -]{2,20} +\[ *[\d.]+m?s\]|(?:-{3,}|={3,}|_{3,}|─{3,})(?: |$)|failures:$|test result:|test \S+ \.\.\. |[✖✔▶✓✗×●] |##\[|Summary \[|Cancelling )/;
const PANIC = /\bpanicked at /, SAYS = /\b(?:assert\w*|expected|actual|left:|right:|\w*(?:Error|Exception))\b/;
const NOISE = /RUST_BACKTRACE|^\s*stack backtrace:\s*$|^\s*$/;
const BUILD_ERROR = /^\s*(?:error(?:\[\w+\])?: |Diff in |[^\s(:]+(?::|\()\d+[,:]\d+\)?(?: -|:) error )/;

/** What a test is called in its own file. */
export const leafOf = (name: string): string => (/^[\w:]+$/.test(name) ? name.split("::").at(-1)! : name.replace(/^\S+: /, "").split(" > ").at(-1)!).trim();
/** The file that a name begins with, as node:test's and those of a build's errors do. */
const fileIn = (name: string): string | null => repoPath(/^(\S+?): /.exec(name)?.[1] ?? "");

const linesOf = (text: string): string[] => plain(text).split("\n").map((line) => line.slice(0, OWN + 1));

/**
 * At most the first `max` characters, without credentials. They are looked for before the text is cut, since one that was cut does not
 * look like one: the word that the end cuts goes, or as much of it as a credential may have.
 */
export function clean(text: string, max: number, rest: string): string {
  if (text.length <= max) return scrub(text);
  const some = scrub(text.slice(0, max)), word = Math.max(some.lastIndexOf(" "), some.lastIndexOf("\n"));
  return `${some.slice(0, Math.max(word, some.length - SECRET, 0))}${rest}`;
}
/** What a log or GitHub calls a test or a job. */
export const cleanName = (name: string): string => clean(name, 2000, "…");

/** These lines without credentials. Long ones share what the others leave, so that none takes the room of those after it. */
function cleanLines(lines: readonly string[]): string {
  const long = lines.filter((line) => line.length > HEAD).length, max = Math.max(HEAD, Math.floor((OWN - (lines.length - long) * HEAD) / Math.max(1, long)));
  return scrub(lines.map((line) => (line.length > max ? clean(line, max, LINE_CUT) : line)).join("\n"));
}

/** A long text keeps its start and its end; of an assertion's two values it keeps the part around their first difference. */
export function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  const lines = text.split("\n"), left = lines.findIndex((line) => /^\s*left: /.test(line)), right = lines.findIndex((line, i) => i > left && /^\s*right: /.test(line));
  const cut = (all: string, room: number) => (all.length <= room ? all : `${all.slice(0, Math.floor(room * 0.7))}\n[...]\n${all.slice(all.length - Math.floor(room * 0.3))}`);
  if (left < 0 || right < 0) return cut(text, max);
  const [a, b] = [lines.slice(left, right).join("\n"), lines.slice(right).join("\n")].map((value) => value.replace(/^\s*(?:left|right): /, "")) as [string, string];
  let at = 0;
  while (at < a.length && a[at] === b[at]) at++;
  const room = Math.floor(max * 0.35), from = Math.max(0, at - Math.floor(room / 3));
  const near = (value: string) => `${from > 0 ? `${value.slice(0, 100)} [...] ` : ""}${value.slice(from, from + room)}${value.length > from + room ? " [...]" : ""}`;
  const where = a !== b ? `both are cut around their first difference, at character ${at}` : "both are the same as far as they were read";
  return `${cut(lines.slice(0, left).join("\n"), Math.floor(max * 0.25))}\n left (length ${a.length}): ${near(a)}\nright (length ${b.length}): ${near(b)}\n(${where})`;
}

/** The lines that begin at `from`, up to where the runner goes on. */
function block(lines: readonly string[], from: number): string[] {
  let to = from + 1;
  while (to < lines.length && to < from + BLOCK && !END.test(lines[to]!.slice(0, HEAD))) to++;
  return lines.slice(from, to);
}

/** What the log says of each of these tests: the part under a line with its name that looks most like the failure. */
async function blocksOf(lines: readonly string[], names: readonly string[], pace: Pace): Promise<Map<string, string[]>> {
  // Each line is taken apart once. The longest word of a name leads to the names that have it.
  const byWord = Map.groupBy(names.map((name) => ({ name, leaf: leafOf(name) })), ({ leaf }) => (leaf.match(/\w+/g) ?? []).toSorted((a, b) => b.length - a.length)[0] ?? "");
  const best = new Map<string, { score: number; lines: string[] }>(), mentions = new Map<string, number>();
  for (const [i, line] of lines.entries()) {
    if (i % PACED === 0) await pace();
    const head = line.slice(0, HEAD);
    for (const word of new Set(head.match(/\w+/g))) for (const { name, leaf } of byWord.get(word) ?? []) {
      const times = mentions.get(name) ?? 0;
      if (times >= MENTIONS || !head.includes(leaf)) continue;
      mentions.set(name, times + 1);
      const under = block(lines, i), whole = head.includes(name) ? 0.5 : 0;
      const panic = under.findIndex((one) => PANIC.test(one.slice(0, HEAD)));
      // The first panic is the test's own, except where the line that names it is only near.
      const score = whole + (panic >= 0 ? 3 : under.some((one) => SAYS.test(one.slice(0, HEAD))) ? 2 : under.length > 1 ? 1 : 0);
      if (score > (best.get(name)?.score ?? -1)) best.set(name, { score, lines: panic > 0 ? under.slice(panic) : under });
    }
  }
  return new Map([...best].map(([name, one]) => [name, one.lines]));
}

/** The errors of a build with these names, as compilers and formatters print them. */
async function errorsOf(lines: readonly string[], names: ReadonlySet<string>, pace: Pace): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>(), isHead = (line: string) => BUILD_ERROR.test(line.slice(0, HEAD));
  const heads: number[] = [];
  for (let i = 0; i < lines.length && heads.length < ERRORS; i++) {
    if (i % PACED === 0) await pace();
    if (isHead(lines[i]!)) heads.push(i);
  }
  for (const [i, at] of heads.entries()) {
    if (i % 50 === 0) await pace();
    const end = lines.slice(at + 1, at + 40).findIndex((line) => !line.trim() || isHead(line) || /^\s*warning(?:\[|:)/.test(line));
    const own = lines.slice(at, end < 0 ? at + 40 : at + 1 + end);
    for (const name of buildErrors(own.slice(0, 8).map((line) => line.slice(0, HEAD)).join("\n"))) if (names.has(name) && !found.has(name)) found.set(name, own);
  }
  return found;
}

/** `gate: failure`, `"result": "failure"`, `gate=failure`: how a job was found to have ended. */
const ENDED = /^\W*(\w[\w.-]*)"?\s*[:=]\s*"?(\w+)"?,?$/, HOW = /^(?:result|conclusion|outcome|status)$/i;
/**
 * Whether a job without a failure of its own only says how the jobs before it ended: it names jobs that failed, all of them are among these
 * failures and had ended when it began, and its one error is its exit code. What names something else may be a failure that nobody else shows.
 */
export function onlyRepeats(job: FailedJob, jobs: readonly FailedJob[]): boolean {
  if (job.names.length || !("text" in job.log) || job.startedAt === null) return false;
  const lines = linesOf(job.log.text).map((line) => line.slice(0, HEAD).trim());
  if (lines.some((line) => line.startsWith("##[error]") && !/^##\[error\]Process completed with exit code \d+\.?$/.test(line))) return false;
  if (lines.some((line) => /\bfailure\b/.test(line) && !ENDED.test(line))) return false;
  const named = new Set(lines.flatMap((line) => { const [, name = "", how] = ENDED.exec(line) ?? []; return how === "failure" && !HOW.test(name) ? [name] : []; }));
  // A job of a called workflow has the caller's name first.
  const before = jobs.filter((one) => one !== job && one.endedAt !== null && one.endedAt <= job.startedAt!).map(({ check }) => check);
  return named.size > 0 && [...named].every((name) => before.some((check) => check === name || check.startsWith(`${name} / `) || check.startsWith(`${name} (`)));
}

/** The end of a log is the runner's own clean-up: what failed stands before its first error line. */
function bareText(lines: readonly string[]): string {
  const at = lines.findIndex((line) => line.startsWith("##[error]")), end = at < 0 ? lines.length : at + 3;
  return cleanLines(lines.slice(Math.max(0, end - 3 - BARE_LINES), end)).split("\n").filter((line) => line.trim() && !/^##\[(?:end)?group/.test(line)).map((line) => (line.length > 300 ? `${line.slice(0, 300)} [...]` : line)).join("\n").slice(-BARE_CHARS);
}

/** The places that these lines name, first named first. `x/../` is how Rust names a file that another one mounts. */
export function placesIn(lines: readonly string[]): Place[] {
  const found = new Map<string, Place>();
  for (const line of lines) {
    for (const word of line.slice(0, HEAD).split(/[\s'"`(),;<>[\]{}|]+/)) {
      const [, path, at] = /^(?:file:\/\/)?((?:[A-Za-z]:)?[^:]+\.\w{1,8})(?::(\d{1,7}))?(?::\d+)?:?$/.exec(word) ?? [];
      const file = path && repoPath(posix.normalize(path.replaceAll("\\", "/")));
      if (file && !found.has(file)) found.set(file, { file, line: at ? Number(at) : null });
    }
  }
  return [...found.values()];
}

const isCut = (jobs: readonly FailedJob[]): boolean => jobs.some(({ log }) => "cut" in log && log.cut);

/** Every failure of these jobs once, with the jobs that show it; and the names of those over FAILURES_MAX. Each job's first ones come first, so that no job hides another's. */
export async function failuresOf(jobs: readonly FailedJob[], pace: Pace = pacer()): Promise<{ seen: Seen[]; more: string[] }> {
  const all = new Map<string, { test: string | null; at: number; jobs: FailedJob[] }>();
  for (const job of jobs) for (const [at, test] of (job.names.length ? job.names : [null]).entries()) {
    const key = test === null ? `\n${job.check}` : test, had = all.get(key);
    if (had) had.jobs.push(job);
    else all.set(key, { test, at, jobs: [job] });
  }
  const order = [...all.values()].toSorted((a, b) => a.at - b.at), asked = order.slice(0, FAILURES_MAX);
  const max = Math.max(TEXT_MIN, Math.min(TEXT_MAX, Math.floor(TEXTS / Math.max(1, asked.length))));
  const said = new Map<string, string[]>(), bare = new Map<FailedJob, string>();
  for (const job of jobs) {
    if (!("text" in job.log)) continue;
    await pace();
    const lines = linesOf(job.log.text), open = asked.filter((one) => one.test !== null && one.jobs.includes(job) && !said.has(one.test)).map((one) => one.test!);
    if (!job.names.length) bare.set(job, bareText(lines));
    if (!open.length) continue;
    const errors = await errorsOf(lines, new Set(open), pace);
    for (const [name, text] of [...errors, ...await blocksOf(lines, open.filter((name) => !errors.has(name)), pace)]) said.set(name, text);
  }
  const textOf = (one: (typeof order)[number]): string => {
    const own = one.test === null ? one.jobs.map((job) => bare.get(job)).find(Boolean) : cleanLines((said.get(one.test) ?? []).filter((line) => !NOISE.test(line.slice(0, HEAD))));
    if (own?.trim()) return `${shorten(own, max).toWellFormed().trim()}${one.test === null && isCut(one.jobs) ? "\n[this log is too long: only its end was read]" : ""}`;
    const missing = one.jobs.flatMap(({ log }) => ("missing" in log ? [log.missing] : []));
    return missing.length === one.jobs.length ? `(log not available: ${clean(missing[0]!, 300, "…")})` : isCut(one.jobs) ? "(the log is too long: its end, which was read, says nothing more)" : "(the log says nothing more)";
  };
  const seen: Seen[] = [];
  for (const one of asked) {
    const file = one.test === null ? null : fileIn(one.test), lines = one.test === null ? [] : said.get(one.test) ?? [];
    const places = placesIn(lines);
    seen.push({
      check: one.jobs[0]!.check, test: one.test, checks: [...new Set(one.jobs.map(({ check }) => check))], jobs: one.jobs.map((job) => `${job.check} (attempt ${job.attempt}, ${job.state})`), text: textOf(one),
      places: file ? [places.find((place) => place.file === file) ?? { file, line: null }, ...places.filter((place) => place.file !== file)] : places,
    });
    await pace();
  }
  return { seen, more: order.slice(FAILURES_MAX).map((one) => one.test ?? one.jobs[0]!.check) };
}

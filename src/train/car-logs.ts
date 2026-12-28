// What the output of a car check says failed. The formatter runs alone on the files, so its word is proof. The lint and the tests run code of
// the pull requests, which can write anything into their output: what they name is a lead for the diagnosis and proves nothing. What does
// not parse is no failure. The output is hostile in its size and shape too, so all work here is linear in it. What it says is quoted in
// public comments: no escape codes, credentials or paths of the pod go on from here.
import { repoPath } from "../core/failure-locations.ts";
import { scrub } from "../runner/scrub.ts";
import type { TestFile, TestName } from "./car-tests.ts";
import type { CarChecked } from "./types.ts";

type Failed = CarChecked["failed"][number];
const TEXT_CHARS = 1000;
/** Lines of one failure that are read, characters of a line, and failures of a step. */
const BLOCK_LINES = 500, LINE_CHARS = 1000, FOUND_MAX = 500;
/** Terminal codes: colours and cursor moves, titles and links, and those of one letter. */
const ESCAPES = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[\]PX^_][^\x07\x1b\n]*(?:\x07|\x1b\\)?|\x1b[ -/]*[0-~]/g;
/** Other control characters but tab and newline, and those that turn the direction of text. */
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
/** The checkout in the pod: a step that shares the CI runners' cache works at their path (src/build/pods.ts ciCheckout). */
const CHECKOUT = /(?<![\w./-])(?:file:\/\/)?\/(?:src|home\/runner\/_?work\/[^/\s]+\/[^/\s]+)\/(?=[\w.])/g;
/** Where Cargo unpacks the source of a dependency: what follows begins with its name and version. */
const DEPENDENCY = /(?<![\w./-])\/cache\/cargo\/(?:registry\/src\/[^/\s]+|git\/checkouts\/[^/\s]+\/[^/\s]+)\//g;
const POD_PATH = /(?<![\w./-])(?:file:\/\/)?\/(?:cache|home|meta|opt|out|pristine|root|run|rustc|src|target|tmp|usr|var)(?:\/[^\s'"`,;:()<>[\]{}|]*)?(?![\w.-])/g;

/** Without what a terminal would do with it. */
export const plain = (text: string): string => text.replace(ESCAPES, "").replace(CONTROLS, "");
const linesOf = (log: string): string[] => plain(log).split("\n").map((line) => line.slice(0, LINE_CHARS));
/** The same of a tool that ran in the checkout, with its paths as the repository has them. */
const toolLinesOf = (log: string): string[] => linesOf(log).map((line) => line.replace(CHECKOUT, ""));
/** Of a path outside the checkout only the name is left. */
const podless = (text: string): string => text.replace(DEPENDENCY, "").replace(POD_PATH, (path) => `…/${path.replace(/\/+$/, "").split("/").at(-1)}`);
/** Credentials are looked for in more than is shown, since one that was cut does not look like one. */
const textOf = (lines: readonly string[], said = podless): string => scrub(said(lines.join("\n").trim().slice(0, 4 * TEXT_CHARS))).slice(0, TEXT_CHARS).toWellFormed().trimEnd();
/** The lines from `from` to the next one that `ends`. */
function blockAt(lines: readonly string[], from: number, ends: (line: string) => boolean): string[] {
  let to = from + 1;
  while (to < lines.length && to < from + BLOCK_LINES && !ends(lines[to]!)) to++;
  return lines.slice(from, to);
}

/** The formatter step's differences (src/task/lint/format.ts), one for each file it was given. A line of a file never begins a line of it. */
export function fmtFailures(diff: string, asked: ReadonlySet<string>): Failed[] {
  const lines = linesOf(diff), files = new Map<string, Failed>();
  for (const [i, line] of lines.entries()) {
    const [, file = "", formatted] = /^diff -uN a\/(\S+) b\/(\S+)$/.exec(line) ?? [];
    if (!file || file !== formatted || !asked.has(file) || files.has(file)) continue;
    const block = blockAt(lines, i, (next) => next.startsWith("diff ")), hunk = block.findIndex((one) => one.startsWith("@@ "));
    const start = /^@@ -(\d+)/.exec(block[hunk] ?? "")?.[1], change = block.slice(hunk + 1).findIndex((one) => /^[-+]/.test(one));
    files.set(file, { step: "fmt", file, line: start ? Number(start) + Math.max(0, change) : null, name: "rustfmt", text: textOf(block.slice(Math.max(0, hunk)), String) });
  }
  return [...files.values()];
}

/** The errors of rustc, clippy and cargo. `file` is null for one that names no place in the repository. */
function* errorsIn(log: string): Generator<{ file: string | null; at: string; name: string; message: string; block: string[] }> {
  const lines = toolLinesOf(log);
  for (const [i, line] of lines.entries()) {
    const [head, code, message = ""] = /^error(?:\[(E\d+)\])?: (.*)$/.exec(line) ?? [];
    if (!head) continue;
    const block = blockAt(lines, i, (next) => /^(?:error|warning)(?:\[|:)|^\s+(?:Checking|Compiling|Finished|Building|Blocking)\s/.test(next));
    const [, path = "", at = ""] = block.map((one) => /^\s*-->\s+(\S+?):(\d+):\d+\s*$/.exec(one)).find(Boolean) ?? [];
    const file = repoPath(path);
    if (!file) { yield { file: null, at, name: "", message, block }; continue; }
    const said = (pattern: RegExp) => block.map((one) => pattern.exec(one)?.[1]).find(Boolean);
    const clippy = said(/^\s*= help: for further information visit https:\/\/rust-lang\.github\.io\/rust-clippy\/[\w.-]+\/index\.html#(\w+)$/);
    const lint = clippy ? `clippy::${clippy}` : said(/^\s*= note: `-D ([\w:-]+)` implied by/)?.replaceAll("-", "_");
    const name = code ?? lint ?? scrub(podless(message)).slice(0, 80).toWellFormed();
    yield { file, at, name, message, block };
  }
}

/** Those that name a place in the repository. An error is in the log once for each target that has it. */
export function lintFailures(log: string): Failed[] {
  const found = new Map<string, Failed>();
  for (const { file, at, name, message, block } of errorsIn(log)) {
    if (!file) continue;
    if (found.size >= FOUND_MAX) break;
    const key = `${file}:${at}:${message}`;
    if (!found.has(key)) found.set(key, { step: "lint", file, line: Number(at), name, text: textOf(block) });
  }
  return [...found.values()];
}
/** The same error on another commit reads the same, wherever in the file it is. */
const errorOf = ({ file, name }: Pick<Failed, "file" | "name">) => `${file}: ${name}`;
/**
 * What the lint found on a commit, against what it finds on the commit below: whether an error is new. Null: nobody can tell. An error that
 * is only below may have stopped a crate there before the lint saw the rest of it and what depends on it, and that would look new here.
 */
export function newErrors(log: string, below: string): ((one: Failed) => boolean) | null {
  const all = (text: string) => new Set([...errorsIn(text)].map((one) => (one.file ? errorOf(one) : one.message.replace(/ due to .*/, ""))));
  const there = all(below), here = all(log);
  return there.size && [...there].every((one) => here.has(one)) ? (one) => !there.has(errorOf(one)) : null;
}

/** nextest right-aligns the status to 12 characters and indents what a test printed by 4, so what a test prints does not read as a result. */
const STATUS = /^( *)(TRY 2 [A-Z+]+) +\[[^\]]*\] +\([^)]*\) +(\S+) (\S+)$/;
const statusOf = (line: string): { status: string; binary: string; test: string } | null => {
  const [, pad = "", status = "", binary = "", test = ""] = STATUS.exec(line) ?? [];
  return status && pad.length + status.length === 12 ? { status: status.slice(6), binary, test } : null;
};
/** A test that ran out of time or was killed says more about the pod than about the test. */
const FAILS = new Set(["FAIL", "FL+LK", "ABRT", "SEGV", "BUS", "ILL", "FPE", "TRAP", "SYS"]);

/** `test`: by what it is run again, null where that is no plain name. It goes no further than the check. */
export type TestFailure = Failed & { test: TestName | null };
/** Longer than any name that a person gives, and short enough for all of them to fit into one argument. */
const NAME_CHARS = 300;

/** nextest: the tests that failed in both of their tries, from the list after its summary. `file` is null where the name alone leaves a doubt. */
export function testFailures(log: string, files: readonly TestFile[]): TestFailure[] {
  const all = toolLinesOf(log), lines = all.slice(all.findIndex((line) => /^ {5}Summary \[/.test(line)) + 1);
  if (lines.length === all.length) return [];
  const tests = files.map((one) => ({ ...one, any: new RegExp(`^(?:${one.match.join("|")})`), direct: new RegExp(`^(?:${one.match.join("|")})[^:]*$`) }));
  const found: TestFailure[] = [];
  for (let i = 0; i < lines.length && found.length < FOUND_MAX; i++) {
    const said = statusOf(lines[i]!);
    if (!said || !FAILS.has(said.status)) continue;
    const binary = said.binary.includes("/") ? said.binary.split("::")[0] : said.binary;
    const block = blockAt(lines, i, (next) => statusOf(next) !== null || next === "error: test run failed").slice(1).map((one) => one.replace(/^ {4}/, ""));
    const panics = block.map((one) => /panicked at (\S+?\.rs):(\d+):\d+/.exec(one));
    const may = tests.filter((one) => one.binary === binary && one.any.test(said.test)), only = new Set(may.map((one) => one.file)).size === 1 ? may.find((one) => one.sure && one.direct.test(said.test)) : undefined;
    const place = panics.find((one) => one && may.some(({ file }) => file === repoPath(one[1]!)));
    const file = place ? repoPath(place[1]!) : only?.file ?? null;
    const panic = panics.findIndex(Boolean), from = panic < 0 ? block.findIndex((one) => /^ {2}stderr ─/.test(one)) + 1 : panic;
    found.push({ step: "tests", file, line: place ? Number(place[2]) : null, name: podless(`${said.binary} ${said.test}`), text: textOf(block.slice(from)), test: isName(said.test) && may[0] ? { pkg: may[0].pkg, binary: may[0].binary, name: said.test } : null });
  }
  return found;
}
const isName = (test: string) => test.length <= NAME_CHARS && /^\w+(?:::\w+)*$/.test(test);

/** nextest without second tries: what it prints of each test, as it ends or takes long. */
const ONCE = /^( *)([A-Z0-9+-]+) +\[[^\]]*\] +\([^)]*\) +(\S+) (\S+)$/;
/** A test that leaks a handle has passed. One that is slow has another line when it ends. */
const FINE = new Set(["PASS", "LEAK", "SLOW"]);
/** By `testKey`: the tests that it names, and those of them that passed, in each binary of the package that has one of that name. */
export function resultsOf(log: string): { seen: ReadonlySet<string>; passed: ReadonlySet<string> } {
  const all = Map.groupBy(toolLinesOf(log).flatMap((line) => {
    const [, pad = "", status = "", binary = "", name = ""] = ONCE.exec(line) ?? [];
    return status && pad.length + status.length === 12 ? [{ status, key: testKey({ binary: binary.includes("/") ? binary.split("::")[0]! : binary, name }) }] : [];
  }), ({ key }) => key);
  const isPassed = (lines: { status: string }[]) => lines.every(({ status }) => FINE.has(status)) && lines.some(({ status }) => status !== "SLOW");
  return { seen: new Set(all.keys()), passed: new Set([...all].flatMap(([key, lines]) => (isPassed(lines) ? [key] : []))) };
}
export const testKey = ({ binary, name }: Pick<TestName, "binary" | "name">): string => `${binary} ${name}`;

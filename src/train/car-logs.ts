// What the output of a car check says failed. The formatter runs alone on the files, so its word is proof. The lint and the tests run code of
// the pull requests, which can write anything into their output: what they name is a lead for the diagnosis and proves nothing. What does
// not parse is no failure. The output is hostile in its size and shape too, so all work here is linear in it.
import { repoPath } from "../core/failure-locations.ts";
import type { TestFile } from "./car-tests.ts";
import type { CarChecked } from "./types.ts";

type Failed = CarChecked["failed"][number];
const TEXT_CHARS = 1000;
/** Lines of one failure that are read, characters of a line, and failures of a step. */
const BLOCK_LINES = 500, LINE_CHARS = 1000, FOUND_MAX = 500;
const COLOURS = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

const linesOf = (log: string): string[] => log.replace(COLOURS, "").split(/\r?\n/).map((line) => line.slice(0, LINE_CHARS));
const textOf = (lines: readonly string[]): string => lines.join("\n").trim().slice(0, TEXT_CHARS).trimEnd();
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
    files.set(file, { step: "fmt", file, line: start ? Number(start) + Math.max(0, change) : null, name: "rustfmt", text: textOf(block.slice(Math.max(0, hunk))) });
  }
  return [...files.values()];
}

/** rustc's and clippy's errors that name a place in the repository. An error is in the log once for each target that has it. */
export function lintFailures(log: string): Failed[] {
  const lines = linesOf(log), found = new Map<string, Failed>();
  for (const [i, line] of lines.entries()) {
    const [head, code, message = ""] = /^error(?:\[(E\d+)\])?: (.*)$/.exec(line) ?? [];
    if (!head) continue;
    if (found.size >= FOUND_MAX) break;
    const block = blockAt(lines, i, (next) => /^(?:error|warning)(?:\[|:)|^\s+(?:Checking|Compiling|Finished|Building|Blocking)\s/.test(next));
    const [, path = "", at] = block.map((one) => /^\s*-->\s+(\S+?):(\d+):\d+\s*$/.exec(one)).find(Boolean) ?? [];
    const file = repoPath(path);
    if (!file) continue;
    const said = (pattern: RegExp) => block.map((one) => pattern.exec(one)?.[1]).find(Boolean);
    const clippy = said(/^\s*= help: for further information visit https:\/\/rust-lang\.github\.io\/rust-clippy\/[\w.-]+\/index\.html#(\w+)$/);
    const lint = clippy ? `clippy::${clippy}` : said(/^\s*= note: `-D ([\w:-]+)` implied by/)?.replaceAll("-", "_");
    const name = code ?? lint ?? message.slice(0, 80);
    const key = `${file}:${at}:${message}`;
    if (!found.has(key)) found.set(key, { step: "lint", file, line: Number(at), name, text: textOf(block) });
  }
  return [...found.values()];
}

/** nextest right-aligns the status to 12 characters and indents what a test printed by 4, so what a test prints does not read as a result. */
const STATUS = /^( *)(TRY 2 [A-Z+]+) +\[[^\]]*\] +\([^)]*\) +(\S+) (\S+)$/;
const statusOf = (line: string): { status: string; binary: string; test: string } | null => {
  const [, pad = "", status = "", binary = "", test = ""] = STATUS.exec(line) ?? [];
  return status && pad.length + status.length === 12 ? { status: status.slice(6), binary, test } : null;
};
/** A test that ran out of time or was killed says more about the pod than about the test. */
const FAILS = new Set(["FAIL", "FL+LK", "ABRT", "SEGV", "BUS", "ILL", "FPE", "TRAP", "SYS"]);

/** nextest: the tests that failed in both of their tries, from the list after its summary. `file` is null where the name alone leaves a doubt. */
export function testFailures(log: string, files: readonly TestFile[]): Failed[] {
  const all = linesOf(log), lines = all.slice(all.findIndex((line) => /^ {5}Summary \[/.test(line)) + 1);
  if (lines.length === all.length) return [];
  const tests = files.map((one) => ({ ...one, any: new RegExp(`^(?:${one.match.join("|")})`), direct: new RegExp(`^(?:${one.match.join("|")})[^:]*$`) }));
  const found: Failed[] = [];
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
    found.push({ step: "tests", file, line: place ? Number(place[2]) : null, name: said.test, text: textOf(block.slice(from)) });
  }
  return found;
}

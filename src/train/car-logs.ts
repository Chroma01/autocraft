// What the logs of a car check say failed. The code under test writes parts of them, so a line counts only in the form and place that the
// tool itself gives it, and what does not parse is no failure.
import { stripVTControlCharacters } from "node:util";
import { repoPath } from "../core/failure-locations.ts";
import type { TestFile } from "./car-tests.ts";
import type { CarChecked } from "./types.ts";

type Failed = CarChecked["failed"][number];
const TEXT_CHARS = 1000;

const linesOf = (log: string): string[] => stripVTControlCharacters(log).split(/\r?\n/);
const textOf = (lines: readonly string[]): string => lines.join("\n").trim().slice(0, TEXT_CHARS).trimEnd();
/** A path below the pod's checkout (src/build/pods.ts ciCheckout), which rustfmt names in full. */
const own = (path: string): string | null => repoPath(path.replace(/^(?:\/src|\/home\/runner\/_work\/[^/]+\/[^/]+)\//, ""));
/** The lines from `from` to the next one that `ends`. */
const blockAt = (lines: readonly string[], from: number, ends: (line: string) => boolean): string[] => {
  const to = lines.findIndex((line, i) => i > from && ends(line));
  return lines.slice(from, to < 0 ? undefined : to);
};

/** `cargo fmt --check`: the first difference of each file. */
export function fmtFailures(log: string): Failed[] {
  const lines = linesOf(log), files = new Map<string, Failed>();
  for (const [i, line] of lines.entries()) {
    const [, path = "", a, b] = /^Diff in (.+?)(?::(\d+):?| at line (\d+):)$/.exec(line) ?? [];
    const file = own(path);
    if (file && !files.has(file)) files.set(file, { step: "fmt", file, line: Number(a ?? b), name: "rustfmt", text: textOf(blockAt(lines, i, (next) => next.startsWith("Diff in "))) });
  }
  return [...files.values()];
}

/** rustc's and clippy's errors that name a place in the repository. An error is in the log once for each target that has it. */
export function lintFailures(log: string): Failed[] {
  const lines = linesOf(log), found = new Map<string, Failed>();
  for (const [i, line] of lines.entries()) {
    const [head, code, message = ""] = /^error(?:\[(E\d+)\])?: (.*)$/.exec(line) ?? [];
    if (!head) continue;
    const block = blockAt(lines, i, (next) => /^(?:error|warning)(?:\[|:)|^\s+(?:Checking|Compiling|Finished|Building|Blocking)\s/.test(next));
    const [, path = "", at] = block.map((one) => /^\s*-->\s+(\S+?):(\d+):\d+\s*$/.exec(one)).find(Boolean) ?? [];
    const file = own(path);
    if (!file) continue;
    const text = block.join("\n");
    const lint = /`-D ([\w:-]+)` implied by/.exec(text)?.[1]?.replaceAll("-", "_") ?? /rust-clippy\/\S*#(\w+)/.exec(text)?.[1]?.replace(/^/, "clippy::");
    const name = code ?? lint ?? message.slice(0, 80);
    const key = `${file}:${at}:${message}`;
    if (!found.has(key)) found.set(key, { step: "lint", file, line: Number(at), name, text: textOf(block) });
  }
  return [...found.values()];
}

/** nextest right-aligns the status to 12 characters and indents what a test printed by 4, so a test cannot print a line like this one. */
const STATUS = /^( *)(TRY 2 [A-Z+]+) +\[[^\]]*\] +\([^)]*\) +(\S+) (\S+)$/;
const statusOf = (line: string): { status: string; binary: string; test: string } | null => {
  const [, pad = "", status = "", binary = "", test = ""] = STATUS.exec(line) ?? [];
  return status && pad.length + status.length === 12 ? { status: status.slice(6), binary, test } : null;
};
/** A test that ran out of time or was killed says more about the pod than about the test. */
const FAILS = new Set(["FAIL", "FL+LK", "ABRT", "SEGV", "BUS", "ILL", "FPE", "TRAP", "SYS"]);

/** nextest: the tests that failed in both of their tries, from the list after its summary. */
export function testFailures(log: string, files: readonly TestFile[]): Failed[] {
  const all = linesOf(log), lines = all.slice(all.findIndex((line) => /^ {5}Summary \[/.test(line)) + 1);
  if (lines.length === all.length) return [];
  return lines.flatMap((line, i): Failed[] => {
    const said = statusOf(line);
    if (!said || !FAILS.has(said.status)) return [];
    const binary = said.binary.includes("/") ? said.binary.split("::")[0] : said.binary;
    const file = files.find((one) => one.binary === binary && new RegExp(`^(?:${one.match.join("|")})`).test(said.test))?.file ?? null;
    const block = blockAt(lines, i, (next) => statusOf(next) !== null || next === "error: test run failed").slice(1).map((one) => one.replace(/^ {4}/, ""));
    const panics = block.map((one) => /panicked at (\S+?\.rs):(\d+):\d+/.exec(one));
    const at = panics.find((one) => one && own(one[1]!) === file)?.[2];
    const panic = panics.findIndex(Boolean), from = panic < 0 ? block.findIndex((one) => /^ {2}stderr ─/.test(one)) + 1 : panic;
    return [{ step: "tests", file, line: at ? Number(at) : null, name: said.test, text: textOf(block.slice(from)) }];
  });
}

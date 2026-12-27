// The automatic merge rule's size and churn limits on a PR's diff. Lines are compared with all whitespace removed, so a change of
// indentation or line endings counts as no change (as `git diff -w` reads it), and blank lines count for nothing. Lockfiles are
// left out of the count: the lockfile check (lockfiles.ts) reads them.
import { isLockfile, splitDiff, type FileDiff } from "../task/review/diff.ts";

/** Over this many changed lines, ignoring whitespace and line endings, the rule leaves the PR to a person. */
export const RULE_LINE_CAP = 400;
/** A file with at least this many lines that change only in whitespace or line endings, and no more real changes than those, is a rewrite. */
export const CHURN_MIN_LINES = 50;

export const sizeReason = (lines: number): string => `changes ${lines.toLocaleString("en")} lines, ignoring whitespace and line endings, over the automatic rule's cap of ${RULE_LINE_CAP}`;
export const churnReason = (paths: readonly string[]): string => {
  const named = paths.slice(0, 3).join(", "), more = paths.length - 3;
  return `rewrites the line endings or formatting of whole files (${named}${more > 0 ? ` and ${more} more` : ""})`;
};

/** Number of lines shared in the same order. Match equal ends first, including entire formatting rewrites. */
function commonLines(before: string[], after: string[]): number {
  let start = 0, end = before.length, last = after.length;
  while (start < end && start < last && before[start] === after[start]) start++;
  while (start < end && start < last && before[end - 1] === after[last - 1]) { end--; last--; }
  const ends = start + (before.length - end);
  if (start === end || start === last) return ends;

  // For each length, keep the earliest position where that subsequence can end in the new text.
  const positions = new Map<string, number[]>();
  for (let j = last - 1; j >= start; j--) {
    const line = after[j]!;
    if (!positions.has(line)) positions.set(line, []);
    positions.get(line)!.push(j);
  }
  const tails: number[] = [];
  for (let i = start; i < end; i++) {
    // Visit positions backwards so one occurrence cannot match twice.
    for (const pos of positions.get(before[i]!) ?? []) {
      let lo = 0, hi = tails.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (tails[mid]! < pos) lo = mid + 1;
        else hi = mid;
      }
      tails[lo] = pos;
    }
  }
  return ends + tails.length;
}

/** One file's changed lines ignoring whitespace (`real`) and the removed lines that came back with only whitespace changed (`wsOnly`). */
export function fileSize(f: FileDiff): { real: number; wsOnly: number } {
  let real = 0, wsOnly = 0, context = 0;
  const before: string[] = [], after: string[] = [];
  const flush = () => {
    // Context can separate a move, but Git can also align different copies of a reindented line.
    const shared = commonLines(before, after);
    real += before.length + after.length - 2 * shared;
    wsOnly += shared - context;
    before.length = 0; after.length = 0; context = 0;
  };
  for (const l of f.body) {
    if (l.startsWith("@@ ")) { flush(); continue; }
    const side = l[0];
    if (side !== "+" && side !== "-" && side !== " ") continue;
    const norm = l.slice(1).replace(/\s+/g, "");
    if (!norm) continue;
    if (side !== "+") before.push(norm);
    if (side !== "-") after.push(norm);
    if (side === " ") context++;
  }
  flush();
  return { real, wsOnly };
}

/** The diff's changed lines ignoring whitespace and line endings, and the files whose change is mostly a whitespace or line-ending rewrite. */
export function diffSize(diff: string): { lines: number; churn: string[] } {
  let lines = 0;
  const churn: string[] = [];
  for (const f of splitDiff(diff)) {
    if (isLockfile(f.path)) continue;
    const s = fileSize(f);
    lines += s.real;
    if (s.wsOnly >= CHURN_MIN_LINES && s.wsOnly >= s.real) churn.push(f.path);
  }
  return { lines, churn };
}

/** The rule's reasons from the diff's size: over the cap, and whole-file rewrites (checked whatever the size). */
export function sizeReasons(diff: string): string[] {
  const { lines, churn } = diffSize(diff);
  return [...(lines > RULE_LINE_CAP ? [sizeReason(lines)] : []), ...(churn.length ? [churnReason(churn)] : [])];
}

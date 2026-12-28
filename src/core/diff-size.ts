// The automatic merge rule's size and churn limits on a PR's diff: its size S to L, from the diff's added and removed lines (every
// file's, whitespace counted), and its cap on changed lines. For the cap, lines are compared with all whitespace removed, so a change of
// indentation or line endings counts as no change (as `git diff -w` reads it), and blank lines count for nothing. Lockfiles are
// left out of the cap's count: the lockfile check (lockfiles.ts) reads them.
import { isLockfile, splitDiff, type FileDiff } from "../task/review/diff.ts";
import { sizeOf } from "./rules.ts";

/** Over this many changed lines, ignoring whitespace and line endings, the rule leaves the PR to a person. */
export const RULE_LINE_CAP = 400;
/** A file with at least this many lines that change only in whitespace or line endings, and no more real changes than those, is a rewrite. */
export const CHURN_MIN_LINES = 50;

export const sizeReason = (lines: number, atLeast = false): string => `changes ${atLeast ? "at least " : ""}${lines.toLocaleString("en")} lines, ignoring whitespace and line endings, over the automatic rule's cap of ${RULE_LINE_CAP}`;
export const sizeClassReason = (lines: number): string => `changes ${lines.toLocaleString("en")} lines, a size above the automatic rule's S and M`;
export const churnReason = (paths: readonly string[]): string => {
  const named = paths.slice(0, 3).join(", "), more = paths.length - 3;
  return `rewrites the line endings or formatting of whole files (${named}${more > 0 ? ` and ${more} more` : ""})`;
};

// Allow exact counts for small overruns. Beyond this limit the rule already requires human review.
const SEARCH_LIMIT = 2 * RULE_LINE_CAP;

/** Myers' shortest edit distance. Each diagonal records how far we can get with d insertions and deletions. */
function editDistance(before: string[], after: string[]): number | undefined {
  const n = before.length, m = after.length;
  if (!n || !m) return n + m;
  const limit = Math.min(n + m, SEARCH_LIMIT);
  if (Math.abs(n - m) > limit) return undefined;
  const reach = new Int32Array(2 * limit + 3);
  for (let d = 0; d <= limit; d++) {
    for (let k = -d; k <= d; k += 2) {
      const i = limit + 1 + k;
      const insert = k === -d || (k !== d && reach[i - 1]! < reach[i + 1]!);
      let x = insert ? reach[i + 1]! : reach[i - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && before[x] === after[y]) { x++; y++; }
      reach[i] = x;
      if (x >= n && y >= m) return d;
    }
  }
  return undefined;
}

/** Count changed lines and whitespace-only pairs. If matching stops, return bounds so we only report proven reasons. */
export function fileSize(f: FileDiff): { real: number; wsOnly: number; maxReal?: number } {
  let real = 0, wsOnly = 0, context = 0, uncertain = 0;
  const before: string[] = [], after: string[] = [];
  const flush = () => {
    // Keep context in the comparison. Git can align different copies of a reindented line.
    let start = 0, end = before.length, last = after.length;
    while (start < end && start < last && before[start] === after[start]) start++;
    while (start < end && start < last && before[end - 1] === after[last - 1]) { end--; last--; }
    const ends = start + (before.length - end);
    if (start === end || start === last) {
      real += end + last - 2 * start;
      wsOnly += ends - context;
    } else {
      // Lines absent from the other side are certain edits, even in a large replacement.
      const left = before.slice(start, end), right = after.slice(start, last);
      const old = new Set(left), next = new Set(right);
      const a = left.filter((l) => next.has(l)), b = right.filter((l) => old.has(l));
      const distance = editDistance(a, b);
      real += left.length + right.length - a.length - b.length;
      if (distance === undefined) {
        // Either the equal ends or the original context can still be matched in order.
        const known = Math.max(0, context - ends);
        real += SEARCH_LIMIT + 1;
        uncertain += a.length + b.length - 2 * known - (SEARCH_LIMIT + 1);
        wsOnly += ends + known - context;
      } else {
        real += distance;
        wsOnly += ends + (a.length + b.length - distance) / 2 - context;
      }
    }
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
  return uncertain ? { real, wsOnly, maxReal: real + uncertain } : { real, wsOnly };
}

/** The diff's changed lines ignoring whitespace and line endings, and the files whose change is mostly a whitespace or line-ending rewrite. */
export function diffSize(diff: string): { lines: number; churn: string[]; atLeast?: true } {
  let lines = 0, atLeast = false;
  const churn: string[] = [];
  for (const f of splitDiff(diff)) {
    if (isLockfile(f.path)) continue;
    const s = fileSize(f);
    lines += s.real;
    if (s.maxReal !== undefined) atLeast = true;
    if (s.wsOnly >= CHURN_MIN_LINES && s.wsOnly >= (s.maxReal ?? s.real)) churn.push(f.path);
  }
  return atLeast ? { lines, churn, atLeast } : { lines, churn };
}

/**
 * The diff's added and removed lines, every file's and whitespace counted: the PR's size (S to L, core/rules.ts sizeOf) from the
 * diff against the merge base with the live base branch, as GitHub counts a PR's additions and deletions.
 */
export const diffLines = (diff: string): number => splitDiff(diff).reduce((n, f) => n + f.lines, 0);

/** The rule's reasons from the diff's size: a size over the rule's S and M, over the cap, and whole-file rewrites (checked whatever the size). */
export function sizeReasons(diff: string): string[] {
  const { lines, churn, atLeast } = diffSize(diff);
  const changed = diffLines(diff);
  return [
    ...(sizeOf(changed) === "L" ? [sizeClassReason(changed)] : []),
    ...(lines > RULE_LINE_CAP ? [sizeReason(lines, atLeast)] : []), ...(churn.length ? [churnReason(churn)] : []),
  ];
}

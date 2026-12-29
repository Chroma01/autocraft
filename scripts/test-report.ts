// The node:test reporter of scripts/test.ts: the totals, each test file with failures (its failure count and first distinct
// error, sorted by file), each failing test as `<file>: <suite> > ... > <name>` (a suite whose hook failed included, as node:test's
// spec output lists it), then the slowest files and tests. The suite path tells apart tests of one name in different suites of one
// file, which the spec output names by their leaf name and position alone; two tests of one name in the same suite print the same
// line, and a list with an entry twice makes the log not comparable (src/core/failure-locations.ts). A file whose process ended
// badly outside any test (an exit code or a signal, such as an error at its exit or a kill) gets its ending after its first error,
// and a section after the failing tests shows each such file with the last lines it printed, each behind ` | `, so that none of
// them reads as a line of the lists or of the spec output. With TEST_REPORT_JSON set it also writes { totals, files } there as
// JSON, each file with its ending (`ended`) where it has one.
import { writeFileSync } from "node:fs";
import { relative } from "node:path";

interface Ev {
  type: string;
  data: {
    name?: string;
    file?: string;
    skip?: unknown;
    todo?: unknown;
    nesting?: number;
    duration_ms?: number;
    details?: { type?: string; duration_ms?: number; error?: { failureType?: string; message?: string; cause?: unknown; exitCode?: unknown; signal?: unknown } };
    message?: string;
    counts?: { tests: number; passed: number; failed: number; skipped: number; todo: number; cancelled: number };
  };
}

interface FileFails {
  fails: number;
  first?: string;
  firstTest?: string;
  /** How the file's process ended, when it ended badly outside any test: `exit code N` or `signal S`. */
  ended?: string;
}

/** The last lines of its output a file that ended outside a test shows, and the longest each is shown. */
const TAIL_LINES = 20, TAIL_CHARS = 300;
// Colour codes, then the control characters left (C0, DEL and C1): the lines are shown as plain text.
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
const plain = (line: string): string => line.replace(ANSI, "").replace(/\t/g, " ").replace(CONTROL, "").trimEnd().slice(0, TAIL_CHARS);

/**
 * How a file's process ended, from the failure node:test reports for the file as a whole: it adds the exit code and signal only
 * to that one, and only when the process exited with another code than 0 or by a signal.
 */
function endingOf(err: NonNullable<NonNullable<Ev["data"]["details"]>["error"]>): string | undefined {
  if (typeof err.signal === "string" && err.signal) return `signal ${err.signal}`;
  if (typeof err.exitCode === "number" && err.exitCode !== 0) return `exit code ${err.exitCode}`;
  return undefined;
}

const firstLine = (s: string): string => s.split("\n").map((l) => l.trim()).find((l) => l) ?? "";

function message(err: NonNullable<NonNullable<Ev["data"]["details"]>["error"]>): string {
  const cause = err.cause as { message?: string; code?: string } | string | undefined;
  const m = typeof cause === "string" ? cause : cause?.message ?? err.message ?? "";
  const code = typeof cause === "object" && cause?.code && !String(cause.code).startsWith("ERR_ASSERTION") ? ` [${cause.code}]` : "";
  return (firstLine(m) + code).slice(0, 300);
}

const secs = (ms: number): string => `${(ms / 1000).toFixed(1).padStart(6)} s`;

/** A reporter that lists the `slowest` longest files and tests. `why` gives a file's failure as its runner saw it (killed). */
export const report = (slowest: number, why?: (file: string) => string | undefined) => async function* (source: AsyncIterable<Ev>): AsyncGenerator<string> {
  const files = new Map<string, FileFails>();
  // A file whose process failed outside any test reports only "test failed"; its error is in the file's stderr.
  const stderrError = new Map<string, string>();
  // The last TAIL_LINES lines each file printed, stdout and stderr in the order they came.
  const tails = new Map<string, string[]>();
  // Each file's suite path to the test that started last: its names by nesting level. Files run at once, so their events interleave.
  const paths = new Map<string, string[]>();
  const failing: string[] = [];
  let totals: Ev["data"]["counts"];
  let wall = 0;
  const fileMs: { name: string; ms: number }[] = [];
  const testMs: { name: string; ms: number }[] = [];
  for await (const ev of source) {
    const d = ev.data;
    const file = d.file ? relative(process.cwd(), d.file) : "(unknown file)";
    if (ev.type === "test:start" && d.name !== undefined) {
      const path = paths.get(file) ?? [];
      path.length = Math.min(path.length, d.nesting ?? 0);
      path.push(d.name);
      paths.set(file, path);
    }
    if (ev.type === "test:summary") {
      if (d.file) fileMs.push({ name: file, ms: d.duration_ms ?? 0 });
      else [totals, wall] = [d.counts, d.duration_ms ?? 0];
    }
    if ((ev.type === "test:pass" || ev.type === "test:fail") && d.details?.type !== "suite" && d.name !== undefined) testMs.push({ name: `${file}: ${d.name}`, ms: d.details?.duration_ms ?? 0 });
    if (ev.type === "test:stdout" || ev.type === "test:stderr") {
      const tail = tails.get(file) ?? [];
      tails.set(file, tail);
      for (const line of (d.message ?? "").split("\n")) {
        const shown = plain(line);
        if (shown) tail.push(shown);
      }
      tail.splice(0, Math.max(0, tail.length - TAIL_LINES));
    }
    if (ev.type === "test:stderr" && !stderrError.has(file)) {
      const line = (d.message ?? "").split("\n").find((l) => /^(\w*Error\b|error:)/.test(l.trim()));
      if (line) stderrError.set(file, line.trim().slice(0, 300));
    }
    if (ev.type !== "test:fail") continue;
    const err = d.details?.error;
    // A parent whose subtests failed is not a failure of its own.
    if (err?.failureType === "subtestsFailed") continue;
    // A failing TODO is no failure (node:test sets `todo` to true or to its message).
    if (d.todo !== undefined && d.todo !== false) continue;
    failing.push(`${file}: ${[...(paths.get(file) ?? []).slice(0, d.nesting ?? 0), d.name ?? ""].join(" > ")}`);
    const f = files.get(file) ?? { fails: 0 };
    files.set(file, f);
    // A suite is not counted as a test, but its failing before/after hook is often the first real error.
    if (d.details?.type !== "suite") f.fails++;
    const ended = err && endingOf(err);
    if (ended) f.ended ??= ended;
    if (err && err.failureType !== "cancelledByParent" && f.first === undefined) {
      const m = message(err);
      f.first = m === "test failed" ? stderrError.get(file) ?? m : m;
      f.firstTest = d.name;
    }
  }
  for (const [file, f] of files) if (f.first === undefined || f.first === "test failed") f.first = stderrError.get(file) ?? f.first;
  for (const [file, f] of files) f.first = why?.(file) ?? f.first;
  for (const f of files.values()) if (f.ended) f.first = `${f.first ?? "test failed"} (${f.ended})`;
  const sorted = [...files].sort(([a], [b]) => a.localeCompare(b));
  const t = totals ?? { tests: 0, passed: 0, failed: 0, skipped: 0, todo: 0, cancelled: 0 };
  yield `tests ${t.tests}  pass ${t.passed}  fail ${t.failed}  skipped ${t.skipped}  cancelled ${t.cancelled}  in ${(wall / 1000).toFixed(0)} s\n`;
  if (sorted.length) yield `\nfailures by file (${sorted.length} files):\n`;
  for (const [file, f] of sorted) yield `${String(f.fails).padStart(5)}  ${file}${f.first ? `  -- ${f.first}` : ""}\n`;
  if (failing.length) yield `\nfailing tests (${failing.length}):\n`;
  for (const key of failing.sort((a, b) => a.localeCompare(b))) yield `  ${key}\n`;
  const ended = sorted.filter(([, f]) => f.ended);
  if (ended.length) yield `\ntest files that ended outside a test (${ended.length}):\n`;
  for (const [file, f] of ended) {
    const tail = tails.get(file) ?? [];
    yield `  ${file}: ${f.ended}, ${tail.length > 1 ? `its last ${tail.length} lines of output:` : tail.length ? "its last line of output:" : "no output"}\n`;
    for (const line of tail) yield `    | ${line}\n`;
  }
  const all = fileMs.reduce((n, f) => n + f.ms, 0);
  for (const [what, list] of [[`files (${fileMs.length} files, ${(all / 1000).toFixed(0)} s together)`, fileMs], ["tests", testMs]] as const) {
    if (!slowest || !list.length) continue;
    yield `\nslowest ${what}:\n`;
    for (const { name, ms } of list.sort((a, b) => b.ms - a.ms).slice(0, slowest)) yield `${secs(ms)}  ${name}\n`;
  }
  if (process.env.TEST_REPORT_JSON) writeFileSync(process.env.TEST_REPORT_JSON, JSON.stringify({ totals: t, files: Object.fromEntries(sorted) }, null, 1));
};

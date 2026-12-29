// Once, at the release whose failure parser reads Node's test runner output (src/core/failure-locations.ts summaryTests): stored
// reads of default-branch heads (`main_ci_failures`) and PR heads (`pr_head_failures`) made before it are dropped where a failed
// check names nothing, so those heads are read again with the parser. Before it, a node:test check's read named no test, and
// main's stored reads are reused as they are (src/mainci/no-new.ts), so a PR failing the same node:test test as main counted as
// new until main moved to a head read anew. Each check is judged on its own, as the comparison judges it: a read stays only when
// every failed check names a test, a location or a test target (a Rust read) or is marked bad, and unread and gone rows stay.
// A PR head's read is deleted (the next comparison reads the head again). A default-branch head's read becomes an unread row
// with the reason MAIN_REREAD, keeping its keys (comparisons use keys only of a `read` row, and a re-read GitHub no longer serves
// stores them back as `read`, src/mainci/no-new.ts mainFailures): the comparison waits on it (src/mainci/no-new.ts setAt), and the poll reads a few such heads again
// each time (src/mainci/emit.ts), since only the current head of each repo is read otherwise. Runs on SQLite with every connect
// (src/db.ts migrateValues) and on Postgres inside migratePg's steps (src/db/pg-triggers.ts); the NODE_TEST_READS_DONE marker makes
// a second run change nothing.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";

/** Part of the Postgres stamp, so a database migrated before this code reaches the migration; the marker decides whether it runs. */
export const NODE_TEST_READS_VERSION = 1;
export const NODE_TEST_READS_DONE = "node_test_reads_dropped";
/** The reason of a default-branch head's unread row whose read from before the node:test parser was dropped, until it is read again. */
export const MAIN_REREAD = "read before the node:test parser; to be read again";

/** The tables of stored head reads the drop covers. */
export const NODE_TEST_READ_TABLES = ["main_ci_failures", "pr_head_failures"] as const;
type Table = (typeof NODE_TEST_READ_TABLES)[number];

type Row = { repo: string; head_sha: string; keys: string };

const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);

/**
 * Whether a stored read's keys (JSON of src/data/merge/ci-vs-main.ts CheckFailures by check) hold a failed check that the parser
 * read and found nothing in (no test, no step key, no test target, not marked bad), whatever the read's other checks name. Keys
 * that do not parse are kept.
 */
export function namesNothing(keysJson: string): boolean {
  let keys: unknown;
  try { keys = JSON.parse(keysJson); } catch { return false; }
  if (!keys || typeof keys !== "object" || Array.isArray(keys)) return false;
  const checks = Object.values(keys as Record<string, unknown>).filter((c): c is Record<string, unknown> => !!c && typeof c === "object");
  const named = (c: Record<string, unknown>): boolean =>
    list(c.tests).length > 0 || list(c.steps).some((s) => !!s && typeof s === "object" && (list((s as Record<string, unknown>).keys).length > 0 || list((s as Record<string, unknown>).targets).length > 0));
  return checks.some((c) => c.passed !== true && (c.bad === null || c.bad === undefined) && !named(c));
}

const ROWS = (table: Table, main: string) => `SELECT repo, head_sha, keys FROM ${main}${table} WHERE state = 'read'`;
const DONE = (main: string) => `SELECT 1 FROM ${main}settings WHERE key = '${NODE_TEST_READS_DONE}'`;
/** Drops one row's read: a default-branch head's becomes unread with MAIN_REREAD (parameters reason, read_at, repo, head_sha). */
const DROP = (table: Table, main: string, p: (n: number) => string) => table === "main_ci_failures"
  ? `UPDATE ${main}${table} SET state = 'unread', reason = ${p(1)}, read_at = ${p(2)} WHERE repo = ${p(3)} AND head_sha = ${p(4)}`
  : `DELETE FROM ${main}${table} WHERE repo = ${p(1)} AND head_sha = ${p(2)}`;
const dropArgs = (table: Table, r: Row, at: string): string[] => (table === "main_ci_failures" ? [MAIN_REREAD, at, r.repo, r.head_sha] : [r.repo, r.head_sha]);

export function nodeTestReadsSqlite(db: DatabaseSync): void {
  // Looked up first: a connection to a database that ran it takes no write lock.
  if (db.prepare(DONE("main.")).get()) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!db.prepare(DONE("main.")).get()) {
      const at = new Date().toISOString();
      for (const table of NODE_TEST_READ_TABLES) {
        const drop = db.prepare(DROP(table, "main.", () => "?"));
        for (const r of (db.prepare(ROWS(table, "main.")).all() as Row[]).filter((r) => namesNothing(r.keys))) drop.run(...dropArgs(table, r, at));
      }
      db.prepare("INSERT INTO main.settings (key, value) VALUES (?, '1') ON CONFLICT (key) DO NOTHING").run(NODE_TEST_READS_DONE);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/**
 * One table's drop, each in its own migration step; the marker is written with the last table's, so a migration stopped between
 * them drops the first table's rows again (only reads that name nothing, which are read again).
 */
export async function nodeTestReadsPg(client: PgClient, table: Table): Promise<void> {
  if ((await client.query(DONE(""))).rows.length) return;
  const at = new Date().toISOString();
  for (const r of ((await client.query(ROWS(table, ""))).rows as Row[]).filter((r) => namesNothing(r.keys))) {
    await client.query(DROP(table, "", (n) => `$${n}`), dropArgs(table, r, at));
  }
  if (table === NODE_TEST_READ_TABLES[NODE_TEST_READ_TABLES.length - 1]) {
    await client.query("INSERT INTO settings (key, value) VALUES ($1, '1') ON CONFLICT (key) DO NOTHING", [NODE_TEST_READS_DONE]);
  }
}

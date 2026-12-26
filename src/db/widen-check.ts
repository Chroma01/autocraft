// A CHECK of a table that lists the values of a column gets one more, in a database made before the value was known. SQLite cannot alter a
// CHECK, so the table is made again (connect(), src/db.ts); Postgres swaps the constraint inside migratePg (src/db/pg-triggers.ts). A table
// that allows the value already is left alone.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";

/**
 * Where the statement that made the table has `before`, it gets `after`: the table is made again with it, its rows copied, ids and indexes
 * kept. Its triggers are dropped with it; connect() creates them again after this.
 */
export function widenCheck(db: DatabaseSync, table: string, before: string, after: string): void {
  const sqlOf = () => (db.prepare("SELECT sql FROM main.sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string } | undefined)?.sql ?? "";
  if (!sqlOf().includes(before)) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    const sql = sqlOf();
    if (sql.includes(before)) {
      const indexes = (db.prepare("SELECT sql FROM main.sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").all(table) as { sql: string }[]).map((r) => r.sql);
      const cols = (db.prepare(`PRAGMA main.table_info(${table})`).all() as { name: string }[]).map((c) => `"${c.name}"`).join(", ");
      db.exec(sql.replace(before, after).replace(new RegExp(`^CREATE TABLE\\s+(?:main\\.)?"?${table}"?`, "i"), `CREATE TABLE main.${table}_widened`));
      db.exec(`INSERT INTO main.${table}_widened (${cols}) SELECT ${cols} FROM main.${table}`);
      db.exec(`DROP TABLE main.${table}`);
      // Other tables' triggers name the table; the legacy rename leaves them as written, and the name is the table's again after it.
      db.exec("PRAGMA legacy_alter_table = ON");
      try { db.exec(`ALTER TABLE main.${table}_widened RENAME TO ${table}`); } finally { db.exec("PRAGMA legacy_alter_table = OFF"); }
      for (const ix of indexes) db.exec(ix);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/**
 * The CHECK constraints of the table that name `has` and not `lacks` are dropped, and `check` added as `name`. NOT VALID skips the scan
 * under the table lock; every stored row has a known value, and the validation that follows takes a lighter lock.
 */
export async function widenCheckPg(client: PgClient, o: { table: string; has: string; lacks: string; name: string; check: string; but?: string }): Promise<void> {
  const old = (await client.query(`SELECT conname::text AS name FROM pg_constraint WHERE conrelid = '${o.table}'::regclass AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%''${o.has}''%' AND pg_get_constraintdef(oid) NOT LIKE '%''${o.lacks}''%'${o.but ? ` AND pg_get_constraintdef(oid) NOT LIKE '%${o.but}%'` : ""}`)).rows as { name: string }[];
  if (!old.length) return;
  await client.query(`ALTER TABLE ${o.table} ${old.map((r) => `DROP CONSTRAINT "${r.name.replace(/"/g, '""')}"`).join(", ")}, ADD CONSTRAINT ${o.name} CHECK (${o.check}) NOT VALID`);
  await client.query(`ALTER TABLE ${o.table} VALIDATE CONSTRAINT ${o.name}`);
}

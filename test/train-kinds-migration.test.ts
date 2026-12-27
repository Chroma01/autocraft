// Opening a database whose merge train tables were made before the check of a car in the build pods, or before the read of a red car, lets them have their rows, and keeps those they have.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { connectDb } from "./helpers/raw-db.ts";
import { SCRATCH } from "./scratch.ts";
import { sqliteOnly } from "./test-db.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "train-kinds-"));
after(() => rmSync(dir, { recursive: true, force: true }));

// As they were made before the car check, and before the car read.
for (const lacks of [", 'car check', 'car read'", ", 'car read'"]) test(`tables of the merge train made without${lacks.slice(1)} take every kind after the upgrade, with their rows and indexes kept`, { skip: sqliteOnly("SQLite makes the tables again on connect; Postgres swaps the constraints in migratePg") }, async () => {
  const path = join(dir, `${lacks.length}.db`);
  await (await connectDb(path)).close();
  const old = new DatabaseSync(path);
  const sqlOf = (name: string) => String(old.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)!.sql);
  const made = { train_jobs: sqlOf("train_jobs").replace(lacks, ""), train_verdicts: sqlOf("train_verdicts").replace(", 'check'", "") };
  for (const [name, sql] of Object.entries(made)) old.exec(`DROP TABLE ${name}; ${sql}`);
  const insert = "INSERT INTO train_jobs (repo, key, kind, input, requested_at) VALUES ('app', ?, ?, '{}', 1)";
  old.prepare(insert).run("a", "build");
  assert.throws(() => old.prepare(insert).run("b", "car read"), /CHECK/);
  old.exec("DELETE FROM settings WHERE key = 'schema_stamp'");
  old.close();
  const db = await connectDb(path);
  for (const [key, kind] of [["b", "car check"], ["c", "car read"]] as const) await db.prepare(insert).run(key, kind);
  await db.prepare("INSERT INTO train_verdicts (repo, sha, signature, source, cause, entries, confidence, reason, at) VALUES ('app', 's', 'x', 'check', 'entry', '[1]', 1, 'r', 1)").run();
  assert.deepEqual((await db.prepare("SELECT key, kind FROM train_jobs ORDER BY key").all<{ key: string; kind: string }>()).map((r) => `${r.key} ${r.kind}`), ["a build", "b car check", "c car read"]);
  await assert.rejects(async () => { await db.prepare(insert).run("d", "nonsense"); }, /CHECK/);
  assert.equal((await db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('train_jobs_at', 'train_verdicts_at')").all()).length, 2);
  await db.close();
});

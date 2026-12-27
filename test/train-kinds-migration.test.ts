// Opening a database whose merge train tables were made before the check of a car in the build pods, or before the read of a red car, or before a look at the line, or before a PR could land without a car, lets them have their rows, and keeps those they have.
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

// As they were made before the car check, before the car read, and before the look at the line.
for (const lacks of [", 'car check', 'car read', 'line look'", ", 'car read', 'line look'", ", 'line look'"]) test(`tables of the merge train made without${lacks.slice(1)} take every kind after the upgrade, with their rows and indexes kept`, { skip: sqliteOnly("SQLite makes the tables again on connect; Postgres swaps the constraints in migratePg") }, async () => {
  const path = join(dir, `${lacks.length}.db`);
  await (await connectDb(path)).close();
  const old = new DatabaseSync(path);
  const sqlOf = (name: string) => String(old.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)!.sql);
  const made = { train_jobs: sqlOf("train_jobs").replace(lacks, ""), train_verdicts: sqlOf("train_verdicts").replace(", 'check'", ""), train_cars: sqlOf("train_cars").replace(", 'not landed'", "") };
  for (const [name, sql] of Object.entries(made)) old.exec(`DROP TABLE ${name}; ${sql}`);
  const insert = "INSERT INTO train_jobs (repo, key, kind, input, requested_at) VALUES ('app', ?, ?, '{}', 1)";
  old.prepare(insert).run("a", "build");
  assert.throws(() => old.prepare(insert).run("b", "line look"), /CHECK/);
  old.exec("DELETE FROM settings WHERE key = 'schema_stamp'");
  old.close();
  const db = await connectDb(path);
  for (const [key, kind] of [["b", "car check"], ["c", "car read"], ["d", "line look"]] as const) await db.prepare(insert).run(key, kind);
  await db.prepare("INSERT INTO train_verdicts (repo, sha, signature, source, cause, entries, confidence, reason, at) VALUES ('app', 's', 'x', 'check', 'entry', '[1]', 1, 'r', 1)").run();
  await db.prepare("INSERT INTO train_cars (repo, id, kind, parent, members, tip_sha, tip_tree, built_on, base_sha, base_tree, created_at, state, end_cause) VALUES ('app', '1.1', 'train', '', '[1]', 's', 't', 'o', 'o', 't', 1, 'retired', 'not landed')").run();
  assert.deepEqual((await db.prepare("SELECT key, kind FROM train_jobs ORDER BY key").all<{ key: string; kind: string }>()).map((r) => `${r.key} ${r.kind}`), ["a build", "b car check", "c car read", "d line look"]);
  await assert.rejects(async () => { await db.prepare(insert).run("e", "nonsense"); }, /CHECK/);
  assert.equal((await db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('train_jobs_at', 'train_verdicts_at', 'train_cars_line')").all()).length, 3);
  await db.close();
});

// An author an operator lowers while GitHub is being asked for their permission is no writer in the answer, as one lowered before is not.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { setRepoLimit } from "../src/data/access/index.ts";
import { freshWriters } from "../src/github/author-permission.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "author-permission-lowering-"));
const db = await connectDb(join(dir, "t.db"));
after(async () => {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a lowering that lands while the permission is read counts in the answer", async () => {
  const authors = [{ login: "mia", id: 1 }, { login: "noa", id: 2 }];
  const read = async (repo: string, login: string): Promise<string> => {
    if (login === "mia") await setRepoLimit(db, "boss", { login, repo, level: "read" });
    return "write";
  };
  const got = await freshWriters(db, "app", authors, read, Date.now());
  assert.deepEqual([got.get("mia"), got.get("noa")], [false, true]);
});

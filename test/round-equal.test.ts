// The reducer's rounds (src/item/batch.ts) against each item's own locked step: over the property test's random histories
// (test/sim/generate.ts), run through the real core on the simulator once with rounds and once without, the item rows, tasks,
// questions, history lines and effects must end the same. On SQLite only: on Postgres the simulator does not repeat its own runs
// (a task step in flight waits on socket answers and wake-up notifications, which settle() does not wait for), so two runs of one
// history differ there whatever the reducer does. test/round-guard.test.ts covers the round's guarded write on Postgres.
// The histories run in child processes (test/sim/round-equal.ts), a few seeds each, as many at once as the suite's CPUs
// (AUTOCRAFT_TEST_CPUS, set by scripts/test.ts), or the CPUs less two: one after another they take longer than a test file may
// (scripts/test.ts --file-timeout) on a busy CI machine. ROUND_EQUAL_SEEDS (a count, or `a-b`) changes the run.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { RoundsResult } from "./sim/round-equal.ts";

const SCRIPT = fileURLToPath(new URL("./sim/round-equal.ts", import.meta.url));
const CHUNK = 2;
const CPUS = Math.max(1, Math.min(availableParallelism() - 2, Number(process.env.AUTOCRAFT_TEST_CPUS) || Infinity));

function seedList(): number[] {
  const spec = process.env.ROUND_EQUAL_SEEDS ?? "20";
  const m = /^(\d+)-(\d+)$/.exec(spec);
  const [lo, hi] = m ? [Number(m[1]), Number(m[2])] : [1, Number(spec)];
  return Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
}

function runChunk(seeds: number[]): Promise<RoundsResult[]> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--no-warnings", SCRIPT, ...seeds.map(String)], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (d: Buffer) => { out += d; });
    child.stderr.on("data", (d: Buffer) => { err = (err + d).slice(-4000); });
    child.on("close", (code) => {
      const got = out.split("\n").filter((l) => l.startsWith("ROUNDS ")).map((l) => JSON.parse(l.slice(7)) as RoundsResult);
      // A child that died part-way reports its missing seeds as failed runs.
      for (const seed of seeds) {
        if (got.some((r) => r.seed === seed)) continue;
        got.push({ seed, found: [`seed ${seed}: the history process exited ${code}: ${err.trim().slice(-800)}`] });
      }
      resolve(got);
    });
  });
}

test("rounds end every random history as each item's own step does", { timeout: 30 * 60_000 }, async () => {
  const seeds = seedList();
  const chunks: number[][] = [];
  for (let i = 0; i < seeds.length; i += CHUNK) chunks.push(seeds.slice(i, i + CHUNK));
  const results: RoundsResult[] = [];
  await Promise.all(Array.from({ length: Math.min(CPUS, chunks.length) }, async () => {
    for (let c = chunks.shift(); c; c = chunks.shift()) results.push(...(await runChunk(c)));
  }));
  results.sort((a, b) => a.seed - b.seed);
  assert.equal(results.length, seeds.length);
  const found = results.flatMap((r) => r.found);
  assert.deepEqual(found.slice(0, 10), [], `${found.length} tables differ`);
});

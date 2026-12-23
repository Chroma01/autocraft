// The limit on a job's database round trips, for every job type but those of the other job-trips-*.test.ts files: see job-trips.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isOff, jobTripTests, NO_WORLD, OVER_LIMIT, STEPS } from "./job-trips.ts";
import { WORLDS } from "./job-worlds.ts";

test("every job type has a world, is switched off, or is listed as having no world yet, and the lists name only job types", async () => {
  const names = new Set(STEPS.map((s) => s.name));
  for (const n of [...Object.keys(OVER_LIMIT), ...Object.keys(NO_WORLD), ...Object.keys(WORLDS)]) assert.ok(names.has(n), `${n} is no job type`);
  for (const s of STEPS) assert.ok(WORLDS[s.name] || NO_WORLD[s.name] || await isOff(s), `${s.name} has no world: add one to test/budgets/job-worlds.ts`);
  for (const n of Object.keys(NO_WORLD)) assert.ok(!WORLDS[n], `${n} has a world: remove it from NO_WORLD`);
  for (const [n, why] of Object.entries(NO_WORLD)) console.log(`job trips ${n}: no world yet (${why})`);
});

jobTripTests();

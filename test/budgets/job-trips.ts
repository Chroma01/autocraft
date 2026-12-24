// The limit on a job's database round trips (JOB_TRIPS_LIMIT, src/db/path-meter.ts): every step of the runner's registry runs as
// one whole job, through the job shell, over a world of one item and over one of a hundred, and what its row records
// (jobs.db_round_trips, the number production checks) must stay within the limit at both.
//
// OVER_LIMIT names the job types that are over it today, with the round trips each may cost until it is fixed. The list only
// gets shorter: a type above its number fails, one within the limit must leave the list, and a type without a world fails unless it
// is in NO_WORLD. Round trips exist on Postgres only; on SQLite only the lists are checked.
//
// A world stands in for what is outside the process, and PARTIAL names what its job then leaves out. The `job-trips` health check
// counts what these tests cannot: those parts, and jobs of more than a hundred items.
import assert from "node:assert/strict";
import { after, afterEach, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { setCallContext } from "../../src/agents/call.ts";
import { topSitesText, loadJobs, parseDbSites } from "../../src/data/jobs/index.ts";
import { JOB_TRIPS_LIMIT } from "../../src/db/path-meter.ts";
import { testRedirect } from "../../src/db/role.ts";
import { installFactsDeps, shadowFacts } from "../../src/item/facts.ts";
import { OFF } from "../../src/stages/registry.ts";
import type { ParamDef, StepDef } from "../../src/runner/steps.ts";
import { connectDb } from "../helpers/raw-db.ts";
import { world } from "../world-db.ts";
import { K, warmHandle, warmPrompts } from "./budget.ts";
import { current, WORLDS, type JobWorld } from "./job-worlds.ts";

// The jobs load facts as production does, in one statement.
process.env.AUTOCRAFT_FACTS_ONE_QUERY = "1";
process.env.AUTOCRAFT_EXTRA_STEPS = fileURLToPath(new URL("./job-worlds.ts", import.meta.url));
export const { STEPS } = await import("../../src/runner/steps.ts");
const { runJobScoped } = await import("../../src/runner/exec.ts");
const { JobScope, routeConsoleToJobs } = await import("../../src/runner/job-scope.ts");
routeConsoleToJobs();
// The shadow check loads an item's facts both ways and is off in the jobs measured here.
shadowFacts(null);

/**
 * The job types over the limit today: the most round trips one job of each may cost at a hundred items: what repeated
 * runs cost, plus one or two where a run's timing moves it. Lower a number with the change that cuts it.
 */
export const OVER_LIMIT: Readonly<Record<string, number>> = {
  "classify-new": 32,
  "classify-all": 35,
  embed: 29,
  "labels-ensure": 106,
  "labels-apply": 55,
  "main-ci": 509,
  prioritize: 27,
  dupes: 29,
  rank: 22,
  "dupes-compare": 27,
  eval: 76,
  groom: 271,
  task: 40,
  read: 1915,
  steer: 611,
  merge: 29,
  effects: 309,
  status: 37,
  sweep: 41,
};

/** The job types whose whole job has no world here yet, and why. */
export const NO_WORLD: Readonly<Record<string, string>> = {
  "workspace-try": "it runs a model session in a workspace pod",
};

/** What the worlds of these job types stand in for, so their numbers leave it out; the `job-trips` health check sees the whole job. */
const PARTIAL: Readonly<Record<string, string>> = {
  "classify-new": "Haiku's second opinions", "classify-all": "Haiku's second opinions", prioritize: "Haiku's second opinions", dupes: "Haiku's second opinions",
  "dupes-compare": "the model calls", eval: "the model calls and the health checks and Task Runner waits it reads", groom: "the model calls",
  embed: "the embedding model", task: "the inputs its session reads, the workspace's start and the gate of a task that pushes", read: "the readers' model calls",
  "main-ci": "the read of a failed check's log",
  steer: "the read of the new commits and the write into the workspace", effects: "every write but merge checks", merge: "GitHub's CI reads and the build of new cars",
};

const param = (p: ParamDef): string | number => (p.kind === "repo" ? "app" : p.kind === "int" ? p.min : p.kind === "enum" ? p.options[0]! : "a".repeat(8));
/** A step that is switched off (OFF, src/stages/registry.ts): its job ends at the step's check. */
async function offWorld(step: StepDef): Promise<JobWorld> {
  return { w: await (await world()).repo(), params: Object.fromEntries(step.params.filter((p) => p.required).map((p) => [p.name, param(p)])), did: async () => {} };
}
export const isOff = async (step: StepDef): Promise<boolean> => {
  const why = WORLDS[step.name] || NO_WORLD[step.name] ? null : await step.check?.(null as never, {});
  return typeof why === "string" && Object.values(OFF).includes(why as never);
};

afterEach(() => { current.run = null; installFactsDeps({}); });
after(() => setCallContext(null));

/** Runs one job of `step` in the world and returns the round trips its row records, and its top sites. */
async function jobTrips(step: StepDef, x: JobWorld, off: boolean): Promise<{ trips: number; statements: number; top: string }> {
  const { db, file } = x.w;
  const now = new Date().toISOString();
  const id = Number((await db.get(db.k.insertInto("jobs").values({
    step: step.name, params: JSON.stringify(x.params), repo: typeof x.params.repo === "string" ? x.params.repo : null, requested_by: "op", requested_at: now, state: "running", started_at: now,
  }).returning("id")))!.id);
  // The job runs on a handle of its own on the world's database, warm as a running service's is. Its connections stay open: one
  // closed for being unused is a round trip to open again, which only a slow run would pay. Nor does the server end one for a
  // transaction left idle: on a loaded machine this process can stand still for longer than that limit.
  const own = await connectDb(await testRedirect()!(file), { idleConnectionMs: 0, idleInTransactionMs: 0 });
  current.run = x.run ?? null;
  try {
    await warmHandle(own);
    await warmPrompts(own);
    // The clock stands still, so the caches that age by it read the same on a slow machine.
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    let log = "";
    const scope = new JobScope(id, (t) => { log += t; });
    const code = await runJobScoped(id, { db: own, scope, deadlineMin: null }).done;
    scope.end({ cut: false });
    mock.timers.reset();
    await own.settled();
    assert.equal(code, off ? 1 : 0, `the ${step.name} job ends as it should: ${log}`);
    // A step may answer an error and end well: what it did then says too little, and its log names the error.
    await x.did().catch((e: unknown) => { throw new Error(`the ${step.name} job did not do its work: ${log}`, { cause: e }); });
    const row = (await loadJobs(db, [id])).get(id)!, trips = Number(row.db_round_trips);
    assert.equal(/over the limit of/.test(log), trips > JOB_TRIPS_LIMIT, "the job's log says when it went over the limit");
    return { trips, statements: Number(row.db_statements), top: topSitesText(parseDbSites(row.db_sites), 8) };
  } finally {
    mock.timers.reset();
    current.run = null;
    await own.close();
    await x.close?.();
  }
}

/** The job types that run in a test file of their own, beside the others: test/budgets/job-trips-<file>.test.ts. */
const APART: Readonly<Record<string, readonly string[]>> = {
  merge: ["merge"],
  core: ["item", "ci-read", "task", "read", "steer", "effects", "status", "sweep", "estimates"],
};

/** The tests of the job types of `file` (APART), or of every other job type. */
export function jobTripTests(file?: string): void {
  const apart = Object.values(APART).flat();
  for (const step of STEPS) if (!NO_WORLD[step.name] && (file ? APART[file]!.includes(step.name) : !apart.includes(step.name))) jobTripTest(step);
}

function jobTripTest(step: StepDef): void {
  test(`a ${step.name} job stays within the limit of round trips, or its listed number`, { skip: testRedirect() ? false : "round trips are counted on Postgres only" }, async () => {
    const off = await isOff(step);
    const make = async (k: number): Promise<JobWorld> => (off ? await offWorld(step) : await WORLDS[step.name]!(k));
    // The first job warms the process (compiled statements, routes, loaded modules) and is not measured.
    await jobTrips(step, await make(1), off);
    const one = await jobTrips(step, await make(1), off), many = off ? one : await jobTrips(step, await make(K), off);
    const most = Math.max(one.trips, many.trips), listed = OVER_LIMIT[step.name];
    console.log(`job trips ${step.name}: ${one.trips} at 1 item, ${many.trips} at ${K} (${many.statements} statements)${most > JOB_TRIPS_LIMIT ? `; most at ${many.top}` : ""}${PARTIAL[step.name] ? `; not measured: ${PARTIAL[step.name]}` : ""}`);
    if (listed === undefined) assert.ok(most <= JOB_TRIPS_LIMIT, `${step.name}: ${one.trips} round trips at 1 item and ${many.trips} at ${K}, limit ${JOB_TRIPS_LIMIT}; most at ${many.top}`);
    else {
      assert.ok(most > JOB_TRIPS_LIMIT, `${step.name} is within the limit at ${most} round trips: remove it from OVER_LIMIT`);
      assert.ok(most <= listed, `${step.name}: ${most} round trips, listed at ${listed}; most at ${many.top}`);
    }
  });
}

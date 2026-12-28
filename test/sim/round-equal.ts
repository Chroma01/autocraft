// Histories for test/round-equal.test.ts, a few seeds a process: each seed's history runs through the real core on the simulator
// once with each item's own locked step and once with rounds (src/item/batch.ts), and every table the reducer writes is compared.
// `node test/sim/round-equal.ts <seed>...` prints one `ROUNDS <json>` line per seed (RoundsResult). ROUND_EQUAL_CONTROL=1 runs
// both without rounds.
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { Db } from "../helpers/raw-db.ts";
import { useRounds } from "../../src/item/batch.ts";
import { testDatabase } from "../test-db.ts";
import { coreSimDeps } from "../core-sim.ts";
import { randomHistory } from "./generate.ts";
import { useSettleTurns } from "./clock.ts";
import { realSteps, runScenario } from "./run.ts";
import { simWorld } from "./world.ts";

/** One seed's history: each table that ended differently, with its first differing row. */
export type RoundsResult = { seed: number; found: string[] };

const START = "2026-12-01T08:00:00.000Z";

/**
 * Columns left out: those set from the wall clock as well as the simulator's (src/effects/outbox.ts runOutbox `clock`), and the item
 * row's count of its writes, as a round writes the row once for several events of a merge pass.
 */
const LEFT_OUT: Record<string, readonly string[]> = { effects: ["next_at", "leased_until"], item_state: ["version"] };

/** The tables the reducer writes, each row without its id, in a stable order. */
const TABLES: Record<string, string> = {
  item_state: "SELECT * FROM item_state ORDER BY repo, number",
  tasks: "SELECT * FROM tasks ORDER BY repo, number, created_at, kind, scope, id",
  questions: "SELECT * FROM questions ORDER BY repo, number, asked_at, id",
  item_events: "SELECT * FROM item_events ORDER BY repo, number, id",
  effects: "SELECT * FROM effects ORDER BY repo, number, effect_key, id",
};

async function dump(db: Db): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const [name, text] of Object.entries(TABLES)) {
    const rows = (await db.prepare(text).all()) as Record<string, unknown>[];
    out[name] = rows.map(({ id: _id, ...rest }) => Object.fromEntries(Object.entries(rest).filter(([k]) => !LEFT_OUT[name]?.includes(k)).map(([k, v]) => [k, typeof v === "bigint" ? Number(v) : v])));
  }
  return out;
}

async function run(seed: number, rounds: boolean): Promise<Record<string, unknown[]>> {
  const forkWorkflows = seed % 2 === 0;
  const h = randomHistory(seed, forkWorkflows && seed % 4 === 0 ? { fork: true, conflicting: true, approved: true } : {});
  const t = await testDatabase("", "sqlite");
  const origError = console.error;
  console.error = () => undefined;
  useRounds(rounds);
  try {
    const db = await t.open({ app: true });
    const world = simWorld(db, START);
    await coreSimDeps(world, { realMerge: true, forkWorkflows });
    await runScenario(world, h.scenario, realSteps);
    return await dump(db as unknown as Db);
  } finally {
    useRounds(true);
    console.error = origError;
    await t.close();
  }
}

async function compare(seed: number): Promise<RoundsResult> {
  const found: string[] = [];
  const own = await run(seed, false);
  const rounds = await run(seed, process.env.ROUND_EQUAL_CONTROL !== "1");
  for (const name of Object.keys(TABLES)) {
    const a = own[name]!, b = rounds[name]!;
    if (isDeepStrictEqual(a, b)) continue;
    const i = a.findIndex((r, j) => !isDeepStrictEqual(r, b[j]));
    const x = (a[i] ?? {}) as Record<string, unknown>, y = (b[i] ?? {}) as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(x), ...Object.keys(y)])].filter((k) => !isDeepStrictEqual(x[k], y[k]));
    found.push(`seed ${seed} ${name} (${a.length} rows own, ${b.length} in rounds), first at ${i}: ${keys.map((k) => `${k}: ${JSON.stringify(x[k])?.slice(0, 200)} vs ${JSON.stringify(y[k])?.slice(0, 200)}`).join("; ")}`);
  }
  return { seed, found };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  useSettleTurns(300);
  for (const seed of process.argv.slice(2).map(Number)) console.log(`ROUNDS ${JSON.stringify(await compare(seed))}`);
}

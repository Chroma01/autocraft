// One seed: a day of load with its faults, then quiet until everything has landed that can.
import { decide } from "../../../src/train/decide.ts";
import { Sim, type Decide, type SimOptions } from "./act.ts";
import type { Broken } from "./check.ts";
import { load } from "./load.ts";
import { HOUR, MIN, roll } from "./world.ts";

export type RunOptions = { seed: number; prs: number; faults: string[]; scale: number; only?: number[]; hours?: number; depth?: number; burst?: number; killAt?: number; /** Pull requests have CI runs of their own. */ ownCi?: boolean; carCheck?: SimOptions["carCheck"];
  decide?: Decide; log?: (line: string) => void };
export type RunResult = {
  seed: number; broken: Broken[]; landed: number; perDay: number; runs: number; reruns: number; waited: number[]; longestIdle: number; cancelledMs: number;
  outs: Record<string, number>; /** PRs that landed without a car. */ alone: number; neverCleared: number[]; byPods: { right: number; wrong: number }; steps: number; boundaries: number; ms: number; end: number;
};

export function run(options: RunOptions): RunResult {
  const began = performance.now();
  const seed = `s${options.seed}`;
  const until = (options.hours ?? 24) * HOUR;
  const world: SimOptions["world"] = {
    waitMs: (5 + 35 * roll(`${seed} waits`)) * MIN, machines: 24, ownCi: options.ownCi, strict: options.faults.includes("strict") && roll(`${seed} strict`) < 0.3,
  };
  const sim = new Sim({ seed, faults: options.faults, scale: options.scale, decide: options.decide ?? decide, world, until, log: options.log, depth: options.depth, carCheck: options.carCheck, killAt: options.killAt });
  /** The longest run without a fault: a wait and the build, a wait and the longest test. */
  const longestRun = 2 * world.waitMs + (35 + 27) * 1.15 * MIN;
  let bound = 0;
  try {
    load(sim, options.prs, options.only ?? Array.from({ length: options.prs }, (_, i) => i), options.burst);
    sim.run(until);
    // The design's bound holds for one culprit; each further one costs a run and its rerun. A job that hangs since the last minute of the faults takes three hours at most to be noticed.
    const culprits = sim.world.defects.filter((d) => [...sim.live.values()].some((e) => sim.check.guilty(e, d))).length;
    bound = (3 + Math.log2(Math.max(2, sim.live.size))) * longestRun + 2 * culprits * longestRun + 3 * HOUR;
    let next = 0;
    sim.run(until + bound, () => sim.now >= next && ((next = sim.now + 5 * MIN), sim.now > until + 30 * MIN) && sim.check.pending().length === 0);
    sim.check.end(bound);
  } catch (error) {
    sim.check.broken.push({ rule: "threw", at: sim.now, text: error instanceof Error ? (error.stack ?? error.message).split("\n").slice(0, 4).join(" ") : String(error) });
  }
  const landed = sim.check.landings.reduce((sum, l) => sum + l.prs, 0);
  return {
    seed: options.seed, broken: sim.check.broken, landed, perDay: landed / (sim.now / (24 * HOUR)), runs: sim.world.stats.runs, reruns: sim.world.stats.reruns,
    waited: sim.check.waited, longestIdle: sim.check.longestIdle, cancelledMs: sim.world.stats.cancelledMs, outs: sim.check.outs, alone: sim.check.alone, neverCleared: sim.check.neverCleared, byPods: sim.check.byPods, steps: sim.steps, boundaries: sim.boundaries,
    ms: performance.now() - began, end: sim.now,
  };
}

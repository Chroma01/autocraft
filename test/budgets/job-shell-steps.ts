// The step test/budgets/job-shell.test.ts runs as a job (AUTOCRAFT_EXTRA_STEPS): what every step does through the job shell. It
// reads the settings and the tracked repos as steps do, then handles `n` items: a job item, a count, a progress line and a look at
// the cancel flag each. And the steps of test/budgets/job-pulse.test.ts: one that does nothing, and one that runs until it is let go.
import { setTimeout as sleep } from "node:timers/promises";
import { freshConfig, loadLiveConfig, loadTrackedRepos, setting } from "../../src/data/control/index.ts";
import { jobItem } from "../../src/runner/job-items.ts";
import type { StepDef } from "../../src/runner/steps.ts";

/** `long-probe` runs until this is false; `rounds` counts the looks its jobs took. */
export const probe = { hold: true, rounds: 0 };

const plain = (name: string, run: StepDef["run"]): StepDef => ({ name, title: name, description: "For the round-trip budget of the job shell.", stage: 0, requires: "operator", params: [], run });

export const steps: StepDef[] = [plain("idle-probe", async () => "nothing to do"), plain("long-probe", async (ctx) => {
  for (let i = 1; probe.hold; i++) {
    if (await ctx.cancelled()) return "cancelled";
    await ctx.timeUp();
    await jobItem(ctx.db, "app", i, "handled", ctx.log);
    ctx.handled(i);
    await ctx.progress(`round ${i}`);
    probe.rounds++;
    await sleep(5);
  }
  return "let go";
}), {
  name: "shell-probe",
  title: "Job shell probe",
  description: "Handles n items through the job shell, for its round-trip budget.",
  stage: 0,
  requires: "operator",
  params: [{ name: "n", label: "Items", kind: "int", min: 1, max: 10_000, default: 1 }],
  run: async (ctx) => {
    await Promise.all([setting(ctx.db, "jev_parallel"), loadTrackedRepos(ctx.db), loadLiveConfig(ctx.db), freshConfig(ctx.db, ["jev_parallel"])]);
    const n = Number(ctx.params.n);
    for (let i = 1; i <= n; i++) {
      if (await ctx.stopping()) return "stopped";
      await jobItem(ctx.db, "app", i, "handled", ctx.log);
      ctx.handled(i);
      await ctx.progress(`${i} of ${n}`);
    }
    return `${n} items`;
  },
}];

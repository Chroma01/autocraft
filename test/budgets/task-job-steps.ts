// The step test/budgets/task-job.test.ts runs as its task jobs (AUTOCRAFT_EXTRA_STEPS): the core's task step on the real session,
// workspace and turn code, with the world the test sets (`world`) in place of the cluster and GitHub.
import type { StepDef } from "../../src/runner/steps.ts";
import type { CoreDeps } from "../../src/runner/core-steps.ts";
import { stopParking } from "../../src/runner/park.ts";

export const world: { deps: Partial<CoreDeps> | null } = { deps: null };

export const steps: StepDef[] = [{
  name: "task",
  title: "Task (budget)",
  description: "The core's task step on the budget test's world.",
  stage: 7,
  requires: "operator",
  models: [],
  params: [
    { name: "repo", label: "Repo", kind: "repo", required: true },
    { name: "number", label: "Item", kind: "int", min: 1, max: 1_000_000_000, required: true },
    { name: "task", label: "Task", kind: "int", min: 1, max: 1_000_000_000_000, required: true },
    { name: "login", label: "Task Runner", kind: "login" },
  ],
  run: async (ctx) => {
    const { taskStep } = await import("../../src/runner/core-steps.ts");
    // Every wait parks at its first look, as in a job its host is stopping: the clock stands still in a measured run.
    stopParking();
    const r = await taskStep(ctx.db, new Date().toISOString(), world.deps!, {
      taskId: Number(ctx.params.task), login: String(ctx.params.login), item: { repo: String(ctx.params.repo), number: Number(ctx.params.number) },
      job: { id: ctx.job.id, resumes: ctx.job.resumes }, log: ctx.log,
    });
    return `${r.did}`;
  },
}];

// A task run's journal (task_run_stages, src/data/task/stages.ts): a stage records what it begins with before it starts, and its
// result when it ends, so the run's next job (after a park or a restart) goes on from the stage instead of replaying the step.
// The gate stage (src/task/session.ts turns): the report the session gave and the change it judges are recorded before the gate
// starts; a resumed run whose last call is that report's goes straight back to the gate (or past it, when its result is
// recorded) without asking the session again. Inside a stage, the gate's build tasks are marked read by the stage
// (src/task/build-check.ts), so only that stage, resumed, gets an ended task back. The turn state stage keeps the loop's counts and
// follow-ups as they were before its last turn, so a run that takes back that turn's call (after a park or a restart) goes on with them.
import { AsyncLocalStorage } from "node:async_hooks";
import type { StageRow } from "../data/task/index.ts";
import { SAVED_STATE_VERSION } from "../runner/saved-state.ts";
import { GATE_STAGE_PREFIX, type GateInput, type GateResult, type SessionReport, type TextProblem } from "./contract.ts";

/** The gate stage of the report call `callId` returned. */
export const gateStage = (callId: string): string => `${GATE_STAGE_PREFIX}${callId}`;

/** The asks a try's turn loop counts, each with its own cap (src/task/session.ts turns). */
export type TurnCounts = { refusals: number; reportAsks: number; emptyAsks: number; unusableAsks: number; lintAsks: number };

/** What a gate stage began with: the call that returned the report, the turn it was, the try's counts then, the report and the change. */
export type GateStageData = {
  call: string;
  turn: number;
  counts: TurnCounts;
  report: SessionReport;
  model?: string;
  input: Omit<GateInput, "task">;
};

/** A gate stage as the journal has it: its result once the gate returned, else null, and the saved-state version it was written in. */
export type GateStageRow = { stage: string; data: GateStageData; result: GateResult | null; version: number };

/**
 * A gate stage row as this build reads it (loadStage returns only rows of OLDEST_READ_VERSION or newer, and throws for a newer
 * one): a row of the version before SAVED_STATE_VERSION upgraded to the current shape, or null when it cannot be. Kept for one
 * release: update or drop it when SAVED_STATE_VERSION is raised. At version 1 the shapes of both versions are the same.
 */
export function gateStageOf(row: StageRow<unknown, unknown>): GateStageRow | null {
  if (row.version > SAVED_STATE_VERSION) return null;
  return { stage: row.stage, data: row.data as GateStageData, result: row.result as GateResult | null, version: row.version };
}

/** The stage that keeps a run's turn state (TurnState), written again before each turn that changes it. */
export const TURN_STATE_STAGE = "turn-state";

/**
 * A lint fix turn under way: the call whose report the posted-text lint refused, that report, the problems and the model it ran on.
 * Whatever keeps the fix turn from giving a report ends the try with this report, without the refused texts.
 */
export type LintFix = { call: string; report: SessionReport; problems: TextProblem[]; model?: string };

/**
 * A turn loop's state before its next turn: the turns taken, the asks counted, the follow-ups asked so far as a new session reads
 * them (the fresh prompt's tail), and the lint fix that turn is, if it is one.
 */
export type TurnState = { n: number; counts: TurnCounts; again: string[]; lint?: LintFix };

/** A turn state stage's data as this build reads it; null when it is not one. */
export function turnStateOf(row: StageRow<unknown, unknown> | null): TurnState | null {
  const d = row?.data as Partial<TurnState> | undefined;
  if (!d || !Number.isSafeInteger(d.n) || !d.counts || typeof d.counts !== "object" || !Array.isArray(d.again) || !d.again.every((x) => typeof x === "string")) return null;
  const c = d.counts as Partial<Record<keyof TurnCounts, unknown>>;
  const k = (v: unknown): number => (Number.isSafeInteger(v) ? v as number : 0);
  const lint = d.lint && typeof d.lint.call === "string" && d.lint.report && Array.isArray(d.lint.problems) ? d.lint : undefined;
  return {
    n: d.n!, counts: { refusals: k(c.refusals), reportAsks: k(c.reportAsks), emptyAsks: k(c.emptyAsks), unusableAsks: k(c.unusableAsks), lintAsks: k(c.lintAsks) },
    again: d.again, ...(lint && { lint }),
  };
}

/** A stage's name across runs, as build tasks record the stage that read them: `<run id>/<stage>`. */
export const stageRef = (runId: number, stage: string): string => `${runId}/${stage}`;

const current = new AsyncLocalStorage<string>();

/** Runs `fn` inside stage `ref` (stageRef). */
export const inStage = <T>(ref: string, fn: () => Promise<T>): Promise<T> => current.run(ref, fn);

/** The stage the code calling it runs in, or null. */
export const currentStage = (): string | null => current.getStore() ?? null;

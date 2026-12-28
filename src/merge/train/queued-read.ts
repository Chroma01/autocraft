// A model call without tools that a merge train queues and looks at until it ends: who broke a car (culprit.ts), why a car failed
// (src/train/car-read.ts), what holds the whole line up (src/train/line-look.ts).
import { callQueue } from "../../agents/call.ts";
import { finishCallRun } from "../../agents/runs.ts";
import { ensurePrompts } from "../../data/prompts/index.ts";
import * as runners from "../../data/runners/index.ts";
import type { Db } from "../../db/index.ts";
import { claudeArgs, claudeParts, claudePromptOf, withoutTaskBudget, type ClaudeInput } from "../../prompts/index.ts";
import { peekCall } from "../../remote/calls.ts";
import { callLevel } from "../../remote/level.ts";
import { tierOfModel } from "../../remote/mode.ts";

type ReadPrompt = "merge.culprit" | "merge.car-read" | "merge.line-look";

/**
 * Queued for the item core's merge step, not for the job that queues it: the job ends with its pass and the call outlives it. The PRs route
 * the call to runners that take them. `note` ends the instructions.
 */
export async function queueRead<K extends ReadPrompt>(db: Db, id: K, input: ClaudeInput[K], repo: string, prs: readonly number[], note = ""): Promise<number> {
  await ensurePrompts(db);
  const p = claudePromptOf(id), model = p.models[0]!;
  const { system, ...parts } = claudeParts(id, input, false, true);
  const rules = note ? `${system}\n\n${note}` : system;
  const items = prs.map((number) => ({ repo, number }));
  const tier = tierOfModel(model);
  return await runners.enqueueCall(db, {
    promptId: id, promptVersion: parts.version, tier, effort: p.effort, askedModel: model, items, level: await callLevel(db, items[0]),
    maxAttempts: p.limits.attempts, job: { jobId: null, step: "merge", stage: 6, cls: callQueue(id).cls, repo },
    bundle: {
      promptId: id, promptVersion: parts.version, tier, effort: p.effort, timeoutSeconds: p.limits.timeoutSeconds, maxTurns: null,
      stdin: parts.stdin, system: rules, mounts: [], mcpServers: [], keepSession: false,
      hints: { claude: { args: withoutTaskBudget(claudeArgs(id, model, false, undefined, rules)) } },
    },
  });
}

/** Where a queued read stands: `waiting` while queued or running; `done` with what `parse` makes of its reply (null: it did not parse); `failed`. */
export type QueuedRead<T> = { state: "waiting" } | { state: "done"; answer: T | null } | { state: "failed"; error: string };

export async function lookAtRead<T>(db: Db, id: number, parse: (text: string) => T | undefined): Promise<QueuedRead<T>> {
  const o = await peekCall(db, id);
  if (o.state === "waiting") return o;
  if (o.state === "unclaimed") return { state: "failed", error: "the call was not taken" };
  await finishCallRun(db, o);
  if (o.state === "failed") return { state: "failed", error: o.error };
  return { state: "done", answer: parse(o.text) ?? null };
}

/** Looks at a queued read every `every` ms until it ends, or until `stop`. A string: why there is no answer. */
export async function waitForRead<T>(look: () => Promise<QueuedRead<T>>, stop: number, every: number): Promise<{ answer: T } | string> {
  for (;; await new Promise((next) => setTimeout(next, every))) {
    const read = await look();
    if (read.state === "failed") return `the call failed: ${read.error.slice(0, 300)}`;
    if (read.state === "done") return read.answer === null ? "the reply could not be read" : { answer: read.answer };
    if (Date.now() >= stop) return "the call did not end in time";
  }
}

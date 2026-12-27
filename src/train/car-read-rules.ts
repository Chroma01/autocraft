// When a model is asked why a car failed (car-read.ts). Beside the rules: its answer is stored and logged, and nothing waits for it.
import { testsOwnCode } from "./checks.ts";
import { ask, jobKey, type View } from "./view.ts";

/**
 * Once for each red car of the line, when its run has ended and its logs are read: the moment a rule may act on it. The car may be replaced
 * in this very step. A run that tested other code than the car's is left out, as for the diagnosis, and so is one whose logs say nothing.
 */
export function askCarReads(v: View): void {
  if (!v.s.train.carRead) return;
  for (const { car, tip, reading } of v.line) {
    if (!reading?.ended || reading.passes || reading.unread.length || !testsOwnCode(tip) || !reading.failed.some(({ skipped, opaque }) => !skipped && !opaque)) continue;
    const input = { sha: car.tip.sha };
    ask(v, { key: jobKey({ kind: "car read", input }), requestedAt: v.now, kind: "car read", input, result: null }, `the CI of ${input.sha} failed`);
  }
}

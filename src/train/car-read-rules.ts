// When a model is asked why a car failed (car-read.ts). Its answer is stored and logged. What it does to the train with `on` is in car-read-verdicts.ts.
import { testsOwnCode } from "./checks.ts";
import { ask, jobKey, type Placed, type View } from "./view.ts";

/**
 * Whether the car's run has ended with failures and its logs are read: the moment a rule may act on it. A run that tested other code than the
 * car's is left out, as for the diagnosis, and so is one whose logs say nothing.
 */
export const hasFailed = ({ tip, reading }: Placed): boolean =>
  !!reading?.ended && !reading.passes && !reading.unread.length && !!testsOwnCode(tip) && reading.failed.some(({ skipped, opaque }) => !skipped && !opaque);

/** Once for each such car of the line. The car may be replaced in this very step. */
export function askCarReads(v: View): void {
  if (!v.s.train.carRead) return;
  for (const { car } of v.line.filter(hasFailed)) {
    const input = { sha: car.tip.sha };
    ask(v, { key: jobKey({ kind: "car read", input }), requestedAt: v.now, kind: "car read", input, result: null }, `the CI of ${input.sha} failed`);
  }
}

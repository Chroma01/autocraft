// The checks a car must pass: the operator's list, or those the newest landed cars ran; and always those GitHub's rules require.
import { MERGE_CHECK_NAME } from "../item/contract.ts";
import type { Tip, Train } from "./types.ts";

type Check = Train["expected"][number];
export type Expected = {
  checks: Check[]; from: "operator" | "learned";
  /** Learned checks that report nowhere any more, so no car waits for them. */
  dropped: string[];
  /** The names GitHub's rules require; null before they were read: until then nothing lands. */
  required: string[] | null;
};
/** A check of a landed car. `ran`: it came to success or failure; one that was skipped says nothing of what the next car must pass. */
export type Ran = { name: string; app: string; ran: boolean; ms: number | null };

const MIN_MS = 60_000;

/**
 * The checks that ran in the newest landed cars (newest first) without a gap: in each of the last two at least, so a check that only
 * some cars have is not waited for, and a new one counts from its second landing.
 */
export function learned(cars: readonly (readonly Ran[])[], optional: (name: string) => boolean): Check[] {
  const [newest = []] = cars;
  return newest.filter((c) => c.ran && c.name !== MERGE_CHECK_NAME && !optional(c.name)).flatMap(({ name, app }) => {
    const seen = cars.map((car) => car.find((c) => c.name === name && c.app === app));
    const gap = seen.findIndex((c) => !c?.ran);
    if ((gap >= 0 && gap < 2) || (gap >= 0 && seen.slice(gap).some((c) => c?.ran))) return [];
    return [{ name, app, usualMs: Math.max(MIN_MS, ...seen.flatMap((c) => (c?.ms ? [c.ms] : []))) }];
  });
}

/** Whether a learned check is gone: a car's run ended without it, and none of the newest pull requests (the names each reported) has it. */
export function isGone(check: Check, all: readonly Check[], tips: readonly Tip[], recent: readonly (readonly string[])[], now: number): boolean {
  if (!recent.length || recent.some((names) => names.includes(check.name))) return false;
  return tips.some((tip) => {
    if (tip.checks.is !== "known" || tip.pull.is !== "known" || !tip.pull.value || now - tip.pull.value.openedAt < check.usualMs) return false;
    const attempts = (c: Check) => (tip.checks.is === "known" ? tip.checks.value.find((x) => x.name === c.name && x.app === c.app)?.attempts ?? [] : []);
    const others = all.filter((c) => c !== check);
    return !attempts(check).length && others.length > 0 && others.every((c) => attempts(c).at(-1)?.endedAt);
  });
}

/** The list with the required checks. The app of one that no landed car ran is the one that reports it now, else GitHub Actions. */
export function withRequired(checks: readonly Check[], required: readonly string[], tips: readonly Tip[]): Check[] {
  const usualMs = Math.max(30 * MIN_MS, ...checks.map((c) => c.usualMs));
  const more = required.filter((name) => name !== MERGE_CHECK_NAME && !checks.some((c) => c.name === name)).map((name) => {
    const apps = new Set(tips.flatMap((t) => (t.checks.is === "known" ? t.checks.value.filter((c) => c.name === name).map((c) => c.app) : [])));
    return { name, app: apps.size === 1 ? [...apps][0]! : "github-actions", usualMs };
  });
  return [...checks, ...more];
}

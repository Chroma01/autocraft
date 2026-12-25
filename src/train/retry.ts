// The one retry rule, for everything we wait on from outside: try again after 30 s, doubling to 10 min, for ever.
import type { Entry, Job, Wait } from "./types.ts";

/** How a refusal begins that no later try can change. Any other refusal may be over the next time. */
export const FOR_GOOD = "for good: ";

const FIRST_MS = 30_000;
const LONGEST_MS = 10 * 60_000;
const TELL_AFTER_MS = 30 * 60_000;
const JOB_DEADLINE_MS = 20 * 60_000;

/** Up to a fifth more, from the name and the try, so that many waits of one outage do not all end at once. */
function jitter(what: string, tries: number): number {
  let hash = tries;
  for (const char of what) hash = (hash * 31 + char.charCodeAt(0)) % 1009;
  return 1 + hash / 5045;
}

/** Whether it may be tried now. What was never tried is due. */
export function due(wait: Wait | undefined, now: number): boolean {
  return !wait || wait.nextAt <= now;
}

/** The row after one more try. */
export function tried(wait: Wait | undefined, what: string, now: number): Wait {
  const tries = (wait?.tries ?? 0) + 1;
  const pause = Math.min(FIRST_MS * 2 ** Math.min(tries - 1, 10), LONGEST_MS) * jitter(what, tries);
  return { what, firstAt: wait?.firstAt ?? now, tries, nextAt: now + pause, toldAt: wait?.toldAt ?? null, last: null };
}

/** The row after the try got no usable answer. `retryAfter` is what the service asked for, in ms. */
export function unanswered(wait: Wait, last: NonNullable<Wait["last"]>, now: number, retryAfter = 0): Wait {
  return { ...wait, last, nextAt: Math.max(wait.nextAt, now + retryAfter) };
}

/** Whether it went unanswered for 30 min. */
export function isLong(wait: Wait | undefined, now: number): boolean {
  return wait !== undefined && now - wait.firstAt >= TELL_AFTER_MS;
}

/** Whether a person should hear of it: once. */
export function shouldTell(wait: Wait, now: number): boolean {
  return wait.toldAt === null && isLong(wait, now);
}

/** Whether to go on without the job's answer. A late answer is still used. */
export function overdue(job: Job, now: number): boolean {
  return now - job.requestedAt >= JOB_DEADLINE_MS;
}

/** Approvals come in bursts: wait until none came for 2 min, but let nobody wait more than 10. */
export function settled(entries: Entry[], now: number): boolean {
  const times = entries.map((entry) => entry.admittedAt);
  return times.length > 0 && (now - Math.max(...times) >= 2 * 60_000 || now - Math.min(...times) >= 10 * 60_000);
}

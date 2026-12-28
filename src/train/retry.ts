// The one retry rule, for everything we wait on from outside: try again after 30 s, doubling to 10 min, for ever.
import type { Entry, Job, Wait } from "./types.ts";

/** How a refusal begins that no later try can change. Any other refusal may be over the next time. */
export const FOR_GOOD = "for good: ";
/**
 * Sessions for one conflict, whatever they ended with: none left a resolution that fits. When all were on the commit it is met on now,
 * the entry goes out and a person is asked; when some were on others, it waits for a commit it merges onto, without another session.
 * A task that ended before its session was asked, as one whose base is gone from GitHub, does not count towards those on other commits.
 * Nor does one whose end may have been about the commit it was made onto (countsAsTry).
 */
export const SESSIONS = 2;
/** The same when a check never appeared on a commit and nothing can start it there. */
export const MISSING = `${FOR_GOOD}a check is missing: `;
/** How a refusal begins when nobody was asked for an answer, so that a person does not hear of a wait for one. */
export const NOT_ASKED = "not asked: ";
/** The same for a conflict that has had all its sessions. */
export const NO_SESSION_LEFT = `${NOT_ASKED}no session is left: `;
/** The same for a conflict met on a commit that sessions cannot work on. A later commit may do. */
export const BASE_REFUSED = `${NOT_ASKED}the base takes no resolution`;
const refusedWith = (start: string) => ({ last }: Wait): boolean => last?.is === "refused" && last.text.startsWith(start);
export const isMissing = refusedWith(MISSING);
export const isNotAsked = refusedWith(NOT_ASKED);
export const hasNoSessionLeft = refusedWith(NO_SESSION_LEFT);
export const isBaseRefused = refusedWith(BASE_REFUSED);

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

/** Whether one of them has waited for as long as a burst of approvals may keep anybody waiting. */
export const waitedLong = (entries: Entry[], now: number): boolean => entries.some((entry) => now - entry.admittedAt >= 10 * 60_000);

/** Approvals come in bursts: wait until none came for 2 min, but let nobody wait too long. */
export function settled(entries: Entry[], now: number): boolean {
  return entries.length > 0 && (now - Math.max(...entries.map((entry) => entry.admittedAt)) >= 2 * 60_000 || waitedLong(entries, now));
}

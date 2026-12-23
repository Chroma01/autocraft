// The wait of a wave: calls queued together (enqueueCalls) whose replies are stored together. awaitCall reads its call at every wake
// of it; a wave reads all of its calls once, when the last of them has ended.
import { allocation, throwIfHalted, throwIfSwitchedOff } from "../agents/call.ts";
import { onWake, wakeKey, wakeListening } from "../data/jobs/index.ts";
import * as runners from "../data/runners/index.ts";
import type { Db } from "../db/index.ts";
import { currentScope } from "../runner/job-scope.ts";
import { callEnd, type CallEnd } from "./calls.ts";
import { SEEN_EVERY_MS } from "./room.ts";
import { scaled } from "./time-scale.ts";

/**
 * How long a wave waits for its last reply before it takes the replies that arrived, one wait per look in turn (the last repeats): a
 * slow call then holds back the others' answers for no longer. Each look also ends a lost lease and stamps the open calls as awaited until
 * the next one, so the first must come within CALLER_STALE_MS of the calls' queueing.
 */
export const WAVE_LOOKS_MS: readonly number[] = [SEEN_EVERY_MS, scaled(2 * 60_000), scaled(8 * 60_000), scaled(30 * 60_000)];

/**
 * Waits until every call of `ids` has ended and gives `hand` how each did: all of them after one read, or at a look (WAVE_LOOKS_MS)
 * those that ended by then. `hand` stores what they answered and marks them read (runners.takeRepliesQuery) in one write: until then a
 * reply stays in the database for a resumed run to adopt. While wakes do not reach the process (SQLite, a listening connection that is
 * down) the calls are read every allocation.pollMs.
 *
 * Once the job is cancelled or the pipeline or its repo is switched off, the queued calls are withdrawn, the leased ones run to their
 * end, and the halt is thrown after the last `hand`. The switches are looked at every SEEN_EVERY_MS, from memory. A job that was cut
 * ends the wait at once with its JobEndedError.
 */
export async function awaitCalls(db: Db, ids: readonly number[], hand: (ended: ReadonlyMap<number, CallEnd>) => Promise<void>, o: { log?: (line: string) => void } = {}): Promise<void> {
  const log = o.log ?? console.log, signal = currentScope()?.signal;
  const left = new Set(ids), woken = new Set<number>(), ended = new Map<number, CallEnd>();
  const allWoken = (): boolean => [...left].every((id) => woken.has(id));
  let ring: (() => void) | null = null;
  const offs = [...left].map((id) => onWake(db, [wakeKey.call(id)], () => { woken.add(id); ring?.(); }));
  /** Until every open call was woken, or `ms` passed. */
  const pause = (ms: number): Promise<void> => new Promise((resolve, reject) => {
    const stop = (): void => { clearTimeout(timer); signal?.removeEventListener("abort", cut); ring = null; };
    const cut = (): void => { stop(); reject(signal!.reason as Error); };
    const timer = setTimeout(() => { stop(); resolve(); }, Math.max(0, ms));
    signal?.addEventListener("abort", cut, { once: true });
    ring = () => { if (allWoken()) { stop(); resolve(); } };
    ring();
  });
  let halt: { e: unknown } | null = null;
  const halted = async (check: () => Promise<void>): Promise<void> => { if (!halt) await check().catch((e: unknown) => { halt = { e }; }); };
  let looks = 0, lookAt = Date.now() + WAVE_LOOKS_MS[0]!;
  try {
    while (left.size) {
      signal?.throwIfAborted();
      // Before the read: wakes that start to reach the process during it may have come too late for it, so it is made again.
      const listening = wakeListening(db), now = Date.now(), look = now >= lookAt;
      woken.clear();
      const polls = await runners.loadCallPolls(db, [...left], now);
      const over = [...left].filter((id) => polls.get(id)!.lost || polls.get(id)!.gone);
      if (over.length) {
        await runners.expireLeases(db, { now, ids: over });
        for (const [id, p] of await runners.loadCallPolls(db, over, now)) polls.set(id, p);
      }
      const queued: number[] = [];
      for (const id of [...left]) {
        const call = polls.get(id)!.call, end = callEnd(call);
        if (end) {
          ended.set(id, end);
          left.delete(id);
        } else if (call?.state === "queued") queued.push(id);
      }
      if (look && left.size) await halted(() => throwIfHalted("waiting for a user-local helper"));
      const why = halt as { e: unknown } | null;
      if (why && queued.length) {
        const gone = await runners.withdrawCalls(db, queued.map((id) => ({ id, reason: (why.e as Error).message })), { states: ["queued"] });
        // The wait ended them itself, so it has read their end.
        await runners.takeReplies(db, gone, Date.now());
        for (const id of gone) left.delete(id);
      }
      if (ended.size && (look || !left.size)) {
        await hand(new Map(ended));
        ended.clear();
      }
      if (!left.size) break;
      if (look) {
        lookAt = Date.now() + WAVE_LOOKS_MS[Math.min(++looks, WAVE_LOOKS_MS.length - 1)]!;
        await runners.markCallersSeen(db, [...left], lookAt);
        log(`waiting for ${left.size} of ${ids.length} model calls (${queued.length} in the queue)`);
      }
      if (!listening) {
        await pause(allocation.pollMs);
        await halted(throwIfSwitchedOff);
        continue;
      }
      while (!allWoken() && Date.now() < lookAt) {
        await pause(Math.min(SEEN_EVERY_MS, lookAt - Date.now()));
        if (halt) continue;
        await halted(throwIfSwitchedOff);
        if (halt) break;
      }
    }
  } finally {
    for (const off of offs) off();
  }
  if (halt) throw (halt as { e: unknown }).e;
}

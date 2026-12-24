// The replay's clock: the wall clock plus an offset, which the parent moves on while nothing works. Every Date of a process that loads
// this module reads it. The waits of the train's own polls (10 s) end by this clock, so a poll takes no real time.
export const Wall = globalThis.Date;
/** src/train/judge.ts and pins.ts look again this often. */
const POLL_MS = 10_000;
let offset = Number(process.env.REPLAY_OFFSET ?? 0);
const polls = new Set<{ at: number; go: () => void }>();

export const clockOffset = (): number => offset;
/** How many polls wait for the clock. */
export const waiting = (): number => polls.size;
export const setOffset = (ms: number): void => {
  offset = ms;
  for (const p of polls) if (p.at <= Date.now()) { polls.delete(p); p.go(); }
};

globalThis.Date = class extends Wall {
  constructor(...a: unknown[]) { if (a.length) super(...(a as [number])); else super(Wall.now() + offset); }
  static override now(): number { return Wall.now() + offset; }
} as DateConstructor;

if (process.env.REPLAY_WORKER) {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => {
    if (ms !== POLL_MS || !/src\/train\/(judge|pins)\.ts/.test(new Error().stack ?? "")) return real(fn, ms, ...a);
    polls.add({ at: Date.now() + ms, go: () => fn(...a) });
    return { unref() {}, ref() {} };
  }) as unknown as typeof setTimeout;
}

// The replay's clock: the wall clock plus an offset, which the parent moves on while nothing works. Every Date of a process that loads
// this module reads it. In a worker the train's own polls of a job's answer, and its holds on jobs, go by this clock too.
export const Wall = globalThis.Date;
let offset = Number(process.env.REPLAY_OFFSET ?? 0);
type Timer = { at: number; every: number; go: () => void; shared?: boolean };
const polls = new Set<Timer>(), holds = new Set<Timer>();

export const clockOffset = (): number => offset;
/** How many polls wait for the clock: `shared` the one that all resolutions of a repository wait on, or those of one job each. */
export const waiting = (shared: boolean): number => [...polls].filter((p) => p.shared === shared).length;
export const setOffset = (ms: number): void => {
  offset = ms;
  for (const p of polls) if (p.at <= Date.now()) { polls.delete(p); p.go(); }
  for (const h of holds) if (h.at <= Date.now()) { h.at = Date.now() + h.every; h.go(); }
};

globalThis.Date = class extends Wall {
  constructor(...a: unknown[]) { if (a.length) super(...(a as [number])); else super(Wall.now() + offset); }
  static override now(): number { return Wall.now() + offset; }
} as DateConstructor;

if (process.env.REPLAY_WORKER) {
  const { setTimeout: later, setInterval: often, clearInterval: end, clearTimeout: stop } = globalThis;
  // Real time goes on in a long build too, whose worker must keep its hold.
  often(() => setOffset(offset), 1000).unref();
  const isFrom = (file: RegExp): boolean => file.test(new Error().stack ?? "");
  globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms = 0, ...a: unknown[]) => {
    if (ms < 10_000 || !isFrom(/src\/train\/(judge|pins)\.ts/)) return later(fn, ms, ...a);
    const poll: Timer & { unref(): void; ref(): void } = { at: Date.now() + ms, every: ms, go: () => fn(...a), shared: isFrom(/at (async )?rounds /), unref() {}, ref() {} };
    polls.add(poll);
    return poll;
  }) as unknown as typeof setTimeout;
  globalThis.setInterval = ((fn: () => void, ms: number, ...a: unknown[]) => {
    if (!isFrom(/src\/train\/running\.ts/)) return often(fn, ms, ...(a as []));
    const hold: Timer & { unref(): object; ref(): object } = { at: Date.now() + ms, every: ms, go: fn, unref: () => hold, ref: () => hold };
    holds.add(hold);
    return hold;
  }) as unknown as typeof setInterval;
  globalThis.clearTimeout = ((one: unknown) => { if (!polls.delete(one as Timer)) stop(one as NodeJS.Timeout); }) as typeof clearTimeout;
  globalThis.clearInterval = ((one: unknown) => { if (!holds.delete(one as Timer)) end(one as NodeJS.Timeout); }) as typeof clearInterval;
}

// Every fault by name with its rate. A fault is decided by the seed and by what it hits, so switching one off, or taking a pull request
// away, changes no other. The names of `LOAD` are what people do on a normal day; "bare" is a day without any of it.
import { HOUR, MIN, TEST_JOBS, roll, type Infra } from "./world.ts";
import type { Check } from "../../../src/train/types.ts";

/** Share of the pull requests, except where a comment says otherwise. */
export const LOAD: Record<string, number> = {
  exits: 0.015, pushes: 0.3, comments: 1.5, conflicts: 0.02, mergedbyhand: 0.004,
  /** Commits a day on the default branch, and pins a day. */
  outside: 6, pin: 0.5,
  /** Share of the commits of the default branch that get no run of their own. */
  unrun: 0.3,
};
export const FAULTS: Record<string, number> = {
  // Per call to the outside.
  noanswer: 0.03, refused: 0.01, stale: 0.03, doneerror: 0.05, lie: 0.02,
  /** Windows a day. */
  outage: 2, mirror: 1,
  // Per webhook.
  late: 0.1, doubled: 0.1, lost: 0.1,
  // Per run, or per job of it.
  norun: 0.05, hang: 0.005, jobcancelled: 0.01, setupfails: 0.01, absent: 0.005, flaky: 0.02, foreign: 0.3, loglost: 0.05, stopsearly: 0.2, pullclosed: 0.02, branchgone: 0.02,
  // Per pull request.
  culprit: 0.01, pair: 0.004, hidden: 0.003, badresolution: 0.2,
  /** Pull requests that need a craft-libs commit of their own, so that most cars have a pin commit. Only by name: "all,repins". */
  repins: 0.1,
  // Per day; samered: per red default branch, a pull request that breaks the same test; strict: per seed.
  pinbreaks: 1, redmain: 1.5, samered: 0.4, rewind: 0.5, strict: 0.3,
  // Per action boundary, per step or per build; pods: a second pod runs; depth: changes a day.
  kill: 0.01, cut: 0.02, pods: 1, clone: 0.05, gitkilled: 0.1, shortbuild: 0.05, depth: 6,
  // Per question to the model.
  slow: 0.15, silent: 0.1, unsure: 0.15, wrongentry: 0.07, wrongoutside: 0.07, strayentry: 0.05,
  // Per check of a car in the build pods, when they check cars. One that is wrong finds a failure that is not there; the model may name a wrong entry for one, and say that it is not sure.
  podslow: 0.15, podlost: 0.15, podwrong: 0.04,
};
export const NAMES = [...Object.keys(LOAD), ...Object.keys(FAULTS)];

/** all, "all,repins", none (only the load), bare (nothing), or names, which come on top of the load; "only:a,b" is exactly these. */
export function pick(text: string): string[] {
  const all = NAMES.filter((name) => name !== "repins");
  if (text === "all") return all;
  if (text === "all,repins") return NAMES;
  if (text === "none") return Object.keys(LOAD);
  if (text === "bare" || text === "only:") return [];
  const names = text.replace("only:", "").split(",");
  const wrong = names.find((n) => !NAMES.includes(n));
  if (wrong) throw new Error(`no fault is named ${wrong}: ${NAMES.join(" ")}`);
  return text.startsWith("only:") ? names : [...new Set([...Object.keys(LOAD), ...names])];
}

export type Mode = "ok" | "noanswer" | "refused" | "stale" | "doneerror" | "lie";

export class Faults {
  readonly seed: string;
  readonly on: Set<string>;
  /** From here on the outside works. */
  readonly until: number;
  private readonly scale: number;
  private readonly counts = new Map<string, number>();
  private readonly windows: Record<"outage" | "mirror", { from: number; to: number }[]>;

  constructor(seed: string, on: string[], scale: number, until: number) {
    this.seed = seed;
    this.on = new Set(on);
    this.scale = scale;
    this.until = until;
    const windows = (name: "outage" | "mirror", shortest: number, longest: number) =>
      Array.from({ length: Math.round(this.rate(name) * Math.max(1, until / (24 * HOUR))) }, (_, i) => {
        const from = this.roll(`${name} from ${i}`) * until;
        return { from, to: Math.min(until, from + shortest + this.roll(`${name} long ${i}`) * (longest - shortest)) };
      });
    this.windows = { outage: windows("outage", 3 * MIN, 45 * MIN), mirror: windows("mirror", 20 * MIN, 90 * MIN) };
  }

  roll(key: string): number {
    return roll(`${this.seed} ${key}`);
  }
  rate(name: string): number {
    return this.on.has(name) ? (LOAD[name] ?? FAULTS[name]!) * (LOAD[name] === undefined ? this.scale : 1) : 0;
  }
  /** Whether the fault hits this thing. */
  hits(name: string, key: string, at = 0): boolean {
    const rate = at < this.until ? this.rate(name) : 0;
    return rate > 0 && this.roll(`${name} ${key}`) < rate;
  }
  /** Numbers the calls with one key, so that each try of the same thing gets its own luck. */
  nth(key: string): string {
    const n = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, n);
    return `${key} #${n}`;
  }
  /** How one call to the outside goes. Only a read can be stale. */
  mode(call: string, at: number, kind: "read" | "write"): Mode {
    if (at >= this.until) return "ok";
    if (this.windows.outage.some((w) => w.from <= at && at < w.to)) return "noanswer";
    const key = this.nth(call);
    const modes: Mode[] = kind === "read" ? ["noanswer", "refused", "stale", "lie"] : ["noanswer", "refused", "doneerror", "lie"];
    return modes.find((m) => this.hits(m, key)) ?? "ok";
  }
  /** What breaks jobs. A job that started before the end of the faults may still suffer. */
  infra: Infra = (sha, job, n, start) => {
    const key = `${sha} ${job} ${n}`;
    if (start >= this.until) return null;
    if (this.windows.mirror.some((w) => w.from <= start && start < w.to)) return { kind: "setup" };
    if (this.hits("hang", key)) return { kind: "hang" };
    if (this.hits("jobcancelled", key)) return { kind: "cancelled" };
    if (this.hits("setupfails", key)) return { kind: "setup" };
    // A check that never appeared has no attempt to count, so each start of it gets its own luck.
    if (this.hits("absent", this.nth(key))) return { kind: "absent" };
    // A few tests are flaky, not every test a little.
    if (TEST_JOBS.includes(job) && this.hits("flaky", key)) return { kind: "flaky", test: `flaky-${job}-${Math.floor(this.roll(`which ${key}`) * 6)}` };
    return null;
  };
  /** A review bot that reports success under the name of a check of ours. */
  foreign = (sha: string): Check[] => !this.hits("foreign", sha) ? [] : [{
    name: "test-1", app: "review-bot", attempts: [{ n: 1, state: "success", startedAt: 0, endedAt: 1, failure: null }],
  }];
  /** When a webhook arrives; none: it is lost. */
  hooks(key: string, at: number): number[] {
    const nth = this.nth(`hook ${key}`);
    if (this.hits("lost", nth, at)) return [];
    const first = at + 2_000 + (this.hits("late", nth, at) ? this.roll(`late by ${nth}`) * 30 * MIN : 0);
    return this.hits("doubled", nth, at) ? [first, first + this.roll(`double ${nth}`) * 10 * MIN] : [first];
  }
}

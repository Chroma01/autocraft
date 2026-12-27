// Simulated days of the merge train: node scripts/trainsim.ts --seeds 1-1000 --jobs 4 --prs 600 --faults all|none|bare|<names>|only:<names> --scale 1
// --check watch|on: the build pods check each car too. --own: pull requests have CI runs of their own, and may land without a car. --killeach: one run for each action boundary of each seed, killed there. --decide: a file with another decide. --each: every fault alone, a line each. --only: the pull requests by number, or none. --log: what happened in the first seed. --shrink: the fewest pull requests and faults that still break it, or --rule.
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { FAULTS, pick } from "../test/sim/newtrain/faults.ts";
import { run, type RunOptions, type RunResult } from "../test/sim/newtrain/run.ts";
import { HOUR } from "../test/sim/newtrain/world.ts";

const { values: args } = parseArgs({ options: {
  seeds: { type: "string", default: "1-20" }, jobs: { type: "string", default: "4" }, prs: { type: "string", default: "600" }, faults: { type: "string", default: "all" },
  scale: { type: "string", default: "1" }, only: { type: "string" }, part: { type: "string" }, each: { type: "boolean" }, shrink: { type: "boolean" }, log: { type: "boolean" },
  decide: { type: "string" }, rule: { type: "string" },
  check: { type: "string" }, depth: { type: "string" }, burst: { type: "string" }, hours: { type: "string" }, killeach: { type: "boolean" }, own: { type: "boolean" },
} });
const [first, last = first] = args.seeds.split("-").map(Number) as [number, number?];
const prs = Number(args.prs);
const only = args.only === "none" ? [] : args.only?.split(",").map(Number);
const other = args.decide ? ((await import(resolve(args.decide))) as { decide: RunOptions["decide"] }).decide : undefined;
const options = (seed: number, faults: string): RunOptions => ({ seed, prs, faults: pick(faults), scale: Number(args.scale), only, decide: other, ownCi: args.own, carCheck: args.check === "on" || args.check === "watch" ? args.check : undefined,
  depth: args.depth ? Number(args.depth) : undefined, burst: args.burst ? Number(args.burst) : undefined, hours: args.hours ? Number(args.hours) : undefined });

if (args.part !== undefined) {
  if (args.killeach) for (let seed = first; seed <= last; seed++) {
    const { boundaries } = run(options(seed, args.faults));
    for (let killAt = 1 + Number(args.part); killAt <= boundaries; killAt += Number(args.jobs)) console.log(JSON.stringify(run({ ...options(seed, args.faults), killAt })));
  } else for (let seed = first + Number(args.part); seed <= last; seed += Number(args.jobs)) console.log(JSON.stringify(run(options(seed, args.faults))));
} else if (args.shrink) shrink(options(first, args.faults));
else if (args.log) {
  const result = run({ ...options(first, args.faults), log: (line) => console.log(line) });
  report(args.faults, [result]);
} else for (const faults of args.each ? ["bare", "none", ...Object.keys(FAULTS).map(alone), "all"] : [args.faults]) report(faults, await spread(faults));

/** The options that change what a seed does, beside its pull requests and faults. */
function load(): string[] {
  return [...(args.own ? ["--own"] : []), ...(["decide", "check", "depth", "burst", "hours"] as const).flatMap((name) => (args[name] ? [`--${name}`, args[name]] : []))];
}

/** Some faults show only when something else fails. */
function alone(fault: string): string {
  if (fault === "stopsearly") return `culprit,redmain,${fault}`;
  return ["slow", "silent", "unsure", "wrongentry", "wrongoutside", "strayentry"].includes(fault) ? `culprit,flaky,${fault}` : fault;
}

async function spread(faults: string): Promise<RunResult[]> {
  const results: RunResult[] = [];
  const passed = ["--seeds", args.seeds, "--jobs", args.jobs, "--prs", args.prs, "--scale", args.scale, "--faults", faults, ...(args.only ? ["--only", args.only] : []), ...load(), ...(args.killeach ? ["--killeach"] : [])];
  await Promise.all(Array.from({ length: Number(args.jobs) }, async (_, part) => {
    const child = spawn(process.execPath, ["--no-warnings", import.meta.filename, ...passed, "--part", String(part)], { stdio: ["ignore", "pipe", "inherit"] });
    for await (const line of createInterface({ input: child.stdout })) results.push(JSON.parse(line) as RunResult);
  }));
  return results.toSorted((a, b) => a.seed - b.seed);
}

function report(name: string, results: RunResult[]): void {
  const sum = (of: (r: RunResult) => number) => results.reduce((total, r) => total + of(r), 0);
  const waited = results.flatMap((r) => r.waited).toSorted((a, b) => a - b);
  const hours = (ms: number | undefined) => ((ms ?? 0) / HOUR).toFixed(1);
  const outs: Record<string, number> = {};
  for (const r of results) for (const [reason, n] of Object.entries(r.outs)) outs[reason] = (outs[reason] ?? 0) + n;
  const missing = args.killeach ? 0 : last - first + 1 - results.length;
  console.log(`${name}: ${results.length} ${args.killeach ? "kills" : "seeds"}${missing && !args.log ? `, ${missing} DID NOT FINISH` : ""}, ${results.filter((r) => r.broken.length).length} broke a rule; `
    + `landed ${Math.round(sum((r) => r.perDay) / results.length)}/day, ${(sum((r) => r.runs) / sum((r) => r.landed)).toFixed(3)} runs per PR, `
    + `to landing ${hours(waited[Math.floor(waited.length / 2)])} h median ${hours(waited[Math.floor(waited.length * 0.95)])} h 95%, `
    + `longest without a landing ${hours(Math.max(...results.map((r) => r.longestIdle)))} h, cancelled ${hours(sum((r) => r.cancelledMs) / results.length)} h/seed, `
    + `${Math.round(sum((r) => r.ms) / results.length)} ms/seed, ${(1000 * sum((r) => r.neverCleared.length) / sum((r) => r.landed)).toFixed(2)} wrongly out per 1000; out ${JSON.stringify(outs)}`
    + (args.check === "on" ? `, by the build pods ${sum((r) => r.byPods.right)} rightly, ${sum((r) => r.byPods.wrong)} wrongly` : ""));
  const wrong = results.filter((r) => r.neverCleared.length).map((r) => `${r.seed}: PR ${r.neverCleared.join(" ")}`);
  if (wrong.length) console.log(`  wrongly out by seed: ${wrong.join(", ")}`);
  const rules = new Map<string, RunResult[]>();
  for (const r of results) for (const b of r.broken) rules.set(b.rule, [...(rules.get(b.rule) ?? []), r]);
  for (const [rule, seeds] of [...rules].toSorted((a, b) => b[1].length - a[1].length))
    console.log(`  ${rule}: ${seeds.length} seeds, first ${seeds.slice(0, 6).map((r) => r.seed).join(" ")}: ${seeds[0]!.broken.find((b) => b.rule === rule)!.text.slice(0, 260)}`);
}

/** Takes away halves, then quarters, and so on, as long as the first rule that broke still breaks. */
function shrink(from: RunOptions): void {
  const rule = run(from).broken.find((b) => args.rule === undefined || b.rule.startsWith(args.rule))?.rule;
  if (!rule) { console.log("nothing is broken"); return; }
  const breaks = (o: RunOptions) => run(o).broken.some((b) => b.rule === rule);
  const fewest = <T>(all: T[], still: (some: T[]) => boolean): T[] => {
    let kept = all;
    for (let size = Math.ceil(kept.length / 2); kept.length; size = Math.ceil(size / 2)) {
      for (let i = 0; i < kept.length;) {
        const less = [...kept.slice(0, i), ...kept.slice(i + size)];
        if (still(less)) kept = less;
        else i += size;
      }
      if (size === 1) break;
    }
    return kept;
  };
  const all = Array.from({ length: prs }, (_, i) => i);
  // Few pull requests first: they make the rest quick.
  let kept = fewest(from.only ?? all, (some) => breaks({ ...from, only: some }));
  const faults = fewest(from.faults, (some) => breaks({ ...from, faults: some, only: kept }));
  kept = fewest(kept, (some) => breaks({ ...from, faults, only: some }));
  const result = run({ ...from, faults, only: kept });
  console.log(`${rule}, seed ${from.seed}: ${kept.length} PRs, faults ${faults.join(",") || "none"}\n  ${result.broken.find((b) => b.rule === rule)!.text}`);
  console.log(`  node scripts/trainsim.ts --seeds ${from.seed} --prs ${prs} --faults only:${faults.join(",")} --only ${kept.join(",") || "none"} ${["--scale", args.scale, ...load()].map((one) => (/^[\w./-]+$/.test(one) ? one : `'${one.replaceAll("'", "'\\''")}'`)).join(" ")} --log`);
}

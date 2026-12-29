// A worker of the runner, as the replay runs it: a process that takes merge jobs one after the other, and in which a build or a model's
// call goes on after its job. The job is the real one (src/runner/core-steps.ts mergeStep) with the real loop, store, world, act and
// judge; only GitHub (github.ts) and the model's answers are the replay's.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setOffset, waiting } from "./clock.ts";
import { FakeGithub } from "./github.ts";

/** One job as its worker reports it. `trips` are its database round trips, `sites` the statements that made the most. */
export type Report = { ms: number; steps: number; trips: number; sites: [string, number][]; git: [string, number, number][]; gh: number; graphql: number; unknown: string[]; rssMb: number; log: string[]; error?: string };
export type ToWorker = { op: "clock"; offset: number } | { op: "busy" } | { op: "job"; id: number; resumes: number };
export type FromWorker = { op: "ready" } | { op: "busy"; busy: boolean; jobs: number } | { op: "done"; report: Report };
/** `afterMin`: when the model answers after it was asked; null: never. */
export type Model = { afterMin: number | null; culprit: number };

const { connectDb } = await import("../../helpers/raw-db.ts");
const { installFactsDeps } = await import("../../../src/item/facts.ts");
const { mergeStep } = await import("../../../src/runner/core-steps.ts");
const { JobScope } = await import("../../../src/runner/job-scope.ts");
const { setCallContext } = await import("../../../src/agents/call.ts");
const { SLICE_SHARE } = await import("../../../src/runner/deadlines.ts");
const { stepMaxMin } = await import("../../../src/stages/registry.ts");
const { modelCulpritCalls } = await import("../../../src/merge/train/culprit.ts");
const { githubCarCi } = await import("../../../src/merge/train/ci.ts");
const { BatchGit } = await import("../../../src/merge/batch-git.ts");
const { engineAdapter } = await import("../../../src/train/engine.ts");
const { actOf, workOn } = await import("../../../src/train/act.ts");
const { diagnose } = await import("../../../src/train/judge.ts");
const { TrainGit } = await import("../../../src/train/git.ts");
const { worldOf } = await import("../../../src/train/world.ts");
type Parts = import("../../../src/train/parts.ts").Parts;
type Reach = import("../../../src/train/ask.ts").Reach;
type Result = import("../../../src/train/io.ts").Result;

const dir = process.env.REPLAY_WORKER!, REPO = "app";
const gh = new FakeGithub(dir), db = await connectDb(process.env.REPLAY_DB!);
installFactsDeps({ sensitive: async () => ({ reasons: [], mergeBase: "b".repeat(40) }) });
const model = JSON.parse(readFileSync(join(dir, "model.json"), "utf8")) as Model;
const iso = () => new Date().toISOString();
let lines: string[] = [], steps = 0;
const log = (line: string): void => { lines.push(line); appendFileSync(join(dir, "train.log"), `${iso().slice(11, 19)} ${line}\n`); };

/** The model's calls, queued for real, with the replay's answers. Another worker reads them too, so they are in a file. */
const asked = join(dir, "asked.json");
const asks = (): Record<string, number> => (existsSync(asked) ? JSON.parse(readFileSync(asked, "utf8")) as Record<string, number> : {});
const calls: typeof modelCulpritCalls = {
  async ask(at, ask) {
    const id = await modelCulpritCalls.ask(at, ask);
    writeFileSync(asked, JSON.stringify({ ...asks(), [id]: Date.now() }));
    log(`  the model is asked about ${ask.checks[0]!.name} (${ask.prs.length} PRs, ${Math.round(JSON.stringify(ask).length / 1024)} KiB before its cut)`);
    return id;
  },
  async read(_, id, prs) {
    if (model.afterMin === null || Date.now() < asks()[id]! + model.afterMin * 60_000) return { state: "waiting" };
    const named = prs.includes(model.culprit);
    return { state: "done", answer: { suspects: named ? [{ number: model.culprit, confidence: 0.96, why: "the failing tests check what it changed" }] : [], flake: null } };
  },
};

const resultOf = (all: readonly Result[]): string => all.map((r) => {
  if (r.is === "verdict") return `${r.verdict.cause} ${r.verdict.entries.join(", ")}`;
  if (r.is !== "job" || typeof r.result === "string") return r.is;
  return "placed" in r.result ? `${r.result.placed.length} placed, ${r.result.contained.length} contained, conflicts of ${r.result.conflicts.map((c) => c.entry).join(", ") || "none"}` : "why" in r.result ? r.result.why : "answer" in r.result ? `${"causes" in r.result.answer ? r.result.answer.causes.length : r.result.answer.holdsUp.length} causes` : `${r.result.failed.length} failures`;
}).join("; ");

let working = 0, resolving = 0;
const parts = async (): Promise<Parts> => {
  const reach: Reach = {
    db, exec: gh.exec, querier: gh.querier, log, git: new TrainGit(new BatchGit(gh.exec, process.env.AUTOCRAFT_FIXUP_DIR!, REPO), REPO, { name: "replay", email: "replay@example.test" }),
    permission: async () => ({ kind: "ok", permission: "write" }) as never,
  };
  const world = worldOf(reach);
  const deps = { exec: gh.exec, querier: gh.querier, afterLanding: gh.querier, now: () => new Date(), root: process.env.AUTOCRAFT_FIXUP_DIR!, mainHead: async () => gh.mainHead() };
  return {
    world: { read: (rows, now) => { steps++; return world.read(rows, now); } }, now: () => Date.now(),
    act: actOf({ reach, runs, async work(at, rows, job) {
      working++;
      if (job.kind === "resolution") resolving++;
      const from = performance.now(), key = `${job.kind} ${job.key.slice(0, 24)}`;
      try {
        const said = job.kind === "diagnosis" ? await diagnose(at, rows, job, calls) : await workOn(at, rows, job);
        const did: typeof said = said.is === "known" && job.kind === "diagnosis" ? { is: "known", value: [...said.value, { is: "job", key: job.key, result: "verdict written" }] } : said;
        log(`  ${key} ended after ${((performance.now() - from) / 1000).toFixed(1)} s: ${did.is === "known" ? resultOf(did.value) : did.is === "refused" ? did.reason : did.why}`);
        return did;
      } finally { working--; if (job.kind === "resolution") resolving--; }
    } }),
    strict: (at, name, branch) => githubCarCi(at, deps as never, { branch }).upToDate!(name).then((value) => ({ is: "known" as const, value }), (error: unknown) => ({ is: "unknown" as const, why: String(error) })),
  };
};
const runs = new Set<string>();

async function job(id: number, resumes: number): Promise<Report> {
  const from = performance.now(), sliceMs = stepMaxMin("merge")! * 60_000 * SLICE_SHARE;
  [lines, steps, gh.counts] = [[], 0, { git: new Map(), gh: 0, graphql: 0, unknown: [] }];
  const { value, stats } = await db.meter(async (): Promise<{ error?: string }> => {
    try {
      const r = await new JobScope(id, () => {}).run(async () => {
        setCallContext({ jobId: id, step: "merge", stage: 6, cancelled: async () => false } as never);
        return await mergeStep(db, iso(), { merge: engineAdapter({ parts, log }) }, { job: { id, resumes, epoch: null } as never, repo: REPO, log, timeUp: async () => performance.now() - from >= sliceMs });
      });
      if (r.note) log(r.note);
      return {};
    } catch (e) { return { error: String((e as Error).stack ?? e).slice(0, 2000) }; }
  });
  return {
    ms: performance.now() - from, steps, trips: stats.roundTrips, sites: [...stats.sites].map(([k, v]): [string, number] => [k, v.roundTrips]).sort((a, b) => b[1] - a[1]).slice(0, 25),
    git: [...gh.counts.git].map(([k, v]): [string, number, number] => [k, v.n, Math.round(v.ms)]).sort((a, b) => b[2] - a[2]), gh: gh.counts.gh, graphql: gh.counts.graphql, unknown: gh.counts.unknown,
    rssMb: Math.round(process.memoryUsage().rss / 1e6), log: lines, ...value,
  };
}

const say = (m: FromWorker): void => { process.send!(m); };
process.on("message", (m: ToWorker) => {
  if (m.op === "clock") setOffset(m.offset);
  else if (m.op === "busy") say({ op: "busy", busy: working - resolving > waiting(false) || (resolving > 0 && !waiting(true)), jobs: working });
  else void job(m.id, m.resumes).then((report) => say({ op: "done", report }));
});
process.on("disconnect", () => process.exit(0));
say({ op: "ready" });

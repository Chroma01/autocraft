// The jobs of a model: who broke a check, and how a conflict resolves. Both use the old train's: its culprit read, and the item core's
// conflict task. An answer that does not fit the question is no answer.
import { loadItems, refKey } from "../data/mirror/index.ts";
import { resolutionsOfHeads } from "../data/landing/index.ts";
import { loadBlames } from "../data/train/index.ts";
import { allTasksOf } from "../data/task/index.ts";
import { isTrustPath } from "../core/trust-paths.ts";
import type { ItemEvent } from "../item/contract.ts";
import { emitTogether } from "../item/events.ts";
import { modelCulpritCalls, type CulpritCalls } from "../merge/train/culprit.ts";
import { CULPRIT_SURE, type CulpritAnswer, type CulpritAsk } from "../merge/train/culprit-ask.ts";
import { isLicenceOrOwnership } from "../task/protected.ts";
import type { Reach } from "./ask.ts";
import type { BuildHelp } from "./build.ts";
import { readAttempts } from "./checks-read.ts";
import { known, unknown } from "./git.ts";
import type { Result, Rows } from "./io.ts";
import { failedSteps } from "./logs.ts";
import { LOCK_KEY, lockReason, pinOnlyOf, pinsOf } from "./pins.ts";
import type { Answer, Entry, Job, Verdict } from "./types.ts";

type Of<K extends Job["kind"]> = Extract<Job, { kind: K }>;
export type Done = Answer<Result[]>;

const LOOK_EVERY_MS = 10_000;
/** A session takes minutes, so the conflicts that wait for one are looked at less often. */
const RESOLUTIONS_EVERY_MS = 60_000;
/** A resolution is a session's work. After this long its wait is written, so that people hear of one that never comes. */
const RESOLUTION_MS = 30 * 60_000;
const LOG_CHARS = 6000;
/** The PRs whose diffs a model reads at once: with more, each diff would be cut to a few lines. */
const SUSPECTS = 60;
/** Tries of the item core's conflict task after which it asks a person. */
const TRIES = 2;
const pause = (ms: number) => new Promise<void>((next) => setTimeout(next, ms));

/** The entries that a commit holds beside the default branch, in order. */
export function chainOf(rows: Rows, sha: string): { on: string; entries: Entry[] } | null {
  let car = rows.cars.findLast((one) => one.tip.sha === sha);
  if (!car) return null;
  const ids: number[] = [];
  let on = car.on;
  for (; car; car = rows.cars.find((one) => one.id === car!.parent)) { ids.unshift(...car.members); on = car.on; }
  const all = [...rows.entries, ...rows.culprits];
  return { on, entries: ids.flatMap((id) => all.find((entry) => entry.id === id) ?? []) };
}

/** What the model said, as a verdict: only entries of the car count, and a doubt names nobody. */
export function verdictOf(answer: CulpritAnswer | null, entries: readonly Entry[], input: Of<"diagnosis">["input"], now: number): Verdict {
  const verdict = (cause: Verdict["cause"], named: number[], confidence: number, reason: string): Verdict => ({ sha: input.sha, signature: input.signature, cause, entries: named, confidence, reason, source: "model", at: now });
  if (!answer) return verdict("unknown", [], 0, "The model's answer could not be read.");
  const named = answer.suspects.flatMap((one) => { const entry = entries.findLast((each) => each.pr === one.number); return entry ? [{ entry, ...one }] : []; });
  const sure = named.filter((one) => one.confidence >= CULPRIT_SURE);
  if (named.length < answer.suspects.length) return verdict("unknown", [], 0, "The model named a PR that is not in the car.");
  const some = sure.length ? sure : named.toSorted((a, b) => b.confidence - a.confidence).slice(0, 1);
  if (some.length && (sure.length || !answer.flake)) return verdict("entry", some.map((one) => one.entry.id), Math.min(...some.map((one) => one.confidence)), some.map((one) => `#${one.entry.pr}: ${one.why}`).join("\n"));
  return answer.flake ? verdict("outside", [], answer.flake.confidence, answer.flake.why) : verdict("unknown", [], 0, "The model names no cause.");
}

export async function diagnose(reach: Reach, rows: Rows, { input }: Of<"diagnosis">, calls: CulpritCalls = modelCulpritCalls): Promise<Done> {
  const { db, git } = reach;
  const chain = chainOf(rows, input.sha);
  if (!chain) return unknown(`no car has the commit ${input.sha} any more`);
  for (const answer of (await git.have([input.sha, chain.on])).values()) if (answer.is !== "known") return unknown("the commits of the car are not here");
  const runs = await readAttempts(reach, input.sha);
  if (runs.is !== "known") return runs;
  const failed = runs.value.filter((check) => check.name === input.check).flatMap((check) => check.attempts).findLast(({ attempt }) => attempt.state === "failed" || attempt.state === "timed out");
  if (!failed) return unknown(`GitHub shows no failed run of ${input.check}`);
  const log = await failedSteps(reach, input.sha, failed.run, LOG_CHARS);
  if (log.is !== "known") return log;
  const steps = log.value.steps.map((step) => ({ job: step.job, step: step.step, tail: step.tail.slice(-LOG_CHARS) }));
  const text = steps.map((step) => step.tail).join("\n");
  const merges = (await git.git.must(["log", "-z", "--first-parent", "--diff-merges=first-parent", "--no-renames", "--name-only", "--format=%x1e%H%x1f%P%x1f", `${chain.on}..${input.sha}`])).split("\x1e").slice(1);
  const made = new Map(merges.map((one) => {
    const [commit = "", parents = "", files = ""] = one.split("\x1f");
    return [parents.split(" ")[1], { commit, files: files.split("\0").map((path) => path.replace(/^\n/, "")).filter(Boolean) }];
  }));
  const near = (files: string[]) => files.filter((path) => text.includes(path) || path.split("/").slice(0, -1).some((part) => part.length > 3 && text.includes(part))).length;
  const suspects = chain.entries.flatMap((entry) => { const own = made.get(entry.sha); return own ? [{ entry, ...own, near: near(own.files) }] : []; }).toSorted((a, b) => b.near - a.near || b.files.length - a.files.length).slice(0, SUSPECTS);
  if (!suspects.length) return known([{ is: "verdict", verdict: verdictOf({ suspects: [], flake: null }, [], input, Date.now()) }]);
  const items = await loadItems(db, suspects.map(({ entry }) => ({ repo: rows.repo, number: entry.pr })), "card");
  const prs: CulpritAsk["prs"] = [];
  for (const { entry, commit, files } of suspects.toSorted((a, b) => a.entry.seq - b.entry.seq)) {
    const diff = await git.git.git(["diff", "--no-renames", "--no-ext-diff", "--no-textconv", `${commit}^1`, commit]);
    prs.push({ number: entry.pr, car: 1, title: items.get(refKey(rows.repo, entry.pr))?.title ?? "", files, diff: diff.code === 0 && !diff.signal ? diff.stdout : "[diff unavailable]" });
  }
  const id = await calls.ask(db, { ref: `${rows.repo}#${prs.map((pr) => pr.number).join("+")}`, repo: rows.repo, checks: [{ car: 1, name: input.check, steps }], prs });
  for (;; await pause(LOOK_EVERY_MS)) {
    const read = await calls.read(db, id, prs.map((pr) => pr.number));
    if (read.state === "waiting") continue;
    if (read.state === "failed") return unknown(read.error);
    return known([{ is: "verdict", verdict: verdictOf(read.answer, suspects.map(({ entry }) => entry), input, Date.now()) }]);
  }
}

type Stored = Awaited<ReturnType<typeof resolutionsOfHeads>>;
const headOf = (entry: Entry) => `${entry.pr}@${entry.sha}`;

/** What the rows say of the conflicts of these entries: when each went out as a culprit, and the resolutions stored at its commit. 1 round trip. */
const conflictRows = (reach: Reach, entries: readonly Entry[]) => reach.db.together(() => Promise.all([
  loadBlames(reach.db, reach.git.repo, entries.map((entry) => entry.pr)),
  resolutionsOfHeads(reach.db, reach.git.repo, entries.map((entry) => ({ number: entry.pr, head: entry.sha }))),
]));

/** The stored resolution of this conflict, made on any commit: its changes, or null. */
async function resolutionOf(reach: Reach, entry: Entry, key: string, blamedAt: number, stored: Stored) {
  for (const one of stored.get(headOf(entry)) ?? []) {
    if (Date.parse(one.at) <= blamedAt || await reach.git.git.keptCommit(one.commit, one.remote, one.branch) !== "kept") continue;
    const found = await reach.git.conflictOf(one.base, entry.sha, `${one.commit}^{tree}`);
    if (found.is === "known" && !found.value.clean && key.startsWith(found.value.key)) return found.value.changes;
  }
  return null;
}

export async function helpFor(reach: Reach, entries: readonly Entry[], asked = Date.now()): Promise<BuildHelp> {
  const [blamed, stored] = await conflictRows(reach, entries);
  return {
    mark: (entry) => (blamed.has(entry.pr) ? `~${blamed.get(entry.pr)!.times}` : ""),
    resolution: (entry, key) => resolutionOf(reach, entry, key, blamed.get(entry.pr)?.last ?? 0, stored),
    personOnly: (paths) => paths.some((path) => isTrustPath(path) || isLicenceOrOwnership(path)),
    pinOnly: pinOnlyOf(reach),
    pins: pinsOf(reach, asked),
    log: (line) => reach.log?.(`merge train ${reach.git.repo}: ${line}`),
  };
}

/** A conflict whose resolution a job waits for. */
type Conflict = { key: string; conflict: string; entry: Entry; base: string | null; requestedAt: number; stop: number; end: (done: Done) => void };
/** The conflicts of a repo that this process waits for. One loop asks for all of them, so that what it reads does not grow with them. */
type Waiting = { all: Set<Conflict>; running: boolean; hurry: () => void };
const waiting = new WeakMap<Reach["db"], Map<string, Waiting>>();
const resolved = (key: string, ok: boolean, why: string): Done => known([{ is: "job", key, result: { resolved: ok, why } }]);

/** Asks the item core for a session that resolves the conflict, and waits for it. */
export async function resolve(reach: Reach, rows: Rows, { key, input, requestedAt }: Of<"resolution">, every = RESOLUTIONS_EVERY_MS): Promise<Done> {
  if (input.key.startsWith(LOCK_KEY)) return resolved(key, false, lockReason(input.key));
  const entry = rows.entries.find((one) => one.id === input.entry);
  if (!entry) return unknown(`entry ${input.entry} is not in the train any more`);
  const base = rows.jobs.flatMap((job) => (job.kind === "build" && job.result?.conflicts.some((one) => one.entry === entry.id && one.key === input.key) ? [job.result.tip.sha] : [])).at(-1) ?? null;
  const repos = waiting.get(reach.db) ?? waiting.set(reach.db, new Map()).get(reach.db)!;
  const here = repos.get(rows.repo) ?? repos.set(rows.repo, { all: new Set(), running: false, hurry: () => {} }).get(rows.repo)!;
  return new Promise((end) => {
    here.all.add({ key, conflict: input.key, entry, base, requestedAt, stop: Date.now() + RESOLUTION_MS, end });
    here.hurry();
    if (!here.running) void rounds(reach, here, every);
  });
}

async function rounds(reach: Reach, here: Waiting, every: number): Promise<void> {
  here.running = true;
  const end = (one: Conflict, done: Done) => { if (here.all.delete(one)) one.end(done); };
  // The jobs of one step are all here before the first round.
  await pause(0);
  while (here.all.size) {
    const seen = [...here.all];
    await round(reach, seen, end).catch((error: unknown) => { for (const one of seen) end(one, unknown(error)); });
    if (here.all.size && [...here.all].every((one) => seen.includes(one))) await Promise.race([pause(every), new Promise<void>((next) => { here.hurry = next; })]);
  }
  here.running = false;
}

/** One look at all of them, in 1 round trip beside those of the events for the ones nobody works on. */
async function round(reach: Reach, all: readonly Conflict[], end: (one: Conflict, done: Done) => void): Promise<void> {
  const { db } = reach, { repo } = reach.git;
  const item = (one: Conflict) => ({ repo, number: one.entry.pr });
  const [[blamed, stored], tasks] = await db.together(() => Promise.all([conflictRows(reach, all.map((one) => one.entry)), allTasksOf(db, [...new Map(all.map((one) => [one.entry.pr, item(one)])).values()])]));
  const asks = new Map<number, ItemEvent>();
  for (const one of all) {
    const found = await resolutionOf(reach, one.entry, one.conflict, blamed.get(one.entry.pr)?.last ?? 0, stored).then((changes) => known(changes !== null), unknown);
    if (found.is !== "known") { end(one, found); continue; }
    if (found.value) { end(one, resolved(one.key, true, "resolved by a session")); continue; }
    if (!one.base) { end(one, unknown("the build that met the conflict is gone")); continue; }
    const sessions = (tasks.get(`${repo}#${one.entry.pr}`) ?? []).filter((task) => task.kind === "conflict");
    // A PR has one session at a time. An ask while it works on another conflict is stored as refused without a resolution, and the
    // one it makes then counts as the answer to this conflict too. Of two conflicts that wait, the newer is asked for.
    const live = sessions.some((task) => task.state === "queued" || task.state === "running");
    const failed = sessions.filter((task) => task.trigger.base === one.base && Date.parse(task.createdAt) >= one.requestedAt && task.outcome === "failed").length;
    if (!live && failed >= TRIES) { end(one, resolved(one.key, false, `${failed} sessions could not resolve the conflict with the PRs before it.`)); continue; }
    if (Date.now() >= one.stop) { end(one, unknown("the session that resolves the conflict has not ended")); continue; }
    // The core takes an event once by its key, so asking again changes nothing until another session has ended.
    if (!live) asks.set(one.entry.pr, { item: item(one), at: new Date().toISOString(), key: `train-resolution:${one.key}:${sessions.at(-1)?.id ?? "none"}`, kind: "merge-event", event: { kind: "needs-resolution", item: item(one), head: one.entry.sha, base: one.base } });
  }
  if (asks.size) await emitTogether(db, [...asks.values()]);
}

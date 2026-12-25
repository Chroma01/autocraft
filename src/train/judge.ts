// The jobs of a model: who broke a check, and how a conflict resolves. Both use the old train's: its culprit read, and the item core's
// conflict task. An answer that does not fit the question is no answer.
import { loadItems, refKey } from "../data/mirror/index.ts";
import { resolutionsOfHeads } from "../data/landing/index.ts";
import { loadBlames } from "../data/train/index.ts";
import { tasksOf } from "../data/task/index.ts";
import { isTrustPath } from "../core/trust-paths.ts";
import { emit } from "../item/events.ts";
import { modelCulpritCalls, type CulpritCalls } from "../merge/train/culprit.ts";
import { CULPRIT_SURE, type CulpritAnswer, type CulpritAsk } from "../merge/train/culprit-ask.ts";
import { isLicenceOrOwnership } from "../task/protected.ts";
import type { Reach } from "./ask.ts";
import { reuse, type BuildHelp, type Resolution } from "./build.ts";
import { readAttempts } from "./checks-read.ts";
import { known, unknown } from "./git.ts";
import type { Result, Rows } from "./io.ts";
import { failedSteps } from "./logs.ts";
import { Merger } from "./merge-tree.ts";
import { LOCK_KEY, lockReason, pinOnlyOf, pinsOf } from "./pins.ts";
import type { Answer, Entry, Job, Verdict } from "./types.ts";

type Of<K extends Job["kind"]> = Extract<Job, { kind: K }>;
export type Done = Answer<Result[]>;

const LOOK_EVERY_MS = 10_000;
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
const storedFor = (reach: Reach, entries: readonly Entry[]): Promise<Stored> => resolutionsOfHeads(reach.db, reach.git.repo, entries.map((entry) => ({ number: entry.pr, head: entry.sha })));

/** The entry's stored resolutions, newest first, with their commits brought into the clone. Those that broke a car are left out. */
async function resolutionsFor(reach: Reach, entry: Entry, stored: Stored, blamedAt: number): Promise<Answer<Resolution[]>> {
  const usable: Resolution[] = [];
  for (const { base, commit, remote, branch, at } of stored.get(`${entry.pr}@${entry.sha}`) ?? []) {
    if (Date.parse(at) <= blamedAt) continue;
    const kept = await reach.git.git.keptCommit(commit, remote, branch);
    if (kept === "unknown") return unknown(`the resolution ${commit} could not be fetched`);
    const had = (await reach.git.have([base])).get(base)!;
    if (had.is === "unknown") return had;
    if (kept === "kept" && had.is === "known") usable.push({ base, commit });
  }
  return known(usable);
}

const personOnly = (paths: string[]): boolean => paths.some((path) => isTrustPath(path) || isLicenceOrOwnership(path));

export async function helpFor(reach: Reach, entries: readonly Entry[], asked = Date.now()): Promise<BuildHelp> {
  const blamed = await loadBlames(reach.db, reach.git.repo, entries.map((entry) => entry.pr));
  let stored: Promise<Stored> | null = null;
  return {
    mark: (entry) => (blamed.has(entry.pr) ? `~${blamed.get(entry.pr)!.times}` : ""),
    resolutions: async (entry) => resolutionsFor(reach, entry, await (stored ??= storedFor(reach, entries)), blamed.get(entry.pr)?.last ?? 0),
    personOnly,
    pinOnly: pinOnlyOf(reach),
    pins: pinsOf(reach, asked),
    log: (line) => reach.log?.(`merge train ${reach.git.repo}: ${line}`),
  };
}

/** Whether a stored resolution resolves the entry's conflict with `base`. Its pins must fit too: the build has tried to settle them. */
async function resolvedOnto(reach: Reach, entry: Entry, base: string, blamedAt: number): Promise<Answer<"yes" | "no" | "person">> {
  const merger = new Merger(reach.git.git.dir, reach.git.command);
  try {
    const stored = await resolutionsFor(reach, entry, await storedFor(reach, [entry]), blamedAt);
    if (stored.is !== "known") return stored;
    if (!stored.value.length) return known("no");
    for (const answer of (await reach.git.have([base, entry.sha])).values()) if (answer.is !== "known") return answer;
    const found = await reuse(reach.git, merger, base, entry.sha, stored.value, { personOnly, pinOnly: null });
    return known(found === "person" ? found : found ? "yes" : "no");
  } catch (error) {
    return unknown(error);
  } finally {
    merger.close();
  }
}

/** Asks the item core for a session that resolves the conflict, and waits for it. */
export async function resolve(reach: Reach, rows: Rows, { key, input, requestedAt }: Of<"resolution">): Promise<Done> {
  const { db } = reach;
  const done = (resolved: boolean, why: string): Done => known([{ is: "job", key, result: { resolved, why } }]);
  if (input.key.startsWith(LOCK_KEY)) return done(false, lockReason(input.key));
  const entry = rows.entries.find((one) => one.id === input.entry);
  if (!entry) return unknown(`entry ${input.entry} is not in the train any more`);
  const base = rows.jobs.flatMap((job) => (job.kind === "build" && job.result?.conflicts.some((one) => one.entry === entry.id && one.key === input.key) ? [job.result.tip.sha] : [])).at(-1);
  if (!base) return unknown("the build that met the conflict is gone");
  const blamedAt = (await loadBlames(reach.db, reach.git.repo, [entry.pr])).get(entry.pr)?.last ?? 0;
  const item = { repo: rows.repo, number: entry.pr };
  for (const stop = Date.now() + RESOLUTION_MS; ; await pause(LOOK_EVERY_MS)) {
    const resolved = await resolvedOnto(reach, entry, base, blamedAt);
    if (resolved.is !== "known") return resolved;
    if (resolved.value === "yes") return done(true, "resolved by a session");
    if (resolved.value === "person") return done(false, "its resolution writes a file that only a person may write");
    const tasks = (await tasksOf(db, item)).filter((task) => task.kind === "conflict" && task.trigger.base === base && Date.parse(task.createdAt) >= requestedAt);
    const failed = tasks.filter((task) => task.outcome === "failed").length;
    const live = tasks.some((task) => task.state === "queued" || task.state === "running");
    if (!live && failed >= TRIES) return done(false, `${failed} sessions could not resolve the conflict with the PRs before it.`);
    // The key makes the event one of its kind, so asking again changes nothing.
    if (!tasks.length) await emit(db, { item, at: new Date().toISOString(), key: `train-resolution:${key}`, kind: "merge-event", event: { kind: "needs-resolution", item, head: entry.sha, base } });
    if (Date.now() >= stop) return unknown("the session that resolves the conflict has not ended");
  }
}

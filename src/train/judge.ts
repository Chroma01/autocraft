// The jobs of a model: who broke a check, and how a conflict resolves. Both use the old train's: its culprit read, and the item core's
// conflict task. An answer that does not fit the question is no answer.
import { loadAccess } from "../data/access/index.ts";
import { loadItems, refKey } from "../data/mirror/index.ts";
import { resolutionsOfHeads } from "../data/landing/index.ts";
import { jobWait, loadBlames, waitedFor } from "../data/train/index.ts";
import { askedSessions, tasksOfAll } from "../data/task/index.ts";
import { isTrustPath } from "../core/trust-paths.ts";
import type { ItemEvent } from "../item/contract.ts";
import { emitTogether } from "../item/events.ts";
import { authorOf } from "../merge/train/authors.ts";
import { modelCulpritCalls, type CulpritCalls } from "../merge/train/culprit.ts";
import { CULPRIT_SURE, type CulpritAnswer, type CulpritAsk, type CulpritCheck } from "../merge/train/culprit-ask.ts";
import { slugOf } from "../owners.ts";
import { countsAsTry } from "../task/contract.ts";
import { isLicenceOrOwnership } from "../task/protected.ts";
import type { Reach } from "./ask.ts";
import { reuse, type BuildHelp, type Resolution } from "./build.ts";
import { apart, foundLog, named, ownEntries } from "./car-blame.ts";
import { isCarCheck } from "./car-check-rules.ts";
import { chainOf, mergesOf } from "./chain.ts";
import { hasFailure } from "./checks.ts";
import { readAttempts } from "./checks-read.ts";
import { known, refused, unknown } from "./git.ts";
import type { Result, Rows } from "./io.ts";
import { failedSteps, readFailure, type CheckRun } from "./logs.ts";
import { Merger } from "./merge-tree.ts";
import { LOCK_KEY, lockReason, pinOnlyOf, pinsOf } from "./pins.ts";
import { BASE_REFUSED, NO_SESSION_LEFT, NOT_ASKED, SESSIONS } from "./retry.ts";
import type { Answer, Built, Entry, Job, Verdict } from "./types.ts";
import { usedBuilds } from "./view.ts";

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
/** Fetches of one build for the resolutions of its entries: more than one only while GitHub gives no answer. */
const FETCHES = 3;
const pause = (ms: number) => new Promise<void>((next) => setTimeout(next, ms));

/**
 * What the model said, as a verdict: only entries of the car count. Below CULPRIT_SURE it acts on nobody, but tells whom the model
 * suspected most. "Outside" is a sure answer only: a low confidence in chance says that the cause is likely in the car.
 */
export function verdictOf(answer: CulpritAnswer | null, entries: readonly Entry[], input: Of<"diagnosis">["input"], now: number): Verdict {
  const verdict = (cause: Verdict["cause"], named: number[], confidence: number, reason: string): Verdict => ({ sha: input.sha, signature: input.signature, cause, entries: named, confidence, reason, source: "model", at: now });
  if (!answer) return verdict("unknown", [], 0, "The model's answer could not be read.");
  const named = answer.suspects.flatMap((one) => { const entry = entries.findLast((each) => each.pr === one.number); return entry ? [{ entry, ...one }] : []; });
  const sure = named.filter((one) => one.confidence >= CULPRIT_SURE);
  if (named.length < answer.suspects.length) return verdict("unknown", [], 0, "The model named a PR that is not in the car.");
  const { flake } = answer;
  if (!sure.length && flake && flake.confidence >= CULPRIT_SURE) return verdict("outside", [], flake.confidence, flake.why);
  const some = sure.length ? sure : named.toSorted((a, b) => b.confidence - a.confidence).filter((one) => one.confidence >= (flake?.confidence ?? 0)).slice(0, 1);
  if (some.length) return verdict("entry", some.map((one) => one.entry.id), Math.min(...some.map((one) => one.confidence)), some.map((one) => `#${one.entry.pr}: ${one.why}`).join("\n"));
  return verdict("unknown", [], 0, flake?.why || "The model names no cause.");
}

/** The failed steps of the check on GitHub that failed in the way asked about. */
async function failedLog(reach: Reach, input: Of<"diagnosis">["input"]): Promise<Answer<CulpritCheck["steps"]>> {
  const runs = await readAttempts(reach, input.sha);
  if (runs.is !== "known") return runs;
  // A rerun may have failed in another way since the question was asked, and its log would answer another question.
  let unread: Answer<never> | null = null, failed: CheckRun | null = null;
  for (const { attempt, run } of runs.value.filter((check) => check.name === input.check).flatMap((check) => check.attempts).toReversed()) {
    if (attempt.state !== "failed" && attempt.state !== "timed out") continue;
    const failure = attempt.state === "failed" ? await readFailure(reach, input.sha, run) : null;
    if (failure && failure.is !== "known") unread = failure;
    else if (hasFailure(input.signature, input.check, { ...attempt, failure })) { failed = run; break; }
  }
  if (!failed) return unread ?? unknown(`GitHub shows no run of ${input.check} that failed this way`);
  const log = await failedSteps(reach, input.sha, failed, LOG_CHARS);
  return log.is === "known" ? known(log.value.steps.map((step) => ({ job: step.job, step: step.step, tail: step.tail }))) : log;
}

export async function diagnose(reach: Reach, rows: Rows, { input }: Of<"diagnosis">, calls: CulpritCalls = modelCulpritCalls): Promise<Done> {
  const { db, git } = reach;
  const chain = chainOf(rows, input.sha), ofPods = isCarCheck(input.signature);
  if (!chain) return unknown(`no car has the commit ${input.sha} any more`);
  for (const answer of (await git.have([input.sha, chain.on])).values()) if (answer.is !== "known") return unknown("the commits of the car are not here");
  const log = ofPods ? foundLog(rows, input.sha) : await failedLog(reach, input);
  if (log.is !== "known") return log;
  // A log ends with what failed; the check of the build pods gives the failures in the car's own files first.
  const steps = log.value.map((step) => ({ ...step, tail: ofPods ? step.tail.slice(0, LOG_CHARS) : step.tail.slice(-LOG_CHARS) }));
  const text = steps.map((step) => step.tail).join("\n");
  const merges = await mergesOf(reach, chain.on, input.sha), made = new Map(merges.map((one) => [one.merged, one]));
  const near = (files: string[]) => files.filter((path) => text.includes(path) || path.split("/").slice(0, -1).some((part) => part.length > 3 && text.includes(part))).length;
  const suspects = chain.entries.flatMap((entry) => { const own = made.get(entry.sha); return own ? [{ entry, commit: own.commit, files: own.files, near: near(own.files) }] : []; }).toSorted((a, b) => b.near - a.near || b.files.length - a.files.length).slice(0, SUSPECTS);
  if (!suspects.length) return known([{ is: "verdict", verdict: verdictOf({ suspects: [], flake: null }, [], input, Date.now()) }]);
  const items = await loadItems(db, suspects.map(({ entry }) => ({ repo: rows.repo, number: entry.pr })), "card");
  const prs: CulpritAsk["prs"] = [], unseen = new Set<number>();
  for (const { entry, commit, files } of suspects.toSorted((a, b) => a.entry.seq - b.entry.seq)) {
    const diff = await git.git.git(["diff", "--no-renames", "--no-ext-diff", "--no-textconv", `${commit}^1`, commit]);
    if (diff.code !== 0 || diff.signal) unseen.add(entry.id);
    prs.push({ number: entry.pr, car: 1, title: items.get(refKey(rows.repo, entry.pr))?.title ?? "", files, diff: diff.code === 0 && !diff.signal ? diff.stdout : "[diff unavailable]" });
  }
  const id = await calls.ask(db, { ref: `${rows.repo}#${prs.map((pr) => pr.number).join("+")}`, repo: rows.repo, checks: [{ car: 1, name: input.check, steps }], prs, ...(ofPods && { forgeable: true }) });
  // The PRs below are read too, so that the model may say that the car brought the failure with it: then none of its own is named.
  // Their log is no evidence by itself, so nobody is named whose diff the model was not shown.
  const blamable = ofPods ? ownEntries(rows, input.sha, chain.entries, merges).filter(({ id }) => !unseen.has(id)) : suspects.map(({ entry }) => entry);
  for (;; await pause(LOOK_EVERY_MS)) {
    const read = await calls.read(db, id, prs.map((pr) => pr.number));
    if (read.state === "waiting") continue;
    if (read.state === "failed") return unknown(read.error);
    const verdict = verdictOf(read.answer, blamable, input, Date.now()), verdicts = ofPods ? apart(verdict, rows, chain.entries, merges) : [verdict];
    if (ofPods) reach.log?.(`merge train ${rows.repo}: car check of ${input.sha.slice(0, 7)}: the model answered: ${named(rows, verdicts)}`);
    return known(verdicts.map((one) => ({ is: "verdict", verdict: one })));
  }
}

/** What the rows say of the conflicts of these entries: when each went out as a culprit, and the resolutions stored at its commit. 1 round trip. */
const conflictRows = (reach: Reach, entries: readonly Entry[]) => reach.db.together(() => Promise.all([
  loadBlames(reach.db, reach.git.repo, entries.map((entry) => entry.pr)),
  resolutionsOfHeads(reach.db, reach.git.repo, entries.map((entry) => ({ number: entry.pr, head: entry.sha }))),
]));

/**
 * Finds an entry's stored resolutions, newest first, with their commits in the clone. Those that broke a car are left out. The first
 * question brings those of all these entries in this repo with one fetch: a fetch takes seconds, and a long train has hundreds of resolutions.
 */
function resolutionsOf(reach: Reach, entries: readonly Entry[], [blamed, stored]: Awaited<ReturnType<typeof conflictRows>>): BuildHelp["resolutions"] {
  const usable = (entry: Entry) => (stored.get(`${entry.pr}@${entry.sha}`) ?? []).filter(({ at }) => Date.parse(at) > (blamed.get(entry.pr)?.last ?? 0));
  const home = slugOf(reach.git.repo).toLowerCase();
  const isHere = ({ remote }: { remote?: string | null }) => !remote || remote.toLowerCase() === home;
  const got = new Map<string, Answer<true>>();
  const open = (sha: string) => (got.get(sha)?.is ?? "unknown") === "unknown";
  let fetches = 0;
  const bring = async () => {
    const shas = new Set(entries.flatMap(usable).flatMap((one) => [one.base, ...(isHere(one) ? [one.commit] : [])]));
    for (const [sha, answer] of await reach.git.have([...shas].filter(open))) got.set(sha, answer);
  };
  return async (entry) => {
    const own = usable(entry), shas = own.flatMap(({ base, commit }) => [base, commit]);
    for (const { commit, remote, branch } of own.filter((one) => !isHere(one) && open(one.commit))) {
      const kept = await reach.git.git.keptCommit(commit, remote, branch);
      got.set(commit, kept === "kept" ? known(true) : kept === "gone" ? refused(`${remote} has no commit ${commit}`) : unknown(`the resolution ${commit} could not be fetched`));
    }
    while (fetches < FETCHES && own.some((one) => open(one.base) || (isHere(one) && open(one.commit)))) { fetches++; await bring(); }
    for (const sha of shas) if (open(sha)) return (got.get(sha) as Answer<never> | undefined) ?? unknown(`${sha} was not asked for`);
    return known(own.filter(({ base, commit }) => got.get(base)!.is === "known" && got.get(commit)!.is === "known").map(({ base, commit }): Resolution => ({ base, commit })));
  };
}

const personOnly = (paths: string[]): boolean => paths.some((path) => isTrustPath(path) || isLicenceOrOwnership(path));

export async function helpFor(reach: Reach, entries: readonly Entry[], job: Pick<Job, "key">): Promise<BuildHelp> {
  const [rows, access] = await reach.db.together(() => Promise.all([conflictRows(reach, entries), loadAccess(reach.db, [...new Set(entries.map((entry) => entry.approval.by))])]));
  const [blamed] = rows;
  return {
    mark: (entry) => (blamed.has(entry.pr) ? `~${blamed.get(entry.pr)!.times}` : ""),
    resolutions: resolutionsOf(reach, entries, rows),
    personOnly,
    author: (entry) => authorOf(access.get(entry.approval.by.toLowerCase())),
    pinOnly: pinOnlyOf(reach),
    pins: pinsOf(reach, job),
    log: (line) => reach.log?.(`merge train ${reach.git.repo}: ${line}`),
  };
}

/** Whether a stored resolution resolves the entry's conflict with `base`. Its pins must fit too: the build has tried to settle them. */
async function resolvedOnto(reach: Reach, merger: Merger, entry: Entry, base: string, resolutions: BuildHelp["resolutions"]): Promise<Answer<"yes" | "no" | "person">> {
  const usable = await resolutions(entry);
  if (usable.is !== "known") return usable;
  if (!usable.value.length) return known("no");
  for (const answer of (await reach.git.have([base, entry.sha])).values()) if (answer.is !== "known") return answer;
  const found = await reuse(reach.git, merger, base, entry.sha, usable.value, { personOnly, pinOnly: null });
  return known(found === "person" ? found : found ? "yes" : "no");
}

/**
 * A conflict whose resolution a job waits for. `base`: the tip of the newest build in use that met it, `bases`: of all that did.
 * `requestedAt`: when it was first asked for. `newer`: only a resolution made since then counts, when a build did not get on with those before. `noted`: what its wait last said.
 */
type Conflict = { key: string; entry: Entry; base: string | null; bases: Set<string>; requestedAt: number; newer: number; noted: string; stop: number; end: (done: Done) => void };
/** The conflicts of a repo that this process waits for. One loop asks for all of them, so that what it reads does not grow with them. */
type Waiting = { all: Set<Conflict>; running: boolean; hurry: () => void };
const waiting = new WeakMap<Reach["db"], Map<string, Waiting>>();
const resolved = (key: string, ok: boolean, why: string): Done => known([{ is: "job", key, result: { resolved: ok, why } }]);

/** Asks the item core for a session that resolves the conflict, and waits for it. */
export async function resolve(reach: Reach, rows: Rows, { key, input, requestedAt }: Of<"resolution">, every = RESOLUTIONS_EVERY_MS): Promise<Done> {
  if (input.key.startsWith(LOCK_KEY)) return resolved(key, false, lockReason(input.key));
  const entry = rows.entries.find((one) => one.id === input.entry);
  if (!entry) return unknown(`entry ${input.entry} is not in the train any more`);
  const met = (built: Built | null) => built?.conflicts.some((one) => one.entry === entry.id && one.key === input.key) ? [built.tip.sha] : [];
  const base = usedBuilds(rows, rows.seenHead).flatMap(({ result }) => met(result)).at(-1) ?? null, bases = new Set(rows.jobs.flatMap((job) => (job.kind === "build" ? met(job.result) : [])));
  const first = Math.min(requestedAt, ...rows.jobs.flatMap((job) => (job.kind === "resolution" && job.input.entry === entry.id && job.input.key === input.key ? [job.requestedAt] : [])));
  const last = rows.waits.find((wait) => wait.what === jobWait(key))?.last, noted = last?.is === "refused" ? last.text : "";
  const repos = waiting.get(reach.db) ?? waiting.set(reach.db, new Map()).get(reach.db)!;
  const here = repos.get(rows.repo) ?? repos.set(rows.repo, { all: new Set(), running: false, hurry: () => {} }).get(rows.repo)!;
  return new Promise((end) => {
    here.all.add({ key, entry, base, bases, requestedAt: first, newer: input.after === undefined ? 0 : (rows.jobs.find((job) => job.key === input.after)?.requestedAt ?? requestedAt), noted, stop: Date.now() + RESOLUTION_MS, end });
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
    if (!here.all.size || [...here.all].some((one) => !seen.includes(one))) continue;
    let timer: NodeJS.Timeout | undefined;
    await new Promise<void>((next) => { here.hurry = next; timer = setTimeout(next, every); });
    clearTimeout(timer);
  }
  here.running = false;
}

/** One look at all of them, in 1 round trip beside those of the events for the ones nobody works on. */
async function round(reach: Reach, all: readonly Conflict[], end: (one: Conflict, done: Done) => void): Promise<void> {
  const { db } = reach, { repo } = reach.git;
  const item = (one: Conflict) => ({ repo, number: one.entry.pr });
  // The sessions are read first: the resolution of one that is seen ended is then among those read after it.
  const prs = [...new Map(all.map((one) => [one.entry.pr, item(one)])).values()];
  const [tasks, asked, stored, mirrored, wanted] = await db.together(() => Promise.all([tasksOfAll(db, prs), askedSessions(db, prs, "conflict"), conflictRows(reach, all.map((one) => one.entry)), loadItems(db, prs, "pr"), waitedFor(db, repo, all.map((one) => one.key))]));
  const resolutions = resolutionsOf(reach, all.map((one) => one.entry), stored);
  const asks = new Map<number, ItemEvent>();
  const merger = new Merger(reach.git.git.dir, reach.git.command);
  try {
    for (const one of all) await look(one);
  } finally {
    merger.close();
  }
  if (asks.size) await emitTogether(db, [...asks.values()]);

  async function look(one: Conflict): Promise<void> {
    // Ended without an answer, the job stays open: it is worked on again when a later build meets the conflict.
    if (!wanted.has(one.key)) return end(one, known([]));
    if (!one.base) return end(one, unknown("the build that met the conflict is gone"));
    const made = stored[1].get(`${one.entry.pr}@${one.entry.sha}`) ?? [];
    const fits = made.some(({ at }) => Date.parse(at) >= one.newer) ? await resolvedOnto(reach, merger, one.entry, one.base, resolutions).catch(unknown) : known("no" as const);
    if (fits.is !== "known") return end(one, fits);
    if (fits.value === "yes") return end(one, resolved(one.key, true, "resolved by a session"));
    if (fits.value === "person") return end(one, resolved(one.key, false, "its resolution writes a file that only a person may write"));
    const sessions = (tasks.get(`${repo}#${one.entry.pr}`) ?? []).filter((task) => task.kind === "conflict");
    // A PR has one session at a time. An ask while it works on another conflict is stored as refused without a resolution, and the
    // one it makes then counts as the answer to this conflict too. Of two conflicts that wait, the newer is asked for.
    const live = sessions.some((task) => task.state === "queued" || task.state === "running");
    const own = sessions.filter((task) => countsAsTry(task) && one.bases.has(task.trigger.base ?? "") && Date.parse(task.createdAt) >= one.requestedAt);
    const isHere = (task: (typeof sessions)[number]) => task.trigger.base === one.base;
    const here = own.filter((task) => isHere(task) && task.outcome !== null && !task.result?.carBase).length;
    const tried = own.filter((task) => asked.has(task.id)).length;
    if (!live && here >= SESSIONS) return end(one, resolved(one.key, false, `${here} sessions could not resolve the conflict with the PRs before it.`));
    // A session works on the PR's head. The commit of an entry that is another one waits for a base it merges onto.
    const head = mirrored.get(refKey(repo, one.entry.pr))?.head_oid;
    const idle = head && head !== one.entry.sha ? `${NOT_ASKED}the PR has a newer commit` : live ? null
      : tried >= SESSIONS ? `${NO_SESSION_LEFT}${tried} could not resolve the conflict`
      // Another session would find the same.
      : sessions.filter((task) => isHere(task) && task.result?.carBase).length >= SESSIONS ? BASE_REFUSED : null;
    // The wait says so at once, and then the job is held as any other: a resolution may still come.
    if (idle) return one.noted.startsWith(idle) && Date.now() < one.stop ? undefined : end(one, refused(idle));
    if (Date.now() >= one.stop) return end(one, unknown("the session that resolves the conflict has not ended"));
    // The core takes an event once by its key, so asking again changes nothing until another session has ended or a later build meets the conflict.
    if (!live) asks.set(one.entry.pr, { item: item(one), at: new Date().toISOString(), key: `train-resolution:${one.key}:${one.base}:${sessions.at(-1)?.id ?? "none"}`, kind: "merge-event", event: { kind: "needs-resolution", item: item(one), head: one.entry.sha, base: one.base } });
  }
}

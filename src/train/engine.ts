// Which train lands a repo's PRs (setting merge_engine), behind the one adapter the merge job calls: `old` is src/merge, `new` is the
// loop of this directory, `shadow` is the old one with the new one's decisions logged. A switch happens in the repo's next pass, under its lane.
import type { Db } from "../db/index.ts";
import { addAudit, freshConfig, loadTrackedRepos, REPO_SETTINGS, saveSettings, settingKey, snapshotTrackedRepos, storedConfig, trainBreak, trainOffText } from "../data/control/index.ts";
import { mergeLaneHeld, wakeMergeLane } from "../data/merge/index.ts";
import { atHead, cleared, deliver, engineState, load, loadOwnWork, proposedChecks, retireAll, setEngine, SHADOW_ACTION, type Loaded } from "../data/train/index.ts";
import { repoDisabledText } from "../core/scope.ts";
import { githubReadOnly } from "../github/read-only.ts";
import { mergeAdapter, queueMark, type ApplyMergeEvent, type MergeAdapter, type MergeEvent, type MergePass } from "../merge/adapter.ts";
import { trainPass } from "../merge/train/pass.ts";
import { itemId } from "../item/contract.ts";
import { shownRepo } from "../owners.ts";
import { decide } from "./decide.ts";
import type { Shared } from "./io.ts";
import { lineOf, look, step } from "./loop.ts";
import { ownLanding, WAITING_MAX, type OwnLanding } from "./own.ts";
import { mergeCommitsAllowed, serviceParts, type Parts } from "./parts.ts";
import type { Answer, Entry, PrRead, Snapshot } from "./types.ts";

export type Engine = "old" | "shadow" | "new";
/** Steps of one pass: a step whose answers can be acted on at once is followed by the next. */
const STEPS = 2;
const iso = (ms: number) => new Date(ms).toISOString();

export type EngineDeps = { old?: MergeAdapter; parts?: typeof serviceParts; /** One pass of the old train over an empty queue: its cars end, nothing new starts. */ drain?: (db: Db, repo: string, o: Parameters<typeof trainPass>[3]) => Promise<unknown>; log?: (line: string) => void };

/** From the table, never from what the process holds: a pass that begins after a switch must not run the engine set before it. */
export async function mergeEngineOf(db: Db, repo: string): Promise<Engine> {
  return (await storedConfig(db, [settingKey(REPO_SETTINGS.mergeEngine.name, repo)])).repo(repo).mergeEngine;
}

/** The repo cannot be run by the new train until somebody changes what the text names. */
export class EngineRefused extends Error {}

/** Sets the repo's engine, audited as `merge-engine`, and wakes its lane. Setting `new` again ends a stop after a broken invariant. */
export async function setMergeEngine(db: Db, repo: string, engine: Engine, by: string, parts = serviceParts, allowed: (repo: string) => Promise<Answer<boolean>> = mergeCommitsAllowed): Promise<void> {
  if (!(await loadTrackedRepos(db, [repo])).has(repo)) throw new Error(`${shownRepo(repo)} is not tracked`);
  if (engine !== "old") {
    if (!(await freshConfig(db, [settingKey(REPO_SETTINGS.mergeExpected.name, repo)])).repo(repo).mergeExpected.length) throw new EngineRefused(`${shownRepo(repo)} has no list of checks its cars must pass: set it first (merge expected --repo ${repo} learn proposes one)`);
    const merges = await allowed(repo);
    if (merges.is !== "known") throw new EngineRefused(`it could not be read whether ${shownRepo(repo)} allows merge commits, the only way the new merge engine lands: try again (${merges.is === "refused" ? merges.reason : merges.why})`);
    if (!merges.value) throw new EngineRefused(`${shownRepo(repo)} does not allow merge commits, the only way the new merge engine lands: allow them in the repo's settings and in the rules of its default branch first`);
    await parts(db, repo);
  }
  const [was, state] = [await mergeEngineOf(db, repo), await engineState(db, repo)];
  await saveSettings(db, [{ key: REPO_SETTINGS.mergeEngine.name, repo, value: engine === "old" ? null : engine }], by, { action: "merge-engine", target: repo, details: { was, engine } });
  if (engine === "new" && state.engine === "new") await setEngine(db, repo, "new", Date.now());
  await wakeMergeLane(db, repo, iso(Date.now()));
}

/**
 * The engine set for the repo, and whether the new one may still run: a pass ends its cars first (engineAdapter), and one under way may
 * have read an earlier setting. Read in this order, so a pass that is not seen holding the lane has already left its engine to read.
 */
export async function engineText(db: Db, repo: string): Promise<string> {
  const set = await mergeEngineOf(db, repo);
  if (set === "new") return set;
  const held = await mergeLaneHeld(db, repo, iso(Date.now()));
  if ((await engineState(db, repo)).engine === "new") return `${set} (the new one still runs: its cars end at the next merge pass)`;
  return held ? `${set} (a merge pass is under way and may still run another engine: ask again when it has ended)` : set;
}

export function engineAdapter(deps: EngineDeps = {}): MergeAdapter {
  const old = deps.old ?? mergeAdapter, parts = deps.parts ?? serviceParts, log = deps.log ?? console.log;
  const drain = deps.drain ?? ((db, repo, o) => trainPass(db, repo, [], o));
  const look = (db: Db, repo: string) => db.together(() => Promise.all([
    mergeEngineOf(db, repo), engineState(db, repo), trainBreak(db, repo), snapshotTrackedRepos(db), freshConfig(db, [settingKey(REPO_SETTINGS.mergeDryRun.name, repo)]),
  ]));
  /** What quiet() read, for the pass that follows it at once. */
  let looked: { repo: string; got: Awaited<ReturnType<typeof look>> } | null = null;
  return {
    async quiet(db, repo) {
      const got = await look(db, repo), [engine, state] = got;
      looked = { repo, got };
      return engine === "old" && state.engine !== "new" && !state.branches && old.quiet ? await old.quiet(db, repo) : null;
    },
    async run(db, repo, job, apply, o = {}) {
      const got = looked?.repo === repo ? looked.got : await look(db, repo);
      looked = null;
      const [engine, state, off, tracked, dry] = got;
      const frozen = dry.repo(repo).mergeDryRun || githubReadOnly();
      if (engine !== "new" && state.engine === "new" && frozen) {
        log(`merge ${repo}: dry run: the cars of the new train stay as they are, and the engine is switched when it is off`);
        return { events: [], batches: [] };
      }
      // The switch back: the cars of the new train end, and the old one takes the approvals up in this same pass.
      if (engine !== "new" && state.engine === "new") {
        const rows = await load(db, repo, Date.now());
        // A merge was asked for, and GitHub may have done it: its PRs are recorded as landed before the cars end.
        if (rows?.cars.some((c) => c.state === "landing")) {
          log(`merge ${repo}: the landing under way ends before the engine is switched`);
          await step(db, repo, { ...await parts(db, repo), log, cleanOnly: true });
          return { events: [], batches: [], wakeAt: iso(Date.now() + 5_000) };
        }
        const left = (rows?.entries ?? []).flatMap((e): MergeEvent[] => { const car = rows!.numbers[e.carId ?? ""]; return e.state === "riding" && car !== undefined ? [{ kind: "left-car", item: { repo, number: e.pr }, car, reason: "the merge engine was switched" }] : []; });
        if (!rows || !(await retireAll(db, rows, Date.now(), { events: left, cars: [], made: [] }))) return { events: [], batches: [], wakeAt: iso(Date.now() + 30_000) };
        await deliver(db, repo, Date.now());
        await setEngine(db, repo, "old", Date.now());
      }
      const why = tracked.get(repo)?.enabled === false ? repoDisabledText(repo) : off ? trainOffText(repo, off) : null;
      if (engine === "new" && why !== null) {
        log(`merge ${repo}: ${why}; its queue waits`);
        return { events: [], batches: [], off: true, ...(off?.expiresAt && tracked.get(repo)?.enabled !== false ? { wakeAt: off.expiresAt } : {}) };
      }
      if (engine === "new" && !frozen) return await runNew(db, repo, job, apply, o, state.engine);
      const pass = engine === "new" ? { events: [], batches: [] } : await old.run(db, repo, job, apply, o);
      if (why !== null || githubReadOnly()) return pass;
      const cleaning = !frozen && (state.branches || state.engine === "new");
      // Beside the old train nothing here may disturb it.
      try {
        // A job has room for one of the two: the shadow goes on once the branches of the ended cars are gone.
        if (cleaning) await step(db, repo, { ...await parts(db, repo), log, cleanOnly: true });
        else if (engine !== "old") await shadow(db, repo, await parts(db, repo), log, engine === "shadow");
      } catch (e) { log(`merge train ${repo}: ${cleaning ? "clean-up" : "shadow"}: ${e instanceof Error ? e.message : String(e)}`); }
      return pass;
    },
  };

  async function runNew(db: Db, repo: string, job: Parameters<MergeAdapter["run"]>[2], apply: ApplyMergeEvent | undefined, o: NonNullable<Parameters<MergeAdapter["run"]>[4]>, was: string | null): Promise<MergePass> {
    const outside = await parts(db, repo);
    if (was !== "new") {
      const rows = await load(db, repo, outside.now());
      if (rows?.oldCars) {
        // The old train lands within one pass, so none of its cars is landing between passes. Without a queue it ends them and closes their PRs.
        log(`merge ${repo}: ${rows.oldCars} cars of the old train end before the new one starts`);
        await drain(db, repo, { emit: async (e) => { await apply?.(e); await o.kept?.(); }, ...(o.applied ? { applied: o.applied } : {}), ...(o.kept ? { kept: o.kept } : {}), log, ...(o.held ? { lane: { job: job.id, epoch: job.epoch ?? null } } : {}), ...(o.timeUp ? { timeUp: o.timeUp } : {}) });
        return { events: [], batches: [], wakeAt: iso(outside.now() + 5_000) };
      }
      if (rows) await setEngine(db, repo, "new", outside.now());
    }
    for (let n = 1; ; n++) {
      const did = await step(db, repo, { ...outside, log });
      if (!did) {
        log(`merge ${repo}: a newer version of the service runs its merge train`);
        return { events: [], batches: [], wakeAt: iso(outside.now() + 5 * 60_000) };
      }
      if (did.again && did.light && n < STEPS && !(await o.timeUp?.())) continue;
      return { events: [], batches: [], ...(did.again ? { left: true as const } : {}), queued: did.queue.map(queueMark), ...(did.wakeAt === null ? {} : { wakeAt: iso(did.wakeAt) }) };
    }
  }
}

/** The reads of the shadow, by repo: it stores none, and must not ask GitHub for every PR at every step. */
const shadowReads = new Map<string, Map<string, PrRead>>();

/** PRs of one pass whose landing without a car is judged, and how old a landing of the old train may be. */
const JUDGED_MAX = 3, LANDED_MS = 24 * 60 * 60_000;

/**
 * What the new train would do now, had it the repo: logged and audited, nothing else. It has no cars, so it shows the reads, the exits and the
 * first build. With `own` it also judges whether PRs could land on their own CI (own.ts), with one audit row per PR and head: those that the
 * old train landed that way, by the default branch's head they landed on, and those that wait or ride in its cars once the answer is yes.
 */
async function shadow(db: Db, repo: string, parts: Parts, log: (line: string) => void, own: boolean): Promise<void> {
  const loaded: Loaded | null = await load(db, repo, parts.now());
  if (!loaded || (!own && !loaded.candidates.length)) return;
  const [candidates, { landed, judged, shared }] = await db.together(() => Promise.all([
    cleared(db, repo, loaded.candidates, parts.now(), false),
    own ? loadOwnWork(db, repo, loaded.candidates, parts.now() - LANDED_MS, JUDGED_MAX) : { landed: [], judged: new Set<string>(), shared: new Map<string, Shared>() },
  ]));
  if (!candidates.length && !landed.length) return;
  const known = shadowReads.get(repo) ?? new Map<string, PrRead>();
  const entries = candidates.map((c, i): Entry => ({ ...c, id: i + 1, seq: i + 1, admittedAt: c.approval.at, state: "waiting", carId: null, rode: false, out: null, cleared: [] }));
  const alone = landed.map((l, i) => ({ onto: l.onto, shared: l.shared, entry: { id: entries.length + i + 1, seq: entries.length + i + 1, pr: l.pr, sha: l.sha, admittedAt: l.at, approval: { by: "", at: l.at, how: "person" }, needsPin: null, state: "landed", carId: null, rode: false, out: null, cleared: [] } satisfies Entry }));
  // The core may not have heard yet of what landed in this pass.
  const gone = new Set(landed.map(atHead)), waiting = entries.filter((e) => !gone.has(atHead(e)));
  const asked = !own || waiting.length > WAITING_MAX ? [] : waiting.filter((e) => !judged.has(atHead(e))).slice(0, JUDGED_MAX - alone.length);
  const rows = {
    ...loaded, entries: [...entries, ...alone.map(({ entry }) => entry)], train: { ...loaded.train, version: 1 },
    standing: Object.fromEntries(entries.map((e) => [e.id, { hold: null, approval: "stands" as const, newer: null }])),
    reads: Object.fromEntries(entries.flatMap((e) => { const read = known.get(atHead(e)); return read ? [[e.id, read]] : []; })),
    asksOwn: [...alone.map(({ entry, onto, shared }) => ({ entry: entry.id, shared, onto })), ...asked.map((e) => ({ entry: e.id, shared: shared.get(atHead(e)) ?? false }))],
  };
  const { snapshot } = await look(db, rows, parts), now = parts.now();
  const judge = (e: Entry, others: Entry[]) => ownLanding({ ...snapshot, entries: others }, e, now);
  const waits = asked.map((e) => ({ e, said: judge(e, waiting) }));
  // One whose read is too old is read again in the next pass, and judged then.
  const stale = new Set(waits.flatMap(({ e, said }) => (said.is === "stale" ? [e.id] : [])));
  shadowReads.set(repo, new Map(entries.flatMap((e) => { const read = snapshot.prs[e.id]; return read?.is === "known" && !stale.has(e.id) ? [[atHead(e), read.value] as const] : []; })));
  const told = [
    ...alone.map(({ entry, onto }) => ownRow(snapshot, entry, judge(entry, waiting.filter((e) => e.admittedAt <= entry.admittedAt)), onto)),
    ...waits.flatMap(({ e, said }) => (said.is === "yes" ? [ownRow(snapshot, e, said)] : [])),
  ];
  const lines = decide({ ...snapshot, entries }, now).filter((a) => a.do !== "answered").map(lineOf), at = iso(now);
  if (entries.length) log(`merge train ${repo} (shadow): ${entries.length} approvals; ${lines.length} actions`);
  for (const one of told) log(`merge train ${repo} (shadow): #${one.pr} ${one.lands ? "could land" : "could not land"} on its own CI: ${one.why}`);
  await addAudit(db, [
    ...(entries.length ? [{ login: "merge", action: SHADOW_ACTION, target: repo, details: { approvals: entries.length, actions: lines.slice(0, 50), more: Math.max(0, lines.length - 50) }, at }] : []),
    ...told.map((one) => ({ login: "merge", action: SHADOW_ACTION, target: itemId({ repo, number: one.pr }), details: { own: one }, at })),
  ]);
}

/** What the audit row says of one PR. */
function ownRow(s: Snapshot, { id, pr, sha }: Entry, said: OwnLanding, landedOn: string | null = null) {
  const read = s.own?.[id], own = read?.is === "known" ? read.value : null;
  return { pr, head: sha, onto: own?.onto ?? landedOn, tested: own?.tested ?? null, lands: said.is === "yes", why: said.is === "stale" ? "its PR was read too long ago" : said.why.replace(/\s+/g, " ").slice(0, 500) };
}

/** What the repo's cars must pass, in words. With `propose`, what the newest landed cars ran, as the command that sets it. */
export async function expectedText(db: Db, repo: string, propose = false): Promise<string> {
  if (propose) {
    const found = await proposedChecks(db, repo);
    return found.length ? `the newest landed cars ran these checks. Nothing is set; read the list, then: merge expected --repo ${repo} set '${JSON.stringify(found)}'` : "a proposal needs two landed cars that tell which checks ran in both: set the list by hand";
  }
  const rows = await load(db, repo, Date.now());
  if (!rows) return "a newer version of the service runs this repo";
  const { checks, required } = rows.expected;
  return [
    checks.length ? `${checks.length} checks` : "no list is set, so the new merge engine cannot run the repo",
    ...checks.map((c) => `  ${c.name} (${c.app || "commit status"}, about ${Math.round(c.usualMs / 60_000)} min${c.maySkip ? ", may be skipped" : ""}${c.paths ? `, only for cars that change ${c.paths.join(", ")}` : ""})${required?.includes(c.name) ? ", required by GitHub's rules" : ""}`),
    ...(required?.filter((name) => !checks.some((c) => c.name === name)) ?? []).map((name) => `  ${name}: added, GitHub's rules require it`),
    ...(required ? [] : ["GitHub's rules are not read yet: the first step of the new engine reads them"]),
  ].join("\n");
}

/** Sets the list, as JSON [{name, app, usualMs, maySkip?, paths?}]. */
export async function setExpected(db: Db, repo: string, text: string, by: string): Promise<void> {
  const def = REPO_SETTINGS.mergeExpected;
  let given: unknown = null;
  try { given = JSON.parse(text); } catch { /* said below */ }
  if (!Array.isArray(given) || !given.length || def.read(text).length !== given.length) throw new Error('the checks must be JSON like [{"name":"test","app":"github-actions","usualMs":3000000}], with "maySkip":true for one that only some cars run, and "paths":["docs/**","README.md"] for one that only cars that change such files need (* and ** only, no ! pattern)');
  await saveSettings(db, [{ key: def.name, repo, value: text }], by, { action: "merge-expected", target: repo, details: { checks: def.read(text) } });
  await wakeMergeLane(db, repo, iso(Date.now()));
}

/** Whether the repo's cars are checked in the build pods too (src/train/car-check-rules.ts). */
export async function carCheckOf(db: Db, repo: string): Promise<"off" | "watch" | "on"> {
  return (await storedConfig(db, [settingKey(REPO_SETTINGS.mergeCarCheck.name, repo)])).repo(repo).mergeCarCheck;
}
export async function setCarCheck(db: Db, repo: string, mode: "off" | "watch" | "on", by: string): Promise<void> {
  const was = await carCheckOf(db, repo);
  await saveSettings(db, [{ key: REPO_SETTINGS.mergeCarCheck.name, repo, value: mode === "off" ? null : mode }], by, { action: "merge-car-check", target: repo, details: { was, mode } });
  await wakeMergeLane(db, repo, iso(Date.now()));
}

/** Whether a model says why a red car of the repo failed (src/train/car-read.ts). */
export async function carReadOf(db: Db, repo: string): Promise<"off" | "watch" | "on"> {
  return (await storedConfig(db, [settingKey(REPO_SETTINGS.mergeCarRead.name, repo)])).repo(repo).mergeCarRead;
}
/** Whether a model looks at the repo's whole merge line when a car fails or landings slow down (src/train/line-look.ts). */
export async function lineLookOf(db: Db, repo: string): Promise<"off" | "watch"> {
  return (await storedConfig(db, [settingKey(REPO_SETTINGS.mergeLineLook.name, repo)])).repo(repo).mergeLineLook;
}
export async function setLineLook(db: Db, repo: string, mode: "off" | "watch", by: string): Promise<void> {
  const was = await lineLookOf(db, repo);
  await saveSettings(db, [{ key: REPO_SETTINGS.mergeLineLook.name, repo, value: mode === "off" ? null : mode }], by, { action: "merge-line-look", target: repo, details: { was, mode } });
  await wakeMergeLane(db, repo, iso(Date.now()));
}
export async function setCarRead(db: Db, repo: string, mode: "off" | "watch" | "on", by: string): Promise<void> {
  if (mode === "on") throw new Error("the merge train cannot act on what the car read says yet: use watch, which stores and logs its answers");
  const was = await carReadOf(db, repo);
  await saveSettings(db, [{ key: REPO_SETTINGS.mergeCarRead.name, repo, value: mode === "off" ? null : mode }], by, { action: "merge-car-read", target: repo, details: { was, mode } });
  await wakeMergeLane(db, repo, iso(Date.now()));
}

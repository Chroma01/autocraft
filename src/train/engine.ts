// Which train lands a repo's PRs (setting merge_engine), behind the one adapter the merge job calls: `old` is src/merge, `new` is the
// loop of this directory, `shadow` is the old one with the new one's decisions logged. A switch happens in the repo's next pass, under its lane.
import type { Db } from "../db/index.ts";
import { addAudit, freshConfig, loadTrackedRepos, REPO_SETTINGS, saveSettings, settingKey, snapshotTrackedRepos, trainBreak, trainOffText } from "../data/control/index.ts";
import { wakeMergeLane } from "../data/merge/index.ts";
import { engineState, load, retireAll, setEngine, type Loaded } from "../data/train/index.ts";
import { repoDisabledText } from "../core/scope.ts";
import { githubReadOnly } from "../github/read-only.ts";
import { mergeAdapter, queueMark, type MergeAdapter, type MergeEvent, type MergePass } from "../merge/adapter.ts";
import { trainPass } from "../merge/train/pass.ts";
import { shownRepo } from "../owners.ts";
import { decide } from "./decide.ts";
import { lineOf, look, step } from "./loop.ts";
import { serviceParts, type Parts } from "./parts.ts";
import type { Entry, PrRead } from "./types.ts";

export type Engine = "old" | "shadow" | "new";
/** Steps of one pass: a step whose answers can be acted on at once is followed by the next. */
const STEPS = 2;
const iso = (ms: number) => new Date(ms).toISOString();

export type EngineDeps = { old?: MergeAdapter; parts?: typeof serviceParts; /** One pass of the old train over an empty queue: its cars end, nothing new starts. */ drain?: (db: Db, repo: string, o: Parameters<typeof trainPass>[3]) => Promise<unknown>; log?: (line: string) => void };

export async function mergeEngineOf(db: Db, repo: string): Promise<Engine> {
  return (await freshConfig(db, [settingKey(REPO_SETTINGS.mergeEngine.name, repo)])).repo(repo).mergeEngine;
}

/** Sets the repo's engine, audited as `merge-engine`, and wakes its lane. Setting `new` again ends a stop after a broken invariant. */
export async function setMergeEngine(db: Db, repo: string, engine: Engine, by: string, parts = serviceParts): Promise<void> {
  if (!(await loadTrackedRepos(db, [repo])).has(repo)) throw new Error(`${shownRepo(repo)} is not tracked`);
  if (engine !== "old") await parts(db, repo);
  const [was, state] = [await mergeEngineOf(db, repo), await engineState(db, repo)];
  await saveSettings(db, [{ key: REPO_SETTINGS.mergeEngine.name, repo, value: engine === "old" ? null : engine }], by, { action: "merge-engine", target: repo, details: { was, engine } });
  if (engine === "new" && state.engine === "new") await setEngine(db, repo, "new", Date.now());
  await wakeMergeLane(db, repo, iso(Date.now()));
}

export function engineAdapter(deps: EngineDeps = {}): MergeAdapter {
  const old = deps.old ?? mergeAdapter, parts = deps.parts ?? serviceParts, log = deps.log ?? console.log;
  const drain = deps.drain ?? ((db, repo, o) => trainPass(db, repo, [], o));
  return {
    async quiet(db, repo) {
      const [engine, state] = await db.together(() => Promise.all([mergeEngineOf(db, repo), engineState(db, repo)]));
      return engine === "old" && state.engine !== "new" && !state.branches && old.quiet ? await old.quiet(db, repo) : null;
    },
    async run(db, repo, job, apply, o = {}) {
      const [engine, state, off, tracked, dry] = await db.together(() => Promise.all([
        mergeEngineOf(db, repo), engineState(db, repo), trainBreak(db, repo), snapshotTrackedRepos(db), freshConfig(db, [settingKey(REPO_SETTINGS.mergeDryRun.name, repo)]),
      ]));
      const tell = async (events: readonly MergeEvent[]) => { for (const e of events) await apply?.(e); await o.kept?.(); };
      // The switch back: the cars of the new train end, and the old one takes the approvals up in this same pass.
      if (engine !== "new" && state.engine === "new") {
        const rows = await load(db, repo, Date.now());
        if (!rows || !(await retireAll(db, rows, Date.now()))) return { events: [], batches: [], wakeAt: iso(Date.now() + 30_000) };
        await tell(rows.entries.flatMap((e) => { const car = rows.numbers[e.carId ?? ""]; return e.state === "riding" && car !== undefined ? [{ kind: "left-car" as const, item: { repo, number: e.pr }, car, reason: "the merge engine was switched" }] : []; }));
        await setEngine(db, repo, "old", Date.now());
      }
      const why = tracked.get(repo)?.enabled === false ? repoDisabledText(repo) : off ? trainOffText(repo, off) : null;
      if (engine === "new" && why !== null) {
        log(`merge ${repo}: ${why}; its queue waits`);
        return { events: [], batches: [], off: true, ...(off?.expiresAt && tracked.get(repo)?.enabled !== false ? { wakeAt: off.expiresAt } : {}) };
      }
      if (engine === "new" && !dry.repo(repo).mergeDryRun && !githubReadOnly()) return await runNew(db, repo, job, o, tell, state.engine);
      const pass = engine === "new" ? { events: [], batches: [] } : await old.run(db, repo, job, apply, o);
      if (why !== null || githubReadOnly()) return pass;
      // Beside the old train nothing here may disturb it.
      try {
        if (engine !== "old") await shadow(db, repo, await parts(db, repo), log);
        else if (state.branches || state.engine === "new") await step(db, repo, { ...await parts(db, repo), log, tell, cleanOnly: true });
      } catch (e) { log(`merge train ${repo}: ${engine === "old" ? "clean-up" : "shadow"}: ${e instanceof Error ? e.message : String(e)}`); }
      return pass;
    },
  };

  async function runNew(db: Db, repo: string, job: Parameters<MergeAdapter["run"]>[2], o: NonNullable<Parameters<MergeAdapter["run"]>[4]>, tell: Parameters<typeof step>[2]["tell"], was: string | null): Promise<MergePass> {
    const outside = await parts(db, repo);
    if (was !== "new") {
      const rows = await load(db, repo, outside.now());
      if (rows?.oldCars) {
        // The old train lands within one pass, so none of its cars is landing between passes. Without a queue it ends them and closes their PRs.
        log(`merge ${repo}: ${rows.oldCars} cars of the old train end before the new one starts`);
        await drain(db, repo, { emit: async (e) => { await tell([e]); }, ...(o.applied ? { applied: o.applied } : {}), ...(o.kept ? { kept: o.kept } : {}), log, ...(o.held ? { lane: { job: job.id, epoch: job.epoch ?? null } } : {}), ...(o.timeUp ? { timeUp: o.timeUp } : {}) });
        return { events: [], batches: [], wakeAt: iso(outside.now() + 5_000) };
      }
      if (rows) await setEngine(db, repo, "new", outside.now());
    }
    const batches: MergePass["batches"] = [];
    for (let n = 1; ; n++) {
      const did = await step(db, repo, { ...outside, log, tell });
      if (!did) {
        log(`merge ${repo}: a newer version of the service runs its merge train`);
        return { events: [], batches, wakeAt: iso(outside.now() + 5 * 60_000) };
      }
      batches.push(...did.cars.map((c) => ({ repo, batch: c.car, change: c.change })));
      if (did.again && n < STEPS && !(await o.timeUp?.())) continue;
      return { events: [], batches, ...(did.again ? { left: true as const } : {}), queued: did.queue.map(queueMark), ...(did.wakeAt === null ? {} : { wakeAt: iso(did.wakeAt) }) };
    }
  }
}

/** The reads of the shadow, by repo: it stores none, and must not ask GitHub for every PR at every step. */
const shadowReads = new Map<string, Map<string, PrRead>>();

/** What the new train would do now, had it the repo: logged and audited, nothing else. It has no cars, so it shows the reads, the exits and the first build. */
async function shadow(db: Db, repo: string, parts: Parts, log: (line: string) => void): Promise<void> {
  const loaded: Loaded | null = await load(db, repo, parts.now());
  if (!loaded?.candidates.length) return;
  const known = shadowReads.get(repo) ?? new Map<string, PrRead>();
  const key = (e: Pick<Entry, "pr" | "sha">) => `${e.pr}@${e.sha}`;
  const entries = loaded.candidates.map((c, i): Entry => ({ ...c, id: i + 1, seq: i + 1, admittedAt: c.approval.at, state: "waiting", carId: null, out: null, cleared: [] }));
  const rows = {
    ...loaded, entries, train: { ...loaded.train, version: 1 },
    standing: Object.fromEntries(entries.map((e) => [e.id, { hold: null, approval: "stands" as const, newer: null }])),
    reads: Object.fromEntries(entries.flatMap((e) => { const read = known.get(key(e)); return read ? [[e.id, read]] : []; })),
  };
  const { snapshot } = await look(db, rows, parts);
  shadowReads.set(repo, new Map(entries.flatMap((e) => { const read = snapshot.prs[e.id]; return read?.is === "known" ? [[key(e), read.value] as const] : []; })));
  const lines = decide(snapshot, parts.now()).filter((a) => a.do !== "answered").map(lineOf);
  log(`merge train ${repo} (shadow): ${entries.length} approvals; ${lines.length} actions`);
  await addAudit(db, [{ login: "merge", action: "merge-train-shadow", target: repo, details: { approvals: entries.length, actions: lines.slice(0, 50), more: Math.max(0, lines.length - 50) }, at: iso(parts.now()) }]);
}

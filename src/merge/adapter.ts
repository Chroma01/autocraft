// Core v2 contract: the one adapter between the core and the merge train (design 4.2). The core hands src/merge each repo's queue of
// ready items; the train reports what it did as events, which the reducer applies. Nothing in src/merge reads the core's state any
// other way.
import type { Db } from "../db/index.ts";
import { loadRepoGuards, setting, SETTINGS, snapshotTrackedRepos, trainBreak, trainOffText } from "../data/control/index.ts";
import { repoDisabledText } from "../core/scope.ts";
import { automatic, mergeRowAt, runsAs, type ItemRow, type MergeStarted } from "../item/contract.ts";
import { loadJobs } from "../data/jobs/index.ts";
import { loadLanding, type Resolution } from "../data/landing/index.ts";
import { latestInstructions, mergeEventsKept, mergeKeptRows, mergeQueueRows, type InboxRow } from "../data/item/index.ts";
import { getBatch, loadBatches } from "../data/merge/index.ts";
import { ACTIVE_BATCH } from "../data/merge/types.ts";
import { queueLease, release, take } from "../runner/leases.ts";
import { compareQueueRank } from "./rank.ts";
import { instructionsOf, instructs, type Instructions } from "./changes-requested.ts";
import { mergeDryRun } from "./dry-run.ts";
import { githubReadOnly } from "../github/read-only.ts";
import { defaultTrainDeps, trainPass, type PassOptions } from "./train/pass.ts";
import { quietText } from "./train/quiet.ts";
import { firstReads, queueReads } from "./train/reads.ts";
import { queueRisk } from "./train/risk.ts";
import type { CarChange, MergeCall, MergeEvent, MergeJob, TrainPassResult } from "./train/events.ts";
import type { PassCtx, Riding, TrainDeps, Waiting } from "./train/types.ts";

export type { MergeCall, MergeEvent, MergeJob };

/** A queued item, as next() put it in the queue (`ItemRow.mergeQueued`) with the row's approver and rank. */
export type MergeQueueEntry = Waiting;

/** One repo's queue, in rank order. Items left out since the last queue leave any car at the next pass. */
export type MergeQueue = { repo: string; entries: MergeQueueEntry[] };

/** A car's step in the train. Each is sent as a `batch-changed` re-check event, keyed `ci`/`item` on `batch:<id>`. */
export type BatchChange = CarChange;

/** One pass: what happened to each item, and each car that moved; `left` when the job's time ran out before the pass was done. */
/**
 * What a pass did. `queued`: of a pass run under its repo's merge lane (`held`), the queue rows it read, as queueMark gives them;
 * a row queued after the read is the lane's next pass's (src/data/merge/lanes.ts finishMergeLane). `wakeAt`: when the train's wait
 * that pass told ends (TrainPassResult.wakeAt). `idle`: TrainPassResult.idle. `off`: Merge train or AutoCraft is off for the repo, so
 * nothing moves until it is switched on.
 */
export type MergePass = { events: MergeEvent[]; batches: { repo: string; batch: number; change: BatchChange }[]; left?: true; queued?: string[]; wakeAt?: string; idle?: true; off?: true };

/**
 * Takes one merge event for the reducer (`merge-event`): it is written at once, or held and written with the pass's others
 * (src/item/merge-tell.ts), then at the latest where the train asks for it (`HeldMergeEvents`) or the pass ends.
 */
export type ApplyMergeEvent = (e: MergeEvent) => Promise<void>;

/**
 * What a pass asks of an `ApplyMergeEvent` that holds events back (PassCtx.applied, PassCtx.kept). `takeOver` is given the repo's
 * merge events an earlier pass stored and did not write; true when it wrote any.
 */
export type HeldMergeEvents = { applied?: PassCtx["applied"]; kept?: PassCtx["kept"]; takeOver?: (rows: readonly InboxRow[]) => Promise<boolean> };

export interface MergeAdapter {
  /**
   * Hands the repo's queue to the train, in the runner job `job`; returns what it did in this pass. The queue is read under the repo's
   * lease, so every entry (head, approver, rank, red main) is the one next() last wrote. With `apply` each event goes to it as it
   * happens, awaited before the train goes on, and `events` comes back empty; without it the events come back in `events`. An `apply`
   * that holds events back gives `o.applied` (called before a landing's push, for its `merge-started`) and `o.kept`, and its caller
   * writes the rest once the pass returned, under the lane, so never over what a later pass wrote. With `o.timeUp` (the job's time
   * slice) the pass stops at its next clean point once it is true (runQueue), the rest of the queue waits for the next pass, and the
   * pass comes back with `left`. With `o.held` the caller holds the repo's merge lane (src/data/merge/lanes.ts), which stands for the
   * repo's lease.
   */
  run(db: Db, repo: string, job: MergeJob, apply?: ApplyMergeEvent, o?: { timeUp?: () => Promise<boolean>; held?: boolean } & HeldMergeEvents): Promise<MergePass>;
  /**
   * What a pass of the repo acts on now, as text that differs once any of it changed (quietText); null when a pass is to run whatever
   * the last one found. An adapter without it runs every pass.
   */
  quiet?(db: Db, repo: string): Promise<string | null>;
}

/**
 * The seams of one pass: the train's outside world (GitHub, git, the clock), its failure seams, the log, `apply` with
 * `applied` and `kept`, and `timeUp`, true once the job's time is up.
 */
export type PassDeps = { train?: TrainDeps; failure?: PassOptions["failure"]; log?: (line: string) => void; apply?: ApplyMergeEvent; timeUp?: () => Promise<boolean>; held?: boolean } & HeldMergeEvents;

/** The adapter over the train. */
export const mergeAdapter: MergeAdapter = {
  run: (db, repo, job, apply, o) => runQueue(db, repo, job, { ...(apply ? { apply } : {}), ...(o?.timeUp ? { timeUp: o.timeUp } : {}), ...(o?.held ? { held: true } : {}), ...(o?.applied ? { applied: o.applied } : {}), ...(o?.kept ? { kept: o.kept } : {}), ...(o?.takeOver ? { takeOver: o.takeOver } : {}) }),
  quiet: async (db, repo) => await quietText(db, repo, (await defaultTrainDeps()).querier),
};

const refOf = (repo: string, n: number) => `${repo}#${n}`;

/** Repos with a pass running in this process: a second pass of the same job would hold the lease too. */
const passing = new Set<string>();
/** A queue row as one entry of it: its head and when next() queued it, so a row queued again at the same head reads as new. */
/** A queue row as one pass read it: a row with another mark was queued after that read. finishMergeLane builds the same text. */
export const queueMark = (r: ItemRow): string => `${r.item.number}@${r.mergeQueued!.head}@${r.mergeQueued!.at}`;
const markOf = queueMark;
/** Rounds of one pass before it leaves the rest to the next request; only a loop bug reaches it (each round needs new rows). */
const MAX_ROUNDS = 20;

/**
 * One merge pass over the repo's queue, in the runner job `job`: one train pass (src/merge/train/pass.ts) per round. What happened
 * comes back as merge events (through `deps.apply` when given) and each car that moved.
 *
 * Only one pass runs per repo (the repo's merge lane when the caller holds it (`deps.held`), else a work lease; and a lock in this
 * process). The queue, its pauses and the repo's settings are read in one wave. A pass that finds the repo's pass running returns at
 * once: the running pass reads the queue again once it is done and runs another round for any row queued meanwhile, so no request
 * is lost. Under the lane the pass runs one round and returns the rows it read (`queued`): the lane is due again at once when a row
 * was queued meanwhile.
 * Once `deps.timeUp` is true no further round starts, and the train pass itself stops at its next clean point (PassOptions.timeUp):
 * the queue stays, so the repo's next pass takes it up, and the pass comes back with `left`.
 */
export async function runQueue(db: Db, repo: string, job: MergeJob, deps: PassDeps = {}): Promise<MergePass> {
  const log = deps.log ?? console.log;
  // Until the cut-over the planner merges; the item core's queue acts only once it is switched on.
  if (!SETTINGS.coreV2.read(await setting(db, SETTINGS.coreV2.name))) { log(`merge ${repo}: the item core is off; its queue is not merged`); return { events: [], batches: [] }; }
  const held = !!deps.held;
  const events: MergeEvent[] = [];
  const apply: ApplyMergeEvent = deps.apply ?? (async (e) => { events.push(e); });
  const batches: MergePass["batches"] = [];
  const busy = () => log(`merge ${repo}: another pass is merging this repo's queue; it takes up what was queued meanwhile`);
  if (passing.has(repo)) { busy(); return { events, batches }; }
  passing.add(repo);
  let left = false;
  // Merge train or AutoCraft off for the repo (read with the queue): no car starts and nothing lands; the queue and its cars stay
  // as they are until it is switched on (wakeWaitingLanes).
  let stopped = false;
  try {
    for (let round = 1; ; round++) {
      if (round > 1 && deps.timeUp && (await deps.timeUp())) { log(`merge ${repo}: the job's time is up; what was queued meanwhile waits for the next pass`); left = true; break; }
      if (!held && !await take(db, queueLease(repo), job.id, "merge")) { busy(); break; }
      let seen: Set<string>;
      let rows: ItemRow[] = [];
      let wakeAt: string | undefined;
      let idle = false;
      try {
        // The rows read under the lease are the whole queue of this round: a row queued after this read is a new round's. PRs a
        // merge pause, an unread check of their head or the judging of findings holds out of the queue stay in their cars until it lifts (ItemRow.mergePaused), and so does the
        // approved version of a PR pushed to while in a car (ItemRow.mergeRiding). Item steps take no queue lease, so all are read
        // in one snapshot: a PR that changes from one to another meanwhile is in one of them.
        // One wave reads one snapshot (Db.together). The train's own first reads go with it.
        const now = deps.train?.now() ?? new Date();
        const read = () => db.together(() => Promise.all([mergeQueueRows(db, repo), mergeKeptRows(db, repo), mergeDryRun(db, repo), trainBreak(db, repo), snapshotTrackedRepos(db), firstReads(db, repo, now), deps.takeOver ? mergeEventsKept(db, repo) : []]));
        let all = await read();
        // What a killed pass told and did not write comes before anything this one decides: the queue is read again after it.
        if (all[6].length && (await deps.takeOver!(all[6]))) all = await read();
        const [queued, kept, dryRun, off, tracked, first] = all;
        seen = new Set(queued.map(markOf));
        const why = tracked.get(repo)?.enabled === false ? repoDisabledText(repo) : off ? trainOffText(repo, off) : null;
        if (why !== null) {
          log(`merge ${repo}: ${why}; its queue waits`);
          stopped = true;
          // A pause of the Merge train with an end is passed again then.
          if (off?.expiresAt && tracked.get(repo)?.enabled !== false) wakeAt = off.expiresAt;
        } else {
          rows = queued;
          const [queue, more, { riding, held: switchedOff }] = await db.together(() => Promise.all([
            rankedQueue(db, repo, rows), rows.length || kept.riding.length ? queueReads(db, repo, [...rows.map((r) => ({ number: r.item.number, head: r.mergeQueued!.head, approver: runsAs(r) })), ...kept.riding.map((r) => ({ number: r.item.number, head: r.mergeRiding!.head, approver: runsAs(r) }))], first.train, now) : {}, ridingEntries(db, repo, kept.riding),
          ]));
          const paused = new Map([...kept.paused, ...switchedOff]);
          // The read-only mode (src/github/read-only.ts) writes nothing to GitHub: the pass is a dry run, which pushes, opens and merges nothing.
          const o: PassOptions = { emit: apply, ...(deps.applied ? { applied: deps.applied } : {}), ...(deps.kept ? { kept: deps.kept } : {}), log, reads: { ...first, ...more }, dryRun: dryRun || githubReadOnly(), ...(held ? { lane: { job: job.id, epoch: job.epoch ?? null } } : {}), ...(paused.size ? { paused, judged: kept.judged } : {}), ...(riding.length ? { riding } : {}), ...(deps.failure ? { failure: deps.failure } : {}), ...(deps.timeUp ? { timeUp: deps.timeUp } : {}) };
          const pass = await trainPass(db, repo, queue.entries, o, deps.train);
          batches.push(...pass.cars.map((c) => ({ repo: c.repo, batch: c.car, change: c.change })));
          if (pass.left) left = true;
          wakeAt = pass.wakeAt;
          idle = !!pass.idle;
        }
      } finally {
        if (!held) await release(db, queueLease(repo), job.id);
      }
      if (stopped) return { events, batches, off: true, ...(wakeAt ? { wakeAt } : {}) };
      if (held) return { events, batches, ...(left ? { left: true as const } : {}), queued: rows.map(markOf), ...(wakeAt ? { wakeAt } : {}), ...(idle ? { idle: true as const } : {}) };
      if (!(await mergeQueueRows(db, repo)).some((r) => !seen.has(markOf(r)))) break;
      if (round >= MAX_ROUNDS) { log(`merge ${repo}: the queue still changed after ${round} rounds; the rest waits for the next pass`); break; }
    }
  } finally {
    passing.delete(repo);
  }
  return { events, batches, ...(left ? { left: true as const } : {}) };
}

/**
 * The pass as the simulator drives it: one `runQueue` round set over the repo's queue, read under the repo's lease, with the train's
 * outside world (`deps`) and failure seams given.
 */
export async function runTrainPass(p: { db: Db; repo: string; job: MergeJob; apply: ApplyMergeEvent; deps: TrainDeps; failure?: PassOptions["failure"]; log?: (line: string) => void } & HeldMergeEvents): Promise<TrainPassResult> {
  const r = await runQueue(p.db, p.repo, p.job, { train: p.deps, apply: p.apply, ...(p.applied ? { applied: p.applied } : {}), ...(p.kept ? { kept: p.kept } : {}), ...(p.takeOver ? { takeOver: p.takeOver } : {}), ...(p.failure ? { failure: p.failure } : {}), ...(p.log ? { log: p.log } : {}) });
  return { events: r.events, cars: r.batches.map((b) => ({ repo: b.repo, car: b.batch, change: b.change })) };
}

/**
 * Whether a started merge call is still live, from the train's own records, never from item_state: a `job` call while that job is
 * running with the same resume count (src/data/jobs), a `batch` call while that car is active (a car of one has no PR and counts the
 * same). The facts (`MergeFacts.inFlight`) and the sweep's I2 check (`invariants`, src/item/sweep.ts) read it.
 */
export async function mergeCallLive(db: Db, started: MergeStarted): Promise<boolean> {
  const call = started.call;
  return mergeCallLiveOf(started, call.by === "job" ? (await loadJobs(db, [call.job.id])).get(call.job.id) : undefined, call.by === "job" ? undefined : await getBatch(db, call.batch));
}

/** mergeCallLive of many started calls, in their order: their jobs and cars read in one wave (the sweep's invariant check). */
export async function mergeCallsLive(db: Db, started: readonly MergeStarted[]): Promise<boolean[]> {
  if (!started.length) return [];
  const jobIds = [...new Set(started.flatMap((s) => (s.call.by === "job" ? [s.call.job.id] : [])))];
  const carIds = [...new Set(started.flatMap((s) => (s.call.by === "job" ? [] : [s.call.batch])))];
  const [jobs, cars] = await db.together(() => Promise.all([loadJobs(db, jobIds), loadBatches(db, carIds)]));
  return started.map((s) => (s.call.by === "job" ? mergeCallLiveOf(s, jobs.get(s.call.job.id), undefined) : mergeCallLiveOf(s, undefined, cars.get(s.call.batch))));
}

/** mergeCallLive of the call's job row (a `job` call) or car row (a `batch` call), as read. */
export function mergeCallLiveOf(started: MergeStarted, job: { state: string; resumes: number | string } | undefined, car: { state: string } | undefined): boolean {
  const call = started.call;
  if (call.by === "job") return !!job && job.state === "running" && Number(job.resumes) === call.job.resumes;
  // A car lands from an active state; once it ended, the call's result is in the car row (merged) or it is lost.
  return !!car && (ACTIVE_BATCH as readonly string[]).includes(car.state);
}

/**
 * The repo's queue: the rows whose last next() was `merge` (`item_state.merge_head` set), ranked: a red-main PR first, then weight
 * (higher first), then start order. A projection of next()'s results; it judges no readiness of its own (design 4.1 lives in next() only).
 */
export async function queueOf(db: Db, repo: string): Promise<MergeQueue> {
  return await rankedQueue(db, repo, await mergeQueueRows(db, repo));
}

/**
 * The queue of `rows` with each queued head's conflict resolution, which the core keeps for the merge (src/data/landing), each
 * person's latest instruction on the item, which the landing's live review read needs (src/merge/changes-requested.ts), and each PR's
 * stored reasons to ride in a car of its own (src/merge/train/risk.ts), so the pass, `merge queue` and the dashboard read the same.
 */
async function rankedQueue(db: Db, repo: string, rows: readonly ItemRow[]): Promise<MergeQueue> {
  if (!rows.length) return { repo, entries: [] };
  // The resolutions, the instructions and the risk reads go out in one wave; the risk needs only each entry's item, head and red main.
  // Only a PR whose stored reviews hold a changes-requested opinion needs its instructions (src/item/facts.ts does the same).
  const [landing, instructions, risked] = await db.together(() => Promise.all([
    loadLanding(db, rows.map((r) => ({ ...r.item, head: r.mergeQueued!.head }))),
    latestInstructions(db, rows.map((r) => r.item), instructs, { reviewed: true }),
    queueRisk(db, repo, rankQueue(repo, rows, new Map(), new Map()).entries),
  ]));
  const queue = rankQueue(repo, rows, landing, instructions);
  const alone = new Map(risked.map((e) => [e.item.number, e.alone]));
  return { repo, entries: queue.entries.map((e) => { const a = alone.get(e.item.number); return a ? { ...e, alone: a } : e; }) };
}

/**
 * The approved versions of `rows` (`mergeKeptRows`) that ride in a car, each as its queue entry was. `held`: those a switch holds, by
 * number with their head: the automatic rule's, while the global switch or the repo's Merge switch is off (the landing's own rule,
 * src/github/guard.ts). Their items mark no pause, as next() decides on the newer commits. Each has its reasons to ride in a car of
 * its own at that version, for a rebuild that takes it along. One wave, as the queue's ranking.
 */
async function ridingEntries(db: Db, repo: string, rows: readonly ItemRow[]): Promise<{ riding: Riding[]; held: [number, string][] }> {
  const rides = rows.flatMap((r) => {
    const ride = r.mergeRiding;
    const row = ride ? mergeRowAt(r, ride.head, ride.car) : null;
    return ride && row ? [{ row, ride }] : [];
  });
  if (!rides.length) return { riding: [], held: [] };
  const [instructions, guard, risked] = await db.together(() => Promise.all([
    latestInstructions(db, rides.map(({ row }) => row.item), instructs, { reviewed: true }),
    rides.some(({ row }) => automatic(row)) ? loadRepoGuards(db, [repo]).then((g) => g.get(repo)) : undefined,
    queueRisk(db, repo, rides.map(({ row }) => entryOf(row, null, undefined))),
  ]));
  const off = !(guard?.pipelineOn && guard.merge);
  return {
    riding: rides.map(({ row, ride }, i) => ({ ...entryOf(row, null, instructions.get(refOf(repo, row.item.number))), ...(risked[i]!.alone ? { alone: risked[i]!.alone } : {}), car: ride.car, ride })),
    held: off ? rides.flatMap(({ row, ride }) => (automatic(row) ? [[row.item.number, ride.head]] : [])) : [],
  };
}

/** The queue of the repo's rows in the merge queue (`mergeQueueRows`), ranked as `queueOf` says, with each head's resolution. */
function rankQueue(repo: string, rows: readonly ItemRow[], landing: ReadonlyMap<string, { resolution: Resolution | null }>, instructions: ReadonlyMap<string, Instructions>): MergeQueue {
  if (!rows.length) return { repo, entries: [] };
  const entries = rows.map((r) => entryOf(r, landing.get(refOf(repo, r.item.number))?.resolution ?? null, instructions.get(refOf(repo, r.item.number))));
  entries.sort((a, b) => compareQueueRank({ rank: a.rank, number: a.item.number }, { rank: b.rank, number: b.item.number }));
  return { repo, entries };
}

/** The queue entry of queued row `r`. */
const entryOf = (r: ItemRow, resolution: Resolution | null, instructions: Instructions | undefined): MergeQueueEntry => ({
  item: r.item, head: r.mergeQueued!.head, approver: runsAs(r), queuedAt: r.mergeQueued!.at,
  rank: { redMain: r.redMain !== null, weight: r.weight, startedAt: r.started?.at ?? r.mergeQueued!.at },
  redMain: r.redMain, resolution, instructed: instructionsOf(instructions, r),
});

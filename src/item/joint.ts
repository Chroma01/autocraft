// The steps a round cannot decide in memory (src/item/batch.ts): those that read or write beyond what the round's load read and
// its row locks cover (a question to ask, a task to stop, a run's end, a person's command). They run side by side in one write under
// the domains of all their items, each as its own locked step would. On Postgres the write is pipelined, so what the steps wait on at
// the same time goes out in one message: the write costs the round trips of its longest step, whatever the number of items. A step
// that throws takes only its own item out: the write rolls back and goes again without it. A failure that names no item (a statement
// the server refused) halves the write until the item is alone.
import type { Db } from "../db/index.ts";
import { hasConnectionLost, isConnectionLost, neverSent } from "../db/errors.ts";
import { itemDomain, RestartUnderWriter } from "../db/domains.ts";
import { removeInboxMany, type LockedRow, type SensitiveRow } from "../data/item/index.ts";
import { JobEndedError } from "../runner/job-scope.ts";
import { itemId, type Event } from "./contract.ts";
import { keepSensitive } from "./facts.ts";
import { gathered, type LateReads, type Own, type RoundOutcome } from "./batch.ts";
import type { EndedReads } from "./ended-reads.ts";
import { mapLimit } from "../async-seq.ts";
import { eventKeyOf } from "./events.ts";
import { step, type ReduceDeps } from "./reduce.ts";
import { underEmitter } from "./step-stats.ts";

/** Items one joint write takes, as many as a round (src/item/batch.ts): they wait for each other's locks and commit together. */
export const JOINT_SIZE = 500;

/**
 * Failed writes after which the items not tried yet are left to the caller's next run: as many as it takes to halve a full write down
 * to one item and see that one fail, so every run takes at least one failing item out of the others' way.
 */
const FAILED_WRITES_MAX = Math.ceil(Math.log2(JOINT_SIZE)) + 1;

/**
 * How long a write of several items waits for one lock: it holds the locks it has meanwhile, and commands and run ends on those items
 * wait with it. An item alone waits as any step does.
 */
const SHARED_LOCK_WAIT_MS = 3_000;
let lockWaitForTests: number | null = null;
/** Tests only: another SHARED_LOCK_WAIT_MS (null: that one). */
export function useSharedLockWait(ms: number | null): void {
  lockWaitForTests = ms;
}

/** Items whose sensitive content is read from GitHub at the same time before a joint write. */
const PRE_READS_AT_ONCE = 8;

/** Steps of a joint write that threw, by item. */
class StepsFailed extends Error {
  readonly by: ReadonlyMap<Own, unknown>;
  constructor(by: ReadonlyMap<Own, unknown>) {
    super(`${by.size} steps of a joint write failed`);
    this.by = by;
  }
}

/** The write would run again with each statement a round trip of its own: it goes again in halves instead, one item alone at last. */
const UNPIPED = new Error("core: a joint write lost its pipeline");

/**
 * Items whose steps reach state outside the item domains: the write would run again whole under the writer lock, with every other
 * write waiting. They go in a write of their own, and the others go again without them.
 */
class NeedWriter extends Error {
  readonly items: ReadonlySet<Own>;
  constructor(items: ReadonlySet<Own>) {
    super(`${items.size} steps of a joint write need the writer lock`);
    this.items = items;
  }
}

/** An error the server gave for a statement: in a pipelined message it reaches every step that waited on it. */
const fromServer = (e: unknown): boolean => /^[0-9A-Z]{5}$/.test(String((e as { code?: unknown } | null)?.code ?? ""));
/** A failure that is no item's: every write fails the same way until it is over. */
const shared = (e: unknown): boolean => e instanceof JobEndedError || isConnectionLost(e) || hasConnectionLost(e) || neverSent(e);
const words = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** `made`, `pins` and `late`: RoundOptions of the round the items come from. */
type JointOptions = { made?: ReadonlySet<string>; pins?: ReadonlyMap<string, string | null>; late: LateReads };

/**
 * Takes the steps of `items`. Gives each one's outcome by its id. An item without one was not tried, which is no failure of its own:
 * `stop` said so (asked before each write but the first), or FAILED_WRITES_MAX writes failed. The caller takes it again.
 */
export async function jointSteps(db: Db, items: readonly Own[], d: ReduceDeps, o: JointOptions & { stop?: () => Promise<boolean> }): Promise<Map<string, RoundOutcome>> {
  const out = new Map<string, RoundOutcome>();
  const queue: (readonly Own[])[] = [];
  for (let i = 0; i < items.length; i += JOINT_SIZE) queue.push(items.slice(i, i + JOINT_SIZE));
  const fail = (xs: readonly Own[], error: unknown): void => { for (const x of xs) out.set(itemId(x.u.item), { ok: false, error }); };
  let first = true, failures = 0;
  for (let xs = queue.shift(); xs; xs = queue.shift()) {
    if (!first && o.stop && (await o.stop())) break;
    first = false;
    if (failures >= FAILED_WRITES_MAX) {
      console.error(`core: ${failures} joint writes failed; ${xs.length + queue.reduce((n, q) => n + q.length, 0)} items are left to the next run: ${[xs, ...queue].flat().slice(0, 5).map((x) => itemId(x.u.item)).join(", ")}`);
      break;
    }
    try {
      for (const [id, v] of await jointWrite(db, xs, d, o)) out.set(id, v);
    } catch (e) {
      if (e instanceof NeedWriter) {
        queue.unshift(xs.filter((x) => !e.items.has(x)), [...e.items]);
        continue;
      }
      failures++;
      if (shared(e)) { fail([...xs, ...queue.flat()], e); break; }
      const by = e instanceof StepsFailed ? e.by : null;
      const cause = by ? [...by.values()].find(shared) : undefined;
      if (cause !== undefined) { fail([...xs, ...queue.flat()], cause); break; }
      if (by && ![...by.values()].some(fromServer)) {
        for (const [x, error] of by) { console.error(`core: the step of ${itemId(x.u.item)} failed: ${words(error)}`); fail([x], error); }
        const rest = xs.filter((x) => !by.has(x));
        if (rest.length) queue.unshift(rest);
      } else if (xs.length === 1) fail(xs, by ? [...by.values()][0] : e);
      else {
        console.error(`core: a joint write of ${xs.length} items failed; it goes again in halves: ${words(by ? [...by.values()][0] : e)}`);
        const half = Math.ceil(xs.length / 2);
        queue.unshift(xs.slice(0, half), xs.slice(half));
      }
    }
  }
  return out;
}

/** What the steps of the pull requests that merge or close read of them (loadEndedReads), read once for all. A step told of neither event makes its own reads. */
async function endedReads(db: Db, xs: readonly Own[], d: ReduceDeps): Promise<Map<string, EndedReads>> {
  const ending = xs.filter(({ u, load }) => load?.facts?.kind === "pr" && u.events.some((e) => e.kind === "merged" || e.kind === "closed"));
  if (!ending.length) return new Map();
  const calls = ending.flatMap(({ u, load }) => [load?.facts?.row.mergeStarted?.call, ...u.events.map((e) => (e.kind === "merge-event" && e.event.kind === "merge-started" ? e.event.call : null))]);
  return await d.loadEndedReads(db, ending.map((x) => x.u.item), [...new Set(calls.flatMap((c) => (c?.by === "batch" ? [c.batch] : [])))]);
}

/** `d` with the reads of a step's ended pull request taken from `given`. */
const withEnded = (d: ReduceDeps, given: EndedReads | undefined): ReduceDeps => (!given ? d : {
  ...d,
  resolutionBranches: (db, item) => d.resolutionBranches(db, item, given),
  carFixesOf: (db, item, car) => d.carFixesOf(db, item, car, given),
  followUpEffects: (db, item, at, lows, samePlaces, unfiled, held) => d.followUpEffects(db, item, at, lows, samePlaces, unfiled, { ...held, quiet: given.quiet, tasks: given.tasks }),
  postMergeReviewDue: (db, row, sha, o) => d.postMergeReviewDue(db, row, sha, o, given),
});

async function jointWrite(db: Db, xs: readonly Own[], d: ReduceDeps, o: JointOptions): Promise<Map<string, RoundOutcome>> {
  // What a step reads from git and GitHub before its transaction (src/item/reduce.ts stepNow), where its round did not.
  const kept = new Map<Own, Map<string, Set<string>>>();
  const readings: SensitiveRow[] = [];
  await mapLimit(xs, PRE_READS_AT_ONCE, async ({ u, load }) => {
    const g = load?.pre.g, ruleMayApprove = u.events.some((e) => e.kind === "auto-eligible");
    if (!g || ruleMayApprove) await d.prefetchSensitive(db, u.item, { now: u.at, ruleMayApprove, save: (row) => { readings.push(row); }, ...(g ? { pre: load!.pre } : {}) }).catch(() => undefined);
  });
  await keepSensitive(db, readings);
  const read = async (x: Own): Promise<void> => {
    const { u, load } = x, g = load?.pre.g;
    // A queued review counts too: it may start before the write has its lock.
    const reviews = !g || (g.live.get(itemId(u.item)) ?? []).some((t) => t.kind === "review");
    const pushed = new Set(u.events.flatMap((e) => (e.kind === "head-moved" && !e.own ? [e.head] : [])));
    kept.set(x, new Map(await Promise.all([...pushed].map(async (head) => [head, reviews ? await d.reviewStartsUnder(db, u.item, head).catch(() => new Set<string>()) : new Set<string>()] as const))));
  };
  await db.together(() => Promise.all(xs.map(read)));
  let tries = 0;
  const needWriter = new Set<Own>();
  return await db.write(async () => {
    if (needWriter.size && needWriter.size < xs.length) throw new NeedWriter(needWriter);
    if (tries++ > 0 && xs.length > 1 && db.dialect === "postgres" && !db.defers()) throw UNPIPED;
    const [locked, ended] = await Promise.all([
      d.lockItemRowsApplied(db, xs.map(({ u }) => ({ item: u.item, keys: u.events.flatMap((e) => eventKeyOf(e) ?? []) }))),
      endedReads(db, xs, d),
    ]);
    // What the steps send goes out as one emit, in the items' order.
    const sent = new Map<Own, Event[]>(xs.map((x) => [x, []]));
    const together = gathered(db, d);
    const run = async (x: Own): Promise<readonly [string, RoundOutcome]> => {
      const { u, load } = x, id = itemId(u.item);
      const none: LockedRow = { row: null, applied: new Set() };
      const deps = withEnded(together.depsOf(sent.get(x)!), ended.get(id));
      const reduced = await underEmitter(u.events.at(-1) ?? { kind: u.kind }, () => step(db, u.item, u.at, u.events, u.kind, deps, {
        ...(load ? { given: load.pre, page: { facts: load.facts, later: load.later, ...(o.made?.has(id) ? { made: true } : {}) } } : {}),
        ...(o.pins ? { pins: o.pins } : {}), joint: { locked: locked.get(id) ?? none, kept: kept.get(x)! }, late: (key, read) => o.late(u, key, read),
      })).catch((e: unknown) => { if (e instanceof RestartUnderWriter) needWriter.add(x); throw e; });
      return [id, { ok: true, reduced }];
    };
    const done: (readonly [string, RoundOutcome])[] = [];
    if (db.defers()) {
      const ran = await Promise.allSettled(xs.map(run));
      const failed = new Map(ran.flatMap((r, i) => (r.status === "rejected" ? [[xs[i]!, r.reason as unknown] as const] : [])));
      if (failed.size) throw new StepsFailed(failed);
      done.push(...ran.flatMap((r) => (r.status === "fulfilled" ? [r.value] : [])));
    } else for (const x of xs) done.push(await run(x).catch((e: unknown) => { throw new StepsFailed(new Map([[x, e]])); }));
    const freed = await together.finish();
    const events = [...xs.flatMap((x) => sent.get(x)!), ...freed];
    if (events.length) await d.emit(db, ...events);
    await removeInboxMany(db, xs.flatMap((x) => x.u.rows ?? []));
    return new Map(done);
  }, { locks: xs.map((x) => itemDomain(x.u.item)), pipeline: true, ...(xs.length > 1 ? { lockTimeoutMs: lockWaitForTests ?? SHARED_LOCK_WAIT_MS } : {}) });
}

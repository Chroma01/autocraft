// A wave of model calls: a step's batches that do not depend on each other are queued in one write, read together once they have
// ended, and stored in one write with the ends of their runs, their usage and the mark that their replies were read. Its cost in
// round trips does not grow with its calls. For the steps without tools or lint whose calls a job makes many of (classify, duplicates,
// priority); runModelStep (src/agents/step.ts) runs one call of any step.
import type { ItemRef } from "../../web/src/api/types.ts";
import { add, plainCall, readCall, type Usage } from "../classify/run.ts";
import { usageWrites, type RowWrites, type UsageRow } from "../data/inference/index.ts";
import { takeRepliesQuery } from "../data/runners/index.ts";
import { hasConnectionLost, isConflict, isConnectionLost, isLockTimeout, isStatementTimeout } from "../db/errors.ts";
import { isFenced } from "../db/fence.ts";
import type { Db } from "../db/index.ts";
import { CLAUDE_PROMPTS } from "../prompts/index.ts";
import { awaitCalls, type WaveEnd } from "../remote/await-calls.ts";
import { enqueueCalls, REFUSED_PREFIX } from "../remote/calls.ts";
import { JobEndedError } from "../runner/job-scope.ts";
import { NO_TAKER_SKIP, skipItem, unitRan } from "../runner/leases.ts";
import { itemRepos, namedBy, queueRoomPass, RepoDisabledError, stepOf, throwIfSwitchedOff } from "./call.ts";
import { finishRunsWith, type RunEnd } from "./runs.ts";
import type { ClaudeStep, UsageSave } from "./step.ts";

/** What one call of input `n` came to: the part of the input it was asked (`asked`), its answers (null: none valid), what is still unanswered, and whether that is asked again (not `final`). */
export type WaveAnswer<I, V> = { n: number; asked: I; value: V | null; rest: I | undefined; final: boolean };

/** One step's calls in a wave, one per input. The step has no lint and no fallback. */
export type WaveGroup<I, V, C = void> = {
  step: ClaudeStep<I, V, C>;
  inputs: readonly I[];
  ctx?: C;
  /** A model other than the prompt's first registered one. */
  model?: string;
  /** The items input `n` names: who may take its call. */
  refs: (n: number) => readonly ItemRef[];
  usage?: (n: number) => UsageSave;
  /** The rows that store `answers`; they go in one write with the calls' bookkeeping. Called again with one answer after that write failed for one of its rows. */
  store: (answers: readonly WaveAnswer<I, V>[]) => RowWrites | Promise<RowWrites>;
  /** Stores one answer after a write that failed for one of its rows, in place of `store`: for rows that can be told apart further. */
  storeAlone?: (answer: WaveAnswer<I, V>) => Promise<unknown>;
  /** Told the answers once they are stored. */
  stored?: (answers: readonly WaveAnswer<I, V>[]) => void;
  /** The call itself, in place of the model queue: its reply's text, null for none (tests). */
  ask?: (input: I) => Promise<string | null>;
};

/** What a group's inputs came to, by index: those asked, those left for want of a taker or because their item went, what no call answered of each (an input not asked: all of it), and those of `ran` whose rest is still to be asked: the wave stopped before its next round, or the rest's item went. */
export type WaveResult<I> = { ran: Set<number>; skipped: Set<number>; left: Map<number, I>; open: Set<number> };

type AnyGroup = WaveGroup<any, any, any>;
type Ask = { group: AnyGroup; result: WaveResult<any>; n: number; todo: unknown; usage: Usage; start: string; answered: boolean; usageKept: boolean };
type Ended = { ask: Ask; callId: number | null; end: WaveEnd };

/**
 * Whether a failed store failed for the whole write rather than for one of its rows: a lock, statement or answer that timed out,
 * a conflict, a lost connection, a fenced writer or a job that ended. Writing each entry again on its own would fail each the same
 * way, after the same wait.
 */
export const failsWhole = (e: unknown): boolean =>
  isLockTimeout(e) || isConflict(e) || hasConnectionLost(e) || isConnectionLost(e) || isStatementTimeout(e) || isFenced(e) || e instanceof JobEndedError;

const NO_USAGE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: null };

/**
 * Asks every input of `groups` in one round of calls, and what a round left unanswered in the next, up to the step's attempts; the
 * result of each group is in the order given. A call the model's safety filter declined is not asked again; an input no Task Runner
 * may take, or whose item went, is skipped as pool (src/classify/run.ts) skips a unit. `cancelled` is asked before each round: true
 * leaves the rest unasked.
 *
 * Each hand-over of awaitCalls is one write (WaveGroup.store); the replies stay unread in the database until it commits, so a job
 * stopped before it finds them again when it resumes. An answer whose rows cannot be stored costs only itself. The first such error,
 * then a halt (a cancel, a switch turned off), is thrown once the round's calls have ended and the others' answers are stored.
 */
export async function askWave(db: Db, groups: readonly AnyGroup[], o: { cancelled?: () => Promise<boolean>; log?: (line: string) => void } = {}): Promise<WaveResult<any>[]> {
  const log = o.log ?? console.log;
  const results = groups.map((): WaveResult<any> => ({ ran: new Set(), skipped: new Set(), left: new Map(), open: new Set() }));
  let failed: { e: unknown } | null = null, halt: { e: unknown } | null = null, off: RepoDisabledError | null = null;
  let asks: Ask[] = [];
  const pass = await queueRoomPass(db, groups[0]?.step.id);
  for (const [g, group] of groups.entries()) {
    for (const [n, input] of group.inputs.entries()) {
      const refs = group.refs(n), result = results[g]!;
      result.left.set(n, input);
      if (await pass.taker(itemRepos(refs), stepOf(group.step.id).step, refs)) {
        asks.push({ group, result, n, todo: input, usage: NO_USAGE, start: "", answered: false, usageKept: false });
        continue;
      }
      const what = namedBy(refs, []) || `call ${n + 1}`;
      skipItem(`${NO_TAKER_SKIP}${what}`, log, "no Task Runner takes it", what);
      result.skipped.add(n);
    }
  }

  for (let attempt = 0; asks.length && !failed && !halt && !await o.cancelled?.(); attempt++) {
    const again: Ask[] = [];
    /** Reads the ends of calls and stores what they say in one write; the asks to repeat go to `again`. */
    const settle = async (ends: readonly Ended[]): Promise<void> => {
      type Entry = { ask: Ask; callId: number | null; run: (RunEnd & { id: number }) | null; usage: UsageRow | null; answer: WaveAnswer<unknown, unknown> | null };
      const entries: Entry[] = [];
      for (const { ask, callId, end } of ends) {
        const { group, result, n, todo: asked } = ask;
        const last = attempt + 1 >= (group.step.attempts ?? CLAUDE_PROMPTS[group.step.id].limits.attempts);
        if (end.state === "no-taker" || end.state === "withdrawn") {
          const refs = group.refs(n);
          if (end.state === "no-taker") skipItem(`${NO_TAKER_SKIP}${itemRepos(refs).join(",")}`, log, end.error, namedBy(refs, []) || `call ${callId}`);
          else log(`  call ${callId} ${end.error}`);
          // Answers of an earlier round count: the rest is then unanswered, not skipped, and stays to be asked when its item went.
          if (ask.answered) {
            unitRan();
            if (end.state === "withdrawn") result.open.add(n);
          }
          else {
            result.ran.delete(n);
            result.skipped.add(n);
          }
          entries.push({ ask, callId, run: null, usage: null, answer: ask.answered && end.state === "no-taker" ? { n, asked, value: null, rest: asked, final: true } : null });
          continue;
        }
        // A wave's call goes on with no session, so it is never `unclaimed`.
        const model = group.model ?? group.step.model ?? CLAUDE_PROMPTS[group.step.id].models[0]!;
        const { reply, end: run } = end.state === "unclaimed" ? { reply: null, end: null } : readCall(group.step.id, model, group.refs(n).length, end);
        let value: unknown = null;
        if (reply) {
          ask.usage = add(ask.usage, reply.usage);
          const parsed = await group.step.parse(reply.text, asked, { attempt, last }, group.ctx);
          if (parsed) {
            value = parsed.value;
            ask.todo = parsed.rest;
            ask.answered = true;
          }
        }
        const final = ask.todo === undefined || last || (end.state === "failed" && end.error.startsWith(REFUSED_PREFIX));
        if (ask.todo === undefined) result.left.delete(n);
        else result.left.set(n, ask.todo);
        if (final) unitRan();
        else again.push(ask);
        const u = reply && group.usage?.(n);
        const size = (x: unknown): number => (x === undefined ? 0 : group.step.size ? group.step.size(x) : Array.isArray(x) ? x.length : 1);
        const endedAt = new Date(end.endedAt ?? Date.now()).toISOString();
        // A reply that a resumed job adopts can have come before this run asked.
        if (endedAt < ask.start) ask.start = endedAt;
        entries.push({
          ask, callId, run: run && "runId" in end && end.runId !== null ? { ...run, id: end.runId, endedAt } : null,
          usage: u ? { runId: u.run, agent: u.agent, stage: u.stage, model: u.model ?? model, items: size(group.inputs[n]) - size(ask.todo), u: ask.usage, start: ask.start, end: endedAt } : null,
          answer: { n, asked, value, rest: ask.todo, final },
        });
      }
      const answersOf = (group: AnyGroup, list: readonly Entry[]): WaveAnswer<unknown, unknown>[] => list.flatMap((e) => (e.ask.group === group && e.answer ? [e.answer] : []));
      /** One write: `rows`, the ends of the runs, their usage, and the replies marked read. */
      const write = async (list: readonly Entry[], rows: RowWrites): Promise<void> => {
        const first = list.filter((e) => e.usage && !e.ask.usageKept && e.ask.group.usage?.(e.ask.n).keepEarlier);
        const calls = list.flatMap((e) => (e.callId === null ? [] : [e.callId]));
        await finishRunsWith(db, list.flatMap((e) => (e.run ? [e.run] : [])), [
          ...rows, ...usageWrites(db, first.map((e) => e.usage!), { keepEarlier: true }), ...usageWrites(db, list.flatMap((e) => (e.usage && !first.includes(e) ? [e.usage] : []))),
          ...(calls.length ? [takeRepliesQuery(db, calls, Date.now())] : []),
        ]);
        for (const e of list) if (e.usage) e.ask.usageKept = true;
      };
      try {
        const rows: RowWrites[number][] = [];
        for (const group of groups) {
          const answers = answersOf(group, entries);
          if (answers.length) rows.push(...await group.store(answers));
        }
        await write(entries, rows);
      } catch (e) {
        if (failsWhole(e)) {
          failed ??= { e };
          return;
        }
        for (const x of entries) {
          const { group } = x.ask;
          try {
            if (x.answer && group.storeAlone) await group.storeAlone(x.answer);
            await write([x], x.answer && !group.storeAlone ? await group.store([x.answer]) : []);
            if (x.answer) group.stored?.([x.answer]);
          } catch (err) {
            failed ??= { e: err };
            // The call was paid for, whatever became of its answers.
            await write([x], []).catch((again: Error) => console.error(`the end of model call ${x.callId} is not stored: ${again.message}`));
          }
        }
        return;
      }
      for (const group of groups) {
        const answers = answersOf(group, entries);
        if (answers.length) group.stored?.(answers);
      }
    };

    const start = new Date().toISOString();
    for (const a of asks) a.start ||= start;
    const direct = asks.filter((a) => a.group.ask), queue = asks.filter((a) => !a.group.ask);
    for (const a of direct) a.result.ran.add(a.n);
    const said = await Promise.all(direct.map(async (ask): Promise<Ended> => {
      const text = await ask.group.ask!(ask.todo);
      return { ask, callId: null, end: text === null ? { state: "failed", error: "no answer", tokens: null, runId: null, endedAt: null } : { state: "done", text, usage: NO_USAGE, byModel: null, costUsd: null, turns: null, sessionId: null, runId: null, endedAt: null } };
    }));
    if (said.length) await settle(said);
    if (queue.length) {
      try { await throwIfSwitchedOff(); } catch (e) { halt = { e }; break; }
      const calls = await Promise.all(queue.map(async ({ group, todo }) => await plainCall(db, group.step.id, group.model ?? group.step.model ?? CLAUDE_PROMPTS[group.step.id].models[0]!, (group.step.toPrompt ? group.step.toPrompt(todo) : todo) as never)));
      const byId = new Map<number, Ask>();
      for (const [i, id] of (await enqueueCalls(db, calls)).entries()) {
        const ask = queue[i]!;
        if (id instanceof RepoDisabledError) {
          off ??= id;
          continue;
        }
        ask.result.ran.add(ask.n);
        byId.set(id, ask);
      }
      try {
        await awaitCalls(db, [...byId.keys()], async (ended) => await settle([...ended].map(([callId, end]) => ({ ask: byId.get(callId)!, callId, end }))), { log });
      } catch (e) { halt = { e }; }
    }
    asks = again;
  }
  for (const a of asks) if (a.result.ran.has(a.n)) a.result.open.add(a.n);
  const thrown = failed as { e: unknown } | null ?? halt as { e: unknown } | null;
  if (thrown) throw thrown.e;
  if (off) throw off;
  return results;
}

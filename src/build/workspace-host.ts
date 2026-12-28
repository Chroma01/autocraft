// The workspace tool host (setting workspace_tool_host `pool`): serves the tool calls of leased model calls' workspaces in a
// long-lived process, a worker of the runner's pool (src/runner/worker-main.ts; the runner keeps one running while the setting
// is `pool` and never serves them itself), so the job waiting for a model call need not run while the call does. Each workspace has one serve lease (workspaces.served_by, served_until), taken
// and renewed by compare-and-set; its holder claims and runs every tool call of the workspace whichever job made the model call,
// one WorkspaceSession per workspace as a job keeps one (src/build/workspace-relay.ts WorkspaceRows). A lease that ran out, or
// whose holder process on this machine has exited, is taken over: the new holder re-attaches the shells the old one started
// and fails its other running calls, as a job's restart does. A tool call's NOTIFY brings its workspace to a host; behind it one
// statement per host every HOST_POLL_MS (hostPass), however many workspaces it holds, renews the leases and finds what no
// NOTIFY tells: calls whose wake was lost, model calls that ended, leases that ran out. A lease is given up once no model
// call bound to the workspace is queued or leased and nothing runs for IDLE_RELEASE_MS. With the setting `job` no host takes a
// new lease; leases held go on until idle, and a job's own WorkspaceServer serves nothing of a workspace a host holds.
import { allocation } from "../agents/call.ts";
import { apart } from "../apart.ts";
import { freshConfig, SETTINGS } from "../data/control/index.ts";
import {
  claimHostedCalls, hostPass, loadHostedCalls, loadWorkspaces, loadRunningHosted, loadServeLease, releaseServeLeases, takeServeLease, type ServeLease, type WorkspaceCallRow,
} from "../data/build/index.ts";
import type { Db } from "../db/index.ts";
import { assertFence } from "../db/fence.ts";
import { metered, noteUnits } from "../db/path-meter.ts";
import { scaled } from "../remote/time-scale.ts";
import { outsideJob } from "../runner/job-scope.ts";
import { holderGone, holderId, mayTakeOver } from "./holder.ts";
import { guardedApi, inClusterApi } from "./kube-api.ts";
import { kubeletMarker } from "./lost-nodes.ts";
import { CALL_CHANNEL, WorkspaceRows, type ToolSession } from "./workspace-relay.ts";
import { WorkspaceSession, type WorkspaceToolResult } from "./workspace-tools.ts";

/** How long a serve lease lasts past its last renewal: a dead holder on another machine is taken over after this. */
export const SERVE_TTL_MS = scaled(30_000);
/** How often a host passes behind the wakes on Postgres, which renews its leases; while not listening it passes at the model queue's interval. */
const HOST_POLL_MS = Math.floor(SERVE_TTL_MS / 3);
/** The wait after a pass that failed: a lease outlasts several. */
const HOST_RETRY_MS = Math.floor(HOST_POLL_MS / 2);
/** Host to hosts: a workspace's serve lease was given up. Payload: the workspace id. */
export const FREE_CHANNEL = "workspace_free";
/** How long a workspace with no queued or leased model call and nothing running stays held, so a session's next turn finds it. */
export const IDLE_RELEASE_MS = scaled(60_000);
const MODE_TTL_MS = 2000;

const iso = (ms: number): string => new Date(ms).toISOString();
const refusal = (why: string): WorkspaceToolResult => ({ text: `refused: ${why}`, isError: true });

export { holderGone, holderId } from "./holder.ts";

const modes = new WeakMap<Db, { at: number; value: Promise<"job" | "pool"> }>();

/** The setting workspace_tool_host, read at most every 2 s per process (as no job's: every job of the process shares it). */
export function toolHostMode(db: Db): Promise<"job" | "pool"> {
  const hit = modes.get(db);
  if (hit && Date.now() - hit.at < MODE_TTL_MS) return hit.value;
  const key = SETTINGS.workspaceToolHost.name;
  const value = outsideJob(() => freshConfig(db, [key])).then((c) => c.workspaceToolHost);
  modes.set(db, { at: Date.now(), value });
  void value.catch(() => { if (modes.get(db)?.value === value) modes.delete(db); });
  return value;
}

/** `left`: rows running under a live process when the lease was taken (a job that served the workspace itself), by holder. */
type Hosted = { rows: WorkspaceRows; calls: Set<number>; idleSince: number | null; passing: Promise<void> | null; again: boolean; left: Map<number, string> };

export type HostOptions = {
  /** This process as a holder (default holderId()). */
  holder?: string;
  /** The session a held workspace's calls run on (default: a WorkspaceSession, or a refusal outside the cluster). */
  sessionOf?: (db: Db, workspaceId: number) => ToolSession;
  /** Whether the host takes new leases now; leases it holds go on either way. */
  accepting: () => boolean | Promise<boolean>;
  /** How long to wait before taking a free workspace (default 0): a host holding more waits, so one holding fewer takes it first. */
  yieldMs?: () => number;
  log?: (line: string) => void;
};

/** One process's host: the workspaces whose serve leases it holds, and the passes that serve them. */
export class WorkspaceHost {
  readonly db: Db;
  readonly holder: string;
  readonly #o: HostOptions;
  readonly #held = new Map<number, Hosted>();
  /** Workspaces another holder has, by whom and until when (ms), as last read; `woken`: it had work then, or a wake came since. */
  readonly #elsewhere = new Map<number, { by: string; until: number; woken: boolean }>();
  /** Leases being given up: a take waits, so the release cannot clear the lease it takes. */
  readonly #releasing = new Map<number, Promise<void>>();
  /** The lease reads under way, with the workspaces given up and woken since each began: what it returns of them is out of date. */
  readonly #reads = new Set<{ freed: Set<number>; woken: Set<number> }>();
  /** Takes in flight, so a wake and a pass never take one workspace twice. */
  readonly #taking = new Map<number, Promise<void>>();
  /** When another holder's lease over work runs out (ms), as the last pass read it; Infinity for none. */
  #expiryAt = Infinity;

  constructor(db: Db, o: HostOptions) {
    this.db = db;
    this.holder = o.holder ?? holderId();
    this.#o = o;
  }

  /** The workspaces held, in id order. */
  get held(): number[] {
    return [...this.#held.keys()].sort((a, b) => a - b);
  }

  /** How long after `nowMs` the next pass is due: when another holder's lease over work runs out, at most `ms`. */
  nextPassMs(ms: number, nowMs: number = Date.now()): number {
    return Math.min(ms, Math.max(0, this.#expiryAt - nowMs) + 1);
  }

  /**
   * One pass: renews the leases, serves the workspaces held that have a queued call or whose model call ended, gives idle ones
   * up, and takes the workspaces that need a host. The takes and the workspaces' passes run side by side, so one workspace whose
   * pass waits (a takeover, a slow database read) never holds the others' calls back; each one's failure is logged.
   */
  async tick(nowMs: number = Date.now()): Promise<void> {
    const sent = [...this.#held].map(([id, h]) => ({ id, h, calls: [...h.calls] }));
    const { r: p, since } = await this.#reading(() => hostPass(this.db, this.holder, sent.map((x) => x.id), sent.flatMap((x) => x.calls), iso(nowMs + SERVE_TTL_MS)));
    const idle: number[] = [];
    const work: Promise<void>[] = [];
    for (const { id, h, calls } of sent) {
      // Given up, or lost and taken again, while the statement ran.
      if (this.#held.get(id) !== h) continue;
      if (!p.kept.has(id)) {
        // Taken over (this process stalled past its lease) or the workspace ended: calls running here settle their rows; nothing new is claimed.
        this.#held.delete(id);
        this.#o.log?.(`workspace host: lost workspace ${id}'s serve lease`);
        continue;
      }
      const due = p.queued.has(id) || h.left.size > 0 || calls.some((c) => !p.knownOpen.has(c));
      for (const c of p.open.get(id) ?? []) h.calls.add(c);
      if (due) work.push(this.pass(id).then(() => { this.#idle(h, nowMs); }).catch((e: unknown) => this.#failed(`workspace ${id}`, e)));
      else if (this.#idle(h, nowMs)) idle.push(id);
    }
    this.#elsewhere.clear();
    this.#expiryAt = Infinity;
    const found: ServeLease[] = [];
    for (const o of p.others) {
      const work = o.work || since.woken.has(o.workspaceId);
      const free = o.servedBy === null || o.servedUntil === null || since.freed.has(o.workspaceId);
      if (free) {
        if (work) found.push({ workspaceId: o.workspaceId, servedBy: null, servedUntil: null });
        continue;
      }
      const until = Date.parse(o.servedUntil!);
      this.#elsewhere.set(o.workspaceId, { by: o.servedBy!, until, woken: work });
      if (o.work) found.push(o);
      if (o.work && until > nowMs) this.#expiryAt = Math.min(this.#expiryAt, until);
    }
    if (idle.length) work.push(this.#giveUp(idle).catch((e: unknown) => this.#failed("giving idle workspaces up", e)));
    if (found.length && await this.#o.accepting()) {
      const waited = await this.#yield();
      for (const w of found) work.push(this.#take(w, nowMs + waited).catch((e: unknown) => this.#failed(`workspace ${w.workspaceId}`, e)));
    }
    await Promise.allSettled(work);
  }

  /** Runs a read of leases; `since`: the workspaces given up and woken since it began. */
  async #reading<T>(read: () => Promise<T>): Promise<{ r: T; since: { freed: Set<number>; woken: Set<number> } }> {
    const since = { freed: new Set<number>(), woken: new Set<number>() };
    this.#reads.add(since);
    try {
      return { r: await read(), since };
    } finally {
      this.#reads.delete(since);
    }
  }

  /** Whether held workspace `h` has had no open model call and nothing running for IDLE_RELEASE_MS. */
  #idle(h: Hosted, nowMs: number): boolean {
    if (h.calls.size || h.rows.running || h.left.size || h.passing) {
      h.idleSince = null;
      return false;
    }
    h.idleSince ??= nowMs;
    return nowMs - h.idleSince >= IDLE_RELEASE_MS;
  }

  /** Gives up the leases of the idle workspaces `ids`. */
  async #giveUp(ids: number[]): Promise<void> {
    for (const id of ids) this.#held.delete(id);
    const done = releaseServeLeases(this.db, ids, this.holder, FREE_CHANNEL);
    const settled = done.catch(() => { /* it runs out */ });
    for (const id of ids) this.#releasing.set(id, settled);
    try {
      await done;
    } finally {
      for (const id of ids) if (this.#releasing.get(id) === settled) this.#releasing.delete(id);
    }
    for (const id of ids) this.#o.log?.(`workspace host: gave workspace ${id} up (idle)`);
  }

  #failed(what: string, e: unknown): void {
    (this.#o.log ?? ((l: string) => console.error(l)))(`workspace host: ${what}: ${(e as Error)?.stack ?? e}`);
  }

  /** A tool call was queued in workspace `id`: serves it when held, else tries to take it. */
  async wake(id: number): Promise<void> {
    if (this.#held.has(id)) return await this.pass(id);
    for (const r of this.#reads) r.woken.add(id);
    if (this.#isElsewhere(id) || !(await this.#o.accepting())) return;
    await this.#yield();
    if (this.#held.has(id)) return await this.pass(id);
    if (this.#isElsewhere(id)) return;
    await this.#take({ workspaceId: id, servedBy: null, servedUntil: null }, Date.now());
  }

  /** Another host gave workspace `id` up: takes it when a call's wake was left to that host, which may not have served it. */
  async freed(id: number): Promise<void> {
    const e = this.#elsewhere.get(id);
    for (const r of this.#reads) r.freed.add(id);
    this.#elsewhere.delete(id);
    if (e?.woken) await this.wake(id);
  }

  /** Whether another live holder has workspace `id`, which then serves its calls. Notes the wake that asks. */
  #isElsewhere(id: number): boolean {
    const e = this.#elsewhere.get(id);
    if (!e || e.until <= Date.now() || holderGone(e.by)) return false;
    e.woken = true;
    return true;
  }

  /** Serves held workspace `id`: passes never overlap; a pass asked for during one runs after it. */
  async pass(id: number): Promise<void> {
    const h = this.#held.get(id);
    if (!h) return;
    if (h.passing) {
      h.again = true;
      return await h.passing;
    }
    h.passing = (async () => {
      try {
        do {
          h.again = false;
          await this.#passOnce(id, h);
        } while (h.again && this.#held.get(id) === h);
      } finally {
        h.passing = null;
      }
    })();
    return await h.passing;
  }

  /**
   * Stops hosting (the process is ending) and gives up the leases of the workspaces where nothing runs. One with calls running
   * keeps its lease: a free lease draws a host only with a call queued, so the next holder takes it over (and re-attaches its
   * shell commands) once this process has exited, or its lease has run out.
   */
  async close(): Promise<void> {
    const idle = [...this.#held].filter(([, h]) => !h.rows.running && !h.left.size).map(([id]) => id);
    this.#held.clear();
    await releaseServeLeases(this.db, idle, this.holder, FREE_CHANNEL);
  }

  /** Waits the yieldMs option's time; returns the ms waited. */
  async #yield(): Promise<number> {
    const ms = this.#o.yieldMs?.() ?? 0;
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
    return ms;
  }

  async #take(w: ServeLease, nowMs: number): Promise<void> {
    const id = w.workspaceId;
    if (this.#held.has(id)) return;
    const inFlight = this.#taking.get(id);
    if (inFlight) return await inFlight;
    const p = this.#takeOnce(w, nowMs).finally(() => this.#taking.delete(id));
    this.#taking.set(id, p);
    await p;
  }

  async #takeOnce(w: ServeLease, nowMs: number): Promise<void> {
    const id = w.workspaceId;
    await this.#releasing.get(id);
    let from: string | undefined;
    if (w.servedBy !== null && w.servedBy !== this.holder && w.servedUntil !== null && w.servedUntil >= iso(nowMs)) {
      if (!holderGone(w.servedBy)) return;
      from = w.servedBy;
    }
    let taken = await takeServeLease(this.db, id, this.holder, iso(nowMs), iso(nowMs + SERVE_TTL_MS), from);
    if (!taken) {
      const { r: now, since } = await this.#reading(() => loadServeLease(this.db, id));
      if (since.freed.has(id)) return await this.#takeOnce({ workspaceId: id, servedBy: null, servedUntil: null }, Date.now());
      if (now?.servedBy && now.servedBy !== this.holder && holderGone(now.servedBy)) taken = await takeServeLease(this.db, id, this.holder, iso(nowMs), iso(nowMs + SERVE_TTL_MS), now.servedBy);
      else if (now?.servedBy && now.servedUntil) this.#elsewhere.set(id, { by: now.servedBy, until: Date.parse(now.servedUntil), woken: true });
      if (!taken) return;
    }
    this.#elsewhere.delete(id);
    const h: Hosted = { rows: new WorkspaceRows(this.db, id, this.#session(id), this.holder), calls: new Set(), idleSince: null, passing: null, again: false, left: new Map() };
    // The lease's earlier holder lost it (ran out, or its process exited): the rows it ran are taken over. Rows a live process
    // runs (a job serving the workspace when the setting moved to `pool`) settle there, and are taken over once it exits.
    const lost = taken.from !== null && taken.from !== this.holder ? taken.from : undefined;
    this.#o.log?.(`workspace host: serves workspace ${id}${lost ? ` (taken over from ${lost})` : ""}`);
    // Held only once the takeover has read the rows left running, so no pass claims a call the takeover would then fail.
    // A takeover that failed gives the lease up, so the next pass takes it over again.
    try {
      const running = await loadRunningHosted(this.db, id);
      for (const r of running) if (!mayTakeOver(r.held_by, { self: this.holder, gone: lost })) h.left.set(r.id, r.held_by!);
      await h.rows.takeOver(running.filter((r) => !h.left.has(r.id)));
    } catch (e) {
      await releaseServeLeases(this.db, [id], this.holder, FREE_CHANNEL).catch(() => { /* it runs out */ });
      throw e;
    }
    this.#held.set(id, h);
    await this.pass(id);
  }

  #session(id: number): ToolSession {
    return meteredSession(this.db, (this.#o.sessionOf ?? hostSessionOf)(this.db, id));
  }

  async #passOnce(id: number, h: Hosted): Promise<void> {
    // The model calls bound to the workspace now, and the end of each one served before: its queued calls are refused and a
    // failed one's shells killed, as a job does when its wait ends (WorkspaceRows.endCall).
    // With them, the workspace's own call (workspaces.remote_call_id): a call the workspace does not name as its own is a read-only
    // sibling's. Read before the claim, so a failed read fails the pass with nothing claimed and the next pass retries.
    const [calls, own] = await this.db.together(() => Promise.all([
      loadHostedCalls(this.db, id, [...h.calls]), loadWorkspaces(this.db, { ids: [id] }).then((w) => w.get(id)?.remote_call_id),
    ]));
    const open = (c: number): boolean => { const s = calls.get(c)?.state; return s === "queued" || s === "leased"; };
    // A call that is open, or ended since the last pass, starts the idle time over.
    if (h.calls.size || [...calls.keys()].some(open)) h.idleSince = null;
    for (const c of [...h.calls]) {
      if (open(c)) continue;
      h.calls.delete(c);
      // The kill of a failed call's shells execs in the pod: it runs in the background, and the calls served after it wait for it.
      await h.rows.endCall(c, { background: true });
    }
    for (const c of calls.keys()) if (open(c)) h.calls.add(c);
    await this.#adoptLeft(id, h);
    const callOfRun = new Map([...calls].flatMap(([c, v]) => (v.runId === null ? [] : [[v.runId, c] as const])));
    await h.rows.serve(async (deadlineAt) => await claimHostedCalls(this.db, id, this.holder, deadlineAt), (run) => callOfRun.get(run),
      (call) => own === null || own === undefined || Number(own) !== call);
  }

  /** Takes over the rows left to a live process (Hosted.left) once that process has exited; rows that settled meanwhile are dropped. */
  async #adoptLeft(id: number, h: Hosted): Promise<void> {
    // Read on each pass while any are left: only after a switch to `pool`, until the jobs that served the workspace end.
    if (!h.left.size) return;
    const running = new Map((await loadRunningHosted(this.db, id)).map((r) => [r.id, r]));
    const take: WorkspaceCallRow[] = [];
    for (const [rowId, holder] of [...h.left]) {
      const r = running.get(rowId);
      if (!r || r.held_by !== holder) h.left.delete(rowId);
      else if (holderGone(holder)) {
        h.left.delete(rowId);
        take.push(r);
      }
    }
    if (take.length) await h.rows.takeOver(take);
  }
}

/** One round and unit of a host's database use (the `tool-host` path, src/db/path-meter.ts): a pass, a wake or a tool call run. */
const hostRound = <T>(db: Db, fn: () => Promise<T>): Promise<T> => metered(db, "tool-host", () => { noteUnits(1); return fn(); });

/** `s` with each call, and each kill of shells, a round of its own, apart from the pass that starts it: it may outlive that pass. */
function meteredSession(db: Db, s: ToolSession): ToolSession {
  return {
    ...(s.settlesRows !== undefined && { settlesRows: s.settlesRows }),
    ...(s.stopShells && { stopShells: (rows) => apart(() => hostRound(db, () => s.stopShells!(rows))) }),
    ...(s.adoptSeedFetch && { adoptSeedFetch: () => s.adoptSeedFetch!() }),
    call: (...a) => apart(() => hostRound(db, () => s.call(...a))),
  };
}

/** The session a host runs a workspace's calls on: one per held workspace, through the cluster API behind the fence. */
function hostSessionOf(db: Db, id: number): ToolSession {
  const api = inClusterApi({ onKubeletUnreachable: kubeletMarker(db) });
  return api ? new WorkspaceSession(db, guardedApi(api, () => assertFence(db)), id) : { call: async () => refusal("this runner is not in the cluster, so it cannot reach the workspace") };
}

/**
 * Runs a host in this process until `signal` aborts: a pass on each tool call's wake (CALL_CHANNEL) and every HOST_POLL_MS
 * behind it (the model queue's interval while not listening). It runs as no job's (src/runner/job-scope.ts), so no job's end
 * stops it. Gives its leases up when stopped.
 */
export function startWorkspaceHost(db: Db, signal: AbortSignal, o: HostOptions): WorkspaceHost {
  const host = new WorkspaceHost(db, o);
  const log = o.log ?? ((l: string) => console.error(l));
  outsideJob(() => {
    let wake: (() => void) | null = null;
    // The listening changed: wakes may have been lost, so another pass is due, also after the one under way.
    let again = false;
    const sub = db.listen(CALL_CHANNEL, (p) => {
      if (p === null) {
        again = true;
        wake?.();
      }
      else void hostRound(db, () => host.wake(Number(p))).catch((e: unknown) => log(`workspace host: workspace ${p}: ${(e as Error).message}`));
    });
    const free = db.listen(FREE_CHANNEL, (p) => {
      if (p !== null) void hostRound(db, () => host.freed(Number(p))).catch((e: unknown) => log(`workspace host: workspace ${p}: ${(e as Error).message}`));
    });
    signal.addEventListener("abort", () => wake?.(), { once: true });
    void (async () => {
      while (!signal.aborted) {
        again = false;
        let ms = HOST_POLL_MS;
        try {
          await hostRound(db, () => host.tick());
          ms = host.nextPassMs(HOST_POLL_MS);
        } catch (e) {
          log(`workspace host: ${(e as Error).stack ?? e}`);
          ms = HOST_RETRY_MS;
        }
        if (!sub?.listening()) ms = Math.min(ms, allocation.pollMs);
        // An abort during the pass fired its event while no wait was set: stop now, not after the wait.
        if (again && !signal.aborted) continue;
        if (signal.aborted) break;
        await new Promise<void>((resolve) => {
          const t = setTimeout(done, ms);
          function done(): void { clearTimeout(t); wake = null; resolve(); }
          wake = done;
        });
      }
      sub?.off();
      free?.off();
      await host.close().catch(() => { /* the database is closing: the leases run out */ });
    })();
  });
  return host;
}

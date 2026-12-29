// The round trips of an MCP Connector's wait for a workspace tool call (src/build/agent-workspaces.ts): the call's queueing with its
// wake, a wait of 120 s for a result that comes at its end, and the credential read that every request starts with.
import assert from "node:assert/strict";
import { join } from "node:path";
import { mock, test } from "node:test";
import { addLogin } from "../../src/access.ts";
import { awaitCall, queueCall } from "../../src/build/agent-workspaces.ts";
import { REPLY_CHANNEL } from "../../src/build/workspace-relay.ts";
import { createToken, loadToken } from "../../src/dash/mcp/tokens.ts";
import { withLocalNotify, withoutListen } from "../helpers/local-notify.ts";
import { measure, type Measured } from "../helpers/query-count.ts";
import { connectDb } from "../helpers/raw-db.ts";
import { grantWrite } from "../helpers/writers.ts";
import { tmpdir } from "../world-db.ts";

/**
 * The most a 120 s wait costs: the queueing, a read at its start, one when the listening starts, one each 10 s behind the wake and
 * the result's. Each further wake-up from the listener (the listening stopping or starting again, a reconnect) adds one read: a
 * loaded machine may lose and open the listening connection again during the wait.
 */
const WAIT_TRIPS = 16;

type Handle = Awaited<ReturnType<typeof connectDb>>;

const trips = (m: Measured): number => m.roundTrips || m.statements;
const realTimeout = setTimeout;
const pause = (ms: number): Promise<void> => new Promise((r) => realTimeout(r, ms));

async function workspace(db: Handle): Promise<number> {
  const at = new Date().toISOString();
  return Number((await db.get(db.k.insertInto("workspaces").values({ repo: "app", base_sha: "a".repeat(40), env_id: "k", state: "ready", state_at: at, created_at: at, updated_at: at, owner: "agent:bob" }).returning("id")))!.id);
}

/**
 * `db` for a wait under a clock moved by hand, and `tick`, which moves it and returns once the reads that starts are over: the driver's
 * time limits and its pause before a new connection run on that clock too, so a slow answer would count as minutes and end the
 * connection. `wakes` lists the wake-ups the wait's subscriptions got from the listener: each change of their listening, and each
 * null payload (a reconnect, after which notices may have been missed).
 */
function clocked(db: Handle): { db: Handle; tick: (ms: number) => Promise<void>; wakes: string[] } {
  let reads = 0;
  const wakes: string[] = [];
  const fresh = async (fn: () => Promise<unknown>): Promise<unknown> => {
    reads++;
    try { return await db.fresh(fn); } finally { reads--; }
  };
  const listen: Handle["listen"] = (channel, fn, o) => db.listen(channel, (p) => {
    if (p === null) wakes.push("reconnected");
    fn(p);
  }, { ...o, onListening: (on) => {
    wakes.push(on ? "listening started" : "listening stopped");
    o?.onListening?.(on);
  } });
  return {
    wakes,
    db: new Proxy(db, { get: (t, k) => {
      if (k === "fresh") return fresh;
      if (k === "listen") return listen;
      const v = Reflect.get(t, k) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    } }),
    tick: async (ms) => {
      mock.timers.tick(ms);
      do await pause(5); while (reads);
    },
  };
}

/**
 * Queues a call and waits for it with the clock moved by hand; its result is stored after `seconds`. The reply's notice has `noticeMs`
 * of real time to end the wait before the clock moves on to the next read.
 */
async function waited(db: Handle, ws: number, seconds: number, noticeMs = 10_000): Promise<{ m: Measured; ticks: number; lateMs: number; wakes: string[] }> {
  let ticks = 0, settledAt = 0, endedAt = 0;
  const clock = clocked(db);
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  try {
    let id = 0, queued!: () => void;
    const isQueued = new Promise<void>((r) => { queued = r; });
    const m = measure(db, async () => {
      id = await queueCall(db, ws, "read", {}, "bob");
      queued();
      const out = await awaitCall(clock.db, ws, id, { waitMs: 600_000, tick: () => { ticks++; } });
      endedAt = Date.now();
      assert.equal(out?.text, "done");
    });
    await isQueued;
    await clock.tick(0);
    for (let s = 0; s < seconds; s++) await clock.tick(1000);
    await db.run(db.k.updateTable("workspace_calls").set({ state: "done", result: JSON.stringify({ text: "done" }) }).where("id", "=", id));
    settledAt = Date.now();
    await db.notify(REPLY_CHANNEL, String(id));
    for (let ms = 0; ms < noticeMs + 10_000 && !endedAt; ms += 25) {
      await pause(25);
      if (ms >= noticeMs) await clock.tick(1000);
    }
    return { m: await m, ticks, lateMs: endedAt - settledAt, wakes: clock.wakes };
  } finally {
    mock.timers.reset();
  }
}

test("a 120 s Connector wait is woken by the reply and reads the call a few times, not every second", { timeout: 60_000 }, async () => {
  // On Postgres no pool connection closes for being unused: pg-pool's timer for that is set when a connection goes back to the
  // pool, and one set before the clock is mocked is a real timer that the mocked clearTimeout does not clear when the wait takes
  // the connection again. 10 s of real time later, as a wait on a loaded machine takes, it would end the connection in use.
  const raw = await connectDb(join(tmpdir("budget-connector-wait"), "t.db"), { idleConnectionMs: 0 });
  try {
    const db = withLocalNotify(raw);
    const ws = await workspace(db);
    // Listening before the wait starts: a wait that starts without it reads every second until the listening starts.
    const sub = db.listen(REPLY_CHANNEL, () => {});
    for (const end = Date.now() + 30_000; !sub!.listening(); await pause(10)) assert.ok(Date.now() < end, "the reply channel is listened to within 30 s");
    const { m, ticks, lateMs, wakes } = await waited(db, ws, 120);
    console.log(`budget connector wait: 120 s ${m.statements} statements, ${m.roundTrips} round trips, ${wakes.length} wake-ups from the listener`);
    // The first listening wake-up is in WAIT_TRIPS.
    const most = WAIT_TRIPS + Math.max(0, wakes.length - 1);
    assert.ok(trips(m) <= most, `${trips(m)} round trips, at most ${most} (${WAIT_TRIPS} and ${most - WAIT_TRIPS} for further wake-ups from the listener: ${wakes.join(", ") || "none"}):\n${[...m.texts].map(([t, n]) => `  ${n} ${t}`).join("\n")}`);
    assert.equal(lateMs, 0, "the reply's notice ended the wait");
    assert.ok(ticks >= 7, `the reply was kept open (${ticks} ticks)`);
    sub!.off();
    // Without notices the row is read every second.
    const down = await waited(withoutListen(db), ws, 5, 0);
    assert.ok(down.lateMs <= 1000 && trips(down.m) >= 5, `${trips(down.m)} reads, ${down.lateMs} ms late`);
  } finally {
    await raw.close();
  }
});

test("a request's credential is read in one statement", async () => {
  const db = await connectDb(join(tmpdir("budget-connector-credential"), "t.db"));
  try {
    await addLogin(db, "cli", "bob", "maintainer", null);
    await grantWrite(db, "bob");
    const { token } = await createToken(db, "bob", "cli", { kind: "runner", canAgent: true });
    // The first use also moves its last use.
    assert.ok(await loadToken(db, token));
    const m = await measure(db, async () => assert.ok(await loadToken(db, token)));
    assert.equal(m.statements, 1);
  } finally {
    await db.close();
  }
});

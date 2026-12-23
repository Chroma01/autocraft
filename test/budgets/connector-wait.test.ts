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

/** The most a 120 s wait costs: the queueing, a read at its start, one when the listening starts, one each 10 s behind the wake and the result's. */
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
 * connection.
 */
function clocked(db: Handle): { db: Handle; tick: (ms: number) => Promise<void> } {
  let reads = 0;
  const fresh = async (fn: () => Promise<unknown>): Promise<unknown> => {
    reads++;
    try { return await db.fresh(fn); } finally { reads--; }
  };
  return {
    db: new Proxy(db, { get: (t, k) => {
      if (k === "fresh") return fresh;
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
async function waited(db: Handle, ws: number, seconds: number, noticeMs = 10_000): Promise<{ m: Measured; ticks: number; lateMs: number }> {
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
    for (let s = 0; s < seconds; s++) {
      // The dashboard's other queries keep the pool's connection open: idle for 10 s, it would be closed and opened again for the next read.
      await db.prepare("SELECT 1 AS one").get();
      await clock.tick(1000);
    }
    await db.run(db.k.updateTable("workspace_calls").set({ state: "done", result: JSON.stringify({ text: "done" }) }).where("id", "=", id));
    settledAt = Date.now();
    await db.notify(REPLY_CHANNEL, String(id));
    for (let ms = 0; ms < noticeMs + 10_000 && !endedAt; ms += 25) {
      await pause(25);
      if (ms >= noticeMs) await clock.tick(1000);
    }
    return { m: await m, ticks, lateMs: endedAt - settledAt };
  } finally {
    mock.timers.reset();
  }
}

test("a 120 s Connector wait is woken by the reply and reads the call a few times, not every second", { timeout: 60_000 }, async () => {
  const raw = await connectDb(join(tmpdir("budget-connector-wait"), "t.db"));
  try {
    const db = withLocalNotify(raw);
    const ws = await workspace(db);
    const sub = db.listen(REPLY_CHANNEL, () => {});
    for (let i = 0; i < 500 && !sub!.listening(); i++) await pause(10);
    const { m, ticks, lateMs } = await waited(db, ws, 120);
    console.log(`budget connector wait: 120 s ${m.statements} statements, ${m.roundTrips} round trips`);
    assert.ok(trips(m) <= WAIT_TRIPS, `${trips(m)} round trips, at most ${WAIT_TRIPS}:\n${[...m.texts].map(([t, n]) => `  ${n} ${t}`).join("\n")}`);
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

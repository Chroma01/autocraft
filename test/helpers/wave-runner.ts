// A stand-in Task Runner for the steps that ask their calls as one wave (src/agents/wave.ts). It works on a handle of its own on the
// step's database, so a meter on the step's handle counts the step alone, and it answers every item or pair of a call.
import type { Db } from "../../src/db/index.ts";
import { fakeTaskRunner, type FakeCall } from "../fake-runner.ts";
import { withLocalNotify, type LocalBus } from "./local-notify.ts";
import { connectDb } from "./raw-db.ts";

/** How long the open calls stay fewer than expected before the runner takes them anyway: a step that queues them one after another then ends, over its budget. */
const SETTLED_MS = 500;

/** The reply to a call of classify.haiku, priority.haiku or dupes.haiku: an answer for each of its items or pairs. */
function reply(promptId: string, items: readonly { repo: string; number: number }[]): string {
  const refs = items.map((i) => `${i.repo}#${i.number}`);
  if (promptId === "classify.haiku") return JSON.stringify(refs.map((ref) => ({ ref, type_label: "bugfix", security: false, needs_decision: false, reason: "r" })));
  if (promptId === "priority.haiku") return JSON.stringify(refs.map((ref) => ({ ref, impact: "P3", reason: "r" })));
  // A pair's two items follow each other.
  return JSON.stringify(refs.flatMap((ref, i) => (i % 2 ? [] : [{ ref: `${ref}~${items[i + 1]!.number}`, verdict: "distinct", reason: "" }])));
}

export type WaveRunner = { calls: FakeCall[]; stop(): Promise<void> };

/** Starts the runner on `file`'s database; it takes calls once `expected` of them are open together, and from then on every call. `bus`: the wakes of the step's handle on SQLite. */
export async function waveRunner(file: string, expected: number, bus?: LocalBus): Promise<WaveRunner> {
  const raw = await connectDb(file), db = withLocalNotify(raw, bus);
  let taking = false, open = 0, since = performance.now();
  const claimWhen = async (): Promise<boolean> => {
    if (taking) return true;
    const n = Number((await db.get(db.k.selectFrom("remote_calls").select((eb) => eb.fn.countAll().as("n")).where("state", "=", "queued")))!.n);
    if (n !== open) { open = n; since = performance.now(); }
    taking = n >= expected || (n > 0 && performance.now() - since > SETTLED_MS);
    return taking;
  };
  const r = await fakeTaskRunner(db, async (call) => {
    const row = await db.get(db.k.selectFrom("remote_calls").select("items").where("id", "=", call.callId));
    return reply(call.promptId, JSON.parse(String(row!.items)) as { repo: string; number: number }[]);
  }, "wave-runner", "operator", { claimWhen });
  return { calls: r.calls, stop: async () => { await r.stop(); await raw.close(); } };
}

/** The model calls of the database, in the order queued. */
export const queuedCalls = async (db: Db & Awaited<ReturnType<typeof connectDb>>): Promise<{ id: number; prompt_id: string; state: string; consumed_at: number | null }[]> =>
  (await db.all(db.k.selectFrom("remote_calls").select(["id", "prompt_id", "state", "consumed_at"]).orderBy("id"))).map((r) => ({ ...r, id: Number(r.id) }));

// The rows for a look at the whole merge line (src/train/line-look.ts): what tells a step that one is due, what the train says of its last day,
// and the looks themselves. Those have keys that begin with their kind, so they are found without the other jobs.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import type { Answer, Car, CarRead, Check, Entry, ExitReason, LineEvent, LineFacts, LineLook, LineLookCall, RetireCause } from "../../train/types.ts";
import { approvedUnqueued } from "../item/index.ts";

const DAY_MS = 24 * 60 * 60_000;
/** Events are asked about once in so long: the same test may fail again another month. */
const ASKED_MS = 7 * DAY_MS;
/** A read of a car that was asked for longer ago has ended before. */
const READ_MS = 4 * 60 * 60_000;
/** Cars that landed, of which the usual time between landings is taken. */
const LANDED = 60;

type R = Record<string, any>;
const json = <T>(text: unknown): T => JSON.parse(String(text)) as T;

/** Statements over the rows of one repo. */
function of(db: Db, repo: string) {
  const q = queryDb(db), k = q.k as any;
  return {
    all: (query: any, label: string): Promise<R[]> => q.all(query, { label: `train.${label}` }),
    from: (table: string) => k.selectFrom(table).where(`${table}.repo`, "=", repo),
    /** The jobs of a kind, by the start of their keys (view.ts jobKey). */
    jobs: (kind: "car read" | "line look") => k.selectFrom("train_jobs").where("repo", "=", repo).where("key", ">=", `${kind}:`).where("key", "<", `${kind};`),
  };
}

/** When cars landed, newest first. */
const landedOf = ({ all, from }: ReturnType<typeof of>): Promise<number[]> =>
  all(from("train_cars").select("ended_at").where("state", "=", "landed").where("kind", "=", "train").where("ended_at", "is not", null).orderBy("ended_at", "desc").limit(LANDED), "landed").then((rows) => rows.map((r) => Number(r.ended_at)));

/** What the rule for a look needs beside the rows of a step. 1 round trip. */
export async function loadLineFacts(db: Db, repo: string, now: number): Promise<LineFacts> {
  const rows = of(db, repo), { all, jobs } = rows;
  const [asked, read, landed, aside] = await db.together(() => Promise.all([
    all(jobs("line look").select(kx.jsonText(db, "input", "$.events").as("events")).where("requested_at", ">=", now - ASKED_MS), "looksAsked"),
    all(jobs("car read").select(kx.jsonText(db, "input", "$.sha").as("sha")).where("result", "is not", null).where("requested_at", ">=", now - READ_MS), "readsEnded"),
    landedOf(rows), approvedUnqueued(db, repo),
  ]));
  return { asked: asked.flatMap(({ events }) => json<LineEvent[]>(events).map(({ key }) => key)), read: read.map(({ sha }) => String(sha)), landed, aside: aside.filter(({ state }) => state === "parked" || state === "asking").length };
}

/** A car as the last day has it, whatever became of it. */
export type DayCar = Pick<Car, "id" | "members" | "parent" | "createdAt" | "replaces" | "state"> & { sha: string; endCause: RetireCause | "switched off" | null; endedAt: number | null };
export type DayExit = Pick<Entry, "id" | "pr" | "sha"> & { reason: ExitReason; evidence: string; at: number; lastCar: string | null };
/** A look that has ended, with an answer or without. */
export type StoredLook = { key: string; requestedAt: number; events: LineEvent[]; asked: LineLookCall | null; result: LineLook };
export type LineRows = {
  /** Newest first: the live cars and those that ended since `day`, one more than asked for when there are others. */
  cars: DayCar[];
  /** Entries that went out since `exits`, oldest first. */
  exits: DayExit[];
  landed: number[]; /** PRs that landed since `day`. */ landedPrs: number;
  /** By the car's tip. */
  reads: Map<string, CarRead>;
  looks: StoredLook[];
};

/** The looks that were asked, newest first. Those whose events went into another one are left out. 1 statement. */
export async function lastLooks(db: Db, repo: string, n: number): Promise<StoredLook[]> {
  const { all, jobs } = of(db, repo);
  const rows = await all(jobs("line look").select(["key", "requested_at", "input", "result"]).where("result", "is not", null).where(kx.jsonText(db, "result", "$.with"), "is", null).orderBy("requested_at", "desc").limit(n), "looks");
  return rows.map((r) => { const { events, asked } = json<{ events: LineEvent[]; asked?: LineLookCall }>(r.input); return { key: r.key, requestedAt: Number(r.requested_at), events, asked: asked ?? null, result: json<LineLook>(r.result) }; });
}

/** What the train's own rows say of the time since `since`. 6 statements, in the caller's wave. */
export async function lineRows(db: Db, repo: string, since: { day: number; exits: number }, most: { cars: number; looks: number }): Promise<LineRows> {
  const rows = of(db, repo), { all, from, jobs } = rows;
  const [cars, exits, landed, landedPrs, reads, looks] = await Promise.all([
    all(from("train_cars").select(["id", "kind", "parent", "members", "tip_sha", "created_at", "replaces", "state", "end_cause", "ended_at"]).where("kind", "=", "train")
      .where((eb: any) => eb.or([eb("state", "in", ["testing", "landing"]), eb("ended_at", ">=", since.day)])).orderBy("created_at", "desc").orderBy("id", "desc").limit(most.cars + 1), "dayCars"),
    all(from("train_entries").select(["id", "pr", "sha", "out_reason", "out_evidence", "ended_at", "last_car"]).where("state", "=", "out").where("ended_at", ">=", since.exits).orderBy("ended_at"), "dayExits"),
    landedOf(rows),
    all(from("train_entries").select((eb: any) => eb.fn.count("pr").distinct().as("n")).where("state", "=", "landed").where("ended_at", ">=", since.day), "dayLanded"),
    all(jobs("car read").select([kx.jsonText(db, "input", "$.sha").as("sha"), "result"]).where("result", "is not", null).where("requested_at", ">=", since.exits), "dayReads"),
    lastLooks(db, repo, most.looks),
  ]);
  return {
    cars: cars.map((r) => ({ id: r.id, sha: r.tip_sha, members: json(r.members), parent: r.parent || null, createdAt: Number(r.created_at), replaces: r.replaces, state: r.state, endCause: r.end_cause, endedAt: r.ended_at === null ? null : Number(r.ended_at) })),
    exits: exits.map((r) => ({ id: Number(r.id), pr: Number(r.pr), sha: r.sha, reason: r.out_reason, evidence: r.out_evidence ?? "", at: Number(r.ended_at), lastCar: r.last_car })),
    landed, landedPrs: Number(landedPrs[0]?.n ?? 0), reads: new Map(reads.map((r) => [String(r.sha), json<CarRead>(r.result)])), looks,
  };
}

/** The PRs of these entries, by entry id, the checks as last stored of these commits, and the numbers people know these cars by. 3 statements, in the caller's wave. */
export async function carDetails(db: Db, repo: string, entries: readonly number[], shas: readonly string[], cars: readonly string[]): Promise<{ prs: Map<number, number>; checks: Map<string, Check[]>; numbers: Map<string, number> }> {
  const { all, from } = of(db, repo);
  const [members, tips, batches] = await Promise.all([
    entries.length ? all(from("train_entries").select(["id", "pr"]).where(kx.inList(db, "id", entries, "bigint")), "dayMembers") : [],
    shas.length ? all(from("train_tips").select(["sha", "answers"]).where(kx.inList(db, "sha", shas)), "dayTips") : [],
    cars.length ? all(from("merge_batches").select(["id", "train_car"]).where(kx.inList(db, "train_car", cars)), "dayNumbers") : [],
  ]);
  return {
    prs: new Map(members.map((r) => [Number(r.id), Number(r.pr)])),
    checks: new Map(tips.flatMap((r) => { const { checks } = json<{ checks: Answer<Check[]> }>(r.answers); return checks.is === "known" ? [[r.sha as string, checks.value] as const] : []; })),
    numbers: new Map(batches.map((r) => [String(r.train_car), Number(r.id)])),
  };
}

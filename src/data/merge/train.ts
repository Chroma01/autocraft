// The bounded merge train's rows (src/merge/train): cars (`merge_batches`, `merge_batch_prs`), their runs (`merge_car_runs`), the
// PRs ejected from them (`merge_ejections`) and the default branch head the train last accepted (`merge_repo_state.main_sha`).
// The batch columns the train does not write (side, topped_up, opened_at, merge_repo_state.batch_size, train_depth, train_note) are
// left alone, apart from batch_size on a new state row, which the table requires.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { itemDomain, mergeDomain } from "../../db/domains.ts";
import { AUTO_RULE } from "../../item/contract.ts";
import { queryDb } from "../../db/query-db.ts";
import type { Car, CarCheck, CarMember, CarRun, Ejection, EjectSource, MainMark, NewCar, Train } from "../../merge/train/types.ts";
import { addAudit, type AlongWrite } from "../control/index.ts";
import { landedItems } from "../mirror/index.ts";
import { goneItemCalls, withdrawGoneItemCalls } from "../runners/index.ts";
import { mergeCheckIntent, type MergeCheckRow } from "./checks.ts";
import { keepLaneRow, type LaneHolder } from "./lanes.ts";
import { refOf, short } from "./read.ts";
import { ACTIVE_BATCH, type BatchState, type CloseReason, type RebuildReason } from "./types.ts";

const CAR_COLUMNS = [
  "b.id", "b.repo", "b.branch", "b.state", "b.base_sha", "b.commit_sha", "b.below_id", "b.root_sha", "b.burst_id", "b.split_of", "b.parent_id",
  "b.pr_number", "b.pr_url", "b.fork", "b.pr_at", "b.run_ids", "b.first_failed_at", "b.failed_job", "b.ci_reruns", "b.ci_rerun_at", "b.rerun_refused_at", "b.culprit_call",
  "b.silent_rebuilt", "b.branch_gone", "b.task_id", "b.build_state", "b.merge_sha", "b.fix_at", "b.fix_task", "b.car_fixes", "b.moved", "b.summary", "b.alone", "b.created_at", "b.updated_at",
] as const;

function carViews(db: Db) {
  return queryDb(db).k.selectFrom("merge_batches as b").select((eb) => [
    ...CAR_COLUMNS,
    kx.jsonRows(db, eb.selectFrom("merge_batch_prs as bp").select(["bp.number", "bp.head_oid", "bp.resolved"]).whereRef("bp.batch_id", "=", "b.id").orderBy("bp.position")).as("members"),
  ]);
}

type CarRaw = {
  id: number; repo: string; branch: string; state: string; base_sha: string; commit_sha: string; below_id: number | null; root_sha: string | null;
  burst_id: number | null; split_of: number | null; parent_id: number | null; pr_number: number | null; pr_url: string | null; fork: string | null;
  pr_at: string | null; run_ids: string | null; first_failed_at: string | null; failed_job: string | null; ci_reruns: number; ci_rerun_at: string | null;
  rerun_refused_at: string | null; culprit_call: number | null; silent_rebuilt: number; branch_gone: number; task_id: number | null; build_state: string | null; merge_sha: string | null;
  fix_at: string | null; fix_task: number | null; car_fixes: string | null; moved: number; summary: string | null; alone: string | null; created_at: string; updated_at: string; members: string | null;
};

const numOrNull = (v: number | null): number | null => (v === null ? null : Number(v));

function runIdsOf(text: string | null): number[] {
  try {
    const v = text ? (JSON.parse(text) as unknown) : [];
    return Array.isArray(v) ? v.filter((n): n is number => Number.isInteger(n)) : [];
  } catch {
    return [];
  }
}

function toCar(raw: unknown): Car {
  const r = raw as CarRaw;
  const members = kx.parseJsonRows<{ number: number; head_oid: string; resolved: number }>(r.members)
    .map((m): CarMember => ({ number: Number(m.number), head: m.head_oid, resolved: !!Number(m.resolved) }));
  return {
    id: Number(r.id), repo: r.repo, branch: r.branch, state: r.state as BatchState, base: r.base_sha, tip: r.commit_sha, below: numOrNull(r.below_id),
    root: r.root_sha ?? r.base_sha, members, burstId: numOrNull(r.burst_id), splitOf: numOrNull(r.split_of), parentId: numOrNull(r.parent_id),
    pr: r.pr_number !== null && r.pr_url !== null ? { number: Number(r.pr_number), url: r.pr_url } : null, fork: r.fork, prAt: r.pr_at,
    runIds: runIdsOf(r.run_ids), firstFailedAt: r.first_failed_at, failedJob: r.failed_job, ciReruns: Number(r.ci_reruns), ciRerunAt: r.ci_rerun_at,
    rerunRefusedAt: r.rerun_refused_at, culpritCall: numOrNull(r.culprit_call), silentRebuilt: !!Number(r.silent_rebuilt), branchGone: !!Number(r.branch_gone), taskId: numOrNull(r.task_id),
    buildState: r.build_state as Car["buildState"], mergeSha: r.merge_sha, fixAt: r.fix_at, fixTask: numOrNull(r.fix_task), carFixes: r.car_fixes ? (JSON.parse(r.car_fixes) as number[]) : [], moved: !!Number(r.moved), summary: r.summary, alone: r.alone ?? null, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

/**
 * Active cars bottom first: the stack from the car built on the default branch up through `below`; active cars outside that one
 * stack (cars from before the train) follow by id.
 */
function stacked(cars: Car[]): Car[] {
  const byBelow = new Map<number, Car>();
  for (const c of cars) if (c.below !== null && c.burstId !== null) byBelow.set(c.below, c);
  const ids = new Set(cars.map((c) => c.id));
  const out: Car[] = [];
  let next = cars.find((c) => c.burstId !== null && (c.below === null || !ids.has(c.below)));
  while (next && !out.includes(next)) {
    out.push(next);
    next = byBelow.get(next.id);
  }
  return [...out, ...cars.filter((c) => !out.includes(c))];
}

/** The repo's train: its main mark and its active cars, bottom first. 2 statements in one wave. */
export async function loadTrain(db: Db, repo: string): Promise<Train> {
  const q = queryDb(db);
  const [rows, state] = await db.together(() => Promise.all([
    // A car of src/train is one only while that engine runs the repo.
    q.all(carViews(db).where("b.repo", "=", repo).where("b.state", "in", ACTIVE_BATCH)
      .where((eb) => eb.or([eb("b.train_car", "is", null), eb.exists(eb.selectFrom("train_state as s").select(eb.lit(1).as("one")).whereRef("s.repo", "=", "b.repo").where("s.engine", "=", "new"))])).orderBy("b.id")),
    q.get(q.k.selectFrom("merge_repo_state").select(["main_sha", "main_by", "main_at"]).where("repo", "=", repo)),
  ]));
  const main: MainMark | null = state?.main_sha && state.main_at ? { sha: state.main_sha, by: state.main_by === "outside" ? "outside" : "train", at: state.main_at } : null;
  return { repo, main, cars: stacked(rows.map(toCar)) };
}

/** Cars by id, in any state. 1 statement. */
export async function loadCars(db: Db, ids: readonly number[]): Promise<Map<number, Car>> {
  if (!ids.length) return new Map();
  const rows = await queryDb(db).all(carViews(db).where(kx.inList(db, "b.id", [...ids], "bigint")));
  return new Map(rows.map((r) => { const c = toCar(r); return [c.id, c] as const; }));
}

/** The ended car of `repo` with tip `tip`: the landed one, else the newest replaced one (its PRs merged by hand), or null. 1 statement. */
export async function loadEndedCarAt(db: Db, repo: string, tip: string): Promise<Car | null> {
  const rows = await queryDb(db).all(carViews(db).where("b.repo", "=", repo).where("b.state", "in", ["merged", "superseded"]).where("b.commit_sha", "=", tip).where("b.train_car", "is", null)
    .orderBy("b.state").orderBy("b.id", "desc").limit(1), { label: "merge.endedCarAt" });
  return rows[0] ? toCar(rows[0]) : null;
}

/** The repo's `limit` most recently landed cars, newest first; a landed car's `updatedAt` is when it landed. 1 statement. */
export async function loadLandedCars(db: Db, repo: string, limit: number): Promise<Car[]> {
  const rows = await queryDb(db).all(carViews(db).where("b.repo", "=", repo).where("b.state", "=", "merged").orderBy("b.updated_at", "desc").orderBy("b.id", "desc").limit(limit),
    { label: "merge.landedCars" });
  return rows.map(toCar);
}

/** The columns of a new car's row that its NewCar alone decides, with their types; `branch` null: a new branch, the `fresh`th of the batch. */
const NEW_CAR = {
  pos: "bigint", branch: "text", fresh: "bigint", below_id: "bigint", state: "text", base_sha: "text", commit_sha: "text", parent_id: "bigint", task_id: "bigint", build_state: "text",
  build_tries: "bigint", root_sha: "text", split_of: "bigint", silent_rebuilt: "bigint", summary: "text", car_fixes: "text", moved: "bigint", alone: "text", fix_at: "text", fix_task: "bigint",
  culprit_call: "bigint", ci_reruns: "bigint", ci_rerun_at: "text", first_failed_at: "text", failed_job: "text",
} as const;

/**
 * openBurst's statements. None needs another's result: under the repo's merge domain the cars the insert added are the repo's newest
 * ones, in the order given, so the later statements find them by that. The last statement returns the cars, and the one before it,
 * when there are `moves`, the numbers of the PRs whose rides moved.
 */
function burstRows(db: Db, repo: string, cars: readonly NewCar[], at: string, runId: string, moves: readonly RideMove[] = []) {
  const q = queryDb(db), k = q.k as any;
  const prefix = `integration-${repo}-${at.slice(0, 10).replace(/-/g, "")}-`;
  let fresh = 0;
  const v = kx.valuesTable(db, cars.map((c, pos) => ({
    // A car that takes over an ended car's integration PR keeps its branch (NewCar.branch).
    pos, branch: c.branch ?? null, fresh: c.branch ? 0 : ++fresh, below_id: pos === 0 ? c.below : null, state: c.state ?? "checking", base_sha: c.base, commit_sha: c.tip, parent_id: c.parentId ?? null,
    task_id: c.taskId ?? null, build_state: c.buildState ?? null, build_tries: c.buildState === "pending" ? 1 : 0, root_sha: c.root, split_of: c.splitOf ?? null, silent_rebuilt: c.silentRebuilt ? 1 : 0,
    summary: c.summary ?? null, car_fixes: c.carFixes?.length ? JSON.stringify(c.carFixes) : null, moved: c.moved ? 1 : 0, alone: c.alone ?? null, fix_at: c.fixAt ?? null, fix_task: c.fixTask ?? null,
    culprit_call: c.culpritCall ?? null, ci_reruns: c.ciReruns ?? 0, ci_rerun_at: c.ciRerunAt ?? null, first_failed_at: c.firstFailedAt ?? null, failed_job: c.failedJob ?? null,
  })), NEW_CAR, "v");
  const own = Object.keys(NEW_CAR).filter((c) => c !== "pos" && c !== "branch" && c !== "fresh");
  const insert = k.insertInto("merge_batches").columns(["repo", "created_at", "updated_at", "branch", ...own]).expression(k.selectFrom(v).select((eb: any) => [
    eb.val(repo).as("repo"), eb.val(at).as("created_at"), eb.val(at).as("updated_at"),
    eb.fn.coalesce("v.branch", kx.concat(eb.val(prefix), eb(eb.selectFrom("merge_batches as had").select((e: any) => e.fn.countAll().as("n")).where("had.repo", "=", repo)
      .where((e: any) => kx.like(db, "had.branch", e.val(`${prefix}%`))), "+", eb.ref("v.fresh")))).as("branch"),
    ...own.map((c) => `v.${c}`),
  ]).orderBy("v.pos"));
  const newest = k.selectFrom("merge_batches as nb").select("nb.id").where("nb.repo", "=", repo).orderBy("nb.id", "desc").limit(cars.length);
  /** The new cars by position, with the ids of the first of them and of the one each is built on. */
  const added = k.selectFrom("merge_batches as mb").where("mb.id", "in", newest)
    .select((eb: any) => ["mb.id", "mb.branch", "mb.burst_id", "mb.below_id", eb(eb.fn.agg("row_number").over((o: any) => o.orderBy("mb.id")), "-", eb.lit(1)).as("pos")]);
  const members = kx.valuesTable(db, cars.flatMap((c, car) => c.members.map((m, position) => ({ car, position, number: m.number, head_oid: m.head, resolved: m.resolved ? 1 : 0 }))),
    { car: "bigint", position: "bigint", number: "bigint", head_oid: "text", resolved: "bigint" }, "m");
  // The row's JSON up to the two ids, which only the insert knows.
  const starts = kx.valuesTable(db, cars.map((c, pos) => ({ pos, head: JSON.stringify({ run: runId, base: c.base, prs: c.members.map((m) => m.number) }).slice(0, -1) })), { pos: "bigint", head: "text" }, "s");
  const text = (...parts: kx.Ex[]): kx.Ex => parts.reduce((a, b) => kx.concat(a, b));
  return [
    insert,
    k.updateTable("merge_batches").set((eb: any) => ({
      burst_id: eb.selectFrom(newest.as("n")).select((e: any) => e.fn.min("n.id").as("id")),
      below_id: eb.fn.coalesce(eb.selectFrom(newest.as("n")).select((e: any) => e.fn.max("n.id").as("id")).whereRef("n.id", "<", "merge_batches.id"), eb.ref("merge_batches.below_id")),
    })).where("merge_batches.id", "in", newest),
    ...(cars.some((c) => c.members.length) ? [k.insertInto("merge_batch_prs").columns(["batch_id", "repo", "number", "head_oid", "position", "resolved"])
      .expression(k.selectFrom(added.as("a")).innerJoin(members, "m.car", "a.pos").select((eb: any) => ["a.id", eb.val(repo).as("repo"), "m.number", "m.head_oid", "m.position", "m.resolved"]))] : []),
    k.insertInto("main.audit").columns(["at", "login", "action", "target", "details"])
      .expression(k.selectFrom(added.as("a")).innerJoin(starts, "s.pos", "a.pos").select((eb: any) => [
        eb.val(at).as("at"), eb.val("batch").as("login"), eb.val("batch-start").as("action"), kx.concat(eb.val(`${repo}:`), "a.branch").as("target"),
        (text("s.head", eb.val(',"burst":'), "a.burst_id", eb.val(',"below":'), eb.fn.coalesce(eb.cast("a.below_id", "text"), eb.val("null")), eb.val("}")) as any).as("details"),
      ]).orderBy("a.pos")),
    ...(moves.length ? [rideMoves(db, repo, moves, added)] : []),
    carViews(db).where("b.id", "in", newest).orderBy("b.id"),
  ];
}

/** An approved version that may ride in car `from` after a push (ItemRow.mergeRiding), and the place among the new cars of the one that holds it now. */
export type RideMove = { from: number; to: number; number: number; head: string };

/**
 * Moves the rides of `moves` to their new cars (`added`: ids by position), each only while the item's row still has it, in the old car
 * at that head, and the PR is queued at no head. Only the ride's car changes: its JSON begins with `car` and `head` (MergeRiding), and
 * the rest stays as the item's last step wrote it. The row's version goes up, so a step that read it before does not write it back.
 */
function rideMoves(db: Db, repo: string, moves: readonly RideMove[], added: any) {
  const car = (id: number): string => JSON.stringify({ car: id }).slice(0, -1);
  const v = kx.valuesTable(db, moves.map((m) => ({ pos: m.to, n: m.number, car: car(m.from), ride: `${JSON.stringify({ car: m.from, head: m.head }).slice(0, -1)},` })), { pos: "bigint", n: "bigint", car: "text", ride: "text" }, "v");
  return (queryDb(db).k as any).updateTable("main.item_state").from([added.as("a"), v]).set((eb: any) => ({
    merge_riding: kx.concat(kx.concat(eb.val('{"car":'), eb.cast("a.id", "text")), eb.fn("substr", ["merge_riding", eb(eb.fn("length", ["v.car"]), "+", eb.lit(1))])),
    version: eb("version", "+", 1),
  })).whereRef("v.pos", "=", "a.pos").where("repo", "=", repo).whereRef("number", "=", "v.n").where("merge_head", "is", null)
    .where((eb: any) => eb(eb.fn("substr", ["merge_riding", eb.lit(1), eb.fn("length", ["v.ride"])]), "=", eb.ref("v.ride"))).returning("number");
}

/**
 * Opens a layered batch in one write: cars bottom first, each with its branch name (a new one, or the one it takes over), members and
 * `batch-start` audit row. The first car
 * is built on `cars[0].below` (or the default branch); every later one on the car before it, whose id its `below` takes. Each car's
 * `burstId` is the first car's id. Every car is of the first car's repo; the write is under that repo's merge domain. One round trip.
 */
export async function openBurst(db: Db, cars: readonly NewCar[], at: string, runId: string): Promise<Car[]> {
  return cars.length ? await replaceCars(db, cars[0]!.repo, [], cars, at, runId) : [];
}

/** The fields of a car the train changes after it opens. */
export type CarPatch = Partial<Pick<Car,
  "state" | "tip" | "summary" | "pr" | "fork" | "prAt" | "runIds" | "firstFailedAt" | "failedJob" | "ciReruns" | "ciRerunAt" | "rerunRefusedAt" | "culpritCall" | "branchGone" | "taskId" | "buildState" | "mergeSha" | "fixAt" | "fixTask">> & {
  /** Set with `state: "superseded"` by a train rebuild: why it rebuilt the car. */
  rebuildReason?: RebuildReason | CloseReason;
};
/** `onlyIf`: the update applies only to a car in one of these states (a control may have ended it meanwhile). */
export type CarUpdate = { id: number; at: string; set: CarPatch; onlyIf?: readonly BatchState[] };

function columnsOf(p: CarPatch): Record<string, string | number | null> {
  const out: Record<string, string | number | null> = {};
  if (p.state !== undefined) out.state = p.state;
  if (p.tip !== undefined) out.commit_sha = p.tip;
  if (p.summary !== undefined) out.summary = p.summary;
  if (p.pr !== undefined) { out.pr_number = p.pr?.number ?? null; out.pr_url = p.pr?.url ?? null; }
  if (p.fork !== undefined) out.fork = p.fork;
  if (p.prAt !== undefined) out.pr_at = p.prAt;
  if (p.runIds !== undefined) out.run_ids = JSON.stringify(p.runIds);
  if (p.firstFailedAt !== undefined) out.first_failed_at = p.firstFailedAt;
  if (p.failedJob !== undefined) out.failed_job = p.failedJob;
  if (p.ciReruns !== undefined) out.ci_reruns = p.ciReruns;
  if (p.ciRerunAt !== undefined) out.ci_rerun_at = p.ciRerunAt;
  if (p.rerunRefusedAt !== undefined) out.rerun_refused_at = p.rerunRefusedAt;
  if (p.culpritCall !== undefined) out.culprit_call = p.culpritCall;
  if (p.branchGone !== undefined) out.branch_gone = p.branchGone ? 1 : 0;
  if (p.taskId !== undefined) out.task_id = p.taskId;
  if (p.buildState !== undefined) out.build_state = p.buildState;
  if (p.mergeSha !== undefined) out.merge_sha = p.mergeSha;
  if (p.rebuildReason !== undefined) out.rebuild_reason = p.rebuildReason;
  if (p.fixAt !== undefined) out.fix_at = p.fixAt;
  if (p.fixTask !== undefined) out.fix_task = p.fixTask;
  return out;
}

/** updateCars' statements: one per update, returning the id of the car it changed. */
function carUpdates(db: Db, repo: string, rows: readonly CarUpdate[]) {
  const q = queryDb(db);
  return rows.map((r) => q.k.updateTable("merge_batches").set({ ...columnsOf(r.set), updated_at: r.at }).where("id", "=", r.id).where("repo", "=", repo)
    .$if(!!r.onlyIf?.length, (u) => u.where("state", "in", [...r.onlyIf!])).returning("id"));
}

/** Applies the updates to cars of `repo` in one write, under the repo's merge domain; the ids of the cars that changed. One round trip. */
export async function updateCars(db: Db, repo: string, rows: readonly CarUpdate[]): Promise<number[]> {
  if (!rows.length) return [];
  const out = await queryDb(db).batch(carUpdates(db, repo, rows), { locks: [mergeDomain(repo)] });
  return rows.filter((_, i) => out[i]!.rows.length > 0).map((r) => r.id);
}

/** What the start of cars stores ahead of its GitHub writes, with their `started` rows (src/github/write.ts beginGroup): the fork each car is pushed to, so an ended car's branch there is known whatever happens next; and whether `lane`'s holder still has the repo's lane, told by `lost` when not. */
export function carStartsBegun(db: Db, repo: string, o: { forks: readonly { car: number; fork: string }[]; at: string; lane?: { holder: LaneHolder; until: string; lost: () => void } }): AlongWrite {
  const rows = carUpdates(db, repo, o.forks.map((f) => ({ id: f.car, at: o.at, set: { fork: f.fork } })));
  const lane = o.lane;
  return {
    statements: lane ? [...rows, keepLaneRow(db, repo, lane.holder, lane.until)] : rows, locks: [mergeDomain(repo)],
    ...(lane ? { done: (results) => { if (!results[rows.length]!.rows.length) lane.lost(); } } : {}),
  };
}

/**
 * What the start of cars stores once its GitHub writes are made, with their results (endGroup): each started car's integration PR, the
 * ended cars on its branch handed over to it (handOverCarBranch), the summary of a car that did not start, and the runs of ended cars
 * that were cancelled. A car a control ended meanwhile is left as it is, and `ended` tells which.
 */
export function carStartsEnded(db: Db, repo: string, o: {
  opened: readonly { car: number; branch: string; fork: string; pr: { number: number; url: string }; at: string; set: CarPatch }[];
  refused: readonly { car: number; summary: string; at: string }[]; cancelled: readonly { car: number; runId: number }[];
}, ended: (cars: number[]) => void): AlongWrite {
  return {
    statements: [
      ...carUpdates(db, repo, o.opened.map((c) => ({ id: c.car, at: c.at, set: { ...c.set, state: "open", pr: c.pr, fork: c.fork, prAt: c.at }, onlyIf: ["checking"] }))),
      ...o.opened.map((c) => handOver(db, repo, { branch: c.branch, fork: c.fork, pr: c.pr.number }, c.car)
        .where((eb) => eb.exists(eb.selectFrom("merge_batches as now").select(eb.lit(1).as("one")).where("now.id", "=", c.car).where("now.state", "=", "open").where("now.pr_number", "=", c.pr.number)))),
      ...carUpdates(db, repo, o.refused.map((c) => ({ id: c.car, at: c.at, set: { summary: c.summary }, onlyIf: ACTIVE_BATCH }))),
      ...runsCancelled(db, o.cancelled),
    ],
    locks: [mergeDomain(repo)],
    done: (results) => ended(o.opened.filter((_, i) => !results[i]!.rows.length).map((c) => c.car)),
  };
}

/**
 * Ends cars (`ended`, as updateCars) and opens the layered batch that replaces them (`cars`, as openBurst) in one write, under the
 * repo's merge domain: a stop before the commit leaves the old cars as they were, never ended with no cars in their place. `accepted`:
 * the default branch head they are built on, accepted in the same write. `rides`: the approved versions that ride in the ended cars
 * move to the new ones in it too, and `moved` is told the PRs whose rides did. One round trip.
 */
export async function replaceCars(db: Db, repo: string, ended: readonly CarUpdate[], cars: readonly NewCar[], at: string, runId: string, accepted?: MainAccepted, rides?: { moves: readonly RideMove[]; moved: (numbers: ReadonlySet<number>) => void }): Promise<Car[]> {
  if (cars.some((c) => c.repo !== repo)) throw new Error(`replaceCars: cars of more than one repo (${[...new Set([repo, ...cars.map((c) => c.repo)])].join(", ")})`);
  const rows = [...carUpdates(db, repo, ended), ...(accepted ? [mainAccepted(db, repo, accepted)] : []), ...(cars.length ? burstRows(db, repo, cars, at, runId, rides?.moves) : [])];
  if (!rows.length) return [];
  const moves = cars.length ? rides?.moves ?? [] : [];
  const out = await queryDb(db).batch(rows, { locks: [...moves.map((m) => itemDomain({ repo, number: m.number })), mergeDomain(repo)] });
  if (moves.length) rides!.moved(new Set(out[out.length - 2]!.rows.map((r) => Number(r.number))));
  return cars.length ? out[out.length - 1]!.rows.map(toCar) : [];
}

/** A car that landed, with the members to record as merged. */
export type LandedCar = { car: number; members: readonly { number: number; head: string; ci?: string | null; mergeable?: string | null }[] };
/** What a landing records (recordCarsLanded). `mark`: the default branch head the train accepts with it (saveMainMark). */
export type Landed = {
  repo: string; at: string; mainSha: string; runId: string; by: string; mark?: MainMark; cars: readonly LandedCar[];
  /** The members merged by hand on GitHub before (src/merge/train/by-hand.ts): their rows leave `cars`, which list only the PRs they landed. */
  byHand?: readonly number[];
  /** The members whose approved version (`head`) landed while their PR, open at `now` (null: not read), has newer commits: only an audit row each. */
  versions?: readonly { car: number; number: number; head: string; now: string | null }[];
  /** Cars of the landing left with nothing to land. */
  ended?: readonly CarUpdate[];
};

/**
 * The rows of a landing, for the write that carries them (recordCarsLanded, or the end of the landing's GitHub writes): the train's
 * mark, and for each car the car merged at `mainSha`, a `merges` row, the mirror's merged state, a stage event and a `merge` audit row
 * per member. A `merges` row's path is read from the member's item row in the same statement: `maintainer` when a person
 * approved the merge, `rule` when the automatic merge rule did, and `rule` when the row names no person, so a merge nobody can be
 * shown to have approved never counts toward an author's standing (loadAuthorHistory).
 * A car recorded as landed already writes nothing again: the cars' own rows change last, and every other statement leaves out a car
 * that is merged. Under the repo's merge domain and each member's item domain, whose mirror rows it writes. `after`, once that write
 * committed: withdraws the model calls still queued for the PRs, and gives the state each car was in (a control may have ended it
 * while the push ran; the landing still counts).
 */
export function carsLanded(db: Db, r: Landed): { write: AlongWrite; after: () => Promise<Map<number, BatchState>> } {
  const { k } = queryDb(db);
  const was = new Map<number, BatchState>();
  let queued = false;
  const ids = r.cars.map((c) => c.car);
  const members = r.cars.flatMap((c) => c.members.map((m) => ({ car: c.car, repo: r.repo, number: m.number, head_oid: m.head, short: short(m.head), ci: m.ci ?? "success", mergeable: m.mergeable ?? "MERGEABLE" })));
  /** `rows`, each beside its car `b`, without those of a car that is merged. */
  const open = (rows: readonly Record<string, string | number>[], cols: Parameters<typeof kx.valuesTable>[2]) =>
    (k as any).selectFrom(kx.valuesTable(db, rows, cols, "v")).innerJoin("merge_batches as b", (j: any) => j.onRef("b.id", "=", "v.car").on("b.repo", "=", r.repo)).where("b.state", "<>", "merged");
  const text = (a: kx.Ex, b: kx.Ex, ...more: kx.Ex[]) => more.reduce<ReturnType<typeof kx.concat>>((x, y) => kx.concat(x, y), kx.concat(a, b));
  const audit = (rows: any) => k.insertInto("audit").columns(["at", "login", "action", "target", "details"]).expression(rows);
  const cars = k.selectFrom("merge_batches").select(["id", "state"]).where("repo", "=", r.repo).where(kx.inList(db, "id", ids, "bigint"));
  const statements = [
    cars,
    ...(r.mark ? [mainAccepted(db, r.repo, { mark: r.mark })] : []),
    ...(members.length ? [
      k.insertInto("merges").columns(["repo", "number", "head_oid", "run_id", "at", "path", "method", "outcome", "ci", "mergeable"])
        .expression(open(members, { car: "bigint", repo: "text", number: "bigint", head_oid: "text", ci: "text", mergeable: "text" })
          .leftJoin("item_state as s", (j: any) => j.onRef("s.repo", "=", "v.repo").onRef("s.number", "=", "v.number"))
          .select((eb: any) => ["v.repo", "v.number", "v.head_oid", eb.val(r.runId).as("run_id"), eb.val(r.at).as("at"),
            eb.case().when(eb.and([eb("s.approved_by", "is not", null), eb("s.approved_by", "<>", AUTO_RULE)])).then(eb.val("maintainer")).else(eb.val("rule")).end().as("path"),
            eb.val("merge").as("method"), eb.val("merged").as("outcome"), "v.ci", "v.mergeable"])),
      ...landedItems(db, members.map((m) => ({ repo: m.repo, number: m.number, at: r.at, car: m.car }))),
      k.insertInto("main.stages").columns(["repo", "number", "stage", "at", "actor", "note"])
        .expression(open(members, { car: "bigint", repo: "text", number: "bigint", short: "text" })
          .select((eb: any) => ["v.repo", "v.number", eb.val("merged").as("stage"), eb.val(r.at).as("at"), eb.val(r.by).as("actor"), text(eb.val("merge in "), "b.branch", eb.val(" at "), "v.short").as("note")])),
    ] : []),
    // A branch and a state are AutoCraft's own words, which need no escaping inside the JSON.
    audit(open(r.cars.map((c) => ({ car: c.car, head: `{"run":${JSON.stringify(r.runId)},"was":"`, tail: `","prs":${JSON.stringify(c.members.map((m) => m.number))}}` })), { car: "bigint", head: "text", tail: "text" })
      .where("b.state", "not in", ACTIVE_BATCH)
      .select((eb: any) => [eb.val(r.at).as("at"), eb.val(r.by).as("login"), eb.val("batch-merged-after-end").as("action"), text(eb.val(`${r.repo}:`), "b.branch").as("target"), text("v.head", "b.state", "v.tail").as("details")])),
    ...(members.length ? [
      audit(open(members.map((m) => ({ car: m.car, number: m.number, target: refOf(r.repo, m.number), head: `{"run":${JSON.stringify(r.runId)},"head":${JSON.stringify(m.head_oid)},"method":"merge","batch":"` })), { car: "bigint", number: "bigint", target: "text", head: "text" })
        .select((eb: any) => [eb.val(r.at).as("at"), eb.val(r.by).as("login"), eb.val("merge").as("action"), "v.target", text("v.head", "b.branch", eb.val('"}')).as("details")])),
    ] : []),
    ...(r.versions?.length ? [
      audit(open(r.versions.map((m) => ({ car: m.car, target: refOf(r.repo, m.number), head: `{"run":${JSON.stringify(r.runId)},"head":${JSON.stringify(m.head)},"openAt":${JSON.stringify(m.now)},"batch":"` })), { car: "bigint", target: "text", head: "text" })
        .select((eb: any) => [eb.val(r.at).as("at"), eb.val(r.by).as("login"), eb.val("merge-version").as("action"), "v.target", text("v.head", "b.branch", eb.val('"}')).as("details")])),
    ] : []),
    ...(r.byHand?.length ? [
      k.deleteFrom("merge_batch_prs").where(kx.inList(db, "number", [...r.byHand], "bigint"))
        .where("batch_id", "in", k.selectFrom("merge_batches").select("id").where("repo", "=", r.repo).where(kx.inList(db, "id", ids, "bigint")).where("state", "<>", "merged")),
    ] : []),
    ...(r.ended ? carUpdates(db, r.repo, r.ended) : []),
    k.updateTable("merge_batches").set({ state: "merged", summary: null, merge_sha: r.mainSha, updated_at: r.at }).where("repo", "=", r.repo).where(kx.inList(db, "id", ids, "bigint")).where("state", "<>", "merged"),
    ...(members.length ? [goneItemCalls(db, members)] : []),
  ];
  return {
    write: {
      statements, locks: [...members.map((m) => itemDomain({ repo: r.repo, number: m.number })), mergeDomain(r.repo)],
      done: (results) => {
        for (const c of results[0]!.rows) was.set(Number(c.id), c.state as BatchState);
        // The last of these statements; the write may carry more after them.
        queued = members.length > 0 && results[statements.length - 1]!.rows.length > 0;
      },
    },
    after: async () => {
      if (queued) await withdrawGoneItemCalls(db, members);
      for (const id of ids) if (!was.has(id)) throw new Error(`no car ${id} in ${r.repo}`);
      return was;
    },
  };
}

/** Records the cars of a landing (carsLanded) in one write; the state each was in. One round trip. */
export async function recordCarsLanded(db: Db, r: Landed): Promise<Map<number, BatchState>> {
  const { write, after } = carsLanded(db, r);
  write.done!(await queryDb(db).batch(write.statements, { locks: write.locks }));
  return await after();
}

/** recordCarsLanded of one car. */
export async function recordCarLanded(db: Db, r: Omit<Landed, "cars"> & LandedCar): Promise<{ was: BatchState }> {
  const { car, members, ...landed } = r;
  return { was: (await recordCarsLanded(db, { ...landed, cars: [{ car, members }] })).get(car)! };
}

/** merge_repo_state.batch_size stays NOT NULL until the column is dropped; the train does not read it. */
const BATCH_SIZE_COLUMN = 20;

/**
 * Sets the default branch head the train accepted, and ends the series of outside pushes it waited on (OutsideSeen); with `marks`,
 * stores them too. 1 statement.
 */
export async function saveMainMark(db: Db, repo: string, mark: MainMark, marks?: TrainMarks): Promise<void> {
  // An upsert of one row with values computed beforehand: a row write, one round trip.
  await queryDb(db).batch([mainAccepted(db, repo, { mark, ...(marks ? { marks } : {}) })], { rows: true });
}

/**
 * A default branch head the train accepts (saveMainMark), with what an outside push that made it rebuild leaves: the times of the
 * repo's outside rebuilds (`outside`) and the outside pushes seen (`history`), and the train's marks (`marks`). Absent ones stay as
 * they are.
 */
export type MainAccepted = { mark: MainMark; outside?: OutsideState; history?: readonly OutsidePush[]; marks?: TrainMarks };

function mainAccepted(db: Db, repo: string, { mark, outside, history, marks }: MainAccepted) {
  const row = {
    updated_at: mark.at, main_sha: mark.sha, main_by: mark.by, main_at: mark.at, outside_sha: null, outside_at: null, outside_first: null,
    ...(outside ? { outside_state: JSON.stringify(outside) } : {}), ...(history ? { outside_history: JSON.stringify(history) } : {}),
    ...(marks ? { train_marks: JSON.stringify(marks) } : {}),
  };
  return queryDb(db).k.insertInto("merge_repo_state").values({ repo, batch_size: BATCH_SIZE_COLUMN, ...row })
    .onConflict((oc) => oc.column("repo").doUpdateSet(kx.excluded(Object.keys(row) as (keyof typeof row)[])));
}

/** The outside push the train waits on to settle (src/merge/train/outside.ts outsideSettle): its head, since when, and the series' start. */
export type OutsideSeen = { head: string; at: string; first: string; ready?: true };

/** The repo's outside push waited on, or null, with the outside pushes it kept (outside_history; empty when none): the pass's one read of both. 1 statement. */
export async function loadOutsideSeries(db: Db, repo: string): Promise<{ seen: OutsideSeen | null; history: OutsidePush[] }> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("merge_repo_state").select(["outside_sha", "outside_at", "outside_first", "outside_history"]).where("repo", "=", repo));
  const stored = parseOutsideHistory(r?.outside_history);
  const history = stored.map(({ head, at }) => ({ head, at }));
  if (!r?.outside_sha || !r.outside_at || !r.outside_first) return { seen: null, history };
  const seen = { head: r.outside_sha, at: r.outside_at, first: r.outside_first };
  return { seen: stored.some((p) => p.head === seen.head && p.readySince === seen.first) ? { ...seen, ready: true } : seen, history };
}

/** The repo's outside push waited on, or null. 1 statement. */
export async function loadOutsideSeen(db: Db, repo: string): Promise<OutsideSeen | null> {
  return (await loadOutsideSeries(db, repo)).seen;
}

/** An outside push the train saw: the default branch head, and when it was first seen (src/merge/train/outside.ts withOutsidePush). */
export type OutsidePush = { head: string; at: string };

// Preserve the existing history-array format; only the current pending head carries a readiness marker.
type StoredOutsidePush = OutsidePush & { readySince?: string };

function parseOutsideHistory(raw: string | null | undefined): StoredOutsidePush[] {
  try {
    const v = JSON.parse(raw ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((p): p is StoredOutsidePush => typeof p?.head === "string" && typeof p?.at === "string") : [];
  } catch {
    return [];
  }
}

/** The outside pushes the repo's series kept (outside_history; the series' ending does not clear them). Empty when none. 1 statement. */
export async function loadOutsideHistory(db: Db, repo: string): Promise<OutsidePush[]> {
  return (await loadOutsideSeries(db, repo)).history;
}

/**
 * Sets or clears (null) the repo's outside push waited on, and, when given, stores the outside pushes seen (`history`) in the same
 * write. 1 statement. Without `history` the stored pushes are kept.
 */
export async function saveOutsideSeen(db: Db, repo: string, seen: OutsideSeen | null, at: string, history?: readonly OutsidePush[]): Promise<void> {
  const q = queryDb(db);
  const values = { repo, batch_size: BATCH_SIZE_COLUMN, updated_at: at, outside_sha: seen?.head ?? null, outside_at: seen?.at ?? null, outside_first: seen?.first ?? null };
  const recorded = history?.map(({ head, at }) => seen?.ready && seen.head === head ? { head, at, readySince: seen.first } : { head, at });
  const row = recorded ? { ...values, outside_history: JSON.stringify(recorded) } : values;
  const set = history ? kx.excluded(["outside_sha", "outside_at", "outside_first", "updated_at", "outside_history"]) : kx.excluded(["outside_sha", "outside_at", "outside_first", "updated_at"]);
  await q.batch([q.k.insertInto("merge_repo_state").values(row).onConflict((oc) => oc.column("repo").doUpdateSet(set))], { locks: [mergeDomain(repo)] });
}

/** The train's outside rebuilds within the rebuild cap's window (src/merge/train/outside.ts outsideCap): when each ran. */
export type OutsideState = { rebuilds: string[] };

/** The repo's outside rebuilds (none when none is stored). 1 statement. */
export async function loadOutsideState(db: Db, repo: string): Promise<OutsideState> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("merge_repo_state").select(["outside_state"]).where("repo", "=", repo));
  try {
    const v = JSON.parse(r?.outside_state ?? "{}") as Partial<OutsideState>;
    return { rebuilds: Array.isArray(v.rebuilds) ? v.rebuilds : [] };
  } catch {
    return { rebuilds: [] };
  }
}

/**
 * The landing whose merge commit was last built in a repo (src/merge/train/land.ts), or the last fast-forward with a member merged by
 * hand: its expected head, its tip, its date, and the members it left out as merged by hand (absent: none).
 */
export type Landing = { expected: string; tip: string; at: string; byHand?: number[] };

/** The landing last stored for `repo`, or null. 1 statement. */
export async function storedLanding(db: Db, repo: string): Promise<Partial<Landing> | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("merge_repo_state").select(["landing"]).where("repo", "=", repo));
  try {
    return JSON.parse(r?.landing ?? "null") as Partial<Landing> | null;
  } catch {
    return null;
  }
}

/**
 * The date of the merge commit that lands `tip` onto `expected`: the time stored when a landing of this same pair was first built,
 * so a retry builds the same commit; else `now`. `save`: what to store as the repo's landing, with `byHand`, when it is not that
 * already (landingBegun). One pair per repo. Pure.
 */
export function landingTime(stored: Partial<Landing> | null, expected: string, tip: string, now: string, byHand: readonly number[] = []): { at: string; save?: Landing } {
  const same = !!stored && stored.expected === expected && stored.tip === tip && typeof stored.at === "string" && Number.isFinite(Date.parse(stored.at));
  const at = same ? stored.at! : now;
  if (same && (stored.byHand ?? []).join() === byHand.join()) return { at };
  return { at, save: { expected, tip, at, ...(byHand.length ? { byHand: [...byHand] } : {}) } };
}

/** The members the repo's last built landing left out as merged by hand, when it was of `tip`; else none. 1 statement. */
export async function landingByHand(db: Db, repo: string, tip: string): Promise<Set<number>> {
  const stored = await storedLanding(db, repo);
  return new Set(stored?.tip === tip ? stored.byHand ?? [] : []);
}

/**
 * What a landing stores ahead of its GitHub writes, with their `started` rows (src/github/write.ts beginGroup): the date of its new
 * merge commit (`landing`), the success about to be posted on its tip (`check`, mergeCheckIntent), and whether `lane`'s holder still
 * has the repo's lane, told by `lost` when not.
 */
export function landingBegun(db: Db, repo: string, o: { now: string; landing?: Landing; check?: MergeCheckRow; lane?: { holder: LaneHolder; until: string; lost: () => void } }): AlongWrite {
  const { landing, check, lane } = o;
  const first = [
    ...(landing ? [queryDb(db).k.insertInto("merge_repo_state").values({ repo, batch_size: BATCH_SIZE_COLUMN, updated_at: o.now, landing: JSON.stringify(landing) })
      .onConflict((oc) => oc.column("repo").doUpdateSet(kx.excluded(["landing", "updated_at"])))] : []),
  ];
  return {
    statements: [...first, ...(lane ? [keepLaneRow(db, repo, lane.holder, lane.until)] : []), ...(check ? [mergeCheckIntent(db, check, lane)] : [])], locks: [mergeDomain(repo)],
    ...(lane ? { done: (results) => { if (!results[first.length]!.rows.length) lane.lost(); } } : {}),
  };
}

/** What a landing that did not go through stores with its GitHub writes' results: `rows`, and its top car as `car` says. */
export const landingFailed = (db: Db, repo: string, rows: AlongWrite["statements"], car?: CarUpdate): AlongWrite => ({ statements: [...rows, ...(car ? carUpdates(db, repo, [car]) : [])], locks: [mergeDomain(repo)] });

/**
 * Records that the ended cars of `repo` with integration PR `pr` on branch `branch` of `fork` handed them to car `car`, which started
 * on that same PR: the sweep neither closes the PR nor deletes the branch for them. 1 statement.
 */
export async function handOverCarBranch(db: Db, repo: string, o: { branch: string; fork: string; pr: number }, car: number): Promise<void> {
  await queryDb(db).batch([handOver(db, repo, o, car)], { locks: [mergeDomain(repo)] });
}

const handOver = (db: Db, repo: string, o: { branch: string; fork: string; pr: number }, car: number) => queryDb(db).k.updateTable("merge_batches").set({ branch_gone: 1 }).where("repo", "=", repo)
  .where("branch", "=", o.branch).where("fork", "=", o.fork).where("pr_number", "=", o.pr).where("id", "<>", car).where("state", "not in", ACTIVE_BATCH);

/**
 * What the train remembers of the repo's PRs from pass to pass, by PR number: `unreadable`, a head its clone could not read (src/merge/train/pass.ts
 * unreadable heads: `fails` in a row, out of cars until `until`, null past the last period); `single`, the PR head and default branch
 * head of the last car-of-one try. `at`: when each was noted. `merges`: the default branch head and the stack's top tip of the last
 * check of the cars' merge onto that head (src/merge/train/outside.ts mergeUnchecked), with the tip of the lowest car that conflicts
 * and waits for the cars below it to land (`conflict`; absent when every car merges). `unread`, by car id: since when the car waits for
 * commits git could not read or fetch, and when that failed last (src/merge/train/commits.ts). `version`: the code version that noted them (a
 * release forgets them).
 */
export type TrainMarks = {
  version: string | null;
  unreadable: Record<string, { head: string; why: string; fails: number; until: string | null; at: string }>;
  single: Record<string, { head: string; main: string; at: string }>;
  merges?: { head: string; tip: string; conflict?: string };
  unread?: Record<string, { since: string; at: string }>;
};

/** The repo's train marks (empty when none are stored). 1 statement. */
export async function loadTrainMarks(db: Db, repo: string): Promise<TrainMarks> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("merge_repo_state").select(["train_marks"]).where("repo", "=", repo));
  try {
    const v = JSON.parse(r?.train_marks ?? "{}") as Partial<TrainMarks>;
    return { version: v.version ?? null, unreadable: v.unreadable ?? {}, single: v.single ?? {}, ...(v.merges ? { merges: v.merges } : {}), ...(v.unread ? { unread: v.unread } : {}) };
  } catch {
    return { version: null, unreadable: {}, single: {} };
  }
}

/** Stores the repo's train marks. 1 statement, a row write. */
export async function saveTrainMarks(db: Db, repo: string, marks: TrainMarks, at: string): Promise<void> {
  const q = queryDb(db);
  await q.batch([q.k.insertInto("merge_repo_state").values({ repo, batch_size: BATCH_SIZE_COLUMN, updated_at: at, train_marks: JSON.stringify(marks) })
    .onConflict((oc) => oc.column("repo").doUpdateSet(kx.excluded(["train_marks", "updated_at"])))], { rows: true });
}

/** What is stored of cars' CI: their runs, and their checks by car. */
export type StoredCarCi = { runs: readonly (CarRun & { car: number })[]; checks: ReadonlyMap<number, readonly CarCheck[]> };

/** The stored runs and checks of the repo's active cars. 2 statements in one wave. */
export async function loadActiveCarCi(db: Db, repo: string): Promise<StoredCarCi> {
  const q = queryDb(db);
  const active = q.k.selectFrom("merge_batches as b").select("b.id").where("b.repo", "=", repo).where("b.state", "in", ACTIVE_BATCH);
  const [runs, checks] = await db.together(() => Promise.all([
    q.all(carRunsQuery(db).where("batch_id", "in", active), { label: "merge.activeCarRuns" }), q.all(carChecksQuery(db).where("batch_id", "in", active), { label: "merge.activeCarChecks" }),
  ]));
  return { runs: runs.map(toCarRun), checks: carChecksFrom(checks) };
}

/** What a pass read of a car's CI: its runs and checks at the tip, and the car's own fields that follow from them. `checks` absent: the stored ones stay. */
export type CarRecord = { car: number; runs: readonly CarRun[]; checks?: readonly CarCheck[]; update?: Omit<CarUpdate, "id"> };

const sameRun = (a: CarRun, b: CarRun): boolean => a.workflow === b.workflow && a.createdAt === b.createdAt && a.startedAt === b.startedAt && a.completedAt === b.completedAt && a.conclusion === b.conclusion && a.cancelled === b.cancelled;
const sameCheck = (a: CarCheck, b: CarCheck): boolean => a.role === b.role && a.status === b.status && a.conclusion === b.conclusion && a.startedAt === b.startedAt && a.completedAt === b.completedAt && a.url === b.url;

/**
 * Records what a pass read of the CI of cars of `repo`: a run read again replaces its row, a car's stored checks become `checks` (one
 * gone from its tip is removed), and each car takes its `update`. Only what differs from the stored rows is written, so an unchanged
 * reading writes nothing (the queue page refreshes on writes). One read wave and at most one write, one round trip each, for all cars;
 * `stored`: the cars' rows as read already, which saves the read.
 */
export async function recordCars(db: Db, repo: string, cars: readonly CarRecord[], stored?: StoredCarCi): Promise<void> {
  if (!cars.length) return;
  const q = queryDb(db);
  const withRuns = cars.filter((c) => c.runs.length).map((c) => c.car);
  const withChecks = cars.filter((c) => c.checks).map((c) => c.car);
  const { runs, checks } = stored ?? await db.together(async () => {
    const [had, checks] = await Promise.all([
      withRuns.length ? q.all(carRunsQuery(db).where(kx.inList(db, "batch_id", withRuns, "bigint")), { label: "merge.carRunsStored" }) : [], loadCarChecks(db, withChecks),
    ]);
    return { runs: had.map(toCarRun), checks };
  });
  const hadRuns = new Map(runs.map((r) => [`${r.car}:${r.runId}`, r] as const));
  const putRuns = cars.flatMap((c) => c.runs.filter((r) => { const h = hadRuns.get(`${c.car}:${r.runId}`); return !h || !sameRun(h, r); }).map((r) => ({
    repo, batch_id: c.car, run_id: r.runId, workflow: r.workflow, created_at: r.createdAt, started_at: r.startedAt, completed_at: r.completedAt, conclusion: r.conclusion, cancelled: r.cancelled ? 1 : 0,
  })));
  const putChecks: { repo: string; batch_id: number; name: string; role: string; status: string; conclusion: string | null; started_at: string | null; completed_at: string | null; url: string | null }[] = [];
  const gone: [number, string][] = [];
  for (const c of cars) {
    if (!c.checks) continue;
    const had = new Map(checks.get(c.car)?.map((x) => [x.name, x] as const) ?? []);
    for (const x of c.checks) {
      const h = had.get(x.name);
      if (!h || !sameCheck(h, x)) putChecks.push({ repo, batch_id: c.car, name: x.name, role: x.role, status: x.status, conclusion: x.conclusion, started_at: x.startedAt, completed_at: x.completedAt, url: x.url });
      had.delete(x.name);
    }
    for (const name of had.keys()) gone.push([c.car, name]);
  }
  await q.batch([
    ...kx.batches(putRuns).map((part) => q.k.insertInto("merge_car_runs").values(part)
      .onConflict((oc) => oc.columns(["batch_id", "run_id"]).doUpdateSet(kx.excluded(["workflow", "created_at", "started_at", "completed_at", "conclusion", "cancelled"])))),
    ...kx.batches(putChecks).map((part) => q.k.insertInto("merge_car_checks").values(part)
      .onConflict((oc) => oc.columns(["batch_id", "name"]).doUpdateSet(kx.excluded(["role", "status", "conclusion", "started_at", "completed_at", "url"])))),
    ...(gone.length ? [q.k.deleteFrom("merge_car_checks").where((eb) => kx.tupleIn(db, [eb.ref("batch_id"), eb.ref("name")], gone, ["bigint", "text"]))] : []),
    ...carUpdates(db, repo, cars.flatMap((c) => (c.update ? [{ id: c.car, ...c.update }] : []))),
  ], { locks: [mergeDomain(repo)] });
}

/** Cars whose stored required checks loadRequiredCheckNames joins. */
const REQUIRED_CARS = 10;

/**
 * The checks the default branch's rules required in `repo`, as the REQUIRED_CARS newest cars that stored any required check read
 * them (role `required`, joined: a car read before a check reported lacks it); none when no car stored one. 1 statement.
 */
export async function loadRequiredCheckNames(db: Db, repo: string): Promise<Set<string>> {
  const q = queryDb(db);
  return requiredCheckNamesFrom(await q.all(requiredCheckNamesQuery(db, repo), { label: "merge.requiredCheckNames" }));
}

/** loadRequiredCheckNames' statement. */
export function requiredCheckNamesQuery(db: Db, repo: string) {
  const q = queryDb(db);
  const cars = q.k.selectFrom("merge_car_checks").select("batch_id").distinct().where("repo", "=", repo).where("role", "=", "required")
    .orderBy("batch_id", "desc").limit(REQUIRED_CARS);
  return q.k.selectFrom("merge_car_checks").select("name").distinct().where("repo", "=", repo).where("role", "=", "required").where("batch_id", "in", cars);
}

/** The names of requiredCheckNamesQuery's rows. */
export const requiredCheckNamesFrom = (rows: readonly unknown[]): Set<string> => new Set((rows as { name: string }[]).map((r) => r.name));

/** The stored checks of cars `ids`, by car, in name order. 1 statement. */
export async function loadCarChecks(db: Db, ids: readonly number[]): Promise<Map<number, CarCheck[]>> {
  if (!ids.length) return new Map();
  return carChecksFrom(await queryDb(db).all(carChecksQuery(db).where(kx.inList(db, "batch_id", [...ids], "bigint")), { label: "merge.carChecks" }));
}

const carChecksQuery = (db: Db) => queryDb(db).k.selectFrom("merge_car_checks").select(["batch_id", "name", "role", "status", "conclusion", "started_at", "completed_at", "url"]).orderBy("name");

function carChecksFrom(rows: readonly { batch_id: number; name: string; role: string; status: string; conclusion: string | null; started_at: string | null; completed_at: string | null; url: string | null }[]): Map<number, CarCheck[]> {
  const out = new Map<number, CarCheck[]>();
  for (const r of rows) {
    const list = out.get(Number(r.batch_id)) ?? [];
    list.push({ name: r.name, role: r.role === "required" || r.role === "optional" ? r.role : "other", status: r.status, conclusion: r.conclusion, startedAt: r.started_at, completedAt: r.completed_at, url: r.url });
    out.set(Number(r.batch_id), list);
  }
  return out;
}

/**
 * Cars that members left (`left-car` item events of `repo` from `since`), by car: the PR and why. Read from the members' item
 * histories because that is where the train records each leaving. 1 statement.
 */
export async function loadCarLeaves(db: Db, repo: string, since: string, ids: readonly number[]): Promise<Map<number, { number: number; at: string; reason: string }[]>> {
  const out = new Map<number, { number: number; at: string; reason: string }[]>();
  if (!ids.length) return out;
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("item_events").select(["number", "at", "data"])
    .where("repo", "=", repo).where("kind", "=", "merge-event").where("at", ">=", since).where((eb) => kx.like(db, "data", eb.val('%"left-car"%')))
    .orderBy("at").orderBy("id"), { label: "merge.carLeaves" });
  for (const r of rows) {
    let m: { kind?: string; car?: number; reason?: string } | undefined;
    try { m = r.data ? (JSON.parse(r.data) as { event?: typeof m }).event : undefined; } catch { /* a malformed row is skipped */ }
    if (m?.kind !== "left-car" || typeof m.car !== "number" || !ids.includes(m.car)) continue;
    const list = out.get(m.car) ?? [];
    list.push({ number: Number(r.number), at: r.at, reason: String(m.reason ?? "") });
    out.set(m.car, list);
  }
  return out;
}

const carRunsQuery = (db: Db) => queryDb(db).k.selectFrom("merge_car_runs").select(["batch_id", "run_id", "workflow", "created_at", "started_at", "completed_at", "conclusion", "cancelled"]);

const toCarRun = (r: { batch_id: number; run_id: number; workflow: string; created_at: string; started_at: string | null; completed_at: string | null; conclusion: string | null; cancelled: number }): CarRun & { car: number } => ({
  car: Number(r.batch_id), runId: Number(r.run_id), workflow: r.workflow, createdAt: r.created_at, startedAt: r.started_at, completedAt: r.completed_at,
  conclusion: r.conclusion, cancelled: !!Number(r.cancelled),
});

/** The repo's car runs created at or after `since`, oldest first. 1 statement. */
export async function loadCarRuns(db: Db, repo: string, since: string): Promise<(CarRun & { car: number })[]> {
  const rows = await queryDb(db).all(carRunsQuery(db).where("repo", "=", repo).where("created_at", ">=", since).orderBy("created_at").orderBy("run_id"), { label: "merge.carRuns" });
  return rows.map(toCarRun);
}

export type NewEjection = { repo: string; number: number; head: string; car: number | null; at: string; source: EjectSource; reason: string | null };

/** Records ejections, under their repos' merge domains; their ids in order. */
export async function recordEjections(db: Db, rows: readonly NewEjection[]): Promise<number[]> {
  if (!rows.length) return [];
  const q = queryDb(db);
  const repos = [...new Set(rows.map((r) => r.repo))];
  return await db.write(async () => {
    const ids: number[] = [];
    for (const r of rows) {
      const row = (await q.get(q.k.insertInto("merge_ejections").values({ repo: r.repo, number: r.number, head: r.head, batch_id: r.car, at: r.at, source: r.source, reason: r.reason, outcome: null })
        .returning("id")))!;
      ids.push(Number(row.id));
    }
    return ids;
  }, { locks: repos.map(mergeDomain) });
}

/**
 * Settles open ejections of `repo`: `held` when the failure left with the PR, `wrong` when it stayed. A settled row is left as it is.
 * 1 statement.
 */
export async function settleEjections(db: Db, repo: string, ids: readonly number[], outcome: "held" | "wrong"): Promise<void> {
  if (!ids.length) return;
  const q = queryDb(db);
  await q.batch([q.k.updateTable("merge_ejections").set({ outcome }).where(kx.inList(db, "id", [...ids], "bigint")).where("repo", "=", repo).where("outcome", "is", null)], { locks: [mergeDomain(repo)] });
}

/** The repo's ejections at or after `since` (all when null), oldest first; `open` keeps only those not settled. 1 statement. */
export async function loadEjections(db: Db, repo: string, o: { since?: string | null; open?: boolean } = {}): Promise<Ejection[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("merge_ejections").select(["id", "repo", "number", "head", "batch_id", "at", "source", "reason", "outcome"])
    .where("repo", "=", repo).$if(!!o.since, (s) => s.where("at", ">=", o.since!)).$if(!!o.open, (s) => s.where("outcome", "is", null))
    .orderBy("at").orderBy("id"), { label: "merge.ejections" });
  return rows.map((r) => ({
    id: Number(r.id), repo: r.repo, number: Number(r.number), head: r.head, car: numOrNull(r.batch_id), at: r.at, source: r.source as EjectSource, reason: r.reason,
    outcome: r.outcome === "held" || r.outcome === "wrong" ? r.outcome : null,
  }));
}

/** Active cars in any repo whose summary starts with `prefix`, oldest change first. 1 statement. */
export async function loadCarsNoted(db: Db, prefix: string): Promise<Car[]> {
  const rows = await queryDb(db).all(carViews(db).where("b.state", "in", ACTIVE_BATCH).where("b.summary", "like", `${prefix.replace(/[%_\\]/g, "")}%`).orderBy("b.updated_at"),
    { label: "merge.carsNoted" });
  return rows.map(toCar);
}

export type PublishFailures = { count: number; inRow: number; lastAt: string | null; lastInRowAt: string | null };

/**
 * The repo's cars in a row among its newest 50, newest first, that ended because their CI never started (state failed, summary
 * starting with `prefix`), up to the newest car whose integration PR opened: `inRow` of them, `count` of those created at or after
 * `since`, and when the last of those (`lastAt`) and of all of them (`lastInRowAt`) ended. 1 statement.
 */
export async function loadPublishFailures(db: Db, repo: string, since: string, prefix: string): Promise<PublishFailures> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("merge_batches").select(["state", "pr_number", "summary", "created_at", "updated_at"]).where("repo", "=", repo)
    .where("burst_id", "is not", null).orderBy("id", "desc").limit(50), { label: "merge.publishFailures" });
  let count = 0, inRow = 0;
  let lastAt: string | null = null, lastInRowAt: string | null = null;
  for (const r of rows) {
    if (r.pr_number !== null) break;
    if (r.state !== "failed" || !(r.summary ?? "").startsWith(prefix)) continue;
    inRow++;
    if (lastInRowAt === null || r.updated_at > lastInRowAt) lastInRowAt = r.updated_at;
    if (r.created_at < since) continue;
    count++;
    if (lastAt === null || r.updated_at > lastAt) lastAt = r.updated_at;
  }
  return { count, inRow, lastAt, lastInRowAt };
}

/**
 * An ended car whose integration branch was pushed and is not deleted yet; `endedAt`: when its row last changed; `retired`: its PR is
 * closed, merged or being closed (retireCarPrs).
 */
export type EndedCarBranch = { id: number; branch: string; fork: string; prNumber: number | null; state: BatchState; endedAt: string; retired: boolean; car: Car };

/** The repo's ended cars whose integration branch was pushed and not deleted yet, oldest first, at most `limit`. 1 statement. */
export async function loadEndedCarBranches(db: Db, repo: string, limit: number): Promise<EndedCarBranch[]> {
  const rows = await queryDb(db).all(carViews(db).select(["b.pr_retired"]).where("b.repo", "=", repo)
    .where("b.state", "not in", ACTIVE_BATCH).where("b.fork", "is not", null).where("b.branch_gone", "=", 0).orderBy("b.id").limit(limit), { label: "merge.endedCarBranches" });
  return rows.map((r) => ({ id: Number(r.id), branch: r.branch, fork: r.fork!, prNumber: numOrNull(r.pr_number), state: r.state as BatchState, endedAt: r.updated_at, retired: !!Number(r.pr_retired), car: toCar(r) }));
}

/**
 * The repo's ended cars whose CI at the tip decides nothing any more. A landed car is none: its tip can be the default branch's head, whose
 * own runs are at that commit. Nor is a car whose tip an active or landed car has too: the runs there are that car's. Nor one
 * that was never pushed (no fork), such as a car of one, whose tip is the PR's own head.
 */
const leftCars = (db: Db, repo: string) => carViews(db).where("b.repo", "=", repo).where("b.state", "not in", [...ACTIVE_BATCH, "merged"]).where("b.fork", "is not", null)
  .where((eb) => eb.not(eb.exists(eb.selectFrom("merge_batches as other").select(eb.lit(1).as("one")).where("other.repo", "=", repo)
    .whereRef("other.commit_sha", "=", "b.commit_sha").where("other.state", "in", [...ACTIVE_BATCH, "merged"]))));

/** A cancel (`ci-cancel`) or force-cancel (`ci-force-cancel`) of a workflow run as its audit row has it. */
export type RunCancel = { at: string; action: string; details: Record<string, unknown> };
/** An ended car whose workflow runs may still be open at its tip, with the cancels any job sent for runs there. */
export type CarWithRuns = { car: Car; cancels: RunCancel[] };

/**
 * The repo's ended cars (leftCars) that ended at or after `since` and may have workflow runs still open at the tip, newest first, at most
 * `limit`, with the cancels at their tips, whose audit target is `<repo>:<first 8 of the tip>`. 1 statement.
 */
export async function loadCarsWithRuns(db: Db, repo: string, since: string, limit: number): Promise<CarWithRuns[]> {
  const rows = await queryDb(db).all(leftCars(db, repo).select((eb) => kx.jsonRows(db, eb.selectFrom("main.audit as a").select(["a.at", "a.action", "a.details"])
    .where("a.target", "=", kx.concat(eb.ref("b.repo"), kx.concat(eb.val(":"), eb.fn<string>("substr", ["b.commit_sha", eb.lit(1), eb.lit(8)])))).where("a.action", "in", ["ci-cancel", "ci-force-cancel"])).as("cancels"))
    .where("b.runs_ended", "=", 0).where("b.updated_at", ">=", since).orderBy("b.id", "desc").limit(limit), { label: "merge.carsWithRuns" });
  return rows.map((r) => {
    const cancels = kx.parseJsonRows<{ at: string; action: string; details: string | null }>(r.cancels).map((c) => ({ ...c, details: JSON.parse(c.details ?? "{}") as Record<string, unknown> }));
    return { car: toCar(r), cancels: cancels.filter((c) => c.details.head === r.commit_sha) };
  });
}

/** Reads which of `tips` are the tip of an ended car of `repo` (leftCars) now, as a statement that goes with a group of cancels before they are sent. */
export const leftTipsRead = (db: Db, repo: string, tips: readonly string[], got: (left: Set<string>) => void): AlongWrite => ({
  statements: [leftCars(db, repo).where(kx.inList(db, "b.commit_sha", [...tips]))], locks: [mergeDomain(repo)],
  done: (results) => got(new Set(results[0]!.rows.map((r) => String(r.commit_sha)))),
});

/** The stored runs `cancelled` marked as cancelled. */
const runsCancelled = (db: Db, cancelled: readonly { car: number; runId: number }[]) => (cancelled.length ? [queryDb(db).k.updateTable("merge_car_runs").set({ cancelled: 1 }).where("cancelled", "=", 0)
  .where((eb) => kx.tupleIn(db, [eb.ref("batch_id"), eb.ref("run_id")], cancelled.map((c) => [c.car, c.runId]), ["bigint", "bigint"]))] : []);

/** That the ended cars `ids` of `repo` have no workflow run left to end, and that the runs `cancelled` were cancelled, as rows that go with the group of cancels. */
export const carRunsEnded = (db: Db, repo: string, ids: readonly number[], cancelled: readonly { car: number; runId: number }[] = []): AlongWrite => ({
  statements: [
    ...(ids.length ? [queryDb(db).k.updateTable("merge_batches").set({ runs_ended: 1 }).where(kx.inList(db, "id", [...ids], "bigint")).where("repo", "=", repo).where("state", "not in", ACTIVE_BATCH)] : []),
    ...runsCancelled(db, cancelled),
  ],
  locks: [mergeDomain(repo)],
});

/** carRunsEnded on its own. 1 round trip. */
export async function markCarRunsEnded(db: Db, repo: string, ids: readonly number[]): Promise<void> {
  if (ids.length) await queryDb(db).batch(carRunsEnded(db, repo, ids).statements, { locks: [mergeDomain(repo)] });
}

/** The integration PR an ended car left on its branch: the newest such car of the branch. */
export type EndedCarPr = { id: number; branch: string; fork: string; pr: number };

/**
 * The integration PRs ended cars of the repo left open as far as the rows know (a PR on a branch not deleted, of a car that did not
 * land, not retired), one per branch (its newest car's), oldest PR first. 1 statement.
 */
export async function loadEndedCarPrs(db: Db, repo: string): Promise<EndedCarPr[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("merge_batches").select(["id", "branch", "fork", "pr_number", "pr_retired"]).where("repo", "=", repo)
    .where("state", "not in", [...ACTIVE_BATCH, "merged"]).where("fork", "is not", null).where("pr_number", "is not", null).where("branch_gone", "=", 0).orderBy("id"));
  // The newest PR of a branch is the one that can be open on it: an older one there was closed when the newer one opened.
  const byBranch = new Map<string, EndedCarPr & { retired: boolean }>();
  for (const r of rows) byBranch.set(r.branch, { id: Number(r.id), branch: r.branch, fork: r.fork!, pr: Number(r.pr_number), retired: !!Number(r.pr_retired) });
  return [...byBranch.values()].filter((e) => !e.retired).map(({ retired: _r, ...e }) => e).sort((a, b) => a.pr - b.pr);
}

/**
 * Records that the integration PRs `prs` of `repo` are closed, merged or being closed, on every car row that names them: no new car
 * reuses them (loadEndedCarPrs), and the sweep closes one still open. 1 statement.
 */
export async function retireCarPrs(db: Db, repo: string, prs: readonly number[]): Promise<void> {
  if (prs.length) await queryDb(db).batch(carPrsRetired(db, repo, prs).statements, { locks: [mergeDomain(repo)] });
}

/** retireCarPrs as rows that go with a group of GitHub writes. */
export const carPrsRetired = (db: Db, repo: string, prs: readonly number[]): AlongWrite => ({
  statements: prs.length ? [queryDb(db).k.updateTable("merge_batches").set({ pr_retired: 1 }).where("repo", "=", repo).where(kx.inList(db, "pr_number", [...prs], "bigint"))] : [], locks: [mergeDomain(repo)],
});

/** That the integration branches of cars of `repo` are deleted, as rows that go with the group of deletes. */
export const carBranchesGone = (db: Db, repo: string, ids: readonly number[]): AlongWrite => ({
  statements: ids.length ? [queryDb(db).k.updateTable("merge_batches").set({ branch_gone: 1 }).where(kx.inList(db, "id", [...ids], "bigint")).where("repo", "=", repo)] : [], locks: [mergeDomain(repo)],
});

/**
 * The newest ejection at each PR head that the train did not find wrong, by `<repo>#<n>@<head>`; ejections with no car are left
 * out. The item core reads them as the PR's car failure to fix (MergeFacts.ejected). 1 statement.
 */
export async function loadEjectionsAt(db: Db, heads: readonly { repo: string; number: number; head: string }[]): Promise<Map<string, Ejection & { car: number }>> {
  if (!heads.length) return new Map();
  const q = queryDb(db);
  return ejectionsFrom(await q.all(ejectionsQuery(db).where((eb) => kx.tupleIn(db, [eb.ref("repo"), eb.ref("number"), eb.ref("head")], heads.map((h) => [h.repo, h.number, h.head]), ["text", "bigint", "text"])),
    { label: "merge.ejectionsAt" }));
}

/** loadEjectionsAt's statement before its choice of heads: the ejections with a car the train did not find wrong, oldest first. */
export const ejectionsQuery = (db: Db) => queryDb(db).k.selectFrom("merge_ejections").select(["id", "repo", "number", "head", "batch_id", "at", "source", "reason", "outcome"])
  .where("batch_id", "is not", null).where((eb) => eb.or([eb("outcome", "is", null), eb("outcome", "<>", "wrong")]))
  .orderBy("at").orderBy("id");

/** The rows of ejectionsQuery by `<repo>#<n>@<head>`: the newest at each head. */
export function ejectionsFrom(rows: readonly { id: number; repo: string; number: number; head: string; batch_id: number | null; at: string; source: string; reason: string | null; outcome: string | null }[]): Map<string, Ejection & { car: number }> {
  const out = new Map<string, Ejection & { car: number }>();
  // Oldest first, so a newer ejection replaces an older one at the same head.
  for (const r of rows) {
    out.set(`${r.repo}#${Number(r.number)}@${r.head}`, {
      id: Number(r.id), repo: r.repo, number: Number(r.number), head: r.head, car: Number(r.batch_id), at: r.at, source: r.source as EjectSource, reason: r.reason,
      outcome: r.outcome === "held" ? "held" : null,
    });
  }
  return out;
}

/**
 * Sets aside the PR's ejection at `head` (car `car`): its CI fix found the failure is not the PR's, or a person said to put it in a
 * car again. Written as the `batch-again` audit row the item core reads for both cars and batch-era batches, under the item's and the
 * repo's merge domains. The item core's step, which holds only its item's domain, runs again under the writer lock to write it. It
 * is stamped `at` (now by default; the core's step passes its own time) and covers only the ejections at that head made at or before
 * it: a later ejection at the same head holds the PR again. 1 statement.
 */
export async function releaseEjection(db: Db, by: string, key: { repo: string; number: number; head: string }, car: number, why: string, at = new Date().toISOString()): Promise<void> {
  db.requireWriter("the merge train's ejections");
  await db.write(() => addAudit(db, [{ login: by, action: "batch-again", target: refOf(key.repo, key.number), at, details: { head: key.head, batch: car, summary: null, why } }]),
    { locks: [itemDomain(key), mergeDomain(key.repo)] });
}

/** Whether AutoCraft's build of commit `sha` in `repo` passed or had nothing to build: the green signal of a repo with no CI. */
export async function tipBuildPassed(db: Db, repo: string, sha: string): Promise<boolean> {
  const q = queryDb(db);
  const row = await q.get(q.k.selectFrom("merge_batches").select("build_state").where("repo", "=", repo).where("commit_sha", "=", sha)
    .where("build_state", "in", ["passed", "skipped"]).limit(1));
  return !!row;
}

/** A PR's newest ejection from a car the train did not find wrong, and the cars that held it since (risk.ts failedInCar). */
export type CarHistory = {
  ejection: { head: string; car: number; at: string } | null;
  /** Cars created at or after the ejection that held the PR: its head in each, and whether the car's run ended green. */
  cars: { car: number; head: string; createdAt: string; green: boolean }[];
};

/**
 * What the merge train's risk read needs of PRs `numbers` of `repo` from stored rows: each PR's car history (the newest ejection with
 * a car whose outcome is not `wrong`, the cars that held it from then on with their state, build state and runs), and the head
 * repository and maintainer-edit flag of its mirror row. `green(runs)` judges a car's recorded runs (status.ts runsGreen). 4 statements in one wave.
 */
export async function loadQueueRiskRows(db: Db, repo: string, numbers: readonly number[], green: (runs: CarRun[]) => boolean): Promise<{
  history: Map<number, CarHistory>; heads: Map<number, { headRepo: string | null; maintainerCanModify: boolean | null }>;
}> {
  const history = new Map<number, CarHistory>();
  const heads = new Map<number, { headRepo: string | null; maintainerCanModify: boolean | null }>();
  if (!numbers.length) return { history, heads };
  const q = queryDb(db);
  const nums = [...new Set(numbers)];
  const counts = (eb: { or: any; eb?: any } & any) => eb.or([eb("outcome", "is", null), eb("outcome", "<>", "wrong")]);
  /** The cars that held a PR from its newest ejection on. */
  const since = q.k.selectFrom("merge_batch_prs as bp").innerJoin("merge_batches as b", "b.id", "bp.batch_id").where("bp.repo", "=", repo).where(kx.inList(db, "bp.number", nums, "bigint"))
    .where((eb) => eb("b.created_at", ">=", eb.selectFrom("merge_ejections as e").select((x) => x.fn.max("e.at").as("at")).where("e.repo", "=", repo).whereRef("e.number", "=", "bp.number").where("e.batch_id", "is not", null).where(counts)));
  const [ejections, items, cars, carRuns] = await Promise.all([
    q.all(q.k.selectFrom("merge_ejections").select(["number", "head", "batch_id", "at"]).where("repo", "=", repo).where(kx.inList(db, "number", nums, "bigint"))
      .where("batch_id", "is not", null).where(counts).orderBy("at").orderBy("id"), { label: "merge.riskEjections" }),
    q.all(q.k.selectFrom("items").select(["number", "head_repo", "maintainer_can_modify"]).where("repo", "=", repo).where(kx.inList(db, "number", nums, "bigint")), { label: "merge.riskItems" }),
    q.all(since.select(["bp.number", "bp.head_oid", "b.id", "b.state", "b.build_state", "b.first_failed_at", "b.created_at"]).orderBy("b.id"), { label: "merge.riskCars" }),
    q.all(carRunsQuery(db).where("batch_id", "in", since.select("b.id")), { label: "merge.riskRuns" }),
  ]);
  for (const i of items) heads.set(Number(i.number), { headRepo: i.head_repo, maintainerCanModify: i.maintainer_can_modify === null ? null : !!Number(i.maintainer_can_modify) });
  // Oldest first: the newest ejection of each PR stays.
  const newest = new Map<number, { head: string; car: number; at: string }>();
  for (const e of ejections) newest.set(Number(e.number), { head: e.head, car: Number(e.batch_id), at: e.at });
  for (const n of nums) history.set(n, { ejection: newest.get(n) ?? null, cars: [] });
  const runs = new Map<number, CarRun[]>();
  for (const { car, ...r } of carRuns.map(toCarRun)) (runs.get(car) ?? runs.set(car, []).get(car)!).push(r);
  for (const c of cars) {
    const n = Number(c.number), e = newest.get(n);
    if (!e || c.created_at < e.at) continue;
    // As carPhase reads it: a car that failed (a CI failure recorded, or a failed build) is not green whatever its runs say.
    const failed = c.first_failed_at !== null || c.build_state === "failed";
    const ok = c.state === "merged" || (!failed && (c.build_state === "passed" || c.build_state === "skipped" || green(runs.get(Number(c.id)) ?? [])));
    history.get(n)!.cars.push({ car: Number(c.id), head: c.head_oid, createdAt: c.created_at, green: ok });
  }
  return { history, heads };
}

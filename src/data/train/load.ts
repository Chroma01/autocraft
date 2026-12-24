// What the merge train knows from its rows, read in one wave (src/train/io.ts Rows), and the approvals that wait to become entries.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { AUTO_RULE, type ItemRow } from "../../item/contract.ts";
import type { Rows } from "../../train/io.ts";
import type { Answer, Car, Entry, Job, PrRead, Tip, Train, Verdict } from "../../train/types.ts";
import { freshConfig, loadRepoGuards, loadStageLimits, REPO_SETTINGS, settingKey, type ExpectedCheck } from "../control/index.ts";
import { trainItemRows } from "../item/index.ts";
import { countMerges } from "../merge/index.ts";

/** The newest shape of the rows this code can read. */
export const FORMAT = 1;
const DAY_MS = 24 * 60 * 60_000;
const NOT_READ: Answer<never> = { is: "unknown", why: "not read yet" };
const LIVE_CAR = ["testing", "landing"], LIVE_ENTRY = ["waiting", "riding"];

/** An approval for merge at a commit that no entry stands for. */
export type Candidate = Pick<Entry, "pr" | "sha" | "approval" | "after" | "needsPin">;
export type Loaded = Rows & { engine: string | null; candidates: Candidate[];
  /** The queue rows read, and how many cars of the old train still live. */
  queue: ItemRow[]; oldCars: number;
};

type R = Record<string, any>;
const json = <T>(text: unknown): T => JSON.parse(String(text)) as T;
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

const toEntry = (r: R): Entry => ({
  id: Number(r.id), pr: Number(r.pr), sha: r.sha, seq: Number(r.id), admittedAt: Number(r.admitted_at), approval: { by: r.approved_by, at: Number(r.approved_at), how: r.approved_how },
  needsPin: r.needs_pin, after: json(r.after_prs), state: r.state, carId: r.car_id, cleared: json(r.cleared),
  out: r.out_reason === null ? null : { reason: r.out_reason, evidence: r.out_evidence ?? "", failure: r.out_failure === null ? null : json(r.out_failure) },
});
const toCar = (r: R): Car => ({
  id: r.id, kind: r.kind, parent: r.parent || null, members: json(r.members), tip: { sha: r.tip_sha, tree: r.tip_tree }, createdAt: Number(r.created_at), replaces: r.replaces, on: r.built_on,
  sync: r.sync_sha === null ? null : { sha: r.sync_sha, tree: r.sync_tree }, pin: r.pin, base: { sha: r.base_sha, tree: r.base_tree }, state: r.state, endCause: null,
});
const toVerdict = (r: R): Verdict => ({ sha: r.sha, signature: r.signature, cause: r.cause, entries: json(r.entries), confidence: Number(r.confidence), reason: r.reason, source: r.source, at: Number(r.at) });

/** Null: a newer version of the service wrote the rows. */
export async function load(db: Db, repo: string, now: number): Promise<Loaded | null> {
  const k = queryDb(db).k as any, q = queryDb(db);
  const day = `${new Date(now).toISOString().slice(0, 10)}T00:00:00.000Z`;
  const liveCars = () => k.selectFrom("train_cars").where("train_cars.repo", "=", repo).where("train_cars.state", "in", LIVE_CAR);
  // Nothing older than the oldest live object can speak of one.
  const since = (eb: any) => eb.selectFrom(k.selectFrom("train_entries").select("admitted_at as at").where("repo", "=", repo).where("state", "in", LIVE_ENTRY)
    .unionAll(liveCars().select("created_at as at")).as("o")).select((e: any) => e.fn.coalesce(e.fn.min("o.at"), e.val(now)).as("at"));
  const verdictsOf = () => k.selectFrom("train_verdicts").where("train_verdicts.repo", "=", repo).where("train_verdicts.at", ">=", since);
  // Those thrown out as culprits whose PR has no later entry.
  const isCulprit = (eb: any) => eb.and([eb("e.out_reason", "=", "culprit"), eb.not(eb.exists(eb.selectFrom("train_entries as n").select("n.id").whereRef("n.repo", "=", "e.repo").whereRef("n.pr", "=", "e.pr").whereRef("n.id", ">", "e.id")))]);
  const answered = (eb: any) => eb.or([
    eb("t.branch", "=", 1),
    eb("t.sha", "in", liveCars().select("tip_sha")),
    eb("t.tree", "in", liveCars().select("base_tree")), eb("t.tree", "in", liveCars().select("sync_tree").where("sync_tree", "is not", null)),
    eb("t.sha", "in", verdictsOf().select("train_verdicts.sha")),
    // The commit a culprit went out for: its rerun may still pass.
    eb("t.sha", "in", k.selectFrom("train_entries as e").select(kx.jsonText(db, "e.out_failure", "$.sha").as("sha")).where("e.repo", "=", repo).where("e.out_failure", "is not", null).where(isCulprit)),
  ]);
  const all = (query: any, label: string): Promise<R[]> => q.all(query, { label: `train.${label}` });
  const [state, entries, cars, numbers, tips, verdicts, jobs, waits, outbox, changed, ended, items, config, guards, limits, landed, learned, repos] = await db.together(() => Promise.all([
    all(k.selectFrom("train_state").selectAll().where("repo", "=", repo), "state"),
    all(k.selectFrom("train_entries as e").selectAll().where("e.repo", "=", repo).where((eb: any) => eb.or([
      eb("e.state", "in", LIVE_ENTRY), eb("e.last_car", "in", liveCars().select("train_cars.id")),
      isCulprit(eb),
    ])).orderBy("e.id"), "entries"),
    all(liveCars().selectAll().orderBy("created_at").orderBy("id"), "cars"),
    all(k.selectFrom("merge_batches").select(["id", "train_car"]).where("repo", "=", repo).where((eb: any) => eb.or([eb("state", "in", ["checking", "open"]), eb("train_car", "in", liveCars().select("train_cars.id"))])), "numbers"),
    all(k.selectFrom("train_tips as t").selectAll().where("t.repo", "=", repo).where(answered), "tips"),
    all(verdictsOf().selectAll().orderBy("at"), "verdicts"),
    all(k.selectFrom("train_jobs").selectAll().where("repo", "=", repo).where("requested_at", ">=", since).orderBy("requested_at"), "jobs"),
    all(k.selectFrom("train_waits").selectAll().where("repo", "=", repo), "waits"),
    // A notice older than a month is not told again: its row still stands, and the insert leaves it.
    all(k.selectFrom("train_outbox").selectAll().where("repo", "=", repo).where((eb: any) => eb.or([eb("made_at", ">=", now - 30 * DAY_MS), eb("made_at", ">=", since(eb)), eb("sent_at", "is", null)])).orderBy("made_at"), "outbox"),
    all(k.selectFrom("items as i").select(["i.number", "i.updated_at"]).where("i.repo", "=", repo)
      .where("i.number", "in", k.selectFrom("train_entries").select("pr").where("repo", "=", repo).where("state", "in", LIVE_ENTRY)), "changed"),
    // The entries that ended at the commit their PR is queued at, or rode at.
    all(k.selectFrom("train_entries as e").innerJoin("item_state as s", (j: any) => j.onRef("s.repo", "=", "e.repo").onRef("s.number", "=", "e.pr").on((eb: any) => eb.or([eb("s.merge_head", "=", eb.ref("e.sha")), eb("s.merge_riding", "is not", null)])))
      .select(["e.pr", "e.sha", "e.state", "e.out_reason", "e.ended_at"]).where("e.repo", "=", repo).where("e.state", "in", ["out", "landed"]), "ended"),
    trainItemRows(db, repo),
    freshConfig(db, [settingKey(REPO_SETTINGS.mergeExpected.name, repo)]),
    loadRepoGuards(db, [repo]), loadStageLimits(db, { merge: 2_000 }), countMerges(db, { since: day }),
    all(k.selectFrom("merge_car_checks as c").innerJoin(k.selectFrom("merge_batches as b").select("b.id").where("b.repo", "=", repo).where("b.state", "=", "merged")
      .where((eb: any) => eb.exists(eb.selectFrom("merge_car_checks as h").select("h.name").whereRef("h.batch_id", "=", "b.id"))).orderBy("b.id", "desc").limit(5).as("n"), "n.id", "c.batch_id")
      .select(["c.batch_id", "c.name", "c.role", "c.conclusion", "c.started_at", "c.completed_at", "c.url"]), "learned"),
    all(k.selectFrom("repos").select("default_branch").where("name", "=", repo), "repo"),
  ]));
  const st = state[0];
  if (st && Number(st.format) > FORMAT) return null;
  const every = entries.map(toEntry);
  const lines = cars.map(toCar);
  const held = new Set(lines.flatMap((car) => car.members));
  const isLive = (e: Entry) => e.state === "waiting" || e.state === "riding";
  const live = every.filter(isLive);
  const lastOf = new Map(every.map((e) => [e.pr, e.id]));
  const cfg = config.repo(repo), guard = guards.get(repo), limit = limits.get("merge");
  const counted = limit?.resetAt && limit.resetAt > day ? await countMerges(db, { since: limit.resetAt }) : landed;
  const automaticOff = !(guard?.pipelineOn && guard.merge);
  const train: Train = {
    version: Number(st?.version ?? 0), format: FORMAT, losses: Number(st?.losses ?? 0), branch: repos[0]?.default_branch ?? "main",
    // A switch that is off holds the PRs that only the automatic rule approved. A car carries all its PRs, so the train waits with them.
    paused: !!st?.violation || (automaticOff && live.some((e) => e.approval.how === "rule")),
    // Two runs in flight (design section 12); whether branches must be up to date is GitHub's to say (src/train/loop.ts).
    depth: 2, expected: cfg.mergeExpected.length ? cfg.mergeExpected : learnedChecks(learned), strict: false, dailyLimit: limit?.perDay ?? null,
  };
  const stored = new Map<string, Tip>(tips.map((r) => [r.sha, { sha: r.sha, tree: r.tree, ...json<Pick<Tip, "pull" | "checks" | "conflict" | "behind">>(r.answers) }]));
  // The commits the live cars stand on count too, also before anything was read of them.
  for (const { sha, tree } of lines.flatMap((c) => [c.tip, c.base, ...(c.sync ? [c.sync] : [])]))
    if (!stored.has(sha)) stored.set(sha, { sha, tree, pull: NOT_READ, checks: NOT_READ, conflict: NOT_READ, behind: NOT_READ });
  const rowOf = new Map(items.map((r) => [r.item.number, r]));
  const liveTips = new Set(lines.map((c) => c.tip.sha));
  return {
    repo, train, engine: st?.engine ?? null, violation: st?.violation ?? null, seenHead: st?.seen_head ?? null,
    entries: every.filter((e) => isLive(e) || held.has(e.id)), culprits: every.filter((e) => e.out?.reason === "culprit" && lastOf.get(e.pr) === e.id), cars: lines, tips: [...stored.values()],
    verdicts: verdicts.map(toVerdict),
    jobs: jobs.map((r) => ({ key: r.key, requestedAt: Number(r.requested_at), kind: r.kind, input: json(r.input), result: r.result === null ? null : json(r.result) }) as Job),
    waits: waits.map((r) => ({ what: r.what, firstAt: Number(r.first_at), tries: Number(r.tries), nextAt: Number(r.next_at), toldAt: num(r.told_at), last: r.last === null ? null : json(r.last) })),
    told: outbox.map((r) => r.key), unsent: outbox.filter((r) => r.sent_at === null).map((r) => ({ key: r.key, pr: num(r.pr), body: r.body, sentAt: null })),
    landedToday: counted, leftovers: tips.filter((r) => Number(r.branch) === 1 && !liveTips.has(r.sha)).map((r) => r.sha),
    reads: Object.fromEntries(entries.filter((r) => r.read !== null).map((r) => [Number(r.id), json<PrRead>(r.read)])),
    changed: Object.fromEntries(changed.map((r) => [Number(r.number), Date.parse(r.updated_at)])),
    standing: Object.fromEntries(live.flatMap((e) => { const row = rowOf.get(e.pr); return row ? [[e.id, standingOf(e, row)] as const] : []; })),
    numbers: Object.fromEntries(numbers.filter((r) => r.train_car !== null).map((r) => [r.train_car, Number(r.id)])),
    oldCars: numbers.filter((r) => r.train_car === null).length, queue: items.filter((r) => r.mergeQueued), candidates: candidates(items, live, ended, now),
  };
}

/** What the item core says of the approval an entry stands for. */
function standingOf(e: Entry, row: ItemRow): Rows["standing"][number] {
  const { approved, parked, mergeQueued: queued } = row;
  const later = queued && queued.head !== e.sha ? queued.head : approved?.head && approved.head !== e.sha && Date.parse(approved.at) > e.approval.at ? approved.head : null;
  return { hold: parked && { by: parked.by, note: parked.kind === "hold" ? "on hold" : "in the backlog" }, approval: row.goal === "merge" && approved ? "stands" : "withdrawn", newer: later };
}

/**
 * Approved PRs in the core's merge queue, in the order they were queued, and the approved version of a PR that has newer commits. One that went out at
 * this commit comes back once the core queued it again after that; a hold, a close or a draft may end before the core saw it, so that
 * comes back after half an hour too.
 */
function candidates(items: readonly ItemRow[], live: readonly Entry[], ended: readonly R[], now: number): Candidate[] {
  const at = (r: ItemRow) => (r.mergeQueued ?? r.mergeRiding)!;
  return items.filter((r) => r.kind === "pr" && !r.parked && r.goal === "merge" && r.approved && (r.mergeQueued ?? r.mergeRiding))
    .toSorted((a, b) => at(a).at.localeCompare(at(b).at) || a.item.number - b.item.number)
    .flatMap((r) => {
      const { head: sha, at: queuedAt } = at(r);
      const pr = r.item.number, approved = r.mergeQueued ? r.approved! : r.mergeRiding!.approved;
      if (live.some((e) => e.pr === pr && e.sha === sha)) return [];
      const back = (e: R) => e.state === "out" && (Date.parse(queuedAt) > Number(e.ended_at) || (["held", "closed", "draft"].includes(e.out_reason) && now - Number(e.ended_at) > 30 * 60_000));
      if (!ended.filter((e) => Number(e.pr) === pr && e.sha === sha).every(back)) return [];
      // next() queues a PR only once what it must land after has landed, and its pins are read by the build.
      return [{ pr, sha, approval: { by: approved.login, at: Date.parse(approved.at), how: approved.login === AUTO_RULE ? "rule" : "person" }, after: [], needsPin: null }];
    });
}

/** The checks that succeeded in each of the newest landed cars. One whose app is not known matches none, so an operator has to set the list. */
function learnedChecks(rows: readonly R[]): ExpectedCheck[] {
  const cars = new Set(rows.map((r) => r.batch_id)).size;
  return [...Map.groupBy(rows.filter((r) => r.role !== "optional" && String(r.conclusion).toLowerCase() === "success"), (r) => r.name as string)].flatMap(([name, runs]) => {
    if (runs.length < cars) return [];
    const usualMs = Math.max(60_000, ...runs.map((r) => Date.parse(r.completed_at) - Date.parse(r.started_at)).filter(Number.isFinite));
    return [{ name, app: runs.every((r) => /\/(actions\/)?runs\/\d+/.test(r.url ?? "")) ? "github-actions" : "", usualMs }];
  });
}

/** The numbers of cars just made (merge_batches.id), by car id. */
export async function carNumbers(db: Db, repo: string, ids: readonly string[]): Promise<Record<string, number>> {
  const q = queryDb(db);
  const rows = await q.all((q.k as any).selectFrom("merge_batches").select(["id", "train_car"]).where("repo", "=", repo).where("train_car", "in", ids), { label: "train.carNumbers" }) as R[];
  return Object.fromEntries(rows.map((r) => [r.train_car, Number(r.id)]));
}

/** What the last pass left: the engine it ran, and whether a branch of a car that ended is still there. */
export async function engineState(db: Db, repo: string): Promise<{ engine: string | null; branches: boolean }> {
  const q = queryDb(db);
  const r = await q.get((q.k as any).selectFrom("train_state as s").where("s.repo", "=", repo)
    .select((eb: any) => ["s.engine", eb.selectFrom("train_tips as t").select((e: any) => e.fn.countAll().as("n")).where("t.repo", "=", repo).where("t.branch", "=", 1).as("branches")]), { label: "train.engine" }) as R | undefined;
  return { engine: r?.engine ?? null, branches: Number(r?.branches ?? 0) > 0 };
}

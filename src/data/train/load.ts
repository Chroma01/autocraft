// What the merge train knows from its rows, read in one wave (src/train/io.ts Rows), and the approvals that wait to become entries.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { AUTO_RULE, laterApproval, type ItemRow } from "../../item/contract.ts";
import { learned, type Expected, type Ran } from "../../train/expected.ts";
import type { Rows } from "../../train/io.ts";
import { PERSON_ONLY } from "../../train/told.ts";
import { optionalMatcher } from "../../core/optional-checks.ts";
import type { Answer, Car, Check, Entry, Job, PrRead, Tip, Train, Verdict } from "../../train/types.ts";
import { freshConfig, loadRepoGuards, loadStageLimits, REPO_SETTINGS, settingKey } from "../control/index.ts";
import { trainItemRows } from "../item/index.ts";
import { countMerges } from "../merge/index.ts";

/** The newest shape of the rows this code can read. */
export const FORMAT = 1;
/** The landings a list of checks is proposed from. */
const LANDINGS = 5;
const DAY_MS = 24 * 60 * 60_000;
const NOT_READ: Answer<never> = { is: "unknown", why: "not read yet" };
const LIVE_CAR = ["testing", "landing"], LIVE_ENTRY = ["waiting", "riding"];

/** An approval for merge at a commit that no entry stands for. */
export type Candidate = Pick<Entry, "pr" | "sha" | "approval" | "needsPin">;
export type Loaded = Rows & { engine: string | null; candidates: Candidate[];
  /** The queue rows read, and how many cars of the old train still live. */
  queue: ItemRow[]; oldCars: number;
  /** Events of an earlier step that the item core has not got (deliver). */
  undelivered: boolean;
  /** What the row of each live car in merge_batches says of it, by car id. */
  notes: Record<string, string | null>;
  /** The checks as the last step stored them, as JSON. */
  storedChecks: string | null;
};

type R = Record<string, any>;
const json = <T>(text: unknown): T => JSON.parse(String(text)) as T;
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

const toEntry = (r: R): Entry => ({
  id: Number(r.id), pr: Number(r.pr), sha: r.sha, seq: Number(r.id), admittedAt: Number(r.admitted_at), approval: { by: r.approved_by, at: Number(r.approved_at), how: r.approved_how },
  needsPin: r.needs_pin, state: r.state, carId: r.car_id, rode: r.last_car !== null, cleared: json(r.cleared),
  out: r.out_reason === null ? null : { reason: r.out_reason, evidence: r.out_evidence ?? "", failure: r.out_failure === null ? null : json(r.out_failure) },
});
const toCar = (r: R): Car => ({
  id: r.id, kind: r.kind, parent: r.parent || null, members: json(r.members), tip: { sha: r.tip_sha, tree: r.tip_tree }, createdAt: Number(r.created_at), replaces: r.replaces, on: r.built_on,
  sync: r.sync_sha === null ? null : { sha: r.sync_sha, tree: r.sync_tree }, pin: r.pin, base: { sha: r.base_sha, tree: r.base_tree }, state: r.state, endCause: null,
});
const toTip = (r: R): Tip => ({ sha: r.sha, tree: r.tree, ...json<Pick<Tip, "pull" | "checks" | "conflict" | "behind">>(r.answers) });
const toVerdict = (r: R): Verdict => ({ sha: r.sha, signature: r.signature, cause: r.cause, entries: json(r.entries), confidence: Number(r.confidence), reason: r.reason, source: r.source, at: Number(r.at) });

/** Cars under one car: more than any line is long. */
const LINE_MAX = 20;
/**
 * The newest car with this commit, whether or not it still runs, with those below it that have not landed, the entries of all of them and
 * what is known of their commits and of the default branch's under them. Null: no car had it. At most 2 round trips.
 */
export async function loadCar(db: Db, repo: string, sha: string): Promise<{ cars: Car[]; entries: Entry[]; tips: Tip[] } | null> {
  const k = queryDb(db).k as any, q = queryDb(db);
  const rows: R[] = await q.all(k.withRecursive("line", (c: any) => c.selectFrom("train_cars").selectAll().select(kx.literal(1).as("depth"))
    .where("repo", "=", repo).where("id", "=", c.selectFrom("train_cars").select("id").where("repo", "=", repo).where("tip_sha", "=", sha).where("kind", "=", "train").orderBy("created_at", "desc").limit(1))
    .unionAll(c.selectFrom("train_cars as below").innerJoin("line", (j: any) => j.onRef("below.id", "=", "line.parent").onRef("below.repo", "=", "line.repo")).selectAll("below").select((eb: any) => eb("line.depth", "+", kx.literal(1)).as("depth"))
      .where("below.state", "<>", "landed").where("line.depth", "<", LINE_MAX)))
    .selectFrom("line").selectAll().orderBy("depth", "desc"), { label: "train.goneCar" });
  if (!rows.length) return null;
  const cars = rows.map(toCar), trees = cars.flatMap(({ base, sync }) => [base.tree, ...(sync ? [sync.tree] : [])]);
  const [entries, tips] = await db.together(() => Promise.all([
    q.all(k.selectFrom("train_entries").selectAll().where("repo", "=", repo).where(kx.inList(db, "id", cars.flatMap(({ members }) => members), "bigint")).orderBy("id"), { label: "train.goneEntries" }) as Promise<R[]>,
    q.all(k.selectFrom("train_tips").selectAll().where("repo", "=", repo).where((eb: any) => eb.or([kx.inList(db, "sha", cars.map(({ tip }) => tip.sha)), kx.inList(db, "tree", trees)])), { label: "train.goneTips" }) as Promise<R[]>,
  ]));
  return { cars, entries: entries.map(toEntry), tips: tips.map(toTip) };
}

/** Null: a newer version of the service wrote the rows. */
export async function load(db: Db, repo: string, now: number): Promise<Loaded | null> {
  const k = queryDb(db).k as any, q = queryDb(db);
  const day = `${new Date(now).toISOString().slice(0, 10)}T00:00:00.000Z`;
  const liveCars = () => k.selectFrom("train_cars").where("train_cars.repo", "=", repo).where("train_cars.state", "in", LIVE_CAR);
  // Nothing older than the oldest live object can speak of one.
  const since = (eb: any) => eb.selectFrom(k.selectFrom("train_entries").select("admitted_at as at").where("repo", "=", repo).where("state", "in", LIVE_ENTRY)
    .unionAll(liveCars().select("created_at as at")).as("o")).select((e: any) => e.fn.coalesce(e.fn.min("o.at"), e.val(now)).as("at"));
  const verdictsOf = () => k.selectFrom("train_verdicts").where("train_verdicts.repo", "=", repo).where("train_verdicts.at", ">=", since);
  // Those thrown out as culprits in the last week whose PR has no later entry.
  const isCulprit = (eb: any) => eb.and([eb("e.out_reason", "=", "culprit"), eb("e.ended_at", ">=", now - 7 * DAY_MS), eb.not(eb.exists(eb.selectFrom("train_entries as n").select("n.id").whereRef("n.repo", "=", "e.repo").whereRef("n.pr", "=", "e.pr").whereRef("n.id", ">", "e.id")))]);
  // The commits that those culprits went out for.
  const culpritShas = () => k.selectFrom("train_entries as e").select(kx.jsonText(db, "e.out_failure", "$.sha").as("sha")).where("e.repo", "=", repo).where("e.out_failure", "is not", null).where(isCulprit);
  const answered = (eb: any) => eb.or([
    eb("t.branch", "=", 1),
    eb("t.sha", "in", liveCars().select("tip_sha")),
    eb("t.tree", "in", liveCars().select("base_tree")), eb("t.tree", "in", liveCars().select("sync_tree").where("sync_tree", "is not", null)),
    // The head tells whether a failure that a car would be passed over is still there.
    eb("t.sha", "in", k.selectFrom("train_state").select("seen_head").where("repo", "=", repo).where("seen_head", "is not", null)),
    eb("t.sha", "in", verdictsOf().select("train_verdicts.sha")),
    // The commit a culprit went out for: its rerun may still pass.
    eb("t.sha", "in", culpritShas()),
  ]);
  const carPrs = () => k.selectFrom("merge_batches").select("pr_number").where("repo", "=", repo).where("train_car", "is not", null).where("pr_number", "is not", null);
  // The pull request of an entry that a car of one was to land at its own commit has that check too, and is in no row as a car's (isDirect).
  const entryAt = (eb: any) => eb.selectFrom("train_entries as e").select(eb.lit(1).as("one")).where("e.repo", "=", repo).whereRef("e.pr", "=", "merge_checks.number").whereRef("e.sha", "=", "merge_checks.head");
  const isOwnPr = (eb: any) => eb.and([eb.exists(entryAt(eb).innerJoin("train_cars as c", (j: any) => j.onRef("c.repo", "=", "e.repo").onRef("c.tip_sha", "=", "e.sha"))), eb.not(eb.exists(entryAt(eb).where("e.state", "=", "landed")))]);
  const all = (query: any, label: string): Promise<R[]> => q.all(query, { label: `train.${label}` });
  const [state, entries, cars, numbers, tips, verdicts, jobs, waits, outbox, changed, ended, items, config, guards, limits, landed, repos, told, successes] = await db.together(() => Promise.all([
    all(k.selectFrom("train_state").selectAll().where("repo", "=", repo), "state"),
    all(k.selectFrom("train_entries as e").selectAll().where("e.repo", "=", repo).where((eb: any) => eb.or([
      eb("e.state", "in", LIVE_ENTRY), eb("e.last_car", "in", liveCars().select("train_cars.id")),
      isCulprit(eb),
    ])).orderBy("e.id"), "entries"),
    all(liveCars().selectAll().orderBy("created_at").orderBy("id"), "cars"),
    all(k.selectFrom("merge_batches").select(["id", "train_car", "summary"]).where("repo", "=", repo).where((eb: any) => eb.or([eb("state", "in", ["checking", "open"]), eb("train_car", "in", liveCars().select("train_cars.id"))])), "numbers"),
    all(k.selectFrom("train_tips as t").selectAll().where("t.repo", "=", repo).where(answered), "tips"),
    all(verdictsOf().selectAll().orderBy("at"), "verdicts"),
    all(k.selectFrom("train_jobs").selectAll().where("repo", "=", repo).where((eb: any) => eb.or([
      // Every job about a live entry or a live car was asked for after it. Older ones count too: when a failure was first seen in the
      // last day, and what a commit that a live car stands on came to when it was tested alone.
      eb("requested_at", ">=", since(eb)), eb.and([eb("kind", "=", "diagnosis"), eb("requested_at", ">=", now - DAY_MS)]),
      // The read of a red car goes on when the car is gone (src/train/car-read.ts).
      eb.and([eb("kind", "in", ["car read", "line look"]), eb("result", "is", null), eb("requested_at", ">=", now - DAY_MS)]),
      // The read of a commit that a culprit went out for says from when its rerun could start (readWaitEnd), however old it is.
      eb.and([eb("kind", "=", "car read"), eb("result", "is not", null), eb(kx.jsonText(db, "input", "$.sha"), "in", culpritShas())]),
      eb.and([eb("kind", "=", "build"), eb("result", "is not", null), eb(kx.jsonNum(db, "input", "$.probe"), "is not", null), eb.or([
        eb(kx.jsonText(db, "input", "$.on"), "in", liveCars().select("base_sha")), eb(kx.jsonText(db, "input", "$.on"), "in", liveCars().select("sync_sha").where("sync_sha", "is not", null)),
      ])]),
      // What an ended look at the line said is of no use to a step, and there may be many (line-look.ts has what the rule needs).
    ])).where((eb: any) => eb.or([eb("kind", "<>", "line look"), eb("result", "is", null)])).orderBy("requested_at"), "jobs"),
    all(k.selectFrom("train_waits").selectAll().where("repo", "=", repo), "waits"),
    // A notice older than a month is not told again: its row still stands, and the insert leaves it.
    all(k.selectFrom("train_outbox").selectAll().where("repo", "=", repo).where((eb: any) => eb.or([eb("made_at", ">=", now - 30 * DAY_MS), eb("made_at", ">=", since(eb)), eb("sent_at", "is", null)])).orderBy("made_at"), "outbox"),
    all(k.selectFrom("items as i").select(["i.number", "i.updated_at"]).where("i.repo", "=", repo)
      .where("i.number", "in", k.selectFrom("train_entries").select("pr").where("repo", "=", repo).where("state", "in", LIVE_ENTRY)), "changed"),
    // The entries that ended at the commit their PR is queued at.
    all(k.selectFrom("train_entries as e").innerJoin("item_state as s", (j: any) => j.onRef("s.repo", "=", "e.repo").onRef("s.number", "=", "e.pr").onRef("s.merge_head", "=", "e.sha"))
      .select(["e.pr", "e.sha", "e.state", "e.out_reason", "e.out_evidence", "e.ended_at"]).where("e.repo", "=", repo).where("e.state", "in", ["out", "landed"]), "ended"),
    trainItemRows(db, repo),
    freshConfig(db, [settingKey(REPO_SETTINGS.mergeExpected.name, repo), settingKey(REPO_SETTINGS.mergeCarCheck.name, repo), settingKey(REPO_SETTINGS.mergeCarRead.name, repo), settingKey(REPO_SETTINGS.mergeLineLook.name, repo)]),
    loadRepoGuards(db, [repo]), loadStageLimits(db, { merge: 2_000 }), countMerges(db, { since: day }),
    all(k.selectFrom("repos").select("default_branch").where("name", "=", repo), "repo"),
    all(k.selectFrom("train_told").select("version").where("repo", "=", repo).limit(1), "told"),
    // Several cars may have had one PR: a car that is made anew keeps the PR of its commit.
    all(k.selectFrom("merge_checks").select(["number", "head"]).where("repo", "=", repo).where("status", "=", "success").where("final", "=", 0)
      .where((eb: any) => eb.or([eb.and([eb("number", "in", carPrs()), eb("number", "not in", carPrs().where("state", "=", "merged"))]), isOwnPr(eb)])), "successes"),
  ]));
  const st = state[0];
  if (st && Number(st.format) > FORMAT) return null;
  const every = entries.map(toEntry);
  const lines = cars.map(toCar);
  const held = new Set(lines.flatMap((car) => car.members));
  const isLive = (e: Entry) => e.state === "waiting" || e.state === "riding";
  const live = every.filter(isLive);
  const lastOf = new Map(every.map((e) => [e.pr, e.id]));
  const guard = guards.get(repo), limit = limits.get("merge");
  const counted = limit?.resetAt && limit.resetAt > day ? await countMerges(db, { since: limit.resetAt }) : landed;
  const automaticOff = !guard?.merge;
  const stored = new Map<string, Tip>(tips.map((r) => [r.sha, toTip(r)]));
  const { mergeCarCheck: carCheck, mergeCarRead: carRead, mergeLineLook: lineLook } = config.repo(repo);
  const expected: Expected = { checks: config.repo(repo).mergeExpected, required: st?.checks ? json<Expected>(st.checks).required : null };
  const train: Train = {
    version: Number(st?.version ?? 0), format: FORMAT, losses: Number(st?.losses ?? 0), branch: repos[0]?.default_branch ?? "main",
    // The pipeline off is a pause: nothing lands, and nobody goes out for it.
    paused: !!st?.violation || !guard?.pipelineOn,
    // Three runs in flight: with a backlog, simulated days land about a fifth more than with two, for a fifth more runs per PR. Whether branches must be up to date is GitHub's to say (src/train/loop.ts).
    // PRs that pass alone can break each other, and each such pair costs its car a run: the more PRs, the more pairs.
    depth: 3, carSize: 25, expected: expected.checks, strict: { is: "unknown", why: "not read yet" }, dailyLimit: limit?.perDay ?? null,
    ...(carCheck === "off" ? {} : { carCheck }), ...(carRead === "off" ? {} : { carRead }), ...(lineLook === "off" ? {} : { lineLook }),
  };
  // The commits the live cars stand on count too, also before anything was read of them.
  for (const { sha, tree } of lines.flatMap((c) => [c.tip, c.base, ...(c.sync ? [c.sync] : [])]))
    if (!stored.has(sha)) stored.set(sha, { sha, tree, pull: NOT_READ, checks: NOT_READ, conflict: NOT_READ, behind: NOT_READ });
  const rowOf = new Map(items.map((r) => [r.item.number, r]));
  const standing = Object.fromEntries(live.flatMap((e) => { const row = rowOf.get(e.pr); return row ? [[e.id, standingOf(e, row, automaticOff)] as const] : []; }));
  const liveTips = new Set(lines.map((c) => c.tip.sha));
  return {
    repo, train, engine: st?.engine ?? null, violation: st?.violation ?? null, seenHead: st?.seen_head ?? null,
    entries: every.filter((e) => isLive(e) || held.has(e.id)), weights: Object.fromEntries(items.map((r) => [r.item.number, r.weight])), culprits: every.filter((e) => e.out?.reason === "culprit" && lastOf.get(e.pr) === e.id), cars: lines, tips: [...stored.values()],
    verdicts: verdicts.map(toVerdict),
    jobs: jobs.map((r) => ({ key: r.key, requestedAt: Number(r.requested_at), kind: r.kind, input: json(r.input), result: r.result === null ? null : json(r.result) }) as Job),
    waits: waits.map((r) => ({ what: r.what, firstAt: Number(r.first_at), tries: Number(r.tries), nextAt: Number(r.next_at), toldAt: num(r.told_at), last: r.last === null ? null : json(r.last) })),
    told: outbox.map((r) => r.key), unsent: outbox.filter((r) => r.sent_at === null).map((r) => ({ key: r.key, pr: num(r.pr), body: r.body, sentAt: null })),
    successes: successes.map((r) => ({ number: Number(r.number), head: r.head })),
    landedToday: counted, leftovers: tips.filter((r) => Number(r.branch) === 1 && !liveTips.has(r.sha)).map((r) => r.sha),
    reads: Object.fromEntries(entries.filter((r) => r.read !== null).flatMap((r) => { const read = asItStands(json<PrRead>(r.read), standing[Number(r.id)]); return read ? [[Number(r.id), read]] : []; })),
    changed: Object.fromEntries(changed.map((r) => [Number(r.number), Date.parse(r.updated_at)])),
    standing, expected, undelivered: told.length > 0, storedChecks: st?.checks ?? null,
    numbers: Object.fromEntries(numbers.filter((r) => r.train_car !== null).map((r) => [r.train_car, Number(r.id)])),
    notes: Object.fromEntries(numbers.filter((r) => r.train_car !== null).map((r) => [r.train_car, r.summary])),
    oldCars: numbers.filter((r) => r.train_car === null).length, queue: items.filter((r) => r.mergeQueued), candidates: candidates(items, live, ended, automaticOff),
  };
}

/** The hold of a PR that only the automatic rule approved, while the repo's Merge switch is off. */
export const MERGE_OFF = { by: "the Merge switch", note: "Merge is off" };

/** What the item core says of the approval an entry stands for. */
function standingOf(e: Entry, row: ItemRow, automaticOff: boolean): Rows["standing"][number] {
  const { approved, parked } = row;
  // A switch that is off holds the PRs that only the automatic rule approved. The core queues them again once it is on.
  const off = automaticOff && e.approval.how === "rule" ? MERGE_OFF : null;
  return { hold: off ?? (parked && { by: parked.by, note: parked.kind === "hold" ? "on hold" : "in the backlog" }), approval: row.goal === "merge" && approved ? "stands" : "withdrawn", newer: laterApproval(row, e.sha, e.approval.at) };
}

/** A stored read with what the item says now, which GitHub does not know. Null: a newer approval has to be compared first. */
function asItStands(read: PrRead, now: Rows["standing"][number] | undefined): PrRead | null {
  if (!now) return read;
  if ((read.newerApproval?.sha ?? null) !== now.newer) return null;
  return { ...read, hold: now.hold, approval: now.approval === "stands" && read.approval === "approver lost access" ? read.approval : now.approval };
}

/**
 * Approved PRs in the core's merge queue, in the order they were queued. One that went out at this commit comes back only once the core
 * queued it again after that, so nothing returns that the core has not decided anew.
 */
function candidates(items: readonly ItemRow[], live: readonly Entry[], ended: readonly R[], automaticOff: boolean): Candidate[] {
  return items.filter((r) => r.kind === "pr" && !r.parked && r.goal === "merge" && r.approved && r.mergeQueued)
    .toSorted((a, b) => a.mergeQueued!.at.localeCompare(b.mergeQueued!.at) || a.item.number - b.item.number)
    .flatMap((r) => {
      const { head: sha, at: queuedAt } = r.mergeQueued!, approved = r.approved!;
      const pr = r.item.number;
      if (live.some((e) => e.pr === pr && e.sha === sha)) return [];
      if (automaticOff && approved.login === AUTO_RULE) return [];
      // A conflict that only a person may resolve is there again at the same commit, whatever the core did: it takes a new approval.
      const back = (e: R) => e.state === "out" && Date.parse(isPersonOnly(e) ? approved.at : queuedAt) > Number(e.ended_at);
      if (!ended.filter((e) => Number(e.pr) === pr && e.sha === sha).every(back)) return [];
      // next() queues a PR only once what it must land after has landed, and its pins are read by the build.
      return [{ pr, sha, approval: { by: approved.login, at: Date.parse(approved.at), how: approved.login === AUTO_RULE ? "rule" : "person" }, needsPin: null }];
    });
}

const isPersonOnly = (e: R): boolean => e.out_reason === "conflict" && PERSON_ONLY.test(e.out_evidence ?? "");

type Landing = { at: number; checks: Ran[] };
const span = (from: unknown, to: unknown): number | null => { const ms = Date.parse(String(to)) - Date.parse(String(from)); return Number.isFinite(ms) ? ms : null; };

/** Landings of the old train: its checks have no app, which their address tells. A commit status has none. */
const oldLandings = (rows: readonly R[]): Landing[] => [...Map.groupBy(rows, (r) => r.batch_id).values()].map((checks) => ({
  at: Date.parse(checks[0]!.updated_at),
  checks: checks.map((r) => ({
    name: r.name, app: /\/(actions\/)?runs\/\d+/.test(r.url ?? "") ? "github-actions" : "", ran: ["success", "failure"].includes(String(r.conclusion).toLowerCase()), ms: span(r.started_at, r.completed_at),
  })),
}));
const newLanding = (r: R): Landing => {
  const checks = json<{ checks: Answer<Check[]> }>(r.answers).checks;
  return { at: Number(r.ended_at), checks: (checks.is === "known" ? checks.value : []).map(({ name, app, attempts }) => {
    const last = attempts.findLast((a) => a.state === "success" || a.state === "failed");
    return { name, app, ran: !!last, ms: last?.startedAt && last.endedAt ? last.endedAt - last.startedAt : null };
  }) };
};

/** What an operator may set as the list: the checks that the newest landed cars of either train ran. */
export async function proposedChecks(db: Db, repo: string): Promise<Train["expected"]> {
  const q = queryDb(db), k = q.k as any;
  const all = (query: any, label: string): Promise<R[]> => q.all(query, { label: `train.${label}` });
  const [oldRuns, newRuns, config] = await db.together(() => Promise.all([
    all(k.selectFrom("merge_car_checks as c").innerJoin(k.selectFrom("merge_batches as b").select(["b.id", "b.updated_at"]).where("b.repo", "=", repo).where("b.state", "=", "merged")
      .where((eb: any) => eb.not(eb.exists(eb.selectFrom("merge_batches as u").select("u.id").whereRef("u.below_id", "=", "b.id").where("u.state", "=", "merged").whereRef("u.updated_at", "=", "b.updated_at"))))
      .where((eb: any) => eb.exists(eb.selectFrom("merge_car_checks as h").select("h.name").whereRef("h.batch_id", "=", "b.id"))).orderBy("b.id", "desc").limit(LANDINGS).as("n"), "n.id", "c.batch_id")
      .select(["c.batch_id", "n.updated_at", "c.name", "c.role", "c.conclusion", "c.started_at", "c.completed_at", "c.url"]), "oldRuns"),
    // Of cars that landed together only the highest was tested to the end.
    all(k.selectFrom("train_cars as c").innerJoin("train_tips as t", (j: any) => j.onRef("t.repo", "=", "c.repo").onRef("t.sha", "=", "c.tip_sha")).select(["c.ended_at", "t.answers"])
      .where("c.repo", "=", repo).where("c.state", "=", "landed").where((eb: any) => eb.not(eb.exists(eb.selectFrom("train_cars as u").select("u.id").whereRef("u.repo", "=", "c.repo")
        .whereRef("u.parent", "=", "c.id").where("u.state", "=", "landed").whereRef("u.ended_at", "=", "c.ended_at"))))
      // What ran for a contributor's pull request is not what a car runs.
      .where((eb: any) => eb.not(eb.exists(eb.selectFrom("train_entries as e").select("e.id").whereRef("e.repo", "=", "c.repo").whereRef("e.last_car", "=", "c.id").whereRef("e.sha", "=", "c.tip_sha")))).orderBy("c.ended_at", "desc").limit(LANDINGS), "newRuns"),
    freshConfig(db, [settingKey(REPO_SETTINGS.optionalChecks.name, repo)]),
  ]));
  const landings = [...oldLandings(oldRuns), ...newRuns.map(newLanding)].filter((l) => l.checks.length).toSorted((a, b) => b.at - a.at).slice(0, LANDINGS);
  return learned(landings.map((l) => l.checks), optionalMatcher(config.repo(repo).optionalChecks));
}

/** The numbers (merge_batches.id) of the cars that the undelivered rows made, by car id. */
export async function toldNumbers(db: Db, repo: string): Promise<Record<string, number>> {
  const q = queryDb(db), k = q.k as any;
  const rows = await q.all(k.selectFrom("merge_batches").select(["id", "train_car"]).where("repo", "=", repo).where("train_car", "in",
    k.selectFrom(["train_told as t", kx.jsonEach(db, kx.jsonText(db, "t.body", "$.made"), "m")]).select("m.value").where("t.repo", "=", repo)), { label: "train.toldNumbers" }) as R[];
  return Object.fromEntries(rows.map((r) => [r.train_car, Number(r.id)]));
}

/** What the last pass left: the engine it ran, and whether a branch of a car that ended is still there. */
export async function engineState(db: Db, repo: string): Promise<{ engine: string | null; branches: boolean }> {
  const q = queryDb(db);
  const r = await q.get((q.k as any).selectFrom("train_state as s").where("s.repo", "=", repo)
    .select((eb: any) => ["s.engine", eb.selectFrom("train_tips as t").select((e: any) => e.fn.countAll().as("n")).where("t.repo", "=", repo).where("t.branch", "=", 1).as("branches")]), { label: "train.engine" }) as R | undefined;
  return { engine: r?.engine ?? null, branches: Number(r?.branches ?? 0) > 0 };
}

// The merge train's writes: each is one batch, in one round trip, that raises the repo's version. A guarded batch names the version it
// read: when another step wrote since, the check on train_state.version refuses all of it.
//
// Each car also has a row in merge_batches (train_car), with its PRs: there the item core, the queue page, the intake and the counts
// read cars. Those rows only show; nothing of the train reads them back but their number.
import type { BatchResult, Db } from "../../db/index.ts";
import { itemDomain, mergeDomain } from "../../db/domains.ts";
import { queryDb } from "../../db/query-db.ts";
import type { Result, Rows, Store } from "../../train/io.ts";
import { tried, unanswered } from "../../train/retry.ts";
import type { Built, Tip, Verdict, Wait } from "../../train/types.ts";
import { numbered, type Told } from "../../train/told.ts";
import { carChanged } from "../../item/contract.ts";
import { addInbox } from "../item/index.ts";
import { carsLanded } from "../merge/index.ts";
import { ACTIVE, carStatements, iso, LIVE, maker, the, UNREAD, type Query } from "./cars.ts";
import { type Candidate, FORMAT, load, toldNumbers } from "./load.ts";

const RUN = "merge-train";
const those = <I extends Result["is"]>(results: readonly Result[], kind: I) => results.filter((r): r is Extract<Result, { is: I }> => r.is === kind);

/** `version` null: whatever the version is, for facts that hold in any case. Null: another step was first. */
async function write(db: Db, repo: string, version: number | null, qs: Query[], prs: readonly number[] = [], losses: number | null = null): Promise<BatchResult[] | null> {
  const { k } = queryDb(db) as any;
  const next = (eb: any) => (version === null ? eb("version", "+", 1) : eb.case().when("version", "=", version).then(eb("version", "+", 1)).else(-1).end());
  const guard = k.updateTable("train_state").set((eb: any) => ({ version: next(eb), format: FORMAT, ...(losses === null ? {} : { losses }) })).where("repo", "=", repo);
  try {
    return (await queryDb(db).batch([guard, ...qs], { locks: [mergeDomain(repo), ...prs.map((number) => itemDomain({ repo, number }))] })).slice(1);
  } catch (e) {
    if (/train_state_version_check|CHECK constraint failed: version/.test(e instanceof Error ? e.message : String(e))) return null;
    throw e;
  }
}

/** Makes or changes the repo's row for an engine; an operator who sets the engine again also ends a violation. */
export async function setEngine(db: Db, repo: string, engine: "old" | "shadow" | "new", now: number): Promise<void> {
  const { k } = queryDb(db) as any;
  await queryDb(db).batch([k.insertInto("train_state").values({ repo, version: 1, format: FORMAT, losses: 0, engine, started_at: now })
    .onConflict((oc: any) => oc.column("repo").doUpdateSet((eb: any) => ({ engine, format: FORMAT, started_at: now, violation: null, version: eb("train_state.version", "+", 1) })))], { locks: [mergeDomain(repo)] });
}

/** Approvals become entries, in the given order. The next load has them. */
export async function admit(db: Db, rows: Rows, candidates: readonly Candidate[], now: number): Promise<boolean> {
  const { insert } = maker(db, rows.repo);
  return await write(db, rows.repo, rows.train.version, candidates.flatMap((c) => insert("train_entries", [{
    pr: c.pr, sha: c.sha, admitted_at: now, approved_by: c.approval.by, approved_at: c.approval.at, approved_how: c.approval.how, needs_pin: c.needsPin, state: "waiting",
  }], { pr: "bigint", sha: "text", admitted_at: "bigint", approved_by: "text", approved_at: "bigint", approved_how: "text", needs_pin: "text", state: "text" }))) !== null;
}

/** The new train no longer runs the repo: its cars end, and its approvals go back to being approvals, which the core still has. */
export async function retireAll(db: Db, rows: Rows, now: number, told: Told): Promise<boolean> {
  const { k } = maker(db, rows.repo);
  return await write(db, rows.repo, rows.train.version, [
    k.updateTable("train_cars").set({ state: "retired", end_cause: "switched off", ended_at: now }).where("repo", "=", rows.repo).where("state", "in", ["testing", "landing"]),
    k.deleteFrom("train_entries").where("repo", "=", rows.repo).where("state", "in", LIVE),
    k.updateTable("merge_batches").set({ state: "superseded", summary: "The merge engine was switched", rebuild_reason: "cutover", updated_at: iso(now) }).where("repo", "=", rows.repo).where("train_car", "is not", null).where("state", "in", ACTIVE),
    ...toldRow(db, rows, told, now),
  ], [], 0) !== null;
}


/** What the item core is to hear, written with what it tells. */
const toldRow = (db: Db, rows: Rows, told: Told | undefined, at: number): Query[] => (told && (told.events.length || told.cars.length)
  ? [(queryDb(db).k as any).insertInto("train_told").values({ repo: rows.repo, version: rows.train.version, body: JSON.stringify({ ...told, at }) })] : []);

/**
 * Puts what earlier writes tell into the item core's inbox, which tries each event until the reducer took it. The rows leave in the same
 * write, so a kill loses none. It re-checks the items of a car that changed too. 2 round trips.
 */
export async function deliver(db: Db, repo: string, now: number): Promise<void> {
  const q = queryDb(db), k = q.k as any;
  await db.write(async () => {
    const [rows, numbers] = await Promise.all([
      q.all(k.selectFrom("train_told").select(["version", "body"]).where("repo", "=", repo).orderBy("version")) as Promise<{ version: number; body: string }[]>,
      toldNumbers(db, repo),
    ]);
    if (!rows.length) return;
    const told = rows.map((r) => JSON.parse(r.body) as Told & { at: number }).map((t) => ({ ...numbered(t, numbers), at: iso(t.at) }));
    // With the time of the step, an event told twice is one to the inbox.
    await addInbox(db, told.flatMap((t) => [
      ...t.events.map((event) => ({ item: event.item, at: t.at, kind: "merge-event" as const, event })), ...t.cars.map((c) => carChanged(repo, c.car, c.change, t.at)),
    ]), iso(now), iso(now));
    const gone = k.deleteFrom("train_told").where("repo", "=", repo).where("version", "in", rows.map((r) => Number(r.version)));
    await (q.defers() ? q.defer(gone) : q.run(gone));
  }, { locks: [mergeDomain(repo)], pipeline: true });
}

const EJECTED_BY = { model: "model", elimination: "split", probe: "split", check: "trace" } as const;

async function intents(db: Db, rows: Rows, actions: Parameters<Store["intents"]>[2], now: number, told?: Told, seen: readonly Result[] = []): Promise<boolean> {
  const m = maker(db, rows.repo);
  const { k, insert, update } = m, { repo } = rows;
  const entry = new Map([...rows.entries, ...rows.culprits].map((e) => [e.id, e]));
  const outs = the(actions, "out"), outside = the(actions, "landed outside"), landed = the(actions, "landed").flatMap((a) => a.cars);
  const gone = new Set([...outs, ...outside].map((a) => a.entry));
  const landedCars = rows.cars.filter((c) => landed.includes(c.id));
  // Who landed with these cars. A PR with newer commits stays open, so it is not recorded as merged.
  const riders = landedCars.map((c) => ({ car: c.id, members: c.members.flatMap((id) => { const e = entry.get(id); return e?.state === "riding" && !gone.has(id) ? [e] : []; }) }));
  const staysOpen = (id: number) => { const read = rows.reads[id]; return !!read && read.state !== "merged" && read.head !== entry.get(id)!.sha; };
  const numbered = riders.flatMap((r) => (rows.numbers[r.car] === undefined ? [] : [{ car: rows.numbers[r.car]!, members: r.members }]));
  const landing = numbered.length ? carsLanded(db, {
    repo, at: iso(now), mainSha: landedCars.at(-1)!.tip.sha, runId: RUN, by: "merge",
    cars: numbered.map((r) => ({ car: r.car, members: r.members.filter((e) => !staysOpen(e.id)).map((e) => ({ number: e.pr, head: e.sha })) })),
    versions: numbered.flatMap((r) => r.members.filter((e) => staysOpen(e.id)).map((e) => ({ car: r.car, number: e.pr, head: e.sha, now: rows.reads[e.id]!.head }))),
  }) : null;
  const landedIds = [...riders.flatMap((r) => r.members.map((e) => e.id)), ...outside.map((a) => a.entry)];
  const again = the(actions, "admit again").flatMap((a) => { const e = entry.get(a.culprit); return e ? [{ e, cleared: a.cleared }] : []; });
  // Each action with a wait of its own is one try of it.
  const waits = new Map(rows.waits.map((w) => [w.what, w]));
  const tries = [...new Set(actions.flatMap((a) => ("wait" in a && a.wait !== null && a.do !== "answered" && a.do !== "tell" ? [a.wait] : [])))].map((what) => tried(waits.get(what), what, now));
  const tells = the(actions, "tell");
  const losses = the(actions, "cars").reduce((n, a) => n + a.losses, 0);
  const own: Query[] = [
    ...update("train_entries", "id", outs.map((a) => ({ key: a.entry, reason: a.exit.reason, evidence: a.exit.evidence, failure: a.exit.failure && JSON.stringify(a.exit.failure) })),
      { key: "bigint", reason: "text", evidence: "text", failure: "text" },
      (eb) => ({ state: "out", car_id: null, out_reason: eb.ref("v.reason"), out_evidence: eb.ref("v.evidence"), out_failure: eb.ref("v.failure"), ended_at: now }), (q) => q.where("train_entries.state", "in", LIVE)),
    ...update("train_entries", "id", landedIds.map((key) => ({ key })), { key: "bigint" }, () => ({ state: "landed", car_id: null, ended_at: now }), (q) => q.where("train_entries.state", "in", LIVE)),
    ...update("train_cars", "id", landed.map((key) => ({ key })), { key: "text" }, () => ({ state: "landed", ended_at: now })),
    ...carStatements(m, rows, actions, now),
    // The item core reads who was thrown out of which car here, and starts the PR's fix.
    ...insert("merge_ejections", outs.flatMap((a) => { const e = entry.get(a.entry); return e && a.exit.failure ? [{ number: e.pr, head: e.sha, batch_id: rows.numbers[e.carId ?? ""] ?? null, at: iso(now), source: EJECTED_BY[a.exit.failure.source], reason: a.exit.evidence.split("\n").at(-1)!.slice(0, 300) }] : []; }),
      { number: "bigint", head: "text", batch_id: "bigint", at: "text", source: "text", reason: "text" }),
    ...again.flatMap(({ e, cleared }) => [
      ...insert("train_entries", [{ pr: e.pr, sha: e.sha, admitted_at: now, approved_by: e.approval.by, approved_at: e.approval.at, approved_how: e.approval.how, needs_pin: e.needsPin, state: "waiting", cleared: JSON.stringify(cleared) }],
        { pr: "bigint", sha: "text", admitted_at: "bigint", approved_by: "text", approved_at: "bigint", approved_how: "text", needs_pin: "text", state: "text", cleared: "text" }),
      k.updateTable("merge_ejections").set({ outcome: "wrong" }).where("repo", "=", repo).where("number", "=", e.pr).where("head", "=", e.sha).where("outcome", "is", null),
    ]),
    ...insert("train_jobs", the(actions, "job").map(({ job }) => ({ key: job.key, kind: job.kind, input: JSON.stringify(job.input), requested_at: job.requestedAt })), { key: "text", kind: "text", input: "text", requested_at: "bigint" },
      (oc) => oc.columns(["repo", "key"]).doUpdateSet((eb: any) => ({ requested_at: eb.ref("excluded.requested_at") }))),
    ...verdictRows(m, the(actions, "verdict").map((a) => a.verdict)),
    ...insert("train_outbox", tells.map(({ row }) => ({ key: row.key, pr: row.pr, body: row.body, made_at: now })), { key: "text", pr: "bigint", body: "text", made_at: "bigint" }),
    ...waitRows(m, tries),
    ...update("train_waits", "what", tells.flatMap((a) => (a.wait === null ? [] : [{ key: a.wait }])), { key: "text" }, () => ({ told_at: now })),
    ...waitsEnded(m, the(actions, "answered").map((a) => a.wait)),
    ...toldRow(db, rows, told, now),
  ];
  const { durable, read } = resultStatements(m, rows, seen, now);
  const done = await write(db, repo, rows.train.version, [...own, ...(landing?.write.statements ?? []), ...durable, ...read], numbered.flatMap((r) => r.members.map((e) => e.pr)), landed.length ? 0 : rows.train.losses + losses);
  if (!done) return false;
  if (landing) {
    landing.write.done?.(done.slice(own.length, own.length + landing.write.statements.length));
    await landing.after();
  }
  return true;
}

type Maker = ReturnType<typeof maker>;
const waitRows = (m: Maker, waits: readonly Wait[]): Query[] => m.insert("train_waits", waits.map((w) => ({ what: w.what, first_at: w.firstAt, tries: w.tries, next_at: Math.round(w.nextAt), last: w.last && JSON.stringify(w.last) })),
  { what: "text", first_at: "bigint", tries: "bigint", next_at: "bigint", last: "text" }, (oc) => oc.columns(["repo", "what"]).doUpdateSet((eb: any) => ({ tries: eb.ref("excluded.tries"), next_at: eb.ref("excluded.next_at"), last: eb.ref("excluded.last") })));
const waitsEnded = (m: Maker, whats: readonly string[]): Query[] => (whats.length ? [m.k.deleteFrom("train_waits").where("repo", "=", m.repo).where("what", "in", whats)] : []);
const verdictRows = (m: Maker, verdicts: readonly Verdict[]): Query[] => m.insert("train_verdicts", verdicts.map((v) => ({ ...v, entries: JSON.stringify(v.entries) })),
  { sha: "text", signature: "text", source: "text", cause: "text", entries: "text", confidence: "numeric", reason: "text", at: "bigint" });

/** `durable`: what holds whichever step writes it. `read`: what only the step that is first may write. */
function resultStatements(m: Maker, rows: Rows, all: readonly Result[], now: number): { durable: Query[]; read: Query[] } {
  const { k, insert, update } = m, { repo } = rows;
  const waits = new Map(rows.waits.map((w) => [w.what, w]));
  const jobs = those(all, "job"), tips = those(all, "tip").map((r) => r.tip), said = those(all, "wait"), head = those(all, "head").at(-1), broken = those(all, "violation")[0], checks = those(all, "checks").at(-1);
  const own = (what: string) => ["job", "send", "recheck"].includes(what.split(":")[0] ?? "");
  const failed = said.flatMap((r) => (r.answer.is === "known" ? [] : [{ what: r.wait, last: { is: r.answer.is, text: r.answer.is === "refused" ? r.answer.reason : r.answer.why }, retryAfter: r.retryAfter ?? 0 }]));
  // A build that placed nothing ends on the commit it began on, which is no branch of ours.
  const pushed = jobs.flatMap((r) => ("tip" in Object(r.result) ? [{ ...(r.result as Built).tip, job: r.key }] : []))
    .filter((tip) => tip.sha !== rows.seenHead && !rows.jobs.some((j) => j.key === tip.job && j.kind === "build" && j.input.on === tip.sha));
  const changed = [...new Map(tips.map((t) => [t.sha, t])).values()];
  const gone = those(all, "branch gone").map((r) => r.sha);
  const facts = (list: readonly Tip[]) => list.map(({ sha, tree, ...answers }) => ({ sha, tree, answers: JSON.stringify(answers) }));
  const TIP = { sha: "text", tree: "text", answers: "text" } as const;
  const pulls = changed.flatMap((t) => (t.pull.is === "known" && t.pull.value && !t.pull.value.theirs ? [{ key: t.sha, number: t.pull.value.number, opened: iso(t.pull.value.openedAt) }] : []));
  const durable: Query[] = [
    ...update("train_jobs", "key", jobs.map((r) => ({ key: r.key, result: JSON.stringify(r.result) })), { key: "text", result: "text" }, (eb) => ({ result: eb.ref("v.result") }), (q) => q.where("train_jobs.result", "is", null)),
    ...insert("train_tips", pushed.map(({ sha, tree }) => ({ sha, tree, answers: JSON.stringify(UNREAD), branch: 1 })), { ...TIP, branch: "bigint" }, (oc) => oc.columns(["repo", "sha"]).doUpdateSet({ branch: 1 })),
    ...verdictRows(m, those(all, "verdict").map((r) => r.verdict)),
    ...update("train_outbox", "key", those(all, "sent").map((r) => ({ key: r.key })), { key: "text" }, () => ({ sent_at: now })),
    ...(gone.length ? [k.updateTable("train_tips").set({ branch: 0 }).where("repo", "=", repo).where("sha", "in", gone)] : []),
    ...(broken ? [k.updateTable("train_state").set({ violation: broken.text }).where("repo", "=", repo)] : []),
  ];
  const read: Query[] = [
    ...insert("train_tips", facts(changed), TIP, (oc) => oc.columns(["repo", "sha"]).doUpdateSet((eb: any) => ({ tree: eb.ref("excluded.tree"), answers: eb.ref("excluded.answers") }))),
    ...update("merge_batches", "commit_sha", pulls, { key: "text", number: "bigint", opened: "text" }, (eb) => ({ state: eb.case().when("merge_batches.state", "=", "checking").then("open").else(eb.ref("merge_batches.state")).end(), pr_number: eb.ref("v.number"), pr_at: eb.ref("v.opened") }),
      // Also of a car that ended meanwhile: the intake knows a car's pull request by this row.
      (q) => q.where("merge_batches.train_car", "is not", null).where("merge_batches.pr_number", "is", null)),
    ...update("merge_batches", "train_car", those(all, "note").map((r) => ({ key: r.car, text: r.text })), { key: "text", text: "text" }, (eb) => ({ summary: eb.ref("v.text") }), (q) => q.where("merge_batches.state", "in", ACTIVE)),
    ...update("train_entries", "id", those(all, "read").map((r) => ({ key: r.entry, read: JSON.stringify(r.read) })), { key: "bigint", read: "text" }, (eb) => ({ read: eb.ref("v.read") })),
    ...(checks ? [k.updateTable("train_state").set({ checks: JSON.stringify(checks.expected) }).where("repo", "=", repo)] : []),
    ...(head ? [k.updateTable("train_state").set({ seen_head: head.sha }).where("repo", "=", repo)] : []),
    ...waitRows(m, failed.filter((f) => own(f.what)).map((f) => unanswered(tried(waits.get(f.what), f.what, now), f.last, now, f.retryAfter))),
    ...update("train_waits", "what", failed.filter((f) => !own(f.what)).map((f) => ({ key: f.what, last: JSON.stringify(f.last), until: now + f.retryAfter })), { key: "text", last: "text", until: "bigint" },
      (eb) => ({ last: eb.ref("v.last"), next_at: eb.case().when("train_waits.next_at", "<", eb.ref("v.until")).then(eb.ref("v.until")).else(eb.ref("train_waits.next_at")).end() })),
    ...waitsEnded(m, said.filter((r) => r.answer.is === "known" && own(r.wait)).map((r) => r.wait)),
  ];
  return { durable, read };
}

async function results(db: Db, rows: Rows, all: readonly Result[], now: number): Promise<boolean> {
  const { repo } = rows, { durable, read } = resultStatements(maker(db, repo), rows, all, now);
  if (await write(db, repo, rows.train.version, [...durable, ...read])) return true;
  // Another step was first. What work came to, and what is done on GitHub, holds whoever writes it; the reads and tries are left to that step.
  if (durable.length) await write(db, repo, null, durable);
  return false;
}

export const store: Store = { load, intents, results };

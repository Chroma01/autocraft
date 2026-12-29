// What the health page says of merge trains: each repo with approved PRs that wait, whichever engine runs it.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { MERGE_OFF } from "./load.ts";

export type TrainHealth = {
  repo: string; waiting: number;
  /** When the oldest approved PR began to wait, and when a car last landed (ms; null: not in the last week). */
  oldest: number | null; landed: number | null;
  /** How long a car's CI usually takes here, in ms. */
  runMs: number;
  /** Of the new train: what it told the maintainers and is not over, and an invariant that did not hold. */
  notices: { key: string; text: string; since: number }[]; violation: string | null;
  /** Approved PRs that left the train because the Merge switch is off. */
  switchedOff: number;
  /** The repo was to switch to the new train at `since` (ms), and `cars` of the old one have not ended. */
  switching: { since: number; cars: number } | null;
};

const WEEK_MS = 7 * 24 * 60 * 60_000;
/** A car's CI takes 50 minutes with machines and two hours when they are short: the bounds of what a week of landings may say. */
const RUN_MS = [50 * 60_000, 2 * 60 * 60_000] as const;

/** Repos that are off, or whose Merge train is, are left out: nothing is to land there. One wave. */
export async function loadTrainHealth(db: Db, nowMs: number): Promise<TrainHealth[]> {
  const q = queryDb(db), k = q.k as any;
  const all = (query: any, label: string) => q.all(query, { label: `train.${label}` }) as Promise<Record<string, any>[]>;
  const [queued, entries, landed, notices, states, switched, off, oldCars, engines] = await db.together(() => Promise.all([
    all(k.selectFrom("item_state").select((eb: any) => ["repo", eb.fn.countAll().as("n"), eb.fn.min("merge_queued_at").as("oldest")]).where("merge_head", "is not", null).groupBy("repo"), "healthQueue"),
    all(k.selectFrom("train_entries").select((eb: any) => ["repo", eb.fn.countAll().as("n"), eb.fn.min("admitted_at").as("oldest")]).where("state", "in", ["waiting", "riding"]).groupBy("repo"), "healthEntries"),
    all(k.selectFrom("merge_batches").select(["repo", "pr_at", "updated_at"]).where("state", "=", "merged").where("updated_at", ">=", new Date(nowMs - WEEK_MS).toISOString()), "healthLanded"),
    all(k.selectFrom("train_outbox as o").innerJoin("train_state as s", "s.repo", "o.repo").select(["o.repo", "o.key", "o.body", "o.made_at"]).where("o.pr", "is", null).where("o.sent_at", "is", null).where("s.engine", "=", "new").orderBy("o.made_at"), "healthNotices"),
    all(k.selectFrom("train_state").select(["repo", "engine", "violation"]), "healthStates"),
    all(k.selectFrom("train_entries as e").innerJoin("tracked_repos as t", "t.name", "e.repo").innerJoin("train_state as s", "s.repo", "e.repo").select((eb: any) => ["e.repo", eb.fn.countAll().as("n")])
      .where("e.out_reason", "=", "held").where("e.out_evidence", "like", `%${MERGE_OFF.note}`).where("t.merge_on", "=", 0).where("s.engine", "=", "new")
      .where((eb: any) => eb.not(eb.exists(eb.selectFrom("train_entries as n").select("n.id").whereRef("n.repo", "=", "e.repo").whereRef("n.pr", "=", "e.pr").whereRef("n.id", ">", "e.id")))).groupBy("e.repo"), "healthSwitched"),
    all(k.selectFrom("tracked_repos as t").select("t.name").where((eb: any) => eb.or([eb("t.enabled", "=", 0),
      eb.exists(eb.selectFrom("stage_trips as b").select("b.stage").where("b.stage", "like", "merge:%").where("b.active", "=", 1)
        .where((e: any) => e.or([e("b.expires_at", "is", null), e("b.expires_at", ">", new Date(nowMs).toISOString())])).where((e: any) => e("b.stage", "=", kx.concat(e.val("merge:"), "t.name"))))])), "healthOff"),
    all(k.selectFrom("merge_batches").select((eb: any) => ["repo", eb.fn.countAll().as("n")]).where("state", "in", ["checking", "open"]).where("train_car", "is", null).groupBy("repo"), "healthOldCars"),
    all(k.selectFrom("audit").select(["target as repo", "at", "details"]).where("action", "=", "merge-engine").orderBy("at", "desc").limit(200), "healthEngines"),
  ]));
  const hidden = new Set(off.map((r) => r.name));
  const broken = states.filter((r) => r.violation !== null);
  const isNew = new Set(states.filter((r) => r.engine === "new").map((r) => r.repo));
  const asked = new Map(engines.toReversed().map((r) => [r.repo as string, r]));
  const switching = new Map([...asked].flatMap(([repo, r]) => {
    const cars = Number(oldCars.find((one) => one.repo === repo)?.n ?? 0);
    return cars && !isNew.has(repo) && (JSON.parse(r.details ?? "{}") as { engine?: string }).engine === "new" ? [[repo, { since: Date.parse(r.at), cars }] as const] : [];
  }));
  const repos = new Set([...queued, ...entries, ...notices, ...broken, ...switched].map((r) => r.repo as string).concat(...switching.keys()).filter((repo) => !hidden.has(repo)));
  const of = (rows: Record<string, any>[], repo: string) => rows.filter((r) => r.repo === repo);
  return [...repos].toSorted().map((repo) => {
    const queue = of(queued, repo)[0], live = of(entries, repo)[0], cars = of(landed, repo);
    const runs = cars.map((r) => Date.parse(r.updated_at) - Date.parse(r.pr_at)).filter(Number.isFinite).toSorted((a, b) => a - b);
    const starts = [...(queue ? [Date.parse(queue.oldest)] : []), ...(live ? [Number(live.oldest)] : [])].filter(Number.isFinite);
    return {
      repo, waiting: Math.max(Number(queue?.n ?? 0), Number(live?.n ?? 0)), oldest: starts.length ? Math.min(...starts) : null,
      landed: cars.length ? Math.max(...cars.map((r) => Date.parse(r.updated_at))) : null, runMs: Math.min(RUN_MS[1], Math.max(RUN_MS[0], runs[runs.length >> 1] ?? RUN_MS[1])),
      notices: of(notices, repo).map((r) => ({ key: r.key, text: r.body, since: Number(r.made_at) })), violation: of(broken, repo)[0]?.violation ?? null, switchedOff: Number(of(switched, repo)[0]?.n ?? 0), switching: switching.get(repo) ?? null,
    };
  });
}

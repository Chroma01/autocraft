// What the shadow of the new train needs from the rows to judge landings without a car (src/train/own.ts).
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { itemId } from "../../item/contract.ts";
import type { Shared } from "../../train/io.ts";

export const SHADOW_ACTION = "merge-train-shadow";
/** The key of a PR at one commit. */
export const atHead = ({ pr, sha }: { pr: number; sha: string }): string => `${pr}@${sha}`;
export type LandedAlone = { pr: number; sha: string; /** The default branch's head that it landed on. */ onto: string; at: number; shared: boolean };

const headsOf = (eb: any, repo: string) => eb.selectFrom("items as o").where("o.repo", "=", repo).where("o.kind", "=", "pr");
const sameHead = (db: Db, repo: string, of: readonly { sha: string }[]) => queryDb(db).all(headsOf(queryDb(db).k as any, repo).select(["o.number", "o.head_oid", "o.state"])
  .where(kx.inList(db, "o.head_oid", of.map(({ sha }) => sha))), { label: "train.sameHead" }) as Promise<Record<string, any>[]>;
const twinOf = (all: readonly Record<string, any>[], { pr, sha }: { pr: number; sha: string }): Shared => {
  const twins = all.filter((r) => r.head_oid === sha && Number(r.number) !== pr);
  return twins.some((r) => r.state === "OPEN") || (twins.length > 0 && "closed");
};

/** Whether these entries, by id, share their commit with a second PR. */
export async function sharedHeads(db: Db, repo: string, entries: readonly { id: number; pr: number; sha: string }[]): Promise<Map<number, Shared>> {
  const twins = await sameHead(db, repo, entries);
  return new Map(entries.map((entry) => [entry.id, twinOf(twins, entry)]));
}

/**
 * The PRs that the old train landed without a car since `since` and that no row of the audit log judges at that commit, oldest first; and by
 * `atHead` which of `waiting` have such a row, and whether they share their commit with a second PR. 3 statements in one wave.
 */
export async function loadOwnWork(db: Db, repo: string, waiting: readonly { pr: number; sha: string }[], since: number, limit: number): Promise<{ landed: LandedAlone[]; judged: Set<string>; shared: Map<string, Shared> }> {
  const q = queryDb(db), k = q.k as any, from = new Date(since).toISOString();
  type R = Record<string, any>;
  const all = (query: any, label: string): Promise<R[]> => q.all(query, { label: `train.${label}` });
  const heads = (eb: any) => headsOf(eb, repo);
  const [landed, rows, twins] = await db.together(() => Promise.all([
    // Its commit is the head of its only PR: what a car lands is a commit of its own.
    all(k.selectFrom("merge_batches as b").innerJoin("merge_batch_prs as p", "p.batch_id", "b.id").select(["p.number", "b.commit_sha", "b.base_sha", "b.updated_at"])
      // GitHub shows a second PR with the same head as merged at the same time.
      .select((eb: any) => eb.exists(heads(eb).select(eb.lit(1).as("one")).whereRef("o.head_oid", "=", "b.commit_sha").whereRef("o.number", "<>", "p.number")
        .where((e: any) => e.or([e("o.state", "=", "OPEN"), e("o.merged_at", ">=", from)]))).as("shared"))
      .where("b.repo", "=", repo).where("b.state", "=", "merged").where("b.train_car", "is", null).where("b.updated_at", ">=", from).whereRef("p.head_oid", "=", "b.commit_sha")
      .where((eb: any) => eb.not(eb.exists(eb.selectFrom("merge_batch_prs as m").select(eb.lit(1).as("one")).whereRef("m.batch_id", "=", "b.id").whereRef("m.number", "<>", "p.number"))))
      .where((eb: any) => eb.not(eb.exists(eb.selectFrom("audit as a").select(eb.lit(1).as("one")).where("a.action", "=", SHADOW_ACTION).where("a.target", "=", kx.concat(eb.val(`${repo}#`), "p.number"))
        .where(kx.like(db, "a.details", kx.concat(kx.concat(eb.val('%"head":"'), "b.commit_sha"), eb.val('"%')))))))
      .orderBy("b.updated_at").orderBy("b.id").limit(limit), "landedAlone"),
    waiting.length ? all(k.selectFrom("audit").select(["target", "details"]).where("action", "=", SHADOW_ACTION).where(kx.inList(db, "target", waiting.map(({ pr }) => itemId({ repo, number: pr })))), "judged") : [],
    waiting.length ? sameHead(db, repo, waiting) : [],
  ]));
  return {
    landed: landed.map((r) => ({ pr: Number(r.number), sha: r.commit_sha, onto: r.base_sha, at: Date.parse(r.updated_at), shared: !!Number(r.shared) })),
    judged: new Set(waiting.filter(({ pr, sha }) => rows.some((r) => r.target === itemId({ repo, number: pr }) && String(r.details).includes(`"head":"${sha}"`))).map(atHead)),
    shared: new Map(waiting.map((one) => [atHead(one), twinOf(twins, one)])),
  };
}

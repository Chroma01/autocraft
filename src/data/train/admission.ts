// The one thing the merge queue of the item core does not wait for: what other reviewers found at the commit. next() queues a PR once the
// findings it knows are settled, and sends a read of the others beside that (src/item/next.ts outsideReadEffect). Once a PR is an entry
// no finding can take it out, so it becomes one only when they are read and the core has judged them.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import type { Effect } from "../../effects/contract.ts";
import { itemId } from "../../item/contract.ts";
import { OUTSIDE_READ_PREFIX } from "../../task/contract.ts";
import { loadPrDeps, loadRepoDeps } from "../deps/index.ts";
import { insertEffects } from "../effects/index.ts";
import { itemsWithPending } from "../item/index.ts";
import { loadOutsideReads } from "../task/index.ts";
import type { Candidate } from "./load.ts";

/** Reads that failed so often in a row do not hold a PR back, as in the landing of the old train (REVIEW_READ_FAILURES). */
const FAILURES = 3;
/** GitHub gives a review's time in whole seconds. */
const SKEW_MS = 2_000;

/** The candidates whose findings are read and judged at their commit. With `ask`, the read of the others is sent. */
export async function cleared(db: Db, repo: string, candidates: readonly Candidate[], now: number, ask: boolean): Promise<Candidate[]> {
  if (!candidates.length) return [];
  const q = queryDb(db), k = q.k as any;
  const [reads, pending, prDeps, repoDeps, busy] = await db.together(() => Promise.all([
    loadOutsideReads(db, candidates.map((c) => ({ repo, number: c.pr }))),
    // A read that is still to come, and an event of the item the core has yet to take, such as a reading's.
    itemsWithPending(db, repo), loadPrDeps(db, candidates.map((c) => ({ repo, number: c.pr }))), loadRepoDeps(db, { repos: [repo] }),
    q.all(k.selectFrom("effects").select("number").where("repo", "=", repo).where("kind", "=", "outside-read").where("state", "=", "pending")) as Promise<{ number: number }[]>,
  ]));
  const later = new Set([...pending, ...busy.map((r) => Number(r.number))]);
  const asks: Effect[] = [];
  const clear = candidates.filter((c) => {
    const item = { repo, number: c.pr }, read = reads.get(itemId(item));
    const newest = read?.reviews.map((r) => r.at).toSorted().at(-1);
    const known = !!read?.open && read.head === c.sha, covers = newest === undefined ? 0 : Date.parse(newest) + SKEW_MS;
    const worked = known && Date.parse(read.at ?? "") >= covers;
    const failures = read?.failedHead === c.sha ? read.failures : 0;
    if (later.has(c.pr)) return false;
    if (worked || failures >= FAILURES) return true;
    // One that met another head, as GitHub's copies may show for a while, is stored nowhere, so it is asked for again each hour.
    // A reading that came too early for a review is made again, once the time has come from which one covers it: then one is enough, however
    // far GitHub's clock is ahead.
    if (known && now < covers) return false;
    asks.push({ item, as: null, key: `${OUTSIDE_READ_PREFIX}${itemId(item)}:${c.sha}:train:${failures}:${newest ?? ""}${known ? `:${read.at}` : `:${Math.floor(now / 3_600_000)}`}`, kind: "outside-read", head: c.sha, ...(known && newest !== undefined ? { after: newest } : {}) });
    return false;
  });
  // The commit of a tracked repo it pins that the default branch does not: what a failure of a car with that pin may come from.
  const pinned = new Set(repoDeps.flatMap((d) => d.pins.map((p) => `${p.repo} ${p.commit ?? p.ref}`)));
  const needs = (c: Candidate): string | null => {
    const deps = prDeps.get(itemId({ repo, number: c.pr }));
    const pin = deps?.head === c.sha ? deps.pins.find((p) => !pinned.has(`${p.repo} ${p.commit ?? p.ref}`)) : undefined;
    return pin ? pin.commit ?? pin.ref : null;
  };
  if (ask) await insertEffects(db, asks, new Date(now).toISOString());
  return clear.map((c) => ({ ...c, needsPin: needs(c) }));
}

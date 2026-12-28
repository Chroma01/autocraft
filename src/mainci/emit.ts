// The item core's `main-ci` event (design 4.4): once per default-branch head that settles red (with its failing tests, as
// main_ci_failures stores them) or green, after the poll stored it. Its re-check opens the repo's red-main PR, or closes it, and
// re-plans the items that wait for the default branch (ci `main:<repo>`). A new head whose CI has not ended sends `main-moved`
// first, which re-plans those items too: a PR red only with an older head's failures goes on without waiting for that CI.
import type { Db } from "../db/index.ts";
import { freshConfig, SETTINGS } from "../data/control/index.ts";
import { loadMainFailures, loadMainRereads } from "../data/merge/index.ts";
import { loadLatestMainHeads } from "../data/mirror/index.ts";
import { emit } from "../item/events.ts";
import { failuresOf } from "../item/facts.ts";
import { refs, type FailingTest } from "../item/contract.ts";
import { ghExec, type Gh } from "../github/gh.ts";
import { settledMainHeads } from "./index.ts";
import { recordMainFailures, UNREAD_BOUND_MS } from "./no-new.ts";

/** The head and colour each repo's event was last sent for in this process; a restart sends each once more (the re-check is idempotent). */
const sent = new Map<string, string>();
/** The head each repo's `main-moved` was last sent for in this process, likewise. */
const moved = new Map<string, string>();
/** When this process first found a red head's logs unread, by `repo@sha`. */
const unreadSince = new Map<string, number>();

/**
 * Sends `main-ci` for each repo whose settled head (or its colour) differs from the one last sent. A red head's failing tests
 * are read first (recordMainFailures); while its logs cannot be read the event waits for the next poll, and past
 * UNREAD_BOUND_MS it goes with no tests named. Sends `main-moved` for each repo whose latest head (the one the item facts
 * compare with) differs from the one last sent and has not settled. Returns how many events were sent.
 */
export async function emitMainCi(db: Db, o: { gh?: Gh; nowMs?: number } = {}): Promise<number> {
  if (!(await freshConfig(db, [SETTINGS.coreV2.name])).coreV2) return 0;
  const nowMs = o.nowMs ?? Date.now();
  const at = new Date(nowMs).toISOString();
  let n = 0;
  const settled = await settledMainHeads(db, nowMs);
  for (const [repo, latest] of await loadLatestMainHeads(db)) {
    const sha = latest.head_sha;
    if (moved.get(repo) === sha) continue;
    moved.set(repo, sha);
    if (settled.get(repo)?.sha === sha) continue;
    await emit(db, { kind: "main-moved", repo, head: sha, at, keys: [{ kind: "ci", ref: refs.main(repo) }] });
    n++;
  }
  for (const [repo, head] of settled) {
    const mark = `${head.sha}:${head.red ? "red" : "green"}`;
    if (sent.get(repo) === mark) {
      // The failing set of a red head sent before all its checks ended: checks that failed since are read into it.
      if (head.red && (await loadMainFailures(db, repo, head.sha))?.state === "read") await recordMainFailures(db, o.gh ?? ghExec, repo, head.sha, new Date(nowMs));
      continue;
    }
    let failing: FailingTest[] = [];
    if (head.red) {
      let stored = await loadMainFailures(db, repo, head.sha);
      if (stored?.state !== "read" && stored?.state !== "gone") {
        await recordMainFailures(db, o.gh ?? ghExec, repo, head.sha, new Date(nowMs));
        stored = await loadMainFailures(db, repo, head.sha);
      }
      const key = `${repo}@${head.sha}`;
      if (stored?.state === "read") failing = failuresOf(stored.keys);
      else if (stored?.state !== "gone") {
        const since = unreadSince.get(key) ?? unreadSince.set(key, nowMs).get(key)!;
        if (nowMs - since < UNREAD_BOUND_MS) continue;
      }
      unreadSince.delete(key);
    }
    await emit(db, { kind: "main-ci", repo, head: head.sha, red: head.red, failing, at, keys: [{ kind: "ci", ref: refs.main(repo) }] });
    sent.set(repo, mark);
    n++;
  }
  // Older red heads whose reads from before the node:test parser were dropped (src/db/node-test-reads.ts): nothing else reads them
  // again. A read that stays unread keeps its mark and is taken again (up to the comparison's wait after the drop, when the head
  // counts as late), but it goes behind the marked heads not tried yet, so one head whose log stays unread for a while does not
  // keep the others from being read; the rest wait for the next poll too, as GitHub may be failing.
  const wanted = await loadMainRereads(db, REREADS_PER_POLL + rereadUnread.size, new Date(nowMs - UNREAD_BOUND_MS).toISOString());
  const keyOf = (r: { repo: string; headSha: string }): string => `${r.repo}@${r.headSha}`;
  // Marks no longer listed (read, gone or past the wait) are forgotten, once every mark is listed.
  if (wanted.length < REREADS_PER_POLL + rereadUnread.size) {
    const listed = new Set(wanted.map(keyOf));
    for (const k of rereadUnread.keys()) if (!listed.has(k)) rereadUnread.delete(k);
  }
  // Array.sort is stable: heads tried alike stay in the stored order.
  const order = wanted.map((r, i) => ({ r, i })).sort((a, b) => (rereadUnread.get(keyOf(a.r)) ?? -1) - (rereadUnread.get(keyOf(b.r)) ?? -1) || a.i - b.i);
  let failed: { e: unknown } | null = null;
  for (const { r } of order.slice(0, REREADS_PER_POLL)) {
    try {
      if ((await recordMainFailures(db, o.gh ?? ghExec, r.repo, r.headSha, new Date(nowMs))) === "unread") rereadUnread.set(keyOf(r), nowMs);
      else rereadUnread.delete(keyOf(r));
    } catch (e) {
      // A head GitHub failed to serve goes behind the others too; the first error is thrown once the others were taken.
      rereadUnread.set(keyOf(r), nowMs);
      failed ??= { e };
    }
  }
  if (failed) throw failed.e;
  return n;
}

/** When this process last found a head marked for a re-read still unread, by `repo@sha`: such heads are taken after the untried ones. */
const rereadUnread = new Map<string, number>();

/** Default-branch heads emitMainCi reads again per poll after the one-time drop of reads made before the node:test parser. */
const REREADS_PER_POLL = 10;

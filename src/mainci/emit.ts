// The item core's `main-ci` event (design 4.4): once per default-branch head that settles red (with its failing tests, as
// main_ci_failures stores them) or green, after the poll stored it. Its re-check opens the repo's red-main PR, or closes it, and
// re-plans the items that wait for the default branch (ci `main:<repo>`). A new head whose CI has not ended sends `main-moved`
// first, which re-plans those items too: a PR red only with an older head's failures goes on without waiting for that CI.
import type { Db } from "../db/index.ts";
import { freshConfig, SETTINGS } from "../data/control/index.ts";
import { failuresFrom, failuresKey, loadMainFailuresOf, loadMainCiViews, loadMainRereads, type MainFailures } from "../data/merge/index.ts";
import { loadDecidingHeads, loadLatestMainHeads, loadSettledRedFailureRows } from "../data/mirror/index.ts";
import { emitOn } from "../item/events.ts";
import { failuresOf } from "../item/facts.ts";
import { refs, type Event, type FailingTest } from "../item/contract.ts";
import { ghExec, type Gh } from "../github/gh.ts";
import { settledFrom } from "./index.ts";
import { optionalChecksOf } from "../optional-checks.ts";
import { MainView, recordMainFailures, UNREAD_BOUND_MS } from "./no-new.ts";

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
 *
 * One read of every repo's deciding heads, latest head, the stored failures of its settled red head and the heads marked to be
 * read again (src/db/node-test-reads.ts; their repos' views and optional checks are read once, when there are any); the logs of red heads
 * whose failures are not read yet (a GitHub read each, then one read of what they stored); one write that puts every event in
 * the item core's inbox, which applies them after the call returns. `coreOn`: the caller read the core's switch and found it on.
 */
export async function emitMainCi(db: Db, o: { gh?: Gh; nowMs?: number; coreOn?: boolean; log?: (line: string) => void } = {}): Promise<number> {
  if (!o.coreOn && !(await freshConfig(db, [SETTINGS.coreV2.name])).coreV2) return 0;
  const nowMs = o.nowMs ?? Date.now();
  const at = new Date(nowMs).toISOString();
  const gh = o.gh ?? ghExec;
  // The heads marked to be read again (below) are listed in the same wave, so a poll with none costs no round trip for them.
  const wantedCount = REREADS_PER_POLL + rereadUnread.size;
  const [deciding, latest, failureRows, marked] = await db.together(() => Promise.all([
    loadDecidingHeads(db, []), loadLatestMainHeads(db), loadSettledRedFailureRows(db), loadMainRereads(db, wantedCount, new Date(nowMs - UNREAD_BOUND_MS).toISOString()),
  ]));
  const settled = settledFrom(deciding, nowMs);
  let stored = failuresFrom<MainFailures>(failureRows);
  const events: Event[] = [];
  const marks: (() => void)[] = [];
  for (const [repo, head] of latest) {
    const sha = head.head_sha;
    if (moved.get(repo) === sha) continue;
    marks.push(() => moved.set(repo, sha));
    if (settled.get(repo)?.sha === sha) continue;
    events.push({ kind: "main-moved", repo, head: sha, at, keys: [{ kind: "ci", ref: refs.main(repo) }] });
  }
  // The red heads whose logs are read now: those first sent before all their checks ended (checks that failed since are read
  // into the stored set), and those not sent yet whose failures are not read.
  const fresh: string[] = [];
  const readNow = new Set<string>();
  for (const [repo, head] of settled) {
    if (!head.red) continue;
    const state = stored.get(failuresKey(repo, head.sha))?.state;
    const again = sent.get(repo) === `${head.sha}:red`;
    if (again ? state !== "read" : state === "read" || state === "gone") continue;
    readNow.add(`${repo}@${head.sha}`);
    try {
      await recordMainFailures(db, gh, repo, head.sha, new Date(nowMs));
    } catch (e) {
      // As a log not read yet: the next poll asks again.
      o.log?.(`main-ci: failures of ${repo}@${head.sha.slice(0, 8)}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      continue;
    }
    if (!again) fresh.push(repo);
  }
  if (fresh.length) {
    const read = await loadMainFailuresOf(db, fresh.map((repo) => [repo, settled.get(repo)!.sha] as const));
    stored = new Map([...stored, ...read]);
  }
  for (const [repo, head] of settled) {
    const mark = `${head.sha}:${head.red ? "red" : "green"}`;
    if (sent.get(repo) === mark) continue;
    let failing: FailingTest[] = [];
    if (head.red) {
      const f = stored.get(failuresKey(repo, head.sha));
      const key = `${repo}@${head.sha}`;
      if (f?.state === "read") failing = failuresOf(f.keys);
      else if (f?.state !== "gone") {
        const since = unreadSince.get(key) ?? unreadSince.set(key, nowMs).get(key)!;
        if (nowMs - since < UNREAD_BOUND_MS) continue;
      }
      unreadSince.delete(key);
    }
    events.push({ kind: "main-ci", repo, head: head.sha, red: head.red, failing, at, keys: [{ kind: "ci", ref: refs.main(repo) }] });
    marks.push(() => sent.set(repo, mark));
  }
  if (events.length) await db.write(() => emitOn(db, events), { pipeline: true, afterCommit: "background" });
  for (const m of marks) m();
  // Older red heads whose reads from before the node:test parser were dropped (src/db/node-test-reads.ts): nothing else reads them
  // again. A read that stays unread keeps its mark and is taken again (up to the comparison's wait after the drop, when the head
  // counts as late), but it goes behind the marked heads not tried yet, so one head whose log stays unread for a while does not
  // keep the others from being read; the rest wait for the next poll too, as GitHub may be failing.
  const keyOf = (r: { repo: string; headSha: string }): string => `${r.repo}@${r.headSha}`;
  // Marks no longer listed (read, gone or past the wait) are forgotten, once every mark is listed.
  if (marked.length < wantedCount) {
    const listed = new Set(marked.map(keyOf));
    for (const k of rereadUnread.keys()) if (!listed.has(k)) rereadUnread.delete(k);
  }
  // A head the settled-head reads above took this poll is not read twice.
  const wanted = marked.filter((r) => !readNow.has(keyOf(r)));
  // Array.sort is stable: heads tried alike stay in the stored order.
  const order = wanted.map((r, i) => ({ r, i })).sort((a, b) => (rereadUnread.get(keyOf(a.r)) ?? -1) - (rereadUnread.get(keyOf(b.r)) ?? -1) || a.i - b.i);
  const taken = order.slice(0, REREADS_PER_POLL).map((x) => x.r);
  if (!taken.length) return events.length;
  // The heads' repos and their optional checks are read once for all of them, after the reads above stored what they did.
  const views = await loadMainCiViews(db, [...new Set(taken.map((r) => r.repo))]);
  const optional = await optionalChecksOf(db);
  let failed: { e: unknown } | null = null;
  for (const r of taken) {
    try {
      const loaded = { view: MainView.of(views.get(r.repo)!), optional: optional(r.repo) };
      if ((await recordMainFailures(db, gh, r.repo, r.headSha, new Date(nowMs), loaded)) === "unread") rereadUnread.set(keyOf(r), nowMs);
      else rereadUnread.delete(keyOf(r));
    } catch (e) {
      // A head GitHub failed to serve goes behind the others too; the first error is thrown once the others were taken.
      rereadUnread.set(keyOf(r), nowMs);
      failed ??= { e };
    }
  }
  if (failed) throw failed.e;
  return events.length;
}

/** When this process last found a head marked for a re-read still unread, by `repo@sha`: such heads are taken after the untried ones. */
const rereadUnread = new Map<string, number>();

/** Default-branch heads emitMainCi reads again per poll after the one-time drop of reads made before the node:test parser. */
const REREADS_PER_POLL = 10;

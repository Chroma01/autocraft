// The core's CI read: the checks of open pull requests with a goal, read from GitHub into pr_checks, where the item facts
// read CI (src/item/facts.ts ciSummary). Run by the CI read job (src/runner/core-steps.ts ciReadStep). Storing a reading
// emits `checks-changed` (src/github/pr-checks.ts saveChecks), so the reducer re-reads the item; its facts make the
// no-new-failures comparison while main is red. A mergeable state that became known emits `mergeable-changed`.
import type { Db } from "../db/index.ts";
import { Transient, type Querier } from "../mirror.ts";
import { isRateLimited } from "../github/unsent.ts";
import { CHECKS_PER_QUERY, checksPerQuery, checksQueryTimedOut, learnContexts, parseChecks, prChecksFields, saveChecks, type Overall, type PrChecks } from "../github/pr-checks.ts";
import { ciReadRows, type CiReadRow } from "../data/item/index.ts";
import { loadLaneState } from "../data/jobs/index.ts";
import { SAVE_CHECKS_ROWS } from "../data/mirror/index.ts";
import { perAlias, type Answer, type Field } from "../github/aliased.ts";
import { ghNameOf, ownerOf } from "../owners.ts";
import { countUnknown, requestUnknown, restMergeable, saveUnknown, type RestRead } from "../merge/mergeable.ts";
import { CI_READ_PER_REPO, type ItemEvent } from "./contract.ts";

/** Least time between two reads of a PR's checks that only poll (CORE_TIMERS "CI read" in src/stages/registry.ts). */
export const CI_READ_MS = 60_000;
export { CI_READ_PER_REPO };

/** GitHub's statusCheckRollup state as the stored overall it should read. */
function overallOfRollup(state: string | null): Overall {
  switch (state) {
    case "SUCCESS": return "success";
    case "FAILURE": case "ERROR": return "failure";
    case "PENDING": case "EXPECTED": return "pending";
    default: return "none";
  }
}

/**
 * The stored overall as GitHub's rollup states it: checks that all ran SKIPPED or NEUTRAL roll up to SUCCESS, where
 * overallOf (src/github/pr-checks.ts) stores "none" for them.
 */
function storedAsRollup(r: CiReadRow): string | null {
  return r.overall === "none" && r.anyChecks ? "success" : r.overall;
}

const knownMergeable = (m: string | null): boolean => m === "MERGEABLE" || m === "CONFLICTING";

/**
 * Whether the mirror's rollup differs from the stored checks, which leave out AutoCraft's own merge check. While that check is in
 * progress the rollup reads PENDING whatever the other checks do (a failure still reads FAILURE), so it cannot show the others
 * going green: a stored pending or failure is read again, a stored green or none is not.
 */
function rollupDiffers(r: CiReadRow): boolean {
  const stored = storedAsRollup(r);
  if (r.ownPending && overallOfRollup(r.ciState) === "pending") return stored === "failure" || stored === "pending";
  return overallOfRollup(r.ciState) !== stored;
}

/**
 * Whether a PR's checks are due for the next read: none stored at the mirror's head, or, at least half CI_READ_MS after the last
 * read (the jobs run CI_READ_MS apart, and a reading is stored late in its job), the mirror's CI state differs from the stored one (a check event the mirror saw; rollupDiffers), the item waits `ci` on its head,
 * a queued item's stored checks are unsettled (a PR in a car waits on the car while its own CI goes on, and a failure among checks
 * that still run keeps the rollup at FAILURE to the end), or GitHub had not computed the mergeable state (reading the PR again asks GitHub for it).
 */
export function ciReadIsDue(r: CiReadRow, nowMs: number): boolean {
  if (r.head === null) return false;
  if (r.checksHead !== r.head || r.fetchedAt === null) return true;
  if (nowMs - Date.parse(r.fetchedAt) < CI_READ_MS / 2) return false;
  return readElse(r) || r.unsettled === true;
}

/** Whether a re-read is due for a reason other than a queued item's unsettled checks (ciReadIsDue). */
const readElse = (r: CiReadRow): boolean =>
  rollupDiffers(r) || (r.waitKind === "ci" && (r.waitRef ?? "").startsWith("head:")) || !knownMergeable(r.mergeable);

/**
 * Where a PR comes in a repo's read within its group: the items AutoCraft works on first (in the merge queue or a car, then
 * approved, then started), so the per-repo cap never leaves their heads unread behind the repo's other open PRs. A queued item read
 * again only for its unsettled checks comes after the approved ones: its car decides, and a long queue whose checks never end would
 * keep the approved PRs from learning that their CI passed.
 */
function readRank(r: CiReadRow): number {
  if (r.queued || r.unsettled) return unreadHead(r) || readElse(r) ? 0 : 2;
  return r.approved ? 1 : r.started ? 3 : 4;
}

/** Whether a PR has no reading at its head (none stored, or one for an older head): its wait for the read is the longest. */
const unreadHead = (r: CiReadRow): boolean => r.fetchedAt === null || r.checksHead !== r.head;

/**
 * A repo's due PRs in the order the cap cuts them: heads with no reading first, then the re-reads, each group with the items
 * AutoCraft works on first (readRank), then the longest unread, then by number. A head never read goes before every re-read, so
 * re-reads of the items that wait on CI (due again each period) cannot keep it out of the cap.
 */
export function readOrder(rows: readonly CiReadRow[]): CiReadRow[] {
  const when = (r: CiReadRow): number => (unreadHead(r) ? -Infinity : Date.parse(r.fetchedAt!));
  return [...rows].sort((a, b) => Number(unreadHead(b)) - Number(unreadHead(a)) || readRank(a) - readRank(b) || when(a) - when(b) || a.number - b.number);
}

/**
 * The PRs due for a read, by repo: at most CI_READ_PER_REPO per repo, in readOrder.
 */
export async function ciReadDue(db: Db, now: string): Promise<Map<string, CiReadRow[]>> {
  const nowMs = Date.parse(now);
  const byRepo = new Map<string, CiReadRow[]>();
  for (const r of await ciReadRows(db)) {
    if (!ciReadIsDue(r, nowMs)) continue;
    const list = byRepo.get(r.repo) ?? [];
    list.push(r);
    byRepo.set(r.repo, list);
  }
  for (const [repo, list] of byRepo) byRepo.set(repo, readOrder(list).slice(0, CI_READ_PER_REPO));
  return byRepo;
}

/** Whether any PR is due for a read (the CI read job's schedule). */
export async function ciReadWork(db: Db, now: string): Promise<boolean> {
  const nowMs = Date.parse(now);
  return (await ciReadRows(db)).some((r) => ciReadIsDue(r, nowMs));
}

/** One repo's CI read: the PRs read, its error, and `left` when the job's time ran out before part of it was read. */
export type CiReadPass = { repo: string; read: number; error?: string; left?: true };

/** The checks of PRs `numbers` of `repo` as one aliased field (prChecksFields in src/github/pr-checks.ts) under the repo. */
export function checksField(repo: string, numbers: number[], owner: string = ownerOf(repo)): Field {
  return { vars: { o: owner, n: ghNameOf(repo) }, decl: "$o: String!, $n: String!", body: `repository(owner: $o, name: $n) {${prChecksFields(numbers)}}` };
}

type Part = { repo: string; numbers: number[]; field: Field };

/** When a due PR's checks were last read: never counts as the longest ago. */
const readAt = (r: { fetchedAt?: string | null }): number => (r.fetchedAt == null ? -Infinity : Date.parse(r.fetchedAt));

/**
 * The queries of one CI read: each repo's due PRs in parts of at most `perQuery(repo)` (checksPerQuery: fewer for a repo whose
 * heads carry many checks), packed into queries that each hold at most one query's worth, a part taking its PRs' share of its
 * repo's size, so most minutes need one query whatever the number of repos. The repos come in the order of their
 * oldest due reading, then by name: a read cut short at time-up (readCi) leaves the repos it did not reach first for the next
 * one, so no repo waits behind the same first query job after job. A repo whose field cannot be built (no known owner) comes
 * back in `failed`.
 */
export function readPlan(due: ReadonlyMap<string, readonly { number: number; fetchedAt?: string | null }[]>, perQuery: (repo: string) => number = () => CHECKS_PER_QUERY): { queries: Part[][]; failed: Map<string, string> } {
  const queries: Part[][] = [];
  const failed = new Map<string, string>();
  // The share of the last query still free; the tolerance keeps parts that fill it exactly from opening another.
  let free = 0;
  const oldest = new Map([...due].map(([repo, rows]) => [repo, Math.min(...rows.map(readAt))]));
  for (const [repo, rows] of [...due].sort(([a], [b]) => oldest.get(a)! - oldest.get(b)! || a.localeCompare(b))) {
    const numbers = rows.map((r) => r.number);
    const size = Math.max(1, perQuery(repo));
    for (let i = 0; i < numbers.length; i += size) {
      const part = numbers.slice(i, i + size);
      let field: Field;
      try { field = checksField(repo, part); } catch (e) { failed.set(repo, e instanceof Error ? e.message : String(e)); break; }
      const share = part.length / size;
      if (share > free + 1e-9) { queries.push([]); free = 1; }
      queries[queries.length - 1]!.push({ repo, numbers: part, field });
      free -= share;
    }
  }
  return { queries, failed };
}

/** Adds `error` to the error `repo` already has, so a later part of the repo does not replace an earlier part's. */
function addError(failed: Map<string, string>, repo: string, error: string): void {
  const before = failed.get(repo);
  failed.set(repo, before === undefined ? error : before.split("; ").includes(error) ? before : `${before}; ${error}`);
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * The due PRs one job reads: SAVE_CHECKS_ROWS at most, each repo's first ones (readOrder) before any repo's later ones, so a repo that
 * cannot be read takes no other's place. `later`: the repos with a PR left for the next job.
 */
function capDue(due: Map<string, CiReadRow[]>): { now: Map<string, CiReadRow[]>; later: Set<string> } {
  const all = [...due.values()].flat();
  if (all.length <= SAVE_CHECKS_ROWS) return { now: due, later: new Set() };
  const at = [...due.values()].flatMap((rows) => rows.map((row, i) => ({ row, i }))).sort((a, b) => a.i - b.i);
  const taken = new Set(at.slice(0, SAVE_CHECKS_ROWS).map((x) => x.row));
  const now = new Map([...due].map(([repo, rows]) => [repo, rows.filter((r) => taken.has(r))] as const).filter(([, rows]) => rows.length));
  return { now, later: new Set(all.filter((r) => !taken.has(r)).map((r) => r.repo)) };
}

/**
 * Reads the checks of the PRs due, several repos per query (readPlan), and stores them together with what follows from them; a repo
 * whose read fails is reported in its pass and the others go on. A query GitHub fails as a whole is asked again one repo at a time
 * (src/github/aliased.ts perAlias), so a repo that cannot be read fails only its own pass; a rate limit fails every repo of the
 * queries it stops. A repo read in several parts keeps the parts that read when another fails: they are stored, and its pass reports
 * the failed part's error with the count it read. A due PR the answer has no node for (GitHub returned it, or the repository, as
 * null) is an error of its repo's pass too, beside what it read. `querier` is called only when a PR is due. A PR whose mergeable
 * state stayed unknown for READS_BEFORE_REQUEST reads is requested once per head through `rest` (src/merge/mergeable.ts; null:
 * never): an answer is stored with the reading, and no answer marks it stuck and emits `mergeable-changed` (unknown), so next()
 * takes it up.
 * `o.timeUp` is asked before each query after the first: once true, or once asking it fails, no further query or request is sent,
 * what was read is stored as above, and each repo with a part not read comes back with `left` (and no error of its own); its PRs
 * stay due, and readPlan puts it first in the next read. The PRs and repos of a read add no round trip: it is one read, one write
 * of the readings with their events, one round of the reducer and one write of the marks (test/budgets/ci-read.test.ts).
 */
export async function readCi(db: Db, querier: () => Querier, now: string, log: (line: string) => void = () => {}, rest: RestRead | null = restMergeable, o: { timeUp?: () => Promise<boolean> } = {}): Promise<CiReadPass[]> {
  const [all, stored] = await db.together(() => Promise.all([ciReadDue(db, now), loadLaneState(db, ["mark"])]));
  if (!all.size) return [];
  const { now: due, later: left } = capDue(all);
  const q = querier();
  const { queries, failed } = readPlan(due, (repo) => checksPerQuery(db, repo));
  // What the readings tell is of this time or later: a rerun sent while they wait to be stored comes after them.
  const askedAt = new Date().toISOString();
  const read: PrChecks[] = [];
  let sent = queries.length;
  // A time check that fails counts as time up: what was read is still stored, and the rest waits for the next job.
  const timeUp = async (): Promise<boolean> => {
    try {
      return !!o.timeUp && (await o.timeUp());
    } catch (e) {
      log(`CI read: the job's time could not be read (${messageOf(e)}); the rest waits for the next job`);
      return true;
    }
  };
  for (const [i, parts] of queries.entries()) {
    if (i > 0 && (await timeUp())) {
      sent = i;
      for (const p of queries.slice(i).flat()) left.add(p.repo);
      log(`CI read: ${queries.length - i} of ${queries.length} queries left for the next job (time is up)`);
      break;
    }
    let answers: Answer[];
    try {
      answers = await perAlias(q, parts.map((p) => p.field));
    } catch (e) {
      // GitHub gave up on the query: its repos' next reads are asked in smaller parts.
      if (e instanceof Transient && !isRateLimited(e)) for (const repo of new Set(parts.map((p) => p.repo))) checksQueryTimedOut(db, repo);
      for (const p of parts) addError(failed, p.repo, messageOf(e));
      continue;
    }
    parts.forEach((p, k) => {
      const a = answers[k]!;
      if ("error" in a) { addError(failed, p.repo, a.error); return; }
      const parsed = parseChecks(p.repo, (a.node ?? {}) as Parameters<typeof parseChecks>[1]);
      learnContexts(db, p.repo, parsed);
      read.push(...parsed);
      // A PR GitHub gave no node for (null, or the repository itself null) has no reading: its repo's pass says so.
      const got = new Set(parsed.map((c) => c.number));
      const missing = p.numbers.filter((n) => !got.has(n));
      if (missing.length) addError(failed, p.repo, `GitHub returned no pull request for ${missing.map((n) => `#${n}`).join(", ")} in the checks query`);
    });
  }
  const marks = countUnknown(stored, read, now);
  const events: ItemEvent[] = [];
  let rows = read;
  if (rest && sent === queries.length) {
    const { answered, stuck } = await requestUnknown(marks, rest, log, timeUp);
    rows = read.map((r) => ({ ...r, mergeable: answered.get(`${r.repo}#${r.number}`) ?? r.mergeable }));
    const at = new Date().toISOString();
    events.push(...stuck.map((s): ItemEvent => ({ item: { repo: s.repo, number: s.number }, at, key: `mergeable-stuck:${s.mark.head}`, kind: "mergeable-changed", mergeable: "unknown" })));
  }
  const count = new Map<string, number>();
  for (const r of rows) count.set(r.repo, (count.get(r.repo) ?? 0) + 1);
  try {
    // Each PR's mergeable events go with its row, so they reach the reducer in one step with its `checks-changed`.
    await saveChecks(db, rows, askedAt, [...events, ...mergeableEvents(due, rows)]);
    await saveUnknown(db, marks);
  } catch (e) {
    for (const repo of count.keys()) addError(failed, repo, messageOf(e));
    count.clear();
  }
  for (const [repo, error] of failed) log(`CI read: ${repo}: ${error}`);
  log(`CI read: ${[...count.values()].reduce((a, b) => a + b, 0)} PRs of ${count.size} repos in ${sent} queries${failed.size ? `, ${failed.size} repos failed (in whole or in part)` : ""}`);
  return [...new Set([...failed.keys(), ...left, ...count.keys()])].map((repo): CiReadPass => ({
    repo, read: count.get(repo) ?? 0, ...(failed.has(repo) ? { error: failed.get(repo)! } : {}), ...(left.has(repo) ? { left: true } : {}),
  }));
}

/**
 * `mergeable-changed` for each PR whose mergeable state GitHub now reports as known at the head the mirror has, where the stored
 * one was not: the reducer drops a merge refusal on it, which it does not on `checks-changed`.
 */
function mergeableEvents(due: ReadonlyMap<string, readonly CiReadRow[]>, read: readonly { repo: string; number: number; head_oid: string; mergeable: string | null }[]): ItemEvent[] {
  const was = new Map([...due.values()].flat().map((r) => [`${r.repo}#${r.number}`, r]));
  const at = new Date().toISOString();
  return read.flatMap((r): ItemEvent[] => {
    const b = was.get(`${r.repo}#${r.number}`);
    if (!b || !knownMergeable(r.mergeable) || b.head !== r.head_oid) return [];
    if (b.checksHead === r.head_oid && b.mergeable === r.mergeable) return [];
    return [{ item: { repo: b.repo, number: b.number }, at, key: `mergeable:${r.mergeable}:${r.head_oid}`, kind: "mergeable-changed", mergeable: r.mergeable === "MERGEABLE" ? "mergeable" : "conflicting" }];
  });
}

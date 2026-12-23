// A PR whose mergeable state GitHub keeps reporting as unknown. The core's CI read (src/item/ci-poll.ts) reads such a PR each
// minute; once READS_BEFORE_REQUEST reads in a row at one head still showed it unknown, the PR is requested from GitHub's REST
// endpoint, which starts GitHub's mergeability job, once per head. An answer is stored by reading the PR's checks again; no
// answer marks the head stuck, and next() updates the branch once, which gives GitHub a new head to compute (src/item/next.ts).
// The counts are runner marks in lane_state (`mark`, step `mergeable-unknown:<number>`, the repo), dropped once the state is known.
import { spawn } from "node:child_process";
import type { Db } from "../db/index.ts";
import { loadLaneState, removeLaneState, saveLaneState } from "../data/jobs/index.ts";
import { slugOf } from "../owners.ts";
import { readEnvFor } from "../github/read.ts";
import type { PrChecks } from "../github/pr-checks.ts";

/** Reads in a row at one head that still showed an unknown state before GitHub's REST endpoint is asked (a count, not a clock). */
export const READS_BEFORE_REQUEST = 5;

/** One PR's unknown state at `head`: since when, the reads that showed it, whether the REST request was made and answered nothing. */
export type UnknownMark = { head: string; since: string; reads: number; requested: boolean; stuck: boolean };

const STEP = "mergeable-unknown:";
const MARK_DAYS = 7;
const known = (m: string | null): boolean => m === "MERGEABLE" || m === "CONFLICTING";
const idOf = (repo: string, number: number) => `${repo}#${number}`;

/** Every PR's unknown mark, keyed `repo#number`. */
export async function loadUnknownMarks(db: Db): Promise<Map<string, UnknownMark>> {
  const out = new Map<string, UnknownMark>();
  for (const r of (await loadLaneState(db, ["mark"])).values()) {
    if (!r.step.startsWith(STEP)) continue;
    try { out.set(idOf(r.repo, Number(r.step.slice(STEP.length))), JSON.parse(r.value) as UnknownMark); } catch { /* a mark that does not parse counts as none */ }
  }
  return out;
}

/** The mergeable state of a PR as GitHub's REST endpoint reports it (reading it starts GitHub's mergeability job); null while GitHub has not computed it. */
export type RestRead = (repo: string, number: number) => Promise<string | null>;

export const restMergeable: RestRead = async (repo, number) => {
  const args = ["api", `repos/${slugOf(repo)}/pulls/${number}`, "--jq", ".mergeable"];
  const env = await readEnvFor("gh", args);
  return await new Promise((resolve, reject) => {
    const p = spawn("gh", args, { stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, ...(env ? { env } : {}) });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(out.trim() === "true" ? "MERGEABLE" : out.trim() === "false" ? "CONFLICTING" : null) : reject(new Error(err.trim().slice(0, 200) || `gh exited ${code}`))));
  });
};

/**
 * Counts the reads of PRs (of any repos) that showed an unknown state, and drops the marks of those now known, closed or at a new
 * head. Returns the open PRs due for the REST request: READS_BEFORE_REQUEST reads at the head and not requested yet, each with its
 * mark as stored. One read of the marks and one write, however many PRs and repos.
 */
export async function noteUnknown(db: Db, read: readonly PrChecks[], at: string): Promise<UnknownPr[]> {
  if (!read.length) return [];
  const marks = await loadUnknownMarks(db);
  const put: UnknownPr[] = [], drop: ItemRef[] = [];
  const repos = new Set(read.map((r) => r.repo)), ids = new Set(read.map((r) => idOf(r.repo, r.number)));
  // A mark left by a PR the read no longer follows (its goal ended) goes after a week; one still unknown then is counted afresh.
  const old = new Date(Date.parse(at) - MARK_DAYS * 86_400_000).toISOString();
  for (const [id, m] of marks) {
    const cut = id.lastIndexOf("#"), repo = id.slice(0, cut);
    if (repos.has(repo) && m.since < old && !ids.has(id)) drop.push({ repo, number: Number(id.slice(cut + 1)) });
  }
  for (const r of read) {
    const m = marks.get(idOf(r.repo, r.number));
    if (r.state !== "OPEN" || known(r.mergeable)) { if (m) drop.push({ repo: r.repo, number: r.number }); continue; }
    const mark = m && m.head === r.head_oid ? { ...m, reads: m.reads + 1 } : { head: r.head_oid, since: at, reads: 1, requested: false, stuck: false };
    put.push({ repo: r.repo, number: r.number, mark });
  }
  if (drop.length && put.length) await db.write(async () => { await dropMarks(db, drop); await saveMarks(db, put); });
  else if (drop.length) await dropMarks(db, drop);
  else await saveMarks(db, put);
  return put.filter(({ mark: m }) => m.reads >= READS_BEFORE_REQUEST && !m.requested && !m.stuck);
}

type ItemRef = { repo: string; number: number };
/** A PR whose mergeable state is unknown, with its mark. */
export type UnknownPr = ItemRef & { mark: UnknownMark };

const dropMarks = async (db: Db, prs: readonly ItemRef[]): Promise<void> => { await removeLaneState(db, prs.map((p) => ({ kind: "mark", step: `${STEP}${p.number}`, repo: p.repo }))); };
const saveMarks = (db: Db, prs: readonly UnknownPr[]): Promise<void> =>
  saveLaneState(db, prs.map((p) => ({ kind: "mark", step: `${STEP}${p.number}`, repo: p.repo, value: JSON.stringify(p.mark) })));

/**
 * Requests each PR of `prs` (as noteUnknown gives them) from GitHub's REST endpoint, once per head. Returns those GitHub answered for
 * (their checks are to be read again) and those it did not, now marked stuck. A failed request leaves the PR for the next read.
 */
export async function requestUnknown(db: Db, prs: readonly UnknownPr[], read: RestRead, log: (line: string) => void = () => {}): Promise<{ answered: UnknownPr[]; stuck: UnknownPr[] }> {
  const put: UnknownPr[] = [];
  for (const { repo, number, mark } of prs) {
    try {
      put.push({ repo, number, mark: { ...mark, requested: true, stuck: (await read(repo, number)) === null } });
    } catch (e) { log(`CI read: ${repo}#${number}: the REST read of its mergeable state failed: ${e instanceof Error ? e.message : String(e)}`); }
  }
  await saveMarks(db, put);
  const answered = put.filter((p) => !p.mark.stuck), stuck = put.filter((p) => p.mark.stuck);
  const named = (list: readonly UnknownPr[]) => list.map((p) => `${p.repo}#${p.number}`).join(", ");
  if (put.length) log(`CI read: asked GitHub to compute the mergeable state of ${named(put)}${stuck.length ? `; still unknown: ${named(stuck)}` : ""}`);
  return { answered, stuck };
}

// A PR whose mergeable state GitHub keeps reporting as unknown. The core's CI read (src/item/ci-poll.ts) reads such a PR each
// minute; once READS_BEFORE_REQUEST reads in a row at one head still showed it unknown, the PR is requested from GitHub's REST
// endpoint, which starts GitHub's mergeability job, once per head. An answer is stored with the PR's reading; no
// answer marks the head stuck, and next() updates the branch once, which gives GitHub a new head to compute (src/item/next.ts).
// The counts are runner marks in lane_state (`mark`, step `mergeable-unknown:<number>`, the repo), dropped once the state is known.
import { spawn } from "node:child_process";
import type { Db } from "../db/index.ts";
import { mapLimit } from "../async-seq.ts";
import { changeMarks, type LaneStateRow } from "../data/jobs/index.ts";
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

/** The PRs' unknown marks among lane_state marks, keyed `repo#number`. */
function unknownMarks(marks: ReadonlyMap<string, LaneStateRow>): Map<string, UnknownMark> {
  const out = new Map<string, UnknownMark>();
  for (const r of marks.values()) {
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

type ItemRef = { repo: string; number: number };
/** A PR whose mergeable state is unknown, with its mark. */
export type UnknownPr = ItemRef & { mark: UnknownMark };
/** What a round of readings makes of the marks (countUnknown): those to store and those to drop. */
export type UnknownMarks = { put: UnknownPr[]; drop: ItemRef[] };

/**
 * Counts the readings `read` (PRs of any repos) that showed an unknown state against the stored marks (lane_state's, as
 * loadLaneState gives them): a PR still unknown at its head counts one more; the mark of one now known, closed or at a new head goes.
 */
export function countUnknown(stored: ReadonlyMap<string, LaneStateRow>, read: readonly PrChecks[], at: string): UnknownMarks {
  const marks = unknownMarks(stored);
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
  return { put, drop };
}

/** Requests in flight at once. */
const REQUESTS_AT_ONCE = 4;

/**
 * Requests from GitHub's REST endpoint, once per head, the state of each PR of `marks.put` with READS_BEFORE_REQUEST reads at its head.
 * Returns the states it answered, by `repo#number`, whose marks move to `drop`, and the PRs it did not answer for, now marked stuck.
 * A failed request leaves the PR for the next read, and so does `timeUp` once true. Writes nothing: `marks` is changed for the caller to store (saveUnknown).
 */
export async function requestUnknown(marks: UnknownMarks, read: RestRead, log: (line: string) => void = () => {}, timeUp: () => Promise<boolean> = async () => false): Promise<{ answered: Map<string, string>; stuck: UnknownPr[] }> {
  const ask = marks.put.filter(({ mark: m }) => m.reads >= READS_BEFORE_REQUEST && !m.requested && !m.stuck);
  const answered = new Map<string, string>(), stuck: UnknownPr[] = [];
  let stop = false;
  await mapLimit(ask, REQUESTS_AT_ONCE, async (p) => {
    if (stop ||= await timeUp()) return;
    try {
      const state = await read(p.repo, p.number);
      if (state === null) { p.mark = { ...p.mark, requested: true, stuck: true }; stuck.push(p); } else answered.set(idOf(p.repo, p.number), state);
    } catch (e) { log(`CI read: ${p.repo}#${p.number}: the REST read of its mergeable state failed: ${e instanceof Error ? e.message : String(e)}`); }
  });
  marks.put = marks.put.filter((p) => !answered.has(idOf(p.repo, p.number)));
  marks.drop.push(...ask.filter((p) => answered.has(idOf(p.repo, p.number))).map(({ repo, number }) => ({ repo, number })));
  if (answered.size || stuck.length) log(`CI read: asked GitHub to compute the mergeable state of ${[...answered.keys(), ...stuck.map((s) => idOf(s.repo, s.number))].join(", ")}${stuck.length ? `; still unknown: ${stuck.map((s) => idOf(s.repo, s.number)).join(", ")}` : ""}`);
  return { answered, stuck };
}

/** Stores what a round made of the marks. One round trip. */
export async function saveUnknown(db: Db, marks: UnknownMarks): Promise<void> {
  await changeMarks(db, {
    put: marks.put.map((p) => ({ step: `${STEP}${p.number}`, repo: p.repo, value: JSON.stringify(p.mark) })),
    drop: marks.drop.map((p) => ({ step: `${STEP}${p.number}`, repo: p.repo })),
  });
}

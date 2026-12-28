// The quiet check of a repo's merge pass. A lane is due on every wake and, while the repo has a merge queue or a car in flight, once
// a minute, since CI and the default branch move outside AutoCraft; most of those passes would find what the last one found. This
// reads what a pass acts on as one text: the queue, the cars, the live tasks of their PRs and the repo's switches (one wave of the
// database), the default branch head and each car's check counts (one query of GitHub). A pass that finds the text the last full
// pass was started with has nothing to do. It is null, and the pass runs in full, whenever a pass does more than wait for that text
// to change: a car that is not running CI with checks to come, one that failed or carries a note, a failed read.
import { createHash } from "node:crypto";
import type { Db } from "../../db/index.ts";
import { loadQuietState } from "../../data/merge/index.ts";
import { liveOwnSideResolutions } from "../../data/task/index.ts";
import { perAlias, type Field } from "../../github/aliased.ts";
import { branchOf } from "../../github/fork.ts";
import type { Querier } from "../../mirror.ts";
import { ghNameOf, ownerOf } from "../../owners.ts";
import { codeVersion } from "../../runner/core-health.ts";

/** A full pass runs at least this often in a repo with a queue or a car, whatever the quiet check says (registry "Merge queue poll"). */
export const FULL_PASS_MS = 5 * 60_000;

type Counts = { state?: string; count?: number }[] | null;
type Tip = { statusCheckRollup?: { contexts?: { totalCount?: number; checkRunCountsByState?: Counts; statusContextCountsByState?: Counts } } | null; checkSuites?: { totalCount?: number } } | null;

/** Check states with a result to come; a car none of whose checks is in one of them ended its CI. */
const UNENDED = new Set(["QUEUED", "IN_PROGRESS", "PENDING", "WAITING", "REQUESTED", "EXPECTED"]);
/** Results that fail nothing. */
const FINE = new Set(["SUCCESS", "SKIPPED", "NEUTRAL", "COMPLETED"]);

const fieldOf = (repo: string, branch: string, tips: readonly string[]): Field => ({
  vars: { o: ownerOf(repo), n: ghNameOf(repo), b: `refs/heads/${branch}` }, decl: "$o: String!, $n: String!, $b: String!",
  body: `repository(owner: $o, name: $n) { main: ref(qualifiedName: $b) { target { oid } }${tips.map((sha, i) => ` c${i}: object(oid: "${sha}") { ... on Commit { checkSuites(first: 1) { totalCount } statusCheckRollup { contexts(first: 1) { totalCount checkRunCountsByState { state count } statusContextCountsByState { state count } } } } }`).join("")} }`,
});

/** A car's check counts as text; null when its CI has nothing to come, failed, or reported nothing. */
function countsOf(tip: Tip): string | null {
  const c = tip?.statusCheckRollup?.contexts;
  if (!c?.totalCount) return null;
  const all = [...(c.checkRunCountsByState ?? []), ...(c.statusContextCountsByState ?? [])].filter((x) => (x.count ?? 0) > 0);
  if (!all.some((x) => UNENDED.has(x.state ?? "")) || all.some((x) => !UNENDED.has(x.state ?? "") && !FINE.has(x.state ?? ""))) return null;
  return `${tip?.checkSuites?.totalCount ?? 0} ${all.map((x) => `${x.state}=${x.count}`).sort().join(",")}`;
}

const SHA = /^[0-9a-f]{40}$/;

/** What a pass of `repo` acts on, as a hash of the text; null when the pass is to run in full. One round trip and one GitHub query. */
export async function quietText(db: Db, repo: string, querier: Querier): Promise<string | null> {
  // A queued PR can wait for the conflict resolution of one that is out of the queue.
  const [s, branch, resolutions] = await db.together(() => Promise.all([loadQuietState(db, repo), branchOf(db, repo), liveOwnSideResolutions(db, repo)]));
  if (!s.quiet || s.tips.some((t) => !SHA.test(t))) return null;
  const [a] = await perAlias(querier, [fieldOf(repo, branch, s.tips)]);
  if (!a || "error" in a || !a.node) return null;
  const main = (a.node.main as { target?: { oid?: string } } | null)?.target?.oid;
  const cars = s.tips.map((_, i) => countsOf(a.node![`c${i}`] as Tip));
  if (!main || cars.some((c) => c === null)) return null;
  return createHash("sha256").update([codeVersion(), s.text, JSON.stringify(resolutions), main, ...cars].join("\n")).digest("hex");
}

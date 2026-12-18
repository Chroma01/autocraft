// The repo switches (control), one set per tracked repo (src/core/scope.ts SwitchName). Review (`tracked_repos.pipeline`), Fix
// (`fix_on`) and Merge (`merge_on`) gate AutoCraft's automatic work, the work nobody started, approved or asked for: Review its
// triage and reviews, Fix its own pushes on that work, Merge the automatic merge rule. Fix and Merge count only while Review is on
// (gatesOf), and switching Review off switches them off. Fix red main (`mainfix`) is an approval of its own
// (mainfix-approval.ts), read and flipped here beside them. The global switch (settings `pipeline_enabled`) stays above all of them.
import type { SelectQueryBuilder } from "kysely";
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { resolveKeys, type KeySource } from "../keys.ts";
import { gatesOf, GATES_OFF, repoInScope, type AutoSwitch, type RepoGates, type SwitchName } from "../../core/scope.ts";
import { repoScopeCols, repoScopeOf } from "./scope.ts";
import { MAINFIX_APPROVAL_STEP, setMainFixApproval } from "./mainfix-approval.ts";
import { SETTINGS } from "./settings.ts";
import { RepoSwitchError, setRepoSwitches } from "./repos.ts";
import type { RepoGuard, RepoSwitchRow, SwitchedOn, SwitchState, TrackedRepo } from "./types.ts";

type RepoKeys = string[] | KeySource;

/** The distinct repos a key set names, as a one-column select. A list of names is bound as one JSON parameter. */
function repoSet(db: Db, repos: RepoKeys): SelectQueryBuilder<any, any, { repo: string }> {
  const k = queryDb(db).k as any;
  const names = repos as unknown[];
  if (Array.isArray(repos) && (!names.length || typeof names[0] === "string")) return k.selectFrom(kx.valuesTable(db, [...new Set(names as string[])].map((repo) => ({ repo })), { repo: "text" }, "rk")).select("rk.repo");
  return k.selectFrom(resolveKeys(db, repos as KeySource, "kk")).select("kk.repo").distinct();
}

const isEmpty = (repos: RepoKeys): boolean => Array.isArray(repos) && repos.length === 0;

/** The switches of each tracked repo of `repos` (`"all"`: every tracked repo), Fix red main among them. An untracked repo has no entry. */
export async function loadRepoSwitches(db: Db, repos: RepoKeys | "all"): Promise<Map<string, RepoSwitchRow>> {
  if (repos !== "all" && isEmpty(repos)) return new Map();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.tracked_repos as t")
    .leftJoin("main.repo_step_approvals as fa", (j) => j.onRef("fa.repo", "=", "t.name").on("fa.step", "=", MAINFIX_APPROVAL_STEP))
    .select(["t.name as name", "t.pipeline as pipeline", "t.switched_by as switched_by", "t.switched_at as switched_at", "t.fix_on as fix_on", "t.fix_by as fix_by",
      "t.fix_at as fix_at", "t.merge_on as merge_on", "t.merge_by as merge_by", "t.merge_at as merge_at", "fa.repo as mainfix", "fa.by as mainfix_by", "fa.at as mainfix_at"])
    .$if(repos !== "all", (b) => b.where("t.name", "in", repoSet(db, repos as RepoKeys))).orderBy("t.name"));
  return new Map(rows.map((r) => {
    const review = { on: Number(r.pipeline) === 1, by: r.switched_by, at: r.switched_at };
    const switches: Record<SwitchName, SwitchState> = {
      review, fix: { on: Number(r.fix_on) === 1, by: r.fix_by, at: r.fix_at }, merge: { on: Number(r.merge_on) === 1, by: r.merge_by, at: r.merge_at },
      mainfix: { on: r.mainfix !== null, by: r.mainfix_by, at: r.mainfix_at },
    };
    return [r.name, { repo: r.name, ...review, switches }];
  }));
}

/** The gates of a tracked repo's switches (gatesOf): all closed for an untracked repo. */
export const repoGates = (t: Pick<TrackedRepo, "on" | "fix" | "merge"> | undefined): RepoGates => (t ? gatesOf({ review: t.on, fix: t.fix, merge: t.merge }) : GATES_OFF);

/**
 * Flips one switch of a tracked repo: Review, Fix or Merge through setRepoSwitches (audited `repo-pipeline`), Fix red main through
 * setMainFixApproval (audited `mainfix-approve` or `mainfix-revoke`). Whether it changed; throws RepoSwitchError as they do.
 */
export async function setRepoSwitch(db: Db, repo: string, name: SwitchName, on: boolean, by: string): Promise<boolean> {
  if (name === "mainfix") {
    try {
      return await setMainFixApproval(db, by, repo, on);
    } catch (e) {
      throw new RepoSwitchError((e as Error).message);
    }
  }
  return (await setRepoSwitches(db, [{ repo, on, switch: name as AutoSwitch }], by)).changed.length > 0;
}

/** The repos of `repos` (`"all"`: every tracked repo) whose Review switch is on. */
export async function onRepos(db: Db, repos: readonly string[] | "all"): Promise<Set<string>> {
  return new Set([...await loadRepoSwitches(db, repos === "all" ? repos : [...repos])].filter(([, s]) => s.on).map(([name]) => name));
}

/** Whether the repo's Review switch is on (false for an untracked repo). */
export const repoOn = async (db: Db, repo: string): Promise<boolean> => (await onRepos(db, [repo])).has(repo);

/**
 * The repo switches as gates, the global switch and the Fix red main approvals a GitHub write is gated on, read now and never from the snapshot.
 * Every repo asked for has an entry; an untracked one is off. The global switch counts as on while the pipeline is on or draining, as the
 * guard has always read it.
 */
export async function loadRepoGuards(db: Db, repos: RepoKeys): Promise<Map<string, RepoGuard>> {
  const out = new Map<string, RepoGuard>();
  if (isEmpty(repos)) return out;
  const q = queryDb(db);
  const [rows, sw] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom(repoSet(db, repos).as("rk")).leftJoin("main.tracked_repos as t", "t.name", "rk.repo")
      .leftJoin("main.repo_step_approvals as fa", (j) => j.onRef("fa.repo", "=", "rk.repo").on("fa.step", "=", MAINFIX_APPROVAL_STEP))
      .select(["rk.repo as repo", "t.pipeline as pipeline", "t.fix_on as fix_on", "t.merge_on as merge_on", "t.name as tracked", "fa.repo as mainFix"])),
    q.get(q.k.selectFrom("main.settings").select("value").where("key", "=", "pipeline_enabled")),
  ]));
  const pipelineOn = SETTINGS.pipelineWrites.read(sw?.value ?? undefined) as boolean;
  for (const r of rows) {
    const g = gatesOf({ review: Number(r.pipeline) === 1, fix: Number(r.fix_on) === 1, merge: Number(r.merge_on) === 1 });
    out.set(r.repo, { on: g.review, fix: g.fix, merge: g.merge, pipelineOn, mainFix: r.tracked !== null && r.mainFix !== null });
  }
  return out;
}

/**
 * Why Act cannot run for each repo, null when it can: the pipeline is off or draining, the repo is out of scope for cards (off, with no
 * live workflow and no close a person asked for), or the Act limit is 0. `defaults` are the step defaults of the daily limits, for an Act
 * limit nobody set.
 */
export async function loadActBlocked(db: Db, repos: RepoKeys, defaults?: Record<string, number | null>): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  if (isEmpty(repos)) return out;
  const q = queryDb(db);
  const [rows, sw, act] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom(repoSet(db, repos).as("rk")).leftJoin("main.tracked_repos as t", "t.name", "rk.repo")
      .select((eb) => ["rk.repo as repo", "t.name as tracked", ...repoScopeCols(eb, "t")])),
    q.get(q.k.selectFrom("main.settings").select("value").where("key", "=", "pipeline_enabled")),
    q.get(q.k.selectFrom("main.stage_limits").select(["per_day", "limit_set"]).where("step", "=", "act")),
  ]));
  const raw = sw?.value ?? undefined;
  const off = SETTINGS.pipelineEnabled.read(raw) ? null : SETTINGS.pipelineDraining.read(raw) ? "the pipeline is draining" : "the pipeline is off";
  const perDay = act && act.limit_set === 1 ? act.per_day : defaults?.act ?? null;
  for (const r of rows) {
    const inScope = repoInScope(r.tracked === null ? undefined : repoScopeOf(r as any), "cards");
    out.set(r.repo, off ?? (!inScope ? `automatic work is off for ${r.repo}` : perDay === 0 ? "the daily limit of Act is 0" : null));
  }
  return out;
}

/** Who switched the tracked repo's Review on and when, null while it is off; a switch nobody flipped since it was recorded counts as its adder's. */
export const switchedOn = (t: TrackedRepo | undefined): SwitchedOn | null =>
  (t?.on ? { by: t.switchedBy ?? t.addedBy ?? "", at: t.switchedAt ?? t.addedAt ?? "" } : null);

/** Why Act cannot run for the repo now; null when it can. */
export const actBlocked = async (db: Db, repo: string): Promise<string | null> => (await loadActBlocked(db, [repo])).get(repo) ?? null;

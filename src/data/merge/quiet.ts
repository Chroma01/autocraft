// What the quiet check of a repo's merge pass reads of the database (src/merge/train/quiet.ts), in one wave.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import { ACTIVE_BATCH } from "./types.ts";

/**
 * The repo's queue, its paused PRs and those whose approved version rides in a car, its cars, the live tasks of the queued PRs, its
 * default branch mark, its switches and settings and the global switch, as one text; `quiet`: every car runs its CI with no failure and no note; `tips`: the cars' tips, by car id.
 */
export async function loadQuietState(db: Db, repo: string): Promise<{ text: string; quiet: boolean; tips: string[] }> {
  const q = queryDb(db);
  const [prs, cars, state, tasks, trip, tracked, settings] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom("item_state").select(["number", "merge_head", "merge_queued_at", "merge_paused", "merge_riding", "approved_by", "started_by", "weight", "red_main"]).where("repo", "=", repo)
      .where((eb) => eb.or([eb("merge_head", "is not", null), eb("merge_paused", "is not", null), eb("merge_riding", "is not", null)])).orderBy("number")),
    q.all(q.k.selectFrom("merge_batches").select(["id", "state", "commit_sha", "updated_at", "pr_number", "burst_id", "summary", "first_failed_at", "fix_at"]).where("repo", "=", repo).where("state", "in", ACTIVE_BATCH).orderBy("id")),
    q.all(q.k.selectFrom("merge_repo_state").select(["main_sha", "updated_at"]).where("repo", "=", repo)),
    q.all(q.k.selectFrom("tasks").select(["id", "state"]).where("repo", "=", repo).where("state", "in", ["queued", "running"])
      .where("number", "in", (eb) => eb.selectFrom("item_state").select("item_state.number").where("item_state.repo", "=", repo).where("item_state.merge_head", "is not", null)).orderBy("id")),
    q.all(q.k.selectFrom("stage_trips").select(["active", "tripped_at", "expires_at"]).where("stage", "=", `merge:${repo}`)),
    q.all(q.k.selectFrom("tracked_repos").select(["enabled", "pipeline", "merge_on"]).where("name", "=", repo)),
    q.all(q.k.selectFrom("settings").select(["key", "value"]).where((eb) => eb.or([eb("key", "like", `%:${repo}`), eb("key", "=", "pipeline_enabled")])).orderBy("key")),
  ]));
  return {
    text: JSON.stringify([prs, cars, state, tasks, trip, tracked, settings].map((rows) => rows.map((r) => Object.values(r).map(String)))),
    quiet: cars.every((c) => c.state === "open" && c.pr_number !== null && c.burst_id !== null && c.summary === null && c.first_failed_at === null && c.fix_at === null),
    tips: cars.map((c) => c.commit_sha),
  };
}

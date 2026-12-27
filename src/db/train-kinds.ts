// Once: the tables of the merge train in a database made before cars were checked in the build pods allow the job of that check and the
// verdicts that rest on it (src/train/types.ts Job, Verdict).
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";
import { widenCheck, widenCheckPg } from "./widen-check.ts";

export function widenTrainKinds(db: DatabaseSync): void {
  widenCheck(db, "train_jobs", "'resolution', 'diagnosis')", "'resolution', 'diagnosis', 'car check')");
  widenCheck(db, "train_verdicts", "'elimination', 'probe')", "'elimination', 'probe', 'check')");
}

export const widenTrainJobsPg = (client: PgClient): Promise<void> => widenCheckPg(client, {
  table: "train_jobs", has: "diagnosis", lacks: "car check", name: "train_jobs_kind_car_check", check: "kind IN ('build', 'resolution', 'diagnosis', 'car check')",
});
export const widenTrainVerdictsPg = (client: PgClient): Promise<void> => widenCheckPg(client, {
  table: "train_verdicts", has: "elimination", lacks: "check", name: "train_verdicts_source_check_added", check: "source IN ('model', 'elimination', 'probe', 'check')",
});

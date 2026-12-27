// Once: the tables of the merge train in a database made before cars were checked in the build pods, or before a model read why a car
// failed, allow the jobs of these and the verdicts that rest on the check (src/train/types.ts Job, Verdict).
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";
import { widenCheck, widenCheckPg } from "./widen-check.ts";

export function widenTrainKinds(db: DatabaseSync): void {
  widenCheck(db, "train_jobs", "'resolution', 'diagnosis')", "'resolution', 'diagnosis', 'car check', 'car read')");
  widenCheck(db, "train_jobs", "'diagnosis', 'car check')", "'diagnosis', 'car check', 'car read')");
  widenCheck(db, "train_verdicts", "'elimination', 'probe')", "'elimination', 'probe', 'check')");
}

export const widenTrainJobsPg = (client: PgClient): Promise<void> => widenCheckPg(client, {
  table: "train_jobs", has: "diagnosis", lacks: "car read", name: "train_jobs_kind_car_read", check: "kind IN ('build', 'resolution', 'diagnosis', 'car check', 'car read')",
});
export const widenTrainVerdictsPg = (client: PgClient): Promise<void> => widenCheckPg(client, {
  table: "train_verdicts", has: "elimination", lacks: "check", name: "train_verdicts_source_check_added", check: "source IN ('model', 'elimination', 'probe', 'check')",
});

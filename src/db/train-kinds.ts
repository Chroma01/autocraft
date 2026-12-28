// Once: the tables of the merge train in a database made before cars were checked in the build pods, or before a model read why a car
// failed, or before a PR could land without a car, or before a model looked at the line, allow the jobs of these, the verdicts that rest on
// the check, and the end of such a landing (src/train/types.ts Job, Verdict, RetireCause).
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";
import { widenCheck, widenCheckPg } from "./widen-check.ts";

export function widenTrainKinds(db: DatabaseSync): void {
  widenCheck(db, "train_jobs", "'resolution', 'diagnosis')", "'resolution', 'diagnosis', 'car check', 'car read', 'line look')");
  widenCheck(db, "train_jobs", "'diagnosis', 'car check')", "'diagnosis', 'car check', 'car read', 'line look')");
  widenCheck(db, "train_jobs", "'car check', 'car read')", "'car check', 'car read', 'line look')");
  widenCheck(db, "train_verdicts", "'elimination', 'probe')", "'elimination', 'probe', 'check')");
  widenCheck(db, "train_cars", "'probe read', 'switched off')", "'probe read', 'switched off', 'not landed')");
}

export const widenTrainJobsPg = (client: PgClient): Promise<void> => widenCheckPg(client, {
  table: "train_jobs", has: "diagnosis", lacks: "line look", name: "train_jobs_kind_line_look", check: "kind IN ('build', 'resolution', 'diagnosis', 'car check', 'car read', 'line look')",
});
export const widenTrainVerdictsPg = (client: PgClient): Promise<void> => widenCheckPg(client, {
  table: "train_verdicts", has: "elimination", lacks: "check", name: "train_verdicts_source_check_added", check: "source IN ('model', 'elimination', 'probe', 'check')",
});
export const widenTrainCarsPg = (client: PgClient): Promise<void> => widenCheckPg(client, {
  table: "train_cars", has: "switched off", lacks: "not landed", name: "train_cars_end_cause_not_landed", check: "end_cause IN ('member out', 'car below replaced', 'split', 'conflict', 'probe read', 'switched off', 'not landed')",
});

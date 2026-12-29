// Once: the tasks table of a database made before the `plan` task kind gets the CHECK that allows it (src/task/contract.ts TASK_KINDS).
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";
import { widenCheck, widenCheckPg } from "./widen-check.ts";

/** The end of the list of tasks.kind's CHECK in src/schema.sql, before `plan` and with it. */
export const widenTaskKinds = (db: DatabaseSync): void => widenCheck(db, "tasks", "'implement', 'do')", "'implement', 'plan', 'do')");

export const widenTaskKindsPg = (client: PgClient): Promise<void> => widenCheckPg(client, {
  table: "tasks", has: "implement", lacks: "plan", but: "pushes", name: "tasks_kind_plan_check",
  check: "kind IN ('review', 'fix', 'ci-fix', 'conflict', 'update', 'implement', 'plan', 'do')",
});

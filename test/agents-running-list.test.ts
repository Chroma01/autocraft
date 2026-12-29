// The live task list behind Agents' Running list and Home's running runs: a backlog of queued tasks older than a running one must not
// push that running task out of the list. The list is capped; the queued backlog fills the cap first when it is oldest-first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { world } from "./world-db.ts";
import type { Db } from "../src/db/index.ts";
import { insertTask } from "../src/data/task/index.ts";
import { loadLiveTasks } from "../src/data/views/core-items.ts";
import { queryDb, type QueryDb, type QueryOpts } from "../src/db/query-db.ts";
import type { Compilable } from "kysely";

test("a running task stays in the live list behind a queued backlog larger than the cap", async () => {
  const w = await (await world()).repo();
  const db = w.db as unknown as Db;
  const q = queryDb(db);
  const base = Date.parse("2026-12-29T00:00:00Z");
  const at = (s: number) => new Date(base + s * 1000).toISOString();

  // Queued review tasks on other items, all older than the running one (they do not push, so no live-task conflict).
  const cap = 5;
  for (let n = 1; n <= cap + 3; n++) {
    await insertTask(db, { item: { repo: "app", number: n }, kind: "review", scope: null, pushes: false, instruction: "review", trigger: {},
      requestedBy: null, headAtStart: null }, at(n));
  }
  // A task that is running: created after the backlog.
  const running = await insertTask(db, { item: { repo: "app", number: 900 }, kind: "fix", scope: null, pushes: true, instruction: "fix", trigger: {},
    requestedBy: null, headAtStart: null }, at(1000));
  await q.run(q.k.updateTable("main.tasks").set({ state: "running" }).where("id", "=", running.id));

  const live = await loadLiveTasks(db, ["app"], cap);
  const states = new Map(live.map((t) => [t.id, t.state]));
  assert.equal(states.get(running.id), "running", "the running task is in the list whatever the queued backlog");
  assert.ok(live.length <= cap * 2, "the list stays bounded by the cap");
  w.close();
});

test("a task that moves from queued to running between the two reads is listed once", async () => {
  const w = await (await world()).repo();
  const db = w.db as unknown as Db;
  const q = queryDb(db);
  const task = await insertTask(db, { item: { repo: "app", number: 1 }, kind: "fix", scope: null, pushes: true, instruction: "fix", trigger: {},
    requestedBy: null, headAtStart: null }, new Date(Date.parse("2026-12-29T00:00:00Z")).toISOString());

  // The queued read runs first and sees the task queued; it then moves to running before the running read runs. Both reads
  // return its id, so the live list must load it once.
  const realAll = q.all.bind(q) as QueryDb["all"];
  let moved!: () => void;
  const gate = new Promise<void>((resolve) => (moved = resolve));
  const racing = new Proxy(db, {
    get(target, prop) {
      if (prop !== "all") {
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      }
      return async (query: Compilable<unknown>, opts?: QueryOpts) => {
        const { parameters } = query.compile();
        if (parameters.includes("running")) {
          await gate;
          return realAll(query, opts);
        }
        const rows = await realAll(query, opts);
        if (parameters.includes("queued")) {
          await q.run(q.k.updateTable("main.tasks").set({ state: "running" }).where("id", "=", task.id));
          moved();
        }
        return rows;
      };
    },
  }) as Db;

  const live = await loadLiveTasks(racing, ["app"], 5);
  assert.deepEqual(live.map((t) => t.id), [task.id], "the task is listed once, not once per read");
  w.close();
});

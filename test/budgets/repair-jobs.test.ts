// Every job of a repair batch (src/repair/step.ts) of the largest size stays within the limit of database round trips: the build, the
// conflict of a member, the push that takes its resolution, the pull request, and the look at it once it is open. The git work is
// done for real in a local repository; the batch's first job among a hundred waiting pull requests: job-trips-core.test.ts.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { addResolution } from "../../src/data/landing/index.ts";
import { liveBatches } from "../../src/data/repair/index.ts";
import { writeSetting } from "../../src/data/control/index.ts";
import { JOB_TRIPS_LIMIT } from "../../src/db/path-meter.ts";
import { testRedirect } from "../../src/db/role.ts";
import { drainInbox } from "../../src/item/events.ts";
import { installFactsDeps } from "../../src/item/facts.ts";
import { repairStep } from "../../src/repair/run.ts";
import { REPAIR_MAX } from "../../src/repair/step.ts";
import { OPENED, repairBatchOf } from "../helpers/repair-git.ts";
import { measure } from "../helpers/query-count.ts";
import { T1, world } from "../world-db.ts";
import { asJob, warmHandle } from "./budget.ts";

// The jobs load facts as production does, in one statement.
process.env.AUTOCRAFT_FACTS_ONE_QUERY = "1";

/** What the job shell itself costs around the step (test/budgets/job-shell.test.ts), with room. */
const SHELL_TRIPS = 4;
/** The most statements one job of the step sends: on SQLite, which has no round trips, this is what bounds it (the largest job sends 14 today). */
const STATEMENTS_LIMIT = 24;

afterEach(() => installFactsDeps({}));

test("each job of a full repair batch stays within the limit of round trips", async () => {
  const w = await (await world()).repo();
  installFactsDeps({ sensitive: async () => ({ reasons: [], mergeBase: "b".repeat(40) }), readHead: async () => ({ kind: "skip", why: "not read in this test" }) });
  await writeSetting(w.db, "core_v2", "1");
  const numbers = Array.from({ length: REPAIR_MAX }, (_, i) => i + 1), last = numbers.at(-1)!;
  const x = await repairBatchOf(w, numbers, last);
  await w.pr(OPENED, { head: "f".repeat(40), author: "autocraft-box", ci: "pending" });
  if (testRedirect()) await warmHandle(w.db);
  let now = Date.parse(T1);
  const job = async (says: RegExp): Promise<void> => {
    now += 3 * 60_000;
    const at = new Date(now).toISOString();
    let note = "";
    const m = await measure(w.db, () => asJob(w.db, async () => { note = (await repairStep(w.db, at, { github: x.gh })).note; }));
    console.log(`repair job (${note}): ${m.statements} statements, ${m.roundTrips} round trips`);
    assert.match(note, says);
    assert.ok(m.statements <= STATEMENTS_LIMIT, `${note}: ${m.statements} statements, limit ${STATEMENTS_LIMIT}: ${[...m.texts].map(([t, n]) => `\n  ${n} ${t}`).join("")}`);
    assert.ok(m.roundTrips + SHELL_TRIPS <= JOB_TRIPS_LIMIT, `${note}: ${m.roundTrips} round trips and the job shell's, limit ${JOB_TRIPS_LIMIT}: ${[...m.texts].map(([t, n]) => `\n  ${n} ${t}`).join("")}`);
    await drainInbox(w.db, at);
  };
  await job(/it is built onto/);
  await job(/merged #1, .* onto/);
  await job(new RegExp(`the conflict of #${last} is resolved`));
  const { tip } = (await liveBatches(w.db))[0]!, head = x.heads.get(last)!;
  await addResolution(w.db, { repo: "app", number: last, head }, { commit: await x.commit([head, tip!], { "a.txt": "both\n" }), base: tip!, taskId: null, at: T1 });
  await job(new RegExp(`merged #${last}$`));
  await job(new RegExp(`opened #${OPENED}`));
  await job(new RegExp(`#${OPENED} has the work of`));
  await job(new RegExp(`#${OPENED} is worked on`));
  // Its author pushes to the first member: the batch ends, and the others go on in a new one.
  await w.db.prepare("UPDATE items SET head_oid = ? WHERE repo = 'app' AND number = 1").run("e".repeat(40));
  await job(/ends: #1 left/);
  await job(/ended: #1 left/);
  assert.deepEqual((await liveBatches(w.db)).map((b) => b.members.length), [REPAIR_MAX - 1]);
});

// Drops all of a Postgres suite run's databases (`t_<run>_*`) on the server of AUTOCRAFT_TEST_PG_URL:
//
//   node test/pg-drop-run.ts <run>
//
// test/pg-suite.ts runs it with spawnSync from the 'exit' handler of the process that owns the run. It is a process of its own
// because an 'exit' handler cannot wait for a query, and dropping on 'beforeExit' instead removed the databases whenever a
// test's event loop emptied for a moment. The run's sessions are ended first, all at once. Then the databases are dropped through
// DROPS clients at once: each DROP DATABASE waits for a checkpoint that the server forces, and drops sent together wait for the
// same one, where drops one after another each wait for their own (on a busy server, seconds each). A drop that fails is written
// to stderr and the others still go. A client that cannot connect, or loses its connection, stops and the others take its
// databases. The exit code is non-zero if a drop failed or a database was left that no client was left to drop.
import pg from "pg";

/** Databases dropped at once. */
const DROPS = 4;

const server = process.env.AUTOCRAFT_TEST_PG_URL;
const run = process.argv[2] ?? "";
if (!server) throw new Error("pg-drop-run: AUTOCRAFT_TEST_PG_URL is not set");
if (!/^[a-z0-9]+$/.test(run)) throw new Error(`pg-drop-run: not a run id: ${JSON.stringify(run)}`);

const prefix = `t_${run}_`;
/** Clients whose connection was lost: pg emits 'error' on them, and they cannot run another query. */
const lost = new Set<pg.Client>();
const client = async (): Promise<pg.Client> => {
  const c = new pg.Client({ connectionString: server, application_name: "autocraft-test-suite" });
  // Without a listener the 'error' of a lost connection would end this process and cut off the other clients' drops.
  c.on("error", (e) => {
    lost.add(c);
    process.stderr.write(`pg-drop-run: connection lost: ${e.message}\n`);
  });
  await c.connect();
  return c;
};

const c = await client();
let names: string[];
try {
  // All at once: DROP DATABASE ... FORCE waits 100 ms for the connections of each database in turn.
  await c.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE starts_with(datname, $1)", [prefix]);
  names = ((await c.query("SELECT datname FROM pg_database WHERE starts_with(datname, $1)", [prefix])).rows as { datname: string }[]).map((r) => r.datname);
} finally {
  await c.end();
}

let dropped = 0, failed = false;
const left = [...names];
await Promise.all(Array.from({ length: Math.min(DROPS, left.length) }, async () => {
  let d: pg.Client;
  try {
    d = await client();
  } catch (e) {
    // The other clients take this one's share; what is left in `left` at the end fails the run.
    process.stderr.write(`pg-drop-run: cannot connect to drop databases: ${(e as Error).message}\n`);
    return;
  }
  try {
    for (let name = left.shift(); name !== undefined; name = left.shift()) {
      try {
        await d.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
        dropped++;
      } catch (e) {
        if (lost.has(d)) {
          // The connection died under this drop: it may not have run, so another client takes the name, and this one stops.
          left.unshift(name);
          return;
        }
        failed = true;
        process.stderr.write(`pg-drop-run: DROP DATABASE ${name} failed: ${(e as Error).message}\n`);
      }
    }
  } finally {
    await d.end().catch(() => undefined);
  }
}));
if (left.length) process.stderr.write(`pg-drop-run: no connection was left to drop ${left.join(", ")}\n`);
if (failed || left.length) {
  process.stderr.write(`pg-drop-run: ${dropped} of the ${names.length} databases of run ${run} dropped\n`);
  process.exitCode = 1;
}

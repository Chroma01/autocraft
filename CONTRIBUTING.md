# Contributing to AutoCraft

## Project Structure

AutoCraft uses a TypeScript backend with a SQLite or Postgres database and a separate web frontend. Refer to the [README](README.md) for setup, [pipeline documentation](docs/pipeline.md) for stage details, and [operations](docs/operations.md) for running the service.

Key directories:
- `src/cli.ts`: CLI entry point.
- `src/item/`: The item core: each item's state, `next()`, the reducer, facts, `view()` and questions.
- `src/task/`: Tasks of the item session: the session, the gate every push goes through, the task kinds and the retry rule.
- `src/effects/`: The outbox of writes the reducer asks for (comments, issues, merges as a person) and their writers.
- `src/commands/`: Reading what people send and `request()`, the one call every surface makes.
- `src/merge/adapter.ts`: How the item core merges: directly when CI is fresh, else in a batch.
- `src/data/item/`, `src/data/task/`: Reads and writes of the item core's tables (`item_state`, `questions`, `item_events`, `effects`, `tasks`, `task_runs`).
- `src/runner/`: Pipeline execution: the jobs of every step, the item core's among them.
- `src/stages/registry.ts`: Stage definitions.
- `src/skills/registry.ts`: The skills people start on an item, their sequences and the lists generated from them.
- `src/github/write.ts`: GitHub API writes.
- `src/dash/` and `web/`: Dashboard and frontend.
- `test/`: Test suite.

## Local Development

`package.json` declares Node >=24 and the project’s pnpm version. These commands are available:

```sh
pnpm test           # Run the test suite on SQLite (scripts/test.ts); file names after it run only those
pnpm test:pg:suite  # Run the suite on a throwaway Postgres in Docker (scripts/pg-test.sh)
pnpm test:pg        # Run only the Postgres tests
pnpm check          # TypeScript, lint and generated-document checks
pnpm lint           # Oxlint with the rules in oxlint.config.ts
pnpm docs           # Regenerate marked documentation blocks
pnpm -C web dev     # Frontend development server with mock data; no backend integration
```

Both suites end with the slowest files and tests (`--slowest N` sets how many) and write the full output to a log file; a failed run also lists each failing test by file and suite path, and prints the failing tests with their errors. Files start longest first by the last run's times, or, without them (a fresh checkout, a CI pod), the files in `test/long-files.txt` first. `--concurrency N` (or `AUTOCRAFT_TEST_CONCURRENCY`) sets how many test files run at once; the default is the CPUs the container is guaranteed (its cgroup's CPU request, capped by its quota) or else the CPUs seen, at most the CPUs seen less one and at least 2; with `CI` set, where both suites run side by side, each takes half of the guaranteed CPUs. The first line of the run says which. A test file still running after `--file-timeout MIN` minutes (default 10, 0 for none) is killed with the processes it started, and the run reports it as failed and goes on. A test file whose process ends badly outside any test (an exit code or a signal) gets its ending in the failures by file, and a section of its own lists it with the last lines it printed. On Postgres a file whose databases cannot be dropped at its exit fails that way. One file also runs on its own with `node --test test/<name>.test.ts`. The Postgres suite leaves out the files in `test/no-database.txt`, which open no database; a listed file that opens one fails.

`test/budgets/` holds the cost budgets of the hot paths: each runs its path at one unit of work and at a hundred, and the large run may cost only what the small one costs, plus what each further unit and chunk costs on `main` today. On SQLite they bound statements; on Postgres statements and round trips. When the suite's Postgres is reached over TCP, as in `pnpm test:pg:ci`, the measured run goes through `scripts/latency-proxy.ts` at 10 ms each way, and each budget prints its wall time and the statements that grew. A change that cuts a path's cost lowers its budget in the same change.

### Database round trips

**A job costs at most 20 database round trips, for any reason and whatever the number of items it handles; 1 to 5 is typical.** Read everything the job needs in one wave (`db.together`), decide in memory, and write in one batch. Never query in a loop over items: load them by their keys in one statement. A job over 20 is a bug to fix, not a number to accept.

The limit is `JOB_TRIPS_LIMIT` in `src/db/path-meter.ts`, and three things hold jobs to it:

- `test/budgets/job-trips*.test.ts` run every job type of the step registry whole, on Postgres, over 1 item and over 100. They count round trips and measure no time, so they do not go through the latency proxy. A new job type needs a world in `test/budgets/job-worlds.ts`. The types over the limit today are in `OVER_LIMIT` in `test/budgets/job-trips.ts` with their numbers. That list only gets shorter: lower or remove a number with the change that cuts it, and never add or raise one.
- The tests stop at 100 items and stand in for some models and workspaces (`PARTIAL`); the `job-trips` [health check](docs/operations.md#health-checks) fails while a job of the last hour went over it.
- The log of a job that went over it ends with its round trips and the three call sites that made most of them.

To test backend integration, build the frontend without `VITE_MOCK=1` and follow the [dashboard setup](README.md#start-the-dashboard-and-add-the-first-operator). The [operations guide](docs/operations.md) explains how the backend serves the frontend build.

The documentation generator updates marked blocks in the README and `docs/pipeline.md`; it does not validate the surrounding prose.

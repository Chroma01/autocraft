# Replay of a real car on the new merge train

Runs the real merge job with the real loop, store, world, act and judge (`src/train`) at full size, on Postgres and with real git. The jobs
take turns on worker processes, as in the runner's pool. GitHub (`github.ts`, also behind a `gh` put first on the PATH), the CI results, the
sessions that resolve conflicts, the lockfile jobs and the model's answers are the replay's; nothing leaves the machine. The clock is moved
on whenever nothing computes.

    test/sim/replay-new/run.sh <data-dir> <work-dir> <scenario> [--prs 20] [--workers 2] [--until-min 1440]

The scenarios are in `scenarios.ts`: culprit, busy, silent and big. Each job prints what decide did, the cars, its time, git processes and
database round trips. At the end the replay says what does not hold, and exits with 1 if anything does not. The directory of the run holds
`replay.log`, `train.log` with every line of the train, and `github.json`.

`<data-dir>/rehearsal.json` holds the car (`Data` in `replay.ts`): a bare repository with the commits and their full history (a shallow one
is refused), the car's base, tip and PR heads, the cars above it, the PR that breaks the CI, the failed jobs' logs, the upstreams the PRs
pin and the lockfile a lockfile job gives back. Keep real data out of this repository.

To replay with another git, such as the production image's, put it first on the PATH.

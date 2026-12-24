#!/usr/bin/env bash
# run.sh <data-dir> <work-dir> <scenario> [replay.ts options]: the replay (README.md) on a throwaway Postgres.
set -euo pipefail
cd "$(dirname "$0")/../../.."
data=$1 work=$2 scenario=$3
shift 3
out=$(AUTOCRAFT_TEST_PG_MEMORY="${AUTOCRAFT_TEST_PG_MEMORY:-4g}" AUTOCRAFT_TEST_PG_TMPFS="${AUTOCRAFT_TEST_PG_TMPFS:-3g}" scripts/pg-test.sh start)
id=${out%% *}
trap 'scripts/pg-test.sh stop "$id"' EXIT
unset GH_TOKEN GITHUB_TOKEN
export GIT_ALLOW_PROTOCOL=file AUTOCRAFT_TEST_PG_URL="${out#* }"
node --no-warnings --import ./test/suite-preload.ts test/sim/replay-new/replay.ts --data "$data" --work "$work" --scenario "$scenario" "$@"

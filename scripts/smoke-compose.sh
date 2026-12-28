#!/usr/bin/env bash
# Checks compose.yaml: the service becomes healthy, this machine can reach it, and its database outlives the container.
# Usage: bash scripts/smoke-compose.sh   (needs the image `terratrim`, and writes .env, so there must not be one)
set -euo pipefail
cd "$(dirname "$0")/.."

[ ! -e .env ] || { echo 'There is a .env already' >&2; exit 1; }

project=(docker compose --project-name terratrim-smoke)
trap '"${project[@]}" down --volumes >/dev/null 2>&1; rm -f .env' EXIT

# Nothing answers at that address, so this needs no credentials: the scan fails and the server has to stay up.
cat >.env <<'SETTINGS'
TERRATRIM_REPO=example/infra
TERRATRIM_STATE=missing.tfstate
TERRATRIM_GITHUB_URL=http://127.0.0.1:9/api/v3
GITHUB_TOKEN=unused
SETTINGS

start() {
  "${project[@]}" up --detach --no-build --wait --wait-timeout 90 || {
    "${project[@]}" logs >&2
    exit 1
  }
  curl --fail --silent --show-error --output /dev/null http://127.0.0.1:3000/
}
database() {
  "${project[@]}" exec --no-TTY terratrim stat --format %i /data/terratrim.db
}

start
before=$(database)
"${project[@]}" down
start
[ "$(database)" = "$before" ] || { echo 'The database did not outlive the container' >&2; exit 1; }
echo 'Healthy twice, with the same database'

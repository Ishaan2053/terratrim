#!/usr/bin/env bash
# Checks a built image: the demo plays, `serve` becomes healthy as an ordinary user, and `docker stop` ends it cleanly.
# Usage: bash scripts/smoke-image.sh <image>
set -euo pipefail

image=${1:?Usage: bash scripts/smoke-image.sh <image>}

docker run --rm "$image" demo

# Nothing answers at that address, so this needs no credentials: the scan fails and the server has to stay up.
container=$(docker run --detach \
  --env TERRATRIM_REPO=example/infra \
  --env TERRATRIM_STATE=missing.tfstate \
  --env TERRATRIM_GITHUB_URL=http://127.0.0.1:9/api/v3 \
  --env GITHUB_TOKEN=unused \
  "$image")
trap 'docker rm --force --volumes "$container" >/dev/null' EXIT

fail() {
  echo "$1" >&2
  docker logs "$container" >&2
  exit 1
}

health=starting
for _ in $(seq 60); do
  health=$(docker inspect --format '{{.State.Health.Status}}' "$container")
  [ "$health" = starting ] || break
  sleep 1
done
[ "$health" = healthy ] || fail "The container is $health"
[ "$(docker exec "$container" id -u)" != 0 ] || fail 'The process runs as root'
docker exec "$container" test -s /data/terratrim.db || fail 'The database is not on the volume'

docker stop --time 30 "$container" >/dev/null
code=$(docker inspect --format '{{.State.ExitCode}}' "$container")
# Nest finishes its shutdown and then lets SIGTERM end the process, which is 128 + 15. 137 would mean it had to be killed.
[ "$code" = 143 ] || [ "$code" = 0 ] || fail "docker stop ended with exit code $code"
echo "Healthy, and stopped with exit code $code"

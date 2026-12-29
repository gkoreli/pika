#!/usr/bin/env bash
# Smoke-test a built pika server container image (`pika:smoke` by default).
# Usage: scripts/smoke-docker.sh [--image <ref>] [--revision <sha>]
set -euo pipefail

image="${PIKA_SMOKE_IMAGE:-pika:smoke}"
expected_revision="${PIKA_REVISION:-${GITHUB_SHA:-}}"

while (( $# > 0 )); do
  case "$1" in
    --image)
      [[ $# -ge 2 ]] || { echo "smoke-docker: missing value for --image" >&2; exit 2; }
      image="$2"
      shift 2
      ;;
    --image=*)
      image="${1#*=}"
      shift
      ;;
    --revision)
      [[ $# -ge 2 ]] || { echo "smoke-docker: missing value for --revision" >&2; exit 2; }
      expected_revision="$2"
      shift 2
      ;;
    --revision=*)
      expected_revision="${1#*=}"
      shift
      ;;
    -h|--help)
      echo "Usage: scripts/smoke-docker.sh [--image <ref>] [--revision <sha>]"
      exit 0
      ;;
    *)
      echo "smoke-docker: unknown option: $1" >&2
      exit 2
      ;;
  esac
done

if [[ -z "$expected_revision" ]]; then
  echo "::error::smoke-docker requires --revision, PIKA_REVISION, or GITHUB_SHA"
  exit 1
fi

short_rev="${expected_revision:0:7}"
password="smoke-$(openssl rand -hex 12)"
cookie_jar=""

cleanup() {
  local status=$?
  if [[ $status -ne 0 ]]; then
    docker logs pika-root 2>/dev/null || true
    docker logs pika-path 2>/dev/null || true
    docker logs pika-open 2>/dev/null || true
  fi
  if [[ -n "${cookie_jar:-}" ]]; then
    rm -f "$cookie_jar"
  fi
  docker rm -f pika-root pika-path pika-open >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker run -d --name pika-root -p 127.0.0.1:7171:7171 -e PIKA_PASSWORD="$password" -e PIKA_NODES=on "$image"
# A base path without slashes exercises the HEALTHCHECK's normalization.
docker run -d --name pika-path -e PIKA_BASE_PATH=pika -e PIKA_AUTH=none "$image"

# Without a password or PIKA_AUTH the server refuses to start.
status=0
output=$(timeout 60 docker run --rm --name pika-open "$image" 2>&1) || status=$?
echo "$output"
if [[ $status -ne 2 ]] || ! grep -q '^pika: no password configured' <<<"$output"; then
  echo "::error::a container without a password exited with status $status instead of refusing to start with status 2"
  exit 1
fi

for _ in $(seq 1 30); do
  curl -fsS http://127.0.0.1:7171/api/health >/dev/null 2>&1 && break
  sleep 1
done

health=$(curl -fsS http://127.0.0.1:7171/api/health)
echo "$health"
if ! jq -e '(.features | index("relay")) and (.features | index("nodes"))' <<<"$health" >/dev/null; then
  echo "::error::the health answer's features do not list relay and nodes"
  exit 1
fi
if [[ "$(jq -r .revision <<<"$health")" != "$short_rev" ]]; then
  echo "::error::the health answer does not name the commit $short_rev"
  exit 1
fi
if ! docker exec pika-root pika --version | grep -qx "pika [0-9.]* ($short_rev)"; then
  echo "::error::pika --version does not name the commit $short_rev"
  exit 1
fi

page=$(curl -fsS http://127.0.0.1:7171/)
grep -q '<meta name="pika-base" content="/">' <<<"$page"
if grep -q 'does not include the web UI' <<<"$page"; then
  echo "::error::the image serves the placeholder page instead of the embedded web UI"
  exit 1
fi

code=$(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:7171/api/v1/facets)
if [[ "$code" != 401 ]]; then
  echo "::error::GET /api/v1/facets without a cookie answered $code instead of 401"
  exit 1
fi

node_token=$(docker exec pika-root pika node create smoke)
grep -qE '^pkn_[A-Za-z0-9_-]{43}$' <<<"$node_token"
nodes=$(docker exec pika-root pika node list)
grep -qE $'^[0-9a-f-]{36}\tsmoke\t' <<<"$nodes"

code=$(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:7171/api/v1/nodes)
if [[ "$code" != 401 ]]; then
  echo "::error::GET /api/v1/nodes without auth answered $code instead of 401"
  exit 1
fi
code=$(curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $node_token" http://127.0.0.1:7171/api/v1/nodes)
if [[ "$code" != 403 ]]; then
  echo "::error::GET /api/v1/nodes with a node pkn_ token answered $code instead of 403"
  exit 1
fi
code=$(curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $node_token" http://127.0.0.1:7171/api/v1/telemetry)
if [[ "$code" != 403 ]]; then
  echo "::error::GET /api/v1/telemetry with a node pkn_ token answered $code instead of 403"
  exit 1
fi

cookie_jar=$(mktemp)
code=$(curl -sS -o /dev/null -w '%{http_code}' -c "$cookie_jar" -H 'Content-Type: application/json' -d "{\"password\":\"$password\"}" http://127.0.0.1:7171/api/v1/login)
if [[ "$code" != 200 ]]; then
  echo "::error::POST /api/v1/login answered $code instead of 200"
  exit 1
fi

nodes_json=$(curl -fsS -b "$cookie_jar" http://127.0.0.1:7171/api/v1/nodes)
if ! jq -e '.items | any(.name == "smoke")' <<<"$nodes_json" >/dev/null; then
  echo "::error::GET /api/v1/nodes did not list smoke node: $nodes_json"
  exit 1
fi

telemetry_json=$(curl -fsS -b "$cookie_jar" http://127.0.0.1:7171/api/v1/telemetry)
if ! jq -e '.storage.doSqlite and .costEstimate' <<<"$telemetry_json" >/dev/null; then
  echo "::error::GET /api/v1/telemetry returned unexpected payload: $telemetry_json"
  exit 1
fi

for _ in $(seq 1 45); do
  health=$(docker inspect -f '{{.State.Health.Status}}' pika-path)
  [[ "$health" == healthy ]] && break
  sleep 2
done
echo "pika-path health: $health"
[[ "$health" == healthy ]]

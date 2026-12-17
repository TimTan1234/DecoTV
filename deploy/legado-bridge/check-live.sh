#!/usr/bin/env bash
# Opt-in smoke test. Uses only a disposable service and the reviewed public upstream.
set -euo pipefail
cd "$(dirname "$0")/../.."
LEGADO_TEST_TOKEN=$(openssl rand -hex 32)
export LEGADO_TEST_TOKEN
container=$(docker run -d --rm --read-only --tmpfs /tmp:size=16m,noexec,nosuid \
  --cap-drop ALL --security-opt no-new-privileges --memory=512m --cpus=2 --pids-limit=96 \
  -v /opt/legado/data -e LEGADO_BRIDGE_TOKEN="$LEGADO_TEST_TOKEN" \
  -p 127.0.0.1::8788 "${LEGADO_IMAGE:-decotv-legado:local}")
trap 'docker stop "$container" >/dev/null' EXIT
LEGADO_TEST_URL="http://$(docker port "$container" 8788/tcp)"
export LEGADO_TEST_URL
curl --retry 5 --retry-all-errors --retry-delay 1 --max-time 3 -fsS \
  -H "Authorization: Bearer $LEGADO_TEST_TOKEN" "$LEGADO_TEST_URL/v1/health"
node_modules/.bin/jest --runInBand __tests__/legado-bridge.test.js -t 'real JVM'

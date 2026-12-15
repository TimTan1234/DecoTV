#!/bin/sh
# DecoTV Bridge launcher for the Meow backend container (EXPERIMENTAL).
#
# Meow reads $MEOW_DATA/config.sites.json only at start-up. The adapter writes
# reviewed configuration versions into the shared state directory
# ($BRIDGE_STATE_DIR, mounted read-only here) and names the version to run in
# "$BRIDGE_STATE_DIR/launch". This script installs that version, verifies its
# SHA-256, and restarts the Meow process inside this container when the
# selection changes. It needs no Docker socket and makes no network requests.
#
# Without BRIDGE_STATE_DIR it behaves exactly like the upstream entrypoint.
set -u
DATA=${MEOW_DATA:-/data}
STATE=${BRIDGE_STATE_DIR:-}
POLL=${BRIDGE_LAUNCHER_POLL:-2}
CONFIG="$DATA/config.sites.json"
LEGACY="$DATA/config.sites.legacy.json"

seed() {
  [ -f "$CONFIG" ] && return 0
  if [ -f /app/seed/config.sites.json ]; then
    cp /app/seed/config.sites.json "$CONFIG"
  else
    cp /app/seed/config.sites.example.json "$CONFIG"
  fi
}

if [ -z "$STATE" ]; then
  seed
  # shellcheck disable=SC2086 # JAVA_OPTS is a word list, as upstream.
  exec java $JAVA_OPTS -XX:+UnlockDiagnosticVMOptions -XX:-BytecodeVerificationRemote -cp 'classes:libs/*' ApiServer "$MEOW_PORT"
fi

log() { echo "meow-launcher: $*" >&2; }

# Selected version: a 64-hex digest, or empty for the operator's own config.
wanted() {
  v=$(head -c 128 "$STATE/launch") || return 1
  case "$v" in
    '') return 0 ;;
    *[!0-9a-f]*) return 1 ;;
  esac
  [ ${#v} -eq 64 ] || return 1
  echo "$v"
}

replace_config() {
  cp "$1" "$CONFIG.next" && mv -f "$CONFIG.next" "$CONFIG"
}

ACK=${BRIDGE_ACK_DIR:?missing launch acknowledgement directory}
PLUGIN=${BRIDGE_PLUGIN_PATH:-/approved/spider.jar}
PINNED=${BRIDGE_CONFIG_PATH:-/approved/config.json}
[ -d "$STATE" ] || { log "state volume missing"; exit 1; }

ack() {
  printf '%s' "$1" > "$ACK/installed.tmp" && mv -f "$ACK/installed.tmp" "$ACK/installed" || exit 1
}

verified() {
  [ -f "$1" ] && [ -n "$2" ] && [ "$(sha256sum <"$1" | cut -c1-64)" = "$2" ]
}

install_config() {
  verified "$PLUGIN" "${BRIDGE_PLUGIN_SHA256:-}" || { log "plugin digest mismatch"; return 1; }
  if [ -n "$1" ]; then
    src="$STATE/versions/$1.json"
    digest=$1
  elif [ -n "${BRIDGE_CONFIG_SHA256:-}" ]; then
    src=$PINNED
    digest=$BRIDGE_CONFIG_SHA256
    verified "$src" "$digest" || { log "approved config digest mismatch"; return 1; }
    cp "$src" "$LEGACY.next" && mv -f "$LEGACY.next" "$LEGACY" || return 1
  else
    # Fresh install: no example sites and no implicit trust in stale /data.
    [ ! -f "$PINNED" ] || { log "approved config requires BRIDGE_CONFIG_SHA256"; return 1; }
    printf '{"spider":"%s","sites":[]}' "$PLUGIN" > "$CONFIG.next" && mv -f "$CONFIG.next" "$CONFIG"
    return $?
  fi
  verified "$src" "$digest" && replace_config "$src" && verified "$CONFIG" "$digest"
}

pid=''
current=''
stop() {
  [ -n "$pid" ] || return 0
  kill "$pid" 2>/dev/null
  n=0
  while kill -0 "$pid" 2>/dev/null && [ "$n" -lt 15 ]; do
    sleep 1
    n=$((n + 1))
  done
  kill -9 "$pid" 2>/dev/null
  wait "$pid" 2>/dev/null
  pid=''
}
trap 'stop; exit 0' TERM INT

start() {
  current=$(wanted) || { log "invalid launch selection"; exit 1; }
  # A version that cannot be installed is remembered so it does not loop.
  if ! install_config "$current"; then
    log "installation failed: check digests, writable /data and remove file mount at $CONFIG"
    ack "failed:${current:-legacy}"
    current="invalid:$current"
    return
  fi
  ack "${current:-legacy}"
  # shellcheck disable=SC2086
  java $JAVA_OPTS -XX:+UnlockDiagnosticVMOptions -XX:-BytecodeVerificationRemote -cp 'classes:libs/*' ApiServer "$MEOW_PORT" &
  pid=$!
}

# The adapter creates even the empty selection on first boot.
while [ ! -f "$STATE/launch" ]; do sleep "$POLL"; done
start
while :; do
  sleep "$POLL"
  if [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; then
    wait "$pid" 2>/dev/null
    pid=''
    log "backend exited; restarting"
    sleep 3
    start
    continue
  fi
  next=$(wanted) || { log "invalid launch selection"; continue; }
  if [ "$next" != "$current" ] && [ "invalid:$next" != "$current" ]; then
    log "configuration selection changed; restarting backend"
    stop
    start
  fi
done

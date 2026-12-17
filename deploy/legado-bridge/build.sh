#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
lib="${YUEJING_LIB:-/workspace/android-book/android/source-monitor/build/install/source-monitor/lib}"
if [[ ! -f "$lib/source.jar" ]]; then
  echo "Set YUEJING_LIB to the source-monitor installDist lib directory" >&2
  exit 1
fi
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/lib" "$stage/classes"
for dep in "$lib"/*.jar; do
  if [[ "$(basename "$dep")" != source-monitor.jar ]]; then
    cp "$dep" "$stage/lib/"
  fi
done
sha256sum "$stage/lib/source.jar"
javac --release 17 -encoding UTF-8 -cp "$stage/lib/*" -d "$stage/classes" Bridge.java VideoEngine.java DirectLine.java
case "${1:-test}" in
  test)
    cp="$stage/classes:$stage/lib/*"
    javac --release 17 -encoding UTF-8 -cp "$cp" -d "$stage/classes" ReplayTest.java BridgeTest.java
    if [[ -n "${LEGADO_FIXTURES:-}" ]]; then
      java -cp "$cp" ReplayTest "$LEGADO_FIXTURES"
      java -cp "$cp" BridgeTest "$LEGADO_FIXTURES"
    else
      java -cp "$cp" BridgeTest
    fi
    ;;
  image)
    cp Dockerfile sources.tsv "$stage/"
    docker build -t "${LEGADO_IMAGE:-decotv-legado:local}" "$stage"
    ;;
  *) echo 'usage: build.sh [test|image]' >&2; exit 2 ;;
esac

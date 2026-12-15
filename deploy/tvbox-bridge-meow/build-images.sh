#!/usr/bin/env bash
# Build both images on a native Linux Docker engine. No login, push or deployment.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
upstream=20bd82bda124fb250382601ab13ed12c138c2dbc
recipe=4b6055b37f2e97ce2d4ba95bf2303c5a54bf58cf
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
case "$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')" in
  linux/amd64) arch=amd64 ;;
  linux/arm64) arch=arm64 ;;
  *) echo "Expected a Linux amd64 or arm64 Docker engine" >&2; exit 1 ;;
esac
if [[ -n ${BRIDGE_IMAGE_OUTPUT:-} ]]; then exec 3>>"$BRIDGE_IMAGE_OUTPUT"; else exec 3>&1; fi
revision=$(git -C "$here" rev-parse HEAD)
prefix=${BRIDGE_IMAGE_PREFIX:-decotv-local}
tag="sha-${revision:0:12}-$arch"
adapter="$prefix/decotv-bridge-adapter:$tag"
backend="$prefix/decotv-bridge-backend:$tag"

# Never send the user checkout, .env, runtime directories or plugins to BuildKit.
mkdir "$work/adapter" "$work/backend"
cp "$here/Dockerfile" "$here/server.mjs" "$work/adapter/"
git init --quiet --bare "$work/upstream"
git -C "$work/upstream" fetch --quiet --no-tags --depth=1 https://github.com/upchr/meow.git "$upstream"
git -C "$work/upstream" archive "$upstream" | tar -x -C "$work/backend"
cd "$work/backend"
file=deploy/docker/Dockerfile.apiserver
if [[ $(git hash-object --no-filters "$file") != "$recipe" ]]; then
  echo "Review the upstream Dockerfile before changing the pin" >&2
  exit 1
fi
# Ship the original source snapshot, license, notice and modified build recipe.
mkdir bridge-source
git -C "$work/upstream" archive --format=tar.gz "$upstream" > bridge-source/upstream.tar.gz
cp LICENSE NOTICE "$here/build-images.sh" bridge-source/
printf 'https://github.com/upchr/meow/commit/%s\n' "$upstream" > bridge-source/UPSTREAM
# Preserve the native probe and helper build. Skip only the destructive trim.
sed '/^    sh tools\/guard\/trim-guard-libs\.sh /d' "$file" > bridge-source/Dockerfile
if grep -q 'sh tools/guard/trim-guard-libs.sh' bridge-source/Dockerfile; then
  echo "Unexpected Guard trimming command" >&2
  exit 1
fi
cp "$here/meow-launcher.sh" bridge-source/
cat >> bridge-source/Dockerfile <<'END'

COPY bridge-source/ /usr/share/doc/decotv-bridge-backend/
# Restarts Meow inside this container when the adapter selects another
# reviewed configuration version; upstream behaviour without BRIDGE_STATE_DIR.
COPY bridge-source/meow-launcher.sh /usr/local/bin/meow-launcher
ENTRYPOINT ["sh", "/usr/local/bin/meow-launcher"]
USER 65532:65532
END
args=(--load --platform "linux/$arch" --label "org.opencontainers.image.revision=$revision")
if [[ -n ${GITHUB_REPOSITORY:-} ]]; then
  args+=(--label "org.opencontainers.image.source=https://github.com/$GITHUB_REPOSITORY")
fi
docker buildx build "${args[@]}" --tag "$adapter" "$work/adapter"
docker buildx build "${args[@]}" --tag "$backend" \
  --build-arg "MEOW_VERSION=$upstream" --label "io.decotv.bridge.upstream=$upstream" \
  --file - . < bridge-source/Dockerfile
printf 'ADAPTER_IMAGE=%s\nMEOW_IMAGE=%s\n' "$adapter" "$backend" >&3

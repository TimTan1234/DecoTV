# DecoTV TVBox Bridge Meow adapter (experimental PoC)

> **Not production ready.** Verified only as an isolated `x86_64` experiment
> (see [docs/tvbox-bridge-poc.md](../../docs/tvbox-bridge-poc.md)). `arm64`,
> NAS, weak networks and 摸鱼儿 are unverified. Meow is GPL-3.0-only:
> distributing an image built from it, or a modified version, carries the
> GPL source obligations. Do not use the "猫窝 / Meow" marks.

This adapter maps the DecoTV `/v1` contract (`GET /v1/health`,
`GET /v1/sources`, `POST /v1/search|detail|play`) onto an isolated Meow
`apiserver`. It is one possible Bridge; the generic template is
[deploy/tvbox-bridge.compose.yml](../tvbox-bridge.compose.yml).

```
browser ──> decotv-core ──(internal network, bearer token)──> tvbox-bridge-adapter ──> tvbox-meow ──(egress)──> plugin upstreams
                 │                                                   │
                 └─ resolves signed episode references on demand     └─ only approved sites, checked on every call
```

Media bytes never pass through the adapter. The browser fetches media
directly, or through DecoTV's signed HLS proxy when a `Referer` is required.

## Image builds

See [构建与发布指南](BUILD.md) for the manual GitHub Actions workflow and
local build. This overlay expects the paired backend with bundled Guard
libraries. Remove the old /app/guard-libs bind mount when migrating.

## Files

| File                          | Purpose                                                                |
| ----------------------------- | ---------------------------------------------------------------------- |
| `server.mjs`                  | Adapter (Node, no dependencies).                                       |
| `Dockerfile`                  | Adapter image, non-root `65532:65532`. `ARG NODE_IMAGE` pins the base. |
| `compose.yml`                 | Meow PoC overlay: DecoTV + adapter + Meow, isolation and limits.       |
| `../tvbox-bridge.compose.yml` | Generic overlay for any Bridge that implements `/v1`.                  |

Nothing in this directory contains a JAR, plugin, subscription, decoded
configuration, token or signed media address, and nothing like that may be
committed. They live only on the host paths given below.

## Environment (adapter)

The adapter refuses to start (exit 1) when a required value is missing.

| Variable                  | Required                        | Meaning                                                                                                                                                |
| ------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `BRIDGE_TOKEN`            | yes, 16+ chars                  | Bearer token. Same value as DecoTV `TVBOX_BRIDGE_TOKEN`. Compared in constant time.                                                                    |
| `BRIDGE_CONFIG_ID`        | yes                             | Configuration id. Same value as DecoTV `TVBOX_BRIDGE_CONFIG_ID`.                                                                                       |
| `BRIDGE_PLUGIN_SHA256`    | yes, 64 hex                     | Expected SHA-256 of the reviewed spider JAR. Verified against `BRIDGE_PLUGIN_PATH`.                                                                    |
| `BRIDGE_PLUGIN_PATH`      | yes                             | Read-only path to the reviewed spider JAR (e.g. `/approved/spider.jar`). Hashed at startup and on registry reload; mismatch refuses startup/execution. |
| `BRIDGE_CONFIG_PATH`      | optional                        | Read-only path to the reviewed config file (e.g. `/approved/config.json`). When set, its actual SHA-256 is included in `identity`.                     |
| `BRIDGE_REVISION`         | integer, default `1`            | Revision of the reviewed configuration. Raise it after every review.                                                                                   |
| `BRIDGE_APPROVED_SOURCES` | optional                        | Comma-separated site keys allowed to execute. **Empty means nothing executes.**                                                                        |
| `MEOW_URL`                | default `http://127.0.0.1:9979` | Meow backend.                                                                                                                                          |
| `PORT`                    | default `8080`                  | Listen port.                                                                                                                                           |

Logs contain only counts (for example the number of approved sites), never
tokens, URLs, site configuration or media addresses.

## Identity and approval

`/v1/sources` returns `configId`, `revision` and an `identity` digest:
SHA-256 over the config id, revision, plugin SHA-256, Meow version, the
canonical site list and the approved list. DecoTV stores an approval with that
`configId`, `expectedRevision` and `identity`, and the admin `adminVersion`
prevents concurrent edits from overwriting each other (HTTP 409).

- Any change to the JAR, Meow version, site list, approved list or revision
  changes the identity. DecoTV then treats the saved approval as **stale**: its
  sites stop executing and the admin page shows a re-approve action.
- Every adapter `POST` checks revision and identity (409), approval (403) and
  `searchable: 0` (403 for search). DecoTV clears its cached identity on 409.
- DecoTV reads `/v1/sources` out of band at most once per 60 s
  (stale-while-revalidate), never on the warm media path.

The adapter classifies every site and only lists approvable ones as
eligible. Reasons are distinct: `not-approved`, `missing-js-runtime`,
`missing-runtime`, `push`, `netdisk`, `live`, `not-vod`, `unsupported-type`.
Classification uses site type, `api` prefix and declared flags, not only the
name.

## Limits

Request body 16 KiB, upstream response 2 MiB (read is cancelled beyond it),
50 items, 20 lines, 2000 episodes, 16 headers, 4 active and 16 waiting
requests, per-call timeout 1-15 s (DecoTV sends its budget minus 500 ms).
A client disconnect aborts the Meow call.

## Media headers

The adapter forwards plugin media headers (also when given as a JSON string)
to DecoTV, except credentials: `Cookie`, `Authorization`,
`Proxy-Authorization` or malformed headers return 422 `unsupported-headers`.
`parse=1`, `jx=1`, non-direct URLs and local or non-public hosts return 422
`unsupported-media`. DecoTV then applies its own allow-list: `Referer` works
only through its signed HLS proxy, and a `User-Agent` that starts with
`Mozilla/5.0 (` counts as a browser UA. Any other required header gives the
structured `unsupported-headers` error. Headers are never dropped silently
and credentials never reach the browser.
Extensionless HLS is detected by content sniffing; relative segments resolve
against the playlist directory.

## Meow container requirements (found in the PoC)

1. Meow `trim-guard-libs.sh` strips `natives/linux_64/libunicorn_java.so`
   from `unicorn-1.0.15.jar`. The paired build skips that trim step.
   Older upstream images still need their own untrimmed library mount.
2. A non-root, read-only container needs `HOME=/data` and
   `_JAVA_OPTIONS=-Duser.home=/data -Djava.io.tmpdir=/work/tmp`. `/work/tmp`
   must be an `exec` tmpfs because Guard maps `libunicorn.so` from it; `/tmp`
   stays `noexec`.
3. Separate read-only approved artifacts (`MEOW_APPROVED_DIR` -> `/approved:ro`
   in both containers) from writable runtime cache (`MEOW_RUNTIME_DATA` -> `/data`,
   owned by `65532:65532`). **Production blocker**: upstream Meow `20bd82b` does
   not emit a runtime-loaded `spiderJarSha256` in `/api/health` and reads `/data`;
   until Meow is patched or wrapped to strictly load only `/approved:ro` and
   report its loaded JAR digest, the adapter can only verify the `:ro` file at
   `BRIDGE_PLUGIN_PATH` (plus `spiderJarSha256` if Meow reports it). Do not treat
   this experimental template as production-verified runtime attestation.
4. Cold start took about 60 s in the PoC (`/v1/health` reports
   `ready: false` until then).

## Network and egress

Only `decotv-core` talks to the adapter, over the `internal` network, with no
published ports. Meow and the adapter use `tvbox-bridge-egress` to reach
plugin upstreams (the adapter needs it to sniff extensionless media, with
pre-hop and post-redirect public-IP/DNS validation, max 3 redirects, 2 KiB read
cap, and cross-origin `Referer` stripping). Compose cannot enforce an egress
allow-list: put that network behind a firewall or proxy policy before running
this anywhere but a host whose network you control.

## Operations (experimental, unverified compose overlay)

This repository does not include a root `docker-compose.yml`. Combine this
overlay with your own DecoTV compose file (adjusting `decotv-core` if your
service name differs):

```sh
export TVBOX_BRIDGE_TOKEN=$(openssl rand -hex 32)
export TVBOX_BRIDGE_CONFIG_ID=fty-reviewed-2026-12
export BRIDGE_PLUGIN_SHA256=$(sha256sum /srv/meow-approved/spider.jar | cut -d' ' -f1)
export BRIDGE_REVISION=1
export BRIDGE_APPROVED_SOURCES=BttwooGuard,NmyswvGuard
# Set MEOW_IMAGE and ADAPTER_IMAGE from the generated bridge-images.env.
set -a
. ./bridge-images.env
set +a
export MEOW_APPROVED_DIR=/srv/meow-approved
export MEOW_RUNTIME_DATA=/srv/meow-runtime
docker compose -f <your-decotv-compose.yml> -f deploy/tvbox-bridge-meow/compose.yml \
  --profile tvbox-bridge-meow up -d
```

- **Enable**: start the overlay, open the admin TVBox Bridge page, review the
  listed sites and approve. Approval is off by default and auto-recovery is
  off by default.
- **Disable / emergency stop**: in the admin page use 停用 Bridge, 关闭自动换源,
  撤销 or 清空批准. These narrowing actions make no Bridge call and work even
  when the Bridge is offline or `TVBOX_BRIDGE_URL` is removed. Then stop the
  overlay if needed; without it DecoTV runs exactly as before.
- **Upgrade** (new JAR, Meow image or site list): update the digest and
  `BRIDGE_PLUGIN_SHA256`, raise `BRIDGE_REVISION`, restart. The old approval
  becomes stale automatically; re-approve in the admin page after review.
- **Change the approved list**: edit `BRIDGE_APPROVED_SOURCES`, restart,
  re-approve (the identity changes).
- **Rollback**: restore the previous image digests, JAR, revision and approved
  list. The identity returns to the old value; approvals saved for it work
  again, otherwise re-approve.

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
| `meow-launcher.sh`            | Backend entrypoint: restarts Meow when a new config version is chosen. |
| `managed.test.mjs`            | Managed-mode test: real launcher + adapter, Meow stand-in, no Docker.  |
| `site-contract.test.mjs`      | Legacy single-site contract test.                                      |
| `Dockerfile`                  | Adapter image, non-root `65532:65532`. `ARG NODE_IMAGE` pins the base. |
| `compose.yml`                 | Meow PoC overlay: DecoTV + adapter + Meow, isolation and limits.       |
| `../tvbox-bridge.compose.yml` | Generic overlay for any Bridge that implements `/v1`.                  |

Nothing in this directory contains a JAR, plugin, subscription, decoded
configuration, token or signed media address, and nothing like that may be
committed. They live only on the host paths given below.

## Environment (adapter)

The adapter refuses to start (exit 1) when a required value is missing.

| Variable                  | Required                         | Meaning                                                                                                                                                |
| ------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `BRIDGE_TOKEN`            | yes, 16+ chars                   | Bearer token. Same value as DecoTV `TVBOX_BRIDGE_TOKEN`. Compared in constant time.                                                                    |
| `BRIDGE_CONFIG_ID`        | yes                              | Configuration id. Same value as DecoTV `TVBOX_BRIDGE_CONFIG_ID`.                                                                                       |
| `BRIDGE_PLUGIN_SHA256`    | yes, 64 hex                      | Expected SHA-256 of the reviewed spider JAR. Verified against `BRIDGE_PLUGIN_PATH`.                                                                    |
| `BRIDGE_PLUGIN_PATH`      | yes                              | Read-only path to the reviewed spider JAR (e.g. `/approved/spider.jar`). Hashed at startup and on registry reload; mismatch refuses startup/execution. |
| `BRIDGE_CONFIG_PATH`      | optional                         | Read-only path to the reviewed config file (e.g. `/approved/config.json`). When set, its actual SHA-256 is included in `identity`.                     |
| `BRIDGE_CONFIG_SHA256`    | required for missing type        | Pin the reviewed single-site JSON bytes to an independently approved SHA-256.                                                                          |
| `BRIDGE_REVISION`         | integer, default `1`             | Revision of the reviewed configuration. Raise it after every review.                                                                                   |
| `BRIDGE_APPROVED_SOURCES` | optional                         | Legacy mode only: comma-separated site keys allowed to execute. **Empty means nothing executes.** Ignored once a managed version is active.            |
| `BRIDGE_STATE_DIR`        | optional (compose sets `/state`) | Writable directory for subscription-managed configuration versions. Enables `POST /v1/config` and `/v1/config/plan`.                                   |
| `BRIDGE_ACK_DIR`          | required with state              | Separate launcher receipt directory, /ack in Compose.                                                                                                  |
| `BRIDGE_APPLY_TIMEOUT_MS` | default `240000`                 | How long an apply waits for the restarted Meow to register the new version before rolling back.                                                        |
| `MEOW_URL`                | default `http://127.0.0.1:9979`  | Meow backend.                                                                                                                                          |
| `PORT`                    | default `8080`                   | Listen port.                                                                                                                                           |

Logs contain only counts (for example the number of approved sites), never
tokens, URLs, site configuration or media addresses.

## Meow single-site registration

Meow 20bd82b omits type and searchable from /api/sites. Set `BRIDGE_CONFIG_SHA256`
to the approved digest and mount the same JSON read-only in both services.
The adapter checks the file on startup and each registry request. A pinned
config must reference BRIDGE*PLUGIN_PATH and contain exactly one type 3 `csp*\*`
site without a jar override. Only one matching runtime API and exact class
key may appear alongside the built-in Douban entry. Both names and keys
undergo classification. Either side can disable search. Only unmanaged legacy registries supplying their own types may omit the pin when using a config file. Missing types then stay blocked.

## Optional isolated series source

Use [compose.series.yml](compose.series.yml) as an additional overlay for a separately reviewed, **single-site** plugin. The existing Bridge must be enabled in TVBox-first mode. The add-on follows the owner's automatic selection switch and user/group source restrictions. It has no subscription writer. A change to its configuration or plugin requires a new review and deployment.

1. Use Docker Engine with [isolated bridge gateway mode](https://docs.docker.com/engine/network/port-publishing/#gateway-modes). Set `SERIES_ADAPTER_IMAGE` and `SERIES_MEOW_IMAGE` to pinned images and `SERIES_DIR` to an absolute **host directory outside the repository**. Keep secrets readable only by the operator. The template expects the paired Meow backend with classes and libraries under `/app`.
2. Place only the reviewed `approved/spider.jar` and `approved/config.json` in the read-only mount. Use the single-site contract above with `/approved/spider.jar` as the local plugin path. Copy [series-egress.mjs](series-egress.mjs) into the root of `SERIES_DIR`. The three files must be readable by UID 65532.
3. Create the following files in `SERIES_DIR`. Use a fresh random 32-byte token encoded in hex, a unique configuration ID, and the exact reviewed site ID. Do not reuse primary credentials.

| File          | Contents                                                                                                                                                                                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `site.env`    | `BRIDGE_PLUGIN_SHA256` and `BRIDGE_CONFIG_SHA256` for the approved files.                                                                                                                                                                                    |
| `egress.env`  | `SERIES_HTTPS_HOSTS` with a comma-separated list of exact public host names needed for search, details and resolution.                                                                                                                                       |
| `adapter.env` | `BRIDGE_CONFIG_ID`, `BRIDGE_REVISION` (a positive integer), `BRIDGE_APPROVED_SOURCES` (one class key), `BRIDGE_TOKEN`.                                                                                                                                       |
| `core.env`    | `TVBOX_SUPPLEMENT_URL=http://tvbox-series-adapter:8080`, `TVBOX_SUPPLEMENT_CONFIG_ID`, `TVBOX_SUPPLEMENT_REVISION`, `TVBOX_SUPPLEMENT_SOURCE_ID`, `TVBOX_SUPPLEMENT_TOKEN` matching the adapter, and `TVBOX_SUPPLEMENT_IDENTITY` from the reviewed registry. |

4. Initially leave `core.env` empty. With all overlays in order, run `docker compose config -q` and start only `tvbox-series-egress`, `tvbox-series-meow` and `tvbox-series-adapter`. Inspect the adapter's authenticated `/v1/health` and `/v1/sources?configId=...` inside its container. Confirm `pluginVerified`, unmanaged mode, the revision and exactly one playable source. Pin the returned `sha256:...` identity in `core.env` after verifying the approved bytes and testing the site. Keep the port private.
5. Verify the plugin has only the isolated private network and no default route. The adapter joins two internal networks. Only the gateway has an outbound route. Check that each service is healthy, then recreate only `decotv-core` with the overlays. Confirm the additional status on the TVBox administration page. For rollback, restore the previous Core configuration and image, recreate Core, then stop the three extra services.

The gateway accepts CONNECT to approved hosts on port 443, checks every IPv4 answer and connects to one checked address. The [JVM proxy settings](https://docs.oracle.com/en/java/javase/17/docs/api/java.base/java/net/doc-files/net-properties.html) route compatible clients through it. Direct connections from the plugin have no external route. The gateway does not inspect encrypted contents or authenticate the remote application. Native code can execute in the plugin's temporary directory. These controls limit access and resource use, and operators still need to review the plugin. Never publish service ports or give the plugin host files, credentials or a Docker socket.

Ordinary searches give the primary sites up to 900 ms before starting a supplemental lookup. A quick miss starts it immediately. A primary match skips or cancels that extra work. The player can receive a backup in the background for missing episodes or failed media. Both groups share the six-second TVBox budget. Explicit movie searches skip the supplement. A series must have at least two distinct, explicitly numbered episodes. The player prefers primary sources when quality and start time are comparable. CMS fallback remains capped at five.

## Subscription-managed sites (P0)

The owner pastes a TVBox subscription in DecoTV and confirms the plugin
sites once. Nobody edits `config.json`, digests, site keys or Compose.

```
DecoTV preview ──POST /v1/config/plan──> adapter: verdict per site (no side effects)
DecoTV confirm ──POST /v1/config───────> adapter: write /state/versions/<sha256>.json
                                                  write /state/launch = <sha256>
                         meow-launcher (inside the Meow container) sees the change,
                         verifies the digest, installs it as /data/config.sites.json
                         and restarts the Meow process
                adapter waits for the new process, checks the registry one to one,
                then records /state/active.json (or restores the previous version)
DecoTV binds the approval to the new identity only if the Bridge reports the
exact request fingerprint on the same reviewed plugin
```

Rules the adapter enforces for every site of a request:

- type 3, a plain `csp_Class` API, no site-specific `jar`, a JSON object or
  text `ext` of at most 16 KiB, and the name/class rules below;
- the subscription's declared spider MD5 (`;md5;`) equals the MD5 of the
  reviewed local plugin (`BRIDGE_PLUGIN_PATH`). No remote JAR is ever fetched;
- one instance per class. Meow names repeated classes `Class#2..n` by
  position; that is never trusted, so a class that appears with different
  `ext` values is skipped as a whole (`class-conflict`). Exact duplicates keep
  the first entry.

The generated config always points `spider` at the reviewed local plugin. The
runtime key of a site is its class name (for example upstream key `比特`, API
`csp_BttwooGuard`, runtime key `BttwooGuard`). After the restart the registry
must contain exactly the manifest classes plus Meow's built-in Douban:

- an unexpected or duplicated runtime site rejects the version (rollback);
- conflicting API, ext or type rejects the entire version. Pending or
  unexplained missing rows wait until ready or roll back on timeout.
  Meow 20bd82b can identify missing classes in /api/sites/pending by original
  key and API. This negative evidence never grants approval. New explicitly
  unsupported or disabled sites may be omitted if a searchable site survives.
  Previously usable sites still selected must all recover. Explicitly omitted
  sites are outside the update. Rollback checks the previous list too.
- type is supplied only from the manifest for these one-to-one matches.

A failed apply (Meow does not come up, no site registers, unexpected sites)
restores the previous selection: the previous managed version, or the
operator's own configuration (the launcher keeps it as
`/data/config.sites.legacy.json`). `active.json` is written only after
success, and on start the adapter re-selects the recorded version, so a crash
or NAS reboot in the middle of an apply comes back to the last good version.
The identity of a managed version covers the config digest, revision, plugin,
Meow version and the approved (registered) sites.

The state volume is writable only by the adapter. Meow mounts it read-only and
cannot change what it is told to run. No container gets a Docker socket.

Without `/state/active.json` the adapter behaves exactly as before (legacy
single-site mode below), so an existing deployment keeps working after the
upgrade until the owner confirms a subscription.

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

For multi-line VOD, the adapter returns every eligible line in the detail
response. A missing episode title carries `generatedTitle: true` so Core can
distinguish a display label from a verified episode number. Core keeps
alternate line identifiers on the server and resolves one line at a time.
The `unsupported-media` response keeps its v1 status and code. Its optional
`reason` distinguishes a required web parser, a missing URL, a rejected
address, redirect failures, media probe errors and unrecognized formats.
Only predefined categories leave the adapter. The response omits upstream
bodies, URLs, credentials and parser arguments.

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

## Upgrade from the single-site deployment (P0)

Use the isolated lab first. Build Core, adapter and backend from the same
reviewed revision. Stop viewing before switching. Keep the NAS project name,
profiles, original data volumes, network restrictions and image digests.

1. Back up Kvrocks, the actual Compose files, image references, .env,
   approved files, writable data, state and acknowledgement volumes. Record the
   current config ID, revision, identity, BttwooGuard approval and revocations.
   Compare both files against the previously approved hashes. Stop on a mismatch.
   Run the following locally on the deployment host with the existing variables
   loaded and both approved hashes in lowercase. Keep command output private.

   ```sh
   (cd "$MEOW_APPROVED_DIR" &&
     printf '%s  spider.jar\n%s  config.json\n' "$BRIDGE_PLUGIN_SHA256" "$BRIDGE_CONFIG_SHA256" |
     sha256sum -c -)
   ```

2. Replace the old Bridge overlay. Remove **every** individual mount to
   `/data/config.sites.json` from all files, including overrides. Appending a
   directory mount leaves the old file bind in place. Keep the old plugin,
   config, config ID, revision and approved sources. Apply both named volumes,
   environment variables, UID 65532, tmpfs and dependencies from this template.
   Keep the existing writable data directory and its backup. Verify the merged
   configuration and the running containers. Adapt filenames to the actual
   stack and use the same project options for every invocation.

   ```sh
   lab_compose() {
     docker compose -f docker-compose.yml -f compose.bridge.yml --profile tvbox-bridge-meow "$@"
   }
   lab_compose config --quiet
   lab_compose config --format json | python3 -c '
   import json,sys
   services=json.load(sys.stdin)["services"]
   for name in ("tvbox-meow","tvbox-bridge-adapter"):
       for v in services[name]["volumes"]:
           print(name,v["source"],v["target"],"ro" if v.get("read_only") else "rw")'
   # Check the table below before continuing.
   lab_compose up -d
   for name in tvbox-meow tvbox-bridge-adapter; do
     docker inspect --format '{{range .Mounts}}{{println .Source .Destination .RW}}{{end}}' "$(lab_compose ps -q "$name")"
   done
   lab_compose exec -T tvbox-meow sh -c 'id; test -w /data && test -w /ack && cat /ack/installed && sha256sum /data/config.sites.json'
   lab_compose exec -T tvbox-bridge-adapter sh -c 'id; test -w /state'
   ```

   | Target                  | Adapter | Meow   |
   | ----------------------- | ------- | ------ |
   | /approved               | ro      | ro     |
   | /state                  | rw      | ro     |
   | /ack                    | ro      | rw     |
   | /data                   | absent  | rw     |
   | /data/config.sites.json | absent  | absent |

   Docker inspect reports true for writable mounts. Both services must share
   the same state volume and the same separate acknowledgement volume. Keep
   /ack isolated from /state. The launcher confirms installation there after
   stopping the previous child. It cannot certify the JAR loaded inside Java.

3. On legacy upgrade, the launcher verifies the plugin and pinned JSON,
   backs up the approved bytes as /data/config.sites.legacy.json and installs
   them into /data even if the old bind hid an empty directory. Verify both
   file hashes, legacy acknowledgement, readiness, one eligible BttwooGuard,
   unchanged identity and current Core approval before importing anything.
   On a fresh install, use empty volumes, the approved plugin alone and no
   config hash. The launcher writes an empty site list. On a managed restart,
   retain /state and the pinned files. The adapter selects active.json and
   the launcher verifies the matching version. Never seed an example over an
   existing installation.
4. Preview with 启用订阅 checked and confirm. Verify /ack/installed and the
   installed SHA-256 match the selected digest. Check registration, approval,
   playback, restart and rollback before considering rollout. On installation
   errors check launcher logs, legacy binds, hashes and UID permissions.
   Disable Bridge if identity or approval cannot be confirmed. CMS stays available.

Rollback in the stopped lab by restoring the original Compose, three image
references, environment, verified approved directory and original read-only
file bind. This directly exposes the reviewed JSON. Do not copy into a mounted
file. If the old deployment used only a directory, restore its backed-up runtime
file **before** starting the old stack. Keep state volumes for investigation.
Check the previous identity and still-authorized approval or manually review
the single site again. Honor later revocations and user data changes. Avoid a
blind database restore or deleting volumes.

## Operations (experimental, unverified compose overlay)

This repository does not include a root `docker-compose.yml`. Combine this
overlay with your own DecoTV compose file (adjusting `decotv-core` if your
service name differs):

```sh
export TVBOX_BRIDGE_TOKEN=$(openssl rand -hex 32)
export TVBOX_BRIDGE_CONFIG_ID=fty-reviewed-2026-12
export BRIDGE_PLUGIN_SHA256=$(sha256sum /srv/meow-approved/spider.jar | cut -d' ' -f1)
export BRIDGE_CONFIG_SHA256="${APPROVED_CONFIG_SHA256:?supply reviewed single-site digest}"
export BRIDGE_REVISION=1
export BRIDGE_APPROVED_SOURCES=BttwooGuard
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

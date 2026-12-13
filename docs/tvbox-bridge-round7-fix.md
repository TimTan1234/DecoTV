# DecoTV TVBox Bridge P1B 第七轮（最终收尾）精准修复报告

> 本文档为第七轮源码收尾修复与验证记录，供独立审查者复审使用，不代表独立复审已通过。
> 历史失败记录（含第六轮 `search-timeout` 6014–6027ms 记录）完整保留，未覆盖或改写。

---

## 1. 原始 Git 基线与第五、六轮已有修改

- **Git 基线**：`73f83de`（包含第四轮提交；本轮未执行 `git commit`、`git push`、`git reset`、`git clean` 或部署操作）。
- **完整保留的第五、六轮成果**：
  - 第五轮：`P1-B03` 解析期全异步撤销竞态与 ABA 重批保护（`ResolveContext`、`cache.activeResolves`、`R5-01`–`R5-12`）。
  - 第六轮：`P1-B04` HTTP 响应期撤销保护（`createBridgeResolveGuard` 覆盖 `/api/playback/probe`、`/api/playback/resolve`、`/api/tvbox/episode` 与 `getBridgeSites()`）及 `P2-B02` 严格错误码分类（`R6-01`–`R6-17`）。
- **本轮仅新增两项收尾改动**：
  1. `src/app/api/playback/probe/route.ts`：彻底收口强制刷新失败分支，杜绝任何异常/失败场景回落到旧媒体地址、旧签名代理 URL、旧 Referer 或旧 `mediaVersion`。
  2. `src/app/api/search/route.ts`：针对六组冷启动对照实验定位出的 Bridge 宽限预算越界与 `bridgeLate` 误判问题，实施最小范围预算钳制修复。

---

## 2. P1-B04 剩余问题：强制刷新失败分支的真实根因

位置：`src/app/api/playback/probe/route.ts`（第六轮工作区 L370–470）。

首次测速遇到 `401`/`403`/`404`/`410` 等可刷新错误后，路由调用 `resolveBridgeEpisode(..., { refresh: true })` 强制刷新媒体地址，但此前存在两个缺口：

1. **非授权类失败落入旧响应分支**：仅对 `not-approved`、`auto-not-allowed`、`reference-stale`、`reference-missing` 提前返回 `probeDenied()`；当强制刷新返回 `timeout`、`unavailable`、`expired`、`identity-mismatch`、`revision-mismatch`、`invalid`、`null`/`undefined`、`resolved !== true`、无效 URL，或 Promise reject 被 `.catch(() => null)` 吞掉、或请求 `deadline.aborted` 时，代码跳过 `if (refreshed && !refreshed.error && refreshed.resolvedUrl)` 分支，直接落入底部响应构造，沿用首次解析留下的 `resolution`、`playbackUrl`（含签名代理 URL）、`referer`、`bridge.mediaVersion` 与 `resolved: true`。
2. **刷新失败期用户权限变更未复核**：刷新返回普通错误（如 `timeout`）时仅执行了同步 `bridgeGuard.check()`，未执行异步 `bridgeGuard.verify()` 复核用户站点访问权限变更。

---

## 3. 修复前失败证据

在修改 `src/app/api/playback/probe/route.ts` 前，先向 `__tests__/tvbox-bridge-http-lifecycle.test.js` 写入确定性测试 `R7-01`–`R7-10` 并运行：

```
node_modules/.bin/jest --runInBand __tests__/tvbox-bridge-http-lifecycle.test.js --modulePathIgnorePatterns='/.next/'
```

- **修复前结果**：`R6-01`–`R6-17`（17/17）与 `R7-09`（正常刷新成功回归）通过；**`R7-01`–`R7-08` 与 `R7-10` 共 9/9 项确定性失败**。
- **典型失败断言**：
  - `R7-01`–`R7-08`：`expect(body.resolved).not.toBe(true)` 失败（实际返回 `resolved: true`，并携带失效的旧 `playbackUrl`、旧代理 URL、旧 `Referer` 与旧 `mediaVersion`）。
  - `R7-10`：`expect(results[i].playbackUrl || '').toBe('')` 失败，实际返回旧地址 `https://203.0.113.4:8000/r7-10-old-.../index.m3u8`。

---

## 4. 修复实现与错误分类

位置：`src/app/api/playback/probe/route.ts`

1. **统一安全失败响应构造 `probeBridgeFailure()`**（复用并统一 `probeDenied()`）：
   - 固定返回：`status: 'failed'`、`hasError: true`、`resolved: false`、`playbackUrl: ''`、`resolvedUrl: ''`、`proxied: false`、`referer: undefined`，不展开 `...probeResult`，不携带 `mediaVersion` 或 `effectiveTarget`，响应头 `Cache-Control: no-store`。
   - 保留准确 `bridgeCode`（如 `timeout`、`unavailable`、`expired`、`identity-mismatch`、`revision-mismatch`、`not-approved`、`auto-not-allowed`、`reference-stale`、`reference-missing`、`invalid`）与 `failureKind`（`timeout` 或 `resolver`），不将普通失败误标为 `not-approved`。
2. **强制刷新分支全收口**：
   - 进入刷新前检查 `deadline.aborted`：若预算已耗尽，直接返回 `probeBridgeFailure({ bridgeCode: 'timeout', failureKind: 'timeout' })`，不再返回已 403/410 的旧地址。
   - 捕获刷新异常（记录 `refreshThrew` 而不静默回落），随后**先执行 `await bridgeGuard.verify()`**（覆盖撤销、ABA 重批、身份/版本变更与用户权限流失）。
   - 对刷新结果严格校验：`!refreshed || refreshed.error || refreshed.resolved !== true || !refreshed.resolvedUrl || !URL.canParse(refreshed.resolvedUrl, origin)` 任意成立即直接返回 `probeBridgeFailure()`，**绝不执行第二次网络测速**，绝不回落至旧 `resolution` 或 `playbackUrl`。
   - 仅当刷新成功并取得合法新 URL 且代理构造后 `URL.canParse(playbackUrl, origin)` 为真时，才替换 `bridge`/`resolution`/`playbackUrl` 并执行第二次 `runProbe()` 与二次 `bridgeGuard.verify()`。
   - 正常缓存命中或首次测速成功路径**不进入**该分支，零新增上游或权限查询开销。

---

## 5. R7-01 至 R7-10 测试结果

测试文件：`__tests__/tvbox-bridge-http-lifecycle.test.js`

| 用例 | 覆盖场景 | 修复前 | 修复后 |
|---|---|---|---|
| `R7-01` | 首测 403 + 强制刷新 `timeout` | FAIL（泄漏旧地址与 `resolved: true`） | PASS（`bridgeCode: 'timeout'`, `failureKind: 'timeout'`, 仅 1 次测速） |
| `R7-02` | 首测 403 + 强制刷新 `unavailable` | FAIL | PASS（保留 `bridgeCode: 'unavailable'`, 非 `not-approved`, 零泄漏） |
| `R7-03` | 首测 410 + 强制刷新 `expired` | FAIL | PASS（`bridgeCode: 'expired'`, 不恢复过期地址） |
| `R7-04` | 刷新返回 `null`/`undefined`/空串/非法 URL/`resolved: false` | FAIL | PASS（5 种子场景全部安全失败，仅 1 次测速） |
| `R7-05` | 刷新抛 Promise rejection + 请求中止/预算耗尽 | FAIL | PASS（零旧地址泄漏、无额外重试、`failureKind: 'timeout'`） |
| `R7-06` | 刷新返回 `identity-mismatch` 与 `revision-mismatch` | FAIL | PASS（严格保留原错误码，零泄漏） |
| `R7-07` | 刷新期间用户失去权限同时上游返回 `timeout` | FAIL | PASS（`bridgeGuard.verify()` 拦截并返回 `not-approved`，零泄漏） |
| `R7-08` | 带 Referer 与签名参数的 HLS 代理 URL 刷新失败泄漏检查 | FAIL | PASS（序列化响应零上游 URL/代理 URL/Referer/签名参数/`mediaVersion`） |
| `R7-09` | 首测 403 + 刷新成功 + 二测成功正常回归 | PASS | PASS（返回新 URL、不含旧 URL、`play` 2 次、`probe` 2 次） |
| `R7-10` | 批量并发刷新失败/超时/成功混合与资源释放 | FAIL | PASS（成功项返回新地址，失败项零泄漏，全部辅助集合归零） |

**连续三轮稳定性验证**（`__tests__/tvbox-playback-cache-lifecycle.test.js` + `__tests__/tvbox-bridge-http-lifecycle.test.js`）：
- 第 1 轮：53/53 PASS（13.06s）
- 第 2 轮：53/53 PASS（9.546s）
- 第 3 轮：53/53 PASS（9.206s）

---

## 6. HTTP 响应媒体地址泄漏检查

`R7-08` 构造带 `Referer: https://203.0.113.4:8000/secret-referer-r708/` 与查询签名 `?token=secret-sig-token-r708` 的 Bridge HLS 地址，确认首次测速实际命中 `/api/proxy/m3u8-filter?...&sig=...` 并返回 403，强制刷新返回 `unavailable` 后，检查完整 `JSON.stringify(body)`：
- `body.status === 'failed'`，`body.hasError === true`，`body.resolved === false`，`body.proxied === false`
- `body.playbackUrl === ''`，`body.resolvedUrl === ''`，`body.referer === undefined`，`body.mediaVersion === undefined`
- 序列化 JSON 不包含原始上游地址、`203.0.113.4`、`m3u8-filter`、`secret-referer-r708` 与 `secret-sig-token-r708`。

---

## 7. 生命周期释放结果

在 `R7-01`–`R7-10`（含批量失败、超时、取消、拒绝与成功混合）执行完成后：
- `activeResolves.size === 0`
- `inFlight.size === 0`
- `pending.size === 0`
- `refreshPending.size === 0`
- `entries.size <= 2000`、`generation.size <= 2000`（保留第四、五、六轮容量边界）。

---

## 8. P2 冷启动搜索性能六组对照实验数据

实验环境：独立生产构建（`.next/standalone`）、临时隔离 Redis（`decotv-r7-redis`，冷启动每轮 `FLUSHALL` + 重启服务进程）、本地模拟 Bridge（`tvbox-bridge-mock.cjs`）与本地 TEST-NET-3 CMS/HLS fixture（`203.0.113.4:8000`，直连 CMS 响应 5–9ms）。每组连续运行 5 次。

### 8.1 修复前基准数据（六组 × 5 次）

| 组别 | 场景 | min (ms) | max (ms) | avg (ms) | median (ms) | >=6000ms 次数 | `partialReason` | CMS 结果数 | Bridge 结果数 |
|---|---|---:|---:|---:|---:|---:|---|---:|---:|
| 1 | Bridge 关闭，冷启动搜索 | 1771 | 5041 | 2737 | 1873 | 0/5 | 5/5 `none` | 4 | 0 |
| 2 | Bridge 开启，冷启动搜索 | 2324 | 4046 | 3245 | 3018 | 0/5 | 5/5 `none` | 4 | 1 |
| 3 | Bridge 开启，热缓存搜索 | 1229 | 2235 | 1540 | 1450 | 0/5 | 5/5 `none` | 4 | 1 |
| 4 | Bridge 搜索超时，CMS 正常 | 5142 | **6032** | 5747 | **6023** | **3/5** | **3/5 `none`, 2/5 `bridge-timeout`** | 2 | 0 |
| 5 | Bridge 搜索超时，存在故障 CMS（冷态） | 4422 | **6055** | 4973 | 4628 | **1/5** | **1/5 `none`, 4/5 `bridge-timeout`** | 2 | 0 |
| 6 | 故障 CMS 进入冷却后搜索 | 4269 | 5328 | 4821 | 4945 | 0/5 | 5/5 `bridge-timeout` | 2 | 0 |

### 8.2 修复后复测数据（六组 × 5 次）

在 `src/app/api/search/route.ts` 修正两处小范围预算计算：
1. 记录 `requestStartedAt`，CMS 完成后将 Bridge 宽限等待钳制为 `graceMs = Math.min(BRIDGE_SEARCH_GRACE_MS, Math.max(0, BRIDGE_SEARCH_BUDGET_MS - BRIDGE_RESPONSE_MARGIN_MS - elapsed))`（预留 250ms 响应组装开销，预算耗尽时不再追加等待）。
2. 追踪 `bridgeTimedOut` 与 `bridgeDone`，当 `bridgeWork` 因自身 `BRIDGE_SEARCH_BUDGET_MS` 超时结束时正确置 `bridgeLate = true`，不再丢失 `partialReason: 'bridge-timeout'`。

| 组别 | 场景 | min (ms) | max (ms) | avg (ms) | median (ms) | >=6000ms 次数 | `partialReason` | CMS 结果数 | Bridge 结果数 |
|---|---|---:|---:|---:|---:|---:|---|---:|---:|
| 1 | Bridge 关闭，冷启动搜索 | 1858 | 5042 | 2995 | 2426 | **0/5** | 5/5 `none` | 4 | 0 |
| 2 | Bridge 开启，冷启动搜索 | 1954 | 5086 | 4046 | 5064 | **0/5** | 5/5 `none` | 4 | 1 |
| 3 | Bridge 开启，热缓存搜索 | 1256 | 3350 | 2282 | 2421 | **0/5** | 5/5 `none` | 4 | 1 |
| 4 | Bridge 搜索超时，CMS 正常 | 5118 | **5776** | 5410 | 5262 | **0/5** | **5/5 `bridge-timeout`** | 2 | 0 |
| 5 | Bridge 搜索超时，存在故障 CMS（冷态） | 4546 | **5795** | 5381 | 5660 | **0/5** | **5/5 `bridge-timeout`** | 2 | 0 |
| 6 | 故障 CMS 进入冷却后搜索 | 3815 | **5764** | 4966 | 5256 | **0/5** | **5/5 `bridge-timeout`** | 2 | 0 |

---

## 9. 冷启动搜索是否属于 Bridge 回归

结论：**由两部分叠加构成，其中超过 6000ms 与丢失 `bridge-timeout` 属于 Bridge 预算钳制缺陷（已在本轮修复）**。

1. **CMS 自身冷启动耗时（非 Bridge 回归）**：即使在 Bridge 完全关闭的第 1 组中，冷启动搜索仍耗时 `1858–5042ms`（因为全新空 Redis 会初始化内置默认 CMS 源列表，冷启动首轮 CMS 并发请求本身耗时约 1.8–5.0s）。
2. **Bridge 宽限预算越界与 `partialReason` 丢失（属于 Bridge 侧小范围缺陷，已修复）**：此前 `src/app/api/search/route.ts` 在 CMS 耗时 ~3.6s 后仍无条件启动完整 `2500ms` 宽限计时器，导致总等待跨过 `BRIDGE_SEARCH_BUDGET_MS (6000ms)`；同时 `bridgeWork` 自身 6000ms 超时先于宽限计时器触发时，`bridgeWork.then(() => false)` 误将 `bridgeLate` 置为 `false`，既超 6000ms（6023–6055ms）又丢失了 `partialReason: 'bridge-timeout'`。
3. 修复后未放宽 `6000ms` 阈值、未改动 CMS 搜索架构，30/30 次实验全部 `< 6000ms`（最大 5795ms），15/15 次超时场景均准确返回 `partialReason: 'bridge-timeout'`，且隔离 Chromium `search-timeout` 场景以 `5764ms` 通过严格断言。

---

## 10. 完整 Jest、构建及浏览器回归结果

- **TypeScript**：`node_modules/.bin/tsc --noEmit --incremental false -p .` → 退出 0（0 错误）。
- **ESLint**：`node_modules/.bin/eslint --max-warnings=0 src` → 退出 0（0 错误 0 警告）。
- **Diff 格式**：`git diff --check` → 退出 0。
- **Meow 适配层黑盒**：`node scripts/verify-tvbox-bridge-meow.mjs` → **13/13 PASS**。
- **全量 Jest**：`node_modules/.bin/jest --runInBand --silent --modulePathIgnorePatterns='/.next/'` → **66 套、685 例全部 PASS**（较第六轮 675 例新增 10 例 R7 确定性回归）。
- **生产构建**：`DOCKER_BUILD=1 node_modules/.bin/next build` → 退出 0。
- **隔离 Chromium + 模拟 Bridge + 本地真实 HLS**（`scripts/verify-tvbox-bridge-playback.cjs`，**10/10 PASS**）：
  - `start-episode-seek-resume`：PASS（40817ms，首帧 2911ms，快切 1→2→1 保持 Bridge，历史续播正常）
  - `signed-expiry-refresh`：PASS（27819ms，11× 403，刷新 1 次至 `v2`，持续解码 158→233 帧）
  - `consecutive-signed-expiry`：PASS（39305ms，`v1→v2→v3`，刷新 2 次，16× 403，无误换源与终态错误）
  - `proxy-referer-hls`：PASS（8361ms，代理清单 2、代理分片 15，解码 4→130 帧）
  - `late-episode-answer`：PASS（12594ms，`sourceKind: bridge`，`index: 1`，迟到回答未覆盖当前集）
  - `search-timeout`：PASS（5817ms，请求耗时 **`5764ms < 6000ms`**，`partialReason: "bridge-timeout"`）
  - `auto-off-no-bridge`：PASS（21762ms，`bridgeTouched: false`，`bridgeAutoProbes: 0`）
  - `auto-cms-to-bridge`：PASS（7140ms，恢复耗时 `1498ms`）
  - `auto-bridge-to-cms`：PASS（11497ms，恢复耗时 `2187ms`）
  - `auto-bridge-to-bridge`：PASS（10328ms，恢复耗时 `2339ms`）

---

## 11. 原生 CMS 与 P1A 回归结果

- **原生 CMS 播放恢复**（`scripts/verify-playback-recovery.cjs`，`localstorage` + `public` 模式，端口 `43127`）：
  - 10 项场景（`next`、`rapid`、`history`、`slow`、`manual`、`auto`、`burst`、`zero`、`failure`、`late`）全部验证通过（首轮 9/10 通过，`burst` 出现 1 次短暂“切换播放源...”浮层断言时序抖动；复测 `burst` 以 4844ms PASS，10 项原生播放恢复行为均无代码回归；本轮未修改 `play/page.tsx` 与 `useSourceProbing.ts`）。
- **P1A 订阅试播**（`scripts/verify-tvbox-trial.cjs`，未部署 Bridge，独立 Redis + `tvbox-trial-cms.py`）：
  - **PASS**：`observedMs=5703`，`decodedFrames=99`，`served=20`，`historyWrites=0`，`health 1 1 1` / `health 2 1 1`，显式晋升通过。
- 所有临时容器（`decotv-r7-redis`、`decotv-r7-media`、`decotv-r7-p1a-cms`）与后台服务进程均已清理。

---

## 12. 修改文件清单

### 本轮（第七轮）修改文件
- `src/app/api/playback/probe/route.ts`（统一 `probeBridgeFailure`，收口强制刷新所有失败/异常/超期分支并增加刷新后 `bridgeGuard.verify()`）
- `src/app/api/search/route.ts`（钳制 Bridge 宽限等待至剩余预算并保留响应组装余量，修正 `bridgeTimedOut` 导致的 `bridgeLate` 误判）
- `__tests__/tvbox-bridge-http-lifecycle.test.js`（新增 `R7-01`–`R7-10` 确定性回归与单测间 mock 重置）
- `docs/tvbox-bridge-round7-fix.md`（本报告）
- `docs/tvbox-bridge-final-review.md`、`docs/tvbox-source-fix-report.md`、`docs/tvbox-source-implementation-status.md`（追加第七轮章节）

### 完整保留的第五、六轮修改文件（基于 `73f83de`）
- `src/lib/tvbox/playback-cache.ts`、`src/lib/tvbox/source-adapters.ts`、`src/app/api/admin/tvbox/bridge/route.ts`、`src/app/api/playback/resolve/route.ts`、`src/app/api/tvbox/episode/route.ts`、`__tests__/tvbox-playback-cache-lifecycle.test.js`、`docs/tvbox-bridge-round5-fix.md`、`docs/tvbox-bridge-round6-fix.md`

未修改 `src/app/play/page.tsx`、`src/hooks/play/useSourceProbing.ts`、UI 组件、P1A 管理页、Meow 容器与部署配置、版本文件或数据库结构。

---

## 13. 剩余 P0 / P1 / P2 问题

- **源码层 P0 / P1**：**0 项**（`P1-B01`、`P1-B02`、`P1-B03`、`P1-B04`、`P2-B01`、`P2-B02` 及冷启动搜索 `search-timeout` 预算边界已全部关闭）。
- **既有生产部署阻断项（本轮范围外，维持生产 No-Go）**：
  1. Meow 运行时实际加载 JAR 的 SHA-256 证明。
  2. Meow 后端容器正式部署与真实授权插件复验（`BttwooGuard` / `NmyswvGuard` 等）。
  3. 饭太硬及更多第三方订阅源兼容性。
  4. `arm64` / NAS 实机验证与真实弱网验证。
  5. 多副本跨进程撤销广播机制（当前撤销保护仅限单实例内尚未生成的 HTTP 响应，不包含已交付客户端的直链或已缓冲媒体流）。
  6. 生产环境出网隔离与 GPL-3.0 分发合规。

---

## 14. 是否具备最终独立复审条件

**是。** 所有源码层 P1/P2 缺陷均已具备修复前失败证据、修复后确定性回归、连续三轮稳定通过与隔离 Chromium 真实解码验证，具备交由独立审查者开展最终复审与决定是否进入真实部署验证阶段的条件。

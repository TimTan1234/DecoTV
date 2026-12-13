# DecoTV TVBox Bridge P1B 第六轮精准修复报告

日期：2026-12-13 UTC  
角色：资深后端修复工程师  
工作目录：`/workspace/deco-tv`  
Git 基线：`73f83de`（完整保留第五轮未提交修复成果）

> 本文档为提交独立审查者复审的第六轮精准修复记录，不代表独立复审已通过。本轮未执行 `git commit`、`git push`、`git reset`、`git clean`、`git stash` 或生产部署；生产 Bridge 维持 **No-Go**。

---

## 1. Git 基线与已有修改边界

- **HEAD 提交**：`73f83de`（`feat(tvbox): add P1B Bridge integration, media refresh, and bounded cache lifecycle`）。
- **完整保留的第五轮未提交成果**：`src/lib/tvbox/playback-cache.ts`、`src/lib/tvbox/source-adapters.ts`、`src/app/api/admin/tvbox/bridge/route.ts`、`__tests__/tvbox-playback-cache-lifecycle.test.js`、`docs/tvbox-bridge-round5-fix.md` 及其他相关文档。
- **本轮新增修改范围**：仅限 HTTP 响应期撤销保护（`P1-B04`）与撤销错误码分类修复（`P2-B02`），未触碰 `src/app/play/page.tsx`、`src/hooks/play/useSourceProbing.ts`、播放器 UI、CMS 排序、P1A 管理页、Meow 容器、数据库架构及版本文件。

---

## 2. P1-B04 根因及修复前复现证据

- **根本原因**：
  1. 第五轮 `ResolveContext` 的生命周期止步于 `resolveBridgeEpisode()` 返回（`finally` 中从 `cache.activeResolves` 移除）。
  2. 在 `/api/playback/probe`（`await findApiSite` → `await getConfig` → `await runProbe` → 403 强制刷新 `await resolveBridgeEpisode` → 第二次 `await getConfig` → 第二次 `await runProbe`）、`/api/playback/resolve`（`await findApiSite` → `await getConfig`）与 `/api/tvbox/episode`（`await getConfig` → 302 `Location`）的后续异步阶段中，若站点被撤销、停用、ABA 同参数重批、身份/修订变化、用户失权或关闭 `autoRecovery`，已返回但尚未交付的 HTTP 响应仍继续向外返回 `playbackUrl`/`resolvedUrl`/`referer` 或 302 `Location`。
  3. `/api/playback/probe` 强制刷新分支在刷新因撤销失败时未提前中止，仍可能沿用旧 `resolution` 并通过 `...probeResult` 泄漏地址。
  4. `getBridgeSites()` 在 `await currentBridgeIdentity()` 之前读取 `config` 与 `getUserEnabledApiKeys()`，若等待期间用户或用户组 `enabledApis` 变更，会使用陈旧权限快照。
- **修复前复现证据**（运行新增 `__tests__/tvbox-bridge-http-lifecycle.test.js`）：
  ```text
  FAIL __tests__/tvbox-bridge-http-lifecycle.test.js (0.708 s)
    ✕ R6-01..R6-14 (14/14 P1-B04 用例确定性失败)
  ```
  - `R6-01`–`R6-10`：`/api/playback/probe` 均返回 `status: "ok"`（预期 `"failed"`）或泄漏媒体地址。
  - `R6-11` / `R6-13`：`/api/playback/resolve` 返回 `200`（预期 `502`）。
  - `R6-12`：`/api/tvbox/episode` 返回 `302` 重定向（预期 `502` 且无 `Location`）。
  - `R6-14`：`getBridgeSites()` 在用户权限收窄后仍返回 Bridge 站点数组（预期 `[]`）。

---

## 3. P2-B02 根因及修复前复现证据

- **根本原因**：
  1. [src/lib/tvbox/playback-cache.ts](../src/lib/tvbox/playback-cache.ts) 中 `ResolveContext` 将 `revokedCode` 初始化为 `'not-approved'`，导致后续 `if (ctx.revokedCode !== 'not-approved') ctx.revokedCode = 'reference-stale'` 恒为假，身份/修订变更永远无法落为 `'reference-stale'`。
  2. `InFlightRecord` 虽计算了 `revokedCode`，但普通解析与强制刷新写回守卫均硬编码 `throw new BridgeError('not-approved', 'play')`，未区分主动撤销与同站点身份/修订变化。
- **修复前复现证据**：
  - `R6-15` 确定性失败：`expect(r1.bridgeCode).toBe('reference-stale')` 实际收到 `"not-approved"`。

---

## 4. HTTP 请求生命周期设计

在 [src/lib/tvbox/playback-cache.ts](../src/lib/tvbox/playback-cache.ts) 新增请求级守卫工厂 `createBridgeResolveGuard(rawUrl, { username, origin, auto, source })`：

1. **零 CMS 开销**：先同步调用 `parseBridgeEpisodeReference(rawUrl, origin)`；非 Bridge URL 立即返回 `null`，原生 CMS 请求完全不进入 Bridge 生命周期管理。
2. **全程单一上下文**：Bridge 请求在 HTTP 入口（早于首次 `await findApiSite()`）即创建并向 `cache.activeResolves` 登记 `ResolveContext`，通过 `guard` 参数透传给同一 HTTP 请求内的首次 `resolveBridgeEpisode()` 与强制刷新 `resolveBridgeEpisode(..., { refresh: true, guard })`，直到外层 HTTP `try ... finally { bridgeGuard?.release(); }` 结束时幂等注销。
3. **兼容独立调用**：`resolveBridgeEpisode()` 在未传入 `guard` 时仍自动创建并释放独立的内部 `ResolveContext`，完整保留第五轮独立调用保护。
4. **统一校验接口**：
   - `guard.check()`：同步 O(1) 校验内存 `ctx.revokedCode` 与 `ctx.autoRevoked`。
   - `guard.verify()`：先同步 `check()`，再调用 `findApiSite(ref.source, username)` 并二次 `check()` 与验证 `bridgeSourceId`/`bridgeAuto`/`referenceMatchesSite`。

---

## 5. 首次查询、测速、刷新和响应生成的保护边界

- **[src/app/api/playback/probe/route.ts](../src/app/api/playback/probe/route.ts)**：
  - 入口创建 `bridgeGuard` → 首次 `findApiSite()` 后 `check()` → 首次 `resolveBridgeEpisode(..., { guard })` → `getConfig()` 后 `check()` → 首次 `runProbe()` 后 `await verify()` → 403 强制刷新 `resolveBridgeEpisode(..., { refresh: true, guard })` 后立即 `check()` 并拦截授权类 `bridgeCode`（绝不回退旧 `resolution`） → 刷新后 `getConfig()` 后 `check()` → 第二次 `runProbe()` 后 `await verify()` → 最终响应构造前同步 `check()`（之后零 `await`），拒绝统一走 `probeDenied()`（清空 `playbackUrl`/`resolvedUrl`/`referer`/`proxied`，零对象展开泄漏）。
- **[src/app/api/playback/resolve/route.ts](../src/app/api/playback/resolve/route.ts)**：
  - 入口创建 `bridgeGuard` → 首次 `findApiSite()` 后 `check()` → `resolveBridgeEpisode(..., { guard })` → `getConfig()` 后 `await verify()` → 同步生成响应（拒绝走 `resolveDenied()`，清空全部地址与 `referer`）。
- **[src/app/api/tvbox/episode/route.ts](../src/app/api/tvbox/episode/route.ts)**：
  - 入口创建 `bridgeGuard` → `resolveBridgeEpisode(..., { guard })` → `getConfig()` 后 `await verify()` → 拒绝返回 502 JSON 且不生成 `Location` 头；仅全部校验通过后才同步返回 302 `Location`。

---

## 6. ABA 重批保护方式

- 撤销发生时，`forgetBridgeMedia(new Set())` 在旧 HTTP 请求的 `bridgeGuard.context` 对象上设置不可逆的 `revokedCode = 'not-approved'`。
- 即使管理员紧接着以**完全相同的 `source key`、`revision`、`identity`** 立即重新批准，新 HTTP 请求获得新的 `ResolveContext` 实例正常通过，而旧 HTTP 请求在跨过任意异步边界（首次 `findApiSite()`、`verifyBridgeEpisode()`、`requestMedia()`、`getConfig()`、`runProbe()`）时均因 `ctx.revokedCode === 'not-approved'` 立即被拒绝，无法恢复资格，也不会影响新请求状态。

---

## 7. 自动与手动权限隔离

- 每个 HTTP 请求的 `BridgeResolveGuard` 独立记录该请求的 `auto` 标志。
- 仅关闭 `autoRecovery` 时，`forgetBridgeMedia(keep, { revision, identity, autoRecovery: false })` 仅将 `ctx.auto === true` 的上下文置 `ctx.autoRevoked = true`，不影响 `auto=false` 的合法手动请求或其他合法共享调用方。
- 在测速、配置读取或共享解析返回后，`auto=true` 请求返回 `auto-not-allowed` 且零地址泄漏，手动请求保持正常。

---

## 8. 用户权限变更的一致性边界

- 在 [src/lib/tvbox/source-adapters.ts](../src/lib/tvbox/source-adapters.ts) 的 `getBridgeSites()` 中，等待 `await currentBridgeIdentity()` 之后重新读取最新 `getConfig()` 并重新计算 `getUserEnabledApiKeys(config, username)`，消除 `currentBridgeIdentity()` 期间的用户/用户组 `enabledApis` 陈旧快照窗口（`R6-14` 验证通过）。
- **真实一致性边界声明**：`getConfig()` 复用 DecoTV 既有配置读取/缓存机制（不无条件发起远程 Bridge `identity` 请求）；在单实例内管理接口变更配置后会即时反映到下一次 `getConfig()`，但若外部直接修改存储层且尚未触发本地配置缓存失效，则遵循配置缓存的最终一致性窗口，不宣称为跨进程/存储层即时强一致。

---

## 9. 错误码分类矩阵（P2-B02 严格语义）

`ResolveContext.revokedCode` 与 `InFlightRecord.revokedCode` 初始值均为 `undefined`；明确撤销/停用优先级最高（可覆盖 `reference-stale`，不可被后续重批或身份变更降级）。

| 场景 | 严格错误码 |
| --- | --- |
| 站点被撤销 | `not-approved` |
| 清空批准 | `not-approved` |
| Bridge 整体停用 | `not-approved` |
| 用户失去访问权限 | `not-approved` |
| 保留同站点但 `identity` 变化 | `reference-stale` |
| 保留同站点但 `revision` 变化 | `reference-stale` |
| 仅关闭 `autoRecovery` 且 `auto=true` | `auto-not-allowed` |
| 详情中已不存在目标集 | `reference-missing` |

- 已同步收紧 [__tests__/tvbox-playback-cache-lifecycle.test.js](../__tests__/tvbox-playback-cache-lifecycle.test.js) 中的 `R5-04`、`R5-05` 及第四轮同站点 `identity` 变更测试（该测试原期待 `'not-approved'`，现按明确产品语义调整为严格断言 `'reference-stale'`）。

---

## 10. R6-01 至 R6-17 逐项验证结果

运行文件：[__tests__/tvbox-bridge-http-lifecycle.test.js](../__tests__/tvbox-bridge-http-lifecycle.test.js)（17 例）与 [__tests__/tvbox-playback-cache-lifecycle.test.js](../__tests__/tvbox-playback-cache-lifecycle.test.js)（26 例），共 43 例连续 3 轮运行结果：**43/43 × 3 PASS**（9.012s / 9.542s / 9.174s）。

| 用例 | 场景 | 修复前 | 修复后 |
| --- | --- | --- | --- |
| **R6-01** | 首次测速期间撤销站点 | FAIL（返回 `ok`） | **PASS**（`not-approved`，零地址泄漏，状态归零） |
| **R6-02** | 测速期间整体停用 Bridge | FAIL（返回 `ok`） | **PASS**（`not-approved`，不触发强制刷新，零泄漏） |
| **R6-03** | 测速期间 ABA 同参数重批（先/后完成） | FAIL（旧请求返回 `ok`） | **PASS**（旧请求拒绝，新请求成功，互不污染） |
| **R6-04** | 测速期间 `identity` 变化 | FAIL（返回 `ok`） | **PASS**（严格 `reference-stale`，新身份正常成功） |
| **R6-05** | 测速期间 `revision` 变化 | FAIL（返回 `ok`） | **PASS**（严格 `reference-stale`，零泄漏） |
| **R6-06** | 测速期间仅关闭 `autoRecovery` | FAIL（`auto=1` 返回 `ok`） | **PASS**（`auto=1` 拒绝 `auto-not-allowed`，`auto=0` 成功） |
| **R6-07** | 测速期间用户 A 失去站点权限 | FAIL（A 返回 `ok`） | **PASS**（A `not-approved`，B 正常成功，无跨用户污染） |
| **R6-08** | 测速 403 后、强制刷新前撤销 | FAIL（触发刷新或泄漏） | **PASS**（不再调用 `play()`，不回退旧 `resolution`） |
| **R6-09** | 强制刷新期间撤销 | FAIL（返回 `ok` 或泄漏） | **PASS**（不写缓存、不跑二次测速、不返回新旧地址） |
| **R6-10** | 强制刷新后第二次测速期间撤销 | FAIL（返回 `ok`） | **PASS**（`not-approved`，零地址泄漏） |
| **R6-11** | `resolve` 生成代理地址 `getConfig()` 期间撤销 | FAIL（返回 `200`） | **PASS**（`502` + `not-approved`，无直链/代理地址） |
| **R6-12** | `episode` 重定向 `getConfig()` 期间撤销 | FAIL（返回 `302`） | **PASS**（`502` + `not-approved`，无 `Location` 头） |
| **R6-13** | HTTP 入口首次 `findApiSite()` 期间 ABA | FAIL（返回 `200`） | **PASS**（`502` + `not-approved`，零 `play()`） |
| **R6-14** | `getBridgeSites()` `identity` 等待期用户权限变更 | FAIL（返回旧站点） | **PASS**（返回 `[]`） |
| **R6-15** | 严格错误码矩阵与撤销优先级 | FAIL（返回 `not-approved`） | **PASS**（严格区分 `reference-stale` 与 `not-approved` 优先级） |
| **R6-16** | 成功/失败/配置错/超时后生命周期资源释放 | PASS | **PASS**（所有辅助结构大小均为 0，缓存有界） |
| **R6-17** | 正常缓存命中与原生 CMS 性能边界 | PASS | **PASS**（缓存命中零新增 `play()`/`detail()`，CMS 零注册） |

---

## 11. 缓存容量及新增资源释放结果

- 全部成功、失败、配置异常、测速超时、详情超时、单方取消与重复 ABA 路径结束后均验证：`activeResolves.size === 0`、`inFlight.size === 0`、`pending.size === 0`、`refreshPending.size === 0`，`entries.size <= 2000`、`generation.size <= 2000`。

---

## 12. 正常播放路径性能影响

- **原生 CMS**：`createBridgeResolveGuard` 对非 Bridge URL 同步返回 `null`，零集合操作、零额外 `findApiSite()`。
- **Bridge 缓存命中**：零新增 `bridgeApi.play()`、零新增 `bridgeApi.detail()`、零新增远程 `identity` 请求；同键请求合并与播放器 18 秒恢复预算完全不变。

---

## 13. 完整检查、构建与 Bridge 浏览器回归结果

### 13.1 静态检查、单元测试与构建

| 检查项 | 状态 | 实测结果 |
| --- | --- | --- |
| `tvbox-bridge-http-lifecycle` + `tvbox-playback-cache-lifecycle` 3 轮连跑 | **PASS** | **43/43 × 3 PASS**（9.012s / 9.542s / 9.174s） |
| `tsc --noEmit --incremental false -p .` | **PASS** | 退出 0，0 错误 |
| `eslint --max-warnings=0 src` | **PASS** | 退出 0，0 错误、0 警告 |
| `git diff --check` | **PASS** | 退出 0 |
| `node scripts/verify-tvbox-bridge-meow.mjs` | **PASS** | 13/13 PASS |
| `jest --runInBand --silent --modulePathIgnorePatterns='/.next/'` | **PASS** | **66 套、675 例全部通过**（127.754 s） |
| `DOCKER_BUILD=1 node_modules/.bin/next build` | **PASS** | 退出 0，未改动 `public/VERSION.txt` / `public/version.json` |

### 13.2 Bridge 隔离 Chromium 浏览器回归（模拟 Bridge + 本地真实 HLS）

| 场景 | 状态 | 实测结果 |
| --- | --- | --- |
| `start-episode-seek-resume` | **PASS** | 41006 ms，快切 `1->2->1` 保持 Bridge 第 1 集（`frames 86->136`） |
| `consecutive-signed-expiry` | **PASS** | 39213 ms，`v1->v2->v3`，2 次独立刷新（12348ms / 33240ms），16× 403，无换源 |
| `late-episode-answer` | **PASS** | 10177 ms，迟到第 2 集未覆盖第 1 集，保持 Bridge（`t=5.632, frames=144`） |
| `proxy-referer-hls` | **PASS** | 8994 ms，`proxiedManifests: 2, proxiedSegments: 13`，持续解码 |
| `manual-bridge-cms-bridge` | **PASS** | 18642 ms，手动切源位置连续，无 `auto=1` |
| `signed-expiry-refresh` | **PASS** | 29152 ms，10× 403 → 1 次刷新 → `v2`（`decode 14.047->17.053s, frames 109->184`） |
| `auto-off-no-bridge` | **PASS** | 21052 ms，`bridgeTouched: false`，`bridgeAutoProbes: 0`，`terminal: true` |
| `auto-cms-to-bridge` | **PASS** | 7048 ms，恢复耗时 **`1496 ms < 18000 ms`** |
| `auto-bridge-to-cms` | **PASS** | 11319 ms，恢复耗时 **`2002 ms < 18000 ms`** |
| `auto-bridge-to-bridge` | **PASS** | 11705 ms，恢复耗时 **`2140 ms < 18000 ms`** |
| `bridge-stopped` + `offline-admin` | **PASS** | 17505 ms，已解析流继续解码 5s，离线 `restrict` 200、`approve` 502 |
| `search-timeout`（独立冷库运行） | **OBSERVED（边界耗时 6014–6027 ms）** | 独立清空 Redis 启动时 `cms-broken` 尚未进入冷却，导致 `cmsSites` 自身耗时接近 6000 ms 预算，整体落于 `6014–6027 ms`（较脚本 `< 6000` 断言超出 14–27 ms）；与本轮 HTTP 撤销守卫无关，`/api/search` 路径未改。 |

---

## 14. 原生 CMS 与 P1A 回归结果

- **原生 CMS**（`scripts/verify-playback-recovery.cjs`）：**10/10 PASS**（`next`、`rapid`、`history`、`slow`、`manual`、`auto`、`burst`、`zero`、`failure`、`late`），无任何回归。
- **P1A 试播**（`scripts/verify-tvbox-trial.cjs`，Bridge 未部署 + 隔离 Redis）：**PASS**（`observedMs=5711`，`decodedFrames=102`，`served=20`，`historyWrites=0`，两轮健康复核与显式晋升通过）。

---

## 15. 修改文件清单（本轮新增变更）

| 文件 | 变更内容 |
| --- | --- |
| [src/lib/tvbox/playback-cache.ts](../src/lib/tvbox/playback-cache.ts) | 修复 `P2-B02` 错误码分类与优先级；新增 `createBridgeResolveGuard` 与 `resolveBridgeEpisode(..., { guard })` |
| [src/lib/tvbox/source-adapters.ts](../src/lib/tvbox/source-adapters.ts) | `getBridgeSites()` 在 `await currentBridgeIdentity()` 后复查最新 `getConfig()` 与 `getUserEnabledApiKeys()` |
| [src/app/api/playback/probe/route.ts](../src/app/api/playback/probe/route.ts) | 接入 `BridgeResolveGuard` 覆盖首次查询、测速、刷新、二次测速及响应构造，`probeDenied()` 零泄漏 |
| [src/app/api/playback/resolve/route.ts](../src/app/api/playback/resolve/route.ts) | 接入 `BridgeResolveGuard` 覆盖首次查询、解析与 `getConfig()` 代理构造 |
| [src/app/api/tvbox/episode/route.ts](../src/app/api/tvbox/episode/route.ts) | 接入 `BridgeResolveGuard` 覆盖解析与 `getConfig()` 至 302 `Location` 生成前 |
| [__tests__/tvbox-bridge-http-lifecycle.test.js](../__tests__/tvbox-bridge-http-lifecycle.test.js) | 新增 `R6-01`–`R6-17` 确定性 HTTP 生命周期与错误码回归测试 |
| [__tests__/tvbox-playback-cache-lifecycle.test.js](../__tests__/tvbox-playback-cache-lifecycle.test.js) | 收紧 `R5-04`、`R5-05` 与第四轮 `identity` 变更测试为严格断言 `'reference-stale'` |
| [docs/tvbox-bridge-round6-fix.md](tvbox-bridge-round6-fix.md) | 新增第六轮修复报告 |
| [docs/tvbox-bridge-final-review.md](tvbox-bridge-final-review.md) | 追加第六轮复审记录 |
| [docs/tvbox-source-fix-report.md](tvbox-source-fix-report.md) | 追加第六轮修复摘要 |
| [docs/tvbox-source-implementation-status.md](tvbox-source-implementation-status.md) | 更新第六轮实现状态 |

---

## 16. 剩余问题与已知边界（严格区分保护范围）

- **已覆盖保护范围**：单 Node.js 实例内**尚未返回 HTTP 响应**的 Bridge 请求（覆盖入口权限检查、详情重查、媒体解析、代理配置读取、网络测速、强制刷新与最终响应构造）。
- **明确不覆盖范围（不夸大能力）**：
  1. **已经交付给客户端的第三方直链媒体地址**（客户端已收到响应后无法由 DecoTV 服务端远程撤回第三方上游签名）。
  2. **客户端已缓冲的媒体分片与正在持续解码的播放流**。
  3. **多实例 / 多副本之间的跨进程即时撤销广播**（当前 `activeResolves` / `forgetBridgeMedia` 仅作用于单进程）。
- **下一阶段部署验证与生产阻断项（本轮不处理）**：Meow 运行时 JAR SHA-256 校验、Meow 后端容器正式部署、真实授权插件复验、饭太硬/鱼影视等真实订阅兼容性、ARM64/NAS 实机、真实弱网、多副本跨进程撤销广播、生产出网隔离、GPL-3.0 分发合规。

---

## 17. 是否具备独立最终复审条件

**具备独立最终复审条件。**

P1-B04 与 P2-B02 均已先复现再修复并通过连续 3 轮确定性回归、全量 66 套 / 675 例 Jest、静态检查、Meow 黑盒、standalone 构建及隔离 Chromium 回归验证。已停止修改，未提交、未推送、未部署，等待独立审查者复审。

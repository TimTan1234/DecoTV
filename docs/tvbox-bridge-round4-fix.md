# DecoTV TVBox Bridge P1B 第四轮精准修复报告

日期：2026-12-13 UTC  
角色：生产源码修复工程师  
工作目录：`/workspace/deco-tv`  
基线提交：`3f8f3cd`（保留前三轮 P1B 实现与独立集成验收资产，未执行 `git reset`/`git clean`/`git commit`/`git push`）

> 本文档为提交独立审查者复审的第四轮精准修复记录，不代表独立复审已通过。生产 Bridge 维持 **No-Go**。

---

## 1. 修复前工作区与测试基线

- **工作区状态**：基于 `3f8f3cd`，包含前三轮 P1B 源码及独立集成验收报告 [tvbox-bridge-integration-acceptance.md](tvbox-bridge-integration-acceptance.md) 登记的 3 项 P1（`P1-B01`、`P1-B02`、`P1-B03`）与 1 项 P2（`P2-B01`）。
- **修复前静态与单元测试基线**：
  - `node_modules/.bin/tsc --noEmit -p .`：退出 0
  - `node_modules/.bin/eslint --max-warnings=0 src`：退出 0
  - `node_modules/.bin/jest --runInBand --silent --modulePathIgnorePatterns='/.next/' --testPathPatterns='tvbox-playback-cache-lifecycle|tvbox-bridge-playback|tvbox-bridge\.test'`：3 套、66 例通过（其中 `__tests__/tvbox-playback-cache-lifecycle.test.js` 包含 2 条证明缺陷存在的复现断言：`state.generation.size === 2150` 与撤销后 `state.entries.size === 1`）。
- **修复前独立集成验收失败记录（保留历史事实）**：
  - `consecutive-signed-expiry`：`v1 -> v2` 刷新成功并稳定解码超过 10s，但 `v2` 第二次独立过期后 `refreshesCount` 仍为 `1`，未刷新为 `v3`（`P1-B01`）。
  - `start-episode-seek-resume` / `late-episode-answer`：`autoRecovery=false` 且 `cms-ok` 启用时，手动选择 `bridge_demo` 后快速切集 `1 -> 2 -> 1`，被 `preferBestSource` 自动切换至 `cms-ok`（`P1-B02`）。
  - `tvbox-playback-cache-lifecycle.test.js`：撤销批准时在途请求完成后仍写回 `entries.size === 1`（`P1-B03`）；创建 2150 个不同键后 `generation.size === 2150`（`P2-B01`）。

---

## 2. P1-B01：同一集第二次独立签名过期无法刷新

- **根本原因**：`src/hooks/play/useSourceProbing.ts` 中 `bridgeRefreshKeysRef` 以 `${published.generation}|${activeSource}|${activeId}|${episodeIndex}` 标记已刷新，但在 `confirmTimer` 确认新地址真实持续解码后未移除该标记，导致同一集后续独立发生的签名过期被误判为重复刷新。同时缺少对旧版本迟到错误的隔离与切集/卸载清理。
- **修改文件及关键位置**：
  - [src/lib/tvbox/bridge-policy.ts](../src/lib/tvbox/bridge-policy.ts)（`extractHlsMediaFailure` 增加提取错误事件对应的 `url` 与 `mediaVersion`）
  - [src/hooks/play/useSourceProbing.ts](../src/hooks/play/useSourceProbing.ts)（`bridgeRefreshKeysRef`、`supersededBridgeVersionsRef`、`supersededBridgeUrlsRef`、`bridgeRefreshHistoryRef`、`refreshBridgeMedia`、`confirmTimer`、`ownsRefresh`、会话切换与卸载清理）
- **修复方案**：
  1. 刷新次数限制严格绑定至单次故障恢复周期：新地址尚未确认持续解码（`resolving` 或 `confirming` 阶段）前再次失败，仍禁止二次刷新，立即进入正常换源恢复并继承原 `startedAt` 18 秒硬截止。
  2. `confirmTimer` 在校验 `refreshState.playing`、播放状态、`readyState >= 2`、非零画面宽高、目标位置对齐、`currentTime` 推进 ≥ 0.35s、有效帧递增及播放器发布归属（`ownsRefresh` 核验 `publishedMedia.current?.url === activeBridgeRefreshRef.current.publishedUrl`）全部成立后，删除当前故障周期的 `bridgeRefreshKeysRef` 标记并结束本周期（重置 `recoveryStartRef`）。
  3. 仅取得新 URL 不会解锁刷新；用户主动 seek / 归零会重置 `anchorTime` 与 `anchorFrames`，不会被误判为持续解码。
  4. 记录被替换的旧 `mediaVersion` 与归一化 URL/目录前缀（有界上限 16），旧版本迟到的错误事件直接吸收忽略，不触发新版刷新或换源。
  5. 增加滑动窗口防重试风暴保护（10s 内最多 4 次独立刷新），超过阈值保守退回正常恢复；所有刷新辅助状态在切集、换源、取消、卸载时清空，无无界增长。
- **验证证据**：
  - 页面级模拟（Jest `B17`–`B21`）：通过（覆盖单集 3 次独立过期 `v1->v2->v3->v4`、v2 立即失效转 CMS、旧 v1 迟到错误忽略、刷新中切集/拖动归零、重试风暴上限）。
  - 模拟 Bridge + 本地真实 HLS + Chromium（`consecutive-signed-expiry` 连续 3 轮）：**3/3 PASS**。

---

## 3. P1-B02：切集时手动选择的 Bridge 被自动切至 CMS

- **根本原因**：`src/app/play/page.tsx` 的 `handleEpisodeChange` 已正确保留 `userSelectedTarget`，但 `src/hooks/play/useSourceProbing.ts` 的 `commit()` 中 `shouldPrefer` 对 `episode-change` / `auto-next` 未排除用户手动选定的 Bridge 目标，导致 `candidates.length > 1` 时调用 `preferBestSource`，将用户手动选择的 Bridge 切往更快或更高画质的 CMS。同时当手动 Bridge 在切集时解析失败（如已撤销批准），原逻辑直接报错而未触发合法自动回退。
- **修改文件及关键位置**：
  - [src/lib/tvbox/bridge-policy.ts](../src/lib/tvbox/bridge-policy.ts)（新增 `shouldKeepUserSelectedBridge`）
  - [src/hooks/play/useSourceProbing.ts](../src/hooks/play/useSourceProbing.ts)（`commit()` 中计算 `keepManualBridge = keepUserSelectedBridge && candidates.includes(detail)` 跳过自动优选；`!url` 且为 Bridge 引用时对 `candidatesForEpisode()` 中的合法 `isAutoSelectable` 候选执行回退）
- **修复方案**：
  1. 严格区分用户主动选定目标（显式 URL `source+id`、手动换源、显式历史续播）与系统自动选择目标（`userSelectedTarget === undefined`）。
  2. 当用户手动选定 Bridge 且当前目标集仍存在于该源（`candidates.includes(detail)`）时，单次切集、快速连续切集、上下集、自动连播及切回已播集数均保持该 Bridge 源，不被 `preferBestSource` 自动切走。
  3. 完整保留原生 CMS 的 `shouldPrefer` 质量排序与切集逻辑，以及系统自动选源场景下的质量排序。
  4. 当手动 Bridge 缺集（`!candidates.includes(detail)`）、已撤销批准/无权限/解析失败（`!url`）或实际播放失败时，自动进入既有合法回退流程，继续严格遵守 `isAutoSelectable`、`autoRecovery`、同影片同集与 18 秒恢复预算约束。
  5. 用户主动手动改选 CMS 时，`handleSourceChange` 写入新的 `userSelectedTarget`，旧 Bridge 偏好即时失效。
- **验证证据**：
  - 页面级模拟（Jest `B22`–`B24`）：通过（覆盖 `autoRecovery=false/true` 单次及快速 `1->2->1` 切集、CMS 探测更快、第 2 集迟到解析、撤销/解析失败回退 CMS、系统自动选源仍走质量排序）。
  - 模拟 Bridge + 本地真实 HLS + Chromium（`start-episode-seek-resume`、`late-episode-answer` 各连续 3 轮）：**3/3 PASS**。

---

## 4. P1-B03：撤销批准后在途请求仍写回缓存

- **根本原因**：`src/lib/tvbox/playback-cache.ts` 的 `forgetBridgeMedia()` 仅遍历 `cache.entries.keys()` 删除条目与 `generation`，未覆盖仅处于 `cache.pending` / `cache.refreshPending` 中的在途请求，也未失效其写入资格与返回结果；同时管理端重批时未携带新的 `(revision, identity)` 作用域，且删除 `generation` 后按 `(0)+1` 重新计数存在代次碰撞风险。
- **修改文件及关键位置**：
  - [src/lib/tvbox/playback-cache.ts](../src/lib/tvbox/playback-cache.ts)（`InFlightRecord`、`keyMatchesKeep`、`hasActiveInFlight`、`forgetBridgeMedia(keep, scope)`、全局单调 `gen = ++cache.seq`、撤销后拒绝写回并返回 `not-approved`）
  - [src/app/api/admin/tvbox/bridge/route.ts](../src/app/api/admin/tvbox/bridge/route.ts)（`forgetBridgeMedia` 传入当前 `{ revision, identity }` 作用域）
- **修复方案**：
  1. 为每个实际发起的上游 `requestMedia` 创建全局单调代次 `gen = ++cache.seq` 与仅在途存活的 `InFlightRecord`（`finally` 必清理，零永久残留）。
  2. `forgetBridgeMedia(keep, scope)` 统一遍历并失效 `entries`、`pending`、`refreshPending`、`inFlight` 与 `generation`：不在 `keep` 内或 `(revision, identity)` 不匹配的在途记录被标记 `revoked = true`。
  3. 在途请求完成时若 `record.revoked === true`，立即抛出 `BridgeError('not-approved', 'play')`（等待方收到 `{ resolved: false, bridgeCode: 'not-approved' }`），绝不写回 `entries`，且 `finally` 通过对象身份比对（`cache.pending.get(key) === nextPending`）确保不会误删撤销后立即重批产生的新代次 `pending`/`refreshPending`/`generation`。
  4. 保留单个调用方 `AbortSignal` 取消不影响同键其他合法等待者的语义，以及仅关闭 `autoRecovery` 时保留手动播放（`auto: false`）能力。
- **验证证据**：
  - 单元测试（`__tests__/tvbox-playback-cache-lifecycle.test.js` 连续 3 轮）：**14/14 × 3 PASS**（覆盖普通在途撤销、强制刷新在途撤销、多用户共享撤销、单站撤销隔离、全部清空/整体停用、撤销后立即重批及旧请求早/晚于新请求完成、插件身份变化、仅关 `autoRecovery`、单调用方取消隔离）。

---

## 5. P2-B01：`generation` Map 无界增长

- **根本原因**：`src/lib/tvbox/playback-cache.ts` 的 `prune()` 达到 `MAX_ENTRIES (2000)` 淘汰旧键或清理过期条目时，仅调用 `cache.entries.delete(key)`，未同步释放 `cache.generation`；失败且未写入 `entries` 的请求同样遗留 `generation` 键。
- **修改文件及关键位置**：
  - [src/lib/tvbox/playback-cache.ts](../src/lib/tvbox/playback-cache.ts)（`releaseGenerationIfUnused`、`prune`、过期条目清理、请求 `finally` 释放）
- **修复方案**：
  1. 由于代次已改为全局单调 `++cache.seq` 且在途撤销依赖 `InFlightRecord.revoked`，`generation` 仅需保留给当前存在于 `entries` 或仍有未撤销在途请求的键。
  2. `prune()` 淘汰或过期删除 `entries` 时同步调用 `releaseGenerationIfUnused(key)`（若该键无在途请求则立即删除 `generation`）；若 `generation.size > MAX_ENTRIES` 额外清扫无主键。
  3. 所有请求在 `finally` 中调用 `releaseGenerationIfUnused(key)`，确保失败/取消且未落盘 `entries` 的键即时归零，同时保持容量淘汰期间仍在途刷新请求的合法写入。
- **验证证据**：
  - 单元测试（`__tests__/tvbox-playback-cache-lifecycle.test.js` 连续 3 轮）：2150 键与 10000 键后 `entries.size <= 2000`、`generation.size <= 2000`、`pending.size === 0`、`refreshPending.size === 0`、`inFlight.size === 0`；300 次全失败请求后 `generation.size === 0`。

---

## 6. 修改文件清单

| 文件                                                                                                    | 变更类型           | 对应问题       |
| ------------------------------------------------------------------------------------------------------- | ------------------ | -------------- |
| [src/lib/tvbox/playback-cache.ts](../src/lib/tvbox/playback-cache.ts)                                   | 生产源码           | P1-B03、P2-B01 |
| [src/app/api/admin/tvbox/bridge/route.ts](../src/app/api/admin/tvbox/bridge/route.ts)                   | 生产源码           | P1-B03         |
| [src/lib/tvbox/bridge-policy.ts](../src/lib/tvbox/bridge-policy.ts)                                     | 生产源码           | P1-B01、P1-B02 |
| [src/hooks/play/useSourceProbing.ts](../src/hooks/play/useSourceProbing.ts)                             | 生产源码           | P1-B01、P1-B02 |
| [**tests**/tvbox-playback-cache-lifecycle.test.js](../__tests__/tvbox-playback-cache-lifecycle.test.js) | 测试改造与扩展     | P1-B03、P2-B01 |
| [**tests**/tvbox-bridge-playback.test.js](../__tests__/tvbox-bridge-playback.test.js)                   | 新增页面模拟回归   | P1-B01、P1-B02 |
| [scripts/verify-tvbox-bridge-playback.cjs](../scripts/verify-tvbox-bridge-playback.cjs)                 | 强化浏览器验收断言 | P1-B01、P1-B02 |
| [docs/tvbox-bridge-round4-fix.md](tvbox-bridge-round4-fix.md)                                           | 新增文档           | 第四轮修复报告 |
| [docs/tvbox-bridge-final-review.md](tvbox-bridge-final-review.md)                                       | 追加记录           | 第四轮审查记录 |
| [docs/tvbox-source-fix-report.md](tvbox-source-fix-report.md)                                           | 追加记录           | 第四轮修复摘要 |

---

## 7. 新增及调整的测试

1. **[**tests**/tvbox-playback-cache-lifecycle.test.js](../__tests__/tvbox-playback-cache-lifecycle.test.js)**（由 4 例扩展至 14 例）：
   - 将原 2 条缺陷复现断言转为正确产品行为断言（2150 键后 `generation.size <= 2000`；在途撤销返回 `not-approved` 且 `entries.size === 0`）。
   - 新增 10000 键容量边界、300 次全失败释放、批量过期与取消、淘汰与在途刷新并发、强制刷新在途撤销、多用户共享与单站撤销隔离、撤销后立即重批（旧请求先/后完成）、插件身份变更、仅关闭 `autoRecovery`、单调用方取消隔离。
2. **[**tests**/tvbox-bridge-playback.test.js](../__tests__/tvbox-bridge-playback.test.js)**（新增 `B17`–`B24`，共 25 例）：
   - `B17`–`B21` 覆盖 P1-B01 全部核心及边界行为（单集 3 次独立过期、v2 立即失效不二次刷新转 CMS、旧 v1 迟到错误忽略、刷新期间切集与 seek 归零重锚、重试风暴上限）。
   - `B22`–`B24` 覆盖 P1-B02 全部核心及边界行为（`autoRecovery=false/true` 手动 Bridge 单次与快速 `1->2->1` 切集、CMS 探测更快不劫持、第 2 集迟到解析不覆盖、撤销/解析失败合法回退 CMS、系统自动选源仍执行质量排序）。
3. **[scripts/verify-tvbox-bridge-playback.cjs](../scripts/verify-tvbox-bridge-playback.cjs)**：
   - `consecutive-signed-expiry`：补充明确 PASS/FAIL 断言（至少 2 次独立 403、恰好 2 次刷新、`v1/v2/v3` 互不相同、`v2` 稳定解码、`v3` 持续解码、源维持 Bridge、位置正确、无错误终态），并将测试夹具调整为 `MOCK_TTL_SEQUENCE=3,12,600` + `MOCK_SEGMENT_DELAY=0.6` 以确保 35s 测试流在片尾前真实触发第二次 403，且切参前执行 `approve([], false)` 清空上个场景的 300s 内存缓存。
   - `start-episode-seek-resume` 与 `late-episode-answer`：增加 `index`、`source`、`p.kind() === 'bridge'`、有效解码帧增长与历史记录 `source+id+index` 严格断言。

---

## 8. 修复前后行为对比

| 问题       | 修复前实测行为                                                                                                 | 修复后实测行为                                                                                                                         |
| ---------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| **P1-B01** | `v1 -> v2` 稳定解码 10s 后，`v2` 再次独立过期时 `refreshesCount` 停留在 `1`，无法刷新为 `v3`。                 | `v1 -> v2` 确认持续解码后结束故障周期；`v2` 独立过期后成功刷新为 `v3` 并持续解码（Chromium 3/3 轮 PASS，Jest 支持连续 3 次独立过期）。 |
| **P1-B02** | `autoRecovery=false` 手动选 Bridge 后快速切集 `1 -> 2 -> 1`，被 `preferBestSource` 切至 `cms-ok`。             | 手动选定 Bridge 在单次/快速切集与迟到解析下稳定保持在 Bridge 源（Chromium 3/3 轮 PASS），仅在缺集/撤销/解析或播放失败时合法回退 CMS。  |
| **P1-B03** | `forgetBridgeMedia()` 时仅在 `pending` 中的在途请求完成后仍写回 `entries.size === 1` 并返回 `resolved: true`。 | 在途普通请求与刷新请求均被标记撤销，完成后返回 `not-approved`，`entries.size === 0`，不污染重批后的新请求。                            |
| **P2-B01** | 2150 个不同键后 `entries.size <= 2000` 但 `generation.size === 2150`。                                         | 2150 键与 10000 键后 `generation.size <= entries.size <= 2000`，全失败/取消请求后 `generation.size === 0`。                            |

---

## 9. Chromium 真实解码结果（隔离环境：模拟 Bridge + 本地真实 HLS）

运行环境：Next.js `16.1.0` standalone（`DOCKER_BUILD=1 next build`）、Playwright `chromium-1255`、临时 Redis `decotv-r4-redis`、临时本地 HLS 容器 `decotv-r4-media`（`203.0.113.4:8000`）、模拟 Bridge `tvbox-bridge-mock.cjs`（全部临时容器验收后已销毁）。

### 9.1 核心失败场景连续 3 轮复验（9/9 PASS）

| 场景                        | Run 1                                                      | Run 2                                                      | Run 3                                                      | 结论         |
| --------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------- | ------------ |
| `start-episode-seek-resume` | PASS（40379 ms，`rapid: bridge, index=1, frames 86->136`） | PASS（50442 ms，`rapid: bridge, index=1, frames 67->118`） | PASS（40473 ms，`rapid: bridge, index=1, frames 86->136`） | **3/3 PASS** |
| `consecutive-signed-expiry` | PASS（39535 ms，`v1->v2->v3`, refreshes=2, 403=16）        | PASS（46810 ms，`v1->v2->v3`, refreshes=2, 403=16）        | PASS（39061 ms，`v1->v2->v3`, refreshes=2, 403=16）        | **3/3 PASS** |
| `late-episode-answer`       | PASS（9720 ms，`b: bridge, index=1, t=5.81, frames=115`）  | PASS（9825 ms，`b: bridge, index=1, t=6.34, frames=161`）  | PASS（8783 ms，`b: bridge, index=1, t=5.785, frames=148`） | **3/3 PASS** |

### 9.2 其余 Bridge 矩阵复验（9/9 PASS）

| 场景                               | 证据类别                   | 状态     | 实测关键指标                                                                                                            |
| ---------------------------------- | -------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------- |
| `signed-expiry-refresh`            | 模拟 Bridge + 本地真实 HLS | **PASS** | 25320 ms，`refused403: 10`，`refreshes: 1`，`version: v2`，`decode: 14.018->17.022s, frames 108->183`                   |
| `manual-bridge-cms-bridge`         | 模拟 Bridge + 本地真实 HLS | **PASS** | 19140 ms，手动切 `cms-ok` 与切回 Bridge 位置连续，无 `auto=1`                                                           |
| `auto-cms-to-bridge`               | 模拟 Bridge + 本地真实 HLS | **PASS** | 7010 ms，恢复耗时 **`1448 ms < 18000 ms`**，`frames 59->184`                                                            |
| `auto-bridge-to-cms`               | 模拟 Bridge + 本地真实 HLS | **PASS** | 8694 ms，恢复耗时 **`2051 ms < 18000 ms`**，`frames 67->192`                                                            |
| `auto-bridge-to-bridge`            | 模拟 Bridge + 本地真实 HLS | **PASS** | 9554 ms，恢复耗时 **`2221 ms < 18000 ms`**，`frames 35->160`                                                            |
| `auto-off-no-bridge`               | 模拟 Bridge + 本地真实 HLS | **PASS** | 20841 ms，`bridgeTouched: false`，`bridgeAutoProbes: 0`，`terminal: true`                                               |
| `bridge-stopped` + `offline-admin` | 模拟 Bridge + 本地真实 HLS | **PASS** | 15162 ms，已解析流继续解码 5s（`21->25.916s, frames 4->130`），搜索 2521ms 返回 CMS，离线 `restrict` 200、`approve` 502 |
| `proxy-referer-hls`                | 模拟 Bridge + 本地真实 HLS | **PASS** | 7692 ms，`proxiedManifests: 2`，`proxiedSegments: 20`，`frames 4->130`                                                  |
| `search-timeout`                   | 模拟 Bridge + 隔离 Redis   | **PASS** | 4499 ms，`/api/search?q=slow` 耗时 `4452 ms < 6000 ms`，`partialReason: 'bridge-timeout'`                               |

---

## 10. 两次独立过期的完整时间线（`consecutive-signed-expiry` Run 1 实测）

1. `t = 0 ms`：打开手动 Bridge 源 `bridge_b8a8faa62a8fe846` 第 1 集，首次解析取得 `v1`（TTL=3s），开始解码播放。
2. `t ≈ 3–11.7 s`：`v1` 签名过期，HLS.js 分片请求累计收到 8 次 403（`refusedAfterFirst: 8`）。
3. `t = 11754 ms`：触发第 1 次强制刷新（`mediaRefresh=1&failedVersion=v6`），成功取得 `v2`（TTL=12s）并发布播放。
4. `t ≈ 12–22 s`：`v2` 持续稳定解码超过 10 秒（`sustainedB: 13.951s -> 23.260s`，有效解码帧 `4 -> 239`，画面 `320×180`），`confirmTimer` 确认稳定播放并关闭第一次故障周期。
5. `t ≈ 24–32.7 s`：`v2` 独立过期，HLS.js 分片再次收到 8 次 403（累计 `refused403Count: 16`）。
6. `t = 32706 ms`：建立新的独立刷新周期，触发第 2 次强制刷新（`mediaRefresh=1&failedVersion=v8`），成功取得 `v3`（TTL=600s）并恢复播放。
7. `t ≈ 33–39.5 s`：`v3` 持续真实解码（`v3Decode: 31.954s -> 34.254s`，有效帧 `3 -> 63`，`width: 320`），全程停留在 `bridge_b8a8faa62a8fe846` 第 1 集，无意外换源，无错误终态。

---

## 11. 快速切集后的播放源和集数

在 `start-episode-seek-resume`（`autoRecovery=false`，`cms-ok` 启用）与 `late-episode-answer`（`MOCK_PLAY_DELAY_MS=4000`，`cms-ok` 启用）连续 3 轮实测中：

- 单次切集 `1 -> 2`：`source = bridge_b8a8faa62a8fe846`，`index = "2"`，`kind = "bridge"`，帧数持续递增（如 `61 -> 136`）。
- 快速切集 `1 -> 2 -> 1`：`source = bridge_b8a8faa62a8fe846`，`index = "1"`，`kind = "bridge"`，帧数持续递增（如 `86 -> 136`），播放历史记录键为 `bridge_b8a8faa62a8fe846+demo-1`、`index: 1`、不含短期媒体地址。
- 迟到第 2 集解析（4000ms 后到达）：未覆盖第 1 集播放，保持 `source = bridge_b8a8faa62a8fe846`、`index = "1"`、`kind = "bridge"`，有效帧持续增长（Run 1/2/3 分别为 `115`、`161`、`148`）。

---

## 12. 缓存容量及撤销并发验证

- `__tests__/tvbox-playback-cache-lifecycle.test.js` 连续 3 轮执行结果：
  - Run 1：14/14 PASS（46.347 s）
  - Run 2：14/14 PASS（60.293 s）
  - Run 3：14/14 PASS（48.681 s）
- 2150 键与 10000 键压测均满足 `entries.size <= 2000`、`generation.size <= 2000`、`pending.size === 0`、`refreshPending.size === 0`、`inFlight.size === 0`。
- 在途普通解析与在途强制刷新在 `forgetBridgeMedia()` 后均返回 `not-approved` 且零写回；撤销后立即重批时旧请求早于或晚于新请求完成均不覆盖新条目、不误删新 `pending`。

---

## 13. 基础检查、原生 CMS 与 P1A 回归结果

| 检查项                                                           | 证据类别                                       | 状态     | 实测结果                                                                                                                                        |
| ---------------------------------------------------------------- | ---------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `tsc --noEmit --incremental false`                               | 静态检查                                       | **PASS** | 退出 0，0 错误                                                                                                                                  |
| `eslint --max-warnings=0 src`                                    | 静态检查                                       | **PASS** | 退出 0，0 错误、0 警告                                                                                                                          |
| `git diff --check`                                               | 静态检查                                       | **PASS** | 退出 0                                                                                                                                          |
| `node scripts/verify-tvbox-bridge-meow.mjs`                      | 适配层黑盒（假 Meow）                          | **PASS** | 13/13 通过                                                                                                                                      |
| `jest --runInBand --silent --modulePathIgnorePatterns='/.next/'` | 单元 / 页面模拟                                | **PASS** | **65 套、646 例全部通过**（126.826 s）                                                                                                          |
| `DOCKER_BUILD=1 node_modules/.bin/next build`                    | 生产构建                                       | **PASS** | 退出 0，未改动 `public/VERSION.txt` / `public/version.json`                                                                                     |
| `scripts/verify-playback-recovery.cjs`                           | 原生 CMS 本地真实 HLS + Chromium               | **PASS** | **10/10 全部通过**（`next`、`rapid`、`history`、`slow`、`manual`、`auto`、`burst`、`zero`、`failure`、`late`），无回归                          |
| `scripts/verify-tvbox-trial.cjs`                                 | P1A 本地真实 HLS + 隔离 Redis（Bridge 未部署） | **PASS** | 真实解码 `320×180`（`observedMs=5696`，`decodedFrames=112`，`served=20`，`historyWrites=0`），`health 1 1 1`、`health 2 1 1` 与显式晋升全部通过 |

---

## 14. 剩余风险与未验证项

- **未验证项（本轮范围外，未运行）**：
  - 真实 Meow + 授权插件容器复测（`BttwooGuard`、`NmyswvGuard`）。
  - 真实第三方影视源起播。
  - `arm64` / NAS 实机部署验证。
  - 真实弱网环境验证。
- **既有生产 Bridge 阻断项继续保留（生产 Bridge 维持 No-Go）**：
  1. Meow 实际运行时加载 JAR 摘要证明（上游 Meow `20bd82b` 未原生在 `/api/health` 输出运行时 JAR SHA-256）。
  2. 真实插件容器化重新验收。
  3. `arm64` 与 NAS 实机验证。
  4. 真实弱网与多副本共享状态验证。
  5. GPL-3.0 分发合规确认。
  6. 生产环境出网与安全隔离策略落地。

---

## 15. 是否具备重新提交独立复审的条件

**具备重新提交独立复审的条件。**

独立集成验收报告指出的全部 3 项 P1（`P1-B01`、`P1-B02`、`P1-B03`）与 1 项 P2（`P2-B01`）均已完成精准源码修复、单元测试与页面模拟回归补全、生产构建验证，并在隔离 Chromium 真实解码环境中完成核心 3 场景连续 3 轮（9/9）、其余 9 项 Bridge 矩阵、原生 CMS 10/10 与 P1A 试播回归全部通过。已停止进一步改动，等待独立审查者复审。

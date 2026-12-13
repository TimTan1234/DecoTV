# DecoTV TVBox Bridge P1B 第五轮精准修复报告

日期：2026-12-13 UTC  
角色：资深后端工程师  
工作目录：`/workspace/deco-tv`  
当前审查基线：`73f83de`

> 本文档为提交独立审查者复审的第五轮精准修复记录，不代表独立复审已通过。生产 Bridge 维持 **No-Go**，本轮未执行 `git commit`、`git push` 或生产部署。

---

## 1. 修复前基线与 Git 状态

- **HEAD 提交**：`73f83de`（`feat(tvbox): add P1B Bridge integration, media refresh, and bounded cache lifecycle`）。
- **修复前工作区**：除既有本地未跟踪文件（`.agents/`、`docs/frontend-redesign-plan.md`、`skills-lock.json`）外工作区干净；本轮完整保留，未执行 `git reset`/`git clean`/`git stash`。
- **修复前状态**：第四轮已修复 `requestMedia()` 在途期间的撤销写回与 `generation` 无界增长，但独立复审发现 `resolveBridgeEpisode()` 在更早的异步边界（初始 `findApiSite()`、过期引用 `verifyBridgeEpisode()` 与共享 `pending` 等待）仍存在撤销与权限变化竞态。

---

## 2. P1-B03 剩余竞态的真实根因

在 `73f83de` 版本的 [src/lib/tvbox/playback-cache.ts](../src/lib/tvbox/playback-cache.ts) 中：
1. `cache.inFlight.add(record)` 直到调用 `requestMedia()` 前才登记，导致在以下更早的 `await` 边界期间，`forgetBridgeMedia()` 看不到正在执行的解析请求：
   - `await findApiSite(ref.source, username)`：若管理员在查询返回前撤销站点或停用 Bridge，旧查询返回陈旧 `site` 对象后仍继续执行。
   - `await verifyBridgeEpisode(site, ids, signal)`（>12 小时过期引用的详情重查）：若期间站点被撤销、Bridge 被整体停用、撤销后立即同参数重批（ABA）、插件 `identity`/`revision` 变更、用户失去 `enabledApis` 权限或 `autoRecovery` 被关闭，详情返回后旧请求仍继续调用 `requestMedia()` 并写回 `cache.entries`。
2. 共享 `pending` 请求等待（`await withSignal(pending, signal)`）：同一键的手动调用方（`auto=false`）与自动调用方（`auto=true`）共享同一上游 `bridgeApi.play()`；若期间仅关闭 `autoRecovery`，自动调用方在 `pending` 返回后未按自身最新权限复核，仍误拿媒体地址。

---

## 3. 修复前失败测试证据

在修改任何生产源码前，先行在 [__tests__/tvbox-playback-cache-lifecycle.test.js](../__tests__/tvbox-playback-cache-lifecycle.test.js) 新增可控 `deferred()` 确定性回归测试 `R5-01` 至 `R5-12` 并运行：

```text
node_modules/.bin/jest --runInBand --modulePathIgnorePatterns='/.next/' --testPathPatterns=tvbox-playback-cache-lifecycle -t "R5-"
FAIL __tests__/tvbox-playback-cache-lifecycle.test.js
  ✕ R5-01..R5-09, R5-11, R5-12 (11 failed, 1 passed [R5-10], 0.667 s)
```

关键失败断言均为 `expect(res.resolved).toBe(false)` 实际收到 `true`，确定性证实了以下修复前缺陷：
- `R5-01` / `R5-02` / `R5-08`：详情验证期间撤销单站或整体停用后，旧请求仍返回 `resolved: true` 并调用 `bridgeApi.play()`。
- `R5-03` / `R5-12`：详情验证期间撤销并立即以完全相同的 `source key / identity / revision` 重批（ABA），旧请求仍返回 `resolved: true`。
- `R5-04` / `R5-05`：详情验证期间 `identity` 或 `revision` 变更，旧请求仍返回 `resolved: true`。
- `R5-06` / `R5-07`：详情验证期间用户失去站点权限或仅关闭 `autoRecovery`，旧请求/自动请求仍返回 `resolved: true`。
- `R5-09`：初始 `findApiSite()` 期间撤销后，陈旧 `site` 对象仍继续解析返回 `resolved: true`。
- `R5-11`：共享请求期间关闭 `autoRecovery`，`auto=true` 调用方仍返回 `resolved: true`。

---

## 4. 修复后的生命周期设计

在 [src/lib/tvbox/playback-cache.ts](../src/lib/tvbox/playback-cache.ts) 引入有界活跃解析上下文 `ResolveContext` 与全生命周期跨 `await` 校验：

1. **同步登记（先于一切 `await`）**：
   - `parseBridgeEpisodeReference(rawUrl, origin)` 同步解析出 `ref.source`、`ref.revision`、`ref.tag`（即 `identityTag(identity)`）。
   - 在调用 `await findApiSite()` 之前，立即创建 `ctx: ResolveContext` 并加入 `cache.activeResolves`，在 `try ... finally` 中无条件执行 `cache.activeResolves.delete(ctx)`。
2. **统一失效入口 `forgetBridgeMedia(keep, scope)`**：
   - `scope` 扩展为 `{ revision?: number; identity?: string; autoRecovery?: boolean }`，由 [src/app/api/admin/tvbox/bridge/route.ts](../src/app/api/admin/tvbox/bridge/route.ts) 传入当前状态。
   - 遍历 `entries`、`pending`、`refreshPending`、`inFlight`、`activeResolves` 与 `generation`：
     - 站点不在 `keep` 内（单站撤销、清空全部、整体停用）：置 `ctx.revoked = true; ctx.revokedCode = 'not-approved'`。
     - `revision` 或 `identityTag(scope.identity)` 不匹配：置 `ctx.revoked = true; ctx.revokedCode = 'reference-stale'`（若此前已 `'not-approved'` 则维持 `'not-approved'`）。
     - 站点保留且 `scope.autoRecovery === false` 且 `ctx.auto === true`：仅置 `ctx.autoRevoked = true`，不影响手动播放（`ctx.auto === false`）或其他未受影响站点。
3. **关键异步边界复核**：
   - `await findApiSite()` 后：立即通过 `validateSite(site)` 检查 `ctx` 与站点权限/引用匹配。
   - `await verifyBridgeEpisode()` 后（仅过期引用路径）：先检查 `ctx`（零额外 I/O 直接拦截已撤销/ABA），再调用 `findApiSite()` 复核用户权限（`enabledApis`）与最新 `autoRecovery` 状态，然后才判断 `exists` 并决定是否进入 `requestMedia()`。
   - `await withSignal(pending, signal)` 后（仅发生上游 `bridgeApi.play()` 等待的缓存未命中路径）：检查 `ctx` 并按当前调用方 `(username, auto)` 复核 `findApiSite()`，确保共享请求下每个调用方严格遵循自身最新权限。

---

## 5. 撤销、重批、身份变化及权限变化的处理方式

| 变更场景 | 触发路径 | 处理结果与错误码 |
| --- | --- | --- |
| 撤销单个站点 A | `forgetBridgeMedia(keep不含A)` | 仅 A 的 `activeResolves`/`inFlight`/`entries`/`pending`/`refreshPending`/`generation` 失效，返回 `not-approved`，B 完全不受影响。 |
| 清空所有批准 / 停用 Bridge | `forgetBridgeMedia()` / `forgetBridgeMedia(new Set())` | 全部活跃与在途请求失效，返回 `not-approved`，零 `bridgeApi.play()`、零缓存写回。 |
| 插件 `identity` / `revision` 变更 | `forgetBridgeMedia(keep, { revision, identity })` + `referenceMatchesSite()` | 详情验证期旧上下文返回 `reference-stale`；在途 `requestMedia` 拒绝写回返回 `not-approved`；新身份引用正常解析。 |
| 用户失去 `enabledApis` 权限 | `verifyBridgeEpisode` / 上游 `play` 后的 `findApiSite()` 复核 | 失去权限的用户返回 `not-approved`（无媒体地址），其他合法用户正常解析。 |
| 仅关闭 `autoRecovery` | `forgetBridgeMedia(keep, { ..., autoRecovery: false })` + `validateSite()` | `auto=true` 返回 `auto-not-allowed`（无媒体地址）；`auto=false` 手动播放保持正常；其他站点不受影响。 |

---

## 6. ABA 竞态如何避免

- 撤销发生时，`forgetBridgeMedia(new Set())` 在**旧请求持有的 `ctx` 对象实例**上设置不可逆标志 `ctx.revoked = true; ctx.revokedCode = 'not-approved'`。
- 紧接着即使管理员以**完全相同的 `source key`、`identity`、`revision`** 立即重新批准（二次调用 `forgetBridgeMedia(new Set([key]), { revision, identity, autoRecovery })`），该操作**绝不会清除**旧 `ctx.revoked`，且新请求会创建全新的 `ctx2`（`ctx2.revoked = false`）与全局单调递增的 `gen = ++cache.seq`。
- 因此无论旧请求早于还是晚于新请求完成，旧请求在跨过 `await` 后均立即因 `ctx.revoked === true` 退出，绝不会调用 `requestMedia()`、不会写回 `entries`，且对象身份比对保证其 `finally` 不会删除新请求的 `pending`/`refreshPending`/`generation`。

---

## 7. 共享请求隔离机制

- 同用户同键的多个合法并发调用方仍共享同一次 `bridgeApi.play()` 上游调用（`cache.pending` / `cache.refreshPending`）。
- 每个调用方独立持有自己的 `ResolveContext`（携带各自的 `auto` 标志）与独立的 `withSignal(pending, signal)`：
  - 单个调用方 `AbortSignal` 取消仅拒绝该调用方，不中断共享上游请求。
  - 当手动调用方（`auto=false`）与自动调用方（`auto=true`）共享同一在途请求且期间关闭 `autoRecovery` 时，上游返回后手动调用方正常成功，自动调用方因 `ctx.autoRevoked` / `finalSite.bridgeAuto === false` 返回 `auto-not-allowed` 且不包含媒体地址。

---

## 8. 缓存容量及内存释放结果

- `cache.activeResolves` 仅存储当前正在 `resolveBridgeEpisode()` 执行栈内的请求，所有返回、拒绝、异常与取消路径均通过 `finally { cache.activeResolves.delete(ctx); }` 释放，稳态大小为 `0`。
- `entries`（上限 2000）、`generation`（随 `prune` 与 `finally` 释放）、`pending`、`refreshPending`、`inFlight` 均保持严格有界。
- 压测结果（`__tests__/tvbox-playback-cache-lifecycle.test.js` 连续 3 轮 26/26 PASS）：
  - 2150 键与 10000 键后：`entries.size <= 2000`、`generation.size <= 2000`、`pending.size === 0`、`refreshPending.size === 0`、`inFlight.size === 0`、`activeResolves.size === 0`。
  - 100 次详情超时/失败 + 50 次并发 ABA 撤销与取消 + 300 次播放失败后：上述全部辅助结构大小均为 `0`。

---

## 9. 正常缓存命中的性能影响

- **未过期引用的正常缓存命中路径**（`!ref.expired && !refresh && hit && hit.expires > now`）：
  - 仅执行 1 次原有初始 `findApiSite()` + O(1) `Set.add`/`Set.delete` 与内存布尔标志检查。
  - **零**额外 `findApiSite()` 调用、**零**额外详情请求、**零**额外上游 Bridge `play()` 请求、**零**额外远程 `identity` 请求。
- 额外的本地 `findApiSite()` 复核仅在真正跨越网络 I/O（`ref.expired` 触发 `verifyBridgeEpisode()` 或缓存未命中等待 `requestMedia()`）后执行，且读取本地缓存配置，不增加任何上游网络请求，不影响播放器 18 秒恢复预算，不触碰原生 CMS 路径。

---

## 10. R5-01 至 R5-12 逐项验证结果

运行文件：[__tests__/tvbox-playback-cache-lifecycle.test.js](../__tests__/tvbox-playback-cache-lifecycle.test.js)（共 26 例，连续运行 3 轮：5.627s / 8.787s / 9.186s，全部 26/26 PASS）。

| 用例 | 场景 | 修复前 | 修复后 |
| --- | --- | --- | --- |
| **R5-01** | 详情验证期间撤销单站 | FAIL（返回 `resolved: true`） | **PASS**（`not-approved`，零 `play()`，零写入，辅助结构归零） |
| **R5-02** | 详情验证期间整体停用 Bridge | FAIL（返回 `resolved: true`） | **PASS**（`not-approved`，零 `play()`，零写入） |
| **R5-03** | 详情验证期间 ABA 撤销后立即同参数重批（先/后完成） | FAIL（旧请求返回 `resolved: true`） | **PASS**（旧请求拒绝，新请求成功，互不污染） |
| **R5-04** | 详情验证期间插件 `identity` 变化 | FAIL（旧请求返回 `resolved: true`） | **PASS**（旧请求失效，新身份正常解析） |
| **R5-05** | 详情验证期间 `revision` 变化 | FAIL（旧请求返回 `resolved: true`） | **PASS**（旧请求失效，零 `play()`） |
| **R5-06** | 详情验证期间用户失去站点权限 | FAIL（失权用户返回 `resolved: true`） | **PASS**（失权用户 `not-approved`，合法用户正常成功） |
| **R5-07** | 详情验证期间仅关闭 `autoRecovery` | FAIL（`auto=true` 返回 `resolved: true`） | **PASS**（`auto=true` 拒绝 `auto-not-allowed`，`auto=false` 正常成功） |
| **R5-08** | 单站撤销隔离（A/B 并发详情验证） | FAIL（A 返回 `resolved: true`） | **PASS**（A 拒绝，B 正常成功且缓存/代次不受影响） |
| **R5-09** | 初始 `findApiSite()` 期间撤销 | FAIL（陈旧站点对象返回 `resolved: true`） | **PASS**（`not-approved`，零 `play()`，零写入） |
| **R5-10** | 旧请求抛异常/取消不污染新共享请求 | PASS | **PASS**（新共享 `pending` 完好，两调用方均成功） |
| **R5-11** | 共享请求单方取消 + 期间关闭 `autoRecovery` | FAIL（`auto=true` 返回 `resolved: true`） | **PASS**（取消方独立取消，手动方成功，自动方 `auto-not-allowed`） |
| **R5-12** | 批量详情失败/超时/撤销/取消/重复 ABA 内存释放 | FAIL（ABA 返回 `resolved: true`） | **PASS**（所有缓存与辅助结构大小均为 0） |

---

## 11. 基础检查、原生 CMS 与 P1A 回归结果

| 检查项 | 证据类别 | 状态 | 实测结果 |
| --- | --- | --- | --- |
| `tsc --noEmit --incremental false -p .` | 静态检查 | **PASS** | 退出 0，0 错误 |
| `eslint --max-warnings=0 src` | 静态检查 | **PASS** | 退出 0，0 错误、0 警告 |
| `git diff --check` | 静态检查 | **PASS** | 退出 0 |
| `node scripts/verify-tvbox-bridge-meow.mjs` | 适配层黑盒（假 Meow） | **PASS** | 13/13 通过 |
| `jest --runInBand --silent --modulePathIgnorePatterns='/.next/'` | 单元 / 页面模拟 | **PASS** | **65 套、658 例全部通过**（65.736 s） |
| `DOCKER_BUILD=1 node_modules/.bin/next build` | 生产构建 | **PASS** | 退出 0，未污染 `public/VERSION.txt` / `public/version.json` |
| `scripts/verify-playback-recovery.cjs` | 原生 CMS 本地真实 HLS + Chromium | **PASS** | **10/10 全部通过**（`next`、`rapid`、`history`、`slow`、`manual`、`auto`、`burst`、`zero`、`failure`、`late`），无回归 |
| `scripts/verify-tvbox-trial.cjs` | P1A 本地真实 HLS + 隔离 Redis（Bridge 未部署） | **PASS** | 真实解码 `320×180`（`observedMs=5702`，`decodedFrames=117`，`served=20`，`historyWrites=0`），`health 1 1 1`、`health 2 1 1` 与显式晋升通过 |

---

## 12. Bridge 播放回归结果（隔离环境：模拟 Bridge + 本地真实 HLS + Chromium）

全部 10 项必需场景（含 `offline-admin`）**10/10 PASS**，P1-B01 与 P1-B02 无回归：

| 场景 | 状态 | 实测关键指标 |
| --- | --- | --- |
| `start-episode-seek-resume` | **PASS** | 40731 ms，快切 `1->2->1` 保持 Bridge 第 1 集（`frames 87->137`），续播正常 |
| `consecutive-signed-expiry` | **PASS** | 40665 ms，`v1->v2->v3`，2 次独立刷新（12601ms / 33498ms），16 次 403，持续解码无换源无终态 |
| `late-episode-answer` | **PASS** | 10664 ms，迟到第 2 集未覆盖第 1 集，保持 Bridge（`t=5.817, frames=149`） |
| `signed-expiry-refresh` | **PASS** | 22911 ms，8 次 403 → 1 次刷新 → `v2`（`decode: 14.162->17.096s, frames 7->82`） |
| `manual-bridge-cms-bridge` | **PASS** | 12129 ms，手动往返切换位置连续，无 `auto=1` |
| `auto-cms-to-bridge` | **PASS** | 6988 ms，恢复耗时 **`1452 ms < 18000 ms`**（`frames 59->183`） |
| `auto-bridge-to-cms` | **PASS** | 10837 ms，恢复耗时 **`2047 ms < 18000 ms`**（`frames 44->168`） |
| `auto-bridge-to-bridge` | **PASS** | 10863 ms，恢复耗时 **`2315 ms < 18000 ms`**（`frames 36->158`） |
| `auto-off-no-bridge` | **PASS** | 20617 ms，`bridgeTouched: false`，`bridgeAutoProbes: 0`，`terminal: true` |
| `bridge-stopped` + `offline-admin` | **PASS** | 17356 ms，已解析流继续解码 5s（`frames 4->130`），离线 `restrict` 200、`approve` 502 |

---

## 13. 修改文件及关键代码位置

| 文件 | 关键位置 | 说明 |
| --- | --- | --- |
| [src/lib/tvbox/source-adapters.ts](../src/lib/tvbox/source-adapters.ts) | `identityTag`（L78） | 导出既有 `identityTag` 供缓存撤销比对 `ref.tag` |
| [src/lib/tvbox/playback-cache.ts](../src/lib/tvbox/playback-cache.ts) | `ResolveContext`、`cache.activeResolves`、`forgetBridgeMedia(keep, scope)`、`resolveBridgeEpisode()` | 全异步生命周期同步登记与跨 `await` 撤销/权限校验 |
| [src/app/api/admin/tvbox/bridge/route.ts](../src/app/api/admin/tvbox/bridge/route.ts) | `POST` 结尾 `forgetBridgeMedia` 调用（L226） | 传入 `autoRecovery: next.autoRecovery === true` |
| [__tests__/tvbox-playback-cache-lifecycle.test.js](../__tests__/tvbox-playback-cache-lifecycle.test.js) | `R5-01`–`R5-12` | 新增 12 项确定性异步竞态与资源边界回归测试 |
| [docs/tvbox-bridge-round5-fix.md](tvbox-bridge-round5-fix.md) | 全文 | 新增第五轮精准修复报告 |
| [docs/tvbox-bridge-final-review.md](tvbox-bridge-final-review.md) | 第五轮章节 | 追加第五轮复审记录 |
| [docs/tvbox-source-fix-report.md](tvbox-source-fix-report.md) | 第五轮章节 | 追加第五轮修复摘要 |
| [docs/tvbox-source-implementation-status.md](tvbox-source-implementation-status.md) | 第五轮章节 | 更新实现状态与边界说明 |

未触碰 `src/app/play/page.tsx`、`src/hooks/play/useSourceProbing.ts`、播放器 UI、CMS 排序、P1A 管理页、Meow 容器与数据库架构。

---

## 14. 尚未解决的问题（本轮范围外，保留为后续独立工作）

1. Meow 运行时实际加载 JAR 的 SHA-256 证明（上游 Meow `20bd82b` 未原生在 `/api/health` 输出运行时摘要）。
2. 真实授权插件（`BttwooGuard`、`NmyswvGuard` 等）容器化重新验收。
3. 饭太硬更多插件兼容性、鱼影视及其他第三方订阅适配。
4. `arm64` 与 NAS 实机部署与性能验证。
5. 真实弱网环境验证。
6. 生产环境出网隔离策略落地。
7. GPL-3.0 分发合规确认。
8. 多副本跨进程缓存失效机制。

---

## 15. 单实例与多实例部署的适用边界

- **单实例部署（推荐个人隔离实验环境）**：`cache.activeResolves`、`cache.inFlight`、`cache.entries` 与 `forgetBridgeMedia()` 位于同一 Node.js 进程内，撤销、重批、停用与 `autoRecovery` 关闭在全异步生命周期内具备强一致的进程内即时生效保证。
- **多实例 / 多副本部署**：`forgetBridgeMedia()` 仅作用于收到管理请求的当前实例进程；其他副本需依赖各自配置刷新及缓存 TTL 自然过期，跨进程即时撤销广播不在本轮范围内，因此多实例强一致撤销暂不支持。

---

## 16. 是否具备独立静态复审条件

**具备独立静态复审与最终复审条件。**

P1-B03 剩余的全部异步撤销与权限变化竞态已通过确定性测试先复现再修复，所有既有与新增 658 项 Jest 测试、3 轮缓存生命周期测试、静态检查、Meow 黑盒、生产构建及隔离 Chromium 播放回归（P1B + 原生 CMS + P1A）全部通过。已停止修改，未提交、未推送、未部署，等待独立审查者复审。

# DecoTV TVBox Bridge P1B 独立集成测试与最终验收报告

日期：2026-12-13 UTC。  
角色：独立测试及验收工程师（未修改任何生产业务源码）。  
工作目录：`/workspace/deco-tv`。

---

## 1. 验收环境

| 组件              | 实测配置（完全隔离，未连接生产库/生产用户/既有容器）                                                                                                                                                                 |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 运行时            | Node.js `v22.22.1`，Next.js `16.1.0` standalone（`DOCKER_BUILD=1 next build`）                                                                                                                                       |
| 浏览器            | Playwright `chromium-1255`（`/home/tim/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`），`serviceWorkers: 'block'`，无浏览器内 mock                                                                       |
| 独立 Redis        | 临时容器 `decotv-accept-redis`（`redis:7-alpine`，`127.0.0.1:46390`），每轮测试前 `FLUSHALL`，验收结束后已销毁                                                                                                       |
| 本地真实 HLS 媒体 | 临时容器 `decotv-accept-media`（`python:3.14-slim`，`203.0.113.4:8000`，`decotv-review-fixture` 网络），挂载 `/tmp/deco-round3-media`（35s 真实 H.264/TS 流，`320×180`）与 `scripts/fixtures/tvbox-media-fixture.py` |
| P1A 试播媒体      | 临时容器 `decotv-accept-trial-media`（`203.0.113.5:8000`），提供 `/subscription.json`、正常 HLS 与停滞分片 `Stall`                                                                                                   |
| 模拟 Bridge       | `scripts/fixtures/tvbox-bridge-mock.cjs`（本地进程 `127.0.0.1:18090`，不加载真实插件）                                                                                                                               |
| 独立用户与端口    | `accept_owner`（隔离站长账号），DecoTV standalone 分别运行于 `127.0.0.1:43127`（CMS 回归）、`43128`（P1A 回归）、`43140`（P1B 验收）                                                                                 |

---

## 2. Git 基线及工作区范围

- **HEAD 提交**：`3f8f3cd`（`feat(tvbox): add one-click batch CMS verification and sequential candidate trial`）。
- **未提交工作区**：保留全部 P1B 三轮修复生产源码（`src/app/play/page.tsx`、`src/hooks/play/useSourceProbing.ts`、`src/lib/tvbox/*`、`src/app/api/*`、`deploy/tvbox-bridge-meow/*` 等），未执行 `git reset`、`git clean` 或修改任何生产源码。
- **本轮新增/修改的测试与验收资产**：
  - [**tests**/tvbox-bridge-playback.test.js](../__tests__/tvbox-bridge-playback.test.js)（补全 B14/B14b 覆盖范围）
  - [**tests**/tvbox-playback-cache-lifecycle.test.js](../__tests__/tvbox-playback-cache-lifecycle.test.js)（新增缓存生命周期与边界测试）
  - [scripts/fixtures/tvbox-media-fixture.py](../scripts/fixtures/tvbox-media-fixture.py)（支持版本化签名路径 `/signed/vN/`、错年/缺集/假探/强制状态码）
  - [scripts/fixtures/tvbox-bridge-mock.cjs](../scripts/fixtures/tvbox-bridge-mock.cjs)（支持版本化媒体 URL、`MOCK_TTL_SEQUENCE`、自定义 `headers`、`MOCK_EXTRA_SOURCES`）
  - [scripts/verify-tvbox-bridge-playback.cjs](../scripts/verify-tvbox-bridge-playback.cjs)（修复脚本缺陷并扩展真实浏览器场景）
  - [docs/tvbox-bridge-integration-acceptance.md](tvbox-bridge-integration-acceptance.md)（本报告）

---

## 3. 实际执行命令

```bash
# 1. 静态检查与 Meow 黑盒
node_modules/.bin/tsc --noEmit --incremental false
node_modules/.bin/eslint --max-warnings=0 src
git diff --check
node scripts/verify-tvbox-bridge-meow.mjs

# 2. 完整 Jest（串行）与专项缓存测试
node_modules/.bin/jest --runInBand --modulePathIgnorePatterns='/.next/'
node_modules/.bin/jest --runInBand --modulePathIgnorePatterns='/.next/' --testPathPatterns=tvbox-playback-cache-lifecycle

# 3. 生产 standalone 构建
DOCKER_BUILD=1 node_modules/.bin/next build

# 4. CMS 播放回归（localstorage 模式）+ late 3 次复跑
NODE_PATH=/tmp/pw-check/node_modules HLS_DIR=/tmp/deco-round3-media \
  CHROMIUM_PATH=/home/tim/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome \
  node scripts/verify-playback-recovery.cjs
for run in 1 2 3; do node scripts/verify-playback-recovery.cjs late; done

# 5. P1A TVBox 原生试播回归（隔离 Redis，未部署 Bridge）
NODE_PATH=/tmp/pw-check/node_modules TVBOX_TRIAL_ISOLATED=1 \
  TVBOX_TRIAL_ORIGIN=http://127.0.0.1:43128 \
  TVBOX_TRIAL_FIXTURE=http://203.0.113.5:8000/subscription.json \
  node scripts/verify-tvbox-trial.cjs

# 6. P1B 浏览器真实播放验收（模拟 Bridge + 本地真实 HLS）
NODE_PATH=/tmp/pw-check/node_modules BRIDGE_VERIFY_ISOLATED=1 \
  ORIGIN=http://127.0.0.1:43140 MEDIA=http://203.0.113.4:8000 \
  node scripts/verify-tvbox-bridge-playback.cjs [scenario...]
```

---

## 4. 验收脚本修改记录

针对独立审查指出的 `scripts/verify-tvbox-bridge-playback.cjs` 与测试套件问题，执行以下改进（未降低任何验收条件）：

1. **真实播放源与版本识别**：`open()` 新增 `log.segments` 监听 `.ts` / `/api/proxy/m3u8-asset` 真实媒体分片请求，且显式排除 `/api/playback/probe` 后台探测请求；`kind()` 与新增 `currentVersion()` 优先依据实际下载的媒体分片判定当前播放源与版本（`v1` / `v2` / `v3`）。
2. **移除吞掉超时的 `.catch(() => undefined)`**：移除切集 `waitForFunction` 与 `recoverFrom` 的静默异常吞没；修正原脚本误用 `URL ?index=2`（实际 UI 通过正文 `第2集 / 共 2 集` 体现）及 `PageDown` 反向拖动问题，改用实际鼠标拖动进度条 `seekRatio()` 与点击集数按钮。
3. **强化持续解码时长与画面尺寸校验**：`start-episode-seek-resume` 持续解码验证从 `6000ms` 提升至 `10000ms`；`advances()` 强制校验 `videoWidth > 0`、`currentTime` 推进与 `totalVideoFrames - droppedVideoFrames` 增长。
4. **单列 18 秒逻辑预算与浏览器调度误差**：`recovery-deadline` 显式区分 `logicalBudgetMs: 18000` 与 `browserOverheadMs`。
5. **消除场景间启动竞态与历史污染**：`startMock()` 改为轮询 `/v1/health` 确认就绪（取代固定 `wait(400)`）；`late-episode-answer` 前清理播放记录。
6. **补全 B14 覆盖范围**：在 `__tests__/tvbox-bridge-playback.test.js` 中将 B14 补全为真实校验 `upstream-auth-refused` 触发带 `failedVersion` 的刷新、以及 `proxy-invalid-signature` 和 `502 upstream-server-error`（B14b）不触发刷新。
7. **新增场景**：新增 `consecutive-signed-expiry`（连续两次独立签名过期）、`proxy-referer-hls`（带 `Referer` 走签名 HLS 代理）、以及 `tvbox-playback-cache-lifecycle.test.js`（2150 键淘汰与撤销并发写回）。

---

## 5. 基础测试结果

| 检查项                                                               | 证据类别              | 状态     | 实测结果                                                                    |
| -------------------------------------------------------------------- | --------------------- | -------- | --------------------------------------------------------------------------- |
| TypeScript 类型检查（`tsc --noEmit --incremental false`）            | 静态检查              | **PASS** | 退出 0，0 错误                                                              |
| 严格 ESLint（`eslint --max-warnings=0 src`）                         | 静态检查              | **PASS** | 退出 0，0 错误、0 警告                                                      |
| `git diff --check`                                                   | 静态检查              | **PASS** | 退出 0                                                                      |
| 完整 Jest（`jest --runInBand --modulePathIgnorePatterns='/.next/'`） | 单元 / 页面模拟       | **PASS** | 64 套、623 例全部通过（57.362s）；新增 B14b 后 64 套、624 例通过（90.279s） |
| Meow 适配层黑盒（`verify-tvbox-bridge-meow.mjs`）                    | 适配层黑盒（假 Meow） | **PASS** | 13 项检查全部通过                                                           |
| 生产 standalone 构建（`DOCKER_BUILD=1 next build`）                  | 构建验证              | **PASS** | 退出 0，生成 `.next/standalone/server.js`，未污染 `public/version.json`     |

---

## 6. CMS 播放回归

运行 `scripts/verify-playback-recovery.cjs`（默认 `localstorage` 模式 + 35s 本地真实 HLS + Chromium；注：首次误以 `NEXT_PUBLIC_STORAGE_TYPE=redis` 启动时因脚本读取 `localStorage` 而失败，切换回脚本预期的 `localstorage` 模式后全量通过）。

| 场景                                                                                                   | 证据类别                    | 状态     | 关键实测数据                                                                                                                       |
| ------------------------------------------------------------------------------------------------------ | --------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `next`、`rapid`、`history`、`slow`、`manual`、`auto`、`burst`、`zero`、`failure`、`late`（整组 10 例） | 本地真实媒体 + 页面路由控制 | **PASS** | 10/10 全部通过；`history` 恢复耗时 `1621ms`（偏差 `0.97s`）、`slow` 确认耗时 `6275ms`（偏差 `0.93s`）                              |
| `late` 独立复跑（3 次）                                                                                | 本地真实媒体 + 页面路由控制 | **PASS** | 3/3 全部通过（`4695ms`、`4596ms`、`4720ms`，确认位置 `1.21~1.27s -> 1.71~1.77s`，`frames 41~45 -> 54~58`，历史落库 `play_time=1`） |

---

## 7. P1A 回归

在 Bridge **未部署**（未配置 `TVBOX_BRIDGE_URL`）且使用全新清空的隔离 Redis（`127.0.0.1:46390`）环境下运行 `scripts/verify-tvbox-trial.cjs`：

| 验证项                                                                                                                              | 证据类别                  | 状态     | 实测结果                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 订阅预览、批准导入、候选登记、单站试播、无效/停滞拒绝、真实 HLS 持续解码、两轮健康复核与显式晋升、零历史污染、Bridge 未部署正常运行 | 本地真实媒体 + 隔离 Redis | **PASS** | `Stall` 触发 `试播失败` 且未写入证据；`Episode 1` 真实解码 `320×180`（`observedMs=5704`，`decodedFrames=110`，`served=20`，`historyWrites=0`）；`health 1 1 1`、`health 2 1 1` 后晋升成功 |
| 批量 CMS 验证与顺序候选试播                                                                                                         | 单元 / 页面模拟           | **PASS** | 由 Jest 既有回归套件（`tvbox-trial.test.js`、`tvbox-pool.test.js` 等）覆盖通过                                                                                                            |

---

## 8. P1B 浏览器真实解码（模拟 Bridge + 本地真实 HLS）

| 场景                                                                | 证据类别                   | 状态                         | 实测数据与结论                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------- | -------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 正常起播、切集、拖动、归零、历史续播（`start-episode-seek-resume`） | 模拟 Bridge + 本地真实 HLS | **FAIL（发现产品意图缺陷）** | 首播、10s 解码、拖动/归零及单次切第 2 集正常；但在 `autoRecovery=false` 且 `cms-ok` 启用时，快速切集 `1 -> 2 -> 1` 后 **`preferBestSource` 将用户手动选择的 `bridge_demo` 劫持切换为 `cms-ok`**（`actual: 'cms', expected: 'bridge'`）。见问题 **P1-B02**。 |
| 收藏直接打开（`CHECK_FAVORITE`）                                    | 模拟 Bridge + 本地真实 HLS | **PASS**                     | 写入 `favorites` 后直接打开 `/play` 正常起播并持续解码（`t=6s, w=320`）。                                                                                                                                                                                   |
| 带 `Referer` 走签名 HLS 代理（`proxy-referer-hls`）                 | 模拟 Bridge + 本地真实 HLS | **PASS**                     | `proxiedManifests=5`、`proxiedSegments=10` 均经 `/api/proxy/m3u8-filter` 与 `/api/proxy/m3u8-asset` 转发，`decode: 27 -> 31.897s`，`frames: 4 -> 155`，`width: 320`。                                                                                       |
| 迟到分集解析响应（`late-episode-answer`）                           | 模拟 Bridge + 本地真实 HLS | **PASS（伴随 P1-B02 观测）** | `ep-2` 延迟 4000ms 返回未重置或覆盖第 1 集播放（`1.445s -> 5.013s`, `frames: 30 -> 120`, `index='1'`）；但同样因快速点击 `2 -> 1` 触发 `preferBestSource` 切至 `cms-ok`。                                                                                   |

---

## 9. 自动及手动换源矩阵

| 场景                                                                                         | 证据类别                   | 状态                   | 实测结果                                                                                                                                                               |
| -------------------------------------------------------------------------------------------- | -------------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 手动换源 `Bridge <-> CMS`（`manual-bridge-cms-bridge`）                                      | 模拟 Bridge + 本地真实 HLS | **PASS**               | `autoRecovery=false` 下手动切 `CMS 正常`（`8.239->11.159s, frames 4->85`）再切回 `Bridge 演示站`（`13.535->16.548s, frames 58->133`），位置保持连续，未发送 `auto=1`。 |
| `autoRecovery=false` 拒绝自动回退（`auto-off-no-bridge`）                                    | 模拟 Bridge + 本地真实 HLS | **PASS**               | `cms-broken` 失败后 `bridgeTouched=false`、`bridgeAutoProbes=0`，正确进入终态（`terminal=true`）。                                                                     |
| 自动换源授权细节（第 1–10 项，含详情缓存、SSE 失败、旧候选、后台探测、卡顿恢复、播放中关闭） | 页面模拟（Jest B01–B13）   | **PASS**               | Jest 页面模拟 B01–B13 全部通过；浏览器端仅验证 `auto-off-no-bridge` 与手动切源，其余子项未在 Chromium 单独拆测。                                                       |
| 自动换源 `CMS 故障 -> Bridge`（`auto-cms-to-bridge`）                                        | 模拟 Bridge + 本地真实 HLS | **PASS**               | `failedAt=480ms`，`recoveredAt=1987ms`（耗时 `1507ms < 18000ms`），`decode: 1.048->6.053s, frames 30->155, width=320`。                                                |
| 自动换源 `Bridge 故障 -> CMS`（`auto-bridge-to-cms`）                                        | 模拟 Bridge + 本地真实 HLS | **PASS**               | `failedAt=542ms`，`recoveredAt=2639ms`（耗时 `2097ms < 18000ms`），`decode: 7.411->12.417s, frames 63->187, width=320`。                                               |
| 自动换源 `Bridge 故障 -> Bridge`（`auto-bridge-to-bridge`）                                  | 模拟 Bridge + 本地真实 HLS | **PASS**               | `failedAt=528ms`，`recoveredAt=2625ms`（耗时 `2097ms < 18000ms`），`decode: 13.427->18.434s, frames 41->165, width=320`。                                              |
| 候选错年 / 缺集 / 假探拒绝（`CHECK_MISMATCH_RECOVERY`）                                      | 模拟 Bridge + 本地真实 HLS | **PASS（部分未单列）** | `bad-year`（2020 != 2024）被直接拒绝，未进入 `probe` 列表；假探与 `demo2` 参与探测与切换；时长明显不匹配未在浏览器单独运行。                                           |

---

## 10. 签名过期与连续刷新

| 场景                                                                         | 证据类别                                                  | 状态                     | 实测结果                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 首次签名过期单次刷新（`signed-expiry-refresh`）                              | 模拟 Bridge + 本地真实 HLS                                | **PASS**                 | 触发 10 次 403 拒绝后刷新 1 次（`mediaRefresh=1`），实际分片切换至 `v2` 并持续解码（`14.024->17.029s, frames 108->184`）。                                                                                                                                                                                                                                   |
| **同一集连续两次独立签名过期**（`consecutive-signed-expiry`）                | 模拟 Bridge + 本地真实 HLS                                | **FAIL（发现 P1 缺陷）** | 首次过期（`v1`）于 `13661ms` 携带 `failedVersion='v1'` 刷新为 `v2` 并稳定解码超过 10 秒（`5.162->15.103s, frames 10->259`）；但 **`v2` 第二次独立过期后未触发刷新**（`refreshesCount` 仍为 `1`，`v3` 仍为 `v2`）。源码定位：`src/hooks/play/useSourceProbing.ts:2174-2184, 2336` 在确认稳定播放后未从 `bridgeRefreshKeysRef` 移除该 key。见问题 **P1-B01**。 |
| 代理错误分类（`upstream-auth-refused`、`proxy-invalid-signature`、`502` 等） | 单元 / 页面模拟（Jest B14/B14b + `tvbox-bridge.test.js`） | **PASS**                 | Jest 单元与页面模拟全通过；401/404/410/502/直连/子清单/文件类浏览器 HLS.js 逐项矩阵未在 Chromium 逐一拆测（**NOT RUN**）。                                                                                                                                                                                                                                   |
| 刷新与播放意图竞争（切集/换源/拖动/归零/退出）                               | 页面模拟（Jest B06 等）                                   | **PASS**                 | Jest 页面模拟通过；浏览器端仅验证 `late-episode-answer`。                                                                                                                                                                                                                                                                                                    |

---

## 11. 18 秒截止时间线

| 场景                                            | 证据类别                   | 状态                     | 实测时间线                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------- | -------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cms-broken` + `hang`（`CHECK_DEADLINE`）       | 模拟 Bridge + 本地真实 HLS | **PASS（行为符合早退）** | `hang` 在 `/v1/play` 挂起，`probe` 于 **`5006 ms`** 超时返回；因无其他可用候选，页面在 `5006 ms` 提前结束并显示 `无法加载影片...没有可恢复的播放线路（恢复耗时 5006 ms）`，未残留 loading，未触发无限重试。注：原脚本等待 `恢复预算已用尽` 文案因候选早于 18s 耗尽而超时，属脚本断言与早退语义差异。 |
| 5s 刷新超时 + 剩余 13s 恢复严格 18s 终止（B15） | 页面模拟（Jest）           | **PASS**                 | `17.5s` 仍在恢复，`18.2s` 到达 `恢复预算已用尽` 终态，并发 403 被合并为 1 次刷新。                                                                                                                                                                                                                   |
| 刷新获新地址但仅首帧不推进于 18s 终止（B16）    | 页面模拟（Jest）           | **PASS**                 | 于原 18s 硬截止到达 `恢复预算已用尽` 终态。                                                                                                                                                                                                                                                          |

---

## 12. Bridge 故障隔离

| 场景                                                                | 证据类别                           | 状态     | 实测结果                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------- | ---------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. 未部署 Bridge                                                    | 本地真实 HLS + 隔离 Redis          | **PASS** | `verify-tvbox-trial.cjs` 正常执行，零 Bridge 请求。                                                                                                                                                                                      |
| B/C. 已部署 `enabled=false` / `enabled=true`                        | 模拟 Bridge + 本地真实 HLS         | **PASS** | 控制开关生效。                                                                                                                                                                                                                           |
| D. Bridge 慢响应（`search-timeout`）                                | 模拟 Bridge + 隔离 Redis           | **PASS** | `/api/search?q=slow` 耗时 `4785 ms < 6000 ms`，返回 `partialReason: 'bridge-timeout'` 并保留 CMS 结果。                                                                                                                                  |
| E/F. Bridge 停机与离线紧急停用（`bridge-stopped`、`offline-admin`） | 模拟 Bridge + 本地真实 HLS         | **PASS** | 停掉 mock 后已解析的 Bridge 流继续解码 5 秒（`1.053->6.064s, frames 29->154`）；搜索 `2896ms` 返回 2 条 CMS；CMS 正常起播（`5->8.049s, frames 0->73`）；`action: 'restrict'` 返回 `200`（`enabled: false`），离线 `approve` 返回 `502`。 |
| G/H/I. 熔断、恢复与配置版本变化                                     | 单元测试（`tvbox-bridge.test.js`） | **PASS** | 单元测试覆盖通过；浏览器端未单独复测熔断恢复周期。                                                                                                                                                                                       |

---

## 13. 缓存生命周期（`src/lib/tvbox/playback-cache.ts`）

通过新增隔离单元测试 `__tests__/tvbox-playback-cache-lifecycle.test.js` 验证：

| 检查项                           | 状态                         | 实测结果                                                                                                                                                                                                                                              |
| -------------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 创建 2150 个不同键后的容量与映射 | **FAIL（发现 P2 内存泄漏）** | `entries.size <= 2000`、`pending.size === 0`、`refreshPending.size === 0`，但 **`generation.size === 2150`**（`prune()` 仅删除 `entries`，未同步清理 `generation`）。见问题 **P2-B01**。                                                              |
| 刷新失败后清理                   | **PASS**                     | `refreshPending.size === 0`、`pending.size === 0`、`entries.size === 0`，失效缓存未恢复。                                                                                                                                                             |
| **撤销批准时在途请求完成后写回** | **FAIL（发现 P1 缺陷）**     | `forgetBridgeMedia()` 执行时若请求仍在途（仅在 `pending`、尚未进入 `entries`），`forgetBridgeMedia()` 仅遍历 `entries.keys()`，未清理 `generation`；在途请求完成后仍将已撤销站点的媒体地址写回 `entries`（`entries.size === 1`）。见问题 **P1-B03**。 |
| 跨用户与跨插件身份隔离           | **PASS**                     | 不同用户生成独立缓存条目，身份变更后返回 `reference-stale`。                                                                                                                                                                                          |

---

## 14. 真实插件验证情况

- **状态**：**NOT RUN**（本轮未运行 `BttwooGuard`、`NmyswvGuard` 真实 Meow 容器）。
- **说明**：当前环境未启动授权真实 Meow + 插件容器；依据验收规则，未下载或运行未经批准的新插件，亦不将历史 PoC 数据（[tvbox-bridge-poc.md](tvbox-bridge-poc.md)）或只读批准文件校验替代本轮真实插件运行时验证。
- **既有生产阻断项保留**：上游 Meow `20bd82b` 未原生在 `/api/health` 输出运行时实际加载的 JAR 摘要且默认读取 `/data`，`arm64`、NAS 与弱网未验证。

---

## 15. 问题清单及严重程度

| 编号       | 严重程度 | 位置                                                                            | 问题描述                                                                                                                                                                                                                                                      |
| ---------- | -------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P1-B01** | **P1**   | `src/hooks/play/useSourceProbing.ts:2174-2184, 2336`                            | **同一集连续两次独立签名过期无法刷新**：首次刷新后 `bridgeRefreshKeysRef` 永久保留该 key，即使 `confirmTimer` 已确认新地址持续稳定解码，`v2` 再次独立过期时 `alreadyRefreshed` 仍为 `true`，阻断刷新为 `v3`。                                                 |
| **P1-B02** | **P1**   | `src/hooks/play/useSourceProbing.ts:1925-1996`、`src/app/play/page.tsx:573-580` | **手动选定 Bridge 源在切集时被 `preferBestSource` 劫持切换为 CMS**：`handleEpisodeChange` 虽保留 `userSelectedTarget`，但 `shouldPrefer` 在 `episode-change` 时未排除用户显式选定目标，导致快速切集时 `preferBestSource` 将用户手动选择的 Bridge 切换为 CMS。 |
| **P1-B03** | **P1**   | `src/lib/tvbox/playback-cache.ts:79-87, 300, 343`                               | **撤销批准期间的在途解析请求完成后仍写回缓存**：`forgetBridgeMedia()` 仅遍历 `cache.entries.keys()` 删除 `generation`，未覆盖仅在 `cache.pending` / `cache.refreshPending` 中的在途请求，导致撤销后迟到完成仍写入 `cache.entries`。                           |
| **P2-B01** | **P2**   | `src/lib/tvbox/playback-cache.ts:89-97`                                         | **`generation` Map 无界增长**：`prune()` 在达到 `MAX_ENTRIES (2000)` 淘汰旧键时未同步删除 `cache.generation` 中对应键，长期运行 2150 键后 `generation.size` 保持为 2150。                                                                                     |

---

## 16. 失败问题复现步骤

1. **P1-B01（连续两次独立过期无法刷新）**：
   - 使用 `MOCK_TTL_SEQUENCE='3,22,600' MOCK_SEGMENT_DELAY='0.5'` 运行 `node scripts/verify-tvbox-bridge-playback.cjs consecutive-signed-expiry`。
   - 观测结果：`v1` 于 `13661ms` 刷新为 `v2`，`v2` 稳定解码 `5.162s -> 15.103s`（`frames: 10 -> 259`）；随后 `v2` 过期，`refreshesCount` 保持为 `1`，`v3` 仍为 `v2`。
2. **P1-B02（切集时手动 Bridge 被切至 CMS）**：
   - 启用 `cms-ok` 与 `demo`（`autoRecovery=false`），运行 `node scripts/verify-tvbox-bridge-playback.cjs start-episode-seek-resume` 或 `late-episode-answer`。
   - 观测结果：打开 `bridge_c48929063a7d2683` 后快速点击第 `2` 集再点回第 `1` 集，播放器最终播放源变为 `cms-ok`。
3. **P1-B03 & P2-B01（缓存撤销并发写回与 `generation` 泄漏）**：
   - 运行 `node_modules/.bin/jest --runInBand --modulePathIgnorePatterns='/.next/' --testPathPatterns=tvbox-playback-cache-lifecycle`。
   - 观测结果：2150 键后 `entries.size <= 2000` 而 `generation.size === 2150`；`forgetBridgeMedia()` 后释放的在途 `bridgeApi.play()` 仍写入 `entries.size === 1`。

---

## 17. 未验证范围

- 真实 Meow + 授权插件（`BttwooGuard`、`NmyswvGuard`）容器化复测（**NOT RUN**）。
- 第三方真实影视源起播（**NOT RUN**）。
- 浏览器 HLS.js 逐状态码（401/404/410/502/直连/子清单/文件类）拆测矩阵（**NOT RUN**，已有 Jest 单元/页面模拟覆盖）。
- `arm64`、真实 NAS 设备、真实弱网、多副本共享状态、摸鱼儿样本（**NOT RUN**）。

---

## 18. 最终结论与建议

1. **原生 CMS 是否出现回归**：**无回归**（`verify-playback-recovery.cjs` 全量 10 场景及 `late` 3 次独立复跑全部通过）。
2. **P1A 是否保持稳定**：**保持稳定**（`verify-tvbox-trial.cjs` 在 Bridge 未部署与隔离 Redis 下全部通过，且零历史污染）。
3. **P1B 是否具备代码合并条件**：**暂不建议直接合入（存在 3 项新发现的 P1 缺陷）**——需先由生产源码修复者修复 **P1-B01**（连续独立签名过期刷新）、**P1-B02**（切集保留用户手动 Bridge 意图）与 **P1-B03**（撤销批准清理在途代次），并建议顺带修复 **P2-B01**（`prune()` 同步清理 `generation`）。
4. **Bridge 默认关闭时是否具备发布条件**：若仅评估原生 CMS 与 P1A，当前未见回归；但因 P1B 代码与播放器/缓存共享主路径，建议修复上述 3 项 P1 后再合并发布。
5. **Bridge 实验性启用是否具备条件**：修复 **P1-B01 / P1-B02 / P1-B03** 后可恢复隔离实验条件；当前版本受 P1-B01（长播二次过期失效）与 P1-B02（切集被切走）影响，不建议启用。
6. **Bridge 生产启用是否具备条件**：**No-Go**（除本轮 P1 缺陷外，仍保留 Meow 运行时 JAR 摘要证明缺失、`arm64`/NAS/真实插件未复测及 GPL-3.0 合规阻断项）。
7. **是否存在阻塞代码提交的 P0/P1**：**存在 3 项 P1**（P1-B01、P1-B02、P1-B03），无 P0。
8. **是否建议提交和推送**：**不建议立即提交和推送**；请将本报告与复现资产交由修复 Agent 处理 P1-B01/P1-B02/P1-B03 后复验。

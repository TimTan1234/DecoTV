# TVBox Bridge P1B 第二轮集中修复：复审材料

日期：2026-12-13。基于 `3f8f3cd` 之上的未提交工作区。本文是提交给独立复审的材料，**不代表复审已通过**。生产 Bridge 结论维持 **No-Go**。

## 证据类别

本文每条结论都标注证据类别，类别之间不可互相替代：

| 类别                                  | 含义                                                                                        |
| ------------------------------------- | ------------------------------------------------------------------------------------------- |
| A 单元/模拟网络                       | Jest，`fetch` 或 HTTP 由测试控制。                                                          |
| B 页面级模拟                          | Jest 渲染真实 `/play` 页面与 `useSourceProbing`，播放器、搜索、探测与解析由测试驱动。       |
| C 适配层黑盒                          | `scripts/verify-tvbox-bridge-meow.mjs`，真实 `server.mjs` 进程 + 假 Meow。                  |
| D 浏览器 + 模拟 Bridge + 本地真实 HLS | 生产构建 + Chromium。**本轮未执行**（见“未执行项”）。                                       |
| E 真实插件 / 第三方真实源             | 授权 Meow 隔离环境。**本轮未执行**；历史数据见 [tvbox-bridge-poc.md](tvbox-bridge-poc.md)。 |

## 基线

| 项                            | 修复前（`3f8f3cd` 工作区，同一机器）                                                                                                                                                                                    |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tsc --noEmit`                | 0                                                                                                                                                                                                                       |
| `eslint --max-warnings=0 src` | 0                                                                                                                                                                                                                       |
| Jest 默认并行                 | 52 例失败，全部在 `__tests__/playback-page-recovery.test.js`（超时/时序）。在独立 worktree 检出干净 `HEAD` 复现同样 52 例失败、510 例通过；`--runInBand` 562/562 通过。结论：CPU 争用导致的既有不稳定，与本轮改动无关。 |
| Jest `-w 2`                   | 586/586 通过（含上一轮新增用例）                                                                                                                                                                                        |

## P1 修复

### P1-01 自动换源资格统一判断

- 单一判断：`isAutoSelectable`（`src/lib/tvbox/bridge-policy.ts:31`）——非 Bridge 源恒为真，Bridge 源仅当结果带服务端注入的 `bridge_auto === true`。
- 服务端注入：`bridgeApiSites` 只返回身份、修订号、`configId` 与启用状态都匹配的站点（`src/lib/tvbox/source-adapters.ts:238`），并给结果（含缓存命中）写入 `bridge_auto`。
- 客户端入口全部经过同一判断：后台探测列表、预连接、`candidatesForEpisode`、`getBackups`、短卡顿候选、自动换源候选循环（`src/hooks/play/useSourceProbing.ts:1888`、`2527`、`3023` 等）。详情缓存与已收集候选因此也被过滤。
- 服务端二次闸门：自动路径探测带 `auto=1`（`useSourceProbing.ts:1115`、`1607`、`2485`、`2558`、`2989`），`resolveBridgeEpisode` 对未允许站点返回 `auto-not-allowed`（`src/lib/tvbox/playback-cache.ts:247`）。
- 手动播放不受影响：用户选中的目标（`switchTargetRef`）走 `isPreferred` 保留，且探测不带 `auto=1`。
- 首轮名额：普通搜索中 Bridge 结果单独汇总，不占 CMS 质量前 N（`src/app/api/search/route.ts`）。
- 证据：B（`__tests__/tvbox-bridge-playback.test.js` B01 关闭时缓存/搜索中的 Bridge 从不被探测或切换；B02 手动可选；B03 开启后带 `auto=1` 切换且保持位置 70s），A（探测 `auto` 闸门、来源不一致）。变异检查：把 `isAutoSelectable` 改成恒真后 B01/B02 失败。
- 风险：关闭开关时正在手动播放的 Bridge 继续播放，这一点只有 B 类证据。

### P1-02 动态媒体地址生命周期

- 客户端不再缓存 Bridge 媒体地址：Bridge 引用跳过即时缓存且不写入 `playbackUrlCacheRef`；解析失败返回空地址，引用本身从不当作媒体播放（`useSourceProbing.ts:613` 起）。
- 服务端短期缓存按用户、身份、站点、影片、线路、集数隔离；5 秒内的并发刷新合并为一次（`playback-cache.ts:33`）。
- 刷新一次：`shouldRefreshBridgeMedia`（`bridge-policy.ts:46`）对 401/403/404/410 或原生错误码 2/4 触发；`refreshBridgeMedia`（`useSourceProbing.ts:2074`）按代次/源/集数各刷新一次，5 秒超时，迟到结果由代次检查丢弃；失败转入普通恢复，并把刷新耗时计入随后的 18 秒事务（`startedAt = min(recoveryStartRef, now)`）。页面接入点：`src/app/play/page.tsx:1722`、`1780`。
- 播放记录只保存稳定的 `source+id`、集数与时间，不保存媒体地址或签名引用。
- 证据：B（B04 首次 403 后刷新一次并保持位置 20s，第二次拒绝转 CMS；B05 刷新失败进入恢复且不发布原始引用；B06 迟到刷新不覆盖第 2 集；B07 返回时重新解析且历史无签名），A（刷新合并、`mediaRefresh` 与 `refresh` 区分）。变异检查：去掉 `mediaRefresh` 参数后 B04 失败。
- 风险：真实插件仍不返回 `expiresAt`（E 类历史数据），服务端按未知过期 60 秒处理。

### P1-03 批准绑定与并发

- 批准绑定 `configId`、`expectedRevision`、`expectedIdentity`、所选站点与 `adminVersion`（`src/app/api/admin/tvbox/bridge/route.ts:139`、`174`、`189`），任一不匹配返回 409。保存前重新读取注册表，选中站点不合格也返回 409。
- 身份摘要由适配层计算（插件 SHA-256、Meow 版本、站点列表、批准列表、修订号；`deploy/tvbox-bridge-meow/server.mjs:230`），不再只依赖默认为 1 的环境修订号。旧批准无 `identity` 视为 `legacy`，不执行，后台提示重新批准。
- 远端身份检查频率：带外读取 `/v1/sources` 每 60 秒至多一次（`IDENTITY_TTL_MS`，`src/lib/tvbox/bridge-client.ts:34`，后台刷新，不阻塞热路径）；适配层对每次调用带内校验身份（409），DecoTV 收到 409 立即清除缓存身份。
- 后台 UI：显示 `stale`/`legacy`/`unverified` 状态与重新批准入口（`src/components/admin/TvboxBridge.tsx`）。
- 证据：A（批准 409 系列、身份不匹配重置、身份读取限频）。
- 风险：`adminVersion` 取 `updatedAt`，同一毫秒内的两次保存理论上无法区分。

### P1-04 离线收窄

- `action: 'restrict'` 只能收窄（停用、关闭自动换源、撤销、清空），不访问 Bridge，也不需要 `TVBOX_BRIDGE_URL`（`route.ts:145`）。放宽只能走 `approve` 全量校验；`restrict` 请求里的放宽字段被忽略。
- 保存后清除媒体缓存、站点缓存与身份缓存。后台紧急区在未配置 Bridge 时仍可见。
- 证据：A（离线与未部署时 restrict 成功、approve 失败）。

### P1-05 Meow 适配层授权

- 缺少 `BRIDGE_TOKEN`（≥16）、`BRIDGE_CONFIG_ID`、`BRIDGE_PLUGIN_SHA256` 时拒绝启动；批准列表为空时不执行任何站点。
- 列表与执行用同一 `classifySite`（`server.mjs:180`）；每个 POST 检查修订号与身份（409）、批准（403）与 `searchable: 0`（403）。原因码区分 `not-approved`、`missing-js-runtime`、`missing-runtime`、`push`、`netdisk`、`live`、`not-vod`、`unsupported-type`。
- 日志只输出批准站点数量；令牌常数时间比较；非 root 运行。
- 证据：C（`verify-tvbox-bridge-meow.mjs`，13 项检查通过）。

### P1-06 服务端签名集数引用

- `bridgeEpisodeReference`（`source-adapters.ts:118`）签名覆盖站点、影片、线路、集数、修订号、身份标签与过期时间（12 小时，`REFERENCE_TTL_MS`）；密钥由 `getM3U8ProxySecret` 派生并做域分离。
- `parseBridgeEpisodeReference`（`source-adapters.ts:157`）先校验同源与签名，篡改返回 `invalid-reference`（`/api/tvbox/episode` 返回 400）。过期引用通过详情重新验证后续用；版本不一致返回 `reference-stale`；其他用户作用域隔离在缓存键中。
- 长播、切集、刷新、续播、重新登录：页面始终从稳定 `source+id` 重新获取详情与新引用，历史不保存引用。
- 证据：A（签名与篡改、过期重验/旧版本/外源、用户作用域），B（B07）。

## P2 修复

| 编号  | 修复                                                                                                                                                                                                                                                                               | 位置                                                                                             | 证据                                       |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------ |
| P2-01 | 适配层请求体 16 KiB、上游 2 MiB（超出取消读取）、条目/线路/集数/请求头上限、4 活动 + 16 排队、客户端断开传递取消、超时 1–15 s；DecoTV 发送预算减 500 ms。                                                                                                                          | `server.mjs:38`；`bridge-client.ts`                                                              | C；A（请求体 `timeoutMs`）                 |
| P2-02 | 请求头白名单：`Referer` 仅经签名 HLS 代理；`Mozilla/5.0 (` UA 视为浏览器 UA；其他必需头返回结构化 `unsupported-headers`，凭据从不下发。无扩展名 HLS 的相对分片按 RFC 3986 目录解析（`src/lib/m3u8-url.ts:3`，共享工具，`.m3u8` 与 `/` 结尾行为不变）。                             | `playback-cache.ts:108`；`m3u8-url.ts`                                                           | A（请求头 3 例、无扩展名 4 例），C（嗅探） |
| P2-03 | 搜索 3/6 与播放 2/8 独立通道；Bridge 搜索总预算 6000 ms（含详情扇出与排队）；普通搜索在 CMS 完成后最多再等 2500 ms，超时返回部分结果与 `partialReason: 'bridge-timeout'`；计数区分 overload/cancelled/upstream/transport；全局熔断只计传输故障，单站 3 次上游失败只跳过该站 60 s。 | `bridge-client.ts:93`；`source-adapters.ts:38`、`298`；`search/route.ts:25`                      | A（通道、计数、单站熔断、宽限期）          |
| P2-04 | 通用与 Meow 两份模板，身份/摘要、Guard 裁剪、HOME/Java/tmp、只读、非 root、限额、出网、启停/升级/重新批准/回滚说明，明确实验性质。                                                                                                                                                 | `deploy/tvbox-bridge.compose.yml`、`deploy/tvbox-bridge-meow/{compose.yml,Dockerfile,README.md}` | 文档审阅；**未实际部署**                   |

## 文档更正

1. 饭太硬 50 条授权样本：50 = 18 禁搜 + 2 JS 直播 + 10 网盘/磁力 + **20** 可搜非网盘点播 CSP。原文“余下 22 条”错误，已在 [tvbox-bridge-poc.md](tvbox-bridge-poc.md) 更正。
2. 55 条为早期公开样本（49 `csp_*` + 6 JS），50 条为后来的授权样本，不可混用。
3. 724 ms 是**失败终态**，不是自动换源成功。
4. 各阶段 p50 相加不能证明端到端预算，相关结论已撤回。
5. 历史记录保留，更正以追加方式写入。

## 回归结果（本轮）

| 命令                                                                | 结果                                                                  |
| ------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `node_modules/.bin/tsc --noEmit -p .`                               | 退出 0                                                                |
| `node_modules/.bin/eslint --max-warnings=0 src`（即 `lint:strict`） | 退出 0                                                                |
| `git diff --check`                                                  | 退出 0                                                                |
| `node_modules/.bin/jest --runInBand`                                | 64 套、606 例全部通过，54.4 s                                         |
| `node scripts/verify-tvbox-bridge-meow.mjs`                         | 13 项检查通过                                                         |
| `next build`（生产构建，前一轮执行）                                | 退出 0；构建生成的 `public/version.json`、`public/VERSION.txt` 已还原 |

新增 Bridge 用例：`__tests__/tvbox-bridge.test.js` 37 例（A），`__tests__/tvbox-bridge-playback.test.js` B01–B07（B）。并行 Jest 的既有不稳定见“基线”，本轮未修复（与改动无关），仓库约定使用 `--runInBand`。

浏览器（D）与真实插件（E）按用户指示未执行，交由其他人测试。

## 未执行项

- D 类浏览器验收：脚本 `scripts/verify-tvbox-bridge-playback.cjs` 已编写（正常起播、5–10 秒连续解码、切集、快速切集、续播、拖动中段与归零、手动 CMS↔Bridge、自动 CMS→Bridge、Bridge→CMS、Bridge→Bridge、自动换源关闭、Bridge 停服、签名过期刷新、迟到请求、搜索超时、18 秒截止），**尚未运行，可能需要按实际页面调整选择器**。环境：生产构建 + 隔离 Redis + `scripts/fixtures/tvbox-bridge-mock.cjs` + `scripts/fixtures/tvbox-media-fixture.py`。
- `scripts/verify-playback-recovery.cjs`、`scripts/verify-tvbox-trial.cjs`：需要隔离浏览器环境，本轮未运行。
- 真实 Bridge（`BttwooGuard`/`NmyswvGuard`）：本轮未运行，结论沿用历史 PoC 并标注为未复测。
- `arm64`、NAS、弱网、摸鱼儿：未验证。

## 剩余风险

- 站点健康、熔断与身份缓存仅在单进程内存，多副本不共享。
- 无真实插件下的签名过期刷新证据。
- 部署模板未实际启动验证；Guard 库挂载路径依赖 Meow 构建。
- Meow GPL-3.0 分发义务与出网策略未落地。

---

## 第三轮针对性修复（2026-12-13）

本节追加记录第二轮独立复审指出的 6 项 P1 与 5 项 P2 的针对性修复，保留上文历史记录。本节为提交给独立复审的材料，**不代表独立复审已通过**；生产 Bridge 结论维持 **No-Go**。

### 6 项 P1 修复明细

#### P1-01：首次自动选源仍可能绕过 Bridge 自动授权

1. **根本原因**：`src/app/play/page.tsx` 的 `consider()`、`hasEpisode()`、指定源缺集回退和首次候选过滤未统一接入 `isAutoSelectable` 与用户授权判定；`src/hooks/play/useSourceProbing.ts` 的 `candidatesForEpisode()` 无条件包含 `detail`，且 `preferBestSource()` 以 `source !== history` 跳过 `auto=1`，最终 `/api/playback/resolve` 发布也未传 `auto=1`。
2. **修改文件及关键位置**：`src/lib/tvbox/bridge-policy.ts`（`isUserSelectedSource`）、`src/app/play/page.tsx`（`playbackIntent.userSelectedTarget`、`fetchSourcesData.consider`、`hasEpisode`、扩搜过滤、缺集回退、首次候选过滤、`handleEpisodeChange`、`handleSourceChange`）、`src/hooks/play/useSourceProbing.ts`（`resolvePlaybackSource` 透传 `auto=1`、`preferBestSource`、`candidatesForEpisode`、`commit` 最终发布）。
3. **修复方案**：区分显式指定源、手动换源、历史续播三类用户授权目标（`userSelectedTarget`）与自动选源/缺集回退/故障恢复；仅用户授权目标可绕过 `isAutoSelectable` 且不传 `auto=1`；非用户授权的自动候选在首次选源、搜索完成条件、缺集回退、优选探测和最终 `/api/playback/resolve` 发布均受 `isAutoSelectable` 与服务端 `auto=1` 双重约束。
4. **新增回归测试**：`__tests__/tvbox-bridge-playback.test.js` B08–B13（详情缓存仅含 `bridge_auto=false`、指定 CMS 缺集等待后续 CMS、SSE 失败回退拒绝自动选中、手动 URL 指定播放、关闭自动恢复后旧候选在 `resolve?auto=1` 被拒、历史续播与自动回退区分）。
5. **实际验证结果**：已完成源码修复；已通过页面级模拟（B01–B13 全通过）；浏览器真实解码与第三方真实源未验证。
6. **未覆盖的场景**：真实 Chromium 浏览器下的完整详情缓存跳转与后台实时切换 `autoRecovery`。
7. **剩余风险**：客户端内存中的 `availableSources` 在配置关闭后仍可见于手动换源列表，由服务端按最新配置校验授权。

#### P1-02：强制刷新错误复用刚刚失效的媒体地址

1. **根本原因**：`src/lib/tvbox/playback-cache.ts` 使用 `now - hit.minted < REFRESH_MERGE_MS`（5000ms）合并刷新，导致刚解析 100ms 即返回 403 的地址被强制刷新重复返回。
2. **修改文件及关键位置**：`src/lib/tvbox/playback-cache.ts`（移除 `REFRESH_MERGE_MS`，引入单调不透明 `mediaVersion`、`failedVersion` 关联去重、`refreshPending` 与 `generation` 写回保护）、`src/app/api/playback/resolve/route.ts`（透传 `failedVersion`）、`src/hooks/play/useSourceProbing.ts`（`publishedMedia` 记录 `mediaVersion`，刷新时携带 `failedVersion`）。
3. **修复方案**：为每次解析结果签发不透明 `mediaVersion`；普通请求走常规缓存与并发合并；`refresh=true` 时，若缓存已被他人刷新为不同于 `failedVersion` 的新版则直接复用新版，否则立即驱逐失效旧缓存并按 `(key, failedVersion)` 合并并发刷新；通过 `generation` 阻止迟到旧解析覆盖新版；刷新失败不恢复已知失效旧缓存。
4. **新增回归测试**：`__tests__/tvbox-bridge.test.js`（正常时间推进 100ms 后 403 强制刷新获新地址 B、并发刷新合并为 1 次、针对 A 的迟到刷新复用 B、刷新失败不恢复旧缓存、迟到旧解析不覆盖新版，移除直接修改 `minted` 的旧做法）；`__tests__/tvbox-bridge-playback.test.js` B15（校验请求携带 `failedVersion`）。
5. **实际验证结果**：已完成源码修复；已通过单元测试与模拟网络；已通过页面级模拟；浏览器真实解码与真实插件未验证。
6. **未覆盖的场景**：真实插件短时签名过期后的多标签页并发刷新。
7. **剩余风险**：缓存与代次仍在单进程内存中，多副本不共享。

#### P1-03：HLS 代理隐藏上游签名拒绝状态

1. **根本原因**：`src/app/api/proxy/m3u8-filter/route.ts` 将所有上游非 2xx 响应统一返回 502，且 `m3u8-filter`/`m3u8-asset` 未区分代理自身签名校验失败（403）与上游授权拒绝（401/403）或过期（404/410）；探测阶段遇到失效地址也未尝试单次刷新。
2. **修改文件及关键位置**：`src/lib/tvbox/bridge-policy.ts`（`MediaErrorKind`、`classifyUpstreamHttpStatus`、`extractHlsMediaFailure`、`shouldRefreshBridgeMedia`）、`src/app/api/proxy/m3u8-filter/route.ts`、`src/app/api/proxy/m3u8-asset/route.ts`、`src/lib/playback-probe.ts`、`src/app/api/playback/probe/route.ts`、`src/app/play/page.tsx`。
3. **修复方案**：代理统一输出 `X-DecoTV-Media-Error`（`upstream-auth-refused`、`upstream-media-expired`、`proxy-invalid-signature`、`upstream-timeout`、`upstream-network`、`upstream-server-error`、`proxy-internal-error`、`proxy-local-overload`）与 `X-DecoTV-Upstream-Status` 并暴露 CORS 头；保留上游 401/403/404/410 状态码；客户端 `extractHlsMediaFailure` 兼容 HLS.js XHR/Fetch 错误结构，仅对上游授权拒绝/过期触发单次刷新，对 `proxy-invalid-signature` 和 502 不刷新；`/api/playback/probe` 在探测 Bridge 缓存地址遇上游拒绝/过期时在原截止内执行一次刷新重测。
4. **新增回归测试**：`__tests__/tvbox-bridge.test.js`（`m3u8-filter`/`m3u8-asset` 上游 403/410/502 与代理签名错误分类、`/api/playback/probe` 遇 403 自动刷新重测而遇 502/`proxy-invalid-signature` 不刷新）；`__tests__/tvbox-bridge-playback.test.js` B14。
5. **实际验证结果**：已完成源码修复；已通过单元测试与模拟网络；已通过页面级模拟；浏览器真实解码与第三方真实源未验证。
6. **未覆盖的场景**：真实浏览器 HLS.js 跨域代理场景下的 `networkDetails` 响应头读取（待独立浏览器验收覆盖）。
7. **剩余风险**：若部分旧版代理或中间网关剥离自定义响应头，将回退到 HTTP 状态码判断。

#### P1-04：严格落实 18 秒恢复硬截止

1. **根本原因**：`useSourceProbing.ts:2818` 的 `deadlineTimer` 仍使用完整 18000ms 而非 `remaining()`；刷新成功发布新 URL 后未在统一 18 秒预算内跟踪首帧与持续推进确认；刷新期间并发 HLS 错误可能绕过并触发重复恢复事务；`remaining() <= 0` 时若 `valid()` 为假可能遗留 loading。
2. **修改文件及关键位置**：`src/hooks/play/useSourceProbing.ts`（`activeBridgeRefreshRef`、`clearActiveBridgeRefresh`、`notifyBridgeRefreshUserSeek`、`refreshBridgeMedia`、`markPlaybackVisible`、`autoSwitchToNextVerifiedSourceRef` 截止与循环收尾）、`src/app/play/page.tsx`（`handleUserSeek` 通知刷新确认期重设锚点）。
3. **修复方案**：首次故障建立唯一 `deadline = firstFailureAt + 18000`，贯穿 Bridge 刷新、发布、首帧、持续解码确认及后续回退恢复；所有定时器按 `remaining = max(0, deadline - performance.now())` 创建；刷新请求期间吸收并发错误，新地址再次失败或无持续推进沿用原截止；新意图/切集清理活动刷新与定时器；截止耗尽强制 `finish()` 清除 loading 并进入终态。
4. **新增回归测试**：`__tests__/tvbox-bridge-playback.test.js` B15（5s 刷新超时后剩余 13s 严格于 18s 终止，且吸收并发 HLS 错误）、B16（刷新获新地址但仅有首帧不推进于原 18s 硬截止终止）。
5. **实际验证结果**：已完成源码修复；已通过页面级模拟（含既有 `playback-page-recovery.test.js` T01–T42 全部通过）；浏览器真实解码未验证。
6. **未覆盖的场景**：真实 Chromium 弱网下刷新与回退的端到端墙钟时间分布。
7. **剩余风险**：浏览器后台标签页定时器节流可能使实际回调略晚于 18000ms。

#### P1-05：插件审批身份必须绑定实际运行材料

1. **根本原因**：`deploy/tvbox-bridge-meow/server.mjs` 仅校验 `BRIDGE_PLUGIN_SHA256` 字符格式，未哈希实际插件文件；`compose.yml` 注释将 `/data` 描述为只读但实际挂载为可写。
2. **修改文件及关键位置**：`deploy/tvbox-bridge-meow/server.mjs`（强制 `BRIDGE_PLUGIN_PATH`、启动与注册表重载实际计算 SHA-256 常数时间比对、可选 `BRIDGE_CONFIG_PATH` 纳入身份、核对 Meow `spiderJarSha256`、不一致拒绝启动或 409 阻断执行）、`src/lib/tvbox/bridge-client.ts`（拒绝 `pluginVerified: false`）、`deploy/tvbox-bridge-meow/{compose.yml,Dockerfile,README.md}`（分离只读 `/approved:ro` 与可写运行时缓存 `/data`、明确剩余 Meow 上游阻断项）。
3. **修复方案**：适配层启动及重载均对只读挂载的 `BRIDGE_PLUGIN_PATH` 实际计算 SHA-256 并与 `BRIDGE_PLUGIN_SHA256` 比对，不匹配即拒绝启动或阻断全部站点执行；模板明确分离 `/approved:ro`、`/data` 运行时缓存、`/work/tmp` 与 `/tmp`；诚实保留生产阻断项：上游 Meow `20bd82b` 未原生在 `/api/health` 输出已加载 JAR 摘要且默认读取 `/data`，在 Meow 完成改造或封装前不得宣称运行时加载已完全证明。
4. **新增回归测试**：`scripts/verify-tvbox-bridge-meow.mjs`（缺少 `BRIDGE_PLUGIN_PATH` 及摘要不匹配拒绝启动）；`__tests__/tvbox-bridge.test.js`（`pluginVerified: false` 被 DecoTV 拒绝）。
5. **实际验证结果**：已完成源码修复；已通过适配层黑盒与单元测试；真实 Meow 容器部署未验证。
6. **未覆盖的场景**：真实 Meow 容器启动与只读 `/approved` 加载核验。
7. **剩余风险**：**生产阻断项保留**（上游 Meow 运行时加载摘要证明未落地）。

#### P1-06：比特站容器重启后历史续播可能失败

1. **根本原因**：`BttwooGuard` 的 `detailContent` 省略 `vod_name`，适配层仅靠进程内 `recentMeta` 回填，重启或缓存淘汰后返回空标题，被 `getBridgeDetail` 拒绝。
2. **修改文件及关键位置**：`deploy/tvbox-bridge-meow/server.mjs`（`recentMeta` 改为绑定 `(identity, sourceId, videoId)`）、`src/lib/tvbox/source-adapters.ts`（身份绑定的 `videoMetaCache` + `recoverMissingDetailMeta` 服务端历史/收藏受控恢复与单页精确 `videoId` 核验）、`src/lib/downstream.ts`、`src/app/api/detail/route.ts`（传递 `username`，无法恢复返回 422 结构化错误）。
3. **修复方案**：优先使用插件返回的 `vod_name`；缺失时先查 `(siteKey, revision, identity, videoId)` 绑定的服务端元数据缓存；冷启动/重启未命中时，读取服务端已验证的该用户精确 `source+id` 播放记录或收藏标题，执行一次有界（≤3s、单页）重查并严格校验返回列表存在完全一致的 `videoId` 与年份无冲突，绝不信任客户端参数、绝不模糊匹配其他影片、绝不以 `videoId` 充当标题；无法确认身份返回 422 `metadata-unavailable`/`metadata-mismatch`。
4. **新增回归测试**：`__tests__/tvbox-bridge.test.js`（搜索后缓存恢复、跨站同 `videoId` 隔离、插件身份升级后旧元数据失效、重启后历史续播与收藏直开受控恢复、错误 `videoId` 返回 422 拒绝）。
5. **实际验证结果**：已完成源码修复；已通过单元测试与模拟网络；真实 `BttwooGuard` 重启复测未验证。
6. **未覆盖的场景**：真实 `BttwooGuard` 容器重启后的真实 Chromium 历史续播。
7. **剩余风险**：若插件搜索接口临时不可用且本地缓存为空，冷启动续播将保守返回 422 而非猜测标题。

### 5 项 P2 修复明细

| 编号  | 根因                                                                                                    | 修改文件                                                                                         | 修复方案与验证                                                                                                                                            |
| ----- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P2-01 | 普通搜索与交互 SSE 先 `await getBridgeSites()` 再启动 CMS 搜索，冷启动会串行阻塞 CMS。                  | `src/app/api/search/route.ts`、`src/app/api/search/ws/route.ts`                                  | CMS 搜索立即启动，Bridge 身份读取与搜索在其自有 6000ms 预算内并行；普通搜索保留 2500ms 宽限；未启用/未部署零额外请求。证据：单元测试/模拟网络通过。       |
| P2-02 | `currentBridgeIdentity()` 失败无退避、陈旧缓存无上限。                                                  | `src/lib/tvbox/bridge-client.ts`                                                                 | 新增指数退避（5s→60s）、`IDENTITY_MAX_STALE_MS`（5 分钟超期保守失效关闭）、并发刷新合并、409 不匹配立即清缓存与退避。证据：单元测试/模拟网络通过。        |
| P2-03 | `server.mjs` 无扩展名媒体嗅探使用正则黑名单和 `redirect: 'follow'`，可被重定向至内网或跨域透传头。      | `deploy/tvbox-bridge-meow/server.mjs`                                                            | 统一公网地址与 DNS 校验（含每跳重定向前复查）、手动重定向最多 3 跳、最多读取 2 KiB、3s 总超时、仅白名单嗅探头且跨域剥离 `Referer`。证据：适配层黑盒通过。 |
| P2-04 | Compose/README 引用不存在的根 `docker-compose.yml`、`/data` 读写描述矛盾、通用模板 `/tmp` 缺 `noexec`。 | `deploy/tvbox-bridge.compose.yml`、`deploy/tvbox-bridge-meow/{compose.yml,Dockerfile,README.md}` | 统一改为 `<your-decotv-compose.yml>`、分离 `/approved:ro` 与 `/data`、补全 `noexec`、保持实验未验证标记。证据：静态核对（未实际部署）。                   |
| P2-05 | 上轮构建生成的 `public/VERSION.txt`、`public/version.json` 未还原。                                     | `public/VERSION.txt`、`public/version.json`                                                      | 已确认为 `3f8f3cd` 构建产物并还原；本轮生产构建直接执行 `DOCKER_BUILD=1 next build`，未污染版本文件。                                                     |

### 第三轮回归结果

| 命令                                                                               | 结果                                                                                   |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `node_modules/.bin/tsc --noEmit -p .`                                              | 退出 0                                                                                 |
| `node_modules/.bin/eslint --max-warnings=0 src`                                    | 退出 0（0 错误、0 警告）                                                               |
| `node scripts/verify-tvbox-bridge-meow.mjs`                                        | 13 项检查通过                                                                          |
| `node_modules/.bin/jest --runInBand --silent --modulePathIgnorePatterns='/.next/'` | 64 套、623 例全部通过（56.117 s；较第二轮 606 例净增 17 例）                           |
| `DOCKER_BUILD=1 node_modules/.bin/next build`                                      | 退出 0（standalone 生产构建通过，未改动 `public/VERSION.txt` / `public/version.json`） |
| `git diff --check`                                                                 | 退出 0                                                                                 |

浏览器真实解码（D 类：`verify-tvbox-bridge-playback.cjs`、`verify-playback-recovery.cjs`、`verify-tvbox-trial.cjs`）与真实插件/第三方真实源（E 类）按指示留待后续独立验收执行，本轮**未验证**。

---

## 第四轮精准修复记录（提交复审材料，2026-12-13）

针对独立集成验收报告 [tvbox-bridge-integration-acceptance.md](tvbox-bridge-integration-acceptance.md) 发现的 3 项 P1（`P1-B01`、`P1-B02`、`P1-B03`）与 1 项 P2（`P2-B01`），已完成精准源码修复、测试补全与隔离 Chromium 真实解码复验。完整时间线、修复前后对比与 15 项交付明细见 [tvbox-bridge-round4-fix.md](tvbox-bridge-round4-fix.md)（提交复审材料，不代表独立复审已通过）。

| 编号       | 根因                                                                                                                                   | 修改文件                                                                     | 修复与验证状态                                                                                                                                                                                                                                                             |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P1-B01** | `bridgeRefreshKeysRef` 在 `confirmTimer` 确认稳定解码后未释放，导致同一集第二次独立签名过期被误判为重复刷新。                          | `src/hooks/play/useSourceProbing.ts`、`src/lib/tvbox/bridge-policy.ts`       | 刷新标记绑定至单次故障恢复周期，确认持续解码后释放；补充旧版本迟到错误隔离、滑动窗口防风暴与切集/卸载清理。证据：Jest `B17`–`B21` 通过；隔离 Chromium `consecutive-signed-expiry` 连续 3/3 轮 PASS（`v1->v2->v3`，每次独立故障 1 次刷新）。                                |
| **P1-B02** | `commit()` 中 `shouldPrefer` 在 `episode-change`/`auto-next` 时未排除用户手动选定 Bridge，导致快速切集被 `preferBestSource` 切至 CMS。 | `src/lib/tvbox/bridge-policy.ts`、`src/hooks/play/useSourceProbing.ts`       | 新增 `shouldKeepUserSelectedBridge`，手动 Bridge 拥有目标集时跳过自动优选，缺集/撤销/解析或播放失败时合法回退 CMS，保留原生 CMS 与系统自动优选行为。证据：Jest `B22`–`B24` 通过；隔离 Chromium `start-episode-seek-resume` 与 `late-episode-answer` 连续 3/3 轮 PASS。     |
| **P1-B03** | `forgetBridgeMedia()` 仅遍历 `entries.keys()`，未失效仅在 `pending`/`refreshPending` 中的在途请求，导致撤销后迟到完成写回缓存。        | `src/lib/tvbox/playback-cache.ts`、`src/app/api/admin/tvbox/bridge/route.ts` | 引入全局单调 `++cache.seq` 代次与 `InFlightRecord.revoked`，`forgetBridgeMedia(keep, scope)` 覆盖全部映射与 `(revision, identity)` 作用域，在途撤销返回 `not-approved` 且零写回、不误删重批新请求。证据：`tvbox-playback-cache-lifecycle.test.js` 14/14 连续 3/3 轮 PASS。 |
| **P2-B01** | `prune()` 淘汰旧键及失败请求结束时未清理 `generation` Map，导致无界增长。                                                              | `src/lib/tvbox/playback-cache.ts`                                            | 新增 `releaseGenerationIfUnused`，在 `prune()`、过期清理与请求 `finally` 同步释放无主键。证据：2150 与 10000 键后 `generation.size <= entries.size <= 2000`，全失败请求后 `generation.size === 0`。                                                                        |

- **全量回归**：`tsc --noEmit --incremental false`、`eslint --max-warnings=0 src`、`git diff --check`、`DOCKER_BUILD=1 next build` 均退出 0；`verify-tvbox-bridge-meow.mjs` 13/13 通过；`jest --runInBand` **65 套、646 例**全部通过；隔离 Chromium P1B 核心 3 场景 3/3 轮 + 其余 9 项矩阵 + 原生 CMS 10/10 + P1A 试播回归全部通过。
- **生产结论**：**维持 No-Go**（保留 Meow 运行时 JAR 摘要证明、真实插件复测、`arm64`/NAS、真实弱网、GPL-3.0 合规与生产出网策略阻断项）。

---

## 第五轮精准修复记录（提交复审材料，2026-12-13）

针对 `73f83de` 上独立审查指出的 **P1-B03 剩余异步撤销竞态**（初始 `findApiSite()`、过期引用 `verifyBridgeEpisode()` 详情验证期以及共享 `pending` 等待期间的撤销、ABA 重批、身份/修订变更与权限变化），已完成全异步生命周期 `ResolveContext` 保护与确定性回归验证。完整 16 节报告见 [tvbox-bridge-round5-fix.md](tvbox-bridge-round5-fix.md)（提交复审材料，不代表独立复审通过）。

- **修改范围**：仅涉及 [src/lib/tvbox/playback-cache.ts](../src/lib/tvbox/playback-cache.ts)、[src/lib/tvbox/source-adapters.ts](../src/lib/tvbox/source-adapters.ts)（导出 `identityTag`）、[src/app/api/admin/tvbox/bridge/route.ts](../src/app/api/admin/tvbox/bridge/route.ts) 与 [__tests__/tvbox-playback-cache-lifecycle.test.js](../__tests__/tvbox-playback-cache-lifecycle.test.js)（新增 `R5-01`–`R5-12`），未改动播放器与 UI。
- **修复前后证据**：修复前 `R5-01`–`R5-12` 中 11/12 确定性失败（旧请求仍返回 `resolved: true`）；修复后 `tvbox-playback-cache-lifecycle.test.js` 连续 3 轮 **26/26 × 3 PASS**，正常缓存命中零额外上游/配置请求，稳态 `activeResolves.size === 0`。
- **全量回归**：`tsc`、`eslint --max-warnings=0 src`、`git diff --check`、`DOCKER_BUILD=1 next build` 均退出 0；Meow 黑盒 13/13 通过；全量 Jest **65 套、658 例**通过；隔离 Chromium P1B 10 场景 + 原生 CMS 10/10 + P1A 试播回归全部通过。
- **结论**：具备个人隔离实验性启用的代码条件与独立复审条件；**生产 Bridge 维持 No-Go**（既有 8 项生产/多副本阻断项继续保留）。

---

## 第六轮精准修复记录（提交复审材料，2026-12-13）

针对第五轮独立复审指出的 **P1-B04**（HTTP 响应期撤销竞态，覆盖 `/api/playback/probe`、`/api/playback/resolve`、`/api/tvbox/episode` 与 `getBridgeSites()`）和 **P2-B02**（撤销错误码分类失效），已完成请求级 `BridgeResolveGuard` 全链路保护与严格错误码分类修复。完整 17 节报告见 [tvbox-bridge-round6-fix.md](tvbox-bridge-round6-fix.md)（提交复审材料，不代表独立复审通过）。

- **修复前后证据**：修复前新增 `R6-01`–`R6-15` 共 15 项缺陷测试确定性失败；修复后 `tvbox-bridge-http-lifecycle.test.js` + `tvbox-playback-cache-lifecycle.test.js` 连续 3 轮 **43/43 × 3 PASS**（9.0s / 9.5s / 9.2s），`R5-04`/`R5-05` 及第四轮 `identity` 变更断言收紧为严格 `'reference-stale'`。
- **全量回归**：`tsc`、`eslint --max-warnings=0 src`、`git diff --check`、`DOCKER_BUILD=1 next build` 退出 0；Meow 黑盒 13/13 通过；全量 Jest **66 套、675 例**通过；隔离 Chromium 原生 CMS 10/10、P1A 试播与 Bridge 核心播放/刷新/自动恢复/停机场景均通过（注：独立冷库运行 `search-timeout` 时因未冷却 `cms-broken` 耗时 6014–6027ms，与本轮变更无关）。
- **结论**：具备独立最终复审与单实例个人隔离实验环境代码收尾条件；**生产 Bridge 维持 No-Go**。

---

## 第七轮（最终收尾）精准修复记录（提交复审材料，2026-12-13）

针对第六轮独立复审指出的 **P1-B04 强制刷新失败分支** 与 **P2 冷启动 `search-timeout` 性能边界** 完成收尾修复。完整 14 节报告见 [tvbox-bridge-round7-fix.md](tvbox-bridge-round7-fix.md)（提交复审材料，不代表独立复审通过）。

- **P1-B04 强制刷新收口**：在 [src/app/api/playback/probe/route.ts](../src/app/api/playback/probe/route.ts) 统一 `probeBridgeFailure()`，将 `timeout`/`unavailable`/`expired`/`identity-mismatch`/`revision-mismatch`/`null`/无效 URL/异常/预算耗尽全部直接安全失败（`resolved: false`、空地址、无 `Referer`、无 `mediaVersion`、不执行二次测速）并保留准确 `bridgeCode` 与刷新后 `bridgeGuard.verify()`。修复前 `R7-01`–`R7-08` 与 `R7-10`（9/9）确定性失败；修复后 `R5+R6+R7` 生命周期套件连续 3 轮 **53/53 × 3 PASS**。
- **P2 冷启动搜索预算边界**：通过六组 × 5 次对照实验定位到 [src/app/api/search/route.ts](../src/app/api/search/route.ts) 未将 Bridge 宽限等待钳制至剩余 `BRIDGE_SEARCH_BUDGET_MS` 且自身超时会误置 `bridgeLate = false`。最小修复后六组 30/30 次实验全部 `< 6000ms`（最大 5795ms），15/15 次超时均准确返回 `partialReason: 'bridge-timeout'`。
- **全量回归**：`tsc`、`eslint --max-warnings=0 src`、`git diff --check`、`DOCKER_BUILD=1 next build` 退出 0；Meow 黑盒 13/13 通过；全量 Jest **66 套、685 例**通过；隔离 Chromium Bridge 10/10（含 `search-timeout` `5764ms`、`consecutive-signed-expiry` `v1→v2→v3`）、原生 CMS 10 场景与 P1A 试播回归均通过。
- **结论**：源码层 P0/P1 已清零，具备最终独立复审与单实例个人隔离实验启用代码条件；**生产 Bridge 维持 No-Go**（保留既有部署阶段阻断项）。

# TVBox P1A 实现状态

基准为 `dfeaf3a`。P1A 实现原生订阅治理、JSON CMS 候选导入与第二轮专项修复（分通道有界网络调度、后台受控候选源试播闭环、混合订阅共享端点归属、私有 CMS 缓存隔离、LocalStorage 版本回退保护、多仓局部失败安全导入）。实际接口数据和两轮验证结果见[验收报告](tvbox-source-acceptance.md)，独立审查重点见[修复报告](tvbox-source-fix-report.md)，第二轮完整交付审查见[最终审查报告](tvbox-source-final-review.md)。

## 功能和数据流

```mermaid
flowchart LR
    Admin[视频源管理]
    Preview[站长预览接口]
    Fetch[受限 HTTP 和 DNS 固定]
    Parse[TVBox JSON JSON5 与分类]
    Snapshot[短期服务端快照]
    Check[按选择验证 CMS 协议]
    Commit[按修订号提交]
    Cloud[服务端订阅与现有候选池]
    Trial[后台受控试播与真实帧证据]
    Local[浏览器签名订阅与批准记录]
    Admin --> Preview --> Fetch --> Parse --> Snapshot
    Admin --> Check --> Fetch
    Check --> Snapshot
    Admin --> Commit
    Snapshot --> Commit
    Commit --> Cloud
    Cloud --> Trial
    Commit --> Local
```

1. 后台填写订阅名和 URL 后请求预览。服务端只读取根配置和受限的子仓，保留安全的来源标签与分组。站点级 `jar`、`spider`、`ext` 和全局声明只分类。根配置错误、不安全地址、循环或超限阻止提交；单个子仓的可恢复局部故障（超时、HTTP、格式/HTML/语法/空/编码/网络错误）保留已读成功站点并要求站长显式勾选部分导入，且禁止批量移除缺失绑定或覆盖上次完整同步记录。
2. 站长勾选候选并给出关键词，按需验证 `ac=videolist&wd=…&pg=1`、声明的第二页、`ac=detail&ids=…` 及现有详情回退。检查匹配影片 ID、`vod_name`、`vod_play_url`、集数分隔规则及可识别 HTTP(S) 地址。验证阶段分别记录协议失败、搜索、详情、集数。媒体域名公共性校验独立于 CDN 可访问性和实际播放。
3. 云端按 `format: 'tvbox'` 保存到 `SourcePoolConfig.subscriptions`，按现有候选容量分配到 `SourcePool`、等待或冷却记录。确认前不会更新配置。新订阅默认禁用，可在创建时选择启用候选调度。新候选保持未验证，站长可在后台 `TVBox 候选试播` 中针对已批准且位于活动池的候选发起短期试播事务（搜索→详情→选集→经 `/api/admin/tvbox/trial/media` 受控代理起播→5 秒连续播放与解码帧推进观测→提交结构化证据 `tvboxPlaybackEvidence`）。试播不自动晋升、不写入正常观看历史或进度；登记有效证据后按现有健康复核规则进入准入和晋升，有效证据链内后续健康复核可续期而不要求反复人工试播。
4. 同一端点可关联多个订阅。TVBox 使用完整的规范化地址，包括 scheme、有效路径和完整查询参数。旧 DecoTV 订阅保留历史身份和 `api_site` 同步行为。混合订阅场景下通过 `activeSourceOwners`、`reconcileSourceOwnership`、`reconcileOwnedFormal`、`reconcileCoolingOwners` 统一维护归属和管理状态转换：传统订阅退出后仅剩 TVBox 所有者时自动转为 TVBox 准入管理并重置无实播证据的资格，正式源若无有效 TVBox 证据则退回待试播候选池；用户手工正式源、禁用状态、内容分级和广告过滤设置继续受保护。地址替换或候选禁用时递增版本并清除旧证据，旧地址请求不能回写新版本。
5. 本地模式在同一浏览器保存签名订阅及批准记录，使用 Web Locks 串行读写并校验前后签名与版本单调递增；服务端在返回已提交快照幂等结果前核对本地配置版本与签名，阻止旧快照重放导致的版本回退。本地模式明确提示候选池、试播与扩搜需要服务端数据库存储。未配置站长密码时界面会收到权限提示。需支持 Web Locks 的安全上下文才能提交。
6. 后台支持名称与 URL 编辑、手动刷新、分类、差异及重复提示、选择导入、部分失败显式导入、启用、禁用、删除及云端候选受控试播。保存结果、最后成功时间与部分导入时间随订阅保留。失败尝试的原因和时间在当前浏览器会话展示。没有定时 TVBox 同步。

## 文件

| 范围         | 文件                                                                                                                                                                                                                                                                                                              |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TVBox 服务端 | `src/lib/tvbox/{parser,types,cms,snapshots,pool,admin,trial,playback-evidence}.ts`                                                                                                                                                                                                                                |
| API          | `src/app/api/admin/tvbox/{preview,commit,trial,trial/media}/route.ts`                                                                                                                                                                                                                                             |
| 后台         | `src/components/admin/{TvboxSubscriptions,TvboxTrial,VideoSourceConfig}.tsx`、`src/app/admin/page.tsx`                                                                                                                                                                                                            |
| 网络与 CMS   | `src/lib/{public-http-queue,public-http,proxy-security,cms-protocol,downstream,source-heartbeat-server,source-heartbeat,playback-probe,playback-runtime,playback-url-resolver}.ts`                                                                                                                                |
| 配置和源池   | `src/lib/{admin.types,config,source-config-commit,source-pool,source-pool-model,search-expansion}.ts`                                                                                                                                                                                                             |
| 已有入口     | `src/app/api/admin/{source/pool,source/heartbeat,config_subscription/fetch}/route.ts`、`src/app/api/cron/route.ts`、`src/app/api/detail/route.ts`、`src/app/api/search/{route,one/route,ws/route}.ts`、`src/app/api/playback/{probe,resolve}/route.ts`、`src/app/api/proxy/{cms,m3u8-asset,m3u8-filter}/route.ts` |
| 依赖与测试   | `package.json`、`pnpm-lock.yaml`、`__tests__/tvbox-{parser,admin,network,pool,cms-cache,trial}.test.js`、`__tests__/playback-runtime.test.js`、`scripts/verify-tvbox-trial.cjs`、`scripts/fixtures/tvbox-trial-cms.py`。JSON5 固定为已在原锁文件中的 2.2.3。                                                      |
| 交接         | 本文、修复报告、验收报告、最终审查报告和追加 P1A 结果的两份规划文档。                                                                                                                                                                                                                                             |

## 部署与回滚

使用原 Dockerfile 和单容器应用。Redis 只用于原有数据库模式。TVBox 无内置订阅、后台运行时、定时任务或数据库迁移。回滚前可在后台逐条删除 TVBox 订阅并备份配置，删除会解除拥有关系并保留其他订阅及人工源。仅回退代码时先处理已保存的 TVBox 项，旧版源池会把未知格式当作传统订阅调度。浏览器本地模式可在界面删除记录。恢复备份时核对配置版本和后续人工修改。

## P1B 进入条件

先取得饭太硬的实际授权配置及可用的摸鱼儿响应。原生路径需要接入受控候选的首帧和持续帧验证以及实际样本测试。生产 Bridge 单独验收运行时、插件摘要和 Linux/NAS 隔离。Type 0、Type 2、Type 4 和依赖扩展请求头的 Type 1 各自记录协议证据后再实现。

## P1B 可选 Bridge 与播放集成（代码已实现，未测试）

基于 `3f8f3cd`。按兼容计划 P1B 契约实现可选 Bridge 接入。未设置 `TVBOX_BRIDGE_URL` 时行为与 P1A 相同，无需额外容器。本轮未运行测试、构建或浏览器验证，也未接入真实插件运行时。生产 Bridge 的 No-Go 结论不变，仍待运行时、插件摘要、隔离、许可和双架构验收。

| 范围         | 实现                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 契约客户端   | `src/lib/tvbox/bridge-client.ts`。`/v1` 的 `health`、`sources`、`search`、`detail`、`play`。地址、令牌和 `configId` 只来自部署环境变量。请求带 `requestId`、`timeoutMs`、`configId` 和批准修订号，不跟随重定向，响应上限 1 MiB。独立通道并发 4、排队 16，满时快速拒绝并按本地过载处理。连续 3 次传输或 5xx 失败后熔断 30 秒，期间跳过全部 Bridge 站点。调用方取消不计为 Bridge 故障。 |
| 能力路由     | `src/lib/tvbox/source-adapters.ts`。`searchFromApi` 和 `getDetailFromApi` 遇到 `bridgeSourceId` 时分派到 Bridge，原生 CMS 路径不变。影片 ID 用 base64url 编码以通过详情路由校验。搜索命中后，按标题匹配取前 3 条按需拉详情，使结果像 CMS 一样带集数。每条结果只取集数最多的一条线路。                                                                                                 |
| 集数引用     | 集数为站内引用 `/api/tvbox/episode?s&v&l&e`，不写入插件 ID 或伪造的媒体地址。`/api/playback/resolve` 和 `/api/playback/probe` 按需解析引用，失败时返回结构化错误，不把引用当作媒体地址交给播放器。`/api/tvbox/episode` 对直接请求返回 302，服务原生客户端。                                                                                                                           |
| 短期地址缓存 | `src/lib/tvbox/playback-cache.ts`。按用户、站点、Bridge 修订号、影片、线路和集数隔离。TTL 取上游过期时间减 30 秒，本地上限 5 分钟，未知过期为 60 秒。同键并发和刷新合并为一次调用。探测带 `refresh=1` 时强制刷新。Bridge 只收到服务端生成的用户作用域哈希。                                                                                                                           |
| 媒体约束     | 只接受公网 HTTP(S) 的 `hls` 或 `file`。请求头白名单只有 `Referer`，仅通过已有的签名 HLS 代理生效。`User-Agent` 丢弃，其他请求头、带 Referer 的文件、代理引用和二次解析均返回结构化错误。URL 不像 HLS 时追加 `#.m3u8` 片段提示，该片段不会发往上游。                                                                                                                                   |
| 搜索与恢复   | 普通搜索把已批准的 Bridge 站点追加在 CMS 质量前 N 之外，不挤占 CMS 名额。播放搜索的首轮只用 CMS。只有站长开启“允许参与自动换源”时，Bridge 站点才排在有界续搜末尾，并沿用原 18 秒预算、取消和迟到丢弃。受 `enabledApis` 限制的用户只能看到被显式授予的 Bridge key。成人过滤沿用现有规则。                                                                                              |
| 健康         | 搜索、详情和解析各自在内存中记录成功、失败码和时间，在后台展示。Bridge 就绪与站点可播分开显示。未写入 `source-heartbeat`，也不改变 CMS 源池的健康统计。                                                                                                                                                                                                                               |
| 后台         | `/api/admin/tvbox/bridge` 和 `TvboxBridge.tsx`，仅限站长和数据库模式。保存前重新读取 `/sources`，批准记录绑定当前修订号。Bridge 修订号变化后旧批准失效，需要重新确认。                                                                                                                                                                                                                |
| 部署         | `deploy/tvbox-bridge.compose.yml` 是可选 profile。镜像按摘要固定，以非 root 运行，根文件系统只读，丢弃全部 capability，限制 CPU、内存和 PID，只接入内部网络。出网策略需要宿主防火墙或代理实施。`scripts/fixtures/tvbox-bridge-mock.cjs` 是契约模拟服务，不加载插件。                                                                                                                  |

### 未完成与限制

- 没有新增测试，也没有运行 typecheck 以外的检查。
- 签名被拒后的自动单次刷新未接入探测重试，只依靠 TTL 和 `refresh=1`。
- 不支持凭据受限媒体句柄、文件类媒体的 Referer 代理和 MP4 Range 代理。
- Bridge 媒体交给浏览器的地址可能是签名 URL。
- 健康状态只保存在单进程内存中，多副本之间不共享。
- 真实插件、饭太硬与摸鱼儿代表站、NAS、弱网和三种部署模式的端到端验收待执行。

## P1B 第二轮集中修复（2026-12-13）

独立审查提出的 6 项 P1 与 4 项 P2 已在代码中修复，逐项文件、证据与风险见 [tvbox-bridge-final-review.md](tvbox-bridge-final-review.md)（复审材料，不代表复审通过）。本节之前的内容为历史记录，保留不改。

- 证据类别：单元/模拟网络、页面级模拟、适配层黑盒已执行；浏览器 + 模拟 Bridge + 本地 HLS 与真实插件**本轮未执行**，交由其他人测试。
- 回归：`tsc`、`lint:strict`、`git diff --check` 退出 0；`jest --runInBand` 64 套 606 例通过；适配层 13 项检查通过。
- 结论：**生产 Bridge 维持 No-Go。**
- 上文“短期地址缓存”“后台”行的描述已被第二轮替代：客户端不再缓存 Bridge 媒体地址，批准绑定 `configId`、修订号、身份摘要与 `adminVersion`，离线可收窄。

## P1B 第三轮针对性修复（2026-12-13）

针对第二轮独立复审的 6 项 P1 与 5 项 P2 完成收敛修复，详见 [tvbox-bridge-final-review.md](tvbox-bridge-final-review.md) 第三轮章节（提交复审材料，不代表复审通过）。

- 核心变化：首次自动选源与缺集回退统一受 `isAutoSelectable` 与 `userSelectedTarget` 约束并在最终 `resolve` 透传 `auto=1`；短期媒体缓存改用不透明 `mediaVersion`/`failedVersion` 去重（移除 5 秒 `REFRESH_MERGE_MS`）；`m3u8-filter`/`m3u8-asset` 暴露结构化 `X-DecoTV-Media-Error` 与上游拒绝状态码，`/api/playback/probe` 支持探测期单次刷新；Bridge 刷新、首帧确认与回退恢复共享严格 18 秒硬截止；Meow 适配层强制校验只读 `BRIDGE_PLUGIN_PATH` 实际 SHA-256 并加固无扩展名媒体嗅探出网边界；`getBridgeDetail` 新增身份绑定元数据缓存与冷启动历史/收藏受控核验恢复；CMS 搜索与 Bridge 身份读取并行，`currentBridgeIdentity` 新增失败退避与 5 分钟最大陈旧失效。
- 回归：`tsc`、`lint:strict`、`git diff --check`、`DOCKER_BUILD=1 next build` 退出 0；`jest --runInBand` 64 套 623 例通过；适配层黑盒 13 项通过。
- 未验证范围：真实 Chromium 浏览器解码、真实插件容器、第三方真实源、ARM64/NAS 与弱网。**生产 Bridge 维持 No-Go。**

## P1B 第四、五轮精准修复（2026-12-13）

- **第四轮（`73f83de`）**：修复同一集连续独立签名过期刷新（`P1-B01`）、手动 Bridge 切集保持（`P1-B02`）、`requestMedia` 在途撤销写回（`P1-B03`）与 `generation` Map 泄漏（`P2-B01`），详见 [tvbox-bridge-round4-fix.md](tvbox-bridge-round4-fix.md)。
- **第五轮（待独立复审）**：补齐 `resolveBridgeEpisode()` 全异步生命周期撤销与权限变化保护（覆盖初始 `findApiSite()`、过期引用 `verifyBridgeEpisode()`、共享 `pending` 等待及同参数 ABA 重批），新增确定性回归 `R5-01`–`R5-12`，详见 [tvbox-bridge-round5-fix.md](tvbox-bridge-round5-fix.md)。
- **当前验证基线**：`tsc`、`lint:strict`、`git diff --check`、`DOCKER_BUILD=1 next build` 退出 0；全量 Jest 65 套 658 例通过；缓存生命周期 26 例连续 3 轮通过；Meow 黑盒 13/13 通过；隔离 Chromium 模拟 Bridge + 本地真实 HLS（P1B 10 场景）、原生 CMS 10/10 与 P1A 试播回归全部通过。
- **适用边界与状态**：单实例个人隔离环境具备实验性启用代码条件；多副本跨进程缓存失效、真实插件、ARM64/NAS、真实弱网、Meow 运行时 JAR 摘要证明、GPL-3.0 合规与生产出网策略仍为未完成/阻断项，**生产 Bridge 维持 No-Go**。

## P1B 第六轮精准修复（2026-12-13）

- **核心变化**：修复 HTTP 响应期撤销竞态（`P1-B04`：新增 `createBridgeResolveGuard` 覆盖 `probe`/`resolve`/`tvbox/episode` 全 HTTP 生命周期，并在 `getBridgeSites()` 身份等待后复查最新用户权限）与撤销错误码分类失效（`P2-B02`：严格区分 `not-approved` 与同站点 `reference-stale` 及优先级），详见 [tvbox-bridge-round6-fix.md](tvbox-bridge-round6-fix.md)。
- **当前验证基线**：`tsc`、`lint:strict`、`git diff --check`、`DOCKER_BUILD=1 next build` 退出 0；全量 Jest **66 套、675 例**通过；43 例生命周期测试连续 3 轮通过；Meow 黑盒 13/13 通过；隔离 Chromium 原生 CMS 10/10、P1A 试播与 Bridge 播放回归通过。
- **适用边界与状态**：单实例个人隔离实验环境代码收尾完成（保护范围止于服务端生成 HTTP 响应，不包含已交付客户端地址与多副本跨进程广播）；**生产 Bridge 维持 No-Go**。

## P1B 第七轮（最终收尾）精准修复（2026-12-13）

- **核心变化**：彻底收口 `/api/playback/probe` 强制刷新失败分支（杜绝任何异常/超期/非成功刷新回落旧媒体地址、旧签名代理 URL、旧 Referer 或旧 `mediaVersion`），并修正 `/api/search` Bridge 宽限等待剩余预算钳制与 `bridgeTimedOut` 分类（解决冷启动 `search-timeout` 越过 6000ms 及丢失 `partialReason: 'bridge-timeout'`），详见 [tvbox-bridge-round7-fix.md](tvbox-bridge-round7-fix.md)。
- **当前验证基线**：`tsc`、`lint:strict`、`git diff --check`、`DOCKER_BUILD=1 next build` 退出 0；全量 Jest **66 套、685 例**通过；53 例生命周期测试连续 3 轮通过；Meow 黑盒 13/13 通过；六组冷启动搜索实验 30/30 `< 6000ms`；隔离 Chromium Bridge 10/10（含 `search-timeout` `5764ms`）、原生 CMS 10 场景与 P1A 试播回归通过。
- **适用边界与状态**：源码层 P0/P1 已清零，具备合并（默认关闭）与单实例个人隔离实验启用代码条件；既有生产部署阻断项（Meow 运行时 JAR 摘要证明、真实插件复验、`arm64`/NAS、真实弱网、多副本广播、生产出网隔离、GPL-3.0 合规）继续保留，**生产 Bridge 维持 No-Go**。

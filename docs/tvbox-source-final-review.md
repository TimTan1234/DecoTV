# TVBox P1A 第二轮专项修复最终审查报告

## 1. 基准与审查结论

- **本轮基准提交**：`dfeaf3a`（在第一轮 P1A 实现成果之上继续修复，未回退已有改动，未执行提交、推送或部署）
- **修复范围**：独立静态审查提出的 4 项 P1 问题（P1-01、P1-02、P1-03、P1-04）和 2 项 P2 问题（P2-01、P2-02）
- **独立复审条件**：**具备进入下一轮独立复审条件**（全部 4 项 P1 与 2 项 P2 已闭环修复并通过单元/集成、类型、严格 Lint、生产 standalone 构建及隔离 Chromium 验收）

## 2. 逐项问题根因、修复方案与证据

### P1-01：全局网络并发限制导致的回归

- **根因**：第一轮 `src/lib/public-http.ts` 使用单一全局计数器并在 `activeRequests >= 32` 时直接抛出 `PublicHttpError('limit')`。聚合搜索（含繁简双查、分页）、后台健康检测与正在播放的媒体请求共用同一配额且无排队机制，超限时直接丢弃正常请求，且可能将本地限流误判为上游失败并触发健康失败累计或候选淘汰。
- **修复方案**：
  - 新增 `src/lib/public-http-queue.ts`，建立 5 条独立容量的有界 FIFO 调度通道（`HTTP_LANES`）：
    - `media`（最高，播放媒体代理）：活跃 12 / 排队 96
    - `recovery`（较高，播放恢复、候选探测、地址解析）：活跃 8 / 排队 96
    - `interactive`（普通，交互式搜索、详情、CMS 代理）：活跃 32 / 排队 256
    - `maintenance`（较低，后台健康检测、源池维护）：活跃 6 / 排队 48
    - `subscription`（最低，TVBox 订阅解析、批量协议验证、候选试播）：活跃 2 / 排队 24
  - 排队等待时间计入原始 `timeoutMs` 与调用方 `AbortSignal`；排队中取消或超时直接退出等待队列，绝不触达上游，也不占用执行槽。
  - 流式响应通过 `pipeline(streams, { signal }).finally(release)` 绑定幂等释放器，在正常结束、取消、超时或客户端断开时自动归还执行槽。
  - 通过 `isLocalHttpFailure()` 明确区分本地过载（`overloaded`）、主动取消（`cancelled`）、上游超时（`timeout`）与上游网络故障（`network`）；健康检测与源池维护遇到本地过载/取消时跳过本轮判定，不写入失败证据、不递增 `heartbeatFailCount`、不触发禁用或冷却。
  - 聚合搜索（`/api/search`）、单源搜索（`/api/search/one`）与流式搜索（`/api/search/ws`）在遭遇本地队列过载时通过 `partialReason: 'local-overload'` 或 `X-DecoTV-Search-Partial: local-overload` 提供可解释的过载信号。
  - `PlaybackRuntime` 补齐共享探测的按等待者引用计数取消与排队截止移除，保持原有 18 秒应急恢复预算不变。
- **证据**：
  - `__tests__/tvbox-network.test.js`：40 并发 CMS FIFO 排队且播放/后台独立执行、排队超时与取消不触达上游、流式响应取消/断开释放槽位、队列容量上限与前景截止传播。
  - `__tests__/tvbox-pool.test.js`：本地过载跳过健康检查且保留既有失败计数与播放证据。
  - `__tests__/playback-runtime.test.js`：共享探测单等待者取消隔离与排队截止中止。

### P1-02：闭环 TVBox 候选源实际播放准入

- **根因**：第一轮依赖 `tvboxPlaybackVerifiedAt` 判断 TVBox 候选源是否具备真实播放证据，但缺少生产级实播验证与证据登记入口，导致候选源导入后即使健康检测通过也无法晋升或进入扩搜。
- **修复方案**：
  - 实现后台受控候选源试播闭环：`src/lib/tvbox/trial.ts`、`src/lib/tvbox/playback-evidence.ts`、`src/app/api/admin/tvbox/trial/route.ts`、`src/app/api/admin/tvbox/trial/media/route.ts`、`src/components/admin/TvboxTrial.tsx`，并在 `src/components/admin/VideoSourceConfig.tsx` 与 `src/app/admin/page.tsx` 按 `isOwner && storageMode === 'cloud'` 受控接入。
  - 仅允许数据库模式下已认证站长对活动池中已批准且启用 TVBox 订阅的候选发起试播，禁止访问任意未批准地址。
  - 试播不自动晋升，不写入 `playrecords`、`skipconfigs`、`favorites`，不触发正常播放页自动换源，不修改正常播放进度。
  - 客户端通过独立 `<video>` + `hls.js`（限制缓冲与同源路径校验）播放经 `/api/admin/tvbox/trial/media` 转发的媒体，连续采样至少 5 秒且不少于 3 次时间间隔观测，综合判定 `playing` 状态、视频宽高有效、`currentTime` 持续推进、可获取时有效解码帧递增且无致命错误或停滞后，方可提交 `tvboxPlaybackEvidence`。
  - 明确信任边界：服务端通过绑定同源代理流量交付（`trial.mediaServed`）、事务时效与采样节奏防止空壳声明与迟到/重复提交，但浏览器上报的解码帧统计本身受客户端执行环境信任边界约束，不宣称其为密码学不可伪造证明。
  - 区分首次人工试播准入与后续自动健康复核：`tvboxAdmissionCurrent()` 校验 `candidateKey`、`endpointId`、`endpointRevision`、`result === 'passed'`，在有效证据期或未中断的健康复核实播链内维持准入，避免站长每数小时重复人工试播；端点替换、候选禁用、删除或失主时立即失效旧证据。
  - 界面清晰区分并展示待协议验证、协议已通过、待实际试播、正在试播、试播通过、试播失败、证据已过期、可以参与晋升、已正式启用，并在 LocalStorage 模式明确说明服务端候选池与试播限制。
- **证据**：
  - `__tests__/tvbox-trial.test.js`：权限校验、未批准候选拒绝、跨会话媒体访问拒绝、有效时间间隔与帧推进观测、重复提交与过期/版本变更失效、有效链健康续期与过期不可伪造。
  - `scripts/verify-tvbox-trial.cjs`（隔离 Redis + 独立 HLS fixture + 真实 Chromium）：停滞剧集失败零写入；正常 HLS 剧集解码 111 帧（320×180，`observedMs=5704`）、0 条历史写入、试播不自动晋升、两轮健康复核后显式晋升成功。

### P1-03：混合订阅共享端点归属

- **根因**：`sourceEnabled()` 曾包含 `(s.format !== 'tvbox' || c.tvboxManaged)`。当传统 DecoTV 订阅先创建候选、TVBox 订阅后共享同一端点时，候选缺少 `tvboxManaged` 标记；一旦传统订阅被删除或禁用，剩余 TVBox 订阅无法继续维持该端点调度资格，且缺少正式源/候选池/等待池/冷却池之间管理状态转换规则。
- **修复方案**：
  - 在 `src/lib/source-pool-model.ts` 中以 `activeSourceOwners(source, cfg, requireListing)` 统一计算有效所有者，移除 `sourceEnabled()` 中对 `c.tvboxManaged` 的硬编码过滤。
  - 新增 `reconcileSourceOwnership()`、`reconcileOwnedFormal()`、`reconcileCoolingOwners()`，在 `reconcileSources()`、`allocateCandidates()` 和 `applyTvboxSubscription()` 全路径同步执行。
  - 区分端点身份、订阅归属、候选管理状态、播放准入资格、用户手工设置与健康/播放证据：
    - 手工独立正式源（无 `subscriptionManaged` / `addedByPool` / `tvboxManaged`）永不被订阅操作篡改或删除。
    - 共享端点仅剩 TVBox 所有者时转为 `tvboxManaged: true`，若无当前有效的 `tvboxPlaybackEvidence`，调用 `resetRequest()` 清除旧资格，防止经由传统订阅绕过 TVBox 实播准入；已晋升正式源若失去传统所有者且无有效 TVBox 证据，则退回候选池待试播。
    - 最后一个 TVBox 所有者退出或禁用后立即清除 TVBox 证据，重新启用需重新试播。
    - 地址变化按精确端点身份拆分或递增 `endpointRevision` 并清空旧证据，不继承不属于当前端点的历史证据。
- **证据**：
  - `__tests__/tvbox-pool.test.js`：覆盖传统/TVBox 双向导入、多 TVBox 共享、手工正式源保护、删除/禁用/重启用、最后传统所有者退出、最后 TVBox 所有者退出、等待池与冷却池归属、已晋升混合源退回待试播、地址变更拆分与探测中变更丢弃。

### P1-04：私有 CMS 成功响应缓存策略

- **根因**：`src/app/api/proxy/cms/route.ts` 在计算私有策略后，成功返回 JSON/文本时重新使用了含 `Cache-Control: public, max-age=300` 的 `corsHeaders()`，导致已配置私有源或带鉴权请求的响应可能被共享缓存。
- **修复方案**：
  - `corsHeaders()` 不再携带 `Cache-Control`。
  - 统一计算 `cacheHeaders`：仅当配置成功读取、目标未命中 `SourceConfig` 已配置源、请求不含 `cookie` 和 `authorization` 且查询参数全部位于公共白名单（`ac`、`wd`、`pg`、`ids`、`t`、`h`）时，返回 `corsHeaders()` 与 `Cache-Control: public, max-age=300, stale-while-revalidate=60`。
  - 其余全部路径（私有源、已配置源、带 Cookie/Authorization、含扩展参数、JSON 成功、文本成功、所有错误响应）统一返回 `Cache-Control: private, no-store` 且不下发通配 `Access-Control-Allow-Origin: *`。
  - `trustedOrigin` 严格校验 `authorized && auth.isValid && auth.role !== 'guest' && sameOrigin && authenticatedCmsUser(...)` 以及路径与查询参数精确匹配。
- **证据**：
  - `__tests__/tvbox-cms-cache.test.js`：覆盖匿名公共 CMS 公共缓存、私有/已配置源 JSON 与文本成功响应 `private, no-store`、错误响应 `private, no-store`、Cookie/Authorization/非白名单参数隔离及同源认证校验。

### P2-01：LocalStorage 重复提交配置回退

- **根因**：服务端在版本核对前直接返回已提交快照结果，本地模式下重放旧快照会导致前端用 revision 1 覆盖已推进至 revision 2 的 LocalStorage 配置。
- **修复方案**：
  - `src/lib/tvbox/admin.ts` 在命中 `snapshot.committed` 时，先校验 `fingerprint`，再对本地模式核对当前 `revision` 与 `localSignature` 必须精确等于原快照提交前或提交后的版本与签名，否则返回 409 `conflict`。
  - `src/components/admin/TvboxSubscriptions.tsx` 在 Web Locks（`navigator.locks.request`）互斥锁内读取提交前快照，响应返回后再次核对当前 LocalStorage 未被其他标签页改动且返回版本为 `revision + 1` 或完全相同签名，防止过期响应或并发标签页回退配置。
- **证据**：
  - `__tests__/tvbox-admin.test.js`：`replaying local revision 1 after a second tab saves revision 2 fails without rollback`，验证 A→rev1、B→rev2 后重放 A 返回 409 且最新快照幂等重试成功。

### P2-02：多仓部分失败处理

- **根因**：第一轮只要任意子仓读取失败，整个多仓订阅即无法生成可提交预览，用户无法导入已成功解析的子仓。
- **修复方案**：
  - `src/lib/tvbox/parser.ts` 对非根子仓的可恢复局部故障（`http`、`timeout`、`format`、`html`、`syntax`、`empty`、`encoding`、`network`）标注 `recoverableChild: true`；根配置错误、不安全地址、循环引用、站点/仓库/体积超限与主动取消继续阻止提交。
  - `src/lib/tvbox/admin.ts` 当存在成功站点、全部问题均为 `recoverableChild` 且未修改订阅 URL 时，签发 `partial: true` 预览并将 `removed` 置空；提交时强制校验 `acceptPartial === true` 与非空选中项，禁用 `removeMissing` 批量删除，保留失败子仓原有绑定与上次完整同步快照（`lastCompleteListing`、`lastSuccessAt`、`lastValidCount`、`contentDigest`），单独记录 `lastPartialAt`。
  - `src/components/admin/TvboxSubscriptions.tsx` 明确展示“已读取部分站点”与失败子仓原因，提供显式确认勾选框后才允许提交。
- **证据**：
  - `__tests__/tvbox-admin.test.js`：覆盖子仓 `timeout` 与 `format` 部分失败，验证未勾选确认拒绝提交、确认后保留旧映射与完整快照、不执行异常删除。

## 3. 修改文件及关键函数索引

| 模块             | 文件                                                                                                                                                                                                                                               | 关键函数 / 变更                                                                                                                                                          |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 网络调度         | `src/lib/public-http-queue.ts`、`src/lib/public-http.ts`                                                                                                                                                                                           | `HTTP_LANES`、`createHttpLane`、`isLocalHttpFailure`、`fetchPublicHttp`、`resolvePublicTarget`                                                                           |
| 播放运行时与探测 | `src/lib/playback-runtime.ts`、`src/lib/playback-probe.ts`、`src/lib/playback-url-resolver.ts`、`src/app/api/playback/{probe,resolve}/route.ts`                                                                                                    | `PlaybackRuntime.probe`、`waitForProbe`、`schedule`、`probePlaybackUrl`、`resolveExternalPlaybackUrl`                                                                    |
| 搜索与代理入口   | `src/lib/downstream.ts`、`src/app/api/search/{route,one/route,ws/route}.ts`、`src/app/api/detail/route.ts`、`src/app/api/proxy/{cms,m3u8-asset,m3u8-filter}/route.ts`                                                                              | `fetchCms`、`onLocalOverload`、`cacheHeaders`、`authenticatedCmsUser`                                                                                                    |
| 候选试播闭环     | `src/lib/tvbox/trial.ts`、`src/lib/tvbox/playback-evidence.ts`、`src/app/api/admin/tvbox/trial/{route,media/route}.ts`、`src/components/admin/TvboxTrial.tsx`                                                                                      | `handleTrial`、`handleTrialMedia`、`observeTrial`、`tvboxAdmissionCurrent`、`rewriteManifest`、`observe`                                                                 |
| 混合订阅与源池   | `src/lib/source-pool-model.ts`、`src/lib/tvbox/pool.ts`、`src/lib/source-pool.ts`、`src/lib/source-heartbeat.ts`、`src/lib/source-heartbeat-server.ts`、`src/lib/source-config-commit.ts`、`src/lib/search-expansion.ts`、`src/lib/admin.types.ts` | `activeSourceOwners`、`sourceEnabled`、`reconcileSourceOwnership`、`reconcileOwnedFormal`、`reconcileCoolingOwners`、`applyTvboxSubscription`、`createServerSourceProbe` |
| 管理接口与多仓   | `src/lib/tvbox/admin.ts`、`src/lib/tvbox/parser.ts`、`src/lib/tvbox/snapshots.ts`、`src/lib/tvbox/types.ts`、`src/components/admin/{TvboxSubscriptions,VideoSourceConfig}.tsx`、`src/app/admin/page.tsx`                                           | `handleTvbox`、`inspectSubscription`、`createSnapshotRegistry`、`commit`                                                                                                 |

## 4. 核心机制说明

### 4.1 网络请求调度机制

- 5 条独立通道隔离高优播放与低优后台/订阅任务，防止后台检测或大批量 TVBox 订阅挤占正常 CMS 与媒体播放资源。
- 排队与上游传输共享同一个 `AbortSignal.any([deadline, options.signal])`，保证排队等待不会延长调用方总预算（含既有 18 秒恢复硬截止）。
- 本地过载（`overloaded`）与取消（`cancelled`）被 `isLocalHttpFailure()` 识别，严禁写入上游健康失败计数或触发淘汰/冷却。

### 4.2 试播事务生命周期与证据失效机制

```mermaid
stateDiagram-v2
    [*] --> Searching: POST action=search (站长鉴权+活动池批准校验)
    Searching --> SelectingEpisode: POST action=detail (锁定候选/版本/绑定)
    SelectingEpisode --> Playing: POST action=start (解析媒体+签发同源代理token, TTL 30s)
    Playing --> Observing: GET /trial/media (限制384次/96MiB, 标记mediaServed)
    Observing --> Observing: POST action=observe (1~4.5s间隔, 时间推进+帧递增)
    Observing --> Committed: POST action=commit (>=3次采样, >=5000ms窗口, 落库证据)
    Searching --> Cancelled: cancel / 超时 / 候选变更
    SelectingEpisode --> Cancelled: cancel / 超时 / 候选变更
    Playing --> Cancelled: cancel / 30s超时 / 媒体错误 / 候选变更
    Observing --> Cancelled: 停滞 / 超时 / 候选禁用或版本变化
```

- **生成**：`commit` 成功后写入 `tvboxPlaybackEvidence`（含 `candidateKey`、`endpointId`、`endpointRevision`、`transactionId`、`actor`、`videoId`、`episode`、`verifiedAt`、`expiresAt`、`observedMs`、`advancedSeconds`、`decodedFrames`），同步重置 `consecutiveValid = 0` 以走正常健康复核与晋升流程。
- **失效**：端点 URL 变化、候选被禁用/删除、TVBox 订阅失效/移除、或超过 `expiresAt` 且健康复核实播链中断时，`tvboxAdmissionCurrent()` 立即返回 `false` 或配置提交直接清空证据字段。

### 4.3 混合订阅归属规则

1. 端点身份：TVBox 绑定采用完整规范化地址（scheme + host + path + 完整 query），传统 DecoTV 订阅保留历史兼容身份。
2. 归属计算：以 `activeSourceOwners` 为唯一准绳，任一有效所有者存活即保留对应映射。
3. 准入保护：手工独立正式源不可被订阅接管或删除；仅剩 TVBox 所有者时自动切换 `tvboxManaged: true` 并强制核验 `tvboxAdmissionCurrent`，无实播证据的候选重置状态、已晋升正式源退回待试播候选池。

## 5. 原有播放器影响评估

- `src/app/play/page.tsx`、`src/hooks/play/useSourceProbing.ts`、`src/lib/player/playback-session.ts`、`src/hooks/play/usePlayPersistence.ts` 及播放器核心组件未做改动。
- `RecoveryTransaction`、18 秒应急搜索总预算、双候选并发验证、自动/手动换源、同集匹配、可靠备用源判定、播放位置恢复、`seekByUser`、用户主动拖动至零、暂停状态、旧媒体实例与迟到事件隔离、历史归属与进度持久化均完整保留。
- 后台试播使用独立路由与组件，且 Chromium 实测确认试播期间 `playrecords` / `skipconfigs` / `favorites` 写入为 0。
- 未启用 TVBox 的用户：管理页不挂载 `TvboxTrial`，网络请求走独立 `interactive`/`recovery`/`media` 通道且原有非 `requestPolicy` 路径保持原行为，无额外订阅解析或试播开销。

## 6. 实测验证结果与真实命令

| 验证项目                      | 命令                                                                                                                            | 结果                                                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 完整 Jest 回归                | `node_modules/.bin/jest --runInBand --silent --modulePathIgnorePatterns='/.next/'`                                              | 62 套、562 例全部通过（0 失败）                                                                          |
| TypeScript 检查               | `npm run typecheck`                                                                                                             | 通过（0 错误）                                                                                           |
| 严格 ESLint                   | `npm run lint:strict`                                                                                                           | 通过（0 错误、0 警告）                                                                                   |
| Diff 空白检查                 | `git diff --check`                                                                                                              | 通过                                                                                                     |
| 生产 standalone 构建          | `node scripts/generate-manifest.js && node scripts/generate-version-metadata.js && DOCKER_BUILD=1 node_modules/.bin/next build` | 通过，产出 `.next/standalone/server.js`                                                                  |
| Chromium TVBox 试播验收       | `scripts/verify-tvbox-trial.cjs`（隔离 Redis + `203.0.113.3:8000` 本地 HLS fixture）                                            | 通过：停滞失败零写入；真实解码 111 帧（`observedMs=5704`）；0 历史写入；两轮健康复核后显式晋升成功       |
| Chromium 既有播放恢复 10 场景 | `scripts/verify-playback-recovery.cjs`（`NEXT_PUBLIC_AUTH_MODE=public`，35s 本地 HLS fixture）                                  | 10/10 场景通过（`next/rapid/history/slow/manual/auto/burst/zero/failure` 首跑通过，`late` 单独复跑通过） |

## 7. 未验证事项与剩余风险

### 未验证事项

1. **第三方真实影视源起播**：本轮仅使用本地受控 HLS fixture 验证真实浏览器解码，未对外部第三方影视源执行媒体拉流与起播。
2. **多环境与实机边界**：真实 NAS（amd64/arm64）、真实弱网丢包、Safari/移动端原生 HLS、真机触屏、私有媒体库实机以及多副本共享 Redis 场景未实测。
3. **上游样本缺口**：饭太硬真实授权订阅与摸鱼儿有效非 401 响应仍未取得。

### 剩余风险

1. **单实例内存态边界**：预览快照与试播事务保存在进程内存（`globalThis`），单容器部署下正常工作，多副本部署需引入共享存储或会话粘性。
2. **浏览器观测信任边界**：试播帧推进依赖站长浏览器上报并由服务端结合同源媒体交付与时间窗口复核，无法在服务端直接进行视频解码校验。
3. **外部 CDN 兼容性**：公开媒体代理同源 Referer 仅保留 origin，依赖完整路径 Referer 或自定义头的第三方 CDN 需实机复测。
4. **`late` 场景偶发时序抖动**：整组连跑 10 场景时 `late` 出现一次自然回跳与注入回跳叠加导致的超时，单独复跑通过，属于既有浏览器环境时序波动，未见本轮改动引入的回归。

## 8. 回滚方案

1. **配置级回滚（推荐）**：在后台删除或禁用 TVBox 订阅即可解除其所有权绑定，手工正式源与其他传统订阅自动保留；如需恢复，按备份配置核对 `configRevision` 后还原。
2. **代码级回滚**：先清理或禁用已保存的 `format: 'tvbox'` 订阅（避免旧版源池将未知格式当作传统订阅调度），再回退至基准提交 `dfeaf3a`。本轮未修改数据库表结构或 Docker 部署架构，无需数据迁移。

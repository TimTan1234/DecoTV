# TVBox P1A 验收

基准提交 `dfeaf3a`。2026-12-13 UTC 分轮重新请求[兼容计划](tvbox-source-compatibility-plan.md)中的 14 条线路，再单独请求公开饭太硬固定快照。统计按各线路最近一次成功取得的完整快照。1 号 VIP 首轮超时、复测成功，金鹰首轮成功、复测超时。矩阵保留两者的波动。历史 816 条包含小盒子 4K 残缺配置中的 53 条，本轮不计入。荐片本轮新增 36 条完整配置记录，合计变为 799 条。加速入口成功读取时直接使用加速入口，上游原文件只做对照。

## 14 条实际接口

T0 至 T4 为配置声明类型。原生是形态和声明规则通过的 Type 1 条目，允许包含同订阅重复。跨仓统计按表格顺序去重，比较库为当前代码的默认预设正式源快照。未知真实部署数据库中的正式、候选、等待或冷却记录，无法估算某个实际用户的净新增。表中已验证仅指搜索、详情及集数结构，未验证列包括未抽测和抽测失败。原生数未知时，所有派生数量均为未知。

| 线路         | 配置               | 条目 / 类型                     | 原生 | Bridge / 待适配 | 过滤及原因                  | 同仓 / 跨仓 / 预设重复 | 净新增 | 已验证 / 未验证              |
| ------------ | ------------------ | ------------------------------- | ---: | --------------- | --------------------------- | ---------------------- | -----: | ---------------------------- |
| 菜妮丝       | HTML               | 未知                            | 未知 | 未知            | 未知                        | 未知                   |   未知 | 未知                         |
| 俊哥         | 成功               | 24 / T3 24                      |    0 | 22 / 0          | 2（禁搜 1、直播或辅助 1）   | 0 / 0 / 0              |      0 | 0 / 0                        |
| 欧歌         | 成功               | 12 / T3 12                      |    0 | 4 / 0           | 8（禁搜）                   | 0 / 0 / 0              |      0 | 0 / 0                        |
| OK 线路 1    | 成功               | 234 / T1 15、T3 219             |   10 | 163 / 5         | 56（禁搜 53、直播或辅助 3） | 1 / 0 / 0              |      9 | 0 / 9                        |
| 潇洒         | 加速入口成功       | 111 / T3 111                    |    0 | 82 / 0          | 29（禁搜）                  | 0 / 0 / 0              |      0 | 0 / 0                        |
| 小盒子综合   | 成功               | 54 / T3 54                      |    0 | 37 / 0          | 17（禁搜 16、直播或辅助 1） | 0 / 0 / 0              |      0 | 0 / 0                        |
| 小盒子 4K    | JSON5 语法错误     | 未知                            | 未知 | 未知            | 未知                        | 未知                   |   未知 | 未知                         |
| 二月红       | 成功               | 34 / T1 1、T3 33                |    1 | 24 / 0          | 9（禁搜）                   | 0 / 0 / 0              |      1 | 1 / 0                        |
| 神秘大佬     | 加速入口成功       | 152 / T0 1、T1 16、T3 135       |   11 | 106 / 6         | 29（禁搜）                  | 0 / 0 / 0              |     11 | 0 / 11                       |
| 1 号 VIP     | 首轮超时，复测成功 | 36 / T1 3、T3 33                |    3 | 24 / 0          | 9（禁搜）                   | 0 / 1 / 0              |      2 | 1 / 2                        |
| uuccc        | HTML               | 未知                            | 未知 | 未知            | 未知                        | 未知                   |   未知 | 未知                         |
| 金鹰影视     | 首轮成功，复测超时 | 106 / T1 14、T3 87、T4 5        |   11 | 80 / 7          | 8（禁搜）                   | 0 / 0 / 1              |     10 | 2 / 9                        |
| 荐片         | 成功               | 36 / T0 2、T1 3、T3 31          |    3 | 27 / 2          | 4（禁搜 2、直播或辅助 2）   | 0 / 0 / 0              |      3 | 0 / 3                        |
| 摸鱼儿       | HTTP 401           | 未知                            | 未知 | 未知            | 未知                        | 未知                   |   未知 | 未知                         |
| 成功样本合计 | 10 条              | 799 / T0 3、T1 52、T3 739、T4 5 |   39 | 569 / 20        | 171                         | 1 / 1 / 1              |     36 | 4 次通过 / 34 条仓内独立候选 |

按地址跨订阅去重为 **37 个独立 CMS 候选**，扣除预设中已经存在的 1 个后，样本净新增 **36 个**。4 次协议抽测通过对应 **3 个独立端点**。二月红和 1 号 VIP 的 `ffzy5.tv` 指向同一端点。金鹰另有 `jyzyapi.com`、`api.1080zyku.com` 通过。OK 抽查 2 条未通过，本轮未验证其余候选。1 号 VIP 另有 1 条抽查失败。除三条独立成功端点外，34 个跨订阅独立端点尚无确认的完整 CMS 结构验证。两种口径的分母不同，分别记录。实际第三方媒体访问和播放未执行，**已验证实际可播 0 条**。

待适配主要来自保留的 CMS 查询参数（OK 5、神秘大佬 2、金鹰 2）、额外头或 ext（神秘大佬 3）、XML（共 3）和扩展 HTTP Type 4（5）。样本原始配置、端点令牌、插件和媒体均未写入仓库。下方为解析快照的摘要前缀，用于区分两轮取样。

| 线路       | SHA-256 摘要前缀       |
| ---------- | ---------------------- |
| 俊哥       | `c4032c539843`         |
| 欧歌       | `82a41d8cc192`（复测） |
| OK 线路 1  | `890f76167ead`         |
| 潇洒       | `7444ca29c0e5`         |
| 小盒子综合 | `11307ac66176`         |
| 二月红     | `972c8157253a`         |
| 神秘大佬   | `ee3e0c0f8150`         |
| 1 号 VIP   | `daad4bb0dd16`（复测） |
| 金鹰影视   | `b7b458470687`（首轮） |
| 荐片       | `7eac6dbf8fe8`         |

### 饭太硬与摸鱼儿

- 饭太硬固定公开样本共 55 条 Type 3，36 条保留为 Bridge 候选，19 条禁搜。Type 1 和可原生提取的端点均为 0。原始 P0 样本哈希和插件形态见[可行性审查](tvbox-source-feasibility.md)。实际饭太硬接口未提供，实际构成与播放表现未知。
- 摸鱼儿两轮均返回 HTTP 401，站点类型和原生收益未知。离线用模拟 401 和部分子仓失败核对不签发提交快照、保留已保存配置。实际地址的 401 是订阅读取故障。
- 潇洒和神秘大佬各用其 GitHub 上游作对照，类型分布与对应加速入口相同。神秘大佬上游的 11 条原生候选均与加速入口严格重合。两份对照未并入 14 条统计。

## 验收环境

Node 22.22.1、Next.js 16.1.0、pnpm 10.14.0、Chrome for Testing 159.0.8154.6。线下自动化使用固定合成响应，在线请求单独执行。运行基线和回归分别记录真实套件与用例数。现有播放器浏览器脚本使用 35 秒本地 HLS，抽测真实解码和进度事件，搜索、探测、地址解析及故障使用脚本控制。浏览器登录仅针对隔离测试进程。真实 NAS、不同浏览器、弱网、私有库实机及第三方授权媒体起播需单独验收。

## 自动化与交互结果

| 验证                                                                                    | 运行结果                                                                                                                                                                                                                                              |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| 修改前 `node_modules/.bin/jest --runInBand --silent`                                    | 56 套、480 例通过，和历史基线一致。                                                                                                                                                                                                                   |
| 最终 `node_modules/.bin/jest --runInBand --silent --modulePathIgnorePatterns='/.next/'` | 60 套、523 例通过。排除 standalone 生成物避免重复的包名。新增 4 套 43 例，既有断言保留。                                                                                                                                                              |
| 相关套件 `node_modules/.bin/jest --runInBand --silent --testPathPatterns='(tvbox        | playback-probe)' --modulePathIgnorePatterns='/.next/'`                                                                                                                                                                                                | 5 套、56 例通过。 |
| `npm run typecheck`、`npm run lint:strict`                                              | 通过，严格 Lint 无警告。                                                                                                                                                                                                                              |
| `DOCKER_BUILD=1 npm run build`                                                          | 通过。生成可启动的 standalone 产物，包含两个 TVBox 管理接口。使用 Corepack 提供 pnpm。                                                                                                                                                                |
| `git diff --check`                                                                      | 通过。另核对五份文档的相对链接、结尾和 401 的未知值。                                                                                                                                                                                                 |
| LocalStorage 移动视口                                                                   | Chromium 390×844，真实登录、二月红在线预览和选站验证、未确认零写入、签名配置保存、重载恢复、摸鱼儿在线 401 回滚、启用及删除通过。测试配置只写入隔离浏览器。最终 standalone 在移动深色模式复验真实 401，显示站点数未知且没有提交入口或本地写入。       |
| 服务端存储                                                                              | 用现有 `redis:7-alpine` 镜像启动仅绑回环的临时 Redis。孤立 standalone 进程验证真实持久化、拒绝未登录、确认前零写入、候选状态、重复提交、真实 401 保留配置、删除和迟到冲突。                                                                           |
| 既有 CMS 搜索和详情                                                                     | Redis 测试配置显式添加一个本地 HTTP CMS fixture。实际调用 `/api/search/one` 和 `/api/detail`，查询参数保留且识别两个集数。                                                                                                                            |
| Chromium 既有播放                                                                       | 复跑 [verify-playback-recovery.cjs](../scripts/verify-playback-recovery.cjs) 的 next、rapid、history、slow、manual、auto、burst、zero、failure、late，10 例通过。临时副本只增加隔离站长登录。故障与搜索由脚本提供，画面和视频帧为实际 Chromium 解码。 |

新增解析用例覆盖 JSON、JSON5、BOM、相对路径、最终 URL、循环、多仓、重复 key、空配置、HTML、超限和未知协议。源池用例覆盖共享所有权、等待池、冷却、手工正式源、禁用、地址版本、迟到结果和旧订阅隔离。网络和配置用例覆盖 DNS 固定、逐跳验证、敏感头、响应大小及压缩、超时、权限、过期、服务重启后丢失、重复提交、版本冲突及 401。既有页面回归继续覆盖 18,000ms 总预算、暂停、用户拖动复验、首帧与持续帧增长、进度持久化和迟到媒体事件。

开发过程首次回归发现严格身份会改变旧订阅的协议升级行为，已恢复旧订阅的历史身份并对 TVBox 单独使用严格地址。内置应用同源播放探测保留已知静态媒体后缀，只有应用内媒体路由携带认证 Cookie。与生产构建同时跑的既有页面测试曾超过 Jest 用例时限，以上结果来自待构建结束后的串行回归。隔离浏览器多次启动时也观测到既有 `/api/admin/config/sync` 的共享内存配置版本冲突，TVBox 的独立本地状态保存、刷新和回滚通过。

## 继续条件

### 第一轮记录（已保留）

**独立代码审查 Go，生产 TVBox 播放准入 No-Go。** 通用原生预览、CMS 协议验证和候选导入可评审。仍需授权实播样本、可为 TVBox 登记真实帧证据的入口、生产代理与 NAS 验证。饭太硬实际配置与摸鱼儿有效响应仍缺。Bridge 负责需要 CSP、JAR、JS 等运行时的条目，其他未实现协议进入适配器待办。

## 第二轮专项修复验收（2026-12-13）

本轮基于 `dfeaf3a` 并在第一轮 P1A 实现之上完成 P1-01 至 P1-04 及 P2-01 至 P2-02 专项修复。以下严格区分**模拟网络验证**、**本地真实 HLS 媒体播放**与**第三方实际影视源播放**。

### 第二轮自动化与交互结果

| 验证项                               | 验证类别              | 运行命令与真实结果                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------ | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 完整 Jest 回归                       | 模拟网络 / 单元与集成 | `node_modules/.bin/jest --runInBand --silent --modulePathIgnorePatterns='/.next/'`：62 套、562 例全部通过（较第一轮 60 套 523 例新增 2 套共 39 例，既有断言全部保留）。                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| TypeScript 类型检查                  | 静态检查              | `npm run typecheck`：退出 0，0 错误。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 严格 ESLint                          | 静态检查              | `npm run lint:strict`：退出 0，0 错误、0 警告。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Diff 空白检查                        | 静态检查              | `git diff --check`：退出 0。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 生产 standalone 构建                 | 构建验证              | `node scripts/generate-manifest.js && node scripts/generate-version-metadata.js && DOCKER_BUILD=1 node_modules/.bin/next build`：退出 0，生成 `.next/standalone/server.js`，包含 `/api/admin/tvbox/{preview,commit,trial,trial/media}` 四个路由。                                                                                                                                                                                                                                                                                                                                                       |
| 隔离 Redis + Chromium TVBox 试播闭环 | 本地真实媒体播放      | 对全新清空的隔离 Redis（`127.0.0.1:46379`）、standalone 服务（`127.0.0.1:43128`）和独立容器 HLS CMS fixture（`http://203.0.113.3:8000/subscription.json`）运行 `scripts/verify-tvbox-trial.cjs`：停滞剧集（`Stall`）触发 `试播失败` 且未写入证据；真实 HLS 剧集（`Episode 1`）在 Chromium 中实际解码 320×180 画面，观测 `time` 1.030s→1.643s、`frames` 29→44，完整窗口 `observedMs=5704`、`decodedFrames=111`，经 `/api/admin/tvbox/trial/media` 转发 20 次请求，观看历史/跳过片头/收藏写入 `historyWrites=0`；试播后未自动晋升；执行两轮健康检查（`consecutiveValid >= 2`）后显式 `promote` 成功启用。 |
| Chromium 既有播放恢复 10 场景        | 本地真实媒体播放      | 以 `NEXT_PUBLIC_AUTH_MODE=public` 启动本地服务并运行 `scripts/verify-playback-recovery.cjs`（使用 35 秒本地 HLS fixture）：`next`、`rapid`、`history`、`slow`、`manual`、`auto`、`burst`、`zero`、`failure` 首次运行全部通过；`late` 在整组连跑时遇一次双重回跳后单独复跑 `node scripts/verify-playback-recovery.cjs late` 通过（`playing 1.275→1.785s`、帧数 `40→52`、确认耗时 `2484ms`、`play_time=1/total_time=35`）。                                                                                                                                                                               |
| 第三方实际影视源播放                 | 第三方实际源          | **未验证**。本轮未对第三方外部影视源执行真实媒体拉流与起播，仍保持 0 条第三方已验证可播记录，不将本地 HLS fixture 或模拟网络结果外推为第三方源可播。                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

### 第二轮新增测试覆盖索引

- **网络调度**（`__tests__/tvbox-network.test.js`、`__tests__/playback-runtime.test.js`、`__tests__/tvbox-pool.test.js`）：40 并发 CMS FIFO 排队、播放与后台独立通道、排队超时与取消不触达上游、流式响应取消/断开释放槽位、队列上限与前景硬截止、本地过载跳过健康检查不累计源失效次数、共享探测取消隔离。
- **候选试播**（`__tests__/tvbox-trial.test.js`、`scripts/verify-tvbox-trial.cjs`）：站长权限与本地模式拒绝、非活动/未批准候选拒绝、跨会话媒体代理拦截、时间间隔与帧增长观测、停滞/超时失败、重复提交幂等与防重放、端点版本变化与删除后失效、有效证据链健康续期与过期拒绝、不写入正常观看历史、两轮健康复核后正常晋升。
- **共享端点**（`__tests__/tvbox-pool.test.js`）：传统与 TVBox 双向导入、混合端点删除/禁用/重启用、管理状态转换、等待池与冷却池归属、手工正式源保护、已晋升混合源失传统主后退回待试播、地址变更拆分且不继承旧证据。
- **缓存隔离**（`__tests__/tvbox-cms-cache.test.js`）：私有 CMS JSON/文本/错误响应 `private, no-store`、已配置源/Cookie/Authorization/扩展参数隔离、匿名公共 CMS 保留 `public, max-age=300`、私有源登录与同源鉴权。
- **LocalStorage 防回退**（`__tests__/tvbox-admin.test.js`）：A 提交 revision 1、B 提交 revision 2 后重放 A 快照返回 409 `conflict` 不回退，重复提交最新快照保持幂等。
- **多仓部分失败**（`__tests__/tvbox-admin.test.js`、`__tests__/tvbox-parser.test.js`）：子仓超时与格式异常标记 `recoverableChild`、需显式 `acceptPartial` 确认、禁止删除失败子仓旧绑定、保留上次完整快照。

### 第二轮继续条件

**具备进入下一轮独立复审条件。** 4 项 P1 与 2 项 P2 均已在隔离环境中完成实现与验证；第三方真实影视源起播、真实 NAS / 弱网 / 多浏览器 / 私有库实机验证以及饭太硬/摸鱼儿有效上游样本仍列为未验证范围。

## P1B 验收（可选 Bridge 与播放集成，2026-12-13）

基于 `3f8f3cd` 之上的 P1B 本地实现（`src/lib/tvbox/{bridge-client,source-adapters,playback-cache}.ts`、`/api/tvbox/episode`、`/api/admin/tvbox/bridge` 等）。本轮严格区分**单元 / 模拟网络**、**本地模拟 Bridge**、**本地真实 HLS** 与**第三方真实源**，不将模拟或本地 fixture 结果外推为真实插件或第三方源可播。

### 环境与基线

- **环境版本**：Node `v22.22.1`、Next.js `16.1.0`、pnpm `10.14.0`、Playwright `chromium-1255`（`/home/tim/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`）、`redis:7-alpine`（仅绑 `127.0.0.1:46380`）、本地 TEST-NET-3 HLS fixture（`http://203.0.113.3:8000/index.m3u8` 与 `http://203.0.113.1:8001/subscription.json`）。
- **修改前基线**：
  - `node_modules/.bin/jest --runInBand --silent --modulePathIgnorePatterns='/.next/'`：62 套、562 例通过（84.598s）。
  - `npm run typecheck`、`npm run lint:strict`：均退出 0，0 错误、0 警告。
- **修改后回归**：
  - `node_modules/.bin/jest --runInBand --silent --modulePathIgnorePatterns='/.next/'`：63 套、586 例通过（88.193s；新增 `__tests__/tvbox-bridge.test.js` 1 套 24 例，未改动或删除任何既有断言）。
  - `npm run typecheck`、`npm run lint:strict`、`git diff --check`：均退出 0。
  - `node scripts/generate-manifest.js && node scripts/generate-version-metadata.js && DOCKER_BUILD=1 node_modules/.bin/next build`：退出 0，生成 `.next/standalone/server.js`（未构建 Docker 镜像，未提交或推送）。

### 新增单元与模拟网络用例清单（`__tests__/tvbox-bridge.test.js`，24 例）

| 分组              | 用例数 | 覆盖范围与断言                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------- | -----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bridge-client`   |      7 | `TVBOX_BRIDGE_URL` 缺失/带凭据/非 `http(s)` 抛 `not-configured`；请求体含 `requestId`/`timeoutMs`/`configId`、Bearer 令牌、`x-request-id`、`redirect: 'error'`；>1 MiB 抛 `limit`、非法 JSON 抛 `protocol`、非 2xx 读取 `code`/`retryable`；连续 3 次 5xx/网络失败熔断 30 秒且跳过其他阶段（4xx 不计入，成功清零）；调用方取消抛 `signal.reason` 且不计入熔断；并发上限 4、排队 16、第 21 个抛 `PublicHttpError('overloaded')`、取消排队释放槽位；`bridgeHealth` 缓存 30 秒。                                                                                                                                 |
| `source-adapters` |      7 | `encodeBridgeVideoId`/`decodeBridgeVideoId` 往返与 `/^[\w-]+$/`、非法或 >512 长度返回空；`parseBridgeEpisodeReference` 路径/同源/`s`/`v`/`l`/`e` 校验；`bridgeApiSites` 在未部署、`enabled=false`、`configId` 不一致、熔断打开时返回空；`getBridgeSites` 校验 `playback` 需 `autoRecovery` 与用户 `enabledApis` 授权；`getBridgeDetail` 选最多集线路、按 `order` 排序、仅输出 `/api/tvbox/episode` 引用、非 `http(s)` 海报置空；`searchBridge` 按标题匹配度只对前 3 条拉详情、丢弃失败详情、`includeUnplayable`、缓存命中与超时负缓存；`searchFromApi` 错误返回 `[]` 且 `overloaded` 触发 `onLocalOverload`。 |
| `playback-cache`  |      4 | 拒绝私网 IP、带凭据 URL、未知 `type`、非 `Referer` 头（忽略 `User-Agent`）、`file` + `Referer`；TTL 取上游过期减 30 秒（上限 5 分钟，未知 60 秒，已过期返回失败）；按用户隔离缓存、同键并发合并、`refresh=true` 强制刷新、首调用方取消不影响次调用方；无 `.m3u8` 后缀追加 `#.m3u8` 且 `isLikelyHlsUrl` 对直连与 `buildFilterProxyUrl` 均返回 `true`、`scope` 为 32 位哈希且不含用户名与 `source` 字段。                                                                                                                                                                                                       |
| `routes`          |      6 | `/api/playback/resolve` 失败返回 502/`playbackUrl: ""`/`no-store`，带 `Referer` 的 HLS 即使关闭广告过滤仍走签名代理；`/api/playback/probe` 返回 `failureKind: 'resolver'` 且透传 `refresh=1`；`/api/tvbox/episode` 401/400/502/302 及代理 `Location`；`/api/admin/tvbox/bridge` 站长/跨站/本地模式 403、未配置 409、仅保存可用且已勾选站点并绑定远端 `revision`；`/api/search` 与 `/api/search/ws` 将 Bridge 置于 CMS 前 N 之外、`playback=1` 首轮不含 Bridge、仅开 `autoRecovery` 后在续搜末尾加入、成人过滤生效；`findApiSite` 找到已批准 Bridge 站点且 `/api/detail` 接受 `b` 开头编码 ID。                |

### 验证命令与真实结果

| 验证项                                | 验证类别                       | 命令与实际结果                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 单元与模拟网络（Jest）                | 单元 / 模拟网络                | `node_modules/.bin/jest __tests__/tvbox-bridge.test.js --runInBand`：1 套 24 例全部通过（1.984s）。                                                                                                                                                                                                                                                                                                        |
| 后台健康与站点审批                    | 本地模拟 Bridge                | 隔离 Redis（`127.0.0.1:46380`）+ standalone（`127.0.0.1:43130`）+ `scripts/fixtures/tvbox-bridge-mock.cjs`（`127.0.0.1:18080`，媒体为 `http://203.0.113.3:8000/index.m3u8`）：`GET /api/admin/tvbox/bridge` 返回 `health={ready:true,version:"mock-1"}`，`login-site` 原因 `需要账号授权` 且 `/admin` 界面复选框为 `disabled`；勾选 `demo` 并启用后保存，分配 `bridge_93fe8027006565af`（`revision: 1`）。 |
| 搜索、详情、`slow` 与 `late`          | 本地模拟 Bridge                | `GET /api/search?q=测试` 返回 `id=bL3ZvZC8xLmh0bWw`；`/api/detail` 返回 3 条 `/api/tvbox/episode` 引用；`?q=slow` 在 `6015ms` 结束，CMS 结果（`local-cms-mock`）不受影响；`?q=late` 在客户端 1.5s 离开后 10s 才响应的迟到结果未写入页面。                                                                                                                                                                  |
| `ep-1` 解码与播放记录                 | 本地模拟 Bridge + 本地真实 HLS | `/api/playback/resolve` 返回 `http://203.0.113.3:8000/index.m3u8`（`hls`）；Chromium `/play` 实播解码 `320×180`，`currentTime` `0.319s→1.525s`、有效帧 `16→46`；`/api/playrecords` 写入键 `bridge_93fe8027006565af+bL3ZvZC8xLmh0bWw`（`index=1, play_time=1`），非签名 URL。                                                                                                                               |
| `expired`/`login` 与 `autoRecovery`   | 本地模拟 Bridge                | `expired` 返回 502（`Bridge 返回的媒体地址已过期`、`playbackUrl:""`）；`login` 返回 502（`Bridge 解析失败（auth-required）`、`playbackUrl:""`）；`/api/search/ws?playback=1&expand=1` 在 `autoRecovery=false` 时不含 Bridge，开启后包含 Bridge 且受原有截止时间约束。                                                                                                                                      |
| 停服熔断与 30 秒恢复                  | 本地模拟 Bridge                | 停掉模拟 Bridge 并触发 3 次失败后熔断打开，期间搜索 `tripSearchMs=2514ms` 跳过 Bridge 且 CMS 正常；重启模拟服务等待 30.5s 后恢复返回 `bridge_93fe8027006565af`。                                                                                                                                                                                                                                           |
| `revision=2` 失效与 409 不熔断        | 本地模拟 Bridge                | 将模拟服务 `revision` 改为 `2` 后，后台读取到 `saved.revision=1`、`remote.revision=2`；连续 4 次搜索触发 409 `revision-mismatch` 后再次读取 `/api/admin/tvbox/bridge` 无 `remoteError`，确认 409 未打开熔断。                                                                                                                                                                                              |
| OrionTV 风格直连 `/api/tvbox/episode` | 本地模拟 Bridge + 本地真实 HLS | 不经过 `resolve` 直接请求 `/api/tvbox/episode`，返回 `302` 且 `Location` 指向 `/api/proxy/m3u8-filter?...`，跟随跳转返回 `200` 与 `7603` 字节 `#EXTM3U` 清单。                                                                                                                                                                                                                                             |
| 三种部署模式对照                      | 本地模拟 Bridge / 本地 HLS     | 未部署 Bridge（`TVBOX_BRIDGE_URL` 未设）：`configured=false`，CMS 搜索正常、`bridgeHits=0`；已部署但 `enabled=false`：CMS 搜索正常、`bridgeHitsDuringSearch=0`；已启用：见上。前两种模式行为与 P1A 一致。                                                                                                                                                                                                  |
| `verify-playback-recovery.cjs` 回归   | 本地真实 HLS                   | 以 `NEXT_PUBLIC_AUTH_MODE=public` 对 35 秒本地 HLS fixture 运行全组 10 场景：`next`、`rapid`、`history`、`slow`、`manual`、`auto`、`burst`、`zero`、`failure` 全部一次通过；`late` 在整组连跑时遇到一次既有双重回跳超时后，单独复跑 `node scripts/verify-playback-recovery.cjs late` 通过（`playing 1.257→1.767s`，帧数 `41→53`，`confirmed 2453 ms`，`play_time=1 / total_time=35`）。                    |
| `verify-tvbox-trial.cjs` 回归         | 本地真实 HLS                   | 对隔离 Redis 与 `http://203.0.113.1:8001/subscription.json` 运行：停滞集数失败无证据，真实 HLS 解码 `320×180`（`1.019s→1.659s`、帧数 `29→45`、`observedMs=5704`、`decodedFrames=108`、`historyWrites=0`），两轮健康复核后显式晋升通过。                                                                                                                                                                    |
| 第三方真实影视源与真实插件            | 第三方真实源                   | **未验证**。未接入真实插件运行时，未对饭太硬、摸鱼儿或外部影视源执行真实拉流与起播。                                                                                                                                                                                                                                                                                                                       |

### 缺陷与修复记录

- 本轮 P1B 源码未发现阻断性实现缺陷，未修改生产源码（仅新增 `__tests__/tvbox-bridge.test.js` 并在本文追加验收记录）。
- 验证 `verify-playback-recovery.cjs` 整组连跑时，`late` 场景复现了第二轮验收文档已记录的既有偶发双重回跳，单独复跑 `late` 稳定通过。

### 已知缺口现状核对（仅记录现状，未修改）

1. **签名被拒后的自动单次刷新未接入探测重试**：`src/app/api/playback/probe/route.ts` 仅在显式传入 `refresh=1` 时向 `resolveBridgeEpisode` 透传刷新，未在分片/清单返回 403 等签名拒绝时自动触发单次刷新重试。
2. **不支持凭据受限媒体句柄及 MP4 Referer/Range 代理**：`src/lib/tvbox/playback-cache.ts` 拒绝 `file` 类型携带 `Referer`（返回 `unsupported-headers`），且仅 `m3u8-filter` 代理支持 `Referer`。
3. **浏览器可能拿到签名 URL**：`/api/playback/resolve` 与 `/api/tvbox/episode` 在直连或经 `buildFilterProxyUrl` 包装后会将上游签名 URL 或代理签名参数交付给客户端。
4. **站点健康状态仅存单进程内存**：`bridgeStageSnapshot` 与熔断器状态保存在 `globalThis.decotvBridgeStages` 和 `globalThis.decotvTvboxBridge` 进程内存中，多副本间不共享。
5. **`#.m3u8` 片段提示对 `m3u8-filter` 代理与相对路径的影响**：`playback-cache.ts` 对无 `.m3u8` 后缀的 HLS 地址追加 `#.m3u8`，`buildFilterProxyUrl` 会对包含该片段的完整 `upstreamUrl` 签名且 `verifyM3U8ProxySignature` 可通过校验；但在 `src/lib/m3u8-url.ts` 的 `getBaseUrl` 中，若原路径不以 `.m3u8` 或 `/` 结尾（即使带 `#.m3u8` 片段），会向 `pathname` 末尾追加 `/`，可能改变相对分片路径的基准目录。

### 未验证范围与结论

- **未验证范围**：真实插件运行时（JAR/JS/Python）、饭太硬与摸鱼儿代表站搜索/详情/播放、真实 NAS 设备及 arm64/amd64 双架构容器隔离实测、真实弱网与多浏览器兼容性。
- **结论**：**P1B 独立审查 Go，生产 Bridge 维持 No-Go。** P1B 契约客户端、能力路由、短期播放缓存、路由与后台管理在单元/模拟网络、本地模拟 Bridge 与本地真实 HLS 回归中全部通过，且未破坏 P1A 与既有播放恢复行为；生产 Bridge 仍待真实插件运行时、插件摘要、容器隔离、双架构及代表站实播证据。

## P1B 第二轮集中修复（2026-12-13）

独立审查提出的 6 项 P1 与 4 项 P2 已在代码中修复，逐项文件、证据与风险见 [tvbox-bridge-final-review.md](tvbox-bridge-final-review.md)（复审材料，不代表复审通过）。本节之前的内容为历史记录，保留不改。

- 证据类别：单元/模拟网络、页面级模拟、适配层黑盒已执行；浏览器 + 模拟 Bridge + 本地 HLS 与真实插件**本轮未执行**，交由其他人测试。
- 回归：`tsc`、`lint:strict`、`git diff --check` 退出 0；`jest --runInBand` 64 套 606 例通过；适配层 13 项检查通过。
- 结论：**生产 Bridge 维持 No-Go。**
- 上文“已知缺口现状核对”第 1 项（签名被拒后自动单次刷新）已在第二轮修复，仅有页面级模拟证据（B04–B06）。

## P1B 第三轮针对性修复验证（2026-12-13）

针对第二轮独立复审的 6 项 P1 与 5 项 P2 完成修复并补充回归，完整对照见 [tvbox-bridge-final-review.md](tvbox-bridge-final-review.md) 第三轮章节（提交复审材料，不代表独立复审通过）。

| 验证项                                                                                                                   | 证据类别                     | 实际结果                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------ | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `node_modules/.bin/tsc --noEmit -p .`                                                                                    | 静态检查                     | 退出 0                                                                                                                       |
| `node_modules/.bin/eslint --max-warnings=0 src`                                                                          | 静态检查                     | 退出 0（0 错误、0 警告）                                                                                                     |
| `node_modules/.bin/jest --runInBand --silent --modulePathIgnorePatterns='/.next/'`                                       | 单元 / 模拟网络 / 页面级模拟 | 64 套、623 例通过（56.117 s；含 `__tests__/tvbox-bridge.test.js` 45 例与 `__tests__/tvbox-bridge-playback.test.js` B01–B16） |
| `node scripts/verify-tvbox-bridge-meow.mjs`                                                                              | 适配层黑盒                   | 13 项检查通过（含实际插件文件摘要核验与无扩展名嗅探出网边界）                                                                |
| `DOCKER_BUILD=1 node_modules/.bin/next build`                                                                            | 生产构建                     | 退出 0（未污染 `public/VERSION.txt` 与 `public/version.json`）                                                               |
| `git diff --check`                                                                                                       | 静态检查                     | 退出 0                                                                                                                       |
| 真实 Chromium 浏览器验收（`verify-tvbox-bridge-playback.cjs`、`verify-playback-recovery.cjs`、`verify-tvbox-trial.cjs`） | 浏览器真实解码               | **未验证**（留待后续独立验收执行）                                                                                           |
| 真实 Meow 插件容器 / 饭太硬真实源 / ARM64 / NAS / 弱网                                                                   | 真实第三方源与实机           | **未验证**（**生产 Bridge 维持 No-Go**）                                                                                     |

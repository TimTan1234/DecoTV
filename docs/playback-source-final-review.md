# DecoTV 播放调度第三轮独立审查交接

## 实现与证据

下面的页面测试挂载真实 `PlayPage` 和 `EpisodeSelector`，使用受控 fetch、HLS 事件和带播放位置的模拟播放器。T09 直接挂载 Hook，并通过 React rerender 驱动真实的集数和 generation 变化。

| 项目              | 修改文件、实际入口                                                                                                                           | 修复前表现与本轮结果                                                                                                                                                                                  | 验收断言                                                                                                                                               |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P0-1 新线路换源   | `useSourceProbing.ts` 的自动恢复循环和 `tryTarget` → `page.tsx` 的 `handleSourceChange`                                                      | 旧回调可能查不到刚发现的 C。执行器接收完整资源和已验证集索引，返回成功、拒绝、取消或失败，由事务决定是否继续。                                                                                        | T05/T06/T10 从 A/B 开始，断言播放器实际收到 C 的地址及恢复提示。                                                                                       |
| P0-2 硬截止       | `playback-session.ts` 的 `RecoveryTransaction`，`useSourceProbing.ts` 的 `validateTarget`、`tryTarget`、`finish`，`hls-config.ts` 的代理回退 | 单次 await 可能拖过整个预算。独立计时器先于超时任务收尾，取消事务拥有的搜索和验证，目标起播只有原预算内的时间。                                                                                       | T07/T18 十条慢线路和同时报错在第 18,000ms 显示终态，未完成探测 signal 被中止。T11 重复触发代理回退后仍按期更换目标。另测搜索永不响应。                 |
| P0-3 增量恢复     | `useSourceProbing.ts` 的 `searchListeners` 和双路 `validateTarget`，`api/search/ws/route.ts` 的站点结果流                                    | 恢复会等待整批搜索或被单条慢探测阻塞。增量结果直接参加位置验证，首个通过的候选即可尝试播放。服务端在站点结果发出后计完成数，流关闭中止下游请求。                                                      | T05/T06/T10 C 在 500ms 进入页面，晚 20 秒的 D 和挂起的 B 不阻塞，确认 C 后取消 B 的验证。                                                              |
| P0-4 旧任务隔离   | `page.tsx` 的 `beginIntent`，`useSourceProbing.ts` 的 `probePlaybackSource`、`ownsPublishedMedia` 和 `closeRecovery`                         | 同一集索引重复出现会让旧浏览器测速回写，旧事件可能在切集间隙触发恢复。异步回写检查递增 generation 和当前事务，播放器事件检查已提交的媒体归属。                                                        | T03 手动 B 胜过旧优选；T08/T17 网络错误与手动换源、切集并发后 B 第二集继续推进；T09 挂起的第 1 集测速在 1→2→1 后返回，证据表仍为空，随后仅新任务写入。 |
| P0-5 播放意图     | `page.tsx` 的 `beginIntent` 和初始化、选集、自动下一集入口，`useSourceProbing.ts` 的 URL 提交 effect 和 `preferBestSource`                   | 切集可先提交旧线路后重新优选。首播、续播和切集使用同一选源及地址提交入口；手动、指定源和私有媒体库保留选择；恢复目标由事务提交。                                                                      | T01 点击下一集后 A 第二集验证失败，播放器收到 B 第二集；T02 关闭优选保留 A；T03 手动 B 后迟到的 A 不能覆盖；初始优选测试检查只向播放器发布胜出线路。   |
| P0-6 搜索目标剧集 | `page.tsx` 的 `initAll`，`useSourceProbing.ts` 的 `candidatesForEpisode`，`episode-match.ts` 的 `matchEpisode`                               | 搜到影片就可能提前停止，即使缺当前集或地址为空。根据实际播放地址、标题与剧集身份决定是否扩大；验证阶段比较可用时长。                                                                                  | T04 首轮影片只有第 1 集，页面扩大搜索并提交 C 第二集；T12 继续后台补搜时沿用预算。异名、特殊集号和不同剪辑版本仍需现场抽样。                           |
| P0-7 成功确认     | `page.tsx` 的 `handlePlayerCanPlay`、`handlePlayerPlaying`，`useSourceProbing.ts` 的 `tryTarget`                                             | 清单、分片缓冲或切换请求可以提前释放锁。当前目标须实际播放、对齐位置并继续推进；有帧统计时还需视频有效帧增加。暂停或无法自动播放的目标会受起播预算限制。                                              | T10 仅缓冲和仅时间推进均无提示；视频帧增加后确认。T11 首目标不起播，第二目标恢复。                                                                     |
| P1-1 统一搜索预算 | `PlaybackSearchBudget`、页面初始化、`searchMoreSources`、搜索流路由                                                                          | 首轮、初始化扩大和 Hook 补源可能各自消耗额度。共享首轮计数、继续 offset 和已派发的站点及 API 标识。手动搜索突破质量暂停。                                                                             | T12 首轮 10 站，加上 9 批共 50 站，实际请求 offset 无重复；T13 点击页面搜索按钮后从 offset 6 继续。                                                    |
| P1-2 可靠备用     | `useSourceProbing.ts` 的 `assessLine`、`reliableBackupKeys`、`sourceCounts`，`EpisodeSelector.tsx` 的统计                                    | 界面与调度分别按不同口径判定。共用剧集、位置、时长、证据时间、指纹、冷却及吞吐门槛。紧急验证可接受媒体可播证据，日常可靠备用还需持续质量证据。                                                        | T16 页面保留一条共用指纹代表，排除未知和冷却，证据过期后备用数变为 0。                                                                                 |
| P1-3 实际媒体遥测 | `page.tsx` 的 HLS `FRAG_LOADED` / `ERROR`，`useSourceProbing.ts` 的实际播放采样，`source-ranking.ts` 的质量评估                              | 静态质量字段缺少实播输入。最多保留 24 条近期分片、31 条播放采样，采集分片负载和耗时、吞吐与低分位、失败率、码率、缓冲趋势、倍速、推进及卡顿；结果写入当前线路证据，供补源、评分和反复卡顿的恢复决策。 | T14/T15 模拟真实 HLS 回调，诊断显示 128 KiB/s，1080p A 降级，短波动时保留 A，持续反复卡顿后切到 720p B。                                               |
| P1-4 时间参数     | `PLAYBACK_SEARCH_DEFAULTS` → 首轮搜索及 `preferBestSource`、播放器 startup watchdog、`tryTarget`、事务独立计时器                             | 4000ms 用于首轮聚合及优选等待，7000ms 用于有可靠备用的早期起播判断及恢复目标起播上限，12000ms 为普通播放器起播 watchdog 最晚判断，18000ms 为紧急恢复总截止及缺集搜索上限。                            | T07、T11 和挂起搜索覆盖恢复时间边界；普通起播计时仍需真实浏览器覆盖更完整的就绪状态。                                                                  |
| P2 诊断           | `page.tsx` 播放诊断和错误页，`useSourceProbing.ts` 的质量、搜索及事务状态                                                                    | 当前页显示会话、首播选择路径、已搜索站点、已发现/验证/独立/流畅/可靠备用、吞吐、缓冲、卡顿、补搜原因、目标阶段、失败原因、恢复耗时与位置偏差。诊断只保留当前快照。                                    | T07/T18 终态、T12 站点数量、T14/T15 吞吐和质量数量、T16 备用数量均从实际页面读取。                                                                     |

## 尚需独立审查

- 本地浏览器覆盖单例 HLS 错误恢复。原生 HLS、各浏览器自动播放限制、有音频但无法解码画面、真实代理回退及丢帧统计兼容性仍需验证。
- 缺集匹配依赖资源站提供的季集标题和时长。跨站命名不一致、片头片尾差异和合播集仍需用真实数据抽样。
- 普通起播 4/7/12 秒的首帧分位数、恢复位置误差分布、弱网流量和资源消耗、NAS 并发、投屏均待验证。
- 搜索计数表示服务端已派发的站点，提前取消时这些请求可能尚未全部返回。旧的非流式兜底按首轮额度保守计数。
- 自动恢复持有 `RecoveryTransaction`，沿用当前集 generation。初始、续播、切集、自动下一集和手动选择通过页面意图递增 generation。

## Jest 用例名称

[`playback-page-recovery.test.js`](../__tests__/playback-page-recovery.test.js)

- `T01 clicking next publishes B episode two after validating A and B`
- `T02 clicking next with optimization disabled keeps the selected source`
- `T04 expands a matching title whose first round lacks the requested episode`
- `T05/T06/T10 streams C into a page with only A and B and confirms only after video advances`
- `T07/T18 ten slow candidates and simultaneous fatal events terminate by the original 18-second deadline`
- `T03 a manual B selection wins over delayed episode preference`
- `T08/T17 manual selection and a fast episode change cancel the original search and its error`
- `T11 startup timeout on B tries C and repeated proxy fallback cannot renew the original deadline`
- `a search that never responds leaves no recovery overlay after the 18-second deadline`
- `T12 initialization expansion and background search consume a single 60-site budget`
- `T13 the page search button continues past a quality pause`
- `T16 the page counts a shared fingerprint once and excludes unknown, cooling and expired evidence`
- `T14/T15 live main-fragment telemetry and recurrent stalls switch 1080p A to sustainable 720p B`
- `initial preference publishes only the verified winner to the player`
- `T18 exhausted failed candidates stop loading before the emergency deadline`
- `T04 a late first-round target episode supersedes a hung expansion`
- `a legacy direct retry retains media ownership for the next HLS fatal event`

[`source-probing.test.js`](../__tests__/source-probing.test.js)

- `T09 an old browser measurement cannot write back after a 1→2→1 Hook rerender`

## 第四轮独立复核交接（2026-12-12）

**审查状态** 四项均在修复前观测到失败。当前本地检查通过，交独立审查者复核。保留上方第三轮证据。下方定位采用本次工作区行号和函数名。

### 代码与测试索引

| 编号 | 实际调用入口 | 修复前与修复后断言 |
| --- | --- | --- |
| P0-1 已复现 | [page.tsx](../src/app/play/page.tsx) 约 297–327、549、604、1340、1464 行的 resetProgress、getPlaybackPosition、handleEpisodeChange、handleSourceChange、初始化与 canplay。[useSourceProbing.ts](../src/hooks/play/useSourceProbing.ts) 1490、1915 行的 preferBestSource 和 latestSwitch | T19–T22。旧播放器 1200/1800 被读取，片尾被夹到 1795。现在新集不 seek，3000→1800 时长差不阻塞，手动同集保留 1100。 |
| P0-2 已复现 | [useSourceProbing.ts](../src/hooks/play/useSourceProbing.ts) 508–546、1936、2975 行的发布序号和归属。[page.tsx](../src/app/play/page.tsx) 783、1438、1567、1737、2220 行的 ownsCurrentMedia、媒体事件、HLS 绑定和播放器 key。[DecoPlayer.tsx](../src/components/player/DecoPlayer.tsx) 116、520、609–624 行及 [types.ts](../src/components/player/types.ts) 的事件转发。[usePlayPersistence.ts](../src/hooks/play/usePlayPersistence.ts) 118、193、270 行的保存与生命周期 | T23–T26。原错误写入 A/id/2/900/1800，隐藏和关闭时重复。现在旧周期失效，新周期实际就绪后能写正确索引。 |
| P1-1 已复现 | [page.tsx](../src/app/play/page.tsx) 的 checkpoint、seekTarget、handlePlayerSeeked、handlePlayerTimeUpdate。[playback-session.ts](../src/lib/player/playback-session.ts) 的 RecoveryTransaction。[useSourceProbing.ts](../src/hooks/play/useSourceProbing.ts) 1993、2618、2693、2816 行的直连重试、事务创建、tryTarget、validateTarget | T27–T30。历史 900 原先变成事务 0。现在检查请求、事务、实际 seek、画面推进确认和最终写入。B 失败不改变 C 的映射基准。 |
| P1-2 已复现 | [useSourceProbing.ts](../src/hooks/play/useSourceProbing.ts) 的 searchMoreSources、searchListeners、validateTarget、2849 行起的 initialKeys、priority 和 pending 循环 | T31–T35。原先两个慢候选阻止启动扩搜。现在 0ms 扩搜，500ms 到达的 X 在 5000ms 获得验证，5500ms 确认。全部挂起仍在 18000ms 结束。 |

[修复报告](playback-source-fix-report.md) 逐项记录根因、修改与风险。[验收报告](playback-source-acceptance-report.md) 逐项记录结果、真实浏览器数据和复跑环境。原有 [episode-match.ts](../src/lib/player/episode-match.ts) 的匹配、时长拒绝及位置映射，以及 [hls-config.ts](../src/lib/player/hls-config.ts) 的直连失败回调均沿用。未更改正式或候选源池配置。

### 可重复验证入口

在仓库根目录运行。页面用例挂载实际播放页，使用数据库边界 spy 获取完整保存参数。第三轮 T09 使用独立 Hook 重渲染。

```bash
node_modules/.bin/jest --runInBand --silent __tests__/playback-page-recovery.test.js __tests__/source-probing.test.js
node_modules/.bin/jest --runInBand --silent __tests__/playback-page-recovery.test.js -t 'T19|T2[0-9]|T3[0-5]'
node_modules/.bin/jest --runInBand --silent
npm run typecheck
npm run lint:strict
git diff --check
```

[页面套件](../__tests__/playback-page-recovery.test.js) 的 it.each 将 %s 替换为编号或边界条件。对应名称如下。

- T19、T20、T21 行 676，`new episode preference starts at zero without old duration`。
- T22 行 700，`history and same-episode manual switch seek to the intended time`。
- T23、T26 行 718，`pending preference rejects old progress and lifecycle writes`。
- T24、T25 行 744，`late callbacks from a previous player cannot save or advance`。
- T27–T30 行 792，`recovery preserves the intended episode position through startup`。
- T31–T35 行 849，`saturated validation slots and incremental emergency search`。
- T27/T29 行 970，`%s respects the last valid playback intent`，分别验证 unaligned、reload、seek、zero。
- T28 行 1006，`failed mapped B cannot replace the historical timebase for C`。

首次红灯运行 13 例失败。复测全项目 56 套件 461 例通过，类型、严格 Lint 和 diff 空白检查通过。[本地浏览器脚本](../scripts/verify-playback-recovery.cjs) 的 next、rapid、history、slow 四个场景均通过。诊断记录 history 为 2899ms，slow 为 7061ms。以上为本地实测，不外推线上延迟。

### 独立审查建议与未验证范围

1. 重点检查播放器实例重建对全屏、网页全屏、画中画、投屏、移动端唤醒锁和自动播放许可的影响。这些状态可能随实例重建而丢失。本轮仅验证桌面 Chromium 允许自动播放的情况。
2. 旧节点事件为主动派发，网络和媒体响应可控。原生 HLS、真实代理回退、私有媒体音轨及最终远端进度落库尚未实测。T26 覆盖 beforeunload 和 visibilitychange，不保证强制关闭进程时异步写入完成。
3. 两槽无抢占。X 可能等待一个验证窗口，已在起播的其他目标还会占用事务预算。未对真实弱网、大量同时到达的新候选和媒体带宽做分布测量。生产环境、NAS 和源池未操作。

## 第五轮独立复核交接（2026-12-12 至 2026-12-13）

**P1 已实际复现，修复待独立裁定。** 第四轮独立复核已通过的核心能力继续保留。第五轮基线使用本轮动手前的工作区 src 快照，包含其他 Agent 尚未提交的修改。Git HEAD 不代表这份基线。

### 复核入口

1. 从 [DecoPlayer.seekByUser](../src/components/player/DecoPlayer.tsx#L272) 和 [onUserSeek](../src/components/player/types.ts#L117) 查到 [PlayerContext](../src/components/player/PlayerContext.tsx)、[进度条](../src/components/player/PlayerControls.tsx)、[手势](../src/components/player/PlayerGestures.tsx) 和 [跳过片头按钮](../src/components/player/PlayerOverlays.tsx)。确认页面续播走 imperative handle，程序事件不创建用户意图。
2. 检查 [PlayPage.handleUserSeek、completeAlignment、handlePlayerSeeked、handlePlayerTimeUpdate](../src/app/play/page.tsx#L1557)，并对照 getPlaybackPosition、handleSourceChange、handlePlayerPlaying、handlePlayerCanPlay。核对旧实例、临时零、主动零、暂停与重复 canplay。保存仍经过 [usePlayPersistence.saveCurrentPlayProgress](../src/hooks/play/usePlayPersistence.ts#L118) 与页面传入的归属检查。
3. 检查 [RecoveryTransaction](../src/lib/player/playback-session.ts#L218)、[tryTarget](../src/hooks/play/useSourceProbing.ts#L2693)、[验证与旧样本处理](../src/hooks/play/useSourceProbing.ts#L2829)。activeTarget.position 表示上次验证位置。正在起播的 B 接受用户干预后，有效目标优先读取 userSeek，原始位置仍用于复核。比较采样基线、帧增长和事务截止。B 失败后 C 必须按新位置复验，旧 C 样本不能直接触发换源。
4. [页面测试](../__tests__/playback-page-recovery.test.js#L1101) 的 duringResume 驱动真实播放页与控件。按编号过滤，T36 覆盖普通拖动和暂停，T37 覆盖帧增长、键盘与旧采样，T38 覆盖零秒前后故障，T39 覆盖乱序与计时，T40 覆盖复验和映射，T41 覆盖三种程序定位及无意图归零，T42 覆盖换源和切集。T09 仍在 [Hook 套件](../__tests__/source-probing.test.js#L320)。

```bash
node_modules/.bin/jest --runInBand --silent __tests__/playback-page-recovery.test.js -t 'T3[6-9]|T4[0-2]'
node_modules/.bin/jest --runInBand --silent __tests__/playback-page-recovery.test.js __tests__/source-probing.test.js -t 'T(0[1-9]|[12][0-9]|3[0-5])'
node_modules/.bin/jest --runInBand --silent
npm run typecheck
npm run lint:strict
git diff --check
# 依照验收报告第四轮启动本地服务并设置浏览器与 HLS 路径
node scripts/verify-playback-recovery.cjs manual auto burst zero failure
```

### 证据与裁定范围

旧代码首批 16 例中 12 例失败，包括 B 已推进仍在 7000ms 切到 C、手动定位后零写入、跳跃误算为推进及旧位置无需复验即被复用。另补 T38 窗口时长与两例实际回跳回归，修复后新增 19 例通过。完整 Jest 56 套件 480 例通过，TypeScript、严格 Lint 和 diff 检查通过。参见 [修复记录](playback-source-fix-report.md) 和 [验收数据](playback-source-acceptance-report.md)。

### 浏览器交接与保留风险

[浏览器脚本](../scripts/verify-playback-recovery.cjs) 的 manual、auto、burst、zero、failure 五场景均通过。自动恢复沿用原遮罩，鼠标拖动实测限手动换源，其余使用进度条原生键盘输入。另运行 `node scripts/verify-playback-recovery.cjs late`，将旧自动位置一次性重放到已经接受 Home 输入的视频。观察到实际 seeked 12→0.003 秒，B 继续推进并在 3429ms 确认，窗口上限 32.1065 秒时仍保存 35 秒总时长。独立复核可对照 page.tsx 中的 interruptedResume、handlePlayerSeeked 与 usePlayPersistence.ts 中的 mediaDuration。实测数据及早期异常均见验收报告。

本轮只纠正一次启动阶段的旧自动位置重写，未验证底层反复改写、系统级媒体控制、真机触屏、原生 HLS、远程存储及生产网络。没有处理双验证槽饱和时新增候选的等待，也未处理播放器重建的全屏、画中画与投屏兼容性。两项 P2 保留。未执行提交、推送、镜像构建或部署。建议独立审查者确认上述边界，并在提交时包含尚未跟踪的测试、会话文件、脚本及报告。

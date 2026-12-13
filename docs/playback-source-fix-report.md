# 播放调度第三轮缺陷修复报告

本轮继续保留前两轮的按需流式补源、测速队列、当前集媒体验证和候选源资格判断。修改集中于播放链路、搜索流生命周期和实际媒体证据。

| 缺陷                               | 修复与运行入口                                                                                   | 验收                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| 新增资源无法实际切换               | `tryTarget` 直接提交验证过的完整资源及集索引。页面返回明确结果，事务可以继续下一目标。           | T05/T06 在真实页面状态观察 C 地址。                                    |
| 内层异步工作超过恢复时间           | 同一个恢复事务控制候选验证、扩搜、地址解析和目标起播。截止计时独立结束，取消所有归该事务的请求。 | T07、T11、T18 和挂起搜索用例覆盖。                                     |
| 搜索整批结束才开始恢复             | 按 SSE 增量通知恢复循环；当前位置验证有两个并发槽。慢 B 保持挂起时，C 可立即验证。               | T06 的 C 在 500ms 到达，20 秒才返回的 D 不阻塞。                       |
| 老任务跨集回写或清锁               | 提交、测速、恢复和事件处理根据 generation 与已发布媒体检查归属。旧事务不能清理新事务。           | T03、T08、T09、T17。                                                   |
| 自动优选重复提交，或覆盖手动选源   | 页面创建播放意图，Hook 统一执行优选和提交。恢复目标维持事务所有权。                              | T01、T02、T03，另测有优选标志的首播。                                  |
| 搜到标题但没有有效集也停止         | 初始化和剧集变更用实际剧集及 URL 判断是否扩大。首轮晚到结果可结束正在等待的初始化补搜。          | T04 覆盖补搜取得当前集及首轮晚到当前集。                               |
| 分片缓冲就释放恢复锁               | 播放器进入 playing 后需对齐并推进；支持帧统计的窗口还检查有效帧增加。                            | T10 的缓冲、只推进时间和视频帧推进依次验证；T11 第一目标不起播后继续。 |
| 搜索资源重复消耗，可靠备用口径不一 | 首轮、初始化扩大和后台、手动补源共享预算及去重标识。统一备用判断用于调度和面板。                 | T12、T13、T16。                                                        |
| 质量模型缺少真实播放器采样         | HLS 和定时播放活动写入有界质量证据；以持续差表现触发验证及换源。                                 | T14/T15 观察诊断吞吐、播放证据降级和 B 地址。                          |
| 终态或诊断不可见                   | 恢复成功和最终错误分别记录阶段、耗时和进度偏差；错误页可看到失败原因。                           | T07/T18 检查错误终态、加载退出和超时取消。                             |

待验证的指标和当前测试边界见 [最终审查](playback-source-final-review.md)。正式源池和候选源池治理配置未修改。本轮未提交 Git、推送镜像或部署 NAS。

## 第四轮专项修复（2026-12-12）

首次修复前运行页面套件，34 例中 13 例失败，21 例通过。下述四个问题均复现。测试文件为 `__tests__/playback-page-recovery.test.js`，每个编号都可用 Jest 的 `-t` 过滤。新增边界用例与复核步骤见 [第四轮审查交接](playback-source-final-review.md)。

### P0-1 切集优选继承旧集位置

- **复现** T19 点击下一集后 seek 到 1200 秒。T20 自动下一集继承 1800 秒，受尾部保护调整为 1795 秒。T21 旧时长 3000 秒、新时长 1800 秒，虽发布 B 第二集地址，却未完成起播后的新进度写入。不能仅凭地址判定通过。
- **根因** `preferBestSource` 已按新集位置验证，但 URL 提交 effect 给 `latestSwitch` 的位置是 undefined。`handleSourceChange` 又从仍挂载的播放器取时间和时长。错误时长可在探测结果可用时触发早期拒绝，或在 canplay 时触发拒绝。T21 实际观察到后者对应的起播失败，未单独复现早期拒绝。
- **修改** `src/hooks/play/useSourceProbing.ts` 的提交 effect 传入目标位置，保留显式 0。`src/app/play/page.tsx` 的初始化、`handleEpisodeChange` 和 `resetProgress` 设定位置和时长，`handleSourceChange` 分别读取意图、同集进度或恢复事务。`compatibleDuration` 和 `mapResumePosition` 的算法不变。
- **复测** T19–T21 无旧位置 seek，起点 0，推进后写入 B/id/2/2/1800。T22 历史定位 900，再同集手动换源定位 1100。真实异版片头及合播集仍待抽样。

### P0-2 旧媒体事件污染记录

- **复现** T23 旧 timeupdate 写入 A/id/2/900/1800。T26 再触发隐藏和关闭，共出现三次错误写入。T24 回到第一集后旧周期仍能写入 900。T25 新 URL 发布后旧事件也能保存。
- **根因** timeupdate 能自行打开保存开关，持久化只读最新索引。相同 URL 和 `DecoPlayer.latest.current` 使旧事件可能进入新回调。HLS 回调也通过最新处理器转发。
- **修改** `useSourceProbing.ts` 的 `publication`、`ownsMediaCycle` 和 `publishPrivateAudio` 标记实际加载周期。`page.tsx` 按发布序号与代理分支设置播放器 key，`ownsCurrentMedia` 在媒体事件、HLS 转发前、自动下一集及延迟跳片尾时核实归属。`src/components/player/DecoPlayer.tsx` 和同目录 `types.ts` 传递代理模式和 seeked。`src/hooks/play/usePlayPersistence.ts` 的 `saveCurrentPlayProgress`、`reportPrivateLibraryProgress` 检查归属和进度就绪。切集前仍先保存旧集。
- **复测** T23–T26 只允许切集前保存 A/id/1/900/1800。迟到事件零写入，未额外跳集或启动恢复，当前媒体随后可保存。浏览器对已脱离文档的视频节点人工派发迟到事件。全屏、投屏与私有音轨切换仍需实机验证。

### P1-1 历史 seek 未完成时起播失败

- **复现** T27、T28 初始历史 900，A 在 canplay 前失败，事务原始位置却是 0。
- **根因** 事务直接取播放器瞬时值并覆盖未消费的续播位置。设置 currentTime 后到实际对齐前，也不能把尚未稳定的值当成有效进度。
- **修改** `page.tsx` 的 `getPlaybackPosition`、`handlePlayerCanPlay`、`handlePlayerPlaying`、`handlePlayerSeeked`、`handlePlayerTimeUpdate` 跟踪待切换、未消费的续播、对齐目标和有效进度。完成拖动到零与临时归零分别处理。`src/lib/player/playback-session.ts` 的 `RecoveryTransaction` 增加原始时长。`useSourceProbing.ts` 的直连重试、恢复入口、`validateTarget`、`tryTarget` 使用同一原始基准。
- **复测** T27–T30 及补充用例覆盖首目标失败、超时后继续、手动拖动、尚未对齐、临时归零与切集。1800 秒历史的 900 秒分别映射到 B 的 800/1700 和 C 的 850/1750。未验证不同浏览器 seek 事件的全部顺序及真实剪辑差异。

### P1-2 双慢验证阻塞紧急补源

- **复现** T31–T33、T35 让后台请求在收到站点 start 前失败，待其退出后才触发恢复。B、C 已占槽，扩搜累计请求仍为 1，预期为 2。用临时 Hook 副本仅恢复旧的 `pending.size < 2` 条件复测，四例均在请求数断言失败。
- **根因** 搜索启动依赖验证队列容量，新增候选还可能排在旧队列末尾。
- **修改** `useSourceProbing.ts` 恢复循环独立判断 `searchStarted`、耗尽状态及现有控制器。按事务开始时的 `initialKeys` 区分新增候选，在明确的优先目标之后优先验证新候选。复用原 `searchListeners`、站点预算、去重和取消信号。保留原 5000ms 验证上限，不引入抢占或新增失败记录。
- **复测** T31–T35 覆盖两条与十条慢源、复用后台请求和 18000ms 终止。正常恢复的 X 在 5000ms 开始验证，5500ms 确认。新候选仍受现有验证槽和正在起播的目标限制。真实弱网响应分布待测。

## 第五轮 P1 用户主动定位与恢复目标冲突（2026-12-12 至 2026-12-13）

### 复现与根因

确认成立。先新增页面用例，再在隔离目录用第五轮修改前的 src 快照和首批测试文件复测。16 个用例中 12 个失败，4 个通过。通过的是三种程序定位的对照和切集后的旧事件隔离。旧版缺少用户目标字段，旧源事件测试中的字段断言也计入失败数，不能据此推断第四轮的媒体隔离失效。

- 进度条、方向键及手势与页面续播均写 Vidstack 的 currentTime。旧版页面只收到位置事件，尚未就绪时忽略 seeked，后续 timeupdate 仍检查与 900 秒的偏差。T36 在 300 秒完成定位，播放到 301 秒后暂停，B 的保存调用为 0 次。已触发 playing 但首次 timeupdate 前就暂停并拖动的变体也没有保存。
- 自动恢复按闭包里的原始位置判断对齐和后续候选。T37 方向键退到 895、推进到 896，7000ms 时错误收到 C 的地址。反向风险也已复现，已有 900 秒采样时直接跳到 902 会被当成播放推进。T39 连续定位后，超时切换的 C 仍用 900，预期为 120。T40 的探测只有 B/900、C/900，缺少 C/300。
- 在正常播放后，单独的归零 seeked 也不足以证明用户点击了从头播放。第四轮 T29 原有拖动与归零两种输入补上主动请求事件，保留全部原断言。T38、T41 增加真实控件输入和无操作归零的对照。

### 修改入口及修复后行为

1. `src/components/player/PlayerControls.tsx` 的 ProgressBar.onChange、`PlayerGestures.tsx` 的 endGesture、`PlayerOverlays.tsx` 的 SkipIntroChip 与 `DecoPlayer.tsx` 的方向键和 ResumeToast 走 seekByUser。`PlayerContext.tsx` 和 `types.ts` 声明内部动作及 onUserSeek 回调。先同步传递目标，再写播放器，撤下旧续播提示。程序设置 currentTime 没有该回调。
2. `src/app/play/page.tsx` 的 handleUserSeek 检查 ownsCurrentMedia、有效时长、范围及待切换版本兼容性。更新 checkpoint、seekTarget、pendingSwitch 的位置与时长，清除待消费的 resumeTimeRef，关闭 progressReadyRef。getPlaybackPosition 在对齐前保留请求，显式 0 有效。handlePlayerCanPlay 标记程序目标。handlePlayerPlaying 记录真实播放，handlePlayerSeeked 检查实例、原生 seeking 状态、事件与媒体及用户目标的距离。暂停时也能经 completeAlignment 完成已起播的定位。handlePlayerTimeUpdate 继续验证播放、时长与对齐，复用相同换源检查。沿用 usePlayPersistence 的归属、恢复锁、就绪与最短保存时间限制。
3. `src/lib/player/playback-session.ts` 的 RecoveryTransaction 新增可选 userSeek，每次操作产生新对象。原始位置与已验证目标保留作取证。`src/hooks/play/useSourceProbing.ts` 的 tryTarget 发现对象变化后重取时间和帧基线，仍要求目标归属、playing、可用画面、位置对齐、至少 0.75 秒推进及可用时的有效帧增长。validateTarget 捕获采样时的对象。恢复循环取出过期结果时在原槽按新位置复验，再交给 handleSourceChange 和原时长映射。旧验证结果不会直接用于切换。未重启 7000ms 或 18000ms 计时器。

新增测试在 `__tests__/playback-page-recovery.test.js` 和 `scripts/verify-playback-recovery.cjs`。逐项读数和边界见 [第五轮验收](playback-source-acceptance-report.md)。保留第四轮的两个 P2。没有修改自动跳片头、源质量规则或搜索策略。

### T38 定位到零后的总时长

首批测试通过后，Chromium 观察到标称 35 秒的点播在定位到零后偶发保存 total_time=32。复跑时，暂停前两次 video.duration 均为 35，实际记录为 B/fixture/1/1/32。当前安装的 Vidstack 在 `get duration()` 返回 seekableWindow，按 seekableEnd 减 seekableStart 计算。与媒体总时长可能不一致。最初异常没有在写入瞬间同时采集这两个值，无法还原该瞬间窗口的具体变化。

追加 T38 `a short Vidstack seekable window must not truncate the saved media duration after restart`。保留实际页面、控件及数据库调用。播放到 1 秒时让窗口为 1797、原生时长为 1800，修复前实际保存 B/id/1/1/1797。仅调整 `src/hooks/play/usePlayPersistence.ts` 的 saveCurrentPlayProgress，对普通点播优先使用当前 video 的有限有效总时长。缺失、异常或短于当前位置时沿用播放器时长。保留私有库路径和所有写入门槛。修复后断言为 B/id/1/1/1800。

### T38 真实回跳与迟到通知的区别

在并行运行本地检查时，额外一次 Chromium 样本出现 B 先 seeked 0.018、playing 0.022，随后又 seeking 12、seeked 12.051，再切 C。仅凭这串事件无法确定底层重写者。原先只拒绝迟到的事件参数，无法阻止底层媒体本身实际回到旧目标。为手动和自动各补一例，在 0.02 秒后模拟媒体真正跳回 900。纠偏前两例均得到 900，预期 0。

`page.tsx` 的 interruptedResume 仅在用户覆盖未完成的自动定位时记录原目标和最后一个用户目标。handlePlayerTimeUpdate 忽略旧目标附近先于 seeked 到达的远距离回跳。handlePlayerSeeked 校验媒体实值、事件值与被覆盖目标，三者吻合且偏离新目标时清除纠偏标记，重新应用一次用户位置并重取推进基线。正常推进后或 resetProgress 时清理标记。旧实例、位置不匹配的单独通知不会重发 seek。纠偏不延长事务，也不直接确认成功。

最终回归包含 T01–T35 与新增 19 例。Jest 56 套件、480 例通过，类型、严格 Lint 和 diff 检查通过。Chromium 五个业务场景与单独的 late 受控回跳均通过。详见 [验收报告](playback-source-acceptance-report.md)。

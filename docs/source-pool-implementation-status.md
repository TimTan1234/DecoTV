# 源池实现状态与验证记录

本轮在原有实现及112项回归基础上，针对独立验收发现的四个缺陷完成局部修复，未重写播放器、搜索或无关页面。原始失败证据保留在[source-pool-acceptance-report.md](source-pool-acceptance-report.md)，本轮根因、前后结果和验证详见[source-pool-fix-report.md](source-pool-fix-report.md)。下表“已完成”指代码与离线回归覆盖的实现状态；不代表容器重启、真实NAS或上线验收已完成。

## T01–T13 自审

| 验收                 | 实现状态             | 实现文件（相对 src/）                                                                                                                  | 对应回归（相对 `__tests__/`）                                                                                  | 剩余风险 / 验证边界                                                                                                                                                                                   |
| -------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T01 改址与证据       | 已完成               | lib/source-pool-model.ts、lib/source-config-commit.ts、lib/source-pool.ts                                                              | source-pool-model.test.js、source-config-commit.test.js、source-pool.test.js                                   | 同源换址、多来源保留旧地址、协议升级及优先级回退均重验；正式源地址不静默改写。未做容器重启集成                                                                                                        |
| T02 异常快照保护     | 已完成               | lib/source-pool.ts、lib/source-pool-model.ts、app/api/admin/source/pool/route.ts                                                       | source-pool-model.test.js、source-pool-route.test.js、source-pool.test.js、source-pool-fixes.test.js           | 空快照及下降超过50%待确认，ID绑定快照版本；100→20、确认清空、错误解析、连续缺失回归。未验证浏览器端到端操作                                                                                           |
| T03 淘汰与忽略       | 已完成               | lib/source-pool.ts、lib/source-pool-model.ts、components/admin/SourcePoolDetails.tsx                                                   | source-pool-model.test.js、source-pool-safety.test.js、source-pool-policy.test.js、source-pool-fixes.test.js   | 探测前与写回均过滤；冷却恢复核对最新成功清单，降级源独立恢复。旧无候选详情的忽略记录可解除忽略，需订阅同步重建元数据；不能凭空还原原始请求地址                                                        |
| T04 多来源与备用线路 | 已完成               | lib/source-pool-model.ts、lib/admin.types.ts、lib/source-heartbeat.ts、app/api/admin/source/pool/route.ts                              | source-pool-model.test.js、source-pool-policy.test.js、source-pool-route.test.js、source-pool-fixes.test.js    | 108主地址+4备用地址、共享别名、改名、删除单来源、协议变更和冲突组单名额均覆盖。旧重名/未知/已改名origin持久化legacyUnresolved；空sources不代表完成迁移；成功快照或管理员确认后关联，失败/停用不丢历史 |
| T05 公平探测         | 已完成               | lib/source-pool.ts                                                                                                                     | source-pool.test.js、source-pool-model.test.js                                                                 | 100候选四轮全跳过，每个至少尝试两次，不改成功/失败计数；真实前台播放压力未验证                                                                                                                        |
| T06 近期晋升证据     | 已完成               | lib/source-pool.ts、lib/source-pool-policy.ts                                                                                          | source-pool-policy.test.js、source-pool.test.js                                                                | 缺失、过期、未来、毫秒边界与跨窗口连续计数已覆盖；实际调度延迟受实例负载影响                                                                                                                          |
| T07 有效计数与补源   | 已完成               | lib/source-pool.ts、lib/source-heartbeat.ts、components/admin/SourcePoolDetails.tsx                                                    | source-pool-policy.test.js、source-pool-model.test.js                                                          | 20个正式源含8失效仍能每轮补2；有限预留、成功后清除、再过期新周期、总量有界、用户源保护已覆盖。心跳关闭或整体缺乏近期证据暂停自动动作，等心跳复验或管理员检测                                          |
| T08 API与播放区分    | 已完成               | lib/source-heartbeat.ts、lib/source-pool.ts                                                                                            | source-pool-safety.test.js、source-pool-policy.test.js、source-heartbeat.test.js                               | 零字节流式/arrayBuffer分片均失败；无媒体证据为未验证并低频重试，忙时跳过不记失败。未验证真实CDN格式及网络故障                                                                                         |
| T09 稳定性与换优     | 已完成               | lib/source-heartbeat.ts、lib/source-pool.ts、lib/source-pool-quality.ts                                                                | source-pool-policy.test.js、source-pool.test.js、source-pool-model.test.js                                     | 保留画质、速度门槛、高峰、成功率、5样本、双方48小时冷却；同档优先成功率及较小速度波动。未在真实晚高峰校准                                                                                             |
| T10 可解释观察模式   | 已完成               | lib/source-pool.ts、lib/source-pool-quality.ts、components/admin/SourcePoolDetails.tsx                                                 | source-pool-model.test.js、source-pool-safety.test.js、source-pool-ui.test.js、source-pool-fixes.test.js       | suggestedPromoted/suggestedSwapped与实际动作分开；原因、双方证据、样本、波动、冷却及有界历史。界面为静态渲染回归，未做移动设备截图验证                                                                |
| T11 独立订阅调度     | 已完成               | lib/source-pool.ts、app/api/cron/route.ts、app/api/admin/source/pool/route.ts                                                          | source-pool-model.test.js、source-pool.test.js、source-task-queue.test.js、source-pool-fixes.test.js           | 6订阅仅失败项到期重试、上限3并发、有序合并、单订阅强制重试、同步与探测独立；排队后重查定时到期。未进行真实15秒超时压力测试                                                                            |
| T12 并发写回         | 已完成（单实例范围） | lib/source-task-queue.ts、lib/source-config-commit.ts、lib/config.ts、lib/source-pool.ts、lib/source-heartbeat.ts、心跳/源池路由、cron | source-task-queue.test.js、source-config-commit.test.js、source-pool-safety.test.js、source-pool-route.test.js | 共享后台队列包含提交；配置版本冲突拒绝旧写入，订阅/端点版本及地址/最新状态核对。**多实例存储原子CAS未完成，不支持多写入实例**；检测冲突后任务失败并等待重试，不报告成功                               |
| T13 公平容量与轮换   | 已完成               | lib/source-pool-model.ts、lib/source-pool.ts                                                                                           | source-pool-model.test.js、source-pool-fixes.test.js                                                           | 150/100/80/50首次各50；300端点7天入池与实际探测均覆盖300；24小时评估租期及lastAdmittedAt持久轮换；停用独有来源移至paused，释放容量。容量全被稳定/保护项占满仍等待，不强删                             |

## 本轮实际改动

- subscriptionId持久化后独立于名称；revision在URL编辑时递增。旧配置按URL和原列表位置生成确定身份，迁移保存后保留；重名旧origin只在唯一匹配时绑定。
- endpointId采用规范化地址SHA-256，原始请求地址单独保留。sources保存订阅ID、版本、上游key、名称、原始地址与连续缺失计数；aliases保留别名。现有正式源key保持不变。
- 同地址一个检测对象，不同地址的同key生成唯一内部key，关联冲突组。每组最多一个自动补源名额；可换优替换本组成员，也可用合格备用替换同组明确失效的自动成员；不回收手动、锁定、配置文件或手动禁用源。管理员可拆分或合并组。
- 所有入池通道调用allocateCandidates：订阅、冷却恢复、自动降级、失效回收、手动恢复。活跃池最多200，超额进入waiting，不丢弃降级信息。公平分配先保留受保护降级项，再按启用订阅优先级逐轮分配。停用独有候选保存在waiting内并标记capacityState=paused，不占活跃位置；共享端点有启用来源即可继续参与。
- 普通冷却恢复核对最新成功lastListing，不能仅凭订阅名存在复活。可恢复降级源不依赖订阅。连续三次播放成功清除惩罚；无来源普通淘汰记录90天后清理，永久忽略和可恢复降级记录保留。缺时间的旧淘汰记录从首次迁移起计保留期。
- verificationStartedAt在播放成功后清除，证据再次过期启动新周期，未通过时不反复重置。预留仅占对应数量、最多6小时；全局缺乏近期正式证据或心跳关闭时暂停补换，等待复验。
- 源池观察模式保存、JSON往返、建议计算、成员不变、确定性决策及历史边界均有回归。建议不计入实际成功动作。
- 管理端沿用CSS主题变量、折叠区、弹性换行和可横向滚动的原列表；新增订阅名称/优先级、同步统计、重试、版本快照差异确认、备用分组、质量筛选、冷却/忽略恢复、等待队列、正式源分类和实际/建议历史。
- 正式心跳与候选任务共享队列，完整任务的提交成功后才执行下一项。管理员编辑不在后台网络队列中；所有既有saveAdminConfigWithVerification调用统一经过单进程比较版本与提交锁，防止最终读取和保存之间覆盖管理员修改。

## 字段与阈值

| 字段/策略                                                        | 默认与含义                                                                                     |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| configRevision                                                   | 旧配置0，成功提交递增；版本不匹配拒绝提交并失效缓存                                            |
| subscriptionId / revision / priority                             | 旧配置确定性迁移；revision从1开始；priority默认原列表位置，数值越小越优先                      |
| endpointId / endpointRevision                                    | 规范化地址摘要；地址版本从1开始，实际请求地址变化重验                                          |
| lastListing / pendingSnapshot                                    | 最近成功过滤清单 / 等待人工确认的版本快照；失败不推进成功基线                                  |
| sources / aliases / conflictGroups / conflictOverride            | 多来源映射、别名、默认冲突组及人工分组覆盖                                                     |
| waiting / queuedAt / admittedAt / lastAdmittedAt / capacityState | 等待/暂停持久队列、入队时间、24小时评估起点及最近入池时间；暂停不占活跃容量                    |
| legacyUnresolved                                                 | true表示历史来源待确认，false表示来源已明确；缺字段及空sources需重新判断，不能推断迁移完成     |
| verificationStartedAt                                            | 本次正式源待验证周期起点，播放通过清除                                                         |
| evictions                                                        | 地址级次数、原因、时间、retryAt、ignored和完整candidate恢复信息                                |
| observationOnly / decisionHistory                                | 仅建议开关及最近30轮历史，每轮最多260条证据；每条可含换优对方证据                              |
| 补源与容量                                                       | 每轮最多2；正式总量边界max(目标,受保护源数)+目标；活跃候选200                                  |
| 证据与质量                                                       | 近期证据6小时、连续2次通过；播放样本最近30条；换优双方至少5条、候选成功率至少80%且不低于正式源 |
| 冷却与轮换                                                       | 换优48小时；淘汰1/3/7/30天；普通未知/低成功率候选评估24小时；无来源淘汰记录保留90天            |

阈值集中于source-pool-policy.ts，保留既有目标数、心跳与同步周期，不新增大量内部参数设置项。历史保存按轮有界，完整等待清单和成功订阅快照按订阅内容大小约束；大量订阅仍会增加配置体积，未做NAS上的序列化与存储耗时测量。

## 兼容、迁移与回滚

首次迁移不重新生成正式源key，不清空用户数据。旧无播放证据进入待验证；不猜测重名订阅来源。手动晋升标记为用户维护，自动任务不按自动源回收。

上线前备份完整配置，先在隔离存储验证迁移、保存与重启，再观察至少两个轮转周期及一次晚高峰。回滚先暂停后台任务，恢复升级前完整配置和代码，不能只删除候选池。旧二进制不认识configRevision，回滚期间必须确保仅一个版本写入存储。

## 验证与未完成项

相关Jest覆盖原有回归，以及新增模型、容量、路由、配置冲突、后台队列和管理组件静态渲染。最终命令与数量见下方验证记录。

仍未完成：多实例原子CAS/分布式协调、隔离容器重启集成、移动/桌面/深色实际浏览器端到端验证、真实NAS资源及晚高峰验证。这些没有标记为已完成；本轮没有连接真实NAS、发布镜像或部署生产。

最终交付包含source-pool-policy.ts、source-pool-model.ts、source-pool-quality.ts、source-config-commit.ts、source-task-queue.ts、SourcePoolDetails.tsx及全部新增回归文件；无关技能与前端改版计划不纳入本任务改动。

### 本轮缺陷修复与调度核对

- 已修复P0-1、P1-1、P1-2、P2-1，永久故障回归在source-pool-fixes.test.js；路由和界面补充实际保存及展示断言。
- syncAdded/syncRemoved保留旧字段，改为完整端点集合独立差集；新增来源绑定/解绑、等待入池/让位、暂停恢复及冷却重新排队计数。仅同步任务也持久化lastSummary，不修改测活到期时间。
- start.js仍在启动就绪3秒后触发一次cron，随后每小时触发。15分钟退避是最早到期时间，默认实际执行在下一个小时触发点；没有提高全量心跳、候选测活或其他业务频率。用户已有间隔不变。
- 原112项用例保留。停用竞态用例改为从活跃+暂停队列检查原有证据，新增暂停/容量断言；无来源过期清理用例明确legacyUnresolved=false，并另测未确认历史记录不可按90天规则误清理。没有删除测试或降低数据保护断言。

### 最终验证记录

- `node_modules/.bin/jest __tests__/source-task-queue.test.js __tests__/source-pool-model.test.js __tests__/source-pool-policy.test.js __tests__/source-pool-route.test.js __tests__/source-config-commit.test.js __tests__/source-pool-safety.test.js __tests__/source-pool.test.js __tests__/source-heartbeat.test.js __tests__/source-pool-ui.test.js __tests__/source-pool-fixes.test.js --runInBand --coverage=false`：10套件、135项通过（原112项+新增23项）。
- `node_modules/.bin/tsc --noEmit --incremental false`：通过。
- `node_modules/.bin/eslint` 对本轮14个直接相关TypeScript/TSX文件执行 `--max-warnings=0`：通过。
- `git diff HEAD --check -- . ':(exclude)docs/source-pool-acceptance-report.md'`：通过（覆盖实现、测试和修复文档的暂存与未暂存差异）。全量`git diff HEAD --check`退出码2，仅报告原始验收报告第3、4行已有Markdown换行空格；按原文保留要求未修改失败证据。

新增代码与回归文件已显式加入Git暂存区；没有提交、发布或部署。保留工作区原有无关技能、锁文件及前端改版文档。

# DecoTV 源池最终缺陷修复报告

日期：2026-12-12。范围仅为独立验收报告中的四个缺陷、直接相关的数据迁移/管理/统计边界和调度核对。未访问真实NAS、未发布镜像、未部署生产。原始[source-pool-acceptance-report.md](source-pool-acceptance-report.md)保持原文，作为修复前失败证据。

## 根因、修复与结果

| 缺陷              | 根因                                                                         | 实际修复                                                                                                                                                                                                                                    | 修复前（独立验收原始记录）         | 修复后（本轮离线永久回归）                                                                                                                             |
| ----------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P0-1 旧候选丢失   | 首次迁移写入空sources，下一轮据此认为已完成迁移；无可识别来源后被删除        | legacyUnresolved显式持久化；true待确认、false已明确，空数组不能代替迁移状态。未知origin、重名和改名均保留历史；失败/停用不推进缺失。成功快照按端点关联，或管理员从最近成功快照确认来源。未确认候选不自动检测/晋升；旧冷却历史同样免于误清理 | 连续失败候选数[3,0,0,0,0]          | 连续5次全部失败及成功/失败交替，每轮保留3条旧候选；JSON往返/归一化、重复管理保存和重启模拟均保留证据。明确来源正常缺失仅由两次成功快照解绑             |
| P1-1 等待饥饿     | 等待项queuedAt与在池项admittedAt同时过期；同批时间戳排序稳定，始终选择同一批 | 在池候选有24小时评估租期；未评估等待项先于已到期未知/低质量项，lastAdmittedAt记录最近入池轮次，key打破时间平局；等待期间不清除轮换进度。稳定优质及受保护降级项优先保留                                                                      | 300候选7天仅200曾入池，100永久等待 | 每日分配7天覆盖300/300入池；真实runSourcePool合成探测每6小时一轮，0至7天入池300/300、实际探测300/300；每轮活跃200、等待100，JSON重启后继续轮换         |
| P1-2 停用来源占位 | 分配桶包含停用订阅，最后兜底也未区分暂停记录                                 | 仅启用且来源revision匹配的订阅参与分配；仅停用来源候选移入持久waiting并标记paused；不占活跃容量。来源集合、别名和质量历史保留；有启用来源的共享端点及独立降级源仍参与                                                                       | A100+B100，停用A后仍A100+B100      | 停用后A活跃0、B活跃200、A暂停200；连续保存/JSON重启不丢记录；重新启用恢复A100+B100；共享端点只占一位                                                   |
| P2-1 同步统计错误 | 用活跃池长度净差代表新增/删除，忽略等待队列、共享关联和等量替换              | 以完整逻辑端点集合及(subscriptionId,upstreamKey,endpointId)来源映射分别做差集；活跃/等待/暂停转移单独计数；历史淘汰惩罚不能掩盖当前端点解绑。仅同步也持久化摘要                                                                             | 100替换20仍100，显示+0/-0          | 显示+20/-20、关联+20/-20（含历史淘汰记录的边界）；300含100等待重复同步+0/-0；增加第二来源仅关联+1，删除共享的一来源仅解绑1；等待、暂停、冷却恢复均单列 |

## 实际修改文件

| 文件                                            | 本轮修改                                                                                                                                                     |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| src/lib/source-pool-model.ts                    | 显式旧来源迁移状态；启用来源容量桶；24小时评估租期和持久最近入池时间；稳定端点/来源差集统计                                                                  |
| src/lib/source-pool.ts                          | 完整同步清单统计；来源待确认资格保护；暂停/等待/冷却转移摘要；过期冷却记录保护；旧来源人工确认，复用原有地址版本重验机制；sync-only保存摘要但不更新lastRunAt |
| src/lib/admin.types.ts                          | legacyUnresolved、lastAdmittedAt、capacityState及兼容新增摘要字段                                                                                            |
| src/lib/source-pool-quality.ts                  | 待确认原因码与中文说明                                                                                                                                       |
| src/app/api/admin/source/pool/route.ts          | 保存配置前保留迁移状态；resolve_legacy确认接口，核对成功快照                                                                                                 |
| src/components/admin/SourcePoolDetails.tsx      | 来源待确认及绑定操作；暂停数量/状态；真实同步及恢复统计；资格筛选遵守来源状态                                                                                |
| `__tests__/source-pool-fixes.test.js`           | 本次故障及直接边界永久回归（19项，包含参数化场景）                                                                                                           |
| `__tests__/source-pool-route.test.js`           | 新增3项：连续旧配置保存、来源确认及失败拒绝、停用/重新启用容量调整                                                                                           |
| `__tests__/source-pool-ui.test.js`              | 新增1项：待确认操作、暂停状态、+20/-20展示                                                                                                                   |
| `__tests__/source-pool-model.test.js`           | 原过期清理用例明确已完成关联的无来源记录，保留清理断言                                                                                                       |
| `__tests__/source-pool-safety.test.js`          | 原停用竞态用例在活跃与暂停队列核对未写入旧证据，新增零活跃占位和暂停断言                                                                                     |
| docs/source-pool-implementation-status.md、本文 | 更新实现状态、验证结果和边界；不覆盖原验收报告                                                                                                               |

## 长期回归范围

新增故障文件覆盖：未知origin、重名、旧名、空sources、连续5次失败、交替失败/成功、停用后保留、JSON往返与重启模拟、两次成功缺失确认、成功快照人工绑定、同端点协议升级清除旧地址证据、历史冷却记录保护；300候选7天入池和探测覆盖、同批时间戳、24小时内反复保存不抢占、稳定优质与降级保护；停用/启用/共享端点；100替换20、重复300清单、共享绑定和解绑、等待/暂停/冷却恢复、历史淘汰记录不遮蔽真实同步差异；15分钟到期与小时启动器实际触发。

原112项测试均保留。两处旧用例随本次明确的数据状态调整：停用候选的证据检查从“必须在活跃池”变为活跃/暂停全集，继续断言旧结果未写回并增加暂停及容量断言；过期清理的已明确无来源记录使用legacyUnresolved=false，继续断言清理成功，另加未明确旧数据不能清理的相反边界。不删除用例，不降低原有数据保护要求。

## 调度精度核对

没有改变start.js和cron业务执行频率。默认容器启动器在/login就绪后3秒触发第一次/api/cron，随后每60分钟触发；普通pnpm start由外部调度器负责触发，不运行这个启动器。

15分钟、1小时、3小时、6小时退避是每订阅的最早可请求时间，不是定时器预约。到期后由下一次可用cron或管理员单订阅重试执行。举例：启动任务失败后15分钟到期，默认启动器下次约在第60分钟执行，约晚45分钟；任意到期点通常还需等待不足一个小时的触发间隔，再加当前任务及队列执行时间。网络、前置cron业务和进程不可用时没有硬实时保证。手动重试可跳过退避，但不能绕过停用和快照保护。

本轮保留该既有兼容行为，避免将刷新总配置、正式心跳、候选检测、记录/收藏刷新或高峰任务改为15分钟频率。永久测试以隔离VM执行实际start.js（所有HTTP/服务加载/计时器均模拟），断言就绪轮询、3秒首次任务及60分钟后续任务；另以真实runSourcePool证明第15分钟到期，第60分钟仍到期。没有真实HTTP外连。

## 开发验证

全部在本地合成数据、模拟网络与可控时钟下执行。

```sh
node_modules/.bin/jest __tests__/source-task-queue.test.js __tests__/source-pool-model.test.js __tests__/source-pool-policy.test.js __tests__/source-pool-route.test.js __tests__/source-config-commit.test.js __tests__/source-pool-safety.test.js __tests__/source-pool.test.js __tests__/source-heartbeat.test.js __tests__/source-pool-ui.test.js __tests__/source-pool-fixes.test.js --runInBand --coverage=false
node_modules/.bin/tsc --noEmit --incremental false
node_modules/.bin/eslint src/lib/source-config-commit.ts src/lib/source-task-queue.ts src/lib/source-pool-model.ts src/lib/source-pool-quality.ts src/lib/source-pool-policy.ts src/lib/source-pool.ts src/lib/source-heartbeat.ts src/lib/admin.types.ts src/lib/config.ts src/app/api/admin/source/pool/route.ts src/app/api/admin/source/heartbeat/route.ts src/app/api/cron/route.ts src/components/admin/SourcePoolDetails.tsx src/components/admin/VideoSourceConfig.tsx --max-warnings=0
git diff HEAD --check
git diff HEAD --check -- . ':(exclude)docs/source-pool-acceptance-report.md'
```

结果：10套件、135项Jest通过（原112项加新增23项）；TypeScript通过；14个相关TS/TSX文件ESLint零警告通过；实现、测试和修复文档Git差异检查通过。全量检查退出码2，唯一提示为新纳入Git的原始验收报告第3、4行已有Markdown换行空格；保留原始报告不修改，排除该证据文件的差异检查退出码0。新回归文件和修复报告纳入Git交付清单，没有创建提交或发布。

## 剩余限制与集成验收结论

**可以进入最终集成验收，不能据此认定生产验收已经完成。** 四个已复现缺陷均有永久回归；不要求放宽原验收标准。

仍限单实例写入；多实例存储原子CAS/分布式协调未实现。重启验证是JSON/归一化及路由保存模拟，并非Docker重启；本轮未重新构建镜像，未做真实浏览器、30天完整状态机或资源压力验收。原验收报告中的相关BLOCKED/NOT TESTED仍保留，待隔离集成环境补验。

容量全被稳定优质/受保护降级候选占据时，等待项不会强制夺位；7天100%探测覆盖针对未验证候选、模拟探测正常返回且每6小时执行一轮的测试条件，不代表系统长期繁忙或未执行任务时也能保证实际探测覆盖。来源无法确认的历史记录需保留至成功关联或管理员处置，可能增加配置体积；本轮未量化大规模配置开销。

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

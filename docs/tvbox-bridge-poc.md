# TVBox Bridge 隔离 PoC 实测报告（饭太硬 + Meow）

测试日期：2026-12-13 UTC。本轮在独立隔离容器中编译并运行固定提交的 Meow 后端（`20bd82b`），通过新增适配层 [deploy/tvbox-bridge-meow](../deploy/tvbox-bridge-meow/README.md) 对接 DecoTV P1B `/v1` 契约，使用经站长授权的饭太硬订阅样本与真实插件执行端到端验证。原始配置、解码结果、JAR、插件输出、媒体地址与令牌均未写入仓库。

## 1. 环境与未验证范围

| 项             | 实测值                                                                                                      |
| -------------- | ----------------------------------------------------------------------------------------------------------- |
| 宿主架构与 CPU | `x86_64`，Intel Core i7-8550U @ 1.80GHz（8 核）                                                             |
| 操作系统与内核 | Linux `7.0.0-44-generic`（Ubuntu SMP）                                                                      |
| 宿主内存       | 14 GiB RAM + 4.0 GiB Swap                                                                                   |
| Docker         | `29.10.1`（build `c48360f`）                                                                                |
| 浏览器         | Playwright `chromium-1255`（`/home/tim/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`）          |
| `arm64` 实机   | **未验证**（当前环境仅 `x86_64`）                                                                           |
| 其他未验证项   | 真实 NAS 设备、真实弱网、移动端浏览器、摸鱼儿（401 未解除）、`qiaoji8` 等不可解析域名、饭太硬其余未抽测站点 |

## 2. 样本、JAR 与镜像摘要

| 对象            | 摘要与规格                                                                                                                                                                                                                                            |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 饭太硬主样本    | `http://www.xn--sss604efuw.cc/tv`（JPEG 伪装，`FFD9` + `**` + Base64 JSON）。原始响应 SHA-256 前缀 `3ef5deb98b51`；解码后 JSON SHA-256 前缀 `8259eee365cc`（与静态基线一致）。共 50 条 Type 3（47 条 `csp_*`、3 条 JS），其中 18 条 `searchable: 0`。 |
| 全局 Spider JAR | 1,387,420 字节（`PK` 偏移 0）。MD5 `260ed9feb9da3e76147be7ee9e017005`（与配置 `;md5;` 声明一致）；SHA-256 前缀 `13948635c9b0`。                                                                                                                       |
| Meow 后端       | 仓库 `upchr/meow`，固定提交 `20bd82b`（`release-v1.5.11`）。镜像 `meow-apiserver:poc-20bd82b`，摘要 `sha256:a407b8e881ee8074ddd7a43aa9ba6863648fec132a2a9d696b5f1b69fa7d4029`。                                                                       |
| 适配层          | [deploy/tvbox-bridge-meow](../deploy/tvbox-bridge-meow/Dockerfile)，镜像 `tvbox-bridge-meow:poc`，摘要 `sha256:dc4120d4012a34b0ea34260b4ff4d0ac43e364745e8859db3efd7281877f1172`。                                                                    |

### 站点分类（50 条）

- **辅助 / 直播 / 推送 / 禁搜（不进入点播验证）**：18 条 `searchable: 0`（含直播 `AllliveGuard`、推送 `PushGuard`、音乐/小说/教育/短视/预告片），另有 `虎牙js`、`斗鱼js` 为直播站点，`MDrive`/`WoGGGuard`/`SeedhubGuard`/`ZPan`/`JPan`/`YpanSo`/`BpanSo`/`KkSs`/`UuSs`/`SixVGuard` 为网盘或磁力站点（共 10 条）。
- **算术核对（P1B 第二轮更正）**：50 = 18（`searchable: 0`，含 JS 站 `dr_兔小贝`）+ 2（`虎牙js`、`斗鱼js` 直播，不在 18 条内）+ 10（网盘/磁力，均可搜且不与 18 条重叠）+ 20。原文“余下 22 条”有误，正确为 **20 条**。本节为 50 条授权样本；可行性文档早期的 55 条为另一份公开样本（49 `csp_*` + 6 JS，36 可搜、19 禁搜），两者不可混用。
- **可搜非网盘点播 CSP 候选**：余下 20 条，本轮抽测 `NewCzGuard`（厂长）、`AppgzGuard`（瓜子）及备选 `BttwooGuard`（比特）、`NmyswvGuard`（糯米）、`JpysGuard`（文采）、`LibvioGuard`（立播），另抽测 1 条 JS 站 `虎牙js`。

## 3. 代表站逐阶段实测结果

| 站点                  | 证据类别                              | 搜索                                                                                     | 详情                                                                                     | 选集与媒体返回                                                                                 | 浏览器首帧与持续推进                                                                                                                                                                                                              | 失败原因与所缺依赖                                            |
| --------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `NewCzGuard`（厂长）  | 本地真实插件                          | 7492ms，2 条                                                                             | 3435ms，`list` 为空                                                                      | —                                                                                              | —                                                                                                                                                                                                                                 | 上游站点接口返回空详情                                        |
| `AppgzGuard`（瓜子）  | 本地真实插件                          | 3178ms，0 条                                                                             | —                                                                                        | —                                                                                              | —                                                                                                                                                                                                                                 | 上游搜索无命中或站点变更                                      |
| `JpysGuard`（文采）   | 本地真实插件                          | >15000ms 超时                                                                            | —                                                                                        | —                                                                                              | —                                                                                                                                                                                                                                 | 上游超时                                                      |
| `LibvioGuard`（立播） | 本地真实插件                          | 2726ms，1 条                                                                             | 0 集                                                                                     | —                                                                                              | —                                                                                                                                                                                                                                 | 详情未解析出可播集数                                          |
| `虎牙js`（JS 站）     | 本地真实插件                          | 7ms，0 条                                                                                | —                                                                                        | —                                                                                              | —                                                                                                                                                                                                                                 | 缺少独立 `drpy` JS 运行时容器（`jsRuntimePy: unknown`）       |
| `NmyswvGuard`（糯米） | 本地真实插件                          | `流浪地球` 2722ms（1 条）；`庆余年` 622ms（3 条）                                        | 1230ms（`流浪地球` 1 集 / `庆余年` 36 集）                                               | `流浪地球` 616ms 返回 `parse=0` HLS；`庆余年` 返回 422 `unsupported-media`（`parse=1`/非直链） | —                                                                                                                                                                                                                                 | `header` 为 JSON 字符串（适配层已兼容）；部分剧集依赖二次解析 |
| `BttwooGuard`（比特） | 本地真实插件 + 第三方真实源浏览器起播 | `流浪地球` 985ms；`漫长的季节` 201ms（1 条）；`庆余年` 6863ms（超过 DecoTV 6000ms 预算） | `漫长的季节` 220ms p50，12 集（`detailContent` 未返回 `vod_name`，由适配层回填搜索标题） | `play` 185ms p50，`parse=0`，`hls`（无 `Referer`）                                             | 首帧 `3852ms`；Chromium 实播 4K（`3840×1608`），6s+ 采样 `0.226s→6.389s`、有效帧 `8→91`；切第 2 集（`0.226s`）、拖动中段（`15s`）与归零（`0.650s`）、切换 CMS 再切回通过；播放记录 `bridge_da437373346e1b6f+bcGxheS9jaDBvNGpndXA` | 较慢搜索（>6000ms）会触发 DecoTV 6s 搜索超时并写入负缓存      |

### 关键兼容性与恢复观测

- **CMS 404 自动恢复（未成功）**：开启 `autoRecovery=true` 后，本地 CMS 分片返回 404 时，DecoTV 在 724ms 内进入**失败终态**，没有切到 `BttwooGuard`，原因是 `poc-cms`（`漫长的季节`）与 `BttwooGuard`（`漫长的季节: 第1季`）标题/年份不匹配及既有缓存状态。724ms 只说明失败被快速判定，**不是自动换源成功的证据**，也不能证明 18 秒截止内的自动切换能力。P1B 第二轮的自动换源证据仅来自 Jest 页面级测试（`__tests__/tvbox-bridge-playback.test.js` B03），真实环境未复测。
- **熔断与恢复**：停掉 Meow 与适配层并触发 3 次失败后，熔断打开，Bridge 站点被跳过，CMS 搜索与播放正常；重启后等待 30.5 秒恢复返回 `BttwooGuard`。
- **过期与刷新（已知缺口）**：真实插件 `BttwooGuard` 与 `NmyswvGuard` 均未返回 `expiresAt`（适配层置 `null`），DecoTV 按未知过期缓存 60 秒；签名被拒后的自动单次刷新仍未接入探测重试，仅依靠 TTL 与 `refresh=1`。（P1B 第二轮已在代码中接入单次刷新，见 [tvbox-bridge-final-review.md](tvbox-bridge-final-review.md) P1-02；本表为当时的观测，真实插件未复测。）

## 4. 资源与时延实测

### 容器资源（`docker stats --no-stream`）

| 阶段                                     | `decotv-meow-poc`（限额 1 vCPU / 768 MiB / 128 PIDs）            | `decotv-bridge-adapter`（限额 0.5 vCPU / 256 MiB / 64 PIDs） |
| ---------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------ |
| 冷启动（Guard unidbg + dex2jar 1247 类） | ~60s，CPU `102.40%`，Mem `346.2 MiB`，PIDs `32`                  | <2s                                                          |
| 空闲基线                                 | CPU `0.38%`，Mem `178.6 MiB`，PIDs `102`                         | CPU `0.00%`，Mem `19.29 MiB`，PIDs `11`                      |
| 3 路 4K HLS 并发峰值                     | CPU `0.55%`，Mem `181.4 MiB`，PIDs `103`                         | CPU `0.00%`，Mem `21.29 MiB`，PIDs `11`                      |
| 客户端取消后 1.5s                        | CPU `0.39%`，Mem `181.1 MiB`，PIDs `103`（`AbortError` `113ms`） | CPU `0.00%`，Mem `21.87 MiB`，PIDs `11`                      |

### 10 次 p50 / p95 时延（ms）与并发

| 站点 / 阶段                          | 次数 | min |  p50 |   p95 |   max |
| ------------------------------------ | ---: | --: | ---: | ----: | ----: |
| `BttwooGuard` search（`漫长的季节`） |   10 | 199 |  248 | 12061 | 12061 |
| `BttwooGuard` detail                 |    8 | 177 |  220 |   586 |   586 |
| `BttwooGuard` play                   |    8 | 141 |  185 |   303 |   303 |
| `BttwooGuard` Chromium 首帧          |   10 | 897 | 1628 |  2096 |  2096 |
| `NmyswvGuard` search（`流浪地球`）   |   10 | 699 |  719 |  3378 |  3378 |
| `NmyswvGuard` detail                 |   10 | 686 |  721 |  1433 |  1433 |
| `NmyswvGuard` play                   |   10 | 662 |  718 |   818 |   818 |

- **3 路并发播放**：Chromium 同时解码 3 路 `BttwooGuard` 4K HLS 流，`>0.2s` 起播耗时分别为 `5509ms`、`6817ms`、`7242ms`。
- **对 18 秒恢复窗口的影响**：在 `1 vCPU / 768 MiB` 限额下测得上表。**更正**：原文把各阶段 p50 相加（`BttwooGuard` ~653ms、`NmyswvGuard` ~2158ms）来论证不挤占 18s 窗口，这种做法不成立：各阶段 p50 之和不是端到端 p50，也不反映长尾（`BttwooGuard` search p95 达 12061ms）。本 PoC 没有测量端到端恢复耗时分布，因此不能得出“不会挤占 18s 窗口”的结论。P1B 第二轮改为在代码中限定预算：Bridge 搜索总预算 6000ms（含详情扇出与排队），普通搜索在 CMS 完成后最多再等 2500ms，播放有独立通道；但首次冷启动需 ~60s（若未完成，`/v1/health` 返回 `ready: false`），且 12s 搜索长尾会被 6s 截断。

## 5. 隔离配置实测核验

经 `docker inspect` 核验两容器均强制生效以下隔离参数：

| 参数              | `decotv-meow-poc`                                                              | `decotv-bridge-adapter`                                |
| ----------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------ |
| 非 root           | `User=65532:65532`                                                             | `User=65532:65532`                                     |
| 只读根文件系统    | `ReadonlyRootfs=true`                                                          | `ReadonlyRootfs=true`                                  |
| Capability        | `CapDrop=[ALL]`                                                                | `CapDrop=[ALL]`                                        |
| 特权提升          | `SecurityOpt=[no-new-privileges:true]`                                         | `SecurityOpt=[no-new-privileges:true]`                 |
| CPU / 内存 / PIDs | `1 vCPU / 768 MiB / 128`                                                       | `0.5 vCPU / 256 MiB / 64`                              |
| 网络隔离          | `decotv-poc-internal`（`--internal`）+ `decotv-poc-egress`（无宿主机端口暴露） | `decotv-poc-internal` + 回环测试端口 `127.0.0.1:18080` |
| 宿主密钥 / Socket | 未挂载 Docker socket、宿主数据或 DecoTV 密钥                                   | 未挂载 Docker socket、宿主数据或 DecoTV 密钥           |

**实测发现的 Meow 容器化缺陷**：

1. Meow `Dockerfile.apiserver` 的 `trim-guard-libs.sh` 会错误裁掉 `unicorn-1.0.15.jar` 内的 `natives/linux_64/libunicorn_java.so`，导致原镜像构建产物无法解密 Guard 壳（本轮通过只读挂载未裁剪 `guard-libs` 绕过）。
2. 在 `--user 65532:65532` + `--read-only` + `--tmpfs /tmp`（默认 `noexec`）下，Guard 解密子进程会因 `user.home=?` 或 `/tmp` `noexec` 无法映射 `libunicorn.so` 而失败，必须显式传入 `HOME=/data` 与 `_JAVA_OPTIONS=-Duser.home=/data`。

## 6. 回归与许可证结论

- **全量回归（PoC 当时）**：`node_modules/.bin/jest --runInBand --silent --modulePathIgnorePatterns='/.next/'` **63 套、586 例通过**；`npm run typecheck`、`npm run lint:strict`、`git diff --check` 均退出 0。既有 `verify-playback-recovery.cjs` 与三种部署模式（未部署、已部署但 `enabled=false`、已启用）均在 P1B 验收中验证通过。
- **许可证**：Meow 遵循 **GPL-3.0-only**（见其 `NOTICE`），本轮仅作内部隔离构建与验证，未分发任何镜像；若未来对外分发基于 Meow 的镜像或修改版，必须履行 GPL-3.0 源码公开义务并避免使用「猫窝 / Meow」官方商标。`danmu_api`（AGPL-3.0）未包含在公开源码与本轮构建产物中。

## 7. 结论（Go / No-Go）

证据类别：下文“真实插件”指本地运行的授权真实插件；“第三方真实源浏览器起播”指 Chromium 播放插件返回的真实第三方媒体；P1B 第二轮的修复证据属于“单元/页面级测试（模拟）”，不属于本节真实证据。

- **饭太硬实际可播占比**：50 条站点中，18 条禁搜、10 条网盘/磁力、2 条 JS 直播；抽测 6 条可搜点播 CSP + 1 条 JS 站中，2 条 CSP（`BttwooGuard`、`NmyswvGuard` 部分剧集）在 Meow 下可返回直链 HLS，**1 条（`BttwooGuard`，占整仓 2%、占抽测 14%）在 Chromium 完成 4K 真实起播与连续解码**。不能据此估算全仓可播率。
- **Meow 路径**：**受限 PoC Go（仅限 `x86_64` 隔离实验），生产直接复用 No-Go**。存在 `trim-guard-libs.sh` 裁剪缺陷、`noexec` 适配依赖、~60s 冷启动、缺少 `drpy` 运行时、12s 搜索长尾与 GPL-3.0 分发合规评审。
- **生产 Bridge**：**No-Go**。转为 Go 仍需：1）修复或替换 Meow 镜像的 Guard 原生库裁剪与只读运行配置；2）完成 `arm64` 实机与真实 NAS 资源/冷启动验收；3）补齐摸鱼儿有效配置样本与代表站实播验证；4）完成 GPL-3.0 许可证与出网防火墙策略落地。

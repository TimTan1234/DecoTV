# 给部署 Agent 的 DecoTV Legado Bridge 升级任务

请在已授权的目标环境升级 DecoTV 的 Legado Bridge，接入 PPnix 和 77大片网，保留小宝影院。保留现有数据库、账号、域名、反向代理、CMS、TVBox、网络及持久卷。先读 `deploy/legado-bridge/README.md` 和 `docs/legado-bridge-plan.md`。记录各阶段结果，敏感值全程脱敏。

1. **确认环境**。检查实际 Compose 项目、主服务名、网络、CPU 架构、数据库模式及站长 PASSWORD 是否配置。记录当前镜像摘要、配置与数据备份位置和恢复方法。若为本地存储模式，暂停上线并报告，避免擅自迁移数据库。
2. **准备镜像**。在 https://github.com/TimTan1234/DecoTV 检出任务指定的提交，确认 sources.tsv 包含三个源并记录 SHA。若主程序已包含 142240d 的播放页切源功能，保留现有主容器。否则同时准备包含此功能的主镜像。Legado Bridge 需要单独构建。优先使用已验证的阅境 source-monitor 发行包。若缺少，在有权限的构建机检出 https://github.com/TimTan1234/yuejing 的 `8abd19f4cfdec9e9620d5a3b5dfdce41b2b22a89`，使用 JDK 17、Android SDK 和 Gradle Wrapper 按手册构建。设置 YUEJING_LIB 和带版本的 LEGADO_IMAGE，依次执行 `deploy/legado-bridge/build.sh test`、`deploy/legado-bridge/build.sh image`、`deploy/legado-bridge/check-live.sh`。记录 JAR 和镜像摘要。确保目标机器可用对应架构的镜像。
3. **配置和启动**。在部署目录使用现有主 Compose 和 `deploy/legado-bridge/compose.yml` 叠加配置，适配实际服务名及网络。复用当前 LEGADO_BRIDGE_TOKEN 和 legado-data 卷。首次部署才生成并持久保存随机 32 字节以上的令牌，两端保持一致。禁止公开 8788、打印令牌、挂载宿主机敏感目录或放宽规则校验。保留只读根、非特权用户、资源限制和独立数据卷，限制出口。用 `docker compose ... config -q` 校验。确认合并后的 LEGADO_IMAGE 指向新镜像。使用原项目名及 Compose 文件执行 docker compose ... up -d --no-deps legado-bridge，在私网验证带令牌 GET /v1/health 返回 ready，无令牌返回 401，仅在主程序或其配置需要更新时重建主服务。
4. **逐条导入**。记录已有书源。以站长身份进入「视频源配置 → Legado 影视书源」，分别导入下列两条链接，跳过已启用且摘要一致的条目。某条规则摘要变化时停止该条导入并报告，不放宽审核。保留小宝影院的原有配置。
   - PPnix https://shuyuan-api.yiove.com/import/book-source/ff3cee11-9599-4797-9e2f-dc78eab67bc1
   - 77大片网 https://shuyuan-api.yiove.com/import/book-source/f9c5904c-c04a-4def-a9db-d44f598e831e

5. **验收**。搜索《三体》，在播放页手动切换来源，再切回原源。PPnix 应有 30 集，检查 AES-128 解码及跨域分片。77大片网应只显示极速线路，共 30 集正片和 10 个彩蛋。分别记录搜索、首集 HLS 解析、浏览器首帧、拖动、下一集结果。77大片网曾出现清单和密钥超时，若复现，记录失败阶段和耗时，保留手动选源策略。回归小宝影院、CMS、TVBox 和登录。没有浏览器或账号权限时明确列出未验证项。

6. **回滚和交付**。若主站或已有播放功能退化，仅撤销本次新增的书源，恢复原镜像和 Compose 配置并重建受影响的服务。保留原有 Bridge、数据卷和备份，禁止清卷。报告提交 SHA、镜像摘要、服务健康状态、实际播放证据、未完成项及可执行的回滚命令。不要把仅成功解析 HLS 记为浏览器实播成功。

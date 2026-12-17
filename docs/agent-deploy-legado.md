# 给部署 Agent 的 DecoTV Legado Bridge 上线任务

请在已授权的目标环境部署并验收 DecoTV 的 Legado 影视书源功能。保留现有数据库、账号、域名、反向代理、CMS、TVBox、网络及持久卷。先读 `deploy/legado-bridge/README.md` 和 `docs/legado-bridge-plan.md`。记录各阶段结果，敏感值全程脱敏。

1. **确认环境**。检查实际 Compose 项目、主服务名、网络、CPU 架构、数据库模式及站长 PASSWORD 是否配置。记录当前镜像摘要、配置与数据备份位置和恢复方法。若为本地存储模式，暂停上线并报告，避免擅自迁移数据库。
2. **准备两个镜像**。从 https://github.com/TimTan1234/DecoTV 的 main 选择含本次功能的提交并记录 SHA。核对主镜像对应此提交，若 Actions 尚未发布则从该提交构建。Legado Bridge 需要单独构建。优先使用已验证的阅境 source-monitor 发行包。若缺少，在有权限的构建机检出 https://github.com/TimTan1234/yuejing 的 `8abd19f4cfdec9e9620d5a3b5dfdce41b2b22a89`，使用 JDK 17、Android SDK 和 Gradle Wrapper 按手册构建。设置 YUEJING_LIB 和带版本的 LEGADO_IMAGE，依次执行 `deploy/legado-bridge/build.sh test`、`deploy/legado-bridge/build.sh image`、`deploy/legado-bridge/check-live.sh`。记录 JAR 和镜像摘要。确保目标机器可用对应架构的镜像。
3. **配置和启动**。在部署目录使用现有主 Compose 和 `deploy/legado-bridge/compose.yml` 叠加配置，适配实际服务名及网络。持久保存随机 32 字节以上的 LEGADO_BRIDGE_TOKEN，两端一致。禁止公开 8788、打印令牌、挂载宿主机敏感目录或放宽规则校验。保留只读根、非特权用户、资源限制和独立数据卷，限制出口。用 `docker compose ... config -q` 校验。先启动 Bridge，在私网验证带令牌 GET /v1/health 返回 ready，无令牌返回 401，再更新主服务。
4. **验收**。以站长身份进入「视频源配置 → Legado 影视书源」，导入下方链接。已存在时避免重复添加。搜索“三体”，手动选择小宝影院，检查《三体剧版》30 集、首集出画、拖动及下一集。复查 CMS、TVBox、登录和原有站点可用。若规则摘要变化，停止导入并报告，保留原审核清单。没有浏览器或账号权限时明确列出未验证项。

   https://shuyuan-api.yiove.com/import/book-source/9e86c8f4-501d-4c41-a37d-5d05586116d9

5. **回滚和交付**。若主站或已有播放功能退化，撤销本次新增的书源，恢复原镜像和 Compose 配置，停止本次新增的 Bridge，保留数据卷和备份。禁止清卷。报告提交 SHA、镜像摘要、服务健康状态、实际播放证据、未完成项及可执行的回滚命令。不要把仅成功解析 HLS 记为浏览器实播成功。

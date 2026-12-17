# Legado Bridge 部署与验收

这是可选的独立 Java 17 服务。DecoTV 需要数据库模式、已登录的站长和 PASSWORD。默认关闭，独立于 TVBox。当前清单支持小宝影院、PPnix 和 77大片网，需要站长逐条导入。每个请求新建引擎，不支持跨请求 Cookie、登录、WebView 和需要跨域请求的规则。只接受 HTTPS 的 HLS 或 MP4 直链，不转发第三方 Cookie。

## 构建

在阅境仓库用其 Gradle Wrapper 和已配置的 Android SDK 生成独立 JVM 发行包。已有发行包可以直接使用。以下命令从 DecoTV 根目录运行，要求 JDK 17、Docker 和已安装的 DecoTV 开发依赖。

```bash
export YUEJING=/workspace/android-book
(cd "$YUEJING/android" && bash gradlew :source-monitor:installDist)
export YUEJING_LIB="$YUEJING/android/source-monitor/build/install/source-monitor/lib"
deploy/legado-bridge/build.sh test
deploy/legado-bridge/build.sh image
deploy/legado-bridge/check-live.sh
```

构建脚本仅打包引擎及其依赖、服务类和清单。构建时会输出 source.jar 摘要。验收用的 source.jar SHA-256 为 `98848d43d3d92f6cc40b3737604073d3343dca72b9aeb0922d88eb0f0ff117a7`。建议对生产制品保存摘要并使用独立镜像标签 LEGADO_IMAGE。

test 默认运行本机 HTTP 基础测试。可选环境变量 LEGADO_FIXTURES 指向私有录制目录，包含原始规则 decosource、三体搜索页 xbt-search、详情页 xbt-{80382,63397,82006} 和首集页 xbt-p{80382,63397,82006}。这些第三方页面不随仓库分发。

check-live.sh 临时启动本机容器，联网访问 Yiove 及三个影视站，通过站长路由、搜索适配器及签名集数解析验证《三体》各版本的目录和首集 HLS 地址。该脚本不验证媒体分片或实际出画。存储使用 Jest 模拟，结束后自动停止容器。上游内容变化可能需要更新样本。

## 接入现有服务

1. 使用含本次代码的 DecoTV 镜像。将 compose.yml 作为叠加文件，若现有主服务名称不同，请把 decotv-core 替换为实际名称。保留主服务需要的网络。如果现有网络不使用 default，请对应调整。将下方 compose.yaml 替换成自己的主文件。
2. 用 `openssl rand -hex 32` 生成令牌，在部署系统中持久保管为 LEGADO_BRIDGE_TOKEN，两个容器使用相同值。切勿设为 NEXT_PUBLIC 变量。Bridge 无需数据库和站长凭据，不要公开 8788 端口。
3. 在服务器上使用受控出口策略，只允许访问受审站点和 Yiove。Compose 网络本身不提供按域名限制的出口策略。保持非特权用户、只读根文件系统和资源限制。
4. 验证组合配置并启动。

```bash
docker compose -f compose.yaml -f deploy/legado-bridge/compose.yml config -q
docker compose -f compose.yaml -f deploy/legado-bridge/compose.yml up -d legado-bridge decotv-core
```

5. 打开站长后台的视频源配置，在「Legado 影视书源」逐条粘贴下表的导入链接，点击「导入书源」。同一 ID 再次导入会更新记录。搜索“三体”，手动切换到每个新源，检查选集、首帧、拖动和下一集。默认不参加自动换源。使用 enabledApis 的受限账户须获对应 Bridge 站点授权。

| 书源     | Yiove 导入链接                                                                        | 《三体》验收样本               |
| -------- | ------------------------------------------------------------------------------------- | ------------------------------ |
| 小宝影院 | https://shuyuan-api.yiove.com/import/book-source/9e86c8f4-501d-4c41-a37d-5d05586116d9 | 剧版 30 集                     |
| PPnix    | https://shuyuan-api.yiove.com/import/book-source/ff3cee11-9599-4797-9e2f-dc78eab67bc1 | 30 集，检查 AES-128 和跨域分片 |
| 77大片网 | https://shuyuan-api.yiove.com/import/book-source/f9c5904c-c04a-4def-a9db-d44f598e831e | 极速线路 30 集及 10 个彩蛋     |

已有部署需要重建并更新 Bridge 镜像。保留现有数据卷。PPnix 和 77大片网使用站点 Referer 走 DecoTV 签名 HLS 代理，媒体请求来自主服务。77大片网仅列出“极速”标签的剧集，播放时仅接受 jsm3u8 直链，不调用第三方解析服务。没有匹配线路的影片不会提供播放集数。

## 规则更新和回滚

sources.tsv 每行依次为 Yiove ID、原始响应字节的 SHA-256、站点域名、详情路径正则和播放路径正则，以制表符分隔。两个路径正则若有捕获组，第一个且唯一的组必须同时捕获作品 ID。清单随镜像发布。导入不会执行下载的脚本，搜索等请求在校验摘要后执行。每次规则变化都需重新审核所有脚本和请求目标，验证无需跨请求状态，更新清单、重建镜像并重新导入。不要自动信任上游更新。未审核、摘要不匹配、非视频和混合列表均拒绝。

站长可直接移除书源，即使 Bridge 离线也能撤销。移除后，旧签名引用在后续解析时不再获准。已经发给播放器的媒体地址不能撤回。规则文件保留在 legado-data，便于恢复。若卷丢失，需要重新导入。完全停用时先移除书源，再停止 legado-bridge，去掉叠加配置并用原主文件重建 DecoTV 服务。保留数据库与卷备份，不要运行清卷命令。

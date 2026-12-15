# 构建 DecoTV Bridge 实验镜像

适配器和后端独立于 DecoTV 主镜像。每次选择一种 Linux 架构。先在部署机运行 `uname -m`，其中 x86_64 对应 amd64，aarch64 对应 arm64。原 PoC 只验证过 x86_64。ARM64 必须单独验证，构建成功也不能证明插件可用。

## GitHub Actions

1. 将本目录与 [工作流](../../.github/workflows/bridge-images.yml) 一起合入默认分支。在 GitHub Actions 打开 **Build TVBox Bridge images → Run workflow**。选择 main 和目标架构，首次保持 publish 关闭。该次构建只保留在临时 runner 中。
2. 核对上游分发要求、包可见性和仓库 Packages 写权限。若需发布，从默认分支再次运行并勾选 publish。两张镜像均构建成功后才登录 GHCR。工作流使用 GitHub 提供的 GITHUB_TOKEN，无需提交 PAT、站点订阅或部署密钥。
3. 从成功运行的 Summary 复制两行，或下载 `bridge-images-架构` 并解压。将 `bridge-images.env` 中的 ADAPTER_IMAGE 与 MEOW_IMAGE 替换进原部署目录的 .env，保留原有其他变量。每次使用同次发布的两个摘要。若中途推送失败，请重跑，不要混用不同批次的镜像。
4. 私有包需要部署机先登录 ghcr.io，并具备这两个包的读取权限。部署机仅需读取权限。不要向聊天或仓库提交登录凭据。

镜像路径为 `ghcr.io/<小写仓库所有者>/decotv-bridge-adapter` 与 `ghcr.io/<小写仓库所有者>/decotv-bridge-backend`。标签形如 `sha-<DecoTV 提交前12位>-amd64`，没有 latest。重建可能改变基础镜像与系统包，请以本次输出的摘要为准。

## 本地构建

在已检出的 DecoTV 仓库根目录运行。需要 Bash、Git、tar、Docker Buildx 和原生 Linux Docker 引擎。构建需要访问 GitHub、Docker Hub 和 Ubuntu 软件源。

```bash
bash deploy/tvbox-bridge-meow/build-images.sh
```

本地构建用 --load 加载到当前 Docker 引擎，最后打印两行本地镜像标签。同一 Docker 引擎可直接使用这两个值。无需 GHCR，也不会启动容器。不要将本地标签复制到没有这些镜像的另一台机器。

## 与之前的四容器 Compose 配合

本次构建已在后端内保留完整 Guard 库。使用随附的新版 compose.bridge.yml，或从原叠加文件删除目标为 /app/guard-libs 的挂载，避免遮盖镜像内容。不要同时叠加两份 Bridge 模板。若仍使用以前的上游镜像，继续使用原挂载方案。

仓库版使用以下命令，路径相对于原项目目录调整。下载包中的 compose.bridge.yml 则按包内 README 操作。

```bash
docker compose -f docker-compose.yml -f deploy/tvbox-bridge-meow/compose.yml --profile tvbox-bridge-meow config --quiet
docker compose -f docker-compose.yml -f deploy/tvbox-bridge-meow/compose.yml --profile tvbox-bridge-meow up -d
```

## 来源和边界

[上游构建文件](https://github.com/upchr/meow/blob/20bd82bda124fb250382601ab13ed12c138c2dbc/deploy/docker/Dockerfile.apiserver) 固定到 PoC 完整提交。脚本校验 Dockerfile 的 Git 对象 ID，保留原生库探针，跳过 Guard 裁剪，并将运行用户设为 65532。后端镜像的 /usr/share/doc/decotv-bridge-backend/ 包含上游源码归档、LICENSE、NOTICE 和修改后的构建文件。分发前仍须审核第三方依赖及源码提供方式。

后端镜像额外包含 [meow-launcher.sh](meow-launcher.sh)，作为入口点。未设置 BRIDGE_STATE_DIR 时与上游入口完全相同；设置后，它按适配器在状态卷中选定的配置版本校验 SHA-256、安装配置并在容器内重启 Meow。订阅托管（P0）依赖这一点，必须与同批适配器一起升级。

构建只使用上游干净快照和本地适配器源码。没有加入用户的 spider.jar、订阅、配置或密钥。托管模式使用 /state 选版和独立 /ack 安装回执。新装从空站点清单开始，单站迁移必须按 [迁移说明](README.md#upgrade-from-the-single-site-deployment-p0) 删除旧文件挂载并保留批准摘要。挂载 /approved 本身无法保证插件加载。请在隔离环境完成配置导入、核实实际加载的 JAR 和限制出网后，再按 [部署说明](README.md) 批准站点。构建流程不负责这些操作，也不会自动开启 Bridge。

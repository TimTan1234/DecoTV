# DecoTV 家庭播放升级任务

交给部署 agent 执行。范围为已有 Docker Compose + Kvrocks 的单实例 Core 和实验性 Meow Bridge。先在隔离环境演练。未经授权不得修改 NAS、发布镜像或执行第三方插件。上游健康接口无法证明 JVM 实际加载的 JAR 摘要，出口限制还需现场验证，禁止据此宣称生产验收通过。

## 1. 只读预检

- 确认目标主机、架构、维护窗口、完整 Git 提交 SHA、现有 Compose 项目名、文件顺序、环境文件、服务名和上一版镜像 ID。缺少关键输入时报告 BLOCKED 并列出缺项。禁止打印完整环境、订阅内容、播放地址、Token 或未过滤的配置和日志。
- 使用独立干净检出，确认三个镜像来自同一提交。main 推送会触发 Core 构建，Bridge 两张镜像需按 [BUILD.md](../deploy/tvbox-bridge-meow/BUILD.md) 单独构建。跨主机部署使用固定仓库摘要，禁止混用 latest 和旧版 Bridge。
- 同机本地构建可在原生 Linux 的仓库根目录运行以下 Bash。TARGET_SHA 由操作者提供。记录三个镜像 ID，确认架构与目标一致。

```bash
set -euo pipefail
test "$(git rev-parse HEAD)" = "${TARGET_SHA:?}"
test -z "$(git status --porcelain)"
export CORE_IMAGE="decotv-local/decotv:sha-${TARGET_SHA:0:12}"
docker build --build-arg GIT_COMMIT_SHA="$TARGET_SHA" -t "$CORE_IMAGE" .
export BRIDGE_IMAGE_OUTPUT="$(mktemp)"
bash deploy/tvbox-bridge-meow/build-images.sh
cat "$BRIDGE_IMAGE_OUTPUT"
docker image inspect --format '{{.Id}} {{.Architecture}}' "$CORE_IMAGE"
```

## 2. 备份与配置

暂停观看及管理写入。按现有备份流程做 Kvrocks 一致性快照，保存旧镜像、Compose、环境文件、批准目录、运行数据、已有 state 和 ack 卷。确认可恢复，私下记录旧身份、修订、批准和撤销清单。备份失败即停止。

在部署目录准备配置副本。用本提交的 deploy/tvbox-bridge-meow/compose.yml 替换旧 Bridge 叠加文件。将基础服务 decotv-core 的 image 指向目标 Core，把 ADAPTER_IMAGE 和 MEOW_IMAGE 写入受保护的部署环境。保留原 Core 网络，若原先隐式使用 default，显式补回 default，确保仍能访问数据库和外网。禁止发布两个 Bridge 服务的端口。移除旧 /app/guard-libs 与 /data/config.sites.json 单文件挂载。

- 旧单站保留 TVBOX_BRIDGE_TOKEN、TVBOX_BRIDGE_CONFIG_ID、BRIDGE_REVISION、BRIDGE_APPROVED_SOURCES 和原先独立批准的两个 SHA256。按[迁移说明](../deploy/tvbox-bridge-meow/README.md#upgrade-from-the-single-site-deployment-p0)核验 spider.jar 和 config.json，摘要不符立即停止。
- 全新 Bridge 使用独立强随机 Token、唯一配置 ID、正整数修订、已审核的 BRIDGE_PLUGIN_SHA256。MEOW_APPROVED_DIR 仅放审核过的 spider.jar，留空 BRIDGE_CONFIG_SHA256 与 BRIDGE_APPROVED_SOURCES。使用空卷及 UID 65532 可写的 MEOW_RUNTIME_DATA。
- 已托管实例保留原卷及批准文件。所有模式均检查 /approved 双端只读，/state 仅 Adapter 可写，/ack 仅 Meow 可写，/data 仅 Meow 挂载且可写。两个卷不能共用。

## 3. 切换与验证

以下 Bash 在部署目录执行。先设置 PROJECT、ENV_FILE、BASE、OVERLAY 为实际项目名和文件路径。保留原有其他覆盖文件及顺序。先执行到 config，单独核对合并后的镜像、网络、挂载及出口策略。检查未通过禁止启动。

```bash
set -euo pipefail
stack() {
  docker compose -p "${PROJECT:?}" --env-file "${ENV_FILE:?}" \
    -f "${BASE:?}" -f "${OVERLAY:?}" --profile tvbox-bridge-meow "$@"
}
stack config --quiet
stack config --images
```

确认目标镜像已在本机、数据库健康、现有备份可用且有切换授权后执行。

```bash
stack up -d --no-build --pull never --no-deps tvbox-bridge-adapter
stack up -d --no-build --pull never --no-deps tvbox-meow
stack exec -T tvbox-bridge-adapter sh -ec 'test -w /state && test ! -w /ack'
stack exec -T tvbox-meow sh -ec 'test -w /data && test -w /ack && test ! -w /state'
stack up -d --no-build --pull never --no-deps decotv-core
stack ps
```

1. 等待启动，最多 180 秒。核对运行镜像 ID 和实际挂载。确认 /ack/installed。旧单站应为 legacy，当前配置和 config.sites.legacy.json 的摘要均匹配旧批准。新装应为空站点。托管时回执、/state/launch 和 /data/config.sites.json 的 SHA256 应一致。
2. 站长面板检查 Bridge 健康、原批准和旧身份。迁移先验证原站搜索、详情和播放。只有明确获准才能启用订阅、预览、选择插件站点并确认替换。待确认时只查状态，禁止重复提交。批准、注册和实际播放分别记录。
3. 在授权测试源连续播放至少 40 秒，确认画面推进、有声音且面板有播放证据。验证暂停、换集、第二站、手动选源、CMS 和重启后批准。长测记录单路 30 分钟及 3～4 路并发结果。未测项明确标记。

## 4. 失败处理

身份异常、挂载错误、启动超时、原站失效或回滚未核实时停止继续导入，隔离异常服务。保存脱敏证据。授权回退时停止三个新服务，恢复原文件、镜像、运行数据与同一备份点的卷。若数据库已变更，确认无新增写入或已获数据恢复授权后按原流程恢复 Kvrocks。禁止 down -v、清卷或覆盖唯一备份。用原项目名和原文件组合启动旧栈，复核旧身份、撤销清单及原站播放。回退失败保持隔离并报告。

最终返回 PASS、PARTIAL、BLOCKED 或 ROLLED_BACK，附提交、架构、三个镜像 ID 或摘要、备份编号、各项验收结果、未测项和回退状态。仅当全部要求通过才标 PASS。

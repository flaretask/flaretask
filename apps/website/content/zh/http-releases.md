# 发布、计划与密钥

日常发布推荐使用 `flaretask deploy`。需要在自己的构建流水线里控制上传、验证和切换默认版本时，可直接调用以下接口。

## GET /v1/releases

使用[项目 API Key](./http)。先查询当前环境的默认版本，保留其 ID 以便回滚。下文沿用 `api` 和 `auth` 变量。

```bash
api="$TASK_PLATFORM_API_URL/v1"
auth="Authorization: Bearer $TASK_PLATFORM_API_KEY"
curl -fsS -H "$auth" "$api/releases" | jq '{
  defaultReleaseId, releases: [.releases[] | {release_id, status}]
}'
```

响应含可为空的 `defaultReleaseId` 和 `releases` 数组。默认按创建时间倒序返回最多 50 条。传 `?taskContentHash=…` 时仅返回匹配哈希的最近 20 条。每项含 `release_id`、`commit_sha`、`task_content_hash`、`status`、`runtime_profile`、`manifest_json`、`created_at_ms` 和 `updated_at_ms`。`manifest_json` 是 JSON 字符串。

CLI 可能复用已有的 `ready` 版本。要确认流量指向哪个版本，请检查 `defaultReleaseId`。

## PUT /v1/releases/artifacts/{kind}/{sha256}

上传未经二次编码的归档字节，使用 `Content-Type: application/gzip`。`kind` 由小写字母、数字和连字符组成。CLI 使用 `code`、`deps-linux-amd64` 和 `deps-linux-arm64`。`sha256` 是上传字节的 64 位小写十六进制摘要。

成功返回 `201` 和 `{r2Key,sha256,sizeBytes}`。摘要不符返回 `400` 和 `{error:"SHA256_MISMATCH",expected,actual}`。将返回的对象地址更新到清单。文件虽带 `.tar.gz` 后缀，内容采用 gzip 压缩的 FlareTask `TPB1` 格式，请用 CLI 生成。

以下 Bash 示例需要 jq、已安装的 CLI 和一个空的 `BUILD_DIR`。先设定与项目密钥匹配的 `TASK_PLATFORM_PROJECT_ID`、`TASK_PLATFORM_ENV`。对含原生依赖的项目，发布前应单独确认每个目标架构均可加载依赖。当前构建器对两个架构复用一份依赖归档。

```bash
set -euo pipefail
flaretask build --out "$BUILD_DIR"
manifest=$(cat "$BUILD_DIR/manifest.json")

upload_bundle() {
  local kind="$1" file="$2" digest="$3"
  curl -fsS -X PUT -H "$auth" -H "Content-Type: application/gzip" \
    --data-binary "@$file" "$api/releases/artifacts/$kind/$digest"
}

sha=$(jq -er '.codeBundle.sha256' <<<"$manifest")
code=$(upload_bundle code "$BUILD_DIR/code-${sha:0:12}.tar.gz" "$sha")
manifest=$(jq --argjson ref "$code" '.codeBundle += $ref' <<<"$manifest")

for arch in amd64 arm64; do
  sha=$(jq -er --arg arch "linux/$arch" '.depsBundles[$arch].sha256' <<<"$manifest")
  dep=$(upload_bundle "deps-linux-$arch" "$BUILD_DIR/deps-${sha:0:12}.tar.gz" "$sha")
  manifest=$(jq --arg arch "linux/$arch" --argjson ref "$dep" \
    '.depsBundles[$arch] += $ref' <<<"$manifest")
done
```

## POST /v1/releases

JSON 正文包含 `manifest` 和 `status`。构建阶段可传 `building`、`verifying`、`ready` 或 `failed`。失败时可附 `failureReason`。可选的 `setAsDefault` 只有在 `ready` 时才会切换默认版本并同步计划。返回 `200` 和 `{releaseId,status}`。

下例登记一个已完成验证的版本，保留当前默认版本。先用[运行接口](./http-runs)传 `preferredReleaseId` 测试，再决定是否切换。

```bash
jq '{manifest: ., status: "ready", setAsDefault: false}' <<<"$manifest" |
  curl -fsS -H "$auth" -H "Content-Type: application/json" \
    --data-binary @- "$api/releases"
```

### 版本清单

| 字段 | 内容 |
| --- | --- |
| `schemaVersion` | 固定为数字 `2` |
| `releaseId`、`projectId`、`environment` | 非空字符串。每次新建使用全局唯一的版本 ID。项目与环境应匹配当前密钥 |
| `taskContentHash`、`commitSha`、`createdAt` | 任务内容哈希为 64 位小写十六进制，提交哈希可省略，创建时间为 ISO 时间 |
| `runtimeProfile`、`runtimeImageDigest` | `node22-slim`、`node22-media` 或 `node22-browser`，镜像摘要为 `sha256:` 加 64 位小写十六进制 |
| `codeBundle`、`depsBundles` | 代码引用，以及以 `linux/amd64` 和 `linux/arm64` 为键的依赖引用。每个引用含 `r2Key`、`sha256`、`sizeBytes`、`format`。CLI 写入 `tar.gz` |
| `tasks` | 至少一个任务。每项必填 `id`、`entrypoint` 和 `exportName` |
| `schedules` | 默认空数组。每项含 `id`、`taskId`、`cron`、可选 `timezone` 和 `enabled` |

CLI 会为[工作流](./workflows)条目添加 `workflow: true`，普通任务可省略此字段。调度器根据它启用持久等待和事件投递。

任务条目可指定 `runtime`、`machine`、`pool`、`requiredCaps`、`queueName`、`queueConcurrencyLimit` 和 `concurrencyLimit`。默认运行时为 `node22-slim`，资源池为 `cloudflare`。`machine` 接受 `lite`、`basic` 或 `standard-1` 至 `standard-4`，默认 `basic`。实际可用规格取决于执行环境。两个并发上限均为 1–10,000。

`timeoutSec` 默认 300，范围 1–604,800。`leaseDurationSec` 默认 60，范围 15–600。`retry` 支持以下配置。

| 字段 | 默认值 | 范围 |
| --- | --- | --- |
| `maxAttempts` | 3 | 1–20，含首次尝试 |
| `backoff` | `exponential` | `fixed` 或 `exponential` |
| `factor` | 2 | 1–10 |
| `initialDelayMs` | 2,000 | 200–300,000 |
| `maxDelayMs` | 120,000 | 500–3,600,000 |
| `randomize` | `true` | 布尔值 |
| `disconnectGraceSec` | 30 | 0–1,800 |

## 切换版本与停止接收任务

两个接口均使用 `POST`，无需正文。

| 路径 | 行为 |
| --- | --- |
| `/v1/releases/{releaseId}/rollback` | 将指定的 `ready` 版本设为默认，并同步其计划。返回 `{defaultReleaseId,rolledBack:true}`。不存在返回 `404`，状态不符返回 `409 RELEASE_NOT_READY_FOR_ROLLBACK` |
| `/v1/releases/{releaseId}/drain` | 将版本标记为 `draining`，返回 `{releaseId,status,activeRefCount}`。引用数汇总了调度分片中尚未结束的运行 |

先切换到另一个就绪版本并检查计划，再对原版本执行 `drain`。仍在运行的任务保留原版本。新请求选到已停止接收的版本会得到 `410`。`drain` 不会切换默认版本或删除文件，当前没有公开的永久删除版本接口。

## GET /v1/schedules

计划通过默认版本的 `schedules` 配置维护。`cron` 使用五字段表达式，例如 `0 9 * * 1-5`。`timezone` 接受 IANA 时区，默认为 `UTC`，`enabled` 默认为 `true`。从清单移除的计划会被停用，列表中仍可能看到记录。

```bash
curl -fsS -H "$auth" "$api/schedules" |
  jq '.schedules[] | {task_id, cron_expr, timezone, enabled, next_fire_ms}'
```

响应 `{schedules}` 按 `schedule_id` 升序列出计划，包含版本、队列、资源池、重试配置和上次、下次触发时间。触发时间字段 `last_fire_ms` 和 `next_fire_ms` 可为空。任务收到 `{scheduledAt,timezone,scheduleId}`。

## 管理环境密钥

名称须匹配 `^[A-Za-z_][A-Za-z0-9_]*$`。`value` 必须是字符串。`allowedPools` 为精确的池 ID 数组。省略或传 `null` 允许所有已授权的非开发池，`[]` 禁止所有池。平台不向开发机下发已存储的密钥。

| 请求 | 结果 |
| --- | --- |
| `GET /v1/secrets` | `{secrets:[{name,allowedPools,updatedAtMs}]}`，按名称排序，仅返回元数据 |
| `PUT /v1/secrets/{name}` | 创建或覆盖当前环境的值和池限制，返回 `{name,stored:true}` |
| `DELETE /v1/secrets/{name}` | 删除已存储的值，返回 `{name,deleted:true}`。已注入执行进程的值仍可能存在 |

从安全环境注入 `REPORT_TOKEN` 后可执行下例。批量导入前可先运行 `flaretask secrets sync --dry-run`。

```bash
jq -n '{value: env.REPORT_TOKEN, allowedPools: ["cloudflare"]}' |
  curl -fsS -X PUT -H "$auth" -H "Content-Type: application/json" \
    --data-binary @- "$api/secrets/REPORT_TOKEN"
curl -fsS -H "$auth" "$api/secrets"
```

## POST /v1/pools/{poolId}/runners/{runnerId}/revoke

对 URL 中的两个 ID 分别编码。无需正文。必须使用同一租户、已获池授权项目的有效 API Key，且权限包含 `*` 或 `runners:revoke`。

成功时已登记的 Runner 被标为 `revoked`，在线会话收到 `kick` 并断开。返回 `{kickedSockets}`，离线时可以为零。缺少授权头返回 `401`，权限不足或 Runner 不属于该池返回 `403`。详见 [Runner 协议](./protocol)。

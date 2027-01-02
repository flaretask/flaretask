# 版本、定时与密钥 HTTP 接口

日常发布代码只需运行 `npm run deploy`（或 `npx flaretask deploy`），CLI 会自动完成打包、校验、上传和定时同步。只有当你在自研定制化 CI 流水线或内部运维后台时，才需要直接调用以下管理接口。

## 1. 查询版本列表（`GET /v1/releases`）

```bash
api="$TASK_PLATFORM_API_URL/v1"
auth="Authorization: Bearer $TASK_PLATFORM_API_KEY"

curl -fsS -H "$auth" "$api/releases" | jq '{
  defaultReleaseId,
  releases: [.releases[] | { release_id, status }]
}'
```

返回当前环境的默认生效版本 `defaultReleaseId` 以及最近 50 条版本记录（传入 `?taskContentHash=<64位哈希>` 可按内容哈希精确查找已有版本）。

## 2. 上传构建包并注册版本

1. **`PUT /v1/releases/artifacts/{kind}/{sha256}`** —— 上传由 `npx flaretask build --out "$BUILD_DIR"` 生成的 `.tar.gz` 二进制归档（`Content-Type: application/gzip`，单次 PUT 上限 `64 MiB`）。`kind` 取值为 `code`、`deps-linux-amd64` 或 `deps-linux-arm64`。对于超过 `16 MiB` 的大型依赖包（最高支持 **`512 MiB`**），可使用 **`POST /v1/releases/artifacts/{kind}/{sha256}/multipart?action=start|part|complete|abort`**（每片最高 `16 MiB`，合并时流式校验 SHA-256）。校验通过返回 `201` 与 `{r2Key, sha256, sizeBytes}`。
2. **`POST /v1/releases`** —— 提交 `{ manifest, status: "ready", setAsDefault: true }`。当 `status` 为 `"ready"` 且 `setAsDefault` 为 `true` 时，自动切换环境默认版本并同步其中的 Cron 定时计划。

```bash
set -euo pipefail
npx flaretask build --out "$BUILD_DIR"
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

jq '{ manifest: ., status: "ready", setAsDefault: false }' <<<"$manifest" |
  curl -fsS -H "$auth" -H "Content-Type: application/json" --data-binary @- "$api/releases"
```

*（注：当配置了 `build.external` 时，`flaretask build` 会分别针对 `linux/amd64` 与 `linux/arm64` 自动筛选对应架构的原生平台依赖。）*

### 版本清单核心字段（`schemaVersion: 2`）

| 字段 | 说明 |
| --- | --- |
| `releaseId`、`projectId`、`environment` | 全局唯一版本 ID，以及与当前 API 密钥匹配的项目和环境名 |
| `taskContentHash`、`runtimeProfile` | 64 位十六进制内容摘要与运行时标识（如 `node24-slim`） |
| `codeBundle`、`depsBundles` | 已上传的 R2 归档引用（含 `r2Key`、`sha256`、`sizeBytes`、`format: "tar.gz"`） |
| `tasks` | 任务元数据列表（含 `id`、`workflow?`、`pool`、`machine`、`requiredCaps`、`timeoutSec`、`retry` 等） |
| `schedules` | 定时计划列表（含 `id`、`taskId`、`cron`、`timezone`、`enabled`） |

## 3. 版本回滚与下线引流（Rollback & Drain）

| 接口路径 | 作用说明 |
| --- | --- |
| `POST /v1/releases/{releaseId}/rollback` | 将指定的 `ready` 版本立即设为环境默认版本，并同步该版本的定时计划（返回 `{defaultReleaseId, rolledBack: true}`） |
| `POST /v1/releases/{releaseId}/drain` | 将旧版本标记为 `draining`（停止接新单），新指定该版本的请求会收到 `410 RELEASE_DEPRECATED`，已在跑的任务正常跑完（返回剩余活跃引用数 `activeRefCount`） |

## 4. 查看当前定时任务（`GET /v1/schedules`）

```bash
curl -fsS -H "$auth" "$api/schedules" |
  jq '.schedules[] | { task_id, cron_expr, timezone, enabled, next_fire_ms }'
```

定时计划随默认版本的切换或回滚自动同步更新，无需手动逐条增删。

## 5. 管理环境密钥与吊销执行器

### 运行时密钥接口（`/v1/secrets`）

变量名须匹配 `^[A-Za-z_][A-Za-z0-9_]*$`。平台使用独立派生的 AES-256-GCM 密钥在 D1 中加密保存，查询接口只返回名称与授权池，绝不回显明文：

| 请求 | 结果说明 |
| --- | --- |
| `GET /v1/secrets` | 返回 `{ secrets: [{ name, allowedPools, updatedAtMs }] }` |
| `PUT /v1/secrets/{name}` | 请求体 `{ "value": "...", "allowedPools": ["cloudflare"] }`（传 `null` 表示允许所有非开发池），返回 `{ name, stored: true }` |
| `DELETE /v1/secrets/{name}` | 删除该密钥，返回 `{ name, deleted: true }` |
| `POST /v1/secrets/reencrypt` | 在零停机密钥轮换期间，使用当前主密钥（`VAULT_ENCRYPTION_SECRET` 或 `JWT_SIGNING_SECRET`）重新加密该环境下的全部密钥（返回 `{ rotated }`） |

```bash
jq -n '{ value: env.REPORT_TOKEN, allowedPools: ["cloudflare"] }' |
  curl -fsS -X PUT -H "$auth" -H "Content-Type: application/json" \
    --data-binary @- "$api/secrets/REPORT_TOKEN"
```

### 死信与失败告警 Webhook（`/v1/webhooks`）

注册 HTTPS 回调地址（需要 `webhooks:read/write`、`releases:read/write` 或 `*` 权限），当任务进入死信队列（`run.dlq`）或到达终态（`run.failed`、`run.succeeded`、`run.cancelled`）时自动推送 JSON 告警；也可在控制面 Worker 直接配置零代码全局环境变量 `ALERT_WEBHOOK_URL` 与 `ALERT_WEBHOOK_SECRET`。

| 请求 | 结果说明 |
| --- | --- |
| `GET /v1/webhooks` | 列出当前环境已注册的 Webhook 元数据（不回显签名密钥明文） |
| `PUT /v1/webhooks` | 新增或更新 `{ "url": "https://...", "secret": "...", "events": ["run.dlq"], "enabled": true }` |
| `DELETE /v1/webhooks/{webhookId}` | 删除指定告警 Webhook（返回 `{ webhookId, deleted: true }`） |

配置签名 `secret` 后，每次推送都会携带 `x-flaretask-event`、`x-flaretask-delivery` 以及基于 `"<unix秒>.<原始JSON正文>"` 计算的 HMAC-SHA256 请求头 `x-flaretask-signature: t=<unix秒>,v1=<hex>`。

### 吊销自托管执行器（`POST /v1/pools/{poolId}/runners/{runnerId}/revoke`）

需要项目密钥具备 `runners:revoke` 或 `*` 权限。调用后立即将 D1 中的 Runner 标记为 `revoked`，并主动踢下线所有存活的 WebSocket 连接（返回 `{ kickedSockets }`）。

# HTTP API 概览

FlareTask 提供基于 JSON 的 HTTP API。服务端可以直接用项目密钥提交任务，再把单次运行的短期只读令牌交给需要查看进度的用户。

## 连接控制面

将 `TASK_PLATFORM_API_URL` 设为部署的根地址，末尾不加 `/v1`。从安全配置注入 `TASK_PLATFORM_API_KEY`。以下示例使用 Bash、curl 和 jq，示例域名、任务名和 ID 请替换成自己的值。

```bash
export TASK_PLATFORM_API_URL="https://api.example.com"
curl -fsS "$TASK_PLATFORM_API_URL/healthz"
curl -fsS "$TASK_PLATFORM_API_URL/v1/releases" \
  -H "Authorization: Bearer $TASK_PLATFORM_API_KEY"
```

健康检查成功说明网关能响应。再检查 `defaultReleaseId` 是否指向包含目标任务的就绪版本。首次发布可参考[部署指南](./deployment)。

## 凭据与权限

| 凭据 | 传递方式 | 权限范围 |
| --- | --- | --- |
| 项目 API Key | `Authorization: Bearer …` | 由密钥确定租户、项目和环境。按授权范围访问资源，需保存在服务端 |
| 运行只读令牌 | 同一请求头 | 仅允许读取指定运行的详情、等待结果、日志及产物列表 |
| 尝试令牌 | 同一请求头 | 由调度器随任务下发，用于本次执行的回调、日志、产物及子任务 |
| Runner 凭据 | WSS 升级请求的 `token` 参数 | 自托管使用登记的 Runner 令牌，开发机使用授权的非生产项目密钥 |
| 对象下载链接 | 使用完整签名 URL | 持有者可在过期前读取单个对象，无需额外请求头 |

项目密钥支持 `runs:read`、`runs:write`、`releases:read`、`releases:write`、`secrets:read` 和 `secrets:write`，读写权限分别授予。发送[工作流事件](./http-runs)需要 `runs:write`。查看计划需要 `releases:read`，死信队列沿用运行权限。连接与撤销 Runner 分别使用 `runners:connect` 和 `runners:revoke`。拥有 `*` 的密钥具有全部权限。浏览器跨域调用前需配置代理或跨域策略。

## 给用户查看单次运行

服务端触发已发布的任务，设置 `issuePublicReadToken` 即可取得 `publicAccessToken`。传入 `{}` 默认有效 900 秒，`ttlSec` 接受 30 至 86,400 的整数。

```bash
response=$(curl -fsS "$TASK_PLATFORM_API_URL/v1/runs" \
  -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"taskId":"report.build","input":{"period":"2026-10"},"idempotencyKey":"report:2026-10","issuePublicReadToken":{"ttlSec":600}}')
run_id=$(jq -er '.runId' <<<"$response")
read_token=$(jq -er '.publicAccessToken' <<<"$response")
curl -fsS "$TASK_PLATFORM_API_URL/v1/runs/$run_id" \
  -H "Authorization: Bearer $read_token"
```

只向获授权的用户返回 `runId` 和 `publicAccessToken`。日志、输出与产物也在可读范围内，写入前清除敏感信息。只读令牌不能列出运行、触发、取消、重放、管理版本或访问其他运行。当前没有独立的令牌续期接口。

## 请求与响应约定

- HTTP 示例使用 HTTPS 和 `application/json`。发布包与产物直接发送二进制正文。逐段编码 URL 路径参数，查询参数用 `--data-urlencode` 传递。
- 接口通常返回 `200`。文件上传返回 `201`，接受异步运行或日志返回 `202`。任务执行结果以运行状态为准。
- 带 `Ms` 或 `_ms` 的时间戳使用 Unix 毫秒，`Sec` 表示秒，ISO 时间推荐使用 UTC 的 `Z` 后缀。列表行可能采用下划线字段，详情使用驼峰字段。
- `runId` 包含分片信息。请原样保存并回传服务端给出的 ID。重试触发请求时复用原来的 `idempotencyKey` 和相同输入。

## 公开端点与下载

| 请求 | 成功返回 |
| --- | --- |
| `GET /healthz` | `{"ok":true,"version":"0.2.0","env":"development"}`。`env` 表示控制面部署环境 |
| `GET /`、`GET /console` | 控制台 HTML。读取项目数据仍要提供凭据 |
| `GET /v1/r2/signed?key=…&exp=…&sig=…` | 原始对象内容及其 Content-Type。`exp` 为 Unix 秒，签名无效或过期返回 `403`，对象不存在返回 `404` |

从产物列表取得完整 `downloadUrl`，不要自行拼接或改写查询参数。下载链接有独立的到期时间，避免记录或转发包含签名的 URL。

## 处理失败

先判断 HTTP 状态，再解析可用的 JSON 错误字段。常见字段有 `error`、`message`、`details`，执行回调也会用 `accepted` 和 `reason`。网关或运行时错误可能返回非 JSON 正文。

```json
{
  "error": "IDEMPOTENCY_CONFLICT",
  "message": "Idempotency key already used with different taskId or input payload",
  "existingRunId": "run_s0_0abcd1234efgh5678ij"
}
```

| 状态 | 建议操作 |
| --- | --- |
| `400` | 检查输入校验详情、延迟格式或上传文件摘要 |
| `401`、`403` | 检查凭据、令牌期限、运行 ID 和资源池权限 |
| `404` | 确认当前项目环境、版本、任务、运行或对象是否存在 |
| `409` | 检查幂等键冲突、版本是否就绪或租约是否仍有效 |
| `410`、`422` | 改用可接收新任务的就绪版本 |
| 网络错误、`5xx` | 先确认写入结果。对可安全重试的请求采用有上限的退避 |

继续阅读[运行与产物](./http-runs)、[版本与管理](./http-releases)及 [Runner 协议](./protocol)。

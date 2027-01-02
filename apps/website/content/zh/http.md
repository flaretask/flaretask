# HTTP API 鉴权与只读令牌

FlareTask 在 `/v1` 路径下提供标准的 JSON HTTP 接口。

> [!TIP] 如果你的后端是 TypeScript 或 Node.js
> 日常开发无需手拼 HTTP 请求——直接使用 [`@flaretask/sdk`](./trigger) 即可获得完整的类型提示与自动重试解包。只有当你的业务后端使用 **Python、Go、PHP、Java、Ruby** 或 Shell 脚本调用任务时，才需要查阅本章。

## 1. 服务根地址与健康检查

将 `TASK_PLATFORM_API_URL` 设为部署的根地址（末尾不带 `/v1`），并在服务端安全保管 `TASK_PLATFORM_API_KEY`（在任务目录运行 `npm run env` 即可查看这两项）：

```bash
export TASK_PLATFORM_API_URL="https://api.example.com"

curl -fsS "$TASK_PLATFORM_API_URL/healthz"
curl -fsS "$TASK_PLATFORM_API_URL/v1/releases" \
  -H "Authorization: Bearer $TASK_PLATFORM_API_KEY"
```

- `GET /healthz` 无需鉴权，返回 `{"ok":true,"version":"0.3.1","env":"production"}`。
- `GET /v1/releases` 用于确认密钥有效，并查看当前环境正在生效的默认版本 `defaultReleaseId`。

## 2. 凭据类型与权限范围

| 凭据类型 | 传递方式 | 权限边界 |
| --- | --- | --- |
| **项目 API 密钥** | `Authorization: Bearer <key>` | 绑定到特定项目与环境，拥有提交和管理权限，**必须只保存在服务端** |
| **单次运行只读令牌** | `Authorization: Bearer <token>` | 触发任务时按需签发的短期 `publicAccessToken`，**仅能读取这一条 `runId`** 的状态、日志和文件，无法触发或查看其他任务 |
| **执行尝试令牌** | `Authorization: Bearer <token>` | 平台派发任务时临时签发给执行器，用于上报心跳、实时日志和子任务 |
| **Runner 连接令牌** | `wss://` 握手子协议 `Sec-WebSocket-Protocol: flaretask.v2, flaretask-auth.<base64url>`（或 `Authorization: Bearer`） | 供[自有服务器或开发调试机](./runners)安全建立长连接，避免密钥泄露在 URL 访问日志中 |
| **文件签名下载链接** | URL 自带 `?key=…&exp=…&sig=…` | 产物和大体积结果接口返回的临时下载链接，有效期内直接 GET 即可下载 |

### 项目密钥权限细项（Scopes）

一键引导部署生成的项目密钥默认包含 `releases:read`、`releases:write`、`runs:read`、`runs:write`、`runs:input:read`、`secrets:read`、`secrets:write` 和 `runners:revoke`（`*` 代表拥有全部权限）。其中查看未脱敏原始输入（`GET /v1/runs/{runId}/input`）专门要求具备 `runs:input:read` 或 `*` 权限。

## 3. 为前端签发「单条运行专属」短期只读令牌

如果你想让某个已登录的前端用户直接轮询**他自己刚发起的那一条任务进度**，同时绝不暴露服务端项目密钥，可以在触发任务时加上 `issuePublicReadToken`：

```bash
response=$(curl -fsS "$TASK_PLATFORM_API_URL/v1/runs" \
  -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "taskId": "report.summary",
    "input": { "rows": [10, 20] },
    "issuePublicReadToken": { "ttlSec": 600 }
  }')

run_id=$(jq -er '.runId' <<<"$response")
read_token=$(jq -er '.publicAccessToken' <<<"$response")

curl -fsS "$TASK_PLATFORM_API_URL/v1/runs/$run_id" \
  -H "Authorization: Bearer $read_token"
```

- `ttlSec` 默认 `900` 秒（15 分钟），可设 `30–86,400` 秒。
- 持有 `publicAccessToken` 的用户也能读取该次运行的日志和上传文件，因此请勿在任务日志里打印服务端私密密钥。

## 4. 请求约定与常见 HTTP 状态码

- **数据格式**：常规接口使用 `application/json`；上传代码包或产物文件时直接发送二进制字节流。
- **时间单位**：以 `Ms` 或 `_ms` 结尾的字段为 Unix 毫秒时间戳；以 `Sec` 结尾的字段为整数秒。
- **成功状态码**：常规查询返回 `200`；文件上传返回 `201`；异步任务提交与日志上报接收成功返回 `202`。

```json
{
  "error": "IDEMPOTENCY_CONFLICT",
  "message": "Idempotency key already used with different taskId or input payload",
  "existingRunId": "run_s0_0abcd1234efgh5678ij"
}
```

| HTTP 状态码 | 原因与处理建议 |
| --- | --- |
| `400` | 请求字段格式不合法、`delay` 写法错误或上传文件 SHA-256 校验不一致 |
| `401` / `403` | 缺少请求头、令牌已过期，或当前密钥不包含所需权限范围 |
| `404` | 当前项目环境下找不到对应的运行记录、任务 ID 或发布版本 |
| `409` | `IDEMPOTENCY_CONFLICT`（幂等键复用但参数不同）或目标版本尚未就绪 |
| `410` / `422` | 显式指定的旧版本已停用（`RELEASE_DEPRECATED`）或构建失败 |
| `413` | `PAYLOAD_TOO_LARGE`（单次 PUT 代码包与产物上限 `64 MiB`，分片上传最高支持 `512 MiB`；单批日志上限 `2 MiB`） |
| `5xx` 或网络中断 | 采用退避重试；重试 `POST /v1/runs` 时请务必沿用同一个 `idempotencyKey` 以防重复创建任务 |

接下来可继续查阅[运行、日志与文件接口](./http-runs)、[版本、定时与密钥接口](./http-releases)或[执行器通信协议](./protocol)。

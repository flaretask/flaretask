# 运行时密钥管理

FlareTask 按项目和环境保存任务所需的环境变量。给每个密钥明确指定可以读取它的执行池，任务代码通过 `process.env` 使用这些值。

## 选择授权范围

| 设置 | 哪些池能收到密钥 |
| --- | --- |
| `--pools cloudflare` | 仅托管池 |
| `--pools self-hosted:render` | 仅指定的自托管池 |
| `--pools cloudflare,self-hosted:render` | 两个指定池 |
| 省略 `--pools` 或 API 传 `allowedPools: null` | 当前项目环境中的所有非开发池 |
| API 传 `allowedPools: []` | 没有执行池获授权 |

池 ID 按完整字符串匹配。即使把 `dev:*` 池列入名单，平台也不会下发服务端密钥。授权粒度为执行池，同一项目环境中在该池运行的其他任务也可能取得密钥。把信任范围不同的任务放在不同的池中。

## 预览并同步

使用专用的 `.env.tasks`，仅放任务需要的变量。将文件加入版本控制忽略清单。切勿把部署 API Key、Runner 令牌或控制面签名密钥一并上传。

```dotenv
RECEIPT_REGION=eu
export RECEIPT_PREFIX="Invoice #"
```

先在终端设置目标环境的 `TASK_PLATFORM_API_URL` 和 `TASK_PLATFORM_API_KEY`。执行预览并确认 `synced` 中的名称，再执行第二条命令。

```sh
flaretask secrets sync --env-file .env.tasks --pools self-hosted:render --dry-run
flaretask secrets sync --env-file .env.tasks --pools self-hosted:render
```

预览只解析本地文件，不验证远程凭证或池 ID。实际同步逐项写入，覆盖同名变量的值和授权范围。中途出错时，前面成功的写入仍会保留。文件中缺少的旧变量不会自动删除。

变量名必须匹配 `[A-Za-z_][A-Za-z0-9_]*`。解析器支持空行、注释、`export`、单引号和双引号，双引号内可以写 `\n`、`\r` 和 `\t`。重复名称取最后一个值，不合法的行会被跳过。请勿依赖多行解析或变量展开。

## 在任务中读取

```ts
import { AbortTaskRunError, task } from "@flaretask/sdk"

export const checkReceiptConfig = task({
  id: "receipt.check-config",
  pool: "self-hosted:render",
  async run() {
    if (!process.env.RECEIPT_REGION) {
      throw new AbortTaskRunError("Missing RECEIPT_REGION")
    }
    return { configured: true }
  },
})
```

在 `run` 内检查配置，避免构建时导入模块就要求存在生产密钥。验证任务只返回是否配置成功，不向日志、错误消息或任务输出写入值。

## 查看与删除

```sh
curl -fsS -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/secrets"
```

列表只返回 `name`、`allowedPools` 和 `updatedAtMs`。需要单独更新时使用 `PUT /v1/secrets/{name}`，JSON 请求体包含字符串 `value` 和可选的 `allowedPools`。每次更新都应明确授权范围。

确认任务不再依赖该变量后，按名称删除。

```sh
curl -fsS -X DELETE -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/secrets/RECEIPT_REGION"
```

## 轮换与故障恢复

控制面使用从 `JWT_SIGNING_SECRET` 派生的 AES-256-GCM 密钥加密值，并将密文和随机 IV 保存在 D1。托管和自托管执行器会接触获准使用的明文，Supervisor 通过标准输入传给任务子进程。

更新或删除无法收回已发出的值，排队中的任务也可能持有缓存。轮换第三方凭证时，先同步新值并运行验证任务，再按业务要求停用旧值。如果密钥泄露，应在签发方立即吊销。更换控制面签名密钥前须安排密文迁移或重新导入，否则旧值将无法解密。

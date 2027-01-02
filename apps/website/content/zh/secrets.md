# 调用外部 API 与配置密钥

真实的后台任务几乎都要和第三方服务打交道：用 Resend 发邮件、调 OpenAI / Claude 生成内容、或者连 Supabase 读写数据库。

新手最容易踩的一个坑是：**把 `OPENAI_API_KEY` 写在了 Next.js 网站的 `.env.local` 里，结果云端任务报错说读不到密钥。** 原因很简单——你的后台任务运行在 Cloudflare 的独立容器里，不在你的 Next.js 服务器上。你只需要把任务用到的密钥存进 **FlareTask 运行时密钥（Secrets）**，任务运行时就能直接从 `process.env` 里读到了。

## 1. 给云端任务添加密钥（两种方法任选）

假设我们要配置一个发邮件的 `RESEND_API_KEY`（或 `OPENAI_API_KEY`）：

### 方法 A：在网页控制台里点两下添加 *（最简单，推荐新手）*

1. 在你的任务项目目录里打开云端控制台：

```sh
npm run dashboard
```

*（如果是在已有 Next.js 项目里安装的 CLI，运行 `npx flaretask dashboard`。）*
2. 切换到顶部的 **Secrets（密钥）** 标签页。
3. 填入变量名（例如 `RESEND_API_KEY`）和对应的密钥值，点击保存。

保存后**不需要重新部署代码**，接下来每一次云端任务运行都能直接读到 `process.env.RESEND_API_KEY`！

### 方法 B：用命令行从文件批量导入

如果有好几个密钥想一次性同步，可以在本地新建一个 `.env.tasks` 文件（记得把 `.env.tasks` 加进 `.gitignore`，不要提交到 Git）：

```dotenv
RESEND_API_KEY=re_your_api_key
OPENAI_API_KEY=sk_your_api_key
```

先加 `--dry-run` 预览一下识别出的变量名，确认无误后再同步到默认的 `cloudflare` 执行池：

```sh
npx flaretask secrets sync --env-file .env.tasks --pools cloudflare --dry-run
npx flaretask secrets sync --env-file .env.tasks --pools cloudflare
```

> [!TIP] 不用手动配连接环境变量
> 只要你在当前项目目录里执行过引导部署（`npm run deploy` 或 `npx flaretask deploy`），`flaretask secrets` 命令会自动识别 `.flaretask/` 目录里的云端连接信息，直接就能用。

## 2. 在任务里读取密钥并调用外部接口

新建 `workers/email.ts`，在 **`run()` 函数内部**读取 `process.env.RESEND_API_KEY` 并发起请求：

```ts
import { AbortTaskRunError, schemaTask } from "@flaretask/sdk"
import { z } from "zod"

export const sendWelcomeEmail = schemaTask({
  id: "email.welcome",
  schema: z.object({
    to: z.string().email(),
    name: z.string().min(1),
  }),
  retry: { maxAttempts: 3, initialDelayMs: 2000 },
  async run({ to, name }, ctx) {
    const apiKey = process.env.RESEND_API_KEY
    if (!apiKey) {
      throw new AbortTaskRunError("请先在 FlareTask 控制台 Secrets 中配置 RESEND_API_KEY")
    }

    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: "hello@yourdomain.com",
        to,
        subject: `欢迎加入，${name}！`,
        html: `<p>很高兴见到你，${name}。</p>`,
      }),
      signal: ctx.signal,
    })

    if (res.status >= 400 && res.status < 500 && res.status !== 429) {
      // 4xx 参数或邮箱地址错误：重试也没用，直接终止
      throw new AbortTaskRunError(`邮件接口拒绝请求 (${res.status})`)
    }
    if (!res.ok) {
      // 429 限流或 5xx 临时抖动：抛出普通 Error，FlareTask 会自动退避重试！
      throw new Error(`邮件接口临时繁忙 (${res.status})`)
    }

    const data = (await res.json()) as { id: string }
    ctx.logger.info("欢迎邮件发送成功", { emailId: data.id })
    return { emailId: data.id }
  },
})
```

这段代码里藏着两个非常实用的实战技巧：
- **一定要在 `run()` 里面读 `process.env`（不要写在文件最顶部）**：因为打包构建时 CLI 会在你本机加载任务文件检查导出项；把读取密钥放在 `run()` 里，本机打包时就算没配生产密钥也绝不会报错。
- **区分「立刻停止」和「自动重试」**：缺密钥或参数填错时抛 `AbortTaskRunError`，立刻失败不浪费次数；遇到对方服务器 `429` 限流或 `500` 临时故障时抛普通的 `new Error()`，FlareTask 会自动等几秒帮你重发！

## 3. 本地 `npm run dev` 开发时怎么读密钥？

为了保护生产环境安全，云端保存的密钥**永远不会反向下载到本机开发模式**。在自己电脑上运行 `npm run dev` 调试时：
- 任务直接运行在你的本地 Node.js 进程里，会自动继承你终端里的环境变量。
- 你可以把**测试环境专用**的 Key 写进本地 `.env.dev`，然后用 `NODE_OPTIONS="--env-file=.env.dev" npm run dev` 启动即可（切勿把真实扣费或群发客户的生产密钥直接拿来跑本地测试）。

## 4. 查看或更新单个密钥

密钥用 AES-256-GCM 加密存储，列表只显示名称和更新时间，不会回显明文：

```sh
npx flaretask secrets list
npx flaretask secrets set RESEND_API_KEY --from-env RESEND_API_KEY
```

> [!DETAILS] 进阶说明：按执行池隔离密钥权限与删除密钥
> 如果你后续除了默认的 Cloudflare 容器外，还接入了[自有服务器（Self-hosted Runners）](./runners)，可以通过 `--pools` 精确控制哪些机器能拿到这个密钥：
>
> | `--pools` 参数 | 哪些环境能收到该密钥 |
> | --- | --- |
> | `--pools cloudflare` | 仅 Cloudflare 托管容器可读 |
> | `--pools self-hosted:gpu` | 仅 `self-hosted:gpu` 自托管服务器池可读 |
> | `--pools cloudflare,self-hosted:gpu` | 上述两个池均可读 |
> | 省略 `--pools` | 当前项目环境下的所有非开发池均可读 |
>
> 需要删除某个密钥时，可直接在 `npm run dashboard` 的 **Secrets** 页面删除，或查看[密钥管理 HTTP 接口](./http-releases)。更新或删除密钥对新启动的任务立即生效，已在运行中的进程不受影响。

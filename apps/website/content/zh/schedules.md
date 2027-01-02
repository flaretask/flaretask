# 定时任务（Cron）

想让某个任务每天早上 9 点自动汇总日报、每 5 分钟同步一次状态，或者每月 1 号自动生成账单？用 `schedules.task()` 写上 Cron 表达式和时区即可，不需要额外配置外部定时器。

> [!TIP] 只是想「用户注册 24 小时后发一封跟进邮件」？
> 这种针对单个用户的**一次性延迟**不需要写 Cron 定时任务！直接在调用普通任务时传 `{ delay: "24h" }` 更简单——详见[并发、延迟与防重](./queues)。

## 1. 写一个定时任务

新建 `workers/digest.ts` 并导出一个 `schedules.task`：

```ts
import { schedules } from "@flaretask/sdk"

export const weekdayDigest = schedules.task({
  id: "digest.weekday",
  cron: {
    pattern: "0 9 * * 1-5",
    timezone: "Asia/Shanghai",
    environments: ["production"], // 可选：仅在 production 生效，staging/预览环境自动禁用
  },
  circuitBreaker: {
    maxConsecutiveFailures: 5, // 可选：连续失败 5 次自动熔断暂停，防止故障空烧账单
  },
  async run({ timestamp, timezone }, ctx) {
    const localDate = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      dateStyle: "short",
    }).format(timestamp)

    ctx.logger.info("开始生成早报", { localDate, timezone })
    // 在这里查询昨日数据、发送飞书/企微/邮件通知等
    return { sentForDate: localDate }
  },
})
```

- `0 9 * * 1-5` 代表**每周一至周五（`1-5`）上午 9:00**。
- `timezone` 支持所有标准时区名称（例如中国时间填 `"Asia/Shanghai"`，美东填 `"America/New_York"`，默认 `"UTC"`）。如果直接按 UTC 计时，也可以简写成 `cron: "0 1 * * 1-5"`。

## 2. 在本地立刻手动测一次（不用等到明天早上 9 点！）

很多新手写完定时任务会犯愁：「我现在怎么知道它写对了没有？」在本地运行 `npm run dev` 时，你可以随时手动触发它：

- **在本地网页控制台点一下触发**：打开 `npm run dev` 终端打印的本地 Dashboard 链接，在手动触发区域填入任务 ID `digest.weekday`，输入 JSON `{"scheduledAt":"2027-01-04T01:00:00Z","timezone":"Asia/Shanghai"}`，点击提交就能立刻跑一次！
- **或者临时写在 `trigger.ts` 里保存自动跑**：

```ts
import { tasks } from "@flaretask/sdk"

await tasks.trigger("digest.weekday", {
  scheduledAt: new Date().toISOString(),
  timezone: "Asia/Shanghai",
})
```

每次保存代码，本地就会立刻执行并打印结果，调通之后再恢复 `trigger.ts` 即可。

## 3. 部署上线、查看下次执行时间与关闭定时

本地验证通过后，按 **Ctrl+C** 停止开发模式并部署：

```sh
npm run deploy
```

1. **确认定时清单**：部署确认时，终端会清楚列出本次即将启用或停用的定时计划，核对无误后输入 `y` 回车。
2. **在控制台查看下次触发时间**：运行 `npm run dashboard` 打开云端控制台，切换到 **Schedules（定时计划）** 标签页，就能看到 `digest.weekday` 的 Cron 规则以及精确的下次运行时间。
3. **修改时间或停用**：修改代码里的 `cron` 表达式（或者直接删掉这个定时任务文件），再次执行 `npm run deploy`，云端就会自动更新计划并停用已移除的旧定时任务！

## 4. 常用五段式 Cron 速查表

五段式 Cron 从左到右依次为：**`分钟` (0–59) · `小时` (0–23) · `每月几号` (1–31) · `月份` (1–12) · `星期几` (0–7，0 和 7 都代表周日)**。

| Cron 表达式 | 什么时候自动执行 |
| --- | --- |
| `*/5 * * * *` | 每隔 5 分钟执行一次 |
| `0 * * * *` | 每小时整点执行一次 |
| `0 9 * * *` | 每天早上 9:00 |
| `0 9 * * 1-5` | 每周一至周五早上 9:00（工作日） |
| `15 8,18 * * *` | 每天早上 8:15 和下午 18:15 各一次 |
| `0 0 1 * *` | 每月 1 号凌晨 00:00 |

## 5. 任务函数会收到哪些时间参数？

| 参数字段 | 作用说明 |
| --- | --- |
| `timestamp` | JavaScript `Date` 对象，代表**计划应当触发的那一刻** |
| `scheduledAt` | 同一个计划触发时刻的 UTC ISO 字符串 |
| `timezone` | 你设置的时区名称（默认 `"UTC"`） |
| `scheduleId` | 定时计划编号（格式为 `sched_<任务ID>`） |

> [!TIP] 统计日报日期时，优先用参数里的 `timestamp` 而不是 `new Date()`
> 假设某个任务定在 `23:59` 跑，如果排队或容器冷启动花了几秒钟跨过了零点，`new Date()` 就变成第二天了；而参数里的 `timestamp` 始终精确对应计划触发的那一分钟，算出来的报表日期永远不会错位。

> [!DETAILS] 底层细节：防重触发、失败熔断器、环境过滤与夏令时
> - **天然防重复**：FlareTask 基于 Cloudflare Durable Object Alarms 驱动定时调度，每次触发都会绑定唯一幂等键 `cron:<scheduleId>:<秒级时间戳>`，不会重复触发同一时刻的任务。
> - **失败熔断保护（`circuitBreaker`）**：配置 `maxConsecutiveFailures` 后，若某个定时任务连续多次彻底失败（耗尽重试），调度器会自动暂停该计划（`paused_reason: "CIRCUIT_OPEN"`），避免上游接口挂了还在后台默默消耗容器算力。修复后调用 `POST /v1/schedules/<scheduleId>/resume`（或重新部署）即可恢复。
> - **按环境启停（`environments`）**：在 `cron` 对象或顶层选项里配置 `environments: ["production"]`（不区分大小写），即可保证生产专属定时任务部署到 `staging` 或预览环境时自动禁用。
> - **一键筛选所有定时运行记录**：系统会自动给定时触发的记录打上 `schedule` 和 `schedule:sched_<任务ID>` 标签，方便在控制台或 `runs.list({ tag: "schedule" })` 中单独筛选。
> - **夏令时注意**：中国时区（`Asia/Shanghai`）无夏令时影响；若面向欧美时区且要求绝对均匀的时间间隔，建议选用 `"UTC"`。

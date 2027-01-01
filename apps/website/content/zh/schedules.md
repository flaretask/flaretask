# 定时任务与时区

用 `schedules.task` 定义重复执行的任务。把 Cron 表达式和时区写进任务定义，FlareTask 在切换默认版本时同步计划。调度器通过 [Durable Object Alarms](https://developers.cloudflare.com/durable-objects/api/alarms/) 在指定时间唤醒并处理到期任务。

## 每个工作日上午九点执行

在 `workers/digest.ts` 中导出下面的任务。它以计划触发时间计算上海当地日期，即使队列发生延迟，也能归到正确的业务日。

```ts
import { queue, schedules } from "@flaretask/sdk"

export const digest = schedules.task({
  id: "digest.weekday",
  cron: { pattern: "0 9 * * 1-5", timezone: "Asia/Shanghai" },
  queue: queue({ name: "digests", concurrencyLimit: 1 }),
  async run({ timestamp, timezone, scheduledAt, scheduleId }, ctx) {
    const day = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      dateStyle: "short",
    }).format(timestamp)
    ctx.logger.info("Preparing digest", { scheduleId, scheduledAt, day })
    return { day }
  },
})
```

`1-5` 指周一至周五，法定节假日仍需在业务代码中处理。只需 UTC 时，可以把 `cron` 简写为 `"0 1 * * 1-5"`。也可以搭配顶层 `timezone` 字段，Cron 对象内的 `timezone` 优先。

## 读取计划时间

| 输入字段 | 含义 |
| --- | --- |
| `scheduledAt` | 计划触发时刻的 UTC ISO 字符串 |
| `timestamp` | SDK 从 `scheduledAt` 创建的 `Date` 对象 |
| `timezone` | IANA 时区名，默认 `UTC` |
| `scheduleId` | 计划标识，类型为可选字符串。CLI 构建的计划使用 `sched_` 加任务 ID |

使用 `timestamp` 和 `timezone` 计算业务日期。`Date.now()` 表示执行器当前时间，两者可能相差一次排队或重试的时间。

## 编写五段 Cron

从左到右依次是分钟、小时、月内日期、月份和星期。取值分别为 0–59、0–23、1–31、1–12 和 0–7。0 和 7 都表示星期日。支持星号、数字、范围、逗号列表和步长。请使用数字表达月份与星期。

| 表达式 | 触发时间 |
| --- | --- |
| `*/5 * * * *` | 每五分钟一次 |
| `15 8,18 * * *` | 每天 08:15 和 18:15 |
| `0 9-17 * * 1-5` | 周一至周五 09:00 到 17:00 每整点 |
| `0 0 1 * *` | 每月一日零点 |

月内日期和星期同时受限时，两个条件必须同时满足。调度器在未来 366 天内寻找下一个匹配分钟。对于包含 2 月 29 日的表达式，搜索范围扩展到八年，以覆盖世纪平年。涉及夏令时时，本地时刻可能缺失或重复。按固定时间间隔运行的任务可选用 UTC。

## 发布、检查和更新

以下步骤使用[完整工作区 CLI](./cli)。下载的入门项目保留当前默认版本，单独运行其中的 `npm run deploy` 不会激活新计划。

1. 运行 `flaretask build` 并检查清单中的计划、时区和任务 ID。
2. 用 `flaretask deploy` 发布，确认该版本已成为目标环境的默认版本。切换默认版本或回滚时，控制面重新计算下次触发时间，并停用新清单中缺失的旧计划。
3. 在控制台查看计划，或使用项目密钥请求 `GET /v1/schedules`。已触发的运行可按 `schedule` 或 `schedule:<scheduleId>` 标签查询。

```ts
import { runs } from "@flaretask/sdk"

for await (const run of runs.list({ tag: "schedule:sched_digest.weekday", limit: 10 })) {
  console.log(run.id, run.status, run.createdAt.toISOString())
}
```

每个触发时刻使用 `cron:<scheduleId>:<epochSeconds>` 作为幂等键。若调度器错过多个周期，它会处理已记录的到期时刻，再计算当前时间之后的下一次触发。需要逐期补跑的业务应另存已处理的时间范围。只需执行一次时，用[延迟触发](./queues)。

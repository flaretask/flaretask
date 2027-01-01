# 项目配置与打包

在项目根目录添加 `task.config.ts`，指定任务所在目录、需要随包分发的文件和外部依赖。发布前检查构建清单，确认执行环境与预期一致。

## 最小配置

```ts
import { defineConfig } from "@flaretask/sdk"

export default defineConfig({
  dirs: ["./src/jobs", "./src/schedules"],
  build: {
    includeFiles: ["templates/receipt.html"],
    external: ["sharp"],
  },
})
```

示例假定两个目录和模板均已创建，并且构建机已安装 `sharp`。项目不使用原生模块或模板时可以删去 `build`。

CLI 依次查找 `task.config.ts`、`.mts`、`.mjs`、`.js`、`.json`，采用第一个匹配项。脚本配置优先读取默认导出，其次读取名为 `config` 的导出。加载脚本会执行顶层代码，避免在此处发请求或执行数据库操作。

## 字段与实际生效范围

| 字段 | 含义 |
| --- | --- |
| `project` | 构建清单的项目 ID，可由 `TASK_PLATFORM_PROJECT_ID` 覆盖 |
| `dirs` | 相对项目根目录的任务目录。未指定时优先使用 `workers`，其次是 `src/trigger` |
| `build.includeFiles` | 逐个列举要复制的项目内文件，相对路径保持不变。当前不展开 glob，找不到的文件会被跳过 |
| `build.external` | 保留为运行时导入的包名，构建时把已安装的包及可解析依赖复制进依赖包 |
| `runtime`、`machine`、`pool` | 配置支持这些字段。SDK 创建的任务通常已有具体值，构建时优先使用任务元数据 |
| `maxDuration`、`retries.default`、`retries.enabledInDev` | 配置加载器可读取，当前构建器不会将这些值统一应用到所有任务 |

需要指定资源池、时长或重试策略时，直接写在[任务定义](./tasks)上。运行时标签支持 `node22-slim`、`node22-media`、`node22-browser`。机器标签支持 `lite`、`basic` 和 `standard-1` 至 `standard-4`。这些标签不会自动安装浏览器、媒体工具，也不会为容器调整实际规格。

```ts
import { task } from "@flaretask/sdk"

export const renderReceipt = task({
  id: "receipt.render",
  pool: "self-hosted:render",
  maxDuration: "10m",
  retry: { maxAttempts: 2, initialDelayMs: 2000 },
  async run(input: { orderId: string }) {
    return { orderId: input.orderId }
  },
})
```

## 扫描规则

扫描器递归读取 `.ts`、`.tsx`、`.mts`、`.js`、`.mjs`，跳过 `node_modules`、`__tests__`、`.d.ts` 以及测试和规格文件。请直接导出 `task()`、`schemaTask()`、[`workflow()`](./workflows) 或 `schedules.task()` 的结果，使用字符串字面量作为唯一 ID。动态拼接 ID 或重命名工厂函数可能导致静态扫描遗漏。

通过相对路径和 `tsconfig.json` 的 `paths` 引入的本地依赖也参与扫描。任务不能依赖 `next/headers`、`next/cookies`、`next/navigation` 或 `next/cache`。从网站请求中提取任务真正需要的数据，再作为输入传递。

## 核对构建产物

```sh
flaretask scan
flaretask build --out ./build-preview
```

- `manifest.json` 记录任务、队列、超时、重试、定时计划和包摘要。核对每条任务的 `pool`、`timeoutSec` 与 `retry`。
- `code-stage/entry.mjs` 是面向 Node.js 22 的 ESM 入口。附加文件位于同一目录下的对应相对路径。
- `deps-stage/node_modules` 包含外部依赖。`deps-meta.json` 列出已复制的包，可用来确认可选依赖是否齐全。
- `code-*.tar.gz` 和 `deps-*.tar.gz` 使用 FlareTask 的 gzip 压缩归档格式。检查文件内容时直接查看暂存目录。

每次构建选用空的输出目录，避免旧文件混入归档。构建器会在子进程中导入入口并读取元数据，超时为 30 秒。这一步不会运行任务正文。

## 缓存与架构限制

`codeHash` 包括扫描到的代码、配置和存在的附加文件。`depsHash` 使用 Node.js 主版本和项目根目录首个匹配文件，优先级依次为 `pnpm-lock.yaml`、`package-lock.json`、`yarn.lock`、`bun.lockb`、`package.json`。两者合成 `taskContentHash`。工作区根锁文件在任务项目目录之外时，检查依赖变化是否反映在哈希中。

当前构建器将同一份依赖归档写入 `linux/amd64` 和 `linux/arm64` 两条记录。使用 `sharp` 等原生依赖时，在与目标 CPU、操作系统和 libc 匹配的环境安装依赖和构建，并在目标执行器上实际调用原生模块。若两个架构需要不同二进制，请分别构建并限定执行池，不能只根据清单中的架构名称判断兼容性。

# 项目配置与打包（`task.config.ts`）

大多数项目**完全不需要写配置文件**——默认情况下，FlareTask 会自动扫描 `workers/` 目录（若不存在则扫描 `src/trigger/`），并把普通 npm 依赖自动打包进去。

只有当你有下面三种需求时，才需要在项目根目录新建一个可选的 **`task.config.ts`**：
- 想自定义任务所在的文件夹（比如在 Next.js 项目里放进 `./src/jobs`）；
- 想为所有任务统一设置**全局默认超时时间、默认重试次数或内存规格**；
- 任务用到了本地 HTML/字体静态模板文件（`includeFiles`），或者用到了像 `sharp` 这样带 C++ 原生二进制的依赖包（`external`）。

## 1. `task.config.ts` 配置示例

```ts
import { defineConfig } from "@flaretask/sdk"

export default defineConfig({
  // 指定去哪些目录扫描 task()、schemaTask()、workflow() 和 schedules.task()
  dirs: ["./src/jobs", "./src/schedules"],

  // 全局默认设置：只要单个任务没单独写，就会自动继承这里的配置！
  runtime: "auto", // 纯 I/O 自动跑 Cloudflare Workers（$0 I/O 等待）；原生依赖/重计算自动跑 Containers
  containerRuntime: "node24-slim",
  maxDuration: "10m",
  machine: "basic",
  retries: {
    default: {
      maxAttempts: 3,
      initialDelayMs: 2000,
    },
  },

  // 可选：只有任务需要读取静态本地文件或原生 C++ 模块时才需要配 build
  build: {
    includeFiles: ["templates/invoice.html"],
    external: ["sharp"],
  },
})
```

*（如果你的任务只用到了 `openai`、`resend`、`zod`、`drizzle-orm` 等纯 JS/TS 包，直接删掉 `build` 即可，打包器会自动帮你打进代码包里！）*

## 2. 全部配置字段与优先级

如果在某个具体的 [`task({ ... })`](./tasks) 上单独写了同名选项，**单个任务上的配置优先于 `task.config.ts` 的全局默认值**：

| 字段 | 默认值与作用说明 |
| --- | --- |
| `dirs` | 相对于项目根目录的任务文件夹列表；不写时默认优先查找 `./workers`，其次 `./src/trigger` |
| `maxDuration` | 全局默认的单次运行超时上限（如 `"5m"`、`"15m"`） |
| `retries.default` | 全局默认的失败自动重试策略（`maxAttempts`、`backoff`、`initialDelayMs`、`factor`、`maxDelayMs`、`randomize`） |
| `machine` | 全局默认内存与并发规格预设（`"io"` 支持单容器 16 并发 I/O，以及 `"lite"`、`"basic"` *默认*、`"standard-1"` 至 `"standard-4"`），会自动配置执行进程的 V8 堆内存上限 |
| `pool` | 全局默认执行池（默认 `"cloudflare"`，也可设为 `"self-hosted:<池名>"`） |
| `runtime` | 全局默认执行引擎：`"auto"` *（自动将纯 I/O 任务路由到 Cloudflare Workers，原生依赖/重计算/`>15m` 任务路由到 Containers）*、`"worker"` *（强制 Cloudflare Workers V8 Isolate）* 或 `"node24-slim"` / `"node22-slim"` *（Cloudflare Containers）* |
| `containerRuntime` | 当 `runtime: "auto"` 将重型或原生依赖任务分流到容器时使用的镜像档位（默认 `"node24-slim"`） |
| `project` | 可选，写入构建清单的项目标识（若环境变量设置了 `TASK_PLATFORM_PROJECT_ID` 则以环境变量为准） |
| `build.includeFiles` | 随代码包原路径一并复制的本地文件列表（请填写具体相对路径，暂不支持 `*` 通配符） |
| `build.external` | 不参与代码单文件合并、改为原样复制进运行时依赖包 `node_modules` 的外部包名 |

## 3. 任务自动扫描规则

当你运行 `npm run deploy`（或 `npx flaretask scan`）时，扫描器会递归检查 `dirs` 下的 `.ts`、`.tsx`、`.mts`、`.js` 和 `.mjs` 文件（自动跳过 `node_modules`、`__tests__`、`*.test.*`、`*.spec.*` 和 `*.d.ts`），并自动解析 `tsconfig.json` 的 `extends`、`baseUrl`、`paths` 别名及 Monorepo 工作区包。

遵守这三条简单规则，能确保你的每个任务都被准确识别：
1. **在文件顶层直接 `export` 任务定义，并用固定字符串写 `id`**（例如 `export const sendMail = task({ id: "mail.send", ... })`，不要用动态拼接变量当 ID）。
2. **任务代码不要引用 Next.js 请求上下文专属模块**（`next/headers`、`next/cookies`、`next/navigation`、`next/cache`）——如果误引了，扫描器会在部署前直接报错提示你哪一行需要解耦。
3. **文件最外层不要写连库或发请求代码**。构建阶段会在隔离子进程里导入一次模块来读取任务清单（不会执行 `run()` 正文），请把所有业务请求都放在 `run()` 里面。

## 4. 原生依赖（`build.external`）与本地预览构建产物

随时可以用下面两条命令在本机检查扫描结果和打包出来的归档目录：

```sh
npx flaretask scan
npx flaretask build --out ./build-preview
```

> [!NOTE] 原生模块、pnpm 与跨平台构建 Linux 依赖包
> 云端 Cloudflare Containers 运行在 **Linux (`linux/amd64`)** 环境。构建器会自动识别 `.node` 原生插件、完整追踪 npm 与 **pnpm `.pnpm` 非提升传递依赖**，并基于 `esbuild` 真实输入文件集合（`metafile`）计算内容哈希，确保 Monorepo 公共库的任何修改都不会漏打进新版本。在 Windows 或 macOS 上部署 `sharp` 等原生依赖时，CLI 会自动把对应的 Linux 可选平台包隔离拉取并缓存到 `.flaretask/cache/linux-deps`，打包为标准 POSIX `.tar.gz` 归档（超过 `16 MiB` 自动启用 R2 分片上传，最高支持 `512 MiB`）。

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { strToU8, zipSync } from "fflate"
import ts from "typescript"

const root = fileURLToPath(new URL("../../", import.meta.url))
const modules = {
  protocol: ["index", "archive"],
  sdk: ["index"],
  cli: ["builder", "config-loader", "deployer", "scanner"],
}

// The regular CLI includes local development defaults. This starter ships only
// the build and deployment modules, with a separate entry point and no defaults for remote use.
const target = `export const releaseFile = process.env.FLARETASK_DEMO === "1" ? "local-release.json" : "release.json"

function required(name) {
  const value = process.env[name]?.trim()
  if (!value) throw new Error("Set " + name + " in your shell before contacting a control plane.")
  return value
}

export function remoteTarget() {
  const address = required("TASK_PLATFORM_API_URL")
  const apiKey = required("TASK_PLATFORM_API_KEY")
  const projectId = required("TASK_PLATFORM_PROJECT_ID")
  const environment = required("TASK_PLATFORM_ENV")
  if (!URL.canParse(address)) throw new Error("Invalid TASK_PLATFORM_API_URL")
  const url = new URL(address)
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new Error("Use HTTPS for remote hosts. HTTP is allowed only on loopback.")
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("Use a control plane origin with no credentials, path, query, or fragment.")
  }
  return { apiUrl: url.origin, apiKey, projectId, environment }
}
`

const cli = `#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { parseArgs } from "node:util"
import { buildProjectRelease } from "./builder.js"
import { loadProjectConfig } from "./config-loader.js"
import { deployProjectRelease } from "./deployer.js"
import { scanProjectTasks } from "./scanner.js"
import { remoteTarget, releaseFile } from "./target.js"

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    cwd: { type: "string" }, out: { type: "string" },
    "no-watch": { type: "boolean" }, "no-open": { type: "boolean" }, once: { type: "boolean" },
  },
})
const [command] = positionals
const projectRoot = path.resolve(values.cwd ?? ".")
const devFlags = ["no-watch", "no-open", "once"].filter(flag => values[flag]).map(flag => "--" + flag)
if (positionals.length > 1 || (values.out && command !== "build") || (devFlags.length && command !== "dev")) {
  throw new Error("Use flaretask dev [--no-watch], scan, build [--out DIR], or deploy.")
}
if (command === "dev") {
  process.chdir(projectRoot)
  process.argv.splice(2, process.argv.length, "dev", ...devFlags)
  await import("../../local/dist/index.mjs")
} else if (command === "scan") {
  const { config } = await loadProjectConfig(projectRoot)
  const scan = scanProjectTasks({ projectRoot, dirs: config.dirs, includeFiles: config.build.includeFiles })
  console.log(JSON.stringify(scan, null, 2))
  if (scan.duplicateTaskIds.length || scan.diagnostics.length) process.exitCode = 1
} else if (command === "build") {
  const build = await buildProjectRelease({
    projectRoot, outDir: values.out, projectId: "offline", environment: "offline",
  })
  console.log(JSON.stringify({
    tasks: build.manifest.tasks.map(task => task.id),
    code: build.codeArchivePath, deps: build.depsArchivePath,
  }, null, 2))
} else if (command === "deploy") {
  const { apiKey, ...target } = remoteTarget()
  const release = await deployProjectRelease({
    ...target, apiKey, projectRoot, setAsDefault: false,
    fetchImpl: (url, init) => fetch(url, { ...init, redirect: "error" }),
  })
  if (release.manifest.projectId !== target.projectId ||
      release.manifest.environment !== target.environment) {
    throw new Error("Release target mismatch. Check the project, environment and key.")
  }
  const dir = path.join(projectRoot, ".flaretask")
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, releaseFile),
    JSON.stringify({ ...target, releaseId: release.releaseId }, null, 2) + "\\n")
  console.log("Release ready", release.releaseId, "Default release unchanged.")
} else {
  console.log("FlareTask Starter • flaretask dev [--no-watch] | scan | build [--out DIR] | deploy [--cwd DIR]")
  if (command && command !== "help") process.exitCode = 1
}
`

const report = `import { schemaTask } from "@flaretask/sdk"
import { z } from "zod"

export const summary = schemaTask({
  id: "report.summary",
  schema: z.object({
    rows: z.array(z.number().finite()).min(1),
    decimals: z.number().int().min(0).max(4).default(2),
  }),
  async run({ rows, decimals }) {
    const sum = rows.reduce((total, n) => total + n, 0)
    return { count: rows.length, mean: (sum / rows.length).toFixed(decimals) }
  },
})
`

const trigger = `import { readFile } from "node:fs/promises"
import { createTasksClient } from "@flaretask/sdk"
import { remoteTarget, releaseFile } from "./packages/cli/dist/target.js"
import type { summary } from "./workers/report"

const target = remoteTarget()
const file = new URL("./.flaretask/" + releaseFile, import.meta.url)
const release = JSON.parse(await readFile(file, "utf8").catch(() => {
  throw new Error("Run npm run deploy first.")
}))
if (release.apiUrl !== target.apiUrl || release.projectId !== target.projectId ||
    release.environment !== target.environment || typeof release.releaseId !== "string" ||
    !release.releaseId.trim()) {
  throw new Error("Target changed. Deploy to this environment before triggering.")
}

const client = createTasksClient({
  apiUrl: target.apiUrl,
  apiKey: target.apiKey,
  preferredReleaseId: release.releaseId,
  defaultReleaseMode: "strict",
  fetchImpl: (url, init) => fetch(url, { ...init, redirect: "error" }),
})
const run = await client.trigger<typeof summary>("report.summary", { rows: [2, 3] })
console.log(JSON.stringify({ runId: run.id, status: run.status, releaseId: run.releaseId }))
`

const readme = `# FlareTask TypeScript starter

Run a real task and inspect the result locally. Use Node.js 24 (minimum 22.19.0)
and npm. Installation downloads the dependencies. No Cloudflare account or API
key is needed for local commands.

Check your version with \`node -v\`. If you need to upgrade and use nvm,
run \`nvm install 24\` and \`nvm use 24\` in this terminal.

    npm install
    npm run dev

Open the Dashboard URL printed in your terminal. Find report.summary and compare
its output with { "count": 2, "mean": "2.50" }. Change the rows in trigger.ts to
[4, 8], save and look for "6.00" in the next run. The launcher watches workers/,
trigger.ts and task.config.ts. Stop with Ctrl+C before starting another session.

## Local commands

| Command | What to expect |
| --- | --- |
| npm run demo | Submit the example, print the result and exit |
| npm run dev -- --no-watch | Keep the Dashboard open without automatic reruns |
| npm run tour | Try a batch, retries, cancellation and an approval. The Dashboard stays open |
| npm run tour -- --once | Run the tour and exit |
| npm run reset | Archive the local history. Leaves the remote release selection untouched |
| npm run typecheck | Check TypeScript |
| npm run scan | List report.summary and the tasks from workers/tour.ts |
| npm run build | Check task exports and write archives to .flaretask/build/ |

The bundled launcher runs a local Worker and a Node.js Supervisor. Your tasks
execute as local code and can contact external services. Use test inputs and
work only with trusted projects. Saving changes in watch mode runs the trigger
again. Local releases use .flaretask/local-release.json.

## Deploy to a separate environment

The starter packages the SDK and a small CLI as workspaces. A remote deployment
requires an existing FlareTask control plane and execution pool. Review the tasks
under workers/ before publishing. Remove workers/tour.ts from the task directory
if you do not want to deploy the examples.

| Shell variable | Value |
| --- | --- |
| TASK_PLATFORM_API_URL | Control plane origin. Use HTTPS except on loopback |
| TASK_PLATFORM_API_KEY | Server key for the intended project and environment |
| TASK_PLATFORM_PROJECT_ID | Matching project ID |
| TASK_PLATFORM_ENV | Matching environment |

These commands read the process environment. They do not load .env files.
Keep the key out of source files and browser code.

    npm run deploy
    npm run trigger

Deploy saves the release ID in .flaretask/release.json without the key and leaves
the environment default unchanged. Trigger submits a new run on that release.
Use its runId at /console on your control plane. Deploy again after changing the
task code or target environment.

## 中文说明

运行 node -v 检查版本。推荐 Node.js 24，最低版本为 22.19.0。
若版本过低且已安装 nvm，依次运行 nvm install 24 和 nvm use 24。
在本目录执行 npm install 和 npm run dev，无需重建项目。
无需云端账号。打开终端给出的控制台链接，查看 report.summary 的结果 2.50。
把 trigger.ts 的输入改成 [4, 8] 并保存，下一次运行应得到 6.00。用 Ctrl+C 停止。

npm run demo 运行一次并输出结果后退出。npm run tour 演示批量提交、重试、取消和审批，
结束后保留控制台。npm run reset 归档本地历史，不更改远程版本选择。
本地任务可访问外部服务，请只运行可信代码并使用测试数据。

发布到已有环境前，先检查 workers/ 中的任务，在终端设置上表四项变量，再执行
npm run deploy 和 npm run trigger。入门项目不自动读取 .env 文件。远端默认版本
保持不变。请在控制面的 /console 中凭 runId 查看结果。
`

export async function buildStarter(outputPath) {
  const files = {}
  const put = (name, body) => {
    files["flaretask-starter/" + name] = strToU8(body)
  }
  const json = (name, obj) => put(name, JSON.stringify(obj, null, 2) + "\n")
  const lock = JSON.parse(await readFile(path.join(root, "package-lock.json"), "utf8"))
  const version = (name) => lock.packages["node_modules/" + name].version
  const deps = {
    protocol: { zod: version("zod") },
    sdk: { "@flaretask/protocol": "file:../protocol", zod: version("zod") },
    cli: {
      "@flaretask/protocol": "file:../protocol",
      "@flaretask/sdk": "file:../sdk",
      esbuild: version("esbuild"),
    },
  }

  for (const [pkg, entries] of Object.entries(modules)) {
    const dir = path.join(root, "packages", pkg)
    const metadata = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"))
    if (metadata.name !== "@flaretask/" + pkg) throw new Error("Unexpected package " + pkg)
    const base = "packages/" + pkg + "/"
    json(base + "package.json", {
      name: metadata.name,
      version: metadata.version,
      license: "MIT",
      type: "module",
      private: true,
      ...(pkg === "cli"
        ? { bin: { flaretask: "./dist/index.js" } }
        : {
            main: metadata.main,
            types: metadata.types,
            exports: metadata.exports,
          }),
      dependencies: deps[pkg],
    })
    // Include the transitive runtime and declaration imports of just these public
    // entry points. A new SDK export must not leave a broken package in the ZIP.
    const graph = new Set(entries)
    for (const entry of graph) {
      for (const ext of [".js", ".d.ts"]) {
        const file = "dist/" + entry + ext
        const text = await readFile(path.join(dir, file), "utf8")
        for (const { fileName } of ts.preProcessFile(text, true, true).importedFiles) {
          if (!fileName.startsWith(".")) continue
          const relative = /^\.\/([a-zA-Z0-9_-]+)(?:\.js)?$/.exec(fileName)
          if (!relative) throw new Error("Unexpected package import in " + file + " → " + fileName)
          graph.add(relative[1])
        }
        put(base + file, text.replace(/^\/\/# sourceMappingURL=.*$/gm, ""))
      }
    }
  }

  const localDir = path.join(root, "packages/local")
  const local = JSON.parse(await readFile(path.join(localDir, "package.json"), "utf8"))
  if (local.name !== "@flaretask/local" || !local.dependencies?.miniflare)
    throw new Error("Expected @flaretask/local with Miniflare")
  json("packages/local/package.json", {
    name: local.name,
    version: local.version,
    license: "MIT",
    type: "module",
    private: true,
    dependencies: { miniflare: local.dependencies.miniflare },
  })
  const portable = await readdir(path.join(localDir, "dist"), { withFileTypes: true })
  const runtime = ["index.mjs", "worker.mjs", "supervisor.mjs"]
  const migration = /^\d+_[\w-]+\.sql$/
  if (runtime.some((file) => !portable.some((e) => e.isFile() && e.name === file)) ||
      !portable.some((e) => e.isFile() && migration.test(e.name)))
    throw new Error("Build @flaretask/local before assembling the starter")
  for (const entry of portable) {
    if (!entry.isFile() || !(runtime.includes(entry.name) || migration.test(entry.name))) continue
    put("packages/local/dist/" + entry.name, await readFile(path.join(localDir, "dist", entry.name), "utf8"))
  }

  put("packages/cli/dist/index.js", cli)
  put("packages/cli/dist/target.js", target)
  json("package.json", {
    name: "flaretask-starter",
    license: "MIT",
    private: true,
    type: "module",
    engines: { node: ">=22.19.0" },
    workspaces: ["packages/*"],
    overrides: { ws: version("ws") },
    scripts: {
      dev: "node packages/local/dist/index.mjs dev",
      demo: "node packages/local/dist/index.mjs demo",
      tour: "node packages/local/dist/index.mjs tour",
      reset: "node packages/local/dist/index.mjs reset",
      typecheck: "tsc --noEmit",
      scan: "flaretask scan",
      build: "flaretask build --out .flaretask/build",
      deploy: "flaretask deploy",
      trigger: "tsx trigger.ts",
    },
    dependencies: { "@flaretask/sdk": "file:packages/sdk", zod: version("zod") },
    devDependencies: {
      "@flaretask/cli": "file:packages/cli",
      "@flaretask/local": "file:packages/local",
      miniflare: local.dependencies.miniflare,
      "@types/node": version("@types/node"),
      tsx: version("tsx"),
      typescript: version("typescript"),
    },
  })
  json("tsconfig.json", {
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "Bundler",
      types: ["node"],
      strict: true,
      skipLibCheck: true,
      noEmit: true,
      allowJs: true,
    },
    include: ["trigger.ts", "task.config.ts", "workers/**/*.ts"],
  })
  put(
    "task.config.ts",
    'import { defineConfig } from "@flaretask/sdk"\n\nexport default defineConfig({ dirs: ["./workers"] })\n',
  )
  put("workers/report.ts", report)
  put("workers/tour.ts", await readFile(path.join(localDir, "examples/tour.ts"), "utf8"))
  put("trigger.ts", trigger)
  put("ZOD-LICENSE", await readFile(path.join(localDir, "dist/ZOD-LICENSE"), "utf8"))
  put("LICENSE", await readFile(path.join(root, "LICENSE"), "utf8"))
  put("README.md", readme)
  put(".nvmrc", "24\n")
  put(".gitignore", "node_modules/\n.flaretask/\n.env\n.env.*\n")
  await mkdir(path.dirname(outputPath), { recursive: true })
  await writeFile(outputPath, zipSync(files, { level: 9, mtime: new Date(2000, 0, 1) }))
}

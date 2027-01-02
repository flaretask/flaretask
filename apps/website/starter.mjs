import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { strToU8, zipSync } from "fflate"
import ts from "typescript"

const root = fileURLToPath(new URL("../../", import.meta.url))
const modules = {
  protocol: ["index", "archive"],
  sdk: ["index"],
  cli: ["builder", "config-loader", "deployer", "operations", "scanner"],
}

// Guided deployments use the same implementation as the standalone CLI.
// Explicitly configured environments retain the starter's pinned-release behavior.
const target = `import { savedTarget } from "./cloud/cloud-deploy.mjs"
export const releaseFile = process.env.FLARETASK_DEMO === "1" ? "local-release.json" : "release.json"
export const configured = ["API_URL", "API_KEY", "ENV", "PROJECT_ID"].some(key =>
  process.env["TASK_PLATFORM_" + key] !== undefined)

function required(name) {
  const value = process.env[name]?.trim()
  if (!value) throw new Error("Set " + name + " in your shell before contacting a control plane.")
  return value
}

export function remoteTarget() {
  if (!configured) return savedTarget(process.cwd())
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
import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { buildProjectRelease } from "./builder.js"
import { loadProjectConfig } from "./config-loader.js"
import { deployProjectRelease } from "./deployer.js"
import { handleOperation } from "./operations.js"
import { scanProjectTasks } from "./scanner.js"
import { remoteTarget, releaseFile, configured } from "./target.js"
import { projectCommand, rememberRelease } from "./cloud/cloud-deploy.mjs"

async function main() {
const command = process.argv[2]
if (command === "cloud") return projectCommand(process.cwd(), "cloud", process.argv.slice(3), true)
if (["runs", "logs", "trigger", "secrets"].includes(command)) {
  return handleOperation(process.argv.slice(2), process.cwd())
}
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    cwd: { type: "string" }, out: { type: "string" },
    cap: { type: "string" }, write: { type: "string" },
    env: { type: "string" }, project: { type: "string" }, worker: { type: "string" },
    "dry-run": { type: "boolean" }, shared: { type: "boolean" },
    "no-watch": { type: "boolean" }, "no-open": { type: "boolean" }, "no-trigger": { type: "boolean" }, once: { type: "boolean" },
  },
})
const projectRoot = path.resolve(values.cwd ?? ".")
const devFlags = ["no-watch", "no-open", "no-trigger", "once"].filter(flag => values[flag]).map(flag => "--" + flag)
if (positionals.length > 1 || (values.out && command !== "build") || (devFlags.length && command !== "dev") ||
    (values["dry-run"] && command !== "deploy") || (values.cap && command !== "deploy") ||
    (values.write && command !== "env") || (values.worker && command !== "link") ||
    (values.shared && !["deploy", "link"].includes(command))) {
  throw new Error("Use flaretask dev [--no-watch] [--no-trigger], doctor, scan, build [--out DIR], link, env [--write FILE], or deploy.")
}
if (command === "dev") {
  process.chdir(projectRoot)
  process.argv.splice(2, process.argv.length, "dev", ...devFlags)
  const { runLocalCli } = await import("../../local/dist/index.mjs")
  await runLocalCli()
} else if (command === "doctor") {
  const { config, configPath } = await loadProjectConfig(projectRoot)
  const result = scanProjectTasks({ projectRoot, dirs: config.dirs, includeFiles: config.build.includeFiles })
  const guidedReady = fs.existsSync(path.join(projectRoot, ".flaretask/.local-data/cloud/production/manifest.json"))
  console.log(JSON.stringify({
    node: process.version, projectRoot, configPath,
    tasks: result.allTaskIds, duplicates: result.duplicateTaskIds, diagnostics: result.diagnostics,
    remoteConfigured: Boolean((process.env.TASK_PLATFORM_API_URL && process.env.TASK_PLATFORM_API_KEY) || guidedReady),
  }, null, 2))
  if (!result.allTaskIds.length || result.duplicateTaskIds.length || result.diagnostics.length) {
    console.error("Check task.config.ts and export at least one task. Run flaretask scan for details.")
    process.exitCode = 1
  }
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
} else if (command === "dashboard" || command === "env" || command === "link" || command === "remove" || (command === "deploy" && (!configured || values["dry-run"]))) {
  return projectCommand(projectRoot, command, process.argv.slice(3), true)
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
  rememberRelease(projectRoot, releaseFile, target, release.releaseId)
  console.log("Release ready", release.releaseId, "Default release unchanged.")
} else {
  console.log("FlareTask Starter • flaretask dev | doctor | deploy [--env ENV] [--dry-run] | link | dashboard | env [--write FILE] | remove | scan | build [--out DIR] | runs | logs | secrets | cloud --help")
  if (command && command !== "help") process.exitCode = 1
}
}
main().catch(error => {
  const safe = ["CLOUDFLARE_API_TOKEN", "TASK_PLATFORM_API_KEY"].reduce((text, key) =>
    process.env[key] ? text.replaceAll(process.env[key], "[redacted]") : text, error.message)
  console.error("FlareTask: " + safe)
  process.exitCode = 1
})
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

const trigger = `import { runExample } from "./packages/cli/dist/example.js"
import type { summary } from "./workers/report"

// Try [4, 8] and save. The average will change from 2.50 to 6.00.
const input = { rows: [2, 3] }

await runExample(client => client.trigger<typeof summary>("report.summary", input))
`

const example = `import { readFile } from "node:fs/promises"
import { createTasksClient } from "@flaretask/sdk"
import { remoteTarget, releaseFile, configured } from "./target.js"

/** @param {(client: import("@flaretask/sdk").TasksClient) => Promise<import("@flaretask/sdk").TriggerHandle>} submit */
export async function runExample(submit) {
  let hint = "Run npm run deploy first, in this project folder."
  try {
    const file = new URL("../../../.flaretask/" + releaseFile, import.meta.url)
    const release = JSON.parse(await readFile(file, "utf8"))
    hint = "Check your project settings. Deploy to this environment before triggering."
    const target = remoteTarget()
    if (release.apiUrl !== target.apiUrl || release.projectId !== target.projectId ||
        release.environment !== target.environment || typeof release.releaseId !== "string" ||
        !release.releaseId.trim()) throw new Error()

    const client = createTasksClient({
      apiUrl: target.apiUrl,
      apiKey: target.apiKey,
      preferredReleaseId: release.releaseId,
      defaultReleaseMode: "strict",
      fetchImpl: (url, init) => fetch(url, { ...init, redirect: "error" }),
    })
    hint = "Could not confirm submission. Check the Dashboard before sending the task again."
    const run = await submit(client)
    console.log(JSON.stringify({ runId: run.id, status: run.status, releaseId: run.releaseId }))
    if (configured) return
    console.log("See this run: " + target.apiUrl + "/console?runId=" + run.id)
    hint = "The run has no confirmed result. Use npm run dashboard to check it before trying again."
    const result = await client.waitForRun(run.id, { maxWaitMs: 120_000 })
    if (!result.ok) throw new Error()
    console.log("Succeeded on Cloudflare", JSON.stringify(result.output))
  } catch {
    console.error("FlareTask: " + hint)
    process.exitCode = 1
  }
}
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

## Put your report on Cloudflare

In this same folder, run:

    npm run deploy

Sign in if asked. Check your account, tasks and schedules. Type y to continue
or press Enter to cancel. Cloudflare can charge for this deployment. You need
Workers Paid, Containers, R2 storage and a workers.dev address. The preview
command npm run deploy -- --dry-run only checks local files.

Look for 42 from the cloud check, then wait for “Your tasks are live”.
FlareTask tests a calculation and makes your version the default. The original
tour and its daily schedule stay local. Review any edits before publishing.

    npm run trigger
    npm run dashboard

The first command prints your report. The second opens the Dashboard and
offers to copy the sign-in key. Paste it only at the address you just saw.
Clear your clipboard when done. Back up .flaretask/.local-data/ privately.
Run deploy again in this folder to publish changes.

To stop a trial, stop sending tasks, wait for them to finish and back up your
data. Run npm run remove and follow the prompts. Removal permanently deletes
this cloud deployment and its records. It leaves your local files in place.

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

## Advanced: use an existing environment

Only set these four variables if someone already gave you a FlareTask server.
They skip guided setup and confirmation. Review all files under workers/.
Remove workers/tour.ts to exclude the sample tasks.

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

In this mode, deploy saves the release ID in .flaretask/release.json without the key and leaves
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

在同一个目录执行 npm run deploy，按提示登录 Cloudflare。需要 Workers 付费套餐、
Containers、R2 和 workers.dev 地址，可能产生费用。核对账号和任务，输入 y 确认，
直接回车取消。看到 42 后等到 Your tasks are live，再执行 npm run trigger 查看报表。
执行 npm run dashboard 打开控制台。在本机私下备份 .flaretask/.local-data/。
试用结束后，停止发送任务，等待运行结束，备份数据，再用 npm run remove 永久删除云端部署。
只有连接已有服务时才要设置上表四个变量。这会跳过自动安装与确认，保留原来的默认版本。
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
      wrangler: version("wrangler"),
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

  const cloudDir = path.join(root, "packages/cli/dist/cloud")
  for (const entry of await readdir(cloudDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = path.join(entry.parentPath, entry.name)
    const relative = path.relative(cloudDir, file).split(path.sep).join("/")
    if (!/^(cloud[\w-]*\.mjs|worker\.mjs|supervisor\.mjs|template\.json|Dockerfile\.managed-node22|tour\.sha256|ZOD-LICENSE|migrations\/\d+_[\w-]+\.sql)$/.test(relative))
      throw new Error("Unexpected deployment asset " + relative)
    put("packages/cli/dist/cloud/" + relative, await readFile(file, "utf8"))
  }
  put("packages/cli/dist/index.js", cli)
  put("packages/cli/dist/target.js", target)
  put("packages/cli/dist/example.js", example)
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
      dashboard: "flaretask dashboard",
      env: "flaretask env",
      remove: "flaretask remove",
      cloud: "flaretask cloud",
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

#!/usr/bin/env node
import "../../create-flaretask/require-node.mjs"
import { spawn } from "node:child_process"
import { existsSync, realpathSync, watch } from "node:fs"
import { lstat, mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from "node:fs/promises"
import { once } from "node:events"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { start } from "./runtime.mjs"
import { session } from "./tour.mjs"
import { fileURLToPath } from "node:url"

export { start as startLocalPlatform } from "./runtime.mjs"
export async function runLocalCli() {
  return main()
}

const flags = {
  "no-open": { type: "boolean" },
  "no-watch": { type: "boolean" },
  "no-trigger": { type: "boolean" },
  once: { type: "boolean" },
  jobs: { type: "string" },
}

async function reserve(dir, lock) {
  await mkdir(dir, { recursive: true })
  if ((await lstat(dir)).isSymbolicLink()) throw new Error("Use a project-owned .flaretask directory.")
  try { await writeFile(lock, String(process.pid), { flag: "wx" }) }
  catch (error) {
    if (error.code !== "EEXIST") throw error
    const pid = Number(await readFile(lock, "utf8"))
    if (Number.isSafeInteger(pid) && pid > 0) {
      try { process.kill(pid, 0) }
      catch (err) {
        if (err.code === "ESRCH") {
          await unlink(lock)
          return writeFile(lock, String(process.pid), { flag: "wx" })
        }
      }
    }
    throw new Error("A local session is running. Stop it before starting or resetting this project.")
  }
}

function openDashboard(url) {
  const [cmd, ...args] = process.platform === "win32" ? ["rundll32.exe", "url.dll,FileProtocolHandler", url] :
    process.platform === "darwin" ? ["open", url] : ["xdg-open", url]
  const browser = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true })
  browser.on("error", () => console.log("Open the Dashboard link above in your browser."))
  browser.unref()
}

async function runScript(root, name, { origin, key }) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    !/^(CLOUDFLARE_|CF_|TASK_|FLARETASK_|SUPERVISOR_|INIT_CWD$)/i.test(k)))
  Object.assign(env, {
    FLARETASK_DEMO: "1", TASK_PLATFORM_API_URL: origin, TASK_PLATFORM_API_KEY: key,
    TASK_PLATFORM_PROJECT_ID: "proj_demo", TASK_PLATFORM_ENV: "staging",
  })
  const npm = process.env.npm_execpath
  const direct = npm && /npm-cli\.js$/i.test(npm)
  const child = spawn(direct ? process.execPath : "npm", [...(direct ? [npm] : []), "run", "--silent", name], {
    shell: !direct && process.platform === "win32", cwd: root, env,
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 120_000,
  })
  let message = ""
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { message += chunk.toString() })
  const [code] = await once(child, "close")
  if (code !== 0) throw new Error(name + " failed.\n" + message.replaceAll(key, "[local key]").slice(-3000))
  return message
}

async function main() {
  const root = process.cwd()
  const dir = path.join(root, ".flaretask")
  const storage = path.join(dir, "local")
  const lock = path.join(dir, "session.lock")
  const { positionals, values } = parseArgs({ allowPositionals: true, options: flags })
  const [command = "dev"] = positionals
  const jobs = Number(values.jobs ?? "8")
  if (positionals.length > 1 || !["dev", "demo", "tour", "reset"].includes(command) ||
      !Number.isInteger(jobs) || jobs < 1 || jobs > 10_000) {
    throw new Error("Use flaretask-local dev | demo | tour [--jobs 1..10000] [--once] | reset")
  }
  if (!existsSync("task.config.ts") || !existsSync("trigger.ts") || !existsSync("workers")) {
    throw new Error("Start inside the FlareTask starter directory containing workers/, task.config.ts and trigger.ts.")
  }
  await reserve(dir, lock)
  let platform, temp, timer
  const watchers = []
  let stopping = false
  let stop
  const stopped = new Promise(resolve => { stop = () => { stopping = true; resolve() } })
  if (process.connected) process.once("disconnect", stop)
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  const onceOnly = command === "demo" || values.once
  const skipAutoTrigger = Boolean(values["no-trigger"]) && command === "dev" && !onceOnly
  try {
    if (command === "reset") {
      if (!existsSync(storage)) return console.log("Local history is already empty.")
      const backup = storage + "-backup-" + Date.now()
      await rename(storage, backup)
      console.log("Archived local history in " + backup + ". Start with npm run dev.")
      return
    }
    if (onceOnly) temp = await mkdtemp(path.join(os.tmpdir(), "flaretask-session-"))
    console.log("FlareTask local  /  No Cloudflare account or Docker required.")
    platform = await start(temp ?? storage)
    const { until, tour } = session(platform)
    let first = true
    let lastRelease
    async function launch(shouldTrigger = !skipAutoTrigger) {
      console.log(shouldTrigger ? "Running your task on this computer..." : "Updating local task release...")
      const deployOut = await runScript(root, "deploy", platform)
      // A local default lets users launch and rerun from the Dashboard.
      // Target the server we started, never an origin from a file or the shell.
      let release
      try {
        release = JSON.parse(await readFile(path.join(dir, "local-release.json"), "utf8"))
      } catch (err) {
        if (err?.code !== "ENOENT") throw err
        const parsed = (() => { try { return JSON.parse(deployOut.trim()) } catch { return null } })()
        if (parsed && typeof parsed.releaseId === "string" && /^rel_[a-z0-9]+$/i.test(parsed.releaseId)) {
          release = { apiUrl: platform.origin, releaseId: parsed.releaseId }
        } else {
          throw err
        }
      }
      if (release.apiUrl !== platform.origin || !/^rel_[a-z0-9]+$/i.test(release.releaseId)) {
        throw new Error("Expected a release from this local session.")
      }
      if (release.releaseId !== lastRelease) {
        const promote = await fetch(platform.origin + "/v1/releases/" + release.releaseId + "/rollback", {
          method: "POST", headers: { authorization: "Bearer " + platform.key },
          redirect: "error", signal: AbortSignal.timeout(15_000),
        })
        if (!promote.ok) throw new Error("Could not set the local default release (" + promote.status + ").")
        await promote.body?.cancel()
        lastRelease = release.releaseId
      }
      if (!shouldTrigger) {
        if (first && !onceOnly) {
          const link = platform.origin + "/console#flaretask-local=" + encodeURIComponent(platform.key)
          console.log("Dashboard (private local session)  " + link)
          if (!values["no-open"] && process.stdout.isTTY && !process.env.CI) openDashboard(link)
        }
        first = false
        console.log("Local release ready  " + release.releaseId + " (auto-trigger on save disabled)")
        return
      }
      const message = await runScript(root, "trigger", platform)
      const line = message.split(/\r?\n/).find(s => s.startsWith("{") && s.includes('"runId"'))
      if (!line) throw new Error("trigger.ts must print a JSON object containing runId and releaseId.")
      const { runId, releaseId } = JSON.parse(line)
      if (!runId || !releaseId) throw new Error("Missing runId or releaseId from the local trigger.")
      if (!onceOnly) {
        const link = platform.origin + "/console?runId=" + encodeURIComponent(runId) + "#flaretask-local=" + encodeURIComponent(platform.key)
        console.log("Dashboard (private local session)  " + link)
        if (first && !values["no-open"] && process.stdout.isTTY && !process.env.CI) openDashboard(link)
      }
      first = false
      const run = await until(runId)
      console.log("Succeeded  " + run.taskId + "  " + JSON.stringify(run.output?.json ?? run.output))
      if (command === "tour") await tour(releaseId, jobs, !onceOnly && process.stdin.isTTY)
    }
    let active = Promise.resolve()
    const reload = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        active = active.then(() => { if (!stopping) return launch(!skipAutoTrigger) }).catch(err => {
          console.error(err.message + "\nEdit the task to retry.")
        })
      }, 350)
    }
    const watching = !onceOnly && !values["no-watch"] && command === "dev"
    if (watching) {
      watchers.push(watch("workers", { recursive: true }, reload))
      watchers.push(watch(".", (_, file) => { if (["task.config.ts", "trigger.ts"].includes(file)) reload() }))
    }
    active = launch(!skipAutoTrigger)
    try { await active }
    catch (error) {
      if (!watching) throw error
      active = Promise.resolve()
      console.error(error.message + "\nEdit the task to retry.")
    }
    if (!onceOnly) {
      if (watching) {
        console.log("Edit workers/report.ts or trigger.ts and save to run again. Ctrl+C stops this session.")
        if (existsSync("packages/cli/dist/cloud/cloud-deploy.mjs") ||
            existsSync("node_modules/@flaretask/cli/dist/cloud/cloud-deploy.mjs")) {
          console.log("After stopping, run npm run deploy to put your tasks on Cloudflare.")
        }
      }
      else console.log("Dashboard is live. Press Ctrl+C to stop.")
      await stopped
      await active
    }
  } finally {
    clearTimeout(timer)
    watchers.forEach(w => w.close())
    try { await platform?.close() }
    finally {
      await unlink(lock)
      if (temp) await rm(temp, { recursive: true, force: true, maxRetries: 4 })
    }
  }
}
const realOrResolve = (p) => {
  try { return realpathSync(p) } catch { return path.resolve(p) }
}
const isDirectInvocation = Boolean(
  process.argv[1] &&
  (realOrResolve(process.argv[1]) === realOrResolve(fileURLToPath(import.meta.url)) ||
    /(?:^|[\\/])flaretask-local(?:\.m?js|\.cmd|\.ps1)?$/i.test(process.argv[1]))
)
if (isDirectInvocation) {
  main().catch(error => {
    console.error("FlareTask: " + error.message)
    process.exitCode = 1
  })
}

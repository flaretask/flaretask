import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const root = fileURLToPath(new URL("../", import.meta.url))
export const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  !/^(?:TASK_|CLOUDFLARE_|CF_|FLARETASK_|NODE_PATH|INIT_CWD|SUPERVISOR_|npm_config_workspace)/i.test(k)))
export const install = ["install", "--no-audit", "--no-fund", "--prefer-offline", "--fetch-retries=1"]

export async function sandbox(fn) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "flaretask-check-"))
  try { await fn(temp) }
  finally { await rm(temp, { recursive: true, force: true, maxRetries: 6 }) }
}

export async function run(cwd, args, { expectFailure = false, echo = false, env = {} } = {}) {
  const npm = args[0] === "npm"
  const cmd = npm ? [process.env.npm_execpath, ...args.slice(1)] : args
  if (!cmd[0]) throw new Error("Run this check via its npm script.")
  const child = spawn(process.execPath, cmd, {
    cwd, env: { ...cleanEnv, ...env }, windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"], timeout: 240_000,
  })
  let stdout = "", stderr = ""
  child.stdout.on("data", data => { stdout += data; if (echo) process.stdout.write(data) })
  child.stderr.on("data", data => { stderr += data })
  const [code] = await once(child, "close")
  if (code === null || (code !== 0) !== expectFailure) {
    throw new Error(args.join(" ") + " exited " + code + "\n" + (stdout + stderr).slice(-2400))
  }
  return expectFailure ? stderr : stdout
}

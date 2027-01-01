// Build on supported Node first. Run the shipped entry points on the affected runtime.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { unzipSync } from "fflate"
import { cleanEnv, root, sandbox } from "./clean-room.mjs"

assert.match(process.versions.node, /^20\./, "Run this regression check with Node.js 20")

async function check(cwd, ...args) {
  const before = await readdir(cwd, { recursive: true })
  const result = spawnSync(process.execPath, args, {
    cwd, env: cleanEnv, encoding: "utf8", windowsHide: true, timeout: 10_000,
  })
  const { status, stdout, stderr } = result
  const label = args.join(" ")
  assert.ifError(result.error)
  assert.ok(status !== null && status !== 0, label + " must reject Node.js 20")
  assert.equal(stdout, "", label + " printed output before checking Node.js")
  for (const hint of ["Node.js", process.versions.node, "22.19.0", "nvm install 24"]) {
    assert.ok(stderr.includes(hint), label + " missing " + hint + "\n" + stderr)
  }
  assert.doesNotMatch(stderr, /TypeError|undici|^\s+at /im)
  assert.deepEqual(await readdir(cwd, { recursive: true }), before, label + " wrote to the project")
}

await sandbox(async cwd => {
  // Exercise the interactive prompt path even on a CI runner with piped stdin.
  const tty = "data:text/javascript,Object.defineProperty(process.stdin,'isTTY',{value:true})"
  await check(cwd, "--import", tty, path.join(root, "packages/create-flaretask/index.mjs"), "--no-install")
  const cli = path.join(root, "packages/cli/dist/index.js")
  await check(cwd, cli, "init", "--no-install")
  await check(cwd, cli, "dev")
  const entry = "packages/local/dist/index.mjs"
  await check(cwd, path.join(root, entry), "dev")
  await check(cwd, path.join(root, entry), "reset")

  // A starter without installed dependencies catches eager imports of Miniflare.
  const files = unzipSync(await readFile(path.join(root, "packages/create-flaretask/dist/starter.zip")))
  const scripts = JSON.parse(Buffer.from(files["flaretask-starter/package.json"])).scripts
  await mkdir(path.dirname(path.join(cwd, entry)), { recursive: true })
  await writeFile(path.join(cwd, entry), files["flaretask-starter/" + entry])
  for (const command of ["dev", "demo", "tour", "reset"]) {
    assert.equal(scripts[command], "node " + entry + " " + command)
    await check(cwd, entry, command)
  }
})
console.log("Passed Node.js " + process.versions.node + " checks for create, init, local and starter commands.")

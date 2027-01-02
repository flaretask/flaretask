import assert from "node:assert/strict"
import { fork } from "node:child_process"
import { once } from "node:events"
import { mkdir, readFile, writeFile, readdir } from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { unzipSync } from "fflate"
import { root, run, sandbox, cleanEnv, install } from "./clean-room.mjs"

const demo = process.argv.includes("--demo")
const template = await readFile(path.join(root, "packages/create-flaretask/dist/starter.zip"))
const golden = /Succeeded +report\.summary +\{"count":2,"mean":"2.50"\}/
const overrides = {
  TASK_PLATFORM_API_URL: "https://example.invalid", TASK_PLATFORM_API_KEY: "never-forward-to-demo",
  TASK_PLATFORM_PROJECT_ID: "wrong-project", TASK_PLATFORM_ENV: "production",
}

async function checkLive(cwd, previousId) {
  const proc = fork("packages/local/dist/index.mjs", ["dev", "--no-open"], {
    cwd, env: { ...cleanEnv, ...overrides }, silent: true,
  })
  const close = once(proc, "exit")
  let output = ""
  for (const stream of [proc.stdout, proc.stderr]) stream.on("data", chunk => { output += chunk })
  async function waitFor(re) {
    const end = Date.now() + 60_000
    while (!re.test(output)) {
      if (proc.exitCode !== null || Date.now() > end) throw new Error("Missing " + re + "\n" +
        output.replace(/#flaretask-local=\S+/g, "#redacted").slice(-1200))
      await delay(150)
    }
  }
  try {
    await waitFor(/Ctrl\+C stops/)
    const link = new URL(output.match(/http:\/\/127\.0\.0\.1:\d+\/console\?runId=\S+/)[0])
    const key = new URLSearchParams(link.hash.slice(1)).get("flaretask-local")
    const id = link.searchParams.get("runId")
    assert.ok(key && id && !output.includes(overrides.TASK_PLATFORM_API_KEY))
    assert.equal((await fetch(link)).status, 200)
    async function api(route, method = "GET", data) {
      const res = await fetch(link.origin + "/v1/runs/" + route, {
        method, body: JSON.stringify(data), redirect: "error",
        headers: { authorization: "Bearer " + key, "content-type": "application/json" },
      })
      assert.equal(res.ok, true, "Local API returned " + res.status)
      return res.json()
    }
    if (previousId) {
      assert.equal((await api(previousId)).output.json.mean, "2.50")
      assert.match(output, /"mean":"6.00"/)
    } else {
      assert.match(output, golden)
      const original = await api(id)
      const replay = await api(id + "/replay", "POST")
      let copy
      for (let i = 0; i < 100; i++) {
        copy = await api(replay.runId)
        if (["failed", "cancelled", "succeeded"].includes(copy.status)) break
        await delay(200)
      }
      assert.equal(copy.status, "succeeded")
      assert.deepEqual(copy.output, original.output)
      assert.equal(copy.replayedFrom, id)
      const latest = await api(id + "/replay", "POST", { input: { rows: [10, 40] }, releaseMode: "latest" })
      assert.equal(latest.releaseId, original.releaseId)
      for (let i = 0; i < 100; i++) {
        const manual = await api(latest.runId)
        if (manual.status === "succeeded") {
          assert.equal(manual.output.json.mean, "25.00")
          break
        }
        assert.notEqual(manual.status, "failed")
        assert.ok(i < 99, "Default release rerun timed out")
        await delay(200)
      }
      const trigger = path.join(cwd, "trigger.ts")
      await writeFile(trigger, (await readFile(trigger, "utf8")).replace("[2, 3]", "[4, 8]"))
      await waitFor(/"mean":"6.00"/)
    }
    return id
  } finally {
    if (proc.connected) proc.disconnect()
    const kill = setTimeout(() => proc.kill(), 8000)
    const [code] = await close
    clearTimeout(kill)
    assert.equal(code, 0, "Local session should shut down cleanly")
  }
}

await sandbox(async cwd => {
  const zip = demo ? template : await readFile(path.join(root, "apps/website/dist/flaretask-starter.zip"))
  assert.ok(template.equals(zip), "Website and scaffold archives diverged. Rebuild both before testing.")
  for (const [name, body] of Object.entries(unzipSync(zip))) {
    assert.match(name, /^flaretask-starter\/[a-zA-Z0-9._/-]+$/)
    assert.ok(!name.split("/").includes(".."))
    const target = path.join(cwd, name)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, body, { flag: "wx" })
  }
  const app = path.join(cwd, "flaretask-starter")
  const task = (name, ...flags) => run(app, ["npm", "run", name, ...flags], { env: overrides, echo: name === "demo" || name === "tour" })
  console.log("Installing the starter in a clean temporary directory...")
  await run(app, ["npm", ...install])
  if (!demo) {
    await task("typecheck")
    const missing = await run(app, ["npm", "run", "trigger"], { expectFailure: true })
    assert.match(missing, /Run npm run deploy first/)
    assert.doesNotMatch(missing, /\bat .*\.(?:m?js|ts):\d+/)
    const preview = await run(app, ["npm", "run", "deploy", "--", "--dry-run"])
    assert.match(preview, /report\.summary/)
    assert.match(preview, /No automatic schedules/)
    assert.doesNotMatch(preview, /tour\.daily|tour\.review/)
    assert.match(await run(app, ["npm", "run", "deploy"], { expectFailure: true }), /interactive terminal/)
    assert.match(await run(app, ["npm", "run", "remove"], { expectFailure: true }), /interactive terminal/)
    assert.match(await run(app, ["npm", "run", "dashboard"], { expectFailure: true }), /interactive terminal/)
    assert.match(await run(app, ["npm", "run", "deploy"], {
      env: { TASK_PLATFORM_API_URL: "https://example.invalid" }, expectFailure: true,
    }), /TASK_PLATFORM_API_KEY/)
    assert.ok(!(await readdir(app)).includes(".flaretask"), "Preview or cancellation created deployment state")
    assert.match(await task("scan"), /report\.summary/)
    assert.match(await task("build"), /tour\.review/)
  }
  const pointer = path.join(app, ".flaretask/release.json")
  await mkdir(path.dirname(pointer), { recursive: true })
  await writeFile(pointer, "remote-release-placeholder")
  assert.match(await task("demo"), golden)
  if (demo) return
  assert.match(await run(app, ["npm", "exec", "--offline", "--", "flaretask", "dev", "--once"]), golden)
  assert.match(await task("tour", "--", "--once"), /"approved":true/)
  const firstId = await checkLive(app)
  const signingKey = path.join(app, ".flaretask/local/signing-key")
  const key = await readFile(signingKey, "utf8")
  await checkLive(app, firstId)
  assert.ok((await readFile(signingKey, "utf8")) === key, "Lost local signing secret across restart")
  await task("reset")
  assert.ok((await readdir(path.dirname(pointer))).some(name => name.startsWith("local-backup-")))
  assert.equal(await readFile(pointer, "utf8"), "remote-release-placeholder")
  console.log("Passed: ZIP, install, typecheck, scan, build, demo, CLI dev, tour, rerun, reload, history, reset, remote isolation.")
})

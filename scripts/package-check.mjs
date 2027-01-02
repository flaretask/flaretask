import { strict as assert } from "node:assert"
import { existsSync } from "node:fs"
import { readFile, writeFile, mkdir, copyFile, readdir, lstat } from "node:fs/promises"
import path from "node:path"
import { run, root, sandbox, install } from "./clean-room.mjs"
import { checkWorkspaces, checkPacked, validatePackage, verifyBundle } from "./npm-release.mjs"

const { version, plan } = checkWorkspaces()
await sandbox(async cwd => {
  const tarballs = []
  const exportDir = path.join(root, "dist/npm", version)
  for (const row of plan) {
    const result = JSON.parse(await run(root, ["npm", "pack", "-w", "./" + row.workspace, "--json", "--pack-destination", cwd]))
    assert.equal(result.length, 1)
    const [packed] = result
    tarballs.push(checkPacked(row, packed, cwd))
    console.log("Packed", packed.name, packed.version, packed.size, "bytes")
  }

  const { overrides } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"))
  await writeFile(path.join(cwd, "package.json"), JSON.stringify({ private: true, type: "module", overrides }))
  await run(cwd, ["npm", ...install, "--ignore-scripts", ...tarballs.map(t => "./" + t.filename)])
  const installed = JSON.parse(await readFile(path.join(cwd, "package-lock.json"), "utf8"))
  assert.equal(installed.packages["node_modules/ws"].version, overrides.ws)
  assert.ok(!installed.packages["node_modules/miniflare/node_modules/ws"])
  for (const row of plan) {
    const dir = path.join(cwd, "node_modules", row.name)
    const pkg = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"))
    validatePackage(row.workspace, pkg, version)
    assert.deepEqual(await readFile(path.join(dir, "dist/LICENSE")), await readFile(path.join(root, "LICENSE")))
    for (const bin of Object.values(pkg.bin ?? {})) {
      assert.match(await readFile(path.join(dir, bin), "utf8"), /^#!\/usr\/bin\/env node\r?\n/)
    }
  }
  const cli = "node_modules/@flaretask/cli/dist/index.js"
  const create = "node_modules/create-flaretask/index.mjs"
  await run(cwd, ["--input-type=module", "-e", `
    import { schemaTask, workflow, createTasksClient } from "@flaretask/sdk"
    import { SelfHostedAgent } from "@flaretask/agent"
    import { createSupervisorServer } from "@flaretask/runtime-supervisor"
    import "@flaretask/protocol/archive"
    if (![schemaTask, workflow, createTasksClient, SelfHostedAgent, createSupervisorServer].every(f=>typeof f==="function")) process.exit(1)
  `])
  await run(cwd, ["node_modules/@flaretask/agent/dist/cli.js", "--help"])
  assert.ok((await run(cwd, [cli, "--help"])).includes("flaretask v" + version + "\n"), "Update the CLI version banner")
  await run(cwd, [cli, "init", "basic", "--no-install", "--yes", "--template", "basic"])
  assert.ok(!existsSync(path.join(cwd, "basic/workers/tour.ts")))
  assert.ok(!existsSync(path.join(cwd, "basic/packages")), "default init should install from npm without vendored packages/")
  assert.equal(JSON.parse(await readFile(path.join(cwd, "basic/package.json"), "utf8")).name, "basic")
  assert.match(await run(cwd, [create, "basic", "--yes"], { expectFailure: true }), /already exists/)

  // 1. Verify default clean npm scaffold using the local packed tarballs
  await run(cwd, [create, "npm app", "--no-install", "--yes"])
  const npmApp = path.join(cwd, "npm app")
  assert.ok(!existsSync(path.join(npmApp, "packages")))
  const npmAppPkg = JSON.parse(await readFile(path.join(npmApp, "package.json"), "utf8"))
  assert.equal(npmAppPkg.name, "npm-app")
  const tarballPaths = tarballs.map(t => path.join(cwd, t.filename))
  const byName = Object.fromEntries(tarballs.map(t => [t.name, "file:" + path.join(cwd, t.filename)]))
  npmAppPkg.dependencies["@flaretask/sdk"] = byName["@flaretask/sdk"]
  npmAppPkg.devDependencies["@flaretask/cli"] = byName["@flaretask/cli"]
  npmAppPkg.devDependencies["@flaretask/local"] = byName["@flaretask/local"]
  npmAppPkg.overrides = { ...(npmAppPkg.overrides ?? {}), ...byName }
  await writeFile(path.join(npmApp, "package.json"), JSON.stringify(npmAppPkg, null, 2) + "\n")
  await run(npmApp, ["npm", ...install, "--ignore-scripts"])
  assert.ok(tarballPaths.length === 7)
  await run(npmApp, ["npm", "run", "typecheck"])
  assert.match(await run(npmApp, ["npm", "run", "scan"]), /report\.summary/)
  assert.match(await run(npmApp, ["npm", "run", "build"]), /report\.summary/)
  assert.match(await run(npmApp, ["npm", "run", "deploy", "--", "--dry-run"]), /No automatic schedules/)
  assert.match(await run(npmApp, ["npm", "run", "trigger"], { expectFailure: true }), /Run npm run deploy first/)
  assert.match(await run(npmApp, ["npm", "run", "demo"]), /"mean":"2\.50"/)
  assert.match(await run(npmApp, ["npm", "run", "tour", "--", "--once"]), /Workflow resumed/)

  // 2. Verify offline --vendored scaffold (matching Starter ZIP)
  await run(cwd, [create, "new project", "--vendored", "--yes"])
  const app = path.join(cwd, "new project")
  assert.match(await run(app, [path.join(cwd, cli), "doctor"]), /report\.summary/)
  assert.match(await run(app, [path.join(cwd, cli), "deploy", "--dry-run"]), /No automatic schedules/)
  assert.match(await run(app, [path.join(cwd, cli), "deploy"], { expectFailure: true }), /interactive terminal/)
  assert.match(await run(app, [path.join(cwd, cli), "cloud", "--help"]), /doctor/)
  assert.match(await run(app, ["npm", "run", "deploy", "--", "--dry-run"]), /No automatic schedules/)
  assert.match(await run(app, [path.join(cwd, cli), "build"]), /tour\.review/)
  assert.match(await run(app, [path.join(cwd, cli), "dev", "--once"]), /"mean":"2.50"/)
  assert.match(await run(app, [path.join(cwd, cli), "deploy", "--dryrun"], { expectFailure: true }), /Invalid options/)
  assert.match(await run(app, [path.join(cwd, cli), "secrets", "sync", "--dryrun"], { expectFailure: true }), /Invalid options/)
  assert.match(await run(app, [path.join(cwd, "node_modules/@flaretask/local/dist/index.mjs"), "demo"]), /"mean":"2.50"/)
  assert.match(await run(app, ["npm", "run", "demo"]), /"mean":"2.50"/)
  if (process.argv.includes("--no-export")) return
  await mkdir(exportDir, { recursive: true })
  const allowed = new Set(["release.json", ...tarballs.map(t => t.filename)])
  for (const file of await readdir(exportDir)) {
    const stat = await lstat(path.join(exportDir, file))
    assert.ok(allowed.has(file) && stat.isFile() && stat.nlink === 1, "Inspect unexpected content in " + exportDir)
  }
  for (const { filename } of tarballs) await copyFile(path.join(cwd, filename), path.join(exportDir, filename))
  await writeFile(path.join(exportDir, "release.json"), JSON.stringify({ version, packages: tarballs }, null, 2) + "\n")
  const { hash } = verifyBundle(exportDir, version)
  console.log("Release manifest SHA-256", hash)
  console.log("Verified local tarballs and both templates. Release candidates:", exportDir)
})

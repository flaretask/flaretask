import { strict as assert } from "node:assert"
import { existsSync } from "node:fs"
import { readFile, writeFile, mkdir, copyFile } from "node:fs/promises"
import path from "node:path"
import { run, root, sandbox, install } from "./clean-room.mjs"

const packages = ["packages/protocol", "packages/sdk", "apps/runtime-supervisor", "apps/self-hosted-agent",
  "packages/local", "packages/create-flaretask", "packages/cli"]
const version = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")).version
await sandbox(async cwd => {
  const tarballs = []
  const exportDir = path.join(root, "dist/npm", version)
  for (const workspace of packages) {
    const manifest = JSON.parse(await readFile(path.join(root, workspace, "package.json"), "utf8"))
    assert.equal(manifest.version, version)
    assert.equal(manifest.license, "MIT")
    assert.equal(manifest.publishConfig.access, "public")
    for (const [name, range] of Object.entries(manifest.dependencies)) {
      if (name.startsWith("@flaretask/") || name === "create-flaretask") assert.equal(range, version)
    }
    const [packed] = JSON.parse(await run(root, ["npm", "pack", "-w", "./" + workspace, "--json", "--pack-destination", cwd]))
    assert.ok(packed.files.some(f => f.path === "dist/LICENSE"))
    assert.ok(packed.files.some(f => f.path === "README.md"), "Missing README for " + manifest.name)
    for (const { path: file } of packed.files) {
      assert.ok(!/\.env|\.log$|\.test\.|\.wrangler|\.local-data|\.dev\.vars|node_modules\//.test(file), "Unexpected package file " + file)
    }
    tarballs.push(packed.filename)
    console.log("Packed", packed.name, packed.version, packed.size, "bytes")
  }

  await writeFile(path.join(cwd, "package.json"), JSON.stringify({ private: true, type: "module" }))
  await run(cwd, ["npm", ...install, ...tarballs.map(t => "./" + t)])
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
  await run(cwd, [cli, "--help"])
  await run(cwd, [cli, "init", "basic", "--no-install", "--yes", "--template", "basic"])
  assert.ok(!existsSync(path.join(cwd, "basic/workers/tour.ts")))
  assert.match(await run(cwd, [create, "basic", "--yes"], { expectFailure: true }), /already exists/)
  await run(cwd, [create, "new project", "--yes"])
  const app = path.join(cwd, "new project")
  assert.match(await run(app, [path.join(cwd, cli), "doctor"]), /report\.summary/)
  assert.match(await run(app, [path.join(cwd, cli), "build"]), /tour\.review/)
  assert.match(await run(app, [path.join(cwd, cli), "dev", "--once"]), /"mean":"2.50"/)
  assert.match(await run(app, [path.join(cwd, cli), "deploy", "--dryrun"], { expectFailure: true }), /Invalid options/)
  assert.match(await run(app, [path.join(cwd, cli), "secrets", "sync", "--dryrun"], { expectFailure: true }), /Invalid options/)
  assert.match(await run(app, [path.join(cwd, "node_modules/@flaretask/local/dist/index.mjs"), "demo"]), /"mean":"2.50"/)
  assert.match(await run(app, ["npm", "run", "demo"]), /"mean":"2.50"/)
  await mkdir(exportDir, { recursive: true })
  for (const file of tarballs) await copyFile(path.join(cwd, file), path.join(exportDir, file))
  console.log("Verified local tarballs and both templates. Release candidates:", exportDir)
})

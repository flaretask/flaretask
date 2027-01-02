// Read-only release checks. Keep this module dependency-free in the OIDC job.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const repo = "flaretask/flaretask"
const json = file => JSON.parse(readFileSync(file, "utf8"))
const stable = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/
const digest = (bytes, alg = "sha512") => createHash(alg).update(bytes).digest(alg === "sha512" ? "base64" : "hex")
const filename = (name, version) => name.replace(/^@/, "").replace("/", "-") + "-" + version + ".tgz"

// One reviewed publication order. An omitted dependency is as important as a wrong range.
export const packages = [
  ["packages/protocol", "@flaretask/protocol", []],
  ["packages/sdk", "@flaretask/sdk", ["@flaretask/protocol"]],
  ["apps/runtime-supervisor", "@flaretask/runtime-supervisor", ["@flaretask/protocol"]],
  ["apps/self-hosted-agent", "@flaretask/agent", ["@flaretask/protocol", "@flaretask/runtime-supervisor"]],
  ["packages/local", "@flaretask/local", []],
  ["packages/create-flaretask", "create-flaretask", []],
  ["packages/cli", "@flaretask/cli", ["@flaretask/agent", "@flaretask/local", "@flaretask/protocol", "@flaretask/sdk", "create-flaretask"]],
]

export function validatePackage(workspace, pkg, version) {
  const index = packages.findIndex(([dir]) => dir === workspace)
  assert.ok(index >= 0, "Unexpected public workspace")
  const [, name, required] = packages[index]
  assert.equal(pkg.name, name, "Unexpected package in " + workspace)
  assert.equal(pkg.version, version, name + " version mismatch")
  assert.ok(pkg.private === undefined || pkg.private === false, name + " is private")
  assert.equal(pkg.license, "MIT")
  assert.deepEqual(pkg.publishConfig, { access: "public" }, name + " must use the public registry defaults")
  assert.deepEqual(pkg.repository, { type: "git", url: "git+https://github.com/" + repo + ".git", directory: workspace },
    name + " must match the provenance repository and directory")
  const internal = Object.keys(pkg.dependencies ?? {}).filter(n => n.startsWith("@flaretask/") || n === "create-flaretask")
  assert.deepEqual(internal.sort(), required, name + " internal dependency graph changed")
  for (const dep of internal) {
    assert.equal(pkg.dependencies[dep], version, name + " must pin " + dep)
    assert.ok(packages.slice(0, index).some(([, n]) => n === dep), dep + " must be published before " + name)
  }
  for (const field of ["optionalDependencies", "peerDependencies", "bundledDependencies", "bundleDependencies"]) {
    assert.ok(pkg[field] === undefined, name + " must review additional dependency types before publication")
  }
  for (const script of ["preinstall", "install", "postinstall", "prepublish", "prepublishOnly", "publish", "postpublish", "prepare", "postpack"]) {
    assert.ok(!Object.hasOwn(pkg.scripts ?? {}, script), name + " has an unexpected lifecycle script")
  }
  assert.equal(pkg.scripts?.prepack, "node ../../scripts/prepare-package.mjs")
}

export function checkWorkspaces(base = root) {
  const main = json(path.join(base, "package.json"))
  const lock = json(path.join(base, "package-lock.json"))
  assert.equal(main.private, true)
  assert.match(main.version, stable, "This workflow only releases stable X.Y.Z versions")
  assert.equal(lock.version, main.version)
  assert.equal(lock.packages[""].version, main.version)
  const plan = packages.map(([workspace, name]) => {
    const pkg = json(path.join(base, workspace, "package.json"))
    validatePackage(workspace, pkg, main.version)
    const pinned = lock.packages[workspace]
    assert.equal(pinned?.version, main.version, "Refresh the lockfile for " + name)
    assert.deepEqual(pinned.dependencies, pkg.dependencies, name + " dependencies differ from the lockfile")
    assert.equal(lock.packages["node_modules/" + name]?.resolved, workspace, "Unexpected workspace link for " + name)
    return { workspace, name, version: main.version, filename: filename(name, main.version) }
  })
  for (const folder of ["apps", "packages", "examples"]) {
    for (const dir of readdirSync(path.join(base, folder))) {
      const workspace = folder + "/" + dir
      const file = path.join(base, workspace, "package.json")
      if (existsSync(file) && !plan.some(row => row.workspace === workspace)) {
        assert.equal(json(file).private, true, workspace + " is outside the release set and must stay private")
      }
    }
  }
  return { version: main.version, plan }
}

export function checkPacked(row, packed, dir) {
  const { name, workspace, version, filename: file } = row
  assert.equal(packed.name, name)
  assert.equal(packed.version, version)
  assert.equal(packed.filename, file)
  const expected = ["package.json", "README.md", "dist/LICENSE"]
  if (name === "create-flaretask") expected.push("index.mjs", "require-node.mjs", "dist/starter.zip")
  else if (name === "@flaretask/local") {
    expected.push("examples/tour.ts", "dist/index.mjs", "dist/worker.mjs", "dist/supervisor.mjs", "dist/ZOD-LICENSE")
    for (const migration of readdirSync(path.join(root, "apps/control-plane/migrations"))) {
      if (/^\d+_[\w-]+\.sql$/.test(migration)) expected.push("dist/" + migration)
    }
  } else {
    if (name === "@flaretask/cli") {
      for (const file of ["cloud.mjs", "cloud-login.mjs", "cloud-provider.mjs", "cloud-deploy.mjs",
        "template.json", "worker.mjs", "supervisor.mjs", "Dockerfile.managed-node22", "ZOD-LICENSE", "tour.sha256"]) {
        expected.push("dist/cloud/" + file)
      }
      for (const migration of readdirSync(path.join(root, "apps/control-plane/migrations"))) {
        if (/^\d+_[\w-]+\.sql$/.test(migration)) expected.push("dist/cloud/migrations/" + migration)
      }
    }
    for (const src of readdirSync(path.join(root, workspace, "src"))) {
      if (!/^[\w-]+\.ts$/.test(src)) continue
      for (const ext of [".js", ".d.ts", ".js.map", ".d.ts.map"]) expected.push("dist/" + src.slice(0, -3) + ext)
    }
  }
  assert.deepEqual(packed.files.map(f => f.path).sort(), expected.sort(), name + " has missing or unexpected files")
  const bytes = readFileSync(path.join(dir, file))
  assert.equal(packed.size, bytes.length)
  assert.equal(packed.integrity, "sha512-" + digest(bytes))
  return { name, filename: file, size: bytes.length, integrity: packed.integrity }
}

export function verifyBundle(dir, version, expectedHash) {
  assert.match(version, stable)
  const expected = packages.map(([, name]) => filename(name, version))
  const files = readdirSync(dir)
  assert.deepEqual(files.sort(), [...expected, "release.json"].sort(), "Expected exactly seven tarballs and release.json")
  for (const file of files) assert.ok(lstatSync(path.join(dir, file)).isFile(), "Unexpected directory or link")
  const bytes = readFileSync(path.join(dir, "release.json"))
  const hash = digest(bytes, "sha256")
  if (expectedHash !== undefined) assert.equal(hash, expectedHash, "Release manifest changed between jobs")
  const manifest = JSON.parse(bytes)
  assert.equal(manifest.version, version)
  assert.equal(manifest.packages.length, packages.length)
  for (const [i, file] of expected.entries()) {
    const data = readFileSync(path.join(dir, file))
    assert.deepEqual(manifest.packages[i], { name: packages[i][1], filename: file, size: data.length, integrity: "sha512-" + digest(data) },
      "Wrong archive, order or integrity for " + file)
  }
  return { ...manifest, hash }
}

export function dispatch(env, version) {
  assert.match(version, stable)
  if ((env.MODE ?? "dry-run") === "dry-run") {
    assert.ok(!env.CONFIRM, "Leave confirmation blank for dry runs")
    return false
  }
  assert.equal(env.MODE, "publish")
  assert.equal(env.GITHUB_EVENT_NAME, "workflow_dispatch")
  assert.equal(env.GITHUB_RUN_ATTEMPT, "1", "Dispatch a fresh run to obtain a new approval")
  assert.equal(env.GITHUB_REPOSITORY, repo)
  assert.equal(env.GITHUB_REF, "refs/tags/v" + version, "Select the reviewed version tag")
  assert.equal(env.CONFIRM, "v" + version, "Type the exact version tag")
  assert.equal(env.NPM_PUBLISH_ENABLED, "true", "npm publishing is disabled in this repository")
  return true
}

export function checkApproval(environment, reviews) {
  assert.equal(environment.name, "npm-release")
  assert.ok(Number.isSafeInteger(environment.id))
  const reviewers = environment.protection_rules?.find(rule => rule.type === "required_reviewers")?.reviewers ?? []
  const people = reviewers.filter(r => r.type === "User" && Number.isSafeInteger(r.reviewer?.id)).map(r => r.reviewer.id)
  assert.ok(people.length, "Configure at least one named reviewer for npm-release")
  assert.ok(reviews.some(r => r.state === "approved" && people.includes(r.user?.id) &&
    r.environments?.some(e => e.id === environment.id && e.name === environment.name)),
    "A designated reviewer must approve npm-release for this run")
}

// Complete this read-only check for every package before the workflow writes anything to npm.
export async function registryPlan({ version, packages: rows }, get = fetch) {
  const missing = []
  for (const row of rows) {
    const response = await get("https://registry.npmjs.org/" + row.name.replace("/", "%2f"), {
      redirect: "error", signal: AbortSignal.timeout(20_000), headers: { accept: "application/vnd.npm.install-v1+json" },
    })
    assert.notEqual(response.status, 404, "Establish package ownership and configure trusted publishing first for " + row.name)
    assert.ok(response.ok, "Registry metadata unavailable for " + row.name)
    const result = await response.json()
    assert.ok(result.name === row.name && result.versions && typeof result.versions === "object", "Unexpected registry response")
    const existing = result.versions[version]
    if (existing) {
      assert.equal(existing.dist?.integrity, row.integrity, "A different archive already exists for " + row.name)
      continue
    }
    const latest = result["dist-tags"]?.latest
    if (latest) {
      assert.match(latest, stable, "Review the current latest tag for " + row.name)
      const previous = latest.split(".").map(BigInt)
      const next = version.split(".").map(BigInt)
      const i = next.findIndex((part, index) => part !== previous[index])
      assert.ok(i >= 0 && next[i] > previous[i], "Refusing to move latest backwards for " + row.name)
    }
    missing.push(row.filename)
  }
  return missing
}

async function main([cmd = "check", ...args]) {
  if (cmd === "check" || cmd === "dispatch") {
    const { plan, version } = checkWorkspaces()
    if (cmd === "check") for (const row of plan) console.log(row.name, version, row.filename)
    else console.log("version=" + version + "\npublish=" + dispatch(process.env, version))
  } else if (cmd === "approval") {
    checkApproval(json(args[0]), json(args[1]))
  } else if (cmd === "verify") {
    console.log(verifyBundle(args[0], args[1]).hash)
  } else if (cmd === "registry") {
    const [dir, version, hash] = args
    assert.match(hash, /^[a-f0-9]{64}$/)
    const manifest = verifyBundle(dir, version, hash)
    for (const file of await registryPlan(manifest)) console.log(file)
  } else throw new Error("Expected check, dispatch, approval, verify or registry")
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2))
}

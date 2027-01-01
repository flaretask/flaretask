import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import {
  checkApproval, checkPacked, checkWorkspaces, dispatch, registryPlan, validatePackage, verifyBundle,
} from "../scripts/npm-release.mjs"

const { plan, version } = checkWorkspaces()
const tag = "v" + version
const confirmed = {
  MODE: "publish", CONFIRM: tag, NPM_PUBLISH_ENABLED: "true", GITHUB_RUN_ATTEMPT: "1",
  GITHUB_REPOSITORY: "flaretask/flaretask", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/tags/" + tag,
}
const environment = {
  id: 17, name: "npm-release",
  protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "User", reviewer: { id: 42 } }] }],
}
const approval = { state: "approved", user: { id: 42 }, environments: [{ id: 17, name: "npm-release" }] }

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "flaretask-release-"))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const packages = plan.map(({ name, filename }: { name: string; filename: string }) => {
    const bytes = Buffer.from("mock archive for " + name)
    writeFileSync(join(dir, filename), bytes)
    return { name, filename, size: bytes.length, integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64") }
  })
  const manifest = { version, packages }
  const save = () => writeFileSync(join(dir, "release.json"), JSON.stringify(manifest))
  save()
  return { dir, manifest, save }
}

describe("npm release boundaries", () => {
  it("keeps exactly the reviewed package order and rejects drift in versions or publication settings", () => {
    expect(plan.map((row: { name: string }) => row.name)).toEqual([
      "@flaretask/protocol", "@flaretask/sdk", "@flaretask/runtime-supervisor", "@flaretask/agent",
      "@flaretask/local", "create-flaretask", "@flaretask/cli",
    ])
    const dir = "packages/cli"
    const pkg = JSON.parse(readFileSync(dir + "/package.json", "utf8"))
    for (const change of [
      { version: version + "-preview.1" }, { name: "@flaretask/other" }, { private: true },
      { dependencies: {} }, { dependencies: { ...pkg.dependencies, "@flaretask/sdk": "^" + version } },
      { scripts: { ...pkg.scripts, postinstall: "unexpected" } }, { repository: { ...pkg.repository, directory: "wrong" } },
      { publishConfig: { access: "public", registry: "https://registry.example.test/" } },
    ]) expect(() => validatePackage(dir, { ...pkg, ...change }, version)).toThrow()
  })

  it("rejects a stale dist file even with a plausible tarball name", () => {
    const row = plan.find((item: { name: string }) => item.name === "create-flaretask")
    const files = ["README.md", "package.json", "index.mjs", "require-node.mjs", "dist/starter.zip", "dist/LICENSE", "dist/extra.txt"]
    expect(() => checkPacked(row, { ...row, files: files.map(path => ({ path })) }, ".")).toThrow(/unexpected files/)
  })

  it("keeps default and manual dry runs read-only and requires an exact dispatch and tag", () => {
    expect(dispatch({}, version)).toBe(false)
    expect(dispatch({ ...confirmed, MODE: "dry-run", CONFIRM: "" }, version)).toBe(false)
    expect(dispatch(confirmed, version)).toBe(true)
    for (const change of [
      { MODE: "dry-run" }, { CONFIRM: "" }, { CONFIRM: tag.toUpperCase() }, { CONFIRM: tag + " " },
      { GITHUB_EVENT_NAME: "push" }, { GITHUB_REPOSITORY: "fork/flaretask" }, { GITHUB_RUN_ATTEMPT: "2" },
      { GITHUB_REF: "refs/heads/" + tag }, { GITHUB_REF: "refs/tags/" + tag + "-rc.1" },
      { NPM_PUBLISH_ENABLED: "" }, { NPM_PUBLISH_ENABLED: "false" },
    ]) expect(() => dispatch({ ...confirmed, ...change }, version)).toThrow()
    expect(() => dispatch({}, "1.0.0-rc.1")).toThrow()
  })

  it("requires a named environment reviewer even for a single-maintainer release", () => {
    expect(() => checkApproval(environment, [approval])).not.toThrow()
    expect(() => checkApproval({ ...environment, protection_rules: [] }, [approval])).toThrow()
    expect(() => checkApproval({ ...environment, name: "preview" }, [approval])).toThrow()
    for (const reviews of [[], [{ ...approval, state: "rejected" }], [{ ...approval, user: { id: 43 } }],
      [{ ...approval, environments: [{ id: 18, name: "npm-release" }] }]]) {
      expect(() => checkApproval(environment, reviews)).toThrow()
    }
  })

  it("checks the exact file set, cross-job digest, dependency order and every archive", () => {
    const { dir, manifest, save } = fixture()
    const { hash } = verifyBundle(dir, version)
    expect(verifyBundle(dir, version, hash).packages).toEqual(manifest.packages)
    manifest.packages.reverse()
    save()
    expect(() => verifyBundle(dir, version, hash)).toThrow(/changed between jobs/)
    expect(() => verifyBundle(dir, version)).toThrow(/Wrong archive/)
    manifest.packages.reverse()
    save()
    writeFileSync(join(dir, manifest.packages.at(-1).filename), "changed")
    expect(() => verifyBundle(dir, version, hash)).toThrow(/Wrong archive/)
    writeFileSync(join(dir, "extra.tgz"), "extra")
    expect(() => verifyBundle(dir, version)).toThrow(/exactly seven/)
  })

  it("skips already-published identical bytes and returns the remaining versions in order", async () => {
    const { manifest } = fixture()
    const get = vi.fn(async (url: string, init: RequestInit) => {
      expect(init.redirect).toBe("error")
      expect(init.headers).toEqual({ accept: "application/vnd.npm.install-v1+json" })
      expect(url.startsWith("https://registry.npmjs.org/")).toBe(true)
      const name = decodeURIComponent(new URL(url).pathname.slice(1))
      const versions = name === manifest.packages[0].name ? { [version]: { dist: manifest.packages[0] } } : {}
      return Response.json({ name, versions, "dist-tags": { latest: "0.0.1" } })
    })
    expect(await registryPlan(manifest, get)).toEqual(manifest.packages.slice(1).map((p: { filename: string }) => p.filename))
    expect(get).toHaveBeenCalledTimes(7)
  })

  it("fails closed before publication on missing ownership, conflicts, lookup errors or a rollback", async () => {
    const { manifest } = fixture()
    const name = manifest.packages[0].name
    for (const response of [
      new Response(null, { status: 404 }), new Response(null, { status: 503 }),
      Response.json({ name, versions: { [version]: { dist: { integrity: "sha512-other" } } } }),
      Response.json({ name, versions: {}, "dist-tags": { latest: "9999.0.0" } }),
      Response.json({ name: "wrong", versions: {} }),
    ]) await expect(registryPlan(manifest, async () => response)).rejects.toThrow()
  })

  it("isolates publication from the verification job and from automatic events", () => {
    const workflow = readFileSync(".github/workflows/release.yml", "utf8")
    const [verify, publish] = workflow.split(/\r?\n  publish:\r?\n/)
    expect(verify).toMatch(/on:\s+workflow_dispatch:/)
    expect(verify).toContain("default: dry-run")
    expect(verify).not.toMatch(/^  (push|pull_request|schedule):|id-token: write|npm publish/m)
    expect(publish).toContain("environment: npm-release")
    expect(publish).toContain("needs.verify.outputs.publish == 'true'")
    expect(publish).toContain("actions: read")
    expect(publish).toContain("id-token: write")
    expect(publish).not.toMatch(/npm (ci|install|run|pack)\b|NODE_AUTH_TOKEN|NPM_TOKEN/)
    expect(publish).toMatch(/npm-release\.mjs approval[\s\S]+npm-release\.mjs registry[\s\S]+npm publish .+--ignore-scripts/)
    for (const match of workflow.matchAll(/uses: ([^\s]+)/g)) expect(match[1]).toMatch(/^actions\/[\w-]+@[a-f0-9]{40}$/)
  })
})

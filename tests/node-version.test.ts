import { spawnSync } from "node:child_process"
import { describe, expect, it } from "vitest"

// Exercise the executable guard in an isolated process. CI also runs the real
// distribution on Node 20.18.1, including before the generator prompts.
function launch(version: string, zstd = true) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", `
    import zlib from "node:zlib"
    Object.defineProperty(process.versions, "node", { value: ${JSON.stringify(version)} })
    if (!${zstd}) delete zlib.createZstdDecompress
    await import("./packages/create-flaretask/require-node.mjs")
    console.log("ready")
  `], { encoding: "utf8", timeout: 10_000, windowsHide: true })
}

describe("Node.js startup check", () => {
  it.each(["20.18.1", "22.9.0", "22.18.99"])("explains how to upgrade from %s", version => {
    const { status, stdout, stderr } = launch(version)
    expect(status).toBe(1)
    expect(stdout).toBe("")
    for (const hint of [version, "22.19.0", "nvm install 24", "nvm use 24", "node -v"]) {
      expect(stderr).toContain(hint)
    }
  })

  it.each(["22.19.0", "22.20.0", "24.0.0"])("accepts %s without a warning", version => {
    const { status, stdout, stderr } = launch(version)
    expect(status).toBe(0)
    expect(stdout.trim()).toBe("ready")
    expect(stderr).toBe("")
  })

  it("catches a newer runtime without the required Zstandard API", () => {
    const { status, stdout, stderr } = launch("23.7.0", false)
    expect(status).toBe(1)
    expect(stdout).toBe("")
    expect(stderr).toContain("lacks Zstandard support")
    expect(stderr).not.toContain("too old")
  })
})

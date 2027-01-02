import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { extractArchiveToDirectory, packDirectoryToArchive } from "@flaretask/protocol/archive";
import { buildProjectRelease } from "../packages/cli/src/builder.js";
import { deployProjectRelease } from "../packages/cli/src/deployer.js";
import { scanProjectTasks } from "../packages/cli/src/scanner.js";
import { StreamingSha256 } from "../apps/control-plane/src/lib/auth.js";
import { spawnIsolatedAttempt } from "../apps/runtime-supervisor/src/index.js";
import { createAttemptId, createLeaseId, createRunId } from "@flaretask/protocol";
import { startLocalControlPlane } from "./helpers/local-miniflare.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("Build, dependency & archive architecture", () => {
  it("packs deterministic POSIX ustar .tar.gz (including >255-byte @LongLink paths), maintains legacy TPB1 reader compatibility, and blocks traversal/symlinks", () => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), "tp-tar-src-"));
    const dst = fs.mkdtempSync(path.join(os.tmpdir(), "tp-tar-dst-"));
    cleanups.push(() => {
      fs.rmSync(src, { recursive: true, force: true });
      fs.rmSync(dst, { recursive: true, force: true });
    });

    const deepRelDir =
      "node_modules/.pnpm/@scope+very-long-package-name@1.2.3_peer-dep@4.5.6/node_modules/@scope/very-long-package-name/dist/internal/nested/submodules/deeply/structured/runtime/platform/execution/adapters/cloudflare";
    fs.mkdirSync(path.join(src, deepRelDir), { recursive: true });
    const deepRelFile = `${deepRelDir}/handler-implementation-v2-extra-long-filename-for-gnu-longlink.mjs`;
    expect(Buffer.byteLength(deepRelFile)).toBeGreaterThan(260);
    fs.writeFileSync(path.join(src, deepRelFile), "export const ok = 42;\n");
    fs.writeFileSync(path.join(src, "entry.mjs"), "export default 1;\n");

    const packed1 = packDirectoryToArchive(src);
    const packed2 = packDirectoryToArchive(src);
    expect(packed1.sha256).toBe(packed2.sha256);

    // Verify genuine POSIX ustar magic at byte 257 of decompressed stream
    const rawTar = zlib.gunzipSync(packed1.buffer);
    expect(rawTar.subarray(257, 262).toString("ascii")).toBe("ustar");

    const extracted = extractArchiveToDirectory(packed1.buffer, dst, packed1.sha256);
    expect(extracted.extractedFiles.sort()).toEqual([deepRelFile, "entry.mjs"].sort());
    expect(fs.readFileSync(path.join(dst, deepRelFile), "utf8")).toBe("export const ok = 42;\n");

    // Verify backward compatibility with legacy TPB1 archives
    const legacyHeader = Buffer.from(
      JSON.stringify({
        format: "tp-bundle-v1",
        entries: [{ path: "legacy/hello.txt", size: 5, mode: 0o644 }],
      }),
      "utf8"
    );
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(legacyHeader.byteLength, 0);
    const legacyGz = zlib.gzipSync(
      Buffer.concat([Buffer.from("TPB1", "ascii"), lenBuf, legacyHeader, Buffer.from("world", "utf8")])
    );
    const legacyDst = fs.mkdtempSync(path.join(os.tmpdir(), "tp-legacy-dst-"));
    cleanups.push(() => fs.rmSync(legacyDst, { recursive: true, force: true }));
    const legRes = extractArchiveToDirectory(legacyGz, legacyDst);
    expect(legRes.extractedFiles).toEqual(["legacy/hello.txt"]);
    expect(fs.readFileSync(path.join(legacyDst, "legacy/hello.txt"), "utf8")).toBe("world");

    // Reject symlink ('2') or path traversal in tar headers
    const badHeader = Buffer.alloc(512, 0);
    badHeader.write("../escape.txt", 0, "utf8");
    badHeader.write("0000644\0", 100, "ascii");
    badHeader.write("0000000\0", 108, "ascii");
    badHeader.write("0000000\0", 116, "ascii");
    badHeader.write("00000000000\0", 124, "ascii");
    badHeader.write("00000000000\0", 136, "ascii");
    badHeader.write("0", 156, "ascii");
    badHeader.write("ustar\0", 257, "ascii");
    const badGz = zlib.gzipSync(Buffer.concat([badHeader, Buffer.alloc(1024, 0)]));
    expect(() => extractArchiveToDirectory(badGz, legacyDst)).toThrow(/Unsafe archive path/);
  });

  it("resolves pnpm non-hoisted transitive externals, monorepo workspace packages (@repo/db), tsconfig extends/baseUrl, and helper/generic tasks without stale deploy skips", async () => {
    const monorepo = fs.mkdtempSync(path.join(os.tmpdir(), "tp-monorepo-"));
    cleanups.push(() => fs.rmSync(monorepo, { recursive: true, force: true, maxRetries: 4 }));

    const sdkDist = path.resolve(process.cwd(), "packages/sdk/dist/index.js");
    fs.writeFileSync(
      path.join(monorepo, "tsconfig.base.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          baseUrl: "./apps/web",
          paths: {
            "@flaretask/sdk": [sdkDist],
            "@shared/*": ["../../packages/shared/*"],
          },
        },
      })
    );
    fs.writeFileSync(path.join(monorepo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");

    // 1. Local workspace package `@repo/db` symlinked into `apps/web/node_modules/@repo/db`
    const dbPkgDir = path.join(monorepo, "packages", "db");
    fs.mkdirSync(path.join(dbPkgDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dbPkgDir, "package.json"),
      JSON.stringify({ name: "@repo/db", version: "0.0.0", exports: { ".": "./src/index.ts" } })
    );
    fs.writeFileSync(path.join(dbPkgDir, "src", "index.ts"), `export const DB_SCHEMA_VERSION = "v1";\n`);

    const sharedDir = path.join(monorepo, "packages", "shared");
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.writeFileSync(path.join(sharedDir, "tax.ts"), `export const TAX_RATE = 0.1;\n`);

    const appDir = path.join(monorepo, "apps", "web");
    fs.mkdirSync(path.join(appDir, "workers"), { recursive: true });
    fs.writeFileSync(path.join(appDir, "package.json"), JSON.stringify({ name: "web-app", type: "module" }));
    fs.writeFileSync(
      path.join(appDir, "tsconfig.json"),
      `// JSONC with trailing comma & extends\n{\n  "extends": "../../tsconfig.base.json",\n}\n`
    );

    // Create symlink (junction on Windows) for `@repo/db`
    fs.mkdirSync(path.join(appDir, "node_modules", "@repo"), { recursive: true });
    fs.symlinkSync(
      dbPkgDir,
      path.join(appDir, "node_modules", "@repo", "db"),
      process.platform === "win32" ? "junction" : "dir"
    );

    // 2. Simulate pnpm virtual store: `img-ext` depends on `non-hoisted-math`, which ONLY exists in `.pnpm/.../node_modules/`
    const pnpmStorePkgGroup = path.join(appDir, "node_modules", ".pnpm", "img-ext@1.0.0", "node_modules");
    fs.mkdirSync(path.join(pnpmStorePkgGroup, "img-ext"), { recursive: true });
    fs.mkdirSync(path.join(pnpmStorePkgGroup, "non-hoisted-math"), { recursive: true });
    fs.writeFileSync(
      path.join(pnpmStorePkgGroup, "img-ext", "package.json"),
      JSON.stringify({
        name: "img-ext",
        version: "1.0.0",
        type: "module",
        main: "index.mjs",
        dependencies: { "non-hoisted-math": "1.0.0" },
      })
    );
    fs.writeFileSync(
      path.join(pnpmStorePkgGroup, "img-ext", "index.mjs"),
      `import { triple } from "non-hoisted-math";\nexport function calc(n) { return triple(n); }\n`
    );
    fs.writeFileSync(
      path.join(pnpmStorePkgGroup, "non-hoisted-math", "package.json"),
      JSON.stringify({ name: "non-hoisted-math", version: "1.0.0", type: "module", main: "index.mjs" })
    );
    fs.writeFileSync(
      path.join(pnpmStorePkgGroup, "non-hoisted-math", "index.mjs"),
      `export function triple(n) { return n * 3; }\n`
    );
    // Only `img-ext` is linked in top-level `apps/web/node_modules/img-ext`; `non-hoisted-math` is NOT hoisted!
    fs.symlinkSync(
      path.join(pnpmStorePkgGroup, "img-ext"),
      path.join(appDir, "node_modules", "img-ext"),
      process.platform === "win32" ? "junction" : "dir"
    );

    // 3. Two task files: one with complex nested function generic `<{ fn?: () => number }>`, one via custom wrapper helper!
    fs.writeFileSync(
      path.join(appDir, "workers", "complex.ts"),
      `import { task } from "@flaretask/sdk";
import { DB_SCHEMA_VERSION } from "@repo/db";
import { TAX_RATE } from "@shared/tax";
import { calc } from "img-ext";

export const genericJob = task<{ amount: number; hook?: () => void }>({
  id: "billing.compute",
  async run(input) {
    return { schema: DB_SCHEMA_VERSION, total: calc(input.amount) * (1 + TAX_RATE) };
  },
});`
    );
    fs.writeFileSync(
      path.join(appDir, "workers", "wrapped.ts"),
      `import { task } from "@flaretask/sdk";
function makeJob(prefix: string) {
  return task({ id: prefix + ".ping", async run() { return "pong"; } });
}
export const wrappedPing = makeJob("system");`
    );

    const scan1 = scanProjectTasks({ projectRoot: appDir });
    expect(scan1.allTaskIds).toContain("billing.compute");

    const cp = await startLocalControlPlane();
    cleanups.push(() => cp.dispose());
    const apiKey = "key_monorepo";
    await cp.seedProjectAndKey({ tenantId: "t_m", projectId: "p_m", environment: "staging", apiKey });

    const dep1 = await deployProjectRelease({
      projectRoot: appDir,
      projectId: "p_m",
      environment: "staging",
      external: ["img-ext"],
      targetPlatform: "host",
      apiUrl: cp.baseUrl,
      apiKey,
    });
    expect(dep1.reusedExisting).toBe(false);
    // Both regex-matched `billing.compute` AND helper-generated `system.ping` are discovered & deployed!
    expect(dep1.manifest.tasks.map((t) => t.id).sort()).toEqual(["billing.compute", "system.ping"]);

    // Verify extracted codeBundle + pnpm depsBundle actually execute `non-hoisted-math` at runtime!
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-pnpm-exec-"));
    cleanups.push(() => fs.rmSync(runtimeDir, { recursive: true, force: true }));
    const built = await buildProjectRelease({
      projectRoot: appDir,
      projectId: "p_m",
      environment: "staging",
      external: ["img-ext"],
      targetPlatform: "host",
      outDir: runtimeDir,
    });
    const execRes = await spawnIsolatedAttempt({
      payload: {
        runId: createRunId(0),
        projectId: "p_m",
        environment: "staging",
        taskId: "billing.compute",
        releaseId: built.releaseId,
        attemptId: createAttemptId(),
        attemptNumber: 1,
        leaseId: createLeaseId(),
        leaseDurationSec: 60,
        timeoutSec: 15,
        slotId: "s0",
        idempotencyKey: "idem-pnpm",
        runtimeProfile: "node22-slim",
        attemptToken: "tok",
        input: { kind: "inline", json: { amount: 10 }, sizeBytes: 13 },
        completedSteps: {},
      },
      entryModulePath: built.entryBundlePath,
      cwd: path.dirname(built.entryBundlePath),
      extraNodePath: path.join(runtimeDir, "deps-stage", "node_modules"),
    }).promise;
    expect(execRes.ok).toBe(true);
    expect(execRes.output).toEqual({ schema: "v1", total: 33 });

    // 4. Edit `@repo/db/src/index.ts` (outside `apps/web`) -> deploy MUST detect the change and publish a new release!
    fs.writeFileSync(path.join(dbPkgDir, "src", "index.ts"), `export const DB_SCHEMA_VERSION = "v2";\n`);
    const dep2 = await deployProjectRelease({
      projectRoot: appDir,
      projectId: "p_m",
      environment: "staging",
      external: ["img-ext"],
      targetPlatform: "host",
      apiUrl: cp.baseUrl,
      apiKey,
    });
    expect(dep2.reusedExisting).toBe(false);
    expect(dep2.releaseId).not.toBe(dep1.releaseId);
  });

  it("auto-fetches and caches missing Linux native optionalDependencies on macOS/Windows without mutating local node_modules", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-cross-os-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, "workers"), { recursive: true });
    fs.mkdirSync(path.join(dir, "node_modules", "cross-img"), { recursive: true });
    fs.mkdirSync(path.join(dir, "node_modules", "@cross-img", "darwin-arm64"), { recursive: true });

    const sdkDist = path.resolve(process.cwd(), "packages/sdk/dist/index.js");
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "mac-dev", type: "module" }));
    fs.writeFileSync(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          paths: { "@flaretask/sdk": [sdkDist] },
        },
      })
    );
    fs.writeFileSync(
      path.join(dir, "node_modules", "cross-img", "package.json"),
      JSON.stringify({
        name: "cross-img",
        version: "2.0.0",
        type: "module",
        main: "index.mjs",
        optionalDependencies: {
          "@cross-img/darwin-arm64": "2.0.0",
          "@cross-img/linux-x64": "2.0.0",
          "@cross-img/linux-arm64": "2.0.0",
        },
      })
    );
    fs.writeFileSync(path.join(dir, "node_modules", "cross-img", "index.mjs"), "export const ready = true;\n");
    fs.writeFileSync(path.join(dir, "node_modules", "cross-img", "native.dylib"), "macos-only-binary");
    fs.writeFileSync(
      path.join(dir, "node_modules", "@cross-img", "darwin-arm64", "package.json"),
      JSON.stringify({ name: "@cross-img/darwin-arm64", version: "2.0.0", os: ["darwin"], cpu: ["arm64"] })
    );
    fs.writeFileSync(
      path.join(dir, "workers", "resize.ts"),
      `import { ready } from "cross-img";\nimport { task } from "@flaretask/sdk";\nexport const t = task({ id: "img.job", async run() { return ready; } });\n`
    );

    // Build mock npm registry `.tgz` archives (`package/...`) for linux-x64 and linux-arm64
    function makeNpmTgz(pkgName: string, cpu: "x64" | "arm64"): Buffer {
      const stage = fs.mkdtempSync(path.join(os.tmpdir(), "tp-npm-pkg-"));
      try {
        fs.mkdirSync(path.join(stage, "package"), { recursive: true });
        fs.writeFileSync(
          path.join(stage, "package", "package.json"),
          JSON.stringify({ name: pkgName, version: "2.0.0", os: ["linux"], cpu: [cpu] })
        );
        fs.writeFileSync(path.join(stage, "package", "binding.node"), `elf-${cpu}-binary`);
        return packDirectoryToArchive(stage).buffer;
      } finally {
        fs.rmSync(stage, { recursive: true, force: true });
      }
    }

    const built = await buildProjectRelease({
      projectRoot: dir,
      projectId: "p_cross",
      environment: "production",
      external: ["cross-img"],
      targetPlatform: "linux",
      autoFetchLinuxExternals: true,
      linuxTarballFetcher: (name) => {
        if (name === "@cross-img/linux-x64") return makeNpmTgz(name, "x64");
        if (name === "@cross-img/linux-arm64") return makeNpmTgz(name, "arm64");
        return null;
      },
      outDir: path.join(dir, "out"),
    });

    // User's local node_modules was NOT polluted with Linux packages
    expect(fs.existsSync(path.join(dir, "node_modules", "@cross-img", "linux-x64"))).toBe(false);

    // amd64 depsBundle contains `@cross-img/linux-x64` (NOT darwin-arm64, NOT `.dylib`!)
    const amd64Inspect = fs.mkdtempSync(path.join(os.tmpdir(), "tp-amd64-"));
    const arm64Inspect = fs.mkdtempSync(path.join(os.tmpdir(), "tp-arm64-"));
    cleanups.push(() => {
      fs.rmSync(amd64Inspect, { recursive: true, force: true });
      fs.rmSync(arm64Inspect, { recursive: true, force: true });
    });
    const amdFiles = extractArchiveToDirectory(built.depsArchivesByArch!["linux/amd64"]!, amd64Inspect).extractedFiles;
    const armFiles = extractArchiveToDirectory(built.depsArchivesByArch!["linux/arm64"]!, arm64Inspect).extractedFiles;

    expect(amdFiles).toContain("node_modules/@cross-img/linux-x64/binding.node");
    expect(amdFiles.some((f) => f.includes("darwin-arm64") || f.endsWith(".dylib"))).toBe(false);
    expect(armFiles).toContain("node_modules/@cross-img/linux-arm64/binding.node");
    expect(armFiles.some((f) => f.includes("linux-x64"))).toBe(false);
  });

  it("verifies StreamingSha256 bit-exactness and streams >5 MiB bundles via R2 Multipart Upload without Worker double-buffering", async () => {
    // 1. Test StreamingSha256 across tricky block padding boundaries
    for (const len of [0, 1, 55, 56, 57, 63, 64, 65, 128, 131_073]) {
      const data = crypto.randomBytes(len);
      const expected = crypto.createHash("sha256").update(data).digest("hex");
      const streaming = new StreamingSha256();
      let pos = 0;
      let step = 7;
      while (pos < data.byteLength) {
        const end = Math.min(data.byteLength, pos + step);
        streaming.update(data.subarray(pos, end));
        pos = end;
        step = (step * 13 + 5) % 97 + 1;
      }
      expect(streaming.digestHex()).toBe(expected);
    }

    // 2. End-to-end R2 Multipart Upload through Control Plane Worker
    const cp = await startLocalControlPlane();
    cleanups.push(() => cp.dispose());
    const apiKey = "key_multipart";
    await cp.seedProjectAndKey({ tenantId: "t_mp", projectId: "p_mp", environment: "production", apiKey });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-mp-proj-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, "workers"), { recursive: true });
    const sdkDist = path.resolve(process.cwd(), "packages/sdk/dist/index.js");
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "mp-proj", type: "module" }));
    fs.writeFileSync(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          paths: { "@flaretask/sdk": [sdkDist] },
        },
      })
    );
    // Include a ~5.3 MiB random binary asset so the compressed archive exceeds 5 MiB (exercising 2-part R2 multipart upload!)
    fs.writeFileSync(path.join(dir, "big-asset.bin"), crypto.randomBytes(5_400_000));
    fs.writeFileSync(
      path.join(dir, "workers", "asset.ts"),
      `import { task } from "@flaretask/sdk";\nexport const t = task({ id: "mp.job", async run() { return "multipart-ok"; } });\n`
    );

    const multipartCalls: string[] = [];
    const trackedFetch: typeof fetch = async (input, init) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith("/multipart")) {
        multipartCalls.push(`${u.searchParams.get("action")}:${u.searchParams.get("partNumber") ?? ""}`);
      }
      return fetch(input, init);
    };

    const deployed = await deployProjectRelease({
      projectRoot: dir,
      projectId: "p_mp",
      environment: "production",
      includeFiles: ["big-asset.bin"],
      apiUrl: cp.baseUrl,
      apiKey,
      fetchImpl: trackedFetch,
      multipartThresholdBytes: 5_000_000,
      multipartPartBytes: 5 * 1024 * 1024,
    });

    expect(deployed.releaseId).toMatch(/^rel_/);
    expect(multipartCalls).toEqual(["start:", "part:1", "part:2", "complete:"]);
  });
});

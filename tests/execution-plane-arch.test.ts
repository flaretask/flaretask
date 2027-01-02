import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAttemptId, createLeaseId, createRunId } from "@flaretask/protocol";
import { packDirectoryToArchive } from "@flaretask/protocol/archive";
import { createTasksClient } from "@flaretask/sdk";
import { deployProjectRelease } from "../packages/cli/src/deployer.js";
import {
  createSupervisorServer,
  ensureBundleExtracted,
  pruneBundleCache,
  spawnIsolatedAttempt,
} from "../apps/runtime-supervisor/src/index.js";
import { SelfHostedAgent } from "../apps/self-hosted-agent/src/index.js";
import { sha256Hex } from "../apps/control-plane/src/lib/auth.js";
import { startLocalControlPlane } from "./helpers/local-miniflare.js";
import type { AddressInfo } from "node:net";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("Execution plane architecture: dual-track I/O multiplexing, event wakeup, process-tree kill, LRU & Docker sandbox", () => {
  it("multiplexes concurrent lightweight I/O tasks (machine: 'io' / pool: 'worker') onto a single MicroVM (cap=1) and wakes heavy basic waiters immediately via ManagedCapacityDO", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-dual-track-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 4 }));

    const sup = createSupervisorServer({ cacheDir: path.join(tmpDir, "sup-cache") });
    await new Promise<void>((r) => sup.listen(0, "127.0.0.1", r));
    cleanups.push(() => {
      sup.closeAllConnections();
      sup.close();
    });
    const supUrl = `http://127.0.0.1:${(sup.address() as AddressInfo).port}`;

    // Strict cap = 1 physical MicroVM!
    const cp = await startLocalControlPlane({
      MANAGED_CONTAINER_ROUTE: "durable_object",
      MANAGED_MAX_INSTANCES: "1",
      LOCAL_SUPERVISOR_URL: supUrl,
    });
    cleanups.push(() => cp.dispose());

    const apiKey = "key_dual_track";
    await cp.seedProjectAndKey({
      tenantId: "t_dt",
      projectId: "p_dt",
      environment: "production",
      apiKey,
    });

    const projDir = path.join(tmpDir, "proj");
    const markerDir = path.join(tmpDir, "markers");
    fs.mkdirSync(path.join(projDir, "workers"), { recursive: true });
    fs.mkdirSync(markerDir, { recursive: true });

    const sdkDist = path.resolve(process.cwd(), "packages/sdk/dist/index.js");
    fs.writeFileSync(path.join(projDir, "package.json"), JSON.stringify({ name: "dt-proj", type: "module" }));
    fs.writeFileSync(
      path.join(projDir, "tsconfig.json"),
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
      path.join(projDir, "workers", "jobs.ts"),
      `import fs from "node:fs";
import path from "node:path";
import { task } from "@flaretask/sdk";

export const fastIo = task({
  id: "llm.call",
  pool: "worker",
  async run(input: { idx: number; dir: string }) {
    const f = path.join(input.dir, "active-" + input.idx);
    fs.writeFileSync(f, "1");
    await new Promise((r) => setTimeout(r, 350));
    const concurrentNow = fs.readdirSync(input.dir).filter((n) => n.startsWith("active-")).length;
    try { fs.unlinkSync(f); } catch {}
    return { idx: input.idx, concurrentNow };
  },
});

export const heavyBasic = task({
  id: "video.encode",
  machine: "basic",
  async run(input: { ms: number }) {
    await new Promise((r) => setTimeout(r, input.ms));
    return { finishedAt: Date.now() };
  },
});`
    );

    await deployProjectRelease({
      projectRoot: projDir,
      projectId: "p_dt",
      environment: "production",
      apiUrl: cp.baseUrl,
      apiKey,
      targetPlatform: "host",
      setAsDefault: true,
    });

    const client = createTasksClient({ apiUrl: cp.baseUrl, apiKey });

    // Part A: Fire 6 concurrent `pool: "worker"` (`machine: "io"`) tasks under `MANAGED_MAX_INSTANCES=1`!
    // Without 16-lane I/O multiplexing, 6 tasks x 350ms on cap=1 would run 1-by-1 with 2s polls (>10s).
    // With I/O fast-lane multiplexing, all 6 run concurrently on 1 VM slot!
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, idx) =>
        client.triggerAndWait<{ idx: number; concurrentNow: number }>(
          "llm.call",
          { idx, dir: markerDir },
          { maxWaitMs: 15_000 }
        )
      )
    );
    expect(results.every((r) => r.ok)).toBe(true);
    const maxObservedConcurrency = Math.max(
      ...results.map((r) => (r.ok ? r.output.concurrentNow : 0))
    );
    expect(maxObservedConcurrency).toBeGreaterThanOrEqual(3);

    // Part B: Heavy `machine: "basic"` saturation on cap=1 -> Task 2 wakes via event-driven `/notify-idle`
    // immediately when Task 1 finishes (well below the 10,000ms fallback alarm!)
    const h1 = await client.trigger("video.encode", { ms: 300 });
    const h2 = await client.trigger("video.encode", { ms: 50 });
    const [r1, r2] = await Promise.all([
      client.waitForRun<{ finishedAt: number }>(h1.runId, { maxWaitMs: 8_000 }),
      client.waitForRun<{ finishedAt: number }>(h2.runId, { maxWaitMs: 8_000 }),
    ]);
    expect(r1.ok && r2.ok).toBe(true);
    if (r1.ok && r2.ok) {
      // Handoff from h1 completion to h2 completion happened via instant push wakeup (< 2.5s, never waiting 10s!)
      expect(r2.output.finishedAt - r1.output.finishedAt).toBeLessThan(2_500);
    }
  });

  it("terminates stubborn grandchild processes holding inherited stdout/stderr pipes without hanging slot cancellation", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-tree-kill-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pidFile = path.join(dir, "grandchild.pid");
    const entryFile = path.join(dir, "spawn-grandchild.mjs");

    // Task spawns a grandchild Node process with inherited stdio (`stdio: "inherit"`) that ignores SIGTERM and sleeps 60s!
    fs.writeFileSync(
      entryFile,
      `import { spawn } from "node:child_process";
import fs from "node:fs";

export default async function(input) {
  const grand = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
    { stdio: "inherit", windowsHide: true }
  );
  fs.writeFileSync(input.pidFile, String(grand.pid));
  await new Promise((r) => setTimeout(r, 60_000));
}`
    );

    const handle = spawnIsolatedAttempt({
      payload: {
        runId: createRunId(0),
        projectId: "p_kill",
        environment: "dev",
        taskId: "grand.hang",
        releaseId: "rel_1",
        attemptId: createAttemptId(),
        attemptNumber: 1,
        leaseId: createLeaseId(),
        leaseDurationSec: 60,
        timeoutSec: 60,
        slotId: "s0",
        idempotencyKey: "idem-kill",
        runtimeProfile: "node22-slim",
        attemptToken: "tok",
        input: { kind: "inline", json: { pidFile }, sizeBytes: 32 },
        completedSteps: {},
      },
      entryModulePath: entryFile,
      cwd: dir,
      cancelGraceMs: 250,
    });

    // Wait until grandchild PID file is written
    const waitDeadline = Date.now() + 5_000;
    while (!fs.existsSync(pidFile) && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(fs.existsSync(pidFile)).toBe(true);
    const grandPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(grandPid).toBeGreaterThan(0);

    const cancelStart = Date.now();
    await handle.cancel("test_cancel");
    const elapsedMs = Date.now() - cancelStart;

    // Must complete promptly (< 3,500ms), NEVER hanging for 60s waiting on grandchild inherited pipes!
    expect(elapsedMs).toBeLessThan(3_500);
    const res = await handle.promise;
    expect(res.ok).toBe(false);
    expect(res.killedByCancel).toBe(true);

    // Give OS process table up to 500ms to reap killed process tree, then verify grandchild is dead!
    await new Promise((r) => setTimeout(r, 350));
    let stillAlive = false;
    try {
      process.kill(grandPid, 0);
      stillAlive = true;
      try { process.kill(grandPid, "SIGKILL"); } catch {}
    } catch {
      stillAlive = false;
    }
    expect(stillAlive).toBe(false);
  });

  it("evicts least-recently-used bundle directories while protecting active in-flight attempt bundles", async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-lru-"));
    cleanups.push(() => fs.rmSync(cacheDir, { recursive: true, force: true }));

    const bundles: Array<{ sha: string; dir: string }> = [];
    for (let i = 0; i < 4; i++) {
      const src = fs.mkdtempSync(path.join(os.tmpdir(), `tp-lru-b${i}-`));
      cleanups.push(() => fs.rmSync(src, { recursive: true, force: true }));
      fs.writeFileSync(path.join(src, "entry.mjs"), `export default ${i}; // ${"A".repeat(2048)}\n`);
      const packed = packDirectoryToArchive(src);
      const extractedDir = await ensureBundleExtracted({
        cacheDir,
        subdir: "code",
        url: "http://bundle.local/" + i,
        expectedSha256: packed.sha256,
        fetchImpl: async () => new Response(new Uint8Array(packed.buffer)),
      });
      bundles.push({ sha: packed.sha256, dir: extractedDir });
      await new Promise((r) => setTimeout(r, 25));
    }

    // Lock oldest bundle[0] as actively used by a running attempt, set maxEntries = 2
    // -> bundle[0] (locked) and bundle[3] (newest) MUST survive; bundle[1] and bundle[2] MUST be evicted!
    const pruned = pruneBundleCache(cacheDir, new Set([bundles[0]!.dir]), { maxEntries: 2 });
    expect(pruned.evictedDirs).toHaveLength(2);
    expect(fs.existsSync(bundles[0]!.dir)).toBe(true);
    expect(fs.existsSync(bundles[1]!.dir)).toBe(false);
    expect(fs.existsSync(bundles[2]!.dir)).toBe(false);
    expect(fs.existsSync(bundles[3]!.dir)).toBe(true);
  });

  it("authenticates SelfHostedAgent via RFC 6455 Sec-WebSocket-Protocol (zero token in URL) and executes attempts in hardened Docker mode", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tp-docker-agent-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 4 }));

    // Create a portable Node-backed `docker` CLI shim to verify exact hardened flags & execute container bootstrap
    const shimJs = path.join(tmp, "docker-shim.mjs");
    fs.writeFileSync(
      shimJs,
      `import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
if (args[0] === "ps") {
  process.exit(0);
}
if (args[0] === "kill") {
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(path.join(tmp, "docker-args.json"))}, JSON.stringify(args));
const volIdx = args.indexOf("-v");
const mountSpec = args[volIdx + 1];
const hostCache = mountSpec.slice(0, mountSpec.lastIndexOf(":/cache:ro"));
const workdir = args[args.indexOf("-w") + 1].replace(/^\\/cache\\//, "");
const nodeIdx = args.indexOf("node");
const containerBootstrap = args[nodeIdx + 1];
const hostBootstrap = path.join(hostCache, containerBootstrap.replace(/^\\/cache\\//, ""));
const extraNodeArgs = args.slice(nodeIdx + 2);

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const boot = JSON.parse(Buffer.concat(chunks).toString("utf8"));
boot.entryModulePath = path.join(hostCache, boot.entryModulePath.replace(/^\\/cache\\//, ""));
if (boot.extraNodePath) boot.extraNodePath = path.join(hostCache, boot.extraNodePath.replace(/^\\/cache\\//, ""));

const child = spawn(process.execPath, [hostBootstrap, ...extraNodeArgs], {
  cwd: path.join(hostCache, workdir),
  stdio: ["pipe", "inherit", "inherit"],
});
child.stdin.end(JSON.stringify(boot));
child.on("close", (code) => process.exit(code ?? 0));
`
    );

    const cp = await startLocalControlPlane({
      LOCAL_RUNNER_AUTH_BYPASS: "0",
      JWT_SIGNING_SECRET: "docker-agent-test-secret",
    });
    cleanups.push(() => cp.dispose());

    const poolId = "self-hosted:docker-pool";
    const apiKey = "key_docker_pool";
    const runnerToken = "super-secret-runner-token";
    await cp.seedProjectAndKey({ tenantId: "t_dk", projectId: "p_dk", environment: "staging", apiKey });
    await cp.seedPoolAndRunner({
      poolId,
      tenantId: "t_dk",
      kind: "self-hosted",
      allowedProjects: ["p_dk"],
      runnerId: "docker-node-1",
    });
    const db = await cp.mf.getD1Database("CATALOG_DB");
    await db
      .prepare("UPDATE runners SET token_hash = ? WHERE runner_id = 'docker-node-1'")
      .bind(await sha256Hex(runnerToken))
      .run();

    const projDir = path.join(tmp, "proj");
    fs.mkdirSync(path.join(projDir, "workers"), { recursive: true });
    const sdkDist = path.resolve(process.cwd(), "packages/sdk/dist/index.js");
    fs.writeFileSync(path.join(projDir, "package.json"), JSON.stringify({ name: "dk-proj", type: "module" }));
    fs.writeFileSync(
      path.join(projDir, "tsconfig.json"),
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
      path.join(projDir, "workers", "sandboxed.ts"),
      `import { task } from "@flaretask/sdk";
export const sandboxJob = task({
  id: "docker.echo",
  pool: "${poolId}",
  async run(input: { msg: string }) {
    return { sandboxed: true, upper: input.msg.toUpperCase() };
  },
});`
    );

    await deployProjectRelease({
      projectRoot: projDir,
      projectId: "p_dk",
      environment: "staging",
      apiUrl: cp.baseUrl,
      apiKey,
      targetPlatform: "host",
      setAsDefault: true,
    });

    const pinnedImage = `ghcr.io/flaretask/node24-slim@sha256:${"d".repeat(64)}`;
    const agent = new SelfHostedAgent({
      poolWsUrl: `${cp.wsBaseUrl}/v1/pools/${encodeURIComponent(poolId)}/connect`,
      controlPlaneHttpUrl: cp.baseUrl,
      runnerId: "docker-node-1",
      runnerToken,
      totalSlots: 2,
      capabilities: [],
      cacheDir: path.join(tmp, "agent-cache"),
      executionMode: "docker",
      dockerImageRef: pinnedImage,
      dockerCommand: shimJs,
    });
    await agent.start();
    cleanups.push(() => agent.stop());

    const client = createTasksClient({ apiUrl: cp.baseUrl, apiKey });
    const runRes = await client.triggerAndWait<{ sandboxed: boolean; upper: string }>(
      "docker.echo",
      { msg: "hello docker" },
      { maxWaitMs: 15_000 }
    );
    expect(runRes).toMatchObject({
      ok: true,
      output: { sandboxed: true, upper: "HELLO DOCKER" },
    });

    const recordedArgs = JSON.parse(fs.readFileSync(path.join(tmp, "docker-args.json"), "utf8")) as string[];
    expect(recordedArgs).toContain("--read-only");
    expect(recordedArgs).toContain("--cap-drop=ALL");
    expect(recordedArgs).toContain("--security-opt=no-new-privileges:true");
    expect(recordedArgs).toContain(pinnedImage);
    expect(recordedArgs.join(" ")).not.toContain("docker.sock");
    expect(recordedArgs.join(" ")).not.toContain(runnerToken);
  });
});

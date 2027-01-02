import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAttemptId, createLeaseId, createRunId, type ExecutePayload } from "@flaretask/protocol";
import {
  ATTEMPT_BOOTSTRAP_CLI_FLAG,
  executeAttemptBootstrap,
  spawnIsolatedAttempt,
  type AttemptBootstrapEnvelope,
  type AttemptBootstrapOutcome,
} from "../apps/runtime-supervisor/src/index.js";
import { spawnDockerIsolatedAttempt } from "../apps/self-hosted-agent/src/docker-runner.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makePayload(overrides: Partial<ExecutePayload> = {}): ExecutePayload {
  return {
    runId: createRunId(0),
    projectId: "p_boot",
    environment: "staging",
    taskId: "boot.lifecycle",
    releaseId: "rel_boot",
    attemptId: createAttemptId(),
    attemptNumber: 1,
    maxAttempts: 2,
    leaseId: createLeaseId(),
    leaseDurationSec: 60,
    timeoutSec: 15,
    slotId: "s0",
    idempotencyKey: "idem_boot",
    runtimeProfile: "node22-slim",
    attemptToken: "tok_boot",
    input: { kind: "inline", json: { mode: "ok", value: 7 }, sizeBytes: 24 },
    completedSteps: {},
    ...overrides,
  };
}

describe("Unified TypeScript attempt-bootstrap executor across Supervisor, single-file bundle, DevPullRunner & Docker", () => {
  it("eliminates inline `-e` string templates across child-executor, dev-runner, and docker-runner", () => {
    for (const rel of [
      "apps/runtime-supervisor/src/child-executor.ts",
      "packages/cli/src/dev-runner.ts",
      "apps/self-hosted-agent/src/docker-runner.ts",
    ]) {
      const src = fs.readFileSync(path.resolve(process.cwd(), rel), "utf8");
      expect(src, rel).not.toContain('"--input-type=module", "-e"');
      expect(src, rel).not.toMatch(/,\s*"-e"\s*,/);
    }
  });

  it("executes identical lifecycle hooks, Zod schema checks, and AbortTaskRunError codes across Supervisor, bundled single-file supervisor.mjs, scanDirs, and Docker transport", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-unified-boot-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));

    const workersDir = path.join(dir, "workers");
    fs.mkdirSync(workersDir, { recursive: true });
    const taskModulePath = path.join(workersDir, "lifecycle-task.mjs");

    fs.writeFileSync(
      taskModulePath,
      `const events = [];
export const lifecycleTask = {
  __kind: "task_platform_task",
  id: "boot.lifecycle",
  schema: {
    safeParse(raw) {
      if (!raw || typeof raw !== "object" || typeof raw.value !== "number") {
        return { success: false, error: { message: "value must be a number" } };
      }
      return { success: true, data: raw };
    },
  },
  async onStartAttempt({ payload }) {
    events.push("start:" + payload.mode);
  },
  async onSuccess({ output }) {
    output.hooks = [...events, "success"];
  },
  async catchError({ payload }) {
    events.push("catch:" + payload.mode);
    if (payload.mode === "custom-retry") {
      return { retryAt: new Date(1_800_000_000_000) };
    }
  },
  async onFailure({ payload }) {
    events.push("failure:" + payload.mode);
  },
  async run(input) {
    if (input.mode === "abort") {
      const err = new Error("unrecoverable card decline");
      err.name = "AbortTaskRunError";
      err.code = "CARD_DECLINED";
      throw err;
    }
    if (input.mode === "custom-retry") {
      throw new Error("upstream_429");
    }
    return { doubled: input.value * 2, secretSeen: process.env.BOOT_TEST_SECRET ?? null, hooks: [] };
  },
};`
    );

    // 1. Supervisor `spawnIsolatedAttempt`
    const okRes = await spawnIsolatedAttempt({
      payload: makePayload(),
      entryModulePath: taskModulePath,
      cwd: dir,
      secrets: { BOOT_TEST_SECRET: "vault_123" },
    }).promise;
    expect(okRes).toMatchObject({
      ok: true,
      output: {
        doubled: 14,
        secretSeen: "vault_123",
        hooks: ["start:ok", "success"],
      },
    });

    // 2. Schema validation failure -> SCHEMA_VALIDATION_ERROR, retryable: false
    const badSchemaRes = await spawnIsolatedAttempt({
      payload: makePayload({
        input: { kind: "inline", json: { mode: "bad", value: "not-a-number" }, sizeBytes: 30 },
      }),
      entryModulePath: taskModulePath,
      cwd: dir,
    }).promise;
    expect(badSchemaRes).toMatchObject({
      ok: false,
      error: {
        code: "SCHEMA_VALIDATION_ERROR",
        retryable: false,
      },
    });

    // 3. AbortTaskRunError -> custom code CARD_DECLINED, retryable: false
    const abortRes = await spawnIsolatedAttempt({
      payload: makePayload({
        input: { kind: "inline", json: { mode: "abort", value: 1 }, sizeBytes: 24 },
      }),
      entryModulePath: taskModulePath,
      cwd: dir,
    }).promise;
    expect(abortRes).toMatchObject({
      ok: false,
      error: {
        code: "CARD_DECLINED",
        retryable: false,
      },
    });

    // 4. DevPullRunner `scanDirs` mode + `catchError({ retryAt })` via `executeAttemptBootstrap`
    const devOutcome = await executeAttemptBootstrap({
      payload: makePayload({
        input: { kind: "inline", json: { mode: "custom-retry", value: 5 }, sizeBytes: 32 },
      }),
      scanDirs: [workersDir],
      logFormat: "dev-pretty",
    });
    expect(devOutcome).toMatchObject({
      ok: false,
      error: {
        code: "TASK_EXECUTION_ERROR",
        retryable: true,
        retryAtMs: 1_800_000_000_000,
      },
    });

    // 5. Single-file bundled `packages/local/dist/supervisor.mjs --flaretask-attempt-bootstrap`
    // (proves single-file Cloudflare Container `/tmp/runtime-supervisor.mjs` works without sibling files!)
    const bundledSup = path.resolve(process.cwd(), "packages/local/dist/supervisor.mjs");
    const singleFileOutcome = await new Promise<AttemptBootstrapOutcome>((resolve, reject) => {
      const child = spawn(process.execPath, [bundledSup, ATTEMPT_BOOTSTRAP_CLI_FLAG], {
        cwd: dir,
        stdio: ["pipe", "pipe", "pipe", "ipc"],
      });
      child.on("error", reject);
      child.on("message", (msg: { type?: string; result?: AttemptBootstrapOutcome }) => {
        if (msg?.type === "attempt-result" && msg.result) resolve(msg.result);
      });
      const env: AttemptBootstrapEnvelope = {
        payload: makePayload({
          input: { kind: "inline", json: { mode: "ok", value: 21 }, sizeBytes: 24 },
        }),
        entryModulePath: taskModulePath,
        secrets: { BOOT_TEST_SECRET: "from_single_file_bundle" },
        resultTransport: "ipc",
      };
      child.stdin?.end(JSON.stringify(env));
    });
    expect(singleFileOutcome).toMatchObject({
      ok: true,
      output: {
        doubled: 42,
        secretSeen: "from_single_file_bundle",
        hooks: ["start:ok", "success"],
      },
    });

    // 6. Docker container `stdout` transport mode via `spawnDockerIsolatedAttempt`
    const dockerShim = path.join(dir, "docker-shim.mjs");
    fs.writeFileSync(
      dockerShim,
      `import { spawn } from "node:child_process";
import path from "node:path";
const args = process.argv.slice(2);
const mountSpec = args[args.indexOf("-v") + 1];
const hostCache = mountSpec.slice(0, mountSpec.lastIndexOf(":/cache:ro"));
const workdir = args[args.indexOf("-w") + 1].replace(/^\\/cache\\//, "");
const nodeIdx = args.indexOf("node");
const hostBoot = path.join(hostCache, args[nodeIdx + 1].replace(/^\\/cache\\//, ""));
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const boot = JSON.parse(Buffer.concat(chunks).toString("utf8"));
boot.entryModulePath = path.join(hostCache, boot.entryModulePath.replace(/^\\/cache\\//, ""));
const child = spawn(process.execPath, [hostBoot, ...args.slice(nodeIdx + 2)], {
  cwd: path.join(hostCache, workdir),
  stdio: ["pipe", "inherit", "inherit"],
});
child.stdin.end(JSON.stringify(boot));
child.on("close", (code) => process.exit(code ?? 0));
`
    );
    const dockerRes = await spawnDockerIsolatedAttempt({
      runtimeImageRef: `ghcr.io/flaretask/node24-slim@sha256:${"e".repeat(64)}`,
      bundleCacheHostDir: dir,
      hostCwd: workersDir,
      hostEntryModulePath: taskModulePath,
      payload: makePayload({
        input: { kind: "inline", json: { mode: "abort", value: 9 }, sizeBytes: 24 },
      }),
      dockerCommand: dockerShim,
    }).promise;
    expect(dockerRes).toMatchObject({
      ok: false,
      error: {
        code: "CARD_DECLINED",
        retryable: false,
      },
    });
  });
});

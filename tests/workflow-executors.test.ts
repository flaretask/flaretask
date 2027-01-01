import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAttemptId, createLeaseId, createRunId,
  RunnerToPoolMessageSchema, TaskManifestEntrySchema,
  type ExecutePayload, type RunnerToPoolMessage,
} from "@flaretask/protocol";
import { packDirectoryToArchive } from "@flaretask/protocol/archive";
import { createSupervisorServer, spawnIsolatedAttempt } from "../apps/runtime-supervisor/src/index.js";
import { SelfHostedAgent } from "../apps/self-hosted-agent/src/index.js";
import { buildProjectRelease } from "../packages/cli/src/builder.js";
import { DevPullRunner } from "../packages/cli/src/dev-runner.js";
import { scanProjectTasks } from "../packages/cli/src/scanner.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  vi.unstubAllGlobals();
});

const wait = { kind: "event", key: "gate", name: "approval" } as const;
// Test the runner contract independently of how the SDK chooses its wait keys.
const workflowModule = `
export const job = {
  __kind: "task_platform_task", workflow: true, id: "order.ship",
  async run(input, ctx) {
    const state = globalThis[Symbol.for("@task-platform/sdk/runtime-store")].getStore();
    const resume = state.workflowResumes?.gate;
    if (input.checkpoint) return ctx.step.run("charge", async () => "executed");
    if (resume) return { length: resume.data.length, suspend: "ordinary field" };
    return { [Symbol.for("@flaretask/workflow/suspend")]: input.invalid ? {} : ${JSON.stringify(wait)} };
  },
  onSuccess({output}) {
    if (!output.length) throw Error("Did not expect success on suspension");
  },
  onFailure({payload}) { if (!payload.checkpoint) console.error("unexpected failure hook"); }
};
`;

function fixture() {
  // Resolve the workspace's tsx and SDK from this disposable project.
  const root = fs.mkdtempSync(path.resolve("tests", ".workflow-runner-"));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "workers");
  fs.mkdirSync(dir);
  const entryModulePath = path.join(dir, "entry.mjs");
  fs.writeFileSync(entryModulePath, workflowModule);
  const payload: ExecutePayload = {
    runId: createRunId(0), projectId: "test", environment: "dev", taskId: "order.ship",
    releaseId: "rel_test", attemptId: createAttemptId(), attemptNumber: 1, maxAttempts: 1,
    leaseId: createLeaseId(), leaseDurationSec: 60, timeoutSec: 15, slotId: "slot",
    idempotencyKey: "test", runtimeProfile: "node22-slim", attemptToken: "local-attempt",
    input: { kind: "inline", json: {}, sizeBytes: 2 }, completedSteps: {}, workflowResumes: {},
  };
  return { root, dir, entryModulePath, payload };
}

async function listen(server: http.Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

class LocalSocket extends EventTarget {
  static OPEN = 1;
  static current: LocalSocket;
  readyState = 1;
  sent: RunnerToPoolMessage[] = [];
  constructor() {
    super();
    LocalSocket.current = this;
    queueMicrotask(() => this.dispatchEvent(new Event("open")));
  }
  send(data: string) { this.sent.push(RunnerToPoolMessageSchema.parse(JSON.parse(data))); }
  close() { this.readyState = 3; this.dispatchEvent(new Event("close")); }
  async execute(payload: ExecutePayload) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "execute", payload }) }));
    const completed = await vi.waitFor(() => {
      const result = this.sent.find(m => m.type === "complete" && m.attemptId === payload.attemptId);
      if (!result || result.type !== "complete") throw new Error("Awaiting completion");
      return result;
    }, { timeout: 10_000 });
    expect(this.sent.at(-1)).toMatchObject({ type: "reportCapacity", freeSlots: 1, activeAttempts: [] });
    return completed;
  }
}

async function devRunner(root: string, base: string) {
  vi.stubGlobal("WebSocket", LocalSocket);
  const runner = new DevPullRunner({
    projectRoot: root, projectId: "test", environment: "dev", slots: 1,
    controlPlaneWsUrl: base.replace("http", "ws") + "/pool", devToken: "local",
  });
  await runner.start();
  cleanup.push(() => runner.stop());
  return LocalSocket.current;
}

describe("Workflow execution boundaries", () => {
  it("discovers workflow-only files beside ordinary tasks and preserves their manifest flag", async () => {
    const { root, dir, entryModulePath, payload } = fixture();
    fs.writeFileSync(entryModulePath, `
      import { workflow } from "@flaretask/sdk";
      export const ship = workflow({ id: "order.ship", async run(input, ctx) {
        return ctx.waitForEvent("approval");
      } });
    `);
    fs.writeFileSync(path.join(dir, "task.mjs"), `
      import { task } from "@flaretask/sdk";
      export const other = task({ id: "regular", async run(){ return 42 } });
    `);
    expect(scanProjectTasks({ projectRoot: root }).allTaskIds).toEqual(["order.ship", "regular"]);
    const built = await buildProjectRelease({
      projectRoot: root, projectId: "test", environment: "dev", outDir: path.join(root, "build"),
    });
    const entries = built.manifest.tasks.map(t => TaskManifestEntrySchema.parse(t));
    expect(entries.find(t => t.id === "order.ship")).toMatchObject({ workflow: true, exportName: "ship" });
    expect(entries.find(t => t.id === "regular")).not.toHaveProperty("workflow");
    const run = () => spawnIsolatedAttempt({
      payload, entryModulePath: built.entryBundlePath, cwd: root, callbackBaseUrl: "http://127.0.0.1",
    }).promise;
    const result = await run();
    expect(result.suspend).toMatchObject({ kind: "event", name: "approval" });
    const pending = result.suspend!;
    payload.workflowResumes = { [pending.key]: { wait: pending, outcome: "ready", data: "yes" } };
    payload.attemptId = createAttemptId();
    payload.leaseId = createLeaseId();
    expect(await run()).toMatchObject({ ok: true, output: "yes" });
    delete payload.workflowResumes;
    expect(await run()).toMatchObject({
      ok: false, error: { code: "WORKFLOW_UNSUPPORTED", retryable: false },
    });
  });

  it("forwards a managed suspension without output or hooks and retries the same callback", async () => {
    const { root, entryModulePath, payload } = fixture();
    const callbacks: unknown[] = [];
    let logs = 0;
    const server = createSupervisorServer({
      cacheDir: path.join(root, "cache"),
      fetchImpl: async (url, init) => {
        if (String(url).endsWith("/ingest")) logs++;
        if (String(url).endsWith("/complete")) {
          callbacks.push(JSON.parse(String(init?.body)));
          if (callbacks.length === 1) throw new Error("Lost response");
        }
        return Response.json({ accepted: true });
      },
    });
    const base = await listen(server);
    const res = await fetch(base + "/execute", {
      method: "POST", body: JSON.stringify({ executePayload: payload, entryModulePath, cwd: root, callbackBaseUrl: base }),
    });
    expect(res.status).toBe(202);
    await vi.waitFor(() => expect(callbacks).toHaveLength(2), { timeout: 5000 });
    expect(callbacks).toEqual([{ ok: true, suspend: wait }, { ok: true, suspend: wait }]);
    expect(logs).toBe(0);
  });

  it("rejects malformed or out-of-context waits instead of reporting task success", async () => {
    const { root, entryModulePath, payload } = fixture();
    const run = () => spawnIsolatedAttempt({ payload, entryModulePath, cwd: root }).promise;
    payload.input = { kind: "inline", json: { invalid: true }, sizeBytes: 16 };
    expect(await run()).toMatchObject({ ok: false, error: { code: "INVALID_WORKFLOW_WAIT", retryable: false } });
    delete payload.workflowResumes;
    expect(await run()).toMatchObject({ ok: false, error: { message: "Only workflow runs may suspend" } });
  });

  it("hydrates signed checkpoints without repeating a committed side effect on corrupt data", async () => {
    const { root, entryModulePath, payload } = fixture();
    const bytes = Buffer.from(JSON.stringify("previous"));
    const signedUrl = await listen(http.createServer((_req, res) => res.end(bytes)));
    payload.input = { kind: "inline", json: { checkpoint: true }, sizeBytes: 19 };
    const ref = {
      kind: "r2" as const, r2Key: "step.json", presignedGetUrl: signedUrl, sizeBytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    payload.completedSteps = { charge: ref };
    const run = () => spawnIsolatedAttempt({ payload, entryModulePath, cwd: root }).promise;
    expect(await run()).toMatchObject({ ok: true, output: "previous" });
    ref.sha256 = "0".repeat(64);
    expect(await run()).toMatchObject({ ok: false, error: { message: expect.stringContaining("SHA-256 mismatch") } });
  });

  it.each(["self-hosted", "dev"])("frees a %s slot while waiting and resumes with a large event", async (kind) => {
    const { root, dir, payload } = fixture();
    let socket: LocalSocket;
    if (kind === "dev") {
      socket = await devRunner(root, "http://127.0.0.1");
    } else {
      vi.stubGlobal("WebSocket", LocalSocket);
      const archive = packDirectoryToArchive(dir);
      payload.bundles = { codeUrl: "http://127.0.0.1/code", codeSha256: archive.sha256 };
      vi.stubGlobal("fetch", async () => new Response(new Uint8Array(archive.buffer)));
      const agent = new SelfHostedAgent({
        runnerId: "runner", runnerToken: "local", totalSlots: 1, capabilities: [],
        cacheDir: path.join(root, "cache"), poolWsUrl: "ws://127.0.0.1/pool",
      });
      await agent.start();
      cleanup.push(() => agent.stop());
      socket = LocalSocket.current;
    }
    const paused = await socket.execute(payload);
    expect(paused).toMatchObject({ ok: true, suspend: wait });
    expect(paused).not.toHaveProperty("output");
    payload.attemptId = createAttemptId();
    payload.leaseId = createLeaseId();
    payload.workflowResumes = { gate: { outcome: "ready", wait, data: "x".repeat(75000) } };
    const done = await socket.execute(payload);
    expect(done).toMatchObject({ ok: true, output: { json: { length: 75000, suspend: "ordinary field" } } });
    expect(done).not.toHaveProperty("suspend");
  });

  it.each([200, 409])("fails a dev run when the checkpoint is refused with HTTP %i", async status => {
    const { root, payload } = fixture();
    const base = await listen(http.createServer((_req, res) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ accepted: false }));
    }));
    payload.input = { kind: "inline", json: { checkpoint: true }, sizeBytes: 19 };
    const socket = await devRunner(root, base);
    const result = await socket.execute(payload);
    expect(result).toMatchObject({ ok: false, error: { message: "Step commit rejected (" + status + ")" } });
  });
});

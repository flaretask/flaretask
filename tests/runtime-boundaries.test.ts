import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAttemptId, createLeaseId, createRunId,
  type ExecutePayload, type PoolToRunnerMessage, type RunnerToPoolMessage,
} from "@flaretask/protocol";
import { packDirectoryToArchive } from "@flaretask/protocol/archive";
import {
  createSupervisorServer, ensureBundleExtracted, spawnIsolatedAttempt,
} from "../apps/runtime-supervisor/src/index.js";
import { SelfHostedAgent } from "../apps/self-hosted-agent/src/index.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  vi.unstubAllGlobals();
});

function fixture(code = "return 42") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "flaretask-runtime-"));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const entryModulePath = path.join(root, "entry.mjs");
  fs.writeFileSync(entryModulePath, "export default async function task(input, ctx) {" + code + "}");
  const archive = packDirectoryToArchive(root);
  const payload: ExecutePayload = {
    runId: createRunId(0), projectId: "test", environment: "dev", taskId: "test.task",
    releaseId: "rel_test", attemptId: createAttemptId(), attemptNumber: 1, maxAttempts: 3,
    leaseId: createLeaseId(), leaseDurationSec: 60, timeoutSec: 10, slotId: "slot",
    idempotencyKey: "test", runtimeProfile: "node22-slim", attemptToken: "local-attempt",
    input: { kind: "inline", json: {}, sizeBytes: 2 }, completedSteps: {},
    bundles: { codeUrl: "http://127.0.0.1/code", codeSha256: archive.sha256 },
  };
  return { root, entryModulePath, archive, payload };
}

async function listen(server: http.Server) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

const post = async (base: string, route: string, data: object) => {
  const res = await fetch(base + route, { method: "POST", body: JSON.stringify(data) });
  return { status: res.status, ...await res.json() };
};

describe("Isolated child boundaries", () => {
  it("flushes both streams and finishes even when a task leaves a referenced timer", async () => {
    const { entryModulePath, root, payload } = fixture(
      'setInterval(() => {}, 30000); console.log("out"); process.stderr.write("tail"); return 12'
    );
    const logs: string[] = [];
    const result = await spawnIsolatedAttempt({
      payload: { ...payload, timeoutSec: 3 }, entryModulePath, cwd: root,
      onLog: (stream, line) => logs.push(stream + ":" + line),
    }).promise;
    expect(result).toMatchObject({ ok: true, output: 12, exitCode: 0 });
    expect(logs.sort()).toEqual(["stderr:tail", "stdout:out"]);
  });

  it("waits for the child's exit on every concurrent cancel request", async () => {
    const { entryModulePath, root, payload } = fixture(
      'console.log("started"); await new Promise(resolve => setTimeout(resolve, 30000))'
    );
    const started = gate();
    const handle = spawnIsolatedAttempt({
      payload, entryModulePath, cwd: root, cancelGraceMs: 50,
      onLog: (_, line) => { if (line === "started") started.open(); },
    });
    let exited = false;
    const finished = handle.promise.then(result => { exited = true; return result; });
    await started.wait;
    await Promise.all([handle.cancel(), handle.cancel()].map(p => p.then(() => expect(exited).toBe(true))));
    expect(await finished).toMatchObject({ ok: false, killedByCancel: true });
  });

  it("keeps large UTF-8 results and marker-like text out of user logs", async () => {
    const { entryModulePath, root, payload } = fixture(
      'console.log("started"); return "中".repeat(100000) + "__PLATFORM_ATTEMPT_RESULT__:tail"'
    );
    const logs: string[] = [];
    const result = await spawnIsolatedAttempt({
      payload, entryModulePath, cwd: root, onLog: (_, line) => logs.push(line),
    }).promise;
    expect(logs.map(line => line.length)).toEqual([7]);
    expect(result.ok).toBe(true);
    expect(result.output === "中".repeat(100000) + "__PLATFORM_ATTEMPT_RESULT__:tail").toBe(true);
  });

  it("ignores stdout that resembles a successful result when the process crashed", async () => {
    const { entryModulePath, root, payload } = fixture(
      'console.log(`__PLATFORM_ATTEMPT_RESULT__:{"ok":true}`); process.exitCode = 7; process.exit(7)'
    );
    const result = await spawnIsolatedAttempt({ payload, entryModulePath, cwd: root }).promise;
    expect(result).toMatchObject({ ok: false, exitCode: 7, error: { code: "CHILD_PROCESS_CRASH" } });
  });

  it("returns a structured failure when the working directory disappeared", async () => {
    const { entryModulePath, root, payload } = fixture();
    const result = await spawnIsolatedAttempt({ payload, entryModulePath, cwd: path.join(root, "missing") }).promise;
    expect(result).toMatchObject({ ok: false, error: { code: "CHILD_PROCESS_CRASH", retryable: true } });
    expect(result.error?.message).toContain("ENOENT");
  });

  it("does not advance past a rejected durable checkpoint", async () => {
    const { entryModulePath, root, payload } = fixture('await ctx.step.run("one", async () => 1); return 2');
    const callbackBaseUrl = await listen(http.createServer((_, res) => {
      res.writeHead(409).end('{"accepted":false,"reason":"stale_lease"}');
    }));
    const result = await spawnIsolatedAttempt({ payload, entryModulePath, cwd: root, callbackBaseUrl }).promise;
    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain("409");
  });

  it("fails before calling task code when an R2 input lacks a download URL", async () => {
    const { entryModulePath, root, payload } = fixture();
    payload.input = { kind: "r2", r2Key: "fixture", sizeBytes: 10, sha256: "0".repeat(64) };
    const result = await spawnIsolatedAttempt({ payload, entryModulePath, cwd: root }).promise;
    expect(result).toMatchObject({ ok: false, error: { message: "Missing signed download URL for R2 input" } });
  });
});

describe("Managed attempt lifecycle", () => {
  it("stops lease renewal and ignores an in-flight heartbeat while completion awaits a response", async () => {
    const { root, archive, payload } = fixture();
    const downloading = gate();
    const heartbeat = gate();
    const completing = gate();
    const reply = gate();
    const observed = vi.fn();
    let renewals = 0;
    let attemptSignal: AbortSignal | null | undefined;
    let result: unknown;
    const base = await listen(createSupervisorServer({
      cacheDir: path.join(root, "cache"),
      heartbeatIntervalMs: 250,
      onHeartbeat: observed,
      fetchImpl: async (url, options) => {
        if (String(url).endsWith("/ack")) attemptSignal = options?.signal;
        if (String(url).endsWith("/code")) {
          downloading.open();
          await heartbeat.wait;
          return new Response(new Uint8Array(archive.buffer));
        }
        if (String(url).endsWith("/heartbeat")) {
          renewals++;
          heartbeat.open();
          // Simulate a transport that still delivers a response after abort.
          await completing.wait;
          return Response.json({ results: [{ attemptId: payload.attemptId, valid: false, shouldCancel: true }] });
        }
        if (String(url).endsWith("/complete")) {
          result = JSON.parse(String(options?.body));
          completing.open();
          await reply.wait;
        }
        return Response.json({ accepted: true });
      },
    }));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await post(base, "/execute", { executePayload: payload, callbackBaseUrl: base });
      await downloading.wait;
      await vi.advanceTimersByTimeAsync(250);
      await completing.wait;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(result).toMatchObject({ ok: true });
      expect(renewals).toBe(1);
      expect(observed).not.toHaveBeenCalled();
      expect(attemptSignal?.aborted).toBe(false);
    } finally {
      heartbeat.open();
      completing.open();
      reply.open();
      vi.useRealTimers();
    }
    await vi.waitFor(async () => expect((await (await fetch(base + "/healthz")).json()).activeAttempts).toBe(0));
  });

  it("retries a lost completion response with exactly the same outcome", async () => {
    const { root, payload, entryModulePath } = fixture();
    const bodies: string[] = [];
    const base = await listen(createSupervisorServer({
      cacheDir: root,
      fetchImpl: async (url, options) => {
        if (String(url).endsWith("/complete")) {
          bodies.push(String(options?.body));
          if (bodies.length === 1) throw new Error("connection reset after delivery");
        }
        return Response.json({ accepted: true });
      },
    }));
    await post(base, "/execute", { executePayload: payload, callbackBaseUrl: base, entryModulePath });
    await vi.waitFor(() => expect(bodies).toHaveLength(2), { timeout: 3000 });
    expect(bodies[0]).toBe(bodies[1]);
    expect(JSON.parse(bodies[0]!)).toMatchObject({ ok: true, output: { kind: "inline", json: 42 } });
  });

  it("rejects malformed execution requests without reserving a slot", async () => {
    const base = await listen(createSupervisorServer());
    expect((await post(base, "/execute", {})).status).toBe(400);
    expect((await fetch(base + "/execute", { method: "POST", body: "{" })).status).toBe(400);
    expect(await (await fetch(base + "/healthz")).json()).toEqual({ ok: true, activeAttempts: 0 });
  });

  it("reserves the attempt before ACK, deduplicates in flight and cancels before download", async () => {
    const { root, archive, payload } = fixture();
    const ack = gate();
    let ackCount = 0;
    let downloads = 0;
    const base = await listen(createSupervisorServer({
      cacheDir: path.join(root, "cache"),
      fetchImpl: async (url) => {
        if (String(url).endsWith("/ack")) { ackCount++; await ack.wait; }
        if (String(url).endsWith("/code")) { downloads++; return new Response(new Uint8Array(archive.buffer)); }
        return Response.json({ accepted: true });
      },
    }));
    const body = { executePayload: payload, callbackBaseUrl: base };
    try {
      await post(base, "/execute", body);
      const duplicate = await post(base, "/execute", body);
      expect(duplicate.deduplicated).toBe(true);
      expect(ackCount).toBe(1);
      const stale = { ...payload, leaseId: createLeaseId() };
      expect((await post(base, "/execute", { ...body, executePayload: stale })).status).toBe(409);
      expect((await post(base, "/cancel", stale)).terminated).toBe(false);
      expect((await post(base, "/cancel", payload)).terminated).toBe(true);
    } finally {
      ack.open();
    }
    await vi.waitFor(async () => expect((await (await fetch(base + "/healthz")).json()).activeAttempts).toBe(0));
    expect(downloads).toBe(0);
  });

  it("does not run code after a rejected acknowledgement", async () => {
    const { payload, root, archive } = fixture();
    let downloads = 0;
    const base = await listen(createSupervisorServer({
      cacheDir: path.join(root, "cache"),
      fetchImpl: async (url) => {
        if (String(url).endsWith("/ack")) return Response.json({ accepted: false }, { status: 409 });
        if (String(url).endsWith("/code")) { downloads++; return new Response(new Uint8Array(archive.buffer)); }
        return Response.json({});
      },
    }));
    await post(base, "/execute", { executePayload: payload, callbackBaseUrl: base });
    await vi.waitFor(async () => expect((await (await fetch(base + "/healthz")).json()).activeAttempts).toBe(0));
    expect(downloads).toBe(0);
  });

  it("renews during download and aborts boot on lease loss", async () => {
    const { payload, root } = fixture();
    let cancelled = false;
    const base = await listen(createSupervisorServer({
      cacheDir: path.join(root, "cache"),
      heartbeatIntervalMs: 20,
      fetchImpl: async (url, options) => {
        if (String(url).endsWith("/code")) {
          return new Promise<Response>((_, reject) => options?.signal?.addEventListener("abort", () => {
            cancelled = true;
            reject(new Error("aborted"));
          }, { once: true }));
        }
        if (String(url).endsWith("/heartbeat")) {
          return Response.json({ results: [{ attemptId: payload.attemptId, valid: false }] });
        }
        return Response.json({ accepted: true });
      },
    }));
    await post(base, "/execute", { executePayload: payload, callbackBaseUrl: base });
    await vi.waitFor(() => expect(cancelled).toBe(true));
  });

  it("reports upload failure without putting an oversized output inline", async () => {
    const { root, payload, entryModulePath } = fixture('return "x".repeat(150000)');
    let completion: { ok: boolean; output?: unknown; error?: { message: string } } | undefined;
    const base = await listen(createSupervisorServer({
      cacheDir: path.join(root, "cache"),
      fetchImpl: async (url, options) => {
        if (String(url).includes("/artifacts/upload")) return new Response(null, { status: 503 });
        if (String(url).endsWith("/complete")) completion = JSON.parse(String(options?.body));
        return Response.json({ accepted: true });
      },
    }));
    await post(base, "/execute", { executePayload: payload, callbackBaseUrl: base, entryModulePath });
    await vi.waitFor(() => expect(completion?.ok).toBe(false), { timeout: 3000 });
    expect(completion?.output).toBeUndefined();
    expect(completion?.error?.message).toContain("503");
  });

  it("does not treat an incomplete cache directory as an extracted bundle", async () => {
    const { root, archive } = fixture();
    const target = path.join(root, "code", archive.sha256);
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "partial"), "incomplete");
    const install = ensureBundleExtracted({
      cacheDir: root, subdir: "code", url: "http://127.0.0.1/code", expectedSha256: archive.sha256,
      fetchImpl: async () => new Response(new Uint8Array(archive.buffer)),
    });
    await expect(install).rejects.toThrow();
    expect(fs.readdirSync(path.dirname(target))).toEqual([archive.sha256]);
  });
});

// Exercise the Agent's actual WebSocket message handlers without opening any remote connections.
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
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; this.dispatchEvent(new Event("close")); }
  receive(msg: PoolToRunnerMessage) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(msg) })); }
}

async function startAgent(root: string, download: typeof fetch) {
  vi.stubGlobal("WebSocket", LocalSocket);
  vi.stubGlobal("fetch", download);
  const agent = new SelfHostedAgent({
    runnerId: "local-01", runnerToken: "fixture", totalSlots: 1, capabilities: [],
    poolWsUrl: "ws://127.0.0.1/pool", cacheDir: path.join(root, "cache"),
  });
  await agent.start();
  cleanup.push(() => agent.stop());
  return LocalSocket.current;
}

describe("Self-hosted runner leases", () => {
  it("ignores a stale cancellation and reports a local timeout immediately", async () => {
    const { payload, archive, root } = fixture('await new Promise(resolve => setTimeout(resolve, 30000))');
    payload.timeoutSec = 1;
    const socket = await startAgent(root, async () => new Response(new Uint8Array(archive.buffer)));
    socket.receive({ type: "execute", payload });
    socket.receive({
      type: "cancel", runId: payload.runId, attemptId: payload.attemptId, leaseId: "stale", reason: "cancel",
    });
    expect(socket.sent.some(m => m.type === "cancelAck")).toBe(false);
    await vi.waitFor(() => {
      const complete = socket.sent.find(m => m.type === "complete");
      expect(complete).toMatchObject({ ok: false, error: { code: "CANCELLED_OR_TIMEOUT", retryable: false } });
    }, { timeout: 9000 });
    expect(socket.sent.at(-1)).toMatchObject({ type: "reportCapacity", freeSlots: 1 });
  });

  it.each(["cancel", "kick", "close", "heartbeat"] as const)("stops downloads on %s before a child starts", async (event) => {
    const { payload, root, archive } = fixture();
    const download = gate();
    let signal: AbortSignal | null | undefined;
    const socket = await startAgent(root, async (_, options) => {
      signal = options?.signal;
      await download.wait;
      return new Response(new Uint8Array(archive.buffer));
    });
    socket.receive({ type: "execute", payload });
    const { runId, attemptId, leaseId } = payload;
    if (event === "kick") socket.receive({ type: "kick", reason: "revoked" });
    if (event === "close") socket.close();
    if (event === "cancel") socket.receive({ type: "cancel", runId, attemptId, leaseId, reason: "cancel" });
    if (event === "heartbeat") {
      socket.receive({ type: "heartbeatResult", results: [{ runId, attemptId, leaseId, valid: false, shouldCancel: false }] });
    }
    download.open();
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(fs.existsSync(path.join(root, "cache", "code", archive.sha256))).toBe(false);
    expect(socket.sent.some(m => m.type === "complete")).toBe(false);
    if (event === "cancel") expect(socket.sent.find(m => m.type === "cancelAck")).toMatchObject({ terminated: true, slotId: "slot" });
  });
});

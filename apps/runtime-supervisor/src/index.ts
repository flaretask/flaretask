import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  ExecutePayloadSchema,
  INLINE_PAYLOAD_LIMIT_BYTES,
  PayloadRefSchema,
  type ExecutePayload,
  type LogEntry,
  type PayloadRef,
} from "@flaretask/protocol";
import { extractArchiveToDirectory } from "@flaretask/protocol/archive";
import { spawnIsolatedAttempt, type RunningAttemptHandle } from "./child-executor.js";

export { spawnIsolatedAttempt } from "./child-executor.js";
export type {
  ChildExecutionResult,
  RunIsolatedAttemptOptions,
  RunningAttemptHandle,
} from "./child-executor.js";

const PORT = Number(process.env.SUPERVISOR_PORT ?? "8080");
const CACHE_DIR = process.env.CACHE_DIR ?? path.resolve(process.cwd(), ".cache");

export function verifySha256(data: Buffer | Uint8Array, expectedHex: string): boolean {
  const actual = crypto.createHash("sha256").update(data).digest("hex");
  return actual === expectedHex.toLowerCase();
}

/**
 * Downloads, SHA-256-verifies, and atomically extracts a content-addressed bundle archive
 * into local cache (`/cache/{code|deps}/{sha256}`).
 */
export async function ensureBundleExtracted(params: {
  cacheDir: string;
  subdir: "code" | "deps";
  url: string;
  expectedSha256: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<string> {
  params.signal?.throwIfAborted();
  if (!/^[a-f0-9]{64}$/i.test(params.expectedSha256)) throw new Error("Invalid bundle SHA-256");
  const targetDir = path.join(params.cacheDir, params.subdir, params.expectedSha256);
  const readyMarker = path.join(targetDir, ".ready");
  if (fs.existsSync(readyMarker)) return targetDir;

  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const res = await fetchImpl(params.url, { signal: params.signal });
  if (!res.ok) {
    throw new Error(`Failed to fetch ${params.subdir} bundle (${res.status})`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  params.signal?.throwIfAborted();
  if (!verifySha256(buf, params.expectedSha256)) {
    throw new Error(`SHA-256 integrity mismatch for ${params.subdir} bundle ${params.expectedSha256}`);
  }

  const stageDir = path.join(
    params.cacheDir,
    params.subdir,
    `.tmp-${params.expectedSha256}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  fs.mkdirSync(stageDir, { recursive: true });
  try {
    extractArchiveToDirectory(buf, stageDir, params.expectedSha256);
    fs.writeFileSync(path.join(stageDir, ".ready"), "ok");
    try {
      fs.renameSync(stageDir, targetDir);
    } catch (error) {
      // Another downloader may have installed this exact digest concurrently.
      if (!fs.existsSync(readyMarker)) throw error;
    }
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
  return targetDir;
}

/** Keep ownership from the first ACK through bootstrap, execution and result delivery. */
export class AttemptControl {
  private readonly controller = new AbortController();
  readonly signal: AbortSignal = this.controller.signal;
  child?: RunningAttemptHandle;

  constructor(readonly runId: string, readonly leaseId: string) {}

  async cancel(reason: string): Promise<void> {
    this.controller.abort(new Error(reason));
    await this.child?.cancel(reason);
  }
}

export async function prepareAttemptBundles(
  bundles: NonNullable<ExecutePayload["bundles"]>,
  cacheDir: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = globalThis.fetch
): Promise<{ cwd: string; entryModulePath: string; extraNodePath?: string }> {
  let extraNodePath: string | undefined;
  if (bundles.depsUrl && bundles.depsSha256) {
    const depsDir = await ensureBundleExtracted({
      cacheDir, subdir: "deps", url: bundles.depsUrl, expectedSha256: bundles.depsSha256, fetchImpl, signal,
    });
    const dir = path.join(depsDir, "node_modules");
    if (fs.existsSync(dir)) extraNodePath = dir;
  }
  const cwd = await ensureBundleExtracted({
    cacheDir, subdir: "code", url: bundles.codeUrl, expectedSha256: bundles.codeSha256, fetchImpl, signal,
  });
  return { cwd, entryModulePath: path.join(cwd, "entry.mjs"), extraNodePath };
}

export async function serializeOutputRef(
  output: unknown,
  cbBase: string,
  attemptToken: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = globalThis.fetch
): Promise<PayloadRef> {
  const bytes = Buffer.from(JSON.stringify(output ?? null), "utf8");
  if (bytes.byteLength <= INLINE_PAYLOAD_LIMIT_BYTES) {
    return { kind: "inline", json: output ?? null, sizeBytes: bytes.byteLength };
  }
  const res = await fetchImpl(`${cbBase}/v1/artifacts/upload?name=__output.json`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${attemptToken}` },
    body: bytes,
    signal,
  });
  if (!res.ok) throw new Error(`Output upload failed (${res.status})`);
  const up = await res.json() as Record<string, unknown>;
  return PayloadRefSchema.parse({
    kind: "r2", r2Key: up.r2Key, sha256: up.sha256, sizeBytes: up.sizeBytes, presignedGetUrl: up.downloadUrl,
  });
}

export interface SupervisorOptions {
  cacheDir?: string;
  fetchImpl?: typeof fetch;
  /** Override lease heartbeat interval in milliseconds (defaults to leaseDurationSec / 3, capped at 15s). */
  heartbeatIntervalMs?: number;
  /** Optional hook invoked each time a heartbeat completes (useful for observability/tests). */
  onHeartbeat?: (info: { runId: string; attemptId: string; valid: boolean; leaseUntilMs?: number }) => void;
}

export function createSupervisorServer(options: SupervisorOptions = {}): http.Server {
  const cacheDir = options.cacheDir ?? CACHE_DIR;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const runningAttempts = new Map<string, AttemptControl>();

  async function runInBackground(
    payload: ExecutePayload,
    attempt: AttemptControl,
    callbackBaseUrl?: string,
    secrets?: Record<string, string>,
    overrideEntryPath?: string,
    overrideCwd?: string
  ): Promise<void> {
    const canCallback =
      Boolean(callbackBaseUrl) && !callbackBaseUrl!.includes("control-plane.internal");
    const cbBase = canCallback ? callbackBaseUrl!.replace(/\/+$/, "") : null;
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${payload.attemptToken}`,
    };
    const bufferedLogs: LogEntry[] = [];
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

    const { signal } = attempt;
    const heartbeatStop = new AbortController();
    const heartbeatSignal = AbortSignal.any([signal, heartbeatStop.signal]);
    function stopHeartbeats() {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatStop.abort();
    }

    async function heartbeat() {
      if (heartbeatSignal.aborted) return;
      const response = await fetchImpl(`${cbBase}/v1/attempts/heartbeat`, {
        method: "POST", headers: authHeaders, body: "{}", signal: heartbeatSignal,
      });
      if (heartbeatSignal.aborted) return;
      if (!response.ok) {
        if ([401, 403, 409].includes(response.status)) await attempt.cancel("heartbeat_rejected");
        return;
      }
      const data = await response.json() as {
        results?: Array<{
          attemptId: string; leaseId?: string; valid: boolean; leaseUntilMs?: number; shouldCancel?: boolean;
        }>;
      };
      const item = data.results?.find(r =>
        r.attemptId === payload.attemptId && (!r.leaseId || r.leaseId === payload.leaseId)
      );
      if (!item || heartbeatSignal.aborted) return;
      if (item.shouldCancel || !item.valid) await attempt.cancel("lease_invalidated_by_heartbeat");
      options.onHeartbeat?.({
        runId: payload.runId, attemptId: payload.attemptId, valid: item.valid, leaseUntilMs: item.leaseUntilMs,
      });
    }

    async function complete(data: object) {
      // Completion can invalidate the lease before the HTTP response reaches us.
      // Stop renewal and ignore late replies without cancelling the attempt itself.
      stopHeartbeats();
      if (!cbBase) return;
      // A lost response may mean the server has committed. Retry the same outcome, never a new failure.
      const body = JSON.stringify(data);
      for (let i = 0; i < 2; i++) {
        const res = await fetchImpl(`${cbBase}/v1/attempts/complete`, {
          method: "POST", headers: authHeaders, body, signal: AbortSignal.timeout(10_000),
        }).catch(() => undefined);
        if (res && res.status < 500) return;
      }
    }

    try {
      if (cbBase) {
        const ack = await fetchImpl(`${cbBase}/v1/attempts/ack`, {
          method: "POST", headers: authHeaders, body: "{}", signal,
        });
        signal.throwIfAborted();
        if (!ack.ok || !(await ack.json() as { accepted: boolean }).accepted) {
          throw new Error(`Attempt acknowledgement rejected (${ack.status})`);
        }
        signal.throwIfAborted();
        const interval = options.heartbeatIntervalMs ??
          Math.max(1_000, Math.min(15_000, Math.floor(payload.leaseDurationSec * 1_000 / 3)));
        heartbeatTimer = setInterval(() => { void heartbeat().catch(() => {}); }, interval);
        heartbeatTimer.unref();
      }

      const entry = overrideEntryPath
        ? { cwd: overrideCwd ?? process.cwd(), entryModulePath: overrideEntryPath }
        : payload.bundles
          ? await prepareAttemptBundles(payload.bundles, cacheDir, signal, fetchImpl)
          : undefined;
      if (!entry) throw new Error("Neither bundles nor entryModulePath provided for attempt");
      signal.throwIfAborted();
      attempt.child = spawnIsolatedAttempt({
        ...entry,
        payload,
        secrets: secrets ?? payload.secrets,
        callbackBaseUrl: cbBase ?? undefined,
        onLog: (stream, message) => {
          if (bufferedLogs.length >= 500) return;
          bufferedLogs.push({ ts: Date.now(), stream, level: stream === "stderr" ? "error" : "info", message });
        },
      });

      const result = await attempt.child.promise;
      if (cbBase && bufferedLogs.length > 0 && !signal.aborted) {
        await fetchImpl(`${cbBase}/v1/logs/ingest`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ runId: payload.runId, attemptId: payload.attemptId, entries: bufferedLogs }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        }).catch(() => {});
      }
      if (cbBase) {
        signal.throwIfAborted();
        const output = result.ok && !result.suspend
          ? await serializeOutputRef(result.output, cbBase, payload.attemptToken, signal, fetchImpl)
          : undefined;
        signal.throwIfAborted();
        await complete({ ok: result.ok, suspend: result.suspend, output, error: result.error });
      }
    } catch (err) {
      await complete({
        ok: false,
        error: {
          code: signal.aborted ? "CANCELLED_OR_TIMEOUT" : "SUPERVISOR_BOOTSTRAP_ERROR",
          message: err instanceof Error ? err.message : String(err),
          retryable: !signal.aborted,
        },
      });
    } finally {
      stopHeartbeats();
      runningAttempts.delete(payload.attemptId);
    }
  }

  return http.createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, activeAttempts: runningAttempts.size }));
        return;
      }

      const bodyText = await readBody(req);

      if (req.method === "POST" && req.url === "/execute") {
        const parsedBody = JSON.parse(bodyText) as {
          executePayload: ExecutePayload;
          callbackBaseUrl?: string;
          secrets?: Record<string, string>;
          entryModulePath?: string;
          cwd?: string;
        };
        const parsed = ExecutePayloadSchema.safeParse(parsedBody?.executePayload);
        if (!parsed.success ||
            [parsedBody.callbackBaseUrl, parsedBody.entryModulePath, parsedBody.cwd]
              .some(value => value !== undefined && typeof value !== "string")) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid execution request" }));
          return;
        }
        const payload = parsed.data;
        const existing = runningAttempts.get(payload.attemptId);
        if (existing) {
          if (existing.runId !== payload.runId || existing.leaseId !== payload.leaseId) {
            res.writeHead(409, { "content-type": "application/json" });
            res.end(JSON.stringify({ accepted: false, reason: "attempt_lease_mismatch" }));
            return;
          }
          res.writeHead(202, { "content-type": "application/json" });
          res.end(JSON.stringify({ accepted: true, deduplicated: true }));
          return;
        }

        const attempt = new AttemptControl(payload.runId, payload.leaseId);
        runningAttempts.set(payload.attemptId, attempt);
        res.writeHead(202, { "content-type": "application/json" });
        res.end(JSON.stringify({ accepted: true, attemptId: payload.attemptId }));

        void runInBackground(
          payload,
          attempt,
          parsedBody.callbackBaseUrl,
          parsedBody.secrets,
          parsedBody.entryModulePath,
          parsedBody.cwd
        );
        return;
      }

      if (req.method === "POST" && req.url === "/cancel") {
        const { attemptId, leaseId } = JSON.parse(bodyText) as {
          attemptId: string;
          leaseId: string;
        };
        const handle = runningAttempts.get(attemptId);
        if (handle && handle.leaseId === leaseId) {
          await handle.cancel("cancelled_by_control_plane");
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ terminated: true }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ terminated: false, reason: "not_running_or_lease_mismatch" }));
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    } catch (err) {
      res.writeHead(err instanceof SyntaxError ? 400 : 500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
  });
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

if (
  process.env.SUPERVISOR_AUTOSTART === "1" ||
  (process.argv[1] &&
    path.resolve(process.argv[1]) ===
      path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")))
) {
  const server = createSupervisorServer();
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`[runtime-supervisor] Listening on 0.0.0.0:${PORT} (cache=${CACHE_DIR})`);
  });
}

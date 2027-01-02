import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ExecutePayloadSchema,
  INLINE_PAYLOAD_LIMIT_BYTES,
  PayloadRefSchema,
  type ExecutePayload,
  type LogEntry,
  type PayloadRef,
} from "@flaretask/protocol";
import { extractArchiveToDirectory } from "@flaretask/protocol/archive";
import {
  ATTEMPT_BOOTSTRAP_CLI_FLAG,
  runAttemptBootstrapFromStdin,
} from "./attempt-bootstrap.js";
import { spawnIsolatedAttempt, type RunningAttemptHandle } from "./child-executor.js";

export {
  ATTEMPT_BOOTSTRAP_CLI_FLAG,
  DOCKER_RESULT_PREFIX,
  executeAttemptBootstrap,
  runAttemptBootstrapFromStdin,
} from "./attempt-bootstrap.js";
export type {
  AttemptBootstrapEnvelope,
  AttemptBootstrapOutcome,
} from "./attempt-bootstrap.js";
export { resolveAttemptBootstrapScript, spawnIsolatedAttempt } from "./child-executor.js";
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

function touchBundleMarker(targetDir: string): void {
  const marker = path.join(targetDir, ".last_used");
  const now = new Date();
  try {
    if (fs.existsSync(marker)) {
      fs.utimesSync(marker, now, now);
    } else {
      fs.writeFileSync(marker, String(now.getTime()));
    }
  } catch {
    // Best-effort LRU timestamp update
  }
}

function computeDirSizeBytes(dirPath: string): number {
  let total = 0;
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) total += computeDirSizeBytes(full);
      else if (entry.isFile()) total += fs.statSync(full).size;
    }
  } catch {
    return total;
  }
  return total;
}

export interface BundleCacheLruOptions {
  maxEntries?: number;
  maxBytes?: number;
}

/**
 * Evicts least-recently-used extracted `code/` and `deps/` bundle directories while
 * strictly preserving any bundle directory currently referenced by an active running attempt
 * or in-progress `.tmp-*` extraction. Prevents container `/tmp` and self-hosted runner disks from filling up (`ENOSPC`).
 */
export function pruneBundleCache(
  cacheDir: string,
  activeDirs: ReadonlySet<string> = new Set(),
  options: BundleCacheLruOptions = {}
): { evictedDirs: string[]; remainingBytes: number; remainingEntries: number } {
  const maxEntries = Math.max(1, options.maxEntries ?? 32);
  const maxBytes = Math.max(1024 * 1024, options.maxBytes ?? 1024 * 1024 * 1024);

  const normalizedActive = new Set([...activeDirs].map((d) => path.resolve(d)));
  const candidates: Array<{ dir: string; lastUsedMs: number; sizeBytes: number; locked: boolean }> = [];

  for (const subdir of ["code", "deps"] as const) {
    const base = path.join(cacheDir, subdir);
    if (!fs.existsSync(base)) continue;
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".tmp-")) continue;
      const fullDir = path.resolve(base, entry.name);
      if (!fs.existsSync(path.join(fullDir, ".ready"))) continue;
      let lastUsedMs = 0;
      try {
        const marker = path.join(fullDir, ".last_used");
        const stat = fs.statSync(fs.existsSync(marker) ? marker : path.join(fullDir, ".ready"));
        lastUsedMs = stat.mtimeMs;
      } catch {
        lastUsedMs = 0;
      }
      candidates.push({
        dir: fullDir,
        lastUsedMs,
        sizeBytes: computeDirSizeBytes(fullDir),
        locked: normalizedActive.has(fullDir),
      });
    }
  }

  // Sort oldest-used first
  candidates.sort((a, b) => a.lastUsedMs - b.lastUsedMs);

  let totalEntries = candidates.length;
  let totalBytes = candidates.reduce((acc, c) => acc + c.sizeBytes, 0);
  const evictedDirs: string[] = [];

  for (const item of candidates) {
    if (totalEntries <= maxEntries && totalBytes <= maxBytes) break;
    if (item.locked) continue;
    try {
      fs.rmSync(item.dir, { recursive: true, force: true });
      evictedDirs.push(item.dir);
      totalEntries--;
      totalBytes -= item.sizeBytes;
    } catch {
      // Ignore concurrent cleanup race
    }
  }

  return {
    evictedDirs,
    remainingBytes: Math.max(0, totalBytes),
    remainingEntries: Math.max(0, totalEntries),
  };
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
  if (fs.existsSync(readyMarker)) {
    touchBundleMarker(targetDir);
    return targetDir;
  }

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
    touchBundleMarker(stageDir);
    try {
      fs.renameSync(stageDir, targetDir);
    } catch (error) {
      // Another downloader may have installed this exact digest concurrently.
      if (!fs.existsSync(readyMarker)) throw error;
    }
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
  touchBundleMarker(targetDir);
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
  /** Maximum cached code/deps bundle directories before LRU eviction (defaults to 32). */
  maxCacheEntries?: number;
  /** Maximum total bytes stored in bundle cache before LRU eviction (defaults to 1 GiB). */
  maxCacheBytes?: number;
  /** Override lease heartbeat interval in milliseconds (defaults to leaseDurationSec / 3, capped at 15s). */
  heartbeatIntervalMs?: number;
  /** Periodic live log flush interval in milliseconds (defaults to 2500ms). */
  logFlushIntervalMs?: number;
  /** Maximum log entries captured per attempt (defaults to 5000). */
  maxLogEntriesPerAttempt?: number;
  /** Optional hook invoked each time a heartbeat completes (useful for observability/tests). */
  onHeartbeat?: (info: { runId: string; attemptId: string; valid: boolean; leaseUntilMs?: number }) => void;
}

const MAX_SUPERVISOR_BODY_BYTES = 16 * 1024 * 1024;
class PayloadTooLargeError extends Error {}

export function createSupervisorServer(options: SupervisorOptions = {}): http.Server {
  const cacheDir = options.cacheDir ?? CACHE_DIR;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const logFlushIntervalMs = options.logFlushIntervalMs ?? 2_500;
  const maxLogEntries = options.maxLogEntriesPerAttempt ?? 5_000;
  const runningAttempts = new Map<string, AttemptControl>();
  const activeBundleRefCounts = new Map<string, number>();

  function retainBundles(dirs: string[]) {
    for (const d of dirs) {
      const abs = path.resolve(d);
      activeBundleRefCounts.set(abs, (activeBundleRefCounts.get(abs) ?? 0) + 1);
    }
  }
  function releaseBundles(dirs: string[]) {
    for (const d of dirs) {
      const abs = path.resolve(d);
      const next = (activeBundleRefCounts.get(abs) ?? 1) - 1;
      if (next <= 0) activeBundleRefCounts.delete(abs);
      else activeBundleRefCounts.set(abs, next);
    }
  }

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
    let totalCapturedLogs = 0;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let logFlushTimer: ReturnType<typeof setInterval> | null = null;
    let logFlushChain: Promise<void> = Promise.resolve();

    const { signal } = attempt;
    const heartbeatStop = new AbortController();
    const heartbeatSignal = AbortSignal.any([signal, heartbeatStop.signal]);
    function stopHeartbeats() {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (logFlushTimer) clearInterval(logFlushTimer);
      heartbeatStop.abort();
    }

    function enqueueLogFlush(finalFlush = false): Promise<void> {
      if (!cbBase || bufferedLogs.length === 0) return logFlushChain;
      while (bufferedLogs.length > 0) {
        const batch = bufferedLogs.splice(0, 500);
        // Always use an independent timeout on finalFlush so timeout/cancel runs still upload diagnostic logs.
        const reqSignal = finalFlush
          ? AbortSignal.timeout(5_000)
          : AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
        logFlushChain = logFlushChain.then(async () => {
          await fetchImpl(`${cbBase}/v1/logs/ingest`, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ runId: payload.runId, attemptId: payload.attemptId, entries: batch }),
            signal: reqSignal,
          }).catch(() => {});
        });
        if (!finalFlush) break;
      }
      return logFlushChain;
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

    const retainedBundleDirs: string[] = [];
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
        logFlushTimer = setInterval(() => {
          if (bufferedLogs.length > 0 && !signal.aborted) void enqueueLogFlush(false);
        }, logFlushIntervalMs);
        logFlushTimer.unref();
      }

      const entry = overrideEntryPath
        ? { cwd: overrideCwd ?? process.cwd(), entryModulePath: overrideEntryPath }
        : payload.bundles
          ? await prepareAttemptBundles(payload.bundles, cacheDir, signal, fetchImpl)
          : undefined;
      if (!entry) throw new Error("Neither bundles nor entryModulePath provided for attempt");
      if (!overrideEntryPath && payload.bundles) {
        retainedBundleDirs.push(entry.cwd);
        if (entry.extraNodePath) retainedBundleDirs.push(path.dirname(entry.extraNodePath));
        retainBundles(retainedBundleDirs);
        pruneBundleCache(cacheDir, new Set(activeBundleRefCounts.keys()), {
          maxEntries: options.maxCacheEntries,
          maxBytes: options.maxCacheBytes,
        });
      }
      signal.throwIfAborted();
      attempt.child = spawnIsolatedAttempt({
        ...entry,
        payload,
        secrets: secrets ?? payload.secrets,
        callbackBaseUrl: cbBase ?? undefined,
        onLog: (stream, message) => {
          if (totalCapturedLogs >= maxLogEntries) return;
          totalCapturedLogs++;
          bufferedLogs.push({ ts: Date.now(), stream, level: stream === "stderr" ? "error" : "info", message });
          if (bufferedLogs.length >= 250 && !signal.aborted) {
            void enqueueLogFlush(false);
          }
        },
      });

      const result = await attempt.child.promise;
      await enqueueLogFlush(true);
      if (cbBase) {
        signal.throwIfAborted();
        const continueAsNew = result.ok && result.continueAsNew
          ? {
              input: await serializeOutputRef(result.continueAsNew.input, cbBase, payload.attemptToken, signal, fetchImpl),
              ...(result.continueAsNew.delayMs !== undefined ? { delayMs: result.continueAsNew.delayMs } : {}),
            }
          : undefined;
        const output = result.ok && !result.suspend && !continueAsNew
          ? await serializeOutputRef(result.output, cbBase, payload.attemptToken, signal, fetchImpl)
          : undefined;
        signal.throwIfAborted();
        await complete({ ok: result.ok, suspend: result.suspend, continueAsNew, output, error: result.error });
      }
    } catch (err) {
      await enqueueLogFlush(true);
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
      if (retainedBundleDirs.length > 0) {
        releaseBundles(retainedBundleDirs);
        pruneBundleCache(cacheDir, new Set(activeBundleRefCounts.keys()), {
          maxEntries: options.maxCacheEntries,
          maxBytes: options.maxCacheBytes,
        });
      }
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
      const status = err instanceof PayloadTooLargeError ? 413 : err instanceof SyntaxError ? 400 : 500;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
  });
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers["content-length"] ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_SUPERVISOR_BODY_BYTES) {
      req.resume();
      reject(new PayloadTooLargeError("Request body exceeds maximum supervisor payload size"));
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (c: Buffer) => {
      total += c.byteLength;
      if (total > MAX_SUPERVISOR_BODY_BYTES) {
        req.destroy();
        reject(new PayloadTooLargeError("Request body exceeds maximum supervisor payload size"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function realOrResolve(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

if (process.argv.includes(ATTEMPT_BOOTSTRAP_CLI_FLAG)) {
  void runAttemptBootstrapFromStdin();
} else if (
  process.env.SUPERVISOR_AUTOSTART === "1" ||
  (process.argv[1] &&
    realOrResolve(process.argv[1]) === realOrResolve(fileURLToPath(import.meta.url)))
) {
  const server = createSupervisorServer();
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`[runtime-supervisor] Listening on 0.0.0.0:${PORT} (cache=${CACHE_DIR})`);
  });
}

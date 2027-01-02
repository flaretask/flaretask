import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ReleaseManifest } from "@flaretask/protocol";
import { buildProjectRelease, type BuildArtifactOutput, type BuildProjectOptions } from "./builder.js";

const DEFAULT_MULTIPART_THRESHOLD_BYTES = 16 * 1024 * 1024;
const DEFAULT_MULTIPART_PART_BYTES = 8 * 1024 * 1024;

export interface DeployProjectOptions extends BuildProjectOptions {
  apiUrl: string;
  apiKey: string;
  setAsDefault?: boolean;
  fetchImpl?: typeof fetch;
  /** Switch to chunked R2 multipart upload when archive exceeds this size (default 16 MiB). */
  multipartThresholdBytes?: number;
  /** Part size in bytes for multipart bundle uploads (default 8 MiB, >= 5 MiB for R2). */
  multipartPartBytes?: number;
}

export interface DeployResult {
  releaseId: string;
  reusedExisting: boolean;
  taskContentHash: string;
  taskCount: number;
  scheduleCount: number;
  manifest: ReleaseManifest;
}

/**
 * End-to-end `task-cli deploy`:
 * 1. Scans project & builds two-layer immutable bundles + smoke-verifies exports
 * 2. Checks if Control Plane already has a `ready` release for `taskContentHash` (0s no-op reuse!)
 * 3. Uploads content-addressed `codeBundle` and `depsBundle` to Control Plane -> R2
 *    (using memory-safe chunked R2 Multipart Upload automatically for >16 MiB archives!)
 * 4. Registers Release as `ready` (waking any `waiting_release` runs)
 */
export async function deployProjectRelease(
  options: DeployProjectOptions
): Promise<DeployResult> {
  if (options.outDir) return publish(options);
  // Deployment consumes the archives in memory. Do not leave a fresh copy of
  // source, dependencies and assets in the system temp directory on every save.
  const dir = await mkdtemp(path.join(tmpdir(), "flaretask-deploy-"));
  try {
    return await publish({ ...options, outDir: dir });
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  }
}

async function publish(options: DeployProjectOptions): Promise<DeployResult> {
  const parsedUrl = URL.canParse(options.apiUrl) ? new URL(options.apiUrl) : null;
  const isLocal = parsedUrl && ["127.0.0.1", "localhost", "[::1]"].includes(parsedUrl.hostname);
  const targetPlatform = options.targetPlatform ?? (isLocal ? "host" : "linux");
  return publishBuiltRelease(await buildProjectRelease({ ...options, targetPlatform }), options);
}

async function uploadReleaseBundle(params: {
  apiUrl: string;
  authHeaders: Record<string, string>;
  kind: string;
  sha256: string;
  buffer: Buffer;
  fetchImpl: typeof fetch;
  multipartThresholdBytes: number;
  multipartPartBytes: number;
}): Promise<{ r2Key: string }> {
  const { apiUrl, authHeaders, kind, sha256, buffer, fetchImpl, multipartThresholdBytes, multipartPartBytes } = params;
  const singleUrl = `${apiUrl}/v1/releases/artifacts/${kind}/${sha256}`;

  if (buffer.byteLength > multipartThresholdBytes) {
    const mpUrl = `${singleUrl}/multipart`;
    const startRes = await fetchImpl(`${mpUrl}?action=start`, {
      method: "POST",
      headers: authHeaders,
    });
    if (startRes.ok) {
      const { uploadId } = (await startRes.json()) as { uploadId: string; r2Key: string };
      const parts: Array<{ partNumber: number; etag: string }> = [];
      try {
        let partNumber = 1;
        for (let offset = 0; offset < buffer.byteLength; offset += multipartPartBytes) {
          const slice = buffer.subarray(offset, Math.min(buffer.byteLength, offset + multipartPartBytes));
          const partRes = await fetchImpl(
            `${mpUrl}?action=part&uploadId=${encodeURIComponent(uploadId)}&partNumber=${partNumber}`,
            {
              method: "POST",
              headers: {
                ...authHeaders,
                "content-type": "application/octet-stream",
              },
              body: new Uint8Array(slice),
            }
          );
          if (!partRes.ok) {
            throw new Error(`Multipart part ${partNumber} failed (${partRes.status}): ${await partRes.text()}`);
          }
          const partMeta = (await partRes.json()) as { partNumber: number; etag: string };
          parts.push({ partNumber: partMeta.partNumber, etag: partMeta.etag });
          partNumber++;
        }
        const completeRes = await fetchImpl(
          `${mpUrl}?action=complete&uploadId=${encodeURIComponent(uploadId)}`,
          {
            method: "POST",
            headers: {
              ...authHeaders,
              "content-type": "application/json",
            },
            body: JSON.stringify({ parts }),
          }
        );
        if (!completeRes.ok) {
          throw new Error(`Multipart completion failed (${completeRes.status}): ${await completeRes.text()}`);
        }
        return (await completeRes.json()) as { r2Key: string };
      } catch (err) {
        await fetchImpl(`${mpUrl}?action=abort&uploadId=${encodeURIComponent(uploadId)}`, {
          method: "POST",
          headers: authHeaders,
        }).catch(() => {});
        throw err;
      }
    } else if (startRes.status !== 404) {
      throw new Error(`Failed starting multipart upload for ${kind} (${startRes.status}): ${await startRes.text()}`);
    }
  }

  const uploadRes = await fetchImpl(singleUrl, {
    method: "PUT",
    headers: {
      ...authHeaders,
      "content-type": "application/gzip",
    },
    body: new Uint8Array(buffer),
  });
  if (!uploadRes.ok) {
    throw new Error(`Failed uploading ${kind} (${uploadRes.status}): ${await uploadRes.text()}`);
  }
  return (await uploadRes.json()) as { r2Key: string };
}

/** Publish exactly the archives reviewed by the user, without re-running their code. */
export async function publishBuiltRelease(
  built: BuildArtifactOutput,
  options: Pick<
    DeployProjectOptions,
    "apiUrl" | "apiKey" | "fetchImpl" | "setAsDefault" | "multipartThresholdBytes" | "multipartPartBytes"
  >
): Promise<DeployResult> {
  const apiUrl = options.apiUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const multipartThresholdBytes = options.multipartThresholdBytes ?? DEFAULT_MULTIPART_THRESHOLD_BYTES;
  const multipartPartBytes = Math.max(64 * 1024, options.multipartPartBytes ?? DEFAULT_MULTIPART_PART_BYTES);
  const authHeaders = {
    authorization: `Bearer ${options.apiKey}`,
  };

  // 1. Check content-hash deduplication (if unchanged, reuse existing ready release!)
  const checkRes = await fetchImpl(
    `${apiUrl}/v1/releases?taskContentHash=${encodeURIComponent(built.scan.taskContentHash)}`,
    { headers: authHeaders }
  );
  if (checkRes.ok) {
    const existingData = (await checkRes.json()) as {
      defaultReleaseId?: string | null;
      releases: Array<{ release_id: string; status: string; manifest_json: string }>;
    };
    const readyMatch = existingData.releases.find((r) => r.status === "ready");
    if (readyMatch) {
      const shouldSetDefault = options.setAsDefault ?? true;
      if (
        shouldSetDefault &&
        existingData.defaultReleaseId !== undefined &&
        existingData.defaultReleaseId !== readyMatch.release_id
      ) {
        const promoteRes = await fetchImpl(
          `${apiUrl}/v1/releases/${encodeURIComponent(readyMatch.release_id)}/rollback`,
          { method: "POST", headers: authHeaders }
        );
        if (!promoteRes.ok) {
          throw new Error(
            `Failed promoting reused release (${promoteRes.status}): ${await promoteRes.text()}`
          );
        }
      }
      const manifest = JSON.parse(readyMatch.manifest_json) as ReleaseManifest;
      return {
        releaseId: readyMatch.release_id,
        reusedExisting: true,
        taskContentHash: built.scan.taskContentHash,
        taskCount: manifest.tasks.length,
        scheduleCount: manifest.schedules.length,
        manifest,
      };
    }
  }

  // 2. Upload immutable codeBundle & depsBundle (server verifies SHA-256 before committing to R2)
  const codeUploadMeta = await uploadReleaseBundle({
    apiUrl,
    authHeaders,
    kind: "code",
    sha256: built.manifest.codeBundle.sha256,
    buffer: built.codeArchiveBuffer,
    fetchImpl,
    multipartThresholdBytes,
    multipartPartBytes,
  });
  built.manifest.codeBundle.r2Key = codeUploadMeta.r2Key;

  if (built.manifest.workerBundle && built.workerBundleBuffer) {
    const workerUploadMeta = await uploadReleaseBundle({
      apiUrl,
      authHeaders,
      kind: "worker",
      sha256: built.manifest.workerBundle.sha256,
      buffer: built.workerBundleBuffer,
      fetchImpl,
      multipartThresholdBytes,
      multipartPartBytes,
    });
    built.manifest.workerBundle.r2Key = workerUploadMeta.r2Key;
  }

  for (const arch of ["linux/amd64", "linux/arm64"] as const) {
    const depRef = built.manifest.depsBundles[arch];
    if (!depRef) continue;
    const archArchive = built.depsArchivesByArch?.[arch] ?? built.depsArchiveBuffer;
    const depUploadMeta = await uploadReleaseBundle({
      apiUrl,
      authHeaders,
      kind: `deps-${arch.replace("/", "-")}`,
      sha256: depRef.sha256,
      buffer: archArchive,
      fetchImpl,
      multipartThresholdBytes,
      multipartPartBytes,
    });
    depRef.r2Key = depUploadMeta.r2Key;
  }

  // 3. Publish release to Control Plane (ready + optional default switch + cron schedule sync!)
  const publishRes = await fetchImpl(`${apiUrl}/v1/releases`, {
    method: "POST",
    headers: {
      ...authHeaders,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      manifest: built.manifest,
      status: "ready",
      setAsDefault: options.setAsDefault ?? true,
    }),
  });
  if (!publishRes.ok) {
    throw new Error(`Publish release failed (${publishRes.status}): ${await publishRes.text()}`);
  }

  return {
    releaseId: built.releaseId,
    reusedExisting: false,
    taskContentHash: built.scan.taskContentHash,
    taskCount: built.manifest.tasks.length,
    scheduleCount: built.manifest.schedules.length,
    manifest: built.manifest,
  };
}

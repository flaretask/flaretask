import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ReleaseManifest } from "@flaretask/protocol";
import { buildProjectRelease, type BuildProjectOptions } from "./builder.js";

export interface DeployProjectOptions extends BuildProjectOptions {
  apiUrl: string;
  apiKey: string;
  setAsDefault?: boolean;
  fetchImpl?: typeof fetch;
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
 * 3. Uploads content-addressed `codeBundle` and `depsBundle` to Control Plane -> R2 (server checks SHA-256)
 * 4. Registers Release as `verifying` -> promotes to `ready` (waking any `waiting_release` runs)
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
  const apiUrl = options.apiUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const authHeaders = {
    authorization: `Bearer ${options.apiKey}`,
  };

  const built = await buildProjectRelease(options);

  // 1. Check content-hash deduplication (if unchanged, reuse existing ready release!)
  const checkRes = await fetchImpl(
    `${apiUrl}/v1/releases?taskContentHash=${encodeURIComponent(built.scan.taskContentHash)}`,
    { headers: authHeaders }
  );
  if (checkRes.ok) {
    const existingData = (await checkRes.json()) as {
      releases: Array<{ release_id: string; status: string; manifest_json: string }>;
    };
    const readyMatch = existingData.releases.find((r) => r.status === "ready");
    if (readyMatch) {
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

  // 2. Upload immutable codeBundle & depsBundle (server verifies SHA-256 before writing to R2)
  const uploadCode = await fetchImpl(
    `${apiUrl}/v1/releases/artifacts/code/${built.manifest.codeBundle.sha256}`,
    {
      method: "PUT",
      headers: {
        ...authHeaders,
        "content-type": "application/gzip",
      },
      body: new Uint8Array(built.codeArchiveBuffer),
    }
  );
  if (!uploadCode.ok) {
    throw new Error(`Failed uploading codeBundle (${uploadCode.status}): ${await uploadCode.text()}`);
  }
  const codeUploadMeta = (await uploadCode.json()) as { r2Key: string };
  built.manifest.codeBundle.r2Key = codeUploadMeta.r2Key;

  for (const arch of ["linux/amd64", "linux/arm64"] as const) {
    const depRef = built.manifest.depsBundles[arch];
    if (!depRef) continue;
    const uploadDeps = await fetchImpl(
      `${apiUrl}/v1/releases/artifacts/deps-${arch.replace("/", "-")}/${depRef.sha256}`,
      {
        method: "PUT",
        headers: {
          ...authHeaders,
          "content-type": "application/gzip",
        },
        body: new Uint8Array(built.depsArchiveBuffer),
      }
    );
    if (!uploadDeps.ok) {
      throw new Error(
        `Failed uploading depsBundle (${arch}, ${uploadDeps.status}): ${await uploadDeps.text()}`
      );
    }
    const depUploadMeta = (await uploadDeps.json()) as { r2Key: string };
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

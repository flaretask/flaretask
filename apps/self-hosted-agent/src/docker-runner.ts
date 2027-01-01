import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ActiveAttemptReport, ExecutePayload } from "@flaretask/protocol";

const execFileAsync = promisify(execFile);

export interface DockerRunSpec {
  /** Platform base image pinned strictly by immutable sha256 digest (NEVER :latest). */
  runtimeImageRef: string;
  payload: ExecutePayload;
  bundleCacheHostDir: string;
  memoryMb?: number;
  cpus?: number;
  pidsLimit?: number;
  network?: string;
}

/**
 * Builds hardened `docker run` arguments for self-hosted execution:
 * - Immutable sha256-pinned base image (prevents supply-chain tag drift)
 * - `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`
 * - Strict `--memory`, `--cpus`, `--pids-limit`
 * - NEVER mounts host `/var/run/docker.sock`
 * - Deterministic `platform.*` labels for startup orphan container reconciliation
 */
export function buildHardenedDockerArgs(spec: DockerRunSpec): string[] {
  if (!/@sha256:[a-f0-9]{64}$/.test(spec.runtimeImageRef)) {
    throw new Error(
      `Refusing to run unpinned Docker image "${spec.runtimeImageRef}". Must be pinned by @sha256 digest.`
    );
  }

  return [
    "run",
    "--rm",
    "--name",
    `tp-${spec.payload.attemptId}`,
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=512m",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    "--memory",
    `${spec.memoryMb ?? 1024}m`,
    "--cpus",
    String(spec.cpus ?? 1),
    "--pids-limit",
    String(spec.pidsLimit ?? 256),
    "--network",
    spec.network ?? "bridge",
    "--label",
    "platform.managed=true",
    "--label",
    `platform.run_id=${spec.payload.runId}`,
    "--label",
    `platform.attempt_id=${spec.payload.attemptId}`,
    "--label",
    `platform.lease_id=${spec.payload.leaseId}`,
    "--label",
    `platform.slot_id=${spec.payload.slotId}`,
    "-v",
    `${spec.bundleCacheHostDir}:/cache:ro`,
    spec.runtimeImageRef,
  ];
}

/**
 * Scans running Docker containers labeled `platform.managed=true` on Agent startup
 * so crashed/restarted Agents can report orphaned attempts to PoolDO for adoption or kill.
 */
export async function discoverOrphanContainers(): Promise<ActiveAttemptReport[]> {
  try {
    const { stdout } = await execFileAsync("docker", [
      "ps",
      "--filter",
      "label=platform.managed=true",
      "--format",
      "{{.Label \"platform.run_id\"}}\t{{.Label \"platform.attempt_id\"}}\t{{.Label \"platform.lease_id\"}}\t{{.Label \"platform.slot_id\"}}",
    ]);
    const reports: ActiveAttemptReport[] = [];
    for (const line of stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const [runId, attemptId, leaseId, slotId] = trimmed.split("\t");
      if (runId && attemptId && leaseId && slotId) {
        reports.push({ runId, attemptId, leaseId, slotId });
      }
    }
    return reports;
  } catch {
    return [];
  }
}

export async function killLabeledContainer(attemptId: string): Promise<void> {
  try {
    await execFileAsync("docker", ["kill", `tp-${attemptId}`]);
  } catch {
    // Already exited
  }
}

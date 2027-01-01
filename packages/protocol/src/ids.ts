import { z } from "zod";

/**
 * Shard-aware Run ID: `run_s{shard}_{timestampBase36}{random}`
 *
 * v0.2 starts with shard=0 (1 SchedulerDO per project+environment),
 * while encoding the shard index directly in `runId` so large tenants can
 * scale horizontally to N SchedulerDO shards later with zero client breaking changes.
 */
export const RUN_ID_REGEX = /^run_s(\d+)_([a-z0-9]{12,32})$/;

export const RunIdSchema = z.string().regex(RUN_ID_REGEX, "Invalid shard-aware runId");
export type RunId = z.infer<typeof RunIdSchema>;

export interface ParsedRunId {
  raw: RunId;
  shardId: number;
  suffix: string;
}

export function createRunId(shardId = 0): RunId {
  if (!Number.isInteger(shardId) || shardId < 0) {
    throw new Error(`Invalid shardId: ${shardId}`);
  }
  const ts = Date.now().toString(36).padStart(9, "0");
  const rand = randomBase36(10);
  return `run_s${shardId}_${ts}${rand}`;
}

export function parseRunId(runId: string): ParsedRunId {
  const match = RUN_ID_REGEX.exec(runId);
  if (!match || match[1] === undefined || match[2] === undefined) {
    throw new Error(`Malformed runId: ${runId}`);
  }
  return {
    raw: runId,
    shardId: Number.parseInt(match[1], 10),
    suffix: match[2],
  };
}

export function createPrefixedId(prefix: string): string {
  const ts = Date.now().toString(36).padStart(9, "0");
  return `${prefix}_${ts}${randomBase36(10)}`;
}

export function createAttemptId(): string {
  return createPrefixedId("att");
}

export function createLeaseId(): string {
  return createPrefixedId("lse");
}

export function createReleaseId(): string {
  return createPrefixedId("rel");
}

export function createEventId(): string {
  return createPrefixedId("evt");
}

export function createTicketId(runId: string, seq: number): string {
  return `tkt_${runId}_${seq}`;
}

/**
 * Deterministic 32-bit FNV-1a hash for mapping idempotency keys to shards
 * without requiring WebCrypto async calls on the hot routing path.
 */
export function selectShard(key: string, shardCount: number): number {
  if (shardCount <= 1) return 0;
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % shardCount;
}

function randomBase36(length: number): string {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  let out = "";
  for (let i = 0; i < length; i++) {
    out += alphabet[bytes[i]! % 36];
  }
  return out;
}

import { RunIdSchema } from "@flaretask/protocol";

export interface ScopedTokenPayload {
  sub: string;
  scope: "run:read" | "attempt:exec";
  tenantId: string;
  projectId: string;
  environment: string;
  runId: string;
  attemptId?: string;
  leaseId?: string;
  /** Bind child submissions to the workflow's original release and scheduler. */
  workflowReleaseId?: string;
  /** Absent on tokens issued before the managed namespace migration. */
  managed?: boolean;
  exp: number;
}

export async function signScopedToken(
  payload: ScopedTokenPayload,
  secret?: string
): Promise<string> {
  if (!secret?.trim()) throw new Error("JWT_SIGNING_SECRET is required");
  const header = base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64UrlEncode(JSON.stringify(payload));
  const data = `${header}.${body}`;
  const sig = await hmacSha256(data, secret);
  return `${data}.${sig}`;
}

export async function verifyScopedToken(
  token: string,
  secret?: string,
  previousSecret?: string
): Promise<ScopedTokenPayload | null> {
  if (!secret?.trim()) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts as [string, string, string];
  const expected = await hmacSha256(`${header}.${body}`, secret);
  let validSig = timingSafeEqual(sig, expected);
  if (!validSig && previousSecret?.trim()) {
    const prevExpected = await hmacSha256(`${header}.${body}`, previousSecret);
    validSig = timingSafeEqual(sig, prevExpected);
  }
  if (!validSig) return null;

  try {
    const metadata = JSON.parse(base64UrlDecode(header));
    if (metadata?.alg !== "HS256" || metadata.typ !== "JWT") return null;
    const payload = JSON.parse(base64UrlDecode(body)) as ScopedTokenPayload;
    if (!Number.isSafeInteger(payload?.exp) || payload.exp * 1000 <= Date.now()) return null;
    if (payload.scope !== "run:read" && payload.scope !== "attempt:exec") return null;
    const required = [payload.sub, payload.tenantId, payload.projectId, payload.environment, payload.runId];
    if (payload.scope === "attempt:exec") {
      if (!RunIdSchema.safeParse(payload.runId).success) return null;
      required.push(payload.attemptId ?? "", payload.leaseId ?? "");
    }
    if (required.some((v) => typeof v !== "string" || !v.trim())) return null;
    return payload;
  } catch {
    return null;
  }
}

export async function sha256Hex(input: string | BufferSource): Promise<string> {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * Constant-memory (<1 KiB) incremental FIPS 180-4 SHA-256 hasher for verifying
 * multi-hundred-megabyte R2 Multipart streams inside Cloudflare Workers (128 MiB isolate cap).
 */
export class StreamingSha256 {
  private readonly h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  private readonly block = new Uint8Array(64);
  private readonly w = new Uint32Array(64);
  private blockLen = 0;
  private totalBytes = 0;

  update(chunk: Uint8Array): this {
    let offset = 0;
    const len = chunk.byteLength;
    this.totalBytes += len;

    if (this.blockLen > 0 && this.blockLen + len >= 64) {
      const take = 64 - this.blockLen;
      this.block.set(chunk.subarray(0, take), this.blockLen);
      this.processBlock(this.block, 0);
      this.blockLen = 0;
      offset += take;
    }

    while (offset + 64 <= len) {
      this.processBlock(chunk, offset);
      offset += 64;
    }

    if (offset < len) {
      this.block.set(chunk.subarray(offset), this.blockLen);
      this.blockLen += len - offset;
    }
    return this;
  }

  digestHex(): string {
    this.block[this.blockLen++] = 0x80;
    if (this.blockLen > 56) {
      this.block.fill(0, this.blockLen, 64);
      this.processBlock(this.block, 0);
      this.blockLen = 0;
    }
    this.block.fill(0, this.blockLen, 56);
    const dv = new DataView(this.block.buffer);
    const highBits = Math.floor(this.totalBytes / 0x20000000);
    const lowBits = (this.totalBytes << 3) >>> 0;
    dv.setUint32(56, highBits, false);
    dv.setUint32(60, lowBits, false);
    this.processBlock(this.block, 0);

    let hex = "";
    for (let i = 0; i < 8; i++) {
      hex += (this.h[i]! >>> 0).toString(16).padStart(8, "0");
    }
    return hex;
  }

  private processBlock(src: Uint8Array, base: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      const j = base + i * 4;
      w[i] =
        ((src[j]! << 24) | (src[j + 1]! << 16) | (src[j + 2]! << 8) | src[j + 3]!) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const v0 = w[i - 15]!;
      const s0 = (((v0 >>> 7) | (v0 << 25)) ^ ((v0 >>> 18) | (v0 << 14)) ^ (v0 >>> 3)) >>> 0;
      const v1 = w[i - 2]!;
      const s1 = (((v1 >>> 17) | (v1 << 15)) ^ ((v1 >>> 19) | (v1 << 13)) ^ (v1 >>> 10)) >>> 0;
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = this.h[0]!;
    let b = this.h[1]!;
    let c = this.h[2]!;
    let d = this.h[3]!;
    let e = this.h[4]!;
    let f = this.h[5]!;
    let g = this.h[6]!;
    let h = this.h[7]!;

    for (let i = 0; i < 64; i++) {
      const S1 = (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = (((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.h[0] = (this.h[0]! + a) >>> 0;
    this.h[1] = (this.h[1]! + b) >>> 0;
    this.h[2] = (this.h[2]! + c) >>> 0;
    this.h[3] = (this.h[3]! + d) >>> 0;
    this.h[4] = (this.h[4]! + e) >>> 0;
    this.h[5] = (this.h[5]! + f) >>> 0;
    this.h[6] = (this.h[6]! + g) >>> 0;
    this.h[7] = (this.h[7]! + h) >>> 0;
  }
}

export async function sha256ReadableStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes?: number
): Promise<{ sha256: string; sizeBytes: number }> {
  const hasher = new StreamingSha256();
  const reader = stream.getReader();
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (maxBytes !== undefined && total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`PAYLOAD_TOO_LARGE:${maxBytes}`);
      }
      hasher.update(value);
    }
  } finally {
    reader.releaseLock();
  }
  return { sha256: hasher.digestHex(), sizeBytes: total };
}

async function hmacSha256(data: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return base64UrlEncodeBytes(new Uint8Array(sig));
}

function base64UrlEncode(str: string): string {
  return base64UrlEncodeBytes(new TextEncoder().encode(str));
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(str: string): string {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

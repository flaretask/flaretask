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
  secret?: string
): Promise<ScopedTokenPayload | null> {
  if (!secret?.trim()) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts as [string, string, string];
  const expected = await hmacSha256(`${header}.${body}`, secret);
  if (!timingSafeEqual(sig, expected)) return null;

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

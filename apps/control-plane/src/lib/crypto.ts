const DEFAULT_DEV_SECRET = "dev-only-insecure-secret-change-in-production";

/**
 * Derives a 256-bit AES-GCM key from the configured signing secret using SHA-256.
 */
async function deriveAesKey(masterSecret?: string): Promise<CryptoKey> {
  const raw = new TextEncoder().encode(masterSecret ?? DEFAULT_DEV_SECRET);
  const hash = await crypto.subtle.digest("SHA-256", raw);
  return crypto.subtle.importKey("raw", hash, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptSecretValue(
  plaintext: string,
  masterSecret?: string
): Promise<{ ciphertextB64: string; ivB64: string }> {
  const key = await deriveAesKey(masterSecret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(plaintext)
  );
  return {
    ciphertextB64: bytesToBase64(new Uint8Array(encrypted)),
    ivB64: bytesToBase64(iv),
  };
}

export async function decryptSecretValue(
  ciphertextB64: string,
  ivB64: string,
  masterSecret?: string
): Promise<string> {
  const key = await deriveAesKey(masterSecret);
  const ciphertext = base64ToBytes(ciphertextB64);
  const iv = base64ToBytes(ivB64);
  const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
  return new TextDecoder().decode(decrypted);
}

/**
 * Issues a short-lived, single-object HMAC-signed R2 download URL.
 * Scoped strictly to ONE `r2Key` so neither Managed Containers nor Self-Hosted Agents
 * ever receive raw R2/Registry credentials or access to other tenants' objects.
 */
export async function signR2DownloadUrl(params: {
  baseUrl: string;
  r2Key: string;
  ttlSec?: number;
  secret?: string;
}): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + (params.ttlSec ?? 600);
  const sig = await hmacHex(`${params.r2Key}:${exp}`, params.secret ?? DEFAULT_DEV_SECRET);
  const url = new URL("/v1/r2/signed", params.baseUrl);
  url.searchParams.set("key", params.r2Key);
  url.searchParams.set("exp", String(exp));
  url.searchParams.set("sig", sig);
  return url.toString();
}

export async function verifyR2DownloadSignature(params: {
  r2Key: string;
  exp: number;
  sig: string;
  secret?: string;
}): Promise<boolean> {
  if (!Number.isFinite(params.exp) || params.exp * 1000 < Date.now()) {
    return false;
  }
  const expected = await hmacHex(`${params.r2Key}:${params.exp}`, params.secret ?? DEFAULT_DEV_SECRET);
  if (expected.length !== params.sig.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ params.sig.charCodeAt(i);
  }
  return diff === 0;
}

async function hmacHex(data: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

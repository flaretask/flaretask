const VAULT_KDF_CONTEXT_V2 = "flaretask:secrets-vault:aes-256-gcm:v2";
const R2_SIGN_CONTEXT_V1 = "r2-download";

function requireMasterSecret(secret?: string): string {
  const trimmed = secret?.trim();
  if (!trimmed) {
    throw new Error("JWT_SIGNING_SECRET is required for cryptographic operations");
  }
  return trimmed;
}

/**
 * Legacy v1 key derivation (direct SHA-256 of master secret), retained strictly
 * for decrypting pre-v2 `encrypted_secrets` rows without manual migration.
 */
async function deriveLegacyV1AesKey(masterSecret: string): Promise<CryptoKey> {
  const raw = new TextEncoder().encode(masterSecret);
  const hash = await crypto.subtle.digest("SHA-256", raw);
  return crypto.subtle.importKey("raw", hash, { name: "AES-GCM" }, false, ["decrypt"]);
}

/**
 * Domain-separated v2 AES-256-GCM key derivation using HMAC-SHA256PRF so the
 * vault encryption key is cryptographically independent of JWT and R2 HMAC keys.
 */
async function deriveDomainSeparatedAesKey(masterSecret: string): Promise<CryptoKey> {
  const prfKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(masterSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const derivedBits = await crypto.subtle.sign(
    "HMAC",
    prfKey,
    new TextEncoder().encode(VAULT_KDF_CONTEXT_V2)
  );
  return crypto.subtle.importKey("raw", derivedBits, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function encryptSecretValue(
  plaintext: string,
  masterSecret?: string
): Promise<{ ciphertextB64: string; ivB64: string }> {
  const secret = requireMasterSecret(masterSecret);
  const key = await deriveDomainSeparatedAesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(plaintext)
  );
  return {
    ciphertextB64: "v2:" + bytesToBase64(new Uint8Array(encrypted)),
    ivB64: bytesToBase64(iv),
  };
}

export async function decryptSecretValue(
  ciphertextB64: string,
  ivB64: string,
  masterSecret?: string,
  previousMasterSecret?: string
): Promise<string> {
  const primary = requireMasterSecret(masterSecret);
  const isV2 = ciphertextB64.startsWith("v2:");
  const rawCipherB64 = isV2 ? ciphertextB64.slice(3) : ciphertextB64;
  const ciphertext = base64ToBytes(rawCipherB64);
  const iv = base64ToBytes(ivB64);

  const candidates = [primary];
  if (previousMasterSecret?.trim() && previousMasterSecret.trim() !== primary) {
    candidates.push(previousMasterSecret.trim());
  }

  let lastErr: unknown;
  for (const candidate of candidates) {
    try {
      const key = isV2
        ? await deriveDomainSeparatedAesKey(candidate)
        : await deriveLegacyV1AesKey(candidate);
      const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
      return new TextDecoder().decode(decrypted);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("Failed to decrypt secret value");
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
  const secret = requireMasterSecret(params.secret);
  const exp = Math.floor(Date.now() / 1000) + (params.ttlSec ?? 600);
  const sig = await hmacHex(`${R2_SIGN_CONTEXT_V1}:${params.r2Key}:${exp}`, secret);
  const url = new URL("/v1/r2/signed", params.baseUrl);
  url.searchParams.set("key", params.r2Key);
  url.searchParams.set("exp", String(exp));
  url.searchParams.set("sig", sig);
  return url.toString();
}

function constantTimeHexEqual(expected: string, actual: string): boolean {
  if (expected.length !== actual.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ actual.charCodeAt(i);
  }
  return diff === 0;
}

export async function verifyR2DownloadSignature(params: {
  r2Key: string;
  exp: number;
  sig: string;
  secret?: string;
  previousSecret?: string;
}): Promise<boolean> {
  if (!params.secret?.trim()) return false;
  if (!Number.isFinite(params.exp) || params.exp * 1000 < Date.now()) {
    return false;
  }
  const secrets = [params.secret.trim()];
  if (params.previousSecret?.trim() && params.previousSecret.trim() !== secrets[0]) {
    secrets.push(params.previousSecret.trim());
  }
  for (const s of secrets) {
    const expectedV1Ctx = await hmacHex(`${R2_SIGN_CONTEXT_V1}:${params.r2Key}:${params.exp}`, s);
    if (constantTimeHexEqual(expectedV1Ctx, params.sig)) return true;
    // Accept pre-rotation legacy signature format during rolling upgrades
    const expectedLegacy = await hmacHex(`${params.r2Key}:${params.exp}`, s);
    if (constantTimeHexEqual(expectedLegacy, params.sig)) return true;
  }
  return false;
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

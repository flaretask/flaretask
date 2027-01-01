import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

/**
 * Deterministic, cross-platform (Windows/Linux/macOS, amd64/arm64) content-addressed
 * bundle archive format (gzip-compressed length-prefixed manifest + file payloads).
 *
 * Advantages over shelling out to `tar`:
 * - Zero OS binary or path-separator differences (POSIX normalized relative paths)
 * - 100% deterministic SHA-256 across machines (sorted entries, fixed mtime/headers)
 * - Built-in path-traversal rejection (`..` or absolute paths fail extraction)
 */
interface ArchiveHeader {
  format: "tp-bundle-v1";
  entries: Array<{
    path: string;
    size: number;
    mode: number;
  }>;
}

const MAGIC = Buffer.from("TPB1", "ascii");

export interface PackedArchive {
  buffer: Buffer;
  sha256: string;
  sizeBytes: number;
  fileCount: number;
}

export function packDirectoryToArchive(rootDir: string): PackedArchive {
  const absRoot = path.resolve(rootDir);
  const files = collectFilesSorted(absRoot, absRoot);

  const entries: ArchiveHeader["entries"] = [];
  const fileBuffers: Buffer[] = [];

  for (const rel of files) {
    const abs = path.join(absRoot, rel);
    const data = fs.readFileSync(abs);
    entries.push({ path: rel, size: data.byteLength, mode: 0o644 });
    fileBuffers.push(data);
  }

  const headerBuf = Buffer.from(
    JSON.stringify({ format: "tp-bundle-v1", entries } satisfies ArchiveHeader),
    "utf8"
  );
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(headerBuf.byteLength, 0);

  const raw = Buffer.concat([MAGIC, lenBuf, headerBuf, ...fileBuffers]);
  const compressed = zlib.gzipSync(raw, { level: 6, mtime: 0 } as zlib.ZlibOptions);
  const sha256 = crypto.createHash("sha256").update(compressed).digest("hex");

  return {
    buffer: compressed,
    sha256,
    sizeBytes: compressed.byteLength,
    fileCount: entries.length,
  };
}

export function extractArchiveToDirectory(
  archiveBuffer: Buffer | Uint8Array,
  targetDir: string,
  expectedSha256?: string
): { extractedFiles: string[]; sha256: string } {
  const buf = Buffer.isBuffer(archiveBuffer) ? archiveBuffer : Buffer.from(archiveBuffer);
  const actualSha256 = crypto.createHash("sha256").update(buf).digest("hex");

  if (expectedSha256 && actualSha256 !== expectedSha256.toLowerCase()) {
    throw new Error(
      `Bundle SHA-256 verification failed: expected ${expectedSha256}, got ${actualSha256}`
    );
  }

  const raw = zlib.gunzipSync(buf);
  if (raw.byteLength < 8 || !raw.subarray(0, 4).equals(MAGIC)) {
    throw new Error("Invalid FlareTask bundle archive magic header");
  }

  const headerLen = raw.readUInt32BE(4);
  const headerStart = 8;
  const headerEnd = headerStart + headerLen;
  if (headerEnd > raw.byteLength) {
    throw new Error("Corrupted archive header length");
  }

  const header = JSON.parse(raw.subarray(headerStart, headerEnd).toString("utf8")) as ArchiveHeader;
  if (header.format !== "tp-bundle-v1" || !Array.isArray(header.entries)) {
    throw new Error(`Unsupported archive format: ${String(header.format)}`);
  }

  const absTarget = path.resolve(targetDir);
  fs.mkdirSync(absTarget, { recursive: true });

  let offset = headerEnd;
  const extractedFiles: string[] = [];

  for (const entry of header.entries) {
    if (
      !entry.path ||
      entry.path.startsWith("/") ||
      entry.path.includes("..") ||
      entry.path.includes("\\")
    ) {
      throw new Error(`Unsafe archive path rejected: ${entry.path}`);
    }
    const end = offset + entry.size;
    if (end > raw.byteLength) {
      throw new Error(`Truncated archive entry: ${entry.path}`);
    }
    const dest = path.resolve(absTarget, entry.path);
    if (!dest.startsWith(absTarget + path.sep) && dest !== absTarget) {
      throw new Error(`Path traversal rejected: ${entry.path}`);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, raw.subarray(offset, end));
    extractedFiles.push(entry.path);
    offset = end;
  }

  return { extractedFiles, sha256: actualSha256 };
}

function collectFilesSorted(root: string, dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesSorted(root, full));
    } else if (entry.isFile()) {
      out.push(path.relative(root, full).split(path.sep).join("/"));
    }
  }
  return out.sort();
}

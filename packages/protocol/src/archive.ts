import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

/**
 * Deterministic, cross-platform (Windows/Linux/macOS, amd64/arm64) content-addressed
 * POSIX ustar `.tar.gz` archive implementation (with GNU `@LongLink` support for >100-byte
 * deep `node_modules/.pnpm/...` paths and backward-compatible reader for legacy `TPB1` archives).
 *
 * Advantages:
 * - Standard `.tar.gz` inspectable by `tar -tzf` / `tar -xzf` anywhere
 * - Zero OS binary dependency and 100% deterministic SHA-256 across Windows/macOS/Linux
 *   (sorted entries, normalized POSIX paths, mtime=0, uid=0, gid=0, gzip mtime=0)
 * - Strict path-traversal and unsafe entry type rejection (`..`, absolute paths, symlinks/devices)
 */
interface LegacyArchiveHeader {
  format: "tp-bundle-v1";
  entries: Array<{
    path: string;
    size: number;
    mode: number;
  }>;
}

const LEGACY_MAGIC = Buffer.from("TPB1", "ascii");
const TAR_BLOCK = 512;

export interface PackedArchive {
  buffer: Buffer;
  sha256: string;
  sizeBytes: number;
  fileCount: number;
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const oct = Math.max(0, Math.trunc(value)).toString(8);
  const padded = oct.padStart(length - 1, "0") + "\0";
  buf.write(padded.slice(-length), offset, length, "ascii");
}

function createTarHeader(params: {
  name: string;
  prefix?: string;
  size: number;
  mode: number;
  typeflag: string;
}): Buffer {
  const header = Buffer.alloc(TAR_BLOCK, 0);
  header.write(params.name, 0, Math.min(100, Buffer.byteLength(params.name)), "utf8");
  writeOctal(header, 100, 8, params.mode & 0o7777);
  writeOctal(header, 108, 8, 0); // uid = 0
  writeOctal(header, 116, 8, 0); // gid = 0
  writeOctal(header, 124, 12, params.size);
  writeOctal(header, 136, 12, 0); // mtime = 0 for deterministic SHA-256
  header.fill(0x20, 148, 156); // spaces for checksum calculation
  header.write(params.typeflag, 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  if (params.prefix) {
    header.write(params.prefix, 345, Math.min(155, Buffer.byteLength(params.prefix)), "utf8");
  }

  let sum = 0;
  for (let i = 0; i < TAR_BLOCK; i++) {
    sum += header[i]!;
  }
  const chk = sum.toString(8).padStart(6, "0") + "\0 ";
  header.write(chk, 148, 8, "ascii");
  return header;
}

function splitUstarPath(posixPath: string): { name: string; prefix: string } | null {
  if (Buffer.byteLength(posixPath, "utf8") <= 100) {
    return { name: posixPath, prefix: "" };
  }
  const slashIdx = posixPath.lastIndexOf("/");
  if (slashIdx <= 0) return null;
  // Find a split point so prefix <= 155 bytes and name <= 100 bytes
  for (let i = 0; i < posixPath.length; i++) {
    if (posixPath[i] !== "/") continue;
    const prefix = posixPath.slice(0, i);
    const name = posixPath.slice(i + 1);
    if (
      prefix.length > 0 &&
      name.length > 0 &&
      Buffer.byteLength(prefix, "utf8") <= 155 &&
      Buffer.byteLength(name, "utf8") <= 100
    ) {
      return { name, prefix };
    }
  }
  return null;
}

function padBlockRemainder(byteLength: number): Buffer | null {
  const rem = byteLength % TAR_BLOCK;
  return rem === 0 ? null : Buffer.alloc(TAR_BLOCK - rem, 0);
}

export function packDirectoryToArchive(rootDir: string): PackedArchive {
  const absRoot = path.resolve(rootDir);
  const files = collectFilesSorted(absRoot, absRoot);
  const chunks: Buffer[] = [];

  for (const rel of files) {
    const abs = path.join(absRoot, rel);
    const data = fs.readFileSync(abs);
    const split = splitUstarPath(rel);

    if (split) {
      chunks.push(
        createTarHeader({
          name: split.name,
          prefix: split.prefix,
          size: data.byteLength,
          mode: 0o644,
          typeflag: "0",
        })
      );
    } else {
      // GNU @LongLink entry for arbitrarily deep paths (>255 bytes, common in pnpm virtual stores)
      const longPathBytes = Buffer.from(rel + "\0", "utf8");
      chunks.push(
        createTarHeader({
          name: "././@LongLink",
          size: longPathBytes.byteLength,
          mode: 0o644,
          typeflag: "L",
        })
      );
      chunks.push(longPathBytes);
      const padLong = padBlockRemainder(longPathBytes.byteLength);
      if (padLong) chunks.push(padLong);

      chunks.push(
        createTarHeader({
          name: rel.slice(0, 99),
          size: data.byteLength,
          mode: 0o644,
          typeflag: "0",
        })
      );
    }

    if (data.byteLength > 0) {
      chunks.push(data);
      const pad = padBlockRemainder(data.byteLength);
      if (pad) chunks.push(pad);
    }
  }

  // Two 512-byte zero blocks mark end of POSIX tar archive
  chunks.push(Buffer.alloc(TAR_BLOCK * 2, 0));

  const rawTar = Buffer.concat(chunks);
  const compressed = zlib.gzipSync(rawTar, { level: 6, mtime: 0 } as zlib.ZlibOptions);
  const sha256 = crypto.createHash("sha256").update(compressed).digest("hex");

  return {
    buffer: compressed,
    sha256,
    sizeBytes: compressed.byteLength,
    fileCount: files.length,
  };
}

function assertSafeRelativeEntryPath(entryPath: string, absTarget: string): string {
  if (
    !entryPath ||
    entryPath.startsWith("/") ||
    entryPath.includes("\\") ||
    entryPath.split("/").some((seg) => seg === ".." || seg === "")
  ) {
    if (entryPath.includes("..") || entryPath.startsWith("/") || entryPath.includes("\\") || !entryPath) {
      throw new Error(`Unsafe archive path rejected: ${entryPath}`);
    }
  }
  const normalized = entryPath.replace(/^(?:\.\/)+/, "");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.includes("\\") ||
    normalized.split("/").some((seg) => seg === ".." || seg === ".")
  ) {
    throw new Error(`Unsafe archive path rejected: ${entryPath}`);
  }
  const dest = path.resolve(absTarget, normalized);
  if (!dest.startsWith(absTarget + path.sep) && dest !== absTarget) {
    throw new Error(`Path traversal rejected: ${entryPath}`);
  }
  return dest;
}

function readNullTerminated(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const zero = slice.indexOf(0);
  return (zero === -1 ? slice : slice.subarray(0, zero)).toString("utf8");
}

function parseOctal(buf: Buffer, start: number, len: number): number {
  const str = readNullTerminated(buf, start, len).trim();
  if (!str) return 0;
  if (!/^[0-7]+$/.test(str)) {
    throw new Error(`Invalid tar octal header field: "${str}"`);
  }
  return Number.parseInt(str, 8);
}

function isZeroBlock(buf: Buffer, offset: number): boolean {
  for (let i = offset; i < offset + TAR_BLOCK; i++) {
    if (buf[i] !== 0) return false;
  }
  return true;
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
  const absTarget = path.resolve(targetDir);
  fs.mkdirSync(absTarget, { recursive: true });

  // Backward compatibility: support pre-v0.3.1 `TPB1` length-prefixed archives seamlessly
  if (raw.byteLength >= 8 && raw.subarray(0, 4).equals(LEGACY_MAGIC)) {
    const headerLen = raw.readUInt32BE(4);
    const headerStart = 8;
    const headerEnd = headerStart + headerLen;
    if (headerEnd > raw.byteLength) {
      throw new Error("Corrupted archive header length");
    }
    const header = JSON.parse(raw.subarray(headerStart, headerEnd).toString("utf8")) as LegacyArchiveHeader;
    if (header.format !== "tp-bundle-v1" || !Array.isArray(header.entries)) {
      throw new Error(`Unsupported archive format: ${String(header.format)}`);
    }
    let offset = headerEnd;
    const extractedFiles: string[] = [];
    for (const entry of header.entries) {
      const dest = assertSafeRelativeEntryPath(entry.path, absTarget);
      const end = offset + entry.size;
      if (end > raw.byteLength) {
        throw new Error(`Truncated archive entry: ${entry.path}`);
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, raw.subarray(offset, end));
      extractedFiles.push(entry.path);
      offset = end;
    }
    return { extractedFiles, sha256: actualSha256 };
  }

  // Standard POSIX ustar + GNU @LongLink tar extraction
  if (raw.byteLength < TAR_BLOCK || raw.byteLength % TAR_BLOCK !== 0) {
    throw new Error("Invalid FlareTask tar archive layout");
  }

  let offset = 0;
  let nextLongName: string | null = null;
  const extractedFiles: string[] = [];

  while (offset + TAR_BLOCK <= raw.byteLength) {
    if (isZeroBlock(raw, offset)) {
      break;
    }

    const header = raw.subarray(offset, offset + TAR_BLOCK);
    const magic = readNullTerminated(header, 257, 6).trim();
    if (magic !== "ustar") {
      throw new Error("Invalid FlareTask tar ustar header");
    }

    const nameField = readNullTerminated(header, 0, 100);
    const prefixField = readNullTerminated(header, 345, 155);
    const size = parseOctal(header, 124, 12);
    const typeChar = header[156] === 0 ? "0" : String.fromCharCode(header[156]!);

    offset += TAR_BLOCK;
    const dataEnd = offset + size;
    if (dataEnd > raw.byteLength) {
      throw new Error(`Truncated tar entry: ${nameField}`);
    }
    const alignedAdvance = Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;

    if (typeChar === "L") {
      nextLongName = readNullTerminated(raw, offset, size);
      offset += alignedAdvance;
      continue;
    }

    const fullPath = (
      nextLongName ?? (prefixField ? `${prefixField}/${nameField}` : nameField)
    ).replace(/^(?:\.\/)+/, "");
    nextLongName = null;

    if (typeChar === "5") {
      if (fullPath) {
        const dirDest = assertSafeRelativeEntryPath(fullPath.replace(/\/+$/, ""), absTarget);
        fs.mkdirSync(dirDest, { recursive: true });
      }
      offset += alignedAdvance;
      continue;
    }

    if (typeChar === "x" || typeChar === "g") {
      // Ignore optional PAX extended metadata headers if packed by external tar tools
      offset += alignedAdvance;
      continue;
    }

    if (typeChar !== "0") {
      // Refuse symlinks ('2'), hardlinks ('1'), character/block devices ('3'/'4'), FIFOs ('6')
      throw new Error(`Unsupported or unsafe tar entry type "${typeChar}" for ${fullPath}`);
    }

    const dest = assertSafeRelativeEntryPath(fullPath, absTarget);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, raw.subarray(offset, dataEnd));
    extractedFiles.push(fullPath);
    offset += alignedAdvance;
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

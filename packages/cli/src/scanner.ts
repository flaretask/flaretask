import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { findConfigFile } from "./config-loader.js";

export interface ForbiddenImportDiagnostic {
  file: string;
  specifier: string;
  reason: string;
}

export interface DiscoveredTaskFile {
  relativePath: string;
  taskIds: string[];
}

export interface ScanResult {
  projectRoot: string;
  /** Primary scanned directory (first entry of `workersDirs`, kept for backward compatibility). */
  workersDir: string;
  /** All scanned task directories (e.g. `["./src/trigger"]` or `["./workers"]`). */
  workersDirs: string[];
  taskFiles: DiscoveredTaskFile[];
  allTaskIds: string[];
  duplicateTaskIds: string[];
  /** SHA-256 over scanned task dirs + transitive local lib/workspace imports + includeFiles + task.config.* */
  codeHash: string;
  /** SHA-256 over lockfile (or package.json) + Node major version */
  depsHash: string;
  /** Combined content hash: unchanged on pure frontend edits -> 0s no-op deploy */
  taskContentHash: string;
  trackedSourceFiles: string[];
  diagnostics: ForbiddenImportDiagnostic[];
}

const FORBIDDEN_NEXT_MODULES: Record<string, string> = {
  "next/headers":
    "Request-scoped headers/cookies are unavailable in background tasks. Extract needed values in your Next.js server action/route and pass them in task input.",
  "next/cookies":
    "Request-scoped cookies are unavailable in background tasks. Pass needed values explicitly in task input.",
  "next/navigation": "Next.js navigation hooks/redirects cannot run in background tasks.",
  "next/cache":
    "Next.js runtime cache invalidation (revalidatePath/revalidateTag) only works inside the Next.js server process. Trigger a signed webhook back to Next.js instead.",
};

const IMPORT_RE =
  /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g;
const TASK_CALL_START_RE = /\b(?:workflow|schemaTask|schedules\.task|task)\b/g;

export interface ScanOptions {
  projectRoot: string;
  /** Multiple task directories (e.g. `["./src/trigger"]`). Takes precedence over `workersDir`. */
  dirs?: string[];
  /** Legacy single workers directory (defaults to `"workers"`). */
  workersDir?: string;
  includeFiles?: string[];
  /** Omit an untouched example from the entry points, never from transitive imports. */
  excludeEntry?: string;
  nodeMajor?: string;
}

/**
 * Extracts task IDs from `task({ id: "..." })` / `schemaTask<...>({ id: "..." })` / `workflow<...>({ id: "..." })`,
 * handling arbitrarily nested TypeScript generic `<...>` and parentheses `(...)` cleanly.
 */
export function extractTaskIdsFromSource(source: string): string[] {
  const cleaned = stripComments(source);
  const ids: string[] = [];
  for (const match of cleaned.matchAll(TASK_CALL_START_RE)) {
    let idx = (match.index ?? 0) + match[0].length;
    while (idx < cleaned.length && /\s/.test(cleaned[idx]!)) idx++;

    // Skip balanced TypeScript generic parameter `<...>` even if it contains `() => void` or nested `<>`
    if (cleaned[idx] === "<") {
      let depth = 0;
      while (idx < cleaned.length) {
        const ch = cleaned[idx]!;
        if (ch === "<") depth++;
        else if (ch === ">") {
          // Ignore `=>` arrow inside generic function types like `<{ fn: () => void }>`
          if (cleaned[idx - 1] !== "=") {
            depth--;
            if (depth === 0) {
              idx++;
              break;
            }
          }
        }
        idx++;
      }
      while (idx < cleaned.length && /\s/.test(cleaned[idx]!)) idx++;
    }

    if (cleaned[idx] !== "(") continue;
    idx++;
    while (idx < cleaned.length && /\s/.test(cleaned[idx]!)) idx++;
    if (cleaned[idx] !== "{") continue;

    // Extract balanced `{ ... }` options object literal
    let braceDepth = 0;
    const objStart = idx;
    let objEnd = -1;
    let inQuote: string | null = null;
    for (let i = objStart; i < cleaned.length; i++) {
      const ch = cleaned[i]!;
      if (inQuote) {
        if (ch === "\\") {
          i++;
          continue;
        }
        if (ch === inQuote) inQuote = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        inQuote = ch;
        continue;
      }
      if (ch === "{") braceDepth++;
      else if (ch === "}") {
        braceDepth--;
        if (braceDepth === 0) {
          objEnd = i + 1;
          break;
        }
      }
    }

    const objBody = objEnd > objStart ? cleaned.slice(objStart + 1, objEnd - 1) : cleaned.slice(objStart + 1, objStart + 800);
    // Find top-level `id: "..."` property inside options object
    const idMatch = /(?:^|[,{\s])\bid\s*:\s*(['"`])([^'"`]+)\1/.exec(objBody);
    if (idMatch?.[2]) {
      ids.push(idMatch[2]);
    }
  }
  return ids;
}

function stripComments(src: string): string {
  let out = "";
  let i = 0;
  let quote: string | null = null;
  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < src.length) {
        out += src[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function computeCodeHashForFiles(
  projectRoot: string,
  absFiles: Iterable<string>
): { trackedSourceFiles: string[]; codeHash: string } {
  const unique = new Set<string>();
  for (const f of absFiles) {
    if (fs.existsSync(f) && fs.statSync(f).isFile()) {
      unique.add(path.resolve(f));
    }
  }
  const items = [...unique]
    .map((f) => ({ abs: f, rel: toPosix(path.relative(projectRoot, f)) }))
    .sort((a, b) => a.rel.localeCompare(b.rel));

  const codeHasher = crypto.createHash("sha256");
  for (const item of items) {
    codeHasher.update(item.rel);
    codeHasher.update("\0");
    codeHasher.update(fs.readFileSync(item.abs));
    codeHasher.update("\0");
  }
  return {
    trackedSourceFiles: items.map((x) => x.rel),
    codeHash: codeHasher.digest("hex"),
  };
}

/**
 * Scans configured task directories (`workers/`, `src/trigger/`, etc.), skips test files,
 * resolves transitive local imports (including `tsconfig` `extends` / `baseUrl` / `paths`
 * AND local monorepo workspace symlinked packages like `@repo/db`), flags Next.js
 * request-bound imports, and computes deterministic `codeHash`, `depsHash`, and `taskContentHash`.
 */
export function scanProjectTasks(options: ScanOptions): ScanResult {
  const projectRoot = path.resolve(options.projectRoot);
  const rawDirs =
    options.dirs && options.dirs.length > 0
      ? options.dirs
      : [options.workersDir ?? "workers"];
  const workersDirs = rawDirs.map((d) => path.resolve(projectRoot, d));
  const nodeMajor = options.nodeMajor ?? process.versions.node.split(".")[0] ?? "22";

  for (const dir of workersDirs) {
    if (!fs.existsSync(dir)) {
      throw new Error(`Workers directory not found: ${dir}`);
    }
  }

  const tsconfigRes = loadTsconfigResolution(projectRoot);
  const workerFilesSet = new Set<string>();
  for (const dir of workersDirs) {
    for (const f of walkSourceFiles(dir)) {
      if (toPosix(path.relative(projectRoot, f)) !== options.excludeEntry) workerFilesSet.add(f);
    }
  }
  const workerFiles = [...workerFilesSet].sort();

  const taskFiles: DiscoveredTaskFile[] = [];
  const taskIdCounts = new Map<string, number>();

  for (const absFile of workerFiles) {
    const content = fs.readFileSync(absFile, "utf8");
    const ids = extractTaskIdsFromSource(content);
    for (const id of ids) {
      taskIdCounts.set(id, (taskIdCounts.get(id) ?? 0) + 1);
    }
    taskFiles.push({
      relativePath: toPosix(path.relative(projectRoot, absFile)),
      taskIds: ids,
    });
  }

  const duplicateTaskIds = [...taskIdCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([id]) => id);

  // BFS transitive local & workspace dependency graph starting from all worker files
  const visited = new Set<string>();
  const queue = [...workerFiles];
  const diagnostics: ForbiddenImportDiagnostic[] = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);

    const content = fs.readFileSync(current, "utf8");
    const cleaned = stripComments(content);
    const relCurrent = toPosix(path.relative(projectRoot, current));

    for (const match of cleaned.matchAll(IMPORT_RE)) {
      const spec = match[1] ?? match[2] ?? match[3];
      if (!spec) continue;

      const forbiddenReason = FORBIDDEN_NEXT_MODULES[spec];
      if (forbiddenReason) {
        diagnostics.push({
          file: relCurrent,
          specifier: spec,
          reason: forbiddenReason,
        });
        continue;
      }

      const resolved = resolveLocalOrWorkspaceImport(projectRoot, current, spec, tsconfigRes);
      if (resolved && !visited.has(resolved)) {
        queue.push(resolved);
      }
    }
  }

  // Include explicit runtime assets (templates, fonts, schemas) and task.config.*
  for (const extra of options.includeFiles ?? []) {
    const absExtra = path.resolve(projectRoot, extra);
    if (fs.existsSync(absExtra) && fs.statSync(absExtra).isFile()) {
      visited.add(absExtra);
    }
  }
  const configFile = findConfigFile(projectRoot);
  if (configFile) {
    visited.add(configFile);
  }

  const { trackedSourceFiles, codeHash } = computeCodeHashForFiles(projectRoot, visited);

  const depsHasher = crypto.createHash("sha256");
  depsHasher.update(`node:${nodeMajor}\0`);
  const lockCandidates = [
    "pnpm-lock.yaml",
    "package-lock.json",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
    "package.json",
  ];
  let foundLock = false;
  let searchDir = projectRoot;
  while (!foundLock) {
    for (const candidate of lockCandidates) {
      // Only fall back to package.json on projectRoot itself if no lockfile exists higher in a monorepo
      if (candidate === "package.json" && searchDir !== projectRoot) continue;
      const abs = path.join(searchDir, candidate);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        if (candidate === "package.json") {
          // Check parent directories for a workspace lockfile first
          const parentLock = findAncestorLockfile(path.dirname(searchDir));
          if (parentLock) {
            depsHasher.update(path.basename(parentLock));
            depsHasher.update("\0");
            depsHasher.update(fs.readFileSync(parentLock));
            foundLock = true;
            break;
          }
        }
        depsHasher.update(candidate);
        depsHasher.update("\0");
        depsHasher.update(fs.readFileSync(abs));
        foundLock = true;
        break;
      }
    }
    if (foundLock) break;
    const parent = path.dirname(searchDir);
    if (parent === searchDir) break;
    searchDir = parent;
  }
  const depsHash = depsHasher.digest("hex");

  const taskContentHash = crypto
    .createHash("sha256")
    .update(`v2:${depsHash}:${codeHash}`)
    .digest("hex");

  return {
    projectRoot,
    workersDir: workersDirs[0]!,
    workersDirs,
    taskFiles,
    allTaskIds: [...taskIdCounts.keys()].sort(),
    duplicateTaskIds,
    codeHash,
    depsHash,
    taskContentHash,
    trackedSourceFiles,
    diagnostics,
  };
}

function findAncestorLockfile(startDir: string): string | null {
  let current = path.resolve(startDir);
  const locks = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "bun.lockb"];
  while (true) {
    for (const l of locks) {
      const candidate = path.join(current, l);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function isTestFileName(name: string): boolean {
  return /\.(test|spec)\.(ts|tsx|mts|cts|js|mjs|cjs)$/i.test(name);
}

function walkSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkSourceFiles(full));
    } else if (
      /\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry.name) &&
      !entry.name.endsWith(".d.ts") &&
      !isTestFileName(entry.name)
    ) {
      results.push(full);
    }
  }
  return results.sort();
}

interface TsconfigResolution {
  baseUrlDir: string | null;
  paths: Array<{ pattern: string; targets: string[]; baseDir: string }>;
}

function parseJsonc(raw: string): Record<string, unknown> | null {
  try {
    const noComments = stripComments(raw).replace(/,\s*([}\]])/g, "$1");
    const parsed = JSON.parse(noComments);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function resolveExtendsFile(fromDir: string, extendsSpec: string): string | null {
  const candidates = extendsSpec.startsWith(".") || path.isAbsolute(extendsSpec)
    ? [
        path.resolve(fromDir, extendsSpec),
        path.resolve(fromDir, `${extendsSpec}.json`),
        path.resolve(fromDir, extendsSpec, "tsconfig.json"),
      ]
    : [];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

function loadTsconfigResolution(projectRoot: string): TsconfigResolution {
  const rootTsconfig = path.join(projectRoot, "tsconfig.json");
  if (!fs.existsSync(rootTsconfig)) return { baseUrlDir: null, paths: [] };

  const chain: Array<{ file: string; json: Record<string, unknown> }> = [];
  const seen = new Set<string>();
  let currentFile: string | null = rootTsconfig;

  while (currentFile && !seen.has(currentFile)) {
    seen.add(currentFile);
    const parsed = parseJsonc(fs.readFileSync(currentFile, "utf8"));
    if (!parsed) break;
    chain.unshift({ file: currentFile, json: parsed });
    const ext = parsed.extends;
    if (typeof ext === "string") {
      currentFile = resolveExtendsFile(path.dirname(currentFile), ext);
    } else if (Array.isArray(ext) && typeof ext[ext.length - 1] === "string") {
      currentFile = resolveExtendsFile(path.dirname(currentFile), ext[ext.length - 1] as string);
    } else {
      currentFile = null;
    }
  }

  let baseUrlDir: string | null = null;
  const mergedPaths = new Map<string, { pattern: string; targets: string[]; baseDir: string }>();

  for (const { file, json } of chain) {
    const dir = path.dirname(file);
    const co = json.compilerOptions as { baseUrl?: string; paths?: Record<string, string[]> } | undefined;
    if (typeof co?.baseUrl === "string") {
      baseUrlDir = path.resolve(dir, co.baseUrl);
    }
    if (co?.paths && typeof co.paths === "object") {
      const effectiveBase = baseUrlDir ?? dir;
      for (const [pattern, targets] of Object.entries(co.paths)) {
        if (Array.isArray(targets) && targets.length > 0) {
          mergedPaths.set(pattern, {
            pattern,
            targets: targets.filter((t): t is string => typeof t === "string"),
            baseDir: effectiveBase,
          });
        }
      }
    }
  }

  return { baseUrlDir, paths: [...mergedPaths.values()] };
}

function probeFileCandidates(candidateBase: string): string | null {
  const stripped = candidateBase.replace(/\.(?:m?js|cjs)$/, "");
  const probes = [
    candidateBase,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.mts`,
    `${stripped}.cts`,
    `${stripped}.js`,
    `${stripped}.mjs`,
    `${stripped}.cjs`,
    `${candidateBase}.json`,
    path.join(stripped, "index.ts"),
    path.join(stripped, "index.tsx"),
    path.join(stripped, "index.mts"),
    path.join(stripped, "index.js"),
    path.join(stripped, "index.mjs"),
  ];
  for (const probe of probes) {
    if (fs.existsSync(probe) && fs.statSync(probe).isFile()) {
      return probe;
    }
  }
  return null;
}

function extractExportTarget(expVal: unknown): string | null {
  if (typeof expVal === "string") return expVal;
  if (expVal && typeof expVal === "object") {
    const rec = expVal as Record<string, unknown>;
    for (const key of ["source", "import", "module", "node", "default", "require"]) {
      if (rec[key] !== undefined) {
        const nested = extractExportTarget(rec[key]);
        if (nested && !nested.endsWith(".d.ts")) return nested;
      }
    }
  }
  return null;
}

function resolveWorkspacePackageImport(fromFile: string, spec: string): string | null {
  if (spec.startsWith("node:") || spec.startsWith(".") || spec.startsWith("/")) return null;
  // Never track FlareTask's own SDK/protocol runtime packages as user source code
  if (spec === "@flaretask/sdk" || spec.startsWith("@flaretask/")) return null;

  const parts = spec.split("/");
  const pkgName = spec.startsWith("@") ? (parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null) : parts[0] ?? null;
  if (!pkgName) return null;
  const subpath = spec.slice(pkgName.length).replace(/^\/+/, "");

  let current = path.dirname(path.resolve(fromFile));
  while (true) {
    const nmCandidate = path.join(current, "node_modules", ...pkgName.split("/"));
    if (fs.existsSync(nmCandidate)) {
      let realPkgDir: string;
      try {
        realPkgDir = fs.realpathSync(nmCandidate);
      } catch {
        return null;
      }
      // If realpath lives OUTSIDE `node_modules`, it is a local monorepo workspace package!
      const normalizedReal = toPosix(realPkgDir);
      if (!normalizedReal.includes("/node_modules/")) {
        if (subpath) {
          const directSub = probeFileCandidates(path.join(realPkgDir, subpath));
          if (directSub) return directSub;
        }
        const pkgJsonFile = path.join(realPkgDir, "package.json");
        if (fs.existsSync(pkgJsonFile)) {
          try {
            const pkg = JSON.parse(fs.readFileSync(pkgJsonFile, "utf8")) as {
              exports?: unknown;
              module?: string;
              main?: string;
              source?: string;
            };
            const expKey = subpath ? `./${subpath}` : ".";
            if (pkg.exports && typeof pkg.exports === "object") {
              const expObj = pkg.exports as Record<string, unknown>;
              const rawTarget = expObj[expKey] ?? (!subpath ? pkg.exports : undefined);
              const targetRel = extractExportTarget(rawTarget);
              if (targetRel) {
                // If workspace package exports `./dist/index.js`, also check `./src/index.ts` first so unbuilt edits hash accurately!
                const srcMirror = targetRel.replace(/^\.?\/?dist\//, "src/");
                const foundSrc = probeFileCandidates(path.resolve(realPkgDir, srcMirror));
                if (foundSrc) return foundSrc;
                const foundDist = probeFileCandidates(path.resolve(realPkgDir, targetRel));
                if (foundDist) return foundDist;
              }
            }
            if (!subpath) {
              for (const field of [pkg.source, pkg.module, pkg.main, "src/index.ts", "index.ts"]) {
                if (typeof field === "string") {
                  const srcMirror = field.replace(/^\.?\/?dist\//, "src/");
                  const found =
                    probeFileCandidates(path.resolve(realPkgDir, srcMirror)) ??
                    probeFileCandidates(path.resolve(realPkgDir, field));
                  if (found) return found;
                }
              }
            }
          } catch {
            // ignore invalid workspace package.json
          }
        }
      }
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function resolveLocalOrWorkspaceImport(
  projectRoot: string,
  fromFile: string,
  spec: string,
  tsconfig: TsconfigResolution
): string | null {
  if (spec.startsWith("./") || spec.startsWith("../")) {
    return probeFileCandidates(path.resolve(path.dirname(fromFile), spec));
  }

  for (const entry of tsconfig.paths) {
    const hasWildcard = entry.pattern.endsWith("*");
    const prefix = hasWildcard ? entry.pattern.slice(0, -1) : entry.pattern;
    if (hasWildcard ? spec.startsWith(prefix) : spec === prefix) {
      const rest = hasWildcard ? spec.slice(prefix.length) : "";
      for (const targetPattern of entry.targets) {
        const targetPrefix = targetPattern.endsWith("*") ? targetPattern.slice(0, -1) : targetPattern;
        const candidateBase = path.resolve(entry.baseDir, targetPrefix, rest);
        // Ignore tsconfig paths mapped directly to node_modules or dist bundles outside user source
        if (toPosix(candidateBase).includes("/node_modules/")) continue;
        const hit = probeFileCandidates(candidateBase);
        if (hit && hit.startsWith(projectRoot)) return hit;
        if (hit && !toPosix(hit).includes("/packages/sdk/dist/")) return hit;
      }
    }
  }

  if (tsconfig.baseUrlDir && !spec.startsWith("node:")) {
    const baseCandidate = path.resolve(tsconfig.baseUrlDir, spec);
    if (!toPosix(baseCandidate).includes("/node_modules/")) {
      const hit = probeFileCandidates(baseCandidate);
      if (hit) return hit;
    }
  }

  return resolveWorkspacePackageImport(fromFile, spec);
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

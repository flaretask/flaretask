import {
  parseDurationSec,
  type DurationInput,
  type MachinePreset,
  type RuntimeProfile,
  type TaskRuntimeOption,
} from "@flaretask/protocol";

export interface TaskRetryDefaults {
  maxAttempts?: number;
  backoff?: "exponential" | "fixed";
  factor?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  /** Ergonomic alias for `initialDelayMs` */
  minTimeoutInMs?: number;
  /** Ergonomic alias for `maxDelayMs` */
  maxTimeoutInMs?: number;
  randomize?: boolean;
  disconnectGraceSec?: number;
}

export interface TaskPlatformBuildConfig {
  /** Native or prebuilt packages kept external from esbuild and shipped inside `depsBundle`. */
  external?: string[];
  /** Additional static asset files/globs copied into the code bundle. */
  includeFiles?: string[];
}

export interface TaskPlatformConfig {
  /** Project ID in Control Plane (optional; CLI flag/env overrides). */
  project?: string;
  /** Directories scanned for `task()`, `schemaTask()`, and `schedules.task()` definitions. */
  dirs?: string[];
  /** Default runtime profile (`"auto"`, `"worker"`, `"node24-slim"`, `"node22-slim"`, `"node22-media"`, `"node22-browser"`). */
  runtime?: TaskRuntimeOption;
  /** Container runtime used when `runtime: "auto"` routes a heavy/native task to a Container (defaults to `"node24-slim"`). */
  containerRuntime?: Exclude<RuntimeProfile, "worker">;
  /** Default compute tier (`lite`, `basic`, `standard-1`..`standard-4`). */
  machine?: MachinePreset;
  /** Default pool (`"cloudflare"` or `"self-hosted:<poolId>"`). */
  pool?: string;
  /** Default maximum task duration (seconds or duration string such as `"30m"`, `"3d"`). */
  maxDuration?: DurationInput;
  retries?: {
    enabledInDev?: boolean;
    default?: TaskRetryDefaults;
  };
  build?: TaskPlatformBuildConfig;
}

export interface NormalizedTaskPlatformConfig {
  project?: string;
  dirs: string[];
  runtime: TaskRuntimeOption;
  containerRuntime: Exclude<RuntimeProfile, "worker">;
  machine: MachinePreset;
  pool: string;
  maxDurationSec: number;
  retries: {
    enabledInDev: boolean;
    default: {
      maxAttempts: number;
      backoff: "exponential" | "fixed";
      factor: number;
      initialDelayMs: number;
      maxDelayMs: number;
      randomize: boolean;
      disconnectGraceSec: number;
    };
  };
  build: {
    external: string[];
    includeFiles: string[];
  };
}

/**
 * Defines project-level task build and execution defaults in `task.config.ts`.
 */
export function defineConfig(config: TaskPlatformConfig): TaskPlatformConfig {
  return config;
}

export function normalizePlatformConfig(
  config: TaskPlatformConfig = {}
): NormalizedTaskPlatformConfig {
  const retryDef = config.retries?.default ?? {};
  return {
    project: config.project,
    dirs: config.dirs && config.dirs.length > 0 ? config.dirs : ["./workers"],
    runtime: config.runtime ?? "node22-slim",
    containerRuntime: config.containerRuntime ?? "node24-slim",
    machine: config.machine ?? "basic",
    pool: config.pool ?? "cloudflare",
    maxDurationSec: config.maxDuration !== undefined ? parseDurationSec(config.maxDuration) : 300,
    retries: {
      enabledInDev: config.retries?.enabledInDev ?? true,
      default: {
        maxAttempts: retryDef.maxAttempts ?? 3,
        backoff: retryDef.backoff ?? "exponential",
        factor: retryDef.factor ?? 2,
        initialDelayMs: retryDef.initialDelayMs ?? retryDef.minTimeoutInMs ?? 2_000,
        maxDelayMs: retryDef.maxDelayMs ?? retryDef.maxTimeoutInMs ?? 120_000,
        randomize: retryDef.randomize ?? true,
        disconnectGraceSec: retryDef.disconnectGraceSec ?? 30,
      },
    },
    build: {
      external: config.build?.external ?? [],
      includeFiles: config.build?.includeFiles ?? [],
    },
  };
}

import type { TaskLogger } from "./context.js";
import { isAbortTaskRunError } from "./errors.js";
import { getTaskRuntime } from "./runtime-context.js";

function emitStandaloneLog(
  level: "debug" | "info" | "warn" | "error",
  message: string,
  meta?: Record<string, unknown>
): void {
  const line = JSON.stringify({
    ts: Date.now(),
    stream: "sdk",
    level,
    message,
    ...(meta ? { meta } : {}),
  });
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

/**
 * Global structured logger safe to import anywhere (including deep `lib/` helpers)
 * without manually threading `ctx`. Automatically attaches `runId`/`attemptId` and
 * ships entries to the run log stream when executing inside a task attempt.
 */
export const logger: TaskLogger = {
  debug(message, meta) {
    const rt = getTaskRuntime();
    if (rt) rt.logger.debug(message, meta);
    else emitStandaloneLog("debug", message, meta);
  },
  info(message, meta) {
    const rt = getTaskRuntime();
    if (rt) rt.logger.info(message, meta);
    else emitStandaloneLog("info", message, meta);
  },
  warn(message, meta) {
    const rt = getTaskRuntime();
    if (rt) rt.logger.warn(message, meta);
    else emitStandaloneLog("warn", message, meta);
  },
  error(message, meta) {
    const rt = getTaskRuntime();
    if (rt) rt.logger.error(message, meta);
    else emitStandaloneLog("error", message, meta);
  },
};

export interface WaitForOptions {
  ms?: number;
  milliseconds?: number;
  seconds?: number;
  minutes?: number;
  hours?: number;
  days?: number;
  signal?: AbortSignal;
}

export interface WaitUntilOptions {
  date: Date | string;
  signal?: AbortSignal;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  const clamped = Math.max(0, Math.round(ms));
  if (!Number.isSafeInteger(clamped)) return Promise.reject(new RangeError("Invalid wait duration"));
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error("Task execution aborted during wait")
    );
  }

  if (clamped === 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new Error("Task execution aborted during wait")
      );
    };
    // Larger delays overflow the signed 32-bit timeout accepted by JS runtimes.
    const sleep = (remaining: number) => {
      const chunk = Math.min(remaining, 2_147_483_647);
      timer = setTimeout(() => {
        if (remaining > chunk) return sleep(remaining - chunk);
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, chunk);
    };
    sleep(clamped);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Cooperative delay helpers (respect active task cancellation signals automatically).
 */
export const wait = {
  async for(options: WaitForOptions): Promise<void> {
    const totalMs =
      (options.ms ?? 0) +
      (options.milliseconds ?? 0) +
      (options.seconds ?? 0) * 1_000 +
      (options.minutes ?? 0) * 60_000 +
      (options.hours ?? 0) * 3_600_000 +
      (options.days ?? 0) * 86_400_000;

    const signal = options.signal ?? getTaskRuntime()?.signal;
    await sleepAbortable(totalMs, signal);
  },

  async until(options: WaitUntilOptions): Promise<void> {
    const targetMs =
      options.date instanceof Date ? options.date.getTime() : Date.parse(options.date);
    if (!Number.isFinite(targetMs)) {
      throw new Error(`Invalid date passed to wait.until(): ${String(options.date)}`);
    }
    const signal = options.signal ?? getTaskRuntime()?.signal;
    await sleepAbortable(targetMs - Date.now(), signal);
  },
};

export interface RetryOnThrowOptions {
  maxAttempts?: number;
  factor?: number;
  minTimeoutInMs?: number;
  maxTimeoutInMs?: number;
  randomize?: boolean;
  shouldRetry?: (error: unknown, attempt: number) => boolean;
  signal?: AbortSignal;
}

/**
 * In-task retry helper with exponential backoff & jitter.
 * Automatically short-circuits on `AbortTaskRunError` or task cancellation.
 */
export const retry = {
  async onThrow<T>(
    fn: (attempt: number) => Promise<T>,
    options: RetryOnThrowOptions = {}
  ): Promise<T> {
    const maxAttempts = options.maxAttempts ?? 3;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
      throw new RangeError("maxAttempts must be a positive integer");
    }
    const factor = Math.max(1, options.factor ?? 2);
    const minTimeoutInMs = Math.max(0, options.minTimeoutInMs ?? 1_000);
    const maxTimeoutInMs = Math.max(minTimeoutInMs, options.maxTimeoutInMs ?? 30_000);
    if (![factor, minTimeoutInMs, maxTimeoutInMs].every(Number.isFinite)) {
      throw new RangeError("Retry delays and factor must be finite");
    }
    const randomize = options.randomize ?? true;
    const signal = options.signal ?? getTaskRuntime()?.signal;

    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new Error("Task execution aborted before retry");
      }

      try {
        return await fn(attempt);
      } catch (err) {
        lastError = err;
        if (isAbortTaskRunError(err)) throw err;
        if (attempt >= maxAttempts) throw err;
        if (options.shouldRetry && !options.shouldRetry(err, attempt)) throw err;

        const rawDelay = Math.min(maxTimeoutInMs, minTimeoutInMs * Math.pow(factor, attempt - 1));
        const delayMs = randomize
          ? Math.round(rawDelay * (0.5 + Math.random() * 0.5))
          : Math.round(rawDelay);

        await sleepAbortable(delayMs, signal);
      }
    }

    throw lastError;
  },
};

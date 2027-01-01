import { afterEach, describe, expect, it, vi } from "vitest";
import { INLINE_PAYLOAD_LIMIT_BYTES, parseDurationMs, resolveDelayToEpochMs } from "@flaretask/protocol";
import {
  configure, createTasksClient, logger, queue, resetConfiguration, retry, runs,
  runWithTaskRuntime, task, tasks, wait,
} from "@flaretask/sdk";

const apiUrl = "https://example.invalid";
const runId = "run_s0_abcdefghijkl";
const otherId = "run_s0_mnopqrstuvwx";
const handle = { runId, status: "queued", releaseId: "rel_1", deduplicated: false };
const detail = {
  ...handle, projectId: "p", environment: "dev", taskId: "report", pool: "cloudflare",
  concurrencyKey: null, attemptCount: 1, maxAttempts: 3, createdAtMs: 1, updatedAtMs: 2,
  scheduledForMs: null, output: null, error: null,
};
const row = {
  run_id: runId, project_id: "p", environment: "dev", task_id: "report", release_id: "rel_1",
  pool: "cloudflare", status: "scheduled", created_at_ms: 1, updated_at_ms: 2,
  scheduled_for_ms: 42, tags_json: '["digest"]',
};

function client(fetchImpl: typeof fetch) {
  return createTasksClient({ apiUrl, apiKey: "test", fetchImpl });
}

function insideTask<T>(fetchImpl: typeof fetch, signal: AbortSignal, fn: () => T) {
  return runWithTaskRuntime({
    runId: otherId, attemptId: "att", attemptNumber: 1, maxAttempts: 1,
    releaseId: "rel_1", idempotencyKey: "parent", logger, signal,
    controlPlaneUrl: apiUrl, attemptToken: "attempt", fetchImpl,
  }, fn);
}

afterEach(() => {
  vi.useRealTimers();
  resetConfiguration();
});

describe("duration and execution boundaries", () => {
  it("parses spaced compound units without skipping arbitrary characters", () => {
    expect(parseDurationMs(" 1 hr 30 mins 0.5 s ")).toBe(5_400_500);
    expect(parseDurationMs("1h30m")).toBe(5_400_000);
    for (const value of ["!1 h", "1-2m", "1h ???", "2 5s", "-2", "9".repeat(400), 1e308]) {
      expect(() => parseDurationMs(value)).toThrow();
    }
    expect(() => resolveDelayToEpochMs(8_640_000_000_000, 1)).toThrow();
    expect(resolveDelayToEpochMs("500ms", 1_000)).toBe(1_500);
  });

  it("enforces published queue and task bounds before building a release", () => {
    expect(() => queue({ name: "q".repeat(129) })).toThrow();
    expect(() => queue({ name: "jobs", concurrencyLimit: 10_001 })).toThrow();
    expect(() => task({ id: "x".repeat(129), run: async () => 1 })).toThrow();
    expect(() => task({ id: "slow", maxDuration: "8d", run: async () => 1 })).toThrow();
  });

  it("rejects invalid retries before invoking the operation", async () => {
    const operation = vi.fn(async () => 1);
    for (const maxAttempts of [NaN, Infinity, 1.5]) {
      await expect(retry.onThrow(operation, { maxAttempts })).rejects.toThrow(/maxAttempts/);
    }
    expect(operation).not.toHaveBeenCalled();
    await expect(wait.for({ ms: Infinity })).rejects.toThrow();
    await expect(wait.for({ ms: 0, signal: AbortSignal.abort(new Error("stop")) })).rejects.toThrow("stop");
  });

  it("does not truncate waits beyond the platform timer limit to one millisecond", async () => {
    vi.useFakeTimers();
    const done = vi.fn();
    const pending = wait.for({ days: 30 }).then(done);
    await vi.advanceTimersByTimeAsync(30 * 86_400_000 - 1);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(done).toHaveBeenCalledOnce();
  });
});

describe("request and error contracts", () => {
  it("checks trigger options locally for task, client and child calls", async () => {
    const send = vi.fn(async () => Response.json(handle));
    const sdk = client(send);
    for (const options of [
      { tags: Array(17).fill("x") }, { idempotencyKeyTtlSec: 0 }, { idempotencyKeyTTL: "366d" },
      { delay: NaN }, { releaseWaitTimeoutSec: 601 }, { runAt: "not-a-date" },
      { issuePublicReadToken: { ttlSec: 1 } },
    ]) {
      await expect(sdk.trigger("report", {}, options)).rejects.toThrow();
    }
    await expect(insideTask(send, new AbortController().signal,
      () => tasks.trigger("child", {}, { queue: "" }))).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });

  it("sends exact UTF-8 sizes, date and TTL options and uses the default configuration", async () => {
    const send = vi.fn<typeof fetch>(async () => Response.json(handle));
    configure({ apiUrl, apiKey: "test", fetchImpl: send });
    const runAt = new Date("2030-01-01T03:00:00.000Z");
    for (const extra of [0, 1]) {
      const input = "中" + "x".repeat(INLINE_PAYLOAD_LIMIT_BYTES - 5 + extra);
      const trigger = await tasks.trigger("report", input, {
        idempotencyKeyTTL: "1m", idempotencyKeyTtlSec: 120, delay: runAt, queue: { name: "reports" },
      });
      expect(trigger.id).toBe(runId);
      const init = send.mock.calls[extra]![1]!;
      const headers = new Headers(init.headers);
      expect(headers.get("x-payload-bytes")).toBe(String(INLINE_PAYLOAD_LIMIT_BYTES + extra));
      expect(headers.has("x-claim-check-hint")).toBe(Boolean(extra));
      expect(JSON.parse(String(init.body))).toMatchObject({
        runAt: runAt.toISOString(), idempotencyKeyTtlSec: 120, queueOverride: "reports",
      });
    }
  });

  it("keeps HTTP and task failures distinct and preserves legacy error messages", async () => {
    const failure = { error: "IDEMPOTENCY_CONFLICT", existingRunId: runId };
    const sdk = client(async () => Response.json(failure, { status: 409 }));
    await expect(sdk.trigger("report", {})).rejects.toMatchObject({
      status: 409, code: failure.error, body: failure,
      message: "Trigger failed (409): " + JSON.stringify(failure),
    });
    const cancelled = client(async () => Response.json({ ...detail, status: "cancelled" }));
    await expect(cancelled.waitForRun(runId)).resolves.toMatchObject({
      ok: false, id: runId, error: { code: "RUN_CANCELLED", retryable: false },
    });
  });

  it("never accepts details or cancellation confirmations for a different run", async () => {
    const wrong = client(async () => Response.json({ ...detail, status: "succeeded", runId: otherId }));
    await expect(wrong.getRun(runId)).rejects.toThrow(/runId/);
    await expect(wrong.waitForRun(runId)).rejects.toThrow(/runId/);
    await expect(wrong.cancelRun(runId)).rejects.toThrow(/runId/);
  });
});

describe("wait cancellation and deadlines", () => {
  it("does not enqueue when already cancelled or the waiting options are invalid", async () => {
    const send = vi.fn(async () => Response.json({ ...detail, status: "succeeded" }));
    const signal = AbortSignal.abort(new Error("cancelled before submission"));
    await expect(client(send).triggerAndWait("report", {}, { signal })).rejects.toThrow("cancelled before submission");
    await expect(insideTask(send, signal, () => tasks.triggerAndWait("child", {}))).rejects.toThrow("cancelled before submission");
    await expect(client(send).triggerAndWait("report", {}, { maxWaitMs: -1 })).rejects.toThrow();
    await expect(client(send).triggerAndWait("report", {}, { pollTimeoutSec: NaN })).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["poll", "download"])("bounds an in-flight %s and cleans up timers", async phase => {
    vi.useFakeTimers();
    let current: AbortSignal | null | undefined;
    const sdk = client(async (url, init) => {
      if (phase === "download" && String(url).includes("/wait?")) {
        return Response.json({
          ...detail, status: "succeeded",
          output: { kind: "r2", r2Key: "result", sizeBytes: 1, sha256: "a".repeat(64),
            presignedGetUrl: apiUrl + "/result" },
        });
      }
      current = init?.signal;
      if (phase === "download") expect(new Headers(init?.headers).has("authorization")).toBe(false);
      // A custom fetch can ignore the abort signal. The public promise still needs a deadline.
      return new Promise(resolve => setTimeout(() => resolve(Response.json({ ...detail, status: "succeeded" })), 100));
    });
    const result = sdk.waitForRun(runId, { maxWaitMs: 25 }).catch(err => err);
    await vi.advanceTimersByTimeAsync(25);
    expect(current?.aborted).toBe(true);
    expect(await result).toMatchObject({ message: expect.stringContaining("Timed out after 25ms") });
    await vi.advanceTimersByTimeAsync(75);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves a caller abort reason and stops the pending request", async () => {
    const controller = new AbortController();
    const failure = new Error("left page");
    const sdk = client(async (_, init) => new Promise<Response>((_, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
    }));
    const pending = sdk.waitForRun(runId, { signal: controller.signal, maxWaitMs: 1_000 });
    controller.abort(failure);
    await expect(pending).rejects.toBe(failure);
  });
});

describe("run lists", () => {
  it("applies the iteration limit across pages, preserves cursor encoding and maps metadata", async () => {
    const requests: URL[] = [];
    configure({ apiUrl, apiKey: "test", fetchImpl: async url => {
      requests.push(new URL(String(url)));
      return Response.json(requests.length === 1
        ? { runs: [row, row], nextCursor: "+/a=" }
        : { runs: [{ ...row, run_id: otherId }], nextCursor: "more" });
    } });
    const data = [];
    for await (const item of runs.list({ status: "DELAYED", tag: "a&b", pageSize: 2, limit: 3 })) data.push(item);
    expect(requests.map(url => url.searchParams.get("limit"))).toEqual(["2", "1"]);
    expect(requests[1]!.searchParams.get("cursor")).toBe("+/a=");
    expect(requests[1]!.searchParams.get("tag")).toBe("a&b");
    expect(requests[1]!.searchParams.get("status")).toBe("scheduled");
    expect(data[2]).toMatchObject({ id: otherId, delayedUntil: new Date(42), tags: ["digest"] });
  });

  it("rejects a repeated cursor instead of indefinitely re-reading pages", async () => {
    const sdk = client(async () => Response.json({ runs: [row], nextCursor: "same" }));
    const iterator = sdk.listRuns()[Symbol.asyncIterator]();
    expect((await iterator.next()).value.id).toBe(runId);
    await expect(iterator.next()).rejects.toThrow(/cursor/i);
  });

  it("rejects invalid pagination and malformed pages without reporting a successful empty list", async () => {
    const send = vi.fn(async () => Response.json({ error: "unexpected envelope" }));
    const sdk = client(send);
    for (const options of [{ limit: NaN }, { pageSize: Infinity }, { pageSize: 0.5 }]) {
      await expect(async () => await sdk.listRuns(options)).rejects.toThrow();
    }
    expect(send).not.toHaveBeenCalled();
    await expect(sdk.listRuns().nextPage()).rejects.toThrow();
  });
});

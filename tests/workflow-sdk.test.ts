import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod";
import type { WorkflowResume, WorkflowWait } from "@flaretask/protocol";
import {
  configure, createTasksClient, logger, resetConfiguration, runs, runWithTaskRuntime,
  task, workflow, WorkflowChildError, WorkflowEventTimeoutError,
  type AnyDefinedTask, type TaskContext, type TaskOutput, type TaskPayload, type WorkflowContext,
} from "@flaretask/sdk";

const url = "https://unit.invalid";
const runId = "run_s0_abcdefghijkl";
const childId = "run_s0_mnopqrstuvwx";
const child = task({ id: "double", async run(input: { value: number }) { return input.value * 2; } });
const suspended = Symbol.for("@flaretask/workflow/suspend");

afterEach(() => {
  vi.useRealTimers();
  resetConfiguration();
});

// Like the executors, throw away every local variable on each replay and keep only serialized state.
function harness(definition: AnyDefinedTask, fetchImpl: typeof fetch = async () => { throw Error("Unexpected request"); }) {
  const history: Record<string, WorkflowResume> = {};
  const saved = new Map<string, unknown>();
  const controller = new AbortController();
  const ctx: TaskContext = {
    runId, releaseId: "rel_pinned", attemptId: "att", attemptNumber: 1, maxAttempts: 1,
    idempotencyKey: "stable", logger, signal: controller.signal,
    artifacts: { async upload() { throw Error("Unexpected upload"); } },
    step: {
      async run<T>(key: string, fn: () => Promise<T>) {
        if (!saved.has(key)) saved.set(key, JSON.parse(JSON.stringify(await fn())));
        return saved.get(key) as T;
      },
    },
  };
  const invoke = (input: unknown = {}) => runWithTaskRuntime({
    ...ctx, attemptToken: "lease", controlPlaneUrl: url, fetchImpl, workflowResumes: history,
  }, () => definition.run(input, ctx));
  async function park(data?: unknown, outcome: WorkflowResume["outcome"] = "ready"): Promise<WorkflowWait> {
    const result = await invoke();
    const wait = result?.[suspended];
    expect(wait?.key).toBeTruthy();
    history[wait.key] = JSON.parse(JSON.stringify({ wait, data, outcome }));
    return wait;
  }
  return { invoke, park, history, saved, ctx, controller };
}

describe("workflow definitions", () => {
  it("infers payload and return types for tasks and schema workflows", () => {
    const publish = workflow({
      id: "publish",
      schema: z.object({ value: z.string().transform(Number) }),
      async run(payload, ctx) {
        expectTypeOf(payload).toEqualTypeOf<{ value: number }>();
        expectTypeOf(ctx).toEqualTypeOf<WorkflowContext>();
        const doubled = await ctx.run(child, payload);
        expectTypeOf(doubled).toEqualTypeOf<number>();
        const approved = await ctx.waitForEvent<boolean>("approved");
        return { approved, doubled };
      },
    });
    expectTypeOf<TaskPayload<typeof publish>>().toEqualTypeOf<{ value: string }>();
    expectTypeOf<TaskOutput<typeof publish>>().toEqualTypeOf<{ approved: boolean; doubled: number }>();
    expectTypeOf(publish.trigger).parameter(0).toEqualTypeOf<{ value: string }>();
    expect(publish.workflow).toBe(true);
    expect(publish.__kind).toBe("task_platform_task");
    expect(publish.schema?.parse({ value: "7" })).toEqual({ value: 7 });
    const caller = workflow({
      id: "caller",
      async run(payload: { text: string }, ctx) {
        expectTypeOf(ctx).toEqualTypeOf<WorkflowContext>();
        if (false) {
          // @ts-expect-error a string cannot be passed to the numeric task
          await ctx.run(child, { value: payload.text });
        }
        return ctx.run(publish, { value: payload.text });
      },
    });
    expectTypeOf<TaskPayload<typeof caller>>().toEqualTypeOf<{ text: string }>();
    expectTypeOf<TaskOutput<typeof caller>>().toEqualTypeOf<TaskOutput<typeof publish>>();
  });

  it("fails before executing user code on old runners", async () => {
    const run = vi.fn(async () => 1);
    const definition = workflow({ id: "needs.v2", run });
    await expect(definition.run({}, harness(definition).ctx)).rejects.toMatchObject({
      code: "WORKFLOW_UNSUPPORTED", retryable: false,
    });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("workflow replay", () => {
  it("requires a boolean approval and distinguishes a rejection from a timeout", async () => {
    const decision = workflow({
      id: "decision",
      async run(_, ctx) {
        const approved = await ctx.waitForApproval("publish", { timeout: "1d" });
        expectTypeOf(approved).toEqualTypeOf<boolean>();
        return approved;
      },
    });
    for (const value of [true, false]) {
      const h = harness(decision);
      expect(await h.park(value)).toMatchObject({ kind: "event", approval: true, name: "publish" });
      await expect(h.invoke()).resolves.toBe(value);
    }
    const invalid = harness(decision);
    await invalid.park("false");
    await expect(invalid.invoke()).rejects.toMatchObject({ code: "WORKFLOW_REPLAY_ERROR" });
    const late = harness(decision);
    await late.park(undefined, "timeout");
    await expect(late.invoke()).rejects.toMatchObject({
      code: "WORKFLOW_EVENT_TIMEOUT", eventName: "publish", retryable: false,
    });
  });

  it("skips zero and past timers without hiding later event history", async () => {
    const h = harness(workflow({
      id: "elapsed",
      async run(_, ctx) {
        await ctx.sleep(0);
        await ctx.sleepUntil(new Date(0));
        const a = await ctx.waitForEvent<boolean>("a");
        await ctx.sleep("0ms");
        return [a, await ctx.waitForEvent<null>("b")];
      },
    }));
    expect(await h.park(false)).toMatchObject({ kind: "event", name: "a" });
    expect(await h.park(null)).toMatchObject({ kind: "event", name: "b" });
    expect(await h.invoke()).toEqual([false, null]);
  });

  it("reuses steps across days, multiple waits with the same name and absolute deadlines", async () => {
    vi.useFakeTimers();
    const start = Date.UTC(2026, 0, 1);
    const deadline = new Date(start + 7 * 86400000);
    vi.setSystemTime(start);
    const getId = vi.fn(async () => "draft");
    const notify = vi.fn(async () => undefined);
    const h = harness(workflow({
      id: "approvals",
      async run(_, ctx) {
        const id = await ctx.step("prepare", getId);
        await ctx.sleep("3d");
        const a = await ctx.waitForEvent<number>("vote", { timeout: "1h30m" });
        await ctx.sleepUntil(deadline);
        const b = await ctx.waitForEvent<number>("vote");
        const sent = await ctx.step.run("notify", notify);
        await ctx.sleep(2);
        return { id, a, b, sent };
      },
    }));
    expect(await h.park()).toMatchObject({ kind: "sleep", untilMs: start + 3 * 86400000 });
    vi.setSystemTime(start + 3 * 86400000);
    const first = await h.park(0);
    expect(first).toMatchObject({ kind: "event", name: "vote", timeoutMs: 5400000 });
    expect(await h.park()).toMatchObject({ kind: "sleep", untilMs: +deadline });
    vi.setSystemTime(+deadline + 1000);
    expect((await h.park(5)).key).not.toBe(first.key);
    expect(await h.park()).toMatchObject({ kind: "sleep", untilMs: +deadline + 3000 });
    expect(await h.invoke()).toStrictEqual({ id: "draft", a: 0, b: 5, sent: undefined });
    expect(getId).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("does not enter user catch or finally when suspending and exposes a typed timeout on replay", async () => {
    const cleaned = vi.fn();
    const h = harness(workflow({
      id: "deadline",
      async run(_, ctx) {
        try { return await ctx.waitForEvent("yes", { timeout: "200ms" }); }
        catch (err) {
          if (err instanceof WorkflowEventTimeoutError) return err.eventName;
          throw err;
        } finally { cleaned(); }
      },
    }));
    await h.park(undefined, "timeout");
    expect(cleaned).not.toHaveBeenCalled();
    expect(await h.invoke()).toBe("yes");
    expect(cleaned).toHaveBeenCalledTimes(1);
  });

  it("rejects mismatched history, duplicate steps, concurrent waits and nested waits", async () => {
    const h = harness(workflow({
      id: "drift",
      async run(input: { mode?: string }, ctx) {
        if (input.mode === "stop") return;
        await ctx.waitForEvent(input.mode ?? "review");
      },
    }));
    await h.park();
    for (const mode of ["stop", "wrong"]) {
      await expect(h.invoke({ mode })).rejects.toMatchObject({ code: "WORKFLOW_REPLAY_ERROR" });
    }
    for (const run of [
      async (_: unknown, ctx: WorkflowContext) => {
        await ctx.step("same", () => 1);
        await ctx.step("same", () => 2);
      },
      async (_: unknown, ctx: WorkflowContext) => {
        await Promise.all([ctx.sleep(1), ctx.waitForEvent("parallel")]);
      },
      async (_: unknown, ctx: WorkflowContext) => {
        await Promise.all([ctx.sleep(1), Promise.resolve().then(() => ctx.waitForEvent("parallel"))]);
      },
      async (_: unknown, ctx: WorkflowContext) => {
        void ctx.waitForEvent("missing-await");
      },
      async (_: unknown, ctx: WorkflowContext) => {
        await ctx.step("nested", () => ctx.sleep(1));
      },
    ]) {
      await expect(harness(workflow({ id: "invalid", run })).invoke()).rejects.toMatchObject({
        code: "WORKFLOW_REPLAY_ERROR", retryable: false,
      });
    }
  });

  it("rejects malformed waits and propagates cancellation", async () => {
    for (const fn of [
      (ctx: WorkflowContext) => ctx.sleep(-1),
      (ctx: WorkflowContext) => ctx.sleepUntil(new Date(NaN)),
      (ctx: WorkflowContext) => ctx.waitForEvent(""),
      (ctx: WorkflowContext) => ctx.waitForEvent("approved", { timeout: 0 }),
    ]) {
      const h = harness(workflow({ id: "bad", async run(_, ctx) { return fn(ctx); } }));
      await expect(h.invoke()).rejects.toThrow();
    }
    const cancelled = harness(workflow({ id: "cancelled", async run(_, ctx) { await ctx.sleep(1); } }));
    cancelled.controller.abort(Error("stopped"));
    await expect(cancelled.invoke()).rejects.toThrow("stopped");
  });
});

describe("durable child tasks", () => {
  it("rejects blocking task and client calls inside workflows before submission", async () => {
    const request = vi.fn(async () => Response.json({}));
    const client = createTasksClient({ apiUrl: url, apiKey: "key", fetchImpl: request });
    for (const run of [
      async () => child.triggerAndWait({ value: 5 }),
      async () => client.triggerAndWait(child.id, { value: 5 }),
    ]) {
      const h = harness(workflow({ id: "blocking", run }), request);
      await expect(h.invoke()).rejects.toMatchObject({
        code: "WORKFLOW_BLOCKING_WAIT", message: expect.stringContaining("ctx.run"), retryable: false,
      });
      expect(request).not.toHaveBeenCalled();
    }
  });

  const receipt = { runId: childId, status: "queued", releaseId: "rel_pinned", deduplicated: false };
  const completed = {
    ...receipt, status: "succeeded", projectId: "p", environment: "dev", taskId: "double", pool: "cloudflare",
    concurrencyKey: null, attemptCount: 1, maxAttempts: 1, createdAtMs: 1, updatedAtMs: 2,
    scheduledForMs: null, output: { kind: "inline", json: 42, sizeBytes: 2 }, error: null,
  };
  it("detects changed child inputs before reading stale output or submitting again", async () => {
    const send = vi.fn(async () => Response.json(receipt));
    const h = harness(workflow({
      id: "changed",
      async run(input: { value?: number }, ctx) {
        return ctx.run(child, { value: input.value ?? 21 });
      },
    }), send);
    await h.park();
    await expect(h.invoke({ value: 23 })).rejects.toMatchObject({
      code: "WORKFLOW_REPLAY_ERROR", message: expect.stringContaining("input changed"),
    });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("submits once, waits without polling, then caches the terminal answer for later replays", async () => {
    const request = vi.fn(async (path: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer lease");
      if (String(path) === url + "/v1/attempts/trigger-child") {
        expect(JSON.parse(String(init?.body))).toMatchObject({
          taskId: child.id, parentRunId: runId, releaseMode: "strict", preferredReleaseId: "rel_pinned",
          input: { value: 21 }, idempotencyKey: expect.stringContaining(runId),
        });
        return Response.json(receipt);
      }
      expect(String(path)).toContain("/v1/attempts/child/" + childId + "/wait?");
      return Response.json(completed);
    });
    const h = harness(workflow({
      id: "parent",
      async run(_, ctx) {
        const answer = await ctx.run(child, { value: 21 });
        await ctx.sleep("1w");
        return answer;
      },
    }), request);
    expect((await h.invoke())[suspended]).toMatchObject({ kind: "child", runId: childId });
    expect(await h.park()).toMatchObject({ kind: "child", runId: childId });
    expect(request).toHaveBeenCalledTimes(1);
    expect(await h.park()).toMatchObject({ kind: "sleep" });
    expect(await h.invoke()).toBe(42);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("exposes terminal child errors and does not silently re-submit a child with missing history", async () => {
    const request = vi.fn(async () => Response.json(receipt)).mockImplementationOnce(async () => Response.json(receipt))
      .mockImplementationOnce(async () => Response.json({
        ...completed, status: "failed", output: null, error: { code: "INVALID", message: "bad input", retryable: false },
      }));
    const h = harness(workflow({ id: "child", async run(_, ctx) { return ctx.run(child, { value: 21 }); } }), request);
    await h.park();
    await expect(h.invoke()).rejects.toBeInstanceOf(WorkflowChildError);
    await expect(h.invoke()).rejects.toMatchObject({
      code: "WORKFLOW_CHILD_FAILED", runId: childId, retryable: false, error: { code: "INVALID" },
    });
    h.saved.clear();
    await expect(h.invoke()).rejects.toMatchObject({ code: "WORKFLOW_REPLAY_ERROR" });
    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe("sending workflow events", () => {
  it("accepts the WAITING alias for listing suspended runs", async () => {
    const request = vi.fn(async (path: string | URL | Request) => {
      expect(new URL(String(path)).searchParams.get("status")).toBe("waiting");
      return Response.json({ runs: [] });
    });
    const client = createTasksClient({ apiUrl: url, apiKey: "project-key", fetchImpl: request });
    expect((await client.listRuns({ status: "WAITING" })).data).toEqual([]);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("forwards a step-specific wait key unchanged", async () => {
    const request = vi.fn(async (_: string | URL | Request, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toEqual({
        name: "decision", data: true, idempotencyKey: "decision-1", waitKey: "2:event",
      });
      return Response.json({ status: "queued", accepted: true, deduplicated: false });
    });
    const client = createTasksClient({ apiUrl: url, apiKey: "key", fetchImpl: request });
    await client.sendEvent(runId, "decision", true, { idempotencyKey: "decision-1", waitKey: "2:event" });
    await expect(client.sendEvent(runId, "decision", true, { idempotencyKey: "decision-1", waitKey: "" })).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("uses the configured project credential, validates input, and preserves duplicates and HTTP errors", async () => {
    const reply = { accepted: true, deduplicated: true, status: "queued" };
    const request = vi.fn(async (path: string | URL | Request, init?: RequestInit) => {
      expect(path).toBe(url + "/v1/runs/" + runId + "/events");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer project-key");
      expect(JSON.parse(String(init?.body))).toEqual({ name: "vote", data: false, idempotencyKey: "event-1" });
      return Response.json(reply);
    });
    configure({ apiUrl: url, apiKey: "project-key", fetchImpl: request });
    const client = createTasksClient({ apiUrl: url, apiKey: "project-key", fetchImpl: request });
    await expect(runs.sendEvent(runId, "vote", false, { idempotencyKey: "event-1" })).resolves.toEqual(reply);
    await expect(client.sendEvent(runId, "bad name", null, { idempotencyKey: "1" })).rejects.toThrow();
    await expect(client.sendEvent(runId, "vote", null, { idempotencyKey: "" })).rejects.toThrow();
    await expect(client.sendEvent(runId, "vote", undefined, { idempotencyKey: "1" })).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
    request.mockResolvedValueOnce(Response.json({ error: "denied" }, { status: 403 }));
    await expect(client.sendEvent(runId, "vote", null, { idempotencyKey: "1" })).rejects.toMatchObject({
      status: 403, code: "denied",
    });
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { InstanceDO, ManagedInstanceDO } from "../apps/control-plane/src/do/instance-do.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fixture(mode: "managed" | "legacy" | "local" = "managed", managedBase?: string) {
  let active: Record<string, number> = {};
  let alarm: number | undefined;
  const storage = {
    async get() { return { ...active }; },
    async put(_key: string, next: Record<string, number>) { active = { ...next }; },
    async setAlarm(at: number) { alarm = at; },
    async deleteAlarm() { alarm = undefined; },
  };
  const exits: Array<() => void> = [];
  const send = vi.fn(async (req: Request) => req.method === "GET"
    ? new Response("ready")
    : Response.json({ accepted: true }, { status: 202 }));
  const image = { tag: "unit-test" };
  const container = {
    images: { node22_slim: image } as Record<string, unknown>,
    running: false,
    start: vi.fn((_options: Record<string, any>) => { container.running = true; }),
    monitor: () => new Promise<void>(resolve => exits.push(resolve)),
    destroy: vi.fn(async () => { container.running = false; }),
    setInactivityTimeout: vi.fn(async (_ms: number) => {}),
    getTcpPort: vi.fn((_port: number) => ({ fetch: send })),
  };
  const Class = mode === "legacy" ? InstanceDO : ManagedInstanceDO;
  const instance = new Class(
    { storage, container: mode === "local" ? undefined : container,
      blockConcurrencyWhile: (fn: () => Promise<unknown>) => fn() } as never,
    {
      DEFAULT_SLEEP_AFTER_SEC: "20",
      MANAGED_BASE_IMAGE: managedBase,
      JWT_SIGNING_SECRET: "unit-test-only",
      CONTROL_PLANE_CALLBACK_URL: "https://control.test",
      LOCAL_SUPERVISOR_URL: "http://localhost:12345/",
    } as never
  );
  const call = (path: string, body?: unknown) => instance.fetch(new Request("https://instance.test" + path,
    body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }));
  const execute = (attemptId: string, startByMs?: number) => call("/execute", {
    executePayload: {
      attemptId, leaseId: "lease-" + attemptId, runtimeProfile: "node22-slim", projectId: "test", environment: "development", timeoutSec: 30,
    },
    schedulerKey: "test",
    startByMs,
  });
  const finish = (attemptId: string) => call("/attempt-finished", { attemptId });
  const cancel = (attemptId: string, leaseId = "lease-" + attemptId) => call("/cancel", { attemptId, leaseId });
  const status = () => call("/container-status");
  const reclaim = () => call("/reclaim-idle", {});
  return { instance, execute, finish, cancel, status, reclaim, image, container, exits, send, active: () => active, alarm: () => alarm };
}

describe("ManagedInstanceDO", () => {
  it("boots the operator-selected built-in image without a registry or image bindings", async () => {
    const f = fixture("managed", "cloudflare/debian-trixie");
    f.container.images = {};
    expect((await f.execute("first")).status).toBe(202);
    expect(f.container.start).toHaveBeenCalledWith(expect.objectContaining({ image: "cloudflare/debian-trixie" }));
  });
  it("shares one signed boot and tracks interleaved attempts until the last finish", async () => {
    const f = fixture();
    expect(await (await f.status()).json()).toEqual({ running: false });
    const responses = await Promise.all([f.execute("a"), f.execute("b")]);
    expect(responses.map(r => r.status)).toEqual([202, 202]);
    expect(f.container.start).toHaveBeenCalledTimes(1);
    expect(f.exits).toHaveLength(0);
    const opts = f.container.start.mock.calls[0]![0];
    expect(opts.image).toBe(f.image);
    expect(opts.instance).toBe("basic");
    expect(opts.entrypoint).toEqual(["node", "-e", expect.stringContaining("SUPERVISOR_BOOT_URL")]);
    const url = new URL(opts.env.SUPERVISOR_BOOT_URL);
    expect(url.origin).toBe("https://control.test");
    expect(url.searchParams.get("key")).toBe("platform/supervisor/runtime-supervisor.mjs");
    expect(url.searchParams.get("sig")).toBeTruthy();
    expect(f.send.mock.calls.map(([req]) => new URL(req.url).pathname)).toEqual(["/healthz", "/execute", "/execute"]);
    expect(Object.keys(f.active()).sort()).toEqual(["a", "b"]);
    expect(f.alarm()).toBeGreaterThan(Date.now());
    expect(f.container.setInactivityTimeout).toHaveBeenLastCalledWith(120_000);
    expect(await (await f.finish("a")).json()).toEqual({ remainingActive: 1 });
    await Promise.all([f.instance.alarm(), f.finish("b")]);
    expect(f.active()).toEqual({});
    expect(f.alarm()).toBeUndefined();
    expect(f.container.setInactivityTimeout).toHaveBeenLastCalledWith(20_000);
    f.container.setInactivityTimeout.mockClear();
    await f.instance.alarm();
    await f.finish("b");
    expect(f.container.setInactivityTimeout).not.toHaveBeenCalled();
  });

  it("reclaims under pressure only after the ledger and the VM both report idle", async () => {
    const f = fixture();
    await f.execute("a");
    expect(await (await f.reclaim()).json()).toEqual({ running: true });
    expect(f.send).toHaveBeenCalledTimes(2);
    await f.finish("a");
    f.send.mockRejectedValueOnce(new Error("VM unavailable"))
      .mockResolvedValueOnce(Response.json({ activeAttempts: 1 }))
      .mockResolvedValueOnce(Response.json({ activeAttempts: 0 }));
    const unknown = await f.reclaim();
    expect(unknown.status).toBe(503);
    expect(await unknown.json()).toEqual({ running: true });
    const busy = await f.reclaim();
    expect(busy.status).toBe(200);
    expect(await busy.json()).toEqual({ running: true });
    expect(f.container.destroy).not.toHaveBeenCalled();
    expect(await (await f.reclaim()).json()).toEqual({ running: false });
    expect(await (await f.reclaim()).json()).toEqual({ running: false });
    expect(f.container.destroy).toHaveBeenCalledTimes(1);
  });

  it("clears only the confirmed cancellation and preserves the supervisor response", async () => {
    const f = fixture();
    await f.execute("a");
    await f.execute("b");
    f.send.mockImplementation(async req => {
      expect(new URL(req.url).pathname).toBe("/cancel");
      const { attemptId, leaseId } = await req.json() as { attemptId: string; leaseId: string };
      return Response.json({ terminated: leaseId === "lease-" + attemptId }, {
        headers: { "x-supervisor": "test" },
      });
    });
    expect(await (await f.cancel("a", "old-lease")).json()).toEqual({ terminated: false });
    expect(Object.keys(f.active())).toEqual(["a", "b"]);
    const response = await f.cancel("a");
    expect(response.status).toBe(200);
    expect(response.headers.get("x-supervisor")).toBe("test");
    expect(await response.json()).toEqual({ terminated: true });
    expect(Object.keys(f.active())).toEqual(["b"]);
    expect(f.alarm()).toBeDefined();
    f.container.setInactivityTimeout.mockClear();
    await Promise.all([f.cancel("a"), f.cancel("b"), f.finish("b")]);
    expect(f.active()).toEqual({});
    expect(f.alarm()).toBeUndefined();
    expect(f.container.setInactivityTimeout).toHaveBeenCalledTimes(1);
    expect(f.container.setInactivityTimeout).toHaveBeenCalledWith(20_000);
  });

  it("keeps the ledger on ambiguous, malformed or unsuccessful cancellation", async () => {
    const f = fixture();
    await f.execute("a");
    for (const reply of [
      Response.json({ terminated: true }, { status: 503 }),
      Response.json({ terminated: "true" }),
      Response.json({}),
      Response.json(null),
      new Response(null, { status: 204 }),
      new Response("{"),
    ]) {
      f.send.mockResolvedValueOnce(reply);
      const response = await f.cancel("a");
      expect(response).toBe(reply);
      expect(response.bodyUsed).toBe(false);
      expect(Object.keys(f.active())).toEqual(["a"]);
    }
    f.send.mockResolvedValueOnce(Response.json({ terminated: true }));
    await f.cancel("a", "");
    f.send.mockRejectedValueOnce(new Error("lost reply"));
    await expect(f.cancel("a")).rejects.toThrow("lost reply");
    expect(Object.keys(f.active())).toEqual(["a"]);
    expect(f.alarm()).toBeDefined();
  });

  it("allows immediate local reclamation after a confirmed cancel without a completion callback", async () => {
    const f = fixture("local");
    vi.stubGlobal("fetch", f.send);
    await f.execute("a");
    f.send.mockResolvedValueOnce(Response.json({ terminated: true }));
    expect(await (await f.cancel("a")).json()).toEqual({ terminated: true });
    expect(f.send.mock.calls[1]![0].url).toBe("http://localhost:12345/cancel");
    expect(f.active()).toEqual({});
    expect(f.alarm()).toBeUndefined();
    expect(await (await f.reclaim()).json()).toEqual({ running: false });
  });

  it("keeps the reservation and requests backoff for failed or malformed health checks", async () => {
    const f = fixture();
    f.container.running = true;
    for (const health of [
      Response.json({ activeAttempts: 0 }, { status: 503 }),
      new Response(null, { status: 204 }),
      new Response("{"),
      Response.json(null),
      Response.json({}),
      Response.json({ ok: false, activeAttempts: 0 }),
      Response.json({ activeAttempts: "0" }),
      Response.json({ activeAttempts: -1 }),
      Response.json({ activeAttempts: 0.5 }),
    ]) {
      f.send.mockResolvedValueOnce(health);
      const response = await f.reclaim();
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ running: true });
    }
    expect(f.container.destroy).not.toHaveBeenCalled();
  });

  it("bounds a stalled health response body and never destroys after a late reply", async () => {
    const f = fixture();
    f.container.running = true;
    let finish!: () => void;
    const stream = new ReadableStream({
      start(controller) {
        finish = () => {
          controller.enqueue(new TextEncoder().encode('{"activeAttempts":0}'));
          controller.close();
        };
      },
    });
    f.send.mockResolvedValueOnce(new Response(stream));
    vi.useFakeTimers();
    const pending = f.reclaim();
    await vi.advanceTimersByTimeAsync(2_001);
    const response = await pending;
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ running: true });
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.container.destroy).not.toHaveBeenCalled();
  });

  it("treats a failed destroy as unknown even after a healthy idle response", async () => {
    const f = fixture();
    f.container.running = true;
    f.send.mockResolvedValueOnce(Response.json({ ok: true, activeAttempts: 0 }));
    f.container.destroy.mockRejectedValueOnce(new Error("unavailable"));
    const response = await f.reclaim();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ running: true });
  });

  it("reclaims a local instance by its own ledger without probing the shared supervisor", async () => {
    const f = fixture("local");
    vi.stubGlobal("fetch", f.send);
    await f.execute("a");
    const busy = await f.reclaim();
    expect(busy.status).toBe(200);
    expect(await busy.json()).toEqual({ running: true });
    await f.finish("a");
    const idle = await f.reclaim();
    expect(idle.status).toBe(200);
    expect(await idle.json()).toEqual({ running: false });
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.container.destroy).not.toHaveBeenCalled();
  });

  it("restores the native timeout after a restart without starting a second container", async () => {
    for (const active of [{}, { a: Date.now() + 60_000 }]) {
      const container = { running: true, setInactivityTimeout: vi.fn() };
      let restored: Promise<void> | undefined;
      new ManagedInstanceDO({
        container, storage: { get: async () => active },
        blockConcurrencyWhile: (fn: () => Promise<void>) => restored = fn(),
      } as never, { DEFAULT_SLEEP_AFTER_SEC: "20" } as never);
      await restored;
      expect(container.setInactivityTimeout).toHaveBeenCalledWith("a" in active ? 120_000 : 20_000);
    }
  });

  it("refuses missing images even when the local fallback URL is set", async () => {
    const f = fixture();
    f.container.images = {};
    const local = vi.fn();
    vi.stubGlobal("fetch", local);
    const response = await f.execute("a");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ reason: "CONTAINER_IMAGE_NOT_CONFIGURED", imageKey: "node22_slim" });
    expect(f.container.start).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
    expect(f.active()).toEqual({});
  });

  it("reports an unavailable managed image without exposing the signed boot URL", async () => {
    const f = fixture();
    f.container.start.mockImplementationOnce(options => {
      throw new Error("Image not found: " + options.env.SUPERVISOR_BOOT_URL);
    });
    const response = await f.execute("a");
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ accepted: false, reason: "CONTAINER_IMAGE_NOT_FOUND" });
    expect(f.send).not.toHaveBeenCalled();
    expect(f.active()).toEqual({});
    expect(f.alarm()).toBeUndefined();
  });

  it("shares a rejected async start and permits a later cold boot without repeating either attempt", async () => {
    const f = fixture();
    let reject!: (reason: Error) => void;
    const gate = new Promise<void>((_, fail) => { reject = fail; });
    f.container.start.mockImplementationOnce(() => gate);
    const pending = Promise.all([f.execute("a"), f.execute("b")]);
    await vi.waitFor(() => expect(f.container.start).toHaveBeenCalledOnce());
    expect(f.container.setInactivityTimeout).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    reject(new Error("Image not found"));
    for (const response of await pending) {
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ accepted: false, reason: "CONTAINER_IMAGE_NOT_FOUND" });
    }
    expect(f.container.start).toHaveBeenCalledOnce();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.active()).toEqual({});
    expect(f.alarm()).toBeUndefined();
    expect((await f.execute("c")).status).toBe(202);
    expect(f.container.start).toHaveBeenCalledTimes(2);
    expect(f.send.mock.calls.map(([req]) => req.method)).toEqual(["GET", "POST"]);
    expect(Object.keys(f.active())).toEqual(["c"]);
  });

  it("waits for an asynchronous start before probing or forwarding", async () => {
    const f = fixture();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.container.start.mockImplementationOnce(async () => {
      await gate;
      f.container.running = true;
    });
    const pending = f.execute("a");
    await vi.waitFor(() => expect(f.container.start).toHaveBeenCalledOnce());
    expect(f.container.setInactivityTimeout).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    release();
    expect((await pending).status).toBe(202);
    expect(f.send.mock.calls.map(([req]) => req.method)).toEqual(["GET", "POST"]);
  });

  it("reports a startup failure if the runtime rejects the first VM operation", async () => {
    const f = fixture();
    f.container.setInactivityTimeout.mockRejectedValue(new Error("The container has not been started"));
    const response = await f.execute("a");
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ accepted: false, reason: "CONTAINER_START_FAILED" });
    expect(f.send).not.toHaveBeenCalled();
    expect(f.active()).toEqual({});
    expect(f.alarm()).toBeUndefined();
  });

  it("reports pending startup and checks the start deadline again after signing", async () => {
    const f = fixture();
    expect((await f.execute("expired", Date.now() - 1)).status).toBe(409);
    let unlock!: () => void;
    const gate = new Promise<void>(resolve => { unlock = resolve; });
    const signing = vi.spyOn(crypto.subtle, "sign").mockImplementationOnce(async () => {
      await gate;
      return new ArrayBuffer(32);
    });
    const deadline = Date.now() + 10_000;
    const pending = f.execute("pending", deadline);
    await vi.waitFor(() => expect(signing).toHaveBeenCalled());
    expect(await (await f.status()).json()).toEqual({ running: true });
    expect(await (await f.reclaim()).json()).toEqual({ running: true });
    expect(f.container.destroy).not.toHaveBeenCalled();
    vi.spyOn(Date, "now").mockReturnValue(deadline);
    unlock();
    const response = await pending;
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ accepted: false, reason: "CONTAINER_START_DEADLINE_EXCEEDED" });
    expect(f.container.start).not.toHaveBeenCalled();
    expect(await (await f.status()).json()).toEqual({ running: false });
    expect(f.alarm()).toBeUndefined();
  });

  it("times out unresponsive probes without posting or keeping an idle instance alive", async () => {
    const f = fixture();
    f.container.running = true;
    f.send.mockImplementation(() => new Promise<Response>(() => {}));
    vi.useFakeTimers();
    const pending = f.execute("a");
    await vi.advanceTimersByTimeAsync(25_001);
    const response = await pending;
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ accepted: false, reason: "CONTAINER_START_FAILED" });
    expect(f.send.mock.calls.every(([req]) => req.method === "GET" && req.signal.aborted)).toBe(true);
    expect(f.active()).toEqual({});
    expect(f.alarm()).toBeUndefined();
    expect(f.container.setInactivityTimeout).toHaveBeenLastCalledWith(20_000);
  });

  it("never retries a timed-out POST and cleans up the attempt", async () => {
    const f = fixture();
    f.container.running = true;
    f.send.mockResolvedValueOnce(new Response("ok")).mockImplementationOnce(() => new Promise<Response>(() => {}));
    vi.useFakeTimers();
    const failed = expect(f.execute("a")).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(10_001);
    await failed;
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.active()).toEqual({});
    expect(f.alarm()).toBeUndefined();
    expect(f.container.setInactivityTimeout).toHaveBeenLastCalledWith(20_000);
  });

  it("removes a rejected attempt without losing other active work", async () => {
    const f = fixture();
    await f.execute("a");
    f.send.mockResolvedValueOnce(new Response("ok")).mockResolvedValueOnce(new Response("busy", { status: 429 }));
    expect((await f.execute("b")).status).toBe(429);
    f.send.mockResolvedValueOnce(new Response("ok")).mockResolvedValueOnce(new Response("wrong lease", { status: 409 }));
    expect((await f.execute("a")).status).toBe(409);
    expect(Object.keys(f.active())).toEqual(["a"]);
    expect(f.alarm()).toBeDefined();
    await f.finish("a");
    expect(f.alarm()).toBeUndefined();
  });

  it("clears stopped attempts on alarm when no monitor notification arrives", async () => {
    const f = fixture();
    await f.execute("a");
    f.container.running = false;
    await f.instance.alarm();
    expect(f.active()).toEqual({});
    expect(f.alarm()).toBeUndefined();
  });

  it("drops stale attempts before a legacy cold restart and ignores the old monitor notification", async () => {
    const f = fixture("legacy");
    await f.execute("a");
    f.container.running = false;
    await f.execute("b");
    f.exits[0]!();
    await f.instance.alarm();
    expect(Object.keys(f.active())).toEqual(["b"]);
    f.container.running = false;
    f.exits[1]!();
    await vi.waitFor(() => expect(f.alarm()).toBeUndefined());
    expect(f.active()).toEqual({});
  });

  it("uses the local supervisor only without a container binding", async () => {
    const f = fixture("local");
    vi.stubGlobal("fetch", f.send);
    expect((await f.execute("a")).status).toBe(202);
    expect(f.send.mock.calls[0]![0].url).toBe("http://localhost:12345/execute");
    expect(f.container.start).not.toHaveBeenCalled();
    await f.finish("a");
    expect(f.alarm()).toBeUndefined();
  });

  it("retains legacy unnamed starts and keeps the status route private to the new class", async () => {
    const f = fixture("legacy");
    f.container.images = {};
    expect((await f.status()).status).toBe(404);
    expect((await f.execute("a")).status).toBe(202);
    const opts = f.container.start.mock.calls[0]![0];
    expect(opts).not.toHaveProperty("image");
    expect(opts).not.toHaveProperty("instance");
  });
});

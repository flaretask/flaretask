import { readFileSync } from "node:fs";
import { Miniflare, Response, type MiniflareFetcherBinding } from "miniflare";
import { describe, expect, it, onTestFinished, vi } from "vitest";

const origin = "https://flaretask.dev";
const route = origin + "/api/playground/runs";
const releaseId = "rel_playground123456789";
const clientIp = "192.0.2.11";
const hourMs = 60 * 60_000;
const summary = () => ({ task: "report.summary", rows: [2, 3], requestId: crypto.randomUUID() });
type Ticket = { runId: string; token: string; status: string };
type Call = { method: string; path: string; auth: string | null; body?: Record<string, unknown> };

// Only the quota tests load this subclass into Miniflare. Freeze the worker's
// clock so we can cross a rolling boundary exactly, before the cleanup alarm.
const quotaFixture = `
let nowMs = globalThis.Date.now()
const Date = class extends globalThis.Date { static now() { return nowMs } }
export class QuotaPlayground extends Playground {
  async fetch(request) {
    if (new URL(request.url).pathname !== "/fixture") return super.fetch(request)
    const { count, ageMs, spacingMs, ip, advanceMs = 0 } = await request.json()
    nowMs += advanceMs
    if (count) {
      const client = ip ? await hash(this.env.PLAYGROUND_KEY + "/client/" + ip) : null
      this.sql.exec(
        "WITH RECURSIVE seq(i) AS (VALUES(0) UNION ALL SELECT i + 1 FROM seq WHERE i + 1 < ?) " +
        "INSERT INTO tickets(request_key, created, client, fingerprint, task) " +
        "SELECT 'seed-' || i, ? + i * ?, COALESCE(?, 'client-' || i), 'seed', 'report.summary' FROM seq",
        count, nowMs - ageMs, spacingMs, client)
    }
    return new Response(null, { status: 204 })
  }
}
`;

function gateway(options: {
  enabled?: boolean;
  quotaFixture?: boolean;
  beforeCreate?: () => Promise<void>;
  reply?: (call: Call) => Response | undefined;
} = {}) {
  const calls: Call[] = [];
  const key = crypto.randomUUID();
  const tokens = new Map<string, string>();
  const createdAtMs = Date.now() - 2000;
  const tasks: MiniflareFetcherBinding = {
    type: "fetcher",
    async handler(req) {
      const { method } = req;
      const path = new URL(req.url).pathname;
      const auth = req.headers.get("authorization");
      const body = method === "POST" ? await req.json() as Call["body"] : undefined;
      const call = { method, path, auth, body };
      calls.push(call);
      const reply = options.reply?.(call);
      if (reply) return reply;
      if (method === "POST" && path === "/v1/runs" && auth === "Bearer " + key) {
        await options.beforeCreate?.();
        const runId = "run_s0_" + crypto.randomUUID().replaceAll("-", "").slice(0, 19);
        const publicAccessToken = crypto.randomUUID();
        tokens.set(runId, publicAccessToken);
        return Response.json({
          runId, publicAccessToken, status: "queued", releaseId, deduplicated: false,
        }, { status: 202 });
      }
      const runId = path.split("/")[3]!;
      if (method !== "GET" || !tokens.has(runId) || auth !== "Bearer " + tokens.get(runId)) {
        return Response.json({ error: "private upstream diagnostic" }, { status: 403 });
      }
      if (path === "/v1/runs/" + runId + "/logs") {
        return Response.json({ runId, chunks: 1, entries: [
          { message: "Averaged 2 rows", fields: { key } },
          { message: "Averaged 2 rows " + key },
          { message: "private upstream diagnostic" },
        ] });
      }
      if (path !== "/v1/runs/" + runId) return new Response(null, { status: 404 });
      return Response.json({
        runId, taskId: "report.summary", releaseId, projectId: "private-project",
        status: "succeeded", attemptCount: 1, createdAtMs, updatedAtMs: createdAtMs + 1000,
        output: { kind: "inline", json: { count: 2, mean: "2.50", private: key }, sizeBytes: 100 },
      });
    },
  };
  const exportName = options.quotaFixture ? "QuotaPlayground" : "Playground";
  const source = readFileSync(new URL("../apps/playground/worker.mjs", import.meta.url), "utf8");
  const mf = new Miniflare({
    host: "127.0.0.1", port: 0, cf: false,
    workers: [{
      dev: { outboundService: { type: "fetcher", handler: () => Response.error() } },
      config: {
        name: "playground", compatibilityDate: "2026-12-29",
        manifest: {
          mainModule: "worker.mjs",
          modules: { "worker.mjs": {
            type: "esm", contents: source + (options.quotaFixture ? quotaFixture : ""),
          } },
        },
        exports: { [exportName]: { type: "durable-object", storage: "sqlite" } },
        env: {
          PLAYGROUND: { type: "durable-object", worker: "playground", exportName },
          TASKS: tasks,
          PLAYGROUND_KEY: { type: "text", value: key },
          RELEASE_ID: { type: "text", value: releaseId },
          SITE_ORIGIN: { type: "text", value: origin },
          PUBLIC_RUNS: { type: "text", value: options.enabled === false ? "disabled" : "enabled" },
        },
      },
    }],
  });
  onTestFinished(() => mf.dispose());

  const post = (data: unknown, headers: Record<string, string> = {}) => mf.dispatchFetch(route, {
    method: "POST",
    headers: { origin, "content-type": "application/json", "cf-connecting-ip": clientIp, ...headers },
    body: typeof data === "string" ? data : JSON.stringify(data),
  });
  const read = (runId: string, token?: string, method = "GET") => mf.dispatchFetch(route + "/" + runId, {
    method, headers: { "cf-connecting-ip": clientIp, ...(token && { authorization: "Bearer " + token }) },
  });
  async function submit(data: unknown) {
    const response = await post(data);
    expect(response.status).toBe(202);
    return await response.json() as Ticket;
  }
  async function fixture(data: { count: number; ageMs: number; spacingMs: number; ip?: string } | { advanceMs: number }) {
    const ns = await mf.getDurableObjectNamespace("PLAYGROUND");
    const stub = ns.get(ns.idFromName("website"));
    const response = await stub.fetch("https://playground.internal/fixture", {
      method: "POST", body: JSON.stringify(data),
    });
    expect(response.status).toBe(204);
  }
  return { post, read, submit, calls, tokens, key, createdAtMs, fixture };
}

describe("Public playground gateway", () => {
  it("pins all three allowed tasks to the configured release and keeps upstream credentials private", async () => {
    const { submit, calls, tokens, key } = gateway();
    const rows = [-1e6, 1e6, ...Array(18).fill(0.25)];
    for (const task of ["report.summary", "daily.digest", "catalog.sync"]) {
      const ticket = await submit({ task, requestId: crypto.randomUUID(), ...(task === "report.summary" && { rows }) });
      const call = calls.at(-1)!;
      expect(call).toMatchObject({
        method: "POST", path: "/v1/runs", auth: "Bearer " + key,
        body: { taskId: task, input: task === "report.summary" ? { rows } : expect.any(Object),
          preferredReleaseId: releaseId, releaseMode: "strict", idempotencyKey: expect.any(String),
          issuePublicReadToken: { ttlSec: 900 } },
      });
      if (task !== "daily.digest") expect(call.body).not.toHaveProperty("delaySec");
      expect(ticket).toEqual({ runId: expect.any(String), token: expect.any(String), status: "queued" });
      expect(tokens.has(ticket.runId)).toBe(true);
      expect(ticket.token).not.toBe(tokens.get(ticket.runId));
      expect(ticket.token).not.toBe(key);
    }
    expect(new Set(calls.map(c => c.body?.idempotencyKey)).size).toBe(3);
  });

  it("schedules a digest at server time plus exactly the permitted delay, defaulting to five seconds", async () => {
    const { submit, post, calls } = gateway();
    for (const delaySec of [undefined, 3, 5, 10]) {
      const request = { task: "daily.digest", requestId: crypto.randomUUID(), delaySec };
      const started = Date.now();
      const accepted = await submit(request);
      const ended = Date.now();
      const body = calls.at(-1)!.body!;
      expect(body.delaySec).toBe(delaySec ?? 5);
      expect(body.input).toEqual({ scheduledAt: expect.any(String) });
      const scheduled = Date.parse((body.input as { scheduledAt: string }).scheduledAt);
      const delay = (delaySec ?? 5) * 1000;
      expect(scheduled).toBeGreaterThanOrEqual(started + delay);
      expect(scheduled).toBeLessThanOrEqual(ended + delay);
      if (delaySec === 3) {
        expect(await submit(request)).toEqual(accepted);
        expect((await post({ ...request, delaySec: 10 })).status).toBe(409);
      }
    }
    expect(calls).toHaveLength(4);
  });

  it("rejects cross-origin writes, non-JSON and oversized requests before dispatch", async () => {
    const { post, calls } = gateway();
    expect((await post(summary(), { origin: origin + ".invalid" })).status).toBe(403);
    expect((await post(summary(), { origin: "" })).status).toBe(403);
    expect((await post(summary(), { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await post(summary(), { "content-type": "text/plain" })).status).toBe(415);
    expect((await post(" ".repeat(1024) + JSON.stringify(summary()))).status).toBe(413);
    expect((await post("{")).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("accepts only strict task-specific input and a client request UUID", async () => {
    const { post, calls } = gateway();
    const invalid = [
      { ...summary(), task: "internal.admin" }, { ...summary(), task: "daily.digest" },
      { ...summary(), task: "catalog.sync" }, { ...summary(), releaseId: "rel_other" },
      { ...summary(), requestId: "bad" }, { ...summary(), requestId: undefined },
      { ...summary(), delaySec: 3 }, { task: "catalog.sync", requestId: crypto.randomUUID(), delaySec: 5 },
      { task: "daily.digest", requestId: crypto.randomUUID(), scheduledAt: new Date().toISOString() },
      ...[null, 0, 1, 3.5, "5", 11].map(delaySec => ({ task: "daily.digest", requestId: crypto.randomUUID(), delaySec })),
      ...[undefined, [], [null], ["1"], [true], [1e6 + 1], [-1e6 - 1], Array(21).fill(1)]
        .map(rows => ({ ...summary(), rows })),
      JSON.stringify(summary()).replace("[2,3]", "[1e999]"),
    ];
    for (const [i, body] of invalid.entries()) {
      expect((await post(body, { "cf-connecting-ip": "192.0.2." + (i + 1) })).status, JSON.stringify(body)).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  it("rejects simultaneous duplicates then reuses the accepted ticket only for identical input", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { post, submit, calls } = gateway({ beforeCreate: () => gate });
    const request = summary();
    const original = submit(request);
    try {
      await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 5000 });
      expect((await post(request)).status).toBe(409);
    } finally {
      release();
    }
    const accepted = await original;
    expect(await submit(request)).toEqual(accepted);
    expect((await post({ ...request, rows: [9] })).status).toBe(409);
    expect(calls).toHaveLength(1);
    const other = await post(request, { "cf-connecting-ip": "192.0.2.12" });
    expect(other.status).toBe(202);
    expect((await other.json() as Ticket).runId).not.toBe(accepted.runId);
    expect(calls[1]!.body?.idempotencyKey).not.toBe(calls[0]!.body?.idempotencyKey);
  });

  it("only exposes the matching run and projects safe output and exact log messages", async () => {
    const { submit, read, calls, createdAtMs, tokens } = gateway();
    const { runId, token } = await submit(summary());
    const other = await submit(summary());
    const response = await read(runId, token);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({
      runId, status: "succeeded", attemptCount: 1, createdAtMs, finishedAtMs: createdAtMs + 1000,
      output: { count: 2, mean: "2.50" }, logs: ["Averaged 2 rows"],
    });
    expect(calls.slice(2).map(c => c.path).sort()).toEqual(["/v1/runs/" + runId, "/v1/runs/" + runId + "/logs"]);
    for (const call of calls.slice(2)) expect(call.auth).toBe("Bearer " + tokens.get(runId));
    for (const bearer of [undefined, other.token, tokens.get(runId), crypto.randomUUID()]) {
      expect((await read(runId, bearer)).status).toBe(404);
    }
    for (const path of ["/input", "/logs", "/artifacts", "/cancel", "/rerun", "?token=" + token]) {
      const method = path === "/cancel" || path === "/rerun" ? "POST" : "GET";
      expect((await read(runId + path, token, method)).status).toBe(404);
    }
    expect((await read(runId, token, "DELETE")).status).toBe(405);
    expect(calls).toHaveLength(4);
  });

  it("hides upstream errors and refuses results for a different release", async () => {
    const { submit, read, calls } = gateway({
      reply({ method, path }) {
        if (method === "POST") return undefined;
        return Response.json({
          runId: path.split("/")[3], taskId: "report.summary", releaseId: "rel_other", status: "running",
          attemptCount: 1, createdAtMs: Date.now(), diagnostic: "private upstream diagnostic",
        });
      },
    });
    const { runId, token } = await submit(summary());
    const result = await read(runId, token);
    expect(result.status).toBe(502);
    expect(await result.json()).toEqual({ error: "TASK_SERVICE_ERROR" });
    expect(calls).toHaveLength(2);
    const unavailable = gateway({ reply: () => new Response("private upstream diagnostic", { status: 503 }) });
    const request = summary();
    const rejected = await unavailable.post(request);
    expect(rejected.status).toBe(502);
    expect(await rejected.json()).toEqual({ error: "TASK_SERVICE_ERROR" });
    expect((await unavailable.post(request)).status).toBe(409);
    expect(unavailable.calls).toHaveLength(1);
  });

  it("still returns the sanitized result if the log service is unavailable", async () => {
    const { submit, read } = gateway({
      reply: ({ path }) => path.endsWith("/logs") ? new Response("private log failure", { status: 503 }) : undefined,
    });
    const { runId, token } = await submit(summary());
    const response = await read(runId, token);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ output: { count: 2, mean: "2.50" }, logs: [] });
  });

  it("limits one IP to six starts per minute regardless of forwarded headers", async () => {
    const { post, calls } = gateway();
    for (let i = 1; i <= 7; i++) {
      const response = await post(summary(), { "x-forwarded-for": "192.0.2." + i });
      expect(response.status).toBe(i === 7 ? 429 : 202);
      if (i === 7) expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
    }
    expect((await post(summary(), { "cf-connecting-ip": "192.0.2.12" })).status).toBe(202);
    expect(calls).toHaveLength(7);
  });

  it("accepts the 181st submission in a rolling day", async () => {
    const { fixture, submit, calls } = gateway({ quotaFixture: true });
    await fixture({ count: 180, ageMs: 4 * hourMs, spacingMs: 60_000 });
    await submit(summary());
    expect(calls).toHaveLength(1);
  });

  it("allows 3000 starts site-wide per rolling 24 hours and restores one slot at a time", async () => {
    const { fixture, submit, post, calls } = gateway({ quotaFixture: true });
    await fixture({ count: 2999, ageMs: 24 * hourMs - 12_500, spacingMs: 28_000 });
    await submit(summary());
    const retry = summary();
    const otherIp = { "cf-connecting-ip": "192.0.2.12" };
    const denied = await post(retry, otherIp);
    expect(denied.status).toBe(429);
    expect(await denied.json()).toEqual({ error: "RATE_LIMITED" });
    expect(denied.headers.get("retry-after")).toBe("13");
    await fixture({ advanceMs: 12_499 });
    const early = await post(retry, otherIp);
    expect(early.status).toBe(429);
    expect(early.headers.get("retry-after")).toBe("1");
    expect(calls).toHaveLength(1);
    await fixture({ advanceMs: 1 });
    expect((await post(retry, otherIp)).status).toBe(202);
    const full = await post(summary());
    expect(full.status).toBe(429);
    expect(full.headers.get("retry-after")).toBe("28");
    expect(calls).toHaveLength(2);
  });

  it("limits one IP to 30 starts per hour without blocking other IPs", async () => {
    const hourly = gateway({ quotaFixture: true });
    await hourly.fixture({ count: 29, ageMs: hourMs - 10_000, spacingMs: 120_000, ip: clientIp });
    await hourly.submit(summary());
    const denied = await hourly.post(summary());
    expect(denied.status).toBe(429);
    expect(denied.headers.get("retry-after")).toBe("10");
    expect((await hourly.post(summary(), { "cf-connecting-ip": "192.0.2.12" })).status).toBe(202);
    expect(hourly.calls).toHaveLength(2);
  });

  it("limits all IPs combined to 12 starts per minute", async () => {
    const minute = gateway({ quotaFixture: true });
    await minute.fixture({ count: 11, ageMs: 55_000, spacingMs: 5_000 });
    await minute.submit(summary());
    const blocked = await minute.post(summary(), { "cf-connecting-ip": "192.0.2.12" });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBe("5");
    expect(minute.calls).toHaveLength(1);
  });

  it("fails closed without dispatching when public runs are disabled", async () => {
    const { post, calls } = gateway({ enabled: false });
    expect((await post(summary())).status).toBe(503);
    expect(calls).toEqual([]);
  });
});

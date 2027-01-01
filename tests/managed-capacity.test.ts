import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ManagedCapacityDO, instanceNamespace, managedKey } from "../apps/control-plane/src/do/managed-capacity.js";

const parts = ["tenant", "project", "staging", "enam", "node22-slim"];
const first = managedKey(parts, 0, 0);
const second = managedKey(parts, 0, 1);
const otherShard = managedKey(parts, 1, 0);
const legacy = parts.join(":") + ":slot-0";

type Guard = { name: string; reservationId: string; startByMs: number };

function fixture(limit: string | undefined, legacyStartBy?: number) {
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => db.close());
  if (legacyStartBy !== undefined) {
    db.exec("CREATE TABLE reservations (name TEXT PRIMARY KEY, start_by INTEGER NOT NULL)");
    db.prepare("INSERT INTO reservations VALUES (?, ?)").run(first, legacyStartBy);
  }
  // Keep SQLite's actual primary-key and conditional-write semantics across awaits.
  const sql = {
    exec(query: string, ...args: SQLInputValue[]) {
      if (!args.length && /^\s*(CREATE|ALTER)\b/i.test(query)) return db.exec(query);
      const statement = db.prepare(query);
      if (/^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(query)) {
        return { rowsWritten: Number(statement.run(...args).changes) };
      }
      const rows = statement.all(...args);
      return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows.values() };
    },
  };
  const probe = vi.fn(async (_name: string, _url: string, _method: string) => Response.json({ running: false }));
  const pauseProbe = () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    const started = new Promise<void>(resolve => {
      probe.mockImplementationOnce(() => { resolve(); return pending; });
    });
    return { started, finish };
  };
  const env = {
    MANAGED_MAX_INSTANCES: limit,
    DEFAULT_SLEEP_AFTER_SEC: "60",
    MANAGED_INSTANCE_DO: {
      getByName: (name: string) => ({
        fetch: (url: string, init?: RequestInit) => probe(name, url, init?.method ?? "GET"),
      }),
    },
  };
  const create = () => new ManagedCapacityDO({ storage: { sql } } as never, env as never);
  let capacity = create();
  const request = (path: string, body: string, method = "POST") =>
    capacity.fetch(new Request("https://capacity.internal" + path, { method, body }));
  const reserve = (name: string) => request("/reserve", name);
  const admit = async (name: string): Promise<Guard> => {
    const response = await reserve(name);
    expect(response.status).toBe(200);
    const guard = await response.json() as Omit<Guard, "name">;
    expect(guard.startByMs).toBe(Date.now() + 45_000);
    expect(guard.reservationId).toEqual(expect.stringMatching(/\S/));
    return { name, ...guard };
  };
  const settle = async ({ name, reservationId }: Pick<Guard, "name" | "reservationId">) => {
    const response = await request("/settle", JSON.stringify({ name, reservationId }));
    expect(response.status).toBe(204);
  };
  return { request, reserve, admit, settle, probe, pauseProbe, restart: () => { capacity = create(); } };
}

describe("ManagedCapacityDO", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_800_000_000_000);
  });
  afterEach(() => { vi.useRealTimers(); });

  it("counts physical slots across shards and refreshes the same ID even at capacity", async () => {
    const { admit, reserve, probe, restart } = fixture("2");
    const initial = await admit(first);
    await admit(otherShard);
    restart();
    expect((await reserve(second)).status).toBe(429);
    vi.setSystemTime(initial.startByMs - 1);
    expect((await admit(first)).startByMs).toBeGreaterThan(initial.startByMs);
    expect((await reserve(second)).status).toBe(429);
    expect(probe).not.toHaveBeenCalled();
  });

  it("transfers a settled, stopped slot repeatedly within the same millisecond, even after restart", async () => {
    const { admit, settle, probe, restart } = fixture("1");
    const now = Date.now();
    await settle(await admit(first));
    restart();
    expect(probe).not.toHaveBeenCalled();
    await settle(await admit(second));
    await settle(await admit(first));
    await admit(otherShard);
    expect(Date.now()).toBe(now);
    expect(probe.mock.calls).toEqual([first, second, first].map(name =>
      [name, "https://instance.internal/reclaim-idle", "POST"]));
  });

  it("requires all concurrent guards to settle, regardless of acknowledgement order", async () => {
    const { admit, reserve, settle, probe, restart } = fixture("1");
    const [a, b, c] = await Promise.all([admit(first), admit(first), admit(first)]);
    expect(new Set([a.reservationId, b.reservationId, c.reservationId]).size).toBe(3);
    await settle(c);
    restart();
    await settle(a);
    await settle(c);
    expect((await reserve(second)).status).toBe(429);
    expect(probe).not.toHaveBeenCalled();
    await settle(b);
    await admit(second);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("ignores foreign, unknown and stale acknowledgements after a slot is reused", async () => {
    const { reserve, admit, settle, probe } = fixture("2");
    const old = await admit(first);
    const other = await admit(second);
    await settle({ name: second, reservationId: old.reservationId });
    await settle({ name: first, reservationId: other.reservationId });
    await settle({ name: first, reservationId: crypto.randomUUID() });
    expect((await reserve(otherShard)).status).toBe(429);
    expect(probe).not.toHaveBeenCalled();
    await settle(old);
    const replacement = await admit(otherShard);
    await settle(replacement);
    const current = await admit(first);
    expect(current.reservationId).not.toBe(old.reservationId);
    await settle(old);
    expect((await reserve(otherShard)).status).toBe(429);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("protects a lost acknowledgement until its own startup deadline plus grace", async () => {
    const { admit, reserve, settle, probe, restart } = fixture("1");
    const lost = await admit(first);
    vi.setSystemTime(lost.startByMs - 1);
    await settle(await admit(first));
    restart();
    vi.setSystemTime(lost.startByMs + 1_000);
    expect((await reserve(second)).status).toBe(429);
    expect(probe).not.toHaveBeenCalled();
    vi.setSystemTime(lost.startByMs + 1_001);
    await admit(second);
    expect(probe).toHaveBeenCalledTimes(1);
    expect((await reserve(first)).status).toBe(429);
  });

  it("keeps a later startup protected when a prior guard expires and settles late", async () => {
    const { admit, reserve, settle, probe } = fixture("1");
    const older = await admit(first);
    vi.setSystemTime(older.startByMs - 1);
    const newer = await admit(first);
    vi.setSystemTime(older.startByMs + 1_001);
    expect((await reserve(second)).status).toBe(429);
    await settle(older);
    expect((await reserve(otherShard)).status).toBe(429);
    expect(probe).not.toHaveBeenCalled();
    await settle(newer);
    await admit(second);
  });

  it("preserves the old reservations.start_by deadline during schema rollover", async () => {
    const oldDeadline = Date.now() + 30_000;
    const { admit, reserve, settle, probe, restart } = fixture("1", oldDeadline);
    await settle(await admit(first));
    restart();
    vi.setSystemTime(oldDeadline + 1_000);
    expect((await reserve(second)).status).toBe(429);
    expect(probe).not.toHaveBeenCalled();
    vi.setSystemTime(oldDeadline + 1_001);
    await admit(second);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("retains a live instance but retries after 250 ms without the startup grace", async () => {
    const { admit, reserve, settle, probe } = fixture("1");
    await settle(await admit(first));
    probe.mockResolvedValueOnce(Response.json({ running: true }));
    expect((await reserve(second)).status).toBe(429);
    vi.setSystemTime(Date.now() + 249);
    expect((await reserve(otherShard)).status).toBe(429);
    expect(probe).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 2);
    await admit(second);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("retains the slot on unsuccessful or inconclusive status probes", async () => {
    const { admit, reserve, settle, probe } = fixture("1");
    await settle(await admit(first));
    probe.mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({}))
      .mockRejectedValueOnce(new Error("connection lost"));
    for (let n = 1; n <= 3; n++) {
      expect((await reserve(second)).status).toBe(429);
      vi.setSystemTime(Date.now() + 89_999);
      expect((await reserve(otherShard)).status).toBe(429);
      expect(probe).toHaveBeenCalledTimes(n);
      vi.setSystemTime(Date.now() + 2);
    }
    await admit(second);
    expect(probe).toHaveBeenCalledTimes(4);
  });

  it.each([false, true])("preserves a refresh during an outstanding running=%s probe", async running => {
    const { admit, reserve, probe, pauseProbe } = fixture("1");
    vi.setSystemTime((await admit(first)).startByMs + 1_001);
    const { started, finish } = pauseProbe();
    const contender = reserve(second);
    await started;
    await admit(first);
    finish(Response.json({ running }));
    expect((await contender).status).toBe(429);
    // Neither deleting the renewed row nor shortening it to the live-probe delay is safe.
    vi.setSystemTime(Date.now() + 7_000);
    expect((await reserve(otherShard)).status).toBe(429);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it.each([false, true, undefined])("discards a stale running=%s after a same-timestamp reserve and settle", async running => {
    const { admit, reserve, probe, settle, pauseProbe } = fixture("1");
    const initial = await admit(first);
    await settle(initial);
    const { started, finish } = pauseProbe();
    const contender = reserve(second);
    await started;
    const renewal = await admit(first);
    expect(renewal.startByMs).toBe(initial.startByMs);
    await settle(renewal);
    finish(Response.json({ running }));
    expect((await contender).status).toBe(429);
    // The stale response can neither transfer the instance nor defer the fresh probe.
    await admit(otherShard);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("allows only one concurrent reclaim probe per physical instance", async () => {
    const { admit, reserve, settle, probe, pauseProbe } = fixture("1");
    await settle(await admit(first));
    const { started, finish } = pauseProbe();
    const a = reserve(second);
    await started;
    const b = reserve(otherShard);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(probe).toHaveBeenCalledTimes(1);
    finish(Response.json({ running: false }));
    expect((await a).status).toBe(200);
    expect((await b).status).toBe(429);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, "", "0", "-1", "1.5", "invalid", "9007199254740992"])(
    "rejects an invalid instance limit %s", async limit => {
      const response = await fixture(limit).reserve(first);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "INVALID_MANAGED_MAX_INSTANCES" });
    }
  );

  it("rejects legacy IDs and wrong methods without consuming capacity", async () => {
    const { request, reserve, admit } = fixture("1");
    expect((await reserve(legacy)).status).toBe(400);
    expect((await request("/reserve", first, "PUT")).status).toBe(400);
    await admit(second);
  });

  it("rejects malformed settlements without dropping the guard", async () => {
    const { request, admit, reserve, probe } = fixture("1");
    const { reservationId } = await admit(first);
    for (const body of ["{", "null", "{}", JSON.stringify({ name: first }),
      JSON.stringify({ name: first, reservationId: "" }), JSON.stringify({ name: legacy, reservationId })]) {
      expect((await request("/settle", body)).status).toBe(400);
    }
    expect((await request("/settle", JSON.stringify({ name: first, reservationId }), "PUT")).status).toBe(400);
    expect((await reserve(second)).status).toBe(429);
    expect(probe).not.toHaveBeenCalled();
  });
});

describe("managed instance identity", () => {
  it("keeps the persisted v2 key stable and separates shards, slots and delimited components", () => {
    expect(first).toBe('ft-managed-v2/["tenant","project","staging","enam","node22-slim",0,0]');
    expect(new Set([first, second, otherShard]).size).toBe(3);
    expect(managedKey(["a:b", "c"], 0, 0)).not.toBe(managedKey(["a", "b:c"], 0, 0));
  });

  it.each(["legacy", "durable_object"])("routes old and new attempts by ID under %s dispatch", route => {
    const env = { MANAGED_CONTAINER_ROUTE: route, INSTANCE_DO: {}, MANAGED_INSTANCE_DO: {} };
    expect(instanceNamespace(env as never, legacy)).toBe(env.INSTANCE_DO);
    expect(instanceNamespace(env as never, first)).toBe(env.MANAGED_INSTANCE_DO);
  });
});

#!/usr/bin/env node
import { SelfHostedAgent } from "./index.js";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error("Set " + name + " before starting a trusted runner.");
  return value;
}

async function main() {
  if (["-h", "--help"].includes(process.argv[2] ?? "")) {
    console.log("flaretask-agent [start|status]   Environment: TASK_POOL_WS_URL, TASK_RUNNER_ID, TASK_RUNNER_TOKEN, TASK_RUNNER_SLOTS");
    return;
  }
  const mode = process.env.TASK_RUNNER_MODE ?? "process";
  const slots = Number(process.env.TASK_RUNNER_SLOTS ?? "4");
  const pool = new URL(required("TASK_POOL_WS_URL"));
  const local = ["127.0.0.1", "[::1]", "localhost"].includes(pool.hostname);
  if ((pool.protocol !== "wss:" && !(local && pool.protocol === "ws:")) ||
      pool.username || pool.password || pool.hash || pool.search ||
      !/^\/v1\/pools\/self-hosted(:|%3A)[^/]+\/connect$/i.test(pool.pathname)) {
    throw new Error("Use wss://HOST/v1/pools/self-hosted:POOL/connect. Plain ws is loopback only.");
  }
  if (!Number.isInteger(slots) || slots < 1 || slots > 1024) throw new Error("Set TASK_RUNNER_SLOTS between 1 and 1024.");
  if (mode !== "process" && mode !== "docker") throw new Error("Use TASK_RUNNER_MODE=process or docker.");
  const runnerId = required("TASK_RUNNER_ID");
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(runnerId)) throw new Error("Use a simple runner ID with letters, digits, - or _.");
  const origin = process.env.TASK_CONTROL_PLANE_URL ?? pool.origin.replace(/^ws/, "http");
  const url = new URL(origin);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1","[::1]"].includes(url.hostname)))) {
    throw new Error("Set TASK_CONTROL_PLANE_URL to an HTTPS origin.");
  }
  if (process.argv[2] === "status") {
    const res = await fetch(url.origin + "/healthz", { redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error("Control plane unavailable (" + res.status + ")");
    console.log(JSON.stringify({ runnerId, slots, pool: pool.href, controlPlaneReachable: true,
      tokenConfigured: Boolean(process.env.TASK_RUNNER_TOKEN), registration: "unchecked" }));
    return;
  }
  if (process.argv[2] && process.argv[2] !== "start") throw new Error("Use flaretask-agent start or status.");
  if (mode === "docker") {
    console.log("Note: TASK_RUNNER_MODE=docker reconciles labeled orphan containers; tasks execute as local child processes.");
  }
  const agent = new SelfHostedAgent({
    poolWsUrl: pool.href, controlPlaneHttpUrl: url.origin, runnerId,
    runnerToken: required("TASK_RUNNER_TOKEN"), totalSlots: slots,
    capabilities: (process.env.TASK_RUNNER_CAPS ?? "").split(",").filter(Boolean),
    executionMode: mode, autoReconnect: true,
  });
  await agent.start();
  console.log("Connected runner " + runnerId + " with " + slots + " slots. Run trusted code only.");
  const monitor = setInterval(() => {
    if (agent.isRevoked || agent.isStopped) {
      clearInterval(monitor);
      if (agent.isRevoked) {
        console.error("Runner credential revoked or rejected by control plane.");
        process.exitCode = 1;
      }
    }
  }, 1000);
  function stop() { clearInterval(monitor); void agent.stop(); }
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });

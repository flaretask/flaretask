# FlareTask agent

Run trusted tasks in your own environment through an outbound WebSocket. Install the agent in a dedicated runner project using Node.js 24 (minimum 22.19.0).

```sh
npm install @flaretask/agent
npm exec -- flaretask-agent --help
```

[Register the runner](https://flaretask.dev/docs/runners) in a dedicated pool, then supply `TASK_POOL_WS_URL` (for example, `wss://tasks.example.com/v1/pools/self-hosted:render/connect`), `TASK_RUNNER_ID` and `TASK_RUNNER_TOKEN` through your service manager. `TASK_RUNNER_SLOTS` defaults to 4.

Run `npm exec -- flaretask-agent status` to check configuration and control plane health. Use `npm exec -- flaretask-agent start` to connect. Supervise this process and configure restarts for disconnections. Attempts execute in Node child processes with host access. Keep pool credentials and service logs private.

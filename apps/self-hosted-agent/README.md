# FlareTask agent

Run trusted tasks in your own environment through an outbound WebSocket. Register the runner in a dedicated pool, then supply TASK_POOL_WS_URL (wss://tasks.example.com/v1/pools/self-hosted:render/connect), TASK_RUNNER_ID and TASK_RUNNER_TOKEN through your service manager. TASK_RUNNER_SLOTS defaults to 4.

Run `flaretask-agent status` to check configuration and control plane health. Registration is only attempted on `flaretask-agent start`. Supervise this process and configure restarts for disconnections. Attempts execute in Node child processes with host access. Keep pool credentials and service logs private.

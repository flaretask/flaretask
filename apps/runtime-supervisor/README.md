# FlareTask runtime supervisor

Node executor used by the FlareTask agent and local playground. The control plane supplies verified bundles and attempt-scoped callbacks. Keep the HTTP listener on an isolated network accessible only to the scheduler. Run trusted code only. A child process does not provide tenant isolation. Developers can try the runtime via the starter's `npm run dev`.

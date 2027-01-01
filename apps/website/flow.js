// A single simulated workload keeps running as the execution target changes.
;(() => {
  const flow = document.querySelector(".flow")
  if (!flow) return
  let managed = true
  let serverCount = 2
  const get = (selector) => flow.querySelector(selector)
  const all = (selector) => [...flow.querySelectorAll(selector)]
  const text = (en, zh) => (document.documentElement.lang === "en" ? en : zh)
  const modes = all("[data-executor]")
  const racks = all(".machine")
  const containers = all(".container-slot")
  const meter = all(".queue-meter i")
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)")
  const batch = get("[data-batch]")
  const less = get('[data-scale="-1"]')
  const more = get('[data-scale="1"]')
  const branches = all(".task-branch")
  const durations = [2700, 3300, 2500, 3400]
  const interval = 750
  const reset = get("[data-reset]")
  const packet = get(".request-packet")
  flow.style.setProperty("--request-period", interval + "ms")
  const current = {
    phase: "ready",
    capacity: containers.length,
    sent: 0,
    untilSend: interval,
    queue: [],
    submitted: branches.map(() => 0),
    completed: branches.map(() => 0),
    slots: Array(Math.max(containers.length, racks.length)).fill(null),
  }
  let visible = false,
    timer,
    lastTick

  const defaultHint = get(".flow-status").textContent
  function describe(draining) {
    const { phase, capacity } = current
    if (current.slots.some((slot) => slot && slot.managed !== managed)) {
      return text(
        "Active tasks finish where they started. The new selection applies to the next dispatch.",
        "运行中的任务在原处完成，下次分发将使用新选择的执行环境。",
      )
    }
    if (draining)
      return phase === "paused"
        ? text(
            "Resume to finish the active runs on the dimmed servers.",
            "继续演示，完成变暗服务器上的任务。",
          )
        : text(
            "In this demo, dimmed servers finish their current tasks before leaving.",
            "演示中，变暗的服务器会先完成当前任务再退出。",
          )
    if (phase === "paused")
      return text("Demo paused. Resume to send more requests.", "演示已暂停。继续后，应用将恢复发送请求。")
    if (current.queue.length === meter.length && capacity === 0)
      return text(
        "The demo pauses incoming requests at 12 queued tasks. Add a server to resume.",
        "演示队列已满 12 个任务，暂缓发送。接入服务器后即可继续。",
      )
    if (capacity === 0)
      return text(
        "Tasks stay queued on Cloudflare. Add a server to process them.",
        "任务仍在 Cloudflare 上排队。接入一台服务器即可处理。",
      )
    if (current.queue.length === meter.length)
      return text(
        "The demo limits the backlog to 12 tasks. New requests resume as space opens up.",
        "演示队列上限为 12 个任务。出现空位后，应用会继续发送请求。",
      )
    if (!managed && capacity === racks.length)
      return text(
        "Four servers can run four tasks in parallel with the same release.",
        "四台服务器可并行执行四个任务，无需重新发布。",
      )
    return managed
      ? defaultHint
      : text(
          "Add a server to run more tasks in parallel. Cloudflare still manages the queue.",
          "增加服务器可提高并发量，任务队列仍由 Cloudflare 管理。",
        )
  }

  function render() {
    const { phase, completed, capacity, slots, queue } = current
    const active = slots.filter(Boolean).length
    const finished = completed.reduce((sum, count) => sum + count, 0)
    const retiring = slots.slice(capacity).filter((slot) => slot?.managed === managed).length
    const online = capacity + retiring
    flow.dataset.phase = phase
    flow.classList.toggle("waiting", online === 0)
    reset.disabled = phase === "ready"
    flow.classList.toggle("backpressure", queue.length === meter.length)
    flow.classList.toggle("offscreen", !visible || document.hidden)
    get("[data-sent]").textContent = current.sent
    branches.forEach((branch, i) => {
      const progress = branch.querySelector("progress")
      const busy = slots.some((slot) => slot?.task === i)
      const submitted = current.submitted[i]
      const state = busy ? "running" : !submitted ? "idle" : completed[i] === submitted ? "done" : "queued"
      branch.dataset.state = state
      branch.querySelector(".task-state").textContent = {
        running: phase === "paused" ? text("Paused", "已暂停") : text("Running", "运行中"),
        queued: text("Queued", "排队中"),
        idle: text("Ready", "待命"),
        done: text("Done", "已完成"),
      }[state]
      progress.max = Math.max(1, submitted)
      progress.value = completed[i]
      branch.querySelector(".task-count span").textContent = submitted
      branch.querySelector(".task-count").hidden = !submitted || submitted >= 100
      branch.querySelector(".task-count b").textContent = completed[i]
    })
    get("[data-queued]").textContent = queue.length
    get("[data-waiting]").textContent = queue.length
    meter.forEach((mark, i) => mark.classList.toggle("filled", i < queue.length))
    get("[data-active]").textContent = active
    get("[data-active-label]").textContent =
      phase === "paused" ? text("paused", "暂停") : text("running", "运行")
    get("[data-finished]").textContent = finished
    if (managed) {
      containers.forEach((node, i) => node.classList.toggle("busy", Boolean(slots[i]?.managed)))
    } else {
      const count = get("[data-servers]")
      if (count.textContent !== String(capacity)) count.textContent = capacity
      const unit = get("[data-unit]")
      const label = retiring ? text(" target", " 台目标") : text(" online", " 台在线")
      if (unit.textContent !== label) unit.textContent = label
      more.disabled = capacity === racks.length
      less.disabled = capacity === 0
      get(".empty-rack").hidden = online > 0
      racks.forEach((node, i) => {
        const busy = slots[i]?.managed === false
        node.hidden = i >= capacity && !busy
        node.classList.toggle("busy", busy)
        node.classList.toggle("retiring", i >= capacity)
      })
    }
    get("[data-batch] span").textContent = {
      ready: text("Run demo", "运行演示"),
      running: text("Pause demo", "暂停演示"),
      paused: text("Resume", "继续演示"),
    }[phase]
    const hint = get(".flow-status")
    const message = describe(retiring)
    if (message !== hint.textContent) hint.textContent = message
    // Align the visible request with its arrival even after a pause or tab change.
    const animation = packet.getAnimations()[0]
    if (animation) animation.currentTime = interval - current.untilSend
  }

  function advance() {
    clearTimeout(timer)
    const now = performance.now()
    const elapsed = lastTick === undefined ? 0 : now - lastTick
    lastTick = undefined
    const { slots, capacity, queue, completed } = current
    // A retiring slot finishes its run, but cannot pick up a new one.
    slots.forEach((slot, i) => {
      if (!slot) return
      slot.remaining -= elapsed
      if (slot.remaining <= 0) {
        completed[slot.task]++
        slots[i] = null
      }
    })
    // Only accept work that has reached the scheduler. A full demo queue
    // temporarily stops the caller, without dropping already accepted jobs.
    if (elapsed && queue.length < meter.length) {
      current.untilSend -= elapsed
      if (current.untilSend <= 0) {
        const task = current.sent % branches.length
        current.submitted[task]++
        current.sent++
        queue.push(task)
        current.untilSend = interval
      }
    }
    if (current.phase === "running") {
      // Keep one run per branch in this example so parallel work is easy to see.
      for (let i = 0; i < capacity && queue.length; i++) {
        if (slots[i]) continue
        const index = queue.findIndex((task) => !slots.some((slot) => slot?.task === task))
        if (index === -1) break
        const [task] = queue.splice(index, 1)
        slots[i] = { task, managed, remaining: durations[task] }
      }
      const next = Math.min(
        queue.length < meter.length ? current.untilSend : Infinity,
        ...slots.map((slot) => slot?.remaining ?? Infinity),
      )
      if (visible && !document.hidden && Number.isFinite(next)) {
        lastTick = now
        timer = setTimeout(advance, Math.ceil(next))
      }
    }
    render()
  }

  for (const button of modes) {
    button.onclick = () => {
      const mode = button.dataset.executor
      if (flow.dataset.mode === mode) return
      managed = mode === "managed"
      current.capacity = managed ? containers.length : serverCount
      flow.dataset.mode = mode
      get(".pool-node").inert = managed
      get(".managed-node").inert = !managed
      for (const choice of modes) choice.setAttribute("aria-pressed", String(choice === button))
      advance()
    }
  }
  for (const btn of [less, more]) {
    btn.onclick = () => {
      if (managed) return
      serverCount += Number(btn.dataset.scale)
      current.capacity = serverCount
      advance()
    }
  }
  reset.onclick = () => {
    current.phase = "ready"
    lastTick = undefined
    current.sent = 0
    current.untilSend = interval
    current.queue = []
    current.submitted.fill(0)
    current.completed.fill(0)
    current.slots.fill(null)
    advance()
  }
  batch.onclick = () => {
    autoplay = false
    current.phase = current.phase === "running" ? "paused" : "running"
    advance()
  }
  reduce.addEventListener("change", () => {
    if (!reduce.matches) return
    if (current.phase === "running") current.phase = "paused"
    advance()
  })
  let autoplay = true
  const observe = new IntersectionObserver(
    ([entry]) => {
      visible = entry.isIntersecting
      if (entry.intersectionRatio >= 0.55 && autoplay) {
        if (current.phase === "ready" && !reduce.matches) current.phase = "running"
        autoplay = false
      }
      advance()
    },
    { threshold: [0, 0.55] },
  )
  observe.observe(flow)
  document.addEventListener("visibilitychange", advance)
  render()
})()

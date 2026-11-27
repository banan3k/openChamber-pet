// Keep the pet runtime's event format independent of OpenCode's transport API.
function petEvent(event) {
  const properties = event.data || {}
  switch (event.type) {
    case "session.execution.started":
    case "session.step.started":
      return { type: "session.status", properties: { ...properties, status: { type: "busy" } } }
    case "session.execution.succeeded":
    case "session.execution.interrupted":
      return { type: "session.idle", properties }
    case "session.created":
      return { type: event.type, properties: { ...properties, info: { ...properties, id: properties.sessionID } } }
    case "session.renamed":
      return { type: "session.updated", properties: { ...properties, info: { title: properties.title } } }
    case "session.execution.failed":
      return { type: "session.error", properties }
    case "form.created":
      return { type: "question.asked", properties: properties.form || {} }
    case "form.replied":
      return { type: "question.replied", properties }
    case "form.cancelled":
      return { type: "question.rejected", properties }
    case "shell.created":
    case "session.shell.started": {
      const shell = properties.info || properties.shell
      return { type: "background.started", properties: {
        shellID: shell?.id,
        sessionID: properties.sessionID || shell?.metadata?.sessionID,
        status: shell?.status,
      } }
    }
    case "shell.exited":
    case "shell.deleted":
    case "session.shell.ended":
      return { type: "background.finished", properties: { shellID: properties.id || properties.shell?.id } }
    default:
      return { type: event.type, properties }
  }
}

function createPetEventMapper() {
  const calls = new Map()
  const question = (type, id, call) => ({ type, properties: { sessionID: call.sessionID, id: `tool:${id}` } })
  return (event) => {
    const data = event.data || {}
    const id = JSON.stringify([data.sessionID, data.assistantMessageID, data.id])
    if (event.type === "session.tool.input.started") {
      if (data.name === "openchamber_render" || data.name === "openchamber") {
        calls.set(id, { sessionID: data.sessionID, name: data.name, waiting: false })
      }
      return []
    }
    const call = calls.get(id)
    if (event.type === "session.tool.called" && call) {
      // Render pages wait inside the tool; they do not emit OpenCode form events.
      // Match OpenChamber's nested/flattened input and boolean normalization.
      const { parameters, ...flattened } = data.input || {}
      const args = { ...flattened, ...(parameters || {}) }
      const action = args.action ?? (call.name === "openchamber_render" ? "render.page" : null)
      if (action === "render.page" && (args.awaitAnswer === true || args.awaitAnswer === "true")) {
        call.waiting = true
        return [question("question.asked", id, call)]
      }
    }
    if (event.type === "session.tool.success" || event.type === "session.tool.failed") {
      calls.delete(id)
      return call?.waiting ? [question("question.replied", id, call)] : []
    }
    const settled = []
    if (["session.execution.succeeded", "session.execution.interrupted", "session.execution.failed", "session.deleted"].includes(event.type)) {
      for (const [key, pending] of calls) {
        if (pending.sessionID !== data.sessionID) continue
        calls.delete(key)
        if (pending.waiting) settled.push(question("question.rejected", key, pending))
      }
    }
    return [...settled, petEvent(event)]
  }
}

export async function registerPetIntegration(ctx, hooks) {
  await ctx.tool.transform((editor) => {
    for (const [name, tool] of Object.entries(hooks.tool || {})) {
      editor.add({
        name,
        description: tool.description,
        input: { type: "object", properties: tool.args, additionalProperties: false },
        async execute(input, context) {
          const session = await ctx.session.get({ sessionID: context.sessionID })
          const result = await tool.execute(input, { directory: session.location.directory })
          return { content: result.output }
        },
      })
    }
  })

  if (!hooks.toggle) throw new Error("Pet window could not start. Check the openchamber-pet startup log and pet assets.")

  await ctx.command.transform((editor) => {
    editor.add({
      name: "pet",
      description: "Toggle the OpenChamber pet visibility",
      async execute() {
        hooks.toggle()
      },
    })
  })

  const controller = new AbortController()
  const changedDuringSnapshot = new Set()
  const changedShellsDuringSnapshot = new Set()
  const deletedDuringSnapshot = new Set()
  const mapEvent = createPetEventMapper()
  let seeding = true
  const events = (async () => {
    try {
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
        for (const mapped of mapEvent(event)) {
          // Global forms (such as MCP setup) do not belong to a session bubble.
          if (event.type.startsWith("form.") && (!mapped.properties.sessionID || mapped.properties.sessionID === "global")) continue
          if (seeding && ["session.status", "session.idle", "session.error", "session.deleted", "permission.asked", "question.asked", "question.replied", "question.rejected"].includes(mapped.type)) {
            changedDuringSnapshot.add(mapped.properties.sessionID)
          }
          if (seeding && mapped.type.startsWith("background.")) changedShellsDuringSnapshot.add(mapped.properties.shellID)
          if (seeding && mapped.type === "session.deleted") deletedDuringSnapshot.add(mapped.properties.sessionID)
          await hooks.event({ event: mapped })
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) console.error("[openchamber-pet] Event subscription failed:", error)
    }
  })()

  // The stream is live-only: work that began before setup needs an initial snapshot.
  // Subscribe first, then avoid overwriting newer lifecycle events with that snapshot.
  await Promise.all([(async () => {
    try {
      const active = await ctx.session.active()
      for (const sessionID of Object.keys(active)) {
        if (changedDuringSnapshot.has(sessionID)) continue
        await hooks.event({ event: { type: "session.status", properties: { sessionID, status: { type: "busy" } } } })
      }
    } catch (error) {
      console.error("[openchamber-pet] Could not load active sessions:", error)
    }
  })(), (async () => {
    try {
      if (!ctx.shell?.list) return
      const shells = await ctx.shell.list()
      for (const info of shells.data) {
        if (info.status !== "running" || changedShellsDuringSnapshot.has(info.id) || deletedDuringSnapshot.has(info.metadata?.sessionID)) continue
        await hooks.event({ event: petEvent({ type: "shell.created", data: { info } }) })
      }
    } catch (error) {
      console.error("[openchamber-pet] Could not load running shells:", error)
    }
  })()])
  seeding = false
  changedDuringSnapshot.clear()
  changedShellsDuringSnapshot.clear()
  deletedDuringSnapshot.clear()

  let disposed = false
  return async () => {
    if (disposed) return
    disposed = true
    controller.abort()
    await events
    await hooks.dispose?.()
  }
}

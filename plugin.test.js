import assert from "node:assert/strict"
import { test } from "node:test"
import { once } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import plugin, { removeLegacyPetCommand } from "./index.js"
import { registerPetIntegration } from "./lib/opencode.js"
import { createPetServer } from "./lib/server.js"
import { PetBrain } from "./lib/brain.js"
import { macAgentElectron } from "./lib/launcher.js"

test("macOS launches the pet from a cached LSUIElement copy of Electron.app", { skip: process.platform !== "darwin" }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pet-launcher-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const bundle = path.join(root, "dist", "Electron.app")
  fs.mkdirSync(path.join(bundle, "Contents", "MacOS"), { recursive: true })
  fs.writeFileSync(path.join(bundle, "Contents", "MacOS", "Electron"), "")
  const plist = path.join(bundle, "Contents", "Info.plist")
  fs.writeFileSync(plist, '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleName</key><string>Electron</string></dict></plist>')
  const cache = path.join(root, "cache")

  const agent = macAgentElectron(path.join(bundle, "Contents", "MacOS", "Electron"), cache)
  assert.ok(agent.startsWith(cache + path.sep))
  assert.ok(agent.endsWith(path.join("Electron.app", "Contents", "MacOS", "Electron")))
  const copied = fs.readFileSync(path.join(agent, "..", "..", "Info.plist"), "utf8")
  assert.match(copied, /<key>LSUIElement<\/key>\s*<true\/>/)
  assert.doesNotMatch(fs.readFileSync(plist, "utf8"), /LSUIElement/)
  assert.equal(macAgentElectron(path.join(bundle, "Contents", "MacOS", "Electron"), cache), agent)
  assert.equal(macAgentElectron("/usr/local/bin/electron", cache), "/usr/local/bin/electron")
})

test("pet size defaults, validation, and saved selection survive server recreation", async (t) => {
  let savedSize
  const server = createPetServer({ pets: [], defaultPetId: null, onSize: (size) => { savedSize = size } })
  await server.start(0)
  t.after(() => server.close())
  const state = () => fetch(`${server.origin}/state`).then((res) => res.json())
  assert.equal((await state()).size, "medium")
  for (const size of ["small", "big", "medium", "big"]) {
    const res = await fetch(`${server.origin}/size`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ size }),
    })
    assert.equal(res.status, 200)
    assert.equal(savedSize, size)
    assert.equal((await state()).size, size)
  }
  const invalid = await fetch(`${server.origin}/size`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ size: "huge" }),
  })
  assert.equal(invalid.status, 400)
  assert.equal((await state()).size, "big")
  const restored = createPetServer({ pets: [], defaultPetId: null, defaultSize: savedSize })
  await restored.start(0)
  t.after(() => restored.close())
  assert.equal((await fetch(`${restored.origin}/state`).then((res) => res.json())).size, "big")
})

async function replayPetEvents(t, events, { active = {}, shells = [], shellList = async () => ({ data: shells }) } = {}) {
  const brain = new PetBrain({ onState() {} })
  t.after(() => brain.dispose())
  const ready = Promise.withResolvers()
  const cleanup = await registerPetIntegration({
    tool: { transform: async (transform) => transform({ add() {} }) },
    command: { transform: async (transform) => transform({ add() {} }) },
    session: { active: async () => active },
    shell: { list: shellList },
    event: {
      async *subscribe({ signal }) {
        for (const event of events) {
          if (typeof event === "function") await event(brain)
          else yield event
        }
        ready.resolve()
        await once(signal, "abort")
      },
    },
  }, {
    toggle() {},
    event: async ({ event }) => brain.handleEvent(event),
  })
  t.after(cleanup)
  await ready.promise
  return brain
}

function shellCreated(id, sessionID) {
  return { type: "shell.created", data: { info: {
    id, status: "running", command: "codex exec --ephemeral 'Generate image'",
    cwd: "/project", shell: "/bin/zsh", file: "/output",
    metadata: { sessionID }, time: { started: 1 },
  } } }
}

function renderQuestion(id, sessionID, parameters = { awaitAnswer: true }) {
  const data = { sessionID, assistantMessageID: "msg_review", id }
  return [
    { type: "session.tool.input.started", data: { ...data, name: "openchamber_render" } },
    { type: "session.tool.called", data: { ...data, input: { action: "render.page", parameters }, executed: false } },
    { type: "session.tool.progress", data: { ...data, metadata: { openchamber_render: { action: "render.page" } } } },
  ]
}

test("an OpenChamber feedback page shows the question indicator", async (t) => {
  const brain = await replayPetEvents(t, [
    { type: "session.execution.started", data: { sessionID: "ses_review" } },
    ...renderQuestion("call_review", "ses_review"),
  ])
  assert.equal(brain.tasks[0].status, "waiting")
  assert.equal(brain.state, "waiting")
})

for (const type of ["session.tool.success", "session.tool.failed"]) {
  test(`${type} clears only the completed feedback page`, async (t) => {
    const observations = []
    const brain = await replayPetEvents(t, [
      ...renderQuestion("call_first", "ses_review"),
      ...renderQuestion("call_second", "ses_review"),
      { type, data: { sessionID: "ses_review", assistantMessageID: "msg_review", id: "call_first" } },
      (brain) => observations.push(brain.tasks[0].status),
      { type, data: { sessionID: "ses_review", assistantMessageID: "msg_review", id: "call_second" } },
    ])
    assert.deepEqual(observations, ["waiting"])
    assert.equal(brain.tasks[0].status, "working")
  })
}

test("answering a feedback page preserves a separate native question", async (t) => {
  const brain = await replayPetEvents(t, [
    { type: "form.created", data: { form: { id: "frm_question", sessionID: "ses_review" } } },
    ...renderQuestion("call_review", "ses_review"),
    { type: "session.tool.success", data: { sessionID: "ses_review", assistantMessageID: "msg_review", id: "call_review" } },
  ])
  assert.equal(brain.tasks[0].status, "waiting")
})

test("background activity and other sessions do not clear a feedback question", async (t) => {
  const brain = await replayPetEvents(t, [
    ...renderQuestion("call_review", "ses_review"),
    shellCreated("sh_background", "ses_review"),
    { type: "session.step.started", data: { sessionID: "ses_review" } },
    ...renderQuestion("call_review", "ses_other"),
    { type: "session.tool.success", data: { sessionID: "ses_other", assistantMessageID: "msg_review", id: "call_review" } },
    { type: "shell.exited", data: { id: "sh_background", status: "exited" } },
  ])
  assert.equal(brain.tasks.find((task) => task.id === "ses_review").status, "waiting")
  assert.equal(brain.tasks.find((task) => task.id === "ses_other").status, "working")
  assert.equal(brain.state, "waiting")
})

for (const type of ["session.execution.interrupted", "session.execution.failed", "session.deleted"]) {
  test(`${type} releases a feedback wait even without a tool completion`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const brain = await replayPetEvents(t, [
      ...renderQuestion("call_review", "ses_review"),
      { type, data: { sessionID: "ses_review" } },
    ])
    t.mock.timers.tick(5000)
    assert.equal(brain.tasks.length, 0)
    assert.equal(brain.state, "idle")
  })
}

for (const parameters of [{}, { awaitAnswer: false }, { awaitAnswer: "false" }, { answerLater: true }, { share: { recipients: ["Reviewer"] } }]) {
  test(`a nonblocking page does not mark the pet waiting: ${JSON.stringify(parameters)}`, async (t) => {
    const brain = await replayPetEvents(t, [
      { type: "session.execution.started", data: { sessionID: "ses_review" } },
      ...renderQuestion("call_review", "ses_review", parameters),
    ])
    assert.equal(brain.tasks[0].status, "working")
  })
}

test("feedback waits accept flattened inputs and string booleans like OpenChamber", async (t) => {
  const events = renderQuestion("call_review", "ses_review")
  events[1].data.input = { awaitAnswer: "true" }
  const brain = await replayPetEvents(t, events)
  assert.equal(brain.tasks[0].status, "waiting")
})

test("a feedback question arriving during startup wins over the active snapshot", async (t) => {
  const snapshot = Promise.withResolvers()
  const brain = await replayPetEvents(t, [
    ...renderQuestion("call_review", "ses_review"),
    () => snapshot.resolve({ ses_review: { type: "running" } }),
  ], { active: snapshot.promise })
  assert.equal(brain.tasks[0].status, "waiting")
})

test("a background shell keeps the pet working after the assistant finishes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const brain = await replayPetEvents(t, [
    { type: "session.execution.started", data: { sessionID: "ses_background" } },
    shellCreated("sh_codex", "ses_background"),
    { type: "session.execution.succeeded", data: { sessionID: "ses_background" } },
  ])
  t.mock.timers.tick(5000)
  assert.equal(brain.tasks[0].status, "working")
  assert.equal(brain.state, "working")
})

for (const status of ["exited", "killed", "timeout", "deleted"]) {
  test(`a ${status} background shell releases its bubble when the assistant is idle`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const brain = await replayPetEvents(t, [
      { type: "session.execution.started", data: { sessionID: "ses_background" } },
      shellCreated("sh_codex", "ses_background"),
      { type: "session.execution.succeeded", data: { sessionID: "ses_background" } },
      { type: status === "deleted" ? "shell.deleted" : "shell.exited", data: { id: "sh_codex", status } },
    ])
    assert.equal(brain.tasks[0].status, "done")
    assert.equal(brain.state, "review")
    t.mock.timers.tick(5000)
    assert.equal(brain.tasks.length, 0)
    assert.equal(brain.state, "idle")
  })
}

test("a shell exiting does not end the assistant's active turn", async (t) => {
  const brain = await replayPetEvents(t, [
    { type: "session.execution.started", data: { sessionID: "ses_background" } },
    shellCreated("sh_codex", "ses_background"),
    { type: "shell.exited", data: { id: "sh_codex", status: "exited" } },
  ])
  assert.equal(brain.tasks[0].status, "working")
  assert.equal(brain.state, "working")
})

test("multiple shells are tracked by ID across duplicate shell event channels", async (t) => {
  const first = shellCreated("sh_first", "ses_background")
  const brain = await replayPetEvents(t, [
    first,
    { type: "session.shell.started", data: { sessionID: "ses_background", shell: first.data.info } },
    shellCreated("sh_second", "ses_background"),
    { type: "shell.exited", data: { id: "sh_first", status: "exited" } },
    { type: "session.shell.ended", data: { sessionID: "ses_background", shell: { ...first.data.info, status: "exited" } } },
    (brain) => assert.equal(brain.tasks[0].status, "working"),
    { type: "shell.exited", data: { id: "sh_second", status: "exited" } },
  ])
  assert.equal(brain.tasks[0].status, "done")
})

test("other sessions and animation timers do not hide background work", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const brain = await replayPetEvents(t, [
    shellCreated("sh_codex", "ses_background"),
    { type: "session.execution.started", data: { sessionID: "ses_other" } },
    { type: "session.execution.succeeded", data: { sessionID: "ses_other" } },
    { type: "session.created", data: { sessionID: "ses_new" } },
  ])
  t.mock.timers.tick(5000)
  assert.equal(brain.state, "working")
  assert.equal(brain.tasks.length, 1)
  assert.equal(brain.tasks[0].id, "ses_background")
  assert.equal(brain.tasks[0].status, "working")
})

test("background work preserves a pending question indicator", async (t) => {
  const brain = await replayPetEvents(t, [
    { type: "form.created", data: { form: { id: "frm_question", sessionID: "ses_background" } } },
    shellCreated("sh_codex", "ses_background"),
    { type: "session.execution.succeeded", data: { sessionID: "ses_background" } },
    { type: "shell.exited", data: { id: "sh_codex", status: "exited" } },
  ])
  assert.equal(brain.tasks[0].status, "waiting")
  assert.equal(brain.state, "waiting")
})

test("startup restores running session shells but ignores exited and unowned shells", async (t) => {
  const running = shellCreated("sh_codex", "ses_background").data.info
  const brain = await replayPetEvents(t, [], { shells: [
    running,
    { ...running, id: "sh_done", status: "exited", metadata: { sessionID: "ses_done" } },
    { ...running, id: "sh_unowned", metadata: {} },
  ] })
  assert.equal(brain.state, "working")
  assert.equal(brain.tasks.length, 1)
  assert.equal(brain.tasks[0].id, "ses_background")
})

for (const event of [
  { type: "shell.exited", data: { id: "sh_codex", status: "exited" } },
  { type: "session.deleted", data: { sessionID: "ses_background" } },
]) {
  test(`${event.type} wins over an older running-shell snapshot`, async (t) => {
    const snapshot = Promise.withResolvers()
    const brain = await replayPetEvents(t, [
      event,
      () => snapshot.resolve({ data: [shellCreated("sh_codex", "ses_background").data.info] }),
    ], { shellList: () => snapshot.promise })
    assert.equal(brain.tasks.length, 0)
    assert.equal(brain.state, "idle")
  })
}

test("the package exposes an OpenCode V2 plugin entrypoint", () => {
  assert.equal(plugin.id, "openchamber-pet")
  assert.equal(typeof plugin.setup, "function")
})

test("migration removes the generated prompt command that overrides the V2 callback, but preserves custom commands", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pet-command-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, "pet.md")
  fs.writeFileSync(file, "---\ndescription: Toggle the OpenChamber pet visibility\n---\nToggle the pet visibility.\n")
  removeLegacyPetCommand(dir)
  assert.equal(fs.existsSync(file), false)
  removeLegacyPetCommand(dir)
  fs.writeFileSync(file, "My custom pet command")
  removeLegacyPetCommand(dir)
  assert.equal(fs.readFileSync(file, "utf8"), "My custom pet command")
})

test("V2 /pet toggles the live server and subscriptions drive pet state until cleanup", async (t) => {
  const server = createPetServer({ pets: [], defaultPetId: null })
  await server.start(0)
  const brain = new PetBrain({
    onState: server.setState,
    onTasks: server.setTasks,
  })
  t.after(() => { brain.dispose(); server.close() })
  let command
  let subscriptionSignal
  let disposed = false
  const ready = Promise.withResolvers()
  const cleanup = await registerPetIntegration({
    tool: { transform: async (transform) => transform({ add() {} }) },
    command: { transform: async (transform) => transform({ add(value) { command = value } }) },
    session: { active: async () => ({}) },
    event: {
      async *subscribe({ signal }) {
        subscriptionSignal = signal
        yield { type: "session.created", data: { sessionID: "ses_test", title: "Pet test", parentID: "ses_parent" } }
        yield { type: "session.step.started", data: { sessionID: "ses_test", assistantMessageID: "msg_test" } }
        yield { type: "session.renamed", data: { sessionID: "ses_test", title: "Renamed task" } }
        ready.resolve()
        await once(signal, "abort")
      },
    },
  }, {
    toggle: server.requestToggle,
    event: async ({ event }) => brain.handleEvent(event),
    dispose: async () => { disposed = true },
  })
  t.after(cleanup)
  await ready.promise
  assert.equal(command.name, "pet")
  const state = () => fetch(`${server.origin}/state`).then((r) => r.json())
  assert.equal((await state()).toggleSeq, 0)
  await command.execute()
  assert.equal((await state()).toggleSeq, 1)
  await command.execute()
  const current = await state()
  assert.equal(current.toggleSeq, 2)
  assert.equal(current.state, "working")
  assert.equal(current.tasks[0].title, "Renamed task")
  await cleanup()
  assert.equal(subscriptionSignal.aborted, true)
  assert.equal(disposed, true)
})

test("loading during ongoing work creates a titled bubble without waiting for another event", async (t) => {
  const brain = new PetBrain({
    onState() {},
    resolveSession: async () => ({ title: "Already running", parentID: "ses_parent" }),
  })
  t.after(() => brain.dispose())
  const cleanup = await registerPetIntegration({
    tool: { transform: async (transform) => transform({ add() {} }) },
    command: { transform: async (transform) => transform({ add() {} }) },
    session: { active: async () => ({ ses_running: { type: "running" } }) },
    event: { async *subscribe({ signal }) { await once(signal, "abort") } },
  }, {
    toggle() {},
    event: async ({ event }) => brain.handleEvent(event),
  })
  t.after(cleanup)
  assert.equal(brain.state, "working")
  assert.equal(brain.tasks.length, 1)
  assert.equal(brain.tasks[0].id, "ses_running")
  assert.equal(brain.tasks[0].title, "Already running")
  assert.equal(brain.tasks[0].isSubagent, true)
})

test("live execution completion wins over an older active-session snapshot", async (t) => {
  const brain = new PetBrain({ onState() {} })
  t.after(() => brain.dispose())
  const snapshot = Promise.withResolvers()
  const cleanup = await registerPetIntegration({
    tool: { transform: async (transform) => transform({ add() {} }) },
    command: { transform: async (transform) => transform({ add() {} }) },
    session: { active: () => snapshot.promise },
    event: {
      async *subscribe({ signal }) {
        yield { type: "session.execution.started", data: { sessionID: "ses_done" } }
        yield { type: "session.execution.succeeded", data: { sessionID: "ses_done" } }
        snapshot.resolve({ ses_done: { type: "running" } })
        await once(signal, "abort")
      },
    },
  }, {
    toggle() {},
    event: async ({ event }) => brain.handleEvent(event),
  })
  t.after(cleanup)
  await snapshot.promise
  assert.equal(brain.tasks.length, 1)
  assert.equal(brain.tasks[0].status, "done")
})

test("a V2 question marks its session bubble as waiting", async (t) => {
  const brain = new PetBrain({ onState() {} })
  t.after(() => brain.dispose())
  const ready = Promise.withResolvers()
  const cleanup = await registerPetIntegration({
    tool: { transform: async (transform) => transform({ add() {} }) },
    command: { transform: async (transform) => transform({ add() {} }) },
    session: { active: async () => ({}) },
    event: {
      async *subscribe({ signal }) {
        yield { type: "session.execution.started", data: { sessionID: "ses_question" } }
        yield { type: "form.created", data: { form: {
          id: "frm_question", sessionID: "ses_question", title: "Question",
          fields: [{ key: "answer", type: "string", title: "Which option?" }],
        } } }
        ready.resolve()
        await once(signal, "abort")
      },
    },
  }, {
    toggle() {},
    event: async ({ event }) => brain.handleEvent(event),
  })
  t.after(cleanup)
  await ready.promise
  assert.equal(brain.tasks[0].status, "waiting")
  assert.equal(brain.state, "waiting")
})

for (const resolution of ["form.replied", "form.cancelled"]) {
  test(`${resolution} resumes only the session that was waiting`, async (t) => {
    const brain = new PetBrain({ onState() {} })
    t.after(() => brain.dispose())
    const ready = Promise.withResolvers()
    const observations = []
    const cleanup = await registerPetIntegration({
      tool: { transform: async (transform) => transform({ add() {} }) },
      command: { transform: async (transform) => transform({ add() {} }) },
      session: { active: async () => ({}) },
      event: {
        async *subscribe({ signal }) {
          yield { type: "session.execution.started", data: { sessionID: "ses_other" } }
          // A question can be the first event observed for this session.
          yield { type: "form.created", data: { form: {
            id: "frm_question", sessionID: "ses_question", title: "Question",
            fields: [{ key: "answer", type: "string" }],
          } } }
          observations.push(brain.tasks.find((task) => task.id === "ses_question")?.status)
          yield { type: "form.created", data: { form: {
            id: "frm_global", sessionID: "global", title: "Setup",
            fields: [{ key: "answer", type: "string" }],
          } } }
          yield { type: resolution, data: { id: "frm_global", sessionID: "global", answer: {} } }
          observations.push(brain.tasks.find((task) => task.id === "ses_question")?.status)
          yield { type: resolution, data: { id: "frm_question", sessionID: "ses_question", answer: { answer: "Yes" } } }
          observations.push(brain.tasks.find((task) => task.id === "ses_question")?.status)
          ready.resolve()
          await once(signal, "abort")
        },
      },
    }, {
      toggle() {},
      event: async ({ event }) => brain.handleEvent(event),
    })
    t.after(cleanup)
    await ready.promise
    assert.deepEqual(observations, ["waiting", "waiting", "working"])
    assert.equal(brain.tasks.length, 2)
    assert.equal(brain.tasks.find((task) => task.id === "ses_other").status, "working")
    assert.equal(brain.state, "working")
  })
}

test("a question arriving during startup wins over the active-session snapshot", async (t) => {
  const brain = new PetBrain({ onState() {} })
  t.after(() => brain.dispose())
  const snapshot = Promise.withResolvers()
  const cleanup = await registerPetIntegration({
    tool: { transform: async (transform) => transform({ add() {} }) },
    command: { transform: async (transform) => transform({ add() {} }) },
    session: { active: () => snapshot.promise },
    event: {
      async *subscribe({ signal }) {
        yield { type: "form.created", data: { form: {
          id: "frm_question", sessionID: "ses_question", title: "Question",
          fields: [{ key: "answer", type: "string" }],
        } } }
        snapshot.resolve({ ses_question: { type: "running" } })
        await once(signal, "abort")
      },
    },
  }, {
    toggle() {},
    event: async ({ event }) => brain.handleEvent(event),
  })
  t.after(cleanup)
  assert.equal(brain.tasks.length, 1)
  assert.equal(brain.tasks[0].status, "waiting")
  assert.equal(brain.state, "waiting")
})

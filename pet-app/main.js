const { app, BrowserWindow, Menu, screen, ipcMain, globalShortcut } = require("electron")
const path = require("path")

function readServerUrl(argv = process.argv) {
  const flag = argv.find((a) => a.startsWith("--pet-server-url="))
  if (flag) return flag.slice("--pet-server-url=".length)
  const env = process.env.OPENCHAMBER_PET_URL
  if (env) return env
  return null
}

function readParentPid(argv = process.argv) {
  const flag = argv.find((a) => a.startsWith("--pet-parent-pid="))
  if (flag) return Number(flag.slice("--pet-parent-pid=".length))
  const env = process.env.OPENCHAMBER_PET_PARENT_PID
  if (env) return Number(env)
  return null
}

let serverUrl = readServerUrl()
if (!serverUrl) {
  console.error("[openchamber-pet] Missing --pet-server-url")
  process.exit(1)
}

const parentPid = readParentPid()

// The stock Electron.app bundle launches as a regular app. Switch to an accessory
// app before launch finishes so macOS never shows a Dock icon or activates it,
// including for short-lived second instances that quit immediately.
if (process.platform === "darwin") {
  app.setActivationPolicy?.("accessory")
  app.dock?.hide()
}

const gotSingleInstanceLock = app.requestSingleInstanceLock()

if (!gotSingleInstanceLock) {
  app.quit()
}

const SIZES = {
  small: { width: 72, height: 78 },
  medium: { width: 96, height: 104 },
  big: { width: 144, height: 156 },
}
// macOS can paint an opaque rounded background on very narrow native windows.
// Keep the known-transparent Medium width; Small still draws at 72px inside it.
const MIN_WINDOW_WIDTH = process.platform === "darwin" ? SIZES.medium.width : 0
const TOGGLE_SHORTCUT = "CommandOrControl+Alt+P"

let win = null
let currentPetId = null
let currentSize = "medium"
let petWidth = SIZES.medium.width
let petHeight = SIZES.medium.height
let pets = []
let serverFailures = 0
let bubbleSide = "left"
let lastToggleSeq = null

async function pollServer() {
  try {
    const res = await fetch(`${serverUrl}/state`)
    if (res.ok) {
      serverFailures = 0
      const data = await res.json()
      if (Object.hasOwn(SIZES, data.size) && data.size !== currentSize) applySize(data.size)
      if (typeof data.toggleSeq === "number") {
        if (lastToggleSeq !== null && data.toggleSeq !== lastToggleSeq) {
          toggleWindow()
        }
        lastToggleSeq = data.toggleSeq
      }
    } else {
      serverFailures += 1
    }
  } catch {
    serverFailures += 1
  }
  if (serverFailures >= 4) {
    app.quit()
  }
}

function startServerWatchdog() {
  setInterval(pollServer, 1000)
}

function startParentWatchdog() {
  if (!parentPid) return
  setInterval(() => {
    try {
      process.kill(parentPid, 0)
    } catch (error) {
      if (error?.code === "ESRCH") app.quit()
    }
  }, 2000)
}

async function fetchPets() {
  try {
    const res = await fetch(`${serverUrl}/pets`)
    pets = await res.json()
  } catch {
    pets = []
  }
  try {
    const res = await fetch(`${serverUrl}/state`)
    const state = await res.json()
    currentPetId = state.petId
    if (Object.hasOwn(SIZES, state.size)) applySize(state.size)
  } catch {}
}

async function selectPet(id) {
  currentPetId = id
  try {
    await fetch(`${serverUrl}/select`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id }),
    })
  } catch {}
}

function applySize(size) {
  currentSize = size
  win?.webContents.send("pet:size", SIZES[size])
}

async function selectSize(size) {
  try {
    const res = await fetch(`${serverUrl}/size`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ size }),
    })
    if (res.ok) applySize(size)
  } catch {}
}

function buildMenu() {
  const petItems = pets.map((p) => ({
    label: p.displayName || p.id,
    type: "radio",
    checked: p.id === currentPetId,
    click: () => selectPet(p.id),
  }))

  const template = [
    {
      label: "Pet",
      submenu: petItems.length ? petItems : [{ label: "No pets found", enabled: false }],
    },
    { type: "separator" },
    {
      label: "Size",
      submenu: Object.keys(SIZES).map((size) => ({
        label: size === "medium" ? "Medium (default)" : size[0].toUpperCase() + size.slice(1),
        type: "radio",
        checked: size === currentSize,
        click: () => selectSize(size),
      })),
    },
    { label: "Hide pet", click: () => hideWindow() },
  ]
  return Menu.buildFromTemplate(template)
}

function showWindow() {
  if (!win) {
    createWindow()
    positionWindow()
    return
  }
  // Never steal focus from the app the user is working in.
  win.showInactive()
}

function hideWindow() {
  if (win) win.hide()
}

function toggleWindow() {
  if (win?.isVisible()) hideWindow()
  else showWindow()
}

function positionWindow() {
  if (!win) return
  const { workArea } = screen.getPrimaryDisplay()
  const { width, height } = win.getBounds()
  const margin = 16
  const x = workArea.x + workArea.width - width - margin
  const y = workArea.y + workArea.height - height - margin
  win.setPosition(Math.round(x), Math.round(y))
}

function resizeWindow(width, height, nextPetWidth = petWidth, nextPetHeight = petHeight) {
  if (!win) return
  const bounds = win.getBounds()
  // Anchor the pet itself, not the transparent window around its bubbles.
  const petX = bounds.x + (bubbleSide === "left" ? bounds.width - petWidth : 0)
  const petY = bounds.y + bounds.height - petHeight
  const center = { x: petX + petWidth / 2, y: petY + petHeight / 2 }
  const { workArea } = screen.getDisplayNearestPoint(center)
  const nextSide = center.x < workArea.x + workArea.width / 2 ? "right" : "left"
  const sideChanged = nextSide !== bubbleSide
  bubbleSide = nextSide

  const nextWidth = Math.max(MIN_WINDOW_WIDTH, Math.round(width))
  const nextHeight = Math.round(height)
  // Keep the pet's feet and horizontal center fixed when its size changes.
  let x = Math.round(center.x - nextPetWidth / 2 - (bubbleSide === "left" ? nextWidth - nextPetWidth : 0))
  let y = petY + petHeight - nextHeight
  if (nextPetWidth !== petWidth || nextPetHeight !== petHeight) {
    x = Math.max(workArea.x, Math.min(x, workArea.x + workArea.width - nextWidth))
    y = Math.max(workArea.y, Math.min(y, workArea.y + workArea.height - nextHeight))
  }
  petWidth = nextPetWidth
  petHeight = nextPetHeight
  if (x !== bounds.x || y !== bounds.y || nextWidth !== bounds.width || nextHeight !== bounds.height) {
    win.setBounds({ x, y, width: nextWidth, height: nextHeight })
  }
  if (sideChanged) win.webContents.send("pet:bubble-side", bubbleSide)
}

function createWindow() {
  if (win) return
  bubbleSide = "left"
  petWidth = SIZES[currentSize].width
  petHeight = SIZES[currentSize].height
  win = new BrowserWindow({
    width: Math.max(MIN_WINDOW_WIDTH, petWidth),
    height: petHeight,
    show: false,
    transparent: true,
    frame: false,
    resizable: false,
    movable: true,
    hasShadow: false,
    skipTaskbar: true,
    fullscreenable: false,
    minimizable: false,
    maximizable: false,
    alwaysOnTop: true,
    backgroundColor: "#00000000",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, "preload.js"),
    },
  })

  win.setAlwaysOnTop(true, "floating")
  win.once("ready-to-show", () => win?.showInactive())
  win.loadURL(serverUrl)

  win.webContents.on("context-menu", () => {
    buildMenu().popup({ window: win })
  })

  // On macOS/Windows, wait for the drag to finish before changing window bounds.
  win.on(process.platform === "linux" ? "move" : "moved", () => {
    const { width, height } = win.getBounds()
    resizeWindow(width, height)
  })

  win.on("closed", () => {
    win = null
  })
}

ipcMain.on("pet:resize", (_event, { width, height, petWidth, petHeight }) => {
  resizeWindow(width, height, petWidth, petHeight)
})

ipcMain.on("pet:layout-ready", () => {
  win?.webContents.send("pet:bubble-side", bubbleSide)
  win?.webContents.send("pet:size", SIZES[currentSize])
})

app.on("second-instance", (_event, argv) => {
  const url = readServerUrl(argv)
  if (url) {
    serverUrl = url
    currentPetId = null
    pets = []
    if (win) {
      win.loadURL(url)
      fetchPets()
      showWindow()
    } else if (app.isReady()) {
      createWindow()
      positionWindow()
    }
  }
})

if (gotSingleInstanceLock) {
  app.whenReady().then(async () => {
    if (process.platform === "darwin") Menu.setApplicationMenu(null)

    await fetchPets()
    createWindow()
    positionWindow()
    startServerWatchdog()
    startParentWatchdog()

    globalShortcut.register(TOGGLE_SHORTCUT, () => toggleWindow())

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow()
        positionWindow()
      }
    })
  })
}

app.on("will-quit", () => {
  globalShortcut.unregisterAll()
})

app.on("window-all-closed", () => {
  app.quit()
})

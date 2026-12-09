import { spawn, execFileSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createRequire } from "node:module"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_DIR = path.resolve(__dirname, "..", "pet-app")
const require = createRequire(import.meta.url)

function resolveElectronBinary() {
  if (process.env.OPENCHAMBER_PET_ELECTRON) {
    return process.env.OPENCHAMBER_PET_ELECTRON
  }
  try {
    const candidate = require("electron")
    if (typeof candidate === "string" && fs.existsSync(candidate)) {
      return candidate
    }
  } catch {}
  return null
}

// The stock Electron.app launches as a regular app, so macOS briefly shows it in
// the Dock before the pet can hide itself. Run a cached copy of the bundle marked
// LSUIElement (agent app) instead: it never gets a Dock icon or app activation.
export function macAgentElectron(electron, cacheRoot = path.join(os.homedir(), "Library", "Caches", "openchamber-pet")) {
  const marker = `${path.sep}Contents${path.sep}MacOS${path.sep}`
  const index = electron.lastIndexOf(marker)
  if (index === -1) return electron
  const bundle = electron.slice(0, index)
  if (!bundle.endsWith(".app")) return electron
  const executable = electron.slice(index + marker.length)

  try {
    const plist = path.join(bundle, "Contents", "Info.plist")
    const { mtimeMs, size } = fs.statSync(plist)
    const key = crypto.createHash("sha1").update(`${bundle}\0${mtimeMs}\0${size}`).digest("hex").slice(0, 12)
    const target = path.join(cacheRoot, key, path.basename(bundle))
    const targetExecutable = path.join(target, "Contents", "MacOS", executable)
    if (fs.existsSync(targetExecutable)) return targetExecutable

    // Build next to the target, then rename, so concurrent launches never see a half copy.
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const staging = fs.mkdtempSync(path.join(path.dirname(target), ".staging-"))
    try {
      const staged = path.join(staging, path.basename(bundle))
      try {
        // APFS clone: instant and shares disk blocks with the original.
        execFileSync("cp", ["-cR", bundle, staged], { stdio: "ignore" })
      } catch {
        fs.rmSync(staged, { recursive: true, force: true })
        execFileSync("cp", ["-R", bundle, staged], { stdio: "ignore" })
      }
      execFileSync("plutil", ["-replace", "LSUIElement", "-bool", "YES", path.join(staged, "Contents", "Info.plist")], {
        stdio: "ignore",
      })
      try {
        // Keep the outer bundle's ad-hoc signature consistent with the edited Info.plist.
        execFileSync("codesign", ["--force", "--sign", "-", staged], { stdio: "ignore" })
      } catch {}
      try {
        fs.renameSync(staged, target)
      } catch (error) {
        if (!fs.existsSync(targetExecutable)) throw error
      }
    } finally {
      fs.rmSync(staging, { recursive: true, force: true })
    }
    return fs.existsSync(targetExecutable) ? targetExecutable : electron
  } catch {
    return electron
  }
}

export async function launchPetWindow(serverOrigin, log = () => {}) {
  let electron = resolveElectronBinary()
  if (electron && process.platform === "darwin") electron = macAgentElectron(electron)

  if (!electron) {
    log(
      "info",
      "Electron not found. Falling back to `npx electron` (first run may download it).",
    )
    const args = [
      "--yes",
      "electron",
      APP_DIR,
      `--pet-server-url=${serverOrigin}`,
      `--pet-parent-pid=${process.pid}`,
    ]
    const child = spawn("npx", args, {
      stdio: "ignore",
      detached: true,
      shell: process.platform === "win32",
    })
    child.unref()
    return child
  }

  const args = [APP_DIR, `--pet-server-url=${serverOrigin}`, `--pet-parent-pid=${process.pid}`]
  const child = spawn(electron, args, {
    stdio: "ignore",
    detached: true,
  })
  child.unref()
  return child
}

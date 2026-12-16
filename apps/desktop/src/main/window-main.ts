import { app, BrowserWindow, nativeTheme, screen, systemPreferences } from "electron"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

interface SavedBounds {
  width: number
  height: number
  x?: number
  y?: number
  isMaximized?: boolean
}

function loadSavedBounds(): SavedBounds {
  const fallback: SavedBounds = { width: 1240, height: 820 }
  try {
    const file = join(app.getPath("userData"), "window-bounds.json")
    if (!existsSync(file)) return fallback
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<SavedBounds>
    const width = typeof parsed.width === "number" ? Math.max(940, parsed.width) : 1240
    const height = typeof parsed.height === "number" ? Math.max(640, parsed.height) : 820
    if (typeof parsed.x === "number" && typeof parsed.y === "number") {
      const disp = screen.getDisplayMatching({ x: parsed.x, y: parsed.y, width, height })
      const wa = disp.workArea
      if (parsed.x >= wa.x - 100 && parsed.x < wa.x + wa.width - 100 && parsed.y >= wa.y - 40 && parsed.y < wa.y + wa.height - 80) {
        return { width, height, x: parsed.x, y: parsed.y, isMaximized: Boolean(parsed.isMaximized) }
      }
    }
    return { width, height, isMaximized: Boolean(parsed.isMaximized) }
  } catch {
    return fallback
  }
}

function saveWindowBounds(win: BrowserWindow) {
  try {
    if (win.isDestroyed()) return
    const bounds = win.getNormalBounds()
    const payload: SavedBounds = {
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      isMaximized: win.isMaximized()
    }
    writeFileSync(join(app.getPath("userData"), "window-bounds.json"), JSON.stringify(payload))
  } catch {
    // ignore
  }
}

/**
 * Reads macOS Accessibility Reduce Transparency from the authoritative `com.apple.universalaccess` domain
 * (instead of the app's own NSUserDefaults domain which does not contain this key).
 */
export function readReduceTransparency(): boolean {
  try {
    const themeFlag = (nativeTheme as unknown as { prefersReducedTransparency?: boolean }).prefersReducedTransparency
    if (typeof themeFlag === "boolean") return themeFlag
    if (process.platform === "darwin") {
      const sysProp = (systemPreferences as unknown as { accessibilityDisplayShouldReduceTransparency?: boolean })
        .accessibilityDisplayShouldReduceTransparency
      if (typeof sysProp === "boolean") return sysProp
      const out = execFileSync("/usr/bin/defaults", ["read", "com.apple.universalaccess", "reduceTransparency"], {
        encoding: "utf8",
        timeout: 1000,
        stdio: ["ignore", "pipe", "ignore"]
      }).trim()
      return out === "1" || out.toLowerCase() === "true"
    }
  } catch {
    // Key absent in com.apple.universalaccess means Reduce Transparency is disabled (default false).
  }
  return false
}

export function createMainWindow(
  preloadPath: string,
  rendererUrlOrFile: { url?: string; file?: string },
  options: { allowDevTools?: boolean } = {}
): BrowserWindow {
  const isMac = process.platform === "darwin"
  const isWin = process.platform === "win32"
  const saved = loadSavedBounds()
  const initialReduceTransparency = readReduceTransparency()
  const solidBgForCurrentTheme = () => (nativeTheme.shouldUseDarkColors ? "#0D0E15" : "#F6F7FB")

  const win = new BrowserWindow({
    width: saved.width,
    height: saved.height,
    ...(typeof saved.x === "number" && typeof saved.y === "number" ? { x: saved.x, y: saved.y } : {}),
    minWidth: 940,
    minHeight: 640,
    show: false,
    ...(isMac
      ? {
          backgroundColor: initialReduceTransparency ? solidBgForCurrentTheme() : "#00000000",
          titleBarStyle: "hiddenInset" as const,
          trafficLightPosition: { x: 16, y: 18 },
          vibrancy: initialReduceTransparency ? undefined : ("under-window" as const),
          visualEffectState: "followWindow" as const
        }
      : isWin
        ? {
            backgroundColor: "#0C0E14",
            titleBarStyle: "hidden" as const,
            backgroundMaterial: "mica" as const
          }
        : {
            backgroundColor: "#0C0E14"
          }),
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      devTools: options.allowDevTools !== false
    }
  })

  if (rendererUrlOrFile.url) {
    win.loadURL(rendererUrlOrFile.url)
  } else if (rendererUrlOrFile.file) {
    win.loadFile(rendererUrlOrFile.file)
  }

  const notifyTheme = () => {
    if (win.isDestroyed()) return
    const reduceTransparency = readReduceTransparency()
    if (isMac) {
      try {
        win.setVibrancy(reduceTransparency ? null : "under-window")
        win.setBackgroundColor(reduceTransparency ? solidBgForCurrentTheme() : "#00000000")
      } catch {
        // ignore if unsupported
      }
    }
    win.webContents.send("ttax:theme-changed", {
      shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
      reduceTransparency
    })
  }

  win.once("ready-to-show", () => {
    if (saved.isMaximized) win.maximize()
    win.show()
    notifyTheme()
  })

  let saveTimer: ReturnType<typeof setTimeout> | null = null
  const scheduleSave = () => {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => saveWindowBounds(win), 250)
  }
  win.on("resize", scheduleSave)
  win.on("move", scheduleSave)
  win.on("maximize", scheduleSave)
  win.on("unmaximize", scheduleSave)

  nativeTheme.on("updated", notifyTheme)
  let reduceSubId: number | null = null
  let workspaceReduceSubId: number | null = null
  if (isMac && typeof systemPreferences.subscribeNotification === "function") {
    try {
      reduceSubId = systemPreferences.subscribeNotification(
        "com.apple.universalaccess.reduceTransparencyDidChange",
        notifyTheme
      )
    } catch {
      reduceSubId = null
    }
  }
  if (isMac && typeof systemPreferences.subscribeWorkspaceNotification === "function") {
    try {
      workspaceReduceSubId = systemPreferences.subscribeWorkspaceNotification(
        "NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification",
        notifyTheme
      )
    } catch {
      workspaceReduceSubId = null
    }
  }

  win.on("closed", () => {
    if (saveTimer) clearTimeout(saveTimer)
    saveWindowBounds(win)
    nativeTheme.off("updated", notifyTheme)
    if (reduceSubId !== null && typeof systemPreferences.unsubscribeNotification === "function") {
      try {
        systemPreferences.unsubscribeNotification(reduceSubId)
      } catch {
        // ignore
      }
    }
    if (workspaceReduceSubId !== null && typeof systemPreferences.unsubscribeWorkspaceNotification === "function") {
      try {
        systemPreferences.unsubscribeWorkspaceNotification(workspaceReduceSubId)
      } catch {
        // ignore
      }
    }
  })

  return win
}

export function resolvePreloadPath(dirnameVal: string): string {
  return join(dirnameVal, "../preload/index.cjs")
}

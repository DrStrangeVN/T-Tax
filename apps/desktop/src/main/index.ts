import { app, BrowserWindow, Menu, protocol, type MenuItemConstructorOptions } from "electron"
import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { openTTaxDatabase, TTaxService, VaultStorage } from "@t-tax/db"
import { resolveDefaultMcpPort, TTaxLocalMcpHttpHost } from "@t-tax/mcp"
import { createMainWindow } from "./window-main.js"
import { createTrayController, type TrayController } from "./window-tray.js"
import { registerIpcHandlers } from "./ipc.js"
import { SecretVault } from "./secrets.js"

const __dirname = dirname(fileURLToPath(import.meta.url))

protocol.registerSchemesAsPrivileged([
  {
    scheme: "ttax-vault",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true
    }
  }
])

if (process.env.TTAX_USER_DATA_DIR) {
  app.setPath("userData", process.env.TTAX_USER_DATA_DIR)
}

let mainWindow: BrowserWindow | null = null
let trayCtrl: TrayController | null = null
let emailSyncTimer: ReturnType<typeof setInterval> | null = null

function installAppMenu(getMain: () => BrowserWindow | null) {
  const sendCmd = (cmd: string) => {
    const w = getMain()
    if (w && !w.isDestroyed()) w.webContents.send("ttax:menu-command", cmd)
  }
  const allowDevTools =
    !app.isPackaged || Boolean(process.env.ELECTRON_RENDERER_URL) || process.env.TTAX_ENABLE_DEVTOOLS === "1"

  const viewSubmenu: MenuItemConstructorOptions[] = [
    { label: "Thu gọn / Mở rộng Sidebar", click: () => sendCmd("toggle-sidebar") },
    { role: "reload" },
    ...(allowDevTools ? [{ role: "toggleDevTools" as const }] : [])
  ]

  const template: MenuItemConstructorOptions[] = [
    ...(process.platform === "darwin" ? [{ role: "appMenu" as const }] : []),
    {
      label: "Tệp & Chứng từ",
      submenu: [
        { label: "Nạp chứng từ...", accelerator: "CmdOrCtrl+O", click: () => sendCmd("open-upload") },
        { label: "Xuất Bảng kê HTKK...", accelerator: "CmdOrCtrl+E", click: () => sendCmd("export-htkk") },
        { type: "separator" },
        { role: process.platform === "darwin" ? "close" : "quit" }
      ]
    },
    { role: "editMenu" },
    {
      label: "Hiển thị",
      submenu: viewSubmenu
    },
    { role: "windowMenu" }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
    }
  })
}

app.whenReady().then(() => {
  const userDataDir = process.env.TTAX_USER_DATA_DIR || app.getPath("userData")
  const dbPath = join(userDataDir, "ttax.db")
  const vaultDir = join(userDataDir, "vault")

  const conn = openTTaxDatabase(dbPath)
  const vault = new VaultStorage(vaultDir)
  const service = new TTaxService(conn.db, conn.sqlite, vault)
  const defaultWs = service.ensureWorkspace()
  let activeWorkspaceId = defaultWs.id
  const secrets = new SecretVault(userDataDir)

  const mcpCfg = service.getAppData<{ bearerToken?: string; autoStart?: boolean; port?: number }>(defaultWs.id, "mcp_host")
  const savedMcpToken = mcpCfg?.bearerToken
  const decryptedMcpToken = savedMcpToken ? secrets.decrypt(savedMcpToken) : ""
  // Migrate legacy pre-Wave-3 default port (3939) automatically to EcosystemRegistry port 54847
  const savedPort = mcpCfg?.port === 3939 ? undefined : mcpCfg?.port
  const preferredPort =
    process.env.TTAX_MCP_PORT
      ? resolveDefaultMcpPort()
      : typeof savedPort === "number" && savedPort >= 1024 && savedPort <= 65535
        ? savedPort
        : resolveDefaultMcpPort()

  const syncMcpTokenToTHub = !process.env.TTAX_USER_DATA_DIR || Boolean(process.env.THUB_MCP_TOKENS_PATH?.trim())
  const mcpHost = new TTaxLocalMcpHttpHost(service, decryptedMcpToken || undefined, preferredPort, {
    syncToTHub: syncMcpTokenToTHub
  })
  mcpHost.setDefaultWorkspaceId(activeWorkspaceId)
  if (!decryptedMcpToken || !savedMcpToken || !/^(os:|aes:|v1:)/.test(savedMcpToken) || mcpCfg?.port === 3939) {
    service.saveAppData(defaultWs.id, "mcp_host", {
      ...mcpCfg,
      bearerToken: secrets.encrypt(mcpHost.getStatus().bearerToken),
      port: preferredPort,
      autoStart: mcpCfg?.autoStart !== false
    })
  }

  // Auto-start local Streamable HTTP MCP server on 127.0.0.1:54847 (unless explicitly disabled)
  const shouldAutoStartMcp = process.env.TTAX_MCP_AUTOSTART !== "0" && mcpCfg?.autoStart !== false
  if (shouldAutoStartMcp) {
    void mcpHost.start(preferredPort).catch((err) => {
      console.warn(
        `[T-Tax MCP] Could not auto-start local MCP server on 127.0.0.1:${preferredPort}: ${err instanceof Error ? err.message : String(err)}`
      )
    })
  }

  protocol.handle("ttax-vault", async (req) => {
    try {
      const url = new URL(req.url)
      if (url.hostname !== "file") return new Response("Not Found", { status: 404 })
      const parts = url.pathname.split("/").filter(Boolean)
      if (parts.length !== 2) return new Response("Bad Request", { status: 400 })
      const [wsId, fileId] = parts.map(decodeURIComponent)
      if (!wsId || !fileId) return new Response("Bad Request", { status: 400 })
      const info = service.getVaultFilePath(wsId, fileId)
      const buf = await readFile(info.absPath)
      return new Response(new Uint8Array(buf), {
        status: 200,
        headers: {
          "Content-Type": info.mimetype,
          "Cache-Control": "private, max-age=300",
          "X-Content-Type-Options": "nosniff",
          ...(/(?:html|xml|svg)/i.test(info.mimetype)
            ? { "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:" }
            : {})
        }
      })
    } catch {
      return new Response("Not Found", { status: 404 })
    }
  })

  const preloadPath = join(__dirname, "../preload/index.cjs")
  const devUrl = process.env.ELECTRON_RENDERER_URL
  const rendererTarget = devUrl
    ? {
        url: devUrl,
        trayUrl: `${devUrl.replace(/\/$/, "")}/tray.html?view=tray`
      }
    : {
        file: join(__dirname, "../renderer/index.html"),
        trayFile: join(__dirname, "../renderer/tray.html")
      }

  const allowDevTools =
    !app.isPackaged || Boolean(process.env.ELECTRON_RENDERER_URL) || process.env.TTAX_ENABLE_DEVTOOLS === "1"

  mainWindow = createMainWindow(preloadPath, rendererTarget, { allowDevTools })
  installAppMenu(() => mainWindow)

  const refreshTrayCount = () => {
    try {
      const counts = service.getSidebarBadgeCounts(activeWorkspaceId)
      trayCtrl?.updateTooltip(counts.unreviewedCount)
    } catch {
      // ignore
    }
  }

  trayCtrl = createTrayController({
    preloadPath,
    rendererUrlOrFile: rendererTarget,
    service,
    getActiveWorkspaceId: () => activeWorkspaceId,
    getMainWindow: () => mainWindow
  })
  refreshTrayCount()

  registerIpcHandlers({
    service,
    secrets,
    mcpHost,
    getMainWindow: () => mainWindow,
    onCountsChanged: refreshTrayCount,
    onWorkspaceChanged: (wsId) => {
      activeWorkspaceId = wsId
      mcpHost.setDefaultWorkspaceId(wsId)
      refreshTrayCount()
    }
  })

  // Background IMAP auto-sync scheduler with re-entrancy/overlap lock
  const lastSyncRun = new Map<string, number>()
  let emailSyncRunning = false
  emailSyncTimer = setInterval(async () => {
    if (emailSyncRunning) return
    emailSyncRunning = true
    try {
      const wss = service.listWorkspaces()
      const now = Date.now()
      for (const ws of wss) {
        const sched = service.getAppData<{ enabled?: boolean; intervalMinutes?: number }>(ws.id, "email_schedule")
        if (!sched.enabled) continue
        const intervalMs = Math.max(5, sched.intervalMinutes ?? 30) * 60_000
        const prev = lastSyncRun.get(ws.id) ?? 0
        if (now - prev < intervalMs) continue
        lastSyncRun.set(ws.id, now)
        const mailCfg = service.getAppData<{ servers?: Array<{ id: string; isActive?: boolean }> }>(ws.id, "email")
        for (const srv of mailCfg.servers ?? []) {
          if (srv.isActive === false) continue
          await service.syncEmailNow(ws.id, srv.id, (enc) => secrets.decrypt(enc)).catch(() => {})
        }
        refreshTrayCount()
      }
    } catch {
      // ignore scheduled sync error
    } finally {
      emailSyncRunning = false
    }
  }, 5 * 60_000)
  emailSyncTimer.unref()

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().filter((w) => w !== trayCtrl?.popover).length === 0) {
      mainWindow = createMainWindow(preloadPath, rendererTarget, { allowDevTools })
    } else {
      mainWindow?.show()
    }
  })

  app.on("before-quit", () => {
    if (emailSyncTimer) clearInterval(emailSyncTimer)
    void mcpHost.stop()
    trayCtrl?.destroy()
    conn.close()
  })
})

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit()
  }
})

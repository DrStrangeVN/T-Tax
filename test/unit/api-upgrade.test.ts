import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openTTaxDatabase, TTaxService, VaultStorage } from "@t-tax/db"
import { createTTaxWebMcpHandler, isAllowedLocalHost, TTaxLocalMcpHttpHost } from "../../packages/mcp/src/http-host.js"
import { isolatePreviewHtml, svgImageSource } from "../../packages/ui/src/utils/preview-security.js"
import type { LLMProviderConfig } from "@t-tax/core"

vi.mock("@t-tax/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@t-tax/core")>()
  return { ...actual, testProviderVisionSupport: vi.fn(async (config: LLMProviderConfig) => ({ success: config.apiKey === "private-provider-key", supportsVision: true, message: "probe completed" })) }
})
const desktopHandlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())
vi.mock("../../apps/desktop/node_modules/electron/index.js", () => ({
  safeStorage: { isEncryptionAvailable: () => false },
  ipcMain: { handle: (channel: string, callback: (...args: unknown[]) => unknown) => desktopHandlers.set(channel, callback) },
  app: { getPath: () => "." }, BrowserWindow: class {}, dialog: {}, nativeTheme: {}, shell: {}
}))

const initBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "security-test", version: "1.0" } } })
const headers = { Host: "localhost", "Content-Type": "application/json", Accept: "application/json, text/event-stream" }

describe("HTML and SVG preview isolation", () => {
  it("keeps untrusted SVG in image data and installs CSP before document content", () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>parent.pwned=true</script><text>Tiếng Việt</text></svg>'
    const source = svgImageSource(svg)
    expect(source).toMatch(/^data:image\/svg\+xml;base64,/)
    expect(Buffer.from(source.split(",")[1]!, "base64").toString("utf8")).toBe(svg)
    const html = isolatePreviewHtml('<script>parent.pwned=true</script><img src="https://evil.test">')
    expect(html.startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(true)
    expect(html).toContain("default-src 'none'")
    expect(html).toContain("form-action 'none'")
  })
})

describe("MCP HTTP security", () => {
  const temp = mkdtempSync(join(tmpdir(), "ttax-mcp-security-"))
  const conn = openTTaxDatabase(join(temp, "ttax.db"))
  const service = new TTaxService(conn.db, conn.sqlite, new VaultStorage(join(temp, "vault")))
  service.ensureWorkspace()
  afterAll(() => { conn.close(); rmSync(temp, { recursive: true, force: true }) })

  it("requires an exact local Host and accepts bracketed IPv6", async () => {
    for (const value of [null, "", "localhost.evil", "localhost@evil.test", "localhost:3939/path", "[::1].evil", "127.0.0.1.evil", "localhost,evil.test", "127.1", "2130706433"]) expect(isAllowedLocalHost(value)).toBe(false)
    for (const value of ["localhost:3939", "127.0.0.1", "[::1]:3939"]) expect(isAllowedLocalHost(value)).toBe(true)
    const handler = createTTaxWebMcpHandler(service, { bearerToken: "test-token" })
    const req = (extra: Record<string, string>) => new Request("http://localhost/mcp", { method: "POST", headers: { ...headers, Authorization: "Bearer test-token", ...extra }, body: initBody })
    expect((await handler.fetch(new Request("http://localhost/mcp", { method: "POST", body: initBody }))).status).toBe(403)
    expect((await handler.fetch(req({ Origin: "https://evil.test" }))).status).toBe(403)
    expect((await handler.fetch(req({ Host: "[::1]:3939", Origin: "http://[::1]:3939" }))).status).toBe(200)
  })

  it("revokes the previous bearer immediately without restarting the host", async () => {
    const host = new TTaxLocalMcpHttpHost(service, "old-token")
    const status = await host.start(0)
    try {
      const call = (token: string) => fetch(status.url, { method: "POST", headers: { ...headers, Authorization: `Bearer ${token}` }, body: initBody })
      expect((await call("old-token")).status).toBe(200)
      const token = host.rotateToken()
      expect((await call("old-token")).status).toBe(401)
      expect((await call(token)).status).toBe(200)
      expect(host.getStatus().url).toBe(status.url)
    } finally { await host.stop() }
  })

  it("preserves masked provider keys through the actual Desktop bridge and encrypts rotated MCP persistence", async () => {
    const { SecretVault } = await import("../../apps/desktop/src/main/secrets.js")
    const { registerIpcHandlers } = await import("../../apps/desktop/src/main/ipc.js")
    const { buildDesktopTransport } = await import("../../apps/desktop/src/renderer/src/transport-bridge.js")
    const secrets = new SecretVault(temp)
    const host = new TTaxLocalMcpHttpHost(service, "desktop-old-token")
    registerIpcHandlers({ service, secrets, mcpHost: host, getMainWindow: () => null, onCountsChanged: () => {} })
    vi.stubGlobal("window", { ttaxDesktop: { rpc: async (method: string, ...args: unknown[]) => desktopHandlers.get("ttax:rpc")!(undefined, method, args) } })
    try {
      const transport = buildDesktopTransport("macos")
      const wsId = service.ensureWorkspace().id
      await transport.saveLLMProviders(wsId, [{ provider: "openai_compatible", model: "test", apiKey: "private-provider-key", baseUrl: "http://127.0.0.1:18999/v1" }])
      const providers = await transport.getLLMProviders(wsId)
      expect(providers[0]!.apiKey).toBe("••••••••")
      await transport.saveLLMProviders(wsId, providers)
      expect(await transport.testLLMProvider(providers[0]!, wsId)).toMatchObject({ success: true })
      const stored = service.getAppData<{providers: LLMProviderConfig[]}>(wsId, "llm_providers").providers[0]!.apiKey
      expect(stored).toMatch(/^aes:/)
      expect(secrets.decrypt(stored)).toBe("private-provider-key")
      await expect(transport.getAppData(wsId, "llm_providers")).rejects.toThrow("dedicated")
      await expect(transport.saveAppData(wsId, "mcp_host", {})).rejects.toThrow("dedicated")
      const status = await transport.rotateMcpToken()
      const persisted = service.getAppData<{bearerToken: string}>(wsId, "mcp_host").bearerToken
      expect(persisted).toMatch(/^aes:/)
      expect(persisted).not.toContain(status.bearerToken)
      expect(secrets.decrypt(persisted)).toBe(status.bearerToken)
    } finally { vi.unstubAllGlobals() }
  })

  it("encrypts persisted tokens and migrates legacy values through SecretVault", async () => {
    const { SecretVault } = await import("../../apps/desktop/src/main/secrets.js")
    const secrets = new SecretVault(temp)
    const token = "ttax_legacy-token"
    const stored = secrets.encrypt(secrets.decrypt(token))
    expect(stored).toMatch(/^aes:/)
    expect(stored).not.toContain(token)
    expect(secrets.decrypt(stored)).toBe(token)
  })
})

describe("Web auth, provider secret round trip and RPC parity", () => {
  const temp = mkdtempSync(join(tmpdir(), "ttax-web-security-"))
  const prior = { data: process.env.TTAX_DATA_DIR, userData: process.env.TTAX_USER_DATA_DIR, listen: process.env.TTAX_NO_LISTEN, token: process.env.TTAX_WEB_TOKEN }
  let web: typeof import("../../apps/web/src/server.js")
  const auth = { Authorization: "Bearer web-private-token", "Content-Type": "application/json" }
  let workspaceId = ""
  const rpc = (method: string, args: unknown[] = []) => web.app.request("/api/rpc", { method: "POST", headers: auth, body: JSON.stringify({ method, args }) })
  beforeAll(async () => {
    process.env.TTAX_USER_DATA_DIR = temp
    process.env.TTAX_DATA_DIR = join(temp, "must-not-be-used")
    process.env.TTAX_NO_LISTEN = "1"
    process.env.TTAX_WEB_TOKEN = "web-private-token"
    web = await import("../../apps/web/src/server.js")
    workspaceId = ((await (await rpc("listWorkspaces")).json()) as Array<{id: string}>)[0]!.id
  })
  afterAll(() => {
    web?.closeWebServer()
    for (const [key, value] of Object.entries({ TTAX_DATA_DIR: prior.data, TTAX_USER_DATA_DIR: prior.userData, TTAX_NO_LISTEN: prior.listen, TTAX_WEB_TOKEN: prior.token })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
    rmSync(temp, { recursive: true, force: true })
  })

  it("protects RPC, raw files, every export and backup endpoint before reading data", async () => {
    for (const path of ["/api/rpc", "/api/files/ws/file/raw", "/api/export", "/api/export-custom", "/api/backup/export", "/api/backup/restore"]) {
      const response = await web.app.request(path, { method: path.includes("/files/") ? "GET" : "POST", headers: { "Content-Type": "application/json" }, body: path.includes("/files/") ? undefined : "{}" })
      expect(response.status, path).toBe(401)
    }
    expect((await web.app.request("/api/rpc", { method: "POST", headers: { ...auth, Origin: "https://evil.test" }, body: JSON.stringify({method: "listWorkspaces"}) })).status).toBe(403)
    const session = await web.app.request("/api/auth", { method: "POST", headers: auth })
    const cookie = session.headers.get("set-cookie")!
    expect(cookie).toContain("HttpOnly")
    expect(cookie).toContain("SameSite=Strict")
    expect(cookie).not.toContain("web-private-token")
    const loggedIn = await web.app.request("/api/rpc", { method: "POST", headers: { Cookie: cookie.split(";")[0]!, "Content-Type": "application/json" }, body: JSON.stringify({method: "listWorkspaces"}) })
    expect(loggedIn.status).toBe(200)
    const mcpDenied = await web.app.request("/mcp", { method: "POST", headers, body: initBody })
    expect(mcpDenied.status).toBe(401)
    const mcpAllowed = await web.app.request("/mcp", { method: "POST", headers: { ...headers, Authorization: "Bearer web-private-token" }, body: initBody })
    expect(mcpAllowed.status).toBe(200)
    const hostStatus = await (await rpc("getMcpHostStatus")).json()
    expect(hostStatus.bearerToken).toBe("")
    expect(JSON.stringify(hostStatus)).not.toContain("web-private-token")
  })

  it("masks keys, preserves an unchanged mask and probes with the saved key server-side", async () => {
    const provider: LLMProviderConfig = { provider: "openai_compatible", model: "test-model", baseUrl: "http://127.0.0.1:18999/v1", apiKey: "private-provider-key", enabled: true }
    expect((await rpc("saveLLMProviders", [workspaceId, [provider]])).status).toBe(200)
    const response = await rpc("getLLMProviders", [workspaceId])
    const publicProviders = await response.json() as LLMProviderConfig[]
    expect(publicProviders[0]!.apiKey).toBe("••••••••")
    expect(JSON.stringify(publicProviders)).not.toContain(provider.apiKey)
    expect((await rpc("saveLLMProviders", [workspaceId, publicProviders])).status).toBe(200)
    expect(await (await rpc("testLLMProvider", [publicProviders[0], workspaceId])).json()).toMatchObject({ success: true })
    expect((await rpc("testLLMProvider", [{ ...publicProviders[0], baseUrl: "https://evil.test/v1" }, workspaceId])).status).toBe(400)
    for (const app of ["llm_providers", "mcp_host"]) {
      expect((await rpc("getAppData", [workspaceId, app])).status).toBe(403)
      expect((await rpc("saveAppData", [workspaceId, app, {}])).status).toBe(403)
    }
    expect((await rpc("saveAppData", [workspaceId, "email", { servers: [] }])).status).toBe(403)
  })

  it("downloads each advanced export and reports desktop-only operations explicitly", async () => {
    expect((await rpc("setActiveWorkspace", [workspaceId])).status).toBe(200)
    const payloads = [
      { type: "ledger", workspaceId, accountCode: "1121" },
      { type: "hkd", workspaceId, sectorCode: "services" },
      { type: "aging", workspaceId },
      { type: "batch_xml", items: [] }
    ]
    for (const payload of payloads) {
      const response = await web.app.request("/api/export-custom", { method: "POST", headers: auth, body: JSON.stringify(payload) })
      expect(response.status, payload.type).toBe(200)
      expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(500)
    }
    for (const method of ["ingestFilePaths", "revealFileInFolder", "savePdfFromHtml", "saveBatchPdfsFromHtml", "startMcpHost", "stopMcpHost", "rotateMcpToken"]) expect((await rpc(method)).status, method).toBe(422)
    expect(readFileSync(join(temp, "ttax.db")).byteLength).toBeGreaterThan(0)
  })
})

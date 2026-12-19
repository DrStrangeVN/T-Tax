// language: TypeScript, file: test/unit/muse-remote-mcp.test.ts, runtime: Node.js 22+ / Vitest, target: T-Tax
import { describe, it, expect, beforeEach, afterEach } from "vitest"
import fs from "node:fs"
import http from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openTTaxDatabase, TTaxService, VaultStorage } from "@t-tax/db"
import {
  Client,
  DEFAULT_TTAX_MCP_PORT,
  MUSE_CONFIG_FILENAME,
  MUSE_TOKEN_FILENAME,
  resolveDefaultMcpPort,
  StreamableHTTPClientTransport,
  TTaxLocalMcpHttpHost,
  TTaxMuseRemoteStore
} from "@t-tax/mcp"

interface RawResponse {
  status: number
  headers: http.IncomingHttpHeaders
  body: string
  json: <T = unknown>() => T
}

function rawRequest(opts: {
  port: number
  path: string
  method?: string
  headers?: Record<string, string>
  body?: string
}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: opts.port,
        path: opts.path,
        method: opts.method ?? "GET",
        headers: opts.headers ?? {}
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8")
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
            json: <T = unknown>() => JSON.parse(body) as T
          })
        })
      }
    )
    req.on("error", reject)
    if (opts.body !== undefined) {
      req.write(opts.body)
    }
    req.end()
  })
}

describe("T-Tax Unified Muse Remote MCP Standard", () => {
  let tempDir: string
  let dbPath: string
  let vaultDir: string
  let securityDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ttax-muse-mcp-"))
    dbPath = join(tempDir, "ttax.db")
    vaultDir = join(tempDir, "vault")
    securityDir = join(tempDir, "security")
  })

  afterEach(() => {
    try {
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 })
    } catch {
      // ignore transient SQLite WAL lock during cleanup
    }
  })

  it("resolves canonical port 54847 and supports TTAX_MCP_PORT + TTAX_MCP_REMOTE_TOKEN env overrides", () => {
    const prevPort = process.env.TTAX_MCP_PORT
    try {
      delete process.env.TTAX_MCP_PORT
      expect(DEFAULT_TTAX_MCP_PORT).toBe(54847)
      expect(resolveDefaultMcpPort()).toBe(54847)

      process.env.TTAX_MCP_PORT = "55847"
      expect(resolveDefaultMcpPort()).toBe(55847)
    } finally {
      if (prevPort === undefined) delete process.env.TTAX_MCP_PORT
      else process.env.TTAX_MCP_PORT = prevPort
    }

    const envToken = "b".repeat(64)
    const envStore = new TTaxMuseRemoteStore({
      securityDir: join(tempDir, "env-security"),
      env: { TTAX_MCP_REMOTE_TOKEN: envToken }
    })
    expect(envStore.revealToken()).toBe(envToken)
    expect(envStore.getStatusSnapshot(54847).tokenStorage).toBe("env")
    expect(fs.existsSync(join(tempDir, "env-security", MUSE_TOKEN_FILENAME))).toBe(false)
  })

  it("enforces all 7 Muse Remote MCP invariants end-to-end while preserving pure loopback /mcp compatibility", async () => {
    const conn = openTTaxDatabase(dbPath)
    const vault = new VaultStorage(vaultDir)
    const service = new TTaxService(conn.db, conn.sqlite, vault)
    const ws = service.ensureWorkspace()

    const localToken = "ttax_local_compat_secret_999"
    const host = new TTaxLocalMcpHttpHost(service, localToken, 0, {
      syncToTHub: false,
      securityDir
    })
    host.setDefaultWorkspaceId(ws.id)
    const started = await host.start(0)
    const port = started.port

    try {
      // 1. Dedicated 256-bit hex token & 0700/0600 permissions on disk
      const tokenPath = join(securityDir, MUSE_TOKEN_FILENAME)
      const configPath = join(securityDir, MUSE_CONFIG_FILENAME)
      expect(fs.existsSync(tokenPath)).toBe(true)
      const token = host.getMuseStore().revealToken()
      expect(token).toMatch(/^[a-f0-9]{64}$/)
      if (process.platform !== "win32") {
        expect(fs.statSync(securityDir).mode & 0o777).toBe(0o700)
        expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o600)
      }

      const authHeaders = (extra: Record<string, string> = {}, tok = token): Record<string, string> => ({
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${tok}`,
        "Content-Type": "application/json",
        ...extra
      })

      // 2. Strict Host & Origin allowlist -> HTTP 403
      const evilHost = await rawRequest({
        port,
        path: "/muse/mcp",
        method: "POST",
        headers: {
          Host: "evil.example.com",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
      })
      expect(evilHost.status).toBe(403)
      expect(evilHost.headers["cache-control"]).toBe("no-store")

      const evilHostLocalMcp = await rawRequest({
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          Host: "evil.example.com",
          Authorization: `Bearer ${localToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
      })
      expect(evilHostLocalMcp.status).toBe(403)

      for (const badOrigin of ["https://evil.example.com", "http://mac.tailnet.ts.net", "null"]) {
        const res = await rawRequest({
          port,
          path: "/muse/mcp",
          method: "POST",
          headers: authHeaders({ Origin: badOrigin }),
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
        })
        expect(res.status, `origin ${badOrigin} must be rejected`).toBe(403)
      }

      // 3. Missing / wrong Bearer -> 401 + WWW-Authenticate: Bearer
      const noAuth = await rawRequest({
        port,
        path: "/muse/mcp",
        method: "POST",
        headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
      })
      expect(noAuth.status).toBe(401)
      expect(String(noAuth.headers["www-authenticate"] ?? "")).toContain("Bearer")
      expect(noAuth.headers["cache-control"]).toBe("no-store")

      const wrongAuth = await rawRequest({
        port,
        path: "/muse/mcp",
        method: "POST",
        headers: authHeaders({}, "0".repeat(64)),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
      })
      expect(wrongAuth.status).toBe(401)
      expect(String(wrongAuth.headers["www-authenticate"] ?? "")).toContain("Bearer")

      // 4. Tailscale / proxied /mcp auto-enforces strict Muse guard
      const tailscaleCases: Array<{ label: string; headers: Record<string, string> }> = [
        { label: "ts.net host", headers: { Host: "macbook.tailnet.ts.net" } },
        { label: "CGNAT IPv4", headers: { Host: "100.64.12.34:54847" } },
        { label: "Tailscale IPv6", headers: { Host: "[fd7a:115c:a1e0::1]:54847" } },
        { label: "X-Forwarded-For", headers: { Host: `127.0.0.1:${port}`, "X-Forwarded-For": "100.64.0.9" } },
        { label: "X-Forwarded-Host", headers: { Host: `127.0.0.1:${port}`, "X-Forwarded-Host": "macbook.tailnet.ts.net" } },
        { label: "Tailscale-User-Login", headers: { Host: `127.0.0.1:${port}`, "Tailscale-User-Login": "tri@example.com" } },
        { label: "Tailscale-User-Name", headers: { Host: `127.0.0.1:${port}`, "Tailscale-User-Name": "Tri" } }
      ]
      for (const tc of tailscaleCases) {
        const unauthTs = await rawRequest({
          port,
          path: "/mcp",
          method: "POST",
          headers: { ...tc.headers, "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: {} })
        })
        expect(unauthTs.status, `${tc.label} without Muse Bearer must return 401`).toBe(401)
        expect(String(unauthTs.headers["www-authenticate"] ?? "")).toContain("Bearer")
      }

      const authedTs = await rawRequest({
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          Host: "macbook.tailnet.ts.net",
          Origin: "https://macbook.tailnet.ts.net",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "initialize",
          params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "muse-ts", version: "1.0" } }
        })
      })
      expect(authedTs.status).toBe(200)
      expect(typeof authedTs.headers["mcp-session-id"]).toBe("string")
      expect(authedTs.headers["cache-control"]).toBe("no-store")

      // 5. Streamable HTTP semantics: GET -> 405 + Allow: POST, DELETE; DELETE -> 204; initialize -> Mcp-Session-Id; notification -> 202
      const getRes = await rawRequest({
        port,
        path: "/muse/mcp",
        method: "GET",
        headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${token}` }
      })
      expect(getRes.status).toBe(405)
      expect(getRes.headers.allow).toBe("POST, DELETE")
      expect(getRes.headers["cache-control"]).toBe("no-store")

      const initRes = await rawRequest({
        port,
        path: "/muse/mcp",
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "initialize",
          params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "muse-client", version: "1.0" } }
        })
      })
      expect(initRes.status).toBe(200)
      const sessionId = String(initRes.headers["mcp-session-id"] ?? "")
      expect(sessionId.length).toBeGreaterThan(8)
      expect(initRes.headers["cache-control"]).toBe("no-store")

      const notifRes = await rawRequest({
        port,
        path: "/muse/mcp",
        method: "POST",
        headers: authHeaders({ "Mcp-Session-Id": sessionId }),
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })
      })
      expect(notifRes.status).toBe(202)
      expect(notifRes.headers["cache-control"]).toBe("no-store")

      const delRes = await rawRequest({
        port,
        path: "/muse/mcp",
        method: "DELETE",
        headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${token}`, "Mcp-Session-Id": sessionId }
      })
      expect(delRes.status).toBe(204)
      expect(delRes.headers["cache-control"]).toBe("no-store")

      // 6. 3-tier permission gating: read_only (default) -> safe_control -> full
      const listRo = await rawRequest({
        port,
        path: "/muse/mcp",
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", id: 20, method: "tools/list", params: {} })
      })
      expect(listRo.status).toBe(200)
      const roTools = listRo.json<{ result: { tools: Array<{ name: string }> } }>().result.tools.map((t) => t.name)
      expect(roTools).toContain("ttax_list_workspaces")
      expect(roTools).not.toContain("ttax_create_transaction")
      expect(roTools).not.toContain("ttax_create_journal_voucher")

      // read_only allows read tool
      const callRoOk = await rawRequest({
        port,
        path: "/muse/mcp",
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 21,
          method: "tools/call",
          params: { name: "ttax_list_workspaces", arguments: { response_format: "json" } }
        })
      })
      expect(callRoOk.status).toBe(200)
      expect(callRoOk.json<{ result: { isError?: boolean } }>().result.isError).toBeFalsy()

      // read_only blocks safe_control & full tools with HTTP 403 JSON-RPC -32003
      const callRoBlocked = await rawRequest({
        port,
        path: "/muse/mcp",
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 22,
          method: "tools/call",
          params: {
            name: "ttax_create_transaction",
            arguments: { name: "Blocked", direction: "input", pre_tax_amount: 100000 }
          }
        })
      })
      expect(callRoBlocked.status).toBe(403)
      expect(callRoBlocked.json<{ error: { code: number } }>().error.code).toBe(-32003)

      // Elevate to safe_control via loopback management API & verify 0600 config persistence
      const setSc = await rawRequest({
        port,
        path: "/v1/muse-mcp/config",
        method: "POST",
        headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json" },
        body: JSON.stringify({ permission: "safe_control" })
      })
      expect(setSc.status).toBe(200)
      expect(setSc.json<{ permission: string }>().permission).toBe("safe_control")
      expect(fs.existsSync(configPath)).toBe(true)
      if (process.platform !== "win32") {
        expect(fs.statSync(configPath).mode & 0o777).toBe(0o600)
      }

      const listSc = await rawRequest({
        port,
        path: "/muse/mcp",
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", id: 23, method: "tools/list", params: {} })
      })
      const scTools = listSc.json<{ result: { tools: Array<{ name: string }> } }>().result.tools.map((t) => t.name)
      expect(scTools).toContain("ttax_create_transaction")
      expect(scTools).not.toContain("ttax_create_journal_voucher")

      // safe_control allows ttax_create_transaction, blocks ttax_create_journal_voucher
      const callScOk = await rawRequest({
        port,
        path: "/muse/mcp",
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 24,
          method: "tools/call",
          params: {
            name: "ttax_create_transaction",
            arguments: {
              name: "Muse Safe Control Expense",
              direction: "input",
              merchant: "Muse Test Vendor",
              pre_tax_amount: 1_500_000,
              vat_amount: 150_000,
              payment_method: "Chuyển khoản",
              issued_at: "2026-07-12"
            }
          }
        })
      })
      expect(callScOk.status).toBe(200)
      expect(callScOk.json<{ result: { isError?: boolean } }>().result.isError).toBeFalsy()

      const callScBlockedFull = await rawRequest({
        port,
        path: "/muse/mcp",
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 25,
          method: "tools/call",
          params: {
            name: "ttax_create_journal_voucher",
            arguments: {
              voucher_date: "2026-07-12",
              description: "Blocked at safe_control",
              lines: [{ debit_account: "6428", credit_account: "1121", amount_vnd: 500_000 }]
            }
          }
        })
      })
      expect(callScBlockedFull.status).toBe(403)
      expect(callScBlockedFull.json<{ error: { code: number } }>().error.code).toBe(-32003)

      // Elevate to full
      const setFull = await rawRequest({
        port,
        path: "/v1/muse-mcp/config",
        method: "POST",
        headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json" },
        body: JSON.stringify({ permission: "full" })
      })
      expect(setFull.status).toBe(200)

      const listFull = await rawRequest({
        port,
        path: "/muse/mcp",
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", id: 26, method: "tools/list", params: {} })
      })
      const fullTools = listFull.json<{ result: { tools: Array<{ name: string }> } }>().result.tools.map((t) => t.name)
      expect(fullTools.length).toBe(26)
      expect(fullTools).toContain("ttax_create_journal_voucher")

      const callFullOk = await rawRequest({
        port,
        path: "/muse/mcp",
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 27,
          method: "tools/call",
          params: {
            name: "ttax_create_journal_voucher",
            arguments: {
              voucher_date: "2026-07-12",
              description: "Muse Full Tier Voucher",
              lines: [{ debit_account: "6428", credit_account: "1121", amount_vnd: 500_000 }]
            }
          }
        })
      })
      expect(callFullOk.status).toBe(200)
      expect(callFullOk.json<{ result: { isError?: boolean } }>().result.isError).toBeFalsy()

      // 7. Live On/Off switch: disable -> HTTP 403 JSON-RPC -32001, while pure loopback /mcp remains operational
      const disableRes = await rawRequest({
        port,
        path: "/v1/muse-mcp/config",
        method: "POST",
        headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: false })
      })
      expect(disableRes.status).toBe(200)
      expect(disableRes.json<{ remoteEnabled: boolean }>().remoteEnabled).toBe(false)

      const disabledCall = await rawRequest({
        port,
        path: "/muse/mcp",
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", id: 28, method: "tools/list", params: {} })
      })
      expect(disabledCall.status).toBe(403)
      expect(disabledCall.json<{ error: { code: number } }>().error.code).toBe(-32001)

      // Pure loopback /mcp backward compatibility via official MCP SDK StreamableHTTPClientTransport
      const localClient = new Client({ name: "ttax-loopback-compat", version: "1.0.0" })
      const localTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${localToken}` } }
      })
      await localClient.connect(localTransport)
      try {
        const listed = await localClient.listTools()
        expect(listed.tools.length).toBe(26)
      } finally {
        await localClient.close()
      }

      // Re-enable Muse Remote MCP
      const reenableRes = await rawRequest({
        port,
        path: "/v1/muse-mcp/config",
        method: "POST",
        headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true })
      })
      expect(reenableRes.status).toBe(200)

      // 8. Live token reveal & rotation + persistence check
      const maskedStatus = await rawRequest({
        port,
        path: "/v1/muse-mcp/status",
        method: "GET",
        headers: { Host: `127.0.0.1:${port}` }
      })
      expect(maskedStatus.status).toBe(200)
      const maskedJson = maskedStatus.json<{ token?: string; maskedToken: string }>()
      expect(maskedJson.token).toBeUndefined()
      expect(maskedJson.maskedToken).toContain("••••")

      const revealedStatus = await rawRequest({
        port,
        path: "/v1/muse-mcp/status?reveal=1",
        method: "GET",
        headers: { Host: `127.0.0.1:${port}` }
      })
      expect(revealedStatus.status).toBe(200)
      expect(revealedStatus.json<{ token: string }>().token).toBe(token)

      const rotateRes = await rawRequest({
        port,
        path: "/v1/muse-mcp/rotate-token",
        method: "POST",
        headers: { Host: `127.0.0.1:${port}` }
      })
      expect(rotateRes.status).toBe(200)
      const rotatedToken = rotateRes.json<{ token: string }>().token
      expect(rotatedToken).toMatch(/^[a-f0-9]{64}$/)
      expect(rotatedToken).not.toBe(token)

      const oldTokCall = await rawRequest({
        port,
        path: "/muse/mcp",
        method: "POST",
        headers: authHeaders({}, token),
        body: JSON.stringify({ jsonrpc: "2.0", id: 29, method: "tools/list", params: {} })
      })
      expect(oldTokCall.status).toBe(401)

      const newTokCall = await rawRequest({
        port,
        path: "/muse/mcp",
        method: "POST",
        headers: authHeaders({}, rotatedToken),
        body: JSON.stringify({ jsonrpc: "2.0", id: 30, method: "tools/list", params: {} })
      })
      expect(newTokCall.status).toBe(200)

      // 9. Management endpoints strictly reject Tailscale / evil hosts / proxy headers / remote origins
      for (const mgmtPath of ["/v1/muse-mcp/status", "/v1/muse-mcp/config", "/v1/muse-mcp/rotate-token"]) {
        const method = mgmtPath.endsWith("status") ? "GET" : "POST"
        const tsMgmt = await rawRequest({
          port,
          path: mgmtPath,
          method,
          headers: { Host: "macbook.tailnet.ts.net" },
          body: method === "POST" ? JSON.stringify({ enabled: false }) : undefined
        })
        expect(tsMgmt.status, `${mgmtPath} via Tailscale Host must be 403`).toBe(403)

        const proxyMgmt = await rawRequest({
          port,
          path: mgmtPath,
          method,
          headers: { Host: `127.0.0.1:${port}`, "X-Forwarded-For": "100.64.1.2" },
          body: method === "POST" ? JSON.stringify({ enabled: false }) : undefined
        })
        expect(proxyMgmt.status, `${mgmtPath} with X-Forwarded-For must be 403`).toBe(403)

        const evilOriginMgmt = await rawRequest({
          port,
          path: mgmtPath,
          method,
          headers: { Host: `127.0.0.1:${port}`, Origin: "https://macbook.tailnet.ts.net" },
          body: method === "POST" ? JSON.stringify({ enabled: false }) : undefined
        })
        expect(evilOriginMgmt.status, `${mgmtPath} with remote Origin must be 403`).toBe(403)
      }
    } finally {
      await host.stop()
      conn.close()
    }
  })
})

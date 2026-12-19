import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http"
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from "node:fs"
import { homedir, userInfo } from "node:os"
import { dirname, join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { Client } from "@modelcontextprotocol/client"
import { createMcpHandler, InMemoryTransport } from "@modelcontextprotocol/server"
import { toNodeHandler } from "@modelcontextprotocol/node"
import type { McpHostStatus, MuseMcpStatus, MusePermissionTier } from "@t-tax/core"
import type { TTaxService } from "@t-tax/db"
import {
  createTTaxMcpServer,
  TTAX_MCP_TOOL_CATALOG,
  TTAX_MCP_VERSION,
  type TTaxMcpServerOptions
} from "./server.js"
import {
  classifyTTaxToolTier,
  hasRemoteProxyHeaders,
  isAllowedLoopbackHost,
  isAllowedLoopbackOrigin,
  isAllowedRemoteHost,
  isAllowedRemoteOrigin,
  isAllowedTailscaleHost,
  isValidPermissionTier,
  tierAllows,
  TTaxMuseRemoteStore,
  verifyBearerHeader
} from "./muse-remote.js"

/** Canonical EcosystemRegistry MCP port for T-Tax (aligned with TCoreKit / T-Hub) */
export const DEFAULT_TTAX_MCP_PORT = 54847

export function resolveDefaultMcpPort(): number {
  const envVal = Number(process.env.TTAX_MCP_PORT)
  if (Number.isInteger(envVal) && envVal >= 1024 && envVal <= 65535) return envVal
  return DEFAULT_TTAX_MCP_PORT
}

export function resolveCanonicalHomeDir(): string {
  try {
    const info = userInfo()
    if (info.homedir && info.homedir.trim()) return info.homedir.trim()
  } catch {
    // Fallback to os.homedir()
  }
  return homedir()
}

function expandCanonicalPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === "~") return resolveCanonicalHomeDir()
  if (trimmed.startsWith("~/")) {
    const rest = trimmed.slice(2).replace(/^\/+/, "")
    return rest ? join(resolveCanonicalHomeDir(), rest) : resolveCanonicalHomeDir()
  }
  return resolve(trimmed)
}

export function resolveTHubMcpTokensPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.THUB_MCP_TOKENS_PATH?.trim()
  if (explicit) return expandCanonicalPath(explicit)
  if (
    env.TTAX_USER_DATA_DIR?.trim() ||
    env.TTAX_DATA_DIR?.trim() ||
    env.VITEST ||
    env.NODE_ENV === "test" ||
    env.PLAYWRIGHT_TEST ||
    env.TTAX_DISABLE_KEYCHAIN === "1"
  ) {
    return null
  }
  return join(resolveCanonicalHomeDir(), "Library", "Application Support", "T-Hub", "mcp-tokens.json")
}

const SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4))

function sleepSyncMs(ms: number): void {
  Atomics.wait(SLEEP_VIEW, 0, 0, Math.max(1, ms))
}

function isPidDead(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ESRCH"
  }
}

interface LockOwnerId {
  dev: number
  ino: number
}

function acquireTokensLock(lockPath: string, timeoutMs = 2500): LockOwnerId | null {
  const cleanTimeoutMs = Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : 2500
  const deadline = performance.now() + cleanTimeoutMs
  const nofollowFlag = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0
  while (true) {
    let lfd: number | null = null
    try {
      lfd = openSync(lockPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600)
      fchmodSync(lfd, 0o600)
      const st = fstatSync(lfd)
      writeFileSync(lfd, `${process.pid} ${Math.floor(Date.now() / 1000)}\n`, "ascii")
      closeSync(lfd)
      return { dev: st.dev, ino: st.ino }
    } catch (err) {
      if (lfd !== null) {
        try {
          closeSync(lfd)
        } catch {
          // ignore
        }
      }
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") return null
      let removedStale = false
      try {
        const st = lstatSync(lockPath)
        const isReg = st.isFile()
        const ageMs = Date.now() - st.mtimeMs
        let stale = isReg && ageMs > 10_000
        if (isReg && !stale && ageMs > 250) {
          let rfd: number | null = null
          try {
            rfd = openSync(lockPath, fsConstants.O_RDONLY | nofollowFlag)
            const buf = Buffer.allocUnsafe(128)
            const bytesRead = readSync(rfd, buf, 0, buf.length, 0)
            const content = buf.subarray(0, bytesRead).toString("ascii").trim().split(/\s+/)
            const ownerPid = Number(content[0])
            if (isPidDead(ownerPid)) stale = true
          } finally {
            if (rfd !== null) {
              try {
                closeSync(rfd)
              } catch {
                // ignore
              }
            }
          }
        }
        if (stale) {
          unlinkSync(lockPath)
          removedStale = true
        }
      } catch {
        // ignore race / unreadable / non-regular lockfile; still enforce deadline below
      }
      if (performance.now() >= deadline) return null
      if (!removedStale) sleepSyncMs(8)
    }
  }
}

function releaseTokensLock(lockPath: string, owner: LockOwnerId): void {
  try {
    const st = lstatSync(lockPath)
    if (st.dev === owner.dev && st.ino === owner.ino) {
      unlinkSync(lockPath)
    }
  } catch {
    // ignore
  }
}

/**
 * Atomically upserts an app's active MCP bearer token into T-Hub's `mcp-tokens.json` with cross-process lock & `0600` permissions.
 * Skips mutating the real user file during isolated test modes unless `THUB_MCP_TOKENS_PATH` or `tokensPath` is explicitly provided.
 */
export function syncTHubMcpToken(
  token: string,
  opts: { appId?: string; tokensPath?: string; skipRealFile?: boolean; env?: NodeJS.ProcessEnv; lockTimeoutMs?: number } = {}
): string | null {
  const cleanToken = token?.trim()
  if (!cleanToken) return null
  const env = opts.env ?? process.env
  const explicitEnv = env.THUB_MCP_TOKENS_PATH?.trim()
  const target = opts.tokensPath
    ? expandCanonicalPath(opts.tokensPath)
    : explicitEnv
      ? expandCanonicalPath(explicitEnv)
      : opts.skipRealFile
        ? null
        : resolveTHubMcpTokensPath(env)
  if (!target) return null

  const appId = opts.appId?.trim() || "t-tax"
  const dir = dirname(target)
  mkdirSync(dir, { recursive: true })

  const lockPath = `${target}.lock`
  const lockOwner = acquireTokensLock(lockPath, opts.lockTimeoutMs ?? 2500)
  if (!lockOwner) return null
  try {
    let map: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    try {
      const raw = readFileSync(target, "utf8")
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          map[k] = v
        }
      }
    } catch {
      map = Object.create(null) as Record<string, unknown>
    }

    map[appId] = cleanToken
    const sorted: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const k of Object.keys(map).sort()) {
      sorted[k] = map[k]
    }
    const payload = `${JSON.stringify(sorted, null, 2)}\n`

    const tmpPath = join(dir, `.mcp-tokens.${process.pid}.${randomBytes(6).toString("hex")}.tmp`)
    let fd: number | null = null
    try {
      fd = openSync(tmpPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600)
      fchmodSync(fd, 0o600)
      writeFileSync(fd, payload, "utf8")
      fsyncSync(fd)
      closeSync(fd)
      fd = null
      chmodSync(tmpPath, 0o600)
      renameSync(tmpPath, target)
      chmodSync(target, 0o600)
      return target
    } catch (err) {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          // ignore
        }
      }
      try {
        unlinkSync(tmpPath)
      } catch {
        // ignore
      }
      throw err
    }
  } finally {
    releaseTokensLock(lockPath, lockOwner)
  }
}

function safeBearerMatch(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, "utf8")
  const b = Buffer.from(provided, "utf8")
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export function isAllowedLocalHost(hostHeader: string | null): boolean {
  if (!hostHeader || !/^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(hostHeader)) return false
  try {
    const url = new URL(`http://${hostHeader}`)
    return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname.toLowerCase()) && url.pathname === "/"
  } catch {
    return false
  }
}

export interface WebMcpHandlerOptions extends TTaxMcpServerOptions {
  bearerToken?: string | (() => string)
  allowRemoteHost?: boolean
}

/**
 * Web-standard Streamable HTTP MCP handler compatible with Hono (`app.all("/mcp", c => handler(c.req.raw))`)
 * and Node HTTP servers via `toNodeHandler`.
 */
export function createTTaxWebMcpHandler(service: TTaxService, opts: WebMcpHandlerOptions = {}) {
  const mcpHandler = createMcpHandler(() => createTTaxMcpServer(service, opts))

  const fetch = async (request: Request): Promise<Response> => {
    if (!request.headers.get("host")) {
      return new Response(JSON.stringify({ error: "Missing host header" }), {
        status: 403,
        headers: { "Content-Type": "application/json" }
      })
    }
    // DNS rebinding protection on localhost bindings
    if (!opts.allowRemoteHost) {
      const hostHeader = request.headers.get("host")
      if (!isAllowedLocalHost(hostHeader)) {
        return new Response(JSON.stringify({ error: "Forbidden host header" }), {
          status: 403,
          headers: { "Content-Type": "application/json" }
        })
      }
      const origin = request.headers.get("origin")
      if (origin) {
        try {
          const originUrl = new URL(origin)
          if (
            !["http:", "https:"].includes(originUrl.protocol) ||
            originUrl.username ||
            originUrl.password ||
            originUrl.pathname !== "/" ||
            originUrl.search ||
            originUrl.hash
          ) {
            throw new Error("Invalid origin")
          }
          const originHost = originUrl.hostname.toLowerCase()
          if (originHost !== "127.0.0.1" && originHost !== "localhost" && originHost !== "[::1]") {
            return new Response(JSON.stringify({ error: "Forbidden origin" }), {
              status: 403,
              headers: { "Content-Type": "application/json" }
            })
          }
        } catch {
          return new Response(JSON.stringify({ error: "Invalid origin" }), {
            status: 403,
            headers: { "Content-Type": "application/json" }
          })
        }
      }
    }

    // Optional Bearer Token enforcement
    const expectedToken = typeof opts.bearerToken === "function" ? opts.bearerToken() : opts.bearerToken
    if (expectedToken) {
      const auth = request.headers.get("authorization") ?? ""
      const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : ""
      if (!token || !safeBearerMatch(expectedToken, token)) {
        return new Response(JSON.stringify({ error: "Unauthorized — valid Bearer token required" }), {
          status: 401,
          headers: {
            "Content-Type": "application/json",
            "WWW-Authenticate": 'Bearer realm="t-tax-mcp"'
          }
        })
      }
    }

    return mcpHandler.fetch(request)
  }

  return { fetch }
}

/**
 * Toggleable local Streamable HTTP MCP host embedded in Electron Desktop main process.
 * Default port 54847 (TCoreKit EcosystemRegistry), overrideable via TTAX_MCP_PORT.
 */
export class TTaxLocalMcpHttpHost {
  private httpServer: HttpServer | null = null
  private host = "127.0.0.1"
  private port: number
  private bearerToken: string
  private requestCount = 0
  private recentLogs: McpHostStatus["recentLogs"] = []
  private defaultWorkspaceId?: string
  private readonly syncToTHub: boolean
  private startedWithEphemeralPort = false
  private readonly museRemote: TTaxMuseRemoteStore
  private readonly museSessions = new Set<string>()

  constructor(
    private readonly service: TTaxService,
    initialToken?: string,
    initialPort?: number,
    opts?: { syncToTHub?: boolean; securityDir?: string; museStore?: TTaxMuseRemoteStore }
  ) {
    this.bearerToken = initialToken || `ttax_${randomBytes(18).toString("hex")}`
    this.port = initialPort ?? resolveDefaultMcpPort()
    this.syncToTHub = opts?.syncToTHub !== false
    this.museRemote = opts?.museStore ?? new TTaxMuseRemoteStore({ securityDir: opts?.securityDir })
  }

  getMuseStore(): TTaxMuseRemoteStore {
    return this.museRemote
  }

  getMuseStatus(includeToken = false): MuseMcpStatus {
    return this.museRemote.getStatusSnapshot(this.port, includeToken)
  }

  updateMuseConfig(patch: { enabled?: boolean; permission?: MusePermissionTier }): MuseMcpStatus {
    this.museRemote.updateConfig(patch)
    return this.getMuseStatus(false)
  }

  rotateMuseToken(): MuseMcpStatus {
    this.museRemote.rotateToken()
    return this.getMuseStatus(true)
  }

  private maybeSyncTHubToken(forceIfExplicitEnv = true): void {
    const hasExplicitEnv = Boolean(process.env.THUB_MCP_TOKENS_PATH?.trim())
    if (!this.syncToTHub && !(forceIfExplicitEnv && hasExplicitEnv)) return
    try {
      syncTHubMcpToken(this.bearerToken, { appId: "t-tax" })
    } catch {
      // Best-effort sync; never block MCP host startup or rotation
    }
  }

  setDefaultWorkspaceId(wsId?: string) {
    this.defaultWorkspaceId = wsId
  }

  getDefaultWorkspaceId(): string | undefined {
    return this.defaultWorkspaceId
  }

  rotateToken(): string {
    this.bearerToken = `ttax_${randomBytes(18).toString("hex")}`
    if ((this.httpServer?.listening && !this.startedWithEphemeralPort) || process.env.THUB_MCP_TOKENS_PATH?.trim()) {
      this.maybeSyncTHubToken()
    }
    return this.bearerToken
  }

  getStatus(): McpHostStatus {
    return {
      running: Boolean(this.httpServer?.listening),
      host: this.host,
      port: this.port,
      url: `http://${this.host}:${this.port}/mcp`,
      bearerToken: this.bearerToken,
      requestCount: this.requestCount,
      recentLogs: [...this.recentLogs]
    }
  }

  private museCorsHeaders(origin: string | undefined): Record<string, string> {
    const headers: Record<string, string> = {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    }
    if (origin && isAllowedRemoteOrigin(origin)) {
      headers["Access-Control-Allow-Origin"] = origin
      headers.Vary = "Origin"
      headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization, Mcp-Session-Id"
      headers["Access-Control-Allow-Methods"] = "POST, DELETE, OPTIONS"
      headers["Access-Control-Expose-Headers"] = "Mcp-Session-Id"
    }
    return headers
  }

  private loopbackCorsHeaders(origin: string | undefined): Record<string, string> {
    const headers: Record<string, string> = {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    }
    if (origin && isAllowedLoopbackOrigin(origin)) {
      headers["Access-Control-Allow-Origin"] = origin
      headers.Vary = "Origin"
      headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization"
      headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    }
    return headers
  }

  private sendNoStoreJson(
    res: ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders?: Record<string, string>
  ): void {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...(extraHeaders ?? {})
    })
    res.end(JSON.stringify(payload))
  }

  private isLoopbackManagementRequest(req: IncomingMessage): boolean {
    if (!isAllowedLoopbackHost(req.headers.host)) return false
    if (hasRemoteProxyHeaders(req.headers)) return false
    const origin = req.headers.origin
    if (origin && !isAllowedLoopbackOrigin(origin)) return false
    return true
  }

  private async readBodyJson(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > 8 * 1024 * 1024) throw new Error("Payload too large")
      chunks.push(buf)
    }
    const text = Buffer.concat(chunks).toString("utf8")
    return text ? JSON.parse(text) : {}
  }

  private async handleMuseManagement(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (!this.isLoopbackManagementRequest(req)) {
      this.sendNoStoreJson(res, 403, { error: "Forbidden: /v1/muse-mcp/* is strictly loopback-only" })
      return
    }
    const cors = this.loopbackCorsHeaders(req.headers.origin)

    if (url.pathname === "/v1/muse-mcp/status" && req.method === "GET") {
      const reveal = url.searchParams.get("reveal") === "1" || url.searchParams.get("reveal") === "true"
      this.sendNoStoreJson(res, 200, this.getMuseStatus(reveal), cors)
      return
    }

    if (url.pathname === "/v1/muse-mcp/config" && req.method === "POST") {
      let body: Record<string, unknown>
      try {
        const parsed = await this.readBodyJson(req)
        body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {}
      } catch {
        this.sendNoStoreJson(res, 400, { error: "Invalid JSON body" }, cors)
        return
      }
      const patch: { enabled?: boolean; permission?: MusePermissionTier } = {}
      if (typeof body.enabled === "boolean") patch.enabled = body.enabled
      else if (typeof body.remoteEnabled === "boolean") patch.enabled = body.remoteEnabled
      if (body.permission !== undefined) {
        if (!isValidPermissionTier(body.permission)) {
          this.sendNoStoreJson(
            res,
            400,
            { error: "Invalid permission tier (expected read_only, safe_control, or full)" },
            cors
          )
          return
        }
        patch.permission = body.permission
      }
      this.sendNoStoreJson(res, 200, this.updateMuseConfig(patch), cors)
      return
    }

    if (url.pathname === "/v1/muse-mcp/rotate-token" && req.method === "POST") {
      this.sendNoStoreJson(res, 200, this.rotateMuseToken(), cors)
      return
    }

    this.sendNoStoreJson(res, 405, { error: "Method Not Allowed" }, { ...cors, Allow: "GET, POST" })
  }

  private async runWithInMemoryClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    const server = createTTaxMcpServer(this.service, {
      defaultWorkspaceId: () => this.defaultWorkspaceId,
      onAuditLog: (entry) => {
        this.requestCount += 1
        this.recentLogs.unshift({ ts: new Date().toISOString(), ...entry })
        if (this.recentLogs.length > 40) this.recentLogs.length = 40
      }
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: "t-tax-muse-remote", version: TTAX_MCP_VERSION })
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
      return await fn(client)
    } finally {
      await client.close().catch(() => {})
      await server.close().catch(() => {})
    }
  }

  private async handleStrictMuseMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const cors = this.museCorsHeaders(req.headers.origin)

    if (!isAllowedRemoteHost(req.headers.host)) {
      this.sendNoStoreJson(res, 403, { error: "Forbidden: disallowed Host header" }, cors)
      return
    }
    if (!isAllowedRemoteOrigin(req.headers.origin)) {
      this.sendNoStoreJson(res, 403, { error: "Forbidden: disallowed Origin header" }, cors)
      return
    }
    if (!verifyBearerHeader(req.headers.authorization, this.museRemote.revealToken())) {
      this.sendNoStoreJson(
        res,
        401,
        { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized: missing or invalid Bearer token" } },
        { ...cors, "WWW-Authenticate": 'Bearer realm="t-tax-muse-mcp"' }
      )
      return
    }
    const cfg = this.museRemote.getConfig()
    if (!cfg.enabled) {
      this.sendNoStoreJson(
        res,
        403,
        { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Muse Remote MCP is currently disabled" } },
        cors
      )
      return
    }

    const method = req.method ?? "GET"
    if (method === "GET") {
      this.sendNoStoreJson(
        res,
        405,
        { error: "Method Not Allowed: Streamable HTTP requires POST or DELETE" },
        { ...cors, Allow: "POST, DELETE" }
      )
      return
    }
    if (method === "DELETE") {
      const sid = req.headers["mcp-session-id"]
      if (typeof sid === "string" && sid) this.museSessions.delete(sid)
      res.writeHead(204, cors)
      res.end()
      return
    }
    if (method !== "POST") {
      this.sendNoStoreJson(res, 405, { error: "Method Not Allowed" }, { ...cors, Allow: "POST, DELETE" })
      return
    }

    let body: unknown
    try {
      body = await this.readBodyJson(req)
    } catch {
      this.sendNoStoreJson(
        res,
        400,
        { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: invalid JSON payload" } },
        cors
      )
      return
    }

    let createdSessionId: string | undefined

    const handleOne = async (
      rawMsg: unknown
    ): Promise<{ status: number; payload: Record<string, unknown> } | null> => {
      if (!rawMsg || typeof rawMsg !== "object") {
        return {
          status: 400,
          payload: { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC request" } }
        }
      }
      const msg = rawMsg as { id?: string | number | null; method?: string; params?: Record<string, unknown> }
      const rpcMethod = msg.method ?? ""

      if (msg.id === undefined && rpcMethod.startsWith("notifications/")) {
        return null
      }

      if (rpcMethod === "initialize") {
        createdSessionId = randomUUID()
        this.museSessions.add(createdSessionId)
        const requested = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-03-26"
        return {
          status: 200,
          payload: {
            jsonrpc: "2.0",
            id: msg.id ?? null,
            result: {
              protocolVersion: requested,
              capabilities: {
                tools: { listChanged: false },
                resources: { subscribe: false, listChanged: false },
                prompts: { listChanged: false }
              },
              serverInfo: { name: "t-tax-mcp-server", version: TTAX_MCP_VERSION }
            }
          }
        }
      }

      if (rpcMethod === "ping") {
        return { status: 200, payload: { jsonrpc: "2.0", id: msg.id ?? null, result: {} } }
      }

      if (rpcMethod === "tools/list") {
        const listed = await this.runWithInMemoryClient((c) => c.listTools())
        const allowedTools = listed.tools.filter((t) => tierAllows(cfg.permission, classifyTTaxToolTier(t.name)))
        return { status: 200, payload: { jsonrpc: "2.0", id: msg.id ?? null, result: { tools: allowedTools } } }
      }

      if (rpcMethod === "tools/call") {
        const toolName = String(msg.params?.name ?? "")
        const args = (msg.params?.arguments ?? {}) as Record<string, unknown>
        const requiredTier = classifyTTaxToolTier(toolName)
        if (!tierAllows(cfg.permission, requiredTier)) {
          return {
            status: 403,
            payload: {
              jsonrpc: "2.0",
              id: msg.id ?? null,
              error: {
                code: -32003,
                message: `Forbidden: tool "${toolName}" requires "${requiredTier}" permission (active tier: "${cfg.permission}")`
              }
            }
          }
        }
        try {
          const resTool = await this.runWithInMemoryClient((c) => c.callTool({ name: toolName, arguments: args }))
          return { status: 200, payload: { jsonrpc: "2.0", id: msg.id ?? null, result: resTool } }
        } catch (err) {
          return {
            status: 200,
            payload: {
              jsonrpc: "2.0",
              id: msg.id ?? null,
              error: { code: -32000, message: err instanceof Error ? err.message : String(err) }
            }
          }
        }
      }

      if (rpcMethod === "resources/list") {
        const result = await this.runWithInMemoryClient((c) => c.listResources())
        return { status: 200, payload: { jsonrpc: "2.0", id: msg.id ?? null, result } }
      }

      if (rpcMethod === "resources/read") {
        const uri = String(msg.params?.uri ?? "")
        const result = await this.runWithInMemoryClient((c) => c.readResource({ uri }))
        return { status: 200, payload: { jsonrpc: "2.0", id: msg.id ?? null, result } }
      }

      if (rpcMethod === "prompts/list") {
        const result = await this.runWithInMemoryClient((c) => c.listPrompts())
        return { status: 200, payload: { jsonrpc: "2.0", id: msg.id ?? null, result } }
      }

      if (rpcMethod === "prompts/get") {
        const name = String(msg.params?.name ?? "")
        const pArgs = (msg.params?.arguments ?? {}) as Record<string, string>
        const result = await this.runWithInMemoryClient((c) => c.getPrompt({ name, arguments: pArgs }))
        return { status: 200, payload: { jsonrpc: "2.0", id: msg.id ?? null, result } }
      }

      return {
        status: 200,
        payload: { jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32601, message: `Method not found: ${rpcMethod}` } }
      }
    }

    const extraHeaders = (): Record<string, string> => ({
      ...cors,
      ...(createdSessionId ? { "Mcp-Session-Id": createdSessionId } : {})
    })

    if (Array.isArray(body)) {
      const results = (await Promise.all(body.map(handleOne))).filter(
        (x): x is { status: number; payload: Record<string, unknown> } => x !== null
      )
      if (results.length === 0) {
        res.writeHead(202, cors)
        res.end()
        return
      }
      const status = results.every((r) => r.status === 403) ? 403 : 200
      this.sendNoStoreJson(
        res,
        status,
        results.map((r) => r.payload),
        extraHeaders()
      )
      return
    }

    const single = await handleOne(body)
    if (!single) {
      res.writeHead(202, cors)
      res.end()
      return
    }
    this.sendNoStoreJson(res, single.status, single.payload, extraHeaders())
  }

  async start(port = this.port): Promise<McpHostStatus> {
    if (this.httpServer?.listening) {
      if (port === this.port) return this.getStatus()
      await this.stop()
    }
    this.port = port
    this.startedWithEphemeralPort = port === 0

    const webHandler = createTTaxWebMcpHandler(this.service, {
      // Dynamic getter: always reads live active workspace ID on every MCP request
      defaultWorkspaceId: () => this.defaultWorkspaceId,
      bearerToken: () => this.bearerToken,
      onAuditLog: (entry) => {
        this.requestCount += 1
        this.recentLogs.unshift({
          ts: new Date().toISOString(),
          ...entry
        })
        if (this.recentLogs.length > 40) this.recentLogs.length = 40
      }
    })
    const nodeHandler = toNodeHandler(webHandler)

    await new Promise<void>((resolve, reject) => {
      const srv = createHttpServer((req, res) => {
        const reqUrl = new URL(req.url || "/", `http://${this.host}:${this.port}`)
        const pathname = reqUrl.pathname

        if (req.method === "OPTIONS") {
          if (pathname === "/muse/mcp" || pathname === "/muse/mcp/" || pathname === "/mcp" || pathname === "/mcp/") {
            if (!isAllowedRemoteHost(req.headers.host) || !isAllowedRemoteOrigin(req.headers.origin)) {
              this.sendNoStoreJson(res, 403, { error: "Forbidden: disallowed Host or Origin" })
              return
            }
            res.writeHead(204, this.museCorsHeaders(req.headers.origin))
            res.end()
            return
          }
          if (pathname.startsWith("/v1/muse-mcp/")) {
            if (!this.isLoopbackManagementRequest(req)) {
              this.sendNoStoreJson(res, 403, { error: "Forbidden: /v1/muse-mcp/* is strictly loopback-only" })
              return
            }
            res.writeHead(204, this.loopbackCorsHeaders(req.headers.origin))
            res.end()
            return
          }
        }

        if (pathname.startsWith("/v1/muse-mcp/")) {
          void this.handleMuseManagement(req, res, reqUrl)
          return
        }

        if (pathname === "/muse/mcp" || pathname === "/muse/mcp/") {
          void this.handleStrictMuseMcp(req, res)
          return
        }

        if (pathname === "/health") {
          // Enforce anti-DNS-rebinding Host validation on /health too
          const hostHeader = typeof req.headers.host === "string" ? req.headers.host : null
          if (!isAllowedLocalHost(hostHeader)) {
            res.writeHead(403, { "Content-Type": "application/json", "Cache-Control": "no-store" })
            res.end(JSON.stringify({ error: "Forbidden host header" }))
            return
          }
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
          res.end(
            JSON.stringify({
              ok: true,
              server: "t-tax-mcp",
              service: "t-tax-mcp",
              version: TTAX_MCP_VERSION,
              port: this.port,
              tools: TTAX_MCP_TOOL_CATALOG.length,
              museMcpUrl: `http://${this.host}:${this.port}/muse/mcp`,
              running: true
            })
          )
          return
        }

        if (pathname === "/mcp" || pathname === "/mcp/") {
          if (!isAllowedRemoteHost(req.headers.host)) {
            this.sendNoStoreJson(res, 403, { error: "Forbidden host header" })
            return
          }
          if (isAllowedTailscaleHost(req.headers.host) || hasRemoteProxyHeaders(req.headers)) {
            void this.handleStrictMuseMcp(req, res)
            return
          }
          void nodeHandler(req, res)
          return
        }

        res.writeHead(404, { "Content-Type": "application/json", "Cache-Control": "no-store" })
        res.end(JSON.stringify({ error: "Not found. Use /mcp or /muse/mcp for Streamable HTTP MCP." }))
      })
      srv.once("error", reject)
      srv.listen(this.port, this.host, () => {
        this.httpServer = srv
        const address = srv.address()
        if (address && typeof address !== "string") this.port = address.port
        if (port !== 0 || process.env.THUB_MCP_TOKENS_PATH?.trim()) {
          this.maybeSyncTHubToken()
        }
        resolve()
      })
    })

    return this.getStatus()
  }

  async stop(): Promise<McpHostStatus> {
    this.museSessions.clear()
    if (!this.httpServer) return this.getStatus()
    const srv = this.httpServer
    this.httpServer = null
    await new Promise<void>((resolve) => srv.close(() => resolve()))
    return this.getStatus()
  }
}

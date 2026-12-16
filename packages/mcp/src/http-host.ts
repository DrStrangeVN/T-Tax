import { createServer as createHttpServer, type Server as HttpServer } from "node:http"
import { randomBytes, timingSafeEqual } from "node:crypto"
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
import { createMcpHandler } from "@modelcontextprotocol/server"
import { toNodeHandler } from "@modelcontextprotocol/node"
import type { McpHostStatus } from "@t-tax/core"
import type { TTaxService } from "@t-tax/db"
import {
  createTTaxMcpServer,
  TTAX_MCP_TOOL_CATALOG,
  TTAX_MCP_VERSION,
  type TTaxMcpServerOptions
} from "./server.js"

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

  constructor(
    private readonly service: TTaxService,
    initialToken?: string,
    initialPort?: number,
    opts?: { syncToTHub?: boolean }
  ) {
    this.bearerToken = initialToken || `ttax_${randomBytes(18).toString("hex")}`
    this.port = initialPort ?? resolveDefaultMcpPort()
    this.syncToTHub = opts?.syncToTHub !== false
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
        const pathname = new URL(req.url || "/", `http://${this.host}:${this.port}`).pathname
        if (pathname === "/health") {
          // Enforce anti-DNS-rebinding Host validation on /health too
          const hostHeader = typeof req.headers.host === "string" ? req.headers.host : null
          if (!isAllowedLocalHost(hostHeader)) {
            res.writeHead(403, { "Content-Type": "application/json" })
            res.end(JSON.stringify({ error: "Forbidden host header" }))
            return
          }
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(
            JSON.stringify({
              ok: true,
              server: "t-tax-mcp",
              service: "t-tax-mcp",
              version: TTAX_MCP_VERSION,
              port: this.port,
              tools: TTAX_MCP_TOOL_CATALOG.length,
              running: true
            })
          )
          return
        }
        if (pathname !== "/mcp") {
          res.writeHead(404, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: "Not found. Use /mcp for Streamable HTTP MCP." }))
          return
        }
        void nodeHandler(req, res)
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
    if (!this.httpServer) return this.getStatus()
    const srv = this.httpServer
    this.httpServer = null
    await new Promise<void>((resolve) => srv.close(() => resolve()))
    return this.getStatus()
  }
}

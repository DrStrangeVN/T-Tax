import { Hono } from "hono"
import { serve } from "@hono/node-server"
import { serveStatic } from "@hono/node-server/serve-static"
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { existsSync, mkdirSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  authenticateGdtSession,
  CrossFormatSecretCodec,
  discoverLocalOllamaModels,
  discoverMuse2Api,
  downloadGdtInvoiceXmlZip,
  fetchGdtCaptcha,
  getHistoricalExchangeRate,
  getRustEngineStatus,
  parseCassoWebhookPayload,
  parsePayOsWebhookPayload,
  parseSepayWebhookPayload,
  queryGdtInvoices,
  renderNativeInvoicePdf,
  safeAsciiFilename,
  testProviderVisionSupport,
  verifyCassoWebhookAuth,
  verifyPayOsWebhookPayload,
  verifySepayWebhookAuth,
  type AccountingRegime,
  type BankSyncConnectionConfig,
  type BankSyncProvider,
  type CopilotAttachmentInput,
  type GdtInvoiceSummary,
  type HtkkFormCode,
  type LLMProviderConfig,
  type LLMProviderType,
  type LineItemDTO,
  type OutgoingInvoiceTemplateData,
  type ParsedEInvoice,
  type TaxRiskBlacklistEntry,
  type TransactionDirection,
  type XmlSignatureVerification
} from "@t-tax/core"
import { openTTaxDatabase, TTaxService, VaultStorage } from "@t-tax/db"
import {
  buildCopilotExternalMcpTools,
  callExternalMcpTool,
  createTTaxWebMcpHandler,
  invokeBuiltInMcpTool,
  testExternalMcpServer,
  TTAX_MCP_PROMPTS_CATALOG,
  TTAX_MCP_RESOURCES_CATALOG,
  TTAX_MCP_TOOL_CATALOG,
  TTAX_MCP_VERSION,
  TTaxMuseRemoteStore
} from "@t-tax/mcp"

const __dirname = dirname(fileURLToPath(import.meta.url))
const DATA_DIR = process.env.TTAX_USER_DATA_DIR || process.env.TTAX_DATA_DIR || join(process.cwd(), "data")
const PORT = Number(process.env.PORT || 7331)

export const WEB_SESSION_TTL_MS = 12 * 60 * 60 * 1000
export const MAX_WEB_SESSIONS = 256
export const AUTH_RATE_LIMIT_WINDOW_MS = 60_000
export const AUTH_RATE_LIMIT_MAX = 10
const MAX_AUTH_RATE_BUCKETS = 2048

export function isLoopbackBindHost(host: string): boolean {
  const norm = host.trim().toLowerCase()
  return norm === "127.0.0.1" || norm === "localhost" || norm === "::1" || norm === "[::1]"
}

export function resolveWebBindConfig(env: NodeJS.ProcessEnv = process.env): {
  host: string
  port: number
  tokenRequired: boolean
  token: string
} {
  const host = (env.TTAX_WEB_HOST || env.HOST || "127.0.0.1").trim() || "127.0.0.1"
  const port = Number(env.PORT || 7331)
  const token = (env.TTAX_WEB_TOKEN || "").trim()
  const loopback = isLoopbackBindHost(host)
  if (!loopback && !token) {
    throw new Error(
      `Refusing to bind T-Tax Web on non-loopback host "${host}" without TTAX_WEB_TOKEN. Set TTAX_WEB_TOKEN or bind to 127.0.0.1.`
    )
  }
  return { host, port, tokenRequired: Boolean(token) || !loopback, token }
}

const bindConfig = resolveWebBindConfig(process.env)
const HOST = bindConfig.host

mkdirSync(DATA_DIR, { recursive: true })
const conn = openTTaxDatabase(join(DATA_DIR, "ttax.db"))
const vault = new VaultStorage(join(DATA_DIR, "vault"))
const service = new TTaxService(conn.db, conn.sqlite, vault)
const webMuseRemote = new TTaxMuseRemoteStore()
let activeWorkspaceId = service.ensureWorkspace().id

const secretCodec = new CrossFormatSecretCodec({
  dataDir: DATA_DIR,
  envSecret: process.env.TTAX_SECRET,
  defaultFormat: "v1",
  onWarning: (msg) => console.warn(`[T-Tax Web Secret] ${msg}`)
})

function encryptStr(plain: string): string {
  return secretCodec.encrypt(plain, "v1")
}
function decryptStr(stored: string): string {
  return secretCodec.decrypt(stored)
}

export class HttpPayloadError extends Error {
  constructor(
    public readonly status: 400 | 413,
    message: string
  ) {
    super(message)
  }
}

export async function readJsonBodyWithLimit<T>(request: Request, maxBytes: number): Promise<T> {
  const contentLenHeader = request.headers.get("content-length")
  if (contentLenHeader !== null) {
    const declared = Number(contentLenHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new HttpPayloadError(413, `Payload exceeds maximum allowed size (${maxBytes} bytes).`)
    }
  }

  let rawText: string
  if (request.body) {
    const reader = request.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          total += value.byteLength
          if (total > maxBytes) {
            await reader.cancel().catch(() => {})
            throw new HttpPayloadError(413, `Payload exceeds maximum allowed size (${maxBytes} bytes).`)
          }
          chunks.push(value)
        }
      }
    } finally {
      reader.releaseLock()
    }
    rawText = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8")
  } else {
    rawText = await request.text()
    if (Buffer.byteLength(rawText, "utf8") > maxBytes) {
      throw new HttpPayloadError(413, `Payload exceeds maximum allowed size (${maxBytes} bytes).`)
    }
  }

  if (!rawText.trim()) {
    throw new HttpPayloadError(400, "Empty JSON request body.")
  }
  try {
    const parsed = JSON.parse(rawText) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HttpPayloadError(400, "JSON body must be an object.")
    }
    return parsed as T
  } catch (err) {
    if (err instanceof HttpPayloadError) throw err
    throw new HttpPayloadError(400, "Invalid JSON request body.")
  }
}

function getMaxRpcBodyBytes(): number {
  const envVal = Number(process.env.TTAX_MAX_RPC_BODY_BYTES)
  return Number.isFinite(envVal) && envVal >= 1024 ? Math.floor(envVal) : 25 * 1024 * 1024
}

function getMaxBackupBodyBytes(): number {
  const envVal = Number(process.env.TTAX_MAX_BACKUP_BODY_BYTES)
  return Number.isFinite(envVal) && envVal >= 1024 ? Math.floor(envVal) : 100 * 1024 * 1024
}

const app = new Hono()
const webSessions = new Map<string, number>()
const authRateBuckets = new Map<string, { count: number; resetAt: number }>()
const webToken = bindConfig.token

function pruneWebSessions(now = Date.now()): void {
  for (const [id, expires] of webSessions) {
    if (expires <= now) webSessions.delete(id)
  }
  while (webSessions.size >= MAX_WEB_SESSIONS) {
    const oldest = webSessions.keys().next().value
    if (!oldest) break
    webSessions.delete(oldest)
  }
}

function checkAuthRateLimit(clientKey: string, now = Date.now()): { allowed: boolean; retryAfterSec: number } {
  for (const [key, entry] of authRateBuckets) {
    if (entry.resetAt <= now) authRateBuckets.delete(key)
  }
  if (authRateBuckets.size >= MAX_AUTH_RATE_BUCKETS && !authRateBuckets.has(clientKey)) {
    const oldest = authRateBuckets.keys().next().value
    if (oldest) authRateBuckets.delete(oldest)
  }
  const existing = authRateBuckets.get(clientKey)
  if (!existing || existing.resetAt <= now) {
    authRateBuckets.set(clientKey, { count: 1, resetAt: now + AUTH_RATE_LIMIT_WINDOW_MS })
    return { allowed: true, retryAfterSec: 0 }
  }
  if (existing.count >= AUTH_RATE_LIMIT_MAX) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)) }
  }
  existing.count += 1
  return { allowed: true, retryAfterSec: 0 }
}

function getClientRateKey(request: Request, remoteAddr?: string): string {
  if (process.env.TTAX_TRUST_PROXY === "1") {
    const fwd = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
    const realIp = request.headers.get("x-real-ip")?.trim()
    if (fwd || realIp) return fwd || realIp || "proxy"
  }
  return remoteAddr?.trim() || "local"
}

function getRemoteAddressFromEnv(env: unknown): string | undefined {
  const incoming = (env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming
  return incoming?.socket?.remoteAddress
}

function isAllowedWebLocalHostHeader(hostHeader: string | null): boolean {
  if (!hostHeader) return true // in-process app.request() unit tests may omit Host
  return /^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(hostHeader.trim())
}

function authorized(request: Request): boolean {
  if (!bindConfig.tokenRequired) return true
  if (!webToken) return false
  const supplied = request.headers.get("authorization")?.replace(/^Bearer /i, "") || ""
  const a = Buffer.from(webToken)
  const b = Buffer.from(supplied)
  if (a.length === b.length && timingSafeEqual(a, b)) return true
  const sid = request.headers.get("cookie")?.match(/(?:^|;\s*)ttax_session=([a-f0-9]+)/)?.[1]
  if (!sid) return false
  const expiry = webSessions.get(sid)
  if (!expiry || expiry <= Date.now()) {
    webSessions.delete(sid)
    return false
  }
  // Touch LRU order on valid session activity
  webSessions.delete(sid)
  webSessions.set(sid, expiry)
  return true
}

app.get("/api/auth", (c) => {
  // Rate-limit credential probes on GET /api/auth too so Authorization brute-force cannot bypass POST /api/auth limits
  if (c.req.header("Authorization")) {
    const rl = checkAuthRateLimit(getClientRateKey(c.req.raw, getRemoteAddressFromEnv(c.env)))
    if (!rl.allowed) {
      c.header("Retry-After", String(rl.retryAfterSec))
      return c.json({ error: "Quá nhiều lần xác thực; vui lòng thử lại sau." }, 429)
    }
  }
  return c.json({ required: bindConfig.tokenRequired, authenticated: authorized(c.req.raw) })
})
app.post("/api/auth", (c) => {
  const rl = checkAuthRateLimit(getClientRateKey(c.req.raw, getRemoteAddressFromEnv(c.env)))
  if (!rl.allowed) {
    c.header("Retry-After", String(rl.retryAfterSec))
    return c.json({ error: "Quá nhiều lần xác thực; vui lòng thử lại sau." }, 429)
  }
  if (!authorized(c.req.raw)) return c.json({ error: "Token truy cập không hợp lệ." }, 401)
  pruneWebSessions()
  const sid = randomBytes(32).toString("hex")
  webSessions.set(sid, Date.now() + WEB_SESSION_TTL_MS)
  c.header(
    "Set-Cookie",
    `ttax_session=${sid}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=43200${new URL(c.req.url).protocol === "https:" ? "; Secure" : ""}`
  )
  return c.json({ ok: true })
})
app.use("/api/*", async (c, next) => {
  if (c.req.path.startsWith("/api/webhooks/bank/")) return next()
  if (isLoopbackBindHost(HOST) && !bindConfig.tokenRequired) {
    const hostHdr = c.req.header("Host") ?? null
    if (!isAllowedWebLocalHostHeader(hostHdr)) {
      return c.json({ error: "Forbidden host header" }, 403)
    }
  }
  if (c.req.path === "/api/health" || c.req.path === "/api/auth") return next()
  if (!authorized(c.req.raw)) return c.json({ error: "Unauthorized — TTAX_WEB_TOKEN required" }, 401)
  const origin = c.req.header("Origin")
  if (origin && origin !== new URL(c.req.url).origin) return c.json({ error: "Forbidden origin" }, 403)
  return next()
})

app.post("/api/webhooks/bank/:workspaceId/:provider", async (c) => {
  const rl = checkAuthRateLimit(getClientRateKey(c.req.raw, getRemoteAddressFromEnv(c.env)))
  if (!rl.allowed) {
    c.header("Retry-After", String(rl.retryAfterSec))
    return c.json({ error: "Too many webhook requests" }, 429)
  }
  const workspaceId = decodeURIComponent(c.req.param("workspaceId"))
  const providerRaw = decodeURIComponent(c.req.param("provider")).toLowerCase()
  if (providerRaw !== "sepay" && providerRaw !== "casso" && providerRaw !== "payos") {
    return c.json({ error: "Unsupported bank webhook provider" }, 400)
  }
  const provider = providerRaw as BankSyncProvider
  if (!service.listWorkspaces().some((ws) => ws.id === workspaceId)) {
    return c.json({ error: "Workspace not found" }, 404)
  }

  const maxWebhookBytes = 1024 * 1024
  const contentLenHdr = c.req.header("content-length")
  if (contentLenHdr !== null) {
    const declared = Number(contentLenHdr)
    if (Number.isFinite(declared) && declared > maxWebhookBytes) {
      return c.json({ error: "Webhook payload too large" }, 413)
    }
  }
  let rawBody = ""
  if (c.req.raw.body) {
    const reader = c.req.raw.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          total += value.byteLength
          if (total > maxWebhookBytes) {
            await reader.cancel().catch(() => {})
            return c.json({ error: "Webhook payload too large" }, 413)
          }
          chunks.push(value)
        }
      }
    } finally {
      reader.releaseLock()
    }
    rawBody = Buffer.concat(chunks.map((ch) => Buffer.from(ch.buffer, ch.byteOffset, ch.byteLength))).toString("utf8")
  } else {
    rawBody = await c.req.raw.text()
    if (Buffer.byteLength(rawBody, "utf8") > maxWebhookBytes) {
      return c.json({ error: "Webhook payload too large" }, 413)
    }
  }

  let payload: Record<string, unknown>
  try {
    const parsed = JSON.parse(rawBody) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ error: "Webhook payload must be a JSON object" }, 400)
    }
    payload = parsed as Record<string, unknown>
  } catch {
    return c.json({ error: "Invalid JSON payload" }, 400)
  }

  const conns = service.getBankSyncConnections(workspaceId, { decrypt: decryptStr })
  const connCfg = conns.find((item) => item.provider === provider && item.enabled)
  const secret = connCfg?.webhookSecret?.trim() || ""
  // Fail-closed: reject whenever connection is missing, disabled, or has no secret configured
  if (!connCfg || !secret) {
    return c.json({ error: "Unauthorized — bank webhook secret not configured" }, 401)
  }

  const headers: Record<string, string | undefined> = {}
  c.req.raw.headers.forEach((v, k) => {
    headers[k.toLowerCase()] = v
  })
  const verified =
    provider === "sepay"
      ? verifySepayWebhookAuth(headers, secret)
      : provider === "casso"
        ? verifyCassoWebhookAuth(headers, rawBody, secret)
        : verifyPayOsWebhookPayload(payload, secret)
  if (!verified) {
    return c.json({ error: "Unauthorized — invalid webhook signature" }, 401)
  }

  const events =
    provider === "sepay"
      ? parseSepayWebhookPayload(payload)
      : provider === "casso"
        ? parseCassoWebhookPayload(payload)
        : parsePayOsWebhookPayload(payload)
  const result = service.ingestBankSyncEvents(workspaceId, provider, events, {
    autoMatchThreshold: connCfg.autoMatchThreshold ?? 0.9
  })
  return c.json({ ok: true, received: events.length, ...result })
})
const savedProviders = (wsId: string): LLMProviderConfig[] => {
  const data = service.getAppData<{ providers?: LLMProviderConfig[] }>(wsId, "llm_providers")
  return (data.providers ?? []).map((p) => ({ ...p, apiKey: decryptStr(p.apiKey) }))
}
let batchAbort: AbortController | null = null
const documentExtractions = new Map<string, AbortController>()

let webMcpRequestCount = 0
const webMcpRecentLogs: Array<{ ts: string; method: string; tool?: string; ok: boolean; durationMs: number; error?: string }> = []
const webMcpToken = process.env.TTAX_MCP_TOKEN || webToken
const webMcpHandler = createTTaxWebMcpHandler(service, {
  defaultWorkspaceId: () => activeWorkspaceId,
  bearerToken: webMcpToken || undefined,
  allowRemoteHost: process.env.TTAX_MCP_ALLOW_REMOTE === "1",
  onAuditLog: (entry) => {
    webMcpRequestCount += 1
    webMcpRecentLogs.unshift({ ts: new Date().toISOString(), ...entry })
    if (webMcpRecentLogs.length > 40) webMcpRecentLogs.length = 40
  }
})

app.all("/mcp", (c) => webMcpHandler.fetch(c.req.raw))

app.get("/api/health", (c) => c.json({ ok: true, service: "t-tax-web" }))

app.post("/api/rpc", async (c) => {
  try {
    const body = await readJsonBodyWithLimit<{ method: string; args?: unknown[] }>(c.req.raw, getMaxRpcBodyBytes())
    if (typeof body.method !== "string" || !body.method.trim()) {
      return c.text("Missing or invalid RPC method", 400)
    }
    const args = Array.isArray(body.args) ? body.args : []
    switch (body.method) {
      case "setActiveWorkspace": {
        const targetId = String(args[0] ?? "")
        if (!service.listWorkspaces().some((ws) => ws.id === targetId)) return c.text("Workspace not found", 404)
        activeWorkspaceId = targetId
        return c.json({ ok: true, activeWorkspaceId })
      }
      case "listWorkspaces":
        return c.json(service.listWorkspaces())
      case "createWorkspace":
        return c.json(service.createWorkspace(args[0] as never))
      case "updateWorkspace":
        return c.json(service.updateWorkspace(args[0] as string, args[1] as never))
      case "getSettings":
        return c.json(service.getSettings(args[0] as string))
      case "setSetting":
        return c.json(service.setSetting(args[0] as string, args[1] as string, args[2] as string))
      case "getLLMProviders": {
        const data = service.getAppData<{ providers?: LLMProviderConfig[] }>(args[0] as string, "llm_providers")
        return c.json((data.providers ?? []).map((p) => ({ ...p, apiKey: p.apiKey ? "••••••••" : "" })))
      }
      case "saveLLMProviders": {
        const saved = savedProviders(args[0] as string)
        const list = (args[1] as LLMProviderConfig[]).map((p) => ({ ...p, apiKey: encryptStr(p.apiKey === "••••••••" ? saved.find((s) => s.provider === p.provider)?.apiKey ?? "" : p.apiKey) }))
        service.saveAppData(args[0] as string, "llm_providers", { providers: list })
        return c.json({ ok: true })
      }
      case "testLLMProvider": {
        const cfg = args[0] as LLMProviderConfig
        const saved = cfg.apiKey === "••••••••" ? savedProviders(args[1] as string).find((p) => p.provider === cfg.provider) : undefined
        if (saved && cfg.baseUrl !== saved.baseUrl) return c.text("Lưu địa chỉ provider mới trước khi kiểm thử khóa đã lưu.", 400)
        return c.json(await testProviderVisionSupport({ ...cfg, apiKey: cfg.apiKey === "••••••••" ? saved?.apiKey ?? "" : cfg.apiKey }))
      }
      case "discoverOllamaModels":
        return c.json(await discoverLocalOllamaModels(args[0] as string | undefined))
      case "discoverMuse2Api": {
        const saved = args[1] === "••••••••" ? savedProviders(args[2] as string).find((p) => p.provider === "muse2api") : undefined
        if (saved && args[0] !== saved.baseUrl) throw new Error("Lưu địa chỉ provider mới trước khi khám phá bằng khóa đã lưu.")
        return c.json(await discoverMuse2Api(args[0] as string | undefined, args[1] === "••••••••" ? saved?.apiKey : args[1] as string | undefined))
      }
      case "listCategories":
        return c.json(service.listCategories(args[0] as string))
      case "upsertCategory":
        return c.json(service.upsertCategory(args[0] as string, args[1] as never))
      case "deleteCategory":
        return c.json(service.deleteCategory(args[0] as string, args[1] as string))
      case "listProjects":
        return c.json(service.listProjects(args[0] as string))
      case "upsertProject":
        return c.json(service.upsertProject(args[0] as string, args[1] as never))
      case "deleteProject":
        return c.json(service.deleteProject(args[0] as string, args[1] as string))
      case "listFields":
        return c.json(service.listFields(args[0] as string))
      case "upsertField":
        return c.json(service.upsertField(args[0] as string, args[1] as never))
      case "deleteField":
        return c.json(service.deleteField(args[0] as string, args[1] as string))
      case "listCurrencies":
        return c.json(service.listCurrencies(args[0] as string))
      case "listAccounts":
        return c.json(service.listAccounts(args[0] as string, args[1] as AccountingRegime | undefined))
      case "listLegalRules":
        return c.json(service.listLegalRules())
      case "ingestFiles": {
        const raw = args[1] as Array<{ filename: string; mimetype?: string; base64: string }>
        return c.json(
          await service.ingestFiles(
            args[0] as string,
            raw.map((f) => ({ filename: f.filename, mimetype: f.mimetype, buffer: Buffer.from(f.base64, "base64") })),
            (args[2] as "upload") || "upload"
          )
        )
      }
      case "listFiles":
        return c.json(service.listFiles(args[0] as string, { unreviewedOnly: Boolean(args[1]) }))
      case "readFilePreview":
        return c.json(service.readFilePreviewData(args[0] as string, args[1] as string))
      case "renderXmlHtmlPreview":
        return c.json(await service.renderXmlHtmlPreview(args[0] as string, args[1] as string))
      case "cancelDocumentExtraction":
        documentExtractions.get(String(args[0]))?.abort()
        return c.json({ ok: true })
      case "extractDocumentText": {
        if (documentExtractions.size >= 4) throw new Error("Đang trích xuất nhiều tài liệu; hãy đợi hoặc hủy tác vụ cũ.")
        const id = String(args[3] || randomUUID())
        if (documentExtractions.has(id)) throw new Error("Yêu cầu trích xuất bị trùng.")
        const controller = new AbortController()
        documentExtractions.set(id, controller)
        try { return c.json(await service.extractDocumentText(args[0] as string, args[1] as string, savedProviders(args[0] as string), args[2] as never, controller.signal)) } finally { documentExtractions.delete(id) }
      }
      case "analyzeFile": {
        const data = service.getAppData<{ providers?: LLMProviderConfig[] }>(args[0] as string, "llm_providers")
        const providers = (data.providers ?? []).map((p) => ({ ...p, apiKey: decryptStr(p.apiKey) }))
        const opts = args[2] as { preferredProvider?: LLMProviderType } | undefined
        return c.json(await service.analyzeFile(args[0] as string, args[1] as string, providers, undefined, opts))
      }
      case "adviseOnFile": {
        const data = service.getAppData<{ providers?: LLMProviderConfig[] }>(args[0] as string, "llm_providers")
        const providers = (data.providers ?? []).map((p) => ({ ...p, apiKey: decryptStr(p.apiKey) }))
        return c.json(await service.adviseOnFile(args[0] as string, args[1] as string, providers, args[2] as string | undefined))
      }
      case "analyzeFilesBatch": {
        const wsId = args[0] as string
        const data = service.getAppData<{ providers?: LLMProviderConfig[] }>(wsId, "llm_providers")
        const providers = (data.providers ?? []).map((p) => ({ ...p, apiKey: decryptStr(p.apiKey) }))
        const opts = args[2] as { preferredProvider?: LLMProviderType } | undefined
        if (batchAbort) return c.text("Một lô AI khác đang chạy; hãy hủy trước khi chạy lô mới.", 409)
        const controller = new AbortController()
        batchAbort = controller
        try {
          return c.json(await service.analyzeFilesBatch(wsId, args[1] as string[], providers, undefined, () => controller.signal.aborted, { ...opts, signal: controller.signal }))
        } finally {
          if (batchAbort === controller) batchAbort = null
        }
      }
      case "cancelBatchAnalyze":
        batchAbort?.abort()
        return c.json({ ok: true })
      case "batchApproveCleanXml":
        return c.json(await service.batchApproveCleanXml(args[0] as string, args[1] as string[]))
      case "approveFileToTransaction":
        return c.json(await service.approveFileToTransaction(args[0] as string, args[1] as string, args[2] as never))
      case "splitFileItems":
        return c.json(await service.splitFileItemsToTransactions(args[0] as string, args[1] as string, args[2] as LineItemDTO[], args[3] as never))
      case "deleteFile":
        return c.json(service.deleteFile(args[0] as string, args[1] as string, args[2] as never))
      case "ingestFilePaths":
      case "revealFileInFolder":
      case "savePdfFromHtml":
      case "saveBatchPdfsFromHtml":
        return c.text("Chức năng này cần T-Tax Desktop. Tải tệp lên từ trình duyệt hoặc dùng Desktop để in PDF.", 422)
      case "batchProcessXml": {
        const raw = args[1] as Array<{ filename: string; mimetype?: string; base64: string }>
        return c.json(
          await service.batchProcessXmlFiles(
            args[0] as string,
            raw.map((f) => ({ filename: f.filename, mimetype: f.mimetype, buffer: Buffer.from(f.base64, "base64") })),
            Boolean(args[2])
          )
        )
      }
      case "batchProcessXmlSession": {
        const raw = args[1] as Array<{ filename: string; mimetype?: string; base64: string }>
        return c.json(
          await service.batchProcessXmlSession(
            args[0] as string,
            raw.map((f) => ({ filename: f.filename, mimetype: f.mimetype, buffer: Buffer.from(f.base64, "base64") }))
          )
        )
      }
      case "commitBatchXmlSession":
        return c.json(await service.commitBatchXmlSession(args[0] as string, args[1] as string, args[2] as number[] | undefined))
      case "renderParsedXmlHtml":
        return c.json(await service.renderParsedXmlHtml(args[0] as never, args[1] as never))
      case "listTransactions":
        return c.json(service.listTransactions(args[0] as string, args[1] as never))
      case "getTransactionDetail":
        return c.json(service.getTransactionDetail(args[0] as string, args[1] as string))
      case "createTransaction":
        return c.json(await service.createManualTransaction(args[0] as string, args[1] as never))
      case "updateTransaction":
        return c.json(
          service.updateTransaction(args[0] as string, args[1] as string, args[2] as never, {
            repostJournal: args[3] !== false
          })
        )
      case "bulkUpdateTransactions":
        return c.json(service.bulkUpdateTransactions(args[0] as string, args[1] as string[], args[2] as never))
      case "deleteTransactions":
        return c.json(service.deleteTransactions(args[0] as string, args[1] as string[], args[2] as never))
      case "reopenTransactionToInbox":
        return c.json(service.reopenTransactionToInbox(args[0] as string, args[1] as string))
      case "getDashboardStats":
        return c.json(service.getDashboardStats(args[0] as string, args[1] as string | undefined, args[2] as string | undefined))
      case "getSidebarBadgeCounts":
        return c.json(service.getSidebarBadgeCounts(args[0] as string))
      case "searchGlobal":
        return c.json(service.searchGlobal(args[0] as string, args[1] as string))
      case "lookupFxRate":
        return c.json(await getHistoricalExchangeRate(args[1] as string, args[2] as string, args[3] as string, service.createFxCacheAdapter()))
      case "listJournalEntries":
        return c.json(service.listJournalEntries(args[0] as string, args[1] as never))
      case "updateJournalLine":
        service.updateJournalLine(args[0] as string, args[1] as never)
        return c.json({ ok: true })
      case "createManualJournalEntry":
        return c.json(service.createManualJournalEntry(args[0] as string, args[1] as never))
      case "postVatClosingEntry":
        return c.json(service.postVatClosingEntry(args[0] as string, args[1] as never))
      case "getFinancialStatements":
        return c.json(service.getFinancialStatements(args[0] as string, args[1] as never))
      case "postPeriodClosingEntry":
        return c.json(service.postPeriodClosingEntry(args[0] as string, args[1] as never))
      case "getVatDeclaration01":
        return c.json(service.getVatDeclaration01(args[0] as string, args[1] as never))
      case "getTrialBalance":
        return c.json(service.getTrialBalance(args[0] as string, args[1] as never))
      case "listOpeningBalances":
        return c.json(service.listOpeningBalances(args[0] as string))
      case "saveOpeningBalances":
        return c.json(service.saveOpeningBalances(args[0] as string, args[1] as never))
      case "getAccountLedger":
        return c.json(service.getAccountLedger(args[0] as string, args[1] as string, args[2] as never))
      case "listCounterparties":
        return c.json(service.listCounterparties(args[0] as string))
      case "updateCounterparty":
        return c.json(service.updateCounterparty(args[0] as string, args[1] as string, args[2] as never))
      case "batchRefreshCounterparties":
        return c.json(await service.batchRefreshCounterparties(args[0] as string))
      case "refreshCounterpartyRisk":
        return c.json(await service.refreshCounterpartyRisk(args[0] as string, args[1] as string))
      case "importBankStatement":
        return c.json(await service.importBankStatementAndMatch(args[0] as string, args[1] as string, Buffer.from(args[2] as string, "base64"), args[3] as string))
      case "listBankStatements":
        return c.json(service.listBankStatements(args[0] as string))
      case "addBankMatch":
        service.addBankMatch(args[0] as string, args[1] as string, args[2] as string, args[3] as number | undefined)
        return c.json({ ok: true })
      case "removeBankMatch":
        service.removeBankMatch(args[0] as string, args[1] as string, args[2] as string | undefined)
        return c.json({ ok: true })
      case "confirmBankMatch":
        service.confirmBankMatch(args[0] as string, args[1] as string, args[2] as string)
        return c.json({ ok: true })
      case "unmatchBankStatement":
        service.unmatchBankStatement(args[0] as string, args[1] as string)
        return c.json({ ok: true })
      case "quickPostBankStatement":
        return c.json(await service.quickPostBankStatement(args[0] as string, args[1] as string, args[2] as never))
      case "autoConfirmHighConfidenceBankMatches":
        return c.json(service.autoConfirmHighConfidenceBankMatches(args[0] as string, args[1] as number | undefined))
      case "getCitDeclaration03":
        return c.json(service.getCitDeclaration03(args[0] as string, args[1] as never))
      case "getHkdDeclaration01Cnkd":
        return c.json(service.getHkdDeclaration01Cnkd(args[0] as string, args[1] as never))
      case "reconcileGdtInvoices":
        return c.json(await service.reconcileGdtInvoices(args[0] as string, args[1] as never))
      case "getAppData": {
        if (["llm_providers", "mcp_host"].includes(String(args[1]))) return c.text("Use the dedicated settings API for secrets.", 403)
        const data = service.getAppData<Record<string, unknown>>(args[0] as string, args[1] as string)
        if (args[1] === "email" && Array.isArray(data.servers)) return c.json({ ...data, servers: data.servers.map((s) => ({ ...s, encryptedPassword: undefined, password: undefined })) })
        return c.json(data)
      }
      case "saveAppData":
        if (["llm_providers", "mcp_host", "email"].includes(String(args[1]))) return c.text("Use the dedicated settings API for secrets.", 403)
        return c.json(service.saveAppData(args[0] as string, args[1] as string, args[2]))
      case "saveEmailServer": {
        const wsId = args[0] as string
        const form = args[1] as {
          name: string
          provider: string
          host: string
          port: number
          secure: boolean
          username: string
          password: string
          folder: string
        }
        const curr = service.getAppData<{ servers?: Array<Record<string, unknown>> }>(wsId, "email")
        const servers = curr.servers ?? []
        servers.push({
          id: randomUUID(),
          name: form.name,
          provider: form.provider,
          host: form.host,
          port: form.port,
          secure: form.secure,
          username: form.username,
          encryptedPassword: encryptStr(form.password),
          folder: form.folder || "INBOX",
          allowedExtensions: [".xml", ".pdf", ".zip", ".png", ".jpg", ".jpeg", ".webp"],
          lastProcessedUid: 0,
          status: "idle",
          isActive: true
        })
        service.saveAppData(wsId, "email", { servers })
        return c.json({ servers: servers.map((s) => ({ ...s, encryptedPassword: undefined, password: undefined })) })
      }
      case "syncEmailNow":
        return c.json(await service.syncEmailNow(args[0] as string, args[1] as string, decryptStr))
      case "fetchGdtCaptcha":
        return c.json(await fetchGdtCaptcha())
      case "gdtLoginAndQuery": {
        const p = args[0] as { username: string; password: string; captchaKey: string; captchaValue: string; direction: TransactionDirection; fromDateDmy: string; toDateDmy: string }
        const { token } = await authenticateGdtSession(p)
        const invoices = await queryGdtInvoices({ token, direction: p.direction, fromDateDmy: p.fromDateDmy, toDateDmy: p.toDateDmy })
        return c.json({ token, invoices })
      }
      case "gdtDownloadAndIngest": {
        const p = args[0] as { workspaceId: string; token: string; invoices: GdtInvoiceSummary[] }
        let imported = 0
        for (const inv of p.invoices.slice(0, 500)) {
          try {
            const zipBuf = await downloadGdtInvoiceXmlZip({ token: p.token, nbmst: inv.nbmst, khhdon: inv.khhdon, shdon: inv.shdon, khmshdon: inv.khmshdon, sourceEndpoint: inv.sourceEndpoint })
            const res = await service.ingestFiles(p.workspaceId, [{ filename: `${inv.nbmst}_${inv.shdon}.zip`, mimetype: "application/zip", buffer: zipBuf }], "gdt")
            imported += res.createdFiles.length
          } catch {
            // Skip individual failed download without aborting batch
          }
        }
        return c.json({ imported })
      }
      case "exportReport":
      case "exportAccountLedgerExcel":
      case "exportHkdBookExcel":
      case "exportArApAgingExcel":
      case "exportBatchXmlExcel":
      case "exportHtkk01GtgtXml":
      case "exportHtkk03TndnXml":
      case "exportCitDeclaration03Excel":
      case "exportHtkk01CnkdXml":
      case "exportHtkk05TncnXml":
      case "exportGdtReconciliationExcel":
      case "exportBankReconciliationExcel":
      case "exportFinancialStatementsExcel":
      case "exportGeneralJournalExcel":
      case "exportCashBankBookExcel":
      case "exportBackupZip":
      case "restoreBackupZip":
        return c.json({ error: "Use binary download/upload endpoints", endpoint: body.method.includes("Backup") ? "/api/backup/export or /api/backup/restore" : body.method === "exportReport" ? "/api/export" : "/api/export-custom" }, 422)
      case "previewTabularImport":
        return c.json(await service.previewTabularImport(args[0] as string, Buffer.from(args[1] as string, "base64")))
      case "commitTabularImport":
        return c.json(service.commitTabularImport(args[0] as string, args[1] as string[], args[2] as string[][], args[3] as Record<string, string>, args[4] as TransactionDirection))
      case "renderOutgoingInvoiceHtml":
        return c.json(await service.renderOutgoingInvoice(args[0] as OutgoingInvoiceTemplateData))
      case "runTaxAudit":
        return c.json(service.runTaxAudit(args[0] as string))
      case "getCashflowAnalytics":
        return c.json(service.getCashflowAnalytics(args[0] as string, args[1] as number | undefined))
      case "getArApAging":
        return c.json(service.getArApAging(args[0] as string, args[1] as string | undefined))
      case "listSmartRules":
        return c.json(service.listSmartRules(args[0] as string))
      case "upsertSmartRule":
        return c.json(service.upsertSmartRule(args[0] as string, args[1] as never))
      case "deleteSmartRule":
        return c.json(service.deleteSmartRule(args[0] as string, args[1] as string))
      case "proposeSmartRules":
        return c.json(service.proposeSmartRules(args[0] as string))
      case "applySmartRulesToLedger":
        return c.json(service.applySmartRulesToLedger(args[0] as string))
      case "listFixedAssets":
        return c.json(service.listFixedAssets(args[0] as string))
      case "createFixedAsset":
        return c.json(service.createFixedAsset(args[0] as string, args[1] as never))
      case "deleteFixedAsset":
        return c.json(service.deleteFixedAsset(args[0] as string, args[1] as string))
      case "runMonthlyDepreciation":
        return c.json(service.runMonthlyDepreciation(args[0] as string, args[1] as string))
      case "reverseDepreciationPeriod":
        return c.json(service.reverseDepreciationPeriod(args[0] as string, args[1] as string))
      case "disposeFixedAsset":
        return c.json(service.disposeFixedAsset(args[0] as string, args[1] as string, args[2] as never))
      case "listPitEmployees":
        return c.json(service.listPitEmployees(args[0] as string))
      case "upsertPitEmployee":
        return c.json(service.upsertPitEmployee(args[0] as string, args[1] as never))
      case "deletePitEmployee":
        return c.json(service.deletePitEmployee(args[0] as string, args[1] as string))
      case "listPitPayrollEntries":
        return c.json(service.listPitPayrollEntries(args[0] as string, args[1] as never))
      case "postPitPayrollEntry":
        return c.json(service.postPitPayrollEntry(args[0] as string, args[1] as never))
      case "deletePitPayrollEntry":
        return c.json(service.deletePitPayrollEntry(args[0] as string, args[1] as string))
      case "getPitDeclaration05":
        return c.json(service.getPitDeclaration05(args[0] as string, args[1] as never))
      case "listInventoryItems":
        return c.json(service.listInventoryItems(args[0] as string))
      case "upsertInventoryItem":
        return c.json(service.upsertInventoryItem(args[0] as string, args[1] as never))
      case "deleteInventoryItem":
        return c.json(service.deleteInventoryItem(args[0] as string, args[1] as string))
      case "recordInventoryMovement":
        return c.json(service.recordInventoryMovement(args[0] as string, args[1] as never))
      case "getInventoryStockCard":
        return c.json(service.getInventoryStockCard(args[0] as string, args[1] as string, args[2] as never))
      case "receiveCrmInvoice":
        return c.json(await service.receiveCrmInvoice(args[0] as string, args[1] as never))
      case "importCrmInvoices":
        return c.json(await service.importCrmInvoices(args[0] as string, args[1] as never))
      case "listAiSessions":
        return c.json(service.listAiSessions(args[0] as string))
      case "listAiMessages":
        return c.json(service.listAiMessages(args[0] as string))
      case "deleteAiSession":
        return c.json(service.deleteAiSession(args[0] as string, args[1] as string))
      case "chatWithCopilot": {
        const wsId = args[0] as string
        const payload = args[1] as {
          sessionId?: string
          prompt: string
          attachments?: CopilotAttachmentInput[]
          preferredProvider?: LLMProviderType
        }
        const data = service.getAppData<{ providers?: LLMProviderConfig[] }>(wsId, "llm_providers")
        const providers = (data.providers ?? []).map((p) => ({ ...p, apiKey: decryptStr(p.apiKey) }))
        const externalMcpTools = buildCopilotExternalMcpTools(service.listExternalMcpServers(wsId))
        return c.json(
          await service.chatWithCopilot(wsId, {
            sessionId: payload.sessionId,
            prompt: payload.prompt,
            attachments: payload.attachments,
            preferredProvider: payload.preferredProvider,
            providers,
            externalMcpTools
          })
        )
      }
      case "getMcpCatalog":
        return c.json({
          version: TTAX_MCP_VERSION,
          tools: TTAX_MCP_TOOL_CATALOG,
          resources: TTAX_MCP_RESOURCES_CATALOG,
          prompts: TTAX_MCP_PROMPTS_CATALOG,
          stdioCliHint: `TTAX_DATA_DIR="${DATA_DIR}" npx t-tax-mcp`
        })
      case "startMcpHost":
      case "stopMcpHost":
      case "rotateMcpToken":
        return c.text("MCP Web được quản lý bằng cấu hình máy chủ TTAX_MCP_TOKEN; khởi động lại máy chủ để thay đổi.", 422)
      case "getMcpHostStatus":
        return c.json({
          running: true,
          host: "127.0.0.1",
          port: PORT,
          url: `http://127.0.0.1:${PORT}/mcp`,
          bearerToken: process.env.TTAX_MCP_TOKEN ? webMcpToken : "",
          requestCount: webMcpRequestCount,
          recentLogs: webMcpRecentLogs
        })
      case "getMuseMcpStatus":
        return c.json(webMuseRemote.getStatusSnapshot(PORT, args[0] === true))
      case "updateMuseMcpConfig": {
        const patch = (args[0] as { enabled?: boolean; permission?: "read_only" | "safe_control" | "full" }) ?? {}
        webMuseRemote.updateConfig(patch)
        return c.json(webMuseRemote.getStatusSnapshot(PORT, false))
      }
      case "rotateMuseMcpToken":
        webMuseRemote.rotateToken()
        return c.json(webMuseRemote.getStatusSnapshot(PORT, true))
      case "invokeBuiltInMcpTool":
        return c.json(
          await invokeBuiltInMcpTool(
            service,
            args[0] as string,
            args[1] as string,
            (args[2] as Record<string, unknown>) ?? {}
          )
        )
      case "listExternalMcpServers":
        return c.json(service.listExternalMcpServers(args[0] as string))
      case "saveExternalMcpServer":
        return c.json(service.saveExternalMcpServer(args[0] as string, args[1] as never))
      case "deleteExternalMcpServer":
        return c.json(service.deleteExternalMcpServer(args[0] as string, args[1] as string))
      case "testExternalMcpServer": {
        const wsId = args[0] as string
        const cfg = args[1] as Parameters<typeof testExternalMcpServer>[0]
        const res = await testExternalMcpServer(cfg)
        if (cfg.id) {
          service.saveExternalMcpServer(wsId, {
            ...cfg,
            cachedTools: res.ok ? res.tools : cfg.cachedTools,
            lastConnectedAt: res.ok ? new Date().toISOString() : cfg.lastConnectedAt,
            lastError: res.ok ? undefined : res.message
          })
        }
        return c.json(res)
      }
      case "callExternalMcpTool":
        return c.json(
          await callExternalMcpTool(args[0] as never, args[1] as string, (args[2] as Record<string, unknown>) ?? {})
        )
      case "getRustEngineStatus":
        return c.json(getRustEngineStatus())
      case "getTaxRiskBlacklist":
        return c.json(service.getTaxRiskBlacklist(args[0] as string))
      case "saveTaxRiskBlacklist":
        return c.json(service.saveTaxRiskBlacklist(args[0] as string, args[1] as TaxRiskBlacklistEntry[] | string))
      case "scanWorkspaceTaxRisks":
        return c.json(
          await service.scanWorkspaceTaxRisks(
            args[0] as string,
            args[1] as { dateFrom?: string; dateTo?: string; forceRefresh?: boolean } | undefined
          )
        )
      case "getBankSyncConnections":
        return c.json(service.getBankSyncConnections(args[0] as string, { maskSecrets: true }))
      case "saveBankSyncConnections":
        return c.json(
          service.saveBankSyncConnections(
            args[0] as string,
            args[1] as BankSyncConnectionConfig[],
            encryptStr,
            decryptStr
          )
        )
      case "syncBankConnectionNow":
        return c.json(await service.syncBankConnectionNow(args[0] as string, args[1] as string, decryptStr))
      case "validateHtkkDeclaration":
        return c.json(
          service.validateHtkkDeclaration(
            args[0] as string,
            args[1] as HtkkFormCode,
            (args[2] as Record<string, unknown>) ?? {}
          )
        )
      default:
        return c.text(`Unsupported RPC method: ${body.method}`, 400)
    }
  } catch (err) {
    if (err instanceof HttpPayloadError) {
      return c.text(err.message, err.status)
    }
    return c.text(err instanceof Error ? err.message : String(err), 500)
  }
})

app.get("/api/files/:workspaceId/:fileId/raw", async (c) => {
  try {
    const wsId = decodeURIComponent(c.req.param("workspaceId"))
    const fileId = decodeURIComponent(c.req.param("fileId"))
    const info = service.getVaultFilePath(wsId, fileId)
    const buf = await readFile(info.absPath)
    const isDownload = c.req.query("download") === "1"
    return new Response(new Uint8Array(buf), {
      headers: {
        "Content-Type": info.mimetype,
        "Content-Disposition": `${isDownload ? "attachment" : "inline"}; filename="${encodeURIComponent(info.filename)}"`,
        "Cache-Control": "private, max-age=300",
          "X-Content-Type-Options": "nosniff",
          ...(/(?:html|xml|svg)/i.test(info.mimetype) ? { "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:" } : {})
      }
    })
  } catch {
    return c.text("File not found", 404)
  }
})

app.post("/api/export", async (c) => {
  try {
    const { workspaceId, kind, filters } = await readJsonBodyWithLimit<{ workspaceId: string; kind: never; filters?: never }>(
      c.req.raw,
      getMaxRpcBodyBytes()
    )
    const res = await service.exportReport(workspaceId, kind, filters)
    return new Response(new Uint8Array(res.buffer), {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${res.filename}"`
      }
    })
  } catch (err) {
    if (err instanceof HttpPayloadError) return c.text(err.message, err.status)
    return c.text(err instanceof Error ? err.message : String(err), 500)
  }
})

app.post("/api/export-custom", async (c) => {
  try {
    const body = await readJsonBodyWithLimit<{
      type:
        | "ledger"
        | "hkd"
        | "batch_xml"
        | "aging"
        | "vat01_xml"
        | "cit03_xml"
        | "cit03_excel"
        | "hkd01_xml"
        | "pit05_xml"
        | "gdt_reconcile_excel"
        | "bank_reconcile_excel"
        | "financial_statements"
        | "general_journal"
        | "cash_s07"
        | "bank_s08"
        | "audit_defense_pack"
        | "native_invoice_pdf"
      workspaceId?: string
      accountCode?: string
      sectorCode?: never
      filters?: never
      items?: never
      report?: never
      parsed?: ParsedEInvoice
      signature?: XmlSignatureVerification
      filename?: string
      asOfDate?: string
      priorCarryForwardVnd?: number
      autoExcludeNonCashFromCt25?: boolean
      ct37AdjustDecreaseVnd?: number
      ct38AdjustIncreaseVnd?: number
    }>(c.req.raw, getMaxRpcBodyBytes())
    if (body.type === "audit_defense_pack") {
      const pack = await service.exportAuditDefensePack(
        body.workspaceId!,
        body.filters as { dateFrom?: string; dateTo?: string; transactionIds?: string[] } | undefined
      )
      return new Response(new Uint8Array(pack.zipBuffer), {
        headers: {
          "Content-Type": "application/zip",
          "Content-Disposition": `attachment; filename="${safeAsciiFilename(pack.filename)}"`
        }
      })
    }
    if (body.type === "native_invoice_pdf") {
      if (!body.parsed) return c.text("Missing parsed invoice payload", 400)
      const pdfBuf = renderNativeInvoicePdf(body.parsed, body.signature)
      if (!pdfBuf) return c.text("Rust PDF engine unavailable on this runtime", 503)
      const outName = safeAsciiFilename(body.filename || `${body.parsed.symbol || "HD"}_${body.parsed.invoiceNumber || "export"}.pdf`)
      return new Response(new Uint8Array(pdfBuf), {
        headers: {
          "Content-Type": "application/pdf",
          "Content-Disposition": `attachment; filename="${outName.endsWith(".pdf") ? outName : `${outName}.pdf`}"`
        }
      })
    }
    const res =
      body.type === "ledger"
        ? await service.exportAccountLedgerExcel(body.workspaceId!, body.accountCode!, body.filters)
        : body.type === "hkd"
          ? await service.exportHkdBookExcel(body.workspaceId!, body.sectorCode!, body.filters)
          : body.type === "aging"
            ? await service.exportArApAgingExcel(body.workspaceId!, body.asOfDate)
            : body.type === "vat01_xml"
              ? service.exportHtkk01GtgtXml(body.workspaceId!, {
                  ...(body.filters as Record<string, unknown> | undefined),
                  priorCarryForwardVnd: body.priorCarryForwardVnd,
                  autoExcludeNonCashFromCt25: body.autoExcludeNonCashFromCt25,
                  ct37AdjustDecreaseVnd: body.ct37AdjustDecreaseVnd,
                  ct38AdjustIncreaseVnd: body.ct38AdjustIncreaseVnd
                })
              : body.type === "cit03_xml"
                ? service.exportHtkk03TndnXml(body.workspaceId!, body.filters)
                : body.type === "cit03_excel"
                  ? await service.exportCitDeclaration03Excel(body.workspaceId!, body.filters)
                  : body.type === "hkd01_xml"
                    ? service.exportHtkk01CnkdXml(body.workspaceId!, body.filters)
                    : body.type === "pit05_xml"
                      ? service.exportHtkk05TncnXml(body.workspaceId!, body.filters)
                      : body.type === "gdt_reconcile_excel"
                        ? await service.exportGdtReconciliationExcel(body.workspaceId!, body.report!)
                        : body.type === "bank_reconcile_excel"
                          ? await service.exportBankReconciliationExcel(body.workspaceId!)
                          : body.type === "financial_statements"
                            ? await service.exportFinancialStatementsExcel(body.workspaceId!, body.filters)
                            : body.type === "general_journal"
                              ? await service.exportGeneralJournalExcel(body.workspaceId!, body.filters)
                              : body.type === "cash_s07" || body.type === "bank_s08"
                                ? await service.exportCashBankBookExcel(body.workspaceId!, body.type, body.filters)
                                : await service.exportBatchXmlExcel(body.items!)
    return new Response(new Uint8Array(res.buffer), {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${res.filename}"`
      }
    })
  } catch (err) {
    if (err instanceof HttpPayloadError) return c.text(err.message, err.status)
    return c.text(err instanceof Error ? err.message : String(err), 500)
  }
})

app.post("/api/backup/export", async (c) => {
  try {
    const { workspaceId } = await readJsonBodyWithLimit<{ workspaceId: string }>(c.req.raw, getMaxRpcBodyBytes())
    const buf = await service.exportBackup(workspaceId)
    return new Response(new Uint8Array(buf), {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="t_tax_backup.zip"`
      }
    })
  } catch (err) {
    if (err instanceof HttpPayloadError) return c.text(err.message, err.status)
    return c.text(err instanceof Error ? err.message : String(err), 500)
  }
})

app.post("/api/backup/restore", async (c) => {
  try {
    const body = await readJsonBodyWithLimit<{ base64?: string }>(c.req.raw, getMaxBackupBodyBytes())
    if (typeof body.base64 !== "string" || !body.base64.trim()) {
      return c.text("Missing backup ZIP payload", 400)
    }
    return c.json(await service.restoreBackup(Buffer.from(body.base64, "base64")))
  } catch (err) {
    if (err instanceof HttpPayloadError) return c.text(err.message, err.status)
    return c.text(err instanceof Error ? err.message : String(err), 400)
  }
})

const staticRoot = join(__dirname, "public")
if (existsSync(staticRoot)) {
  app.use("/*", serveStatic({ root: staticRoot }))
}

let emailSyncTimer: ReturnType<typeof setInterval> | null = null
const lastEmailSyncAt = new Map<string, number>()
let emailSyncRunning = false

if (process.env.TTAX_NO_LISTEN !== "1") {
  serve({ fetch: app.fetch, hostname: HOST, port: PORT }, () => {
    console.log(`T-Tax Web running on http://${HOST}:${PORT}`)
  })
  emailSyncTimer = setInterval(async () => {
    if (emailSyncRunning) return
    emailSyncRunning = true
    try {
      const workspaces = service.listWorkspaces()
      const now = Date.now()
      for (const ws of workspaces) {
        const sched = service.getAppData<{ enabled?: boolean; intervalMinutes?: number }>(ws.id, "email_schedule")
        if (!sched?.enabled) continue
        const intervalMs = Math.max(5, Number(sched.intervalMinutes || 15)) * 60_000
        if (now - (lastEmailSyncAt.get(ws.id) ?? 0) < intervalMs) continue
        lastEmailSyncAt.set(ws.id, now)
        const cfg = service.getAppData<{ servers?: Array<{ id: string; isActive?: boolean }> }>(ws.id, "email")
        for (const srv of cfg.servers ?? []) {
          if (srv.isActive === false) continue
          await service.syncEmailNow(ws.id, srv.id, decryptStr).catch(() => {})
        }
      }
    } catch {
      // ignore scheduler error
    } finally {
      emailSyncRunning = false
    }
  }, 5 * 60_000)
  emailSyncTimer.unref()
}

export function closeWebServer(): void {
  if (emailSyncTimer) {
    clearInterval(emailSyncTimer)
    emailSyncTimer = null
  }
  conn.close()
}

export { app, webSessions, authRateBuckets }

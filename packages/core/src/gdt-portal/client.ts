export interface GdtCaptchaChallenge {
  key: string
  svgContent: string
}

export interface GdtInvoiceSummary {
  id: string
  nbmst: string
  khmshdon: number
  khhdon: string
  shdon: number
  tdlap: string
  nbten: string
  nmten?: string
  nmmst?: string
  tgtcthue: number
  tgtthue: number
  tgtttbso: number
  tthai: number
  ttxly: number
  /** Distinguishes standard GDT query vs NĐ 70/2025 & TT 32/2025 POS cash-register (/sco-query) */
  sourceEndpoint?: "standard" | "sco"
}

export type GdtQueryChannel = "standard" | "sco" | "all"

const GDT_BASE = "https://hoadondientu.gdt.gov.vn:30000"
export const GDT_DEFAULT_TIMEOUT_MS = 25_000
const GDT_MAX_PAGES = 100

function resolveSignal(signal?: AbortSignal, timeoutMs = GDT_DEFAULT_TIMEOUT_MS): AbortSignal {
  const timeoutSig = AbortSignal.timeout(timeoutMs)
  if (!signal) return timeoutSig
  return typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeoutSig]) : signal
}

/**
 * Human-in-the-loop client for Vietnam General Department of Taxation (GDT) portal.
 * Displays the official SVG CAPTCHA in UI so the taxpayer enters it manually.
 */
export async function fetchGdtCaptcha(opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<GdtCaptchaChallenge> {
  const res = await fetch(`${GDT_BASE}/captcha`, {
    headers: { Accept: "application/json" },
    signal: resolveSignal(opts.signal, opts.timeoutMs)
  })
  if (!res.ok) {
    throw new Error(`Không thể tải CAPTCHA từ cổng Thuế (${res.status})`)
  }
  const data = (await res.json()) as { key?: string; content?: string }
  if (!data.key || !data.content) {
    throw new Error("Phản hồi CAPTCHA từ cổng Thuế không hợp lệ.")
  }
  return { key: data.key, svgContent: data.content }
}

export async function authenticateGdtSession(params: {
  username: string
  password: string
  captchaKey: string
  captchaValue: string
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<{ token: string }> {
  const res = await fetch(`${GDT_BASE}/security-taxpayer/authenticate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: params.username.trim(),
      password: params.password,
      ckey: params.captchaKey,
      cvalue: params.captchaValue.trim()
    }),
    signal: resolveSignal(params.signal, params.timeoutMs)
  })
  const body = (await res.json()) as { token?: string; message?: string }
  if (!res.ok || !body.token) {
    throw new Error(body.message || `Đăng nhập cổng Thuế thất bại (${res.status})`)
  }
  return { token: body.token }
}

async function queryPaginatedEndpoint(params: {
  endpoint: string
  sourceEndpoint: "standard" | "sco"
  token: string
  fromDateDmy: string
  toDateDmy: string
  size?: number
  state?: string
  maxPages?: number
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<GdtInvoiceSummary[]> {
  const size = Math.min(50, Math.max(1, Math.floor(params.size ?? 50)))
  const maxPages = Math.max(1, Math.min(GDT_MAX_PAGES, params.maxPages ?? GDT_MAX_PAGES))
  const search = `tdlap=ge=${params.fromDateDmy}T00:00:00;tdlap=le=${params.toDateDmy}T23:59:59`

  const collected: GdtInvoiceSummary[] = []
  const seenStates = new Set<string>()
  let cursorState = params.state?.trim() || ""

  for (let page = 0; page < maxPages; page++) {
    const statePart = cursorState ? `&state=${encodeURIComponent(cursorState)}` : ""
    const url = `${params.endpoint}?sort=tdlap:desc,khmshdon:asc,shdon:desc&size=${size}${statePart}&search=${encodeURIComponent(search)}`

    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${params.token}`,
        Accept: "application/json"
      },
      signal: resolveSignal(params.signal, params.timeoutMs)
    })
    if (!res.ok) {
      throw new Error(`Lỗi truy vấn hóa đơn cổng Thuế (${res.status})`)
    }
    const json = (await res.json()) as { datas?: GdtInvoiceSummary[]; state?: string | null }
    const rows = Array.isArray(json.datas) ? json.datas : []
    for (const row of rows) {
      collected.push({ ...row, sourceEndpoint: params.sourceEndpoint })
    }

    const nextState = typeof json.state === "string" ? json.state.trim() : ""
    if (!nextState || rows.length === 0 || seenStates.has(nextState)) {
      break
    }
    seenStates.add(nextState)
    cursorState = nextState
  }

  return collected
}

/**
 * Queries Vietnam GDT POS cash-register e-invoices (HĐĐT khởi tạo từ máy tính tiền, NĐ 70/2025 & TT 32/2025)
 * via `/sco-query/invoices/purchase` and `/sco-query/invoices/sold` with full `state`-based pagination.
 */
export async function queryGdtScoInvoices(params: {
  token: string
  direction: "input" | "output"
  fromDateDmy: string // DD/MM/YYYY
  toDateDmy: string // DD/MM/YYYY
  size?: number
  state?: string
  maxPages?: number
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<GdtInvoiceSummary[]> {
  const endpoint =
    params.direction === "input"
      ? `${GDT_BASE}/sco-query/invoices/purchase`
      : `${GDT_BASE}/sco-query/invoices/sold`
  return queryPaginatedEndpoint({
    endpoint,
    sourceEndpoint: "sco",
    token: params.token,
    fromDateDmy: params.fromDateDmy,
    toDateDmy: params.toDateDmy,
    size: params.size,
    state: params.state,
    maxPages: params.maxPages,
    timeoutMs: params.timeoutMs,
    signal: params.signal
  })
}

/**
 * Queries Vietnam GDT invoices with full `state`-based cursor pagination (never silently drops invoice #51+).
 * Supports standard e-invoices (`/query/invoices/*`), POS cash-register e-invoices (`/sco-query/invoices/*`),
 * or `"all"` (default) combining and deduplicating both channels per NĐ 70/2025 & TT 32/2025.
 */
export async function queryGdtInvoices(params: {
  token: string
  direction: "input" | "output"
  fromDateDmy: string // DD/MM/YYYY
  toDateDmy: string // DD/MM/YYYY
  size?: number
  state?: string
  channel?: GdtQueryChannel
  maxPages?: number
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<GdtInvoiceSummary[]> {
  const channel: GdtQueryChannel = params.channel ?? "all"

  if (channel === "sco") {
    return queryGdtScoInvoices(params)
  }

  const standardEndpoint =
    params.direction === "input"
      ? `${GDT_BASE}/query/invoices/purchase`
      : `${GDT_BASE}/query/invoices/sold`

  const standardRows = await queryPaginatedEndpoint({
    endpoint: standardEndpoint,
    sourceEndpoint: "standard",
    token: params.token,
    fromDateDmy: params.fromDateDmy,
    toDateDmy: params.toDateDmy,
    size: params.size,
    state: params.state,
    maxPages: params.maxPages,
    timeoutMs: params.timeoutMs,
    signal: params.signal
  })

  if (channel === "standard") {
    return standardRows
  }

  // channel === "all": also fetch POS cash-register (/sco-query) invoices and deduplicate cleanly
  let scoRows: GdtInvoiceSummary[] = []
  try {
    scoRows = await queryGdtScoInvoices({
      ...params,
      state: undefined
    })
  } catch {
    // Non-fatal fallback if portal temporarily returns 404/5xx on sco-query while standard succeeded
    scoRows = []
  }

  const dedup = new Map<string, GdtInvoiceSummary>()
  for (const inv of [...standardRows, ...scoRows]) {
    const key = inv.id || `${inv.nbmst}|${inv.khmshdon}|${inv.khhdon}|${inv.shdon}`
    if (!dedup.has(key)) dedup.set(key, inv)
  }
  return [...dedup.values()]
}

export async function downloadGdtInvoiceXmlZip(params: {
  token: string
  nbmst: string
  khhdon: string
  shdon: number | string
  khmshdon: number | string
  sourceEndpoint?: "standard" | "sco"
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<Buffer> {
  const isCashRegister =
    params.sourceEndpoint === "sco" || /^[1-6]?[CK]\d{2}M/i.test(String(params.khhdon ?? "").trim())
  const query = `nbmst=${encodeURIComponent(params.nbmst)}&khhdon=${encodeURIComponent(params.khhdon)}&shdon=${encodeURIComponent(String(params.shdon))}&khmshdon=${encodeURIComponent(String(params.khmshdon))}`
  const primaryPath = isCashRegister ? "/sco-query/invoices/export-xml" : "/query/invoices/export-xml"
  const fallbackPath = isCashRegister ? "/query/invoices/export-xml" : "/sco-query/invoices/export-xml"

  const res = await fetch(`${GDT_BASE}${primaryPath}?${query}`, {
    headers: { Authorization: `Bearer ${params.token}` },
    signal: resolveSignal(params.signal, params.timeoutMs)
  })
  if (res.ok) {
    return Buffer.from(await res.arrayBuffer())
  }
  if (res.status === 404 || res.status === 400) {
    const fallbackRes = await fetch(`${GDT_BASE}${fallbackPath}?${query}`, {
      headers: { Authorization: `Bearer ${params.token}` },
      signal: resolveSignal(params.signal, params.timeoutMs)
    })
    if (fallbackRes.ok) {
      return Buffer.from(await fallbackRes.arrayBuffer())
    }
  }
  throw new Error(`Không tải được XML từ cổng Thuế (${res.status})`)
}

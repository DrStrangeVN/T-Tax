import { createHmac, timingSafeEqual } from "node:crypto"

export type BankSyncProvider = "sepay" | "casso" | "payos"

export interface BankSyncConnectionConfig {
  id: string
  provider: BankSyncProvider
  label: string
  enabled: boolean
  apiKey?: string
  webhookSecret?: string
  accountNumber?: string
  bankCode?: string
  autoMatchThreshold?: number
  lastSyncAt?: string
  lastError?: string
}

export interface NormalizedBankWebhookEvent {
  externalId: string
  provider: BankSyncProvider
  txDate: string
  refNo: string
  description: string
  debitAmount: number
  creditAmount: number
  balanceAmount?: number
  accountNumber?: string
  bankCode?: string
}

function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8")
  const bufB = Buffer.from(b, "utf8")
  if (bufA.length === 0 || bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function getHeader(headers: Record<string, string | undefined>, target: string): string {
  const lower = target.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === "string") return v.trim()
  }
  return ""
}

function normalizeIsoDate(raw: unknown): string {
  const s = String(raw ?? "").trim()
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10)
  const dmy = s.match(/^(\d{2})[/.-](\d{2})[/.-](\d{4})/)
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`
  return new Date().toISOString().slice(0, 10)
}

function toPosInt(raw: unknown): number {
  const n = Math.round(Number(raw ?? 0))
  return Number.isFinite(n) ? Math.abs(n) : 0
}

/**
 * Verifies SePay webhook Authorization header (`Apikey <secret>`).
 */
export function verifySepayWebhookAuth(headers: Record<string, string | undefined>, webhookSecret: string): boolean {
  const secret = webhookSecret.trim()
  if (!secret) return false
  const auth = getHeader(headers, "authorization")
  const match = auth.match(/^Apikey\s+(.+)$/i)
  if (!match || !match[1]) return false
  return safeCompare(match[1].trim(), secret)
}

/**
 * Verifies Casso webhook (`secure-token` header OR HMAC-SHA256 `X-Casso-Signature`).
 */
export function verifyCassoWebhookAuth(
  headers: Record<string, string | undefined>,
  rawBody: string,
  webhookSecret: string
): boolean {
  const secret = webhookSecret.trim()
  if (!secret) return false
  const secureToken = getHeader(headers, "secure-token")
  if (secureToken && safeCompare(secureToken, secret)) {
    return true
  }
  const sigHeader = getHeader(headers, "x-casso-signature")
  if (sigHeader) {
    // Support both raw hex digest and `t=...,v1=...` format
    const v1Match = sigHeader.match(/v1=([a-f0-9]+)/i)
    const tMatch = sigHeader.match(/t=([^,]+)/i)
    if (v1Match?.[1] && tMatch?.[1]) {
      const signedPayload = `${tMatch[1].trim()}.${rawBody}`
      const expected = createHmac("sha256", secret).update(signedPayload).digest("hex")
      return safeCompare(v1Match[1].toLowerCase(), expected.toLowerCase())
    }
    const expectedRaw = createHmac("sha256", secret).update(rawBody).digest("hex")
    return safeCompare(sigHeader.toLowerCase(), expectedRaw.toLowerCase())
  }
  return false
}

/**
 * Computes PayOS HMAC-SHA256 checksum over alphabetically sorted top-level fields of `data`.
 */
export function computePayOsSignature(data: Record<string, unknown>, checksumKey: string): string {
  const sortedKeys = Object.keys(data).sort()
  const payload = sortedKeys
    .map((key) => {
      const value = data[key]
      if (value === null || value === undefined || value === "null" || value === "undefined") {
        return `${key}=`
      }
      if (typeof value === "object") {
        return `${key}=${JSON.stringify(value)}`
      }
      return `${key}=${String(value)}`
    })
    .join("&")
  return createHmac("sha256", checksumKey).update(payload).digest("hex")
}

export function verifyPayOsWebhookPayload(payload: Record<string, unknown>, checksumKey: string): boolean {
  const secret = checksumKey.trim()
  const sig = typeof payload.signature === "string" ? payload.signature.trim().toLowerCase() : ""
  const data = payload.data
  if (!secret || !sig || !data || typeof data !== "object" || Array.isArray(data)) return false
  const expected = computePayOsSignature(data as Record<string, unknown>, secret).toLowerCase()
  return safeCompare(sig, expected)
}

export function parseSepayWebhookPayload(payload: Record<string, unknown>): NormalizedBankWebhookEvent[] {
  const transferType = String(payload.transferType ?? "").toLowerCase()
  const amount = toPosInt(payload.transferAmount)
  if (amount <= 0) return []
  const extId = String(payload.id ?? payload.referenceCode ?? `${payload.transactionDate}-${amount}`)
  const refNo = String(payload.referenceCode ?? payload.id ?? `SEPAY-${extId}`)
  const balanceRaw = payload.accumulated
  return [
    {
      externalId: `sepay:${extId}`,
      provider: "sepay",
      txDate: normalizeIsoDate(payload.transactionDate),
      refNo,
      description: String(payload.content ?? payload.description ?? "Giao dịch SePay").trim(),
      debitAmount: transferType === "out" ? amount : 0,
      creditAmount: transferType === "out" ? 0 : amount,
      balanceAmount: balanceRaw !== undefined && balanceRaw !== null ? Math.round(Number(balanceRaw)) : undefined,
      accountNumber: typeof payload.accountNumber === "string" ? payload.accountNumber : undefined,
      bankCode: typeof payload.gateway === "string" ? payload.gateway.toUpperCase() : "SEPAY"
    }
  ]
}

export function parseCassoWebhookPayload(payload: Record<string, unknown>): NormalizedBankWebhookEvent[] {
  const list = Array.isArray(payload.data) ? payload.data : []
  const events: NormalizedBankWebhookEvent[] = []
  for (const item of list) {
    if (!item || typeof item !== "object") continue
    const rec = item as Record<string, unknown>
    const signedAmt = Math.round(Number(rec.amount ?? 0))
    if (!Number.isFinite(signedAmt) || signedAmt === 0) continue
    const extId = String(rec.id ?? rec.tid ?? `${rec.when}-${signedAmt}`)
    const balRaw = rec.cusum_balance
    events.push({
      externalId: `casso:${extId}`,
      provider: "casso",
      txDate: normalizeIsoDate(rec.when),
      refNo: String(rec.tid ?? rec.id ?? `CASSO-${extId}`),
      description: String(rec.description ?? "Giao dịch Casso").trim(),
      debitAmount: signedAmt < 0 ? Math.abs(signedAmt) : 0,
      creditAmount: signedAmt > 0 ? signedAmt : 0,
      balanceAmount: balRaw !== undefined && balRaw !== null ? Math.round(Number(balRaw)) : undefined,
      accountNumber: typeof rec.subAccId === "string" ? rec.subAccId : typeof rec.bankSubAccId === "string" ? rec.bankSubAccId : undefined,
      bankCode: typeof rec.bankName === "string" ? rec.bankName.toUpperCase() : "CASSO"
    })
  }
  return events
}

export function parsePayOsWebhookPayload(payload: Record<string, unknown>): NormalizedBankWebhookEvent[] {
  const data = payload.data
  if (!data || typeof data !== "object" || Array.isArray(data)) return []
  const rec = data as Record<string, unknown>
  const amount = toPosInt(rec.amount)
  if (amount <= 0) return []
  const refNo = String(rec.reference ?? rec.orderCode ?? `${rec.transactionDateTime}-${amount}`)
  return [
    {
      externalId: `payos:${refNo}`,
      provider: "payos",
      txDate: normalizeIsoDate(rec.transactionDateTime),
      refNo,
      description: String(rec.description ?? `PayOS #${String(rec.orderCode ?? "")}`).trim(),
      debitAmount: 0,
      creditAmount: amount,
      accountNumber: typeof rec.accountNumber === "string" ? rec.accountNumber : undefined,
      bankCode: "PAYOS"
    }
  ]
}

export async function pullBankTransactionsFromProvider(
  config: BankSyncConnectionConfig,
  opts: { fromDate?: string; limit?: number; fetchImpl?: typeof fetch } = {}
): Promise<NormalizedBankWebhookEvent[]> {
  const fetchFn = opts.fetchImpl ?? fetch
  const apiKey = (config.apiKey ?? "").trim()
  if (!apiKey) {
    throw new Error(`Chưa cấu hình API Key cho kết nối ${config.provider.toUpperCase()}.`)
  }
  const limit = Math.max(1, Math.min(200, opts.limit ?? 50))
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10_000)

  try {
    if (config.provider === "sepay") {
      const url = new URL("https://my.sepay.vn/userapi/transactions/list")
      url.searchParams.set("limit", String(limit))
      if (config.accountNumber) url.searchParams.set("account_number", config.accountNumber)
      if (opts.fromDate) url.searchParams.set("transaction_date_min", opts.fromDate)
      const res = await fetchFn(url.toString(), {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
        signal: controller.signal
      })
      if (!res.ok) throw new Error(`SePay API HTTP ${res.status}`)
      const json = (await res.json()) as { transactions?: Array<Record<string, unknown>> }
      const list = Array.isArray(json.transactions) ? json.transactions : []
      return list.map((t) => {
        const amtIn = toPosInt(t.amount_in)
        const amtOut = toPosInt(t.amount_out)
        const extId = String(t.id ?? t.reference_number ?? `${t.transaction_date}-${amtIn}-${amtOut}`)
        return {
          externalId: `sepay:${extId}`,
          provider: "sepay" as const,
          txDate: normalizeIsoDate(t.transaction_date),
          refNo: String(t.reference_number ?? t.id ?? `SEPAY-${extId}`),
          description: String(t.transaction_content ?? "Giao dịch SePay").trim(),
          debitAmount: amtOut,
          creditAmount: amtIn,
          balanceAmount: t.accumulated !== undefined && t.accumulated !== null ? Math.round(Number(t.accumulated)) : undefined,
          accountNumber: typeof t.account_number === "string" ? t.account_number : config.accountNumber,
          bankCode: typeof t.bank_brand_name === "string" ? t.bank_brand_name.toUpperCase() : config.bankCode || "SEPAY"
        }
      })
    }

    if (config.provider === "casso") {
      const url = new URL("https://oauth.casso.vn/v2/transactions")
      url.searchParams.set("pageSize", String(limit))
      url.searchParams.set("sort", "DESC")
      if (opts.fromDate) url.searchParams.set("fromDate", opts.fromDate)
      const res = await fetchFn(url.toString(), {
        headers: { Authorization: `Apikey ${apiKey}`, Accept: "application/json" },
        signal: controller.signal
      })
      if (!res.ok) throw new Error(`Casso API HTTP ${res.status}`)
      const json = (await res.json()) as { data?: { records?: Array<Record<string, unknown>> } }
      const records = Array.isArray(json.data?.records) ? json.data.records : []
      return parseCassoWebhookPayload({ data: records })
    }

    throw new Error("PayOS hoạt động qua Webhook xác thực HMAC; không hỗ trợ kéo sao kê trực tiếp.")
  } finally {
    clearTimeout(timer)
  }
}

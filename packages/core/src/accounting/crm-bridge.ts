import type { CrmInvoicePayload, LineItemDTO, PaymentStatus } from "../types.js"

export const DEFAULT_TCRM_BASE_URL = "http://127.0.0.1:18820"

export interface NormalizedCrmTransactionInput {
  crmInvoiceId: string
  crmOrderCode?: string
  name: string
  merchant: string
  merchantTaxCode?: string
  invoiceSymbol?: string
  invoiceNumber?: string
  issuedAt: string
  currencyCode: string
  preTaxAmount: number
  vatAmount: number
  totalAmount: number
  vatRateCode: string
  paymentMethod: string
  paymentStatus: PaymentStatus
  note: string
  items: LineItemDTO[]
  extra: Record<string, unknown>
}

export function normalizeVatRateCode(raw?: string | number | null): string {
  if (raw === null || raw === undefined || raw === "") return "10%"
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return "KCT"
    return `${raw}%`
  }
  const s = String(raw).trim().toUpperCase()
  if (s === "MIXED" || s === "NHIEU THUE SUAT" || s === "NHIỀU THUẾ SUẤT") return "mixed"
  if (s === "KKKNT" || s.includes("KHONG KE KHAI") || s.includes("KHÔNG KÊ KHAI")) return "KKKNT"
  if (s === "KCT" || s.includes("KHONG CHIU THUE") || s.includes("KHÔNG CHỊU THUẾ")) return "KCT"
  const numMatch = s.match(/^(\d+(?:\.\d+)?)\s*%?$/)
  if (numMatch) {
    const n = Number(numMatch[1])
    return Number.isInteger(n) ? `${n}%` : `${n}%`
  }
  return s
}

function parseVatRateFraction(code: string): number {
  const m = code.match(/^(\d+(?:\.\d+)?)%$/)
  if (!m) return 0
  return Number(m[1]) / 100
}

export function normalizePaymentMethod(raw?: string | null): string {
  const s = (raw ?? "").trim()
  if (!s) return "Chuyển khoản"
  const low = s.toLowerCase()
  if (low === "bank" || low === "bank_transfer" || low === "transfer" || low === "wire" || low === "ck") {
    return "Chuyển khoản"
  }
  if (low === "cash" || low === "tm" || low === "tien_mat") {
    return "Tiền mặt"
  }
  if (low === "card" || low === "pos") {
    return "Thẻ / Chuyển khoản"
  }
  return s
}

/**
 * Validates and converts an incoming T-CRM invoice payload into a normalized T-Tax output transaction input.
 */
export function normalizeCrmInvoicePayload(payload: CrmInvoicePayload): NormalizedCrmTransactionInput {
  const crmInvoiceId = String(payload.crmInvoiceId ?? "").trim()
  if (!crmInvoiceId) {
    throw new Error("Thiếu crmInvoiceId để đảm bảo đồng bộ idempotent từ T-CRM.")
  }
  const customerName = String(payload.customerName ?? "").trim()
  if (!customerName) {
    throw new Error(`Hóa đơn T-CRM "${crmInvoiceId}" thiếu tên khách hàng (customerName).`)
  }

  const currencyCode = (payload.currencyCode || "VND").trim().toUpperCase()
  const roundAmt = (val: number) => (currencyCode === "VND" ? Math.round(val) : Math.round(val * 100) / 100)

  const headerRateFallback =
    payload.vatRateCode && String(payload.vatRateCode).trim().toLowerCase() !== "mixed"
      ? payload.vatRateCode
      : undefined

  const lines: LineItemDTO[] = (payload.lines ?? []).map((ln, idx) => {
    const qty = ln.quantity !== undefined && Number.isFinite(Number(ln.quantity)) ? Number(ln.quantity) : 1
    const unitPrice = ln.unitPrice !== undefined && Number.isFinite(Number(ln.unitPrice)) ? Number(ln.unitPrice) : 0
    const preTax =
      ln.preTaxAmount !== undefined && Number.isFinite(Number(ln.preTaxAmount))
        ? roundAmt(Number(ln.preTaxAmount))
        : roundAmt(qty * unitPrice)
    const vatRate = normalizeVatRateCode(ln.vatRate ?? headerRateFallback)
    const vatAmount =
      ln.vatAmount !== undefined && Number.isFinite(Number(ln.vatAmount))
        ? roundAmt(Number(ln.vatAmount))
        : roundAmt(preTax * parseVatRateFraction(vatRate))
    const amount =
      ln.amount !== undefined && Number.isFinite(Number(ln.amount))
        ? roundAmt(Number(ln.amount))
        : roundAmt(preTax + vatAmount)
    return {
      index: idx + 1,
      nature: 1,
      code: ln.sku?.trim() || undefined,
      name: String(ln.name ?? `Mặt hàng #${idx + 1}`).trim(),
      unit: ln.unit?.trim() || undefined,
      quantity: String(qty),
      unitPrice: String(unitPrice),
      preTaxAmount: preTax,
      vatRate,
      vatAmount,
      amount
    }
  })

  const sumLinePreTax = roundAmt(lines.reduce((s, l) => s + l.preTaxAmount, 0))
  const sumLineVat = roundAmt(lines.reduce((s, l) => s + (l.vatAmount ?? 0), 0))
  const sumLineTotal = roundAmt(lines.reduce((s, l) => s + l.amount, 0))

  const preTaxAmount =
    payload.preTaxAmount !== undefined && Number.isFinite(Number(payload.preTaxAmount))
      ? roundAmt(Number(payload.preTaxAmount))
      : lines.length > 0
        ? sumLinePreTax
        : roundAmt(Number(payload.totalAmount ?? 0))

  const distinctLineRates = new Set(
    lines
      .map((l) => (l.vatRate ? normalizeVatRateCode(l.vatRate) : ""))
      .filter((r) => Boolean(r) && r !== "mixed")
  )
  const vatRateCode =
    distinctLineRates.size > 1
      ? "mixed"
      : distinctLineRates.size === 1
        ? [...distinctLineRates][0]!
        : normalizeVatRateCode(payload.vatRateCode ?? (payload.vatAmount === 0 ? "0%" : "10%"))

  const vatAmount =
    payload.vatAmount !== undefined && Number.isFinite(Number(payload.vatAmount))
      ? roundAmt(Number(payload.vatAmount))
      : lines.length > 0
        ? sumLineVat
        : roundAmt(preTaxAmount * parseVatRateFraction(vatRateCode))

  const totalAmount =
    payload.totalAmount !== undefined && Number.isFinite(Number(payload.totalAmount))
      ? roundAmt(Number(payload.totalAmount))
      : lines.length > 0 && sumLineTotal > 0
        ? sumLineTotal
        : roundAmt(preTaxAmount + vatAmount)

  if (totalAmount < 0 || preTaxAmount < 0 || vatAmount < 0) {
    throw new Error(`Số tiền hóa đơn T-CRM "${crmInvoiceId}" không hợp lệ (âm).`)
  }

  const issuedAt =
    payload.issuedAt && /^\d{4}-\d{2}-\d{2}/.test(payload.issuedAt.trim())
      ? payload.issuedAt.trim().slice(0, 10)
      : new Date().toISOString().slice(0, 10)

  const paymentStatus: PaymentStatus =
    payload.paymentStatus === "unpaid" || payload.paymentStatus === "partial" ? payload.paymentStatus : "paid"

  const invNo = payload.invoiceNumber?.trim() || payload.crmOrderCode?.trim() || crmInvoiceId
  const label = payload.crmOrderCode
    ? `HĐ T-CRM ${payload.crmOrderCode} — ${customerName}`
    : `HĐ T-CRM ${invNo} — ${customerName}`

  return {
    crmInvoiceId,
    crmOrderCode: payload.crmOrderCode?.trim() || undefined,
    name: label,
    merchant: customerName,
    merchantTaxCode: payload.customerTaxCode?.trim() || undefined,
    invoiceSymbol: payload.invoiceSymbol?.trim() || undefined,
    invoiceNumber: invNo,
    issuedAt,
    currencyCode: (payload.currencyCode || "VND").trim().toUpperCase(),
    preTaxAmount,
    vatAmount,
    totalAmount,
    vatRateCode,
    paymentMethod: normalizePaymentMethod(payload.paymentMethod),
    paymentStatus,
    note: payload.note?.trim() || `Đồng bộ tự động từ T-CRM (ID: ${crmInvoiceId})`,
    items: lines,
    extra: {
      crmBridge: {
        source: "t-crm",
        crmInvoiceId,
        crmOrderCode: payload.crmOrderCode?.trim() || null,
        customerAddress: payload.customerAddress?.trim() || null,
        importedAt: new Date().toISOString()
      }
    }
  }
}

export function isAllowedLocalCrmUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl)
    if (!["http:", "https:"].includes(u.protocol)) return false
    const host = u.hostname.toLowerCase()
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1"
  } catch {
    return false
  }
}

/**
 * Fetches outgoing invoices from a local T-CRM instance (default http://127.0.0.1:18820).
 * Strictly restricts connections to loopback addresses to prevent SSRF.
 */
export async function fetchCrmInvoicesFromLocalhost(params: {
  crmBaseUrl?: string
  bearerToken?: string
  dateFrom?: string
  dateTo?: string
  timeoutMs?: number
} = {}): Promise<CrmInvoicePayload[]> {
  const base = (params.crmBaseUrl || DEFAULT_TCRM_BASE_URL).replace(/\/+$/, "")
  if (!isAllowedLocalCrmUrl(base)) {
    throw new Error("T-CRM bridge chỉ cho phép kết nối localhost (127.0.0.1 / localhost / [::1]).")
  }
  const qs = new URLSearchParams()
  if (params.dateFrom) qs.set("dateFrom", params.dateFrom)
  if (params.dateTo) qs.set("dateTo", params.dateTo)
  const suffix = qs.toString() ? `?${qs.toString()}` : ""
  // T-CRM canonical endpoint is /api/v1/einvoices (with /api/invoices & /invoices fallbacks for custom bridges)
  const candidates = [`${base}/api/v1/einvoices${suffix}`, `${base}/api/invoices${suffix}`, `${base}/invoices${suffix}`]
  const headers: Record<string, string> = { Accept: "application/json" }
  if (params.bearerToken?.trim()) {
    headers.Authorization = `Bearer ${params.bearerToken.trim()}`
  }

  let lastError = "Không thể kết nối T-CRM cục bộ."
  for (const url of candidates) {
    try {
      const res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(params.timeoutMs ?? 10_000)
      })
      if (res.status === 404) {
        lastError = `Endpoint ${url} trả về 404`
        continue
      }
      if (!res.ok) {
        throw new Error(`T-CRM trả về lỗi HTTP ${res.status}`)
      }
      const json = (await res.json()) as
        | CrmInvoicePayload[]
        | { invoices?: CrmInvoicePayload[]; einvoices?: CrmInvoicePayload[]; data?: CrmInvoicePayload[]; items?: CrmInvoicePayload[] }
      const rawList = Array.isArray(json)
        ? json
        : (json.einvoices ?? json.invoices ?? json.data ?? json.items ?? [])
      return rawList.map((raw) => {
        const rec = raw as unknown as Record<string, unknown>
        const rawLines = Array.isArray(rec.lines)
          ? rec.lines
          : Array.isArray(rec.items)
            ? rec.items
            : Array.isArray(rec.lineItems)
              ? rec.lineItems
              : undefined
        const mappedLines = rawLines?.map((item) => {
          const ln = item as Record<string, unknown>
          return {
            name: String(ln.name ?? ln.itemName ?? ln.description ?? "Mặt hàng"),
            sku: ln.sku ? String(ln.sku) : ln.itemCode ? String(ln.itemCode) : undefined,
            unit: ln.unit ? String(ln.unit) : undefined,
            quantity: ln.quantity !== undefined ? Number(ln.quantity) : undefined,
            unitPrice: ln.unitPrice !== undefined ? Number(ln.unitPrice) : undefined,
            preTaxAmount:
              ln.preTaxAmount !== undefined
                ? Number(ln.preTaxAmount)
                : ln.lineSubtotal !== undefined
                  ? Number(ln.lineSubtotal)
                  : undefined,
            vatRate: (ln.vatRate ?? ln.vatRateCode) as string | number | undefined,
            vatAmount:
              ln.vatAmount !== undefined
                ? Number(ln.vatAmount)
                : ln.lineVat !== undefined
                  ? Number(ln.lineVat)
                  : undefined,
            amount:
              ln.amount !== undefined
                ? Number(ln.amount)
                : ln.lineTotal !== undefined
                  ? Number(ln.lineTotal)
                  : undefined
          }
        })
        const statusRaw = String(rec.paymentStatus ?? rec.status ?? "").toLowerCase()
        const paymentStatus: PaymentStatus =
          statusRaw === "unpaid" || statusRaw === "local_draft" || statusRaw === "draft"
            ? "unpaid"
            : statusRaw === "partial"
              ? "partial"
              : "paid"
        return {
          crmInvoiceId: String(rec.crmInvoiceId ?? rec.id ?? rec.invoiceId ?? rec.refId ?? ""),
          crmOrderCode: rec.crmOrderCode
            ? String(rec.crmOrderCode)
            : rec.contractCode
              ? String(rec.contractCode)
              : rec.orderCode
                ? String(rec.orderCode)
                : rec.refId
                  ? String(rec.refId)
                  : undefined,
          customerName: String(
            rec.customerName ?? rec.buyerLegalName ?? rec.buyerName ?? rec.customer_name ?? rec.clientName ?? ""
          ),
          customerTaxCode: rec.customerTaxCode
            ? String(rec.customerTaxCode)
            : rec.buyerTaxCode
              ? String(rec.buyerTaxCode)
              : rec.taxCode
                ? String(rec.taxCode)
                : undefined,
          customerAddress: rec.customerAddress
            ? String(rec.customerAddress)
            : rec.buyerAddress
              ? String(rec.buyerAddress)
              : undefined,
          invoiceSymbol: rec.invoiceSymbol
            ? String(rec.invoiceSymbol)
            : rec.invoiceSeries
              ? String(rec.invoiceSeries)
              : undefined,
          invoiceNumber: rec.invoiceNumber ? String(rec.invoiceNumber) : rec.number ? String(rec.number) : undefined,
          issuedAt: rec.issuedAt
            ? String(rec.issuedAt)
            : rec.invoiceDate
              ? String(rec.invoiceDate)
              : rec.issueDate
                ? String(rec.issueDate)
                : rec.createdAt
                  ? String(rec.createdAt)
                  : undefined,
          currencyCode: rec.currencyCode
            ? String(rec.currencyCode)
            : rec.currency
              ? String(rec.currency)
              : "VND",
          paymentMethod: rec.paymentMethod
            ? String(rec.paymentMethod)
            : rec.paymentMethodName
              ? String(rec.paymentMethodName)
              : undefined,
          paymentStatus,
          preTaxAmount:
            rec.preTaxAmount !== undefined
              ? Number(rec.preTaxAmount)
              : rec.subtotalAmount !== undefined
                ? Number(rec.subtotalAmount)
                : undefined,
          vatAmount: rec.vatAmount !== undefined ? Number(rec.vatAmount) : undefined,
          totalAmount: rec.totalAmount !== undefined ? Number(rec.totalAmount) : undefined,
          vatRateCode: rec.vatRateCode ? String(rec.vatRateCode) : undefined,
          note: rec.note ? String(rec.note) : rec.notes ? String(rec.notes) : undefined,
          lines: mappedLines
        }
      })
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
    }
  }
  throw new Error(`Không thể tải hóa đơn từ T-CRM (${base}): ${lastError}`)
}

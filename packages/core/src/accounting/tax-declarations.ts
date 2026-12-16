import ExcelJS from "exceljs"
import { parse as parseCsvString } from "@fast-csv/parse"
import type {
  AccountingRegime,
  CitDeclaration03Report,
  CitNonDeductibleItem,
  FinancialStatementsReport,
  GdtReconciliationItem,
  GdtReconciliationReport,
  HkdDeclaration01CnkdReport,
  HkdSectorBreakdownRow,
  HkdTaxSectorCode,
  TransactionDirection
} from "../types.js"
import type { GdtInvoiceSummary } from "../gdt-portal/client.js"
import { computeTaxPeriodDmyBounds } from "./financial-statements.js"
import { isValidDocumentDate, resolveNonCashThresholdVnd } from "./non-cash-threshold.js"
import { HKD_TAX_SECTORS } from "./regimes.js"

/**
 * Safely converts an ExcelJS cell value (Date, formula result, richText, hyperlink, primitive) to trimmed text.
 */
export function extractExcelCellText(value: unknown): string {
  if (value === null || value === undefined) return ""
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return ""
    const y = value.getUTCFullYear()
    const m = String(value.getUTCMonth() + 1).padStart(2, "0")
    const d = String(value.getUTCDate()).padStart(2, "0")
    return `${y}-${m}-${d}`
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>
    if ("result" in obj && obj.result !== undefined) {
      return extractExcelCellText(obj.result)
    }
    if (Array.isArray(obj.richText)) {
      return obj.richText
        .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text?: unknown }).text ?? "") : ""))
        .join("")
        .trim()
    }
    if (typeof obj.text === "string") {
      return obj.text.trim()
    }
    if ("error" in obj) return ""
  }
  return String(value).trim()
}

/**
 * Extracts a dense row of trimmed string cells from an ExcelJS Row without skipping empty sparse cells.
 */
export function extractExcelRowCells(row: ExcelJS.Row, colCount?: number): string[] {
  const maxCols = Math.max(colCount ?? 0, row.cellCount, row.actualCellCount)
  const vals: string[] = []
  for (let c = 1; c <= maxCols; c++) {
    vals.push(extractExcelCellText(row.getCell(c).value))
  }
  return vals
}

/**
 * Parses Vietnamese (1.234.567,50 / 1.000.000) and US (1,234,567.50 / 1,000,000) monetary strings accurately.
 */
export function parseVietnamMoney(raw: unknown): number {
  if (typeof raw === "number") return Number.isFinite(raw) ? Math.round(raw) : 0
  const s = extractExcelCellText(raw)
  if (!s) return 0
  const cleaned = s.replace(/[^\d.,-]/g, "")
  if (!cleaned || cleaned === "-") return 0

  const negative = cleaned.startsWith("-")
  const unsigned = cleaned.replace(/-/g, "")
  if (!unsigned) return 0

  const dots = (unsigned.match(/\./g) ?? []).length
  const commas = (unsigned.match(/,/g) ?? []).length
  const lastDot = unsigned.lastIndexOf(".")
  const lastComma = unsigned.lastIndexOf(",")
  let normalized = unsigned

  if (dots > 0 && commas > 0) {
    // Both separators present: whichever appears last is the decimal separator
    if (lastComma > lastDot) {
      // Vietnamese/European: 1.234.567,50
      normalized = unsigned.replace(/\./g, "").replace(",", ".")
    } else {
      // US/UK: 1,234,567.50
      normalized = unsigned.replace(/,/g, "")
    }
  } else if (dots > 1) {
    // Multiple dots: 1.234.567
    normalized = unsigned.replace(/\./g, "")
  } else if (commas > 1) {
    // Multiple commas: 1,234,567
    normalized = unsigned.replace(/,/g, "")
  } else if (dots === 1) {
    // Single dot: 1.000 (thousands) vs 10.5 or 10.50 (decimal)
    const frac = unsigned.slice(lastDot + 1)
    normalized = frac.length === 3 ? unsigned.replace(".", "") : unsigned
  } else if (commas === 1) {
    // Single comma: 1,000 (thousands) vs 10,5 or 10,50 (decimal)
    const frac = unsigned.slice(lastComma + 1)
    normalized = frac.length === 3 ? unsigned.replace(",", "") : unsigned.replace(",", ".")
  }

  const n = Number(normalized)
  if (!Number.isFinite(n)) return 0
  return Math.round(negative ? -n : n)
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
}

function normText(v: string | null | undefined): string {
  return (v ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase()
    .trim()
}

function isCashMethod(method: string | null | undefined): boolean {
  const n = normText(method)
  if (!n) return false
  if (n.includes("chuyen khoan") || n.includes("ck") || n.includes("bank") || n.includes("the") || n.includes("card")) {
    return false
  }
  return n.includes("tien mat") || n === "tm" || n.includes("cash")
}

export interface CitTxInput {
  id: string
  direction: string
  name?: string | null
  merchant?: string | null
  merchantTaxCode?: string | null
  invoiceNumber?: string | null
  issuedAt?: string | null
  preTaxAmount: number
  vatAmount: number
  totalAmount: number
  fxRateDecimal?: string | null
  convertedTotalVnd?: number | null
  paymentMethod?: string | null
  categoryCode?: string | null
  complianceStatus?: string | null
  /** Debited VAS account codes posted for this transaction (used to avoid double-adding capitalized 15x/21x/24x into P&L B4). */
  debitAccounts?: string[]
}

export interface CitCategoryInput {
  code: string
  name: string
  taxDeductibleDefault: boolean
}

export interface CitCounterpartyInput {
  taxCode: string
  status: string
}

/**
 * Suggests Vietnam CIT SME preferential rate under CIT Law 67/2025/QH15:
 * - Annual revenue <= 3B VND: 15% (micro enterprise)
 * - 3B < Annual revenue <= 50B VND: 17% (small enterprise)
 * - Annual revenue > 50B VND: 20% (standard)
 */
export function suggestCitSmeRate(annualRevenueVnd: number): {
  ratePct: 15 | 17 | 20
  tier: "micro_15" | "small_17" | "standard_20"
  label: string
} {
  const rev = Math.max(0, Math.round(Number(annualRevenueVnd) || 0))
  if (rev <= 3_000_000_000) {
    return {
      ratePct: 15,
      tier: "micro_15",
      label: "DN siêu nhỏ (DT năm ≤ 3 tỷ — 15% theo Luật 67/2025/QH15)"
    }
  }
  if (rev <= 50_000_000_000) {
    return {
      ratePct: 17,
      tier: "small_17",
      label: "DN nhỏ (3 tỷ < DT năm ≤ 50 tỷ — 17% theo Luật 67/2025/QH15)"
    }
  }
  return {
    ratePct: 20,
    tier: "standard_20",
    label: "Thuế suất phổ thông (DT năm > 50 tỷ — 20%)"
  }
}

/**
 * Computes Vietnam Corporate Income Tax Finalization Return Form 03/TNDN
 * (TT 80/2021/TT-BTC, CIT Law 67/2025/QH15 SME 15%/17%/20% rates, Decree 91/2022 80% provisional check).
 * Automatically extracts non-deductible expense add-backs (Box [B4]) from ledger transactions.
 */
export function computeCitDeclaration03(params: {
  workspaceName: string
  workspaceTaxCode: string
  regime: AccountingRegime
  fiscalYear: number
  dateFrom?: string
  dateTo?: string
  financialStatements: FinancialStatementsReport
  transactions: CitTxInput[]
  categories: CitCategoryInput[]
  counterparties: CitCounterpartyInput[]
  citRatePct?: number
  priorLossCarryForwardVnd?: number
  provisionalCitPaidVnd?: number
  provisionalAutoFromLedgerVnd?: number
  manualUpwardAdjustmentVnd?: number
  manualDownwardAdjustmentVnd?: number
  nonCashThresholdOverrideVnd?: number
  provisionalUsesManualOverride?: boolean
  annualRevenueForSmeVnd?: number
}): CitDeclaration03Report {
  const year = params.fiscalYear || new Date().getFullYear()
  const periodFromDmy = params.dateFrom
    ? `${params.dateFrom.slice(8, 10)}/${params.dateFrom.slice(5, 7)}/${params.dateFrom.slice(0, 4)}`
    : `01/01/${year}`
  const periodToDmy = params.dateTo
    ? `${params.dateTo.slice(8, 10)}/${params.dateTo.slice(5, 7)}/${params.dateTo.slice(0, 4)}`
    : `31/12/${year}`
  const periodLabel = params.dateFrom || params.dateTo ? `${params.dateFrom ?? "..."} → ${params.dateTo ?? "..."}` : `Năm ${year}`

  const smeRevenueBasis =
    params.annualRevenueForSmeVnd !== undefined
      ? Math.max(0, Math.round(params.annualRevenueForSmeVnd))
      : Math.max(0, Math.round(params.financialStatements.incomeStatement.revenueNetVnd))
  const smeSuggestion = suggestCitSmeRate(smeRevenueBasis)

  const allowedRates = [15, 17, 20]
  const rawRate = params.citRatePct !== undefined ? Number(params.citRatePct) : smeSuggestion.ratePct
  const citRatePct = allowedRates.includes(rawRate) ? rawRate : rawRate > 0 && rawRate <= 50 ? rawRate : smeSuggestion.ratePct

  let smeRateMismatchWarning: string | null = null
  if (smeRevenueBasis > 0 && citRatePct !== smeSuggestion.ratePct) {
    if (citRatePct < smeSuggestion.ratePct) {
      smeRateMismatchWarning = `Cảnh báo Luật 67/2025/QH15: Doanh thu năm ${smeRevenueBasis.toLocaleString("vi-VN")} đ vượt trần áp dụng thuế suất ${citRatePct}%; mức phù hợp là ${smeSuggestion.ratePct}% (${smeSuggestion.label}).`
    } else {
      smeRateMismatchWarning = `Gợi ý tối ưu Luật 67/2025/QH15: Doanh thu năm ${smeRevenueBasis.toLocaleString("vi-VN")} đ đủ điều kiện thuế suất ưu đãi ${smeSuggestion.ratePct}% (${smeSuggestion.label}) thay vì ${citRatePct}%.`
    }
  }

  const catMap = new Map(params.categories.map((c) => [c.code, c]))
  const cpMap = new Map(params.counterparties.map((c) => [c.taxCode.trim(), c]))

  const nonDeductibleItems: CitNonDeductibleItem[] = []
  let b4Auto = 0
  let capitalizedNonCashExcludedCount = 0

  // Pre-aggregate same-day same-vendor cash input transactions below single-invoice threshold (Art. 26 Decree 181/2025)
  const sameDaySplitIds = new Map<string, { combinedTotal: number; count: number; threshold: number }>()
  const sameDayBuckets = new Map<string, Array<{ id: string; totalVnd: number; issuedAt: string; threshold: number }>>()
  for (const tx of params.transactions) {
    if (tx.direction !== "input" || !isCashMethod(tx.paymentMethod)) continue
    const fx = Number(tx.fxRateDecimal || "1") || 1
    const totalVnd =
      tx.convertedTotalVnd != null ? Math.round(Number(tx.convertedTotalVnd)) : Math.round(Number(tx.totalAmount || 0) * fx)
    const issued = (tx.issuedAt ?? "").trim()
    const threshold = resolveNonCashThresholdVnd(issued, params.nonCashThresholdOverrideVnd)
    if (totalVnd > 0 && totalVnd < threshold && isValidDocumentDate(issued)) {
      const vKey = (tx.merchantTaxCode ?? "").trim() || normText(tx.merchant)
      if (vKey) {
        const dayKey = `${issued}|${vKey}`
        const arr = sameDayBuckets.get(dayKey) ?? []
        arr.push({ id: tx.id, totalVnd, issuedAt: issued, threshold })
        sameDayBuckets.set(dayKey, arr)
      }
    }
  }
  for (const [, bucket] of sameDayBuckets) {
    if (bucket.length < 2) continue
    const threshold = bucket[0]!.threshold
    const combinedTotal = bucket.reduce((s, x) => s + x.totalVnd, 0)
    if (combinedTotal >= threshold) {
      for (const item of bucket) {
        sameDaySplitIds.set(item.id, { combinedTotal, count: bucket.length, threshold })
      }
    }
  }

  const isPurelyCapitalized = (debitAccounts?: string[]): boolean => {
    if (!debitAccounts || debitAccounts.length === 0) return false
    const nonVat = debitAccounts.map((a) => a.trim().toUpperCase()).filter((a) => a && !a.startsWith("133"))
    if (nonVat.length === 0) return false
    const hasExpense = nonVat.some((a) => a.startsWith("6") || a.startsWith("811") || a.startsWith("S2"))
    if (hasExpense) return false
    return nonVat.every((a) => a.startsWith("15") || a.startsWith("21") || a.startsWith("241") || a.startsWith("242"))
  }

  for (const tx of params.transactions) {
    if (tx.direction !== "input") continue
    const fx = Number(tx.fxRateDecimal || "1") || 1
    const preTax = Math.round(Number(tx.preTaxAmount || 0) * fx)
    const vat = Math.round(Number(tx.vatAmount || 0) * fx)
    const totalVnd =
      tx.convertedTotalVnd != null ? Math.round(Number(tx.convertedTotalVnd)) : Math.round(Number(tx.totalAmount || 0) * fx)
    if (preTax <= 0 && totalVnd <= 0) continue

    const reasons: string[] = []
    const cat = tx.categoryCode ? catMap.get(tx.categoryCode) : undefined
    if (cat && !cat.taxDeductibleDefault) {
      reasons.push(`Danh mục "${cat.name}" đánh dấu không được trừ TNDN`)
    }

    const threshold = resolveNonCashThresholdVnd(tx.issuedAt ?? "", params.nonCashThresholdOverrideVnd)
    if (totalVnd >= threshold && isCashMethod(tx.paymentMethod)) {
      reasons.push(`Chi tiền mặt ≥ ${threshold.toLocaleString("vi-VN")} đ (không có chứng từ TT không dùng tiền mặt)`)
    } else {
      const splitInfo = sameDaySplitIds.get(tx.id)
      if (splitInfo) {
        reasons.push(
          `Tách ${splitInfo.count} HĐ tiền mặt cùng ngày cùng NCC tổng ${splitInfo.combinedTotal.toLocaleString("vi-VN")} đ ≥ ${splitInfo.threshold.toLocaleString("vi-VN")} đ (Điều 26 NĐ 181/2025)`
        )
      }
    }

    const mst = (tx.merchantTaxCode ?? "").trim()
    const cp = mst ? cpMap.get(mst) : undefined
    if (cp && (cp.status === "closed" || cp.status === "inactive" || cp.status === "risk_flagged")) {
      reasons.push(`NCC MST ${mst} ở trạng thái rủi ro (${cp.status})`)
    }

    if (tx.complianceStatus === "error") {
      reasons.push("Hóa đơn có lỗi tuân thủ (chữ ký số / kiểm toán số học)")
    }

    if (reasons.length > 0) {
      // Do not add balance-sheet capitalized purchases (TK 15x/21x/241/242 with no 6xx/811 expense posting) into P&L B4
      if (isPurelyCapitalized(tx.debitAccounts)) {
        capitalizedNonCashExcludedCount += 1
        continue
      }
      const addBack = preTax > 0 ? preTax : totalVnd
      b4Auto += addBack
      nonDeductibleItems.push({
        transactionId: tx.id,
        issuedAt: tx.issuedAt ?? "",
        invoiceNumber: tx.invoiceNumber ?? "",
        merchant: tx.merchant || tx.name || "Chứng từ mua vào",
        merchantTaxCode: mst,
        preTaxAmountVnd: addBack,
        vatAmountVnd: vat,
        reasons
      })
    }
  }

  nonDeductibleItems.sort((a, b) => b.preTaxAmountVnd - a.preTaxAmountVnd)

  const a1 = Math.round(params.financialStatements.incomeStatement.profitBeforeTaxVnd)
  const b7Manual = Math.max(0, Math.round(Number(params.manualUpwardAdjustmentVnd ?? 0) || 0))
  const b1 = b4Auto + b7Manual
  const b8 = Math.max(0, Math.round(Number(params.manualDownwardAdjustmentVnd ?? 0) || 0))
  const b12 = b1 - b8
  const b13 = a1 + b12
  const c1 = b13
  const maxLossRequested = Math.max(0, Math.round(Number(params.priorLossCarryForwardVnd ?? 0) || 0))
  const c3a = c1 > 0 ? Math.min(c1, maxLossRequested) : 0
  const c4 = Math.max(0, c1 - c3a)
  const c6 = Math.round((c4 * citRatePct) / 100)
  const c10 = c6

  const eAuto = Math.max(0, Math.round(Number(params.provisionalAutoFromLedgerVnd ?? 0) || 0))
  const ePaid =
    params.provisionalCitPaidVnd !== undefined
      ? Math.max(0, Math.round(Number(params.provisionalCitPaidVnd) || 0))
      : eAuto
  const gRemaining = c10 - ePaid

  const required80Pct = Math.round(c10 * 0.8)
  const provisionalRatioPct = c10 > 0 ? Number(((ePaid / c10) * 100).toFixed(1)) : 100
  const shortfall80Pct = Math.max(0, required80Pct - ePaid)
  const compliant80PctRule = c10 <= 0 || shortfall80Pct === 0

  const rows: CitDeclaration03Report["rows"] = [
    {
      code: "A1",
      name: "Tổng lợi nhuận kế toán trước thuế thu nhập doanh nghiệp (B02-DN [50])",
      formula: "B02-DN [50]",
      amountVnd: a1,
      isSubtotal: true
    },
    {
      code: "B1",
      name: "Các khoản điều chỉnh tăng tổng lợi nhuận trước thuế",
      formula: "B4 + B7",
      amountVnd: b1,
      isSubtotal: true
    },
    {
      code: "B4",
      name: `Các khoản chi không được trừ khi xác định thu nhập chịu thuế (${nonDeductibleItems.length} chứng từ tự động phát hiện)`,
      formula: "Tiền mặt vượt ngưỡng / CP không được trừ / MST rủi ro",
      amountVnd: b4Auto
    },
    {
      code: "B7",
      name: "Các khoản điều chỉnh làm tăng lợi nhuận trước thuế khác (nhập tay)",
      formula: "Điều chỉnh thủ công",
      amountVnd: b7Manual
    },
    {
      code: "B8",
      name: "Các khoản điều chỉnh giảm tổng lợi nhuận trước thuế / Thu nhập miễn thuế",
      formula: "B9..B11",
      amountVnd: b8
    },
    {
      code: "B12",
      name: "Tổng thu nhập chịu thuế điều chỉnh ròng (B1 − B8)",
      formula: "B1 − B8",
      amountVnd: b12,
      isSubtotal: true
    },
    {
      code: "B13",
      name: "Tổng thu nhập chịu thuế chưa trừ chuyển lỗ (A1 + B12)",
      formula: "A1 + B12",
      amountVnd: b13
    },
    {
      code: "C1",
      name: "Thu nhập chịu thuế thu nhập doanh nghiệp",
      formula: "B13",
      amountVnd: c1,
      isSubtotal: true
    },
    {
      code: "C3a",
      name: "Lỗ từ các năm trước chuyển sang theo quy định",
      formula: "≤ max(0, C1)",
      amountVnd: c3a
    },
    {
      code: "C4",
      name: "Thu nhập tính thuế TNDN (C1 − C3a)",
      formula: "max(0, C1 − C3a)",
      amountVnd: c4,
      isSubtotal: true
    },
    {
      code: "C6",
      name: `Thuế TNDN tính theo thuế suất ${citRatePct}%`,
      formula: `C4 × ${citRatePct}%`,
      amountVnd: c6
    },
    {
      code: "C10",
      name: "Tổng số thuế TNDN phải nộp trong kỳ tính thuế",
      formula: "C6",
      amountVnd: c10,
      isTotal: true
    },
    {
      code: "E",
      name: "Số thuế TNDN đã tạm nộp trong năm (4 quý)",
      formula: "TK 3334 / Nhập tay",
      amountVnd: ePaid
    },
    {
      code: "G",
      name: gRemaining >= 0 ? "Số thuế TNDN còn phải nộp đến thời hạn quyết toán (C10 − E)" : "Số thuế TNDN nộp thừa (C10 − E)",
      formula: "C10 − E",
      amountVnd: gRemaining,
      isTotal: true
    }
  ]

  return {
    workspaceName: params.workspaceName,
    workspaceTaxCode: params.workspaceTaxCode,
    regime: params.regime,
    fiscalYear: year,
    periodFromDmy,
    periodToDmy,
    periodLabel,
    citRatePct,
    suggestedSmeCitRatePct: smeSuggestion.ratePct,
    suggestedSmeTierLabel: smeSuggestion.label,
    smeRateMismatchWarning,
    a1AccountingProfitBeforeTaxVnd: a1,
    b1TotalUpwardAdjustmentsVnd: b1,
    b4AutoNonDeductibleExpensesVnd: b4Auto,
    b7ManualUpwardAdjustmentsVnd: b7Manual,
    b8TotalDownwardAdjustmentsVnd: b8,
    b12NetTaxAdjustmentsVnd: b12,
    b13TaxableIncomeBeforeLossVnd: b13,
    c1TaxableIncomeVnd: c1,
    c3aPriorLossCarryForwardVnd: c3a,
    priorLossRequestedVnd: maxLossRequested,
    c4AssessableIncomeVnd: c4,
    c6CitPayableStandardVnd: c6,
    c10TotalCitPayableVnd: c10,
    eProvisionalCitPaidVnd: ePaid,
    eProvisionalAutoFromLedgerVnd: eAuto,
    provisionalUsesManualOverride: Boolean(params.provisionalUsesManualOverride),
    gRemainingCitPayableVnd: gRemaining,
    required80PctProvisionalVnd: required80Pct,
    provisionalRatioPct,
    shortfall80PctVnd: shortfall80Pct,
    compliant80PctRule,
    revenueNetVnd: params.financialStatements.incomeStatement.revenueNetVnd,
    citPostedIn821Vnd: params.financialStatements.incomeStatement.citPostedVnd,
    capitalizedNonCashExcludedCount,
    nonDeductibleItems,
    rows
  }
}

/**
 * Generates HTKK 5.x compatible XML for Vietnam CIT Finalization Form 03/TNDN (TT 80/2021/TT-BTC, maTKhai=892).
 */
export function renderHtkk03TndnXml(
  report: CitDeclaration03Report,
  opts: { address?: string | null; filedDate?: string } = {}
): string {
  const filedDate = opts.filedDate || new Date().toISOString().slice(0, 10)
  return `<?xml version="1.0" encoding="UTF-8"?>
<HSoThueDTu xmlns="http://kekhaithue.gdt.gov.vn/TKhaiThue" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <HSoKhaiThue id="ID_1">
    <TTinChung>
      <TTinDVu>
        <maDVu>T-TAX</maDVu>
        <tenDVu>T-Tax Vietnam AI Accounting</tenDVu>
        <pbanDVu>0.3.0</pbanDVu>
        <ttinNhaCCapDVu>T-Tax</ttinNhaCCapDVu>
      </TTinDVu>
      <TTinTKhaiThue>
        <TKhaiThue>
          <maTKhai>892</maTKhai>
          <tenTKhai>Tờ khai quyết toán thuế thu nhập doanh nghiệp (Mẫu số 03/TNDN)</tenTKhai>
          <moTaBMau>(Ban hành kèm theo Thông tư số 80/2021/TT-BTC)</moTaBMau>
          <pbanTKhaiXML>2.8.0</pbanTKhaiXML>
          <loaiTKhai>C</loaiTKhai>
          <soLan>0</soLan>
          <KyKKhaiThue>
            <kieuKy>Y</kieuKy>
            <kyKKhai>${report.fiscalYear}</kyKKhai>
            <kyKKhaiTuNgay>${escapeXml(report.periodFromDmy)}</kyKKhaiTuNgay>
            <kyKKhaiDenNgay>${escapeXml(report.periodToDmy)}</kyKKhaiDenNgay>
          </KyKKhaiThue>
          <ngayLapTKhai>${escapeXml(filedDate)}</ngayLapTKhai>
          <giaHan>false</giaHan>
          <nguoiKy>${escapeXml(report.workspaceName)}</nguoiKy>
          <ngayKy>${escapeXml(filedDate)}</ngayKy>
        </TKhaiThue>
        <NNT>
          <mst>${escapeXml(report.workspaceTaxCode)}</mst>
          <tenNNT>${escapeXml(report.workspaceName)}</tenNNT>
          <dchiNNT>${escapeXml(opts.address || "")}</dchiNNT>
        </NNT>
      </TTinTKhaiThue>
    </TTinChung>
    <CTieuTKhaiChinh>
      <a1>${report.a1AccountingProfitBeforeTaxVnd}</a1>
      <b1>${report.b1TotalUpwardAdjustmentsVnd}</b1>
      <b4>${report.b4AutoNonDeductibleExpensesVnd}</b4>
      <b7>${report.b7ManualUpwardAdjustmentsVnd}</b7>
      <b8>${report.b8TotalDownwardAdjustmentsVnd}</b8>
      <b12>${report.b12NetTaxAdjustmentsVnd}</b12>
      <b13>${report.b13TaxableIncomeBeforeLossVnd}</b13>
      <c1>${report.c1TaxableIncomeVnd}</c1>
      <c3a>${report.c3aPriorLossCarryForwardVnd}</c3a>
      <c4>${report.c4AssessableIncomeVnd}</c4>
      <thueSuat>${report.citRatePct}</thueSuat>
      <c6>${report.c6CitPayableStandardVnd}</c6>
      <c10>${report.c10TotalCitPayableVnd}</c10>
      <e>${report.eProvisionalCitPaidVnd}</e>
      <g>${report.gRemainingCitPayableVnd}</g>
    </CTieuTKhaiChinh>
  </HSoKhaiThue>
</HSoThueDTu>
`
}

export interface HkdTxInput {
  id: string
  direction: string
  totalAmount: number
  convertedTotalVnd?: number | null
  categoryCode?: string | null
  invoiceSymbol?: string | null
  name?: string | null
  issuedAt?: string | null
  sectorCode?: HkdTaxSectorCode | null
}

/**
 * Computes Vietnam Household Business Tax Return Form 01/CNKD + Appendix 01-2/BK-HĐKD
 * (TT 40/2021/TT-BTC, TT 88/2021/TT-BTC, Decree 70/2025 1B POS e-invoice threshold & 2026 500M exempt threshold).
 */
export function computeHkdDeclaration01Cnkd(params: {
  workspaceName: string
  workspaceTaxCode: string
  periodLabel: string
  taxPeriodType?: "monthly" | "quarterly"
  year?: number
  periodNumber?: number
  primarySector: HkdTaxSectorCode
  transactions: HkdTxInput[]
  ytdRevenueVnd?: number
  ytdPriorRevenueVnd?: number
  annualExemptThresholdVnd?: number
  cashRegisterThresholdVnd?: number
  sectorAccountTotals?: Partial<Record<HkdTaxSectorCode, { revenueVnd: number; count: number }>>
}): HkdDeclaration01CnkdReport {
  const now = new Date()
  const taxPeriodType = params.taxPeriodType ?? "quarterly"
  const year = params.year ?? now.getFullYear()
  const periodNumber =
    params.periodNumber ?? (taxPeriodType === "monthly" ? now.getMonth() + 1 : Math.floor(now.getMonth() / 3) + 1)
  const { periodFromDmy, periodToDmy } = computeTaxPeriodDmyBounds(taxPeriodType, year, periodNumber)
  const annualExemptThresholdVnd = Math.max(0, Math.round(params.annualExemptThresholdVnd ?? 500_000_000))
  const cashRegisterThresholdVnd = Math.max(0, Math.round(params.cashRegisterThresholdVnd ?? 1_000_000_000))

  const boxMap: Record<HkdTaxSectorCode, "[28]" | "[29]" | "[30]" | "[31]"> = {
    pp: "[28]",
    dv: "[29]",
    sx: "[30]",
    khac: "[31]"
  }

  const revBySector = new Map<HkdTaxSectorCode, { revenueVnd: number; invoiceCount: number }>()
  for (const s of HKD_TAX_SECTORS) {
    revBySector.set(s.code, { revenueVnd: 0, invoiceCount: 0 })
  }

  let revenueInvoiceCount = 0
  let expenseInvoiceCount = 0
  let cashRegisterInvoiceCount = 0
  let materialsVnd = 0
  let laborVnd = 0
  let utilitiesRentVnd = 0
  let otherExpenseVnd = 0

  const useAccountBreakdown =
    params.sectorAccountTotals &&
    Object.values(params.sectorAccountTotals).some((v) => (v?.revenueVnd ?? 0) > 0)

  if (useAccountBreakdown && params.sectorAccountTotals) {
    for (const s of HKD_TAX_SECTORS) {
      const entry = params.sectorAccountTotals[s.code]
      if (entry && entry.revenueVnd > 0) {
        revBySector.set(s.code, {
          revenueVnd: Math.round(entry.revenueVnd),
          invoiceCount: entry.count
        })
      }
    }
  }

  for (const tx of params.transactions) {
    const amt = Math.round(Number(tx.convertedTotalVnd ?? tx.totalAmount ?? 0))
    if (tx.direction === "output") {
      revenueInvoiceCount += 1
      const sym = (tx.invoiceSymbol ?? "").trim().toUpperCase().replace(/\s+/g, "")
      if (/^[1-6]?[CK]\d{2}M[A-Z]{2}$/.test(sym)) {
        cashRegisterInvoiceCount += 1
      }
      if (!useAccountBreakdown) {
        const sec: HkdTaxSectorCode = tx.sectorCode ?? params.primarySector
        const slot = revBySector.get(sec) ?? { revenueVnd: 0, invoiceCount: 0 }
        slot.revenueVnd += amt
        slot.invoiceCount += 1
        revBySector.set(sec, slot)
      }
    } else {
      expenseInvoiceCount += 1
      const cat = normText(tx.categoryCode)
      const nm = normText(tx.name)
      if (cat.includes("goods") || cat.includes("inventory") || cat.includes("material") || nm.includes("nguyen lieu") || nm.includes("hang hoa")) {
        materialsVnd += amt
      } else if (cat.includes("salary") || cat.includes("payroll") || cat.includes("labor") || nm.includes("luong") || nm.includes("nhan cong")) {
        laborVnd += amt
      } else if (
        cat.includes("rent") ||
        cat.includes("utilit") ||
        cat.includes("telecom") ||
        cat.includes("office") ||
        nm.includes("dien") ||
        nm.includes("nuoc") ||
        nm.includes("mat bang") ||
        nm.includes("internet")
      ) {
        utilitiesRentVnd += amt
      } else {
        otherExpenseVnd += amt
      }
    }
  }

  const totalRevenueVnd = HKD_TAX_SECTORS.reduce((s, sec) => s + (revBySector.get(sec.code)?.revenueVnd ?? 0), 0)
  const explicitPrior =
    params.ytdPriorRevenueVnd !== undefined ? Math.max(0, Math.round(params.ytdPriorRevenueVnd)) : undefined
  const minYtdFromPrior = totalRevenueVnd + (explicitPrior ?? 0)
  const ytdRevenueVnd = Math.max(
    minYtdFromPrior,
    Math.round(params.ytdRevenueVnd ?? minYtdFromPrior)
  )
  const ytdPriorRevenueVnd =
    explicitPrior !== undefined ? explicitPrior : Math.max(0, ytdRevenueVnd - totalRevenueVnd)
  const belowExemptThreshold = annualExemptThresholdVnd > 0 && ytdRevenueVnd <= annualExemptThresholdVnd

  // Luật 149/2025/QH15:
  // 1) If ytdRevenueVnd <= annualExemptThresholdVnd (500M): BOTH VAT (GTGT) and PIT (TNCN) = 0!
  // 2) If ytdRevenueVnd > annualExemptThresholdVnd (500M):
  //    - VAT (GTGT) is calculated on TOTAL revenue (full period revenue × sector VAT rate).
  //    - PIT (TNCN) is calculated ONLY on the EXCESS revenue above 500M, allocated proportionally across sectors.
  const remainingAnnualExemptVnd = belowExemptThreshold
    ? totalRevenueVnd
    : annualExemptThresholdVnd > 0
      ? Math.min(totalRevenueVnd, Math.max(0, annualExemptThresholdVnd - ytdPriorRevenueVnd))
      : 0
  const periodPitTaxableRevenueVnd = belowExemptThreshold ? 0 : Math.max(0, totalRevenueVnd - remainingAnnualExemptVnd)
  const periodPitExemptDeductionVnd = Math.max(0, totalRevenueVnd - periodPitTaxableRevenueVnd)

  // Proportional largest-remainder allocation of periodPitTaxableRevenueVnd across active sectors
  const pitTaxableBySector = new Map<HkdTaxSectorCode, number>()
  if (!belowExemptThreshold && totalRevenueVnd > 0 && periodPitTaxableRevenueVnd > 0) {
    const rawShares = HKD_TAX_SECTORS.map((sec) => {
      const rev = revBySector.get(sec.code)?.revenueVnd ?? 0
      const exact = (rev * periodPitTaxableRevenueVnd) / totalRevenueVnd
      const floored = Math.floor(exact)
      return { code: sec.code, floored, frac: exact - floored, rev }
    })
    let remainder = periodPitTaxableRevenueVnd - rawShares.reduce((s, r) => s + r.floored, 0)
    const sorted = [...rawShares].sort((a, b) => b.frac - a.frac || b.rev - a.rev)
    for (const item of sorted) {
      if (remainder <= 0) break
      if (item.rev > 0) {
        item.floored += 1
        remainder -= 1
      }
    }
    for (const item of rawShares) {
      pitTaxableBySector.set(item.code, item.floored)
    }
  } else {
    for (const sec of HKD_TAX_SECTORS) pitTaxableBySector.set(sec.code, 0)
  }

  const sectors: HkdSectorBreakdownRow[] = HKD_TAX_SECTORS.map((sec) => {
    const slot = revBySector.get(sec.code) ?? { revenueVnd: 0, invoiceCount: 0 }
    const pitTaxableRevenueVnd = pitTaxableBySector.get(sec.code) ?? 0
    const pitExemptDeductionVnd = Math.max(0, slot.revenueVnd - pitTaxableRevenueVnd)
    const vatTaxVnd = belowExemptThreshold ? 0 : Math.round((slot.revenueVnd * sec.vatRatePct) / 100)
    const pitTaxVnd = belowExemptThreshold ? 0 : Math.round((pitTaxableRevenueVnd * sec.pitRatePct) / 100)
    return {
      sectorCode: sec.code,
      boxCode: boxMap[sec.code],
      label: sec.label,
      accountCode: sec.accountCode,
      revenueVnd: slot.revenueVnd,
      pitExemptDeductionVnd,
      pitTaxableRevenueVnd,
      vatRatePct: sec.vatRatePct,
      pitRatePct: sec.pitRatePct,
      vatTaxVnd,
      pitTaxVnd,
      totalTaxVnd: vatTaxVnd + pitTaxVnd,
      invoiceCount: slot.invoiceCount
    }
  })

  const totalVatTaxVnd = sectors.reduce((s, r) => s + r.vatTaxVnd, 0)
  const totalPitTaxVnd = sectors.reduce((s, r) => s + r.pitTaxVnd, 0)
  const totalTaxPayableVnd = totalVatTaxVnd + totalPitTaxVnd
  const totalExpenseVnd = materialsVnd + laborVnd + utilitiesRentVnd + otherExpenseVnd

  const exemptProgressPct =
    annualExemptThresholdVnd > 0 ? Number(Math.min(999, (ytdRevenueVnd / annualExemptThresholdVnd) * 100).toFixed(1)) : 0
  const cashRegisterRequired = cashRegisterThresholdVnd > 0 && ytdRevenueVnd >= cashRegisterThresholdVnd
  const cashRegisterProgressPct =
    cashRegisterThresholdVnd > 0 ? Number(Math.min(999, (ytdRevenueVnd / cashRegisterThresholdVnd) * 100).toFixed(1)) : 0
  const statutoryNote = belowExemptThreshold
    ? `Miễn thuế GTGT & TNCN (= 0 đ) theo Luật 149/2025/QH15 vì doanh thu lũy kế năm (${ytdRevenueVnd.toLocaleString("vi-VN")} đ) ≤ ngưỡng ${annualExemptThresholdVnd.toLocaleString("vi-VN")} đ.`
    : `Áp dụng Luật 149/2025/QH15: Thuế GTGT tính trên toàn bộ doanh thu (${totalRevenueVnd.toLocaleString("vi-VN")} đ); Thuế TNCN chỉ tính trên phần doanh thu vượt ngưỡng miễn trừ (${periodPitTaxableRevenueVnd.toLocaleString("vi-VN")} đ, đã trừ ${periodPitExemptDeductionVnd.toLocaleString("vi-VN")} đ).`

  return {
    workspaceName: params.workspaceName,
    workspaceTaxCode: params.workspaceTaxCode,
    periodLabel: params.periodLabel,
    taxPeriodType,
    year,
    periodNumber,
    periodFromDmy,
    periodToDmy,
    primarySector: params.primarySector,
    sectors,
    totalRevenueVnd,
    totalVatTaxVnd,
    totalPitTaxVnd,
    totalTaxPayableVnd,
    ytdRevenueVnd,
    ytdPriorRevenueVnd,
    periodPitExemptDeductionVnd,
    periodPitTaxableRevenueVnd,
    annualExemptThresholdVnd,
    belowExemptThreshold,
    exemptProgressPct,
    cashRegisterThresholdVnd,
    cashRegisterRequired,
    cashRegisterProgressPct,
    statutoryNote,
    expenseBreakdown: {
      materialsVnd,
      laborVnd,
      utilitiesRentVnd,
      otherExpenseVnd,
      totalExpenseVnd
    },
    netOperatingMarginVnd: totalRevenueVnd - totalExpenseVnd,
    revenueInvoiceCount,
    expenseInvoiceCount,
    cashRegisterInvoiceCount
  }
}

/**
 * Generates HTKK 5.x compatible XML for Vietnam Household Business Tax Return Form 01/CNKD (TT 40/2021, maTKhai=473)
 * with embedded Appendix 01-2/BK-HĐKD operating expense summary.
 */
export function renderHtkk01CnkdXml(
  report: HkdDeclaration01CnkdReport,
  opts: { address?: string | null; filedDate?: string } = {}
): string {
  const filedDate = opts.filedDate || new Date().toISOString().slice(0, 10)
  const kyKKhai =
    report.taxPeriodType === "monthly"
      ? `${String(report.periodNumber).padStart(2, "0")}/${report.year}`
      : `Q${report.periodNumber}/${report.year}`
  const kieuKy = report.taxPeriodType === "monthly" ? "M" : "Q"
  const byCode = new Map(report.sectors.map((s) => [s.sectorCode, s]))
  const pp = byCode.get("pp")
  const dv = byCode.get("dv")
  const sx = byCode.get("sx")
  const khac = byCode.get("khac")

  return `<?xml version="1.0" encoding="UTF-8"?>
<HSoThueDTu xmlns="http://kekhaithue.gdt.gov.vn/TKhaiThue" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <HSoKhaiThue id="ID_1">
    <TTinChung>
      <TTinDVu>
        <maDVu>T-TAX</maDVu>
        <tenDVu>T-Tax Vietnam AI Accounting</tenDVu>
        <pbanDVu>0.3.0</pbanDVu>
        <ttinNhaCCapDVu>T-Tax</ttinNhaCCapDVu>
      </TTinDVu>
      <TTinTKhaiThue>
        <TKhaiThue>
          <maTKhai>473</maTKhai>
          <tenTKhai>Tờ khai thuế đối với hộ kinh doanh, cá nhân kinh doanh (Mẫu số 01/CNKD)</tenTKhai>
          <moTaBMau>(Ban hành kèm theo Thông tư số 40/2021/TT-BTC)</moTaBMau>
          <pbanTKhaiXML>2.4.0</pbanTKhaiXML>
          <loaiTKhai>C</loaiTKhai>
          <soLan>0</soLan>
          <KyKKhaiThue>
            <kieuKy>${kieuKy}</kieuKy>
            <kyKKhai>${escapeXml(kyKKhai)}</kyKKhai>
            <kyKKhaiTuNgay>${escapeXml(report.periodFromDmy)}</kyKKhaiTuNgay>
            <kyKKhaiDenNgay>${escapeXml(report.periodToDmy)}</kyKKhaiDenNgay>
          </KyKKhaiThue>
          <ngayLapTKhai>${escapeXml(filedDate)}</ngayLapTKhai>
          <giaHan>false</giaHan>
          <nguoiKy>${escapeXml(report.workspaceName)}</nguoiKy>
          <ngayKy>${escapeXml(filedDate)}</ngayKy>
        </TKhaiThue>
        <NNT>
          <mst>${escapeXml(report.workspaceTaxCode)}</mst>
          <tenNNT>${escapeXml(report.workspaceName)}</tenNNT>
          <dchiNNT>${escapeXml(opts.address || "")}</dchiNNT>
        </NNT>
      </TTinTKhaiThue>
    </TTinChung>
    <CTieuTKhaiChinh>
      <ct28_DoanhThu>${pp?.revenueVnd ?? 0}</ct28_DoanhThu>
      <ct28_DoanhThuTinhTNCN>${pp?.pitTaxableRevenueVnd ?? 0}</ct28_DoanhThuTinhTNCN>
      <ct28_ThueGTGT>${pp?.vatTaxVnd ?? 0}</ct28_ThueGTGT>
      <ct28_ThueTNCN>${pp?.pitTaxVnd ?? 0}</ct28_ThueTNCN>
      <ct29_DoanhThu>${dv?.revenueVnd ?? 0}</ct29_DoanhThu>
      <ct29_DoanhThuTinhTNCN>${dv?.pitTaxableRevenueVnd ?? 0}</ct29_DoanhThuTinhTNCN>
      <ct29_ThueGTGT>${dv?.vatTaxVnd ?? 0}</ct29_ThueGTGT>
      <ct29_ThueTNCN>${dv?.pitTaxVnd ?? 0}</ct29_ThueTNCN>
      <ct30_DoanhThu>${sx?.revenueVnd ?? 0}</ct30_DoanhThu>
      <ct30_DoanhThuTinhTNCN>${sx?.pitTaxableRevenueVnd ?? 0}</ct30_DoanhThuTinhTNCN>
      <ct30_ThueGTGT>${sx?.vatTaxVnd ?? 0}</ct30_ThueGTGT>
      <ct30_ThueTNCN>${sx?.pitTaxVnd ?? 0}</ct30_ThueTNCN>
      <ct31_DoanhThu>${khac?.revenueVnd ?? 0}</ct31_DoanhThu>
      <ct31_DoanhThuTinhTNCN>${khac?.pitTaxableRevenueVnd ?? 0}</ct31_DoanhThuTinhTNCN>
      <ct31_ThueGTGT>${khac?.vatTaxVnd ?? 0}</ct31_ThueGTGT>
      <ct31_ThueTNCN>${khac?.pitTaxVnd ?? 0}</ct31_ThueTNCN>
      <ct32_TongDoanhThu>${report.totalRevenueVnd}</ct32_TongDoanhThu>
      <ct32_DoanhThuMienTruTNCN>${report.periodPitExemptDeductionVnd ?? 0}</ct32_DoanhThuMienTruTNCN>
      <ct32_TongDoanhThuTinhTNCN>${report.periodPitTaxableRevenueVnd ?? 0}</ct32_TongDoanhThuTinhTNCN>
      <ct32_TongThueGTGT>${report.totalVatTaxVnd}</ct32_TongThueGTGT>
      <ct32_TongThueTNCN>${report.totalPitTaxVnd}</ct32_TongThueTNCN>
    </CTieuTKhaiChinh>
    <PLuc>
      <PLuc_01_2_BK_HDKD>
        <chiPhiVatLieu>${report.expenseBreakdown.materialsVnd}</chiPhiVatLieu>
        <chiPhiNhanCong>${report.expenseBreakdown.laborVnd}</chiPhiNhanCong>
        <chiPhiDienNuocMatBang>${report.expenseBreakdown.utilitiesRentVnd}</chiPhiDienNuocMatBang>
        <chiPhiKhac>${report.expenseBreakdown.otherExpenseVnd}</chiPhiKhac>
        <tongChiPhi>${report.expenseBreakdown.totalExpenseVnd}</tongChiPhi>
      </PLuc_01_2_BK_HDKD>
    </PLuc>
  </HSoKhaiThue>
</HSoThueDTu>
`
}

// ============================================================================
// GDT E-Invoice Portal <-> Ledger 3-Way Reconciliation (Bizzi / MISA Killer)
// ============================================================================

const GDT_STATUS_LABELS: Record<number, string> = {
  1: "Hóa đơn mới",
  2: "Hóa đơn thay thế",
  3: "Hóa đơn điều chỉnh",
  4: "Hóa đơn đã bị thay thế",
  5: "Hóa đơn đã bị điều chỉnh",
  6: "Hóa đơn đã bị hủy"
}

function normalizeSymbolForMatch(templateCode: string | number | null | undefined, symbol: string | null | undefined): string {
  const s = String(symbol ?? "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "")
  if (!s) return ""
  const tmpl = String(templateCode ?? "").trim()
  if (tmpl && s.startsWith(tmpl) && s.length === tmpl.length + 6) {
    return s.slice(tmpl.length)
  }
  if (/^[1-6][CK]\d{2}[A-Z]{3}$/.test(s)) {
    return s.slice(1)
  }
  return s
}

function normalizeInvoiceNumberForMatch(raw: string | number | null | undefined): string {
  const s = String(raw ?? "").trim()
  if (!s) return ""
  const stripped = s.replace(/^0+/, "")
  return stripped || "0"
}

function formatGdtSymbol(templateCode: string | number | null | undefined, symbol: string | null | undefined): string {
  const s = String(symbol ?? "").trim().toUpperCase().replace(/\s+/g, "")
  const tmpl = String(templateCode ?? "").trim()
  if (!s) return tmpl
  if (tmpl && s.startsWith(tmpl) && /^[1-6][CK]\d{2}[A-Z]{3}$/.test(s)) {
    return s
  }
  return `${tmpl}${s}`.trim()
}

function normalizeIsoDate(raw: string | null | undefined): string {
  const s = String(raw ?? "").trim()
  if (!s) return ""
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10)
  const dmy = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/)
  if (dmy) {
    return `${dmy[3]}-${dmy[2]!.padStart(2, "0")}-${dmy[1]!.padStart(2, "0")}`
  }
  return s.slice(0, 10)
}

function parseMoneyVal(raw: unknown): number {
  return parseVietnamMoney(raw)
}

function mapGdtStatusTextToCode(raw: string): number {
  const n = normText(raw)
  if (!n) return 1
  if (/^[1-6]$/.test(n)) return Number(n)
  if (n.includes("bi huy") || n.includes("da huy")) return 6
  if (n.includes("bi thay the")) return 4
  if (n.includes("bi dieu chinh")) return 5
  if (n.includes("thay the")) return 2
  if (n.includes("dieu chinh")) return 3
  return 1
}

/**
 * Parses an Excel (.xlsx) or CSV export downloaded from hoadondientu.gdt.gov.vn
 * into GdtInvoiceSummary records for offline 3-way reconciliation against T-Tax ledger.
 */
export async function parseGdtPortalExportBuffer(
  filename: string,
  buffer: Buffer
): Promise<GdtInvoiceSummary[]> {
  const rows: string[][] = []
  if (filename.toLowerCase().endsWith(".xlsx") || filename.toLowerCase().endsWith(".xls")) {
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(buffer as never)
    const sheet = wb.worksheets[0]
    if (!sheet) return []
    const colCount = sheet.columnCount
    sheet.eachRow((row) => {
      const vals = extractExcelRowCells(row, colCount)
      if (vals.some(Boolean)) rows.push(vals)
    })
  } else {
    const text = buffer.toString("utf8").replace(/^\uFEFF/, "")
    await new Promise<void>((resolve, reject) => {
      const stream = parseCsvString({ headers: false, trim: true, ignoreEmpty: true })
        .on("error", reject)
        .on("data", (row: string[]) => rows.push(row))
        .on("end", () => resolve())
      stream.write(text)
      stream.end()
    })
  }

  let headerIdx = -1
  for (let i = 0; i < Math.min(rows.length, 30); i++) {
    const joined = normText(rows[i]!.join(" "))
    if (
      (joined.includes("so hoa don") || joined.includes("so hd") || joined.includes("shdon")) &&
      (joined.includes("ky hieu") || joined.includes("mst") || joined.includes("ma so thue"))
    ) {
      headerIdx = i
      break
    }
  }
  if (headerIdx < 0 || headerIdx >= rows.length - 1) return []

  const headers = rows[headerIdx]!.map((h) => normText(h))
  // Pattern-priority search so specific headers ("ky hieu hoa don", "trang thai hoa don") beat broad fallbacks ("ky hieu", "trang thai")
  const findCol = (pats: string[], exclude: Set<number> = new Set()): number => {
    for (const p of pats) {
      const idx = headers.findIndex((h, i) => !exclude.has(i) && h.includes(p))
      if (idx >= 0) return idx
    }
    return -1
  }

  const tmplCol = findCol(["ky hieu mau so", "mau so hoa don", "mau so", "khmshdon"])
  const excludeTmpl = tmplCol >= 0 ? new Set([tmplCol]) : new Set<number>()
  const symCol = findCol(["ky hieu hoa don", "ky hieu hd", "khhdon", "ky hieu"], excludeTmpl)
  const numCol = findCol(["so hoa don", "so hd", "shdon"])
  const dateCol = findCol(["ngay lap", "ngay hoa don", "ngay hd", "tdlap"])
  const sellerMstCol = findCol(["mst nguoi ban", "ma so thue nguoi ban", "nbmst"])
  const sellerNameCol = findCol(["ten nguoi ban", "don vi ban", "nbten"])
  const buyerMstCol = findCol(["mst nguoi mua", "ma so thue nguoi mua", "nmmst"])
  const buyerNameCol = findCol(["ten nguoi mua", "don vi mua", "nmten"])
  const genericMstCol = findCol(["ma so thue", "mst"])
  const genericNameCol = findCol(["ten don vi", "doi tac", "nha cung cap", "khach hang"])
  const preTaxCol = findCol(["tong tien chua thue", "tien chua thue", "truoc thue", "tgtcthue", "doanh so chua thue"])
  const vatCol = findCol(["tong tien thue", "tien thue", "thue gtgt", "tgtthue"])
  const totalCol = findCol(["tong tien thanh toan", "tong thanh toan", "tong cong", "tgtttbso"])
  const statusCol = findCol(["trang thai hoa don", "tthai", "trang thai"])

  if (numCol < 0) return []

  const results: GdtInvoiceSummary[] = []
  for (let i = headerIdx + 1; i < rows.length; i++) {
    const r = rows[i]!
    const shdonRaw = (r[numCol] ?? "").trim()
    if (!shdonRaw || /tong|cong/i.test(normText(shdonRaw))) continue
    const shdonNum = Number(shdonRaw.replace(/\D/g, ""))
    if (!Number.isFinite(shdonNum) || shdonNum <= 0) continue

    const nbmst = (r[sellerMstCol >= 0 ? sellerMstCol : genericMstCol] ?? "").trim()
    const nbten = (r[sellerNameCol >= 0 ? sellerNameCol : genericNameCol] ?? "").trim()
    const nmmst = buyerMstCol >= 0 ? (r[buyerMstCol] ?? "").trim() : undefined
    const nmten = buyerNameCol >= 0 ? (r[buyerNameCol] ?? "").trim() : undefined
    const khmshdon = Number((r[tmplCol] ?? "1").replace(/\D/g, "")) || 1
    const khhdon = symCol >= 0 ? (r[symCol] ?? "").trim() : ""
    const tdlap = dateCol >= 0 ? normalizeIsoDate(r[dateCol]) : ""
    const tgtcthue = preTaxCol >= 0 ? parseMoneyVal(r[preTaxCol]) : 0
    const tgtthue = vatCol >= 0 ? parseMoneyVal(r[vatCol]) : 0
    const tgtttbso = totalCol >= 0 ? parseMoneyVal(r[totalCol]) : tgtcthue + tgtthue
    const tthai = statusCol >= 0 ? mapGdtStatusTextToCode(r[statusCol] ?? "") : 1

    results.push({
      id: `gdt-file-${i}-${nbmst}-${shdonRaw}`,
      nbmst,
      khmshdon,
      khhdon,
      shdon: shdonNum,
      tdlap,
      nbten,
      nmten,
      nmmst,
      tgtcthue,
      tgtthue,
      tgtttbso,
      tthai,
      ttxly: 5
    })
  }
  return results
}

export interface LedgerInvoiceForReconcile {
  id: string
  direction: string
  merchant?: string | null
  merchantTaxCode?: string | null
  invoiceSymbol?: string | null
  invoiceNumber?: string | null
  issuedAt?: string | null
  preTaxAmount: number
  vatAmount: number
  totalAmount: number
  fxRateDecimal?: string | null
  convertedTotalVnd?: number | null
}

/**
 * Reconciles Vietnam GDT E-Invoice Portal records against local T-Tax ledger transactions.
 * Two-pass 1-to-1 matching prevents double-matching or cross-symbol hijacking and supports B2C output invoices & FX conversion.
 */
export function reconcileGdtInvoicesWithLedger(params: {
  direction: TransactionDirection
  source: "gdt_portal" | "gdt_file"
  gdtInvoices: GdtInvoiceSummary[]
  ledgerTransactions: LedgerInvoiceForReconcile[]
}): GdtReconciliationReport {
  const dir = params.direction
  const ledgerFiltered = params.ledgerTransactions.filter(
    (t) => t.direction === dir && Boolean((t.invoiceNumber ?? "").trim())
  )

  const makeKey = (mst: string, sym: string, num: string) =>
    `${mst.trim()}|${sym}|${normalizeInvoiceNumberForMatch(num)}`

  const ledgerByStrictKey = new Map<string, LedgerInvoiceForReconcile[]>()
  const ledgerByLooseKey = new Map<string, LedgerInvoiceForReconcile[]>()
  for (const tx of ledgerFiltered) {
    const mst = (tx.merchantTaxCode ?? "").trim()
    const sym = normalizeSymbolForMatch(undefined, tx.invoiceSymbol)
    const strictKey = makeKey(mst, sym, tx.invoiceNumber ?? "")
    const looseKey = `${mst}|${normalizeInvoiceNumberForMatch(tx.invoiceNumber)}`
    const strictList = ledgerByStrictKey.get(strictKey) ?? []
    strictList.push(tx)
    ledgerByStrictKey.set(strictKey, strictList)
    const looseList = ledgerByLooseKey.get(looseKey) ?? []
    looseList.push(tx)
    ledgerByLooseKey.set(looseKey, looseList)
  }

  const matchedLedgerIds = new Set<string>()
  const pickUnmatched = (
    list: LedgerInvoiceForReconcile[] | undefined,
    allowSymbolMismatch: boolean,
    gdtSym: string
  ): LedgerInvoiceForReconcile | undefined => {
    if (!list) return undefined
    for (const candidate of list) {
      if (matchedLedgerIds.has(candidate.id)) continue
      if (!allowSymbolMismatch) return candidate
      const candSym = normalizeSymbolForMatch(undefined, candidate.invoiceSymbol)
      // Allow loose fallback only if at least one side lacks a symbol
      if (!gdtSym || !candSym || gdtSym === candSym) return candidate
    }
    return undefined
  }

  // Pass 1: exact (MST + symbol + invoiceNumber) match first so loose fallback can never hijack an exact match
  const matchedPair = new Map<number, LedgerInvoiceForReconcile>()
  const prepared = params.gdtInvoices.map((g, idx) => {
    const cpTaxCode = (dir === "input" ? g.nbmst : g.nmmst ?? "").trim()
    const cpName = (dir === "input" ? g.nbten : g.nmten || g.nbten || "").trim()
    const normSym = normalizeSymbolForMatch(g.khmshdon, g.khhdon)
    const invNoStr = String(g.shdon ?? "").trim()
    const strictKey = makeKey(cpTaxCode, normSym, invNoStr)
    const looseKey = `${cpTaxCode}|${normalizeInvoiceNumberForMatch(invNoStr)}`
    return { g, idx, cpTaxCode, cpName, normSym, invNoStr, strictKey, looseKey }
  })

  for (const p of prepared) {
    const exact = pickUnmatched(ledgerByStrictKey.get(p.strictKey), false, p.normSym)
    if (exact) {
      matchedLedgerIds.add(exact.id)
      matchedPair.set(p.idx, exact)
    }
  }

  // Pass 2: loose fallback ONLY when one side has no symbol (e.g. legacy manual entry missing invoiceSymbol)
  for (const p of prepared) {
    if (matchedPair.has(p.idx)) continue
    const loose = pickUnmatched(ledgerByLooseKey.get(p.looseKey), true, p.normSym)
    if (loose) {
      matchedLedgerIds.add(loose.id)
      matchedPair.set(p.idx, loose)
    }
  }

  const items: GdtReconciliationItem[] = []
  const ledgerAmountsVnd = (tx: LedgerInvoiceForReconcile) => {
    const fx = Number(tx.fxRateDecimal || "1") || 1
    const pre = Math.round(Number(tx.preTaxAmount ?? 0) * fx)
    const vat = Math.round(Number(tx.vatAmount ?? 0) * fx)
    const tot =
      tx.convertedTotalVnd != null ? Math.round(Number(tx.convertedTotalVnd)) : Math.round(Number(tx.totalAmount ?? pre + vat) * fx)
    return { pre, vat, tot }
  }

  for (const p of prepared) {
    const { g, idx, cpTaxCode, cpName, invNoStr, strictKey } = p
    const ledger = matchedPair.get(idx)

    const gdtPre = Math.round(Number(g.tgtcthue ?? 0))
    const gdtVat = Math.round(Number(g.tgtthue ?? 0))
    const gdtTot = Math.round(Number(g.tgtttbso ?? gdtPre + gdtVat))
    const statusLabel = GDT_STATUS_LABELS[g.tthai] ?? `Trạng thái ${g.tthai}`
    const isRiskGdtStatus = g.tthai === 4 || g.tthai === 5 || g.tthai === 6
    const issuedDate = normalizeIsoDate(g.tdlap)
    const displaySymbol = formatGdtSymbol(g.khmshdon, g.khhdon)

    if (!ledger) {
      items.push({
        key: strictKey,
        status: "missing_in_ledger",
        direction: dir,
        taxCode: cpTaxCode,
        counterpartyName: cpName || cpTaxCode || "Đối tác GDT",
        symbol: displaySymbol,
        invoiceNumber: invNoStr,
        issuedDate,
        gdtPreTaxVnd: gdtPre,
        gdtVatVnd: gdtVat,
        gdtTotalVnd: gdtTot,
        gdtTthai: g.tthai,
        gdtStatusLabel: statusLabel,
        diffTotalVnd: gdtTot,
        diffVatVnd: gdtVat,
        note: isRiskGdtStatus
          ? `Có trên Cổng Thuế (${statusLabel}) nhưng chưa có trên sổ T-Tax.`
          : dir === "input"
            ? "Có trên Cổng Thuế nhưng chưa hạch toán vào sổ — nguy cơ bỏ sót khấu trừ VAT & chi phí."
            : "Có trên Cổng Thuế nhưng chưa ghi nhận doanh thu trên sổ — cần bổ sung tránh kê khai thiếu."
      })
      continue
    }

    const { pre: lPre, vat: lVat, tot: lTot } = ledgerAmountsVnd(ledger)
    const diffTot = gdtTot - lTot
    const diffVat = gdtVat - lVat

    if (isRiskGdtStatus) {
      items.push({
        key: strictKey,
        status: "status_alert",
        direction: dir,
        taxCode: cpTaxCode,
        counterpartyName: cpName || ledger.merchant || cpTaxCode,
        symbol: displaySymbol,
        invoiceNumber: ledger.invoiceNumber || invNoStr,
        issuedDate: issuedDate || (ledger.issuedAt ?? ""),
        gdtPreTaxVnd: gdtPre,
        gdtVatVnd: gdtVat,
        gdtTotalVnd: gdtTot,
        gdtTthai: g.tthai,
        gdtStatusLabel: statusLabel,
        ledgerTransactionId: ledger.id,
        ledgerPreTaxVnd: lPre,
        ledgerVatVnd: lVat,
        ledgerTotalVnd: lTot,
        diffTotalVnd: diffTot,
        diffVatVnd: diffVat,
        note: `CẢNH BÁO: Hóa đơn đang ghi sổ nhưng trên Cổng Thuế ở trạng thái "${statusLabel}" — cần rà soát loại bỏ hoặc cập nhật hóa đơn thay thế/điều chỉnh.`
      })
    } else if (Math.abs(diffTot) > 1 || Math.abs(diffVat) > 1) {
      items.push({
        key: strictKey,
        status: "amount_mismatch",
        direction: dir,
        taxCode: cpTaxCode,
        counterpartyName: cpName || ledger.merchant || cpTaxCode,
        symbol: displaySymbol,
        invoiceNumber: ledger.invoiceNumber || invNoStr,
        issuedDate: issuedDate || (ledger.issuedAt ?? ""),
        gdtPreTaxVnd: gdtPre,
        gdtVatVnd: gdtVat,
        gdtTotalVnd: gdtTot,
        gdtTthai: g.tthai,
        gdtStatusLabel: statusLabel,
        ledgerTransactionId: ledger.id,
        ledgerPreTaxVnd: lPre,
        ledgerVatVnd: lVat,
        ledgerTotalVnd: lTot,
        diffTotalVnd: diffTot,
        diffVatVnd: diffVat,
        note: `Lệch số liệu GDT vs Sổ cái: Tổng lệch ${diffTot.toLocaleString("vi-VN")} đ, VAT lệch ${diffVat.toLocaleString("vi-VN")} đ.`
      })
    } else {
      items.push({
        key: strictKey,
        status: "matched",
        direction: dir,
        taxCode: cpTaxCode,
        counterpartyName: cpName || ledger.merchant || cpTaxCode,
        symbol: displaySymbol,
        invoiceNumber: ledger.invoiceNumber || invNoStr,
        issuedDate: issuedDate || (ledger.issuedAt ?? ""),
        gdtPreTaxVnd: gdtPre,
        gdtVatVnd: gdtVat,
        gdtTotalVnd: gdtTot,
        gdtTthai: g.tthai,
        gdtStatusLabel: statusLabel,
        ledgerTransactionId: ledger.id,
        ledgerPreTaxVnd: lPre,
        ledgerVatVnd: lVat,
        ledgerTotalVnd: lTot,
        diffTotalVnd: 0,
        diffVatVnd: 0,
        note: "Khớp hoàn toàn giữa Cổng HĐĐT Tổng cục Thuế và Sổ cái T-Tax."
      })
    }
  }

  for (const tx of ledgerFiltered) {
    if (matchedLedgerIds.has(tx.id)) continue
    const { pre: lPre, vat: lVat, tot: lTot } = ledgerAmountsVnd(tx)
    const mst = (tx.merchantTaxCode ?? "").trim()
    const sym = normalizeSymbolForMatch(undefined, tx.invoiceSymbol)
    items.push({
      key: makeKey(mst, sym, tx.invoiceNumber ?? ""),
      status: "missing_in_gdt",
      direction: dir,
      taxCode: mst,
      counterpartyName: tx.merchant || mst || "Đối tác trên sổ",
      symbol: tx.invoiceSymbol ?? "",
      invoiceNumber: tx.invoiceNumber ?? "",
      issuedDate: tx.issuedAt ?? "",
      ledgerTransactionId: tx.id,
      ledgerPreTaxVnd: lPre,
      ledgerVatVnd: lVat,
      ledgerTotalVnd: lTot,
      diffTotalVnd: -lTot,
      diffVatVnd: -lVat,
      note: "Có trong sổ T-Tax nhưng không tìm thấy trong danh sách Cổng Thuế — kiểm tra ngày lập, số hóa đơn, hoặc xác minh tính hợp pháp của hóa đơn."
    })
  }

  const order: Record<GdtReconciliationItem["status"], number> = {
    status_alert: 0,
    amount_mismatch: 1,
    missing_in_ledger: 2,
    missing_in_gdt: 3,
    matched: 4
  }
  items.sort((a, b) => order[a.status] - order[b.status] || (b.issuedDate || "").localeCompare(a.issuedDate || ""))

  const matched = items.filter((i) => i.status === "matched").length
  const statusAlert = items.filter((i) => i.status === "status_alert").length
  const amountMismatch = items.filter((i) => i.status === "amount_mismatch").length
  const missingInLedger = items.filter((i) => i.status === "missing_in_ledger").length
  const missingInGdt = items.filter((i) => i.status === "missing_in_gdt").length
  const missingInLedgerVatVnd = items
    .filter((i) => i.status === "missing_in_ledger")
    .reduce((s, i) => s + (i.gdtVatVnd ?? 0), 0)
  const missingInLedgerTotalVnd = items
    .filter((i) => i.status === "missing_in_ledger")
    .reduce((s, i) => s + (i.gdtTotalVnd ?? 0), 0)
  const riskVatVnd = items
    .filter((i) => i.status === "status_alert" || i.status === "missing_in_gdt" || i.status === "amount_mismatch")
    .reduce((s, i) => s + Math.abs(i.status === "amount_mismatch" ? i.diffVatVnd : (i.ledgerVatVnd ?? 0)), 0)

  return {
    reconciledAt: new Date().toISOString(),
    direction: dir,
    source: params.source,
    gdtCount: params.gdtInvoices.length,
    ledgerCount: ledgerFiltered.length,
    summary: {
      matched,
      statusAlert,
      amountMismatch,
      missingInLedger,
      missingInGdt,
      missingInLedgerVatVnd,
      missingInLedgerTotalVnd,
      riskVatVnd
    },
    items
  }
}

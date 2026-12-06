import ExcelJS from "exceljs"
import { parse as parseCsvString } from "@fast-csv/parse"
import { differenceInCalendarDays, parseISO } from "date-fns"
import type { BankRowIntent } from "../types.js"
import { extractExcelRowCells, parseVietnamMoney } from "./tax-declarations.js"

export interface ParsedBankRow {
  txDate: string
  refNo?: string
  description: string
  debitAmount: number // Money out
  creditAmount: number // Money in
  balanceAmount?: number
}

export interface TransactionCandidate {
  id: string
  merchant?: string | null
  merchantTaxCode?: string | null
  invoiceNumber?: string | null
  direction: "input" | "output"
  totalAmount: number
  issuedAt?: string | null
  paymentStatus?: string | null
}

export interface BankMatchSuggestion {
  bankRowIndex: number
  transactionId: string
  batchTransactionIds?: string[]
  confidence: number
  reason: string
}

/**
 * Classifies common Vietnam bank statement line narratives (VCB, TCB, MB, BIDV, ACB, VPB, TPB)
 * into accounting quick-post intents.
 */
export function classifyBankRowIntent(row: Pick<ParsedBankRow, "description" | "debitAmount" | "creditAmount">): BankRowIntent {
  const d = row.description
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toUpperCase()

  if (row.debitAmount > 0) {
    if (/(PHI CHUYEN|PHI QL|PHI QUAN LY|PHI DUY TRI|SMS BANKING|PHI DICH VU|CHARGE|SERVICE FEE|VAT PHI|THU PHI)/.test(d)) {
      return { kind: "bank_fee", label: "Phí ngân hàng", suggestedCounterAccount: "6425" }
    }
    if (/(THUE TNDN|TAM NOP TNDN|QUYET TOAN TNDN)/.test(d)) {
      return { kind: "tax_payment", label: "Nộp thuế TNDN (TK 3334)", suggestedCounterAccount: "3334" }
    }
    if (/(THUE TNCN|KH?AU TRU TNCN)/.test(d)) {
      return { kind: "tax_payment", label: "Nộp thuế TNCN (TK 3335)", suggestedCounterAccount: "3335" }
    }
    if (/(MON BAI|LE PHI MON BAI)/.test(d)) {
      return { kind: "tax_payment", label: "Lệ phí môn bài (TK 3338)", suggestedCounterAccount: "3338" }
    }
    if (/(NOP THUE|NSNN|KHO BAC|KBNN|THUE GTGT)/.test(d)) {
      return { kind: "tax_payment", label: "Nộp thuế GTGT / NSNN (TK 3331)", suggestedCounterAccount: "3331" }
    }
    if (/(BHXH|BAO HIEM XA HOI|BHYT|BHTN)/.test(d)) {
      return { kind: "payroll", label: "Nộp BHXH / BHYT (TK 3383)", suggestedCounterAccount: "3383" }
    }
    if (/(CHI LUONG|TRA LUONG|PAYROLL|SALARY)/.test(d)) {
      return { kind: "payroll", label: "Chi lương nhân viên (TK 334)", suggestedCounterAccount: "334" }
    }
    if (/(RUT TIEN MAT|RUT QUY|CASH WITHDRAW)/.test(d)) {
      return { kind: "cash_transfer", label: "Rút tiền mặt về quỹ", suggestedCounterAccount: "1111" }
    }
  }
  if (row.creditAmount > 0) {
    if (/(TRA LAI|LAI TIEN GUI|INTEREST|LAI NHAP GOC)/.test(d)) {
      return { kind: "interest", label: "Lãi tiền gửi NH", suggestedCounterAccount: "515" }
    }
    if (/(NOP TIEN MAT|GUI TIEN MAT|CASH DEPOSIT)/.test(d)) {
      return { kind: "cash_transfer", label: "Nộp tiền mặt vào NH", suggestedCounterAccount: "1111" }
    }
  }
  return { kind: "other", label: "Giao dịch đối tác" }
}

function normalizeDateCell(raw: string): string {
  const s = raw.trim()
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10)
  const dmy = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/)
  if (dmy) {
    return `${dmy[3]}-${dmy[2]!.padStart(2, "0")}-${dmy[1]!.padStart(2, "0")}`
  }
  return s
}

function parseMoneyCell(raw: unknown): number {
  return Math.abs(parseVietnamMoney(raw))
}

function detectColumn(headers: string[], candidates: string[]): number {
  const normalized = headers.map((h) => h.toLowerCase().trim())
  for (const c of candidates) {
    const idx = normalized.findIndex((h) => h.includes(c))
    if (idx >= 0) return idx
  }
  return -1
}

export async function parseBankStatementBuffer(
  filename: string,
  buffer: Buffer
): Promise<ParsedBankRow[]> {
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

  // Locate header row (handles bank banners at top of VCB/TCB/MB exports)
  let headerIdx = -1
  for (let i = 0; i < Math.min(rows.length, 25); i++) {
    const joined = rows[i]!.join(" ").toLowerCase()
    if (
      (joined.includes("ngày") || joined.includes("date")) &&
      (joined.includes("nội dung") || joined.includes("diễn giải") || joined.includes("description") || joined.includes("debit") || joined.includes("nợ"))
    ) {
      headerIdx = i
      break
    }
  }
  if (headerIdx < 0 || headerIdx >= rows.length - 1) return []

  const headers = rows[headerIdx]!
  const dateCol = detectColumn(headers, ["ngày giao dịch", "ngày hiệu lực", "tx date", "date", "ngày"])
  const refCol = detectColumn(headers, ["số tham chiếu", "mã gd", "ref", "doc no", "số ct"])
  const descCol = detectColumn(headers, ["nội dung", "diễn giải", "description", "details", "remark"])
  const debitCol = detectColumn(headers, ["ghi nợ", "phát sinh nợ", "tiền ra", "debit", "rút tiền"])
  const creditCol = detectColumn(headers, ["ghi có", "phát sinh có", "tiền vào", "credit", "nộp tiền"])
  const amountCol = detectColumn(headers, ["số tiền", "amount"])
  const balCol = detectColumn(headers, ["số dư", "balance"])

  if (dateCol < 0 || descCol < 0) return []

  const parsed: ParsedBankRow[] = []
  for (let i = headerIdx + 1; i < rows.length; i++) {
    const r = rows[i]!
    const dateVal = normalizeDateCell(r[dateCol] ?? "")
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateVal)) continue

    let debitAmount = debitCol >= 0 ? parseMoneyCell(r[debitCol]) : 0
    let creditAmount = creditCol >= 0 ? parseMoneyCell(r[creditCol]) : 0

    if (debitCol < 0 && creditCol < 0 && amountCol >= 0) {
      const raw = String(r[amountCol] ?? "").trim()
      const num = parseMoneyCell(raw)
      if (raw.startsWith("-")) debitAmount = num
      else creditAmount = num
    }

    if (debitAmount === 0 && creditAmount === 0) continue

    parsed.push({
      txDate: dateVal,
      refNo: refCol >= 0 ? r[refCol] || undefined : undefined,
      description: r[descCol] ?? "",
      debitAmount,
      creditAmount,
      balanceAmount: balCol >= 0 ? parseMoneyCell(r[balCol]) : undefined
    })
  }

  return parsed
}

/**
 * 3-Way Match: Matches bank statement movements against invoices/transactions
 * using amount tolerance, date proximity (+/- 10 days), and invoice number / MST / merchant tokens.
 */
export function matchBankRowsToTransactions(
  bankRows: ParsedBankRow[],
  transactions: TransactionCandidate[]
): BankMatchSuggestion[] {
  const suggestions: BankMatchSuggestion[] = []
  const usedTxIds = new Set<string>()

  for (let idx = 0; idx < bankRows.length; idx++) {
    const row = bankRows[idx]!
    const descUpper = row.description.toUpperCase()
    let best: BankMatchSuggestion | undefined

    for (const tx of transactions) {
      if (usedTxIds.has(tx.id)) continue
      const expectedDirectionMatch =
        (tx.direction === "input" && row.debitAmount > 0) ||
        (tx.direction === "output" && row.creditAmount > 0)
      if (!expectedDirectionMatch) continue

      const bankAmt = tx.direction === "input" ? row.debitAmount : row.creditAmount
      const amtDiff = Math.abs(bankAmt - tx.totalAmount)
      // Allow small bank fee difference up to 55,000 VND
      if (amtDiff > 55_000) continue

      let score = amtDiff === 0 ? 0.65 : 0.4
      const reasons: string[] = [amtDiff === 0 ? "Khớp chính xác số tiền" : `Lệch ${amtDiff.toLocaleString("vi-VN")}₫`]

      if (tx.invoiceNumber && tx.invoiceNumber.length >= 3) {
        const cleanInv = tx.invoiceNumber.replace(/^0+/, "")
        if (descUpper.includes(tx.invoiceNumber.toUpperCase()) || (cleanInv.length >= 3 && descUpper.includes(cleanInv))) {
          score += 0.25
          reasons.push(`Khớp số HĐ ${tx.invoiceNumber}`)
        }
      }

      if (tx.merchantTaxCode && descUpper.includes(tx.merchantTaxCode.toUpperCase())) {
        score += 0.2
        reasons.push(`Khớp MST ${tx.merchantTaxCode}`)
      }

      if (tx.issuedAt) {
        try {
          const days = Math.abs(differenceInCalendarDays(parseISO(row.txDate), parseISO(tx.issuedAt)))
          if (days <= 3) score += 0.1
          else if (days <= 14) score += 0.05
          else score -= 0.15
        } catch {
          // Ignore date parse failure
        }
      }

      if (score >= 0.6 && (!best || score > best.confidence)) {
        best = {
          bankRowIndex: idx,
          transactionId: tx.id,
          confidence: Number(Math.min(1, score).toFixed(2)),
          reason: reasons.join(" · ")
        }
      }
    }

    if (best) {
      usedTxIds.add(best.transactionId)
      suggestions.push(best)
      continue
    }

    // 1-to-N batch payment detection: 1 bank movement paying 2..4 invoices of same vendor/direction summing to exact amount
    const isDebit = row.debitAmount > 0
    const bankAmt = isDebit ? row.debitAmount : row.creditAmount
    const targetDir: "input" | "output" = isDebit ? "input" : "output"
    if (bankAmt > 0) {
      const byVendor = new Map<string, TransactionCandidate[]>()
      for (const tx of transactions) {
        if (usedTxIds.has(tx.id) || tx.direction !== targetDir || tx.totalAmount <= 0 || tx.totalAmount >= bankAmt) continue
        const vKey = (tx.merchantTaxCode || tx.merchant || "").trim().toUpperCase()
        if (!vKey) continue
        const arr = byVendor.get(vKey) ?? []
        arr.push(tx)
        byVendor.set(vKey, arr)
      }
      let bestBatch: { ids: string[]; vendor: string; diff: number; confidence: number } | null = null
      const dateProximity = (issuedAt?: string | null) => {
        if (!issuedAt) return 365
        try {
          return Math.abs(differenceInCalendarDays(parseISO(row.txDate), parseISO(issuedAt)))
        } catch {
          return 365
        }
      }
      for (const [vendor, group] of byVendor) {
        if (group.length < 2) continue
        const candidates = [...group].sort((a, b) => dateProximity(a.issuedAt) - dateProximity(b.issuedAt)).slice(0, 12)
        const hasVendorToken =
          vendor.length >= 4 && descUpper.includes(vendor.slice(0, Math.min(10, vendor.length)))
        // Check pairs and triples summing to bankAmt within 10,000 VND tolerance
        let vendorHit: { ids: string[]; diff: number } | null = null
        outer: for (let i = 0; i < candidates.length; i++) {
          for (let j = i + 1; j < candidates.length; j++) {
            const sum2 = candidates[i]!.totalAmount + candidates[j]!.totalAmount
            if (Math.abs(sum2 - bankAmt) <= 10_000) {
              vendorHit = { ids: [candidates[i]!.id, candidates[j]!.id], diff: Math.abs(sum2 - bankAmt) }
              break outer
            }
            for (let k = j + 1; k < candidates.length; k++) {
              const sum3 = sum2 + candidates[k]!.totalAmount
              if (Math.abs(sum3 - bankAmt) <= 10_000) {
                vendorHit = {
                  ids: [candidates[i]!.id, candidates[j]!.id, candidates[k]!.id],
                  diff: Math.abs(sum3 - bankAmt)
                }
                break outer
              }
            }
          }
        }
        if (vendorHit) {
          const conf = Number(Math.min(0.95, (vendorHit.diff === 0 ? 0.82 : 0.72) + (hasVendorToken ? 0.1 : 0)).toFixed(2))
          if (!bestBatch || conf > bestBatch.confidence || (conf === bestBatch.confidence && vendorHit.diff < bestBatch.diff)) {
            bestBatch = { ids: vendorHit.ids, vendor, diff: vendorHit.diff, confidence: conf }
          }
        }
      }
      if (bestBatch) {
        const orderIdx = new Map(transactions.map((t, i) => [t.id, i]))
        const orderedIds = [...bestBatch.ids].sort((a, b) => (orderIdx.get(a) ?? 0) - (orderIdx.get(b) ?? 0))
        for (const id of orderedIds) usedTxIds.add(id)
        suggestions.push({
          bankRowIndex: idx,
          transactionId: orderedIds[0]!,
          batchTransactionIds: orderedIds,
          confidence: bestBatch.confidence,
          reason: `Thanh toán gộp ${orderedIds.length} hóa đơn cùng đối tác (${bestBatch.diff === 0 ? "khớp chính xác" : `lệch ${bestBatch.diff.toLocaleString("vi-VN")}₫`})`
        })
      }
    }
  }

  return suggestions
}

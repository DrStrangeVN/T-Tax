import type {
  AccountingRegime,
  FinancialStatementRow,
  FinancialStatementsReport,
  TrialBalanceRow,
  VatDeclaration01Report
} from "../types.js"
import { resolveNonCashThresholdVnd } from "./non-cash-threshold.js"

function sumCreditNet(rows: TrialBalanceRow[], prefixes: string[]): number {
  return rows
    .filter((r) => prefixes.some((p) => r.code === p || r.code.startsWith(p)))
    .reduce((sum, r) => sum + (r.periodCredit - r.periodDebit), 0)
}

function sumDebitNet(rows: TrialBalanceRow[], prefixes: string[]): number {
  return rows
    .filter((r) => prefixes.some((p) => r.code === p || r.code.startsWith(p)))
    .reduce((sum, r) => sum + (r.periodDebit - r.periodCredit), 0)
}

function closingNetDebit(r: TrialBalanceRow): number {
  return r.closingDebit - r.closingCredit
}

function closingNetCredit(r: TrialBalanceRow): number {
  return r.closingCredit - r.closingDebit
}

function matchesPrefix(code: string, prefixes: string[]): boolean {
  return prefixes.some((p) => code === p || code.startsWith(p))
}

function computeIncomeStatementTotals(regime: AccountingRegime, plRows: TrialBalanceRow[]) {
  if (regime === "HKD_2026") {
    const rev = sumCreditNet(plRows, ["S1-DT"])
    const exp = sumDebitNet(plRows, ["S2-CP"])
    const pbt = rev - exp
    return {
      grossRevenue: rev,
      deductions: 0,
      netRevenue: rev,
      cogs: 0,
      grossProfit: rev,
      finIncome: 0,
      finExpense: 0,
      sellingExpense: 0,
      adminExpense: exp,
      operatingProfit: pbt,
      otherIncome: 0,
      otherExpense: 0,
      otherProfit: 0,
      profitBeforeTax: pbt,
      citPosted: 0,
      citEstimated: 0,
      netProfit: pbt
    }
  }

  const grossRevenue = sumCreditNet(plRows, ["511"])
  const deductions = sumDebitNet(plRows, ["521"])
  const netRevenue = grossRevenue - deductions
  const cogs = sumDebitNet(plRows, ["632"])
  const grossProfit = netRevenue - cogs
  const finIncome = sumCreditNet(plRows, ["515"])
  const finExpense = sumDebitNet(plRows, ["635"])

  let sellingExpense = 0
  let adminExpense = 0
  if (regime === "TT133_2016") {
    sellingExpense = sumDebitNet(plRows, ["6421", "641"])
    adminExpense = plRows
      .filter((r) => (r.code === "642" || r.code.startsWith("642")) && !r.code.startsWith("6421"))
      .reduce((s, r) => s + (r.periodDebit - r.periodCredit), 0)
  } else {
    sellingExpense = sumDebitNet(plRows, ["641"])
    adminExpense = sumDebitNet(plRows, ["642"])
  }

  const operatingProfit = grossProfit + finIncome - finExpense - sellingExpense - adminExpense
  const otherIncome = sumCreditNet(plRows, ["711"])
  const otherExpense = sumDebitNet(plRows, ["811"])
  const otherProfit = otherIncome - otherExpense
  const profitBeforeTax = operatingProfit + otherProfit
  const citPosted = sumDebitNet(plRows, ["821"])
  const citEstimated = citPosted > 0 ? citPosted : profitBeforeTax > 0 ? Math.round(profitBeforeTax * 0.2) : 0
  const netProfit = profitBeforeTax - citPosted

  return {
    grossRevenue,
    deductions,
    netRevenue,
    cogs,
    grossProfit,
    finIncome,
    finExpense,
    sellingExpense,
    adminExpense,
    operatingProfit,
    otherIncome,
    otherExpense,
    otherProfit,
    profitBeforeTax,
    citPosted,
    citEstimated,
    netProfit
  }
}

/**
 * Computes VAS Financial Statements (B02-DN Income Statement + B01-DN Balance Sheet)
 * supporting TT 99/2025, TT 200/2014, TT 133/2016, and HKD 2026.
 *
 * Uses `plTrialBalance` (excluding period_closing 911 entries) for B02-DN so P&L figures remain
 * accurate even after posting 911 closing entries, and uses full `trialBalance` for B01-DN while
 * folding unclosed P&L balances into Retained Earnings (TK 421) so Assets === Liabilities + Equity.
 */
export function computeFinancialStatements(params: {
  regime: AccountingRegime
  trialBalance: TrialBalanceRow[]
  plTrialBalance?: TrialBalanceRow[]
  priorPlTrialBalance?: TrialBalanceRow[]
  dateFrom?: string
  dateTo?: string
}): FinancialStatementsReport {
  const { regime, trialBalance } = params
  const plSource = params.plTrialBalance ?? trialBalance
  const cur = computeIncomeStatementTotals(regime, plSource)
  const prev = params.priorPlTrialBalance ? computeIncomeStatementTotals(regime, params.priorPlTrialBalance) : null

  const isTt133 = regime === "TT133_2016"
  const isHkd = regime === "HKD_2026"
  const b02FormCode = isHkd ? "S1/S2-HKD" : isTt133 ? "B02-DNN" : "B02-DN"
  const b01FormCode = isHkd ? "S4-HKD" : isTt133 ? "B01a-DNN" : regime === "TT99_2025" ? "B01-DN (TT99)" : "B01-DN"

  const plRows: FinancialStatementRow[] = isHkd
    ? [
        { code: "01", name: "Tổng doanh thu bán hàng hóa, dịch vụ (S1-HKD)", accountHint: "S1-DT-*", amountVnd: cur.grossRevenue, priorAmountVnd: prev?.grossRevenue ?? null, isSubtotal: true },
        { code: "02", name: "Tổng chi phí sản xuất kinh doanh (S2-HKD)", accountHint: "S2-CP-*", amountVnd: cur.adminExpense, priorAmountVnd: prev?.adminExpense ?? null },
        { code: "03", name: "Chênh lệch Thu − Chi (Lợi nhuận tạm tính)", amountVnd: cur.netProfit, priorAmountVnd: prev?.netProfit ?? null, isTotal: true }
      ]
    : [
        { code: "01", name: "Doanh thu bán hàng và cung cấp dịch vụ", accountHint: "511", amountVnd: cur.grossRevenue, priorAmountVnd: prev?.grossRevenue ?? null },
        { code: "02", name: "Các khoản giảm trừ doanh thu", accountHint: "521", amountVnd: cur.deductions, priorAmountVnd: prev?.deductions ?? null, indent: 1 },
        { code: "10", name: "Doanh thu thuần về bán hàng và cung cấp dịch vụ", amountVnd: cur.netRevenue, priorAmountVnd: prev?.netRevenue ?? null, isSubtotal: true },
        { code: "11", name: "Giá vốn hàng bán", accountHint: "632", amountVnd: cur.cogs, priorAmountVnd: prev?.cogs ?? null },
        { code: "20", name: "Lợi nhuận gộp về bán hàng và cung cấp dịch vụ", amountVnd: cur.grossProfit, priorAmountVnd: prev?.grossProfit ?? null, isSubtotal: true },
        { code: "21", name: "Doanh thu hoạt động tài chính", accountHint: "515", amountVnd: cur.finIncome, priorAmountVnd: prev?.finIncome ?? null },
        { code: "22", name: "Chi phí tài chính", accountHint: "635", amountVnd: cur.finExpense, priorAmountVnd: prev?.finExpense ?? null },
        { code: "25", name: "Chi phí bán hàng", accountHint: isTt133 ? "6421" : "641", amountVnd: cur.sellingExpense, priorAmountVnd: prev?.sellingExpense ?? null },
        { code: "26", name: "Chi phí quản lý doanh nghiệp", accountHint: isTt133 ? "6422" : "642", amountVnd: cur.adminExpense, priorAmountVnd: prev?.adminExpense ?? null },
        { code: "30", name: "Lợi nhuận thuần từ hoạt động kinh doanh", amountVnd: cur.operatingProfit, priorAmountVnd: prev?.operatingProfit ?? null, isSubtotal: true },
        { code: "31", name: "Thu nhập khác", accountHint: "711", amountVnd: cur.otherIncome, priorAmountVnd: prev?.otherIncome ?? null },
        { code: "32", name: "Chi phí khác", accountHint: "811", amountVnd: cur.otherExpense, priorAmountVnd: prev?.otherExpense ?? null },
        { code: "40", name: "Lợi nhuận khác", amountVnd: cur.otherProfit, priorAmountVnd: prev?.otherProfit ?? null, isSubtotal: true },
        { code: "50", name: "Tổng lợi nhuận kế toán trước thuế", amountVnd: cur.profitBeforeTax, priorAmountVnd: prev?.profitBeforeTax ?? null, isSubtotal: true },
        { code: "51", name: "Chi phí thuế TNDN hiện hành (đã ghi sổ TK 821)", accountHint: "821", amountVnd: cur.citPosted, priorAmountVnd: prev?.citPosted ?? null },
        { code: "60", name: "Lợi nhuận sau thuế thu nhập doanh nghiệp", amountVnd: cur.netProfit, priorAmountVnd: prev?.netProfit ?? null, isTotal: true }
      ]

  const grossMarginPct = cur.netRevenue > 0 ? Number(((cur.grossProfit / cur.netRevenue) * 100).toFixed(1)) : null
  const netMarginPct = cur.netRevenue > 0 ? Number(((cur.netProfit / cur.netRevenue) * 100).toFixed(1)) : null

  // --- B01-DN Balance Sheet from full closing trial balance ---
  let cashVnd = 0
  let arCustomerVnd = 0
  let prepayVendorVnd = 0
  let vatDeductibleVnd = 0
  let otherReceivablesVnd = 0
  let inventoryVnd = 0
  let fixedAssetsCostVnd = 0
  let accDepreciationVnd = 0
  let prepaidExpenseVnd = 0
  let otherAssetsVnd = 0

  let apVendorVnd = 0
  let customerAdvancesVnd = 0
  let taxPayableVnd = 0
  let payrollPayableVnd = 0
  let otherLiabilitiesVnd = 0
  let ownerCapitalVnd = 0
  let retainedEarningsPostedVnd = 0
  let otherEquityVnd = 0
  let unclosedPeriodProfitVnd = 0

  for (const row of trialBalance) {
    const code = row.code
    const drNet = closingNetDebit(row)
    const crNet = closingNetCredit(row)
    if (drNet === 0 && crNet === 0) continue

    if (isHkd) {
      if (matchesPrefix(code, ["S4-TM", "S4-NH"])) {
        cashVnd += drNet
      } else if (matchesPrefix(code, ["S1-DT", "S2-CP"])) {
        unclosedPeriodProfitVnd += crNet
      } else if (drNet > 0) {
        otherAssetsVnd += drNet
      } else {
        otherLiabilitiesVnd += crNet
      }
      continue
    }

    // Unclosed P&L accounts (classes 5, 6, 7, 8, 9) fold into current undistributed profit so B01 stays balanced
    if (/^[56789]/.test(code)) {
      unclosedPeriodProfitVnd += crNet
      continue
    }

    if (matchesPrefix(code, ["111", "112"])) {
      cashVnd += drNet
    } else if (matchesPrefix(code, ["131"])) {
      if (drNet >= 0) arCustomerVnd += drNet
      else customerAdvancesVnd += crNet
    } else if (matchesPrefix(code, ["133"])) {
      vatDeductibleVnd += drNet
    } else if (matchesPrefix(code, ["138", "141"])) {
      if (drNet >= 0) otherReceivablesVnd += drNet
      else otherLiabilitiesVnd += crNet
    } else if (matchesPrefix(code, ["151", "152", "153", "154", "155", "156", "157"])) {
      inventoryVnd += drNet
    } else if (matchesPrefix(code, ["211", "212", "213", "215"])) {
      fixedAssetsCostVnd += drNet
    } else if (matchesPrefix(code, ["214"])) {
      // Contra-asset: credit balance reduces fixed asset carrying value
      accDepreciationVnd -= crNet
    } else if (matchesPrefix(code, ["229"])) {
      // Contra-asset provision
      otherAssetsVnd -= crNet
    } else if (matchesPrefix(code, ["242"])) {
      prepaidExpenseVnd += drNet
    } else if (matchesPrefix(code, ["331"])) {
      if (crNet >= 0) apVendorVnd += crNet
      else prepayVendorVnd += drNet
    } else if (matchesPrefix(code, ["333"])) {
      if (crNet >= 0) taxPayableVnd += crNet
      else otherReceivablesVnd += drNet
    } else if (matchesPrefix(code, ["334"])) {
      if (crNet >= 0) payrollPayableVnd += crNet
      else otherReceivablesVnd += drNet
    } else if (matchesPrefix(code, ["3"])) {
      if (crNet >= 0) otherLiabilitiesVnd += crNet
      else otherAssetsVnd += drNet
    } else if (matchesPrefix(code, ["411"])) {
      ownerCapitalVnd += crNet
    } else if (matchesPrefix(code, ["421"])) {
      retainedEarningsPostedVnd += crNet
    } else if (matchesPrefix(code, ["4"])) {
      otherEquityVnd += crNet
    } else if (matchesPrefix(code, ["1", "2"])) {
      otherAssetsVnd += drNet
    } else if (drNet > 0) {
      otherAssetsVnd += drNet
    } else {
      otherLiabilitiesVnd += crNet
    }
  }

  const fixedAssetsNetVnd = fixedAssetsCostVnd + accDepreciationVnd
  const shortTermAssetsVnd = cashVnd + arCustomerVnd + prepayVendorVnd + vatDeductibleVnd + otherReceivablesVnd + inventoryVnd
  const longTermAssetsVnd = fixedAssetsNetVnd + prepaidExpenseVnd + otherAssetsVnd
  const totalAssetsVnd = shortTermAssetsVnd + longTermAssetsVnd

  const totalLiabilitiesVnd = apVendorVnd + customerAdvancesVnd + taxPayableVnd + payrollPayableVnd + otherLiabilitiesVnd
  const retainedTotalVnd = retainedEarningsPostedVnd + unclosedPeriodProfitVnd
  const totalEquityVnd = ownerCapitalVnd + retainedTotalVnd + otherEquityVnd
  const totalLiabilitiesAndEquityVnd = totalLiabilitiesVnd + totalEquityVnd
  const diffVnd = totalAssetsVnd - totalLiabilitiesAndEquityVnd

  const assetRows: FinancialStatementRow[] = [
    { code: "100", name: "A. TÀI SẢN NGẮN HẠN", amountVnd: shortTermAssetsVnd, isSubtotal: true },
    { code: "110", name: "Tiền và các khoản tương đương tiền", accountHint: isHkd ? "S4-TM, S4-NH" : "111, 112", amountVnd: cashVnd, indent: 1 },
    { code: "131", name: "Phải thu ngắn hạn của khách hàng", accountHint: "131 (Dư Nợ)", amountVnd: arCustomerVnd, indent: 1 },
    { code: "132", name: "Trả trước cho người bán", accountHint: "331 (Dư Nợ)", amountVnd: prepayVendorVnd, indent: 1 },
    { code: "136", name: "Phải thu khác & Tạm ứng", accountHint: "138, 141", amountVnd: otherReceivablesVnd, indent: 1 },
    { code: "140", name: "Hàng tồn kho", accountHint: "152, 153, 156", amountVnd: inventoryVnd, indent: 1 },
    { code: "152", name: "Thuế GTGT được khấu trừ", accountHint: "133", amountVnd: vatDeductibleVnd, indent: 1 },
    { code: "200", name: "B. TÀI SẢN DÀI HẠN", amountVnd: longTermAssetsVnd, isSubtotal: true },
    { code: "221", name: "Tài sản cố định (Nguyên giá)", accountHint: "211, 213, 215", amountVnd: fixedAssetsCostVnd, indent: 1 },
    { code: "223", name: "Giá trị hao mòn lũy kế (*)", accountHint: "214", amountVnd: accDepreciationVnd, indent: 1 },
    { code: "261", name: "Chi phí trả trước & CCDC chờ phân bổ", accountHint: "242", amountVnd: prepaidExpenseVnd, indent: 1 },
    ...(otherAssetsVnd !== 0 ? [{ code: "268", name: "Tài sản khác / Dự phòng", amountVnd: otherAssetsVnd, indent: 1 }] : []),
    { code: "270", name: "TỔNG CỘNG TÀI SẢN (100 + 200)", amountVnd: totalAssetsVnd, isTotal: true }
  ]

  const equityLiabilityRows: FinancialStatementRow[] = [
    { code: "300", name: "C. NỢ PHẢI TRẢ", amountVnd: totalLiabilitiesVnd, isSubtotal: true },
    { code: "311", name: "Phải trả người bán", accountHint: "331 (Dư Có)", amountVnd: apVendorVnd, indent: 1 },
    { code: "312", name: "Người mua trả tiền trước", accountHint: "131 (Dư Có)", amountVnd: customerAdvancesVnd, indent: 1 },
    { code: "313", name: "Thuế và các khoản phải nộp Nhà nước", accountHint: "333", amountVnd: taxPayableVnd, indent: 1 },
    { code: "314", name: "Phải trả người lao động", accountHint: "334", amountVnd: payrollPayableVnd, indent: 1 },
    { code: "319", name: "Phải trả ngắn hạn / dài hạn khác", accountHint: "332, 338", amountVnd: otherLiabilitiesVnd, indent: 1 },
    { code: "400", name: "D. VỐN CHỦ SỞ HỮU", amountVnd: totalEquityVnd, isSubtotal: true },
    { code: "411", name: "Vốn góp của chủ sở hữu", accountHint: "411", amountVnd: ownerCapitalVnd, indent: 1 },
    {
      code: "421",
      name:
        unclosedPeriodProfitVnd !== 0
          ? "Lợi nhuận sau thuế chưa phân phối (gồm KQKD kỳ này chưa KC)"
          : "Lợi nhuận sau thuế chưa phân phối",
      accountHint: "421",
      amountVnd: retainedTotalVnd,
      indent: 1
    },
    ...(otherEquityVnd !== 0 ? [{ code: "418", name: "Quỹ & Nguồn vốn chủ sở hữu khác", accountHint: "4xx", amountVnd: otherEquityVnd, indent: 1 }] : []),
    { code: "440", name: "TỔNG CỘNG NGUỒN VỐN (300 + 400)", amountVnd: totalLiabilitiesAndEquityVnd, isTotal: true }
  ]

  return {
    regime,
    dateFrom: params.dateFrom,
    dateTo: params.dateTo,
    generatedAt: new Date().toISOString(),
    incomeStatement: {
      formCode: b02FormCode,
      title: isHkd ? "Báo cáo Tổng hợp Thu - Chi Hộ kinh doanh" : `Báo cáo Kết quả Hoạt động Kinh doanh (${b02FormCode})`,
      rows: plRows,
      revenueNetVnd: cur.netRevenue,
      grossProfitVnd: cur.grossProfit,
      operatingProfitVnd: cur.operatingProfit,
      profitBeforeTaxVnd: cur.profitBeforeTax,
      citPostedVnd: cur.citPosted,
      citEstimatedVnd: cur.citEstimated,
      netProfitVnd: cur.netProfit,
      grossMarginPct,
      netMarginPct
    },
    balanceSheet: {
      formCode: b01FormCode,
      title: regime === "TT99_2025" ? `Báo cáo Tình hình Tài chính (${b01FormCode})` : `Bảng Cân đối Kế toán (${b01FormCode})`,
      assetRows,
      equityLiabilityRows,
      totalAssetsVnd,
      totalLiabilitiesVnd,
      totalEquityVnd,
      totalLiabilitiesAndEquityVnd,
      unclosedPeriodProfitVnd,
      balanced: Math.abs(diffVnd) <= 1,
      diffVnd
    }
  }
}

export interface VatTxInput {
  direction: string
  preTaxAmount: number
  vatAmount: number
  totalAmount: number
  fxRateDecimal?: string | null
  convertedTotalVnd?: number | null
  vatRateCode?: string | null
  issuedAt?: string | null
  paymentMethod?: string | null
}

function normalizeVatBucket(code: string | null | undefined): "0%" | "5%" | "8%" | "10%" | "KCT" | "KKKNT" | "KHAC" {
  const raw = (code ?? "").trim().toUpperCase()
  if (!raw) return "KHAC"
  if (raw === "0" || raw === "0%") return "0%"
  if (raw === "5" || raw === "5%") return "5%"
  if (raw === "8" || raw === "8%") return "8%"
  if (raw === "10" || raw === "10%") return "10%"
  if (raw.includes("KCT") || raw.includes("KHONG CHIU")) return "KCT"
  if (raw.includes("KKKNT") || raw.includes("KHONG KE KHAI")) return "KKKNT"
  return "KHAC"
}

function isCashMethod(method: string | null | undefined): boolean {
  const n = (method ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .toLowerCase()
  if (!n) return false
  if (n.includes("chuyen khoan") || n.includes("ck") || n.includes("bank") || n.includes("the")) return false
  return n.includes("tien mat") || n === "tm" || n.includes("cash")
}

/**
 * Computes official Vietnam VAT Declaration Form 01/GTGT (TT 80/2021/TT-BTC + 8% VAT reduction support).
 */
export function computeVatDeclaration01(params: {
  workspaceName: string
  workspaceTaxCode: string
  periodLabel: string
  taxPeriodType?: "monthly" | "quarterly"
  year?: number
  periodNumber?: number
  priorCarryForwardVnd?: number
  nonCashThresholdOverrideVnd?: number
  transactions: VatTxInput[]
}): VatDeclaration01Report {
  const now = new Date()
  const taxPeriodType = params.taxPeriodType ?? "quarterly"
  const year = params.year ?? now.getFullYear()
  const periodNumber = params.periodNumber ?? (taxPeriodType === "monthly" ? now.getMonth() + 1 : Math.floor(now.getMonth() / 3) + 1)
  const ct22 = Math.max(0, Math.round(Number(params.priorCarryForwardVnd ?? 0) || 0))

  let ct23 = 0
  let ct24 = 0
  let ct26 = 0
  let ct29 = 0
  let ct30 = 0
  let ct31 = 0
  let ct32 = 0
  let ct33 = 0
  let ct32a = 0
  let sales8Pre = 0
  let sales8Vat = 0
  let inputCount = 0
  let outputCount = 0
  let nonCashWarningVnd = 0

  const rateMap = new Map<string, { inputPreTax: number; inputVat: number; outputPreTax: number; outputVat: number }>()

  for (const tx of params.transactions) {
    const fx = Number(tx.fxRateDecimal || "1") || 1
    const preTax = Math.round(Number(tx.preTaxAmount || 0) * fx)
    const vat = Math.round(Number(tx.vatAmount || 0) * fx)
    const totalVnd = Math.round(Number(tx.convertedTotalVnd ?? tx.totalAmount ?? preTax + vat))
    const bucket = normalizeVatBucket(tx.vatRateCode)

    const stat = rateMap.get(bucket) ?? { inputPreTax: 0, inputVat: 0, outputPreTax: 0, outputVat: 0 }
    if (tx.direction === "output") {
      outputCount += 1
      stat.outputPreTax += preTax
      stat.outputVat += vat
      if (bucket === "KCT") {
        ct26 += preTax
      } else if (bucket === "KKKNT") {
        ct32a += preTax
      } else if (bucket === "0%") {
        ct29 += preTax
      } else if (bucket === "5%") {
        ct30 += preTax
        ct31 += vat
      } else if (bucket === "8%") {
        // Under HTKK 01/GTGT + Appendix 43/101/142/204, 8% reduced sales roll into [32]/[33]
        sales8Pre += preTax
        sales8Vat += vat
        ct32 += preTax
        ct33 += vat
      } else {
        ct32 += preTax
        ct33 += vat
      }
    } else {
      inputCount += 1
      stat.inputPreTax += preTax
      stat.inputVat += vat
      ct23 += preTax
      ct24 += vat
      const threshold = resolveNonCashThresholdVnd(tx.issuedAt ?? "", params.nonCashThresholdOverrideVnd)
      if (vat > 0 && totalVnd >= threshold && isCashMethod(tx.paymentMethod)) {
        nonCashWarningVnd += vat
      }
    }
    rateMap.set(bucket, stat)
  }

  const ct25 = ct24
  const ct27 = ct29 + ct30 + ct32 + ct32a
  const ct28 = ct31 + ct33
  const ct34 = ct26 + ct27
  const ct35 = ct28
  const ct36 = ct35 - ct25
  const netAfterCarry = ct36 - ct22
  const ct40a = netAfterCarry > 0 ? netAfterCarry : 0
  const ct40 = ct40a
  const ct41 = netAfterCarry < 0 ? Math.abs(netAfterCarry) : 0
  const ct43 = ct41

  const rateOrder = ["0%", "5%", "8%", "10%", "KCT", "KKKNT", "KHAC"]
  const byRate = [...rateMap.entries()]
    .sort((a, b) => rateOrder.indexOf(a[0]) - rateOrder.indexOf(b[0]))
    .map(([vatRate, vals]) => ({ vatRate, ...vals }))

  return {
    workspaceName: params.workspaceName,
    workspaceTaxCode: params.workspaceTaxCode,
    periodLabel: params.periodLabel,
    taxPeriodType,
    year,
    periodNumber,
    priorCarryForwardVnd: ct22,
    ct21NoActivity: inputCount === 0 && outputCount === 0,
    ct22PriorDeductibleVnd: ct22,
    ct23InputPreTaxVnd: ct23,
    ct24InputVatVnd: ct24,
    ct25DeductibleInputVatVnd: ct25,
    ct26SalesExemptVnd: ct26,
    ct27SalesTaxableTotalVnd: ct27,
    ct28SalesVatTotalVnd: ct28,
    ct29Sales0Vnd: ct29,
    ct30Sales5PreTaxVnd: ct30,
    ct31Sales5VatVnd: ct31,
    ct32Sales10PreTaxVnd: ct32,
    ct33Sales10VatVnd: ct33,
    ct32aSalesNoDeclareVnd: ct32a,
    ct34TotalSalesPreTaxVnd: ct34,
    ct35TotalSalesVatVnd: ct35,
    ct36PeriodNetVatVnd: ct36,
    ct40aPayableVnd: ct40a,
    ct40PayableVnd: ct40,
    ct41RemainingDeductibleVnd: ct41,
    ct43NextPeriodCarryForwardVnd: ct43,
    sales8ReducedPreTaxVnd: sales8Pre,
    sales8ReducedVatVnd: sales8Vat,
    inputInvoiceCount: inputCount,
    outputInvoiceCount: outputCount,
    nonCashWarningVnd,
    byRate
  }
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
}

/**
 * Generates HTKK-compatible XML for Vietnam VAT Return Form 01/GTGT (TT 80/2021/TT-BTC).
 */
export function renderHtkk01GtgtXml(report: VatDeclaration01Report, opts: { address?: string | null; filedDate?: string } = {}): string {
  const filedDate = opts.filedDate || new Date().toISOString().slice(0, 10)
  const kyKKhai =
    report.taxPeriodType === "monthly"
      ? `${String(report.periodNumber).padStart(2, "0")}/${report.year}`
      : `Q${report.periodNumber}/${report.year}`
  const kieuKy = report.taxPeriodType === "monthly" ? "M" : "Q"

  return `<?xml version="1.0" encoding="UTF-8"?>
<HSoThueDTu xmlns="http://kekhaithue.gdt.gov.vn/TKhaiThue" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <HSoKhaiThue id="ID_1">
    <TTinChung>
      <TTinDVu>
        <maDVu>T-TAX</maDVu>
        <tenDVu>T-Tax Vietnam AI Accounting</tenDVu>
        <pbanDVu>0.2.0</pbanDVu>
        <ttinNhaCCapDVu>T-Tax</ttinNhaCCapDVu>
      </TTinDVu>
      <TTinTKhaiThue>
        <TKhaiThue>
          <maTKhai>842</maTKhai>
          <tenTKhai>Tờ khai thuế giá trị gia tăng (Mẫu số 01/GTGT)</tenTKhai>
          <moTaBMau>(Ban hành kèm theo Thông tư số 80/2021/TT-BTC)</moTaBMau>
          <pbanTKhaiXML>2.4.9</pbanTKhaiXML>
          <loaiTKhai>C</loaiTKhai>
          <soLan>0</soLan>
          <KyKKhaiThue>
            <kieuKy>${kieuKy}</kieuKy>
            <kyKKhai>${escapeXml(kyKKhai)}</kyKKhai>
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
      <ct21>${report.ct21NoActivity ? "true" : "false"}</ct21>
      <ct22>${report.ct22PriorDeductibleVnd}</ct22>
      <GiaTriVaThueGTGTHHDVMuaVao>
        <ct23>${report.ct23InputPreTaxVnd}</ct23>
        <ct24>${report.ct24InputVatVnd}</ct24>
      </GiaTriVaThueGTGTHHDVMuaVao>
      <ct25>${report.ct25DeductibleInputVatVnd}</ct25>
      <ct26>${report.ct26SalesExemptVnd}</ct26>
      <HHDVBRaChiuThueGTGT>
        <ct27>${report.ct27SalesTaxableTotalVnd}</ct27>
        <ct28>${report.ct28SalesVatTotalVnd}</ct28>
      </HHDVBRaChiuThueGTGT>
      <ct29>${report.ct29Sales0Vnd}</ct29>
      <HHDVBRaChiuTSuat5>
        <ct30>${report.ct30Sales5PreTaxVnd}</ct30>
        <ct31>${report.ct31Sales5VatVnd}</ct31>
      </HHDVBRaChiuTSuat5>
      <HHDVBRaChiuTSuat10>
        <ct32>${report.ct32Sales10PreTaxVnd}</ct32>
        <ct33>${report.ct33Sales10VatVnd}</ct33>
      </HHDVBRaChiuTSuat10>
      <ct32a>${report.ct32aSalesNoDeclareVnd}</ct32a>
      <TongDThuVaThueGTGTHHDVBRa>
        <ct34>${report.ct34TotalSalesPreTaxVnd}</ct34>
        <ct35>${report.ct35TotalSalesVatVnd}</ct35>
      </TongDThuVaThueGTGTHHDVBRa>
      <ct36>${report.ct36PeriodNetVatVnd}</ct36>
      <ct37>0</ct37>
      <ct38>0</ct38>
      <ct39a>0</ct39a>
      <ct40a>${report.ct40aPayableVnd}</ct40a>
      <ct40b>0</ct40b>
      <ct40>${report.ct40PayableVnd}</ct40>
      <ct41>${report.ct41RemainingDeductibleVnd}</ct41>
      <ct42>0</ct42>
      <ct43>${report.ct43NextPeriodCarryForwardVnd}</ct43>
    </CTieuTKhaiChinh>
  </HSoKhaiThue>
</HSoThueDTu>
`
}

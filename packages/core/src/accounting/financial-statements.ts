import type {
  AccountingRegime,
  FinancialStatementRow,
  FinancialStatementsReport,
  TrialBalanceRow,
  VatDeclaration01Report,
  VatSales8AppendixItem
} from "../types.js"
import { resolveNonCashThresholdVnd } from "./non-cash-threshold.js"

export interface CashJournalLineInput {
  debitAccount: string
  creditAccount: string
  amountVnd: number
}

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

function isCashAccount(code: string, regime: AccountingRegime): boolean {
  if (regime === "HKD_2026") {
    return matchesPrefix(code, ["S4-TM", "S4-NH"])
  }
  return matchesPrefix(code, ["111", "112", "113"])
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
  const citEstimated = citPosted !== 0 ? citPosted : profitBeforeTax > 0 ? Math.round(profitBeforeTax * 0.2) : 0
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

function computeBalanceSheetTotals(regime: AccountingRegime, trialBalance: TrialBalanceRow[]) {
  const isHkd = regime === "HKD_2026"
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

    if (matchesPrefix(code, ["111", "112", "113"])) {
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

  return {
    cashVnd,
    arCustomerVnd,
    prepayVendorVnd,
    vatDeductibleVnd,
    otherReceivablesVnd,
    inventoryVnd,
    fixedAssetsCostVnd,
    accDepreciationVnd,
    prepaidExpenseVnd,
    otherAssetsVnd,
    shortTermAssetsVnd,
    longTermAssetsVnd,
    totalAssetsVnd,
    apVendorVnd,
    customerAdvancesVnd,
    taxPayableVnd,
    payrollPayableVnd,
    otherLiabilitiesVnd,
    totalLiabilitiesVnd,
    ownerCapitalVnd,
    retainedTotalVnd,
    otherEquityVnd,
    unclosedPeriodProfitVnd,
    totalEquityVnd,
    totalLiabilitiesAndEquityVnd,
    diffVnd
  }
}

function computeCashFlowTotals(
  regime: AccountingRegime,
  trialBalance: TrialBalanceRow[],
  cashJournalLines?: CashJournalLineInput[]
) {
  const isHkd = regime === "HKD_2026"
  const cashRows = trialBalance.filter((r) => isCashAccount(r.code, regime))
  const openingCashVnd = cashRows.reduce((s, r) => s + (r.openingDebit - r.openingCredit), 0)
  const balanceSheetCashVnd = cashRows.reduce((s, r) => s + (r.closingDebit - r.closingCredit), 0)

  // Operating activities (I)
  let cf01 = 0 // Thu bán hàng, cung cấp DV & DT khác
  let cf02 = 0 // Chi trả người cung cấp HH, DV (negative)
  let cf03 = 0 // Chi trả người lao động (negative)
  let cf04 = 0 // Tiền lãi vay đã trả (negative)
  let cf05 = 0 // Thuế TNDN đã nộp (negative)
  let cf06 = 0 // Tiền thu khác từ HĐKD
  let cf07 = 0 // Tiền chi khác cho HĐKD (negative)

  // Investing activities (II)
  let cf21 = 0 // Chi mua sắm, xây dựng TSCĐ & TSDH khác (negative)
  let cf22 = 0 // Thu thanh lý, nhượng bán TSCĐ
  let cf23 = 0 // Chi cho vay, mua công cụ nợ (negative)
  let cf24 = 0 // Thu hồi cho vay, bán công cụ nợ
  let cf25 = 0 // Chi đầu tư góp vốn vào đơn vị khác (negative)
  let cf26 = 0 // Thu hồi đầu tư góp vốn vào đơn vị khác
  let cf27 = 0 // Thu lãi cho vay, cổ tức và lợi nhuận được chia

  // Financing activities (III)
  let cf31 = 0 // Thu từ phát hành CP, nhận vốn góp CSH
  let cf32 = 0 // Chi trả vốn góp cho CSH (negative)
  let cf33 = 0 // Tiền thu từ đi vay
  let cf34 = 0 // Tiền trả nợ gốc vay (negative)
  let cf36 = 0 // Cổ tức, lợi nhuận đã trả cho CSH (negative)

  if (cashJournalLines !== undefined) {
    for (const line of cashJournalLines) {
      const amt = Math.round(Number(line.amountVnd || 0))
      if (!amt) continue
      const drCash = isCashAccount(line.debitAccount, regime)
      const crCash = isCashAccount(line.creditAccount, regime)
      if (drCash === crCash) continue // Neither cash, or internal cash-to-cash transfer (111 <-> 112)

      if (drCash) {
        // Cash INFLOW
        const c = line.creditAccount
        if (isHkd) {
          if (matchesPrefix(c, ["S1-DT"])) cf01 += amt
          else cf06 += amt
        } else if (matchesPrefix(c, ["411", "412", "419"])) {
          cf31 += amt
        } else if (matchesPrefix(c, ["341"])) {
          cf33 += amt
        } else if (matchesPrefix(c, ["211", "212", "213", "215", "217", "241"])) {
          cf22 += amt
        } else if (matchesPrefix(c, ["121", "128"])) {
          cf24 += amt
        } else if (matchesPrefix(c, ["221", "222", "228"])) {
          cf26 += amt
        } else if (matchesPrefix(c, ["515"])) {
          cf27 += amt
        } else if (matchesPrefix(c, ["511", "131", "3331"])) {
          cf01 += amt
        } else {
          cf06 += amt
        }
      } else {
        // Cash OUTFLOW (negative)
        const c = line.debitAccount
        if (isHkd) {
          if (matchesPrefix(c, ["S2-CP"])) cf02 -= amt
          else cf07 -= amt
        } else if (matchesPrefix(c, ["411", "419"])) {
          cf32 -= amt
        } else if (matchesPrefix(c, ["341"])) {
          cf34 -= amt
        } else if (matchesPrefix(c, ["421", "332"])) {
          cf36 -= amt
        } else if (matchesPrefix(c, ["211", "212", "213", "215", "217", "241", "1332"])) {
          cf21 -= amt
        } else if (matchesPrefix(c, ["121", "128"])) {
          cf23 -= amt
        } else if (matchesPrefix(c, ["221", "222", "228"])) {
          cf25 -= amt
        } else if (matchesPrefix(c, ["334"]) || (regime !== "TT133_2016" && matchesPrefix(c, ["6421"]))) {
          cf03 -= amt
        } else if (matchesPrefix(c, ["635", "335"])) {
          cf04 -= amt
        } else if (matchesPrefix(c, ["3334", "821"])) {
          cf05 -= amt
        } else if (
          matchesPrefix(c, ["331", "151", "152", "153", "154", "155", "156", "157", "133", "621", "622", "627", "632", "641", "642", "242"])
        ) {
          cf02 -= amt
        } else {
          cf07 -= amt
        }
      }
    }
  } else {
    // Fallback when called in pure mode with only trialBalance (no journal line details)
    const periodIn = cashRows.reduce((s, r) => s + r.periodDebit, 0)
    const periodOut = cashRows.reduce((s, r) => s + r.periodCredit, 0)
    cf01 = periodIn
    cf02 = -periodOut
  }

  const operatingCashVnd = cf01 + cf02 + cf03 + cf04 + cf05 + cf06 + cf07
  const investingCashVnd = cf21 + cf22 + cf23 + cf24 + cf25 + cf26 + cf27
  const financingCashVnd = cf31 + cf32 + cf33 + cf34 + cf36
  const netCashChangeVnd = operatingCashVnd + investingCashVnd + financingCashVnd
  const closingCashVnd = openingCashVnd + netCashChangeVnd
  const reconciled = Math.abs(closingCashVnd - balanceSheetCashVnd) <= 1

  return {
    cf01,
    cf02,
    cf03,
    cf04,
    cf05,
    cf06,
    cf07,
    operatingCashVnd,
    cf21,
    cf22,
    cf23,
    cf24,
    cf25,
    cf26,
    cf27,
    investingCashVnd,
    cf31,
    cf32,
    cf33,
    cf34,
    cf36,
    financingCashVnd,
    netCashChangeVnd,
    openingCashVnd,
    closingCashVnd,
    balanceSheetCashVnd,
    reconciled
  }
}

/**
 * Computes complete VAS Financial Statements:
 * - B02-DN / B02-DNN (Income Statement)
 * - B01-DN / B01a-DNN (Balance Sheet)
 * - B03-DN / B03-DNN (Cash Flow Statement — Direct Method)
 * supporting TT 99/2025, TT 200/2014, TT 133/2016, and HKD 2026.
 *
 * Uses `plTrialBalance` (excluding 911 closing lines, while preserving TK 821 CIT accrual) for B02-DN
 * so P&L figures (including [51] CIT & [60] Net Profit) match B01-DN (3334 & 421) even after 911 closing.
 */
export function computeFinancialStatements(params: {
  regime: AccountingRegime
  trialBalance: TrialBalanceRow[]
  plTrialBalance?: TrialBalanceRow[]
  priorPlTrialBalance?: TrialBalanceRow[]
  priorTrialBalance?: TrialBalanceRow[]
  cashJournalLines?: CashJournalLineInput[]
  priorCashJournalLines?: CashJournalLineInput[]
  dateFrom?: string
  dateTo?: string
  compareDateFrom?: string
  compareDateTo?: string
}): FinancialStatementsReport {
  const { regime, trialBalance } = params
  const plSource = params.plTrialBalance ?? trialBalance
  const cur = computeIncomeStatementTotals(regime, plSource)
  const prev = params.priorPlTrialBalance ? computeIncomeStatementTotals(regime, params.priorPlTrialBalance) : null

  const bsCur = computeBalanceSheetTotals(regime, trialBalance)
  const bsPrev = params.priorTrialBalance ? computeBalanceSheetTotals(regime, params.priorTrialBalance) : null

  const cfCur = computeCashFlowTotals(regime, trialBalance, params.cashJournalLines)
  const cfPrev =
    params.priorTrialBalance || params.priorCashJournalLines
      ? computeCashFlowTotals(regime, params.priorTrialBalance ?? [], params.priorCashJournalLines)
      : null

  const isTt133 = regime === "TT133_2016"
  const isHkd = regime === "HKD_2026"
  const b02FormCode = isHkd ? "S1/S2-HKD" : isTt133 ? "B02-DNN" : "B02-DN"
  const b01FormCode = isHkd ? "S4-HKD" : isTt133 ? "B01a-DNN" : regime === "TT99_2025" ? "B01-DN (TT99)" : "B01-DN"
  const b03FormCode = isHkd ? "S4-HKD (LCTT)" : isTt133 ? "B03-DNN" : regime === "TT99_2025" ? "B03-DN (TT99)" : "B03-DN"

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

  const assetRows: FinancialStatementRow[] = [
    { code: "100", name: "A. TÀI SẢN NGẮN HẠN", amountVnd: bsCur.shortTermAssetsVnd, priorAmountVnd: bsPrev?.shortTermAssetsVnd ?? null, isSubtotal: true },
    { code: "110", name: "Tiền và các khoản tương đương tiền", accountHint: isHkd ? "S4-TM, S4-NH" : "111, 112, 113", amountVnd: bsCur.cashVnd, priorAmountVnd: bsPrev?.cashVnd ?? null, indent: 1 },
    { code: "131", name: "Phải thu ngắn hạn của khách hàng", accountHint: "131 (Dư Nợ)", amountVnd: bsCur.arCustomerVnd, priorAmountVnd: bsPrev?.arCustomerVnd ?? null, indent: 1 },
    { code: "132", name: "Trả trước cho người bán", accountHint: "331 (Dư Nợ)", amountVnd: bsCur.prepayVendorVnd, priorAmountVnd: bsPrev?.prepayVendorVnd ?? null, indent: 1 },
    { code: "136", name: "Phải thu khác & Tạm ứng", accountHint: "138, 141", amountVnd: bsCur.otherReceivablesVnd, priorAmountVnd: bsPrev?.otherReceivablesVnd ?? null, indent: 1 },
    { code: "140", name: "Hàng tồn kho", accountHint: "152, 153, 156", amountVnd: bsCur.inventoryVnd, priorAmountVnd: bsPrev?.inventoryVnd ?? null, indent: 1 },
    { code: "152", name: "Thuế GTGT được khấu trừ", accountHint: "133", amountVnd: bsCur.vatDeductibleVnd, priorAmountVnd: bsPrev?.vatDeductibleVnd ?? null, indent: 1 },
    { code: "200", name: "B. TÀI SẢN DÀI HẠN", amountVnd: bsCur.longTermAssetsVnd, priorAmountVnd: bsPrev?.longTermAssetsVnd ?? null, isSubtotal: true },
    { code: "221", name: "Tài sản cố định (Nguyên giá)", accountHint: "211, 213, 215", amountVnd: bsCur.fixedAssetsCostVnd, priorAmountVnd: bsPrev?.fixedAssetsCostVnd ?? null, indent: 1 },
    { code: "223", name: "Giá trị hao mòn lũy kế (*)", accountHint: "214", amountVnd: bsCur.accDepreciationVnd, priorAmountVnd: bsPrev?.accDepreciationVnd ?? null, indent: 1 },
    { code: "261", name: "Chi phí trả trước & CCDC chờ phân bổ", accountHint: "242", amountVnd: bsCur.prepaidExpenseVnd, priorAmountVnd: bsPrev?.prepaidExpenseVnd ?? null, indent: 1 },
    ...(bsCur.otherAssetsVnd !== 0 || (bsPrev?.otherAssetsVnd ?? 0) !== 0
      ? [{ code: "268", name: "Tài sản khác / Dự phòng", amountVnd: bsCur.otherAssetsVnd, priorAmountVnd: bsPrev?.otherAssetsVnd ?? null, indent: 1 }]
      : []),
    { code: "270", name: "TỔNG CỘNG TÀI SẢN (100 + 200)", amountVnd: bsCur.totalAssetsVnd, priorAmountVnd: bsPrev?.totalAssetsVnd ?? null, isTotal: true }
  ]

  const equityLiabilityRows: FinancialStatementRow[] = [
    { code: "300", name: "C. NỢ PHẢI TRẢ", amountVnd: bsCur.totalLiabilitiesVnd, priorAmountVnd: bsPrev?.totalLiabilitiesVnd ?? null, isSubtotal: true },
    { code: "311", name: "Phải trả người bán", accountHint: "331 (Dư Có)", amountVnd: bsCur.apVendorVnd, priorAmountVnd: bsPrev?.apVendorVnd ?? null, indent: 1 },
    { code: "312", name: "Người mua trả tiền trước", accountHint: "131 (Dư Có)", amountVnd: bsCur.customerAdvancesVnd, priorAmountVnd: bsPrev?.customerAdvancesVnd ?? null, indent: 1 },
    { code: "313", name: "Thuế và các khoản phải nộp Nhà nước", accountHint: "333", amountVnd: bsCur.taxPayableVnd, priorAmountVnd: bsPrev?.taxPayableVnd ?? null, indent: 1 },
    { code: "314", name: "Phải trả người lao động", accountHint: "334", amountVnd: bsCur.payrollPayableVnd, priorAmountVnd: bsPrev?.payrollPayableVnd ?? null, indent: 1 },
    { code: "319", name: "Phải trả ngắn hạn / dài hạn khác", accountHint: "332, 338", amountVnd: bsCur.otherLiabilitiesVnd, priorAmountVnd: bsPrev?.otherLiabilitiesVnd ?? null, indent: 1 },
    { code: "400", name: "D. VỐN CHỦ SỞ HỮU", amountVnd: bsCur.totalEquityVnd, priorAmountVnd: bsPrev?.totalEquityVnd ?? null, isSubtotal: true },
    { code: "411", name: "Vốn góp của chủ sở hữu", accountHint: "411", amountVnd: bsCur.ownerCapitalVnd, priorAmountVnd: bsPrev?.ownerCapitalVnd ?? null, indent: 1 },
    {
      code: "421",
      name:
        bsCur.unclosedPeriodProfitVnd !== 0
          ? "Lợi nhuận sau thuế chưa phân phối (gồm KQKD kỳ này chưa KC)"
          : "Lợi nhuận sau thuế chưa phân phối",
      accountHint: "421",
      amountVnd: bsCur.retainedTotalVnd,
      priorAmountVnd: bsPrev?.retainedTotalVnd ?? null,
      indent: 1
    },
    ...(bsCur.otherEquityVnd !== 0 || (bsPrev?.otherEquityVnd ?? 0) !== 0
      ? [{ code: "418", name: "Quỹ & Nguồn vốn chủ sở hữu khác", accountHint: "4xx", amountVnd: bsCur.otherEquityVnd, priorAmountVnd: bsPrev?.otherEquityVnd ?? null, indent: 1 }]
      : []),
    { code: "440", name: "TỔNG CỘNG NGUỒN VỐN (300 + 400)", amountVnd: bsCur.totalLiabilitiesAndEquityVnd, priorAmountVnd: bsPrev?.totalLiabilitiesAndEquityVnd ?? null, isTotal: true }
  ]

  const cfRows: FinancialStatementRow[] = isHkd
    ? [
        { code: "01", name: "Tiền thu từ bán hàng hóa, cung cấp dịch vụ", accountHint: "S4 ↔ S1", amountVnd: cfCur.cf01, priorAmountVnd: cfPrev?.cf01 ?? null, indent: 1 },
        { code: "02", name: "Tiền chi trả cho người cung cấp & chi phí SXKD", accountHint: "S4 ↔ S2", amountVnd: cfCur.cf02, priorAmountVnd: cfPrev?.cf02 ?? null, indent: 1 },
        ...(cfCur.cf06 !== 0 || (cfPrev?.cf06 ?? 0) !== 0
          ? [{ code: "06", name: "Tiền thu khác vào quỹ / ngân hàng", amountVnd: cfCur.cf06, priorAmountVnd: cfPrev?.cf06 ?? null, indent: 1 }]
          : []),
        ...(cfCur.cf07 !== 0 || (cfPrev?.cf07 ?? 0) !== 0
          ? [{ code: "07", name: "Tiền chi khác (nộp thuế, rút vốn...)", amountVnd: cfCur.cf07, priorAmountVnd: cfPrev?.cf07 ?? null, indent: 1 }]
          : []),
        { code: "20", name: "Lưu chuyển tiền thuần từ hoạt động kinh doanh", amountVnd: cfCur.operatingCashVnd, priorAmountVnd: cfPrev?.operatingCashVnd ?? null, isSubtotal: true },
        { code: "50", name: "Lưu chuyển tiền thuần trong kỳ", amountVnd: cfCur.netCashChangeVnd, priorAmountVnd: cfPrev?.netCashChangeVnd ?? null, isSubtotal: true },
        { code: "60", name: "Tiền và tương đương tiền đầu kỳ", accountHint: "S4-TM, S4-NH", amountVnd: cfCur.openingCashVnd, priorAmountVnd: cfPrev?.openingCashVnd ?? null },
        { code: "70", name: "Tiền và tương đương tiền cuối kỳ (50 + 60)", accountHint: "S4-TM, S4-NH", amountVnd: cfCur.closingCashVnd, priorAmountVnd: cfPrev?.closingCashVnd ?? null, isTotal: true }
      ]
    : [
        { code: "I", name: "I. LƯU CHUYỂN TIỀN TỪ HOẠT ĐỘNG KINH DOANH", amountVnd: cfCur.operatingCashVnd, priorAmountVnd: cfPrev?.operatingCashVnd ?? null, isSubtotal: true },
        { code: "01", name: "Tiền thu từ bán hàng, cung cấp dịch vụ và doanh thu khác", accountHint: "511, 131, 3331", amountVnd: cfCur.cf01, priorAmountVnd: cfPrev?.cf01 ?? null, indent: 1 },
        { code: "02", name: "Tiền chi trả cho người cung cấp hàng hóa và dịch vụ", accountHint: "331, 15x, 1331, 64x", amountVnd: cfCur.cf02, priorAmountVnd: cfPrev?.cf02 ?? null, indent: 1 },
        { code: "03", name: "Tiền chi trả cho người lao động", accountHint: isTt133 ? "334" : "334, 6421", amountVnd: cfCur.cf03, priorAmountVnd: cfPrev?.cf03 ?? null, indent: 1 },
        { code: "04", name: "Tiền lãi vay đã trả", accountHint: "635, 335", amountVnd: cfCur.cf04, priorAmountVnd: cfPrev?.cf04 ?? null, indent: 1 },
        { code: "05", name: "Thuế thu nhập doanh nghiệp đã nộp", accountHint: "3334, 821", amountVnd: cfCur.cf05, priorAmountVnd: cfPrev?.cf05 ?? null, indent: 1 },
        { code: "06", name: "Tiền thu khác từ hoạt động kinh doanh", accountHint: "711, 138, 141", amountVnd: cfCur.cf06, priorAmountVnd: cfPrev?.cf06 ?? null, indent: 1 },
        { code: "07", name: "Tiền chi khác cho hoạt động kinh doanh", accountHint: "333, 338, 141, 811", amountVnd: cfCur.cf07, priorAmountVnd: cfPrev?.cf07 ?? null, indent: 1 },
        { code: "20", name: "Lưu chuyển tiền thuần từ hoạt động kinh doanh", amountVnd: cfCur.operatingCashVnd, priorAmountVnd: cfPrev?.operatingCashVnd ?? null, isSubtotal: true },

        { code: "II", name: "II. LƯU CHUYỂN TIỀN TỪ HOẠT ĐỘNG ĐẦU TƯ", amountVnd: cfCur.investingCashVnd, priorAmountVnd: cfPrev?.investingCashVnd ?? null, isSubtotal: true },
        { code: "21", name: "Tiền chi để mua sắm, xây dựng TSCĐ và TSDH khác", accountHint: "211, 213, 241, 1332", amountVnd: cfCur.cf21, priorAmountVnd: cfPrev?.cf21 ?? null, indent: 1 },
        { code: "22", name: "Tiền thu từ thanh lý, nhượng bán TSCĐ và TSDH khác", accountHint: "211, 213", amountVnd: cfCur.cf22, priorAmountVnd: cfPrev?.cf22 ?? null, indent: 1 },
        { code: "23", name: "Tiền chi cho vay, mua công cụ nợ của đơn vị khác", accountHint: "121, 128", amountVnd: cfCur.cf23, priorAmountVnd: cfPrev?.cf23 ?? null, indent: 1 },
        { code: "24", name: "Tiền thu hồi cho vay, bán công cụ nợ", accountHint: "121, 128", amountVnd: cfCur.cf24, priorAmountVnd: cfPrev?.cf24 ?? null, indent: 1 },
        { code: "25", name: "Tiền chi đầu tư góp vốn vào đơn vị khác", accountHint: "221, 222, 228", amountVnd: cfCur.cf25, priorAmountVnd: cfPrev?.cf25 ?? null, indent: 1 },
        { code: "26", name: "Tiền thu hồi đầu tư góp vốn vào đơn vị khác", accountHint: "221, 222, 228", amountVnd: cfCur.cf26, priorAmountVnd: cfPrev?.cf26 ?? null, indent: 1 },
        { code: "27", name: "Tiền thu lãi cho vay, cổ tức và lợi nhuận được chia", accountHint: "515", amountVnd: cfCur.cf27, priorAmountVnd: cfPrev?.cf27 ?? null, indent: 1 },
        { code: "30", name: "Lưu chuyển tiền thuần từ hoạt động đầu tư", amountVnd: cfCur.investingCashVnd, priorAmountVnd: cfPrev?.investingCashVnd ?? null, isSubtotal: true },

        { code: "III", name: "III. LƯU CHUYỂN TIỀN TỪ HOẠT ĐỘNG TÀI CHÍNH", amountVnd: cfCur.financingCashVnd, priorAmountVnd: cfPrev?.financingCashVnd ?? null, isSubtotal: true },
        { code: "31", name: "Tiền thu từ phát hành cổ phiếu, nhận vốn góp CSH", accountHint: "411", amountVnd: cfCur.cf31, priorAmountVnd: cfPrev?.cf31 ?? null, indent: 1 },
        { code: "32", name: "Tiền trả lại vốn góp cho các chủ sở hữu", accountHint: "411, 419", amountVnd: cfCur.cf32, priorAmountVnd: cfPrev?.cf32 ?? null, indent: 1 },
        { code: "33", name: "Tiền thu từ đi vay", accountHint: "341", amountVnd: cfCur.cf33, priorAmountVnd: cfPrev?.cf33 ?? null, indent: 1 },
        { code: "34", name: "Tiền trả nợ gốc vay", accountHint: "341", amountVnd: cfCur.cf34, priorAmountVnd: cfPrev?.cf34 ?? null, indent: 1 },
        { code: "36", name: "Cổ tức, lợi nhuận đã trả cho chủ sở hữu", accountHint: "421, 332", amountVnd: cfCur.cf36, priorAmountVnd: cfPrev?.cf36 ?? null, indent: 1 },
        { code: "40", name: "Lưu chuyển tiền thuần từ hoạt động tài chính", amountVnd: cfCur.financingCashVnd, priorAmountVnd: cfPrev?.financingCashVnd ?? null, isSubtotal: true },

        { code: "50", name: "Lưu chuyển tiền thuần trong kỳ (20 + 30 + 40)", amountVnd: cfCur.netCashChangeVnd, priorAmountVnd: cfPrev?.netCashChangeVnd ?? null, isSubtotal: true },
        { code: "60", name: "Tiền và tương đương tiền đầu kỳ", accountHint: "111, 112, 113", amountVnd: cfCur.openingCashVnd, priorAmountVnd: cfPrev?.openingCashVnd ?? null },
        { code: "70", name: "Tiền và tương đương tiền cuối kỳ (50 + 60)", accountHint: "111, 112, 113", amountVnd: cfCur.closingCashVnd, priorAmountVnd: cfPrev?.closingCashVnd ?? null, isTotal: true }
      ]

  return {
    regime,
    dateFrom: params.dateFrom,
    dateTo: params.dateTo,
    compareDateFrom: params.compareDateFrom,
    compareDateTo: params.compareDateTo,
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
      totalAssetsVnd: bsCur.totalAssetsVnd,
      totalLiabilitiesVnd: bsCur.totalLiabilitiesVnd,
      totalEquityVnd: bsCur.totalEquityVnd,
      totalLiabilitiesAndEquityVnd: bsCur.totalLiabilitiesAndEquityVnd,
      unclosedPeriodProfitVnd: bsCur.unclosedPeriodProfitVnd,
      balanced: Math.abs(bsCur.diffVnd) <= 1,
      diffVnd: bsCur.diffVnd
    },
    cashFlowStatement: {
      formCode: b03FormCode,
      title: isHkd
        ? "Báo cáo Lưu chuyển Tiền mặt & Ngân hàng (HKD)"
        : `Báo cáo Lưu chuyển Tiền tệ — Phương pháp trực tiếp (${b03FormCode})`,
      method: "direct",
      rows: cfRows,
      operatingCashVnd: cfCur.operatingCashVnd,
      investingCashVnd: cfCur.investingCashVnd,
      financingCashVnd: cfCur.financingCashVnd,
      netCashChangeVnd: cfCur.netCashChangeVnd,
      openingCashVnd: cfCur.openingCashVnd,
      closingCashVnd: cfCur.closingCashVnd,
      balanceSheetCashVnd: cfCur.balanceSheetCashVnd,
      reconciled: cfCur.reconciled
    }
  }
}

export interface VatTxLineInput {
  preTaxAmount?: number | null
  vatRate?: string | null
  vatRateCode?: string | null
  vatAmount?: number | null
  amount?: number | null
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
  invoiceNumber?: string | null
  merchant?: string | null
  name?: string | null
  itemsJson?: string | null
  items?: VatTxLineInput[] | null
}

type VatBucket = "0%" | "5%" | "8%" | "10%" | "KCT" | "KKKNT" | "KHAC"

function normalizeVatBucket(code: string | null | undefined): VatBucket {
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

function vatBucketFraction(bucket: VatBucket): number {
  if (bucket === "5%") return 0.05
  if (bucket === "8%") return 0.08
  if (bucket === "10%") return 0.1
  return 0
}

function parseVatTxLines(tx: VatTxInput): VatTxLineInput[] {
  if (Array.isArray(tx.items) && tx.items.length > 0) return tx.items
  if (typeof tx.itemsJson === "string" && tx.itemsJson.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(tx.itemsJson) as unknown
      if (Array.isArray(parsed)) {
        return parsed.filter((x): x is VatTxLineInput => Boolean(x && typeof x === "object"))
      }
    } catch {
      return []
    }
  }
  return []
}

function resolveTxVatBuckets(
  tx: VatTxInput,
  fx: number,
  headerPreTax: number,
  headerVat: number
): Array<{ bucket: VatBucket; preTax: number; vat: number }> {
  const rawHeaderCode = (tx.vatRateCode ?? "").trim().toLowerCase()
  const lines = parseVatTxLines(tx)

  if (lines.length > 0) {
    const lineBuckets: Array<{ bucket: VatBucket; preTax: number; vat: number }> = []
    const distinct = new Set<VatBucket>()

    for (const ln of lines) {
      const rawRate = ln.vatRate ?? ln.vatRateCode
      const bucket = normalizeVatBucket(rawRate)
      if (rawRate !== undefined && rawRate !== null && String(rawRate).trim() !== "") {
        distinct.add(bucket)
      }
      const rawPre = Number(ln.preTaxAmount ?? 0)
      const linePre = Number.isFinite(rawPre) ? Math.round(rawPre * fx) : 0
      let lineVat: number
      if (ln.vatAmount !== undefined && ln.vatAmount !== null && Number.isFinite(Number(ln.vatAmount))) {
        lineVat = Math.round(Number(ln.vatAmount) * fx)
      } else if (ln.amount !== undefined && ln.amount !== null && Number.isFinite(Number(ln.amount))) {
        lineVat = Math.round((Number(ln.amount) - rawPre) * fx)
      } else {
        lineVat = Math.round(linePre * vatBucketFraction(bucket))
      }
      lineBuckets.push({ bucket, preTax: linePre, vat: lineVat })
    }

    const shouldSplit = rawHeaderCode === "mixed" || distinct.size > 1
    if (shouldSplit) {
      const grouped = new Map<VatBucket, { preTax: number; vat: number }>()
      let sumPre = 0
      let sumVat = 0
      let rawSumPre = 0
      let rawSumVat = 0
      for (const ln of lines) {
        const rp = Number(ln.preTaxAmount ?? 0)
        if (Number.isFinite(rp)) rawSumPre += rp
        const rv = ln.vatAmount !== undefined && ln.vatAmount !== null ? Number(ln.vatAmount) : NaN
        if (Number.isFinite(rv)) rawSumVat += rv
      }
      for (const item of lineBuckets) {
        sumPre += item.preTax
        sumVat += item.vat
        const prev = grouped.get(item.bucket) ?? { preTax: 0, vat: 0 }
        prev.preTax += item.preTax
        prev.vat += item.vat
        grouped.set(item.bucket, prev)
      }
      if (grouped.size > 0 && (sumPre !== 0 || sumVat !== 0 || (headerPreTax === 0 && headerVat === 0))) {
        const entries = [...grouped.entries()].map(([bucket, vals]) => ({ bucket, preTax: vals.preTax, vat: vals.vat }))
        // Reconcile minor FX/rounding drift into the largest-magnitude bucket so 01/GTGT totals match header exactly
        const fxScale = Math.max(2, Math.abs(fx))
        const rawPreClose = Math.abs(Number(tx.preTaxAmount || 0) - rawSumPre) <= Math.max(1, lines.length)
        const rawVatClose = Math.abs(Number(tx.vatAmount || 0) - rawSumVat) <= Math.max(1, lines.length)
        const preTolerance = rawPreClose ? Math.max(10, Math.ceil(lines.length * fxScale)) : Math.max(10, lines.length * 2)
        const vatTolerance = rawVatClose ? Math.max(10, Math.ceil(lines.length * fxScale)) : Math.max(10, lines.length * 2)
        const preDiff = headerPreTax - sumPre
        const vatDiff = headerVat - sumVat
        if (entries.length > 0 && (preDiff !== 0 || vatDiff !== 0)) {
          let largestIdx = 0
          for (let i = 1; i < entries.length; i++) {
            if (Math.abs(entries[i]!.preTax) > Math.abs(entries[largestIdx]!.preTax)) largestIdx = i
          }
          if (Math.abs(preDiff) <= preTolerance) entries[largestIdx]!.preTax += preDiff
          if (Math.abs(vatDiff) <= vatTolerance) entries[largestIdx]!.vat += vatDiff
        }
        return entries
      }
    }
  }

  return [{ bucket: normalizeVatBucket(tx.vatRateCode), preTax: headerPreTax, vat: headerVat }]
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

export function computeTaxPeriodDmyBounds(
  taxPeriodType: "monthly" | "quarterly",
  year: number,
  periodNumber: number
): { periodFromDmy: string; periodToDmy: string } {
  const pad2 = (n: number) => String(n).padStart(2, "0")
  if (taxPeriodType === "monthly") {
    const m = Math.max(1, Math.min(12, Math.round(periodNumber || 1)))
    const lastDay = new Date(year, m, 0).getDate()
    return {
      periodFromDmy: `01/${pad2(m)}/${year}`,
      periodToDmy: `${pad2(lastDay)}/${pad2(m)}/${year}`
    }
  }
  const q = Math.max(1, Math.min(4, Math.round(periodNumber || 1)))
  const startMonth = (q - 1) * 3 + 1
  const endMonth = startMonth + 2
  const lastDay = new Date(year, endMonth, 0).getDate()
  return {
    periodFromDmy: `01/${pad2(startMonth)}/${year}`,
    periodToDmy: `${pad2(lastDay)}/${pad2(endMonth)}/${year}`
  }
}

/**
 * Computes official Vietnam VAT Declaration Form 01/GTGT (TT 80/2021/TT-BTC + 8% VAT reduction appendix + [37]/[38] + [25] non-cash option).
 */
export function computeVatDeclaration01(params: {
  workspaceName: string
  workspaceTaxCode: string
  periodLabel: string
  taxPeriodType?: "monthly" | "quarterly"
  year?: number
  periodNumber?: number
  priorCarryForwardVnd?: number
  autoExcludeNonCashFromCt25?: boolean
  ct37AdjustDecreaseVnd?: number
  ct38AdjustIncreaseVnd?: number
  nonCashThresholdOverrideVnd?: number
  transactions: VatTxInput[]
}): VatDeclaration01Report {
  const now = new Date()
  const taxPeriodType = params.taxPeriodType ?? "quarterly"
  const year = params.year ?? now.getFullYear()
  const periodNumber = params.periodNumber ?? (taxPeriodType === "monthly" ? now.getMonth() + 1 : Math.floor(now.getMonth() / 3) + 1)
  const { periodFromDmy, periodToDmy } = computeTaxPeriodDmyBounds(taxPeriodType, year, periodNumber)
  const ct22 = Math.max(0, Math.round(Number(params.priorCarryForwardVnd ?? 0) || 0))
  const ct37 = Math.max(0, Math.round(Number(params.ct37AdjustDecreaseVnd ?? 0) || 0))
  const ct38 = Math.max(0, Math.round(Number(params.ct38AdjustIncreaseVnd ?? 0) || 0))
  const autoExcludeNonCash = Boolean(params.autoExcludeNonCashFromCt25)

  let ct23 = 0
  let ct24 = 0
  let ct26 = 0
  let ct29 = 0
  let ct30 = 0
  let ct31 = 0
  let ct32 = 0
  let ct33 = 0
  let ct32a = 0
  let sales10OnlyPre = 0
  let sales10OnlyVat = 0
  let sales8Pre = 0
  let sales8Vat = 0
  let sales8InvoiceCount = 0
  let sales8VatSaved = 0
  const sales8AppendixItems: VatSales8AppendixItem[] = []
  let inputCount = 0
  let outputCount = 0
  let nonCashWarningVnd = 0
  let nonCashWarningCount = 0

  const rateMap = new Map<string, { inputPreTax: number; inputVat: number; outputPreTax: number; outputVat: number }>()

  for (const tx of params.transactions) {
    const fx = Number(tx.fxRateDecimal || "1") || 1
    const preTax = Math.round(Number(tx.preTaxAmount || 0) * fx)
    const vat = Math.round(Number(tx.vatAmount || 0) * fx)
    const totalVnd = Math.round(Number(tx.convertedTotalVnd ?? tx.totalAmount ?? preTax + vat))
    const allocations = resolveTxVatBuckets(tx, fx, preTax, vat)

    if (tx.direction === "output") {
      outputCount += 1
      for (const alloc of allocations) {
        const { bucket, preTax: bPreTax, vat: bVat } = alloc
        const stat = rateMap.get(bucket) ?? { inputPreTax: 0, inputVat: 0, outputPreTax: 0, outputVat: 0 }
        stat.outputPreTax += bPreTax
        stat.outputVat += bVat
        rateMap.set(bucket, stat)

        if (bucket === "KCT") {
          ct26 += bPreTax
        } else if (bucket === "KKKNT") {
          ct32a += bPreTax
        } else if (bucket === "0%") {
          ct29 += bPreTax
        } else if (bucket === "5%") {
          ct30 += bPreTax
          ct31 += bVat
        } else if (bucket === "8%") {
          // Under HTKK 01/GTGT + Appendix 43/101/142/204, 8% reduced sales roll into [32]/[33]
          const vatSaved2 = Math.round(bPreTax * 0.02)
          sales8Pre += bPreTax
          sales8Vat += bVat
          sales8InvoiceCount += 1
          sales8VatSaved += vatSaved2
          sales8AppendixItems.push({
            issuedAt: tx.issuedAt ?? "",
            invoiceNumber: tx.invoiceNumber ?? "",
            merchant: tx.merchant || tx.name || "",
            preTaxVnd: bPreTax,
            vat8Vnd: bVat,
            vatSaved2Vnd: vatSaved2
          })
          ct32 += bPreTax
          ct33 += bVat
        } else {
          sales10OnlyPre += bPreTax
          sales10OnlyVat += bVat
          ct32 += bPreTax
          ct33 += bVat
        }
      }
    } else {
      inputCount += 1
      ct23 += preTax
      ct24 += vat
      for (const alloc of allocations) {
        const stat = rateMap.get(alloc.bucket) ?? { inputPreTax: 0, inputVat: 0, outputPreTax: 0, outputVat: 0 }
        stat.inputPreTax += alloc.preTax
        stat.inputVat += alloc.vat
        rateMap.set(alloc.bucket, stat)
      }
      const threshold = resolveNonCashThresholdVnd(tx.issuedAt ?? "", params.nonCashThresholdOverrideVnd)
      if (vat > 0 && totalVnd >= threshold && isCashMethod(tx.paymentMethod)) {
        nonCashWarningVnd += vat
        nonCashWarningCount += 1
      }
    }
  }

  const nonDeductibleInputVatVnd = autoExcludeNonCash ? Math.min(ct24, nonCashWarningVnd) : 0
  const ct25 = Math.max(0, ct24 - nonDeductibleInputVatVnd)
  const ct27 = ct29 + ct30 + ct32 + ct32a
  const ct28 = ct31 + ct33
  const ct34 = ct26 + ct27
  const ct35 = ct28
  const ct36 = ct35 - ct25
  // Official TT 80/2021 formula: [40a]/[41] = [36] - [22] + [37] - [38] - [39a]
  const netAfterAdjust = ct36 - ct22 + ct37 - ct38
  const ct40a = netAfterAdjust > 0 ? netAfterAdjust : 0
  const ct40 = ct40a
  const ct41 = netAfterAdjust < 0 ? Math.abs(netAfterAdjust) : 0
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
    periodFromDmy,
    periodToDmy,
    priorCarryForwardVnd: ct22,
    ct21NoActivity: inputCount === 0 && outputCount === 0,
    ct22PriorDeductibleVnd: ct22,
    ct23InputPreTaxVnd: ct23,
    ct24InputVatVnd: ct24,
    ct25DeductibleInputVatVnd: ct25,
    autoExcludeNonCashFromCt25: autoExcludeNonCash,
    nonDeductibleInputVatVnd,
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
    ct37AdjustDecreaseVnd: ct37,
    ct38AdjustIncreaseVnd: ct38,
    ct40aPayableVnd: ct40a,
    ct40PayableVnd: ct40,
    ct41RemainingDeductibleVnd: ct41,
    ct43NextPeriodCarryForwardVnd: ct43,
    sales10OnlyPreTaxVnd: sales10OnlyPre,
    sales10OnlyVatVnd: sales10OnlyVat,
    sales8ReducedPreTaxVnd: sales8Pre,
    sales8ReducedVatVnd: sales8Vat,
    sales8ReducedInvoiceCount: sales8InvoiceCount,
    sales8VatSavedVnd: sales8VatSaved,
    sales8AppendixItems,
    inputInvoiceCount: inputCount,
    outputInvoiceCount: outputCount,
    nonCashWarningVnd,
    nonCashWarningCount,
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
 * Generates HTKK 5.x compatible XML for Vietnam VAT Return Form 01/GTGT (TT 80/2021/TT-BTC).
 */
export function renderHtkk01GtgtXml(report: VatDeclaration01Report, opts: { address?: string | null; filedDate?: string } = {}): string {
  const filedDate = opts.filedDate || new Date().toISOString().slice(0, 10)
  const kyKKhai =
    report.taxPeriodType === "monthly"
      ? `${String(report.periodNumber).padStart(2, "0")}/${report.year}`
      : `Q${report.periodNumber}/${report.year}`
  const kieuKy = report.taxPeriodType === "monthly" ? "M" : "Q"
  const fallbackBounds = computeTaxPeriodDmyBounds(report.taxPeriodType, report.year, report.periodNumber)
  const kyKKhaiTuNgay = report.periodFromDmy || fallbackBounds.periodFromDmy
  const kyKKhaiDenNgay = report.periodToDmy || fallbackBounds.periodToDmy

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
          <maTKhai>842</maTKhai>
          <tenTKhai>Tờ khai thuế giá trị gia tăng (Mẫu số 01/GTGT)</tenTKhai>
          <moTaBMau>(Ban hành kèm theo Thông tư số 80/2021/TT-BTC)</moTaBMau>
          <pbanTKhaiXML>2.4.9</pbanTKhaiXML>
          <loaiTKhai>C</loaiTKhai>
          <soLan>0</soLan>
          <KyKKhaiThue>
            <kieuKy>${kieuKy}</kieuKy>
            <kyKKhai>${escapeXml(kyKKhai)}</kyKKhai>
            <kyKKhaiTuNgay>${escapeXml(kyKKhaiTuNgay)}</kyKKhaiTuNgay>
            <kyKKhaiDenNgay>${escapeXml(kyKKhaiDenNgay)}</kyKKhaiDenNgay>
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
      <ct37>${report.ct37AdjustDecreaseVnd ?? 0}</ct37>
      <ct38>${report.ct38AdjustIncreaseVnd ?? 0}</ct38>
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

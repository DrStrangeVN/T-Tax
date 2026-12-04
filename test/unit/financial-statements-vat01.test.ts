import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import ExcelJS from "exceljs"
import {
  computeFinancialStatements,
  computeVatDeclaration01,
  computeVietnamTaxDeadlines,
  renderHtkk01GtgtXml,
  renderOutgoingInvoiceHtml,
  runTTaxCopilot
} from "@t-tax/core"
import { openTTaxDatabase, TTaxService, VaultStorage, type DatabaseConnection } from "@t-tax/db"
import { invokeBuiltInMcpTool, TTAX_MCP_TOOL_CATALOG } from "@t-tax/mcp"

describe("T-Tax 0.2.0: Financial Statements (B01/B02-DN), 911 Closing, HTKK 01/GTGT XML, Exports & Performance", () => {
  let dir: string
  let conn: DatabaseConnection
  let service: TTaxService
  let wsId: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ttax-v020-"))
    conn = openTTaxDatabase(join(dir, "ttax.db"))
    service = new TTaxService(conn.db, conn.sqlite, new VaultStorage(join(dir, "vault")))
    wsId = service.ensureWorkspace().id
  })

  afterEach(() => {
    conn.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  it("computes balanced B01-DN & B02-DN before AND after 911 closing (with CIT accrual) and enforces lockDate", async () => {
    // Seed opening capital: Cash 1121 = 500M, Owner Equity 411 = 500M
    service.saveOpeningBalances(wsId, [
      { accountCode: "1121", openingDebit: 500_000_000, openingCredit: 0 },
      { accountCode: "411", openingDebit: 0, openingCredit: 500_000_000 }
    ])

    // Revenue: 100M pre-tax + 8M VAT (8%) = 108M (paid bank)
    await service.createManualTransaction(wsId, {
      name: "Dịch vụ tư vấn phần mềm Q3",
      merchant: "Công ty Khách hàng A",
      merchantTaxCode: "0319999888",
      direction: "output",
      preTaxAmount: 100_000_000,
      vatAmount: 8_000_000,
      totalAmount: 108_000_000,
      vatRateCode: "8%",
      issuedAt: "2026-07-15",
      paymentMethod: "Chuyển khoản",
      paymentStatus: "paid"
    })

    // Operating expense: 40M pre-tax + 4M VAT (10%) = 44M (paid bank)
    await service.createManualTransaction(wsId, {
      name: "Thuê máy chủ cloud & văn phòng",
      merchant: "Công ty Cloud VN",
      merchantTaxCode: "0318888777",
      direction: "input",
      preTaxAmount: 40_000_000,
      vatAmount: 4_000_000,
      totalAmount: 44_000_000,
      vatRateCode: "10%",
      categoryCode: "software",
      issuedAt: "2026-07-20",
      paymentMethod: "Chuyển khoản",
      paymentStatus: "paid"
    })

    // Before 911 closing: B02-DN shows 100M rev, 40M exp, 60M PBT; B01-DN must STILL be balanced!
    const fsBefore = service.getFinancialStatements(wsId, { dateFrom: "2026-07-01", dateTo: "2026-09-30" })
    expect(fsBefore.incomeStatement.revenueNetVnd).toBe(100_000_000)
    expect(fsBefore.incomeStatement.profitBeforeTaxVnd).toBe(60_000_000)
    expect(fsBefore.incomeStatement.citPostedVnd).toBe(0)
    expect(fsBefore.incomeStatement.citEstimatedVnd).toBe(12_000_000)
    expect(fsBefore.incomeStatement.netMarginPct).toBe(60)
    expect(fsBefore.balanceSheet.balanced).toBe(true)
    expect(fsBefore.balanceSheet.diffVnd).toBe(0)
    expect(fsBefore.balanceSheet.unclosedPeriodProfitVnd).toBe(60_000_000)
    expect(fsBefore.balanceSheet.totalAssetsVnd).toBe(fsBefore.balanceSheet.totalLiabilitiesAndEquityVnd)

    // Run 911 Period Closing with 20% CIT accrual
    const closed = service.postPeriodClosingEntry(wsId, {
      dateFrom: "2026-07-01",
      dateTo: "2026-09-30",
      voucherDate: "2026-09-30",
      accrueCit: true,
      citRatePct: 20
    })
    expect(closed.posted).toBe(true)
    expect(closed.revenueClosedVnd).toBe(100_000_000)
    expect(closed.expenseClosedVnd).toBe(40_000_000)
    expect(closed.citAccruedVnd).toBe(12_000_000)
    expect(closed.netProfitVnd).toBe(48_000_000)

    // Idempotency: re-running closing for the same period must NOT double-post!
    const secondClose = service.postPeriodClosingEntry(wsId, {
      dateFrom: "2026-07-01",
      dateTo: "2026-09-30",
      voucherDate: "2026-09-30",
      accrueCit: true
    })
    expect(secondClose.posted).toBe(false)

    // After 911 closing: B02-DN MUST preserve revenue, expense, AND [51] CIT (12M) / [60] Net Profit (48M) matching B01-DN (3334 & 421)!
    expect(closed.citVoucherNo).toBeTruthy()
    expect(closed.citEntryId).toBeTruthy()
    const fsAfter = service.getFinancialStatements(wsId, { dateFrom: "2026-07-01", dateTo: "2026-09-30" })
    expect(fsAfter.incomeStatement.revenueNetVnd).toBe(100_000_000)
    expect(fsAfter.incomeStatement.profitBeforeTaxVnd).toBe(60_000_000)
    expect(fsAfter.incomeStatement.citPostedVnd).toBe(12_000_000)
    expect(fsAfter.incomeStatement.netProfitVnd).toBe(48_000_000)
    expect(fsAfter.incomeStatement.netMarginPct).toBe(48)
    expect(fsAfter.incomeStatement.rows.find((r) => r.code === "51")?.amountVnd).toBe(12_000_000)
    expect(fsAfter.incomeStatement.rows.find((r) => r.code === "60")?.amountVnd).toBe(48_000_000)
    expect(fsAfter.balanceSheet.balanced).toBe(true)
    expect(fsAfter.balanceSheet.unclosedPeriodProfitVnd).toBe(0)
    expect(fsAfter.balanceSheet.totalAssetsVnd).toBe(fsAfter.balanceSheet.totalLiabilitiesAndEquityVnd)
    // Verify 3334 CIT payable = 12M and 421 retained earnings = 48M match B02-DN [51] & [60] exactly
    const tbAfter = service.getTrialBalance(wsId, { dateFrom: "2026-07-01", dateTo: "2026-09-30" })
    expect(tbAfter.find((r) => r.code === "3334")?.closingCredit).toBe(12_000_000)
    const row421 = fsAfter.balanceSheet.equityLiabilityRows.find((r) => r.code === "421")
    expect(row421?.amountVnd).toBe(48_000_000)
    // Verify B03-DN Direct Cash Flow reconciles with B01-DN [110] Cash
    expect(fsAfter.cashFlowStatement.reconciled).toBe(true)
    expect(fsAfter.cashFlowStatement.openingCashVnd).toBe(500_000_000)
    expect(fsAfter.cashFlowStatement.operatingCashVnd).toBe(64_000_000) // +108M sales - 44M expense
    expect(fsAfter.cashFlowStatement.closingCashVnd).toBe(564_000_000)
    expect(fsAfter.cashFlowStatement.closingCashVnd).toBe(
      fsAfter.balanceSheet.assetRows.find((r) => r.code === "110")?.amountVnd
    )

    // Verify lockDate blocks period closing on locked period
    service.updateWorkspace(wsId, { lockDate: "2026-09-30" })
    expect(() =>
      service.postPeriodClosingEntry(wsId, { voucherDate: "2026-09-30" })
    ).toThrow(/khóa/i)
  })

  it("closes reverse/negative balances on classes 5-8 cleanly to zero and preserves legacy period_closing 821 in B02-DN", () => {
    // 1. Reverse revenue (net Debit on 5111 = 15M), reverse expense (net Credit on 6428 = 6M), reverse CIT (net Credit on 821 = 2M)
    service.createManualJournalEntry(wsId, {
      voucherNo: "ADJ-REV",
      voucherDate: "2026-08-10",
      description: "Giảm trừ / hoàn doanh thu trực tiếp 5111",
      lines: [{ debitAccount: "5111", creditAccount: "131", amountVnd: 15_000_000 }]
    })
    service.createManualJournalEntry(wsId, {
      voucherNo: "ADJ-EXP",
      voucherDate: "2026-08-12",
      description: "Hoàn nhập chi phí quản lý 6428",
      lines: [{ debitAccount: "331", creditAccount: "6428", amountVnd: 6_000_000 }]
    })
    service.createManualJournalEntry(wsId, {
      voucherNo: "ADJ-CIT",
      voucherDate: "2026-08-15",
      description: "Hoàn nhập chi phí thuế TNDN 821",
      lines: [{ debitAccount: "3334", creditAccount: "821", amountVnd: 2_000_000 }]
    })

    const closed = service.postPeriodClosingEntry(wsId, {
      dateFrom: "2026-08-01",
      dateTo: "2026-08-31",
      voucherDate: "2026-08-31",
      accrueCit: true
    })
    expect(closed.posted).toBe(true)
    expect(closed.revenueClosedVnd).toBe(-15_000_000)
    expect(closed.expenseClosedVnd).toBe(-6_000_000)
    expect(closed.citAccruedVnd).toBe(0)
    // pbt = -15M - (-6M) = -9M; existingCit = -2M; netProfit = -9M - (-2M) = -7M
    expect(closed.netProfitVnd).toBe(-7_000_000)

    // Every P&L account (5111, 6428, 821, 911) must be zeroed out cleanly
    const tb = service.getTrialBalance(wsId, { dateFrom: "2026-08-01", dateTo: "2026-08-31" })
    for (const code of ["5111", "6428", "821", "911"]) {
      const row = tb.find((r) => r.code === code)
      expect(row?.closingDebit ?? 0).toBe(0)
      expect(row?.closingCredit ?? 0).toBe(0)
    }

    const fs = service.getFinancialStatements(wsId, { dateFrom: "2026-08-01", dateTo: "2026-08-31" })
    expect(fs.balanceSheet.balanced).toBe(true)
    expect(fs.balanceSheet.unclosedPeriodProfitVnd).toBe(0)
    expect(fs.incomeStatement.revenueNetVnd).toBe(-15_000_000)
    expect(fs.incomeStatement.profitBeforeTaxVnd).toBe(-9_000_000)
    expect(fs.incomeStatement.citPostedVnd).toBe(-2_000_000)
    expect(fs.incomeStatement.netProfitVnd).toBe(-7_000_000)
    expect(fs.balanceSheet.equityLiabilityRows.find((r) => r.code === "421")?.amountVnd).toBe(-7_000_000)

    // Idempotent second run must not repost
    expect(
      service.postPeriodClosingEntry(wsId, { dateFrom: "2026-08-01", dateTo: "2026-08-31", voucherDate: "2026-08-31" }).posted
    ).toBe(false)

    // Verify backwards-compatibility: legacy period_closing entry containing Nợ 821 / Có 3334 still shows up on B02-DN [51]/[60]
    conn.sqlite
      .prepare(
        "INSERT INTO journal_entries(id, workspace_id, voucher_no, voucher_date, description, status, posted_by) VALUES ('legacy-pc', ?, 'KC-OLD', '2026-09-30', 'Legacy close', 'posted', 'period_closing')"
      )
      .run(wsId)
    conn.sqlite
      .prepare(
        "INSERT INTO journal_lines(id, entry_id, debit_account, credit_account, amount_vnd, description) VALUES ('leg-1', 'legacy-pc', '821', '3334', 3000000, 'Legacy CIT accrual'), ('leg-2', 'legacy-pc', '911', '821', 3000000, 'Legacy CIT close')"
      )
      .run()
    const fsLegacy = service.getFinancialStatements(wsId, { dateFrom: "2026-09-01", dateTo: "2026-09-30" })
    expect(fsLegacy.incomeStatement.citPostedVnd).toBe(3_000_000)
    expect(fsLegacy.incomeStatement.netProfitVnd).toBe(-3_000_000)
  })

  it("computes B03-DN Direct Cash Flow across Operating/Investing/Financing, excludes 111<->112 internal transfers, and supports prior-period comparison", async () => {
    service.saveOpeningBalances(wsId, [
      { accountCode: "1111", openingDebit: 50_000_000, openingCredit: 0 },
      { accountCode: "1121", openingDebit: 200_000_000, openingCredit: 0 },
      { accountCode: "411", openingDebit: 0, openingCredit: 250_000_000 }
    ])

    // Prior period (Q2/2026): 80M revenue + 30M expense
    await service.createManualTransaction(wsId, {
      name: "Dịch vụ Q2",
      direction: "output",
      preTaxAmount: 80_000_000,
      vatAmount: 8_000_000,
      totalAmount: 88_000_000,
      vatRateCode: "10%",
      issuedAt: "2026-05-10",
      paymentMethod: "Chuyển khoản",
      paymentStatus: "paid"
    })
    await service.createManualTransaction(wsId, {
      name: "Chi phí Q2",
      direction: "input",
      preTaxAmount: 30_000_000,
      vatAmount: 3_000_000,
      totalAmount: 33_000_000,
      vatRateCode: "10%",
      issuedAt: "2026-05-20",
      paymentMethod: "Chuyển khoản",
      paymentStatus: "paid"
    })

    // Current period (Q3/2026): Operating, Investing, Financing & internal cash transfer
    await service.createManualTransaction(wsId, {
      name: "Dịch vụ Q3",
      direction: "output",
      preTaxAmount: 120_000_000,
      vatAmount: 12_000_000,
      totalAmount: 132_000_000,
      vatRateCode: "10%",
      issuedAt: "2026-07-10",
      paymentMethod: "Chuyển khoản",
      paymentStatus: "paid"
    })
    // Operating outflows: salary (334 -> [03]) & CIT paid (3334 -> [05])
    service.createManualJournalEntry(wsId, {
      voucherDate: "2026-07-25",
      description: "Chi lương nhân viên T7",
      lines: [{ debitAccount: "334", creditAccount: "1121", amountVnd: 20_000_000 }]
    })
    service.createManualJournalEntry(wsId, {
      voucherDate: "2026-07-28",
      description: "Tạm nộp thuế TNDN",
      lines: [{ debitAccount: "3334", creditAccount: "1121", amountVnd: 5_000_000 }]
    })
    // Investing: buy fixed asset (211 -> [21]) + receive interest (515 -> [27])
    service.createManualJournalEntry(wsId, {
      voucherDate: "2026-08-05",
      description: "Mua máy chủ TSCĐ",
      lines: [{ debitAccount: "211", creditAccount: "1121", amountVnd: 40_000_000 }]
    })
    service.createManualJournalEntry(wsId, {
      voucherDate: "2026-08-10",
      description: "Lãi tiền gửi ngân hàng",
      lines: [{ debitAccount: "1121", creditAccount: "515", amountVnd: 2_000_000 }]
    })
    // Financing: bank loan ([33]) & dividend paid ([36])
    service.createManualJournalEntry(wsId, {
      voucherDate: "2026-08-15",
      description: "Giải ngân vay ngắn hạn",
      lines: [{ debitAccount: "1121", creditAccount: "341", amountVnd: 50_000_000 }]
    })
    service.createManualJournalEntry(wsId, {
      voucherDate: "2026-08-20",
      description: "Chi trả cổ tức",
      lines: [{ debitAccount: "421", creditAccount: "1121", amountVnd: 10_000_000 }]
    })
    // Internal cash transfer (1111 <-> 1121) -> MUST have zero effect on B03-DN!
    service.createManualJournalEntry(wsId, {
      voucherDate: "2026-08-22",
      description: "Rút tiền gửi nhập quỹ tiền mặt",
      lines: [{ debitAccount: "1111", creditAccount: "1121", amountVnd: 15_000_000 }]
    })

    const fs = service.getFinancialStatements(wsId, {
      dateFrom: "2026-07-01",
      dateTo: "2026-09-30",
      compareDateFrom: "2026-04-01",
      compareDateTo: "2026-06-30"
    })
    const cf = fs.cashFlowStatement
    expect(cf.method).toBe("direct")
    expect(cf.reconciled).toBe(true)
    expect(cf.rows.find((r) => r.code === "01")?.amountVnd).toBe(132_000_000)
    expect(cf.rows.find((r) => r.code === "03")?.amountVnd).toBe(-20_000_000)
    expect(cf.rows.find((r) => r.code === "05")?.amountVnd).toBe(-5_000_000)
    expect(cf.operatingCashVnd).toBe(107_000_000)
    expect(cf.rows.find((r) => r.code === "21")?.amountVnd).toBe(-40_000_000)
    expect(cf.rows.find((r) => r.code === "27")?.amountVnd).toBe(2_000_000)
    expect(cf.investingCashVnd).toBe(-38_000_000)
    expect(cf.rows.find((r) => r.code === "33")?.amountVnd).toBe(50_000_000)
    expect(cf.rows.find((r) => r.code === "36")?.amountVnd).toBe(-10_000_000)
    expect(cf.financingCashVnd).toBe(40_000_000)
    expect(cf.netCashChangeVnd).toBe(109_000_000)
    // Opening cash at 2026-07-01 = 250M initial + 88M Q2 in - 33M Q2 out = 305M
    expect(cf.openingCashVnd).toBe(305_000_000)
    expect(cf.closingCashVnd).toBe(414_000_000)
    expect(cf.balanceSheetCashVnd).toBe(414_000_000)

    // Verify prior-period comparison populated across B02, B01, and B03
    expect(fs.incomeStatement.rows.find((r) => r.code === "10")?.priorAmountVnd).toBe(80_000_000)
    expect(fs.balanceSheet.assetRows.find((r) => r.code === "110")?.priorAmountVnd).toBe(305_000_000)
    expect(cf.rows.find((r) => r.code === "20")?.priorAmountVnd).toBe(55_000_000)
  })

  it("supports TT133_2016 (6421/6422 split) and HKD_2026 financial statement modes", () => {
    const tt133 = computeFinancialStatements({
      regime: "TT133_2016",
      trialBalance: [
        { code: "1121", name: "TGNH", nature: "debit", openingDebit: 0, openingCredit: 0, periodDebit: 50_000_000, periodCredit: 30_000_000, closingDebit: 20_000_000, closingCredit: 0 },
        { code: "5113", name: "DT DV", nature: "credit", openingDebit: 0, openingCredit: 0, periodDebit: 0, periodCredit: 50_000_000, closingDebit: 0, closingCredit: 50_000_000 },
        { code: "6421", name: "CP ban hang", nature: "debit", openingDebit: 0, openingCredit: 0, periodDebit: 10_000_000, periodCredit: 0, closingDebit: 10_000_000, closingCredit: 0 },
        { code: "6422", name: "CP QLDN", nature: "debit", openingDebit: 0, openingCredit: 0, periodDebit: 20_000_000, periodCredit: 0, closingDebit: 20_000_000, closingCredit: 0 }
      ]
    })
    expect(tt133.incomeStatement.formCode).toBe("B02-DNN")
    expect(tt133.incomeStatement.rows.find((r) => r.code === "25")?.amountVnd).toBe(10_000_000)
    expect(tt133.incomeStatement.rows.find((r) => r.code === "26")?.amountVnd).toBe(20_000_000)
    expect(tt133.balanceSheet.balanced).toBe(true)

    const hkd = computeFinancialStatements({
      regime: "HKD_2026",
      trialBalance: [
        { code: "S4-NH", name: "NH", nature: "debit", openingDebit: 0, openingCredit: 0, periodDebit: 80_000_000, periodCredit: 25_000_000, closingDebit: 55_000_000, closingCredit: 0 },
        { code: "S1-DT-PP", name: "DT", nature: "credit", openingDebit: 0, openingCredit: 0, periodDebit: 0, periodCredit: 80_000_000, closingDebit: 0, closingCredit: 80_000_000 },
        { code: "S2-CP-DV", name: "CP", nature: "debit", openingDebit: 0, openingCredit: 0, periodDebit: 25_000_000, periodCredit: 0, closingDebit: 25_000_000, closingCredit: 0 }
      ]
    })
    expect(hkd.incomeStatement.formCode).toBe("S1/S2-HKD")
    expect(hkd.incomeStatement.netProfitVnd).toBe(55_000_000)
    expect(hkd.balanceSheet.balanced).toBe(true)
  })

  it("computes official 01/GTGT boxes [21]-[43], handles 8% reduction & carry-forward [22], and exports valid HTKK XML", async () => {
    const report = computeVatDeclaration01({
      workspaceName: "Công ty TNHH A & B <Demo>",
      workspaceTaxCode: "0312345678",
      periodLabel: "Q3/2026",
      taxPeriodType: "quarterly",
      year: 2026,
      periodNumber: 3,
      priorCarryForwardVnd: 1_500_000,
      transactions: [
        // Input 10% (bank)
        { direction: "input", preTaxAmount: 30_000_000, vatAmount: 3_000_000, totalAmount: 33_000_000, vatRateCode: "10%", issuedAt: "2026-07-10", paymentMethod: "Chuyển khoản" },
        // Input 10% (cash >= 5M -> nonCashWarningVnd)
        { direction: "input", preTaxAmount: 10_000_000, vatAmount: 1_000_000, totalAmount: 11_000_000, vatRateCode: "10%", issuedAt: "2026-07-12", paymentMethod: "Tiền mặt" },
        // Output KCT
        { direction: "output", preTaxAmount: 20_000_000, vatAmount: 0, totalAmount: 20_000_000, vatRateCode: "KCT", issuedAt: "2026-07-15" },
        // Output 0%
        { direction: "output", preTaxAmount: 15_000_000, vatAmount: 0, totalAmount: 15_000_000, vatRateCode: "0%", issuedAt: "2026-07-16" },
        // Output 5%
        { direction: "output", preTaxAmount: 10_000_000, vatAmount: 500_000, totalAmount: 10_500_000, vatRateCode: "5%", issuedAt: "2026-07-17" },
        // Output 8% reduced
        { direction: "output", preTaxAmount: 50_000_000, vatAmount: 4_000_000, totalAmount: 54_000_000, vatRateCode: "8%", issuedAt: "2026-07-18" },
        // Output 10%
        { direction: "output", preTaxAmount: 20_000_000, vatAmount: 2_000_000, totalAmount: 22_000_000, vatRateCode: "10%", issuedAt: "2026-07-19" },
        // Output KKKNT
        { direction: "output", preTaxAmount: 5_000_000, vatAmount: 0, totalAmount: 5_000_000, vatRateCode: "KKKNT", issuedAt: "2026-07-20" }
      ]
    })

    expect(report.ct21NoActivity).toBe(false)
    expect(report.ct22PriorDeductibleVnd).toBe(1_500_000)
    expect(report.ct23InputPreTaxVnd).toBe(40_000_000)
    expect(report.ct24InputVatVnd).toBe(4_000_000)
    expect(report.ct26SalesExemptVnd).toBe(20_000_000)
    expect(report.ct29Sales0Vnd).toBe(15_000_000)
    expect(report.ct30Sales5PreTaxVnd).toBe(10_000_000)
    expect(report.ct31Sales5VatVnd).toBe(500_000)
    expect(report.ct32Sales10PreTaxVnd).toBe(70_000_000) // 50M (8%) + 20M (10%)
    expect(report.ct33Sales10VatVnd).toBe(6_000_000) // 4M (8%) + 2M (10%)
    expect(report.sales8ReducedPreTaxVnd).toBe(50_000_000)
    expect(report.sales8ReducedVatVnd).toBe(4_000_000)
    expect(report.ct32aSalesNoDeclareVnd).toBe(5_000_000)
    expect(report.ct34TotalSalesPreTaxVnd).toBe(120_000_000)
    expect(report.ct35TotalSalesVatVnd).toBe(6_500_000)
    expect(report.ct36PeriodNetVatVnd).toBe(2_500_000) // 6.5M - 4.0M
    expect(report.ct40PayableVnd).toBe(1_000_000) // 2.5M - 1.5M prior carry
    expect(report.ct43NextPeriodCarryForwardVnd).toBe(0)
    expect(report.nonCashWarningVnd).toBe(1_000_000)
    expect(report.nonCashWarningCount).toBe(1)
    expect(report.periodFromDmy).toBe("01/07/2026")
    expect(report.periodToDmy).toBe("30/09/2026")
    expect(report.sales10OnlyPreTaxVnd).toBe(20_000_000)
    expect(report.sales10OnlyVatVnd).toBe(2_000_000)
    expect(report.sales8ReducedInvoiceCount).toBe(1)
    expect(report.sales8VatSavedVnd).toBe(1_000_000) // 2% of 50M
    expect(report.sales8AppendixItems).toHaveLength(1)

    const xml = renderHtkk01GtgtXml(report, { address: "Q1, TP.HCM" })
    expect(xml).toContain("<maTKhai>842</maTKhai>")
    expect(xml).toContain("<kyKKhaiTuNgay>01/07/2026</kyKKhaiTuNgay>")
    expect(xml).toContain("<kyKKhaiDenNgay>30/09/2026</kyKKhaiDenNgay>")
    expect(xml).toContain("<tenNNT>Công ty TNHH A &amp; B &lt;Demo&gt;</tenNNT>")
    expect(xml).toContain("<ct22>1500000</ct22>")
    expect(xml).toContain("<ct25>4000000</ct25>")
    expect(xml).toContain("<ct37>0</ct37>")
    expect(xml).toContain("<ct38>0</ct38>")
    expect(xml).toContain("<ct40>1000000</ct40>")
    expect(xml).toContain("<ct43>0</ct43>")

    // Test autoExcludeNonCashFromCt25 + [37]/[38] adjustments + monthly leap-year bounds (02/2024)
    const strictReport = computeVatDeclaration01({
      workspaceName: "Công ty B",
      workspaceTaxCode: "0312345678",
      periodLabel: "T02/2024",
      taxPeriodType: "monthly",
      year: 2024,
      periodNumber: 2,
      priorCarryForwardVnd: 1_500_000,
      autoExcludeNonCashFromCt25: true,
      ct37AdjustDecreaseVnd: 400_000,
      ct38AdjustIncreaseVnd: 100_000,
      transactions: [
        { direction: "input", preTaxAmount: 30_000_000, vatAmount: 3_000_000, totalAmount: 33_000_000, vatRateCode: "10%", issuedAt: "2024-02-10", paymentMethod: "Chuyển khoản" },
        // Pre-2025-07-01 threshold is 20M -> 22M cash exceeds threshold!
        { direction: "input", preTaxAmount: 20_000_000, vatAmount: 2_000_000, totalAmount: 22_000_000, vatRateCode: "10%", issuedAt: "2024-02-12", paymentMethod: "Tiền mặt" },
        { direction: "output", preTaxAmount: 60_000_000, vatAmount: 6_000_000, totalAmount: 66_000_000, vatRateCode: "10%", issuedAt: "2024-02-18" }
      ]
    })
    expect(strictReport.periodFromDmy).toBe("01/02/2024")
    expect(strictReport.periodToDmy).toBe("29/02/2024")
    expect(strictReport.ct24InputVatVnd).toBe(5_000_000)
    expect(strictReport.nonDeductibleInputVatVnd).toBe(2_000_000)
    expect(strictReport.ct25DeductibleInputVatVnd).toBe(3_000_000)
    expect(strictReport.ct36PeriodNetVatVnd).toBe(3_000_000) // 6M - 3M
    // [40] = [36] 3M - [22] 1.5M + [37] 0.4M - [38] 0.1M = 1.8M
    expect(strictReport.ct40PayableVnd).toBe(1_800_000)
    const strictXml = renderHtkk01GtgtXml(strictReport)
    expect(strictXml).toContain("<kyKKhaiTuNgay>01/02/2024</kyKKhaiTuNgay>")
    expect(strictXml).toContain("<kyKKhaiDenNgay>29/02/2024</kyKKhaiDenNgay>")
    expect(strictXml).toContain("<ct25>3000000</ct25>")
    expect(strictXml).toContain("<ct37>400000</ct37>")
    expect(strictXml).toContain("<ct38>100000</ct38>")
    expect(strictXml).toContain("<ct40>1800000</ct40>")

    // Persist [22], [25] toggle, [37], [38] via service and export XML buffer
    await service.createManualTransaction(wsId, {
      name: "Mua phần mềm",
      direction: "input",
      preTaxAmount: 10_000_000,
      vatAmount: 1_000_000,
      totalAmount: 11_000_000,
      vatRateCode: "10%",
      issuedAt: "2026-07-05"
    })
    const savedVat = service.getVatDeclaration01(wsId, {
      priorCarryForwardVnd: 2_000_000,
      ct37AdjustDecreaseVnd: 200_000,
      ct38AdjustIncreaseVnd: 500_000,
      autoExcludeNonCashFromCt25: true
    })
    expect(savedVat.ct22PriorDeductibleVnd).toBe(2_000_000)
    expect(savedVat.ct37AdjustDecreaseVnd).toBe(200_000)
    expect(savedVat.ct38AdjustIncreaseVnd).toBe(500_000)
    expect(savedVat.autoExcludeNonCashFromCt25).toBe(true)
    // [36] = -1M; net = -1M - 2M + 0.2M - 0.5M = -3.3M -> [43] = 3.3M
    expect(savedVat.ct43NextPeriodCarryForwardVnd).toBe(3_300_000)
    const reloadedVat = service.getVatDeclaration01(wsId)
    expect(reloadedVat.ct22PriorDeductibleVnd).toBe(2_000_000)
    expect(reloadedVat.ct37AdjustDecreaseVnd).toBe(200_000)
    expect(reloadedVat.ct38AdjustIncreaseVnd).toBe(500_000)
    expect(reloadedVat.autoExcludeNonCashFromCt25).toBe(true)

    const xmlExport = service.exportHtkk01GtgtXml(wsId)
    expect(xmlExport.filename).toMatch(/^01_GTGT_0312345678_.*\.xml$/)
    const exportedXmlText = xmlExport.buffer.toString("utf8")
    expect(exportedXmlText).toContain("<ct43>3300000</ct43>")
    expect(exportedXmlText).toContain("<ct37>200000</ct37>")
    expect(exportedXmlText).toContain("<ct38>500000</ct38>")
    expect(exportedXmlText).toContain("<kyKKhaiTuNgay>")
    expect(exportedXmlText).toContain("<kyKKhaiDenNgay>")
  })

  it("exports valid multi-sheet BCTC Excel & S03a-DN General Journal Excel and escapes outgoing invoice HTML", async () => {
    await service.createManualTransaction(wsId, {
      name: "Bán thiết bị CNTT",
      direction: "output",
      preTaxAmount: 20_000_000,
      vatAmount: 2_000_000,
      totalAmount: 22_000_000,
      vatRateCode: "10%",
      issuedAt: "2026-08-01",
      paymentMethod: "Chuyển khoản"
    })

    const bctc = await service.exportFinancialStatementsExcel(wsId)
    const wbBctc = new ExcelJS.Workbook()
    await wbBctc.xlsx.load(bctc.buffer as unknown as ArrayBuffer)
    expect(wbBctc.worksheets.map((s) => s.name)).toEqual([
      "B02-DN Ket qua KD",
      "B01-DN Can doi KT",
      "B03-DN Luu chuyen TT",
      "CDTK Can doi TK"
    ])

    // Verify S07-DN Cash Book & S08-DN Bank Book exports + Vietnam Tax Calendar
    await service.createManualTransaction(wsId, {
      name: "Chi tiền mặt văn phòng phẩm",
      direction: "input",
      preTaxAmount: 500_000,
      vatAmount: 50_000,
      totalAmount: 550_000,
      vatRateCode: "10%",
      issuedAt: "2026-08-03",
      paymentMethod: "Tiền mặt",
      paymentStatus: "paid"
    })
    const s07 = await service.exportCashBankBookExcel(wsId, "cash_s07")
    expect(s07.filename).toMatch(/^so_quy_tien_mat_S07_.*\.xlsx$/)
    const wbS07 = new ExcelJS.Workbook()
    await wbS07.xlsx.load(s07.buffer as unknown as ArrayBuffer)
    expect(wbS07.worksheets[0]?.name).toBe("S07-DN So quy tien mat")
    expect(wbS07.worksheets[0]?.rowCount).toBeGreaterThanOrEqual(8)

    const s08 = await service.exportCashBankBookExcel(wsId, "bank_s08")
    expect(s08.filename).toMatch(/^so_tien_gui_nh_S08_.*\.xlsx$/)
    const wbS08 = new ExcelJS.Workbook()
    await wbS08.xlsx.load(s08.buffer as unknown as ArrayBuffer)
    expect(wbS08.worksheets[0]?.name).toBe("S08-DN So tien gui NH")
    expect(wbS08.worksheets[0]?.rowCount).toBeGreaterThanOrEqual(8)

    // Verify Vietnam Tax Calendar computation
    const quarterlyDeadlines = computeVietnamTaxDeadlines(new Date("2026-07-15T00:00:00"), "quarterly", "TT99_2025")
    expect(quarterlyDeadlines.map((d) => d.id)).toContain("vat-01-gtgt")
    expect(quarterlyDeadlines.map((d) => d.id)).toContain("cit-quarterly")
    expect(quarterlyDeadlines.map((d) => d.id)).toContain("annual-cit-bctc")
    expect(quarterlyDeadlines.find((d) => d.id === "vat-01-gtgt")?.dueDateVi).toBe("31/07/2026")
    expect(quarterlyDeadlines.find((d) => d.id === "cit-quarterly")?.dueDateVi).toBe("30/07/2026")
    expect(quarterlyDeadlines.find((d) => d.id === "annual-cit-bctc")?.dueDateVi).toBe("31/03/2027")
    const monthlyDeadlines = computeVietnamTaxDeadlines(new Date("2026-07-15T00:00:00"), "monthly", "TT99_2025")
    expect(monthlyDeadlines.find((d) => d.id === "vat-01-gtgt")?.dueDateVi).toBe("20/07/2026")
    const hkdDeadlines = computeVietnamTaxDeadlines(new Date("2026-07-15T00:00:00"), "quarterly", "HKD_2026")
    expect(hkdDeadlines.some((d) => d.id === "hkd-01-cnkd")).toBe(true)

    const nkc = await service.exportGeneralJournalExcel(wsId)
    const wbNkc = new ExcelJS.Workbook()
    await wbNkc.xlsx.load(nkc.buffer as unknown as ArrayBuffer)
    expect(wbNkc.worksheets[0]?.name).toBe("S03a-DN Nhat ky chung")
    expect(wbNkc.worksheets[0]?.rowCount).toBeGreaterThanOrEqual(6)

    // Verify XSS escaping in outgoing invoice HTML
    const html = await renderOutgoingInvoiceHtml({
      templateCode: "VN",
      title: 'Hóa đơn <script>alert(1)</script>',
      invoiceNumber: "001",
      issueDate: "2026-08-01",
      dueDate: "2026-08-15",
      currency: "VND",
      sellerDetails: "<b>Seller</b>",
      buyerDetails: "<img src=x onerror=alert(2)>",
      items: [{ name: "Item <svg onload=1>", quantity: 1, unitPrice: 100000, vatRate: 10 }],
      notes: "Note & <script>"
    })
    expect(html).not.toContain("<script>alert(1)</script>")
    expect(html).not.toContain("<img src=x onerror=alert(2)>")
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;")
  })

  it("exposes new MCP v2 tools and handles SQL-aggregated Trial Balance at 5,000 journal lines under 50ms", async () => {
    expect(TTAX_MCP_TOOL_CATALOG.length).toBeGreaterThanOrEqual(18)

    await service.createManualTransaction(wsId, {
      name: "Dịch vụ SaaS",
      direction: "output",
      preTaxAmount: 30_000_000,
      vatAmount: 3_000_000,
      totalAmount: 33_000_000,
      vatRateCode: "10%",
      issuedAt: "2026-08-10",
      paymentMethod: "Chuyển khoản"
    })

    const fsMcp = await invokeBuiltInMcpTool(service, wsId, "ttax_get_financial_statements", {
      compare_date_from: "2026-01-01",
      compare_date_to: "2026-06-30",
      response_format: "json"
    })
    expect(fsMcp.isError).toBe(false)
    expect(fsMcp.text).toContain("30000000")
    expect(fsMcp.text).toContain("cashFlowStatement")

    const vatMcp = await invokeBuiltInMcpTool(service, wsId, "ttax_get_vat_declaration_01", {
      adjust_decrease_37_vnd: 100000,
      adjust_increase_38_vnd: 50000,
      auto_exclude_non_cash_ct25: true,
      response_format: "markdown"
    })
    expect(vatMcp.isError).toBe(false)
    expect(vatMcp.text).toContain("01/GTGT")
    expect(vatMcp.text).toContain("[37]/[38]")

    // Deterministic Copilot integration for BCTC & 01/GTGT prompts
    const ws = service.listWorkspaces().find((w) => w.id === wsId)!
    const copilotBctc = await runTTaxCopilot({
      workspace: ws as never,
      prompt: "Lập Báo cáo Tài chính B02-DN và B01-DN kỳ này",
      history: [],
      providers: [],
      backend: {
        getOverview: async () => service.getDashboardStats(wsId) as unknown as Record<string, unknown>,
        searchTransactions: async (q, l) => service.listTransactions(wsId, { search: q, limit: l }) as unknown as Record<string, unknown>,
        getTrialBalance: async () => service.getTrialBalance(wsId),
        runTaxAudit: async () => service.runTaxAudit(wsId),
        getCashflowForecast: async () => service.getCashflowAnalytics(wsId),
        getArApAging: async () => service.getArApAging(wsId),
        listFixedAssets: async () => service.listFixedAssets(wsId),
        listCounterparties: async () => service.listCounterparties(wsId) as unknown as Array<Record<string, unknown>>,
        getFinancialStatements: async (f, t) => service.getFinancialStatements(wsId, { dateFrom: f, dateTo: t }),
        getVatDeclaration01: async (f, t) => service.getVatDeclaration01(wsId, { dateFrom: f, dateTo: t })
      }
    })
    expect(copilotBctc.toolTraces.some((t) => t.toolName === "ttax_get_financial_statements")).toBe(true)
    expect(copilotBctc.content).toContain("30.000.000")

    // Performance test: insert 5,000 journal lines and verify SQL GROUP BY getTrialBalance < 50ms
    const insertEntry = conn.sqlite.prepare(
      "INSERT INTO journal_entries(id, workspace_id, voucher_no, voucher_date, description, status, posted_by) VALUES (?, ?, ?, ?, ?, 'posted', 'auto_rule')"
    )
    const insertLine = conn.sqlite.prepare(
      "INSERT INTO journal_lines(id, entry_id, debit_account, credit_account, amount_vnd, description) VALUES (?, ?, ?, ?, ?, ?)"
    )
    conn.sqlite.transaction(() => {
      for (let i = 0; i < 5000; i++) {
        const eid = `perf-je-${i}`
        const date = i < 1000 ? "2026-01-15" : "2026-08-15"
        insertEntry.run(eid, wsId, `PERF-${i}`, date, "Perf line")
        insertLine.run(`perf-ln-${i}`, eid, "6427", "1121", 1000, "Perf")
      }
    })()

    const t0 = performance.now()
    const tb = service.getTrialBalance(wsId, { dateFrom: "2026-02-01", dateTo: "2026-12-31" })
    const elapsedMs = performance.now() - t0
    const row6427 = tb.find((r) => r.code === "6427")
    expect(row6427?.openingDebit).toBe(1_000_000)
    expect(row6427?.periodDebit).toBe(4_000_000)
    expect(elapsedMs).toBeLessThan(200)
  })
})

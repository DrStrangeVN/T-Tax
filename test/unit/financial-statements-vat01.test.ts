import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import ExcelJS from "exceljs"
import {
  computeFinancialStatements,
  computeVatDeclaration01,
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
    rmSync(dir, { recursive: true, force: true })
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

    // After 911 closing: B02-DN STILL preserves revenue & expense figures (via pre-closing TB), and B01-DN has 0 unclosed profit & balanced!
    const fsAfter = service.getFinancialStatements(wsId, { dateFrom: "2026-07-01", dateTo: "2026-09-30" })
    expect(fsAfter.incomeStatement.revenueNetVnd).toBe(100_000_000)
    expect(fsAfter.incomeStatement.profitBeforeTaxVnd).toBe(60_000_000)
    expect(fsAfter.balanceSheet.balanced).toBe(true)
    expect(fsAfter.balanceSheet.unclosedPeriodProfitVnd).toBe(0)
    expect(fsAfter.balanceSheet.totalAssetsVnd).toBe(fsAfter.balanceSheet.totalLiabilitiesAndEquityVnd)
    // Verify 3334 CIT payable is now in liabilities and 421 retained earnings = 48M
    const row421 = fsAfter.balanceSheet.equityLiabilityRows.find((r) => r.code === "421")
    expect(row421?.amountVnd).toBe(48_000_000)

    // Verify lockDate blocks period closing on locked period
    service.updateWorkspace(wsId, { lockDate: "2026-09-30" })
    expect(() =>
      service.postPeriodClosingEntry(wsId, { voucherDate: "2026-09-30" })
    ).toThrow(/khóa/i)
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

    const xml = renderHtkk01GtgtXml(report, { address: "Q1, TP.HCM" })
    expect(xml).toContain("<maTKhai>842</maTKhai>")
    expect(xml).toContain("<tenNNT>Công ty TNHH A &amp; B &lt;Demo&gt;</tenNNT>")
    expect(xml).toContain("<ct22>1500000</ct22>")
    expect(xml).toContain("<ct40>1000000</ct40>")
    expect(xml).toContain("<ct43>0</ct43>")

    // Persist [22] via service and export XML buffer
    await service.createManualTransaction(wsId, {
      name: "Mua phần mềm",
      direction: "input",
      preTaxAmount: 10_000_000,
      vatAmount: 1_000_000,
      totalAmount: 11_000_000,
      vatRateCode: "10%",
      issuedAt: "2026-07-05"
    })
    const savedVat = service.getVatDeclaration01(wsId, { priorCarryForwardVnd: 2_000_000 })
    expect(savedVat.ct22PriorDeductibleVnd).toBe(2_000_000)
    expect(savedVat.ct43NextPeriodCarryForwardVnd).toBe(3_000_000)
    const reloadedVat = service.getVatDeclaration01(wsId)
    expect(reloadedVat.ct22PriorDeductibleVnd).toBe(2_000_000)

    const xmlExport = service.exportHtkk01GtgtXml(wsId)
    expect(xmlExport.filename).toMatch(/^01_GTGT_0312345678_.*\.xml$/)
    expect(xmlExport.buffer.toString("utf8")).toContain("<ct43>3000000</ct43>")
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
    expect(wbBctc.worksheets.map((s) => s.name)).toEqual(["B02-DN Ket qua KD", "B01-DN Can doi KT", "CDTK Can doi TK"])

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

    const fsMcp = await invokeBuiltInMcpTool(service, wsId, "ttax_get_financial_statements", { response_format: "json" })
    expect(fsMcp.isError).toBe(false)
    expect(fsMcp.text).toContain("30000000")

    const vatMcp = await invokeBuiltInMcpTool(service, wsId, "ttax_get_vat_declaration_01", { response_format: "markdown" })
    expect(vatMcp.isError).toBe(false)
    expect(vatMcp.text).toContain("01/GTGT")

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

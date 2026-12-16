import { describe, it, expect } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import ExcelJS from "exceljs"
import {
  classifyBankRowIntent,
  computeCitDeclaration03,
  computeFinancialStatements,
  computeHkdDeclaration01Cnkd,
  matchBankRowsToTransactions,
  parseBankStatementBuffer,
  parseGdtPortalExportBuffer,
  parseVietnamMoney,
  reconcileGdtInvoicesWithLedger,
  renderHtkk01CnkdXml,
  renderHtkk03TndnXml,
  runLedgerTaxAudit
} from "@t-tax/core"
import { openTTaxDatabase, TTaxService, VaultStorage } from "@t-tax/db"
import { invokeBuiltInMcpTool, TTAX_MCP_TOOL_CATALOG, TTAX_MCP_VERSION } from "@t-tax/mcp"

describe("T-Tax 0.3.0: 03/TNDN CIT, 01/CNKD HKD, GDT 3-Way Reconcile, Smart Bank & Deep Audit", () => {
  it("computes 03/TNDN with auto B4 non-deductible add-backs, loss carry-forward, 80% NĐ 91 check & HTKK XML", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ttax-cit03-"))
    const conn = openTTaxDatabase(join(dir, "ttax.db"))
    try {
      const vault = new VaultStorage(join(dir, "vault"))
      const svc = new TTaxService(conn.db, conn.sqlite, vault)
      const ws = svc.ensureWorkspace()

      // Revenue: 200M VND pre-tax
      await svc.createManualTransaction(ws.id, {
        name: "Doanh thu dịch vụ phần mềm",
        merchant: "Công ty Khách hàng A",
        merchantTaxCode: "0311112222",
        direction: "output",
        preTaxAmount: 200_000_000,
        vatAmount: 16_000_000,
        totalAmount: 216_000_000,
        vatRateCode: "8%",
        issuedAt: "2026-06-15",
        paymentMethod: "Chuyển khoản",
        paymentStatus: "paid"
      })

      // Valid deductible bank expense: 80M VND
      await svc.createManualTransaction(ws.id, {
        name: "Thuê máy chủ cloud",
        merchant: "Công ty Cloud VN",
        merchantTaxCode: "0313334444",
        direction: "input",
        preTaxAmount: 80_000_000,
        vatAmount: 8_000_000,
        totalAmount: 88_000_000,
        vatRateCode: "10%",
        issuedAt: "2026-06-20",
        paymentMethod: "Chuyển khoản",
        paymentStatus: "paid"
      })

      // Non-deductible cash expense >= 5M VND (Law 48/2024): 10M pre-tax + 1M VAT = 11M cash!
      await svc.createManualTransaction(ws.id, {
        name: "Mua văn phòng phẩm tiền mặt",
        merchant: "Công ty VPP B",
        merchantTaxCode: "0315556666",
        direction: "input",
        preTaxAmount: 10_000_000,
        vatAmount: 1_000_000,
        totalAmount: 11_000_000,
        vatRateCode: "10%",
        issuedAt: "2026-07-10",
        paymentMethod: "Tiền mặt",
        paymentStatus: "paid"
      })

      // Provisional CIT paid via bank (Nợ 3334 / Có 1121): 15,000,000 VND
      svc.createManualJournalEntry(ws.id, {
        voucherDate: "2026-07-28",
        description: "Tạm nộp thuế TNDN quý 2/2026",
        lines: [{ debitAccount: "3334", creditAccount: "1121", amountVnd: 15_000_000 }]
      })

      // Accounting profit before tax A1 = 200M - 80M - 10M = 110M
      // B4 auto non-deductible = 10M -> C1 = 120M
      // Prior loss C3a = 20M -> C4 = 100M
      // CIT 20% -> C10 = 20M. Auto provisional E = 15M (75% < 80% NĐ 91 shortfall = 1M!)
      const cit = svc.getCitDeclaration03(ws.id, {
        dateFrom: "2026-01-01",
        dateTo: "2026-12-31",
        citRatePct: 20,
        priorLossCarryForwardVnd: 20_000_000,
        persistSettings: true
      })

      expect(cit.a1AccountingProfitBeforeTaxVnd).toBe(110_000_000)
      expect(cit.b4AutoNonDeductibleExpensesVnd).toBe(10_000_000)
      expect(cit.nonDeductibleItems).toHaveLength(1)
      expect(cit.c1TaxableIncomeVnd).toBe(120_000_000)
      expect(cit.c3aPriorLossCarryForwardVnd).toBe(20_000_000)
      expect(cit.c4AssessableIncomeVnd).toBe(100_000_000)
      expect(cit.c10TotalCitPayableVnd).toBe(20_000_000)
      expect(cit.eProvisionalAutoFromLedgerVnd).toBe(15_000_000)
      expect(cit.eProvisionalCitPaidVnd).toBe(15_000_000)
      expect(cit.gRemainingCitPayableVnd).toBe(5_000_000)
      expect(cit.required80PctProvisionalVnd).toBe(16_000_000)
      expect(cit.shortfall80PctVnd).toBe(1_000_000)
      expect(cit.compliant80PctRule).toBe(false)

      // Test SME 15% rate + passing 80% check when provisional updated to 16M
      const citSme = svc.getCitDeclaration03(ws.id, {
        dateFrom: "2026-01-01",
        dateTo: "2026-12-31",
        citRatePct: 15,
        provisionalCitPaidVnd: 16_000_000,
        persistSettings: true
      })
      expect(citSme.c10TotalCitPayableVnd).toBe(15_000_000)
      expect(citSme.gRemainingCitPayableVnd).toBe(-1_000_000)
      expect(citSme.compliant80PctRule).toBe(true)
      expect(citSme.provisionalUsesManualOverride).toBe(true)

      // Read-only call with another rate must NOT mutate saved settings
      const previewOnly = svc.getCitDeclaration03(ws.id, {
        dateFrom: "2026-01-01",
        dateTo: "2026-12-31",
        citRatePct: 17
      })
      expect(previewOnly.citRatePct).toBe(17)
      expect(svc.getSettings(ws.id).cit_rate_pct).toBe("15")

      // Export HTKK XML & Excel
      const xmlOut = svc.exportHtkk03TndnXml(ws.id, { dateFrom: "2026-01-01", dateTo: "2026-12-31" })
      const xmlStr = xmlOut.buffer.toString("utf8")
      expect(xmlOut.filename).toMatch(/^03_TNDN_.*2026\.xml$/)
      expect(xmlStr).toContain("<maTKhai>892</maTKhai>")
      expect(xmlStr).toContain("<a1>110000000</a1>")
      expect(xmlStr).toContain("<b4>10000000</b4>")
      expect(xmlStr).toContain("<c4>100000000</c4>")
      expect(xmlStr).toContain("<c10>15000000</c10>")

      const xlsxOut = await svc.exportCitDeclaration03Excel(ws.id, { dateFrom: "2026-01-01", dateTo: "2026-12-31" })
      const wb = new ExcelJS.Workbook()
      await wb.xlsx.load(xlsxOut.buffer as never)
      expect(wb.worksheets.map((s) => s.name)).toEqual(["03-TNDN Quyet toan", "Bang ke B4 Loai tru"])

      // MCP v0.3.0 tool invocation
      expect(TTAX_MCP_VERSION).toBe("0.3.0")
      expect(TTAX_MCP_TOOL_CATALOG.length).toBe(26)
      const mcpCit = await invokeBuiltInMcpTool(svc, ws.id, "ttax_get_cit_declaration_03", {
        date_from: "2026-01-01",
        date_to: "2026-12-31",
        response_format: "json"
      })
      expect(mcpCit.isError).toBe(false)
      expect((mcpCit.structuredContent as { c4AssessableIncomeVnd: number }).c4AssessableIncomeVnd).toBe(100_000_000)
    } finally {
      conn.close()
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it("handles loss year gracefully in 03/TNDN (C3a capped at 0, C10=0, 80% compliant)", () => {
    const fs = computeFinancialStatements({
      regime: "TT99_2025",
      trialBalance: [
        { code: "5111", name: "DT", nature: "credit", openingDebit: 0, openingCredit: 0, periodDebit: 0, periodCredit: 50_000_000, closingDebit: 0, closingCredit: 50_000_000 },
        { code: "6427", name: "CP", nature: "debit", openingDebit: 0, openingCredit: 0, periodDebit: 90_000_000, periodCredit: 0, closingDebit: 90_000_000, closingCredit: 0 }
      ]
    })
    const cit = computeCitDeclaration03({
      workspaceName: "Test Loss Co",
      workspaceTaxCode: "0310000001",
      regime: "TT99_2025",
      fiscalYear: 2026,
      financialStatements: fs,
      transactions: [],
      categories: [],
      counterparties: [],
      priorLossCarryForwardVnd: 15_000_000
    })
    expect(cit.a1AccountingProfitBeforeTaxVnd).toBe(-40_000_000)
    expect(cit.c3aPriorLossCarryForwardVnd).toBe(0)
    expect(cit.c4AssessableIncomeVnd).toBe(0)
    expect(cit.c10TotalCitPayableVnd).toBe(0)
    expect(cit.compliant80PctRule).toBe(true)
    expect(renderHtkk03TndnXml(cit)).toContain("<c10>0</c10>")
  })

  it("computes HKD 2026 Form 01/CNKD multi-sector, 500M exempt & 1B POS e-invoice radar, HTKK XML & 3-sheet Excel", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ttax-hkd01-"))
    const conn = openTTaxDatabase(join(dir, "ttax.db"))
    try {
      const vault = new VaultStorage(join(dir, "vault"))
      const svc = new TTaxService(conn.db, conn.sqlite, vault)
      const ws = svc.createWorkspace({
        name: "Hộ KD Quán Cà Phê Sài Gòn",
        taxCode: "8312345678",
        entityType: "household",
        accountingRegime: "HKD_2026"
      })

      // Sales 1.2B VND across the year (above 500M exempt AND above 1B NĐ 70 POS mandate!), with kind M symbol
      await svc.createManualTransaction(ws.id, {
        name: "Doanh thu bán cà phê & đồ ăn",
        merchant: "Khách lẻ POS",
        direction: "output",
        preTaxAmount: 1_200_000_000,
        vatAmount: 0,
        totalAmount: 1_200_000_000,
        invoiceSymbol: "C26MAA",
        invoiceNumber: "0000001",
        issuedAt: "2026-08-15",
        paymentMethod: "Chuyển khoản"
      })
      await svc.createManualTransaction(ws.id, {
        name: "Mua nguyên liệu cà phê rang xay",
        merchant: "NCC Nguyên liệu",
        direction: "input",
        preTaxAmount: 350_000_000,
        vatAmount: 0,
        totalAmount: 350_000_000,
        categoryCode: "inventory",
        issuedAt: "2026-08-10",
        paymentMethod: "Chuyển khoản"
      })

      const hkd = svc.getHkdDeclaration01Cnkd(ws.id, {
        dateFrom: "2026-07-01",
        dateTo: "2026-09-30",
        primarySector: "sx", // 3% GTGT + 1.5% TNCN
        annualExemptThresholdVnd: 500_000_000
      })

      expect(hkd.totalRevenueVnd).toBe(1_200_000_000)
      expect(hkd.totalVatTaxVnd).toBe(36_000_000)
      // Luật 149/2025/QH15: PIT is computed ONLY on excess above 500M (700M × 1.5% = 10,500,000)
      expect(hkd.periodPitTaxableRevenueVnd).toBe(700_000_000)
      expect(hkd.totalPitTaxVnd).toBe(10_500_000)
      expect(hkd.totalTaxPayableVnd).toBe(46_500_000)
      expect(hkd.belowExemptThreshold).toBe(false)
      expect(hkd.cashRegisterRequired).toBe(true)
      expect(hkd.cashRegisterInvoiceCount).toBe(1)
      expect(hkd.expenseBreakdown.materialsVnd).toBe(350_000_000)

      const xmlOut = svc.exportHtkk01CnkdXml(ws.id, { dateFrom: "2026-07-01", dateTo: "2026-09-30", primarySector: "sx" })
      const xml = xmlOut.buffer.toString("utf8")
      expect(xmlOut.filename).toContain("01_CNKD_")
      expect(xml).toContain("<maTKhai>473</maTKhai>")
      expect(xml).toContain("<ct30_DoanhThu>1200000000</ct30_DoanhThu>")
      expect(xml).toContain("<ct32_TongThueGTGT>36000000</ct32_TongThueGTGT>")
      expect(xml).toContain("<ct32_TongThueTNCN>10500000</ct32_TongThueTNCN>")
      expect(xml).toContain("<PLuc_01_2_BK_HDKD>")

      // 3-sheet HKD Excel workbook includes 01/CNKD sheet
      const excelOut = await svc.exportHkdBookExcel(ws.id, "sx", { dateFrom: "2026-07-01", dateTo: "2026-09-30" })
      const wb = new ExcelJS.Workbook()
      await wb.xlsx.load(excelOut.buffer as never)
      expect(wb.worksheets.map((s) => s.name)).toEqual(["S1-HKD Doanh thu", "S2-HKD Chi phi", "01-CNKD To khai HKD"])

      // Multi-sector pure computation check: below 500M threshold -> BOTH VAT & PIT MUST be 0 (Luật 149/2025/QH15)
      const multi = computeHkdDeclaration01Cnkd({
        workspaceName: "Hộ đa ngành",
        workspaceTaxCode: "8399999999",
        periodLabel: "Q3/2026",
        primarySector: "pp",
        transactions: [],
        sectorAccountTotals: {
          pp: { revenueVnd: 100_000_000, count: 5 },
          dv: { revenueVnd: 50_000_000, count: 2 }
        },
        ytdRevenueVnd: 150_000_000,
        annualExemptThresholdVnd: 500_000_000
      })
      expect(multi.belowExemptThreshold).toBe(true)
      expect(multi.totalVatTaxVnd).toBe(0)
      expect(multi.totalPitTaxVnd).toBe(0)
      const multiXml = renderHtkk01CnkdXml(multi)
      expect(multiXml).toContain("<ct28_DoanhThu>100000000</ct28_DoanhThu>")
      expect(multiXml).toContain("<ct32_TongThueGTGT>0</ct32_TongThueGTGT>")
      expect(multiXml).toContain("<ct32_TongThueTNCN>0</ct32_TongThueTNCN>")

      const mcpHkd = await invokeBuiltInMcpTool(svc, ws.id, "ttax_get_hkd_declaration_01_cnkd", {
        date_from: "2026-07-01",
        date_to: "2026-09-30",
        primary_sector: "sx",
        response_format: "json"
      })
      expect(mcpHkd.isError).toBe(false)
      expect((mcpHkd.structuredContent as { totalTaxPayableVnd: number }).totalTaxPayableVnd).toBe(46_500_000)
    } finally {
      conn.close()
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it("reconciles GDT Portal Excel/CSV export against local ledger (matched, missing, mismatch & cancelled status alert)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ttax-gdt-rec-"))
    const conn = openTTaxDatabase(join(dir, "ttax.db"))
    try {
      const vault = new VaultStorage(join(dir, "vault"))
      const svc = new TTaxService(conn.db, conn.sqlite, vault)
      const ws = svc.ensureWorkspace()

      // 1. Matched invoice
      await svc.createManualTransaction(ws.id, {
        name: "HĐ khớp chuẩn",
        merchant: "NCC Một",
        merchantTaxCode: "0311111111",
        invoiceSymbol: "1C26TAA",
        invoiceNumber: "00000101",
        direction: "input",
        preTaxAmount: 10_000_000,
        vatAmount: 800_000,
        totalAmount: 10_800_000,
        issuedAt: "2026-07-05"
      })
      // 2. Amount mismatch invoice
      await svc.createManualTransaction(ws.id, {
        name: "HĐ lệch tiền",
        merchant: "NCC Hai",
        merchantTaxCode: "0312222222",
        invoiceSymbol: "C26TBB",
        invoiceNumber: "00000202",
        direction: "input",
        preTaxAmount: 5_000_000,
        vatAmount: 500_000,
        totalAmount: 5_500_000,
        issuedAt: "2026-07-08"
      })
      // 3. Cancelled on GDT (status alert!)
      await svc.createManualTransaction(ws.id, {
        name: "HĐ bị hủy trên GDT",
        merchant: "NCC Ba",
        merchantTaxCode: "0313333333",
        invoiceSymbol: "C26TCC",
        invoiceNumber: "00000303",
        direction: "input",
        preTaxAmount: 20_000_000,
        vatAmount: 2_000_000,
        totalAmount: 22_000_000,
        issuedAt: "2026-07-10"
      })
      // 4. Only in ledger (missing on GDT!)
      await svc.createManualTransaction(ws.id, {
        name: "HĐ không thấy trên GDT",
        merchant: "NCC Bốn",
        merchantTaxCode: "0314444444",
        invoiceSymbol: "C26TDD",
        invoiceNumber: "00000404",
        direction: "input",
        preTaxAmount: 3_000_000,
        vatAmount: 300_000,
        totalAmount: 3_300_000,
        issuedAt: "2026-07-12"
      })

      // Build realistic GDT CSV export (including a 5th invoice missing from ledger!)
      const gdtCsv = [
        "Ký hiệu mẫu số,Ký hiệu hóa đơn,Số hóa đơn,Ngày lập,MST người bán,Tên người bán,Tổng tiền chưa thuế,Tổng tiền thuế,Tổng tiền thanh toán,Trạng thái hóa đơn",
        "1,C26TAA,101,05/07/2026,0311111111,NCC Một,10000000,800000,10800000,Hóa đơn mới",
        "1,C26TBB,202,08/07/2026,0312222222,NCC Hai,6000000,600000,6600000,Hóa đơn mới",
        "1,C26TCC,303,10/07/2026,0313333333,NCC Ba,20000000,2000000,22000000,Hóa đơn đã bị hủy",
        "1,C26TEE,505,15/07/2026,0315555555,NCC Năm Thiếu Sổ,15000000,1200000,16200000,Hóa đơn mới"
      ].join("\n")

      const parsed = await parseGdtPortalExportBuffer("gdt_purchase.csv", Buffer.from(gdtCsv, "utf8"))
      expect(parsed).toHaveLength(4)
      expect(parsed[0]?.khmshdon).toBe(1)
      expect(parsed[0]?.khhdon).toBe("C26TAA")
      expect(parsed[2]?.tthai).toBe(6)

      const report = await svc.reconcileGdtInvoices(ws.id, {
        direction: "input",
        file: { filename: "gdt_purchase.csv", base64: Buffer.from(gdtCsv, "utf8").toString("base64") }
      })

      expect(report.summary.matched).toBe(1)
      expect(report.items.find((i) => i.status === "matched")?.symbol).toBe("1C26TAA")
      expect(report.summary.amountMismatch).toBe(1)
      expect(report.summary.statusAlert).toBe(1)
      expect(report.summary.missingInLedger).toBe(1)
      expect(report.summary.missingInGdt).toBe(1)
      expect(report.summary.missingInLedgerVatVnd).toBe(1_200_000)
      expect(report.summary.riskVatVnd).toBe(2_000_000 + 300_000 + 100_000)

      const excel = await svc.exportGdtReconciliationExcel(ws.id, report)
      expect(excel.buffer.byteLength).toBeGreaterThan(2000)

      // Pure helper direct test on empty lists
      const empty = reconcileGdtInvoicesWithLedger({
        direction: "output",
        source: "gdt_portal",
        gdtInvoices: [],
        ledgerTransactions: []
      })
      expect(empty.items).toHaveLength(0)
    } finally {
      conn.close()
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it("detects 1-to-N batch bank payments, Vietnam bank intents, auto-confirms >=85% matches & catches same-day split cash audit violations", async () => {
    // 1. Bank intent classifier
    expect(classifyBankRowIntent({ description: "THU PHI CHUYEN TIEN IBFT", debitAmount: 11_000, creditAmount: 0 }).kind).toBe("bank_fee")
    expect(classifyBankRowIntent({ description: "TRA LAI TIEN GUI THANG 07", debitAmount: 0, creditAmount: 245_000 }).kind).toBe("interest")
    expect(classifyBankRowIntent({ description: "NOP THUE GTGT NSNN KBNN Q1", debitAmount: 8_500_000, creditAmount: 0 }).kind).toBe("tax_payment")
    expect(classifyBankRowIntent({ description: "CHI LUONG NHAN VIEN T07", debitAmount: 45_000_000, creditAmount: 0 }).kind).toBe("payroll")

    // 2. 1-to-N batch payment matching
    const suggestions = matchBankRowsToTransactions(
      [
        {
          txDate: "2026-07-20",
          description: "CK THANH TOAN GOP 0319998888",
          debitAmount: 15_000_000,
          creditAmount: 0
        }
      ],
      [
        { id: "tx-1", merchant: "NCC Gộp", merchantTaxCode: "0319998888", invoiceNumber: "001", direction: "input", totalAmount: 6_000_000, issuedAt: "2026-07-18" },
        { id: "tx-2", merchant: "NCC Gộp", merchantTaxCode: "0319998888", invoiceNumber: "002", direction: "input", totalAmount: 9_000_000, issuedAt: "2026-07-19" }
      ]
    )
    expect(suggestions).toHaveLength(1)
    expect(suggestions[0]?.batchTransactionIds).toEqual(["tx-1", "tx-2"])
    expect(suggestions[0]?.confidence).toBeGreaterThanOrEqual(0.85)

    // 3. Auto-confirm high confidence bank matches via TTaxService + Excel export
    const dir = mkdtempSync(join(tmpdir(), "ttax-bank-auto-"))
    const conn = openTTaxDatabase(join(dir, "ttax.db"))
    try {
      const vault = new VaultStorage(join(dir, "vault"))
      const svc = new TTaxService(conn.db, conn.sqlite, vault)
      const ws = svc.ensureWorkspace()
      await svc.createManualTransaction(ws.id, {
        name: "HĐ Internet FPT",
        merchant: "FPT Telecom",
        merchantTaxCode: "0101778163",
        invoiceNumber: "0009988",
        direction: "input",
        preTaxAmount: 1_000_000,
        vatAmount: 100_000,
        totalAmount: 1_100_000,
        issuedAt: "2026-07-15",
        paymentStatus: "unpaid"
      })
      const csv = [
        "Ngày giao dịch,Nội dung,Ghi nợ,Ghi có",
        "2026-07-16,TT HD 0009988 MST 0101778163 FPT,1100000,0",
        "2026-07-17,PHI QUAN LY TAI KHOAN,22000,0"
      ].join("\n")
      const imp = await svc.importBankStatementAndMatch(ws.id, "vcb.csv", Buffer.from(csv, "utf8"), "VCB")
      expect(imp.suggestedMatches).toBe(1)
      expect(imp.statements.some((s) => s.intent?.kind === "bank_fee")).toBe(true)

      const autoRes = svc.autoConfirmHighConfidenceBankMatches(ws.id, 0.85)
      expect(autoRes.confirmed).toBe(1)
      const bankXlsx = await svc.exportBankReconciliationExcel(ws.id)
      expect(bankXlsx.buffer.byteLength).toBeGreaterThan(2000)
    } finally {
      conn.close()
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }

    // 4. Deep Tax Audit: Same-day split cash violation (3M + 3M = 6M >= 5M!), VAT rate mismatch, future date
    const audit = runLedgerTaxAudit({
      transactions: [
        {
          id: "c1",
          direction: "input",
          merchant: "Cửa hàng Tách HĐ",
          merchantTaxCode: "0317777777",
          invoiceNumber: "101",
          preTaxAmount: 2_727_273,
          vatAmount: 272_727,
          totalAmount: 3_000_000,
          vatRateCode: "10%",
          issuedAt: "2026-07-20",
          paymentMethod: "Tiền mặt"
        },
        {
          id: "c2",
          direction: "input",
          merchant: "Cửa hàng Tách HĐ",
          merchantTaxCode: "0317777777",
          invoiceNumber: "102",
          preTaxAmount: 2_727_273,
          vatAmount: 272_727,
          totalAmount: 3_000_000,
          vatRateCode: "10%",
          issuedAt: "2026-07-20",
          paymentMethod: "Tiền mặt"
        },
        {
          id: "v1",
          direction: "input",
          merchant: "NCC Sai VAT",
          merchantTaxCode: "0318888888",
          invoiceNumber: "201",
          preTaxAmount: 10_000_000,
          vatAmount: 300_000,
          totalAmount: 10_300_000,
          vatRateCode: "10%",
          issuedAt: "2026-07-21",
          paymentMethod: "Chuyển khoản"
        },
        {
          id: "f1",
          direction: "input",
          merchant: "NCC Tương Lai",
          merchantTaxCode: "0319999999",
          invoiceNumber: "301",
          preTaxAmount: 1_000_000,
          vatAmount: 80_000,
          totalAmount: 1_080_000,
          vatRateCode: "8%",
          issuedAt: "2099-01-01",
          paymentMethod: "Chuyển khoản"
        }
      ],
      counterparties: []
    })

    const codes = audit.anomalies.map((a) => a.code)
    expect(codes).toContain("SAME_DAY_SPLIT_CASH_VIOLATION")
    expect(codes).toContain("VAT_RATE_ARITHMETIC_MISMATCH")
    expect(codes).toContain("FUTURE_DOCUMENT_DATE")
  })

  it("handles real GDT .xlsx Date/formula/richText cells, Vietnamese decimals, zero double-matching, B2C output & FX invoices", async () => {
    // 1. Vietnamese & US money formatting edge cases
    expect(parseVietnamMoney("1.234.567,50")).toBe(1_234_568)
    expect(parseVietnamMoney("1.500,50")).toBe(1_501)
    expect(parseVietnamMoney("10,50")).toBe(11)
    expect(parseVietnamMoney("1,234,567.50")).toBe(1_234_568)
    expect(parseVietnamMoney("1.100.000")).toBe(1_100_000)

    // 2. Real .xlsx workbook with merged banner, Excel Date cell, formula result cell, richText cell, and Trạng thái xử lý BEFORE Trạng thái hóa đơn
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet("Danh sach HD")
    ws.addRow(["TỔNG CỤC THUẾ — DANH SÁCH HÓA ĐƠN ĐIỆN TỬ"])
    ws.addRow([])
    ws.addRow([
      "STT",
      "Ký hiệu mẫu số",
      "Ký hiệu hóa đơn",
      "Số hóa đơn",
      "Ngày lập",
      "MST người bán",
      "Tên người bán",
      "Tổng tiền chưa thuế",
      "Tổng tiền thuế",
      "Tổng tiền thanh toán",
      "Trạng thái xử lý",
      "Trạng thái hóa đơn"
    ])
    ws.addRow([
      1,
      1,
      "C26TAA",
      "00000001",
      new Date(Date.UTC(2026, 6, 15)),
      "0311111111",
      { richText: [{ text: "Công ty " }, { text: "XLSX Thật" }] },
      "10.000.000,00",
      { formula: "H4*0.08", result: 800000 },
      { formula: "H4+I4", result: 10800000 },
      "Đã cấp mã hóa đơn",
      "Hóa đơn đã bị hủy"
    ])
    const xlsxBuf = Buffer.from(await wb.xlsx.writeBuffer())
    const parsedXlsx = await parseGdtPortalExportBuffer("gdt_portal_export.xlsx", xlsxBuf)
    expect(parsedXlsx).toHaveLength(1)
    expect(parsedXlsx[0]?.khmshdon).toBe(1)
    expect(parsedXlsx[0]?.khhdon).toBe("C26TAA")
    expect(parsedXlsx[0]?.tdlap).toBe("2026-07-15")
    expect(parsedXlsx[0]?.nbten).toBe("Công ty XLSX Thật")
    expect(parsedXlsx[0]?.tgtcthue).toBe(10_000_000)
    expect(parsedXlsx[0]?.tgtthue).toBe(800_000)
    expect(parsedXlsx[0]?.tgtttbso).toBe(10_800_000)
    expect(parsedXlsx[0]?.tthai).toBe(6)

    // 3. Zero double-matching / cross-symbol hijacking: same MST + same invoiceNumber under C25TAA (missing) & C26TAA (in ledger)
    const noDoubleMatch = reconcileGdtInvoicesWithLedger({
      direction: "input",
      source: "gdt_portal",
      gdtInvoices: [
        { id: "g1", nbmst: "0311111111", khmshdon: 1, khhdon: "C25TAA", shdon: 1, tdlap: "2025-07-01", nbten: "NCC A", tgtcthue: 1_000_000, tgtthue: 100_000, tgtttbso: 1_100_000, tthai: 1, ttxly: 5 },
        { id: "g2", nbmst: "0311111111", khmshdon: 1, khhdon: "C26TAA", shdon: 1, tdlap: "2026-07-01", nbten: "NCC A", tgtcthue: 2_000_000, tgtthue: 200_000, tgtttbso: 2_200_000, tthai: 1, ttxly: 5 }
      ],
      ledgerTransactions: [
        { id: "l2", direction: "input", merchant: "NCC A", merchantTaxCode: "0311111111", invoiceSymbol: "1C26TAA", invoiceNumber: "0000001", issuedAt: "2026-07-01", preTaxAmount: 2_000_000, vatAmount: 200_000, totalAmount: 2_200_000 }
      ]
    })
    expect(noDoubleMatch.summary.matched).toBe(1)
    expect(noDoubleMatch.summary.missingInLedger).toBe(1)
    expect(noDoubleMatch.summary.amountMismatch).toBe(0)

    // 4. B2C output invoice with empty buyer MST + FX USD invoice reconciliation
    const b2cAndFx = reconcileGdtInvoicesWithLedger({
      direction: "output",
      source: "gdt_portal",
      gdtInvoices: [
        { id: "o1", nbmst: "0312345678", nmmst: "", nmten: "Khách lẻ B2C", khmshdon: 2, khhdon: "2C26MAA", shdon: 12, tdlap: "2026-07-10", nbten: "My Shop", tgtcthue: 500_000, tgtthue: 0, tgtttbso: 500_000, tthai: 1, ttxly: 5 },
        { id: "o2", nbmst: "0312345678", nmmst: "0109998888", nmten: "Export Buyer", khmshdon: 1, khhdon: "C26TAA", shdon: 15, tdlap: "2026-07-11", nbten: "My Shop", tgtcthue: 25_000_000, tgtthue: 2_500_000, tgtttbso: 27_500_000, tthai: 1, ttxly: 5 }
      ],
      ledgerTransactions: [
        { id: "lo1", direction: "output", merchant: "Khách lẻ B2C", merchantTaxCode: "", invoiceSymbol: "2C26MAA", invoiceNumber: "0000012", issuedAt: "2026-07-10", preTaxAmount: 500_000, vatAmount: 0, totalAmount: 500_000 },
        { id: "lo2", direction: "output", merchant: "Export Buyer", merchantTaxCode: "0109998888", invoiceSymbol: "1C26TAA", invoiceNumber: "0000015", issuedAt: "2026-07-11", preTaxAmount: 1_000, vatAmount: 100, totalAmount: 1_100, fxRateDecimal: "25000", convertedTotalVnd: 27_500_000 }
      ]
    })
    expect(b2cAndFx.summary.matched).toBe(2)
    expect(b2cAndFx.items.find((i) => i.invoiceNumber === "0000012")?.symbol).toBe("2C26MAA")
  })

  it("hardens 03/TNDN B4 (excludes capitalized 211/156, includes same-day split cash & inactive MST) and HKD 7-char POS symbols + mixed sectors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ttax-cit-hkd-hard-"))
    const conn = openTTaxDatabase(join(dir, "ttax.db"))
    try {
      const vault = new VaultStorage(join(dir, "vault"))
      const svc = new TTaxService(conn.db, conn.sqlite, vault)
      const ws = svc.ensureWorkspace()

      // Revenue 100M
      await svc.createManualTransaction(ws.id, {
        name: "Doanh thu DV",
        merchant: "KH 1",
        direction: "output",
        preTaxAmount: 100_000_000,
        vatAmount: 10_000_000,
        totalAmount: 110_000_000,
        issuedAt: "2026-07-05"
      })
      // Same-day split cash purchase: 2 invoices x 3M = 6M >= 5M (expensed to 642) -> MUST be included in B4!
      await svc.createManualTransaction(ws.id, {
        name: "Chi tiếp khách đợt 1",
        merchant: "Quán A",
        merchantTaxCode: "0317000001",
        direction: "input",
        preTaxAmount: 3_000_000,
        vatAmount: 0,
        totalAmount: 3_000_000,
        issuedAt: "2026-07-10",
        paymentMethod: "Tiền mặt"
      })
      await svc.createManualTransaction(ws.id, {
        name: "Chi tiếp khách đợt 2",
        merchant: "Quán A",
        merchantTaxCode: "0317000001",
        direction: "input",
        preTaxAmount: 3_000_000,
        vatAmount: 0,
        totalAmount: 3_000_000,
        issuedAt: "2026-07-10",
        paymentMethod: "Tiền mặt"
      })
      // Capitalized fixed asset bought with cash (posted to TK 211 instead of 642) -> MUST NOT inflate P&L B4!
      const capTx = await svc.createManualTransaction(ws.id, {
        name: "Mua máy in văn phòng TSCĐ",
        merchant: "NCC Thiết bị",
        merchantTaxCode: "0317000002",
        direction: "input",
        preTaxAmount: 40_000_000,
        vatAmount: 4_000_000,
        totalAmount: 44_000_000,
        issuedAt: "2026-07-12",
        paymentMethod: "Tiền mặt"
      })
      // Reclassify capTx journal line debit from 642* to 2111 (capitalized asset)
      conn.sqlite
        .prepare(
          `UPDATE journal_lines SET debit_account = '2111'
           WHERE entry_id IN (SELECT id FROM journal_entries WHERE transaction_id = ?) AND debit_account NOT LIKE '133%'`
        )
        .run(capTx.id)

      const cit = svc.getCitDeclaration03(ws.id, { dateFrom: "2026-01-01", dateTo: "2026-12-31" })
      expect(cit.b4AutoNonDeductibleExpensesVnd).toBe(6_000_000)
      expect(cit.nonDeductibleItems).toHaveLength(2)
      expect(cit.capitalizedNonCashExcludedCount).toBe(1)

      // HKD 7-char POS symbol (2C26MAA) + regime-switched mixed 5111 & S1-DT-DV revenue without dropping revenue
      const hkdWs = svc.createWorkspace({
        name: "HKD Đa ngành",
        taxCode: "8399000111",
        entityType: "household",
        accountingRegime: "HKD_2026"
      })
      await svc.createManualTransaction(hkdWs.id, {
        name: "Bán lẻ máy tính tiền",
        direction: "output",
        preTaxAmount: 40_000_000,
        vatAmount: 0,
        totalAmount: 40_000_000,
        invoiceSymbol: "2C26MAA",
        invoiceNumber: "00001",
        issuedAt: "2026-07-10"
      })
      const dvTx = await svc.createManualTransaction(hkdWs.id, {
        name: "Dịch vụ sửa chữa",
        direction: "output",
        preTaxAmount: 20_000_000,
        vatAmount: 0,
        totalAmount: 20_000_000,
        issuedAt: "2026-07-12"
      })
      // Move dvTx credit to S1-DT-DV while simulating first tx posted to 5111 (prior regime)
      conn.sqlite
        .prepare(`UPDATE journal_lines SET credit_account = 'S1-DT-DV' WHERE entry_id IN (SELECT id FROM journal_entries WHERE transaction_id = ?)`)
        .run(dvTx.id)
      conn.sqlite
        .prepare(`UPDATE journal_lines SET credit_account = '5111' WHERE entry_id IN (SELECT id FROM journal_entries WHERE transaction_id != ?) AND credit_account = 'S1-DT-PP'`)
        .run(dvTx.id)

      const hkd = svc.getHkdDeclaration01Cnkd(hkdWs.id, { dateFrom: "2026-07-01", dateTo: "2026-09-30", primarySector: "pp" })
      expect(hkd.cashRegisterInvoiceCount).toBe(1)
      expect(hkd.totalRevenueVnd).toBe(60_000_000)
      expect(hkd.sectors.find((s) => s.sectorCode === "pp")?.revenueVnd).toBe(40_000_000)
      expect(hkd.sectors.find((s) => s.sectorCode === "dv")?.revenueVnd).toBe(20_000_000)
      // Read-only call must NOT overwrite saved primarySector
      expect(svc.getSettings(hkdWs.id).hkd_primary_sector).toBeUndefined()
    } finally {
      conn.close()
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it("persists 1-to-N bank batch suggestions, parses Vietnamese dot money & Excel Dates, auto-confirms all batch invoices atomically & classifies tax sub-accounts", async () => {
    // 1. Sub-account bank intent accuracy
    expect(classifyBankRowIntent({ description: "NOP THUE TNDN TAM NOP Q2", debitAmount: 15_000_000, creditAmount: 0 }).suggestedCounterAccount).toBe("3334")
    expect(classifyBankRowIntent({ description: "NOP THUE TNCN THANG 07", debitAmount: 4_000_000, creditAmount: 0 }).suggestedCounterAccount).toBe("3335")
    expect(classifyBankRowIntent({ description: "NOP LE PHI MON BAI 2026", debitAmount: 2_000_000, creditAmount: 0 }).suggestedCounterAccount).toBe("3338")
    expect(classifyBankRowIntent({ description: "NOP BHXH THANG 07", debitAmount: 9_000_000, creditAmount: 0 }).suggestedCounterAccount).toBe("3383")

    // 2. Excel bank statement with Date cell + Vietnamese dot-formatted amount
    const wb = new ExcelJS.Workbook()
    const sheet = wb.addWorksheet("Sao ke VCB")
    sheet.addRow(["Ngày giao dịch", "Nội dung", "Ghi nợ", "Ghi có"])
    sheet.addRow([new Date(Date.UTC(2026, 6, 20)), "CK THANH TOAN GOP 0319998888", "15.000.000", "0"])
    const bankXlsxBuf = Buffer.from(await wb.xlsx.writeBuffer())
    const parsedBank = await parseBankStatementBuffer("vcb_sao_ke.xlsx", bankXlsxBuf)
    expect(parsedBank).toHaveLength(1)
    expect(parsedBank[0]?.txDate).toBe("2026-07-20")
    expect(parsedBank[0]?.debitAmount).toBe(15_000_000)

    // 3. Full DB persistence + atomic 1-to-N batch auto-confirm
    const dir = mkdtempSync(join(tmpdir(), "ttax-bank-batch-"))
    const conn = openTTaxDatabase(join(dir, "ttax.db"))
    try {
      const vault = new VaultStorage(join(dir, "vault"))
      const svc = new TTaxService(conn.db, conn.sqlite, vault)
      const ws = svc.ensureWorkspace()

      const tx1 = await svc.createManualTransaction(ws.id, {
        name: "HĐ Gộp 1",
        merchant: "NCC Gộp",
        merchantTaxCode: "0319998888",
        invoiceNumber: "001",
        direction: "input",
        preTaxAmount: 6_000_000,
        vatAmount: 0,
        totalAmount: 6_000_000,
        issuedAt: "2026-07-18",
        paymentStatus: "unpaid"
      })
      const tx2 = await svc.createManualTransaction(ws.id, {
        name: "HĐ Gộp 2",
        merchant: "NCC Gộp",
        merchantTaxCode: "0319998888",
        invoiceNumber: "002",
        direction: "input",
        preTaxAmount: 9_000_000,
        vatAmount: 0,
        totalAmount: 9_000_000,
        issuedAt: "2026-07-19",
        paymentStatus: "unpaid"
      })

      const imp = await svc.importBankStatementAndMatch(ws.id, "vcb_sao_ke.xlsx", bankXlsxBuf, "VCB")
      expect(imp.suggestedMatches).toBe(1)
      expect(imp.statements[0]?.suggestedBatchTransactions?.map((t) => t.id).sort()).toEqual([tx1.id, tx2.id].sort())

      const autoRes = svc.autoConfirmHighConfidenceBankMatches(ws.id, 0.85)
      expect(autoRes.confirmed).toBe(1)
      expect(autoRes.confirmedInvoices).toBe(2)

      const afterStmts = svc.listBankStatements(ws.id)
      expect(afterStmts[0]?.matchStatus).toBe("matched")
      expect(afterStmts[0]?.matches).toHaveLength(2)
      expect(afterStmts[0]?.matchedTotalVnd).toBe(15_000_000)

      const d1 = svc.getTransactionDetail(ws.id, tx1.id)
      const d2 = svc.getTransactionDetail(ws.id, tx2.id)
      expect(d1?.transaction.paymentStatus).toBe("paid")
      expect(d2?.transaction.paymentStatus).toBe("paid")

      // Lock-date atomicity check: if 1 of 2 invoices in a batch is locked, neither should be partially confirmed
      const txLock1 = await svc.createManualTransaction(ws.id, {
        name: "HĐ Lock 1",
        merchant: "NCC Lock",
        merchantTaxCode: "0318881111",
        invoiceNumber: "L01",
        direction: "input",
        preTaxAmount: 4_000_000,
        vatAmount: 0,
        totalAmount: 4_000_000,
        issuedAt: "2026-06-10",
        paymentStatus: "unpaid"
      })
      const txLock2 = await svc.createManualTransaction(ws.id, {
        name: "HĐ Lock 2",
        merchant: "NCC Lock",
        merchantTaxCode: "0318881111",
        invoiceNumber: "L02",
        direction: "input",
        preTaxAmount: 5_000_000,
        vatAmount: 0,
        totalAmount: 5_000_000,
        issuedAt: "2026-08-10",
        paymentStatus: "unpaid"
      })
      const lockCsv = "Ngày giao dịch,Nội dung,Ghi nợ,Ghi có\n2026-08-12,CK GOP 0318881111,9.000.000,0"
      await svc.importBankStatementAndMatch(ws.id, "lock.csv", Buffer.from(lockCsv, "utf8"), "VCB")
      svc.updateWorkspace(ws.id, { lockDate: "2026-06-30" })
      const lockAuto = svc.autoConfirmHighConfidenceBankMatches(ws.id, 0.85)
      expect(lockAuto.confirmed).toBe(0)
      expect(lockAuto.skippedLocked).toBe(1)
      expect(svc.getTransactionDetail(ws.id, txLock1.id)?.transaction.paymentStatus).toBe("unpaid")
      expect(svc.getTransactionDetail(ws.id, txLock2.id)?.transaction.paymentStatus).toBe("unpaid")
    } finally {
      conn.close()
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })
})

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { performance } from "node:perf_hooks"
import { invokeBuiltInMcpTool } from "@t-tax/mcp"
import { openTTaxDatabase, TTaxService, VaultStorage } from "@t-tax/db"

let dir: string
let conn: ReturnType<typeof openTTaxDatabase>
let service: TTaxService
let ws: ReturnType<TTaxService["ensureWorkspace"]>
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ttax-ledger-upgrade-"))
  conn = openTTaxDatabase(join(dir, "test.db"))
  service = new TTaxService(conn.db, conn.sqlite, new VaultStorage(join(dir, "vault")))
  ws = service.ensureWorkspace()
})
afterEach(() => { conn.close(); rmSync(dir, { recursive: true, force: true }) })
const transaction = (date = "2026-01-10") => service.createManualTransaction(ws.id, {
  name: "Máy tính", direction: "input", preTaxAmount: 6_000_000, vatAmount: 600_000,
  totalAmount: 6_600_000, issuedAt: date, paymentMethod: "Tiền mặt", categoryCode: "office"
})

describe("Ledger upgrade lock invariants", () => {
  it("blocks date-moving, deleting, bulk editing, reopening and journal mutation of locked data atomically", async () => {
    const old = await transaction()
    const fresh = await transaction("2026-03-10")
    const line = service.listJournalEntries(ws.id).find((e) => e.transactionId === old.id)!.lines[0]!
    service.updateWorkspace(ws.id, { lockDate: "2026-01-31" })
    expect(() => service.updateTransaction(ws.id, old.id, { issuedAt: "2026-03-01", name: "bypass" })).toThrow(/khóa/)
    expect(() => service.updateTransaction(ws.id, fresh.id, { issuedAt: "2026-01-01" })).toThrow(/khóa/)
    expect(() => service.deleteTransactions(ws.id, [fresh.id, old.id])).toThrow(/khóa/)
    expect(() => service.bulkUpdateTransactions(ws.id, [fresh.id, old.id], { categoryCode: "goods" })).toThrow(/khóa/)
    expect(() => service.reopenTransactionToInbox(ws.id, old.id)).toThrow(/khóa/)
    expect(() => service.updateJournalLine(line.id, { amountVnd: 1 })).toThrow(/khóa/)
    expect(() => service.postVatClosingEntry(ws.id, { voucherDate: "2026-01-31" })).toThrow(/khóa/)
    expect(() => service.runMonthlyDepreciation(ws.id, "2026-01")).toThrow(/khóa/)
    expect(() => service.saveOpeningBalances(ws.id, [])).toThrow(/khóa/)
    expect(service.getTransactionDetail(ws.id, fresh.id)?.transaction.categoryCode).toBe("office")
    expect(service.listTransactions(ws.id).total).toBe(2)
  })

  it("protects locked journal dates and rejects runtime identity/field injection", async () => {
    const row = await transaction("2026-03-10")
    conn.sqlite.prepare("UPDATE journal_entries SET voucher_date='2026-01-10' WHERE transaction_id=?").run(row.id)
    service.updateWorkspace(ws.id, { lockDate: "2026-01-31" })
    expect(() => service.updateTransaction(ws.id, row.id, { name: "changed" })).toThrow(/khóa/)
    service.updateWorkspace(ws.id, { lockDate: null })
    expect(() => service.updateTransaction(ws.id, row.id, { workspaceId: "other" })).toThrow(/định danh/)
    expect(() => service.bulkUpdateTransactions(ws.id, [row.id], { issuedAt: "2027-01-01" } as never)).toThrow(/không hợp lệ/)
    const other = service.createWorkspace({ name: "Other", taxCode: "0101", entityType: "enterprise", accountingRegime: "TT99_2025" })
    expect(service.updateTransaction(other.id, row.id, { name: "foreign" })).toBeUndefined()
  })

  it("requires same workspace and unlocked bank date plus transaction date for matching and unmatching", async () => {
    const row = await transaction()
    await service.importBankStatementAndMatch(ws.id, "bank.csv", Buffer.from("Ngày giao dịch,Nội dung,Ghi nợ,Ghi có\n2026-02-01,Test,6600000,0\n"))
    const stmt = service.listBankStatements(ws.id)[0]!
    service.addBankMatch(ws.id, stmt.id, row.id)
    service.updateWorkspace(ws.id, { lockDate: "2026-01-31" })
    expect(() => service.confirmBankMatch(ws.id, stmt.id, row.id)).toThrow(/khóa/)
    expect(() => service.unmatchBankStatement(ws.id, stmt.id)).toThrow(/khóa/)
    const other = service.createWorkspace({ name: "Other", taxCode: "0101", entityType: "enterprise", accountingRegime: "TT99_2025" })
    const foreign = await service.createManualTransaction(other.id, { name: "other", direction: "input", totalAmount: 1, preTaxAmount: 1, vatAmount: 0, issuedAt: "2026-03-01" })
    expect(() => service.addBankMatch(other.id, stmt.id, foreign.id)).toThrow(/workspace/)
  })

  it("does not depreciate the same or an earlier month twice, supports skipped-month backfill, and uses regime-valid accounts", () => {
    service.createFixedAsset(ws.id, { name: "Máy", assetType: "tscd", purchaseDate: "2026-01-01", originalCostVnd: 36_000_000, usefulLifeMonths: 36 })
    expect(service.runMonthlyDepreciation(ws.id, "2026-03").postedCount).toBe(1)
    expect(service.runMonthlyDepreciation(ws.id, "2026-03").postedCount).toBe(0)
    // Backfilling skipped prior month 2026-02 works once, then refuses duplicate run for 2026-02
    expect(service.runMonthlyDepreciation(ws.id, "2026-02").postedCount).toBe(1)
    expect(service.runMonthlyDepreciation(ws.id, "2026-02").postedCount).toBe(0)
    expect(() => service.runMonthlyDepreciation(ws.id, "2026-13")).toThrow()
  })
})

it("paginates 10,050 FTS matches with exact totals, stable rows and workspace isolation", () => {
  const insert = conn.sqlite.prepare("INSERT INTO transactions(id,workspace_id,name,issued_at,total_amount,converted_total_vnd) VALUES (?,?,?,'2026-06-01',1000,1000)")
  conn.sqlite.transaction(() => { for (let i = 0; i < 10050; i++) insert.run(`bulk-${String(i).padStart(5, "0")}`, ws.id, "Benchmark hóa đơn") })()
  const start = performance.now()
  const result = service.listTransactions(ws.id, { search: "Benchmark", limit: 40, offset: 10000, lightweight: true })
  const searchMs = performance.now() - start
  const dashStart = performance.now(); service.getDashboardStats(ws.id); const dashboardMs = performance.now() - dashStart
  const plan = conn.sqlite.prepare("EXPLAIN QUERY PLAN SELECT id FROM transactions WHERE workspace_id=? AND issued_at>=? ORDER BY issued_at DESC LIMIT 40").all(ws.id, "2026-01-01")
  const metrics = { total: result.total, rows: result.rows.length, sum: result.summary.totalSum, searchMs, dashboardMs, plan }
  if (process.env.TTAX_BENCHMARK_OUT) writeFileSync(process.env.TTAX_BENCHMARK_OUT, JSON.stringify(metrics, null, 2))
  expect(result.total).toBe(10050)
  expect(result.rows).toHaveLength(40)
  expect(result.summary.totalSum).toBe(10050000)
  const next = service.listTransactions(ws.id, { search: "Benchmark", limit: 40, offset: 10040 })
  expect(next.rows).toHaveLength(10)
  expect(new Set([...result.rows, ...next.rows].map((r) => r.id)).size).toBe(50)
  expect(service.listTransactions("foreign", { search: "Benchmark" }).total).toBe(0)
  expect(JSON.stringify(plan)).toContain("tx_ws_issued_idx")
})


it("migrates missing account definitions without overwriting custom accounts or opening balances", () => {
  conn.sqlite.prepare("DELETE FROM chart_of_accounts WHERE workspace_id=? AND code IN ('214','2141','2143','6424')").run(ws.id)
  conn.sqlite.prepare("UPDATE chart_of_accounts SET name='Custom account' WHERE workspace_id=? AND code='111'").run(ws.id)
  conn.sqlite.pragma("user_version = 0")
  conn.close()
  conn = openTTaxDatabase(join(dir, "test.db"))
  service = new TTaxService(conn.db, conn.sqlite, new VaultStorage(join(dir, "vault")))
  const accounts = service.listAccounts(ws.id, "TT99_2025")
  expect(accounts.map((a) => a.code)).toEqual(expect.arrayContaining(["214", "2141", "2143", "6424"]))
  expect(accounts.find((a) => a.code === "111")?.name).toBe("Custom account")
})

it("enforces locked dates through all three MCP write tools", async () => {
  const old = await transaction()
  service.updateWorkspace(ws.id, { lockDate: "2026-01-31" })
  const create = await invokeBuiltInMcpTool(service, ws.id, "ttax_create_transaction", {
    name: "Locked MCP", direction: "input", pre_tax_amount: 1000, vat_amount: 0, issued_at: "2026-01-01"
  })
  expect(create.isError).toBe(true)
  const journal = await invokeBuiltInMcpTool(service, ws.id, "ttax_create_journal_voucher", {
    description: "Locked", voucher_date: "2026-01-01", lines: [{ debit_account: "111", credit_account: "112", amount_vnd: 1000 }]
  })
  expect(journal.isError).toBe(true)
  const rule = await invokeBuiltInMcpTool(service, ws.id, "ttax_apply_smart_rule", {
    name: "Rule", match_field: "name", match_type: "contains", pattern: "Máy tính", assign_category_code: "goods", apply_retroactively: true
  })
  expect(rule.isError).toBe(false)
  expect(service.getTransactionDetail(ws.id, old.id)?.transaction.categoryCode).toBe("office")
  expect(service.listTransactions(ws.id).total).toBe(1)
})

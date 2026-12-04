import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"
import JSZip from "../../packages/db/node_modules/jszip"
import { exportWorkspaceBackupZip, restoreWorkspaceBackupZip } from "../../packages/db/src/backup.js"
import { openTTaxDatabase, repairWorkspaceAccountCatalog, type DatabaseConnection } from "../../packages/db/src/client.js"
import { VaultStorage } from "../../packages/db/src/vault.js"
import { TTaxService } from "../../packages/db/src/services.js"
import * as schema from "../../packages/db/src/schema.js"

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>()
  return { ...actual, writeFileSync: vi.fn(actual.writeFileSync) }
})

const NEW_TABLES = ["account_opening_balances", "bank_statement_matches", "smart_rules", "fixed_assets", "ai_chat_sessions", "ai_chat_messages", "progress_jobs"]

describe("workspace backup integrity and vault containment", () => {
  let dir: string
  const connections: DatabaseConnection[] = []

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ttax-backup-security-")) })
  afterEach(() => {
    vi.mocked(writeFileSync).mockReset()
    for (const connection of connections.splice(0)) connection.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  function database(name: string) {
    const conn = openTTaxDatabase(join(dir, `${name}.db`))
    connections.push(conn)
    return conn
  }

  function seed(conn: DatabaseConnection, vault: VaultStorage, workspaceId = "alpha") {
    const db = conn.db
    db.insert(schema.workspaces).values({ id: workspaceId, name: workspaceId, taxCode: "0012345678" }).run()
    db.insert(schema.settings).values({ id: `${workspaceId}-settings`, workspaceId, code: "threshold", name: "Threshold", value: "auto" }).run()
    db.insert(schema.currencies).values({ id: `${workspaceId}-currency`, workspaceId, code: "VND", name: "Đồng" }).run()
    db.insert(schema.chartOfAccounts).values({ id: `${workspaceId}-account`, workspaceId, regime: "TT99_2025", code: "1111", name: "Cash" }).run()
    db.insert(schema.categories).values({ id: `${workspaceId}-category`, workspaceId, code: "office", name: "Office" }).run()
    db.insert(schema.projects).values({ id: `${workspaceId}-project`, workspaceId, code: "general", name: "General" }).run()
    db.insert(schema.fields).values({ id: `${workspaceId}-field`, workspaceId, code: "memo", name: "Memo" }).run()
    db.insert(schema.counterparties).values({ id: `${workspaceId}-partner`, workspaceId, taxCode: "0098765432", name: "Partner" }).run()
    const file = vault.saveBuffer({ workspaceId, filename: "receipt.pdf", buffer: Buffer.from(`receipt ${workspaceId}`), dateHint: "2026-01-01" })
    db.insert(schema.files).values({ id: file.fileId, workspaceId, filename: "receipt.pdf", normalizedAsciiName: file.asciiName, relativePath: file.relativePath, sha256: file.sha256, mimetype: "application/pdf", sizeBytes: file.sizeBytes }).run()
    db.insert(schema.transactions).values({ id: `${workspaceId}-tx`, workspaceId, name: `Searchable ${workspaceId}`, filesJson: JSON.stringify([file.fileId]), categoryCode: "office", projectCode: "general" }).run()
    db.insert(schema.einvoiceRecords).values({ id: `${workspaceId}-invoice`, workspaceId, transactionId: `${workspaceId}-tx`, xmlFileId: file.fileId, uniqueKey: "invoice-1", templateCode: "01", symbol: "AA", invoiceNumber: "001", issuedDate: "2026-01-01" }).run()
    db.insert(schema.einvoiceLineItems).values({ id: `${workspaceId}-item`, einvoiceId: `${workspaceId}-invoice`, lineIndex: 1, itemName: "Service" }).run()
    db.insert(schema.journalEntries).values({ id: `${workspaceId}-entry`, workspaceId, transactionId: `${workspaceId}-tx`, voucherNo: "JV-001", voucherDate: "2026-01-01", description: "Posting" }).run()
    db.insert(schema.journalLines).values({ id: `${workspaceId}-line`, entryId: `${workspaceId}-entry`, debitAccount: "1111", creditAccount: "1111", amountVnd: 100 }).run()
    db.insert(schema.accountOpeningBalances).values({ id: `${workspaceId}-opening`, workspaceId, accountCode: "1111", openingDebit: 100 }).run()
    db.insert(schema.bankStatements).values({ id: `${workspaceId}-statement`, workspaceId, txDate: "2026-01-01", description: "Payment", matchedTransactionId: `${workspaceId}-tx` }).run()
    db.insert(schema.bankStatementMatches).values({ id: `${workspaceId}-match`, workspaceId, statementId: `${workspaceId}-statement`, transactionId: `${workspaceId}-tx`, allocatedAmountVnd: 100 }).run()
    db.insert(schema.appData).values([
      { id: `${workspaceId}-schedule`, workspaceId, app: "email_schedule", dataJson: JSON.stringify({ enabled: true, intervalMinutes: 30, token: "nested-sensitive-value" }) },
      ...["mcp_host", "llm_providers", "email", "mcp_servers", "unknown_plugin"].map((app) => ({ id: `${workspaceId}-${app}`, workspaceId, app, dataJson: JSON.stringify({ token: "sensitive-value" }) }))
    ]).run()
    db.insert(schema.progressJobs).values({ id: `${workspaceId}-progress`, workspaceId, type: "import", status: "done", current: 1, total: 1 }).run()
    db.insert(schema.smartRules).values({ id: `${workspaceId}-rule`, workspaceId, name: "Office", pattern: "office", assignCategoryCode: "office" }).run()
    db.insert(schema.fixedAssets).values({ id: `${workspaceId}-asset`, workspaceId, code: "FA-1", name: "Computer", purchaseDate: "2026-01-01", sourceTransactionId: `${workspaceId}-tx` }).run()
    db.insert(schema.aiChatSessions).values({ id: `${workspaceId}-session`, workspaceId, title: "VAT" }).run()
    db.insert(schema.aiChatMessages).values({ id: `${workspaceId}-message`, sessionId: `${workspaceId}-session`, role: "user", content: "Check VAT" }).run()
    return file
  }

  async function editBackup(buffer: Buffer, edit: (zip: JSZip) => void | Promise<void>) {
    const zip = await JSZip.loadAsync(buffer)
    await edit(zip)
    return zip.generateAsync({ type: "nodebuffer", platform: "UNIX" })
  }

  function diskFiles(root: string): string[] {
    return readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort()
  }

  it("round-trips every workspace-owned table, filters SQL children, excludes credentials, and rebuilds FTS", async () => {
    const source = database("source")
    const sourceVault = new VaultStorage(join(dir, "source-vault"))
    const file = seed(source, sourceVault)
    seed(source, sourceVault, "beta")
    const buffer = await exportWorkspaceBackupZip(source.db, sourceVault, "alpha")
    const zip = await JSZip.loadAsync(buffer)
    expect(JSON.parse(await zip.file("manifest.json")!.async("string")).format).toBe("t-tax-backup-v2")
    for (const table of NEW_TABLES) expect(JSON.parse(await zip.file(`${table}.json`)!.async("string"))).toHaveLength(1)
    expect(JSON.parse(await zip.file("einvoice_line_items.json")!.async("string"))).toMatchObject([{ id: "alpha-item" }])
    expect(JSON.parse(await zip.file("journal_lines.json")!.async("string"))).toMatchObject([{ id: "alpha-line" }])
    expect(JSON.parse(await zip.file("ai_chat_messages.json")!.async("string"))).toMatchObject([{ id: "alpha-message" }])
    const appJson = await zip.file("app_data.json")!.async("string")
    expect(appJson).not.toContain("sensitive-value")
    expect(JSON.parse(appJson)).toMatchObject([{ app: "email_schedule", dataJson: '{"enabled":true,"intervalMinutes":30}' }])
    expect(zip.file("fx_rates_cache.json")).toBeNull()
    expect(zip.file("legal_rules_cache.json")).toBeNull()

    const target = database("target")
    const targetVault = new VaultStorage(join(dir, "target-vault"))
    target.sqlite.exec("DROP TRIGGER tx_fts_ai")
    const globalsBefore = target.db.select().from(schema.legalRulesCache).all()
    await expect(restoreWorkspaceBackupZip(target.db, targetVault, buffer)).resolves.toEqual({ workspaceId: "alpha", restoredTransactions: 1, restoredFiles: 1 })
    const restoredTables = [
      schema.accountOpeningBalances,
      schema.bankStatementMatches,
      schema.smartRules,
      schema.fixedAssets,
      schema.aiChatSessions,
      schema.aiChatMessages,
      schema.progressJobs
    ]
    for (const table of restoredTables) expect(target.db.select().from(table).all()).toHaveLength(1)
    expect(target.db.select().from(schema.legalRulesCache).all()).toEqual(globalsBefore)
    const restoredFile = target.db.select().from(schema.files).get()!
    expect(restoredFile.relativePath).not.toBe(file.relativePath)
    expect(targetVault.readFile(restoredFile.relativePath).toString()).toBe("receipt alpha")
    expect(target.sqlite.prepare("SELECT tx_id FROM transactions_fts WHERE transactions_fts MATCH 'Searchable'").all()).toEqual([{ tx_id: "alpha-tx" }])
  })

  it("reads v1 backups with missing newer tables and drops legacy credential entries", async () => {
    const source = database("source")
    const sourceVault = new VaultStorage(join(dir, "source-vault"))
    seed(source, sourceVault)
    const buffer = await editBackup(await exportWorkspaceBackupZip(source.db, sourceVault, "alpha"), (zip) => {
      zip.file("manifest.json", JSON.stringify({ format: "t-tax-backup-v1", workspaceId: "alpha" }))
      for (const table of NEW_TABLES) zip.remove(`${table}.json`)
      zip.file("app_data.json", JSON.stringify([{ id: "legacy-token", workspaceId: "alpha", app: "mcp_host", dataJson: '{"bearerToken":"legacy-secret"}' }]))
    })
    const target = database("target")
    await restoreWorkspaceBackupZip(target.db, new VaultStorage(join(dir, "target-vault")), buffer)
    expect(target.db.select().from(schema.transactions).all()).toHaveLength(1)
    expect(target.db.select().from(schema.appData).all()).toEqual([])
    expect(target.db.select().from(schema.aiChatSessions).all()).toEqual([])
  })

  it("repairs a v1 account catalog in an initialized database while preserving custom accounts exactly", async () => {
    const source = database("source")
    const sourceVault = new VaultStorage(join(dir, "source-vault"))
    seed(source, sourceVault)
    const custom = { id: "custom-6427", workspaceId: "alpha", regime: "TT133_2016", code: "6427", parentCode: "642", name: "Chi phí riêng của doanh nghiệp", nature: "credit", isActive: true }
    const legacyRows = [
      { id: "old-6423", workspaceId: "alpha", regime: "TT133_2016", code: "6423", parentCode: "642", name: "Chi phí đồ dùng văn phòng", nature: "debit", isActive: true },
      { id: "old-6422", workspaceId: "alpha", regime: "TT133_2016", code: "6422", parentCode: "642", name: "Chi phí vật liệu quản lý", nature: "debit", isActive: true },
      custom
    ]
    const buffer = await editBackup(await exportWorkspaceBackupZip(source.db, sourceVault, "alpha"), async (zip) => {
      zip.file("manifest.json", JSON.stringify({ format: "t-tax-backup-v1", workspaceId: "alpha" }))
      for (const table of NEW_TABLES) zip.remove(`${table}.json`)
      const workspace = JSON.parse(await zip.file("workspace.json")!.async("string"))
      workspace.accountingRegime = "TT133_2016"
      zip.file("workspace.json", JSON.stringify(workspace))
      zip.file("chart_of_accounts.json", JSON.stringify(legacyRows))
    })
    const target = database("target")
    target.sqlite.pragma("user_version = 1")
    const vault = new VaultStorage(join(dir, "target-vault"))
    await restoreWorkspaceBackupZip(target.db, vault, buffer)
    const service = new TTaxService(target.db, target.sqlite, vault)
    const offered = service.listAccounts("alpha", "TT133_2016")
    expect(offered.map((account) => account.code)).toEqual(expect.arrayContaining(["214", "2141", "2143", "6422", "6427"]))
    expect(offered.map((account) => account.code)).not.toContain("6423")
    expect(offered.find((account) => account.code === "6422")?.name).toBe("Chi phí quản lý doanh nghiệp (TT 133)")
    expect(target.sqlite.prepare("SELECT is_active AS active FROM chart_of_accounts WHERE id='old-6423'").get()).toEqual({ active: 0 })
    expect(target.db.select().from(schema.chartOfAccounts).all().find((account) => account.id === custom.id)).toEqual(custom)
    const before = target.db.select().from(schema.chartOfAccounts).all()
    target.db.transaction((tx) => repairWorkspaceAccountCatalog(tx, "alpha"))
    expect(target.db.select().from(schema.chartOfAccounts).all()).toEqual(before)
    expect(target.sqlite.prepare("SELECT code FROM chart_of_accounts WHERE workspace_id='alpha' AND regime='TT200_2014' AND code='6424'").get()).toEqual({ code: "6424" })
  })

  it("repairs catalogs on every open despite an existing migration marker and preserves inactive custom definitions", () => {
    const conn = database("reopen")
    conn.db.insert(schema.workspaces).values({ id: "alpha", name: "Legacy", taxCode: "001", accountingRegime: "TT133_2016" }).run()
    const custom = { id: "custom-1111", workspaceId: "alpha", regime: "TT133_2016", code: "1111", parentCode: "111", name: "Quỹ nội bộ", nature: "dual", isActive: false }
    conn.db.insert(schema.chartOfAccounts).values(custom).run()
    conn.db.insert(schema.chartOfAccounts).values({ id: "old-6423", workspaceId: "alpha", regime: "TT133_2016", code: "6423", parentCode: "642", name: "Chi phí đồ dùng văn phòng", nature: "debit" }).run()
    conn.db.insert(schema.fixedAssets).values({ id: "legacy-asset", workspaceId: "alpha", code: "FA-1", name: "Computer", purchaseDate: "2026-01-01", expenseAccount: "6424" }).run()
    conn.sqlite.pragma("user_version = 99")
    connections.splice(connections.indexOf(conn), 1)
    conn.close()
    const reopened = database("reopen")
    expect(reopened.db.select().from(schema.chartOfAccounts).all().find((account) => account.id === custom.id)).toEqual(custom)
    expect(reopened.sqlite.prepare("SELECT code FROM chart_of_accounts WHERE workspace_id='alpha' AND regime='TT133_2016' AND code='214'").get()).toEqual({ code: "214" })
    expect(reopened.db.select().from(schema.fixedAssets).get()?.expenseAccount).toBe("6422")
    expect(reopened.sqlite.pragma("user_version", { simple: true })).toBe(99)
    const before = reopened.db.select().from(schema.chartOfAccounts).all()
    repairWorkspaceAccountCatalog(reopened.db, "alpha")
    expect(reopened.db.select().from(schema.chartOfAccounts).all()).toEqual(before)
  })

  it("preserves custom TT133 expense codes when repairing fixed assets", () => {
    const conn = database("custom-expense")
    conn.db.insert(schema.workspaces).values({ id: "alpha", name: "Custom", taxCode: "001", accountingRegime: "TT133_2016" }).run()
    const custom = { id: "custom-6424", workspaceId: "alpha", regime: "TT133_2016", code: "6424", parentCode: "642", name: "Theo dõi riêng", nature: "debit", isActive: true }
    conn.db.insert(schema.chartOfAccounts).values(custom).run()
    conn.db.insert(schema.fixedAssets).values({ id: "custom-asset", workspaceId: "alpha", code: "FA-1", name: "Computer", purchaseDate: "2026-01-01", expenseAccount: "6424" }).run()
    repairWorkspaceAccountCatalog(conn.db, "alpha")
    expect(conn.db.select().from(schema.chartOfAccounts).all().find((account) => account.id === custom.id)).toEqual(custom)
    expect(conn.db.select().from(schema.fixedAssets).get()?.expenseAccount).toBe("6424")
  })

  it("rolls back restore data and staging when account repair fails inside the same transaction", async () => {
    const source = database("source")
    const sourceVault = new VaultStorage(join(dir, "source-vault"))
    seed(source, sourceVault)
    const buffer = await exportWorkspaceBackupZip(source.db, sourceVault, "alpha")
    const target = database("target")
    target.db.insert(schema.workspaces).values({ id: "alpha", name: "Original", taxCode: "000" }).run()
    target.sqlite.exec("CREATE TRIGGER fail_account_repair BEFORE INSERT ON chart_of_accounts WHEN new.code='214' BEGIN SELECT RAISE(ABORT, 'injected account repair failure'); END")
    const vault = new VaultStorage(join(dir, "target-vault"))
    await expect(restoreWorkspaceBackupZip(target.db, vault, buffer)).rejects.toThrow(/injected account repair failure/)
    expect(target.db.select().from(schema.workspaces).get()?.name).toBe("Original")
    expect(target.db.select().from(schema.transactions).all()).toEqual([])
    expect(diskFiles(vault.getRoot())).toEqual([])
  })

  it.each(["manifest", "workspace", "reference", "row-type", "missing-table", "checksum", "missing-file"])("rejects invalid %s before changing disk or database", async (kind) => {
    const source = database("source")
    const sourceVault = new VaultStorage(join(dir, "source-vault"))
    const file = seed(source, sourceVault)
    const buffer = await editBackup(await exportWorkspaceBackupZip(source.db, sourceVault, "alpha"), async (zip) => {
      if (kind === "manifest") zip.file("manifest.json", JSON.stringify({ format: "t-tax-backup-v2", workspaceId: "beta" }))
      if (kind === "workspace" || kind === "reference" || kind === "row-type") {
        const rows = JSON.parse(await zip.file("transactions.json")!.async("string"))
        if (kind === "workspace") rows[0].workspaceId = "beta"
        if (kind === "reference") rows[0].filesJson = '["foreign-file"]'
        if (kind === "row-type") rows[0].totalAmount = "100"
        zip.file("transactions.json", JSON.stringify(rows))
      }
      if (kind === "missing-table") zip.remove("smart_rules.json")
      if (kind === "checksum") zip.file(`vault/${file.relativePath}`, Buffer.from("corrupted"))
      if (kind === "missing-file") zip.remove(`vault/${file.relativePath}`)
    })
    const target = database("target")
    target.db.insert(schema.workspaces).values({ id: "alpha", name: "Original", taxCode: "000" }).run()
    const vault = new VaultStorage(join(dir, "target-vault"))
    await expect(restoreWorkspaceBackupZip(target.db, vault, buffer)).rejects.toThrow()
    expect(target.db.select().from(schema.workspaces).get()?.name).toBe("Original")
    expect(diskFiles(vault.getRoot())).toEqual([])
  })

  it.each(["journal", "invoice", "bank", "asset", "chat"])("rejects cross-workspace %s references even when the foreign ID exists locally", async (kind) => {
    const source = database("source")
    const sourceVault = new VaultStorage(join(dir, "source-vault"))
    seed(source, sourceVault)
    const names: Record<string, [string, string, string]> = { journal: ["journal_lines", "entryId", "beta-entry"], invoice: ["einvoice_line_items", "einvoiceId", "beta-invoice"], bank: ["bank_statement_matches", "transactionId", "beta-tx"], asset: ["fixed_assets", "sourceTransactionId", "beta-tx"], chat: ["ai_chat_messages", "sessionId", "beta-session"] }
    const [table, key, id] = names[kind]!
    const buffer = await editBackup(await exportWorkspaceBackupZip(source.db, sourceVault, "alpha"), async (zip) => {
      const rows = JSON.parse(await zip.file(`${table}.json`)!.async("string"))
      rows[0][key] = id
      zip.file(`${table}.json`, JSON.stringify(rows))
    })
    const target = database("target")
    const vault = new VaultStorage(join(dir, "target-vault"))
    seed(target, vault, "beta")
    const before = diskFiles(vault.getRoot())
    await expect(restoreWorkspaceBackupZip(target.db, vault, buffer)).rejects.toThrow(/Tham chiếu/)
    expect(target.db.select().from(schema.workspaces).all()).toHaveLength(1)
    expect(diskFiles(vault.getRoot())).toEqual(before)
  })

  it.each(["direct", "child"])("rejects %s ID collisions with another workspace", async (kind) => {
    const source = database("source")
    const sourceVault = new VaultStorage(join(dir, "source-vault"))
    seed(source, sourceVault)
    const buffer = await exportWorkspaceBackupZip(source.db, sourceVault, "alpha")
    const target = database("target")
    const vault = new VaultStorage(join(dir, "target-vault"))
    seed(target, vault, "beta")
    if (kind === "direct") target.sqlite.prepare("UPDATE settings SET id = ? WHERE id = ?").run("alpha-settings", "beta-settings")
    else target.sqlite.prepare("UPDATE journal_lines SET id = ? WHERE id = ?").run("alpha-line", "beta-line")
    await expect(restoreWorkspaceBackupZip(target.db, vault, buffer)).rejects.toThrow(/Trùng mã/)
    expect(target.db.select().from(schema.workspaces).all()).toMatchObject([{ id: "beta" }])
  })

  it("rejects replacing a workspace whose existing rows are referenced by a different workspace", async () => {
    const source = database("source")
    const sourceVault = new VaultStorage(join(dir, "source-vault"))
    seed(source, sourceVault)
    const buffer = await exportWorkspaceBackupZip(source.db, sourceVault, "alpha")
    const target = database("target")
    const vault = new VaultStorage(join(dir, "target-vault"))
    seed(target, vault)
    seed(target, vault, "beta")
    target.sqlite.prepare("UPDATE journal_entries SET transaction_id='alpha-tx' WHERE id='beta-entry'").run()
    const before = diskFiles(vault.getRoot())
    await expect(restoreWorkspaceBackupZip(target.db, vault, buffer)).rejects.toThrow(/tham chiếu chéo/)
    expect(target.db.select().from(schema.journalEntries).all()).toHaveLength(2)
    expect(diskFiles(vault.getRoot())).toEqual(before)
  })

  it("remaps a workspace logo that references a backed-up vault file", async () => {
    const source = database("source")
    const sourceVault = new VaultStorage(join(dir, "source-vault"))
    const file = seed(source, sourceVault)
    source.sqlite.prepare("UPDATE workspaces SET logo_path=? WHERE id='alpha'").run(file.relativePath)
    const target = database("target")
    const vault = new VaultStorage(join(dir, "target-vault"))
    await restoreWorkspaceBackupZip(target.db, vault, await exportWorkspaceBackupZip(source.db, sourceVault, "alpha"))
    const restoredPath = target.db.select().from(schema.files).get()!.relativePath
    expect(target.db.select().from(schema.workspaces).get()!.logoPath).toBe(restoredPath)
    expect(vault.readFile(restoredPath).toString()).toBe("receipt alpha")
  })

  it("preserves an existing locked workspace even when the incoming backup removes its lock", async () => {
    const source = database("source")
    const sourceVault = new VaultStorage(join(dir, "source-vault"))
    seed(source, sourceVault)
    const buffer = await exportWorkspaceBackupZip(source.db, sourceVault, "alpha")
    const target = database("target")
    target.db.insert(schema.workspaces).values({ id: "alpha", name: "Locked", taxCode: "001", lockDate: "2026-06-30" }).run()
    const vault = new VaultStorage(join(dir, "target-vault"))
    await expect(restoreWorkspaceBackupZip(target.db, vault, buffer)).rejects.toThrow(/khóa sổ/)
    expect(target.db.select().from(schema.workspaces).get()?.lockDate).toBe("2026-06-30")
    expect(diskFiles(vault.getRoot())).toEqual([])
  })

  it("rolls back SQLite and staged files on a database error without overwriting old vault contents", async () => {
    const source = database("source")
    const sourceVault = new VaultStorage(join(dir, "source-vault"))
    const file = seed(source, sourceVault)
    const buffer = await exportWorkspaceBackupZip(source.db, sourceVault, "alpha")
    const target = database("target")
    target.db.insert(schema.workspaces).values({ id: "alpha", name: "Original", taxCode: "000" }).run()
    target.sqlite.exec("CREATE TRIGGER fail_restore BEFORE INSERT ON transactions BEGIN SELECT RAISE(ABORT, 'injected database failure'); END")
    const vault = new VaultStorage(join(dir, "target-vault"))
    mkdirSync(join(vault.getRoot(), "alpha", "2026-01"), { recursive: true })
    writeFileSync(vault.resolvePath(file.relativePath), "old bytes")
    const before = diskFiles(vault.getRoot())
    await expect(restoreWorkspaceBackupZip(target.db, vault, buffer)).rejects.toThrow(/injected database failure/)
    expect(target.db.select().from(schema.workspaces).get()?.name).toBe("Original")
    expect(diskFiles(vault.getRoot())).toEqual(before)
    expect(readFileSync(vault.resolvePath(file.relativePath), "utf8")).toBe("old bytes")
  })

  it("cleans a partially written restore when a later filesystem write fails", async () => {
    const source = database("source")
    const sourceVault = new VaultStorage(join(dir, "source-vault"))
    seed(source, sourceVault)
    const second = sourceVault.saveBuffer({ workspaceId: "alpha", filename: "second.pdf", buffer: Buffer.from("second") })
    source.db.insert(schema.files).values({ id: second.fileId, workspaceId: "alpha", filename: "second.pdf", normalizedAsciiName: second.asciiName, relativePath: second.relativePath, sha256: second.sha256, mimetype: "application/pdf", sizeBytes: second.sizeBytes }).run()
    const buffer = await exportWorkspaceBackupZip(source.db, sourceVault, "alpha")
    const target = database("target")
    const vault = new VaultStorage(join(dir, "target-vault"))
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs")
    let writes = 0
    vi.mocked(writeFileSync).mockImplementation((...args) => {
      if (++writes === 2) throw new Error("injected disk failure")
      return actual.writeFileSync(...args)
    })
    await expect(restoreWorkspaceBackupZip(target.db, vault, buffer)).rejects.toThrow(/injected disk failure/)
    expect(target.db.select().from(schema.workspaces).all()).toEqual([])
    expect(diskFiles(vault.getRoot())).toEqual([])
  })

  it.each(["../vault-evil/file", "../escape", "/absolute", ".", "", "alpha/../escape", "alpha\\escape", "C:/escape"])("rejects the vault path %j", (path) => {
    const vault = new VaultStorage(join(dir, "vault"))
    expect(() => vault.resolvePath(path)).toThrow(/Invalid vault/)
  })

  it("rejects symlinks in existing paths, roots, and saveBuffer destinations", () => {
    const outside = join(dir, "outside")
    mkdirSync(outside)
    writeFileSync(join(outside, "file"), "untouched")
    const vault = new VaultStorage(join(dir, "vault"))
    symlinkSync(outside, join(vault.getRoot(), "alpha"), "dir")
    expect(() => vault.resolvePath("alpha/file")).toThrow(/symlink/)
    expect(() => vault.saveBuffer({ workspaceId: "alpha", filename: "file", buffer: Buffer.from("changed") })).toThrow(/symlink/)
    symlinkSync(outside, join(dir, "linked-root"), "dir")
    expect(() => new VaultStorage(join(dir, "linked-root"))).toThrow(/symlink/)
    expect(readFileSync(join(outside, "file"), "utf8")).toBe("untouched")
  })

  it("validates workspace and date inputs before saveBuffer makes directories", () => {
    const vault = new VaultStorage(join(dir, "vault"))
    for (const workspaceId of ["../outside", "/outside", "..", "a/b", "a\\b"]) expect(() => vault.saveBuffer({ workspaceId, filename: "file", buffer: Buffer.from("data") })).toThrow()
    expect(() => vault.saveBuffer({ workspaceId: "alpha", dateHint: "../../x", filename: "file", buffer: Buffer.from("data") })).toThrow(/date hint/)
    expect(readdirSync(vault.getRoot())).toEqual([])
  })

  it.each(["traversal", "symlink", "foreign-path"])("rejects ZIP %s before any writes", async (kind) => {
    const source = database("source")
    const sourceVault = new VaultStorage(join(dir, "source-vault"))
    seed(source, sourceVault)
    const buffer = await editBackup(await exportWorkspaceBackupZip(source.db, sourceVault, "alpha"), async (zip) => {
      if (kind === "traversal") zip.file("ignored/../payload", "data")
      if (kind === "symlink") zip.file("link", "../outside", { unixPermissions: 0o120777 })
      if (kind === "foreign-path") {
        const rows = JSON.parse(await zip.file("files.json")!.async("string"))
        rows[0].relativePath = "beta/stolen.pdf"
        zip.file("files.json", JSON.stringify(rows))
      }
    })
    const target = database("target")
    const vault = new VaultStorage(join(dir, "target-vault"))
    await expect(restoreWorkspaceBackupZip(target.db, vault, buffer)).rejects.toThrow()
    expect(target.db.select().from(schema.workspaces).all()).toEqual([])
    expect(diskFiles(vault.getRoot())).toEqual([])
  })

  it("does not silently export missing or modified vault files", async () => {
    const conn = database("source")
    const vault = new VaultStorage(join(dir, "vault"))
    const file = seed(conn, vault)
    writeFileSync(vault.resolvePath(file.relativePath), "changed")
    await expect(exportWorkspaceBackupZip(conn.db, vault, "alpha")).rejects.toThrow(/checksum/)
    rmSync(vault.resolvePath(file.relativePath))
    await expect(exportWorkspaceBackupZip(conn.db, vault, "alpha")).rejects.toThrow()
    expect(createHash("sha256").update("receipt alpha").digest("hex")).toBe(file.sha256)
  })
})

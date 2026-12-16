import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import JSZip from "jszip"
import { and, eq, getTableColumns, inArray, not, sql, type SQL } from "drizzle-orm"
import type { AnySQLiteTable } from "drizzle-orm/sqlite-core"
import * as schema from "./schema.js"
import { repairWorkspaceAccountCatalog, type TTaxDb } from "./client.js"
import type { VaultStorage } from "./vault.js"

const BACKUP_FORMAT_VERSION = "t-tax-backup-v2"
const LEGACY_FORMAT_VERSION = "t-tax-backup-v1"
type Row = Record<string, unknown>
type TableSpec = { name: string; table: AnySQLiteTable; parent?: { table: AnySQLiteTable; key: string }; optionalInV2?: boolean }

// Order follows foreign keys. Shared FX/legal caches do not belong to a workspace.
const TABLES: TableSpec[] = [
  { name: "settings", table: schema.settings },
  { name: "currencies", table: schema.currencies },
  { name: "chart_of_accounts", table: schema.chartOfAccounts },
  { name: "categories", table: schema.categories },
  { name: "projects", table: schema.projects },
  { name: "fields", table: schema.fields },
  { name: "counterparties", table: schema.counterparties },
  { name: "files", table: schema.files },
  { name: "transactions", table: schema.transactions },
  { name: "einvoice_records", table: schema.einvoiceRecords },
  { name: "einvoice_line_items", table: schema.einvoiceLineItems, parent: { table: schema.einvoiceRecords, key: "einvoiceId" } },
  { name: "journal_entries", table: schema.journalEntries },
  { name: "journal_lines", table: schema.journalLines, parent: { table: schema.journalEntries, key: "entryId" } },
  { name: "account_opening_balances", table: schema.accountOpeningBalances },
  { name: "bank_statements", table: schema.bankStatements },
  { name: "bank_statement_matches", table: schema.bankStatementMatches },
  { name: "app_data", table: schema.appData },
  { name: "progress_jobs", table: schema.progressJobs },
  { name: "smart_rules", table: schema.smartRules },
  { name: "fixed_assets", table: schema.fixedAssets },
  { name: "fixed_asset_depreciation_runs", table: schema.fixedAssetDepreciationRuns, optionalInV2: true },
  { name: "pit_employees", table: schema.pitEmployees, optionalInV2: true },
  { name: "pit_payroll_entries", table: schema.pitPayrollEntries, optionalInV2: true },
  { name: "inventory_items", table: schema.inventoryItems, optionalInV2: true },
  { name: "inventory_movements", table: schema.inventoryMovements, optionalInV2: true },
  { name: "ai_chat_sessions", table: schema.aiChatSessions },
  { name: "ai_chat_messages", table: schema.aiChatMessages, parent: { table: schema.aiChatSessions, key: "sessionId" } }
]


const REFERENCES = [
  ["files", "pairedFileId", "files"],
  ["einvoice_records", "transactionId", "transactions"],
  ["einvoice_records", "xmlFileId", "files"],
  ["einvoice_records", "pdfFileId", "files"],
  ["einvoice_line_items", "einvoiceId", "einvoice_records"],
  ["journal_entries", "transactionId", "transactions"],
  ["journal_lines", "entryId", "journal_entries"],
  ["bank_statements", "matchedTransactionId", "transactions"],
  ["bank_statement_matches", "statementId", "bank_statements"],
  ["bank_statement_matches", "transactionId", "transactions"],
  ["fixed_assets", "sourceTransactionId", "transactions"],
  ["fixed_asset_depreciation_runs", "assetId", "fixed_assets"],
  ["fixed_asset_depreciation_runs", "journalEntryId", "journal_entries"],
  ["pit_payroll_entries", "employeeId", "pit_employees"],
  ["pit_payroll_entries", "journalEntryId", "journal_entries"],
  ["inventory_movements", "itemId", "inventory_items"],
  ["inventory_movements", "transactionId", "transactions"],
  ["inventory_movements", "journalEntryId", "journal_entries"],
  ["ai_chat_messages", "sessionId", "ai_chat_sessions"]
] as const
const TABLE_BY_NAME = new Map(TABLES.map((spec) => [spec.name, spec]))

function scope(db: TTaxDb, spec: TableSpec, workspaceId: string): SQL {
  const columns = getTableColumns(spec.table)
  if (!spec.parent) return eq(columns.workspaceId!, workspaceId)
  const parent = getTableColumns(spec.parent.table)
  return inArray(columns[spec.parent.key]!, db.select({ id: parent.id! }).from(spec.parent.table).where(eq(parent.workspaceId!, workspaceId)))
}

function object(value: unknown, label: string): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Dữ liệu sao lưu không hợp lệ: ${label}`)
  return value as Row
}

function validateRow(value: unknown, table: AnySQLiteTable, label: string): Row {
  const row = object(value, label)
  const columns = getTableColumns(table)
  for (const key of Object.keys(row)) {
    if (!Object.hasOwn(columns, key)) throw new Error(`Cột không hợp lệ: ${label}.${key}`)
  }
  for (const [key, column] of Object.entries(columns)) {
    const value = row[key]
    if (value === undefined) {
      if ((column.notNull && !column.hasDefault) || column.primary) throw new Error(`Thiếu cột ${label}.${key}`)
      continue
    }
    if (value === null) {
      if (column.notNull || column.primary) throw new Error(`Cột rỗng: ${label}.${key}`)
      continue
    }
    if (typeof value !== column.dataType || (typeof value === "number" && (!Number.isFinite(value) || (column.getSQLType() === "integer" && !Number.isSafeInteger(value))))) {
      throw new Error(`Kiểu cột không hợp lệ: ${label}.${key}`)
    }
    if ((key === "id" || key === "workspaceId") && (typeof value !== "string" || !value || value.includes("\0"))) {
      throw new Error(`Mã không hợp lệ: ${label}.${key}`)
    }
    if (key.endsWith("Json") && typeof value === "string") {
      try { JSON.parse(value) } catch { throw new Error(`JSON không hợp lệ: ${label}.${key}`) }
    }
  }
  return row
}

function workspaceIdentifier(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value || /[\\/:\0]/.test(value) || [".", ".."].includes(value)) throw new Error("Mã workspace không hợp lệ.")
}

function safeAppData(rows: Row[]): Row[] {
  // Only the known non-secret schedule fields can leave this machine, including legacy imports.
  return rows.filter((row) => row.app === "email_schedule").map((row) => {
    const data = object(JSON.parse(String(row.dataJson)), "email_schedule")
    return { ...row, dataJson: JSON.stringify({ enabled: data.enabled === true, intervalMinutes: typeof data.intervalMinutes === "number" && Number.isFinite(data.intervalMinutes) ? data.intervalMinutes : 15 }) }
  })
}

function validateReferences(tables: Map<string, Row[]>): void {
  const ids = new Map([...tables].map(([name, rows]) => [name, new Set(rows.map((row) => row.id))]))
  const reference = (table: string, key: string, target: string) => {
    for (const row of tables.get(table)!) {
      const value = row[key]
      if (value !== null && value !== undefined && !ids.get(target)!.has(value)) throw new Error(`Tham chiếu ngoài workspace: ${table}.${key}`)
    }
  }
  for (const [table, key, target] of REFERENCES) reference(table, key, target)
  for (const row of tables.get("transactions")!) {
    const fileIds: unknown = JSON.parse(String(row.filesJson ?? "[]"))
    if (!Array.isArray(fileIds) || fileIds.some((id) => typeof id !== "string" || !ids.get("files")!.has(id))) throw new Error("Tham chiếu file ngoài workspace: transactions.filesJson")
  }
}

function assertCanReplace(db: TTaxDb, workspaceId: string, tables: Map<string, Row[]>): void {
  const existing = db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
  if (existing?.lockDate) throw new Error("Không thể phục hồi đè workspace đã khóa sổ; thao tác này có thể làm yếu khóa sổ.")
  // Old versions could create cross-workspace links; cascading deletion must not damage their owners.
  if (existing) {
    for (const [name, key, targetName] of REFERENCES) {
      const source = TABLE_BY_NAME.get(name)!
      const target = TABLE_BY_NAME.get(targetName)!
      const columns = getTableColumns(source.table)
      const targetId = getTableColumns(target.table).id!
      const foreignLink = db.select({ id: columns.id! }).from(source.table).where(and(
        not(scope(db, source, workspaceId)),
        inArray(columns[key]!, db.select({ id: targetId }).from(target.table).where(scope(db, target, workspaceId)))
      )).get()
      if (foreignLink) throw new Error(`Workspace đang có tham chiếu chéo; chưa thể thay thế: ${name}.${key}`)
    }
  }
  for (const spec of TABLES) {
    const id = getTableColumns(spec.table).id!
    const rows = tables.get(spec.name)!
    for (let start = 0; start < rows.length; start += 400) {
      const incomingIds = rows.slice(start, start + 400).map((row) => String(row.id))
      const collision = db.select({ id }).from(spec.table).where(and(inArray(id, incomingIds), not(scope(db, spec, workspaceId)))).get()
      if (collision) throw new Error(`Trùng mã với workspace khác: ${spec.name}`)
    }
  }
}

export async function exportWorkspaceBackupZip(db: TTaxDb, vault: VaultStorage, workspaceId: string): Promise<Buffer> {
  workspaceIdentifier(workspaceId)
  const zip = new JSZip()
  // The SQL snapshot is synchronous so no other writer can split the exported tables.
  const snapshot = db.transaction((tx) => {
    const workspace = tx.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!workspace) throw new Error("Không tìm thấy Workspace để sao lưu.")
    const tables = new Map<string, Row[]>()
    for (const spec of TABLES) tables.set(spec.name, tx.select().from(spec.table).where(scope(tx, spec, workspaceId)).all())
    tables.set("app_data", safeAppData(tables.get("app_data")!))
    return { workspace, tables }
  })
  validateReferences(snapshot.tables)
  zip.file("manifest.json", JSON.stringify({ format: BACKUP_FORMAT_VERSION, exportedAt: new Date().toISOString(), workspaceId, excluded: ["global_caches", "secret_app_data"] }))
  zip.file("workspace.json", JSON.stringify(snapshot.workspace))
  for (const [name, rows] of snapshot.tables) zip.file(`${name}.json`, JSON.stringify(rows))
  if (snapshot.workspace.logoPath && !snapshot.tables.get("files")!.some((file) => file.relativePath === snapshot.workspace.logoPath)) throw new Error("Logo workspace chưa có trong danh sách file vault.")
  for (const file of snapshot.tables.get("files")!) {
    const relativePath = String(file.relativePath)
    vault.resolvePath(relativePath)
    if (!relativePath.startsWith(`${workspaceId}/`)) throw new Error("Đường dẫn file không thuộc workspace.")
    const buffer = vault.readFile(relativePath)
    if (buffer.length !== file.sizeBytes || createHash("sha256").update(buffer).digest("hex") !== file.sha256) throw new Error(`File vault bị thiếu hoặc sai checksum: ${file.id}`)
    zip.file(`vault/${relativePath}`, buffer)
  }
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" })
}

export async function restoreWorkspaceBackupZip(db: TTaxDb, vault: VaultStorage, zipBuffer: Buffer): Promise<{ workspaceId: string; restoredTransactions: number; restoredFiles: number }> {
  const zip = await JSZip.loadAsync(zipBuffer, { checkCRC32: true })
  for (const entry of Object.values(zip.files)) {
    const name = entry.unsafeOriginalName ?? entry.name
    const parts = name.replace(/\/$/, "").split("/")
    if (!name || name.startsWith("/") || /[\\\0]/.test(name) || /^[A-Za-z]:/.test(name) || parts.some((part) => !part || part === "." || part === "..") || name !== entry.name || (Number(entry.unixPermissions) & 0o170000) === 0o120000) {
      throw new Error("Đường dẫn ZIP không hợp lệ hoặc chứa symlink.")
    }
  }
  const readJson = async (name: string, required = true): Promise<unknown> => {
    const entry = zip.file(name)
    if (!entry) {
      if (required) throw new Error(`Tệp sao lưu thiếu ${name}.`)
      return []
    }
    try { return JSON.parse(await entry.async("string")) } catch { throw new Error(`JSON sao lưu không hợp lệ: ${name}`) }
  }
  const manifest = object(await readJson("manifest.json"), "manifest")
  if (![BACKUP_FORMAT_VERSION, LEGACY_FORMAT_VERSION].includes(String(manifest.format))) throw new Error("Phiên bản sao lưu không tương thích.")
  const workspace = validateRow(await readJson("workspace.json"), schema.workspaces, "workspace") as typeof schema.workspaces.$inferInsert
  workspaceIdentifier(workspace.id)
  if (manifest.workspaceId !== workspace.id) throw new Error("Workspace trong manifest không khớp dữ liệu.")
  if (workspace.lockDate && (!/^\d{4}-\d{2}-\d{2}$/.test(workspace.lockDate) || Number.isNaN(Date.parse(workspace.lockDate)) || new Date(workspace.lockDate).toISOString().slice(0, 10) !== workspace.lockDate)) throw new Error("Ngày khóa sổ trong bản sao lưu không hợp lệ.")
  const tables = new Map<string, Row[]>()
  for (const spec of TABLES) {
    const value = await readJson(`${spec.name}.json`, manifest.format === BACKUP_FORMAT_VERSION && !spec.optionalInV2)
    if (!Array.isArray(value)) throw new Error(`Bảng sao lưu không hợp lệ: ${spec.name}`)
    const rows = value.map((row, index) => validateRow(row, spec.table, `${spec.name}[${index}]`))
    if (new Set(rows.map((row) => row.id)).size !== rows.length) throw new Error(`Trùng mã trong bản sao lưu: ${spec.name}`)
    if (!spec.parent && rows.some((row) => row.workspaceId !== workspace.id)) throw new Error(`Dữ liệu ngoài workspace: ${spec.name}`)
    tables.set(spec.name, rows)
  }
  tables.set("app_data", safeAppData(tables.get("app_data")!))
  validateReferences(tables)
  assertCanReplace(db, workspace.id, tables)
  const fileRows = tables.get("files")!
  const paths = new Set<string>()
  const payloads: { row: Row; buffer: Buffer }[] = []
  for (const row of fileRows) {
    const relativePath = String(row.relativePath)
    vault.resolvePath(relativePath)
    if (!relativePath.startsWith(`${workspace.id}/`) || paths.has(relativePath)) throw new Error("Đường dẫn vault trùng hoặc ngoài workspace.")
    paths.add(relativePath)
    const entry = zip.file(`vault/${relativePath}`)
    if (!entry) throw new Error(`Bản sao lưu thiếu file vault: ${row.id}`)
    const buffer = await entry.async("nodebuffer")
    if (buffer.length !== row.sizeBytes || createHash("sha256").update(buffer).digest("hex") !== row.sha256) throw new Error(`Checksum file sao lưu không khớp: ${row.id}`)
    payloads.push({ row, buffer })
  }
  if (workspace.logoPath && !paths.has(workspace.logoPath)) throw new Error("Logo tham chiếu file ngoài workspace.")
  // A unique destination keeps previous files intact until SQLite commits and makes rollback local.
  const restoreDir = `${workspace.id}/restore-${randomUUID()}`
  let staged = false
  try {
    if (payloads.length) {
      mkdirSync(vault.resolvePath(workspace.id), { recursive: true })
      mkdirSync(vault.resolvePath(restoreDir))
      staged = true
      for (const { row, buffer } of payloads) {
        const wasLogo = row.relativePath === workspace.logoPath
        row.relativePath = `${restoreDir}/${randomUUID()}`
        if (wasLogo) workspace.logoPath = String(row.relativePath)
        writeFileSync(vault.resolvePath(String(row.relativePath)), buffer, { flag: "wx" })
      }
    }
    db.transaction((tx) => {
      assertCanReplace(tx, workspace.id, tables)
      tx.delete(schema.workspaces).where(eq(schema.workspaces.id, workspace.id)).run()
      tx.insert(schema.workspaces).values(workspace).run()
      for (const spec of TABLES) {
        for (const row of tables.get(spec.name)!) tx.insert(spec.table).values(row).run()
      }
      repairWorkspaceAccountCatalog(tx, workspace.id)
      // Explicit workspace refresh also repairs old installations with missing/stale triggers.
      tx.run(sql.join([sql.raw("DELETE FROM transactions_fts WHERE workspace_id = "), sql.param(workspace.id)]))
      tx.run(
        sql.join([
          sql.raw(
            "INSERT INTO transactions_fts(tx_id, workspace_id, name, merchant, merchant_tax_code, invoice_number, description, note, extracted_text) SELECT id, workspace_id, coalesce(name,''), coalesce(merchant,''), coalesce(merchant_tax_code,''), coalesce(invoice_number,''), coalesce(description,''), coalesce(note,''), coalesce(extracted_text,'') FROM transactions WHERE workspace_id = "
          ),
          sql.param(workspace.id)
        ])
      )
    })
  } catch (error) {
    if (staged) rmSync(vault.resolvePath(restoreDir), { recursive: true, force: true })
    throw error
  }
  return { workspaceId: workspace.id, restoredTransactions: tables.get("transactions")!.length, restoredFiles: fileRows.length }
}

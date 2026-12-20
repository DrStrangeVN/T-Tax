import { randomUUID } from "node:crypto"
import { and, asc, desc, eq, gte, inArray, lte, sql } from "drizzle-orm"
import {
  HKD_TAX_SECTORS,
  adviseOnDocumentWithAi,
  analyzeDocumentHybrid,
  applyColumnMapping,
  assembleAuditDefensePack,
  auditParsedEInvoice,
  batchLookupVietnamTaxCodes,
  classifyBankRowIntent,
  computeArApAging,
  computeCashflowAnalytics,
  computeCitDeclaration03,
  computeFinancialStatements,
  computeHkdDeclaration01Cnkd,
  computeMonthlyPit,
  computePitDeclaration05,
  computeReceiptDhash,
  computeVatDeclaration01,
  convertAmount,
  dhashHammingDistance,
  fetchCrmInvoicesFromLocalhost,
  normalizeCrmInvoicePayload,
  parseRiskBlacklistCsvOrJson,
  pullBankTransactionsFromProvider,
  renderNativeInvoicePdf,
  replayInventoryMovements,
  resolveNonCashThresholdVnd,
  validateHtkkXml,
  renderHtkk05TncnXml,
  exportAccountLedgerExcelBuffer,
  exportArApAgingExcelBuffer,
  exportBankReconciliationExcelBuffer,
  exportBatchXmlExcelBuffer,
  exportCashBankBookExcelBuffer,
  exportCitDeclaration03ExcelBuffer,
  exportFastBravoExcelBuffer,
  exportFinancialStatementsExcelBuffer,
  exportGdtReconciliationExcelBuffer,
  exportGeneralJournalExcelBuffer,
  exportHkdBookExcelBuffer,
  exportHtkkExcelBuffer,
  exportMisaImportExcelBuffer,
  exportTransactionsCsvAndZip,
  parseGdtPortalExportBuffer,
  reconcileGdtInvoicesWithLedger,
  renderHtkk01CnkdXml,
  renderHtkk01GtgtXml,
  renderHtkk03TndnXml,
  extractTT78Xml,
  extractDocumentText as extractDocumentTextContent,
  getHistoricalExchangeRate,
  getAccountsForRegime,
  lookupVietnamTaxCode,
  matchBankRowsToTransactions,
  matchSmartRule,
  pairXmlAndPdfFiles,
  parseBankStatementBuffer,
  parseTabularBuffer,
  proposeSmartRulesFromHistory,
  renderEInvoiceHtml,
  renderOutgoingInvoiceHtml,
  runLedgerTaxAudit,
  runTTaxCopilot,
  suggestJournalLines,
  syncEmailAttachments,
  unpackIngestBuffers,
  verifyEInvoiceXmlSignature,
  verifyJournalBalance,
  type AccountLedgerRow,
  type AccountingRegime,
  type AiCopilotAction,
  type AiCopilotMessage,
  type AiCopilotSession,
  type AiCopilotToolTrace,
  type ArApAgingReport,
  type AttachmentImageFormat,
  type AuditIssue,
  type BankDetails,
  type BankMatchItem,
  type BankSyncConnectionConfig,
  type BankSyncProvider,
  type BatchAnalyzeProgressEvent,
  type NormalizedBankWebhookEvent,
  type TaxRiskBlacklistEntry,
  type HtkkFormCode,
  type HtkkValidationReport,
  type CashJournalLineInput,
  type CashflowAnalytics,
  type CitDeclaration03Report,
  type CopilotAttachmentInput,
  type CrmInvoiceImportResult,
  type CrmInvoicePayload,
  type GdtInvoiceSummary,
  type GdtReconciliationReport,
  type HkdDeclaration01CnkdReport,
  type InventoryCostingMethod,
  type InventoryItemDTO,
  type InventoryMovementDTO,
  type InventoryStockCardReport,
  type PitContractType,
  type PitDeclaration05Report,
  type PitEmployeeDTO,
  type PitPayrollEntryDTO,
  type CopilotExtractedBillDraft,
  type CopilotExternalToolDef,
  type DocumentAnalysisOutcome,
  type ExportInvoiceRow,
  type ExternalMcpServerConfig,
  type FinancialStatementsReport,
  type FixedAssetDTO,
  type FxCacheAdapter,
  type HkdTaxSectorCode,
  type LLMProviderConfig,
  type LLMProviderType,
  type LineItemDTO,
  type OpeningBalanceRow,
  type OutgoingInvoiceTemplateData,
  type ParsedEInvoice,
  type PeriodClosingResult,
  type SmartRuleDTO,
  type TaxAuditReport,
  type TransactionDirection,
  type VatDeclaration01Report,
  type WorkspaceDTO,
  type XmlSignatureVerification
} from "@t-tax/core"
import type Database from "better-sqlite3"
import * as schema from "./schema.js"
import { ensureDefaultWorkspace, searchTransactionsFts, transactionFtsMatch, seedWorkspaceDefaults, type TTaxDb } from "./client.js"
import type { VaultStorage } from "./vault.js"
import { exportWorkspaceBackupZip, restoreWorkspaceBackupZip } from "./backup.js"

export interface TransactionFilterParams {
  search?: string
  direction?: "input" | "output" | "all"
  categoryCode?: string
  projectCode?: string
  vatRateCode?: string
  complianceStatus?: string
  dateFrom?: string
  dateTo?: string
  sortBy?: "issuedAt" | "totalAmount" | "merchant" | "invoiceNumber"
  sortDir?: "asc" | "desc"
  lightweight?: boolean
  limit?: number
  offset?: number
}

function enrichWorkspaceRow<T extends { bankDetailsJson: string | null }>(row: T): T & { bankDetails: BankDetails | null } {
  let bankDetails: BankDetails | null = null
  if (row.bankDetailsJson) {
    try {
      bankDetails = JSON.parse(row.bankDetailsJson) as BankDetails
    } catch {
      bankDetails = null
    }
  }
  return { ...row, bankDetails }
}

export class TTaxService {
  private readonly batchSessions = new Map<
    string,
    {
      workspaceId: string
      inputs: Array<{ filename: string; mimetype?: string; buffer: Buffer }>
    }
  >()
  private readonly crmInflight = new Map<
    string,
    Promise<{
      crmInvoiceId: string
      transactionId: string
      invoiceNumber?: string | null
      totalAmount: number
      status: "imported" | "duplicate"
    }>
  >()

  constructor(
    public readonly db: TTaxDb,
    public readonly sqlite: Database.Database,
    public readonly vault: VaultStorage
  ) {}

  ensureWorkspace() {
    return enrichWorkspaceRow(ensureDefaultWorkspace(this.db))
  }

  listWorkspaces() {
    return this.db.select().from(schema.workspaces).orderBy(schema.workspaces.createdAt).all().map(enrichWorkspaceRow)
  }

  createWorkspace(input: {
    name: string
    taxCode: string
    entityType: "enterprise" | "household" | "freelancer"
    accountingRegime: AccountingRegime
    address?: string
    bankDetails?: BankDetails | null
  }) {
    const id = randomUUID()
    this.db
      .insert(schema.workspaces)
      .values({
        id,
        name: input.name.trim(),
        taxCode: input.taxCode.trim(),
        entityType: input.entityType,
        accountingRegime: input.accountingRegime,
        address: input.address ?? null,
        bankDetailsJson: input.bankDetails ? JSON.stringify(input.bankDetails) : null
      })
      .run()
    seedWorkspaceDefaults(this.db, id, input.accountingRegime)
    return enrichWorkspaceRow(this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, id)).get()!)
  }

  private getNonCashThresholdOverride(workspaceId: string): number | undefined {
    const settings = this.getSettings(workspaceId)
    const value = Number(settings.tax_non_cash_threshold_vnd)
    return settings.tax_non_cash_threshold_override_enabled === "true" && Number.isFinite(value) && value > 0 ? value : undefined
  }

  private assertNotLocked(lockDate: string | null | undefined, docDate: string | null | undefined) {
    if (!lockDate) return
    const d = docDate?.slice(0, 10)
    if (!d || !/^\d{4}-\d{2}-\d{2}$/.test(d) || !Number.isFinite(Date.parse(d)) || new Date(d).toISOString().slice(0, 10) !== d) {
      throw new Error("Chứng từ thiếu ngày hợp lệ; không được sửa trong workspace đã khóa sổ.")
    }
    if (d <= lockDate) {
      const [y, m, day] = lockDate.split("-")
      throw new Error(`Kỳ kế toán đã khóa đến hết ngày ${day}/${m}/${y}. Mở Cài đặt -> Khóa sổ để điều chỉnh.`)
    }
  }

  private assertTransactionUnlocked(workspaceId: string, id: string, lockDate: string | null | undefined, docDate: string | null | undefined) {
    this.assertNotLocked(lockDate, docDate)
    if (!lockDate) return
    const entries = this.db.select({ date: schema.journalEntries.voucherDate }).from(schema.journalEntries)
      .where(and(eq(schema.journalEntries.workspaceId, workspaceId), eq(schema.journalEntries.transactionId, id))).all()
    for (const entry of entries) this.assertNotLocked(lockDate, entry.date)
  }

  updateWorkspace(
    workspaceId: string,
    patch: Partial<{
      name: string
      taxCode: string
      entityType: string
      accountingRegime: AccountingRegime
      fiscalYearStart: string
      baseCurrency: string
      address: string | null
      bankDetails: BankDetails | null
      bankDetailsJson: string | null
      lockDate: string | null
    }>
  ) {
    const { bankDetails, ...rest } = patch
    const nextValues: Record<string, unknown> = { ...rest, updatedAt: new Date().toISOString() }
    if (bankDetails !== undefined) {
      nextValues.bankDetailsJson = bankDetails ? JSON.stringify(bankDetails) : null
    }
    this.db
      .update(schema.workspaces)
      .set(nextValues)
      .where(eq(schema.workspaces.id, workspaceId))
      .run()
    const updated = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    return updated ? enrichWorkspaceRow(updated) : undefined
  }

  getSidebarBadgeCounts(workspaceId: string): {
    unreviewedCount: number
    complianceWarnings: number
    unmatchedBankCount: number
  } {
    const unrevRow = this.sqlite
      .prepare(
        `SELECT COUNT(*) AS cnt FROM files f
         WHERE f.workspace_id = ? AND f.is_reviewed = 0
         AND NOT (
           f.mimetype NOT LIKE '%xml%'
           AND EXISTS (
             SELECT 1 FROM files p
             WHERE p.workspace_id = f.workspace_id AND p.paired_file_id = f.id AND p.mimetype LIKE '%xml%'
           )
         )`
      )
      .get(workspaceId) as { cnt: number }
    const warnRow = this.sqlite
      .prepare("SELECT COUNT(*) AS cnt FROM transactions WHERE workspace_id = ? AND compliance_status IN ('warning', 'error')")
      .get(workspaceId) as { cnt: number }
    const bankRow = this.sqlite
      .prepare("SELECT COUNT(*) AS cnt FROM bank_statements WHERE workspace_id = ? AND match_status != 'matched'")
      .get(workspaceId) as { cnt: number }
    return {
      unreviewedCount: unrevRow?.cnt ?? 0,
      complianceWarnings: warnRow?.cnt ?? 0,
      unmatchedBankCount: bankRow?.cnt ?? 0
    }
  }

  searchGlobal(workspaceId: string, query: string) {
    const q = query.trim()
    if (!q) return { transactions: [], counterparties: [] }
    const ftsIds = searchTransactionsFts(this.sqlite, workspaceId, q, { limit: 8 })
    const transactions =
      ftsIds.length > 0
        ? this.db
            .select({
              id: schema.transactions.id,
              name: schema.transactions.name,
              merchant: schema.transactions.merchant,
              merchantTaxCode: schema.transactions.merchantTaxCode,
              invoiceNumber: schema.transactions.invoiceNumber,
              totalAmount: schema.transactions.totalAmount,
              currencyCode: schema.transactions.currencyCode,
              issuedAt: schema.transactions.issuedAt
            })
            .from(schema.transactions)
            .where(and(eq(schema.transactions.workspaceId, workspaceId), inArray(schema.transactions.id, ftsIds)))
            .all()
        : []

    const pattern = `%${q}%`
    const counterparties = this.sqlite
      .prepare(
        "SELECT id, tax_code AS taxCode, name, status FROM counterparties WHERE workspace_id = ? AND (name LIKE ? OR tax_code LIKE ?) LIMIT 6"
      )
      .all(workspaceId, pattern, pattern) as Array<{ id: string; taxCode: string; name: string; status: string }>

    return { transactions, counterparties }
  }

  getSettings(workspaceId: string): Record<string, string> {
    const rows = this.db.select().from(schema.settings).where(eq(schema.settings.workspaceId, workspaceId)).all()
    const map: Record<string, string> = {}
    for (const r of rows) map[r.code] = r.value ?? ""
    return map
  }

  setSetting(workspaceId: string, code: string, value: string, name?: string) {
    if (code === "tax_non_cash_threshold_vnd" && value.trim() && (!Number.isFinite(Number(value)) || Number(value) <= 0)) throw new Error("Ngưỡng thanh toán phải là số dương hoặc để trống để tự động theo ngày.")
    const existing = this.db
      .select()
      .from(schema.settings)
      .where(and(eq(schema.settings.workspaceId, workspaceId), eq(schema.settings.code, code)))
      .get()
    if (existing) {
      this.db.update(schema.settings).set({ value }).where(eq(schema.settings.id, existing.id)).run()
    } else {
      this.db
        .insert(schema.settings)
        .values({ id: randomUUID(), workspaceId, code, name: name ?? code, value })
        .run()
    }
    if (code === "tax_non_cash_threshold_vnd" && value !== (existing?.value ?? "")) {
      this.setSetting(workspaceId, "tax_non_cash_threshold_override_enabled", value.trim() ? "true" : "false")
    }
    return this.getSettings(workspaceId)
  }

  listCategories(workspaceId: string) {
    return this.db.select().from(schema.categories).where(eq(schema.categories.workspaceId, workspaceId)).all()
  }

  upsertCategory(
    workspaceId: string,
    data: { id?: string; code: string; name: string; color: string; llmPrompt?: string; defaultDebitAccount?: string }
  ) {
    if (data.id) {
      this.db
        .update(schema.categories)
        .set({
          code: data.code,
          name: data.name,
          color: data.color,
          llmPrompt: data.llmPrompt ?? null,
          defaultDebitAccount: data.defaultDebitAccount ?? null
        })
        .where(and(eq(schema.categories.id, data.id), eq(schema.categories.workspaceId, workspaceId)))
        .run()
      return this.listCategories(workspaceId)
    }
    this.db
      .insert(schema.categories)
      .values({
        id: randomUUID(),
        workspaceId,
        code: data.code,
        name: data.name,
        color: data.color,
        llmPrompt: data.llmPrompt ?? null,
        defaultDebitAccount: data.defaultDebitAccount ?? "6428"
      })
      .run()
    return this.listCategories(workspaceId)
  }

  deleteCategory(workspaceId: string, id: string) {
    this.db.delete(schema.categories).where(and(eq(schema.categories.id, id), eq(schema.categories.workspaceId, workspaceId))).run()
    return this.listCategories(workspaceId)
  }

  listProjects(workspaceId: string) {
    return this.db.select().from(schema.projects).where(eq(schema.projects.workspaceId, workspaceId)).all()
  }

  upsertProject(workspaceId: string, data: { id?: string; code: string; name: string; color: string; llmPrompt?: string }) {
    if (data.id) {
      this.db
        .update(schema.projects)
        .set({ code: data.code, name: data.name, color: data.color, llmPrompt: data.llmPrompt ?? null })
        .where(and(eq(schema.projects.id, data.id), eq(schema.projects.workspaceId, workspaceId)))
        .run()
      return this.listProjects(workspaceId)
    }
    this.db
      .insert(schema.projects)
      .values({
        id: randomUUID(),
        workspaceId,
        code: data.code,
        name: data.name,
        color: data.color,
        llmPrompt: data.llmPrompt ?? null
      })
      .run()
    return this.listProjects(workspaceId)
  }

  deleteProject(workspaceId: string, id: string) {
    this.db.delete(schema.projects).where(and(eq(schema.projects.id, id), eq(schema.projects.workspaceId, workspaceId))).run()
    return this.listProjects(workspaceId)
  }

  listFields(workspaceId: string) {
    return this.db
      .select()
      .from(schema.fields)
      .where(eq(schema.fields.workspaceId, workspaceId))
      .orderBy(schema.fields.sortOrder)
      .all()
  }

  upsertField(
    workspaceId: string,
    data: {
      id?: string
      code: string
      name: string
      type: string
      llmPrompt?: string
      isVisibleInList?: boolean
      isVisibleInAnalysis?: boolean
      isRequired?: boolean
      isExtra?: boolean
    }
  ) {
    if (data.id) {
      this.db
        .update(schema.fields)
        .set({
          code: data.code,
          name: data.name,
          type: data.type,
          llmPrompt: data.llmPrompt ?? null,
          isVisibleInList: data.isVisibleInList ?? false,
          isVisibleInAnalysis: data.isVisibleInAnalysis ?? false,
          isRequired: data.isRequired ?? false
        })
        .where(and(eq(schema.fields.id, data.id), eq(schema.fields.workspaceId, workspaceId)))
        .run()
      return this.listFields(workspaceId)
    }
    this.db
      .insert(schema.fields)
      .values({
        id: randomUUID(),
        workspaceId,
        code: data.code,
        name: data.name,
        type: data.type,
        llmPrompt: data.llmPrompt ?? null,
        isVisibleInList: data.isVisibleInList ?? true,
        isVisibleInAnalysis: data.isVisibleInAnalysis ?? true,
        isRequired: data.isRequired ?? false,
        isExtra: data.isExtra ?? true,
        sortOrder: 99
      })
      .run()
    return this.listFields(workspaceId)
  }

  deleteField(workspaceId: string, id: string) {
    this.db.delete(schema.fields).where(and(eq(schema.fields.id, id), eq(schema.fields.workspaceId, workspaceId))).run()
    return this.listFields(workspaceId)
  }

  listCurrencies(workspaceId: string) {
    return this.db.select().from(schema.currencies).where(eq(schema.currencies.workspaceId, workspaceId)).all()
  }

  listAccounts(workspaceId: string, regime?: AccountingRegime) {
    const cond = regime
      ? and(eq(schema.chartOfAccounts.workspaceId, workspaceId), eq(schema.chartOfAccounts.regime, regime))
      : eq(schema.chartOfAccounts.workspaceId, workspaceId)
    const valid = new Set(getAccountsForRegime("TT133_2016").map((a) => a.code))
    const legacy = new Map(getAccountsForRegime("TT200_2014").map((a) => [a.code, a.name]))
    return this.db.select().from(schema.chartOfAccounts).where(cond).orderBy(schema.chartOfAccounts.code).all()
      .filter((a) => !(a.regime === "TT133_2016" && !a.isActive && !valid.has(a.code) && legacy.get(a.code) === a.name))
  }

  listLegalRules() {
    return this.db.select().from(schema.legalRulesCache).all()
  }

  async ingestFiles(
    workspaceId: string,
    inputs: Array<{ filename: string; mimetype?: string; buffer: Buffer }>,
    source: "upload" | "drop" | "email" | "gdt" | "tray" = "upload"
  ) {
    const unpacked = await unpackIngestBuffers(inputs)
    const paired = pairXmlAndPdfFiles(unpacked)
    const createdFiles: Array<typeof schema.files.$inferSelect> = []
    const skippedDuplicates: string[] = []
    const nearDuplicates: Array<{ fileId: string; filename: string; matchedFileId: string; matchedFilename: string; distance: number }> = []

    // Preload existing image dHashes once for O(n) near-duplicate visual check
    const existingDhashes: Array<{ id: string; filename: string; dhashHex: string }> = []
    const hasImages = unpacked.some((u) => (u.mimetype || "").startsWith("image/"))
    if (hasImages) {
      const existingImgs = this.db
        .select({ id: schema.files.id, filename: schema.files.filename, metadataJson: schema.files.metadataJson })
        .from(schema.files)
        .where(eq(schema.files.workspaceId, workspaceId))
        .all()
      for (const ef of existingImgs) {
        if (!ef.metadataJson) continue
        try {
          const meta = JSON.parse(ef.metadataJson) as { dhash?: string }
          if (typeof meta.dhash === "string" && meta.dhash.length === 16) {
            existingDhashes.push({ id: ef.id, filename: ef.filename, dhashHex: meta.dhash })
          }
        } catch {
          // ignore malformed metadata
        }
      }
    }

    const saveSingle = (item: (typeof unpacked)[number], pairedFileId?: string) => {
      const dup = this.db
        .select()
        .from(schema.files)
        .where(and(eq(schema.files.workspaceId, workspaceId), eq(schema.files.sha256, item.sha256)))
        .get()
      if (dup) {
        skippedDuplicates.push(item.filename)
        return dup
      }

      let metaJson: string | null = null
      if ((item.mimetype || "").startsWith("image/")) {
        const dhashRes = computeReceiptDhash(item.buffer)
        if (dhashRes) {
          let bestMatch: { id: string; filename: string; distance: number } | null = null
          for (const ex of existingDhashes) {
            const dist = dhashHammingDistance(dhashRes.dhashHex, ex.dhashHex)
            if (dist !== null && dist <= 6 && (!bestMatch || dist < bestMatch.distance)) {
              bestMatch = { id: ex.id, filename: ex.filename, distance: dist }
            }
          }
          metaJson = JSON.stringify({
            dhash: dhashRes.dhashHex,
            width: dhashRes.width,
            height: dhashRes.height,
            ...(bestMatch
              ? {
                  nearDuplicateOfFileId: bestMatch.id,
                  nearDuplicateFilename: bestMatch.filename,
                  nearDuplicateDistance: bestMatch.distance
                }
              : {})
          })
          if (bestMatch) {
            nearDuplicates.push({
              fileId: "",
              filename: item.filename,
              matchedFileId: bestMatch.id,
              matchedFilename: bestMatch.filename,
              distance: bestMatch.distance
            })
          }
          existingDhashes.push({ id: item.sha256, filename: item.filename, dhashHex: dhashRes.dhashHex })
        }
      }

      const saved = this.vault.saveBuffer({
        workspaceId,
        filename: item.filename,
        buffer: item.buffer
      })

      if (metaJson) {
        // Patch placeholder fileId in nearDuplicates for the newly saved file
        const lastNd = nearDuplicates[nearDuplicates.length - 1]
        if (lastNd && lastNd.fileId === "" && lastNd.filename === item.filename) {
          lastNd.fileId = saved.fileId
        }
        const lastEx = existingDhashes[existingDhashes.length - 1]
        if (lastEx && lastEx.id === item.sha256) lastEx.id = saved.fileId
      }

      this.db
        .insert(schema.files)
        .values({
          id: saved.fileId,
          workspaceId,
          filename: item.filename,
          normalizedAsciiName: saved.asciiName,
          relativePath: saved.relativePath,
          sha256: saved.sha256,
          mimetype: item.mimetype,
          sizeBytes: saved.sizeBytes,
          source,
          metadataJson: metaJson,
          pairedFileId: pairedFileId ?? null,
          isReviewed: Boolean(pairedFileId) // Companion PDF attached to XML does not clutter unsorted separately
        })
        .run()

      const row = this.db.select().from(schema.files).where(eq(schema.files.id, saved.fileId)).get()!
      createdFiles.push(row)
      return row
    }

    for (const pair of paired) {
      if (pair.companionPdf) {
        const xmlRow = saveSingle(pair.primary)
        const pdfRow = saveSingle(pair.companionPdf, xmlRow.id)
        this.db.update(schema.files).set({ pairedFileId: pdfRow.id }).where(eq(schema.files.id, xmlRow.id)).run()
      } else {
        saveSingle(pair.primary)
      }
    }

    return { createdFiles, skippedDuplicates, nearDuplicates }
  }

  listFiles(workspaceId: string, opts: { unreviewedOnly?: boolean } = {}) {
    const cond = opts.unreviewedOnly
      ? and(eq(schema.files.workspaceId, workspaceId), eq(schema.files.isReviewed, false))
      : eq(schema.files.workspaceId, workspaceId)
    const rows = this.db.select().from(schema.files).where(cond).orderBy(desc(schema.files.createdAt)).all()
    if (opts.unreviewedOnly || rows.length === 0) {
      return rows.map((f) => ({ ...f, linkedTransaction: null as { id: string; invoiceNumber: string | null; merchant: string | null; issuedAt: string | null } | null }))
    }

    const txRows = this.db
      .select({
        id: schema.transactions.id,
        invoiceNumber: schema.transactions.invoiceNumber,
        merchant: schema.transactions.merchant,
        issuedAt: schema.transactions.issuedAt,
        filesJson: schema.transactions.filesJson
      })
      .from(schema.transactions)
      .where(eq(schema.transactions.workspaceId, workspaceId))
      .all()

    const linkByFileId = new Map<string, { id: string; invoiceNumber: string | null; merchant: string | null; issuedAt: string | null }>()
    for (const t of txRows) {
      try {
        const ids = JSON.parse(t.filesJson || "[]") as string[]
        for (const fid of ids) {
          if (fid && !linkByFileId.has(fid)) {
            linkByFileId.set(fid, { id: t.id, invoiceNumber: t.invoiceNumber, merchant: t.merchant, issuedAt: t.issuedAt })
          }
        }
      } catch {
        // ignore
      }
    }

    return rows.map((f) => ({
      ...f,
      linkedTransaction: linkByFileId.get(f.id) ?? null
    }))
  }

  getVaultFilePath(workspaceId: string, fileId: string): { absPath: string; mimetype: string; filename: string } {
    const file = this.db
      .select()
      .from(schema.files)
      .where(and(eq(schema.files.id, fileId), eq(schema.files.workspaceId, workspaceId)))
      .get()
    if (!file) throw new Error("Không tìm thấy tệp chứng từ.")
    return {
      absPath: this.vault.resolvePath(file.relativePath),
      mimetype: file.mimetype || "application/octet-stream",
      filename: file.filename
    }
  }

  readFilePreviewData(workspaceId: string, fileId: string): {
    file: typeof schema.files.$inferSelect
    base64?: string
    xmlHtml?: string
    parsedEInvoice?: ParsedEInvoice
    signatureVerification?: XmlSignatureVerification
  } {
    const file = this.db
      .select()
      .from(schema.files)
      .where(and(eq(schema.files.id, fileId), eq(schema.files.workspaceId, workspaceId)))
      .get()
    if (!file) throw new Error("Không tìm thấy tệp chứng từ.")

    const buf = this.vault.readFile(file.relativePath)
    if (file.filename.toLowerCase().endsWith(".xml") || file.mimetype.includes("xml")) {
      const parsed = extractTT78Xml(buf.toString("utf8"))
      const sig = verifyEInvoiceXmlSignature(buf.toString("utf8"))
      return { file, parsedEInvoice: parsed, signatureVerification: sig }
    }

    return {
      file,
      base64: `data:${file.mimetype};base64,${buf.toString("base64")}`
    }
  }

  async renderXmlHtmlPreview(workspaceId: string, fileId: string): Promise<string> {
    const file = this.db
      .select()
      .from(schema.files)
      .where(and(eq(schema.files.id, fileId), eq(schema.files.workspaceId, workspaceId)))
      .get()
    if (!file) throw new Error("Không tìm thấy tệp XML.")
    const xml = this.vault.readFile(file.relativePath).toString("utf8")
    const parsed = extractTT78Xml(xml)
    const sig = verifyEInvoiceXmlSignature(xml)
    return renderEInvoiceHtml(parsed, sig)
  }

  async extractDocumentText(workspaceId: string, fileId: string, providers: LLMProviderConfig[], options?: { format?: "text" | "markdown" }, signal?: AbortSignal) {
    const file = this.db.select().from(schema.files).where(and(eq(schema.files.id, fileId), eq(schema.files.workspaceId, workspaceId))).get()
    if (!file) throw new Error("Không tìm thấy chứng từ trong workspace.")
    signal?.throwIfAborted()
    return extractDocumentTextContent({ filename: file.filename, mimetype: file.mimetype, buffer: this.vault.readFile(file.relativePath), providers, format: options?.format, signal })
  }

  async analyzeFile(
    workspaceId: string,
    fileId: string,
    providers: LLMProviderConfig[],
    onRateLimit?: () => void,
    opts?: { preferredProvider?: LLMProviderType; signal?: AbortSignal }
  ): Promise<DocumentAnalysisOutcome> {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    const file = this.db
      .select()
      .from(schema.files)
      .where(and(eq(schema.files.id, fileId), eq(schema.files.workspaceId, workspaceId)))
      .get()
    if (!ws || !file) throw new Error("Không tìm thấy chứng từ.")

    const buffer = this.vault.readFile(file.relativePath)
    const settingsMap = this.getSettings(workspaceId)
    const fieldsList = this.listFields(workspaceId)
    const categoriesList = this.listCategories(workspaceId)
    const projectsList = this.listProjects(workspaceId)
    const accountsList = this.listAccounts(workspaceId, ws.accountingRegime as AccountingRegime)
    const smartRulesList = this.listSmartRules(workspaceId)

    const existingKeys = new Set(
      this.db
        .select({ uniqueKey: schema.einvoiceRecords.uniqueKey })
        .from(schema.einvoiceRecords)
        .where(eq(schema.einvoiceRecords.workspaceId, workspaceId))
        .all()
        .map((r) => r.uniqueKey)
    )

    const threshold = this.getNonCashThresholdOverride(workspaceId)

    const outcome = await analyzeDocumentHybrid({
      filename: file.filename,
      mimetype: file.mimetype,
      buffer,
      providers,
      fields: fieldsList,
      categories: categoriesList,
      projects: projectsList,
      accounts: accountsList,
      smartRules: smartRulesList,
      regime: ws.accountingRegime,
      promptTemplate: settingsMap.prompt_analyse_new_file,
      imageFormat: (settingsMap.llm_attachment_format as AttachmentImageFormat) || "webp",
      existingUniqueKeys: existingKeys,
      nonCashThresholdVnd: threshold,
      signal: opts?.signal,
      preferredProvider: opts?.preferredProvider,
      onRateLimit
    })

    opts?.signal?.throwIfAborted()

    // Enrich direction automatically from Workspace MST
    if (outcome.parsedEInvoice) {
      const isSellerSelf = outcome.parsedEInvoice.seller.taxCode === ws.taxCode
      outcome.extractedFields.direction = isSellerSelf ? "output" : "input"
      outcome.extractedFields.type = isSellerSelf ? "income" : "expense"
    }

    this.db
      .update(schema.files)
      .set({
        extractionMethod: outcome.extractionMethod,
        extractionConfidence: outcome.confidence,
        cachedParseResultJson: JSON.stringify(outcome),
        fieldProvenanceJson: JSON.stringify(outcome.provenance)
      })
      .where(eq(schema.files.id, fileId))
      .run()

    return outcome
  }

  async approveFileToTransaction(
    workspaceId: string,
    fileId: string,
    input: {
      name: string
      merchant?: string | null
      merchantTaxCode?: string | null
      direction: TransactionDirection
      type?: "expense" | "income" | "transfer"
      preTaxAmount: number
      vatAmount: number
      totalAmount: number
      currencyCode: string
      vatRateCode?: string | null
      invoiceSymbol?: string | null
      invoiceNumber?: string | null
      categoryCode?: string | null
      projectCode?: string | null
      issuedAt?: string | null
      paymentMethod?: string | null
      paymentStatus?: "paid" | "unpaid" | "partial"
      debitAccountOverride?: string | null
      note?: string | null
      items?: LineItemDTO[]
      extra?: Record<string, unknown>
    }
  ) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    const file = this.db
      .select()
      .from(schema.files)
      .where(and(eq(schema.files.id, fileId), eq(schema.files.workspaceId, workspaceId)))
      .get()
    if (!ws || !file) throw new Error("Không tìm thấy tệp hoặc Workspace.")
    const docDate = input.issuedAt ?? new Date().toISOString().slice(0, 10)
    this.assertNotLocked(ws.lockDate, docDate)

    let cachedOutcome: DocumentAnalysisOutcome | null = null
    if (file.cachedParseResultJson) {
      try {
        cachedOutcome = JSON.parse(file.cachedParseResultJson) as DocumentAnalysisOutcome
      } catch {
        cachedOutcome = null
      }
    }

    // FX conversion if foreign currency
    let fxRate = "1"
    const rawPreTax = Math.round(input.preTaxAmount || 0)
    const rawVat = Math.round(input.vatAmount || 0)
    const rawTotal = Math.round(input.totalAmount || rawPreTax + rawVat)
    let convertedPreTaxVnd = rawPreTax
    let convertedVatVnd = rawVat
    let convertedTotalVnd = rawTotal
    const baseCur = ws.baseCurrency || "VND"
    const txCur = (input.currencyCode || baseCur).toUpperCase()
    if (txCur !== baseCur) {
      try {
        const fx = await getHistoricalExchangeRate(
          txCur,
          baseCur,
          docDate,
          this.createFxCacheAdapter()
        )
        fxRate = fx.rate
        convertedPreTaxVnd = convertAmount(rawPreTax, fxRate, baseCur)
        convertedVatVnd = convertAmount(rawVat, fxRate, baseCur)
        convertedTotalVnd = convertAmount(rawTotal, fxRate, baseCur)
      } catch {
        // Keep fallback if offline
        convertedTotalVnd = rawTotal
      }
    }

    const fileIds = [file.id]
    if (file.pairedFileId) fileIds.push(file.pairedFileId)

    const issues: AuditIssue[] = cachedOutcome?.auditIssues ?? []
    const hasError = issues.some((i) => i.severity === "error")
    const hasWarn = issues.some((i) => i.severity === "warning")
    const complianceStatus = hasError ? "error" : hasWarn ? "warning" : "valid"

    const txId = randomUUID()
    const now = new Date().toISOString()

    this.db.transaction((tx) => {
      tx.insert(schema.transactions)
        .values({
          id: txId,
          workspaceId,
          name: input.name,
          merchant: input.merchant ?? null,
          merchantTaxCode: input.merchantTaxCode ?? null,
          direction: input.direction,
          type: input.type ?? (input.direction === "output" ? "income" : "expense"),
          preTaxAmount: Math.round(input.preTaxAmount || 0),
          vatAmount: Math.round(input.vatAmount || 0),
          totalAmount: Math.round(input.totalAmount || 0),
          currencyCode: txCur,
          fxRateDecimal: fxRate,
          convertedTotalVnd,
          convertedCurrencyCode: baseCur,
          vatRateCode: input.vatRateCode ?? null,
          invoiceSymbol: input.invoiceSymbol ?? null,
          invoiceNumber: input.invoiceNumber ?? null,
          itemsJson: JSON.stringify(input.items ?? cachedOutcome?.items ?? []),
          filesJson: JSON.stringify(fileIds),
          extraJson: input.extra ? JSON.stringify(input.extra) : null,
          categoryCode: input.categoryCode ?? "other",
          projectCode: input.projectCode ?? "general",
          issuedAt: input.issuedAt ?? now.slice(0, 10),
          paymentMethod: input.paymentMethod ?? null,
          paymentStatus: input.paymentStatus ?? "paid",
          complianceStatus,
          complianceIssuesJson: JSON.stringify(issues),
          note: input.note ?? null,
          extractedText: cachedOutcome?.extractedText ?? null
        })
        .run()

      if (cachedOutcome?.parsedEInvoice) {
        const inv = cachedOutcome.parsedEInvoice
        const sig = cachedOutcome.signatureVerification
        const einvId = randomUUID()
        tx.insert(schema.einvoiceRecords)
          .values({
            id: einvId,
            workspaceId,
            transactionId: txId,
            xmlFileId: file.id,
            pdfFileId: file.pairedFileId ?? null,
            uniqueKey: inv.uniqueKey,
            templateCode: inv.templateCode,
            symbol: inv.symbol,
            invoiceNumber: inv.invoiceNumber,
            invoiceKind: inv.decodedSymbol?.kindCode ?? null,
            hasTaxCode: inv.decodedSymbol?.hasTaxAuthorityCode ?? true,
            mccqt: inv.mccqt ?? null,
            issuedDate: inv.issuedDate,
            signedDate: inv.signedDate ?? null,
            sellerName: inv.seller.name ?? null,
            sellerTaxCode: inv.seller.taxCode ?? null,
            sellerAddress: inv.seller.address ?? null,
            buyerName: inv.buyer.name ?? null,
            buyerTaxCode: inv.buyer.taxCode ?? null,
            buyerIdCard: inv.buyer.citizenId ?? null,
            buyerBudgetCode: inv.buyer.budgetUnitCode ?? null,
            currencyCode: inv.currencyCode,
            exchangeRate: inv.exchangeRate,
            totalBeforeVat: inv.totals.totalBeforeVat,
            totalDiscount: inv.totals.totalDiscount,
            totalVat: inv.totals.totalVat,
            totalPayable: inv.totals.totalPayable,
            totalInWords: inv.totals.totalPayableInWords ?? null,
            vatBreakdownJson: JSON.stringify(inv.vatBreakdown),
            signatureStatus: sig?.status ?? "unsigned",
            signerCn: sig?.signerCn ?? null,
            signerTaxCode: sig?.signerTaxCode ?? null,
            signerIssuer: sig?.signerIssuer ?? null,
            signerValidTo: sig?.validTo ?? null,
            arithmeticValid: !issues.some((i) => i.code.includes("MISMATCH")),
            arithmeticDiffVnd: 0,
            rawXmlHash: file.sha256
          })
          .onConflictDoNothing()
          .run()

        for (const item of inv.items) {
          tx.insert(schema.einvoiceLineItems)
            .values({
              id: randomUUID(),
              einvoiceId: einvId,
              lineIndex: item.index,
              nature: item.nature ?? 1,
              itemCode: item.code ?? null,
              itemName: item.name,
              unit: item.unit ?? null,
              quantityDecimal: item.quantity ?? null,
              unitPriceDecimal: item.unitPrice ?? null,
              discountRate: item.discountRate ?? null,
              discountAmount: item.discountAmount ?? 0,
              preTaxAmount: item.preTaxAmount,
              vatRateCode: item.vatRate ?? null,
              vatAmount: item.vatAmount ?? 0,
              totalAmount: item.amount
            })
            .run()
        }
      }

      // Upsert counterparty if tax code exists
      if (input.merchantTaxCode && input.merchant) {
        tx.insert(schema.counterparties)
          .values({
            id: randomUUID(),
            workspaceId,
            taxCode: input.merchantTaxCode.trim(),
            name: input.merchant.trim(),
            status: "unknown",
            defaultCategoryCode: input.categoryCode ?? null
          })
          .onConflictDoNothing()
          .run()
      }

      // Auto-post balanced VAS journal entry (always normalized to VND)
      this.postAutoJournalInTx(tx, {
        workspaceId,
        regime: ws.accountingRegime as AccountingRegime,
        transactionId: txId,
        name: input.name,
        direction: input.direction,
        categoryCode: input.categoryCode,
        paymentMethod: input.paymentMethod,
        paymentStatus: input.paymentStatus,
        debitAccountOverride: input.debitAccountOverride,
        preTaxAmount: convertedPreTaxVnd,
        vatAmount: convertedVatVnd,
        totalAmount: convertedTotalVnd,
        merchant: input.merchant,
        merchantTaxCode: input.merchantTaxCode,
        invoiceNumber: input.invoiceNumber,
        voucherDate: docDate
      })

      tx.update(schema.files).set({ isReviewed: true }).where(inArray(schema.files.id, fileIds)).run()
    })

    return this.db.select().from(schema.transactions).where(eq(schema.transactions.id, txId)).get()!
  }

  reopenTransactionToInbox(workspaceId: string, txId: string) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    const row = this.db
      .select()
      .from(schema.transactions)
      .where(and(eq(schema.transactions.workspaceId, workspaceId), eq(schema.transactions.id, txId)))
      .get()
    if (!row) return { restoredFileIds: [] as string[] }
    this.assertTransactionUnlocked(workspaceId, txId, ws?.lockDate, row.issuedAt)

    const fileIds = (() => {
      try {
        return JSON.parse(row.filesJson || "[]") as string[]
      } catch {
        return [] as string[]
      }
    })()

    this.db.transaction((tx) => {
      const affectedMatches = tx
        .select({ statementId: schema.bankStatementMatches.statementId })
        .from(schema.bankStatementMatches)
        .where(and(eq(schema.bankStatementMatches.workspaceId, workspaceId), eq(schema.bankStatementMatches.transactionId, txId)))
        .all()
      tx.delete(schema.bankStatementMatches)
        .where(and(eq(schema.bankStatementMatches.workspaceId, workspaceId), eq(schema.bankStatementMatches.transactionId, txId)))
        .run()
      tx.update(schema.bankStatements)
        .set({ matchedTransactionId: null, suggestedBatchTxIdsJson: null, matchStatus: "unmatched", matchConfidence: null })
        .where(and(eq(schema.bankStatements.workspaceId, workspaceId), eq(schema.bankStatements.matchedTransactionId, txId)))
        .run()
      const batchStmts = tx
        .select({ id: schema.bankStatements.id, suggestedBatchTxIdsJson: schema.bankStatements.suggestedBatchTxIdsJson })
        .from(schema.bankStatements)
        .where(and(eq(schema.bankStatements.workspaceId, workspaceId), eq(schema.bankStatements.matchStatus, "suggested")))
        .all()
      for (const bs of batchStmts) {
        if (bs.suggestedBatchTxIdsJson && bs.suggestedBatchTxIdsJson.includes(txId)) {
          tx.update(schema.bankStatements)
            .set({ matchedTransactionId: null, suggestedBatchTxIdsJson: null, matchStatus: "unmatched", matchConfidence: null })
            .where(eq(schema.bankStatements.id, bs.id))
            .run()
        }
      }
      for (const m of affectedMatches) {
        this.syncBankStatementSummaryInTx(tx, workspaceId, m.statementId)
      }
      tx.delete(schema.einvoiceRecords)
        .where(and(eq(schema.einvoiceRecords.workspaceId, workspaceId), eq(schema.einvoiceRecords.transactionId, txId)))
        .run()
      tx.delete(schema.transactions)
        .where(and(eq(schema.transactions.workspaceId, workspaceId), eq(schema.transactions.id, txId)))
        .run()
      if (fileIds[0]) {
        tx.update(schema.files).set({ isReviewed: false }).where(eq(schema.files.id, fileIds[0])).run()
      }
    })

    return { restoredFileIds: fileIds[0] ? [fileIds[0]] : [] }
  }

  private postAutoJournalInTx(
    tx: Parameters<Parameters<TTaxDb["transaction"]>[0]>[0],
    p: {
      workspaceId: string
      regime: AccountingRegime
      transactionId: string
      name: string
      direction: TransactionDirection
      categoryCode?: string | null
      paymentMethod?: string | null
      paymentStatus?: string | null
      debitAccountOverride?: string | null
      preTaxAmount: number
      vatAmount: number
      totalAmount: number
      merchant?: string | null
      merchantTaxCode?: string | null
      invoiceNumber?: string | null
      voucherDate: string
    }
  ) {
    const cat = tx
      .select()
      .from(schema.categories)
      .where(and(eq(schema.categories.workspaceId, p.workspaceId), eq(schema.categories.code, p.categoryCode ?? "other")))
      .get()
    const cp = p.merchantTaxCode
      ? tx
          .select()
          .from(schema.counterparties)
          .where(and(eq(schema.counterparties.workspaceId, p.workspaceId), eq(schema.counterparties.taxCode, p.merchantTaxCode)))
          .get()
      : undefined

    const lines = suggestJournalLines({
      regime: p.regime,
      direction: p.direction,
      categoryCode: p.categoryCode,
      categoryDefaultDebit: cat?.defaultDebitAccount,
      counterpartyDefaultAccount: p.debitAccountOverride?.trim() || cp?.defaultAccountCode,
      paymentMethod: p.paymentMethod,
      paymentStatus: p.paymentStatus,
      preTaxAmount: Math.round(p.preTaxAmount || 0),
      vatAmount: Math.round(p.vatAmount || 0),
      totalAmount: Math.round(p.totalAmount || 0),
      merchant: p.merchant,
      merchantTaxCode: p.merchantTaxCode,
      invoiceNumber: p.invoiceNumber
    })

    if (lines.length > 0 && verifyJournalBalance(lines).balanced) {
      const jeId = randomUUID()
      const voucherNo = `${p.direction === "output" ? "PT" : "PC"}-${p.transactionId.slice(0, 6).toUpperCase()}`
      tx.insert(schema.journalEntries)
        .values({
          id: jeId,
          workspaceId: p.workspaceId,
          transactionId: p.transactionId,
          voucherNo,
          voucherDate: p.voucherDate,
          description: p.name,
          status: "posted",
          postedBy: "auto_rule"
        })
        .run()
      for (const ln of lines) {
        tx.insert(schema.journalLines)
          .values({
            id: randomUUID(),
            entryId: jeId,
            debitAccount: ln.debitAccount,
            creditAccount: ln.creditAccount,
            amountVnd: ln.amountVnd,
            description: ln.description,
            taxCode: ln.taxCode ?? null,
            partnerTaxCode: p.merchantTaxCode ?? null
          })
          .run()
      }
    }
  }

  async analyzeFilesBatch(
    workspaceId: string,
    fileIds: string[],
    providers: LLMProviderConfig[],
    onProgress?: (ev: BatchAnalyzeProgressEvent) => void,
    shouldCancel?: () => boolean,
    opts?: { preferredProvider?: LLMProviderType; signal?: AbortSignal }
  ) {
    const jobId = randomUUID()
    const uniqueIds = [...new Set(fileIds)]
    const total = uniqueIds.length
    const enabledCloud = providers.filter((p) => p.enabled !== false && (p.apiKey || p.baseUrl || p.provider === "muse2api"))
    const primary = opts?.preferredProvider
      ? enabledCloud.find((p) => p.provider === opts.preferredProvider) ?? enabledCloud[0]
      : enabledCloud[0]
    const defaultConc = primary?.provider === "muse2api" ? 4 : primary?.provider === "openai_compatible" ? 1 : 3
    const concurrency = Math.max(1, Math.min(4, primary?.maxConcurrency ?? defaultConc))
    let cursor = 0
    let done = 0
    let cancelled = false

    const worker = async () => {
      while (cursor < uniqueIds.length) {
        if (shouldCancel?.() || opts?.signal?.aborted) {
          cancelled = true
          return
        }
        const idx = cursor++
        const fileId = uniqueIds[idx]
        if (!fileId) continue
        const file = this.db.select({ filename: schema.files.filename }).from(schema.files).where(eq(schema.files.id, fileId)).get()
        const fname = file?.filename ?? fileId
        try {
          await this.analyzeFile(workspaceId, fileId, providers, undefined, opts)
          done++
          onProgress?.({ jobId, done, total, currentFileId: fileId, currentFilename: fname, status: "running" })
        } catch (err) {
          if (shouldCancel?.() || opts?.signal?.aborted) { cancelled = true; return }
          done++
          onProgress?.({
            jobId,
            done,
            total,
            currentFileId: fileId,
            currentFilename: fname,
            status: "error",
            error: err instanceof Error ? err.message : String(err)
          })
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, total)) }, () => worker()))
    onProgress?.({
      jobId,
      done,
      total,
      currentFileId: "",
      currentFilename: "",
      status: cancelled || opts?.signal?.aborted ? "cancelled" : "done"
    })
    return { jobId, done, total, cancelled: cancelled || Boolean(opts?.signal?.aborted) }
  }

  async batchApproveCleanXml(workspaceId: string, fileIds: string[]) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    let approved = 0
    let skipped = 0
    for (const fileId of fileIds) {
      const f = this.db
        .select()
        .from(schema.files)
        .where(and(eq(schema.files.id, fileId), eq(schema.files.workspaceId, workspaceId), eq(schema.files.isReviewed, false)))
        .get()
      if (!f || f.extractionMethod !== "xml" || !f.cachedParseResultJson) {
        skipped++
        continue
      }
      try {
        const outcome = JSON.parse(f.cachedParseResultJson) as DocumentAnalysisOutcome
        if (outcome.auditIssues.some((i) => i.severity === "error")) {
          skipped++
          continue
        }
        const ef = outcome.extractedFields
        await this.approveFileToTransaction(workspaceId, f.id, {
          name: String(ef.name ?? f.filename),
          merchant: ef.merchant ? String(ef.merchant) : undefined,
          merchantTaxCode: ef.merchantTaxCode ? String(ef.merchantTaxCode) : undefined,
          direction: (ef.direction as TransactionDirection) || "input",
          preTaxAmount: Number(ef.preTaxAmount ?? 0) || 0,
          vatAmount: Number(ef.vatAmount ?? 0) || 0,
          totalAmount: Number(ef.total ?? 0) || 0,
          currencyCode: String(ef.currencyCode ?? ws.baseCurrency ?? "VND"),
          vatRateCode: ef.vatRateCode ? String(ef.vatRateCode) : undefined,
          invoiceSymbol: ef.invoiceSymbol ? String(ef.invoiceSymbol) : undefined,
          invoiceNumber: ef.invoiceNumber ? String(ef.invoiceNumber) : undefined,
          issuedAt: ef.issuedAt ? String(ef.issuedAt) : undefined,
          paymentMethod: ef.paymentMethod ? String(ef.paymentMethod) : "Chuyển khoản",
          items: outcome.items
        })
        approved++
      } catch {
        skipped++
      }
    }
    return { approved, skipped }
  }

  async splitFileItemsToTransactions(
    workspaceId: string,
    fileId: string,
    items: LineItemDTO[],
    baseMeta: { merchant?: string; merchantTaxCode?: string; issuedAt?: string; currencyCode?: string; direction?: TransactionDirection }
  ) {
    const created = []
    for (const item of items) {
      const tx = await this.approveFileToTransaction(workspaceId, fileId, {
        name: item.name,
        merchant: baseMeta.merchant,
        merchantTaxCode: baseMeta.merchantTaxCode,
        direction: baseMeta.direction ?? "input",
        preTaxAmount: item.preTaxAmount,
        vatAmount: item.vatAmount ?? 0,
        totalAmount: item.amount,
        currencyCode: baseMeta.currencyCode || "VND",
        vatRateCode: item.vatRate ?? null,
        categoryCode: item.categoryCode ?? "other",
        projectCode: item.projectCode ?? "general",
        issuedAt: baseMeta.issuedAt,
        items: [item]
      })
      created.push(tx)
    }
    this.db.update(schema.files).set({ isSplitted: true, isReviewed: true }).where(eq(schema.files.id, fileId)).run()
    return created
  }

  deleteFile(workspaceId: string, fileId: string, opts: { force?: boolean } = {}) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    const file = this.db
      .select()
      .from(schema.files)
      .where(and(eq(schema.files.id, fileId), eq(schema.files.workspaceId, workspaceId)))
      .get()
    if (!file) return false

    const allTx = this.db
      .select({
        id: schema.transactions.id,
        invoiceNumber: schema.transactions.invoiceNumber,
        merchant: schema.transactions.merchant,
        issuedAt: schema.transactions.issuedAt,
        filesJson: schema.transactions.filesJson
      })
      .from(schema.transactions)
      .where(eq(schema.transactions.workspaceId, workspaceId))
      .all()

    const linkedTxs = allTx.filter((t) => {
      try {
        return (JSON.parse(t.filesJson || "[]") as string[]).includes(fileId)
      } catch {
        return false
      }
    })

    for (const t of linkedTxs) {
      this.assertTransactionUnlocked(workspaceId, t.id, ws?.lockDate, t.issuedAt)
    }

    if (linkedTxs.length > 0 && !opts.force) {
      const label = linkedTxs.map((t) => t.invoiceNumber || t.merchant || t.id).join(", ")
      throw new Error(`Chứng từ đang gắn với giao dịch (${label}). Xác nhận xóa ép để gỡ liên kết khỏi sổ.`)
    }

    this.db.transaction((tx) => {
      for (const t of linkedTxs) {
        const nextIds = (JSON.parse(t.filesJson || "[]") as string[]).filter((id) => id !== fileId)
        tx.update(schema.transactions)
          .set({ filesJson: JSON.stringify(nextIds), updatedAt: new Date().toISOString() })
          .where(eq(schema.transactions.id, t.id))
          .run()
      }
      if (file.pairedFileId) {
        tx.update(schema.files)
          .set({ pairedFileId: null })
          .where(and(eq(schema.files.id, file.pairedFileId), eq(schema.files.workspaceId, workspaceId)))
          .run()
      }
      tx.delete(schema.files).where(eq(schema.files.id, fileId)).run()
    })

    this.vault.deleteFile(file.relativePath)
    return true
  }

  renderParsedXmlHtml(parsed: ParsedEInvoice, signature?: XmlSignatureVerification) {
    return renderEInvoiceHtml(parsed, signature)
  }

  async batchProcessXmlSession(
    workspaceId: string,
    inputs: Array<{ filename: string; mimetype?: string; buffer: Buffer }>
  ) {
    const items = await this.batchProcessXmlFiles(workspaceId, inputs, false)
    const batchId = randomUUID()
    if (this.batchSessions.size >= 5) {
      const oldestKey = this.batchSessions.keys().next().value
      if (oldestKey) this.batchSessions.delete(oldestKey)
    }
    this.batchSessions.set(batchId, { workspaceId, inputs })
    return { batchId, items }
  }

  async commitBatchXmlSession(workspaceId: string, batchId: string, selectedIndices?: number[]) {
    const session = this.batchSessions.get(batchId)
    if (!session || session.workspaceId !== workspaceId) {
      throw new Error("Phiên quét XML đã hết hạn, vui lòng chọn lại tệp XML.")
    }
    if (!selectedIndices) {
      const items = await this.batchProcessXmlFiles(workspaceId, session.inputs, true)
      return { batchId, items }
    }
    const unpacked = await unpackIngestBuffers(session.inputs)
    const xmlItems = unpacked.filter((item) => item.filename.toLowerCase().endsWith(".xml"))
    const chosenSet = new Set(selectedIndices)
    const chosenBuffers = xmlItems
      .filter((_, idx) => chosenSet.has(idx))
      .map((item) => ({ filename: item.filename, mimetype: "application/xml", buffer: item.buffer }))
    const items = await this.batchProcessXmlFiles(workspaceId, chosenBuffers, true)
    return { batchId, items }
  }

  async batchProcessXmlFiles(
    workspaceId: string,
    inputs: Array<{ filename: string; mimetype?: string; buffer: Buffer }>,
    saveToLedger = false
  ) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")

    const unpacked = await unpackIngestBuffers(inputs)
    const xmlItems = unpacked.filter((item) => item.filename.toLowerCase().endsWith(".xml"))
    const eagerHtml = xmlItems.length <= 10
    const existingKeys = new Set(
      this.db
        .select({ uniqueKey: schema.einvoiceRecords.uniqueKey })
        .from(schema.einvoiceRecords)
        .where(eq(schema.einvoiceRecords.workspaceId, workspaceId))
        .all()
        .map((r) => r.uniqueKey)
    )

    const results: Array<{
      filename: string
      status: "valid" | "warning" | "error"
      parsed?: ParsedEInvoice
      signature?: XmlSignatureVerification
      issues: AuditIssue[]
      htmlPreview?: string
      error?: string
      savedTransactionId?: string
    }> = []

    const ingested = saveToLedger ? await this.ingestFiles(workspaceId, inputs, "upload") : null

    for (const item of xmlItems) {
      try {
        const rawXml = item.buffer.toString("utf8")
        const parsed = extractTT78Xml(rawXml)
        const sig = verifyEInvoiceXmlSignature(rawXml)
        const audit = auditParsedEInvoice(parsed, {
          existingUniqueKeys: existingKeys,
          signatureVerification: sig
        })
        const htmlPreview = eagerHtml ? await renderEInvoiceHtml(parsed, sig) : undefined

        const hasErr = audit.issues.some((i) => i.severity === "error")
        const hasWarn = audit.issues.some((i) => i.severity === "warning")
        let savedTxId: string | undefined

        if (saveToLedger && ingested && !existingKeys.has(parsed.uniqueKey)) {
          const matchingFile = ingested.createdFiles.find((f) => f.sha256 === item.sha256)
          if (matchingFile) {
            const direction: TransactionDirection = parsed.seller.taxCode === ws.taxCode ? "output" : "input"
            this.db
              .update(schema.files)
              .set({
                extractionMethod: "xml",
                extractionConfidence: 1,
                cachedParseResultJson: JSON.stringify({
                  extractionMethod: "xml",
                  confidence: 1,
                  parsedEInvoice: parsed,
                  signatureVerification: sig,
                  auditIssues: audit.issues,
                  items: parsed.items
                })
              })
              .where(eq(schema.files.id, matchingFile.id))
              .run()

            const tx = await this.approveFileToTransaction(workspaceId, matchingFile.id, {
              name: parsed.items[0]?.name || `HĐ ${parsed.symbol}-${parsed.invoiceNumber}`,
              merchant: direction === "input" ? parsed.seller.name : parsed.buyer.name,
              merchantTaxCode: direction === "input" ? parsed.seller.taxCode : parsed.buyer.taxCode,
              direction,
              preTaxAmount: parsed.totals.totalBeforeVat,
              vatAmount: parsed.totals.totalVat,
              totalAmount: parsed.totals.totalPayable,
              currencyCode: parsed.currencyCode,
              vatRateCode: parsed.vatBreakdown[0]?.vatRate ?? parsed.items[0]?.vatRate ?? null,
              invoiceSymbol: `${parsed.templateCode}${parsed.symbol}`,
              invoiceNumber: parsed.invoiceNumber,
              issuedAt: parsed.issuedDate,
              paymentMethod: parsed.paymentMethod ?? null,
              items: parsed.items
            })
            savedTxId = tx.id
            existingKeys.add(parsed.uniqueKey)
          }
        }

        results.push({
          filename: item.filename,
          status: hasErr ? "error" : hasWarn ? "warning" : "valid",
          parsed,
          signature: sig,
          issues: audit.issues,
          htmlPreview,
          savedTransactionId: savedTxId
        })
      } catch (err) {
        results.push({
          filename: item.filename,
          status: "error",
          issues: [],
          error: err instanceof Error ? err.message : String(err)
        })
      }
    }

    return results
  }

  listTransactions(workspaceId: string, filters: TransactionFilterParams = {}) {
    const conds = [eq(schema.transactions.workspaceId, workspaceId)]

    if (filters.direction && filters.direction !== "all") {
      conds.push(eq(schema.transactions.direction, filters.direction))
    }
    if (filters.categoryCode) conds.push(eq(schema.transactions.categoryCode, filters.categoryCode))
    if (filters.projectCode) conds.push(eq(schema.transactions.projectCode, filters.projectCode))
    if (filters.vatRateCode) conds.push(eq(schema.transactions.vatRateCode, filters.vatRateCode))
    if (filters.complianceStatus) {
      if (filters.complianceStatus === "warning_or_error") {
        conds.push(inArray(schema.transactions.complianceStatus, ["warning", "error"]))
      } else {
        conds.push(eq(schema.transactions.complianceStatus, filters.complianceStatus))
      }
    }
    if (filters.dateFrom) conds.push(gte(schema.transactions.issuedAt, filters.dateFrom))
    if (filters.dateTo) conds.push(lte(schema.transactions.issuedAt, filters.dateTo))

    if (filters.search?.trim()) {
      const match = transactionFtsMatch(filters.search)
      conds.push(sql`${schema.transactions.id} IN (SELECT tx_id FROM transactions_fts WHERE workspace_id = ${workspaceId} AND transactions_fts MATCH ${match})`)
    }

    const whereClause = and(...conds)
    const dirFn = filters.sortDir === "asc" ? asc : desc
    const orderExpr =
      filters.sortBy === "totalAmount"
        ? [dirFn(schema.transactions.totalAmount), desc(schema.transactions.issuedAt)]
        : filters.sortBy === "merchant"
          ? [dirFn(schema.transactions.merchant), desc(schema.transactions.issuedAt)]
          : filters.sortBy === "invoiceNumber"
            ? [dirFn(schema.transactions.invoiceNumber), desc(schema.transactions.issuedAt)]
            : [dirFn(schema.transactions.issuedAt), dirFn(schema.transactions.createdAt)]

    const aggRow = this.db
      .select({
        cnt: sql<number>`count(*)`,
        preTaxSum: sql<number>`coalesce(sum(round(${schema.transactions.preTaxAmount} * cast(coalesce(nullif(${schema.transactions.fxRateDecimal}, ''), '1') as real))), 0)`,
        vatSum: sql<number>`coalesce(sum(round(${schema.transactions.vatAmount} * cast(coalesce(nullif(${schema.transactions.fxRateDecimal}, ''), '1') as real))), 0)`,
        totalSum: sql<number>`coalesce(sum(coalesce(${schema.transactions.convertedTotalVnd}, ${schema.transactions.totalAmount})), 0)`
      })
      .from(schema.transactions)
      .where(whereClause)
      .get()

    const total = Number(aggRow?.cnt ?? 0)
    const preTaxSum = Number(aggRow?.preTaxSum ?? 0)
    const vatSum = Number(aggRow?.vatSum ?? 0)
    const totalSum = Number(aggRow?.totalSum ?? 0)

    orderExpr.push(asc(schema.transactions.id))
    const offset = Number.isFinite(filters.offset) ? Math.max(0, Math.floor(filters.offset!)) : 0
    const limit = Number.isFinite(filters.limit) ? Math.max(1, Math.floor(filters.limit!)) : 500
    const rows = filters.lightweight
      ? this.db
          .select({
            id: schema.transactions.id,
            workspaceId: schema.transactions.workspaceId,
            name: schema.transactions.name,
            merchant: schema.transactions.merchant,
            merchantTaxCode: schema.transactions.merchantTaxCode,
            direction: schema.transactions.direction,
            type: schema.transactions.type,
            preTaxAmount: schema.transactions.preTaxAmount,
            vatAmount: schema.transactions.vatAmount,
            totalAmount: schema.transactions.totalAmount,
            currencyCode: schema.transactions.currencyCode,
            fxRateDecimal: schema.transactions.fxRateDecimal,
            convertedTotalVnd: schema.transactions.convertedTotalVnd,
            vatRateCode: schema.transactions.vatRateCode,
            invoiceSymbol: schema.transactions.invoiceSymbol,
            invoiceNumber: schema.transactions.invoiceNumber,
            categoryCode: schema.transactions.categoryCode,
            projectCode: schema.transactions.projectCode,
            issuedAt: schema.transactions.issuedAt,
            paymentMethod: schema.transactions.paymentMethod,
            paymentStatus: schema.transactions.paymentStatus,
            complianceStatus: schema.transactions.complianceStatus,
            extraJson: schema.transactions.extraJson,
            note: schema.transactions.note,
            createdAt: schema.transactions.createdAt
          })
          .from(schema.transactions)
          .where(whereClause)
          .orderBy(...orderExpr)
          .limit(limit)
          .offset(offset)
          .all()
      : this.db
          .select()
          .from(schema.transactions)
          .where(whereClause)
          .orderBy(...orderExpr)
          .limit(limit)
          .offset(offset)
          .all()

    return {
      rows,
      total,
      summary: { preTaxSum, vatSum, totalSum }
    }
  }

  getTransactionDetail(workspaceId: string, id: string) {
    const tx = this.db
      .select()
      .from(schema.transactions)
      .where(and(eq(schema.transactions.workspaceId, workspaceId), eq(schema.transactions.id, id)))
      .get()
    if (!tx) return null
    const fileIds = JSON.parse(tx.filesJson || "[]") as string[]
    const files =
      fileIds.length > 0
        ? this.db
            .select({
              id: schema.files.id,
              filename: schema.files.filename,
              mimetype: schema.files.mimetype,
              pairedFileId: schema.files.pairedFileId
            })
            .from(schema.files)
            .where(and(eq(schema.files.workspaceId, workspaceId), inArray(schema.files.id, fileIds)))
            .all()
        : []
    const einvoice = this.db
      .select()
      .from(schema.einvoiceRecords)
      .where(and(eq(schema.einvoiceRecords.workspaceId, workspaceId), eq(schema.einvoiceRecords.transactionId, id)))
      .get()
    const jes = this.db
      .select()
      .from(schema.journalEntries)
      .where(and(eq(schema.journalEntries.workspaceId, workspaceId), eq(schema.journalEntries.transactionId, id)))
      .all()
    const entryIds = jes.map((e) => e.id)
    const lines =
      entryIds.length > 0
        ? this.db.select().from(schema.journalLines).where(inArray(schema.journalLines.entryId, entryIds)).all()
        : []
    return {
      transaction: tx,
      items: JSON.parse(tx.itemsJson || "[]") as LineItemDTO[],
      complianceIssues: JSON.parse(tx.complianceIssuesJson || "[]") as AuditIssue[],
      files,
      einvoice: einvoice ?? null,
      journalEntries: jes.map((e) => ({ ...e, lines: lines.filter((l) => l.entryId === e.id) }))
    }
  }

  async createManualTransaction(
    workspaceId: string,
    input: {
      name: string
      merchant?: string
      merchantTaxCode?: string
      direction: TransactionDirection
      preTaxAmount: number
      vatAmount: number
      totalAmount: number
      currencyCode?: string
      fxRateDecimal?: string
      vatRateCode?: string
      invoiceSymbol?: string
      invoiceNumber?: string
      categoryCode?: string
      projectCode?: string
      issuedAt?: string
      paymentMethod?: string
      paymentStatus?: "paid" | "unpaid" | "partial"
      note?: string
      items?: LineItemDTO[]
      extra?: Record<string, unknown>
    }
  ) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    const id = randomUUID()
    const baseCur = ws?.baseCurrency || "VND"
    const cur = (input.currencyCode || baseCur).toUpperCase()
    const rawPreTax = Math.round(input.preTaxAmount || 0)
    const rawVat = Math.round(input.vatAmount || 0)
    const total = Math.round(input.totalAmount || rawPreTax + rawVat)
    const issuedAt = input.issuedAt ?? new Date().toISOString().slice(0, 10)
    this.assertNotLocked(ws?.lockDate, issuedAt)

    let fxRate = input.fxRateDecimal || "1"
    let convertedPreTaxVnd = rawPreTax
    let convertedVatVnd = rawVat
    let convertedTotalVnd = total
    if (cur !== baseCur) {
      if (input.fxRateDecimal && Number(input.fxRateDecimal) > 0) {
        convertedPreTaxVnd = convertAmount(rawPreTax, input.fxRateDecimal, baseCur)
        convertedVatVnd = convertAmount(rawVat, input.fxRateDecimal, baseCur)
        convertedTotalVnd = convertAmount(total, input.fxRateDecimal, baseCur)
      } else {
        try {
          const fx = await getHistoricalExchangeRate(cur, baseCur, issuedAt, this.createFxCacheAdapter())
          fxRate = fx.rate
          convertedPreTaxVnd = convertAmount(rawPreTax, fxRate, baseCur)
          convertedVatVnd = convertAmount(rawVat, fxRate, baseCur)
          convertedTotalVnd = convertAmount(total, fxRate, baseCur)
        } catch {
          convertedTotalVnd = total
        }
      }
    }

    this.db.transaction((tx) => {
      tx.insert(schema.transactions)
        .values({
          id,
          workspaceId,
          name: input.name,
          merchant: input.merchant ?? null,
          merchantTaxCode: input.merchantTaxCode ?? null,
          direction: input.direction,
          type: input.direction === "output" ? "income" : "expense",
          preTaxAmount: rawPreTax,
          vatAmount: rawVat,
          totalAmount: total,
          currencyCode: cur,
          fxRateDecimal: fxRate,
          convertedTotalVnd,
          convertedCurrencyCode: baseCur,
          vatRateCode: input.vatRateCode ?? null,
          invoiceSymbol: input.invoiceSymbol ?? null,
          invoiceNumber: input.invoiceNumber ?? null,
          itemsJson: input.items ? JSON.stringify(input.items) : "[]",
          extraJson: input.extra ? JSON.stringify(input.extra) : null,
          categoryCode: input.categoryCode ?? "other",
          projectCode: input.projectCode ?? "general",
          issuedAt,
          paymentMethod: input.paymentMethod ?? null,
          paymentStatus: input.paymentStatus ?? "paid",
          complianceStatus: "valid",
          note: input.note ?? null
        })
        .run()

      if (ws) {
        this.postAutoJournalInTx(tx, {
          workspaceId,
          regime: ws.accountingRegime as AccountingRegime,
          transactionId: id,
          name: input.name,
          direction: input.direction,
          categoryCode: input.categoryCode,
          paymentMethod: input.paymentMethod,
          paymentStatus: input.paymentStatus ?? "paid",
          preTaxAmount: convertedPreTaxVnd,
          vatAmount: convertedVatVnd,
          totalAmount: convertedTotalVnd,
          merchant: input.merchant,
          merchantTaxCode: input.merchantTaxCode,
          invoiceNumber: input.invoiceNumber,
          voucherDate: issuedAt
        })
      }
    })

    return this.db.select().from(schema.transactions).where(eq(schema.transactions.id, id)).get()!
  }

  updateTransaction(
    workspaceId: string,
    id: string,
    patch: Partial<typeof schema.transactions.$inferInsert>,
    opts: { repostJournal?: boolean } = { repostJournal: true }
  ) {
    this.db.transaction((tx) => {
      const ws = tx.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
      const existing = tx
        .select()
        .from(schema.transactions)
        .where(and(eq(schema.transactions.id, id), eq(schema.transactions.workspaceId, workspaceId)))
        .get()
      if (!existing) return
      this.assertTransactionUnlocked(workspaceId, id, ws?.lockDate, existing.issuedAt)
      if (patch.issuedAt !== undefined) this.assertNotLocked(ws?.lockDate, patch.issuedAt)
      if (["id", "workspaceId", "createdAt"].some((key) => key in patch)) throw new Error("Không được thay đổi định danh giao dịch.")

      const nextPatch: Partial<typeof schema.transactions.$inferInsert> = { ...patch, updatedAt: new Date().toISOString() }
      const baseCur = ws?.baseCurrency || "VND"
      const cur = (patch.currencyCode ?? existing.currencyCode ?? baseCur).toUpperCase()
      const fx = patch.fxRateDecimal ?? existing.fxRateDecimal ?? "1"
      if (patch.totalAmount !== undefined || patch.fxRateDecimal !== undefined || patch.currencyCode !== undefined) {
        const rawTotal = patch.totalAmount ?? existing.totalAmount
        nextPatch.convertedTotalVnd = cur !== baseCur ? convertAmount(rawTotal, fx, baseCur) : rawTotal
      }

      tx.update(schema.transactions)
        .set(nextPatch)
        .where(and(eq(schema.transactions.id, id), eq(schema.transactions.workspaceId, workspaceId)))
        .run()

      const shouldRepost =
        opts.repostJournal !== false &&
        (patch.preTaxAmount !== undefined ||
          patch.vatAmount !== undefined ||
          patch.totalAmount !== undefined ||
          patch.fxRateDecimal !== undefined ||
          patch.categoryCode !== undefined ||
          patch.paymentMethod !== undefined ||
          patch.paymentStatus !== undefined ||
          patch.direction !== undefined ||
          patch.issuedAt !== undefined)

      if (shouldRepost && ws) {
        const curr = tx
          .select()
          .from(schema.transactions)
          .where(and(eq(schema.transactions.id, id), eq(schema.transactions.workspaceId, workspaceId)))
          .get()
        if (curr) {
          tx.delete(schema.journalEntries)
            .where(
              and(
                eq(schema.journalEntries.workspaceId, workspaceId),
                eq(schema.journalEntries.transactionId, id),
                eq(schema.journalEntries.postedBy, "auto_rule")
              )
            )
            .run()

          const rate = curr.fxRateDecimal || "1"
          const isFx = (curr.currencyCode || baseCur).toUpperCase() !== baseCur
          const preTaxVnd = isFx ? convertAmount(curr.preTaxAmount, rate, baseCur) : curr.preTaxAmount
          const vatVnd = isFx ? convertAmount(curr.vatAmount, rate, baseCur) : curr.vatAmount
          const totalVnd = curr.convertedTotalVnd ?? (isFx ? convertAmount(curr.totalAmount, rate, baseCur) : curr.totalAmount)

          this.postAutoJournalInTx(tx, {
            workspaceId,
            regime: ws.accountingRegime as AccountingRegime,
            transactionId: id,
            name: curr.name || "Chứng từ",
            direction: (curr.direction as TransactionDirection) || "input",
            categoryCode: curr.categoryCode,
            paymentMethod: curr.paymentMethod,
            paymentStatus: curr.paymentStatus,
            preTaxAmount: preTaxVnd,
            vatAmount: vatVnd,
            totalAmount: totalVnd,
            merchant: curr.merchant,
            merchantTaxCode: curr.merchantTaxCode,
            invoiceNumber: curr.invoiceNumber,
            voucherDate: curr.issuedAt ?? new Date().toISOString().slice(0, 10)
          })
        }
      }
    })
    return this.db.select().from(schema.transactions).where(and(eq(schema.transactions.id, id), eq(schema.transactions.workspaceId, workspaceId))).get()
  }

  bulkUpdateTransactions(
    workspaceId: string,
    ids: string[],
    patch: Partial<Pick<typeof schema.transactions.$inferInsert, "categoryCode" | "projectCode" | "paymentStatus">>
  ) {
    if (!ids.length) return 0
    if (Object.keys(patch).some((key) => !["categoryCode", "projectCode", "paymentStatus"].includes(key))) throw new Error("Trường cập nhật hàng loạt không hợp lệ.")
    this.db.transaction((tx) => {
      const ws = tx.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
      const targetRows = tx
        .select()
        .from(schema.transactions)
        .where(and(eq(schema.transactions.workspaceId, workspaceId), inArray(schema.transactions.id, ids)))
        .all()
      for (const r of targetRows) {
        this.assertTransactionUnlocked(workspaceId, r.id, ws?.lockDate, r.issuedAt)
      }

      tx.update(schema.transactions)
        .set({ ...patch, updatedAt: new Date().toISOString() })
        .where(and(eq(schema.transactions.workspaceId, workspaceId), inArray(schema.transactions.id, ids)))
        .run()

      if (ws && (patch.categoryCode !== undefined || patch.paymentStatus !== undefined)) {
        const baseCur = ws.baseCurrency || "VND"
        const updatedRows = tx
          .select()
          .from(schema.transactions)
          .where(and(eq(schema.transactions.workspaceId, workspaceId), inArray(schema.transactions.id, ids)))
          .all()

        tx.delete(schema.journalEntries)
          .where(
            and(
              eq(schema.journalEntries.workspaceId, workspaceId),
              inArray(schema.journalEntries.transactionId, ids),
              eq(schema.journalEntries.postedBy, "auto_rule")
            )
          )
          .run()

        for (const curr of updatedRows) {
          const rate = curr.fxRateDecimal || "1"
          const isFx = (curr.currencyCode || baseCur).toUpperCase() !== baseCur
          this.postAutoJournalInTx(tx, {
            workspaceId,
            regime: ws.accountingRegime as AccountingRegime,
            transactionId: curr.id,
            name: curr.name || "Chứng từ",
            direction: (curr.direction as TransactionDirection) || "input",
            categoryCode: curr.categoryCode,
            paymentMethod: curr.paymentMethod,
            paymentStatus: curr.paymentStatus,
            preTaxAmount: isFx ? convertAmount(curr.preTaxAmount, rate, baseCur) : curr.preTaxAmount,
            vatAmount: isFx ? convertAmount(curr.vatAmount, rate, baseCur) : curr.vatAmount,
            totalAmount: curr.convertedTotalVnd ?? curr.totalAmount,
            merchant: curr.merchant,
            merchantTaxCode: curr.merchantTaxCode,
            invoiceNumber: curr.invoiceNumber,
            voucherDate: curr.issuedAt ?? new Date().toISOString().slice(0, 10)
          })
        }
      }
    })
    return ids.length
  }

  deleteTransactions(workspaceId: string, ids: string[], opts: { restoreFilesToInbox?: boolean } = {}) {
    if (!ids.length) return 0
    this.db.transaction((tx) => {
      const ws = tx.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
      const rows = tx
        .select()
        .from(schema.transactions)
        .where(and(eq(schema.transactions.workspaceId, workspaceId), inArray(schema.transactions.id, ids)))
        .all()
      for (const r of rows) {
        this.assertTransactionUnlocked(workspaceId, r.id, ws?.lockDate, r.issuedAt)
      }

      // Reset linked bank statements back to unmatched (or partial if other multi-matches remain)
      const affectedMatches = tx
        .select({ statementId: schema.bankStatementMatches.statementId })
        .from(schema.bankStatementMatches)
        .where(and(eq(schema.bankStatementMatches.workspaceId, workspaceId), inArray(schema.bankStatementMatches.transactionId, ids)))
        .all()
      tx.delete(schema.bankStatementMatches)
        .where(and(eq(schema.bankStatementMatches.workspaceId, workspaceId), inArray(schema.bankStatementMatches.transactionId, ids)))
        .run()
      tx.update(schema.bankStatements)
        .set({ matchedTransactionId: null, suggestedBatchTxIdsJson: null, matchStatus: "unmatched", matchConfidence: null })
        .where(and(eq(schema.bankStatements.workspaceId, workspaceId), inArray(schema.bankStatements.matchedTransactionId, ids)))
        .run()
      const batchStmts = tx
        .select({ id: schema.bankStatements.id, suggestedBatchTxIdsJson: schema.bankStatements.suggestedBatchTxIdsJson })
        .from(schema.bankStatements)
        .where(and(eq(schema.bankStatements.workspaceId, workspaceId), eq(schema.bankStatements.matchStatus, "suggested")))
        .all()
      const deletedIdSet = new Set(ids)
      for (const bs of batchStmts) {
        if (!bs.suggestedBatchTxIdsJson) continue
        try {
          const parsedIds = JSON.parse(bs.suggestedBatchTxIdsJson) as string[]
          if (Array.isArray(parsedIds) && parsedIds.some((id) => deletedIdSet.has(id))) {
            tx.update(schema.bankStatements)
              .set({ matchedTransactionId: null, suggestedBatchTxIdsJson: null, matchStatus: "unmatched", matchConfidence: null })
              .where(eq(schema.bankStatements.id, bs.id))
              .run()
          }
        } catch {
          // ignore
        }
      }
      for (const m of affectedMatches) {
        this.syncBankStatementSummaryInTx(tx, workspaceId, m.statementId)
      }

      // Clear einvoice_records so deleted XML invoices can be cleanly re-ingested/re-approved without false duplicate block
      tx.delete(schema.einvoiceRecords)
        .where(and(eq(schema.einvoiceRecords.workspaceId, workspaceId), inArray(schema.einvoiceRecords.transactionId, ids)))
        .run()

      // Optionally return primary files back to inbox when deleting accidental approvals
      if (opts.restoreFilesToInbox !== false) {
        const primaryFileIds: string[] = []
        for (const r of rows) {
          try {
            const arr = JSON.parse(r.filesJson || "[]") as string[]
            if (arr[0]) primaryFileIds.push(arr[0])
          } catch {
            // ignore
          }
        }
        if (primaryFileIds.length > 0) {
          tx.update(schema.files)
            .set({ isReviewed: false })
            .where(and(eq(schema.files.workspaceId, workspaceId), inArray(schema.files.id, primaryFileIds)))
            .run()
        }
      }

      tx.delete(schema.transactions)
        .where(and(eq(schema.transactions.workspaceId, workspaceId), inArray(schema.transactions.id, ids)))
        .run()
    })
    return ids.length
  }

  getDashboardStats(workspaceId: string, dateFrom?: string, dateTo?: string) {
    const condSql: string[] = ["workspace_id = ?"]
    const params: unknown[] = [workspaceId]
    if (dateFrom) {
      condSql.push("issued_at >= ?")
      params.push(dateFrom)
    }
    if (dateTo) {
      condSql.push("issued_at <= ?")
      params.push(dateTo)
    }
    const whereSql = condSql.join(" AND ")

    const agg = this.sqlite
      .prepare(
        `SELECT
          COUNT(*) AS tx_count,
          COALESCE(SUM(CASE WHEN direction = 'output' THEN COALESCE(converted_total_vnd, total_amount) ELSE 0 END), 0) AS total_rev,
          COALESCE(SUM(CASE WHEN direction != 'output' THEN COALESCE(converted_total_vnd, total_amount) ELSE 0 END), 0) AS total_exp,
          COALESCE(SUM(CASE WHEN direction = 'output' THEN ROUND(pre_tax_amount * CAST(COALESCE(NULLIF(fx_rate_decimal, ''), '1') AS REAL)) ELSE 0 END), 0) AS rev_pre_tax,
          COALESCE(SUM(CASE WHEN direction != 'output' THEN ROUND(pre_tax_amount * CAST(COALESCE(NULLIF(fx_rate_decimal, ''), '1') AS REAL)) ELSE 0 END), 0) AS exp_pre_tax,
          COALESCE(SUM(CASE WHEN direction = 'output' THEN ROUND(vat_amount * CAST(COALESCE(NULLIF(fx_rate_decimal, ''), '1') AS REAL)) ELSE 0 END), 0) AS out_vat,
          COALESCE(SUM(CASE WHEN direction != 'output' THEN ROUND(vat_amount * CAST(COALESCE(NULLIF(fx_rate_decimal, ''), '1') AS REAL)) ELSE 0 END), 0) AS in_vat,
          COALESCE(SUM(CASE WHEN compliance_status IN ('warning', 'error') THEN 1 ELSE 0 END), 0) AS warnings
        FROM transactions WHERE ${whereSql}`
      )
      .get(...params) as {
        tx_count: number
        total_rev: number
        total_exp: number
        rev_pre_tax: number
        exp_pre_tax: number
        out_vat: number
        in_vat: number
        warnings: number
      }

    const monthlySeries = this.sqlite
      .prepare(
        `SELECT
          substr(coalesce(issued_at, created_at), 1, 7) AS period,
          COALESCE(SUM(CASE WHEN direction = 'output' THEN COALESCE(converted_total_vnd, total_amount) ELSE 0 END), 0) AS revenue,
          COALESCE(SUM(CASE WHEN direction != 'output' THEN COALESCE(converted_total_vnd, total_amount) ELSE 0 END), 0) AS expense,
          COALESCE(SUM(CASE WHEN direction = 'output' THEN ROUND(vat_amount * CAST(COALESCE(NULLIF(fx_rate_decimal, ''), '1') AS REAL)) ELSE 0 END), 0) AS vatOut,
          COALESCE(SUM(CASE WHEN direction != 'output' THEN ROUND(vat_amount * CAST(COALESCE(NULLIF(fx_rate_decimal, ''), '1') AS REAL)) ELSE 0 END), 0) AS vatIn
        FROM transactions WHERE ${whereSql}
        GROUP BY period
        ORDER BY period ASC`
      )
      .all(...params) as Array<{ period: string; revenue: number; expense: number; vatOut: number; vatIn: number }>

    const catRaw = this.sqlite
      .prepare(
        `SELECT
          COALESCE(category_code, 'other') AS code,
          COALESCE(SUM(COALESCE(converted_total_vnd, total_amount)), 0) AS total
        FROM transactions WHERE ${whereSql} AND direction != 'output'
        GROUP BY COALESCE(category_code, 'other')
        ORDER BY total DESC`
      )
      .all(...params) as Array<{ code: string; total: number }>

    const catMap = new Map(this.listCategories(workspaceId).map((c) => [c.code, c]))
    const categoryBreakdown = catRaw.map((r) => ({
      code: r.code,
      name: catMap.get(r.code)?.name ?? "Khác",
      color: catMap.get(r.code)?.color ?? "#64748B",
      total: r.total
    }))

    const { unreviewedCount } = this.getSidebarBadgeCounts(workspaceId)
    const actionItems = this.sqlite
      .prepare(
        `SELECT id, name, merchant, invoice_number AS invoiceNumber, issued_at AS issuedAt, total_amount AS totalAmount, compliance_status AS complianceStatus
        FROM transactions
        WHERE workspace_id = ? AND compliance_status IN ('warning', 'error')
        ORDER BY issued_at DESC, created_at DESC
        LIMIT 6`
      )
      .all(workspaceId) as Array<{
        id: string
        name: string | null
        merchant: string | null
        invoiceNumber: string | null
        issuedAt: string | null
        totalAmount: number
        complianceStatus: string
      }>

    const totalRevenue = agg?.total_rev ?? 0
    const totalExpense = agg?.total_exp ?? 0
    const revenuePreTax = agg?.rev_pre_tax ?? 0
    const expensePreTax = agg?.exp_pre_tax ?? 0
    const outputVat = agg?.out_vat ?? 0
    const inputVat = agg?.in_vat ?? 0

    return {
      totalRevenue,
      totalExpense,
      netProfit: totalRevenue - totalExpense,
      revenuePreTax,
      expensePreTax,
      operatingProfit: revenuePreTax - expensePreTax,
      outputVat,
      inputVat,
      vatPayable: outputVat - inputVat,
      transactionCount: agg?.tx_count ?? 0,
      unreviewedCount,
      complianceWarnings: agg?.warnings ?? 0,
      monthlySeries,
      categoryBreakdown,
      actionItems
    }
  }

  listJournalEntries(workspaceId: string, opts: { dateFrom?: string; dateTo?: string; limit?: number } = {}) {
    const conds = [eq(schema.journalEntries.workspaceId, workspaceId)]
    if (opts.dateFrom) conds.push(gte(schema.journalEntries.voucherDate, opts.dateFrom))
    if (opts.dateTo) conds.push(lte(schema.journalEntries.voucherDate, opts.dateTo))

    const q = this.db
      .select()
      .from(schema.journalEntries)
      .where(and(...conds))
      .orderBy(desc(schema.journalEntries.voucherDate))
    const entries = opts.limit ? q.limit(opts.limit).all() : q.all()
    if (entries.length === 0) return []

    const linesByEntry = new Map<string, Array<typeof schema.journalLines.$inferSelect>>()
    const ids = entries.map((e) => e.id)
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400)
      const chunkLines = this.db.select().from(schema.journalLines).where(inArray(schema.journalLines.entryId, chunk)).all()
      for (const ln of chunkLines) {
        const arr = linesByEntry.get(ln.entryId) ?? []
        arr.push(ln)
        linesByEntry.set(ln.entryId, arr)
      }
    }

    return entries.map((e) => ({ ...e, lines: linesByEntry.get(e.id) ?? [] }))
  }

  updateJournalLine(lineId: string, patch: { debitAccount?: string; creditAccount?: string; amountVnd?: number; description?: string }) {
    const row = this.sqlite
      .prepare(
        `SELECT je.workspace_id AS workspaceId, je.voucher_date AS voucherDate, w.lock_date AS lockDate, t.issued_at AS transactionDate, t.id AS transactionId
         FROM journal_lines jl
         JOIN journal_entries je ON jl.entry_id = je.id
         JOIN workspaces w ON je.workspace_id = w.id
         LEFT JOIN transactions t ON je.transaction_id = t.id
         WHERE jl.id = ?`
      )
      .get(lineId) as { workspaceId: string; voucherDate: string; lockDate: string | null; transactionDate: string | null; transactionId: string | null } | undefined
    if (!row) throw new Error("Không tìm thấy dòng định khoản.")
    this.assertNotLocked(row.lockDate, row.voucherDate)
    if (row.transactionId) this.assertNotLocked(row.lockDate, row.transactionDate)
    if (Object.keys(patch).some((key) => !["debitAccount", "creditAccount", "amountVnd", "description"].includes(key))) throw new Error("Trường định khoản không hợp lệ.")
    if (patch.amountVnd !== undefined && (!Number.isSafeInteger(patch.amountVnd) || patch.amountVnd <= 0)) throw new Error("Số tiền định khoản phải là số nguyên dương.")
    this.db.update(schema.journalLines).set(patch).where(eq(schema.journalLines.id, lineId)).run()
  }

  createManualJournalEntry(
    workspaceId: string,
    input: {
      voucherNo?: string
      voucherDate: string
      description: string
      lines: Array<{ debitAccount: string; creditAccount: string; amountVnd: number; description?: string }>
    }
  ) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    this.assertNotLocked(ws.lockDate, input.voucherDate)
    if (!input.lines.length) throw new Error("Cần ít nhất 1 dòng định khoản.")

    const jeId = randomUUID()
    const voucherNo = (input.voucherNo?.trim() || `PKT-${jeId.slice(0, 6).toUpperCase()}`).slice(0, 32)
    this.db.transaction((tx) => {
      tx.insert(schema.journalEntries)
        .values({
          id: jeId,
          workspaceId,
          transactionId: null,
          voucherNo,
          voucherDate: input.voucherDate,
          description: input.description.trim() || "Phiếu kế toán thủ công",
          status: "posted",
          postedBy: "manual"
        })
        .run()
      for (const ln of input.lines) {
        const amt = Math.max(0, Math.round(Number(ln.amountVnd) || 0))
        if (!ln.debitAccount || !ln.creditAccount || amt <= 0) {
          throw new Error("Tài khoản Nợ, Tài khoản Có và Số tiền > 0 là bắt buộc.")
        }
        tx.insert(schema.journalLines)
          .values({
            id: randomUUID(),
            entryId: jeId,
            debitAccount: ln.debitAccount.trim(),
            creditAccount: ln.creditAccount.trim(),
            amountVnd: amt,
            description: ln.description ?? input.description
          })
          .run()
      }
    })
    return { id: jeId, voucherNo }
  }

  postVatClosingEntry(workspaceId: string, input: { dateFrom?: string; dateTo?: string; voucherDate: string }) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    this.assertNotLocked(ws.lockDate, input.voucherDate)

    const conds = ["je.workspace_id = ?"]
    const params: unknown[] = [workspaceId]
    if (input.dateFrom) {
      conds.push("je.voucher_date >= ?")
      params.push(input.dateFrom)
    }
    if (input.dateTo) {
      conds.push("je.voucher_date <= ?")
      params.push(input.dateTo)
    }
    const whereSql = conds.join(" AND ")

    const vatRow = this.sqlite
      .prepare(
        `SELECT
          COALESCE(SUM(CASE WHEN jl.debit_account = '1331' THEN jl.amount_vnd ELSE 0 END), 0) -
          COALESCE(SUM(CASE WHEN jl.credit_account = '1331' THEN jl.amount_vnd ELSE 0 END), 0) AS inVatNet,
          COALESCE(SUM(CASE WHEN jl.credit_account = '33311' THEN jl.amount_vnd ELSE 0 END), 0) -
          COALESCE(SUM(CASE WHEN jl.debit_account = '33311' THEN jl.amount_vnd ELSE 0 END), 0) AS outVatNet
        FROM journal_lines jl
        JOIN journal_entries je ON jl.entry_id = je.id
        WHERE ${whereSql}`
      )
      .get(...params) as { inVatNet: number; outVatNet: number }

    const deductible = Math.max(0, Math.min(Number(vatRow?.inVatNet ?? 0), Number(vatRow?.outVatNet ?? 0)))
    if (deductible <= 0) {
      return { posted: false, amountVnd: 0, message: "Không có số dư thuế GTGT đủ điều kiện khấu trừ kết chuyển trong kỳ." }
    }

    const res = this.createManualJournalEntry(workspaceId, {
      voucherNo: `KC-VAT-${input.voucherDate.slice(0, 7).replace("-", "")}`,
      voucherDate: input.voucherDate,
      description: `Kết chuyển khấu trừ thuế GTGT kỳ đến ${input.voucherDate}`,
      lines: [
        {
          debitAccount: "33311",
          creditAccount: "1331",
          amountVnd: deductible,
          description: "Khấu trừ thuế GTGT đầu vào sang đầu ra"
        }
      ]
    })
    return { posted: true, amountVnd: deductible, entryId: res.id, voucherNo: res.voucherNo }
  }

  listOpeningBalances(workspaceId: string): OpeningBalanceRow[] {
    return this.db
      .select({
        accountCode: schema.accountOpeningBalances.accountCode,
        openingDebit: schema.accountOpeningBalances.openingDebit,
        openingCredit: schema.accountOpeningBalances.openingCredit
      })
      .from(schema.accountOpeningBalances)
      .where(eq(schema.accountOpeningBalances.workspaceId, workspaceId))
      .orderBy(asc(schema.accountOpeningBalances.accountCode))
      .all()
  }

  saveOpeningBalances(workspaceId: string, rows: OpeningBalanceRow[]) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    if (ws.lockDate) throw new Error("Không được sửa số dư đầu kỳ khi kỳ kế toán đã khóa.")
    const normalized = rows
      .map((r) => ({
        accountCode: String(r.accountCode || "").trim(),
        openingDebit: Math.max(0, Math.round(Number(r.openingDebit) || 0)),
        openingCredit: Math.max(0, Math.round(Number(r.openingCredit) || 0))
      }))
      .filter((r) => r.accountCode && (r.openingDebit > 0 || r.openingCredit > 0))

    const sumDr = normalized.reduce((s, r) => s + r.openingDebit, 0)
    const sumCr = normalized.reduce((s, r) => s + r.openingCredit, 0)
    if (sumDr !== sumCr) {
      throw new Error(`Số dư đầu kỳ chưa cân đối (Tổng Nợ ${sumDr.toLocaleString("vi-VN")} ≠ Tổng Có ${sumCr.toLocaleString("vi-VN")}).`)
    }

    this.db.transaction((tx) => {
      tx.delete(schema.accountOpeningBalances).where(eq(schema.accountOpeningBalances.workspaceId, workspaceId)).run()
      for (const r of normalized) {
        tx.insert(schema.accountOpeningBalances)
          .values({
            id: randomUUID(),
            workspaceId,
            accountCode: r.accountCode,
            openingDebit: r.openingDebit,
            openingCredit: r.openingCredit
          })
          .run()
      }
    })
    return this.listOpeningBalances(workspaceId)
  }

  getTrialBalance(
    workspaceId: string,
    opts: { dateFrom?: string; dateTo?: string; excludePostedBy?: string; excludeClosing911?: boolean } = {}
  ) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) return []
    const accounts = this.listAccounts(workspaceId, ws.accountingRegime as AccountingRegime)
    const accMap = new Map(
      accounts.map((a) => [
        a.code,
        {
          code: a.code,
          name: a.name,
          nature: a.nature,
          openingDebit: 0,
          openingCredit: 0,
          periodDebit: 0,
          periodCredit: 0,
          closingDebit: 0,
          closingCredit: 0
        }
      ])
    )

    const getOrCreate = (code: string) => {
      let row = accMap.get(code)
      if (!row) {
        row = {
          code,
          name: `Tài khoản ${code}`,
          nature: "dual",
          openingDebit: 0,
          openingCredit: 0,
          periodDebit: 0,
          periodCredit: 0,
          closingDebit: 0,
          closingCredit: 0
        }
        accMap.set(code, row)
      }
      return row
    }

    // Seed explicit workspace Opening Balances first
    for (const ob of this.listOpeningBalances(workspaceId)) {
      const target = getOrCreate(ob.accountCode)
      target.openingDebit += ob.openingDebit
      target.openingCredit += ob.openingCredit
    }

    // SQL-level GROUP BY aggregation (scales to 50k+ journal lines in <5ms)
    const conds = ["je.workspace_id = ?"]
    const baseParams: unknown[] = [workspaceId]
    if (opts.dateTo) {
      conds.push("je.voucher_date <= ?")
      baseParams.push(opts.dateTo)
    }
    if (opts.excludePostedBy) {
      conds.push("je.posted_by != ?")
      baseParams.push(opts.excludePostedBy)
    }
    if (opts.excludeClosing911) {
      conds.push("NOT (jl.debit_account LIKE '911%' OR jl.credit_account LIKE '911%')")
    }
    const whereSql = conds.join(" AND ")
    const dateFrom = opts.dateFrom || ""

    const debitAgg = this.sqlite
      .prepare(
        `SELECT
           jl.debit_account AS accountCode,
           COALESCE(SUM(CASE WHEN ? != '' AND je.voucher_date < ? THEN jl.amount_vnd ELSE 0 END), 0) AS openingAmt,
           COALESCE(SUM(CASE WHEN ? = '' OR je.voucher_date >= ? THEN jl.amount_vnd ELSE 0 END), 0) AS periodAmt
         FROM journal_lines jl
         JOIN journal_entries je ON jl.entry_id = je.id
         WHERE ${whereSql}
         GROUP BY jl.debit_account`
      )
      .all(dateFrom, dateFrom, dateFrom, dateFrom, ...baseParams) as Array<{
        accountCode: string
        openingAmt: number
        periodAmt: number
      }>

    const creditAgg = this.sqlite
      .prepare(
        `SELECT
           jl.credit_account AS accountCode,
           COALESCE(SUM(CASE WHEN ? != '' AND je.voucher_date < ? THEN jl.amount_vnd ELSE 0 END), 0) AS openingAmt,
           COALESCE(SUM(CASE WHEN ? = '' OR je.voucher_date >= ? THEN jl.amount_vnd ELSE 0 END), 0) AS periodAmt
         FROM journal_lines jl
         JOIN journal_entries je ON jl.entry_id = je.id
         WHERE ${whereSql}
         GROUP BY jl.credit_account`
      )
      .all(dateFrom, dateFrom, dateFrom, dateFrom, ...baseParams) as Array<{
        accountCode: string
        openingAmt: number
        periodAmt: number
      }>

    for (const r of debitAgg) {
      const dr = getOrCreate(r.accountCode)
      dr.openingDebit += Number(r.openingAmt ?? 0)
      dr.periodDebit += Number(r.periodAmt ?? 0)
    }
    for (const r of creditAgg) {
      const cr = getOrCreate(r.accountCode)
      cr.openingCredit += Number(r.openingAmt ?? 0)
      cr.periodCredit += Number(r.periodAmt ?? 0)
    }

    const out = []
    for (const row of accMap.values()) {
      const openNet = row.openingDebit - row.openingCredit
      row.openingDebit = openNet > 0 ? openNet : 0
      row.openingCredit = openNet < 0 ? Math.abs(openNet) : 0

      const closeNet = openNet + row.periodDebit - row.periodCredit
      row.closingDebit = closeNet > 0 ? closeNet : 0
      row.closingCredit = closeNet < 0 ? Math.abs(closeNet) : 0

      if (row.openingDebit || row.openingCredit || row.periodDebit || row.periodCredit || row.closingDebit || row.closingCredit) {
        out.push(row)
      }
    }
    return out.sort((a, b) => a.code.localeCompare(b.code))
  }

  private getCashJournalLines(
    workspaceId: string,
    regime: AccountingRegime,
    opts: { dateFrom?: string; dateTo?: string } = {}
  ): CashJournalLineInput[] {
    const conds = ["je.workspace_id = ?"]
    const params: unknown[] = [workspaceId]
    if (regime === "HKD_2026") {
      conds.push("(jl.debit_account LIKE 'S4-TM%' OR jl.debit_account LIKE 'S4-NH%' OR jl.credit_account LIKE 'S4-TM%' OR jl.credit_account LIKE 'S4-NH%')")
    } else {
      conds.push(
        "(jl.debit_account LIKE '111%' OR jl.debit_account LIKE '112%' OR jl.debit_account LIKE '113%' OR jl.credit_account LIKE '111%' OR jl.credit_account LIKE '112%' OR jl.credit_account LIKE '113%')"
      )
    }
    if (opts.dateFrom) {
      conds.push("je.voucher_date >= ?")
      params.push(opts.dateFrom)
    }
    if (opts.dateTo) {
      conds.push("je.voucher_date <= ?")
      params.push(opts.dateTo)
    }
    return this.sqlite
      .prepare(
        `SELECT jl.debit_account AS debitAccount, jl.credit_account AS creditAccount, jl.amount_vnd AS amountVnd
         FROM journal_lines jl
         JOIN journal_entries je ON jl.entry_id = je.id
         WHERE ${conds.join(" AND ")}`
      )
      .all(...params) as CashJournalLineInput[]
  }

  getFinancialStatements(
    workspaceId: string,
    opts: { dateFrom?: string; dateTo?: string; compareDateFrom?: string; compareDateTo?: string } = {}
  ): FinancialStatementsReport {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    const regime = ws.accountingRegime as AccountingRegime
    const fullTb = this.getTrialBalance(workspaceId, { dateFrom: opts.dateFrom, dateTo: opts.dateTo })
    // Exclude only lines touching TK 911 so TK 821 CIT accrual remains visible on B02-DN [51]/[60] after 911 closing
    const plTb = this.getTrialBalance(workspaceId, {
      dateFrom: opts.dateFrom,
      dateTo: opts.dateTo,
      excludeClosing911: true
    })
    const cashLines = this.getCashJournalLines(workspaceId, regime, { dateFrom: opts.dateFrom, dateTo: opts.dateTo })

    const hasCompare = Boolean(opts.compareDateFrom || opts.compareDateTo)
    const priorFullTb = hasCompare
      ? this.getTrialBalance(workspaceId, {
          dateFrom: opts.compareDateFrom,
          dateTo: opts.compareDateTo
        })
      : undefined
    const priorPlTb = hasCompare
      ? this.getTrialBalance(workspaceId, {
          dateFrom: opts.compareDateFrom,
          dateTo: opts.compareDateTo,
          excludeClosing911: true
        })
      : undefined
    const priorCashLines = hasCompare
      ? this.getCashJournalLines(workspaceId, regime, {
          dateFrom: opts.compareDateFrom,
          dateTo: opts.compareDateTo
        })
      : undefined

    return computeFinancialStatements({
      regime,
      trialBalance: fullTb,
      plTrialBalance: plTb,
      priorTrialBalance: priorFullTb,
      priorPlTrialBalance: priorPlTb,
      cashJournalLines: cashLines,
      priorCashJournalLines: priorCashLines,
      dateFrom: opts.dateFrom,
      dateTo: opts.dateTo,
      compareDateFrom: opts.compareDateFrom,
      compareDateTo: opts.compareDateTo
    })
  }

  postPeriodClosingEntry(
    workspaceId: string,
    input: { dateFrom?: string; dateTo?: string; voucherDate: string; accrueCit?: boolean; citRatePct?: number }
  ): PeriodClosingResult {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    if (ws.accountingRegime === "HKD_2026") {
      return {
        posted: false,
        revenueClosedVnd: 0,
        expenseClosedVnd: 0,
        citAccruedVnd: 0,
        netProfitVnd: 0,
        lineCount: 0,
        message: "Chế độ Hộ kinh doanh (HKD_2026) dùng sổ S1/S2-HKD, không áp dụng bút toán kết chuyển TK 911."
      }
    }
    this.assertNotLocked(ws.lockDate, input.voucherDate)

    // Compute unclosed balances on revenue (511*, 515*, 711*) & expense (521*, 632*, 635*, 641*, 642*, 811*, 821*) in period.
    // Handles both normal AND reverse/negative balances so every class 5-8 account zeroes out cleanly.
    const tb = this.getTrialBalance(workspaceId, { dateFrom: input.dateFrom, dateTo: input.dateTo || input.voucherDate })
    const closingLines: Array<{ debitAccount: string; creditAccount: string; amountVnd: number; description: string }> = []
    const citAccrualLines: Array<{ debitAccount: string; creditAccount: string; amountVnd: number; description: string }> = []
    let revenueClosedVnd = 0
    let expenseClosedVnd = 0
    let existingCitVnd = 0

    for (const row of tb) {
      const code = row.code
      if (code.startsWith("911")) continue
      const netCr = row.periodCredit - row.periodDebit
      const netDr = row.periodDebit - row.periodCredit
      if (netCr === 0) continue

      if (code.startsWith("511") || code.startsWith("515") || code.startsWith("711")) {
        if (netCr > 0) {
          closingLines.push({
            debitAccount: code,
            creditAccount: "911",
            amountVnd: netCr,
            description: `Kết chuyển doanh thu / thu nhập TK ${code} sang 911`
          })
          revenueClosedVnd += netCr
        } else {
          closingLines.push({
            debitAccount: "911",
            creditAccount: code,
            amountVnd: netDr,
            description: `Kết chuyển điều chỉnh giảm doanh thu / thu nhập TK ${code} sang 911`
          })
          revenueClosedVnd -= netDr
        }
      } else if (
        code.startsWith("521") ||
        code.startsWith("632") ||
        code.startsWith("635") ||
        code.startsWith("641") ||
        code.startsWith("642") ||
        code.startsWith("811")
      ) {
        if (netDr > 0) {
          closingLines.push({
            debitAccount: "911",
            creditAccount: code,
            amountVnd: netDr,
            description: `Kết chuyển chi phí TK ${code} sang 911`
          })
          expenseClosedVnd += netDr
        } else {
          closingLines.push({
            debitAccount: code,
            creditAccount: "911",
            amountVnd: netCr,
            description: `Kết chuyển hoàn nhập / điều chỉnh giảm chi phí TK ${code} sang 911`
          })
          expenseClosedVnd -= netCr
        }
      } else if (code.startsWith("821")) {
        if (netDr > 0) {
          existingCitVnd += netDr
          closingLines.push({
            debitAccount: "911",
            creditAccount: code,
            amountVnd: netDr,
            description: `Kết chuyển chi phí thuế TNDN TK ${code} sang 911`
          })
        } else {
          existingCitVnd -= netCr
          closingLines.push({
            debitAccount: code,
            creditAccount: "911",
            amountVnd: netCr,
            description: `Kết chuyển hoàn nhập chi phí thuế TNDN TK ${code} sang 911`
          })
        }
      }
    }

    if (closingLines.length === 0) {
      return {
        posted: false,
        revenueClosedVnd: 0,
        expenseClosedVnd: 0,
        citAccruedVnd: 0,
        netProfitVnd: 0,
        lineCount: 0,
        message: "Không có số dư doanh thu/chi phí chưa kết chuyển trong kỳ này."
      }
    }

    const pbt = revenueClosedVnd - expenseClosedVnd
    let citAccruedVnd = 0
    const citRate = Number.isFinite(input.citRatePct) ? Math.max(0, Math.min(50, Number(input.citRatePct))) : 20
    if (input.accrueCit && pbt > 0 && existingCitVnd === 0 && citRate > 0) {
      citAccruedVnd = Math.round((pbt * citRate) / 100)
      if (citAccruedVnd > 0) {
        // Record CIT accrual (Nợ 821 / Có 3334) as a separate journal entry (postedBy = "cit_accrual")
        // so it remains distinct from 911 closing transfers and accurately populates B02-DN [51] & [60].
        citAccrualLines.push({
          debitAccount: "821",
          creditAccount: "3334",
          amountVnd: citAccruedVnd,
          description: `Trích chi phí thuế TNDN hiện hành (${citRate}%)`
        })
        closingLines.push({
          debitAccount: "911",
          creditAccount: "821",
          amountVnd: citAccruedVnd,
          description: "Kết chuyển chi phí thuế TNDN sang 911"
        })
      }
    }

    const netProfitVnd = pbt - existingCitVnd - citAccruedVnd
    if (netProfitVnd > 0) {
      closingLines.push({
        debitAccount: "911",
        creditAccount: "421",
        amountVnd: netProfitVnd,
        description: "Kết chuyển lãi sau thuế chưa phân phối"
      })
    } else if (netProfitVnd < 0) {
      closingLines.push({
        debitAccount: "421",
        creditAccount: "911",
        amountVnd: Math.abs(netProfitVnd),
        description: "Kết chuyển lỗ hoạt động kinh doanh"
      })
    }

    const ym = input.voucherDate.slice(0, 7).replace("-", "")
    const entryId = randomUUID()
    const voucherNo = `KC-911-${ym}-${entryId.slice(0, 4).toUpperCase()}`
    let citEntryId: string | undefined
    let citVoucherNo: string | undefined

    this.db.transaction((trx) => {
      if (citAccrualLines.length > 0) {
        citEntryId = randomUUID()
        citVoucherNo = `TNDN-${ym}-${citEntryId.slice(0, 4).toUpperCase()}`
        trx
          .insert(schema.journalEntries)
          .values({
            id: citEntryId,
            workspaceId,
            transactionId: null,
            voucherNo: citVoucherNo,
            voucherDate: input.voucherDate,
            description: `Trích chi phí thuế TNDN hiện hành (${citRate}%) đến ${input.voucherDate}`,
            status: "posted",
            postedBy: "cit_accrual"
          })
          .run()

        for (const ln of citAccrualLines) {
          trx
            .insert(schema.journalLines)
            .values({
              id: randomUUID(),
              entryId: citEntryId,
              debitAccount: ln.debitAccount,
              creditAccount: ln.creditAccount,
              amountVnd: ln.amountVnd,
              description: ln.description
            })
            .run()
        }
      }

      trx
        .insert(schema.journalEntries)
        .values({
          id: entryId,
          workspaceId,
          transactionId: null,
          voucherNo,
          voucherDate: input.voucherDate,
          description: `Kết chuyển xác định kết quả kinh doanh (911) đến ${input.voucherDate}`,
          status: "posted",
          postedBy: "period_closing"
        })
        .run()

      for (const ln of closingLines) {
        trx
          .insert(schema.journalLines)
          .values({
            id: randomUUID(),
            entryId,
            debitAccount: ln.debitAccount,
            creditAccount: ln.creditAccount,
            amountVnd: ln.amountVnd,
            description: ln.description
          })
          .run()
      }
    })

    return {
      posted: true,
      voucherNo,
      entryId,
      citVoucherNo,
      citEntryId,
      revenueClosedVnd,
      expenseClosedVnd,
      citAccruedVnd,
      netProfitVnd,
      lineCount: citAccrualLines.length + closingLines.length
    }
  }

  getVatDeclaration01(
    workspaceId: string,
    opts: {
      dateFrom?: string
      dateTo?: string
      priorCarryForwardVnd?: number
      autoExcludeNonCashFromCt25?: boolean
      ct37AdjustDecreaseVnd?: number
      ct38AdjustIncreaseVnd?: number
    } = {}
  ): VatDeclaration01Report {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    const settingsMap = this.getSettings(workspaceId)
    const taxPeriodType: "monthly" | "quarterly" = settingsMap.tax_period === "monthly" ? "monthly" : "quarterly"

    let priorCarry = opts.priorCarryForwardVnd
    if (priorCarry === undefined) {
      const savedCarry = Number(settingsMap.vat_prior_carry_forward_vnd ?? 0)
      priorCarry = Number.isFinite(savedCarry) && savedCarry > 0 ? Math.round(savedCarry) : 0
    } else if (Number.isFinite(priorCarry) && priorCarry >= 0) {
      this.setSetting(workspaceId, "vat_prior_carry_forward_vnd", String(Math.round(priorCarry)), "Thuế GTGT khấu trừ kỳ trước [22]")
    }

    let autoExcludeNonCash = opts.autoExcludeNonCashFromCt25
    if (autoExcludeNonCash === undefined) {
      autoExcludeNonCash = settingsMap.vat_exclude_non_cash_ct25 === "1"
    } else {
      this.setSetting(
        workspaceId,
        "vat_exclude_non_cash_ct25",
        autoExcludeNonCash ? "1" : "0",
        "Tự động loại VAT đầu vào tiền mặt vượt ngưỡng khỏi [25]"
      )
    }

    let ct37 = opts.ct37AdjustDecreaseVnd
    if (ct37 === undefined) {
      const saved37 = Number(settingsMap.vat_adjust_decrease_37_vnd ?? 0)
      ct37 = Number.isFinite(saved37) && saved37 > 0 ? Math.round(saved37) : 0
    } else if (Number.isFinite(ct37) && ct37 >= 0) {
      this.setSetting(workspaceId, "vat_adjust_decrease_37_vnd", String(Math.round(ct37)), "Điều chỉnh giảm GTGT khấu trừ kỳ trước [37]")
    }

    let ct38 = opts.ct38AdjustIncreaseVnd
    if (ct38 === undefined) {
      const saved38 = Number(settingsMap.vat_adjust_increase_38_vnd ?? 0)
      ct38 = Number.isFinite(saved38) && saved38 > 0 ? Math.round(saved38) : 0
    } else if (Number.isFinite(ct38) && ct38 >= 0) {
      this.setSetting(workspaceId, "vat_adjust_increase_38_vnd", String(Math.round(ct38)), "Điều chỉnh tăng GTGT khấu trừ kỳ trước [38]")
    }

    const conds = [eq(schema.transactions.workspaceId, workspaceId)]
    if (opts.dateFrom) conds.push(gte(schema.transactions.issuedAt, opts.dateFrom))
    if (opts.dateTo) conds.push(lte(schema.transactions.issuedAt, opts.dateTo))
    const txs = this.db
      .select({
        direction: schema.transactions.direction,
        preTaxAmount: schema.transactions.preTaxAmount,
        vatAmount: schema.transactions.vatAmount,
        totalAmount: schema.transactions.totalAmount,
        fxRateDecimal: schema.transactions.fxRateDecimal,
        convertedTotalVnd: schema.transactions.convertedTotalVnd,
        vatRateCode: schema.transactions.vatRateCode,
        issuedAt: schema.transactions.issuedAt,
        paymentMethod: schema.transactions.paymentMethod,
        invoiceNumber: schema.transactions.invoiceNumber,
        merchant: schema.transactions.merchant,
        name: schema.transactions.name,
        itemsJson: schema.transactions.itemsJson
      })
      .from(schema.transactions)
      .where(and(...conds))
      .all()

    const refDate = opts.dateTo || opts.dateFrom || new Date().toISOString().slice(0, 10)
    const refYear = Number(refDate.slice(0, 4)) || new Date().getFullYear()
    const refMonth = Number(refDate.slice(5, 7)) || new Date().getMonth() + 1
    const periodNumber = taxPeriodType === "monthly" ? refMonth : Math.ceil(refMonth / 3)
    const periodLabel = opts.dateFrom || opts.dateTo ? `${opts.dateFrom ?? "..."} → ${opts.dateTo ?? "..."}` : taxPeriodType === "monthly" ? `T${String(periodNumber).padStart(2, "0")}/${refYear}` : `Q${periodNumber}/${refYear}`

    return computeVatDeclaration01({
      workspaceName: ws.name,
      workspaceTaxCode: ws.taxCode,
      periodLabel,
      taxPeriodType,
      year: refYear,
      periodNumber,
      priorCarryForwardVnd: priorCarry,
      autoExcludeNonCashFromCt25: autoExcludeNonCash,
      ct37AdjustDecreaseVnd: ct37,
      ct38AdjustIncreaseVnd: ct38,
      nonCashThresholdOverrideVnd: this.getNonCashThresholdOverride(workspaceId),
      transactions: txs
    })
  }

  exportHtkk01GtgtXml(
    workspaceId: string,
    opts: {
      dateFrom?: string
      dateTo?: string
      priorCarryForwardVnd?: number
      autoExcludeNonCashFromCt25?: boolean
      ct37AdjustDecreaseVnd?: number
      ct38AdjustIncreaseVnd?: number
    } = {}
  ) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    const report = this.getVatDeclaration01(workspaceId, opts)
    const xml = renderHtkk01GtgtXml(report, { address: ws.address })
    const tag = report.taxPeriodType === "monthly" ? `T${String(report.periodNumber).padStart(2, "0")}_${report.year}` : `Q${report.periodNumber}_${report.year}`
    return {
      filename: `01_GTGT_${ws.taxCode}_${tag}.xml`,
      buffer: Buffer.from(xml, "utf8")
    }
  }

  getCitDeclaration03(
    workspaceId: string,
    opts: {
      dateFrom?: string
      dateTo?: string
      citRatePct?: number
      priorLossCarryForwardVnd?: number
      provisionalCitPaidVnd?: number
      manualUpwardAdjustmentVnd?: number
      manualDownwardAdjustmentVnd?: number
      persistSettings?: boolean
      resetProvisionalToAuto?: boolean
    } = {}
  ): CitDeclaration03Report {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    const settingsMap = this.getSettings(workspaceId)
    const shouldPersist = opts.persistSettings === true

    let citRatePct = opts.citRatePct
    if (citRatePct === undefined) {
      if (settingsMap.cit_rate_pct !== undefined && settingsMap.cit_rate_pct !== "") {
        const saved = Number(settingsMap.cit_rate_pct)
        if (Number.isFinite(saved) && saved > 0 && saved <= 50) {
          citRatePct = saved
        }
      }
      // Leave undefined when not explicitly configured so computeCitDeclaration03 auto-applies Law 67/2025 SME tier (15%/17%/20%).
    } else if (shouldPersist && Number.isFinite(citRatePct) && citRatePct > 0 && citRatePct <= 50) {
      this.setSetting(workspaceId, "cit_rate_pct", String(citRatePct), "Thuế suất TNDN áp dụng (%)")
    }

    let priorLoss = opts.priorLossCarryForwardVnd
    if (priorLoss === undefined) {
      const saved = Number(settingsMap.cit_prior_loss_vnd ?? 0)
      priorLoss = Number.isFinite(saved) && saved > 0 ? Math.round(saved) : 0
    } else if (shouldPersist && Number.isFinite(priorLoss) && priorLoss >= 0) {
      this.setSetting(workspaceId, "cit_prior_loss_vnd", String(Math.round(priorLoss)), "Lỗ từ các năm trước chuyển sang [C3a]")
    }

    let manualUp = opts.manualUpwardAdjustmentVnd
    if (manualUp === undefined) {
      const saved = Number(settingsMap.cit_manual_upward_vnd ?? 0)
      manualUp = Number.isFinite(saved) && saved > 0 ? Math.round(saved) : 0
    } else if (shouldPersist && Number.isFinite(manualUp) && manualUp >= 0) {
      this.setSetting(workspaceId, "cit_manual_upward_vnd", String(Math.round(manualUp)), "Điều chỉnh tăng lợi nhuận trước thuế khác [B7]")
    }

    let manualDown = opts.manualDownwardAdjustmentVnd
    if (manualDown === undefined) {
      const saved = Number(settingsMap.cit_manual_downward_vnd ?? 0)
      manualDown = Number.isFinite(saved) && saved > 0 ? Math.round(saved) : 0
    } else if (shouldPersist && Number.isFinite(manualDown) && manualDown >= 0) {
      this.setSetting(workspaceId, "cit_manual_downward_vnd", String(Math.round(manualDown)), "Điều chỉnh giảm / Thu nhập miễn thuế [B8]")
    }

    const fs = this.getFinancialStatements(workspaceId, { dateFrom: opts.dateFrom, dateTo: opts.dateTo })
    const conds = [eq(schema.transactions.workspaceId, workspaceId)]
    if (opts.dateFrom) conds.push(gte(schema.transactions.issuedAt, opts.dateFrom))
    if (opts.dateTo) conds.push(lte(schema.transactions.issuedAt, opts.dateTo))
    const txs = this.db
      .select({
        id: schema.transactions.id,
        direction: schema.transactions.direction,
        name: schema.transactions.name,
        merchant: schema.transactions.merchant,
        merchantTaxCode: schema.transactions.merchantTaxCode,
        invoiceNumber: schema.transactions.invoiceNumber,
        issuedAt: schema.transactions.issuedAt,
        preTaxAmount: schema.transactions.preTaxAmount,
        vatAmount: schema.transactions.vatAmount,
        totalAmount: schema.transactions.totalAmount,
        fxRateDecimal: schema.transactions.fxRateDecimal,
        convertedTotalVnd: schema.transactions.convertedTotalVnd,
        paymentMethod: schema.transactions.paymentMethod,
        categoryCode: schema.transactions.categoryCode,
        complianceStatus: schema.transactions.complianceStatus
      })
      .from(schema.transactions)
      .where(and(...conds))
      .all()

    // Collect posted debit accounts per transaction so purely capitalized asset/inventory purchases (15x/21x/24x) are not double-added to P&L B4
    const debitAccountsByTx = new Map<string, string[]>()
    const txDebitRows = this.sqlite
      .prepare(
        `SELECT je.transaction_id AS txId, jl.debit_account AS acc
         FROM journal_lines jl
         JOIN journal_entries je ON jl.entry_id = je.id
         WHERE je.workspace_id = ? AND je.transaction_id IS NOT NULL`
      )
      .all(workspaceId) as Array<{ txId: string; acc: string }>
    for (const r of txDebitRows) {
      const list = debitAccountsByTx.get(r.txId) ?? []
      list.push(r.acc)
      debitAccountsByTx.set(r.txId, list)
    }

    const cats = this.db
      .select({
        code: schema.categories.code,
        name: schema.categories.name,
        taxDeductibleDefault: schema.categories.taxDeductibleDefault
      })
      .from(schema.categories)
      .where(eq(schema.categories.workspaceId, workspaceId))
      .all()

    const cps = this.db
      .select({
        taxCode: schema.counterparties.taxCode,
        status: schema.counterparties.status
      })
      .from(schema.counterparties)
      .where(eq(schema.counterparties.workspaceId, workspaceId))
      .all()

    // Auto-calculate provisional CIT paid from debit postings to TK 3334 (Nợ 3334 / Có 111,112) in period
    const citPaidParams: unknown[] = [workspaceId]
    let citPaidSql = `SELECT COALESCE(SUM(jl.amount_vnd), 0) AS totalPaid
       FROM journal_lines jl
       JOIN journal_entries je ON jl.entry_id = je.id
       WHERE je.workspace_id = ? AND jl.debit_account LIKE '3334%' AND (jl.credit_account LIKE '111%' OR jl.credit_account LIKE '112%')`
    if (opts.dateFrom) {
      citPaidSql += ` AND je.voucher_date >= ?`
      citPaidParams.push(opts.dateFrom)
    }
    if (opts.dateTo) {
      citPaidSql += ` AND je.voucher_date <= ?`
      citPaidParams.push(opts.dateTo)
    }
    const citPaidRow = this.sqlite.prepare(citPaidSql).get(...citPaidParams) as { totalPaid?: number } | undefined
    const provisionalAutoFromLedgerVnd = Math.max(0, Math.round(Number(citPaidRow?.totalPaid ?? 0)))

    let provisionalPaid = opts.provisionalCitPaidVnd
    let provisionalUsesManualOverride = false
    if (opts.resetProvisionalToAuto) {
      if (shouldPersist) {
        this.setSetting(workspaceId, "cit_provisional_paid_vnd", "", "Thuế TNDN đã tạm nộp 4 quý trong năm [E]")
      }
      provisionalPaid = provisionalAutoFromLedgerVnd
      provisionalUsesManualOverride = false
    } else if (provisionalPaid === undefined) {
      if (settingsMap.cit_provisional_paid_vnd !== undefined && settingsMap.cit_provisional_paid_vnd !== "") {
        const saved = Number(settingsMap.cit_provisional_paid_vnd)
        if (Number.isFinite(saved) && saved >= 0) {
          provisionalPaid = Math.round(saved)
          provisionalUsesManualOverride = true
        } else {
          provisionalPaid = provisionalAutoFromLedgerVnd
        }
      } else {
        provisionalPaid = provisionalAutoFromLedgerVnd
      }
    } else if (Number.isFinite(provisionalPaid) && provisionalPaid >= 0) {
      provisionalUsesManualOverride = true
      if (shouldPersist) {
        this.setSetting(
          workspaceId,
          "cit_provisional_paid_vnd",
          String(Math.round(provisionalPaid)),
          "Thuế TNDN đã tạm nộp 4 quý trong năm [E]"
        )
      }
    }

    const refDate = opts.dateTo || opts.dateFrom || new Date().toISOString().slice(0, 10)
    const fiscalYear = Number(refDate.slice(0, 4)) || new Date().getFullYear()

    return computeCitDeclaration03({
      workspaceName: ws.name,
      workspaceTaxCode: ws.taxCode,
      regime: ws.accountingRegime as AccountingRegime,
      fiscalYear,
      dateFrom: opts.dateFrom,
      dateTo: opts.dateTo,
      financialStatements: fs,
      transactions: txs.map((t) => ({
        ...t,
        debitAccounts: debitAccountsByTx.get(t.id)
      })),
      categories: cats,
      counterparties: cps,
      citRatePct,
      priorLossCarryForwardVnd: priorLoss,
      provisionalCitPaidVnd: provisionalPaid,
      provisionalAutoFromLedgerVnd,
      provisionalUsesManualOverride,
      manualUpwardAdjustmentVnd: manualUp,
      manualDownwardAdjustmentVnd: manualDown,
      nonCashThresholdOverrideVnd: this.getNonCashThresholdOverride(workspaceId)
    })
  }

  exportHtkk03TndnXml(
    workspaceId: string,
    opts: Parameters<TTaxService["getCitDeclaration03"]>[1] = {}
  ) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    const report = this.getCitDeclaration03(workspaceId, opts)
    const xml = renderHtkk03TndnXml(report, { address: ws.address })
    return {
      filename: `03_TNDN_${ws.taxCode}_${report.fiscalYear}.xml`,
      buffer: Buffer.from(xml, "utf8")
    }
  }

  async exportCitDeclaration03Excel(
    workspaceId: string,
    opts: Parameters<TTaxService["getCitDeclaration03"]>[1] = {}
  ) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    const report = this.getCitDeclaration03(workspaceId, opts)
    return {
      filename: `03_TNDN_${ws.taxCode}_${report.fiscalYear}.xlsx`,
      buffer: await exportCitDeclaration03ExcelBuffer({ report })
    }
  }

  getHkdDeclaration01Cnkd(
    workspaceId: string,
    opts: {
      dateFrom?: string
      dateTo?: string
      primarySector?: HkdTaxSectorCode
      annualExemptThresholdVnd?: number
      persistSettings?: boolean
    } = {}
  ): HkdDeclaration01CnkdReport {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    const settingsMap = this.getSettings(workspaceId)
    const taxPeriodType: "monthly" | "quarterly" = settingsMap.tax_period === "monthly" ? "monthly" : "quarterly"
    const shouldPersist = opts.persistSettings === true

    let primarySector: HkdTaxSectorCode = opts.primarySector ?? "pp"
    if (opts.primarySector) {
      if (shouldPersist) {
        this.setSetting(workspaceId, "hkd_primary_sector", opts.primarySector, "Ngành nghề chính Hộ kinh doanh (TT 40)")
      }
    } else if (
      settingsMap.hkd_primary_sector &&
      HKD_TAX_SECTORS.some((s) => s.code === settingsMap.hkd_primary_sector)
    ) {
      primarySector = settingsMap.hkd_primary_sector as HkdTaxSectorCode
    }

    let exemptThreshold = opts.annualExemptThresholdVnd
    if (exemptThreshold === undefined) {
      const saved = Number(settingsMap.hkd_exempt_threshold_vnd ?? 500_000_000)
      exemptThreshold = Number.isFinite(saved) && saved >= 0 ? Math.round(saved) : 500_000_000
    } else if (shouldPersist && Number.isFinite(exemptThreshold) && exemptThreshold >= 0) {
      this.setSetting(
        workspaceId,
        "hkd_exempt_threshold_vnd",
        String(Math.round(exemptThreshold)),
        "Ngưỡng doanh thu miễn thuế HKD/năm (VND)"
      )
    }

    const conds = [eq(schema.transactions.workspaceId, workspaceId)]
    if (opts.dateFrom) conds.push(gte(schema.transactions.issuedAt, opts.dateFrom))
    if (opts.dateTo) conds.push(lte(schema.transactions.issuedAt, opts.dateTo))
    const txs = this.db
      .select({
        id: schema.transactions.id,
        direction: schema.transactions.direction,
        totalAmount: schema.transactions.totalAmount,
        convertedTotalVnd: schema.transactions.convertedTotalVnd,
        categoryCode: schema.transactions.categoryCode,
        invoiceSymbol: schema.transactions.invoiceSymbol,
        name: schema.transactions.name,
        issuedAt: schema.transactions.issuedAt
      })
      .from(schema.transactions)
      .where(and(...conds))
      .all()

    const refDate = opts.dateTo || opts.dateFrom || new Date().toISOString().slice(0, 10)
    const refYear = Number(refDate.slice(0, 4)) || new Date().getFullYear()
    const refMonth = Number(refDate.slice(5, 7)) || new Date().getMonth() + 1
    const periodNumber = taxPeriodType === "monthly" ? refMonth : Math.ceil(refMonth / 3)
    const periodLabel =
      opts.dateFrom || opts.dateTo
        ? `${opts.dateFrom ?? "..."} → ${opts.dateTo ?? "..."}`
        : taxPeriodType === "monthly"
          ? `T${String(periodNumber).padStart(2, "0")}/${refYear}`
          : `Q${periodNumber}/${refYear}`

    // Compute YTD revenue across the calendar year and prior-period YTD revenue before opts.dateFrom
    const ytdRow = this.sqlite
      .prepare(
        `SELECT COALESCE(SUM(COALESCE(converted_total_vnd, total_amount)), 0) AS ytdRev
         FROM transactions
         WHERE workspace_id = ? AND direction = 'output' AND issued_at >= ? AND issued_at <= ?`
      )
      .get(workspaceId, `${refYear}-01-01`, `${refYear}-12-31`) as { ytdRev?: number } | undefined
    const ytdRevenueVnd = Math.round(Number(ytdRow?.ytdRev ?? 0))

    let ytdPriorRevenueVnd = 0
    if (opts.dateFrom && opts.dateFrom > `${refYear}-01-01`) {
      const priorRow = this.sqlite
        .prepare(
          `SELECT COALESCE(SUM(COALESCE(converted_total_vnd, total_amount)), 0) AS priorRev
           FROM transactions
           WHERE workspace_id = ? AND direction = 'output' AND issued_at >= ? AND issued_at < ?`
        )
        .get(workspaceId, `${refYear}-01-01`, opts.dateFrom) as { priorRev?: number } | undefined
      ytdPriorRevenueVnd = Math.round(Number(priorRow?.priorRev ?? 0))
    }

    // Map per-transaction S1-DT-* postings so explicit multi-sector lines are preserved without dropping non-S1-posted transactions (e.g. after regime switch)
    const txSectorRows = this.sqlite
      .prepare(
        `SELECT je.transaction_id AS txId, jl.credit_account AS acc
         FROM journal_lines jl
         JOIN journal_entries je ON jl.entry_id = je.id
         WHERE je.workspace_id = ? AND je.transaction_id IS NOT NULL
           AND jl.credit_account IN ('S1-DT-PP', 'S1-DT-DV', 'S1-DT-SX', 'S1-DT-KHAC')`
      )
      .all(workspaceId) as Array<{ txId: string; acc: string }>

    const accToSector = new Map<string, HkdTaxSectorCode>(HKD_TAX_SECTORS.map((s) => [s.accountCode, s.code]))
    const txSectorMap = new Map<string, HkdTaxSectorCode>()
    for (const r of txSectorRows) {
      const code = accToSector.get(r.acc)
      if (code && !txSectorMap.has(r.txId)) txSectorMap.set(r.txId, code)
    }

    const periodTxIdSet = new Set(txs.map((t) => t.id))
    const periodSectors = new Set<HkdTaxSectorCode>()
    for (const [txId, sec] of txSectorMap) {
      if (periodTxIdSet.has(txId)) periodSectors.add(sec)
    }
    const hasExplicitMultiSector = periodSectors.size >= 2 || [...periodSectors].some((s) => s !== "pp")

    // Also include standalone manual S1-DT-* journal entries (without transaction_id)
    const manualS1Params: unknown[] = [workspaceId]
    let manualS1Sql = `SELECT jl.id AS id, jl.credit_account AS acc, jl.amount_vnd AS amt, je.voucher_date AS dt, je.description AS desc
       FROM journal_lines jl
       JOIN journal_entries je ON jl.entry_id = je.id
       WHERE je.workspace_id = ? AND je.transaction_id IS NULL
         AND jl.credit_account IN ('S1-DT-PP', 'S1-DT-DV', 'S1-DT-SX', 'S1-DT-KHAC')`
    if (opts.dateFrom) {
      manualS1Sql += ` AND je.voucher_date >= ?`
      manualS1Params.push(opts.dateFrom)
    }
    if (opts.dateTo) {
      manualS1Sql += ` AND je.voucher_date <= ?`
      manualS1Params.push(opts.dateTo)
    }
    const manualS1Rows = this.sqlite.prepare(manualS1Sql).all(...manualS1Params) as Array<{
      id: string
      acc: string
      amt: number
      dt: string
      desc: string
    }>

    const enrichedTxs = [
      ...txs.map((t) => ({
        ...t,
        sectorCode: hasExplicitMultiSector ? txSectorMap.get(t.id) ?? primarySector : primarySector
      })),
      ...manualS1Rows.map((m) => ({
        id: `manual-s1-${m.id}`,
        direction: "output",
        totalAmount: Math.round(Number(m.amt ?? 0)),
        convertedTotalVnd: Math.round(Number(m.amt ?? 0)),
        categoryCode: null,
        invoiceSymbol: null,
        name: m.desc,
        issuedAt: m.dt,
        sectorCode: accToSector.get(m.acc) ?? primarySector
      }))
    ]
    const manualS1YtdRow = this.sqlite
      .prepare(
        `SELECT COALESCE(SUM(jl.amount_vnd), 0) AS total
         FROM journal_lines jl
         JOIN journal_entries je ON jl.entry_id = je.id
         WHERE je.workspace_id = ? AND je.transaction_id IS NULL
           AND jl.credit_account IN ('S1-DT-PP', 'S1-DT-DV', 'S1-DT-SX', 'S1-DT-KHAC')
           AND je.voucher_date >= ? AND je.voucher_date <= ?`
      )
      .get(workspaceId, `${refYear}-01-01`, `${refYear}-12-31`) as { total?: number } | undefined
    const manualS1YtdTotal = Math.round(Number(manualS1YtdRow?.total ?? 0))

    let manualS1PriorTotal = 0
    if (opts.dateFrom && opts.dateFrom > `${refYear}-01-01`) {
      const manualPriorRow = this.sqlite
        .prepare(
          `SELECT COALESCE(SUM(jl.amount_vnd), 0) AS total
           FROM journal_lines jl
           JOIN journal_entries je ON jl.entry_id = je.id
           WHERE je.workspace_id = ? AND je.transaction_id IS NULL
             AND jl.credit_account IN ('S1-DT-PP', 'S1-DT-DV', 'S1-DT-SX', 'S1-DT-KHAC')
             AND je.voucher_date >= ? AND je.voucher_date < ?`
        )
        .get(workspaceId, `${refYear}-01-01`, opts.dateFrom) as { total?: number } | undefined
      manualS1PriorTotal = Math.round(Number(manualPriorRow?.total ?? 0))
    }

    return computeHkdDeclaration01Cnkd({
      workspaceName: ws.name,
      workspaceTaxCode: ws.taxCode,
      periodLabel,
      taxPeriodType,
      year: refYear,
      periodNumber,
      primarySector,
      transactions: enrichedTxs,
      ytdRevenueVnd: ytdRevenueVnd + manualS1YtdTotal,
      ytdPriorRevenueVnd: ytdPriorRevenueVnd + manualS1PriorTotal,
      annualExemptThresholdVnd: exemptThreshold
    })
  }

  exportHtkk01CnkdXml(
    workspaceId: string,
    opts: Parameters<TTaxService["getHkdDeclaration01Cnkd"]>[1] = {}
  ) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    const report = this.getHkdDeclaration01Cnkd(workspaceId, opts)
    const xml = renderHtkk01CnkdXml(report, { address: ws.address })
    const tag =
      report.taxPeriodType === "monthly"
        ? `T${String(report.periodNumber).padStart(2, "0")}_${report.year}`
        : `Q${report.periodNumber}_${report.year}`
    return {
      filename: `01_CNKD_${ws.taxCode}_${tag}.xml`,
      buffer: Buffer.from(xml, "utf8")
    }
  }

  async reconcileGdtInvoices(
    workspaceId: string,
    params: {
      direction: "input" | "output"
      dateFrom?: string
      dateTo?: string
      gdtInvoices?: GdtInvoiceSummary[]
      file?: { filename: string; base64: string }
    }
  ): Promise<GdtReconciliationReport> {
    let source: "gdt_portal" | "gdt_file" = "gdt_portal"
    let gdtList: GdtInvoiceSummary[] = params.gdtInvoices ?? []
    if (params.file) {
      source = "gdt_file"
      const buf = Buffer.from(params.file.base64, "base64")
      gdtList = await parseGdtPortalExportBuffer(params.file.filename, buf)
      if (gdtList.length === 0) {
        throw new Error("Không nhận diện được dòng hóa đơn hợp lệ trong tệp Cổng Thuế (cần cột Số hóa đơn và MST/Ký hiệu).")
      }
    }

    const conds = [eq(schema.transactions.workspaceId, workspaceId), eq(schema.transactions.direction, params.direction)]
    if (params.dateFrom) conds.push(gte(schema.transactions.issuedAt, params.dateFrom))
    if (params.dateTo) conds.push(lte(schema.transactions.issuedAt, params.dateTo))
    const ledgerTxs = this.db
      .select({
        id: schema.transactions.id,
        direction: schema.transactions.direction,
        merchant: schema.transactions.merchant,
        merchantTaxCode: schema.transactions.merchantTaxCode,
        invoiceSymbol: schema.transactions.invoiceSymbol,
        invoiceNumber: schema.transactions.invoiceNumber,
        issuedAt: schema.transactions.issuedAt,
        preTaxAmount: schema.transactions.preTaxAmount,
        vatAmount: schema.transactions.vatAmount,
        totalAmount: schema.transactions.totalAmount,
        fxRateDecimal: schema.transactions.fxRateDecimal,
        convertedTotalVnd: schema.transactions.convertedTotalVnd
      })
      .from(schema.transactions)
      .where(and(...conds))
      .all()

    return reconcileGdtInvoicesWithLedger({
      direction: params.direction,
      source,
      gdtInvoices: gdtList,
      ledgerTransactions: ledgerTxs
    })
  }

  async exportGdtReconciliationExcel(workspaceId: string, report: GdtReconciliationReport) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    return {
      filename: `doi_chieu_gdt_${ws.taxCode}_${report.direction}_${new Date().toISOString().slice(0, 10)}.xlsx`,
      buffer: await exportGdtReconciliationExcelBuffer({
        workspaceName: ws.name,
        workspaceTaxCode: ws.taxCode,
        report
      })
    }
  }

  async exportFinancialStatementsExcel(
    workspaceId: string,
    opts: { dateFrom?: string; dateTo?: string; compareDateFrom?: string; compareDateTo?: string } = {}
  ) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    const report = this.getFinancialStatements(workspaceId, opts)
    const trialBalance = this.getTrialBalance(workspaceId, { dateFrom: opts.dateFrom, dateTo: opts.dateTo })
    const periodLabel = `${opts.dateFrom ?? "Dau_ky"}_${opts.dateTo ?? new Date().toISOString().slice(0, 10)}`
    return {
      filename: `bctc_${ws.taxCode}_${periodLabel}.xlsx`,
      buffer: await exportFinancialStatementsExcelBuffer({
        workspaceName: ws.name,
        workspaceTaxCode: ws.taxCode,
        periodLabel,
        report,
        trialBalance
      })
    }
  }

  getCashOrBankBook(
    workspaceId: string,
    kind: "cash_s07" | "bank_s08",
    opts: { dateFrom?: string; dateTo?: string } = {}
  ) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    const isHkd = ws?.accountingRegime === "HKD_2026"
    const accountPrefix = isHkd
      ? kind === "cash_s07"
        ? "S4-TM"
        : "S4-NH"
      : kind === "cash_s07"
        ? "111"
        : "112"
    if (!ws) {
      return {
        kind,
        accountPrefix,
        openingBalance: 0,
        rows: [] as AccountLedgerRow[],
        totalDebit: 0,
        totalCredit: 0,
        closingBalance: 0
      }
    }

    let openingBalance = 0
    for (const ob of this.listOpeningBalances(workspaceId)) {
      if (ob.accountCode === accountPrefix || ob.accountCode.startsWith(accountPrefix)) {
        openingBalance += ob.openingDebit - ob.openingCredit
      }
    }

    const likePattern = `${accountPrefix}%`
    const rawLines = this.sqlite
      .prepare(
        `SELECT je.id AS entryId, je.voucher_no AS voucherNo, je.voucher_date AS voucherDate,
                COALESCE(NULLIF(jl.description, ''), je.description) AS description,
                je.transaction_id AS transactionId,
                jl.debit_account AS debitAccount, jl.credit_account AS creditAccount, jl.amount_vnd AS amountVnd
         FROM journal_lines jl
         JOIN journal_entries je ON jl.entry_id = je.id
         WHERE je.workspace_id = ? AND (jl.debit_account LIKE ? OR jl.credit_account LIKE ?)
         ORDER BY je.voucher_date ASC, je.voucher_no ASC`
      )
      .all(workspaceId, likePattern, likePattern) as Array<{
        entryId: string
        voucherNo: string
        voucherDate: string
        description: string
        transactionId: string | null
        debitAccount: string
        creditAccount: string
        amountVnd: number
      }>

    const rows: AccountLedgerRow[] = []
    let running = openingBalance
    let totalDebit = 0
    let totalCredit = 0

    for (const ln of rawLines) {
      if (opts.dateTo && ln.voucherDate > opts.dateTo) continue
      const drMatches = ln.debitAccount === accountPrefix || ln.debitAccount.startsWith(accountPrefix)
      const crMatches = ln.creditAccount === accountPrefix || ln.creditAccount.startsWith(accountPrefix)
      const drAmt = drMatches ? Number(ln.amountVnd ?? 0) : 0
      const crAmt = crMatches ? Number(ln.amountVnd ?? 0) : 0
      if (opts.dateFrom && ln.voucherDate < opts.dateFrom) {
        openingBalance += drAmt - crAmt
        running = openingBalance
        continue
      }
      running += drAmt - crAmt
      totalDebit += drAmt
      totalCredit += crAmt
      rows.push({
        entryId: ln.entryId,
        voucherNo: ln.voucherNo,
        voucherDate: ln.voucherDate,
        description: ln.description,
        counterAccount: drMatches && !crMatches ? ln.creditAccount : crMatches && !drMatches ? ln.debitAccount : `${ln.debitAccount}/${ln.creditAccount}`,
        debitAmount: drAmt,
        creditAmount: crAmt,
        runningBalance: running,
        transactionId: ln.transactionId
      })
    }

    return {
      kind,
      accountPrefix,
      openingBalance,
      rows,
      totalDebit,
      totalCredit,
      closingBalance: openingBalance + totalDebit - totalCredit
    }
  }

  async exportCashBankBookExcel(
    workspaceId: string,
    kind: "cash_s07" | "bank_s08",
    opts: { dateFrom?: string; dateTo?: string } = {}
  ) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    const book = this.getCashOrBankBook(workspaceId, kind, opts)
    const periodLabel = `${opts.dateFrom ?? "Dau_ky"}_${opts.dateTo ?? new Date().toISOString().slice(0, 10)}`
    const prefix = kind === "cash_s07" ? "so_quy_tien_mat_S07" : "so_tien_gui_nh_S08"
    return {
      filename: `${prefix}_${ws.taxCode}_${periodLabel}.xlsx`,
      buffer: await exportCashBankBookExcelBuffer({
        kind,
        workspaceName: ws.name,
        workspaceTaxCode: ws.taxCode,
        periodLabel,
        accountPrefix: book.accountPrefix,
        openingBalance: book.openingBalance,
        closingBalance: book.closingBalance,
        rows: book.rows
      })
    }
  }

  async exportGeneralJournalExcel(
    workspaceId: string,
    opts: { dateFrom?: string; dateTo?: string } = {}
  ) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    const entries = this.listJournalEntries(workspaceId, opts)
    const lines = entries
      .slice()
      .reverse()
      .flatMap((je) =>
        je.lines.map((ln) => ({
          voucherDate: je.voucherDate,
          voucherNo: je.voucherNo,
          description: ln.description || je.description || "",
          debitAccount: ln.debitAccount,
          creditAccount: ln.creditAccount,
          amountVnd: ln.amountVnd
        }))
      )
    const periodLabel = `${opts.dateFrom ?? "Dau_ky"}_${opts.dateTo ?? new Date().toISOString().slice(0, 10)}`
    return {
      filename: `so_nhat_ky_chung_S03a_${ws.taxCode}_${periodLabel}.xlsx`,
      buffer: await exportGeneralJournalExcelBuffer({
        workspaceName: ws.name,
        workspaceTaxCode: ws.taxCode,
        periodLabel,
        lines
      })
    }
  }

  getAccountLedger(workspaceId: string, accountCode: string, opts: { dateFrom?: string; dateTo?: string } = {}) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) return { accountCode, accountName: `Tài khoản ${accountCode}`, openingBalance: 0, rows: [] as AccountLedgerRow[], totalDebit: 0, totalCredit: 0, closingBalance: 0 }
    const acc = this.listAccounts(workspaceId, ws.accountingRegime as AccountingRegime).find((a) => a.code === accountCode)
    const accountName = acc?.name ?? `Tài khoản ${accountCode}`

    let openingBalance = 0
    for (const ob of this.listOpeningBalances(workspaceId)) {
      if (ob.accountCode === accountCode) {
        openingBalance += ob.openingDebit - ob.openingCredit
      }
    }

    const rawLines = this.sqlite
      .prepare(
        `SELECT je.id AS entryId, je.voucher_no AS voucherNo, je.voucher_date AS voucherDate,
                COALESCE(NULLIF(jl.description, ''), je.description) AS description,
                je.transaction_id AS transactionId,
                jl.debit_account AS debitAccount, jl.credit_account AS creditAccount, jl.amount_vnd AS amountVnd
         FROM journal_lines jl
         JOIN journal_entries je ON jl.entry_id = je.id
         WHERE je.workspace_id = ? AND (jl.debit_account = ? OR jl.credit_account = ?)
         ORDER BY je.voucher_date ASC, je.voucher_no ASC`
      )
      .all(workspaceId, accountCode, accountCode) as Array<{
        entryId: string
        voucherNo: string
        voucherDate: string
        description: string
        transactionId: string | null
        debitAccount: string
        creditAccount: string
        amountVnd: number
      }>

    const ledgerRows: AccountLedgerRow[] = []
    let running = openingBalance
    let totalDebit = 0
    let totalCredit = 0

    for (const ln of rawLines) {
      if (opts.dateTo && ln.voucherDate > opts.dateTo) continue
      const drAmt = ln.debitAccount === accountCode ? Number(ln.amountVnd ?? 0) : 0
      const crAmt = ln.creditAccount === accountCode ? Number(ln.amountVnd ?? 0) : 0
      if (opts.dateFrom && ln.voucherDate < opts.dateFrom) {
        openingBalance += drAmt - crAmt
        running = openingBalance
        continue
      }
      running += drAmt - crAmt
      totalDebit += drAmt
      totalCredit += crAmt
      ledgerRows.push({
        entryId: ln.entryId,
        voucherNo: ln.voucherNo,
        voucherDate: ln.voucherDate,
        description: ln.description,
        counterAccount: ln.debitAccount === accountCode ? ln.creditAccount : ln.debitAccount,
        debitAmount: drAmt,
        creditAmount: crAmt,
        runningBalance: running,
        transactionId: ln.transactionId
      })
    }

    return {
      accountCode,
      accountName,
      openingBalance,
      rows: ledgerRows,
      totalDebit,
      totalCredit,
      closingBalance: openingBalance + totalDebit - totalCredit
    }
  }

  listCounterparties(workspaceId: string) {
    const cps = this.db.select().from(schema.counterparties).where(eq(schema.counterparties.workspaceId, workspaceId)).all()
    const stats = this.sqlite
      .prepare(
        `SELECT merchant_tax_code AS taxCode, COUNT(*) AS txCount, COALESCE(SUM(COALESCE(converted_total_vnd, total_amount)), 0) AS totalAmountVnd
         FROM transactions WHERE workspace_id = ? AND merchant_tax_code IS NOT NULL AND merchant_tax_code != ''
         GROUP BY merchant_tax_code`
      )
      .all(workspaceId) as Array<{ taxCode: string; txCount: number; totalAmountVnd: number }>
    const statMap = new Map(stats.map((s) => [s.taxCode, s]))
    return cps.map((cp) => {
      const s = statMap.get(cp.taxCode)
      return {
        ...cp,
        txCount: Number(s?.txCount ?? 0),
        totalAmountVnd: Number(s?.totalAmountVnd ?? 0)
      }
    })
  }

  updateCounterparty(
    workspaceId: string,
    id: string,
    patch: { defaultCategoryCode?: string | null; defaultAccountCode?: string | null; riskNotes?: string | null }
  ) {
    this.db
      .update(schema.counterparties)
      .set(patch)
      .where(and(eq(schema.counterparties.id, id), eq(schema.counterparties.workspaceId, workspaceId)))
      .run()
    return this.listCounterparties(workspaceId)
  }

  async batchRefreshCounterparties(workspaceId: string) {
    const cps = this.db
      .select()
      .from(schema.counterparties)
      .where(and(eq(schema.counterparties.workspaceId, workspaceId), eq(schema.counterparties.status, "unknown")))
      .all()
    let updated = 0
    for (const cp of cps.slice(0, 20)) {
      const res = await this.refreshCounterpartyRisk(workspaceId, cp.taxCode).catch(() => null)
      if (res?.found) updated++
    }
    return { checked: Math.min(cps.length, 20), updated }
  }

  async refreshCounterpartyRisk(workspaceId: string, taxCode: string) {
    const res = await lookupVietnamTaxCode(taxCode)
    const existing = this.db
      .select()
      .from(schema.counterparties)
      .where(and(eq(schema.counterparties.workspaceId, workspaceId), eq(schema.counterparties.taxCode, taxCode)))
      .get()
    if (existing) {
      this.db
        .update(schema.counterparties)
        .set({
          name: res.name || existing.name,
          shortName: res.shortName ?? existing.shortName,
          address: res.address ?? existing.address,
          status: res.status,
          lastCheckedAt: res.checkedAt
        })
        .where(eq(schema.counterparties.id, existing.id))
        .run()
    } else if (res.found) {
      this.db
        .insert(schema.counterparties)
        .values({
          id: randomUUID(),
          workspaceId,
          taxCode: res.taxCode,
          name: res.name || res.taxCode,
          shortName: res.shortName ?? null,
          address: res.address ?? null,
          status: res.status,
          lastCheckedAt: res.checkedAt
        })
        .run()
    }
    return res
  }

  async importBankStatementAndMatch(workspaceId: string, filename: string, buffer: Buffer, bankCode = "BANK") {
    const parsedRows = await parseBankStatementBuffer(filename, buffer)
    const insertedIds: string[] = []
    for (const r of parsedRows) {
      const id = randomUUID()
      this.db
        .insert(schema.bankStatements)
        .values({
          id,
          workspaceId,
          bankCode,
          txDate: r.txDate,
          refNo: r.refNo ?? null,
          description: r.description,
          debitAmount: r.debitAmount,
          creditAmount: r.creditAmount,
          balanceAmount: r.balanceAmount ?? null,
          matchStatus: "unmatched"
        })
        .run()
      insertedIds.push(id)
    }

    const txs = this.db.select().from(schema.transactions).where(eq(schema.transactions.workspaceId, workspaceId)).all()
    const matches = matchBankRowsToTransactions(
      parsedRows,
      txs.map((t) => ({
        id: t.id,
        merchant: t.merchant,
        merchantTaxCode: t.merchantTaxCode,
        invoiceNumber: t.invoiceNumber,
        direction: (t.direction as "input" | "output") || "input",
        totalAmount: t.convertedTotalVnd ?? t.totalAmount,
        issuedAt: t.issuedAt,
        paymentStatus: t.paymentStatus
      }))
    )

    for (const m of matches) {
      const stmtId = insertedIds[m.bankRowIndex]
      if (!stmtId) continue
      const batchJson = m.batchTransactionIds && m.batchTransactionIds.length > 1 ? JSON.stringify(m.batchTransactionIds) : null
      this.db
        .update(schema.bankStatements)
        .set({
          matchedTransactionId: m.transactionId,
          suggestedBatchTxIdsJson: batchJson,
          matchConfidence: m.confidence,
          matchStatus: "suggested"
        })
        .where(eq(schema.bankStatements.id, stmtId))
        .run()
    }

    return {
      importedCount: parsedRows.length,
      suggestedMatches: matches.length,
      statements: this.listBankStatements(workspaceId)
    }
  }

  listBankStatements(workspaceId: string) {
    const stmts = this.db
      .select()
      .from(schema.bankStatements)
      .where(eq(schema.bankStatements.workspaceId, workspaceId))
      .orderBy(desc(schema.bankStatements.txDate))
      .all()

    const matchRows = this.db
      .select()
      .from(schema.bankStatementMatches)
      .where(eq(schema.bankStatementMatches.workspaceId, workspaceId))
      .all()

    const parseSuggestedBatch = (raw: string | null | undefined): string[] => {
      if (!raw) return []
      try {
        const parsed = JSON.parse(raw) as unknown
        return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string" && x.length > 0) : []
      } catch {
        return []
      }
    }

    const txIdSet = new Set<string>()
    for (const s of stmts) {
      if (s.matchedTransactionId) txIdSet.add(s.matchedTransactionId)
      for (const bid of parseSuggestedBatch(s.suggestedBatchTxIdsJson)) txIdSet.add(bid)
    }
    for (const m of matchRows) txIdSet.add(m.transactionId)

    const matchedIds = [...txIdSet]
    const matchedMap = new Map<
      string,
      { id: string; merchant: string | null; invoiceNumber: string | null; issuedAt: string | null; totalAmount: number }
    >()
    for (let i = 0; i < matchedIds.length; i += 400) {
      const chunk = matchedIds.slice(i, i + 400)
      const txs = this.db
        .select({
          id: schema.transactions.id,
          merchant: schema.transactions.merchant,
          invoiceNumber: schema.transactions.invoiceNumber,
          issuedAt: schema.transactions.issuedAt,
          totalAmount: schema.transactions.totalAmount,
          convertedTotalVnd: schema.transactions.convertedTotalVnd
        })
        .from(schema.transactions)
        .where(inArray(schema.transactions.id, chunk))
        .all()
      for (const t of txs) {
        matchedMap.set(t.id, {
          id: t.id,
          merchant: t.merchant,
          invoiceNumber: t.invoiceNumber,
          issuedAt: t.issuedAt,
          totalAmount: t.convertedTotalVnd ?? t.totalAmount
        })
      }
    }

    const matchesByStmt = new Map<string, BankMatchItem[]>()
    for (const m of matchRows) {
      const info = matchedMap.get(m.transactionId)
      const item: BankMatchItem = {
        transactionId: m.transactionId,
        allocatedAmountVnd: m.allocatedAmountVnd,
        merchant: info?.merchant ?? null,
        invoiceNumber: info?.invoiceNumber ?? null,
        issuedAt: info?.issuedAt ?? null,
        totalAmount: info?.totalAmount ?? m.allocatedAmountVnd
      }
      const list = matchesByStmt.get(m.statementId) ?? []
      list.push(item)
      matchesByStmt.set(m.statementId, list)
    }

    return stmts.map((s) => {
      const multi = matchesByStmt.get(s.id) ?? []
      // Backfill legacy single matchedTransactionId when matchStatus === 'matched' and join table empty
      if (multi.length === 0 && s.matchStatus === "matched" && s.matchedTransactionId) {
        const info = matchedMap.get(s.matchedTransactionId)
        if (info) {
          multi.push({
            transactionId: info.id,
            allocatedAmountVnd: info.totalAmount,
            merchant: info.merchant,
            invoiceNumber: info.invoiceNumber,
            issuedAt: info.issuedAt,
            totalAmount: info.totalAmount
          })
        }
      }
      const matchedTotalVnd = multi.reduce((sum, x) => sum + (Number(x.allocatedAmountVnd) || 0), 0)
      const primaryTxId = multi[0]?.transactionId ?? s.matchedTransactionId
      const suggestedBatchIds = s.matchStatus === "suggested" ? parseSuggestedBatch(s.suggestedBatchTxIdsJson) : []
      const suggestedBatchTransactions = suggestedBatchIds
        .map((id) => matchedMap.get(id))
        .filter((x): x is NonNullable<typeof x> => Boolean(x))
      return {
        ...s,
        matchedTransactionId: primaryTxId,
        matchedTransaction: primaryTxId ? matchedMap.get(primaryTxId) ?? null : null,
        suggestedBatchTransactions: suggestedBatchTransactions.length > 1 ? suggestedBatchTransactions : undefined,
        matches: multi,
        matchedTotalVnd,
        intent: classifyBankRowIntent(s)
      }
    })
  }

  private confirmBankBatchAtomic(workspaceId: string, statementId: string, transactionIds: string[]): number {
    const uniqueIds = [...new Set(transactionIds.filter(Boolean))]
    if (uniqueIds.length === 0) return 0
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    const stmt = this.db
      .select()
      .from(schema.bankStatements)
      .where(and(eq(schema.bankStatements.id, statementId), eq(schema.bankStatements.workspaceId, workspaceId)))
      .get()
    if (!stmt || !ws) throw new Error("Không tìm thấy dòng sao kê trong workspace.")
    this.assertNotLocked(ws.lockDate, stmt.txDate)

    const txRows = this.db
      .select({
        id: schema.transactions.id,
        issuedAt: schema.transactions.issuedAt,
        totalAmount: schema.transactions.totalAmount,
        convertedTotalVnd: schema.transactions.convertedTotalVnd
      })
      .from(schema.transactions)
      .where(and(eq(schema.transactions.workspaceId, workspaceId), inArray(schema.transactions.id, uniqueIds)))
      .all()
    if (txRows.length !== uniqueIds.length) {
      throw new Error("Một số giao dịch trong gói gợi ý thanh toán gộp không còn tồn tại.")
    }
    for (const row of txRows) {
      this.assertTransactionUnlocked(workspaceId, row.id, ws.lockDate, row.issuedAt)
    }

    this.db.transaction((tx) => {
      for (const row of txRows) {
        const alloc = Math.max(0, Math.round(row.convertedTotalVnd ?? row.totalAmount))
        const existing = tx
          .select()
          .from(schema.bankStatementMatches)
          .where(
            and(
              eq(schema.bankStatementMatches.workspaceId, workspaceId),
              eq(schema.bankStatementMatches.statementId, statementId),
              eq(schema.bankStatementMatches.transactionId, row.id)
            )
          )
          .get()
        if (!existing) {
          tx.insert(schema.bankStatementMatches)
            .values({
              id: randomUUID(),
              workspaceId,
              statementId,
              transactionId: row.id,
              allocatedAmountVnd: alloc
            })
            .run()
        } else {
          tx.update(schema.bankStatementMatches)
            .set({ allocatedAmountVnd: alloc })
            .where(eq(schema.bankStatementMatches.id, existing.id))
            .run()
        }
        tx.update(schema.transactions)
          .set({ paymentStatus: "paid", updatedAt: new Date().toISOString() })
          .where(and(eq(schema.transactions.id, row.id), eq(schema.transactions.workspaceId, workspaceId)))
          .run()
      }
      this.syncBankStatementSummaryInTx(tx, workspaceId, statementId)
    })
    return txRows.length
  }

  autoConfirmHighConfidenceBankMatches(workspaceId: string, minConfidence = 0.85) {
    const threshold = Math.max(0.5, Math.min(1, Number(minConfidence) || 0.85))
    const suggested = this.db
      .select()
      .from(schema.bankStatements)
      .where(and(eq(schema.bankStatements.workspaceId, workspaceId), eq(schema.bankStatements.matchStatus, "suggested")))
      .all()

    let confirmed = 0
    let confirmedInvoices = 0
    let skippedLocked = 0
    for (const row of suggested) {
      if (!row.matchedTransactionId || (row.matchConfidence ?? 0) < threshold) continue
      let batchIds: string[] = []
      if (row.suggestedBatchTxIdsJson) {
        try {
          const parsed = JSON.parse(row.suggestedBatchTxIdsJson) as unknown
          if (Array.isArray(parsed)) batchIds = parsed.filter((x): x is string => typeof x === "string" && x.length > 0)
        } catch {
          // fallback to single match
        }
      }
      try {
        if (batchIds.length > 1) {
          confirmedInvoices += this.confirmBankBatchAtomic(workspaceId, row.id, batchIds)
        } else {
          this.addBankMatch(workspaceId, row.id, row.matchedTransactionId)
          confirmedInvoices += 1
        }
        confirmed += 1
      } catch {
        skippedLocked += 1
      }
    }
    return { confirmed, confirmedInvoices, skippedLocked, minConfidence: threshold }
  }

  async exportBankReconciliationExcel(workspaceId: string) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    const stmts = this.listBankStatements(workspaceId)
    return {
      filename: `doi_chieu_sao_ke_${ws.taxCode}_${new Date().toISOString().slice(0, 10)}.xlsx`,
      buffer: await exportBankReconciliationExcelBuffer({
        workspaceName: ws.name,
        workspaceTaxCode: ws.taxCode,
        rows: stmts.map((s) => ({
          bankCode: s.bankCode,
          txDate: s.txDate,
          description: s.description,
          debitAmount: s.debitAmount,
          creditAmount: s.creditAmount,
          matchStatus: s.matchStatus,
          matchedInvoiceSummary:
            s.matches.length > 0
              ? s.matches.map((m) => `${m.invoiceNumber ? `HĐ ${m.invoiceNumber}` : ""} ${m.merchant ?? ""}`.trim()).join("; ")
              : s.matchedTransaction
                ? `${s.matchedTransaction.invoiceNumber ? `HĐ ${s.matchedTransaction.invoiceNumber}` : ""} ${s.matchedTransaction.merchant ?? ""}`.trim()
                : "",
          matchedTotalVnd: s.matchedTotalVnd
        }))
      })
    }
  }

  private syncBankStatementSummaryInTx(
    tx: Parameters<Parameters<TTaxDb["transaction"]>[0]>[0],
    workspaceId: string,
    statementId: string
  ) {
    const remaining = tx
      .select()
      .from(schema.bankStatementMatches)
      .where(and(eq(schema.bankStatementMatches.workspaceId, workspaceId), eq(schema.bankStatementMatches.statementId, statementId)))
      .all()
    if (remaining.length === 0) {
      tx.update(schema.bankStatements)
        .set({ matchedTransactionId: null, suggestedBatchTxIdsJson: null, matchStatus: "unmatched", matchConfidence: null })
        .where(and(eq(schema.bankStatements.id, statementId), eq(schema.bankStatements.workspaceId, workspaceId)))
        .run()
    } else {
      tx.update(schema.bankStatements)
        .set({ matchedTransactionId: remaining[0]!.transactionId, suggestedBatchTxIdsJson: null, matchStatus: "matched", matchConfidence: 1 })
        .where(and(eq(schema.bankStatements.id, statementId), eq(schema.bankStatements.workspaceId, workspaceId)))
        .run()
    }
  }

  addBankMatch(workspaceId: string, statementId: string, transactionId: string, allocatedAmountVnd?: number) {
    const txRow = this.db
      .select({ id: schema.transactions.id, issuedAt: schema.transactions.issuedAt, totalAmount: schema.transactions.totalAmount, convertedTotalVnd: schema.transactions.convertedTotalVnd })
      .from(schema.transactions)
      .where(and(eq(schema.transactions.id, transactionId), eq(schema.transactions.workspaceId, workspaceId)))
      .get()
    if (!txRow) throw new Error("Không tìm thấy giao dịch để đối chiếu.")
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    const stmt = this.db.select().from(schema.bankStatements).where(and(eq(schema.bankStatements.id, statementId), eq(schema.bankStatements.workspaceId, workspaceId))).get()
    if (!stmt || !ws) throw new Error("Không tìm thấy dòng sao kê trong workspace.")
    this.assertNotLocked(ws.lockDate, stmt.txDate)
    this.assertTransactionUnlocked(workspaceId, txRow.id, ws.lockDate, txRow.issuedAt)
    const alloc = Math.max(0, Math.round(allocatedAmountVnd ?? (txRow.convertedTotalVnd ?? txRow.totalAmount)))

    this.db.transaction((tx) => {
      const existing = tx
        .select()
        .from(schema.bankStatementMatches)
        .where(
          and(
            eq(schema.bankStatementMatches.workspaceId, workspaceId),
            eq(schema.bankStatementMatches.statementId, statementId),
            eq(schema.bankStatementMatches.transactionId, transactionId)
          )
        )
        .get()
      if (!existing) {
        tx.insert(schema.bankStatementMatches)
          .values({
            id: randomUUID(),
            workspaceId,
            statementId,
            transactionId,
            allocatedAmountVnd: alloc
          })
          .run()
      } else {
        tx.update(schema.bankStatementMatches)
          .set({ allocatedAmountVnd: alloc })
          .where(eq(schema.bankStatementMatches.id, existing.id))
          .run()
      }
      this.syncBankStatementSummaryInTx(tx, workspaceId, statementId)
      tx.update(schema.transactions)
        .set({ paymentStatus: "paid", updatedAt: new Date().toISOString() })
        .where(and(eq(schema.transactions.id, transactionId), eq(schema.transactions.workspaceId, workspaceId)))
        .run()
    })
  }

  removeBankMatch(workspaceId: string, statementId: string, transactionId?: string) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    const stmt = this.db.select().from(schema.bankStatements).where(and(eq(schema.bankStatements.id, statementId), eq(schema.bankStatements.workspaceId, workspaceId))).get()
    if (!stmt || !ws) throw new Error("Không tìm thấy dòng sao kê trong workspace.")
    this.assertNotLocked(ws.lockDate, stmt.txDate)
    const matches = this.db.select({ id: schema.transactions.id, issuedAt: schema.transactions.issuedAt }).from(schema.bankStatementMatches)
      .innerJoin(schema.transactions, eq(schema.bankStatementMatches.transactionId, schema.transactions.id))
      .where(and(eq(schema.bankStatementMatches.workspaceId, workspaceId), eq(schema.bankStatementMatches.statementId, statementId))).all()
    for (const match of matches) this.assertTransactionUnlocked(workspaceId, match.id, ws.lockDate, match.issuedAt)
    this.db.transaction((tx) => {
      if (transactionId) {
        tx.delete(schema.bankStatementMatches)
          .where(
            and(
              eq(schema.bankStatementMatches.workspaceId, workspaceId),
              eq(schema.bankStatementMatches.statementId, statementId),
              eq(schema.bankStatementMatches.transactionId, transactionId)
            )
          )
          .run()
      } else {
        tx.delete(schema.bankStatementMatches)
          .where(and(eq(schema.bankStatementMatches.workspaceId, workspaceId), eq(schema.bankStatementMatches.statementId, statementId)))
          .run()
      }
      this.syncBankStatementSummaryInTx(tx, workspaceId, statementId)
    })
  }

  confirmBankMatch(workspaceId: string, statementId: string, transactionId: string) {
    const stmt = this.db
      .select()
      .from(schema.bankStatements)
      .where(and(eq(schema.bankStatements.id, statementId), eq(schema.bankStatements.workspaceId, workspaceId)))
      .get()
    if (stmt && stmt.matchStatus === "suggested" && stmt.suggestedBatchTxIdsJson) {
      try {
        const parsed = JSON.parse(stmt.suggestedBatchTxIdsJson) as unknown
        if (Array.isArray(parsed)) {
          const batchIds = parsed.filter((x): x is string => typeof x === "string" && x.length > 0)
          if (batchIds.length > 1 && (!transactionId || batchIds.includes(transactionId))) {
            this.confirmBankBatchAtomic(workspaceId, statementId, batchIds)
            return
          }
        }
      } catch {
        // fallback to single match
      }
    }
    this.addBankMatch(workspaceId, statementId, transactionId)
  }

  unmatchBankStatement(workspaceId: string, statementId: string) {
    this.removeBankMatch(workspaceId, statementId)
  }

  async quickPostBankStatement(
    workspaceId: string,
    statementId: string,
    input: { kind: "bank_fee" | "interest" | "cash_transfer" | "custom"; name?: string; categoryCode?: string; counterAccountCode?: string }
  ) {
    const stmt = this.db
      .select()
      .from(schema.bankStatements)
      .where(and(eq(schema.bankStatements.id, statementId), eq(schema.bankStatements.workspaceId, workspaceId)))
      .get()
    if (!stmt) throw new Error("Không tìm thấy dòng sao kê.")

    const isDebit = stmt.debitAmount > 0
    const amt = Math.max(stmt.debitAmount, stmt.creditAmount)
    const defaultName =
      input.name?.trim() ||
      (input.kind === "bank_fee"
        ? `Phí dịch vụ ngân hàng ${stmt.bankCode}`
        : input.kind === "interest"
          ? `Lãi tiền gửi ngân hàng ${stmt.bankCode}`
          : input.kind === "cash_transfer"
            ? isDebit
              ? `Rút tiền gửi nhập quỹ tiền mặt (${stmt.bankCode})`
              : `Nộp tiền mặt vào TK ngân hàng (${stmt.bankCode})`
            : stmt.description.slice(0, 80))
    const categoryCode =
      input.categoryCode || (input.kind === "bank_fee" ? "fees" : input.kind === "interest" ? "other" : "other")

    const tx = await this.createManualTransaction(workspaceId, {
      name: defaultName,
      merchant: `Ngân hàng ${stmt.bankCode}`,
      direction: isDebit ? "input" : "output",
      preTaxAmount: amt,
      vatAmount: 0,
      totalAmount: amt,
      categoryCode,
      issuedAt: stmt.txDate,
      paymentMethod: "Chuyển khoản",
      paymentStatus: "paid",
      note: stmt.description
    })

    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    const entry = this.db
      .select()
      .from(schema.journalEntries)
      .where(and(eq(schema.journalEntries.workspaceId, workspaceId), eq(schema.journalEntries.transactionId, tx.id)))
      .get()

    if (entry && ws && ws.accountingRegime !== "HKD_2026") {
      if (input.kind === "interest") {
        this.db.update(schema.journalLines).set({ creditAccount: "515" }).where(eq(schema.journalLines.entryId, entry.id)).run()
      } else if (input.kind === "cash_transfer") {
        if (isDebit) {
          this.db.update(schema.journalLines).set({ debitAccount: "1111", creditAccount: "1121" }).where(eq(schema.journalLines.entryId, entry.id)).run()
        } else {
          this.db.update(schema.journalLines).set({ debitAccount: "1121", creditAccount: "1111" }).where(eq(schema.journalLines.entryId, entry.id)).run()
        }
      } else if (input.kind === "custom" && input.counterAccountCode?.trim()) {
        const counter = input.counterAccountCode.trim()
        if (isDebit) {
          this.db.update(schema.journalLines).set({ debitAccount: counter, creditAccount: "1121" }).where(eq(schema.journalLines.entryId, entry.id)).run()
        } else {
          this.db.update(schema.journalLines).set({ debitAccount: "1121", creditAccount: counter }).where(eq(schema.journalLines.entryId, entry.id)).run()
        }
      }
    }

    this.addBankMatch(workspaceId, statementId, tx.id, amt)
    return tx
  }

  getAppData<T = Record<string, unknown>>(workspaceId: string, app: string): T {
    const row = this.db
      .select()
      .from(schema.appData)
      .where(and(eq(schema.appData.workspaceId, workspaceId), eq(schema.appData.app, app)))
      .get()
    if (!row) return {} as T
    try {
      return JSON.parse(row.dataJson) as T
    } catch {
      return {} as T
    }
  }

  saveAppData(workspaceId: string, app: string, data: unknown) {
    const dataJson = JSON.stringify(data)
    const existing = this.db
      .select()
      .from(schema.appData)
      .where(and(eq(schema.appData.workspaceId, workspaceId), eq(schema.appData.app, app)))
      .get()
    if (existing) {
      this.db.update(schema.appData).set({ dataJson }).where(eq(schema.appData.id, existing.id)).run()
    } else {
      this.db.insert(schema.appData).values({ id: randomUUID(), workspaceId, app, dataJson }).run()
    }
    return data
  }

  async syncEmailNow(
    workspaceId: string,
    serverId: string,
    decryptFn: (enc: string) => string
  ) {
    const data = this.getAppData<{ servers?: Array<{
      id: string
      host: string
      port: number
      secure: boolean
      username: string
      encryptedPassword: string
      folder?: string
      allowedExtensions?: string[]
      lastProcessedUid?: number
      lastSyncedAt?: string
      status?: string
      errorMessage?: string | null
    }> }>(workspaceId, "email")

    const servers = data.servers ?? []
    const srv = servers.find((s) => s.id === serverId)
    if (!srv) throw new Error("Không tìm thấy cấu hình máy chủ Email.")

    try {
      const password = decryptFn(srv.encryptedPassword)
      const res = await syncEmailAttachments({
        host: srv.host,
        port: srv.port,
        secure: srv.secure,
        username: srv.username,
        password,
        folder: srv.folder || "INBOX",
        lastProcessedUid: srv.lastProcessedUid ?? 0,
        allowedExtensions: srv.allowedExtensions
      })

      let imported = 0
      if (res.attachments.length > 0) {
        const ing = await this.ingestFiles(
          workspaceId,
          res.attachments.map((a) => ({ filename: a.filename, mimetype: a.mimetype, buffer: a.buffer })),
          "email"
        )
        imported = ing.createdFiles.length
      }

      srv.lastProcessedUid = res.maxUid
      srv.lastSyncedAt = new Date().toISOString()
      srv.status = "connected"
      srv.errorMessage = null
      this.saveAppData(workspaceId, "email", { servers })
      return { imported, maxUid: res.maxUid }
    } catch (err) {
      srv.status = "error"
      srv.errorMessage = err instanceof Error ? err.message : String(err)
      this.saveAppData(workspaceId, "email", { servers })
      throw err
    }
  }

  private buildExportRows(workspaceId: string, filters: TransactionFilterParams = {}, includeAttachments = false): ExportInvoiceRow[] {
    const firstPage = this.listTransactions(workspaceId, { ...filters, offset: 0, limit: 10000 })
    const rows = firstPage.rows
    while (rows.length < firstPage.total) {
      const page = this.listTransactions(workspaceId, { ...filters, offset: rows.length, limit: 10000 })
      if (!page.rows.length) throw new Error("Dữ liệu thay đổi khi xuất; vui lòng xuất lại.")
      rows.push(...page.rows)
    }
    const fileMap = new Map(includeAttachments ? this.db.select().from(schema.files).where(eq(schema.files.workspaceId, workspaceId)).all().map((f) => [f.id, f]) : [])
    const cats = new Map(this.listCategories(workspaceId).map((c) => [c.code, c]))
    const projs = new Map(this.listProjects(workspaceId).map((p) => [p.code, p]))
    const entries = this.listJournalEntries(workspaceId)
    const entryByTx = new Map(entries.map((e) => [e.transactionId, e]))

    return rows.map((rawTx) => {
      const tx = rawTx as typeof schema.transactions.$inferSelect
      const je = entryByTx.get(tx.id)
      const firstLine = je?.lines?.[0]
      const taxLine = je?.lines?.find((l) => l.debitAccount.startsWith("133") || l.creditAccount.startsWith("3331"))
      const fileIds = JSON.parse(tx.filesJson || "[]") as string[]
      const attachments: Array<{ filename: string; buffer: Buffer }> = []
      for (const fid of includeAttachments ? fileIds : []) {
        const f = fileMap.get(fid)
        if (f && this.vault.exists(f.relativePath)) {
          attachments.push({ filename: f.filename, buffer: this.vault.readFile(f.relativePath) })
        }
      }

      return {
        id: tx.id,
        direction: (tx.direction as "input" | "output") || "input",
        templateCode: tx.invoiceSymbol?.slice(0, 1) || "1",
        symbol: tx.invoiceSymbol && tx.invoiceSymbol.length > 6 ? tx.invoiceSymbol.slice(1) : tx.invoiceSymbol,
        invoiceNumber: tx.invoiceNumber,
        issuedAt: tx.issuedAt,
        merchant: tx.merchant,
        merchantTaxCode: tx.merchantTaxCode,
        name: tx.name,
        description: tx.description,
        preTaxAmount: tx.preTaxAmount,
        vatRate: tx.vatRateCode,
        vatAmount: tx.vatAmount,
        totalAmount: tx.totalAmount,
        currencyCode: tx.currencyCode,
        convertedTotalVnd: tx.convertedTotalVnd,
        categoryCode: tx.categoryCode,
        categoryName: cats.get(tx.categoryCode ?? "")?.name ?? tx.categoryCode,
        projectCode: tx.projectCode,
        projectName: projs.get(tx.projectCode ?? "")?.name ?? tx.projectCode,
        debitAccount: firstLine?.debitAccount ?? null,
        creditAccount: firstLine?.creditAccount ?? null,
        taxAccount: taxLine ? (tx.direction === "input" ? taxLine.debitAccount : taxLine.creditAccount) : null,
        note: tx.note,
        extra: tx.extraJson ? (JSON.parse(tx.extraJson) as Record<string, unknown>) : null,
        attachments
      }
    })
  }

  async exportReport(
    workspaceId: string,
    kind: "htkk_in" | "htkk_out" | "misa_in" | "misa_out" | "fast_bravo" | "csv" | "zip",
    filters: TransactionFilterParams = {}
  ) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    const rows = this.buildExportRows(workspaceId, filters, kind === "zip")
    const period = `${filters.dateFrom ?? "all"}_${filters.dateTo ?? "now"}`

    switch (kind) {
      case "htkk_in":
        return {
          filename: `bang_ke_mua_vao_htkk_${period}.xlsx`,
          buffer: await exportHtkkExcelBuffer({ workspaceName: ws.name, workspaceTaxCode: ws.taxCode, periodLabel: period, direction: "input", rows })
        }
      case "htkk_out":
        return {
          filename: `bang_ke_ban_ra_htkk_${period}.xlsx`,
          buffer: await exportHtkkExcelBuffer({ workspaceName: ws.name, workspaceTaxCode: ws.taxCode, periodLabel: period, direction: "output", rows })
        }
      case "misa_in":
        return {
          filename: `misa_import_mua_hang_${period}.xlsx`,
          buffer: await exportMisaImportExcelBuffer({ direction: "input", rows })
        }
      case "misa_out":
        return {
          filename: `misa_import_ban_hang_${period}.xlsx`,
          buffer: await exportMisaImportExcelBuffer({ direction: "output", rows })
        }
      case "fast_bravo":
        return {
          filename: `fast_bravo_chung_tu_${period}.xlsx`,
          buffer: await exportFastBravoExcelBuffer(rows)
        }
      case "csv":
      case "zip": {
        const fieldsList = this.listFields(workspaceId).map((f) => ({ code: f.code, name: f.name, isExtra: f.isExtra }))
        return exportTransactionsCsvAndZip({
          rows,
          fields: fieldsList,
          includeAttachments: kind === "zip"
        })
      }
    }
  }

  async exportAccountLedgerExcel(workspaceId: string, accountCode: string, opts: { dateFrom?: string; dateTo?: string } = {}) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    const ledger = this.getAccountLedger(workspaceId, accountCode, opts)
    return {
      filename: `so_chi_tiet_tk_${accountCode}.xlsx`,
      buffer: await exportAccountLedgerExcelBuffer({
        workspaceName: ws.name,
        workspaceTaxCode: ws.taxCode,
        accountCode: ledger.accountCode,
        accountName: ledger.accountName,
        openingBalance: ledger.openingBalance,
        closingBalance: ledger.closingBalance,
        rows: ledger.rows
      })
    }
  }

  async exportHkdBookExcel(workspaceId: string, sectorCode: HkdTaxSectorCode, filters: TransactionFilterParams = {}) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    const sec = HKD_TAX_SECTORS.find((s) => s.code === sectorCode) ?? HKD_TAX_SECTORS[0]!
    const rows = this.buildExportRows(workspaceId, filters)
    const declaration = this.getHkdDeclaration01Cnkd(workspaceId, {
      dateFrom: filters.dateFrom,
      dateTo: filters.dateTo,
      primarySector: sectorCode
    })
    return {
      filename: `so_hkd_s1_s2_01cnkd_${sectorCode}.xlsx`,
      buffer: await exportHkdBookExcelBuffer({
        workspaceName: ws.name,
        workspaceTaxCode: ws.taxCode,
        sectorLabel: sec.label,
        rows,
        declaration
      })
    }
  }

  async exportBatchXmlExcel(
    items: Array<{ filename: string; status: string; parsed?: ParsedEInvoice; signature?: XmlSignatureVerification; issueSummary?: string }>
  ) {
    return {
      filename: `ket_qua_quet_xml_${new Date().toISOString().slice(0, 10)}.xlsx`,
      buffer: await exportBatchXmlExcelBuffer({ items })
    }
  }

  async previewTabularImport(filename: string, buffer: Buffer) {
    return parseTabularBuffer(filename, buffer)
  }

  async commitTabularImport(
    workspaceId: string,
    headers: string[],
    rows: string[][],
    mapping: Record<string, string>,
    direction: "input" | "output" = "input"
  ) {
    const parsed = applyColumnMapping(headers, rows, mapping, direction)
    let imported = 0
    for (const r of parsed) {
      let categoryCode = "other"
      if (r.categoryName) {
        const existingCat = this.db
          .select()
          .from(schema.categories)
          .where(and(eq(schema.categories.workspaceId, workspaceId), eq(schema.categories.name, r.categoryName)))
          .get()
        if (existingCat) categoryCode = existingCat.code
        else {
          const code = r.categoryName.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 32) || "imported"
          this.upsertCategory(workspaceId, { code, name: r.categoryName, color: "#38BDF8" })
          categoryCode = code
        }
      }

      let projectCode = "general"
      if (r.projectName) {
        const existingProj = this.db
          .select()
          .from(schema.projects)
          .where(and(eq(schema.projects.workspaceId, workspaceId), eq(schema.projects.name, r.projectName)))
          .get()
        if (existingProj) projectCode = existingProj.code
        else {
          const code = r.projectName.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 32) || "imported"
          this.upsertProject(workspaceId, { code, name: r.projectName, color: "#A78BFA" })
          projectCode = code
        }
      }

      await this.createManualTransaction(workspaceId, {
        name: r.name,
        merchant: r.merchant,
        merchantTaxCode: r.merchantTaxCode,
        direction: r.direction,
        preTaxAmount: r.preTaxAmount,
        vatAmount: r.vatAmount,
        totalAmount: r.totalAmount,
        currencyCode: r.currencyCode,
        categoryCode,
        projectCode,
        issuedAt: r.issuedAt,
        note: r.note
      })
      imported++
    }
    return { imported }
  }

  async renderOutgoingInvoice(data: OutgoingInvoiceTemplateData) {
    return renderOutgoingInvoiceHtml(data)
  }

  async exportBackup(workspaceId: string) {
    return exportWorkspaceBackupZip(this.db, this.vault, workspaceId)
  }

  async restoreBackup(zipBuffer: Buffer) {
    return restoreWorkspaceBackupZip(this.db, this.vault, zipBuffer)
  }

  // =========================================================================
  // ROUND 4: AI TAX AUDIT, CASHFLOW FORECAST, AR/AP AGING, FIXED ASSETS,
  // SMART RULES, PERSISTENT AI COPILOT & EXTERNAL MCP REGISTRY
  // =========================================================================

  runTaxAudit(workspaceId: string): TaxAuditReport {
    const txs = this.db
      .select({
        id: schema.transactions.id,
        name: schema.transactions.name,
        description: schema.transactions.description,
        merchant: schema.transactions.merchant,
        merchantTaxCode: schema.transactions.merchantTaxCode,
        direction: schema.transactions.direction,
        preTaxAmount: schema.transactions.preTaxAmount,
        vatAmount: schema.transactions.vatAmount,
        totalAmount: schema.transactions.totalAmount,
        convertedTotalVnd: schema.transactions.convertedTotalVnd,
        currencyCode: schema.transactions.currencyCode,
        vatRateCode: schema.transactions.vatRateCode,
        invoiceSymbol: schema.transactions.invoiceSymbol,
        invoiceNumber: schema.transactions.invoiceNumber,
        categoryCode: schema.transactions.categoryCode,
        issuedAt: schema.transactions.issuedAt,
        paymentMethod: schema.transactions.paymentMethod,
        paymentStatus: schema.transactions.paymentStatus,
        complianceStatus: schema.transactions.complianceStatus,
        complianceIssuesJson: schema.transactions.complianceIssuesJson
      })
      .from(schema.transactions)
      .where(eq(schema.transactions.workspaceId, workspaceId))
      .all()

    const cps = this.db
      .select({
        taxCode: schema.counterparties.taxCode,
        name: schema.counterparties.name,
        riskStatus: schema.counterparties.status
      })
      .from(schema.counterparties)
      .where(eq(schema.counterparties.workspaceId, workspaceId))
      .all()

    const threshold = this.getNonCashThresholdOverride(workspaceId)
    return runLedgerTaxAudit({ transactions: txs, counterparties: cps, nonCashThresholdVnd: threshold })
  }

  getCashflowAnalytics(workspaceId: string, forecastMonthsCount = 6): CashflowAnalytics {
    const dash = this.getDashboardStats(workspaceId)
    const tb = this.getTrialBalance(workspaceId)
    const currentCashVnd = tb
      .filter((r) => r.code.startsWith("111") || r.code.startsWith("112"))
      .reduce((s, r) => s + (r.closingDebit - r.closingCredit), 0)

    const txs = this.db
      .select({
        id: schema.transactions.id,
        name: schema.transactions.name,
        merchant: schema.transactions.merchant,
        merchantTaxCode: schema.transactions.merchantTaxCode,
        direction: schema.transactions.direction,
        preTaxAmount: schema.transactions.preTaxAmount,
        vatAmount: schema.transactions.vatAmount,
        totalAmount: schema.transactions.totalAmount,
        convertedTotalVnd: schema.transactions.convertedTotalVnd,
        categoryCode: schema.transactions.categoryCode,
        issuedAt: schema.transactions.issuedAt
      })
      .from(schema.transactions)
      .where(eq(schema.transactions.workspaceId, workspaceId))
      .all()

    return computeCashflowAnalytics({
      currentCashVnd,
      monthlySeries: dash.monthlySeries,
      transactions: txs,
      forecastMonthsCount
    })
  }

  getArApAging(workspaceId: string, asOfDate?: string): ArApAgingReport {
    const txs = this.db
      .select({
        id: schema.transactions.id,
        name: schema.transactions.name,
        merchant: schema.transactions.merchant,
        merchantTaxCode: schema.transactions.merchantTaxCode,
        direction: schema.transactions.direction,
        preTaxAmount: schema.transactions.preTaxAmount,
        vatAmount: schema.transactions.vatAmount,
        totalAmount: schema.transactions.totalAmount,
        convertedTotalVnd: schema.transactions.convertedTotalVnd,
        issuedAt: schema.transactions.issuedAt,
        paymentStatus: schema.transactions.paymentStatus
      })
      .from(schema.transactions)
      .where(eq(schema.transactions.workspaceId, workspaceId))
      .all()
    return computeArApAging({ transactions: txs, asOfDate })
  }

  async exportArApAgingExcel(workspaceId: string, asOfDate?: string) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    const report = this.getArApAging(workspaceId, asOfDate)
    return {
      filename: `cong_no_ar_ap_${report.asOfDate}.xlsx`,
      buffer: await exportArApAgingExcelBuffer({
        workspaceName: ws.name,
        workspaceTaxCode: ws.taxCode,
        report
      })
    }
  }

  listSmartRules(workspaceId: string): SmartRuleDTO[] {
    return this.db
      .select()
      .from(schema.smartRules)
      .where(eq(schema.smartRules.workspaceId, workspaceId))
      .orderBy(asc(schema.smartRules.priority), desc(schema.smartRules.createdAt))
      .all()
      .map((r) => ({
        id: r.id,
        workspaceId: r.workspaceId,
        name: r.name,
        priority: r.priority,
        enabled: Boolean(r.enabled),
        matchField: r.matchField as SmartRuleDTO["matchField"],
        matchType: r.matchType as SmartRuleDTO["matchType"],
        pattern: r.pattern,
        direction: r.direction as SmartRuleDTO["direction"],
        assignCategoryCode: r.assignCategoryCode,
        assignDebitAccount: r.assignDebitAccount,
        assignCreditAccount: r.assignCreditAccount,
        assignProjectCode: r.assignProjectCode,
        taxDeductible: r.taxDeductible,
        hitCount: r.hitCount,
        createdAt: r.createdAt
      }))
  }

  upsertSmartRule(
    workspaceId: string,
    input: {
      id?: string
      name: string
      priority?: number
      enabled?: boolean
      matchField?: SmartRuleDTO["matchField"]
      matchType?: SmartRuleDTO["matchType"]
      pattern: string
      direction?: SmartRuleDTO["direction"]
      assignCategoryCode?: string | null
      assignDebitAccount?: string | null
      assignCreditAccount?: string | null
      assignProjectCode?: string | null
      taxDeductible?: boolean | null
    }
  ): SmartRuleDTO {
    if (!input.name.trim() || !input.pattern.trim()) {
      throw new Error("Tên quy tắc và từ khóa khớp không được để trống.")
    }
    const id = input.id || randomUUID()
    const existing = this.db
      .select()
      .from(schema.smartRules)
      .where(and(eq(schema.smartRules.id, id), eq(schema.smartRules.workspaceId, workspaceId)))
      .get()

    const payload = {
      name: input.name.trim(),
      priority: Number.isFinite(input.priority) ? Number(input.priority) : 100,
      enabled: input.enabled ?? true,
      matchField: input.matchField ?? "any",
      matchType: input.matchType ?? "contains",
      pattern: input.pattern.trim(),
      direction: input.direction ?? "all",
      assignCategoryCode: input.assignCategoryCode || null,
      assignDebitAccount: input.assignDebitAccount || null,
      assignCreditAccount: input.assignCreditAccount || null,
      assignProjectCode: input.assignProjectCode || null,
      taxDeductible: input.taxDeductible ?? null
    }

    if (existing) {
      this.db.update(schema.smartRules).set(payload).where(eq(schema.smartRules.id, id)).run()
    } else {
      this.db
        .insert(schema.smartRules)
        .values({ id, workspaceId, ...payload })
        .run()
    }
    return this.listSmartRules(workspaceId).find((r) => r.id === id)!
  }

  deleteSmartRule(workspaceId: string, id: string): boolean {
    this.db
      .delete(schema.smartRules)
      .where(and(eq(schema.smartRules.id, id), eq(schema.smartRules.workspaceId, workspaceId)))
      .run()
    return true
  }

  proposeSmartRules(workspaceId: string) {
    const rules = this.listSmartRules(workspaceId)
    const txs = this.db
      .select({
        id: schema.transactions.id,
        name: schema.transactions.name,
        merchant: schema.transactions.merchant,
        merchantTaxCode: schema.transactions.merchantTaxCode,
        direction: schema.transactions.direction,
        preTaxAmount: schema.transactions.preTaxAmount,
        vatAmount: schema.transactions.vatAmount,
        totalAmount: schema.transactions.totalAmount,
        categoryCode: schema.transactions.categoryCode
      })
      .from(schema.transactions)
      .where(eq(schema.transactions.workspaceId, workspaceId))
      .all()
    return proposeSmartRulesFromHistory(txs, rules)
  }

  applySmartRulesToLedger(workspaceId: string): { updatedCount: number } {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) return { updatedCount: 0 }
    const rules = this.listSmartRules(workspaceId)
    if (rules.length === 0) return { updatedCount: 0 }

    const txs = this.db
      .select()
      .from(schema.transactions)
      .where(eq(schema.transactions.workspaceId, workspaceId))
      .all()

    let updatedCount = 0
    for (const tx of txs) {
      try { this.assertTransactionUnlocked(workspaceId, tx.id, ws.lockDate, tx.issuedAt) } catch { continue }
      const matched = matchSmartRule(rules, {
        direction: tx.direction,
        merchant: tx.merchant,
        merchantTaxCode: tx.merchantTaxCode,
        name: tx.name,
        description: tx.description
      })
      if (!matched) continue

      const nextCat = matched.assignCategoryCode || tx.categoryCode
      const nextProj = matched.assignProjectCode || tx.projectCode
      const changed = nextCat !== tx.categoryCode || nextProj !== tx.projectCode || Boolean(matched.assignDebitAccount)
      if (!changed) continue

      this.db.transaction((trx) => {
        trx
          .update(schema.transactions)
          .set({
            categoryCode: nextCat,
            projectCode: nextProj,
            updatedAt: new Date().toISOString()
          })
          .where(eq(schema.transactions.id, tx.id))
          .run()

        trx
          .update(schema.smartRules)
          .set({ hitCount: sql`${schema.smartRules.hitCount} + 1` })
          .where(eq(schema.smartRules.id, matched.id))
          .run()

        // Repost auto journal entry if debit account or category updated
        const autoEntries = trx
          .select({ id: schema.journalEntries.id })
          .from(schema.journalEntries)
          .where(and(eq(schema.journalEntries.transactionId, tx.id), eq(schema.journalEntries.postedBy, "auto_rule")))
          .all()
        for (const ae of autoEntries) {
          trx.delete(schema.journalEntries).where(eq(schema.journalEntries.id, ae.id)).run()
        }
        const fx = Number(tx.fxRateDecimal || "1") || 1
        this.postAutoJournalInTx(trx, {
          workspaceId,
          transactionId: tx.id,
          name: tx.name || tx.merchant || "Chứng từ",
          regime: ws.accountingRegime as AccountingRegime,
          direction: tx.direction as TransactionDirection,
          preTaxAmount: Math.round(tx.preTaxAmount * fx),
          vatAmount: Math.round(tx.vatAmount * fx),
          totalAmount: tx.convertedTotalVnd ?? tx.totalAmount,
          categoryCode: nextCat ?? undefined,
          debitAccountOverride: matched.assignDebitAccount ?? undefined,
          paymentMethod: tx.paymentMethod,
          paymentStatus: tx.paymentStatus,
          voucherDate: tx.issuedAt ?? new Date().toISOString().slice(0, 10),
          invoiceNumber: tx.invoiceNumber ?? undefined,
          merchant: tx.merchant ?? undefined,
          merchantTaxCode: tx.merchantTaxCode ?? undefined
        })
      })
      updatedCount += 1
    }
    return { updatedCount }
  }

  private mapFixedAssetRow(
    r: typeof schema.fixedAssets.$inferSelect,
    depreciatedPeriods: string[] = []
  ): FixedAssetDTO {
    const depreciable = Math.max(0, r.originalCostVnd - r.residualValueVnd)
    const monthly = r.usefulLifeMonths > 0 ? Math.round(depreciable / r.usefulLifeMonths) : 0
    const remaining = Math.max(0, r.originalCostVnd - r.accumulatedDepreciationVnd)
    return {
      id: r.id,
      workspaceId: r.workspaceId,
      code: r.code,
      name: r.name,
      assetType: r.assetType === "ccdc" ? "ccdc" : "tscd",
      purchaseDate: r.purchaseDate,
      originalCostVnd: r.originalCostVnd,
      residualValueVnd: r.residualValueVnd,
      usefulLifeMonths: r.usefulLifeMonths,
      monthlyDepreciationVnd: monthly,
      accumulatedDepreciationVnd: r.accumulatedDepreciationVnd,
      remainingValueVnd: remaining,
      assetAccount: r.assetAccount,
      depreciationAccount: r.depreciationAccount,
      expenseAccount: r.expenseAccount,
      department: r.department,
      status: r.status as FixedAssetDTO["status"],
      lastDepreciatedPeriod: r.lastDepreciatedPeriod,
      depreciatedPeriods,
      disposalDate: r.disposalDate ?? null,
      disposalProceedsVnd: r.disposalProceedsVnd ?? null,
      disposalVoucherNo: r.disposalVoucherNo ?? null,
      sourceTransactionId: r.sourceTransactionId,
      createdAt: r.createdAt
    }
  }

  listFixedAssets(workspaceId: string): FixedAssetDTO[] {
    const runRows = this.db
      .select({
        assetId: schema.fixedAssetDepreciationRuns.assetId,
        periodYm: schema.fixedAssetDepreciationRuns.periodYm
      })
      .from(schema.fixedAssetDepreciationRuns)
      .where(eq(schema.fixedAssetDepreciationRuns.workspaceId, workspaceId))
      .orderBy(asc(schema.fixedAssetDepreciationRuns.periodYm))
      .all()
    const periodsByAsset = new Map<string, string[]>()
    for (const run of runRows) {
      const list = periodsByAsset.get(run.assetId) ?? []
      list.push(run.periodYm)
      periodsByAsset.set(run.assetId, list)
    }

    return this.db
      .select()
      .from(schema.fixedAssets)
      .where(eq(schema.fixedAssets.workspaceId, workspaceId))
      .orderBy(desc(schema.fixedAssets.purchaseDate), asc(schema.fixedAssets.code))
      .all()
      .map((r) => {
        const periods = periodsByAsset.get(r.id) ?? (r.lastDepreciatedPeriod ? [r.lastDepreciatedPeriod] : [])
        return this.mapFixedAssetRow(r, periods)
      })
  }

  createFixedAsset(
    workspaceId: string,
    input: {
      code?: string
      name: string
      assetType: "tscd" | "ccdc"
      purchaseDate: string
      originalCostVnd: number
      residualValueVnd?: number
      usefulLifeMonths: number
      accumulatedDepreciationVnd?: number
      assetAccount?: string
      depreciationAccount?: string
      expenseAccount?: string
      department?: string
      sourceTransactionId?: string
    }
  ): FixedAssetDTO {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    this.assertNotLocked(ws.lockDate, input.purchaseDate || new Date().toISOString().slice(0, 10))
    if (!input.name.trim()) throw new Error("Tên tài sản / CCDC không được để trống.")
    const cost = Math.max(0, Math.round(Number(input.originalCostVnd) || 0))
    const life = Math.max(1, Math.round(Number(input.usefulLifeMonths) || 12))
    const isCcdc = input.assetType === "ccdc"
    const id = randomUUID()
    const code = input.code?.trim() || `${isCcdc ? "CCDC" : "TSCD"}-${id.slice(0, 6).toUpperCase()}`
    const residual = Math.max(0, Math.min(cost, Math.round(Number(input.residualValueVnd) || 0)))
    const accDep = Math.max(0, Math.min(cost, Math.round(Number(input.accumulatedDepreciationVnd) || 0)))
    const status = accDep >= Math.max(0, cost - residual) ? "fully_depreciated" : "active"

    this.db
      .insert(schema.fixedAssets)
      .values({
        id,
        workspaceId,
        code,
        name: input.name.trim(),
        assetType: input.assetType,
        purchaseDate: input.purchaseDate || new Date().toISOString().slice(0, 10),
        originalCostVnd: cost,
        residualValueVnd: residual,
        usefulLifeMonths: life,
        accumulatedDepreciationVnd: accDep,
        assetAccount: input.assetAccount?.trim() || (isCcdc ? "242" : "211"),
        depreciationAccount: input.depreciationAccount?.trim() || (isCcdc ? "242" : "214"),
        expenseAccount: input.expenseAccount?.trim() || (ws.accountingRegime === "TT133_2016" ? "6422" : isCcdc ? "6423" : "6424"),
        department: input.department?.trim() || null,
        status,
        sourceTransactionId: input.sourceTransactionId || null
      })
      .run()

    const row = this.db.select().from(schema.fixedAssets).where(eq(schema.fixedAssets.id, id)).get()!
    return this.mapFixedAssetRow(row)
  }

  deleteFixedAsset(workspaceId: string, id: string): boolean {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    const asset = this.db.select().from(schema.fixedAssets).where(and(eq(schema.fixedAssets.id, id), eq(schema.fixedAssets.workspaceId, workspaceId))).get()
    if (!asset) return false
    this.assertNotLocked(ws?.lockDate, asset.purchaseDate)
    const existingRun = this.db
      .select({ id: schema.fixedAssetDepreciationRuns.id })
      .from(schema.fixedAssetDepreciationRuns)
      .where(and(eq(schema.fixedAssetDepreciationRuns.assetId, id), eq(schema.fixedAssetDepreciationRuns.workspaceId, workspaceId)))
      .get()
    if (asset.lastDepreciatedPeriod || existingRun || asset.status === "disposed") {
      throw new Error("Tài sản đã trích khấu hao hoặc đã thanh lý; hãy hoàn tác kỳ khấu hao trước khi xóa.")
    }
    this.db
      .delete(schema.fixedAssets)
      .where(and(eq(schema.fixedAssets.id, id), eq(schema.fixedAssets.workspaceId, workspaceId)))
      .run()
    return true
  }

  runMonthlyDepreciation(
    workspaceId: string,
    periodYm: string
  ): { postedCount: number; totalAmountVnd: number; voucherNo?: string } {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(periodYm)) {
      throw new Error("Kỳ trích khấu hao phải theo định dạng YYYY-MM (VD: 2026-11).")
    }
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")

    const [yStr, mStr] = periodYm.split("-")
    const daysInMonth = new Date(Number(yStr), Number(mStr), 0).getDate()
    const voucherDate = `${periodYm}-${String(daysInMonth).padStart(2, "0")}`
    this.assertNotLocked(ws.lockDate, voucherDate)

    // Track depreciation runs per (asset_id, period_ym) so skipped prior months can be backfilled accurately!
    const existingPeriodRuns = this.db
      .select({ assetId: schema.fixedAssetDepreciationRuns.assetId })
      .from(schema.fixedAssetDepreciationRuns)
      .where(and(eq(schema.fixedAssetDepreciationRuns.workspaceId, workspaceId), eq(schema.fixedAssetDepreciationRuns.periodYm, periodYm)))
      .all()
    const postedAssetIdsThisPeriod = new Set(existingPeriodRuns.map((r) => r.assetId))

    const allRunRows = this.db
      .select({
        assetId: schema.fixedAssetDepreciationRuns.assetId,
        periodYm: schema.fixedAssetDepreciationRuns.periodYm
      })
      .from(schema.fixedAssetDepreciationRuns)
      .where(eq(schema.fixedAssetDepreciationRuns.workspaceId, workspaceId))
      .all()
    const assetHasAnyRunTableRow = new Set(allRunRows.map((r) => r.assetId))

    const assets = this.listFixedAssets(workspaceId).filter((a) => {
      if (a.status !== "active") return false
      if (a.remainingValueVnd <= a.residualValueVnd) return false
      if (a.purchaseDate.slice(0, 7) > periodYm) return false
      if (postedAssetIdsThisPeriod.has(a.id)) return false
      // Legacy fallback: if asset had no run-table rows yet and already matched exact lastDepreciatedPeriod
      if (!assetHasAnyRunTableRow.has(a.id) && a.lastDepreciatedPeriod === periodYm) return false
      return true
    })
    if (assets.length === 0) {
      return { postedCount: 0, totalAmountVnd: 0 }
    }

    const lines: Array<{ debitAccount: string; creditAccount: string; amountVnd: number; description: string }> = []
    const updates: Array<{
      id: string
      depAmt: number
      nextAcc: number
      nextStatus: string
      nextLastPeriod: string
      proratedDays: number
    }> = []
    let totalAmountVnd = 0

    for (const a of assets) {
      const maxDep = Math.max(0, a.originalCostVnd - a.residualValueVnd - a.accumulatedDepreciationVnd)
      // TT 45/2013/TT-BTC Art. 9 mid-month pro-rata when acquired during the exact periodYm
      let proratedDays = daysInMonth
      let targetMonthlyDep = a.monthlyDepreciationVnd
      if (a.purchaseDate.slice(0, 7) === periodYm) {
        const purchaseDay = Math.max(1, Math.min(daysInMonth, Number(a.purchaseDate.slice(8, 10)) || 1))
        proratedDays = daysInMonth - purchaseDay + 1
        if (proratedDays < daysInMonth) {
          targetMonthlyDep = Math.round((a.monthlyDepreciationVnd * proratedDays) / daysInMonth)
        }
      }
      const depAmt = Math.min(targetMonthlyDep, maxDep)
      if (depAmt <= 0) continue
      const nextAcc = a.accumulatedDepreciationVnd + depAmt
      const nextStatus = nextAcc >= a.originalCostVnd - a.residualValueVnd ? "fully_depreciated" : "active"
      const nextLastPeriod =
        !a.lastDepreciatedPeriod || periodYm > a.lastDepreciatedPeriod ? periodYm : a.lastDepreciatedPeriod
      const proRataLabel = proratedDays < daysInMonth ? ` — tỷ lệ ${proratedDays}/${daysInMonth} ngày TT 45` : ""
      lines.push({
        debitAccount: a.expenseAccount,
        creditAccount: a.depreciationAccount,
        amountVnd: depAmt,
        description: `${a.assetType === "ccdc" ? "Phân bổ CCDC" : "Khấu hao TSCĐ"} ${a.code} — ${a.name} (kỳ ${periodYm}${proRataLabel})`
      })
      updates.push({ id: a.id, depAmt, nextAcc, nextStatus, nextLastPeriod, proratedDays })
      totalAmountVnd += depAmt
    }

    if (lines.length === 0) return { postedCount: 0, totalAmountVnd: 0 }

    const voucherNo = `KH-${periodYm.replace("-", "")}-${randomUUID().slice(0, 4).toUpperCase()}`
    const entryId = randomUUID()

    this.db.transaction((trx) => {
      trx
        .insert(schema.journalEntries)
        .values({
          id: entryId,
          workspaceId,
          transactionId: null,
          voucherNo,
          voucherDate,
          description: `Trích khấu hao TSCĐ & phân bổ CCDC kỳ ${periodYm}`,
          status: "posted",
          postedBy: "depreciation_job"
        })
        .run()

      for (const ln of lines) {
        trx
          .insert(schema.journalLines)
          .values({
            id: randomUUID(),
            entryId,
            debitAccount: ln.debitAccount,
            creditAccount: ln.creditAccount,
            amountVnd: ln.amountVnd,
            description: ln.description
          })
          .run()
      }

      for (const u of updates) {
        trx
          .insert(schema.fixedAssetDepreciationRuns)
          .values({
            id: randomUUID(),
            workspaceId,
            assetId: u.id,
            periodYm,
            amountVnd: u.depAmt,
            proratedDays: u.proratedDays,
            daysInMonth,
            journalEntryId: entryId,
            voucherNo
          })
          .run()

        trx
          .update(schema.fixedAssets)
          .set({
            accumulatedDepreciationVnd: u.nextAcc,
            status: u.nextStatus,
            lastDepreciatedPeriod: u.nextLastPeriod
          })
          .where(eq(schema.fixedAssets.id, u.id))
          .run()
      }
    })

    return { postedCount: updates.length, totalAmountVnd, voucherNo }
  }

  reverseDepreciationPeriod(
    workspaceId: string,
    periodYm: string
  ): { reversedCount: number; reversedAmountVnd: number; periodYm: string } {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(periodYm)) {
      throw new Error("Kỳ hoàn tác khấu hao phải theo định dạng YYYY-MM.")
    }
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    const [yStr, mStr] = periodYm.split("-")
    const daysInMonth = new Date(Number(yStr), Number(mStr), 0).getDate()
    this.assertNotLocked(ws.lockDate, `${periodYm}-${String(daysInMonth).padStart(2, "0")}`)

    const runs = this.db
      .select()
      .from(schema.fixedAssetDepreciationRuns)
      .where(and(eq(schema.fixedAssetDepreciationRuns.workspaceId, workspaceId), eq(schema.fixedAssetDepreciationRuns.periodYm, periodYm)))
      .all()
    if (runs.length === 0) {
      return { reversedCount: 0, reversedAmountVnd: 0, periodYm }
    }

    const journalEntryIds = [...new Set(runs.map((r) => r.journalEntryId).filter((id): id is string => Boolean(id)))]
    const reversedAmountVnd = runs.reduce((s, r) => s + r.amountVnd, 0)

    this.db.transaction((trx) => {
      for (const run of runs) {
        const asset = trx
          .select()
          .from(schema.fixedAssets)
          .where(and(eq(schema.fixedAssets.id, run.assetId), eq(schema.fixedAssets.workspaceId, workspaceId)))
          .get()
        if (asset && asset.status === "disposed") {
          throw new Error(`Không thể hoàn tác khấu hao kỳ ${periodYm} vì tài sản ${asset.code} đã thanh lý.`)
        }
      }

      trx
        .delete(schema.fixedAssetDepreciationRuns)
        .where(and(eq(schema.fixedAssetDepreciationRuns.workspaceId, workspaceId), eq(schema.fixedAssetDepreciationRuns.periodYm, periodYm)))
        .run()

      if (journalEntryIds.length > 0) {
        trx
          .delete(schema.journalEntries)
          .where(and(eq(schema.journalEntries.workspaceId, workspaceId), inArray(schema.journalEntries.id, journalEntryIds)))
          .run()
      }

      for (const run of runs) {
        const asset = trx
          .select()
          .from(schema.fixedAssets)
          .where(and(eq(schema.fixedAssets.id, run.assetId), eq(schema.fixedAssets.workspaceId, workspaceId)))
          .get()
        if (!asset) continue
        const nextAcc = Math.max(0, asset.accumulatedDepreciationVnd - run.amountVnd)
        const remainingRuns = trx
          .select({ periodYm: schema.fixedAssetDepreciationRuns.periodYm })
          .from(schema.fixedAssetDepreciationRuns)
          .where(and(eq(schema.fixedAssetDepreciationRuns.assetId, run.assetId), eq(schema.fixedAssetDepreciationRuns.workspaceId, workspaceId)))
          .orderBy(desc(schema.fixedAssetDepreciationRuns.periodYm))
          .all()
        const nextLast = remainingRuns[0]?.periodYm ?? null
        const nextStatus = nextAcc >= asset.originalCostVnd - asset.residualValueVnd ? "fully_depreciated" : "active"
        trx
          .update(schema.fixedAssets)
          .set({
            accumulatedDepreciationVnd: nextAcc,
            status: nextStatus,
            lastDepreciatedPeriod: nextLast
          })
          .where(eq(schema.fixedAssets.id, asset.id))
          .run()
      }
    })

    return { reversedCount: runs.length, reversedAmountVnd, periodYm }
  }

  disposeFixedAsset(
    workspaceId: string,
    assetId: string,
    input: {
      disposalDate: string
      proceedsVnd?: number
      paymentAccount?: string
      note?: string
    }
  ): {
    asset: FixedAssetDTO
    voucherNo: string
    entryId: string
    netBookValueVnd: number
    proceedsVnd: number
    gainLossVnd: number
  } {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    const disposalDate = input.disposalDate?.trim() || new Date().toISOString().slice(0, 10)
    this.assertNotLocked(ws.lockDate, disposalDate)

    const row = this.db
      .select()
      .from(schema.fixedAssets)
      .where(and(eq(schema.fixedAssets.id, assetId), eq(schema.fixedAssets.workspaceId, workspaceId)))
      .get()
    if (!row) throw new Error("Không tìm thấy tài sản để thanh lý.")
    if (row.status === "disposed") throw new Error(`Tài sản ${row.code} đã được thanh lý trước đó.`)

    const proceedsVnd = Math.max(0, Math.round(Number(input.proceedsVnd) || 0))
    const payAcc = input.paymentAccount?.trim() || "1121"
    const accDep = Math.max(0, row.accumulatedDepreciationVnd)
    const netBookValueVnd = Math.max(0, row.originalCostVnd - accDep)
    const gainLossVnd = proceedsVnd - netBookValueVnd

    const lines: Array<{ debitAccount: string; creditAccount: string; amountVnd: number; description: string }> = []
    if (row.assetType === "ccdc") {
      if (netBookValueVnd > 0) {
        lines.push({
          debitAccount: "811",
          creditAccount: row.assetAccount || "242",
          amountVnd: netBookValueVnd,
          description: `Thanh lý / ghi giảm giá trị còn lại CCDC ${row.code} — ${row.name}`
        })
      }
    } else {
      if (accDep > 0) {
        lines.push({
          debitAccount: row.depreciationAccount || "214",
          creditAccount: row.assetAccount || "211",
          amountVnd: accDep,
          description: `Ghi giảm hao mòn lũy kế khi thanh lý TSCĐ ${row.code} — ${row.name}`
        })
      }
      if (netBookValueVnd > 0) {
        lines.push({
          debitAccount: "811",
          creditAccount: row.assetAccount || "211",
          amountVnd: netBookValueVnd,
          description: `Ghi nhận giá trị còn lại vào chi phí khác (TK 811) thanh lý TSCĐ ${row.code}`
        })
      }
    }
    if (proceedsVnd > 0) {
      lines.push({
        debitAccount: payAcc,
        creditAccount: "711",
        amountVnd: proceedsVnd,
        description: `Thu nhập khác từ thanh lý / nhượng bán ${row.code} — ${row.name}`
      })
    }

    const voucherNo = `TL-${disposalDate.replace(/-/g, "").slice(0, 6)}-${randomUUID().slice(0, 4).toUpperCase()}`
    const entryId = lines.length > 0 ? randomUUID() : ""

    this.db.transaction((trx) => {
      if (lines.length > 0) {
        trx
          .insert(schema.journalEntries)
          .values({
            id: entryId,
            workspaceId,
            transactionId: null,
            voucherNo,
            voucherDate: disposalDate,
            description: input.note?.trim() || `Thanh lý / nhượng bán tài sản ${row.code} — ${row.name}`,
            status: "posted",
            postedBy: "asset_disposal"
          })
          .run()
        for (const ln of lines) {
          trx
            .insert(schema.journalLines)
            .values({
              id: randomUUID(),
              entryId,
              debitAccount: ln.debitAccount,
              creditAccount: ln.creditAccount,
              amountVnd: ln.amountVnd,
              description: ln.description
            })
            .run()
        }
      }

      trx
        .update(schema.fixedAssets)
        .set({
          status: "disposed",
          disposalDate,
          disposalProceedsVnd: proceedsVnd,
          disposalVoucherNo: voucherNo
        })
        .where(eq(schema.fixedAssets.id, assetId))
        .run()
    })

    const updated = this.listFixedAssets(workspaceId).find((a) => a.id === assetId)!
    return { asset: updated, voucherNo, entryId, netBookValueVnd, proceedsVnd, gainLossVnd }
  }

  // ============================================================================
  // PIT Module (05/KK-TNCN & 05/QTT-TNCN)
  // ============================================================================

  listPitEmployees(workspaceId: string): PitEmployeeDTO[] {
    return this.db
      .select()
      .from(schema.pitEmployees)
      .where(eq(schema.pitEmployees.workspaceId, workspaceId))
      .orderBy(asc(schema.pitEmployees.code))
      .all()
      .map((e) => ({
        id: e.id,
        workspaceId: e.workspaceId,
        code: e.code,
        fullName: e.fullName,
        taxCode: e.taxCode,
        citizenId: e.citizenId,
        contractType: (e.contractType as PitContractType) || "labor_contract",
        dependentCount: e.dependentCount,
        baseSalaryVnd: e.baseSalaryVnd,
        active: Boolean(e.active),
        createdAt: e.createdAt
      }))
  }

  upsertPitEmployee(
    workspaceId: string,
    input: {
      id?: string
      code?: string
      fullName: string
      taxCode?: string
      citizenId?: string
      contractType?: PitContractType
      dependentCount?: number
      baseSalaryVnd?: number
      active?: boolean
    }
  ): PitEmployeeDTO {
    if (!input.fullName?.trim()) throw new Error("Họ tên nhân viên không được để trống.")
    const contractType: PitContractType =
      input.contractType === "non_contract" || input.contractType === "non_resident"
        ? input.contractType
        : "labor_contract"
    const dependentCount = Math.max(0, Math.floor(Number(input.dependentCount) || 0))
    const baseSalaryVnd = Math.max(0, Math.round(Number(input.baseSalaryVnd) || 0))

    if (input.id) {
      const existing = this.db
        .select()
        .from(schema.pitEmployees)
        .where(and(eq(schema.pitEmployees.id, input.id), eq(schema.pitEmployees.workspaceId, workspaceId)))
        .get()
      if (!existing) throw new Error("Không tìm thấy nhân viên để cập nhật.")
      this.db
        .update(schema.pitEmployees)
        .set({
          code: input.code?.trim() || existing.code,
          fullName: input.fullName.trim(),
          taxCode: input.taxCode?.trim() || null,
          citizenId: input.citizenId?.trim() || null,
          contractType,
          dependentCount,
          baseSalaryVnd,
          active: input.active ?? existing.active
        })
        .where(eq(schema.pitEmployees.id, input.id))
        .run()
      return this.listPitEmployees(workspaceId).find((e) => e.id === input.id)!
    }

    const id = randomUUID()
    const code = input.code?.trim() || `NV-${id.slice(0, 6).toUpperCase()}`
    this.db
      .insert(schema.pitEmployees)
      .values({
        id,
        workspaceId,
        code,
        fullName: input.fullName.trim(),
        taxCode: input.taxCode?.trim() || null,
        citizenId: input.citizenId?.trim() || null,
        contractType,
        dependentCount,
        baseSalaryVnd,
        active: input.active !== false
      })
      .run()
    return this.listPitEmployees(workspaceId).find((e) => e.id === id)!
  }

  deletePitEmployee(workspaceId: string, id: string): boolean {
    const existing = this.db
      .select()
      .from(schema.pitEmployees)
      .where(and(eq(schema.pitEmployees.id, id), eq(schema.pitEmployees.workspaceId, workspaceId)))
      .get()
    if (!existing) return false
    const hasPayroll = this.db
      .select({ id: schema.pitPayrollEntries.id })
      .from(schema.pitPayrollEntries)
      .where(and(eq(schema.pitPayrollEntries.employeeId, id), eq(schema.pitPayrollEntries.workspaceId, workspaceId)))
      .get()
    if (hasPayroll) {
      throw new Error("Nhân viên đã có bảng lương / khấu trừ TNCN; hãy xóa kỳ lương trước khi xóa hồ sơ.")
    }
    this.db
      .delete(schema.pitEmployees)
      .where(and(eq(schema.pitEmployees.id, id), eq(schema.pitEmployees.workspaceId, workspaceId)))
      .run()
    return true
  }

  listPitPayrollEntries(
    workspaceId: string,
    opts: { periodYm?: string; year?: number; quarter?: number } = {}
  ): PitPayrollEntryDTO[] {
    const emps = this.listPitEmployees(workspaceId)
    const empMap = new Map(emps.map((e) => [e.id, e]))
    const rows = this.db
      .select()
      .from(schema.pitPayrollEntries)
      .where(eq(schema.pitPayrollEntries.workspaceId, workspaceId))
      .orderBy(desc(schema.pitPayrollEntries.periodYm), asc(schema.pitPayrollEntries.createdAt))
      .all()

    return rows
      .filter((r) => {
        if (opts.periodYm && r.periodYm !== opts.periodYm) return false
        if (opts.year && !r.periodYm.startsWith(`${opts.year}-`)) return false
        if (opts.quarter && opts.year) {
          const m = Number(r.periodYm.slice(5, 7))
          const q = Math.ceil(m / 3)
          if (q !== opts.quarter) return false
        }
        return true
      })
      .map((r) => {
        const emp = empMap.get(r.employeeId)
        return {
          id: r.id,
          workspaceId: r.workspaceId,
          employeeId: r.employeeId,
          employeeCode: emp?.code ?? "NV",
          employeeName: emp?.fullName ?? "Nhân viên",
          employeeTaxCode: emp?.taxCode ?? null,
          employeeCitizenId: emp?.citizenId ?? null,
          contractType: emp?.contractType ?? "labor_contract",
          periodYm: r.periodYm,
          grossIncomeVnd: r.grossIncomeVnd,
          nonTaxableAllowanceVnd: r.nonTaxableAllowanceVnd,
          socialInsuranceVnd: r.socialInsuranceVnd,
          personalDeductionVnd: r.personalDeductionVnd,
          dependentCount: r.dependentCount,
          dependentDeductionVnd: r.dependentDeductionVnd,
          taxableIncomeVnd: r.taxableIncomeVnd,
          pitWithheldVnd: r.pitWithheldVnd,
          netPayVnd: r.netPayVnd,
          journalEntryId: r.journalEntryId ?? null,
          voucherNo: r.voucherNo ?? null,
          createdAt: r.createdAt
        }
      })
  }

  postPitPayrollEntry(
    workspaceId: string,
    input: {
      employeeId: string
      periodYm: string
      grossIncomeVnd: number
      nonTaxableAllowanceVnd?: number
      socialInsuranceVnd?: number
      dependentCount?: number
      hasCommitment08?: boolean
      postJournal?: boolean
    }
  ): PitPayrollEntryDTO {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(input.periodYm)) {
      throw new Error("Kỳ tính thuế TNCN phải có định dạng YYYY-MM (VD: 2026-07).")
    }
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    const emp = this.db
      .select()
      .from(schema.pitEmployees)
      .where(and(eq(schema.pitEmployees.id, input.employeeId), eq(schema.pitEmployees.workspaceId, workspaceId)))
      .get()
    if (!emp) throw new Error("Không tìm thấy nhân viên trong workspace.")

    const [yStr, mStr] = input.periodYm.split("-")
    const year = Number(yStr)
    const lastDay = new Date(year, Number(mStr), 0).getDate()
    const voucherDate = `${input.periodYm}-${String(lastDay).padStart(2, "0")}`
    this.assertNotLocked(ws.lockDate, voucherDate)

    const calc = computeMonthlyPit({
      contractType: (emp.contractType as PitContractType) || "labor_contract",
      grossIncomeVnd: input.grossIncomeVnd,
      nonTaxableAllowanceVnd: input.nonTaxableAllowanceVnd,
      socialInsuranceVnd: input.socialInsuranceVnd,
      dependentCount: input.dependentCount ?? emp.dependentCount,
      year,
      hasCommitment08: input.hasCommitment08
    })

    const id = randomUUID()
    const willPostJournal = input.postJournal !== false && calc.grossIncomeVnd > 0
    const entryId = willPostJournal ? randomUUID() : null
    const voucherNo = willPostJournal
      ? `TNCN-${input.periodYm.replace("-", "")}-${randomUUID().slice(0, 4).toUpperCase()}`
      : null
    const salaryExpenseAcc = ws.accountingRegime === "TT133_2016" ? "6422" : "6421"

    this.db.transaction((trx) => {
      if (willPostJournal && entryId && voucherNo) {
        trx
          .insert(schema.journalEntries)
          .values({
            id: entryId,
            workspaceId,
            transactionId: null,
            voucherNo,
            voucherDate,
            description: `Hạch toán lương & khấu trừ TNCN kỳ ${input.periodYm} — ${emp.fullName}`,
            status: "posted",
            postedBy: "pit_payroll"
          })
          .run()

        trx
          .insert(schema.journalLines)
          .values({
            id: randomUUID(),
            entryId,
            debitAccount: salaryExpenseAcc,
            creditAccount: "334",
            amountVnd: calc.grossIncomeVnd,
            description: `Chi phí tiền lương ${emp.fullName} (${input.periodYm})`
          })
          .run()

        if (calc.socialInsuranceVnd > 0) {
          trx
            .insert(schema.journalLines)
            .values({
              id: randomUUID(),
              entryId,
              debitAccount: "334",
              creditAccount: "3383",
              amountVnd: calc.socialInsuranceVnd,
              description: `Khấu trừ BHXH/BHYT/BHTN NLĐ ${emp.fullName}`
            })
            .run()
        }

        if (calc.pitWithheldVnd > 0) {
          trx
            .insert(schema.journalLines)
            .values({
              id: randomUUID(),
              entryId,
              debitAccount: "334",
              creditAccount: "3335",
              amountVnd: calc.pitWithheldVnd,
              description: `Khấu trừ thuế TNCN phải nộp NSNN (TK 3335) — ${emp.fullName}`
            })
            .run()
        }
      }

      trx
        .insert(schema.pitPayrollEntries)
        .values({
          id,
          workspaceId,
          employeeId: emp.id,
          periodYm: input.periodYm,
          grossIncomeVnd: calc.grossIncomeVnd,
          nonTaxableAllowanceVnd: calc.nonTaxableAllowanceVnd,
          socialInsuranceVnd: calc.socialInsuranceVnd,
          personalDeductionVnd: calc.personalDeductionVnd,
          dependentCount: calc.dependentCount,
          dependentDeductionVnd: calc.dependentDeductionVnd,
          taxableIncomeVnd: calc.taxableIncomeVnd,
          pitWithheldVnd: calc.pitWithheldVnd,
          netPayVnd: calc.netPayVnd,
          journalEntryId: entryId,
          voucherNo
        })
        .run()
    })

    return this.listPitPayrollEntries(workspaceId, { periodYm: input.periodYm }).find((e) => e.id === id)!
  }

  deletePitPayrollEntry(workspaceId: string, id: string): boolean {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    const row = this.db
      .select()
      .from(schema.pitPayrollEntries)
      .where(and(eq(schema.pitPayrollEntries.id, id), eq(schema.pitPayrollEntries.workspaceId, workspaceId)))
      .get()
    if (!row) return false
    this.assertNotLocked(ws?.lockDate, `${row.periodYm}-28`)
    this.db.transaction((trx) => {
      if (row.journalEntryId) {
        trx
          .delete(schema.journalEntries)
          .where(and(eq(schema.journalEntries.id, row.journalEntryId), eq(schema.journalEntries.workspaceId, workspaceId)))
          .run()
      }
      trx
        .delete(schema.pitPayrollEntries)
        .where(and(eq(schema.pitPayrollEntries.id, id), eq(schema.pitPayrollEntries.workspaceId, workspaceId)))
        .run()
    })
    return true
  }

  getPitDeclaration05(
    workspaceId: string,
    opts: {
      formCode?: "05/KK-TNCN" | "05/QTT-TNCN"
      taxPeriodType?: "monthly" | "quarterly" | "annual"
      year?: number
      periodNumber?: number
      periodYm?: string
    } = {}
  ): PitDeclaration05Report {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")

    const now = new Date()
    let year = opts.year ?? now.getFullYear()
    let periodNumber = opts.periodNumber
    let taxPeriodType = opts.taxPeriodType
    if (opts.periodYm && /^\d{4}-(0[1-9]|1[0-2])$/.test(opts.periodYm)) {
      year = Number(opts.periodYm.slice(0, 4))
      periodNumber = Number(opts.periodYm.slice(5, 7))
      taxPeriodType ??= "monthly"
    }
    const formCode = opts.formCode ?? (taxPeriodType === "annual" ? "05/QTT-TNCN" : "05/KK-TNCN")
    taxPeriodType ??= formCode === "05/QTT-TNCN" ? "annual" : "monthly"

    const entries =
      taxPeriodType === "annual"
        ? this.listPitPayrollEntries(workspaceId, { year })
        : taxPeriodType === "monthly"
          ? this.listPitPayrollEntries(workspaceId, {
              periodYm: `${year}-${String(periodNumber ?? now.getMonth() + 1).padStart(2, "0")}`
            })
          : this.listPitPayrollEntries(workspaceId, {
              year,
              quarter: periodNumber ?? Math.floor(now.getMonth() / 3) + 1
            })

    return computePitDeclaration05({
      workspaceName: ws.name,
      workspaceTaxCode: ws.taxCode,
      formCode,
      taxPeriodType,
      year,
      periodNumber,
      entries
    })
  }

  exportHtkk05TncnXml(
    workspaceId: string,
    opts: Parameters<TTaxService["getPitDeclaration05"]>[1] = {}
  ) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    const report = this.getPitDeclaration05(workspaceId, opts)
    const xml = renderHtkk05TncnXml(report, { address: ws.address })
    const tag = report.formCode === "05/QTT-TNCN" ? `05_QTT_TNCN_${report.year}` : `05_KK_TNCN_${report.periodLabel.replace("/", "_")}`
    return {
      filename: `${tag}_${ws.taxCode}.xml`,
      buffer: Buffer.from(xml, "utf8")
    }
  }

  // ============================================================================
  // Inventory / Stock Card Module (TK 152/156 + COGS TK 632)
  // ============================================================================

  private mapInventoryItemRow(r: typeof schema.inventoryItems.$inferSelect): InventoryItemDTO {
    return {
      id: r.id,
      workspaceId: r.workspaceId,
      sku: r.sku,
      name: r.name,
      unit: r.unit,
      accountCode: r.accountCode,
      cogsAccountCode: r.cogsAccountCode,
      costingMethod: r.costingMethod === "fifo" ? "fifo" : "weighted_average",
      quantityOnHand: r.quantityOnHand,
      averageUnitCostVnd: r.averageUnitCostVnd,
      totalValueVnd: r.totalValueVnd,
      reorderLevel: r.reorderLevel,
      createdAt: r.createdAt
    }
  }

  listInventoryItems(workspaceId: string): InventoryItemDTO[] {
    return this.db
      .select()
      .from(schema.inventoryItems)
      .where(eq(schema.inventoryItems.workspaceId, workspaceId))
      .orderBy(asc(schema.inventoryItems.sku))
      .all()
      .map((r) => this.mapInventoryItemRow(r))
  }

  upsertInventoryItem(
    workspaceId: string,
    input: {
      id?: string
      sku: string
      name: string
      unit?: string
      accountCode?: string
      cogsAccountCode?: string
      costingMethod?: InventoryCostingMethod
      reorderLevel?: number
    }
  ): InventoryItemDTO {
    const sku = input.sku?.trim()
    const name = input.name?.trim()
    if (!sku || !name) throw new Error("Mã SKU và tên vật tư / hàng hóa không được để trống.")
    const costingMethod: InventoryCostingMethod = input.costingMethod === "fifo" ? "fifo" : "weighted_average"
    const accountCode = input.accountCode?.trim() || "156"
    const cogsAccountCode = input.cogsAccountCode?.trim() || "632"
    const unit = input.unit?.trim() || "Cái"
    const reorderLevel = Math.max(0, Number(input.reorderLevel) || 0)

    if (input.id) {
      const existing = this.db
        .select()
        .from(schema.inventoryItems)
        .where(and(eq(schema.inventoryItems.id, input.id), eq(schema.inventoryItems.workspaceId, workspaceId)))
        .get()
      if (!existing) throw new Error("Không tìm thấy mã hàng tồn kho.")
      const hasMovements = Boolean(
        this.db
          .select({ id: schema.inventoryMovements.id })
          .from(schema.inventoryMovements)
          .where(and(eq(schema.inventoryMovements.itemId, existing.id), eq(schema.inventoryMovements.workspaceId, workspaceId)))
          .get()
      )
      if (hasMovements && (existing.costingMethod !== costingMethod || existing.accountCode !== accountCode)) {
        throw new Error("Không thể đổi phương pháp tính giá xuất hoặc tài khoản kho sau khi mã hàng đã phát sinh nhập/xuất.")
      }
      this.db
        .update(schema.inventoryItems)
        .set({ sku, name, unit, accountCode, cogsAccountCode, costingMethod, reorderLevel })
        .where(eq(schema.inventoryItems.id, input.id))
        .run()
      const updated = this.db.select().from(schema.inventoryItems).where(eq(schema.inventoryItems.id, input.id)).get()!
      return this.mapInventoryItemRow(updated)
    }

    const id = randomUUID()
    this.db
      .insert(schema.inventoryItems)
      .values({
        id,
        workspaceId,
        sku,
        name,
        unit,
        accountCode,
        cogsAccountCode,
        costingMethod,
        quantityOnHand: 0,
        averageUnitCostVnd: 0,
        totalValueVnd: 0,
        reorderLevel
      })
      .run()
    const row = this.db.select().from(schema.inventoryItems).where(eq(schema.inventoryItems.id, id)).get()!
    return this.mapInventoryItemRow(row)
  }

  deleteInventoryItem(workspaceId: string, id: string): boolean {
    const existing = this.db
      .select()
      .from(schema.inventoryItems)
      .where(and(eq(schema.inventoryItems.id, id), eq(schema.inventoryItems.workspaceId, workspaceId)))
      .get()
    if (!existing) return false
    const hasMv = this.db
      .select({ id: schema.inventoryMovements.id })
      .from(schema.inventoryMovements)
      .where(and(eq(schema.inventoryMovements.itemId, id), eq(schema.inventoryMovements.workspaceId, workspaceId)))
      .get()
    if (hasMv) {
      throw new Error("Mã hàng đã phát sinh thẻ kho nhập/xuất; không thể xóa trực tiếp.")
    }
    this.db
      .delete(schema.inventoryItems)
      .where(and(eq(schema.inventoryItems.id, id), eq(schema.inventoryItems.workspaceId, workspaceId)))
      .run()
    return true
  }

  recordInventoryMovement(
    workspaceId: string,
    input: {
      itemId: string
      movementType: "in" | "out" | "adjustment"
      movementDate: string
      quantity: number
      unitCostVnd?: number
      counterAccount?: string
      postJournal?: boolean
      voucherNo?: string
      transactionId?: string
      note?: string
    }
  ): { movement: InventoryMovementDTO; item: InventoryItemDTO } {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    const movementDate = input.movementDate?.trim() || new Date().toISOString().slice(0, 10)
    this.assertNotLocked(ws.lockDate, movementDate)

    const item = this.db
      .select()
      .from(schema.inventoryItems)
      .where(and(eq(schema.inventoryItems.id, input.itemId), eq(schema.inventoryItems.workspaceId, workspaceId)))
      .get()
    if (!item) throw new Error("Không tìm thấy mã hàng tồn kho.")

    if (input.transactionId) {
      const txOwner = this.db
        .select({ id: schema.transactions.id })
        .from(schema.transactions)
        .where(and(eq(schema.transactions.id, input.transactionId), eq(schema.transactions.workspaceId, workspaceId)))
        .get()
      if (!txOwner) throw new Error("Giao dịch liên kết không thuộc workspace hiện tại.")
    }

    const priorMovements = this.db
      .select()
      .from(schema.inventoryMovements)
      .where(and(eq(schema.inventoryMovements.itemId, item.id), eq(schema.inventoryMovements.workspaceId, workspaceId)))
      .orderBy(asc(schema.inventoryMovements.movementDate), asc(schema.inventoryMovements.createdAt))
      .all()

    const method: InventoryCostingMethod = item.costingMethod === "fifo" ? "fifo" : "weighted_average"
    // Insert at chronological position by movementDate (after any same-date movements) so backdated entries replay cleanly
    let insertIdx = priorMovements.length
    for (let i = 0; i < priorMovements.length; i++) {
      if (priorMovements[i]!.movementDate > movementDate) {
        insertIdx = i
        break
      }
    }
    const isBackdated = insertIdx < priorMovements.length
    if (isBackdated) {
      for (let i = insertIdx; i < priorMovements.length; i++) {
        this.assertNotLocked(ws.lockDate, priorMovements[i]!.movementDate)
      }
    }

    const chronological = [
      ...priorMovements.slice(0, insertIdx).map((m) => ({
        existing: m,
        stepInput: {
          movementType: m.movementType as "in" | "out" | "adjustment",
          quantity: m.quantity,
          unitCostVnd: m.unitCostVnd
        }
      })),
      {
        existing: null,
        stepInput: {
          movementType: input.movementType,
          quantity: Number(input.quantity),
          unitCostVnd: input.unitCostVnd !== undefined ? Math.round(Number(input.unitCostVnd)) : undefined
        }
      },
      ...priorMovements.slice(insertIdx).map((m) => ({
        existing: m,
        stepInput: {
          movementType: m.movementType as "in" | "out" | "adjustment",
          quantity: m.quantity,
          unitCostVnd: m.unitCostVnd
        }
      }))
    ]
    const replayed = replayInventoryMovements(
      method,
      chronological.map((c) => c.stepInput)
    )
    const insertedStep = replayed.steps[insertIdx]!

    const mvId = randomUUID()
    const prefix = input.movementType === "in" ? "PNK" : input.movementType === "out" ? "PXK" : "DCK"
    const voucherNo = input.voucherNo?.trim() || `${prefix}-${movementDate.replace(/-/g, "").slice(0, 6)}-${randomUUID().slice(0, 4).toUpperCase()}`

    const shouldPostOutCogs = input.movementType === "out" && input.postJournal !== false && insertedStep.totalCostVnd > 0
    const shouldPostIn =
      input.movementType === "in" &&
      input.postJournal === true &&
      Boolean(input.counterAccount?.trim()) &&
      insertedStep.totalCostVnd > 0
    const entryId = shouldPostOutCogs || shouldPostIn ? randomUUID() : null

    this.db.transaction((trx) => {
      if (shouldPostOutCogs && entryId) {
        trx
          .insert(schema.journalEntries)
          .values({
            id: entryId,
            workspaceId,
            transactionId: input.transactionId ?? null,
            voucherNo,
            voucherDate: movementDate,
            description: input.note?.trim() || `Xuất kho ghi nhận giá vốn (TK ${item.cogsAccountCode}/${item.accountCode}) — ${item.sku} ${item.name}`,
            status: "posted",
            postedBy: "inventory_cogs"
          })
          .run()
        trx
          .insert(schema.journalLines)
          .values({
            id: randomUUID(),
            entryId,
            debitAccount: item.cogsAccountCode || "632",
            creditAccount: item.accountCode || "156",
            amountVnd: insertedStep.totalCostVnd,
            description: `Giá vốn xuất kho ${insertedStep.quantity} ${item.unit} ${item.sku} (${method === "fifo" ? "FIFO" : "Bình quân gia quyền"})`
          })
          .run()
      } else if (shouldPostIn && entryId) {
        trx
          .insert(schema.journalEntries)
          .values({
            id: entryId,
            workspaceId,
            transactionId: input.transactionId ?? null,
            voucherNo,
            voucherDate: movementDate,
            description: input.note?.trim() || `Nhập kho ${item.sku} — ${item.name}`,
            status: "posted",
            postedBy: "inventory_in"
          })
          .run()
        trx
          .insert(schema.journalLines)
          .values({
            id: randomUUID(),
            entryId,
            debitAccount: item.accountCode || "156",
            creditAccount: input.counterAccount!.trim(),
            amountVnd: insertedStep.totalCostVnd,
            description: `Nhập kho ${insertedStep.quantity} ${item.unit} ${item.sku}`
          })
          .run()
      }

      trx
        .insert(schema.inventoryMovements)
        .values({
          id: mvId,
          workspaceId,
          itemId: item.id,
          movementType: input.movementType,
          movementDate,
          voucherNo,
          quantity: insertedStep.quantity,
          unitCostVnd: insertedStep.unitCostVnd,
          totalCostVnd: insertedStep.totalCostVnd,
          remainingQtyAfter: insertedStep.remainingQtyAfter,
          avgCostAfterVnd: insertedStep.avgCostAfterVnd,
          counterAccount: input.counterAccount?.trim() || (input.movementType === "out" ? item.cogsAccountCode || "632" : null),
          transactionId: input.transactionId ?? null,
          journalEntryId: entryId,
          note: input.note?.trim() || null
        })
        .run()

      // If a backdated movement shifted subsequent costs/running balances, keep subsequent rows & COGS journals synchronized
      if (isBackdated) {
        for (let i = insertIdx + 1; i < chronological.length; i++) {
          const prevRow = chronological[i]!.existing
          const nextStep = replayed.steps[i]!
          if (!prevRow) continue
          trx
            .update(schema.inventoryMovements)
            .set({
              unitCostVnd: nextStep.unitCostVnd,
              totalCostVnd: nextStep.totalCostVnd,
              remainingQtyAfter: nextStep.remainingQtyAfter,
              avgCostAfterVnd: nextStep.avgCostAfterVnd
            })
            .where(eq(schema.inventoryMovements.id, prevRow.id))
            .run()
          if (prevRow.journalEntryId && prevRow.totalCostVnd !== nextStep.totalCostVnd) {
            trx
              .update(schema.journalLines)
              .set({ amountVnd: nextStep.totalCostVnd })
              .where(eq(schema.journalLines.entryId, prevRow.journalEntryId))
              .run()
          }
        }
      }

      trx
        .update(schema.inventoryItems)
        .set({
          quantityOnHand: replayed.quantityOnHand,
          averageUnitCostVnd: replayed.averageUnitCostVnd,
          totalValueVnd: replayed.totalValueVnd
        })
        .where(eq(schema.inventoryItems.id, item.id))
        .run()
    })

    const savedItem = this.mapInventoryItemRow(
      this.db.select().from(schema.inventoryItems).where(eq(schema.inventoryItems.id, item.id)).get()!
    )
    const savedMv = this.db.select().from(schema.inventoryMovements).where(eq(schema.inventoryMovements.id, mvId)).get()!
    return {
      item: savedItem,
      movement: {
        id: savedMv.id,
        workspaceId: savedMv.workspaceId,
        itemId: savedMv.itemId,
        itemSku: savedItem.sku,
        itemName: savedItem.name,
        movementType: savedMv.movementType as InventoryMovementDTO["movementType"],
        movementDate: savedMv.movementDate,
        voucherNo: savedMv.voucherNo,
        quantity: savedMv.quantity,
        unitCostVnd: savedMv.unitCostVnd,
        totalCostVnd: savedMv.totalCostVnd,
        remainingQtyAfter: savedMv.remainingQtyAfter,
        avgCostAfterVnd: savedMv.avgCostAfterVnd,
        counterAccount: savedMv.counterAccount,
        transactionId: savedMv.transactionId,
        journalEntryId: savedMv.journalEntryId,
        note: savedMv.note,
        createdAt: savedMv.createdAt
      }
    }
  }

  getInventoryStockCard(
    workspaceId: string,
    itemId: string,
    opts: { dateFrom?: string; dateTo?: string } = {}
  ): InventoryStockCardReport {
    const itemRow = this.db
      .select()
      .from(schema.inventoryItems)
      .where(and(eq(schema.inventoryItems.id, itemId), eq(schema.inventoryItems.workspaceId, workspaceId)))
      .get()
    if (!itemRow) throw new Error("Không tìm thấy mã hàng để xem thẻ kho.")
    const item = this.mapInventoryItemRow(itemRow)

    const allMvs = this.db
      .select()
      .from(schema.inventoryMovements)
      .where(and(eq(schema.inventoryMovements.itemId, item.id), eq(schema.inventoryMovements.workspaceId, workspaceId)))
      .orderBy(asc(schema.inventoryMovements.movementDate), asc(schema.inventoryMovements.createdAt))
      .all()

    const method: InventoryCostingMethod = item.costingMethod === "fifo" ? "fifo" : "weighted_average"
    const replayedAll =
      allMvs.length > 0
        ? replayInventoryMovements(
            method,
            allMvs.map((m) => ({
              movementType: m.movementType as "in" | "out" | "adjustment",
              quantity: m.quantity,
              unitCostVnd: m.unitCostVnd
            }))
          )
        : null

    let openingQty = 0
    let openingValueVnd = 0
    let totalInQty = 0
    let totalInValueVnd = 0
    let totalOutQty = 0
    let totalOutValueVnd = 0
    const periodMovements: InventoryMovementDTO[] = []

    for (let idx = 0; idx < allMvs.length; idx++) {
      const m = allMvs[idx]!
      const step = replayedAll?.steps[idx]
      if (opts.dateFrom && m.movementDate < opts.dateFrom) {
        openingQty = step ? step.remainingQtyAfter : m.remainingQtyAfter
        openingValueVnd = step ? step.remainingValueAfter : Math.round(m.remainingQtyAfter * m.avgCostAfterVnd)
        continue
      }
      if (opts.dateTo && m.movementDate > opts.dateTo) continue
      if (m.movementType === "in" || (m.movementType === "adjustment" && m.quantity > 0)) {
        totalInQty += m.quantity
        totalInValueVnd += m.totalCostVnd
      } else {
        totalOutQty += Math.abs(m.quantity)
        totalOutValueVnd += m.totalCostVnd
      }
      periodMovements.push({
        id: m.id,
        workspaceId: m.workspaceId,
        itemId: m.itemId,
        itemSku: item.sku,
        itemName: item.name,
        movementType: m.movementType as InventoryMovementDTO["movementType"],
        movementDate: m.movementDate,
        voucherNo: m.voucherNo,
        quantity: m.quantity,
        unitCostVnd: m.unitCostVnd,
        totalCostVnd: m.totalCostVnd,
        remainingQtyAfter: m.remainingQtyAfter,
        avgCostAfterVnd: m.avgCostAfterVnd,
        counterAccount: m.counterAccount,
        transactionId: m.transactionId,
        journalEntryId: m.journalEntryId,
        note: m.note,
        createdAt: m.createdAt
      })
    }

    const closingQty = periodMovements.length > 0 ? periodMovements[periodMovements.length - 1]!.remainingQtyAfter : openingQty
    const closingValueVnd = Math.max(0, openingValueVnd + totalInValueVnd - totalOutValueVnd)

    return {
      item,
      dateFrom: opts.dateFrom,
      dateTo: opts.dateTo,
      openingQty,
      openingValueVnd,
      totalInQty,
      totalInValueVnd,
      totalOutQty,
      totalOutValueVnd,
      closingQty,
      closingValueVnd,
      movements: periodMovements
    }
  }

  // ============================================================================
  // T-CRM <-> T-Tax Bridge (Idempotent by crmInvoiceId)
  // ============================================================================

  async receiveCrmInvoice(
    workspaceId: string,
    payload: CrmInvoicePayload
  ): Promise<{
    crmInvoiceId: string
    transactionId: string
    invoiceNumber?: string | null
    totalAmount: number
    status: "imported" | "duplicate"
  }> {
    const normalized = normalizeCrmInvoicePayload(payload)
    const lockKey = `${workspaceId}:${normalized.crmInvoiceId}`
    const inflight = this.crmInflight.get(lockKey)
    if (inflight) {
      const prev = await inflight
      return { ...prev, status: "duplicate" }
    }
    const task = this.receiveCrmInvoiceInner(workspaceId, normalized)
    this.crmInflight.set(lockKey, task)
    try {
      return await task
    } finally {
      if (this.crmInflight.get(lockKey) === task) {
        this.crmInflight.delete(lockKey)
      }
    }
  }

  private async receiveCrmInvoiceInner(
    workspaceId: string,
    normalized: ReturnType<typeof normalizeCrmInvoicePayload>
  ): Promise<{
    crmInvoiceId: string
    transactionId: string
    invoiceNumber?: string | null
    totalAmount: number
    status: "imported" | "duplicate"
  }> {
    // Idempotent deduplication by crmInvoiceId stored in extra_json
    const existing = this.sqlite
      .prepare(
        `SELECT id, invoice_number AS invoiceNumber, total_amount AS totalAmount
         FROM transactions
         WHERE workspace_id = ? AND json_extract(extra_json, '$.crmBridge.crmInvoiceId') = ?
         LIMIT 1`
      )
      .get(workspaceId, normalized.crmInvoiceId) as
      | { id: string; invoiceNumber: string | null; totalAmount: number }
      | undefined

    if (existing) {
      return {
        crmInvoiceId: normalized.crmInvoiceId,
        transactionId: existing.id,
        invoiceNumber: existing.invoiceNumber,
        totalAmount: existing.totalAmount,
        status: "duplicate"
      }
    }

    const created = await this.createManualTransaction(workspaceId, {
      name: normalized.name,
      merchant: normalized.merchant,
      merchantTaxCode: normalized.merchantTaxCode,
      direction: "output",
      preTaxAmount: normalized.preTaxAmount,
      vatAmount: normalized.vatAmount,
      totalAmount: normalized.totalAmount,
      currencyCode: normalized.currencyCode,
      vatRateCode: normalized.vatRateCode,
      invoiceSymbol: normalized.invoiceSymbol,
      invoiceNumber: normalized.invoiceNumber,
      categoryCode: "sales",
      issuedAt: normalized.issuedAt,
      paymentMethod: normalized.paymentMethod,
      paymentStatus: normalized.paymentStatus,
      note: normalized.note,
      items: normalized.items,
      extra: normalized.extra
    })

    if (normalized.merchantTaxCode) {
      this.db
        .insert(schema.counterparties)
        .values({
          id: randomUUID(),
          workspaceId,
          taxCode: normalized.merchantTaxCode,
          name: normalized.merchant,
          address: (normalized.extra.crmBridge as { customerAddress?: string | null })?.customerAddress ?? null,
          status: "active"
        })
        .onConflictDoNothing()
        .run()
    }

    return {
      crmInvoiceId: normalized.crmInvoiceId,
      transactionId: created.id,
      invoiceNumber: created.invoiceNumber,
      totalAmount: created.totalAmount,
      status: "imported"
    }
  }

  async importCrmInvoices(
    workspaceId: string,
    opts: {
      invoices?: CrmInvoicePayload[]
      crmBaseUrl?: string
      bearerToken?: string
      dateFrom?: string
      dateTo?: string
    } = {}
  ): Promise<CrmInvoiceImportResult> {
    const list =
      opts.invoices !== undefined
        ? opts.invoices
        : await fetchCrmInvoicesFromLocalhost({
            crmBaseUrl: opts.crmBaseUrl,
            bearerToken: opts.bearerToken,
            dateFrom: opts.dateFrom,
            dateTo: opts.dateTo
          })

    let imported = 0
    let skippedDuplicates = 0
    const errors: Array<{ crmInvoiceId: string; error: string }> = []
    const transactions: CrmInvoiceImportResult["transactions"] = []

    for (const raw of list) {
      const id = String(raw?.crmInvoiceId ?? "")
      try {
        const res = await this.receiveCrmInvoice(workspaceId, raw)
        transactions.push(res)
        if (res.status === "imported") imported += 1
        else skippedDuplicates += 1
      } catch (err) {
        errors.push({
          crmInvoiceId: id || "unknown",
          error: err instanceof Error ? err.message : String(err)
        })
      }
    }

    return { imported, skippedDuplicates, errors, transactions }
  }

  listAiSessions(workspaceId: string): AiCopilotSession[] {
    return this.db
      .select()
      .from(schema.aiChatSessions)
      .where(eq(schema.aiChatSessions.workspaceId, workspaceId))
      .orderBy(desc(schema.aiChatSessions.updatedAt))
      .limit(30)
      .all()
  }

  listAiMessages(sessionId: string): AiCopilotMessage[] {
    return this.db
      .select()
      .from(schema.aiChatMessages)
      .where(eq(schema.aiChatMessages.sessionId, sessionId))
      .orderBy(asc(schema.aiChatMessages.createdAt))
      .all()
      .map((m) => ({
        id: m.id,
        sessionId: m.sessionId,
        role: m.role === "assistant" ? "assistant" : "user",
        content: m.content,
        toolTraces: m.toolTracesJson ? (JSON.parse(m.toolTracesJson) as AiCopilotToolTrace[]) : undefined,
        actions: m.actionsJson ? (JSON.parse(m.actionsJson) as AiCopilotAction[]) : undefined,
        providerUsed: m.providerUsed ?? undefined,
        createdAt: m.createdAt
      }))
  }

  deleteAiSession(workspaceId: string, sessionId: string): boolean {
    this.db
      .delete(schema.aiChatSessions)
      .where(and(eq(schema.aiChatSessions.id, sessionId), eq(schema.aiChatSessions.workspaceId, workspaceId)))
      .run()
    return true
  }

  async adviseOnFile(
    workspaceId: string,
    fileId: string,
    providers: LLMProviderConfig[],
    question?: string
  ): Promise<{ advice: string; providerUsed: string }> {
    const ws = this.listWorkspaces().find((w) => w.id === workspaceId)
    const file = this.db
      .select()
      .from(schema.files)
      .where(and(eq(schema.files.id, fileId), eq(schema.files.workspaceId, workspaceId)))
      .get()
    if (!ws || !file) throw new Error("Không tìm thấy chứng từ.")

    let outcome: DocumentAnalysisOutcome | null = null
    if (file.cachedParseResultJson) {
      try {
        outcome = JSON.parse(file.cachedParseResultJson) as DocumentAnalysisOutcome
      } catch {
        outcome = null
      }
    }
    if (!outcome) {
      outcome = await this.analyzeFile(workspaceId, fileId, providers)
    }

    const f = outcome.extractedFields
    const totalAmount = Number(f.total ?? 0) || 0
    const vatAmount = Number(f.vatAmount ?? 0) || 0
    const preTaxRaw = Number(f.preTaxAmount ?? 0) || 0
    const draft: CopilotExtractedBillDraft = {
      documentKind: outcome.documentKind,
      name: String(f.name ?? file.filename),
      merchant: f.merchant ? String(f.merchant) : null,
      merchantTaxCode: f.merchantTaxCode ? String(f.merchantTaxCode) : f.sellerTaxCode ? String(f.sellerTaxCode) : null,
      issuedAt: f.issuedAt ? String(f.issuedAt) : null,
      currencyCode: String(f.currencyCode ?? ws.baseCurrency ?? "VND"),
      preTaxAmount: preTaxRaw > 0 ? preTaxRaw : Math.max(0, totalAmount - vatAmount),
      vatAmount,
      totalAmount,
      categoryCode: String(f.categoryCode ?? "other"),
      paymentMethod: f.paymentMethod ? String(f.paymentMethod) : null,
      invoiceSymbol: f.invoiceSymbol ? String(f.invoiceSymbol) : null,
      invoiceNumber: f.invoiceNumber ? String(f.invoiceNumber) : null,
      amountInWords: outcome.amountInWords ?? null,
      items: outcome.items,
      auditIssues: outcome.auditIssues
    }

    return adviseOnDocumentWithAi({
      workspace: ws as unknown as WorkspaceDTO,
      draft,
      providers,
      question,
      nonCashThresholdVnd: this.getNonCashThresholdOverride(workspaceId)
    })
  }

  async chatWithCopilot(
    workspaceId: string,
    params: {
      sessionId?: string
      prompt: string
      providers?: LLMProviderConfig[]
      externalMcpTools?: CopilotExternalToolDef[]
      attachments?: CopilotAttachmentInput[]
      preferredProvider?: LLMProviderType
    }
  ): Promise<{
    session: AiCopilotSession
    userMessage: AiCopilotMessage
    assistantMessage: AiCopilotMessage
  }> {
    const ws = this.listWorkspaces().find((w) => w.id === workspaceId)
    if (!ws) throw new Error("Workspace không tồn tại.")
    const hasAttachments = Boolean(params.attachments && params.attachments.length > 0)
    const promptText =
      params.prompt.trim() ||
      (hasAttachments ? "Đọc chính xác hóa đơn đính kèm, trích xuất giá trị để nhập liệu và hướng dẫn hạch toán thuế." : "")
    if (!promptText) throw new Error("Vui lòng nhập câu hỏi hoặc đính kèm ảnh chứng từ cho Trợ lý AI.")

    const now = new Date().toISOString()
    let session = params.sessionId
      ? this.db
          .select()
          .from(schema.aiChatSessions)
          .where(and(eq(schema.aiChatSessions.id, params.sessionId), eq(schema.aiChatSessions.workspaceId, workspaceId)))
          .get()
      : undefined

    if (!session) {
      const sid = randomUUID()
      const title = (hasAttachments ? `[Ảnh] ${params.attachments![0]!.filename} — ${promptText}` : promptText).slice(0, 64)
      this.db
        .insert(schema.aiChatSessions)
        .values({ id: sid, workspaceId, title, createdAt: now, updatedAt: now })
        .run()
      session = { id: sid, workspaceId, title, createdAt: now, updatedAt: now }
    } else {
      this.db.update(schema.aiChatSessions).set({ updatedAt: now }).where(eq(schema.aiChatSessions.id, session.id)).run()
      session = { ...session, updatedAt: now }
    }

    const priorMsgs = this.listAiMessages(session.id).map((m) => ({ role: m.role, content: m.content }))

    const userDisplayContent = hasAttachments
      ? `[Đính kèm: ${params.attachments!.map((a) => a.filename).join(", ")}]\n${promptText}`
      : promptText

    const userMsgId = randomUUID()
    const userTs = new Date().toISOString()
    this.db
      .insert(schema.aiChatMessages)
      .values({ id: userMsgId, sessionId: session.id, role: "user", content: userDisplayContent, createdAt: userTs })
      .run()

    const providers = params.providers ?? []
    const aiOut = await runTTaxCopilot({
      workspace: ws as unknown as WorkspaceDTO,
      prompt: promptText,
      nonCashThresholdVnd: this.getNonCashThresholdOverride(workspaceId),
      history: priorMsgs,
      providers,
      attachments: params.attachments,
      preferredProvider: params.preferredProvider,
      backend: {
        getOverview: async (dateFrom, dateTo) => this.getDashboardStats(workspaceId, dateFrom, dateTo) as unknown as Record<string, unknown>,
        searchTransactions: async (query, limit) => this.listTransactions(workspaceId, { search: query, limit: limit ?? 10 }) as unknown as Record<string, unknown>,
        getTrialBalance: async (dateFrom, dateTo) => this.getTrialBalance(workspaceId, { dateFrom, dateTo }),
        runTaxAudit: async () => this.runTaxAudit(workspaceId),
        getCashflowForecast: async (months) => this.getCashflowAnalytics(workspaceId, months ?? 6),
        getArApAging: async () => this.getArApAging(workspaceId),
        listFixedAssets: async () => this.listFixedAssets(workspaceId),
        listCounterparties: async () => this.listCounterparties(workspaceId) as unknown as Array<Record<string, unknown>>,
        getFinancialStatements: async (dateFrom, dateTo) => this.getFinancialStatements(workspaceId, { dateFrom, dateTo }),
        getVatDeclaration01: async (dateFrom, dateTo) => this.getVatDeclaration01(workspaceId, { dateFrom, dateTo }),
        getCitDeclaration03: async (dateFrom, dateTo) => this.getCitDeclaration03(workspaceId, { dateFrom, dateTo }),
        getHkdDeclaration01Cnkd: async (dateFrom, dateTo) => this.getHkdDeclaration01Cnkd(workspaceId, { dateFrom, dateTo }),
        analyzeAttachment: async (att, preferredProv, signal) => {
          const rawB64 = att.base64.includes(",") ? att.base64.split(",")[1]! : att.base64
          const buf = Buffer.from(rawB64, "base64")
          // Archive the uploaded bill image into the Vault / Hộp thư AI so user can verify side-by-side or post immediately!
          const ingested = await this.ingestFiles(
            workspaceId,
            [{ filename: att.filename, mimetype: att.mediaType, buffer: buf }],
            "upload"
          )
          const savedFileId = ingested.createdFiles[0]?.id
          if (savedFileId) {
            const outcome = await this.analyzeFile(workspaceId, savedFileId, providers, undefined, {
              preferredProvider: preferredProv,
              signal
            })
            return { outcome, savedFileId }
          }
          // Duplicate file already in vault -> still analyze buffer directly so user gets immediate answer
          const settingsMap = this.getSettings(workspaceId)
          const outcome = await analyzeDocumentHybrid({
            filename: att.filename,
            mimetype: att.mediaType,
            buffer: buf,
            providers,
            fields: this.listFields(workspaceId),
            categories: this.listCategories(workspaceId),
            projects: this.listProjects(workspaceId),
            accounts: this.listAccounts(workspaceId, ws.accountingRegime as AccountingRegime),
            smartRules: this.listSmartRules(workspaceId),
            regime: ws.accountingRegime,
            promptTemplate: settingsMap.prompt_analyse_new_file,
            preferredProvider: preferredProv
          })
          return { outcome }
        },
        externalMcpTools: params.externalMcpTools
      }
    })

    const asstMsgId = randomUUID()
    const asstTs = new Date().toISOString()
    this.db
      .insert(schema.aiChatMessages)
      .values({
        id: asstMsgId,
        sessionId: session.id,
        role: "assistant",
        content: aiOut.content,
        toolTracesJson: JSON.stringify(aiOut.toolTraces),
        actionsJson: JSON.stringify(aiOut.actions),
        providerUsed: aiOut.providerUsed,
        createdAt: asstTs
      })
      .run()

    this.db.update(schema.aiChatSessions).set({ updatedAt: asstTs }).where(eq(schema.aiChatSessions.id, session.id)).run()

    return {
      session: { ...session, updatedAt: asstTs },
      userMessage: {
        id: userMsgId,
        sessionId: session.id,
        role: "user",
        content: userDisplayContent,
        attachments: params.attachments?.map((a) => ({ filename: a.filename, mediaType: a.mediaType })),
        createdAt: userTs
      },
      assistantMessage: {
        id: asstMsgId,
        sessionId: session.id,
        role: "assistant",
        content: aiOut.content,
        toolTraces: aiOut.toolTraces,
        actions: aiOut.actions,
        extractedBill: aiOut.extractedBill,
        providerUsed: aiOut.providerUsed,
        createdAt: asstTs
      }
    }
  }

  listExternalMcpServers(workspaceId: string): ExternalMcpServerConfig[] {
    const data = this.getAppData<{ servers?: ExternalMcpServerConfig[] }>(workspaceId, "mcp_servers")
    return Array.isArray(data.servers) ? data.servers : []
  }

  saveExternalMcpServer(workspaceId: string, cfg: ExternalMcpServerConfig): ExternalMcpServerConfig[] {
    const curr = this.listExternalMcpServers(workspaceId)
    const id = cfg.id || randomUUID()
    const nextItem: ExternalMcpServerConfig = { ...cfg, id }
    const idx = curr.findIndex((s) => s.id === id)
    const next = idx >= 0 ? curr.map((s, i) => (i === idx ? nextItem : s)) : [...curr, nextItem]
    this.saveAppData(workspaceId, "mcp_servers", { servers: next })
    return next
  }

  deleteExternalMcpServer(workspaceId: string, id: string): ExternalMcpServerConfig[] {
    const next = this.listExternalMcpServers(workspaceId).filter((s) => s.id !== id)
    this.saveAppData(workspaceId, "mcp_servers", { servers: next })
    return next
  }

  // ===== Track 1: Batch Tax-Risk Scanner & Workspace Blacklist =====

  getTaxRiskBlacklist(workspaceId: string): TaxRiskBlacklistEntry[] {
    const data = this.getAppData<{ entries?: TaxRiskBlacklistEntry[] }>(workspaceId, "tax_risk_blacklist")
    return Array.isArray(data.entries) ? data.entries : []
  }

  saveTaxRiskBlacklist(
    workspaceId: string,
    input: TaxRiskBlacklistEntry[] | string
  ): TaxRiskBlacklistEntry[] {
    const parsed = typeof input === "string" ? parseRiskBlacklistCsvOrJson(input) : input
    const dedup = new Map<string, TaxRiskBlacklistEntry>()
    for (const entry of parsed) {
      const mst = entry.taxCode.trim()
      if (!mst) continue
      dedup.set(mst, {
        taxCode: mst,
        reason: entry.reason || "Danh sách MST rủi ro về thuế",
        source: entry.source || "manual",
        flaggedAt: entry.flaggedAt || new Date().toISOString()
      })
    }
    const entries = [...dedup.values()]
    this.saveAppData(workspaceId, "tax_risk_blacklist", { entries })
    return entries
  }

  async scanWorkspaceTaxRisks(
    workspaceId: string,
    opts: {
      dateFrom?: string
      dateTo?: string
      forceRefresh?: boolean
      fetcher?: typeof lookupVietnamTaxCode
    } = {}
  ) {
    const cps = this.db.select().from(schema.counterparties).where(eq(schema.counterparties.workspaceId, workspaceId)).all()
    const conds = [eq(schema.transactions.workspaceId, workspaceId)]
    if (opts.dateFrom) conds.push(gte(schema.transactions.issuedAt, opts.dateFrom))
    if (opts.dateTo) conds.push(lte(schema.transactions.issuedAt, opts.dateTo))
    const txs = this.db.select().from(schema.transactions).where(and(...conds)).all()

    const mstSet = new Set<string>()
    for (const cp of cps) if (cp.taxCode?.trim()) mstSet.add(cp.taxCode.trim())
    for (const tx of txs) if (tx.merchantTaxCode?.trim()) mstSet.add(tx.merchantTaxCode.trim())

    const existingCache = new Map<string, Awaited<ReturnType<typeof lookupVietnamTaxCode>>>()
    if (!opts.forceRefresh) {
      for (const cp of cps) {
        if (cp.taxCode && cp.lastCheckedAt && cp.status && cp.status !== "unknown") {
          existingCache.set(cp.taxCode.trim(), {
            taxCode: cp.taxCode.trim(),
            found: true,
            name: cp.name,
            shortName: cp.shortName ?? undefined,
            address: cp.address ?? undefined,
            status: cp.status as Awaited<ReturnType<typeof lookupVietnamTaxCode>>["status"],
            source: "cache",
            checkedAt: cp.lastCheckedAt
          })
        }
      }
    }

    const blacklist = this.getTaxRiskBlacklist(workspaceId)
    const resultsMap = await batchLookupVietnamTaxCodes([...mstSet], {
      concurrency: 4,
      cacheTtlHours: opts.forceRefresh ? 0 : 24,
      existingCache,
      blacklist,
      fetcher: opts.fetcher
    })

    const cpByMst = new Map(cps.map((c) => [c.taxCode.trim(), c]))
    let riskCount = 0
    let closedCount = 0
    let inactiveCount = 0
    const results: Array<Awaited<ReturnType<typeof lookupVietnamTaxCode>>> = []

    for (const [mst, res] of resultsMap) {
      results.push(res)
      if (res.status === "risk_flagged") riskCount++
      if (res.status === "closed") closedCount++
      if (res.status === "inactive") inactiveCount++

      const existing = cpByMst.get(mst)
      if (existing) {
        this.db
          .update(schema.counterparties)
          .set({
            status: res.status === "unknown" && existing.status !== "unknown" ? existing.status : res.status,
            name: existing.name || res.name || mst,
            shortName: existing.shortName ?? res.shortName ?? null,
            address: existing.address ?? res.address ?? null,
            lastCheckedAt: res.checkedAt,
            riskNotes: res.status === "risk_flagged" ? res.address || "Trong danh sách MST rủi ro" : existing.riskNotes
          })
          .where(eq(schema.counterparties.id, existing.id))
          .run()
      } else if (res.found) {
        this.db
          .insert(schema.counterparties)
          .values({
            id: randomUUID(),
            workspaceId,
            taxCode: mst,
            name: res.name || mst,
            shortName: res.shortName ?? null,
            address: res.address ?? null,
            status: res.status,
            lastCheckedAt: res.checkedAt,
            riskNotes: res.status === "risk_flagged" ? res.address || "Trong danh sách MST rủi ro" : null
          })
          .onConflictDoNothing()
          .run()
      }

      if (res.status !== "unknown") {
        this.db
          .update(schema.einvoiceRecords)
          .set({ sellerRiskStatus: res.status })
          .where(and(eq(schema.einvoiceRecords.workspaceId, workspaceId), eq(schema.einvoiceRecords.sellerTaxCode, mst)))
          .run()
      }
    }

    const updatedCps = this.db.select().from(schema.counterparties).where(eq(schema.counterparties.workspaceId, workspaceId)).all()
    const auditReport = runLedgerTaxAudit({
      transactions: txs,
      counterparties: updatedCps.map((c) => ({ taxCode: c.taxCode, name: c.name, riskStatus: c.status })),
      nonCashThresholdVnd: this.getNonCashThresholdOverride(workspaceId)
    })

    return {
      checkedCount: results.length,
      riskCount,
      closedCount,
      inactiveCount,
      results,
      auditReport
    }
  }

  // ===== Track 2: Bank Sync Connections (SePay / Casso / PayOS) =====

  getBankSyncConnections(
    workspaceId: string,
    opts: { decrypt?: (v: string) => string; maskSecrets?: boolean } = {}
  ): BankSyncConnectionConfig[] {
    const data = this.getAppData<{ connections?: BankSyncConnectionConfig[] }>(workspaceId, "bank_sync_connections")
    const list = Array.isArray(data.connections) ? data.connections : []
    return list.map((c) => {
      if (opts.maskSecrets) {
        return {
          ...c,
          apiKey: c.apiKey ? "••••••••" : "",
          webhookSecret: c.webhookSecret ? "••••••••" : ""
        }
      }
      if (opts.decrypt) {
        return {
          ...c,
          apiKey: c.apiKey ? opts.decrypt(c.apiKey) : "",
          webhookSecret: c.webhookSecret ? opts.decrypt(c.webhookSecret) : ""
        }
      }
      return c
    })
  }

  saveBankSyncConnections(
    workspaceId: string,
    incoming: BankSyncConnectionConfig[],
    encrypt: (v: string) => string,
    decrypt: (v: string) => string
  ): BankSyncConnectionConfig[] {
    const existing = this.getBankSyncConnections(workspaceId, { decrypt })
    const existingMap = new Map(existing.map((c) => [c.id, c]))
    const saved: BankSyncConnectionConfig[] = incoming.map((c) => {
      const id = c.id || randomUUID()
      const prev = existingMap.get(id) ?? existing.find((e) => e.provider === c.provider && (!c.accountNumber || e.accountNumber === c.accountNumber))
      const apiKeyPlain = c.apiKey === "••••••••" ? prev?.apiKey ?? "" : (c.apiKey ?? "")
      const secretPlain = c.webhookSecret === "••••••••" ? prev?.webhookSecret ?? "" : (c.webhookSecret ?? "")
      return {
        ...c,
        id,
        apiKey: apiKeyPlain ? encrypt(apiKeyPlain) : "",
        webhookSecret: secretPlain ? encrypt(secretPlain) : "",
        autoMatchThreshold: Math.max(0.5, Math.min(1, Number(c.autoMatchThreshold ?? 0.9)))
      }
    })
    this.saveAppData(workspaceId, "bank_sync_connections", { connections: saved })
    return this.getBankSyncConnections(workspaceId, { maskSecrets: true })
  }

  ingestBankSyncEvents(
    workspaceId: string,
    provider: BankSyncProvider,
    events: NormalizedBankWebhookEvent[],
    opts: { autoMatchThreshold?: number } = {}
  ) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")
    const threshold = Math.max(0.5, Math.min(1, opts.autoMatchThreshold ?? 0.9))

    const existingRows = this.db
      .select({ refNo: schema.bankStatements.refNo, txDate: schema.bankStatements.txDate, debitAmount: schema.bankStatements.debitAmount, creditAmount: schema.bankStatements.creditAmount })
      .from(schema.bankStatements)
      .where(eq(schema.bankStatements.workspaceId, workspaceId))
      .all()
    const seenKeys = new Set(
      existingRows.map((r) => `${r.refNo ?? ""}|${r.txDate}|${r.debitAmount}|${r.creditAmount}`)
    )

    let inserted = 0
    let skippedDuplicates = 0
    let skippedLocked = 0
    const insertedIds: Array<{ id: string; event: NormalizedBankWebhookEvent }> = []

    for (const ev of events) {
      if (ws.lockDate && ev.txDate <= ws.lockDate) {
        skippedLocked++
        continue
      }
      const key = `${ev.refNo}|${ev.txDate}|${ev.debitAmount}|${ev.creditAmount}`
      if (seenKeys.has(key)) {
        skippedDuplicates++
        continue
      }
      seenKeys.add(key)
      const id = randomUUID()
      this.db
        .insert(schema.bankStatements)
        .values({
          id,
          workspaceId,
          bankCode: ev.bankCode || provider.toUpperCase(),
          accountNo: ev.accountNumber ?? null,
          txDate: ev.txDate,
          refNo: ev.refNo,
          description: ev.description,
          debitAmount: ev.debitAmount,
          creditAmount: ev.creditAmount,
          balanceAmount: ev.balanceAmount ?? null,
          matchStatus: "unmatched"
        })
        .run()
      inserted++
      insertedIds.push({ id, event: ev })
    }

    // Run live auto-matching against workspace transactions
    let autoMatched = 0
    if (insertedIds.length > 0) {
      const txCandidates = this.db
        .select({
          id: schema.transactions.id,
          merchant: schema.transactions.merchant,
          merchantTaxCode: schema.transactions.merchantTaxCode,
          invoiceNumber: schema.transactions.invoiceNumber,
          direction: schema.transactions.direction,
          totalAmount: schema.transactions.totalAmount,
          convertedTotalVnd: schema.transactions.convertedTotalVnd,
          issuedAt: schema.transactions.issuedAt,
          paymentStatus: schema.transactions.paymentStatus
        })
        .from(schema.transactions)
        .where(eq(schema.transactions.workspaceId, workspaceId))
        .all()
        .map((t) => ({
          id: t.id,
          merchant: t.merchant,
          merchantTaxCode: t.merchantTaxCode,
          invoiceNumber: t.invoiceNumber,
          direction: (t.direction === "output" ? "output" : "input") as "input" | "output",
          totalAmount: t.convertedTotalVnd ?? t.totalAmount,
          issuedAt: t.issuedAt,
          paymentStatus: t.paymentStatus
        }))

      const suggestions = matchBankRowsToTransactions(
        insertedIds.map((x) => ({
          txDate: x.event.txDate,
          refNo: x.event.refNo,
          description: x.event.description,
          debitAmount: x.event.debitAmount,
          creditAmount: x.event.creditAmount,
          balanceAmount: x.event.balanceAmount
        })),
        txCandidates
      )

      for (const sug of suggestions) {
        const targetStmt = insertedIds[sug.bankRowIndex]
        if (!targetStmt) continue
        if (sug.confidence >= threshold && sug.transactionId && !sug.batchTransactionIds?.length) {
          const matchedTx = txCandidates.find((t) => t.id === sug.transactionId)
          if (matchedTx && (!ws.lockDate || !matchedTx.issuedAt || matchedTx.issuedAt > ws.lockDate)) {
            this.db
              .update(schema.bankStatements)
              .set({
                matchedTransactionId: sug.transactionId,
                matchConfidence: sug.confidence,
                matchStatus: "matched"
              })
              .where(eq(schema.bankStatements.id, targetStmt.id))
              .run()
            this.db
              .insert(schema.bankStatementMatches)
              .values({
                id: randomUUID(),
                workspaceId,
                statementId: targetStmt.id,
                transactionId: sug.transactionId,
                allocatedAmountVnd: Math.max(targetStmt.event.debitAmount, targetStmt.event.creditAmount)
              })
              .run()
            this.db
              .update(schema.transactions)
              .set({ paymentStatus: "paid", updatedAt: new Date().toISOString() })
              .where(and(eq(schema.transactions.id, sug.transactionId), eq(schema.transactions.workspaceId, workspaceId)))
              .run()
            autoMatched++
          }
        } else {
          this.db
            .update(schema.bankStatements)
            .set({
              matchedTransactionId: sug.transactionId || null,
              suggestedBatchTxIdsJson: sug.batchTransactionIds ? JSON.stringify(sug.batchTransactionIds) : null,
              matchConfidence: sug.confidence,
              matchStatus: "suggested"
            })
            .where(eq(schema.bankStatements.id, targetStmt.id))
            .run()
        }
      }
      return { inserted, skippedDuplicates, skippedLocked, autoMatched, suggestionsCount: suggestions.length }
    }

    return { inserted, skippedDuplicates, skippedLocked, autoMatched, suggestionsCount: 0 }
  }

  async syncBankConnectionNow(
    workspaceId: string,
    connectionId: string,
    decrypt: (v: string) => string,
    fetchImpl?: typeof fetch
  ) {
    const raw = this.getAppData<{ connections?: BankSyncConnectionConfig[] }>(workspaceId, "bank_sync_connections")
    const list = Array.isArray(raw.connections) ? raw.connections : []
    const target = list.find((c) => c.id === connectionId)
    if (!target) throw new Error("Không tìm thấy cấu hình kết nối ngân hàng.")
    const decryptedCfg: BankSyncConnectionConfig = {
      ...target,
      apiKey: target.apiKey ? decrypt(target.apiKey) : "",
      webhookSecret: target.webhookSecret ? decrypt(target.webhookSecret) : ""
    }
    try {
      const events = await pullBankTransactionsFromProvider(decryptedCfg, { fetchImpl })
      const res = this.ingestBankSyncEvents(workspaceId, decryptedCfg.provider, events, {
        autoMatchThreshold: decryptedCfg.autoMatchThreshold ?? 0.9
      })
      const updated = list.map((c) =>
        c.id === connectionId ? { ...c, lastSyncAt: new Date().toISOString(), lastError: undefined } : c
      )
      this.saveAppData(workspaceId, "bank_sync_connections", { connections: updated })
      return { ok: true, fetched: events.length, ...res }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const updated = list.map((c) => (c.id === connectionId ? { ...c, lastError: msg } : c))
      this.saveAppData(workspaceId, "bank_sync_connections", { connections: updated })
      throw err
    }
  }

  // ===== Track 3: HTKK 5.x Validator & Audit Defense Pack 1-Click =====

  validateHtkkDeclaration(
    workspaceId: string,
    formCode: HtkkFormCode,
    opts: Record<string, unknown> = {}
  ): HtkkValidationReport {
    let xml = ""
    if (formCode === "01/GTGT") {
      xml = this.exportHtkk01GtgtXml(workspaceId, opts as Parameters<TTaxService["exportHtkk01GtgtXml"]>[1]).buffer.toString("utf8")
    } else if (formCode === "03/TNDN") {
      xml = this.exportHtkk03TndnXml(workspaceId, opts as Parameters<TTaxService["exportHtkk03TndnXml"]>[1]).buffer.toString("utf8")
    } else if (formCode === "01/CNKD") {
      xml = this.exportHtkk01CnkdXml(workspaceId, opts as Parameters<TTaxService["exportHtkk01CnkdXml"]>[1]).buffer.toString("utf8")
    } else {
      xml = this.exportHtkk05TncnXml(workspaceId, opts as Parameters<TTaxService["exportHtkk05TncnXml"]>[1]).buffer.toString("utf8")
    }
    return validateHtkkXml(xml, formCode)
  }

  async exportAuditDefensePack(
    workspaceId: string,
    opts: { dateFrom?: string; dateTo?: string; transactionIds?: string[] } = {}
  ) {
    const ws = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()
    if (!ws) throw new Error("Workspace không tồn tại.")

    const conds = [eq(schema.transactions.workspaceId, workspaceId)]
    if (opts.dateFrom) conds.push(gte(schema.transactions.issuedAt, opts.dateFrom))
    if (opts.dateTo) conds.push(lte(schema.transactions.issuedAt, opts.dateTo))
    if (opts.transactionIds?.length) conds.push(inArray(schema.transactions.id, opts.transactionIds))

    const txs = this.db
      .select()
      .from(schema.transactions)
      .where(and(...conds))
      .orderBy(asc(schema.transactions.issuedAt))
      .all()

    const cps = this.db.select().from(schema.counterparties).where(eq(schema.counterparties.workspaceId, workspaceId)).all()
    const cpMap = new Map(cps.map((c) => [c.taxCode.trim(), c.status]))
    const bankMatches = this.db.select().from(schema.bankStatementMatches).where(eq(schema.bankStatementMatches.workspaceId, workspaceId)).all()
    const matchedTxIds = new Set(bankMatches.map((m) => m.transactionId))
    const directMatchedStmts = this.db
      .select({ matchedTransactionId: schema.bankStatements.matchedTransactionId })
      .from(schema.bankStatements)
      .where(and(eq(schema.bankStatements.workspaceId, workspaceId), eq(schema.bankStatements.matchStatus, "matched")))
      .all()
    for (const s of directMatchedStmts) if (s.matchedTransactionId) matchedTxIds.add(s.matchedTransactionId)

    const wsFiles = this.db.select().from(schema.files).where(eq(schema.files.workspaceId, workspaceId)).all()
    const fileMap = new Map(wsFiles.map((f) => [f.id, f]))
    const einvs = this.db.select().from(schema.einvoiceRecords).where(eq(schema.einvoiceRecords.workspaceId, workspaceId)).all()
    const einvByTxId = new Map(einvs.filter((e) => e.transactionId).map((e) => [e.transactionId!, e]))

    const thresholdOverride = this.getNonCashThresholdOverride(workspaceId)
    const auditReport = runLedgerTaxAudit({
      transactions: txs,
      counterparties: cps.map((c) => ({ taxCode: c.taxCode, name: c.name, riskStatus: c.status })),
      nonCashThresholdVnd: thresholdOverride
    })

    const packRows = []
    const extraFiles: Array<{ path: string; data: Buffer }> = []

    for (let i = 0; i < txs.length; i++) {
      const tx = txs[i]!
      const totalVnd = Math.round(Number(tx.convertedTotalVnd ?? tx.totalAmount ?? 0))
      const threshold = resolveNonCashThresholdVnd(tx.issuedAt ?? "", thresholdOverride)
      const nonCashRequired = tx.direction === "input" && totalVnd >= threshold
      const isBankMethod = /chuyển khoản|ck|bank|thẻ|card/i.test(tx.paymentMethod ?? "")
      const hasBankProof = matchedTxIds.has(tx.id) || (tx.paymentStatus === "paid" && isBankMethod)
      const safeDate = (tx.issuedAt || "undated").replace(/[^0-9-]/g, "")
      const safeMst = (tx.merchantTaxCode || "nomst").replace(/[^a-zA-Z0-9-]/g, "")
      const safeInv = (tx.invoiceNumber || tx.id.slice(0, 8)).replace(/[^a-zA-Z0-9_-]/g, "")
      const folderPath = `02_CHUNG_TU_GOC/${String(i + 1).padStart(4, "0")}_${safeDate}_${safeMst}_${safeInv}`

      let fileIds: string[] = []
      try {
        const arr = JSON.parse(tx.filesJson || "[]") as unknown
        if (Array.isArray(arr)) fileIds = arr.filter((x): x is string => typeof x === "string")
      } catch {
        // ignore
      }

      let attachmentCount = 0
      let hasPdf = false
      let xmlContent: string | null = null
      for (const fid of fileIds) {
        const fRow = fileMap.get(fid)
        if (!fRow) continue
        try {
          const buf = this.vault.readFile(fRow.relativePath)
          const cleanName = fRow.normalizedAsciiName || fRow.filename.replace(/[^a-zA-Z0-9._-]/g, "_")
          extraFiles.push({ path: `${folderPath}/${cleanName}`, data: buf })
          attachmentCount++
          if (cleanName.toLowerCase().endsWith(".pdf")) hasPdf = true
          if (cleanName.toLowerCase().endsWith(".xml") && !xmlContent) {
            xmlContent = buf.toString("utf8")
          }
        } catch {
          // Skip missing vault file safely
        }
      }

      const einv = einvByTxId.get(tx.id)
      // Auto-render crisp Vietnamese A4 PDF from XML via Rust Krilla engine when no PDF attachment exists
      if (xmlContent && !hasPdf) {
        try {
          const parsedXml = extractTT78Xml(xmlContent)
          const sig = verifyEInvoiceXmlSignature(xmlContent, { sellerTaxCode: parsedXml.seller.taxCode })
          const pdfBuf = renderNativeInvoicePdf(parsedXml, sig)
          extraFiles.push({ path: `${folderPath}/${safeInv}_the_hien.pdf`, data: pdfBuf })
          attachmentCount++
        } catch {
          // continue without generated PDF
        }
      }

      const sigStatus = einv?.signatureStatus ?? tx.complianceStatus ?? "unknown"
      const riskStatus = (tx.merchantTaxCode ? cpMap.get(tx.merchantTaxCode.trim()) : undefined) ?? einv?.sellerRiskStatus ?? "unknown"

      extraFiles.push({
        path: `${folderPath}/xac_minh_ho_so.json`,
        data: Buffer.from(
          JSON.stringify(
            {
              transactionId: tx.id,
              issuedAt: tx.issuedAt,
              invoiceSymbol: tx.invoiceSymbol,
              invoiceNumber: tx.invoiceNumber,
              merchant: tx.merchant,
              merchantTaxCode: tx.merchantTaxCode,
              totalVnd,
              paymentMethod: tx.paymentMethod,
              nonCashThresholdVnd: threshold,
              nonCashRequired,
              hasBankProof,
              signatureStatus: sigStatus,
              counterpartyRiskStatus: riskStatus
            },
            null,
            2
          ),
          "utf8"
        )
      })

      packRows.push({
        index: i + 1,
        id: tx.id,
        issuedAt: tx.issuedAt || "",
        direction: (tx.direction === "output" ? "output" : "input") as "input" | "output",
        invoiceNumber: tx.invoiceNumber || "",
        symbol: tx.invoiceSymbol || "",
        merchant: tx.merchant || "",
        merchantTaxCode: tx.merchantTaxCode || "",
        preTaxVnd: Math.round(Number(tx.preTaxAmount ?? 0)),
        vatVnd: Math.round(Number(tx.vatAmount ?? 0)),
        totalVnd,
        paymentMethod: tx.paymentMethod || "",
        paymentStatus: tx.paymentStatus || "",
        nonCashRequired,
        hasBankProof,
        signatureStatus: sigStatus,
        counterpartyRiskStatus: riskStatus,
        attachmentCount,
        folderPath
      })
    }

    const periodLabel = opts.dateFrom || opts.dateTo ? `${opts.dateFrom || "dau"}_${opts.dateTo || "nay"}` : "Tat_ca_ky"
    return assembleAuditDefensePack({
      workspaceName: ws.name,
      workspaceTaxCode: ws.taxCode,
      periodLabel,
      generatedAt: new Date().toISOString(),
      healthScore: auditReport.healthScore,
      rows: packRows,
      anomalies: auditReport.anomalies.map((a) => ({
        severity: a.severity,
        code: a.code,
        title: a.title,
        recommendation: a.recommendation,
        amountVnd: a.amountVnd
      })),
      extraFiles
    })
  }

  createFxCacheAdapter(): FxCacheAdapter {
    return {
      get: async (from, to, rateDate) => {
        const row = this.db
          .select()
          .from(schema.fxRatesCache)
          .where(
            and(
              eq(schema.fxRatesCache.fromCode, from),
              eq(schema.fxRatesCache.toCode, to),
              eq(schema.fxRatesCache.rateDate, rateDate)
            )
          )
          .get()
        if (!row) return null
        return { rate: row.rateDecimal, source: row.source, rateDate: row.rateDate, cached: true }
      },
      set: async (from, to, rateDate, rateDecimal, source) => {
        this.db
          .insert(schema.fxRatesCache)
          .values({ fromCode: from, toCode: to, rateDate, rateDecimal, source })
          .onConflictDoNothing()
          .run()
      }
    }
  }
}

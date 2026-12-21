import React, { createContext, useContext } from "react"
import type {
  AccountLedgerRow,
  AccountingRegime,
  AiCopilotMessage,
  AiCopilotSession,
  ArApAgingReport,
  AuditIssue,
  BankSyncConnectionConfig,
  BatchAnalyzeProgressEvent,
  CashflowAnalytics,
  CitDeclaration03Report,
  CopilotAttachmentInput,
  CrmInvoiceImportResult,
  CrmInvoicePayload,
  DocumentAnalysisOutcome,
  ExternalMcpServerConfig,
  FinancialStatementsReport,
  FixedAssetDTO,
  GdtCaptchaChallenge,
  GdtInvoiceSummary,
  GdtReconciliationReport,
  HkdDeclaration01CnkdReport,
  HkdTaxSectorCode,
  HtkkFormCode,
  HtkkValidationReport,
  InventoryItemDTO,
  InventoryMovementDTO,
  InventoryStockCardReport,
  LLMProviderConfig,
  LLMProviderType,
  LineItemDTO,
  McpHostStatus,
  MuseMcpStatus,
  MusePermissionTier,
  Muse2ApiDiscoveryResult,
  OpeningBalanceRow,
  OutgoingInvoiceTemplateData,
  ParsedEInvoice,
  PeriodClosingResult,
  PitDeclaration05Report,
  PitEmployeeDTO,
  PitPayrollEntryDTO,
  RustEngineStatus,
  SmartRuleDTO,
  TaxAuditReport,
  TaxRiskBlacklistEntry,
  TransactionDirection,
  TrialBalanceRow,
  VatDeclaration01Report,
  WorkspaceBadgeCounts,
  WorkspaceDTO,
  XmlSignatureVerification
} from "@t-tax/core"

export interface IngestFilePayload {
  filename: string
  mimetype?: string
  base64: string
}

export interface BatchXmlResultItem {
  filename: string
  status: "valid" | "warning" | "error"
  parsed?: ParsedEInvoice
  signature?: XmlSignatureVerification
  issues: AuditIssue[]
  htmlPreview?: string
  error?: string
  savedTransactionId?: string
}

export interface TTaxTransport {
  platform: "macos" | "windows" | "linux" | "web"
  isDesktop: boolean
  setThemeSource?: (mode: "dark" | "light" | "system") => Promise<void>
  windowAction?: (
    action:
      | "minimize"
      | "maximize"
      | "close"
      | "open-main"
      | "quit"
      | "open-dashboard"
      | "open-unsorted"
      | "open-accounting"
      | "open-counterparties"
      | "open-copilot"
      | "open-settings"
  ) => Promise<void>
  onNativeThemeChange?: (cb: (info: { shouldUseDarkColors: boolean; reduceTransparency: boolean }) => void) => () => void
  onFilesDroppedFromTray?: (cb: () => void) => () => void
  onBatchAnalyzeProgress?: (cb: (ev: BatchAnalyzeProgressEvent) => void) => () => void
  onMenuCommand?: (cb: (cmd: string) => void) => () => void
  getNativeFilePaths?: (files: File[]) => string[]
  ingestFilePaths?: (
    workspaceId: string,
    filePaths: string[],
    source?: "upload" | "drop" | "email" | "gdt" | "tray"
  ) => Promise<{ createdFiles: Array<Record<string, unknown>>; skippedDuplicates: string[] }>

  // Workspaces
  listWorkspaces: () => Promise<WorkspaceDTO[]>
  setActiveWorkspace?: (workspaceId: string) => Promise<void>
  createWorkspace: (input: {
    name: string
    taxCode: string
    entityType: "enterprise" | "household" | "freelancer"
    accountingRegime: AccountingRegime
    address?: string
  }) => Promise<WorkspaceDTO>
  updateWorkspace: (workspaceId: string, patch: Record<string, unknown>) => Promise<WorkspaceDTO>

  // Settings & Secrets
  getSettings: (workspaceId: string) => Promise<Record<string, string>>
  setSetting: (workspaceId: string, code: string, value: string) => Promise<Record<string, string>>
  getLLMProviders: (workspaceId: string) => Promise<LLMProviderConfig[]>
  saveLLMProviders: (workspaceId: string, providers: LLMProviderConfig[]) => Promise<void>
  testLLMProvider: (config: LLMProviderConfig, workspaceId?: string) => Promise<{ success: boolean; supportsVision: boolean; message: string }>
  discoverOllamaModels?: (baseUrl?: string) => Promise<{
    reachable: boolean
    baseUrl: string
    models: Array<{ name: string; isVision: boolean; sizeBytes: number; family?: string }>
    bestVisionModel?: string
  }>
  discoverMuse2Api?: (baseUrl?: string, apiKey?: string, workspaceId?: string) => Promise<Muse2ApiDiscoveryResult>

  // Metadata
  listCategories: (workspaceId: string) => Promise<Array<Record<string, unknown>>>
  upsertCategory: (workspaceId: string, data: Record<string, unknown>) => Promise<Array<Record<string, unknown>>>
  deleteCategory: (workspaceId: string, id: string) => Promise<Array<Record<string, unknown>>>
  listProjects: (workspaceId: string) => Promise<Array<Record<string, unknown>>>
  upsertProject: (workspaceId: string, data: Record<string, unknown>) => Promise<Array<Record<string, unknown>>>
  deleteProject: (workspaceId: string, id: string) => Promise<Array<Record<string, unknown>>>
  listFields: (workspaceId: string) => Promise<Array<Record<string, unknown>>>
  upsertField: (workspaceId: string, data: Record<string, unknown>) => Promise<Array<Record<string, unknown>>>
  deleteField: (workspaceId: string, id: string) => Promise<Array<Record<string, unknown>>>
  listCurrencies: (workspaceId: string) => Promise<Array<Record<string, unknown>>>
  listAccounts: (workspaceId: string, regime?: AccountingRegime) => Promise<Array<Record<string, unknown>>>
  listLegalRules: () => Promise<Array<Record<string, unknown>>>

  // Files & AI Unsorted
  extractDocumentText: (workspaceId: string, fileId: string, options?: { format?: "text" | "markdown" }, requestId?: string) => Promise<{text: string; markdown: string; source: string; filename: string}>
  cancelDocumentExtraction?: (requestId: string) => Promise<void>
  ingestFiles: (
    workspaceId: string,
    files: IngestFilePayload[],
    source?: "upload" | "drop" | "email" | "gdt" | "tray"
  ) => Promise<{ createdFiles: Array<Record<string, unknown>>; skippedDuplicates: string[] }>
  listFiles: (workspaceId: string, unreviewedOnly?: boolean) => Promise<Array<Record<string, unknown>>>
  readFilePreview: (workspaceId: string, fileId: string) => Promise<{
    file: Record<string, unknown>
    base64?: string
    parsedEInvoice?: ParsedEInvoice
    signatureVerification?: XmlSignatureVerification
  }>
  renderXmlHtmlPreview: (workspaceId: string, fileId: string) => Promise<string>
  analyzeFile: (
    workspaceId: string,
    fileId: string,
    opts?: { preferredProvider?: LLMProviderType }
  ) => Promise<DocumentAnalysisOutcome>
  adviseOnFile?: (
    workspaceId: string,
    fileId: string,
    question?: string
  ) => Promise<{ advice: string; providerUsed: string }>
  analyzeFilesBatch: (
    workspaceId: string,
    fileIds: string[],
    opts?: { preferredProvider?: LLMProviderType }
  ) => Promise<{ jobId: string; done: number; total: number; cancelled: boolean }>
  cancelBatchAnalyze: () => Promise<void>
  batchApproveCleanXml: (workspaceId: string, fileIds: string[]) => Promise<{ approved: number; skipped: number }>
  approveFileToTransaction: (workspaceId: string, fileId: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>
  splitFileItems: (workspaceId: string, fileId: string, items: LineItemDTO[], baseMeta: Record<string, unknown>) => Promise<Array<Record<string, unknown>>>
  deleteFile: (workspaceId: string, fileId: string, opts?: { force?: boolean }) => Promise<boolean>
  getFileRawUrl?: (workspaceId: string, fileId: string) => string
  revealFileInFolder?: (workspaceId: string, fileId: string) => Promise<boolean>

  // Batch Converter
  batchProcessXml: (workspaceId: string, files: IngestFilePayload[], saveToLedger: boolean) => Promise<BatchXmlResultItem[]>
  batchProcessXmlSession?: (workspaceId: string, files: IngestFilePayload[]) => Promise<{ batchId: string; items: BatchXmlResultItem[] }>
  commitBatchXmlSession?: (workspaceId: string, batchId: string, selectedIndices?: number[]) => Promise<{ batchId: string; items: BatchXmlResultItem[] }>
  renderParsedXmlHtml: (parsed: ParsedEInvoice, signature?: XmlSignatureVerification) => Promise<string>
  savePdfFromHtml: (defaultFilename: string, html: string) => Promise<{ savedPath?: string; canceled?: boolean }>
  saveBatchPdfsFromHtml: (items: Array<{ filename: string; html: string }>) => Promise<{ folderPath?: string; count: number; canceled?: boolean }>
  exportBatchXmlExcel?: (
    items: Array<{ filename: string; status: string; parsed?: ParsedEInvoice; signature?: XmlSignatureVerification; issueSummary?: string }>
  ) => Promise<{ savedPath?: string; canceled?: boolean }>

  // Transactions & Dashboard
  listTransactions: (workspaceId: string, filters?: Record<string, unknown>) => Promise<{
    rows: Array<Record<string, unknown>>
    total: number
    summary?: { preTaxSum: number; vatSum: number; totalSum: number }
  }>
  getTransactionDetail: (workspaceId: string, id: string) => Promise<Record<string, unknown> | null>
  createTransaction: (workspaceId: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>
  updateTransaction: (workspaceId: string, id: string, patch: Record<string, unknown>, repostJournal?: boolean) => Promise<Record<string, unknown>>
  bulkUpdateTransactions: (workspaceId: string, ids: string[], patch: Record<string, unknown>) => Promise<number>
  deleteTransactions: (workspaceId: string, ids: string[], opts?: { restoreFilesToInbox?: boolean }) => Promise<number>
  reopenTransactionToInbox: (workspaceId: string, txId: string) => Promise<{ restoredFileIds: string[] }>
  getDashboardStats: (workspaceId: string, dateFrom?: string, dateTo?: string) => Promise<Record<string, unknown>>
  getSidebarBadgeCounts: (workspaceId: string) => Promise<WorkspaceBadgeCounts>
  searchGlobal: (workspaceId: string, query: string) => Promise<{
    transactions: Array<Record<string, unknown>>
    counterparties: Array<Record<string, unknown>>
  }>
  lookupFxRate: (workspaceId: string, from: string, to: string, date: string) => Promise<{ rate: string; source: string; rateDate: string; cached: boolean }>

  // Accounting, Counterparties & Bank
  listJournalEntries: (workspaceId: string, opts?: { dateFrom?: string; dateTo?: string; limit?: number }) => Promise<Array<Record<string, unknown>>>
  updateJournalLine: (lineId: string, patch: Record<string, unknown>) => Promise<void>
  createManualJournalEntry: (
    workspaceId: string,
    input: {
      voucherNo?: string
      voucherDate: string
      description: string
      lines: Array<{ debitAccount: string; creditAccount: string; amountVnd: number; description?: string }>
    }
  ) => Promise<{ id: string; voucherNo: string }>
  postVatClosingEntry: (
    workspaceId: string,
    input: { dateFrom?: string; dateTo?: string; voucherDate: string }
  ) => Promise<{ posted: boolean; amountVnd: number; voucherNo?: string; message?: string }>
  getFinancialStatements?: (
    workspaceId: string,
    opts?: { dateFrom?: string; dateTo?: string; compareDateFrom?: string; compareDateTo?: string }
  ) => Promise<FinancialStatementsReport>
  postPeriodClosingEntry?: (
    workspaceId: string,
    input: { dateFrom?: string; dateTo?: string; voucherDate: string; accrueCit?: boolean; citRatePct?: number }
  ) => Promise<PeriodClosingResult>
  getVatDeclaration01?: (
    workspaceId: string,
    opts?: {
      dateFrom?: string
      dateTo?: string
      priorCarryForwardVnd?: number
      autoExcludeNonCashFromCt25?: boolean
      ct37AdjustDecreaseVnd?: number
      ct38AdjustIncreaseVnd?: number
    }
  ) => Promise<VatDeclaration01Report>
  exportHtkk01GtgtXml?: (
    workspaceId: string,
    opts?: {
      dateFrom?: string
      dateTo?: string
      priorCarryForwardVnd?: number
      autoExcludeNonCashFromCt25?: boolean
      ct37AdjustDecreaseVnd?: number
      ct38AdjustIncreaseVnd?: number
    }
  ) => Promise<{ savedPath?: string; canceled?: boolean }>
  exportFinancialStatementsExcel?: (
    workspaceId: string,
    opts?: { dateFrom?: string; dateTo?: string; compareDateFrom?: string; compareDateTo?: string }
  ) => Promise<{ savedPath?: string; canceled?: boolean }>
  exportGeneralJournalExcel?: (
    workspaceId: string,
    opts?: { dateFrom?: string; dateTo?: string }
  ) => Promise<{ savedPath?: string; canceled?: boolean }>
  exportCashBankBookExcel?: (
    workspaceId: string,
    kind: "cash_s07" | "bank_s08",
    opts?: { dateFrom?: string; dateTo?: string }
  ) => Promise<{ savedPath?: string; canceled?: boolean }>
  getCitDeclaration03?: (
    workspaceId: string,
    opts?: {
      dateFrom?: string
      dateTo?: string
      citRatePct?: number
      priorLossCarryForwardVnd?: number
      provisionalCitPaidVnd?: number
      manualUpwardAdjustmentVnd?: number
      manualDownwardAdjustmentVnd?: number
      persistSettings?: boolean
      resetProvisionalToAuto?: boolean
    }
  ) => Promise<CitDeclaration03Report>
  exportHtkk03TndnXml?: (
    workspaceId: string,
    opts?: {
      dateFrom?: string
      dateTo?: string
      citRatePct?: number
      priorLossCarryForwardVnd?: number
      provisionalCitPaidVnd?: number
      manualUpwardAdjustmentVnd?: number
      manualDownwardAdjustmentVnd?: number
    }
  ) => Promise<{ savedPath?: string; canceled?: boolean }>
  exportCitDeclaration03Excel?: (
    workspaceId: string,
    opts?: {
      dateFrom?: string
      dateTo?: string
      citRatePct?: number
      priorLossCarryForwardVnd?: number
      provisionalCitPaidVnd?: number
      manualUpwardAdjustmentVnd?: number
      manualDownwardAdjustmentVnd?: number
    }
  ) => Promise<{ savedPath?: string; canceled?: boolean }>
  getHkdDeclaration01Cnkd?: (
    workspaceId: string,
    opts?: {
      dateFrom?: string
      dateTo?: string
      primarySector?: HkdTaxSectorCode
      annualExemptThresholdVnd?: number
      persistSettings?: boolean
    }
  ) => Promise<HkdDeclaration01CnkdReport>
  exportHtkk01CnkdXml?: (
    workspaceId: string,
    opts?: {
      dateFrom?: string
      dateTo?: string
      primarySector?: HkdTaxSectorCode
      annualExemptThresholdVnd?: number
    }
  ) => Promise<{ savedPath?: string; canceled?: boolean }>
  reconcileGdtInvoices?: (
    workspaceId: string,
    params: {
      direction: TransactionDirection
      dateFrom?: string
      dateTo?: string
      gdtInvoices?: GdtInvoiceSummary[]
      file?: { filename: string; base64: string }
    }
  ) => Promise<GdtReconciliationReport>
  exportGdtReconciliationExcel?: (
    workspaceId: string,
    report: GdtReconciliationReport
  ) => Promise<{ savedPath?: string; canceled?: boolean }>
  autoConfirmHighConfidenceBankMatches?: (
    workspaceId: string,
    minConfidence?: number
  ) => Promise<{ confirmed: number; confirmedInvoices?: number; skippedLocked: number; minConfidence: number }>
  exportBankReconciliationExcel?: (
    workspaceId: string
  ) => Promise<{ savedPath?: string; canceled?: boolean }>
  getTrialBalance: (workspaceId: string, opts?: { dateFrom?: string; dateTo?: string }) => Promise<TrialBalanceRow[]>
  listOpeningBalances?: (workspaceId: string) => Promise<OpeningBalanceRow[]>
  saveOpeningBalances?: (workspaceId: string, rows: OpeningBalanceRow[]) => Promise<OpeningBalanceRow[]>
  getAccountLedger?: (
    workspaceId: string,
    accountCode: string,
    opts?: { dateFrom?: string; dateTo?: string }
  ) => Promise<{
    accountCode: string
    accountName: string
    openingBalance: number
    rows: AccountLedgerRow[]
    totalDebit: number
    totalCredit: number
    closingBalance: number
  }>
  exportAccountLedgerExcel?: (
    workspaceId: string,
    accountCode: string,
    opts?: { dateFrom?: string; dateTo?: string }
  ) => Promise<{ savedPath?: string; canceled?: boolean }>
  exportHkdBookExcel?: (
    workspaceId: string,
    sectorCode: HkdTaxSectorCode,
    filters?: Record<string, unknown>
  ) => Promise<{ savedPath?: string; canceled?: boolean }>
  listCounterparties: (workspaceId: string) => Promise<Array<Record<string, unknown>>>
  updateCounterparty: (
    workspaceId: string,
    id: string,
    patch: { defaultCategoryCode?: string | null; defaultAccountCode?: string | null; riskNotes?: string | null }
  ) => Promise<Array<Record<string, unknown>>>
  batchRefreshCounterparties: (workspaceId: string) => Promise<{ checked: number; updated: number }>
  refreshCounterpartyRisk: (workspaceId: string, taxCode: string) => Promise<Record<string, unknown>>
  importBankStatement: (workspaceId: string, filename: string, base64: string, bankCode: string) => Promise<Record<string, unknown>>
  listBankStatements: (workspaceId: string) => Promise<Array<Record<string, unknown>>>
  addBankMatch?: (workspaceId: string, statementId: string, transactionId: string, allocatedAmountVnd?: number) => Promise<void>
  removeBankMatch?: (workspaceId: string, statementId: string, transactionId?: string) => Promise<void>
  confirmBankMatch: (workspaceId: string, statementId: string, transactionId: string) => Promise<void>
  unmatchBankStatement: (workspaceId: string, statementId: string) => Promise<void>
  quickPostBankStatement: (
    workspaceId: string,
    statementId: string,
    input: { kind: "bank_fee" | "interest" | "cash_transfer" | "custom"; name?: string; categoryCode?: string; counterAccountCode?: string }
  ) => Promise<Record<string, unknown>>

  // Mini-Apps & Import/Export/Backup
  getAppData: (workspaceId: string, app: string) => Promise<Record<string, unknown>>
  saveAppData: (workspaceId: string, app: string, data: Record<string, unknown>) => Promise<Record<string, unknown>>
  saveEmailServer: (workspaceId: string, serverInput: Record<string, unknown>) => Promise<Record<string, unknown>>
  syncEmailNow: (workspaceId: string, serverId: string) => Promise<{ imported: number; maxUid: number }>
  fetchGdtCaptcha: () => Promise<GdtCaptchaChallenge>
  gdtLoginAndQuery: (params: {
    username: string
    password: string
    captchaKey: string
    captchaValue: string
    direction: TransactionDirection
    fromDateDmy: string
    toDateDmy: string
  }) => Promise<{ token: string; invoices: GdtInvoiceSummary[] }>
  gdtDownloadAndIngest: (params: {
    workspaceId: string
    token: string
    invoices: GdtInvoiceSummary[]
  }) => Promise<{ imported: number }>
  exportReport: (
    workspaceId: string,
    kind: "htkk_in" | "htkk_out" | "misa_in" | "misa_out" | "fast_bravo" | "csv" | "zip",
    filters?: Record<string, unknown>
  ) => Promise<{ savedPath?: string; canceled?: boolean }>
  previewTabularImport: (filename: string, base64: string) => Promise<{ headers: string[]; rows: string[][]; suggestedMapping: Record<string, string> }>
  commitTabularImport: (
    workspaceId: string,
    headers: string[],
    rows: string[][],
    mapping: Record<string, string>,
    direction: TransactionDirection
  ) => Promise<{ imported: number }>
  renderOutgoingInvoiceHtml: (data: OutgoingInvoiceTemplateData) => Promise<string>
  exportBackupZip: (workspaceId: string) => Promise<{ savedPath?: string; canceled?: boolean }>
  restoreBackupZip: () => Promise<{ workspaceId: string; restoredTransactions: number; restoredFiles: number } | { canceled: true }>

  // Round 4: AI Copilot, Tax Risk Audit, Cashflow Forecast, AR/AP Aging, Fixed Assets, Smart Rules & MCP Hub
  runTaxAudit: (workspaceId: string) => Promise<TaxAuditReport>
  getCashflowAnalytics: (workspaceId: string, months?: number) => Promise<CashflowAnalytics>
  getArApAging: (workspaceId: string, asOfDate?: string) => Promise<ArApAgingReport>
  exportArApAgingExcel?: (workspaceId: string, asOfDate?: string) => Promise<{ savedPath?: string; canceled?: boolean }>
  listSmartRules: (workspaceId: string) => Promise<SmartRuleDTO[]>
  upsertSmartRule: (workspaceId: string, input: Record<string, unknown>) => Promise<SmartRuleDTO>
  deleteSmartRule: (workspaceId: string, id: string) => Promise<boolean>
  proposeSmartRules: (
    workspaceId: string
  ) => Promise<
    Array<{
      name: string
      matchField: "merchantTaxCode" | "merchant"
      pattern: string
      direction: "input" | "output"
      assignCategoryCode: string
      occurrences: number
    }>
  >
  applySmartRulesToLedger: (workspaceId: string) => Promise<{ updatedCount: number }>
  listFixedAssets: (workspaceId: string) => Promise<FixedAssetDTO[]>
  createFixedAsset: (workspaceId: string, input: Record<string, unknown>) => Promise<FixedAssetDTO>
  deleteFixedAsset: (workspaceId: string, id: string) => Promise<boolean>
  runMonthlyDepreciation: (
    workspaceId: string,
    periodYm: string
  ) => Promise<{ postedCount: number; totalAmountVnd: number; voucherNo?: string }>
  reverseDepreciationPeriod?: (
    workspaceId: string,
    periodYm: string
  ) => Promise<{ reversedCount: number; reversedAmountVnd: number; periodYm: string }>
  disposeFixedAsset?: (
    workspaceId: string,
    assetId: string,
    input: { disposalDate: string; proceedsVnd?: number; paymentAccount?: string; note?: string }
  ) => Promise<{
    asset: FixedAssetDTO
    voucherNo: string
    entryId: string
    netBookValueVnd: number
    proceedsVnd: number
    gainLossVnd: number
  }>
  // PIT (05/KK-TNCN & 05/QTT-TNCN)
  listPitEmployees?: (workspaceId: string) => Promise<PitEmployeeDTO[]>
  upsertPitEmployee?: (workspaceId: string, input: Record<string, unknown>) => Promise<PitEmployeeDTO>
  deletePitEmployee?: (workspaceId: string, id: string) => Promise<boolean>
  listPitPayrollEntries?: (
    workspaceId: string,
    opts?: { periodYm?: string; year?: number; quarter?: number }
  ) => Promise<PitPayrollEntryDTO[]>
  postPitPayrollEntry?: (workspaceId: string, input: Record<string, unknown>) => Promise<PitPayrollEntryDTO>
  deletePitPayrollEntry?: (workspaceId: string, id: string) => Promise<boolean>
  getPitDeclaration05?: (
    workspaceId: string,
    opts?: {
      formCode?: "05/KK-TNCN" | "05/QTT-TNCN"
      taxPeriodType?: "monthly" | "quarterly" | "annual"
      year?: number
      periodNumber?: number
      periodYm?: string
    }
  ) => Promise<PitDeclaration05Report>
  exportHtkk05TncnXml?: (
    workspaceId: string,
    opts?: {
      formCode?: "05/KK-TNCN" | "05/QTT-TNCN"
      taxPeriodType?: "monthly" | "quarterly" | "annual"
      year?: number
      periodNumber?: number
      periodYm?: string
    }
  ) => Promise<{ savedPath?: string; canceled?: boolean }>
  // Inventory / Stock Card (TK 152/156 + 632)
  listInventoryItems?: (workspaceId: string) => Promise<InventoryItemDTO[]>
  upsertInventoryItem?: (workspaceId: string, input: Record<string, unknown>) => Promise<InventoryItemDTO>
  deleteInventoryItem?: (workspaceId: string, id: string) => Promise<boolean>
  recordInventoryMovement?: (
    workspaceId: string,
    input: Record<string, unknown>
  ) => Promise<{ movement: InventoryMovementDTO; item: InventoryItemDTO }>
  getInventoryStockCard?: (
    workspaceId: string,
    itemId: string,
    opts?: { dateFrom?: string; dateTo?: string }
  ) => Promise<InventoryStockCardReport>
  // T-CRM <-> T-Tax Bridge
  receiveCrmInvoice?: (
    workspaceId: string,
    payload: CrmInvoicePayload
  ) => Promise<{
    crmInvoiceId: string
    transactionId: string
    invoiceNumber?: string | null
    totalAmount: number
    status: "imported" | "duplicate"
  }>
  importCrmInvoices?: (
    workspaceId: string,
    opts?: {
      invoices?: CrmInvoicePayload[]
      crmBaseUrl?: string
      bearerToken?: string
      dateFrom?: string
      dateTo?: string
    }
  ) => Promise<CrmInvoiceImportResult>
  listAiSessions: (workspaceId: string) => Promise<AiCopilotSession[]>
  listAiMessages: (sessionId: string) => Promise<AiCopilotMessage[]>
  deleteAiSession: (workspaceId: string, sessionId: string) => Promise<boolean>
  chatWithCopilot: (
    workspaceId: string,
    params: {
      sessionId?: string
      prompt: string
      attachments?: CopilotAttachmentInput[]
      preferredProvider?: LLMProviderType
    }
  ) => Promise<{ session: AiCopilotSession; userMessage: AiCopilotMessage; assistantMessage: AiCopilotMessage }>
  getMcpCatalog: () => Promise<{
    version: string
    tools: Array<{
      name: string
      title: string
      description: string
      readOnly: boolean
      category: "read" | "analytics" | "write"
      sampleArgs: Record<string, unknown>
    }>
    resources: Array<{ uri: string; title: string; mimeType: string }>
    prompts: Array<{ name: string; title: string; description: string }>
    stdioCliHint: string
  }>
  getMcpHostStatus: () => Promise<McpHostStatus>
  startMcpHost: (port?: number) => Promise<McpHostStatus>
  stopMcpHost: () => Promise<McpHostStatus>
  rotateMcpToken: () => Promise<McpHostStatus>
  getMuseMcpStatus: (reveal?: boolean) => Promise<MuseMcpStatus>
  updateMuseMcpConfig: (patch: { enabled?: boolean; permission?: MusePermissionTier }) => Promise<MuseMcpStatus>
  rotateMuseMcpToken: () => Promise<MuseMcpStatus>
  invokeBuiltInMcpTool: (
    workspaceId: string,
    toolName: string,
    args: Record<string, unknown>
  ) => Promise<{ isError: boolean; text: string; structuredContent?: unknown; durationMs: number }>
  listExternalMcpServers: (workspaceId: string) => Promise<ExternalMcpServerConfig[]>
  saveExternalMcpServer: (workspaceId: string, cfg: ExternalMcpServerConfig) => Promise<ExternalMcpServerConfig[]>
  deleteExternalMcpServer: (workspaceId: string, id: string) => Promise<ExternalMcpServerConfig[]>
  testExternalMcpServer: (
    workspaceId: string,
    cfg: ExternalMcpServerConfig
  ) => Promise<{
    ok: boolean
    tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>
    message: string
  }>
  callExternalMcpTool: (
    cfg: ExternalMcpServerConfig,
    toolName: string,
    args: Record<string, unknown>
  ) => Promise<{ isError: boolean; text: string; structuredContent?: unknown }>
  // v0.4.0 Rust Engine + Tax Risk Scanner + Bank Sync + HTKK Validator + Audit Defense Pack
  getRustEngineStatus?: () => Promise<RustEngineStatus>
  getTaxRiskBlacklist?: (workspaceId: string) => Promise<TaxRiskBlacklistEntry[]>
  saveTaxRiskBlacklist?: (workspaceId: string, input: TaxRiskBlacklistEntry[] | string) => Promise<TaxRiskBlacklistEntry[]>
  scanWorkspaceTaxRisks?: (
    workspaceId: string,
    opts?: { dateFrom?: string; dateTo?: string; forceRefresh?: boolean }
  ) => Promise<{
    checkedCount: number
    riskCount: number
    closedCount: number
    inactiveCount: number
    results: Array<Record<string, unknown>>
    auditReport: TaxAuditReport
  }>
  getBankSyncConnections?: (workspaceId: string) => Promise<BankSyncConnectionConfig[]>
  saveBankSyncConnections?: (workspaceId: string, configs: BankSyncConnectionConfig[]) => Promise<BankSyncConnectionConfig[]>
  syncBankConnectionNow?: (
    workspaceId: string,
    connectionId: string
  ) => Promise<{ ok: boolean; fetched: number; inserted: number; skippedDuplicates: number; skippedLocked: number; autoMatched: number }>
  validateHtkkDeclaration?: (
    workspaceId: string,
    formCode: HtkkFormCode,
    opts?: Record<string, unknown>
  ) => Promise<HtkkValidationReport>
  exportAuditDefensePack?: (
    workspaceId: string,
    opts?: { dateFrom?: string; dateTo?: string; transactionIds?: string[] }
  ) => Promise<{
    savedPath?: string
    canceled?: boolean
    filename?: string
    entryCount?: number
    engineUsed?: "rust" | "js-fallback"
    sha256Hex?: string
  }>
  exportNativeInvoicePdf?: (
    parsed: ParsedEInvoice,
    signature?: XmlSignatureVerification,
    defaultFilename?: string
  ) => Promise<{ savedPath?: string; canceled?: boolean }>
}

const TransportContext = createContext<TTaxTransport | null>(null)

export function TransportProvider({ transport, children }: { transport: TTaxTransport; children: React.ReactNode }) {
  return React.createElement(TransportContext.Provider, { value: transport }, children)
}

export function useTransport(): TTaxTransport {
  const ctx = useContext(TransportContext)
  if (!ctx) throw new Error("useTransport must be used inside TransportProvider")
  return ctx
}

export async function smartIngestFileList(
  transport: TTaxTransport,
  workspaceId: string,
  fileList: FileList | File[],
  source: "upload" | "drop" | "email" | "gdt" | "tray" = "upload"
) {
  const arr = Array.from(fileList)
  const paths = transport.getNativeFilePaths?.(arr) ?? []
  if (transport.ingestFilePaths && paths.length === arr.length && paths.every((p) => Boolean(p))) {
    return transport.ingestFilePaths(workspaceId, paths, source)
  }
  const payloads = await Promise.all(arr.map(fileToPayload))
  return transport.ingestFiles(workspaceId, payloads, source)
}

export async function fileToPayload(file: File): Promise<IngestFilePayload> {
  const buf = await file.arrayBuffer()
  let binary = ""
  const bytes = new Uint8Array(buf)
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return {
    filename: file.name,
    mimetype: file.type || "application/octet-stream",
    base64: btoa(binary)
  }
}

export function createHttpTransport(baseUrl = "/api"): TTaxTransport {
  const post = async <T>(path: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(body ?? {})
    })
    if (!res.ok) {
      if (res.status === 401) window.dispatchEvent(new Event("ttax:auth-required"))
      const errText = await res.text()
      throw new Error(errText || `HTTP ${res.status}`)
    }
    return res.json() as Promise<T>
  }

  const downloadFile = async (path: string, body: unknown, fallbackName: string) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(body)
    })
    if (!res.ok) {
      if (res.status === 401) window.dispatchEvent(new Event("ttax:auth-required"))
      throw new Error(await res.text())
    }
    const blob = await res.blob()
    const disp = res.headers.get("Content-Disposition") || ""
    const match = disp.match(/filename="?([^"]+)"?/)
    const filename = match?.[1] || fallbackName
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    return { savedPath: filename }
  }

  return {
    platform: "web",
    isDesktop: false,
    listWorkspaces: () => post("/rpc", { method: "listWorkspaces" }),
    setActiveWorkspace: async (wsId) => { await post("/rpc", { method: "setActiveWorkspace", args: [wsId] }) },
    createWorkspace: (input) => post("/rpc", { method: "createWorkspace", args: [input] }),
    updateWorkspace: (wsId, patch) => post("/rpc", { method: "updateWorkspace", args: [wsId, patch] }),
    getSettings: (wsId) => post("/rpc", { method: "getSettings", args: [wsId] }),
    setSetting: (wsId, code, value) => post("/rpc", { method: "setSetting", args: [wsId, code, value] }),
    getLLMProviders: (wsId) => post("/rpc", { method: "getLLMProviders", args: [wsId] }),
    saveLLMProviders: (wsId, providers) => post("/rpc", { method: "saveLLMProviders", args: [wsId, providers] }),
    testLLMProvider: (config, wsId) => post("/rpc", { method: "testLLMProvider", args: [config, wsId] }),
    discoverOllamaModels: (baseUrl) => post("/rpc", { method: "discoverOllamaModels", args: [baseUrl] }),
    discoverMuse2Api: (baseUrl, apiKey, wsId) => post("/rpc", { method: "discoverMuse2Api", args: [baseUrl, apiKey, wsId] }),
    listCategories: (wsId) => post("/rpc", { method: "listCategories", args: [wsId] }),
    upsertCategory: (wsId, d) => post("/rpc", { method: "upsertCategory", args: [wsId, d] }),
    deleteCategory: (wsId, id) => post("/rpc", { method: "deleteCategory", args: [wsId, id] }),
    listProjects: (wsId) => post("/rpc", { method: "listProjects", args: [wsId] }),
    upsertProject: (wsId, d) => post("/rpc", { method: "upsertProject", args: [wsId, d] }),
    deleteProject: (wsId, id) => post("/rpc", { method: "deleteProject", args: [wsId, id] }),
    listFields: (wsId) => post("/rpc", { method: "listFields", args: [wsId] }),
    upsertField: (wsId, d) => post("/rpc", { method: "upsertField", args: [wsId, d] }),
    deleteField: (wsId, id) => post("/rpc", { method: "deleteField", args: [wsId, id] }),
    listCurrencies: (wsId) => post("/rpc", { method: "listCurrencies", args: [wsId] }),
    listAccounts: (wsId, reg) => post("/rpc", { method: "listAccounts", args: [wsId, reg] }),
    listLegalRules: () => post("/rpc", { method: "listLegalRules", args: [] }),
    ingestFiles: (wsId, files, source) => post("/rpc", { method: "ingestFiles", args: [wsId, files, source] }),
    listFiles: (wsId, unreviewedOnly) => post("/rpc", { method: "listFiles", args: [wsId, unreviewedOnly] }),
    readFilePreview: (wsId, fileId) => post("/rpc", { method: "readFilePreview", args: [wsId, fileId] }),
    renderXmlHtmlPreview: (wsId, fileId) => post("/rpc", { method: "renderXmlHtmlPreview", args: [wsId, fileId] }),
    extractDocumentText: (wsId, fileId, opts, requestId) => post("/rpc", { method: "extractDocumentText", args: [wsId, fileId, opts, requestId] }),
    cancelDocumentExtraction: async (requestId) => { await post("/rpc", { method: "cancelDocumentExtraction", args: [requestId] }) },
    analyzeFile: (wsId, fileId, opts) => post("/rpc", { method: "analyzeFile", args: [wsId, fileId, opts] }),
    adviseOnFile: (wsId, fileId, question) => post("/rpc", { method: "adviseOnFile", args: [wsId, fileId, question] }),
    analyzeFilesBatch: (wsId, fileIds, opts) => post("/rpc", { method: "analyzeFilesBatch", args: [wsId, fileIds, opts] }),
    cancelBatchAnalyze: async () => {
      await post("/rpc", { method: "cancelBatchAnalyze", args: [] })
    },
    batchApproveCleanXml: (wsId, fileIds) => post("/rpc", { method: "batchApproveCleanXml", args: [wsId, fileIds] }),
    approveFileToTransaction: (wsId, fileId, input) => post("/rpc", { method: "approveFileToTransaction", args: [wsId, fileId, input] }),
    splitFileItems: (wsId, fileId, items, meta) => post("/rpc", { method: "splitFileItems", args: [wsId, fileId, items, meta] }),
    deleteFile: (wsId, fileId, opts) => post("/rpc", { method: "deleteFile", args: [wsId, fileId, opts] }),
    getFileRawUrl: (wsId, fileId) => `${baseUrl}/files/${encodeURIComponent(wsId)}/${encodeURIComponent(fileId)}/raw`,
    revealFileInFolder: (wsId, fileId) => post("/rpc", { method: "revealFileInFolder", args: [wsId, fileId] }),
    batchProcessXml: (wsId, files, save) => post("/rpc", { method: "batchProcessXml", args: [wsId, files, save] }),
    batchProcessXmlSession: (wsId, files) => post("/rpc", { method: "batchProcessXmlSession", args: [wsId, files] }),
    commitBatchXmlSession: (wsId, batchId, selectedIndices) =>
      post("/rpc", { method: "commitBatchXmlSession", args: [wsId, batchId, selectedIndices] }),
    exportBatchXmlExcel: (items) =>
      downloadFile("/export-custom", { type: "batch_xml", items }, "ket_qua_quet_xml.xlsx"),
    renderParsedXmlHtml: (parsed, sig) => post("/rpc", { method: "renderParsedXmlHtml", args: [parsed, sig] }),
    savePdfFromHtml: async () => { throw new Error("Xuất PDF bằng trình in yêu cầu T-Tax Desktop.") },
    saveBatchPdfsFromHtml: async () => { throw new Error("Xuất PDF hàng loạt yêu cầu T-Tax Desktop.") },
    listTransactions: (wsId, filters) => post("/rpc", { method: "listTransactions", args: [wsId, filters] }),
    getTransactionDetail: (wsId, id) => post("/rpc", { method: "getTransactionDetail", args: [wsId, id] }),
    createTransaction: (wsId, input) => post("/rpc", { method: "createTransaction", args: [wsId, input] }),
    updateTransaction: (wsId, id, patch, repost) => post("/rpc", { method: "updateTransaction", args: [wsId, id, patch, repost] }),
    bulkUpdateTransactions: (wsId, ids, patch) => post("/rpc", { method: "bulkUpdateTransactions", args: [wsId, ids, patch] }),
    deleteTransactions: (wsId, ids, opts) => post("/rpc", { method: "deleteTransactions", args: [wsId, ids, opts] }),
    reopenTransactionToInbox: (wsId, txId) => post("/rpc", { method: "reopenTransactionToInbox", args: [wsId, txId] }),
    getDashboardStats: (wsId, from, to) => post("/rpc", { method: "getDashboardStats", args: [wsId, from, to] }),
    getSidebarBadgeCounts: (wsId) => post("/rpc", { method: "getSidebarBadgeCounts", args: [wsId] }),
    searchGlobal: (wsId, q) => post("/rpc", { method: "searchGlobal", args: [wsId, q] }),
    lookupFxRate: (wsId, from, to, date) => post("/rpc", { method: "lookupFxRate", args: [wsId, from, to, date] }),
    listJournalEntries: (wsId, opts) => post("/rpc", { method: "listJournalEntries", args: [wsId, opts] }),
    updateJournalLine: (id, patch) => post("/rpc", { method: "updateJournalLine", args: [id, patch] }),
    createManualJournalEntry: (wsId, inp) => post("/rpc", { method: "createManualJournalEntry", args: [wsId, inp] }),
    postVatClosingEntry: (wsId, inp) => post("/rpc", { method: "postVatClosingEntry", args: [wsId, inp] }),
    getFinancialStatements: (wsId, opts) => post("/rpc", { method: "getFinancialStatements", args: [wsId, opts] }),
    postPeriodClosingEntry: (wsId, inp) => post("/rpc", { method: "postPeriodClosingEntry", args: [wsId, inp] }),
    getVatDeclaration01: (wsId, opts) => post("/rpc", { method: "getVatDeclaration01", args: [wsId, opts] }),
    exportHtkk01GtgtXml: (wsId, opts) =>
      downloadFile(
        "/export-custom",
        {
          type: "vat01_xml",
          workspaceId: wsId,
          filters: { dateFrom: opts?.dateFrom, dateTo: opts?.dateTo },
          priorCarryForwardVnd: opts?.priorCarryForwardVnd,
          autoExcludeNonCashFromCt25: opts?.autoExcludeNonCashFromCt25,
          ct37AdjustDecreaseVnd: opts?.ct37AdjustDecreaseVnd,
          ct38AdjustIncreaseVnd: opts?.ct38AdjustIncreaseVnd
        },
        "01_GTGT_HTKK.xml"
      ),
    exportFinancialStatementsExcel: (wsId, opts) =>
      downloadFile("/export-custom", { type: "financial_statements", workspaceId: wsId, filters: opts }, "bctc_b01_b02_b03.xlsx"),
    exportGeneralJournalExcel: (wsId, opts) =>
      downloadFile("/export-custom", { type: "general_journal", workspaceId: wsId, filters: opts }, "so_nhat_ky_chung_S03a.xlsx"),
    exportCashBankBookExcel: (wsId, kind, opts) =>
      downloadFile(
        "/export-custom",
        { type: kind, workspaceId: wsId, filters: opts },
        kind === "cash_s07" ? "so_quy_tien_mat_S07.xlsx" : "so_tien_gui_nh_S08.xlsx"
      ),
    getCitDeclaration03: (wsId, opts) => post("/rpc", { method: "getCitDeclaration03", args: [wsId, opts] }),
    exportHtkk03TndnXml: (wsId, opts) =>
      downloadFile("/export-custom", { type: "cit03_xml", workspaceId: wsId, filters: opts }, "03_TNDN_HTKK.xml"),
    exportCitDeclaration03Excel: (wsId, opts) =>
      downloadFile("/export-custom", { type: "cit03_excel", workspaceId: wsId, filters: opts }, "03_TNDN_quyet_toan.xlsx"),
    getHkdDeclaration01Cnkd: (wsId, opts) => post("/rpc", { method: "getHkdDeclaration01Cnkd", args: [wsId, opts] }),
    exportHtkk01CnkdXml: (wsId, opts) =>
      downloadFile("/export-custom", { type: "hkd01_xml", workspaceId: wsId, filters: opts }, "01_CNKD_HTKK.xml"),
    reconcileGdtInvoices: (wsId, p) => post("/rpc", { method: "reconcileGdtInvoices", args: [wsId, p] }),
    exportGdtReconciliationExcel: (wsId, report) =>
      downloadFile("/export-custom", { type: "gdt_reconcile_excel", workspaceId: wsId, report }, "doi_chieu_gdt.xlsx"),
    autoConfirmHighConfidenceBankMatches: (wsId, minConfidence) =>
      post("/rpc", { method: "autoConfirmHighConfidenceBankMatches", args: [wsId, minConfidence] }),
    exportBankReconciliationExcel: (wsId) =>
      downloadFile("/export-custom", { type: "bank_reconcile_excel", workspaceId: wsId }, "doi_chieu_sao_ke.xlsx"),
    getTrialBalance: (wsId, opts) => post("/rpc", { method: "getTrialBalance", args: [wsId, opts] }),
    listOpeningBalances: (wsId) => post("/rpc", { method: "listOpeningBalances", args: [wsId] }),
    saveOpeningBalances: (wsId, rows) => post("/rpc", { method: "saveOpeningBalances", args: [wsId, rows] }),
    getAccountLedger: (wsId, accCode, opts) => post("/rpc", { method: "getAccountLedger", args: [wsId, accCode, opts] }),
    exportAccountLedgerExcel: (wsId, accCode, opts) =>
      downloadFile("/export-custom", { type: "ledger", workspaceId: wsId, accountCode: accCode, filters: opts }, `so_tk_${accCode}.xlsx`),
    exportHkdBookExcel: (wsId, sectorCode, filters) =>
      downloadFile("/export-custom", { type: "hkd", workspaceId: wsId, sectorCode, filters }, `so_hkd_${sectorCode}.xlsx`),
    listCounterparties: (wsId) => post("/rpc", { method: "listCounterparties", args: [wsId] }),
    updateCounterparty: (wsId, id, patch) => post("/rpc", { method: "updateCounterparty", args: [wsId, id, patch] }),
    batchRefreshCounterparties: (wsId) => post("/rpc", { method: "batchRefreshCounterparties", args: [wsId] }),
    refreshCounterpartyRisk: (wsId, mst) => post("/rpc", { method: "refreshCounterpartyRisk", args: [wsId, mst] }),
    importBankStatement: (wsId, fname, b64, code) => post("/rpc", { method: "importBankStatement", args: [wsId, fname, b64, code] }),
    listBankStatements: (wsId) => post("/rpc", { method: "listBankStatements", args: [wsId] }),
    addBankMatch: (wsId, sid, tid, amt) => post("/rpc", { method: "addBankMatch", args: [wsId, sid, tid, amt] }),
    removeBankMatch: (wsId, sid, tid) => post("/rpc", { method: "removeBankMatch", args: [wsId, sid, tid] }),
    confirmBankMatch: (wsId, sid, tid) => post("/rpc", { method: "confirmBankMatch", args: [wsId, sid, tid] }),
    unmatchBankStatement: (wsId, sid) => post("/rpc", { method: "unmatchBankStatement", args: [wsId, sid] }),
    quickPostBankStatement: (wsId, sid, inp) => post("/rpc", { method: "quickPostBankStatement", args: [wsId, sid, inp] }),
    getAppData: (wsId, app) => post("/rpc", { method: "getAppData", args: [wsId, app] }),
    saveAppData: (wsId, app, d) => post("/rpc", { method: "saveAppData", args: [wsId, app, d] }),
    saveEmailServer: (wsId, srv) => post("/rpc", { method: "saveEmailServer", args: [wsId, srv] }),
    syncEmailNow: (wsId, srvId) => post("/rpc", { method: "syncEmailNow", args: [wsId, srvId] }),
    fetchGdtCaptcha: () => post("/rpc", { method: "fetchGdtCaptcha", args: [] }),
    gdtLoginAndQuery: (p) => post("/rpc", { method: "gdtLoginAndQuery", args: [p] }),
    gdtDownloadAndIngest: (p) => post("/rpc", { method: "gdtDownloadAndIngest", args: [p] }),
    exportReport: (wsId, kind, filters) => downloadFile("/export", { workspaceId: wsId, kind, filters }, `t_tax_${kind}.xlsx`),
    previewTabularImport: (fname, b64) => post("/rpc", { method: "previewTabularImport", args: [fname, b64] }),
    commitTabularImport: (wsId, h, r, m, dir) => post("/rpc", { method: "commitTabularImport", args: [wsId, h, r, m, dir] }),
    renderOutgoingInvoiceHtml: (d) => post("/rpc", { method: "renderOutgoingInvoiceHtml", args: [d] }),
    exportBackupZip: (wsId) => downloadFile("/backup/export", { workspaceId: wsId }, "t_tax_backup.zip"),
    restoreBackupZip: async () =>
      new Promise((resolve, reject) => {
        const input = document.createElement("input")
        input.type = "file"
        input.accept = ".zip,application/zip"
        input.addEventListener("cancel", () => resolve({ canceled: true }))
        input.addEventListener("change", async () => {
          const file = input.files?.[0]
          if (!file) {
            resolve({ canceled: true })
            return
          }
          try {
            const payload = await fileToPayload(file)
            const res = await post<{ workspaceId: string; restoredTransactions: number; restoredFiles: number }>(
              "/backup/restore",
              { base64: payload.base64 }
            )
            resolve(res)
          } catch (err) {
            reject(err)
          }
        })
        input.click()
      }),
    runTaxAudit: (wsId) => post("/rpc", { method: "runTaxAudit", args: [wsId] }),
    getCashflowAnalytics: (wsId, months) => post("/rpc", { method: "getCashflowAnalytics", args: [wsId, months] }),
    getArApAging: (wsId, asOf) => post("/rpc", { method: "getArApAging", args: [wsId, asOf] }),
    exportArApAgingExcel: (wsId, asOf) =>
      downloadFile("/export-custom", { type: "aging", workspaceId: wsId, asOfDate: asOf }, "cong_no_ar_ap.xlsx"),
    listSmartRules: (wsId) => post("/rpc", { method: "listSmartRules", args: [wsId] }),
    upsertSmartRule: (wsId, inp) => post("/rpc", { method: "upsertSmartRule", args: [wsId, inp] }),
    deleteSmartRule: (wsId, id) => post("/rpc", { method: "deleteSmartRule", args: [wsId, id] }),
    proposeSmartRules: (wsId) => post("/rpc", { method: "proposeSmartRules", args: [wsId] }),
    applySmartRulesToLedger: (wsId) => post("/rpc", { method: "applySmartRulesToLedger", args: [wsId] }),
    listFixedAssets: (wsId) => post("/rpc", { method: "listFixedAssets", args: [wsId] }),
    createFixedAsset: (wsId, inp) => post("/rpc", { method: "createFixedAsset", args: [wsId, inp] }),
    deleteFixedAsset: (wsId, id) => post("/rpc", { method: "deleteFixedAsset", args: [wsId, id] }),
    runMonthlyDepreciation: (wsId, ym) => post("/rpc", { method: "runMonthlyDepreciation", args: [wsId, ym] }),
    reverseDepreciationPeriod: (wsId, ym) => post("/rpc", { method: "reverseDepreciationPeriod", args: [wsId, ym] }),
    disposeFixedAsset: (wsId, aid, inp) => post("/rpc", { method: "disposeFixedAsset", args: [wsId, aid, inp] }),
    listPitEmployees: (wsId) => post("/rpc", { method: "listPitEmployees", args: [wsId] }),
    upsertPitEmployee: (wsId, inp) => post("/rpc", { method: "upsertPitEmployee", args: [wsId, inp] }),
    deletePitEmployee: (wsId, id) => post("/rpc", { method: "deletePitEmployee", args: [wsId, id] }),
    listPitPayrollEntries: (wsId, opts) => post("/rpc", { method: "listPitPayrollEntries", args: [wsId, opts] }),
    postPitPayrollEntry: (wsId, inp) => post("/rpc", { method: "postPitPayrollEntry", args: [wsId, inp] }),
    deletePitPayrollEntry: (wsId, id) => post("/rpc", { method: "deletePitPayrollEntry", args: [wsId, id] }),
    getPitDeclaration05: (wsId, opts) => post("/rpc", { method: "getPitDeclaration05", args: [wsId, opts] }),
    exportHtkk05TncnXml: (wsId, opts) =>
      downloadFile("/export-custom", { type: "pit05_xml", workspaceId: wsId, filters: opts }, "05_TNCN_HTKK.xml"),
    listInventoryItems: (wsId) => post("/rpc", { method: "listInventoryItems", args: [wsId] }),
    upsertInventoryItem: (wsId, inp) => post("/rpc", { method: "upsertInventoryItem", args: [wsId, inp] }),
    deleteInventoryItem: (wsId, id) => post("/rpc", { method: "deleteInventoryItem", args: [wsId, id] }),
    recordInventoryMovement: (wsId, inp) => post("/rpc", { method: "recordInventoryMovement", args: [wsId, inp] }),
    getInventoryStockCard: (wsId, itemId, opts) => post("/rpc", { method: "getInventoryStockCard", args: [wsId, itemId, opts] }),
    receiveCrmInvoice: (wsId, payload) => post("/rpc", { method: "receiveCrmInvoice", args: [wsId, payload] }),
    importCrmInvoices: (wsId, opts) => post("/rpc", { method: "importCrmInvoices", args: [wsId, opts] }),
    listAiSessions: (wsId) => post("/rpc", { method: "listAiSessions", args: [wsId] }),
    listAiMessages: (sid) => post("/rpc", { method: "listAiMessages", args: [sid] }),
    deleteAiSession: (wsId, sid) => post("/rpc", { method: "deleteAiSession", args: [wsId, sid] }),
    chatWithCopilot: (wsId, p) => post("/rpc", { method: "chatWithCopilot", args: [wsId, p] }),
    getMcpCatalog: () => post("/rpc", { method: "getMcpCatalog", args: [] }),
    getMcpHostStatus: () => post("/rpc", { method: "getMcpHostStatus", args: [] }),
    startMcpHost: (port) => post("/rpc", { method: "startMcpHost", args: [port] }),
    stopMcpHost: () => post("/rpc", { method: "stopMcpHost", args: [] }),
    rotateMcpToken: () => post("/rpc", { method: "rotateMcpToken", args: [] }),
    getMuseMcpStatus: (reveal = false) => post("/rpc", { method: "getMuseMcpStatus", args: [reveal] }),
    updateMuseMcpConfig: (patch) => post("/rpc", { method: "updateMuseMcpConfig", args: [patch] }),
    rotateMuseMcpToken: () => post("/rpc", { method: "rotateMuseMcpToken", args: [] }),
    invokeBuiltInMcpTool: (wsId, toolName, args) =>
      post("/rpc", { method: "invokeBuiltInMcpTool", args: [wsId, toolName, args] }),
    listExternalMcpServers: (wsId) => post("/rpc", { method: "listExternalMcpServers", args: [wsId] }),
    saveExternalMcpServer: (wsId, cfg) => post("/rpc", { method: "saveExternalMcpServer", args: [wsId, cfg] }),
    deleteExternalMcpServer: (wsId, id) => post("/rpc", { method: "deleteExternalMcpServer", args: [wsId, id] }),
    testExternalMcpServer: (wsId, cfg) => post("/rpc", { method: "testExternalMcpServer", args: [wsId, cfg] }),
    callExternalMcpTool: (cfg, toolName, args) => post("/rpc", { method: "callExternalMcpTool", args: [cfg, toolName, args] }),
    getRustEngineStatus: () => post("/rpc", { method: "getRustEngineStatus", args: [] }),
    getTaxRiskBlacklist: (wsId) => post("/rpc", { method: "getTaxRiskBlacklist", args: [wsId] }),
    saveTaxRiskBlacklist: (wsId, inp) => post("/rpc", { method: "saveTaxRiskBlacklist", args: [wsId, inp] }),
    scanWorkspaceTaxRisks: (wsId, opts) => post("/rpc", { method: "scanWorkspaceTaxRisks", args: [wsId, opts] }),
    getBankSyncConnections: (wsId) => post("/rpc", { method: "getBankSyncConnections", args: [wsId] }),
    saveBankSyncConnections: (wsId, cfgs) => post("/rpc", { method: "saveBankSyncConnections", args: [wsId, cfgs] }),
    syncBankConnectionNow: (wsId, connId) => post("/rpc", { method: "syncBankConnectionNow", args: [wsId, connId] }),
    validateHtkkDeclaration: (wsId, formCode, opts) => post("/rpc", { method: "validateHtkkDeclaration", args: [wsId, formCode, opts] }),
    exportAuditDefensePack: (wsId, opts) =>
      downloadFile("/export-custom", { type: "audit_defense_pack", workspaceId: wsId, filters: opts }, "ho_so_giai_trinh_thue.zip"),
    exportNativeInvoicePdf: (parsed, signature, defaultFilename) =>
      downloadFile(
        "/export-custom",
        { type: "native_invoice_pdf", parsed, signature, filename: defaultFilename },
        defaultFilename || "hoa_don_gtgt.pdf"
      )
  }
}

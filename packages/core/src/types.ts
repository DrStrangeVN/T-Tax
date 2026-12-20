export type EntityType = "enterprise" | "household" | "freelancer"
export type AccountingRegime = "TT99_2025" | "TT200_2014" | "TT133_2016" | "HKD_2026"
export type TransactionDirection = "input" | "output"
export type TransactionType = "expense" | "income" | "transfer"
export type PaymentStatus = "unpaid" | "paid" | "partial"
export type ComplianceStatus = "valid" | "warning" | "error" | "pending"
export type ExtractionMethod = "none" | "xml" | "pdf_text" | "vlm" | "hybrid" | "local_ocr"
export type DocumentKind = "einvoice" | "handwritten_bill" | "printed_receipt"
export type GlassIntensity = "clear" | "balanced" | "solid"
export type SidebarMode = "expanded" | "rail" | "collapsed"
export type ThemeMode = "dark" | "light" | "system"
export type HkdTaxSectorCode = "pp" | "dv" | "sx" | "khac"

export interface UiPreferences {
  isLight: boolean
  themeMode?: ThemeMode
  glassIntensity: GlassIntensity
  glassTransparencyPct?: number
  sidebarMode: SidebarMode
  activeWorkspaceId?: string
  visibleCols?: string[]
  unsortedSplitPct?: number
  txInspectorWidth?: number
  batchSplitPct?: number
  hkdSector?: HkdTaxSectorCode
}

export interface WorkspaceBadgeCounts {
  unreviewedCount: number
  complianceWarnings: number
  unmatchedBankCount?: number
}

export interface TrialBalanceRow {
  code: string
  name: string
  nature: string
  openingDebit: number
  openingCredit: number
  periodDebit: number
  periodCredit: number
  closingDebit: number
  closingCredit: number
}

export interface OpeningBalanceRow {
  accountCode: string
  openingDebit: number
  openingCredit: number
}

export interface AccountLedgerRow {
  entryId: string
  voucherNo: string
  voucherDate: string
  description: string
  counterAccount: string
  debitAmount: number
  creditAmount: number
  runningBalance: number
  transactionId?: string | null
}

export interface BankMatchItem {
  transactionId: string
  allocatedAmountVnd: number
  merchant?: string | null
  invoiceNumber?: string | null
  issuedAt?: string | null
  totalAmount?: number
}

export interface BatchAnalyzeProgressEvent {
  jobId: string
  done: number
  total: number
  currentFileId: string
  currentFilename: string
  status: "running" | "done" | "cancelled" | "error"
  error?: string
}

export interface BankDetails {
  bankBin?: string
  bankName?: string
  accountNo?: string
  accountName?: string
}

export interface WorkspaceDTO {
  id: string
  name: string
  taxCode: string
  entityType: EntityType
  accountingRegime: AccountingRegime
  fiscalYearStart: string
  baseCurrency: string
  address?: string | null
  bankDetails?: BankDetails | null
  lockDate?: string | null
  logoPath?: string | null
  createdAt: string
  updatedAt: string
}

export interface FieldProvenance {
  source: "xml" | "pdf_text" | "vlm" | "manual" | "rule" | "local_ocr"
  confidence: number
  warning?: string
}

export interface LineItemDTO {
  index: number
  nature?: number // TChat: 1=HHDV, 2=KhuyenMai, 3=ChietKhau, 4=GhiChu
  code?: string
  name: string
  unit?: string
  quantity?: string
  unitPrice?: string
  discountRate?: string
  discountAmount?: number
  preTaxAmount: number
  vatRate?: string
  vatAmount?: number
  amount: number
  suggestedAccountCode?: string
  categoryCode?: string
  projectCode?: string
}

export interface PartyInfo {
  name?: string
  taxCode?: string
  address?: string
  phone?: string
  email?: string
  bankAccount?: string
  bankName?: string
  contactName?: string
  buyerCode?: string
  citizenId?: string // CCCDan (ND 70/2025)
  budgetUnitCode?: string // MDVQHNSach (ND 70/2025)
}

export interface DecodedInvoiceSymbol {
  templateCode: string // 1..6
  templateLabel: string
  fullSymbol: string // 6 chars e.g. C26TAA
  hasTaxAuthorityCode: boolean // C = true, K = false
  year: number // 2026
  kindCode: string // T, D, L, M, N, B, G, H
  kindLabel: string
  managementCode: string
  isCashRegister: boolean // kindCode === 'M'
}

export interface VatBreakdownEntry {
  vatRate: string // "0%", "5%", "8%", "10%", "KCT", "KKKNT", "KHAC:..."
  taxableAmount: number
  vatAmount: number
}

export interface RelatedInvoiceRef {
  nature?: number // 1=Thay the, 2=Dieu chinh
  templateCode?: string
  symbol?: string
  number?: string
  issuedDate?: string
  note?: string
}

export interface ParsedEInvoice {
  uniqueKey: string // MST_Ban|KHMSHDon|KHHDon|SHDon
  version?: string // PBan (e.g., 2.0.1 / 2.1.0)
  invoiceTitle?: string // THDon
  templateCode: string // KHMSHDon
  symbol: string // KHHDon
  decodedSymbol?: DecodedInvoiceSymbol
  invoiceNumber: string // SHDon (string preserving leading zeros!)
  issuedDate: string // NLap (YYYY-MM-DD)
  signedDate?: string
  currencyCode: string // DVTTe (VND)
  exchangeRate: string // TGia
  paymentMethod?: string // HTTToan
  mccqt?: string // Ma co quan thue
  tvanTaxCode?: string // MSTTCGP
  relatedInvoice?: RelatedInvoiceRef
  seller: PartyInfo
  buyer: PartyInfo
  items: LineItemDTO[]
  vatBreakdown: VatBreakdownEntry[]
  totals: {
    totalBeforeVat: number
    totalDiscount: number
    totalVat: number
    totalPayable: number
    totalPayableInWords?: string
  }
  hasDigitalSignature: boolean
  rawSignatureXmlPresent: boolean
  qrContent?: string
}

export interface XmlSignatureDetail {
  index: number
  role: "seller" | "tax_authority" | "other"
  cryptographicValid: boolean
  invoiceDataCovered: boolean
  referenceUris: string[]
  trustChainVerified: boolean
  trustedCaSubject?: string
  timeValid?: boolean
  signerCn?: string
  signerTaxCode?: string
  signerIssuer?: string
  validFrom?: string
  validTo?: string
  signingTime?: string
  issues: string[]
}

export interface XmlSignatureVerification {
  status: "valid" | "invalid" | "unsigned" | "unverified_ca"
  signatures?: XmlSignatureDetail[]
  sellerSigned: boolean
  taxAuthoritySigned: boolean
  digestMatched: boolean
  signatureCryptographicValid: boolean
  signerCn?: string
  signerTaxCode?: string
  signerIssuer?: string
  validFrom?: string
  validTo?: string
  signingTime?: string
  issues: string[]
}

export interface AuditIssue {
  code:
    | "INVALID_DOCUMENT_DATE"
    | "SIGNER_TAX_CODE_MISMATCH"
    | "LINE_ARITHMETIC_MISMATCH"
    | "SUBTOTAL_MISMATCH"
    | "TOTAL_PAYABLE_MISMATCH"
    | "DUPLICATE_INVOICE"
    | "NON_CASH_THRESHOLD_CASH"
    | "ADJUSTED_OR_REPLACED_INVOICE"
    | "UNSIGNED_XML"
    | "INVALID_SIGNATURE"
    | "CERT_EXPIRED_AT_SIGNING"
    | "SELLER_MST_RISK"
    | "MISSING_MCCQT_FOR_CODED"
    | "LOW_OCR_CONFIDENCE"
    | "HANDWRITTEN_NO_EINVOICE"
    | "HANDWRITTEN_ARITHMETIC_MISMATCH"
    | "AMOUNT_IN_WORDS_MISMATCH"
    | "TOTAL_AUTO_SUMMED"
    | "AUTO_ROTATED_IMAGE"
    | "VND_THOUSANDS_NORMALIZED"
  severity: "error" | "warning" | "info"
  message: string
  field?: string
  expected?: string | number
  actual?: string | number
}

export interface LegalRule {
  ruleKey: string
  title: string
  documentRef: string
  effectiveFrom: string
  expiresAt: string
  replacedBy?: string | null
  payload: Record<string, unknown>
}

export type LLMProviderType = "openai" | "google" | "mistral" | "anthropic" | "muse2api" | "openai_compatible"

export interface LLMProviderConfig {
  provider: LLMProviderType
  apiKey: string
  model: string
  baseUrl?: string
  maxConcurrency?: number
  enabled?: boolean
}

export interface Muse2ApiDiscoveryResult {
  reachable: boolean
  baseUrl: string
  version?: string
  accountsTotal: number
  validAccounts: number
  browserRunning: boolean
  visionSupported: boolean
  authRequired: boolean
  authValid: boolean
  models: Array<{ id: string; description?: string; vision?: boolean }>
  recommendedModel: string
  message: string
}

export interface CopilotAttachmentInput {
  filename: string
  mediaType: string
  base64: string
}

export interface CopilotExtractedBillDraft {
  documentKind?: DocumentKind
  name: string
  merchant?: string | null
  merchantTaxCode?: string | null
  issuedAt?: string | null
  currencyCode?: string
  preTaxAmount?: number
  vatAmount?: number
  totalAmount: number
  categoryCode?: string
  paymentMethod?: string | null
  invoiceSymbol?: string | null
  invoiceNumber?: string | null
  amountInWords?: string | null
  items?: LineItemDTO[]
  auditIssues?: AuditIssue[]
}

export interface AnalyzeProgressCounts {
  analyzing: number
  queued: number
  done: number
  error: number
  total: number
}

export interface SmartRuleDTO {
  id: string
  workspaceId: string
  name: string
  priority: number
  enabled: boolean
  matchField: "merchant" | "merchantTaxCode" | "name" | "description" | "any"
  matchType: "contains" | "equals" | "regex"
  pattern: string
  direction: "all" | "input" | "output"
  assignCategoryCode?: string | null
  assignDebitAccount?: string | null
  assignCreditAccount?: string | null
  assignProjectCode?: string | null
  taxDeductible?: boolean | null
  hitCount: number
  createdAt: string
}

export interface TaxAuditAnomaly {
  id: string
  code:
    | "DUPLICATE_INVOICE_NO"
    | "DUPLICATE_PAYMENT_SUSPECT"
    | "NON_CASH_THRESHOLD_VIOLATION"
    | "SAME_DAY_SPLIT_CASH_VIOLATION"
    | "VAT_RATE_ARITHMETIC_MISMATCH"
    | "FUTURE_DOCUMENT_DATE"
    | "VENDOR_CATEGORY_DRIFT"
    | "AMOUNT_SPIKE_ANOMALY"
    | "COUNTERPARTY_MST_RISK"
    | "ARITHMETIC_MISMATCH"
    | "MISSING_MST_HIGH_VALUE"
    | "COMPLIANCE_FLAGGED"
    | "WEEKEND_OR_HOLIDAY_INVOICE"
    | "NEAR_THRESHOLD_SPLIT_SUSPECT"
    | "INVENTORY_UNIT_PRICE_DEVIATION"
  severity: "critical" | "high" | "medium" | "info"
  title: string
  description: string
  recommendation: string
  transactionIds: string[]
  merchant?: string
  merchantTaxCode?: string
  vatAtRiskVnd: number
  citAtRiskVnd: number
  amountVnd: number
}

export interface TaxAuditReport {
  scannedAt: string
  totalTransactions: number
  healthScore: number
  summary: {
    critical: number
    high: number
    medium: number
    info: number
    totalVatAtRiskVnd: number
    totalCitAtRiskVnd: number
  }
  anomalies: TaxAuditAnomaly[]
}

export interface RecurringExpenseItem {
  merchant: string
  merchantTaxCode?: string
  categoryCode?: string
  occurrences: number
  averageAmountVnd: number
  estimatedMonthlyVnd: number
  intervalDays: number
  lastIssuedAt: string
  nextExpectedAt: string
  confidence: "high" | "medium"
}

export interface CashflowForecastMonth {
  period: string
  projectedRevenueVnd: number
  projectedExpenseVnd: number
  projectedVatPayableVnd: number
  projectedCitEstimateVnd: number
  netCashflowVnd: number
  endingCashBalanceVnd: number
}

export interface CashflowAnalytics {
  currentCashVnd: number
  averageMonthlyRevenueVnd: number
  averageMonthlyBurnVnd: number
  netMonthlyCashflowVnd: number
  runwayMonths: number | null
  recurringMonthlyTotalVnd: number
  recurringExpenses: RecurringExpenseItem[]
  forecastMonths: CashflowForecastMonth[]
  estimatedQuarterlyCitVnd: number
  estimatedVatPayableVnd: number
}

export interface AgingBucketSummary {
  current0To30: number
  days31To60: number
  days61To90: number
  over90: number
  total: number
}

export interface CounterpartyAgingRow {
  counterpartyKey: string
  name: string
  taxCode: string
  direction: "receivable" | "payable"
  invoiceCount: number
  oldestDate: string
  buckets: AgingBucketSummary
  transactionIds: string[]
}

export interface ArApAgingReport {
  asOfDate: string
  receivableTotal: number
  payableTotal: number
  receivableBuckets: AgingBucketSummary
  payableBuckets: AgingBucketSummary
  rows: CounterpartyAgingRow[]
}

export interface FixedAssetDTO {
  id: string
  workspaceId: string
  code: string
  name: string
  assetType: "tscd" | "ccdc"
  purchaseDate: string
  originalCostVnd: number
  residualValueVnd: number
  usefulLifeMonths: number
  monthlyDepreciationVnd: number
  accumulatedDepreciationVnd: number
  remainingValueVnd: number
  assetAccount: string
  depreciationAccount: string
  expenseAccount: string
  department?: string | null
  status: "active" | "fully_depreciated" | "disposed"
  lastDepreciatedPeriod?: string | null
  depreciatedPeriods?: string[]
  disposalDate?: string | null
  disposalProceedsVnd?: number | null
  disposalVoucherNo?: string | null
  sourceTransactionId?: string | null
  createdAt: string
}

export interface ExternalMcpServerConfig {
  id: string
  name: string
  transport: "stdio" | "http"
  enabled: boolean
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  bearerToken?: string
  cachedTools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>
  lastConnectedAt?: string
  lastError?: string
}

export type MusePermissionTier = "read_only" | "safe_control" | "full"

export interface MuseMcpStatus {
  appSlug: string
  serverName: string
  port: number
  remoteEnabled: boolean
  permission: MusePermissionTier
  maskedToken: string
  tokenStorage: "env" | "file_0600"
  totalToolCount: number
  allowedToolCount: number
  allowedToolNames: string[]
  localMuseEndpoint: string
  tailscalePath: string
  tailscaleServeCommand: string
  token?: string
}

export interface McpHostStatus {
  running: boolean
  host: string
  port: number
  url: string
  bearerToken: string
  requestCount: number
  recentLogs: Array<{
    ts: string
    method: string
    tool?: string
    ok: boolean
    durationMs: number
    error?: string
  }>
}

export interface AiCopilotToolTrace {
  toolName: string
  source: "ttax" | "mcp"
  serverName?: string
  args: Record<string, unknown>
  summary: string
  ok: boolean
  durationMs: number
}

export interface AiCopilotAction {
  label: string
  kind: "navigate" | "open_tx" | "open_accounting" | "open_counterparty" | "ingest_bill_draft"
  target: string
  payload?: Record<string, unknown>
}

export interface AiCopilotMessage {
  id: string
  sessionId: string
  role: "user" | "assistant"
  content: string
  toolTraces?: AiCopilotToolTrace[]
  actions?: AiCopilotAction[]
  attachments?: Array<{ filename: string; mediaType: string }>
  extractedBill?: CopilotExtractedBillDraft
  providerUsed?: string
  createdAt: string
}

export interface AiCopilotSession {
  id: string
  workspaceId: string
  title: string
  createdAt: string
  updatedAt: string
}

export interface FinancialStatementRow {
  code: string
  name: string
  accountHint?: string
  amountVnd: number
  priorAmountVnd?: number | null
  isSubtotal?: boolean
  isTotal?: boolean
  indent?: number
}

export interface FinancialStatementsReport {
  regime: AccountingRegime
  dateFrom?: string
  dateTo?: string
  compareDateFrom?: string
  compareDateTo?: string
  generatedAt: string
  incomeStatement: {
    formCode: string
    title: string
    rows: FinancialStatementRow[]
    revenueNetVnd: number
    grossProfitVnd: number
    operatingProfitVnd: number
    profitBeforeTaxVnd: number
    citPostedVnd: number
    citEstimatedVnd: number
    netProfitVnd: number
    grossMarginPct: number | null
    netMarginPct: number | null
  }
  balanceSheet: {
    formCode: string
    title: string
    assetRows: FinancialStatementRow[]
    equityLiabilityRows: FinancialStatementRow[]
    totalAssetsVnd: number
    totalLiabilitiesVnd: number
    totalEquityVnd: number
    totalLiabilitiesAndEquityVnd: number
    unclosedPeriodProfitVnd: number
    balanced: boolean
    diffVnd: number
  }
  cashFlowStatement: {
    formCode: string
    title: string
    method: "direct"
    rows: FinancialStatementRow[]
    operatingCashVnd: number
    investingCashVnd: number
    financingCashVnd: number
    netCashChangeVnd: number
    openingCashVnd: number
    closingCashVnd: number
    balanceSheetCashVnd: number
    reconciled: boolean
  }
}

export interface VatSales8AppendixItem {
  issuedAt: string
  invoiceNumber: string
  merchant: string
  preTaxVnd: number
  vat8Vnd: number
  vatSaved2Vnd: number
}

export interface VatDeclaration01Report {
  workspaceName: string
  workspaceTaxCode: string
  periodLabel: string
  taxPeriodType: "monthly" | "quarterly"
  year: number
  periodNumber: number
  periodFromDmy: string
  periodToDmy: string
  priorCarryForwardVnd: number // [22]
  ct21NoActivity: boolean
  ct22PriorDeductibleVnd: number
  ct23InputPreTaxVnd: number
  ct24InputVatVnd: number
  ct25DeductibleInputVatVnd: number
  autoExcludeNonCashFromCt25: boolean
  nonDeductibleInputVatVnd: number
  ct26SalesExemptVnd: number // KCT
  ct27SalesTaxableTotalVnd: number
  ct28SalesVatTotalVnd: number
  ct29Sales0Vnd: number
  ct30Sales5PreTaxVnd: number
  ct31Sales5VatVnd: number
  ct32Sales10PreTaxVnd: number // Includes 8% reduced rate for HTKK 01/GTGT box [32]
  ct33Sales10VatVnd: number // Includes 8% reduced rate VAT for box [33]
  ct32aSalesNoDeclareVnd: number // KKKNT
  ct34TotalSalesPreTaxVnd: number
  ct35TotalSalesVatVnd: number
  ct36PeriodNetVatVnd: number
  ct37AdjustDecreaseVnd: number // [37] Điều chỉnh giảm GTGT còn được khấu trừ các kỳ trước
  ct38AdjustIncreaseVnd: number // [38] Điều chỉnh tăng GTGT còn được khấu trừ các kỳ trước
  ct40aPayableVnd: number
  ct40PayableVnd: number
  ct41RemainingDeductibleVnd: number
  ct43NextPeriodCarryForwardVnd: number
  sales10OnlyPreTaxVnd: number
  sales10OnlyVatVnd: number
  sales8ReducedPreTaxVnd: number
  sales8ReducedVatVnd: number
  sales8ReducedInvoiceCount: number
  sales8VatSavedVnd: number
  sales8AppendixItems: VatSales8AppendixItem[]
  inputInvoiceCount: number
  outputInvoiceCount: number
  nonCashWarningVnd: number
  nonCashWarningCount: number
  byRate: Array<{ vatRate: string; inputPreTax: number; inputVat: number; outputPreTax: number; outputVat: number }>
}

export interface PeriodClosingResult {
  posted: boolean
  voucherNo?: string
  entryId?: string
  citVoucherNo?: string
  citEntryId?: string
  revenueClosedVnd: number
  expenseClosedVnd: number
  citAccruedVnd: number
  netProfitVnd: number
  lineCount: number
  message?: string
}

export interface VietnamTaxDeadlineItem {
  id: string
  title: string
  formCode: string
  periodLabel: string
  dueDateIso: string
  dueDateVi: string
  daysLeft: number
  status: "overdue" | "urgent" | "upcoming" | "ok"
  targetTab: "vat" | "statements" | "cit" | "hkd"
  note: string
}

export interface CitNonDeductibleItem {
  transactionId: string
  issuedAt: string
  invoiceNumber: string
  merchant: string
  merchantTaxCode: string
  preTaxAmountVnd: number
  vatAmountVnd: number
  reasons: string[]
}

export interface CitDeclaration03Report {
  workspaceName: string
  workspaceTaxCode: string
  regime: AccountingRegime
  fiscalYear: number
  periodFromDmy: string
  periodToDmy: string
  periodLabel: string
  citRatePct: number
  suggestedSmeCitRatePct?: 15 | 17 | 20
  suggestedSmeTierLabel?: string
  smeRateMismatchWarning?: string | null
  // Official 03/TNDN boxes (TT 80/2021/TT-BTC)
  a1AccountingProfitBeforeTaxVnd: number
  b1TotalUpwardAdjustmentsVnd: number
  b4AutoNonDeductibleExpensesVnd: number
  b7ManualUpwardAdjustmentsVnd: number
  b8TotalDownwardAdjustmentsVnd: number
  b12NetTaxAdjustmentsVnd: number
  b13TaxableIncomeBeforeLossVnd: number
  c1TaxableIncomeVnd: number
  c3aPriorLossCarryForwardVnd: number
  priorLossRequestedVnd?: number
  c4AssessableIncomeVnd: number
  c6CitPayableStandardVnd: number
  c10TotalCitPayableVnd: number
  eProvisionalCitPaidVnd: number
  eProvisionalAutoFromLedgerVnd: number
  provisionalUsesManualOverride?: boolean
  gRemainingCitPayableVnd: number // >0 còn phải nộp, <0 nộp thừa
  // Decree 91/2022 80% quarterly provisional check
  required80PctProvisionalVnd: number
  provisionalRatioPct: number
  shortfall80PctVnd: number
  compliant80PctRule: boolean
  revenueNetVnd: number
  citPostedIn821Vnd: number
  capitalizedNonCashExcludedCount?: number
  nonDeductibleItems: CitNonDeductibleItem[]
  rows: Array<{
    code: string
    name: string
    formula?: string
    amountVnd: number
    isSubtotal?: boolean
    isTotal?: boolean
  }>
}

export interface HkdSectorBreakdownRow {
  sectorCode: HkdTaxSectorCode
  boxCode: "[28]" | "[29]" | "[30]" | "[31]"
  label: string
  accountCode: string
  revenueVnd: number
  pitExemptDeductionVnd?: number
  pitTaxableRevenueVnd?: number
  vatRatePct: number
  pitRatePct: number
  vatTaxVnd: number
  pitTaxVnd: number
  totalTaxVnd: number
  invoiceCount: number
}

export interface HkdDeclaration01CnkdReport {
  workspaceName: string
  workspaceTaxCode: string
  periodLabel: string
  taxPeriodType: "monthly" | "quarterly"
  year: number
  periodNumber: number
  periodFromDmy: string
  periodToDmy: string
  primarySector: HkdTaxSectorCode
  sectors: HkdSectorBreakdownRow[]
  totalRevenueVnd: number // [32] Doanh thu
  totalVatTaxVnd: number // [32] GTGT
  totalPitTaxVnd: number // [32] TNCN
  totalTaxPayableVnd: number // GTGT + TNCN
  ytdRevenueVnd: number
  ytdPriorRevenueVnd?: number
  periodPitExemptDeductionVnd?: number
  periodPitTaxableRevenueVnd?: number
  annualExemptThresholdVnd: number // 500M VND (2026 threshold in DEFAULT_VN_LEGAL_RULES)
  belowExemptThreshold: boolean
  exemptProgressPct: number
  cashRegisterThresholdVnd: number // 1B VND (NĐ 70/2025)
  cashRegisterRequired: boolean
  cashRegisterProgressPct: number
  statutoryNote?: string
  // Phụ lục 01-2/BK-HĐKD (Chi phí hoạt động SXKD trong kỳ)
  expenseBreakdown: {
    materialsVnd: number
    laborVnd: number
    utilitiesRentVnd: number
    otherExpenseVnd: number
    totalExpenseVnd: number
  }
  netOperatingMarginVnd: number
  revenueInvoiceCount: number
  expenseInvoiceCount: number
  cashRegisterInvoiceCount: number
}

export type GdtReconciliationStatus =
  | "matched"
  | "status_alert"
  | "amount_mismatch"
  | "missing_in_ledger"
  | "missing_in_gdt"

export interface GdtReconciliationItem {
  key: string
  status: GdtReconciliationStatus
  direction: TransactionDirection
  taxCode: string
  counterpartyName: string
  symbol: string
  invoiceNumber: string
  issuedDate: string
  gdtPreTaxVnd?: number
  gdtVatVnd?: number
  gdtTotalVnd?: number
  gdtTthai?: number
  gdtStatusLabel?: string
  ledgerTransactionId?: string
  ledgerPreTaxVnd?: number
  ledgerVatVnd?: number
  ledgerTotalVnd?: number
  diffTotalVnd: number
  diffVatVnd: number
  note: string
}

export interface GdtReconciliationReport {
  reconciledAt: string
  direction: TransactionDirection
  source: "gdt_portal" | "gdt_file"
  gdtCount: number
  ledgerCount: number
  summary: {
    matched: number
    statusAlert: number
    amountMismatch: number
    missingInLedger: number
    missingInGdt: number
    missingInLedgerVatVnd: number
    missingInLedgerTotalVnd: number
    riskVatVnd: number
  }
  items: GdtReconciliationItem[]
}

export interface BankRowIntent {
  kind: "bank_fee" | "interest" | "cash_transfer" | "tax_payment" | "payroll" | "other"
  label: string
  suggestedCounterAccount?: string
}

// ============================================================================
// PIT (05/KK-TNCN & 05/QTT-TNCN), Inventory (TK 152/156 + 632), T-CRM Bridge
// ============================================================================

export type PitContractType = "labor_contract" | "non_contract" | "non_resident"

export interface PitEmployeeDTO {
  id: string
  workspaceId: string
  code: string
  fullName: string
  taxCode?: string | null
  citizenId?: string | null
  contractType: PitContractType
  dependentCount: number
  baseSalaryVnd: number
  active: boolean
  createdAt: string
}

export interface PitPayrollEntryDTO {
  id: string
  workspaceId: string
  employeeId: string
  employeeCode: string
  employeeName: string
  employeeTaxCode?: string | null
  employeeCitizenId?: string | null
  contractType: PitContractType
  periodYm: string
  grossIncomeVnd: number
  nonTaxableAllowanceVnd: number
  socialInsuranceVnd: number
  personalDeductionVnd: number
  dependentCount: number
  dependentDeductionVnd: number
  taxableIncomeVnd: number
  pitWithheldVnd: number
  netPayVnd: number
  journalEntryId?: string | null
  voucherNo?: string | null
  createdAt: string
}

export interface PitDeclaration05Report {
  workspaceName: string
  workspaceTaxCode: string
  formCode: "05/KK-TNCN" | "05/QTT-TNCN"
  lawRegime: "2026_NQ110_5BRACKET" | "PRE2026_NQ954_7BRACKET"
  periodLabel: string
  taxPeriodType: "monthly" | "quarterly" | "annual"
  year: number
  periodNumber: number
  periodFromDmy: string
  periodToDmy: string
  personalDeductionMonthlyVnd: number
  dependentDeductionMonthlyVnd: number
  totalEmployees: number
  progressiveEmployees: number
  nonContractEmployees: number
  nonResidentEmployees: number
  totalGrossIncomeVnd: number
  totalNonTaxableAllowanceVnd: number
  totalAssessableIncomeVnd?: number
  totalInsuranceVnd: number
  totalPersonalDeductionVnd: number
  totalDependentDeductionVnd: number
  totalTaxableIncomeVnd: number
  progressivePitVnd: number
  flat10PitVnd: number
  nonResident20PitVnd: number
  totalPitWithheldVnd: number
  entries: PitPayrollEntryDTO[]
}

export type InventoryCostingMethod = "weighted_average" | "fifo"

export interface InventoryItemDTO {
  id: string
  workspaceId: string
  sku: string
  name: string
  unit: string
  accountCode: string
  cogsAccountCode: string
  costingMethod: InventoryCostingMethod
  quantityOnHand: number
  averageUnitCostVnd: number
  totalValueVnd: number
  reorderLevel: number
  createdAt: string
}

export interface InventoryMovementDTO {
  id: string
  workspaceId: string
  itemId: string
  itemSku?: string
  itemName?: string
  movementType: "in" | "out" | "adjustment"
  movementDate: string
  voucherNo: string
  quantity: number
  unitCostVnd: number
  totalCostVnd: number
  remainingQtyAfter: number
  avgCostAfterVnd: number
  counterAccount?: string | null
  transactionId?: string | null
  journalEntryId?: string | null
  note?: string | null
  createdAt: string
}

export interface InventoryStockCardReport {
  item: InventoryItemDTO
  dateFrom?: string
  dateTo?: string
  openingQty: number
  openingValueVnd: number
  totalInQty: number
  totalInValueVnd: number
  totalOutQty: number
  totalOutValueVnd: number
  closingQty: number
  closingValueVnd: number
  movements: InventoryMovementDTO[]
}

export interface CrmInvoiceLinePayload {
  name: string
  sku?: string
  unit?: string
  quantity?: number
  unitPrice?: number
  preTaxAmount?: number
  vatRate?: string | number
  vatAmount?: number
  amount?: number
}

export interface CrmInvoicePayload {
  crmInvoiceId: string
  crmOrderCode?: string
  customerName: string
  customerTaxCode?: string
  customerAddress?: string
  invoiceSymbol?: string
  invoiceNumber?: string
  issuedAt?: string
  currencyCode?: string
  paymentMethod?: string
  paymentStatus?: PaymentStatus
  preTaxAmount?: number
  vatAmount?: number
  totalAmount?: number
  vatRateCode?: string
  note?: string
  lines?: CrmInvoiceLinePayload[]
}

export interface CrmInvoiceImportResult {
  imported: number
  skippedDuplicates: number
  errors: Array<{ crmInvoiceId: string; error: string }>
  transactions: Array<{
    crmInvoiceId: string
    transactionId: string
    invoiceNumber?: string | null
    totalAmount: number
    status: "imported" | "duplicate"
  }>
}

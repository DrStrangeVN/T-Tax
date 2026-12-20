export * from "./types.js"
export * from "./xml/symbol-decoder.js"
export * from "./ai/presets.js"
export * from "./email-sync/presets.js"
export * from "./export/banks.js"
export { REGIME_METADATA, HKD_TAX_SECTORS } from "./accounting/regimes.js"
export { suggestJournalLines, verifyJournalBalance } from "./accounting/auto-posting.js"
export type { GdtCaptchaChallenge, GdtInvoiceSummary } from "./gdt-portal/client.js"
export type { OutgoingInvoiceTemplateData } from "./export/vn-exporters.js"

export * from "./accounting/non-cash-threshold.js"
export * from "./accounting/tax-calendar.js"
export {
  PIT_2026_PERSONAL_DEDUCTION_VND,
  PIT_2026_DEPENDENT_DEDUCTION_VND,
  PIT_PRE2026_PERSONAL_DEDUCTION_VND,
  PIT_PRE2026_DEPENDENT_DEDUCTION_VND,
  computeMonthlyPit,
  resolvePitStatutoryParams
} from "./accounting/pit-engine.js"
export { DEFAULT_TCRM_BASE_URL } from "./accounting/crm-bridge.js"
export type { RustEngineStatus } from "./native/engine-rs.js"
export type { TaxRiskBlacklistEntry, TaxCodeLookupResult } from "./accounting/tax-risk.js"
export type { HtkkFormCode, HtkkValidationIssue, HtkkValidationReport } from "./accounting/htkk-validator.js"
export type { BankSyncProvider, BankSyncConnectionConfig, NormalizedBankWebhookEvent } from "./accounting/bank-sync.js"
export type { AuditDefensePackResult } from "./export/audit-defense-pack.js"

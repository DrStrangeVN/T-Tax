/** VAT input deduction: Article 26, Decree 181/2025/NĐ-CP, effective 2025-07-01. */
export const NON_CASH_THRESHOLD_LEGAL_BASIS = "Điều 26 NĐ 181/2025/NĐ-CP: từ 01/07/2025 là 5.000.000 đ (đã gồm VAT); trước đó 20.000.000 đ theo Điều 15 TT 219/2013/TT-BTC."

export function isValidDocumentDate(value?: string | null): boolean {
  if (!value || !/^\d{4}-\d{2}-\d{2}(?:$|T)/.test(value)) return false
  const date = value.slice(0, 10)
  const parsed = new Date(`${date}T00:00:00.000Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date
}

export function resolveNonCashThresholdVnd(docDate?: string | null, overrideVnd?: number | null): number {
  if (typeof overrideVnd === "number" && Number.isFinite(overrideVnd) && overrideVnd > 0) return overrideVnd
  // Missing dates must never silently grant the older, less restrictive deduction condition.
  return isValidDocumentDate(docDate) && docDate!.slice(0, 10) < "2025-07-01" ? 20_000_000 : 5_000_000
}

import type {
  PitContractType,
  PitDeclaration05Report,
  PitPayrollEntryDTO
} from "../types.js"
import { computeTaxPeriodDmyBounds } from "./financial-statements.js"

export interface PitBracket {
  upToVnd: number | null // null = unbounded top bracket
  ratePct: number
}

/**
 * 2026+ Vietnam PIT Law 109/2025/QH15 & Resolution 110/2025/UBTVQH15:
 * Personal deduction 15,500,000 VND/month, dependent 6,200,000 VND/month, 5 progressive brackets.
 */
export const PIT_2026_PERSONAL_DEDUCTION_VND = 15_500_000
export const PIT_2026_DEPENDENT_DEDUCTION_VND = 6_200_000
export const PIT_2026_BRACKETS_MONTHLY: readonly PitBracket[] = [
  { upToVnd: 10_000_000, ratePct: 5 },
  { upToVnd: 30_000_000, ratePct: 10 },
  { upToVnd: 60_000_000, ratePct: 20 },
  { upToVnd: 100_000_000, ratePct: 30 },
  { upToVnd: null, ratePct: 35 }
]

/**
 * Pre-2026 Vietnam PIT Law & Resolution 954/2020/UBTVQH14 (for 2025 and earlier finalizations):
 * Personal deduction 11,000,000 VND/month, dependent 4,400,000 VND/month, 7 progressive brackets.
 */
export const PIT_PRE2026_PERSONAL_DEDUCTION_VND = 11_000_000
export const PIT_PRE2026_DEPENDENT_DEDUCTION_VND = 4_400_000
export const PIT_PRE2026_BRACKETS_MONTHLY: readonly PitBracket[] = [
  { upToVnd: 5_000_000, ratePct: 5 },
  { upToVnd: 10_000_000, ratePct: 10 },
  { upToVnd: 18_000_000, ratePct: 15 },
  { upToVnd: 32_000_000, ratePct: 20 },
  { upToVnd: 52_000_000, ratePct: 25 },
  { upToVnd: 80_000_000, ratePct: 30 },
  { upToVnd: null, ratePct: 35 }
]

export const PIT_NON_CONTRACT_THRESHOLD_VND = 2_000_000
export const PIT_NON_CONTRACT_RATE_PCT = 10
export const PIT_NON_RESIDENT_RATE_PCT = 20

export function resolvePitStatutoryParams(year: number): {
  lawRegime: "2026_NQ110_5BRACKET" | "PRE2026_NQ954_7BRACKET"
  personalDeductionMonthlyVnd: number
  dependentDeductionMonthlyVnd: number
  bracketsMonthly: readonly PitBracket[]
} {
  if (year >= 2026) {
    return {
      lawRegime: "2026_NQ110_5BRACKET",
      personalDeductionMonthlyVnd: PIT_2026_PERSONAL_DEDUCTION_VND,
      dependentDeductionMonthlyVnd: PIT_2026_DEPENDENT_DEDUCTION_VND,
      bracketsMonthly: PIT_2026_BRACKETS_MONTHLY
    }
  }
  return {
    lawRegime: "PRE2026_NQ954_7BRACKET",
    personalDeductionMonthlyVnd: PIT_PRE2026_PERSONAL_DEDUCTION_VND,
    dependentDeductionMonthlyVnd: PIT_PRE2026_DEPENDENT_DEDUCTION_VND,
    bracketsMonthly: PIT_PRE2026_BRACKETS_MONTHLY
  }
}

export function computeProgressivePitTax(
  taxableIncomeVnd: number,
  brackets: readonly PitBracket[]
): {
  taxVnd: number
  breakdown: Array<{ bracketIndex: number; ratePct: number; sliceVnd: number; taxVnd: number }>
} {
  const taxable = Math.max(0, Math.round(taxableIncomeVnd))
  if (taxable <= 0) return { taxVnd: 0, breakdown: [] }

  let prevCap = 0
  let totalTax = 0
  const breakdown: Array<{ bracketIndex: number; ratePct: number; sliceVnd: number; taxVnd: number }> = []

  for (let i = 0; i < brackets.length; i++) {
    const b = brackets[i]!
    const upper = b.upToVnd === null ? Infinity : b.upToVnd
    if (taxable <= prevCap) break
    const slice = Math.min(taxable, upper) - prevCap
    if (slice > 0) {
      const sliceTax = Math.round((slice * b.ratePct) / 100)
      totalTax += sliceTax
      breakdown.push({
        bracketIndex: i + 1,
        ratePct: b.ratePct,
        sliceVnd: slice,
        taxVnd: sliceTax
      })
    }
    prevCap = upper
  }

  return { taxVnd: totalTax, breakdown }
}

export interface MonthlyPitInput {
  contractType: PitContractType
  grossIncomeVnd: number
  nonTaxableAllowanceVnd?: number
  socialInsuranceVnd?: number
  dependentCount?: number
  year?: number
  personalDeductionOverrideVnd?: number
  dependentDeductionOverrideVnd?: number
  /** Form 08/CK-TNCN exemption commitment for non-contract workers (< annual taxable threshold) */
  hasCommitment08?: boolean
}

export interface MonthlyPitResult {
  lawRegime: "2026_NQ110_5BRACKET" | "PRE2026_NQ954_7BRACKET"
  grossIncomeVnd: number
  nonTaxableAllowanceVnd: number
  assessableIncomeVnd: number
  socialInsuranceVnd: number
  personalDeductionVnd: number
  dependentCount: number
  dependentDeductionVnd: number
  taxableIncomeVnd: number
  pitWithheldVnd: number
  netPayVnd: number
  effectiveRatePct: number
  breakdown: Array<{ bracketIndex: number; ratePct: number; sliceVnd: number; taxVnd: number }>
}

export function computeMonthlyPit(input: MonthlyPitInput): MonthlyPitResult {
  const year = input.year ?? new Date().getFullYear()
  const statutory = resolvePitStatutoryParams(year)
  const gross = Math.max(0, Math.round(Number(input.grossIncomeVnd) || 0))
  const nonTaxable = Math.max(0, Math.min(gross, Math.round(Number(input.nonTaxableAllowanceVnd) || 0)))
  const assessable = Math.max(0, gross - nonTaxable)
  const insurance = Math.max(0, Math.min(assessable, Math.round(Number(input.socialInsuranceVnd) || 0)))
  const dependents = Math.max(0, Math.floor(Number(input.dependentCount) || 0))

  if (input.contractType === "non_contract") {
    const pitWithheldVnd =
      !input.hasCommitment08 && assessable >= PIT_NON_CONTRACT_THRESHOLD_VND
        ? Math.round((assessable * PIT_NON_CONTRACT_RATE_PCT) / 100)
        : 0
    return {
      lawRegime: statutory.lawRegime,
      grossIncomeVnd: gross,
      nonTaxableAllowanceVnd: nonTaxable,
      assessableIncomeVnd: assessable,
      socialInsuranceVnd: insurance,
      personalDeductionVnd: 0,
      dependentCount: dependents,
      dependentDeductionVnd: 0,
      taxableIncomeVnd: assessable,
      pitWithheldVnd,
      netPayVnd: Math.max(0, gross - insurance - pitWithheldVnd),
      effectiveRatePct: gross > 0 ? Number(((pitWithheldVnd / gross) * 100).toFixed(2)) : 0,
      breakdown: pitWithheldVnd > 0 ? [{ bracketIndex: 1, ratePct: PIT_NON_CONTRACT_RATE_PCT, sliceVnd: assessable, taxVnd: pitWithheldVnd }] : []
    }
  }

  if (input.contractType === "non_resident") {
    const pitWithheldVnd = Math.round((assessable * PIT_NON_RESIDENT_RATE_PCT) / 100)
    return {
      lawRegime: statutory.lawRegime,
      grossIncomeVnd: gross,
      nonTaxableAllowanceVnd: nonTaxable,
      assessableIncomeVnd: assessable,
      socialInsuranceVnd: insurance,
      personalDeductionVnd: 0,
      dependentCount: dependents,
      dependentDeductionVnd: 0,
      taxableIncomeVnd: assessable,
      pitWithheldVnd,
      netPayVnd: Math.max(0, gross - insurance - pitWithheldVnd),
      effectiveRatePct: gross > 0 ? Number(((pitWithheldVnd / gross) * 100).toFixed(2)) : 0,
      breakdown: pitWithheldVnd > 0 ? [{ bracketIndex: 1, ratePct: PIT_NON_RESIDENT_RATE_PCT, sliceVnd: assessable, taxVnd: pitWithheldVnd }] : []
    }
  }

  // Standard resident labor contract (>= 3 months): progressive brackets with family deductions
  const personalDed =
    input.personalDeductionOverrideVnd !== undefined && Number.isFinite(input.personalDeductionOverrideVnd)
      ? Math.max(0, Math.round(input.personalDeductionOverrideVnd))
      : statutory.personalDeductionMonthlyVnd
  const depUnit =
    input.dependentDeductionOverrideVnd !== undefined && Number.isFinite(input.dependentDeductionOverrideVnd)
      ? Math.max(0, Math.round(input.dependentDeductionOverrideVnd))
      : statutory.dependentDeductionMonthlyVnd
  const dependentDed = dependents * depUnit
  const taxableIncomeVnd = Math.max(0, assessable - insurance - personalDed - dependentDed)
  const prog = computeProgressivePitTax(taxableIncomeVnd, statutory.bracketsMonthly)

  return {
    lawRegime: statutory.lawRegime,
    grossIncomeVnd: gross,
    nonTaxableAllowanceVnd: nonTaxable,
    assessableIncomeVnd: assessable,
    socialInsuranceVnd: insurance,
    personalDeductionVnd: personalDed,
    dependentCount: dependents,
    dependentDeductionVnd: dependentDed,
    taxableIncomeVnd,
    pitWithheldVnd: prog.taxVnd,
    netPayVnd: Math.max(0, gross - insurance - prog.taxVnd),
    effectiveRatePct: gross > 0 ? Number(((prog.taxVnd / gross) * 100).toFixed(2)) : 0,
    breakdown: prog.breakdown
  }
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
}

/**
 * Computes Vietnam PIT Declaration Form 05/KK-TNCN (monthly/quarterly withholding)
 * or Form 05/QTT-TNCN (annual PIT finalization) per TT 80/2021/TT-BTC.
 */
export function computePitDeclaration05(params: {
  workspaceName: string
  workspaceTaxCode: string
  formCode?: "05/KK-TNCN" | "05/QTT-TNCN"
  taxPeriodType?: "monthly" | "quarterly" | "annual"
  year: number
  periodNumber?: number
  entries: PitPayrollEntryDTO[]
}): PitDeclaration05Report {
  const formCode = params.formCode ?? (params.taxPeriodType === "annual" ? "05/QTT-TNCN" : "05/KK-TNCN")
  const taxPeriodType = params.taxPeriodType ?? (formCode === "05/QTT-TNCN" ? "annual" : "monthly")
  const year = params.year || new Date().getFullYear()
  const periodNumber =
    taxPeriodType === "annual"
      ? 1
      : params.periodNumber ?? (taxPeriodType === "monthly" ? new Date().getMonth() + 1 : Math.floor(new Date().getMonth() / 3) + 1)

  let periodFromDmy = `01/01/${year}`
  let periodToDmy = `31/12/${year}`
  let periodLabel = `Năm ${year}`
  if (taxPeriodType === "monthly" || taxPeriodType === "quarterly") {
    const b = computeTaxPeriodDmyBounds(taxPeriodType, year, periodNumber)
    periodFromDmy = b.periodFromDmy
    periodToDmy = b.periodToDmy
    periodLabel = taxPeriodType === "monthly" ? `T${String(periodNumber).padStart(2, "0")}/${year}` : `Q${periodNumber}/${year}`
  }

  const statutory = resolvePitStatutoryParams(year)

  const uniqueAll = new Set<string>()
  const uniqueProg = new Set<string>()
  const uniqueNonContract = new Set<string>()
  const uniqueNonRes = new Set<string>()

  let totalGrossIncomeVnd = 0
  let totalNonTaxableAllowanceVnd = 0
  let totalAssessableIncomeVnd = 0
  let totalInsuranceVnd = 0
  let totalPersonalDeductionVnd = 0
  let totalDependentDeductionVnd = 0
  let totalTaxableIncomeVnd = 0
  let progressivePitVnd = 0
  let flat10PitVnd = 0
  let nonResident20PitVnd = 0

  for (const e of params.entries) {
    uniqueAll.add(e.employeeId)
    totalGrossIncomeVnd += e.grossIncomeVnd
    totalNonTaxableAllowanceVnd += e.nonTaxableAllowanceVnd
    totalAssessableIncomeVnd += Math.max(0, e.grossIncomeVnd - e.nonTaxableAllowanceVnd)
    totalInsuranceVnd += e.socialInsuranceVnd
    totalPersonalDeductionVnd += e.personalDeductionVnd
    totalDependentDeductionVnd += e.dependentDeductionVnd
    totalTaxableIncomeVnd += e.taxableIncomeVnd
    if (e.contractType === "labor_contract") {
      uniqueProg.add(e.employeeId)
      progressivePitVnd += e.pitWithheldVnd
    } else if (e.contractType === "non_contract") {
      uniqueNonContract.add(e.employeeId)
      flat10PitVnd += e.pitWithheldVnd
    } else {
      uniqueNonRes.add(e.employeeId)
      nonResident20PitVnd += e.pitWithheldVnd
    }
  }

  return {
    workspaceName: params.workspaceName,
    workspaceTaxCode: params.workspaceTaxCode,
    formCode,
    lawRegime: statutory.lawRegime,
    periodLabel,
    taxPeriodType,
    year,
    periodNumber,
    periodFromDmy,
    periodToDmy,
    personalDeductionMonthlyVnd: statutory.personalDeductionMonthlyVnd,
    dependentDeductionMonthlyVnd: statutory.dependentDeductionMonthlyVnd,
    totalEmployees: uniqueAll.size,
    progressiveEmployees: uniqueProg.size,
    nonContractEmployees: uniqueNonContract.size,
    nonResidentEmployees: uniqueNonRes.size,
    totalGrossIncomeVnd,
    totalNonTaxableAllowanceVnd,
    totalAssessableIncomeVnd,
    totalInsuranceVnd,
    totalPersonalDeductionVnd,
    totalDependentDeductionVnd,
    totalTaxableIncomeVnd,
    progressivePitVnd,
    flat10PitVnd,
    nonResident20PitVnd,
    totalPitWithheldVnd: progressivePitVnd + flat10PitVnd + nonResident20PitVnd,
    entries: params.entries
  }
}

/**
 * Renders HTKK 5.x compatible XML for Vietnam PIT Forms:
 * - 05/KK-TNCN (maTKhai = 894, Monthly/Quarterly PIT withholding return)
 * - 05/QTT-TNCN (maTKhai = 895, Annual PIT finalization return + 05-1/BK-QTT-TNCN & 05-2/BK-QTT-TNCN appendices)
 */
export function renderHtkk05TncnXml(
  report: PitDeclaration05Report,
  opts: { address?: string | null; filedDate?: string } = {}
): string {
  const filedDate = opts.filedDate || new Date().toISOString().slice(0, 10)
  const isAnnual = report.formCode === "05/QTT-TNCN"
  const maTKhai = isAnnual ? "895" : "894"
  const tenTKhai = isAnnual
    ? "Tờ khai quyết toán thuế thu nhập cá nhân (Mẫu số 05/QTT-TNCN)"
    : "Tờ khai khấu trừ thuế thu nhập cá nhân (Mẫu số 05/KK-TNCN)"
  const kieuKy = report.taxPeriodType === "annual" ? "Y" : report.taxPeriodType === "monthly" ? "M" : "Q"
  const kyKKhai =
    report.taxPeriodType === "annual"
      ? `${report.year}`
      : report.taxPeriodType === "monthly"
        ? `${String(report.periodNumber).padStart(2, "0")}/${report.year}`
        : `Q${report.periodNumber}/${report.year}`

  // Group by (employeeId, contractType) so mid-year contract switches never mix 05-1 & 05-2 appendices
  const byEmp = new Map<
    string,
    {
      name: string
      taxCode: string
      citizenId: string
      contractType: PitContractType
      assessable: number
      insurance: number
      personalDed: number
      dependentDed: number
      taxable: number
      pit: number
    }
  >()
  for (const e of report.entries) {
    const key = `${e.employeeId}:${e.contractType}`
    const slot = byEmp.get(key) ?? {
      name: e.employeeName,
      taxCode: e.employeeTaxCode ?? "",
      citizenId: e.employeeCitizenId ?? "",
      contractType: e.contractType,
      assessable: 0,
      insurance: 0,
      personalDed: 0,
      dependentDed: 0,
      taxable: 0,
      pit: 0
    }
    slot.assessable += Math.max(0, e.grossIncomeVnd - e.nonTaxableAllowanceVnd)
    slot.insurance += e.socialInsuranceVnd
    slot.personalDed += e.personalDeductionVnd
    slot.dependentDed += e.dependentDeductionVnd
    slot.taxable += e.taxableIncomeVnd
    slot.pit += e.pitWithheldVnd
    byEmp.set(key, slot)
  }

  const progRows = [...byEmp.values()].filter((r) => r.contractType === "labor_contract")
  const flatRows = [...byEmp.values()].filter((r) => r.contractType !== "labor_contract")

  const renderBk051 = progRows
    .map(
      (r, idx) => `        <ChiTiet id="ID_${idx + 1}">
          <hoVaTen>${escapeXml(r.name)}</hoVaTen>
          <mst>${escapeXml(r.taxCode)}</mst>
          <soCMND>${escapeXml(r.citizenId)}</soCMND>
          <tongThuNhapChiuThue>${r.assessable}</tongThuNhapChiuThue>
          <baoHiemDuocTru>${r.insurance}</baoHiemDuocTru>
          <giamTruBanThan>${r.personalDed}</giamTruBanThan>
          <giamTruNguoiPhuThuoc>${r.dependentDed}</giamTruNguoiPhuThuoc>
          <thuNhapTinhThue>${r.taxable}</thuNhapTinhThue>
          <thueTNCNDaKhauTru>${r.pit}</thueTNCNDaKhauTru>
        </ChiTiet>`
    )
    .join("\n")

  const renderBk052 = flatRows
    .map(
      (r, idx) => `        <ChiTiet id="ID_${idx + 1}">
          <hoVaTen>${escapeXml(r.name)}</hoVaTen>
          <mst>${escapeXml(r.taxCode)}</mst>
          <soCMND>${escapeXml(r.citizenId)}</soCMND>
          <loaiHopDong>${escapeXml(r.contractType)}</loaiHopDong>
          <tongThuNhapChiuThue>${r.assessable}</tongThuNhapChiuThue>
          <thueTNCNDaKhauTru>${r.pit}</thueTNCNDaKhauTru>
        </ChiTiet>`
    )
    .join("\n")

  const totalAssessableVnd =
    report.totalAssessableIncomeVnd ?? Math.max(0, report.totalGrossIncomeVnd - report.totalNonTaxableAllowanceVnd)

  return `<?xml version="1.0" encoding="UTF-8"?>
<HSoThueDTu xmlns="http://kekhaithue.gdt.gov.vn/TKhaiThue" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <HSoKhaiThue id="ID_1">
    <TTinChung>
      <TTinDVu>
        <maDVu>T-TAX</maDVu>
        <tenDVu>T-Tax Vietnam AI Accounting</tenDVu>
        <pbanDVu>0.3.0</pbanDVu>
        <ttinNhaCCapDVu>T-Tax</ttinNhaCCapDVu>
      </TTinDVu>
      <TTinTKhaiThue>
        <TKhaiThue>
          <maTKhai>${maTKhai}</maTKhai>
          <tenTKhai>${escapeXml(tenTKhai)}</tenTKhai>
          <moTaBMau>(Ban hành kèm theo Thông tư số 80/2021/TT-BTC)</moTaBMau>
          <pbanTKhaiXML>2.5.0</pbanTKhaiXML>
          <loaiTKhai>C</loaiTKhai>
          <soLan>0</soLan>
          <KyKKhaiThue>
            <kieuKy>${kieuKy}</kieuKy>
            <kyKKhai>${escapeXml(kyKKhai)}</kyKKhai>
            <kyKKhaiTuNgay>${escapeXml(report.periodFromDmy)}</kyKKhaiTuNgay>
            <kyKKhaiDenNgay>${escapeXml(report.periodToDmy)}</kyKKhaiDenNgay>
          </KyKKhaiThue>
          <ngayLapTKhai>${escapeXml(filedDate)}</ngayLapTKhai>
          <giaHan>false</giaHan>
          <nguoiKy>${escapeXml(report.workspaceName)}</nguoiKy>
          <ngayKy>${escapeXml(filedDate)}</ngayKy>
        </TKhaiThue>
        <NNT>
          <mst>${escapeXml(report.workspaceTaxCode)}</mst>
          <tenNNT>${escapeXml(report.workspaceName)}</tenNNT>
          <dchiNNT>${escapeXml(opts.address || "")}</dchiNNT>
        </NNT>
      </TTinTKhaiThue>
    </TTinChung>
    <CTieuTKhaiChinh>
      <ct21_TongSoNLD>${report.totalEmployees}</ct21_TongSoNLD>
      <ct22_CaNhanCuTruCoHDLD>${report.progressiveEmployees}</ct22_CaNhanCuTruCoHDLD>
      <ct23_CaNhanKhongHDLD>${report.nonContractEmployees}</ct23_CaNhanKhongHDLD>
      <ct24_CaNhanKhongCuTru>${report.nonResidentEmployees}</ct24_CaNhanKhongCuTru>
      <ct26_TongTNCTTraChoCaNhan>${totalAssessableVnd}</ct26_TongTNCTTraChoCaNhan>
      <ct27_TongGiamTruBanThan>${report.totalPersonalDeductionVnd}</ct27_TongGiamTruBanThan>
      <ct28_TongGiamTruPhuThuoc>${report.totalDependentDeductionVnd}</ct28_TongGiamTruPhuThuoc>
      <ct29_TongBaoHiem>${report.totalInsuranceVnd}</ct29_TongBaoHiem>
      <ct30_TongThuNhapTinhThue>${report.totalTaxableIncomeVnd}</ct30_TongThuNhapTinhThue>
      <ct32_ThueTNCNLuyTien>${report.progressivePitVnd}</ct32_ThueTNCNLuyTien>
      <ct33_ThueTNCNKhauTru10>${report.flat10PitVnd}</ct33_ThueTNCNKhauTru10>
      <ct34_ThueTNCNKhongCuTru20>${report.nonResident20PitVnd}</ct34_ThueTNCNKhongCuTru20>
      <ct36_TongThueTNCNDaKhauTru>${report.totalPitWithheldVnd}</ct36_TongThueTNCNDaKhauTru>
    </CTieuTKhaiChinh>
    <PLuc>
      <PLuc_05_1_BK_QTT_TNCN>
${renderBk051}
      </PLuc_05_1_BK_QTT_TNCN>
      <PLuc_05_2_BK_QTT_TNCN>
${renderBk052}
      </PLuc_05_2_BK_QTT_TNCN>
    </PLuc>
  </HSoKhaiThue>
</HSoThueDTu>
`
}

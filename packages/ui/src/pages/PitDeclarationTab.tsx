import React, { useCallback, useEffect, useMemo, useState } from "react"
import { Calculator, Download, Plus, Trash2, Users } from "lucide-react"
import {
  computeMonthlyPit,
  type PitContractType,
  type PitDeclaration05Report,
  type PitEmployeeDTO,
  type WorkspaceDTO
} from "@t-tax/core/browser"
import { useTransport } from "../transport/client.js"
import { MoneyInput } from "../components/MoneyInput.js"
import { formatMoney } from "../utils/format.js"

interface PitTabProps {
  workspace: WorkspaceDTO
  onChanged: () => void
  onToast: (msg: string, tone?: "ok" | "warn" | "err") => void
}

export function PitDeclarationTab({ workspace, onChanged, onToast }: PitTabProps) {
  const transport = useTransport()
  const [formCode, setFormCode] = useState<"05/KK-TNCN" | "05/QTT-TNCN">("05/KK-TNCN")
  const [periodYm, setPeriodYm] = useState(() => new Date().toISOString().slice(0, 7))
  const [year, setYear] = useState(() => new Date().getFullYear())
  const [employees, setEmployees] = useState<PitEmployeeDTO[]>([])
  const [report, setReport] = useState<PitDeclaration05Report | null>(null)

  const [empForm, setEmpForm] = useState({
    fullName: "",
    taxCode: "",
    citizenId: "",
    contractType: "labor_contract" as PitContractType,
    dependentCount: 0,
    baseSalaryVnd: 25_000_000
  })

  const [payForm, setPayForm] = useState({
    employeeId: "",
    grossIncomeVnd: 25_000_000,
    nonTaxableAllowanceVnd: 0,
    socialInsuranceVnd: 2_625_000,
    hasCommitment08: false,
    postJournal: true
  })

  const load = useCallback(async () => {
    if (!transport.listPitEmployees || !transport.getPitDeclaration05) return
    const [emps, rep] = await Promise.all([
      transport.listPitEmployees(workspace.id),
      transport.getPitDeclaration05(
        workspace.id,
        formCode === "05/QTT-TNCN"
          ? { formCode: "05/QTT-TNCN", taxPeriodType: "annual", year }
          : { formCode: "05/KK-TNCN", taxPeriodType: "monthly", periodYm }
      )
    ])
    setEmployees(emps)
    setReport(rep)
    if (emps.length > 0 && !emps.some((e) => e.id === payForm.employeeId)) {
      const first = emps[0]!
      setPayForm((prev) => ({
        ...prev,
        employeeId: first.id,
        grossIncomeVnd: first.baseSalaryVnd || prev.grossIncomeVnd
      }))
    }
  }, [workspace.id, transport, formCode, periodYm, year, payForm.employeeId])

  useEffect(() => {
    load().catch(() => {})
  }, [load])

  const selectedEmp = useMemo(() => employees.find((e) => e.id === payForm.employeeId), [employees, payForm.employeeId])

  const livePreview = useMemo(() => {
    const y = Number(periodYm.slice(0, 4)) || new Date().getFullYear()
    return computeMonthlyPit({
      contractType: selectedEmp?.contractType ?? "labor_contract",
      grossIncomeVnd: payForm.grossIncomeVnd,
      nonTaxableAllowanceVnd: payForm.nonTaxableAllowanceVnd,
      socialInsuranceVnd: payForm.socialInsuranceVnd,
      dependentCount: selectedEmp?.dependentCount ?? 0,
      hasCommitment08: payForm.hasCommitment08,
      year: y
    })
  }, [selectedEmp, payForm, periodYm])

  const handleAddEmployee = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!transport.upsertPitEmployee) return
    if (!empForm.fullName.trim()) {
      onToast("Nhập họ tên nhân viên / cá nhân.", "warn")
      return
    }
    try {
      await transport.upsertPitEmployee(workspace.id, empForm)
      setEmpForm({
        fullName: "",
        taxCode: "",
        citizenId: "",
        contractType: "labor_contract",
        dependentCount: 0,
        baseSalaryVnd: 25_000_000
      })
      onToast("Đã thêm hồ sơ nhân sự TNCN.", "ok")
      await load()
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Lỗi thêm nhân sự", "err")
    }
  }

  const handlePostPayroll = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!transport.postPitPayrollEntry || !payForm.employeeId) {
      onToast("Chọn nhân viên trước khi tính & hạch toán thuế TNCN.", "warn")
      return
    }
    try {
      const entry = await transport.postPitPayrollEntry(workspace.id, {
        ...payForm,
        periodYm
      })
      onToast(
        `Đã khấu trừ TNCN ${entry.employeeName}: ${formatMoney(entry.pitWithheldVnd)}${entry.voucherNo ? ` (Phiếu ${entry.voucherNo})` : ""}.`,
        "ok"
      )
      await load()
      onChanged()
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Lỗi hạch toán lương & TNCN", "err")
    }
  }

  const handleExportXml = async () => {
    if (!transport.exportHtkk05TncnXml) return
    try {
      const res = await transport.exportHtkk05TncnXml(
        workspace.id,
        formCode === "05/QTT-TNCN"
          ? { formCode: "05/QTT-TNCN", taxPeriodType: "annual", year }
          : { formCode: "05/KK-TNCN", taxPeriodType: "monthly", periodYm }
      )
      if (!res.canceled && res.savedPath) {
        onToast(`Đã xuất XML ${formCode} (HTKK 5.x): ${res.savedPath}`, "ok")
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Lỗi xuất XML 05/TNCN", "err")
    }
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col p-4 gap-3.5 overflow-y-auto">
      {/* Header Controls & KPIs */}
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex flex-wrap items-center gap-2">
          <div className="seg">
            <button type="button" className={formCode === "05/KK-TNCN" ? "on" : ""} onClick={() => setFormCode("05/KK-TNCN")}>
              05/KK-TNCN (Tháng)
            </button>
            <button type="button" className={formCode === "05/QTT-TNCN" ? "on" : ""} onClick={() => setFormCode("05/QTT-TNCN")}>
              05/QTT-TNCN (Quyết toán năm)
            </button>
          </div>
          {formCode === "05/KK-TNCN" ? (
            <input
              type="month"
              value={periodYm}
              onChange={(e) => setPeriodYm(e.target.value)}
              className="h-8 px-2.5 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px] tnum"
            />
          ) : (
            <input
              type="number"
              min={2020}
              max={2035}
              value={year}
              onChange={(e) => setYear(Number(e.target.value) || new Date().getFullYear())}
              className="h-8 w-24 px-2.5 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px] tnum"
            />
          )}
        </div>
        <button type="button" onClick={() => void handleExportXml()} className="pb">
          <Download size={13} />
          <span>Xuất XML {formCode} (HTKK)</span>
        </button>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 shrink-0">
        <div className="rounded-[12px] border border-[var(--line)] bg-[var(--panel)] p-3">
          <div className="text-[11px] text-[var(--muted)]">Tổng Thu nhập chịu thuế [26]</div>
          <div className="text-[18px] font-bold tnum mt-0.5">
            {formatMoney(
              report?.totalAssessableIncomeVnd ??
                Math.max(0, (report?.totalGrossIncomeVnd ?? 0) - (report?.totalNonTaxableAllowanceVnd ?? 0))
            )}
          </div>
          <div className="text-[10.5px] text-[var(--dim)]">
            {report?.totalEmployees ?? 0} cá nhân · {report?.lawRegime === "2026_NQ110_5BRACKET" ? "NQ 110/2025 (15,5tr / 6,2tr)" : "NQ 954/2020 (11tr / 4,4tr)"}
          </div>
        </div>
        <div className="rounded-[12px] border border-[var(--line)] bg-[var(--panel)] p-3">
          <div className="text-[11px] text-[var(--muted)]">Tổng Giảm trừ & BHXH</div>
          <div className="text-[18px] font-bold tnum text-[var(--cyan)] mt-0.5">
            {formatMoney(
              (report?.totalPersonalDeductionVnd ?? 0) +
                (report?.totalDependentDeductionVnd ?? 0) +
                (report?.totalInsuranceVnd ?? 0)
            )}
          </div>
          <div className="text-[10.5px] text-[var(--dim)] tnum">
            TN tính thuế [30]: {formatMoney(report?.totalTaxableIncomeVnd ?? 0)}
          </div>
        </div>
        <div className="rounded-[12px] border border-[var(--line)] bg-[var(--panel)] p-3">
          <div className="text-[11px] text-[var(--muted)]">Thuế TNCN Lũy tiến [32]</div>
          <div className="text-[18px] font-bold tnum text-[var(--amber)] mt-0.5">{formatMoney(report?.progressivePitVnd ?? 0)}</div>
          <div className="text-[10.5px] text-[var(--dim)]">{report?.progressiveEmployees ?? 0} NLĐ có HĐLĐ</div>
        </div>
        <div className="rounded-[12px] border border-[var(--line)] bg-[var(--panel)] p-3">
          <div className="text-[11px] text-[var(--muted)]">Tổng TNCN đã khấu trừ [36]</div>
          <div className="text-[18px] font-bold tnum text-[var(--rose)] mt-0.5">{formatMoney(report?.totalPitWithheldVnd ?? 0)}</div>
          <div className="text-[10.5px] text-[var(--dim)] tnum">Vãng lai 10% [33]: {formatMoney(report?.flat10PitVnd ?? 0)}</div>
        </div>
      </div>

      {/* Two-column forms: Add Employee + Post Monthly Payroll */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 shrink-0">
        <form onSubmit={handleAddEmployee} className="rounded-[13px] border border-[var(--line)] bg-[var(--panel)] p-3.5 space-y-2.5">
          <div className="text-[12.5px] font-semibold flex items-center gap-1.5">
            <Users size={14} className="text-[var(--cyan)]" />
            <span>Thêm Nhân sự / Cá nhân chịu thuế TNCN</span>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <input
              placeholder="Họ và tên *"
              value={empForm.fullName}
              onChange={(e) => setEmpForm({ ...empForm, fullName: e.target.value })}
              className="col-span-2 h-8 px-2.5 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
            />
            <input
              placeholder="MST cá nhân"
              value={empForm.taxCode}
              onChange={(e) => setEmpForm({ ...empForm, taxCode: e.target.value })}
              className="h-8 px-2.5 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px] tnum"
            />
            <input
              placeholder="CCCD / CMND"
              value={empForm.citizenId}
              onChange={(e) => setEmpForm({ ...empForm, citizenId: e.target.value })}
              className="h-8 px-2.5 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px] tnum"
            />
            <select
              value={empForm.contractType}
              onChange={(e) => setEmpForm({ ...empForm, contractType: e.target.value as PitContractType })}
              className="h-8 px-2 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
            >
              <option value="labor_contract" className="bg-[var(--panel-solid)]">HĐLĐ ≥ 3 tháng (Lũy tiến)</option>
              <option value="non_contract" className="bg-[var(--panel-solid)]">Vãng lai / Dịch vụ (10%)</option>
              <option value="non_resident" className="bg-[var(--panel-solid)]">Không cư trú (20%)</option>
            </select>
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] text-[var(--muted)] shrink-0">NPT:</span>
              <input
                type="number"
                min={0}
                max={20}
                value={empForm.dependentCount}
                onChange={(e) => setEmpForm({ ...empForm, dependentCount: Number(e.target.value) || 0 })}
                className="w-full h-8 px-2 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px] tnum"
              />
            </div>
            <div className="col-span-2 flex items-center gap-2">
              <MoneyInput
                value={empForm.baseSalaryVnd}
                onChange={(v) => setEmpForm({ ...empForm, baseSalaryVnd: v })}
                className="flex-1 h-8 px-2.5 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px] tnum"
              />
              <button type="submit" className="gb h-8 shrink-0">
                <Plus size={13} />
                <span>Thêm nhân sự</span>
              </button>
            </div>
          </div>
        </form>

        <form onSubmit={handlePostPayroll} className="rounded-[13px] border border-[var(--line)] bg-[var(--panel)] p-3.5 space-y-2.5">
          <div className="text-[12.5px] font-semibold flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5">
              <Calculator size={14} className="text-[var(--amber)]" />
              <span>Tính & Hạch toán Lương + Khấu trừ TNCN ({periodYm})</span>
            </span>
            <span className="text-[11px] text-[var(--amber)] tnum font-bold">
              TNCN dự kiến: {formatMoney(livePreview.pitWithheldVnd)}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <select
              value={payForm.employeeId}
              onChange={(e) => {
                const emp = employees.find((x) => x.id === e.target.value)
                setPayForm({
                  ...payForm,
                  employeeId: e.target.value,
                  grossIncomeVnd: emp?.baseSalaryVnd || payForm.grossIncomeVnd
                })
              }}
              className="col-span-2 h-8 px-2 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
            >
              <option value="" className="bg-[var(--panel-solid)]">-- Chọn nhân sự ({employees.length}) --</option>
              {employees.map((emp) => (
                <option key={emp.id} value={emp.id} className="bg-[var(--panel-solid)]">
                  {emp.code} · {emp.fullName} ({emp.contractType === "labor_contract" ? `HĐLĐ · ${emp.dependentCount} NPT` : emp.contractType === "non_contract" ? "Vãng lai 10%" : "Không cư trú 20%"})
                </option>
              ))}
            </select>
            <div>
              <label className="block text-[10.5px] text-[var(--muted)] mb-0.5">Tổng thu nhập (Gross)</label>
              <MoneyInput
                value={payForm.grossIncomeVnd}
                onChange={(v) => setPayForm({ ...payForm, grossIncomeVnd: v })}
                className="w-full h-8 px-2.5 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px] tnum"
              />
            </div>
            <div>
              <label className="block text-[10.5px] text-[var(--muted)] mb-0.5">BHXH/BHYT/BHTN NLĐ</label>
              <MoneyInput
                value={payForm.socialInsuranceVnd}
                onChange={(v) => setPayForm({ ...payForm, socialInsuranceVnd: v })}
                className="w-full h-8 px-2.5 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px] tnum"
              />
            </div>
            <div>
              <label className="block text-[10.5px] text-[var(--muted)] mb-0.5">Phụ cấp không chịu thuế</label>
              <MoneyInput
                value={payForm.nonTaxableAllowanceVnd}
                onChange={(v) => setPayForm({ ...payForm, nonTaxableAllowanceVnd: v })}
                className="w-full h-8 px-2.5 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px] tnum"
              />
            </div>
            <div className="flex flex-col justify-center gap-1">
              <label className="flex items-center gap-1.5 text-[11px] text-[var(--muted)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={payForm.postJournal}
                  onChange={(e) => setPayForm({ ...payForm, postJournal: e.target.checked })}
                />
                <span>Định khoản 642/334/3335</span>
              </label>
              {selectedEmp?.contractType === "non_contract" && (
                <label className="flex items-center gap-1.5 text-[11px] text-[var(--amber)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={payForm.hasCommitment08}
                    onChange={(e) => setPayForm({ ...payForm, hasCommitment08: e.target.checked })}
                  />
                  <span>Có Cam kết 08/CK-TNCN (miễn 10%)</span>
                </label>
              )}
            </div>
            <button type="submit" className="col-span-2 pb justify-center h-8">
              <Calculator size={13} />
              <span>Hạch toán kỳ {periodYm}</span>
            </button>
          </div>
        </form>
      </div>

      {/* PIT Payroll Entries Table */}
      <div className="rounded-[14px] border border-[var(--line)] bg-[var(--panel)] overflow-x-auto">
        <table className="w-full text-left border-collapse text-[12px]">
          <thead>
            <tr className="bg-[var(--raised)] border-b border-[var(--line)] text-[10.5px] uppercase text-[var(--muted)]">
              <th className="py-2 px-3">Kỳ / Nhân sự</th>
              <th className="py-2 px-3">Loại HĐ</th>
              <th className="py-2 px-3 text-right">Tổng TN</th>
              <th className="py-2 px-3 text-right">BHXH + Giảm trừ</th>
              <th className="py-2 px-3 text-right">TN tính thuế</th>
              <th className="py-2 px-3 text-right">TNCN khấu trừ</th>
              <th className="py-2 px-3 text-right">Thực lĩnh</th>
              <th className="py-2 px-3 text-right">Xóa</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--line)]">
            {!report || report.entries.length === 0 ? (
              <tr>
                <td colSpan={8} className="py-8 text-center text-[var(--dim)]">
                  Chưa có dòng lương / khấu trừ TNCN nào trong kỳ {report?.periodLabel ?? periodYm}.
                </td>
              </tr>
            ) : (
              report.entries.map((row) => (
                <tr key={row.id} className="hover:bg-[var(--hover)]">
                  <td className="py-2 px-3">
                    <div className="font-medium">{row.employeeName}</div>
                    <div className="text-[10.5px] text-[var(--dim)] tnum">
                      {row.periodYm} · {row.employeeTaxCode || row.employeeCitizenId || row.employeeCode}
                      {row.voucherNo ? ` · ${row.voucherNo}` : ""}
                    </div>
                  </td>
                  <td className="py-2 px-3">
                    <span className={`tag ${row.contractType === "labor_contract" ? "tag-ok" : "tag-warn"}`}>
                      {row.contractType === "labor_contract" ? `HĐLĐ (${row.dependentCount} NPT)` : row.contractType === "non_contract" ? "Vãng lai 10%" : "KCT 20%"}
                    </span>
                  </td>
                  <td className="py-2 px-3 text-right tnum">{formatMoney(row.grossIncomeVnd)}</td>
                  <td className="py-2 px-3 text-right tnum text-[var(--muted)]">
                    {formatMoney(row.socialInsuranceVnd + row.personalDeductionVnd + row.dependentDeductionVnd)}
                  </td>
                  <td className="py-2 px-3 text-right tnum">{formatMoney(row.taxableIncomeVnd)}</td>
                  <td className="py-2 px-3 text-right tnum font-bold text-[var(--rose)]">{formatMoney(row.pitWithheldVnd)}</td>
                  <td className="py-2 px-3 text-right tnum font-semibold text-[var(--green)]">{formatMoney(row.netPayVnd)}</td>
                  <td className="py-2 px-3 text-right">
                    <button
                      type="button"
                      onClick={async () => {
                        await transport.deletePitPayrollEntry?.(workspace.id, row.id)
                        await load()
                        onChanged()
                        onToast("Đã xóa dòng lương & hoàn tác bút toán TNCN.", "ok")
                      }}
                      className="text-[var(--rose)] hover:opacity-80"
                    >
                      <Trash2 size={13.5} />
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}

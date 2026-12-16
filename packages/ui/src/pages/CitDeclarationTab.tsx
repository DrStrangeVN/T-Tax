import React, { useCallback, useEffect, useState } from "react"
import { Download, RefreshCw, CheckCircle2, AlertTriangle, ShieldAlert, Calculator } from "lucide-react"
import type { CitDeclaration03Report, WorkspaceDTO } from "@t-tax/core/browser"
import { useTransport } from "../transport/client.js"
import { MoneyInput } from "../components/MoneyInput.js"
import { formatDateVi, formatMoney } from "../utils/format.js"

interface CitDeclarationTabProps {
  workspace: WorkspaceDTO
  range: { dateFrom?: string; dateTo?: string }
  onToast: (msg: string, tone?: "ok" | "warn" | "err") => void
}

export function CitDeclarationTab({ workspace, range, onToast }: CitDeclarationTabProps) {
  const transport = useTransport()
  const [report, setReport] = useState<CitDeclaration03Report | null>(null)
  const [loading, setLoading] = useState(false)
  const [citRatePct, setCitRatePct] = useState<number>(20)
  const [priorLoss, setPriorLoss] = useState<number>(0)
  const [provisionalPaid, setProvisionalPaid] = useState<number>(0)
  const [provisionalEdited, setProvisionalEdited] = useState<boolean>(false)
  const [manualUp, setManualUp] = useState<number>(0)
  const [manualDown, setManualDown] = useState<number>(0)

  const load = useCallback(async () => {
    if (!transport.getCitDeclaration03) return
    setLoading(true)
    try {
      const res = await transport.getCitDeclaration03(workspace.id, range)
      setReport(res)
      setCitRatePct(res.citRatePct)
      setPriorLoss(res.priorLossRequestedVnd ?? res.c3aPriorLossCarryForwardVnd)
      setProvisionalPaid(res.eProvisionalCitPaidVnd)
      setProvisionalEdited(Boolean(res.provisionalUsesManualOverride))
      setManualUp(res.b7ManualUpwardAdjustmentsVnd)
      setManualDown(res.b8TotalDownwardAdjustmentsVnd)
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không tải được Tờ khai Quyết toán 03/TNDN", "err")
    } finally {
      setLoading(false)
    }
  }, [workspace.id, range, transport, onToast])

  useEffect(() => {
    load().catch(() => {})
  }, [load])

  const currentParams = {
    ...range,
    citRatePct,
    priorLossCarryForwardVnd: Math.max(0, Math.round(priorLoss || 0)),
    ...(provisionalEdited ? { provisionalCitPaidVnd: Math.max(0, Math.round(provisionalPaid || 0)) } : {}),
    manualUpwardAdjustmentVnd: Math.max(0, Math.round(manualUp || 0)),
    manualDownwardAdjustmentVnd: Math.max(0, Math.round(manualDown || 0))
  }

  const handleSaveParams = async (overrideRate?: number, resetProvisionalToAuto = false) => {
    if (!transport.getCitDeclaration03) return
    setLoading(true)
    try {
      const res = await transport.getCitDeclaration03(workspace.id, {
        ...currentParams,
        citRatePct: overrideRate ?? citRatePct,
        persistSettings: true,
        ...(resetProvisionalToAuto ? { resetProvisionalToAuto: true, provisionalCitPaidVnd: undefined } : {})
      })
      setReport(res)
      setCitRatePct(res.citRatePct)
      setPriorLoss(res.priorLossRequestedVnd ?? res.c3aPriorLossCarryForwardVnd)
      setProvisionalPaid(res.eProvisionalCitPaidVnd)
      setProvisionalEdited(Boolean(res.provisionalUsesManualOverride))
      onToast(
        resetProvisionalToAuto
          ? "Đã đồng bộ lại Thuế TNDN tạm nộp [E] từ sổ cái TK 3334."
          : "Đã cập nhật chỉ tiêu Quyết toán Thuế TNDN 03/TNDN.",
        "ok"
      )
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không thể cập nhật 03/TNDN", "err")
    } finally {
      setLoading(false)
    }
  }

  const handleExportXml = async () => {
    if (!transport.exportHtkk03TndnXml) return
    try {
      const res = await transport.exportHtkk03TndnXml(workspace.id, currentParams)
      if (!res.canceled && res.savedPath) {
        onToast(`Đã xuất Tờ khai 03/TNDN XML (HTKK 5.x): ${res.savedPath}`, "ok")
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Lỗi xuất XML 03/TNDN", "err")
    }
  }

  const handleExportExcel = async () => {
    if (!transport.exportCitDeclaration03Excel) return
    try {
      const res = await transport.exportCitDeclaration03Excel(workspace.id, currentParams)
      if (!res.canceled && res.savedPath) {
        onToast(`Đã xuất Excel Quyết toán 03/TNDN + Bảng kê B4: ${res.savedPath}`, "ok")
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Lỗi xuất Excel 03/TNDN", "err")
    }
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-3.5 overflow-y-auto pr-0.5">
      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 shrink-0">
        <div className="rounded-[12px] border border-[var(--line)] bg-[var(--panel)] p-3">
          <div className="text-[11px] text-[var(--muted)]">[A1] LN kế toán trước thuế</div>
          <div className="text-[18px] font-bold tnum text-[var(--text)] mt-0.5">
            {formatMoney(report?.a1AccountingProfitBeforeTaxVnd ?? 0)}
          </div>
          <div className="text-[10.5px] text-[var(--dim)] tnum">
            Thu nhập tính thuế [C4]: {formatMoney(report?.c4AssessableIncomeVnd ?? 0)}
          </div>
        </div>

        <div className="rounded-[12px] border border-[var(--line)] bg-[var(--panel)] p-3">
          <div className="text-[11px] text-[var(--muted)]">[B4] Chi phí loại trừ tự động</div>
          <div
            className={`text-[18px] font-bold tnum mt-0.5 ${
              (report?.b4AutoNonDeductibleExpensesVnd ?? 0) > 0 ? "text-[var(--amber)]" : "text-[var(--green)]"
            }`}
          >
            {formatMoney(report?.b4AutoNonDeductibleExpensesVnd ?? 0)}
          </div>
          <div className="text-[10.5px] text-[var(--dim)] tnum">
            {report?.nonDeductibleItems.length ?? 0} chứng từ tiền mặt / MST rủi ro / không trừ
          </div>
        </div>

        <div className="rounded-[12px] border border-[var(--line)] bg-[var(--panel)] p-3">
          <div className="text-[11px] text-[var(--muted)]">[C10] Tổng Thuế TNDN ({report?.citRatePct ?? citRatePct}%)</div>
          <div className="text-[18px] font-bold tnum text-[var(--cyan)] mt-0.5">
            {formatMoney(report?.c10TotalCitPayableVnd ?? 0)}
          </div>
          <div className="text-[10.5px] text-[var(--dim)] tnum">
            Đã tạm nộp [E]: {formatMoney(report?.eProvisionalCitPaidVnd ?? 0)}
          </div>
        </div>

        <div className="rounded-[12px] border border-[var(--line)] bg-[var(--panel)] p-3">
          <div className="text-[11px] text-[var(--muted)]">
            {(report?.gRemainingCitPayableVnd ?? 0) >= 0 ? "[G] TNDN còn phải nộp" : "[G] TNDN nộp thừa"}
          </div>
          <div
            className={`text-[18px] font-bold tnum mt-0.5 ${
              (report?.gRemainingCitPayableVnd ?? 0) > 0 ? "text-[var(--rose)]" : "text-[var(--green)]"
            }`}
          >
            {formatMoney(Math.abs(report?.gRemainingCitPayableVnd ?? 0))}
          </div>
          <div className="text-[10.5px] text-[var(--dim)] tnum">
            Tạm nộp 4 quý: {report?.provisionalRatioPct ?? 100}% (mốc NĐ 91: ≥80%)
          </div>
        </div>
      </div>

      {/* Law 67/2025/QH15 SME Rate Tier Banner */}
      {report?.smeRateMismatchWarning && report.suggestedSmeCitRatePct && (
        <div className="rounded-[12px] border border-[var(--amber)]/40 bg-[var(--amber-s)] px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 shrink-0 text-[12px]">
          <div className="flex items-center gap-2 text-[var(--text)]">
            <AlertTriangle size={15} className="text-[var(--amber)] shrink-0" />
            <span>{report.smeRateMismatchWarning}</span>
          </div>
          <button
            type="button"
            onClick={() => {
              const suggested = report.suggestedSmeCitRatePct!
              setCitRatePct(suggested)
              void handleSaveParams(suggested)
            }}
            className="gb shrink-0"
          >
            Áp dụng thuế suất {report.suggestedSmeCitRatePct}%
          </button>
        </div>
      )}

      {/* Decree 91/2022 80% Provisional Compliance Banner */}
      {report && (
        <div className="rounded-[12px] border border-[var(--line)] bg-[var(--panel)] px-4 py-3 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            {report.compliant80PctRule ? (
              <CheckCircle2 size={16} className="text-[var(--green)] shrink-0" />
            ) : (
              <AlertTriangle size={16} className="text-[var(--amber)] shrink-0" />
            )}
            <div className="min-w-0">
              <div className="text-[12.5px] font-semibold text-[var(--text)]">
                Kiểm tra Quy tắc Tạm nộp 80% Thuế TNDN 4 Quý (NĐ 91/2022/NĐ-CP)
              </div>
              <div className="text-[11px] text-[var(--muted)] tnum">
                Mốc tối thiểu 80%: <strong>{formatMoney(report.required80PctProvisionalVnd)}</strong> · Đã tạm nộp:{" "}
                <strong>{formatMoney(report.eProvisionalCitPaidVnd)}</strong> ({report.provisionalRatioPct}%)
                {!report.compliant80PctRule && (
                  <span className="text-[var(--amber)] font-semibold">
                    {" "}
                    · Còn thiếu {formatMoney(report.shortfall80PctVnd)} (rủi ro tiền chậm nộp 0.03%/ngày)
                  </span>
                )}
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button type="button" onClick={() => void load()} disabled={loading} className="gb">
              <RefreshCw size={12.5} className={loading ? "animate-spin" : ""} />
              <span>Tính lại</span>
            </button>
            <button type="button" onClick={() => void handleExportXml()} className="gb hl">
              <Download size={13} />
              <span>XML 03/TNDN (HTKK)</span>
            </button>
            <button type="button" onClick={() => void handleExportExcel()} className="pb">
              <Download size={13} />
              <span>Xuất Excel 03/TNDN</span>
            </button>
          </div>
        </div>
      )}

      {/* Editable Parameters Strip */}
      <div className="rounded-[14px] border border-[var(--line)] bg-[var(--panel)] p-3.5 grid grid-cols-2 lg:grid-cols-6 gap-2.5 items-end shrink-0">
        <div>
          <label className="block text-[10.5px] text-[var(--muted)] mb-1">Thuế suất TNDN</label>
          <select
            value={citRatePct}
            onChange={(e) => {
              const rate = Number(e.target.value) || 20
              setCitRatePct(rate)
              void handleSaveParams(rate)
            }}
            className="w-full h-8 px-2 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
          >
            <option value={20} className="bg-[var(--panel-solid)]">20% (Phổ thông)</option>
            <option value={17} className="bg-[var(--panel-solid)]">17% (DN nhỏ Luật 67)</option>
            <option value={15} className="bg-[var(--panel-solid)]">15% (DN siêu nhỏ Luật 67)</option>
          </select>
        </div>
        <div>
          <label className="block text-[10.5px] text-[var(--muted)] mb-1">[C3a] Chuyển lỗ năm trước</label>
          <MoneyInput
            value={priorLoss}
            onChange={setPriorLoss}
            className="w-full h-8 px-2 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px] tnum"
          />
        </div>
        <div>
          <div className="flex items-center justify-between gap-1 mb-1">
            <label className="block text-[10.5px] text-[var(--muted)]">[E] Đã tạm nộp 4 quý</label>
            {report?.provisionalUsesManualOverride && (
              <button
                type="button"
                onClick={() => void handleSaveParams(undefined, true)}
                className="text-[10px] text-[var(--cyan)] hover:underline"
                title="Quay lại lấy tự động từ bút toán Nợ 3334 / Có 111, 112"
              >
                Theo 3334
              </button>
            )}
          </div>
          <MoneyInput
            value={provisionalPaid}
            onChange={(val) => {
              setProvisionalPaid(val)
              setProvisionalEdited(true)
            }}
            className="w-full h-8 px-2 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px] tnum"
          />
        </div>
        <div>
          <label className="block text-[10.5px] text-[var(--muted)] mb-1">[B7] ĐC tăng khác</label>
          <MoneyInput
            value={manualUp}
            onChange={setManualUp}
            className="w-full h-8 px-2 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px] tnum"
          />
        </div>
        <div>
          <label className="block text-[10.5px] text-[var(--muted)] mb-1">[B8] ĐC giảm / Miễn thuế</label>
          <MoneyInput
            value={manualDown}
            onChange={setManualDown}
            className="w-full h-8 px-2 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px] tnum"
          />
        </div>
        <div>
          <button type="button" onClick={() => void handleSaveParams()} className="gb gb-p w-full justify-center h-8">
            <Calculator size={12.5} />
            <span>Lưu chỉ tiêu</span>
          </button>
        </div>
      </div>

      {/* Main 03/TNDN Declaration Table */}
      {report && (
        <div className="rounded-[14px] border border-[var(--line)] bg-[var(--panel)] overflow-hidden shrink-0">
          <div className="px-4 py-2.5 border-b border-[var(--line)] bg-[var(--raised)] flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-semibold text-[var(--text)]">
              Tờ khai Quyết toán Thuế TNDN Mẫu 03/TNDN (TT 80/2021 · HTKK maTKhai=892) — {report.periodLabel}
            </span>
            <span className="text-[11px] text-[var(--dim)] tnum">
              {report.periodFromDmy} – {report.periodToDmy}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-[12px]">
              <thead className="bg-[var(--sheet-bg)] border-b border-[var(--line)] text-[10.5px] uppercase text-[var(--muted)]">
                <tr>
                  <th className="py-2 px-3 w-[74px]">Mã số</th>
                  <th className="py-2 px-3">Chỉ tiêu Quyết toán Thuế TNDN</th>
                  <th className="py-2 px-3 w-[210px]">Công thức / Nguồn</th>
                  <th className="py-2 px-3 text-right w-[160px]">Số tiền (VND)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--line)]">
                {report.rows.map((row) => (
                  <tr
                    key={row.code}
                    className={
                      row.isTotal
                        ? "bg-[var(--sel)] font-bold text-[var(--text)]"
                        : row.isSubtotal
                          ? "bg-[var(--raised)] font-semibold text-[var(--text)]"
                          : "hover:bg-[var(--hover)]"
                    }
                  >
                    <td className="py-2 px-3 font-mono text-[11.5px] text-[var(--cyan)] tnum">{row.code}</td>
                    <td className="py-2 px-3">{row.name}</td>
                    <td className="py-2 px-3 text-[11px] text-[var(--muted)]">{row.formula ?? ""}</td>
                    <td
                      className={`py-2 px-3 text-right tnum whitespace-nowrap ${
                        row.isTotal
                          ? row.amountVnd > 0
                            ? "text-[var(--rose)]"
                            : "text-[var(--green)]"
                          : row.amountVnd < 0
                            ? "text-[var(--rose)]"
                            : ""
                      }`}
                    >
                      {formatMoney(row.amountVnd)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* B4 Auto-Detected Non-Deductible Expenses Schedule */}
      {report && (
        <div className="rounded-[14px] border border-[var(--line)] bg-[var(--panel)] overflow-hidden shrink-0">
          <div className="px-4 py-2.5 border-b border-[var(--line)] bg-[var(--raised)] flex items-center justify-between gap-2">
            <span className="text-[12px] font-semibold text-[var(--text)] flex items-center gap-2">
              <ShieldAlert size={14} className="text-[var(--amber)]" />
              <span>Bảng kê Chi phí không được trừ tự động phát hiện [B4] ({report.nonDeductibleItems.length} chứng từ)</span>
            </span>
            <span className="text-[11.5px] font-semibold tnum text-[var(--amber)]">
              Tổng cộng: {formatMoney(report.b4AutoNonDeductibleExpensesVnd)}
              {(report.capitalizedNonCashExcludedCount ?? 0) > 0 && (
                <span className="ml-2 font-normal text-[10.5px] text-[var(--muted)]">
                  (đã tách riêng {report.capitalizedNonCashExcludedCount} chứng từ vốn hóa 15x/21x/24x khỏi P&amp;L)
                </span>
              )}
            </span>
          </div>
          {report.nonDeductibleItems.length === 0 ? (
            <div className="p-5 text-center text-[12px] text-[var(--dim)]">
              Không phát hiện chứng từ chi phí bị loại trừ tự động (tiền mặt vượt ngưỡng / danh mục không được trừ / MST rủi ro).
            </div>
          ) : (
            <div className="overflow-x-auto max-h-[260px] overflow-y-auto">
              <table className="w-full text-left border-collapse text-[11.5px]">
                <thead className="sticky top-0 bg-[var(--sheet-bg)] border-b border-[var(--line)] text-[10px] uppercase text-[var(--muted)]">
                  <tr>
                    <th className="py-2 px-3">Ngày HĐ</th>
                    <th className="py-2 px-3">Số HĐ</th>
                    <th className="py-2 px-3">Nhà cung cấp / MST</th>
                    <th className="py-2 px-3">Lý do điều chỉnh tăng [B4]</th>
                    <th className="py-2 px-3 text-right">Chi phí loại trừ</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--line)]">
                  {report.nonDeductibleItems.map((it) => (
                    <tr key={it.transactionId} className="hover:bg-[var(--hover)]">
                      <td className="py-2 px-3 tnum whitespace-nowrap text-[var(--muted)]">{formatDateVi(it.issuedAt)}</td>
                      <td className="py-2 px-3 font-mono tnum">{it.invoiceNumber || "—"}</td>
                      <td className="py-2 px-3">
                        <div className="font-medium truncate max-w-[200px]">{it.merchant}</div>
                        {it.merchantTaxCode && <div className="text-[10px] text-[var(--dim)] tnum">{it.merchantTaxCode}</div>}
                      </td>
                      <td className="py-2 px-3 text-[var(--amber)]">{it.reasons.join(" · ")}</td>
                      <td className="py-2 px-3 text-right font-semibold tnum">{formatMoney(it.preTaxAmountVnd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

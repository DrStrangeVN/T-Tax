import React, { useCallback, useEffect, useState } from "react"
import { Download, ArrowRightLeft, CheckCircle2, AlertTriangle, RefreshCw } from "lucide-react"
import type { FinancialStatementRow, FinancialStatementsReport, WorkspaceDTO } from "@t-tax/core/browser"
import { useTransport } from "../transport/client.js"
import { formatMoney } from "../utils/format.js"

interface FinancialStatementsTabProps {
  workspace: WorkspaceDTO
  range: { dateFrom?: string; dateTo?: string }
  onChanged: () => void
  onToast: (msg: string, tone?: "ok" | "warn" | "err") => void
}

function StatementTable({
  title,
  rows,
  showPrior
}: {
  title: string
  rows: FinancialStatementRow[]
  showPrior?: boolean
}) {
  return (
    <div className="rounded-[14px] border border-[var(--line)] bg-[var(--panel)] overflow-hidden flex flex-col">
      <div className="px-4 py-2.5 border-b border-[var(--line)] bg-[var(--raised)] flex items-center justify-between">
        <span className="text-[12.5px] font-semibold text-[var(--text)]">{title}</span>
        <span className="text-[10.5px] text-[var(--dim)]">ĐVT: VND</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse text-[12px]">
          <thead className="bg-[var(--sheet-bg)] border-b border-[var(--line)] text-[10.5px] uppercase tracking-wider text-[var(--muted)]">
            <tr>
              <th className="py-2 px-3 w-[62px]">Mã số</th>
              <th className="py-2 px-3">Chỉ tiêu</th>
              <th className="py-2 px-3 w-[110px]">TK tham chiếu</th>
              <th className="py-2 px-3 text-right w-[150px]">Kỳ này</th>
              {showPrior && <th className="py-2 px-3 text-right w-[140px]">Kỳ trước</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--line)]">
            {rows.map((row) => (
              <tr
                key={`${row.code}-${row.name}`}
                className={`${
                  row.isTotal
                    ? "bg-[var(--sel)] font-bold text-[var(--text)]"
                    : row.isSubtotal
                      ? "bg-[var(--raised)] font-semibold text-[var(--text)]"
                      : "hover:bg-[var(--hover)]"
                }`}
              >
                <td className="py-2 px-3 font-mono text-[11px] text-[var(--dim)] tnum">{row.code}</td>
                <td className={`py-2 px-3 ${row.indent ? "pl-7 text-[var(--muted)]" : ""}`}>{row.name}</td>
                <td className="py-2 px-3 font-mono text-[11px] text-[var(--cyan)] tnum">{row.accountHint ?? ""}</td>
                <td
                  className={`py-2 px-3 text-right tnum ${
                    row.isTotal
                      ? row.amountVnd < 0
                        ? "text-[var(--rose)]"
                        : "text-[var(--green)]"
                      : row.amountVnd < 0
                        ? "text-[var(--rose)]"
                        : ""
                  }`}
                >
                  {formatMoney(row.amountVnd)}
                </td>
                {showPrior && (
                  <td className="py-2 px-3 text-right tnum text-[var(--muted)]">
                    {typeof row.priorAmountVnd === "number" ? formatMoney(row.priorAmountVnd) : "—"}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

export function FinancialStatementsTab({ workspace, range, onChanged, onToast }: FinancialStatementsTabProps) {
  const transport = useTransport()
  const [report, setReport] = useState<FinancialStatementsReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [viewMode, setViewMode] = useState<"both" | "b02" | "b01">("both")
  const [showClosingBox, setShowClosingBox] = useState(false)
  const [accrueCit, setAccrueCit] = useState(true)
  const [closingBusy, setClosingBusy] = useState(false)

  const load = useCallback(async () => {
    if (!transport.getFinancialStatements) return
    setLoading(true)
    try {
      const res = await transport.getFinancialStatements(workspace.id, range)
      setReport(res)
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không tải được Báo cáo Tài chính", "err")
    } finally {
      setLoading(false)
    }
  }, [workspace.id, range, transport, onToast])

  useEffect(() => {
    load().catch(() => {})
  }, [load])

  const handlePeriodClosing = async () => {
    if (!transport.postPeriodClosingEntry) return
    setClosingBusy(true)
    try {
      const voucherDate = range.dateTo || new Date().toISOString().slice(0, 10)
      const res = await transport.postPeriodClosingEntry(workspace.id, {
        ...range,
        voucherDate,
        accrueCit,
        citRatePct: 20
      })
      if (!res.posted) {
        onToast(res.message || "Không có số dư doanh thu/chi phí cần kết chuyển.", "warn")
        return
      }
      setShowClosingBox(false)
      onToast(
        `Đã kết chuyển 911 (${res.voucherNo}): ${res.lineCount} dòng · Lãi/Lỗ ròng ${formatMoney(res.netProfitVnd)}.`,
        "ok"
      )
      await load()
      onChanged()
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Lỗi kết chuyển cuối kỳ 911", "err")
    } finally {
      setClosingBusy(false)
    }
  }

  const handleExportExcel = async () => {
    if (!transport.exportFinancialStatementsExcel) return
    try {
      const res = await transport.exportFinancialStatementsExcel(workspace.id, range)
      if (!res.canceled && res.savedPath) {
        onToast(`Đã xuất Bộ BCTC (B01 + B02 + CĐTK): ${res.savedPath}`, "ok")
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không thể xuất Excel BCTC", "err")
    }
  }

  const pl = report?.incomeStatement
  const bs = report?.balanceSheet

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-3 overflow-y-auto pr-0.5">
      {/* Executive KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 shrink-0">
        <div className="rounded-[12px] border border-[var(--line)] bg-[var(--panel)] p-3">
          <div className="text-[11px] text-[var(--muted)]">Doanh thu thuần (Mã 10)</div>
          <div className="text-[18px] font-bold tnum text-[var(--text)] mt-0.5">
            {formatMoney(pl?.revenueNetVnd ?? 0)}
          </div>
          <div className="text-[10.5px] text-[var(--dim)] tnum">
            Biên gộp: {pl?.grossMarginPct !== null && pl?.grossMarginPct !== undefined ? `${pl.grossMarginPct}%` : "—"}
          </div>
        </div>

        <div className="rounded-[12px] border border-[var(--line)] bg-[var(--panel)] p-3">
          <div className="text-[11px] text-[var(--muted)]">Lợi nhuận trước thuế (Mã 50)</div>
          <div
            className={`text-[18px] font-bold tnum mt-0.5 ${
              (pl?.profitBeforeTaxVnd ?? 0) >= 0 ? "text-[var(--green)]" : "text-[var(--rose)]"
            }`}
          >
            {formatMoney(pl?.profitBeforeTaxVnd ?? 0)}
          </div>
          <div className="text-[10.5px] text-[var(--dim)] tnum">
            TNDN ước tính 20%: {formatMoney(pl?.citEstimatedVnd ?? 0)}
          </div>
        </div>

        <div className="rounded-[12px] border border-[var(--line)] bg-[var(--panel)] p-3">
          <div className="text-[11px] text-[var(--muted)]">Tổng Tài sản (Mã 270)</div>
          <div className="text-[18px] font-bold tnum text-[var(--cyan)] mt-0.5">
            {formatMoney(bs?.totalAssetsVnd ?? 0)}
          </div>
          <div className="text-[10.5px] text-[var(--dim)] tnum">
            Nợ: {formatMoney(bs?.totalLiabilitiesVnd ?? 0)} · VCSH: {formatMoney(bs?.totalEquityVnd ?? 0)}
          </div>
        </div>

        <div className="rounded-[12px] border border-[var(--line)] bg-[var(--panel)] p-3 flex flex-col justify-between">
          <div className="flex items-center justify-between text-[11px] text-[var(--muted)]">
            <span>Cân đối BCTC (TS = NV)</span>
            {bs?.balanced !== false ? (
              <CheckCircle2 size={14} className="text-[var(--green)]" />
            ) : (
              <AlertTriangle size={14} className="text-[var(--amber)]" />
            )}
          </div>
          <div className={`text-[14px] font-bold mt-1 ${bs?.balanced !== false ? "text-[var(--green)]" : "text-[var(--amber)]"}`}>
            {bs?.balanced !== false ? "Cân đối chuẩn (Lệch 0 đ)" : `Lệch ${formatMoney(bs?.diffVnd ?? 0)}`}
          </div>
          <div className="text-[10.5px] text-[var(--dim)] truncate">
            {bs && bs.unclosedPeriodProfitVnd !== 0
              ? `Gồm ${formatMoney(bs.unclosedPeriodProfitVnd)} KQKD chưa KC 911`
              : `Chế độ ${workspace.accountingRegime.replace("_", " ")}`}
          </div>
        </div>
      </div>

      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="seg">
          <button type="button" className={viewMode === "both" ? "on" : ""} onClick={() => setViewMode("both")}>
            B02 + B01 Song song
          </button>
          <button type="button" className={viewMode === "b02" ? "on" : ""} onClick={() => setViewMode("b02")}>
            KQKD ({pl?.formCode ?? "B02-DN"})
          </button>
          <button type="button" className={viewMode === "b01" ? "on" : ""} onClick={() => setViewMode("b01")}>
            Cân đối KT ({bs?.formCode ?? "B01-DN"})
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => void load()} disabled={loading} className="gb">
            <RefreshCw size={12.5} className={loading ? "animate-spin" : ""} />
            <span>Làm mới</span>
          </button>
          {workspace.accountingRegime !== "HKD_2026" && (
            <button type="button" onClick={() => setShowClosingBox((v) => !v)} className="gb hl">
              <ArrowRightLeft size={13} />
              <span>Kết chuyển 911 cuối kỳ</span>
            </button>
          )}
          <button type="button" onClick={() => void handleExportExcel()} className="pb">
            <Download size={13} />
            <span>Xuất Bộ BCTC Excel</span>
          </button>
        </div>
      </div>

      {/* Inline 911 Closing Confirmation Strip */}
      {showClosingBox && (
        <div className="rounded-[12px] border border-[var(--line2)] bg-[var(--raised)] p-3.5 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="space-y-1">
            <div className="text-[12.5px] font-semibold text-[var(--text)]">
              Lập bút toán Kết chuyển Xác định Kết quả Kinh doanh (511/632/641/642/711/811 → 911 → 421)
            </div>
            <label className="inline-flex items-center gap-2 text-[11.5px] text-[var(--muted)] cursor-pointer">
              <input
                type="checkbox"
                checked={accrueCit}
                onChange={(e) => setAccrueCit(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              <span>Tự động trích chi phí thuế TNDN 20% (Nợ 821 / Có 3334) nếu có lãi trước thuế</span>
            </label>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => setShowClosingBox(false)} className="gb">
              Hủy
            </button>
            <button type="button" disabled={closingBusy} onClick={() => void handlePeriodClosing()} className="pb">
              <ArrowRightLeft size={13} />
              <span>{closingBusy ? "Đang kết chuyển..." : "Xác nhận Ghi sổ 911"}</span>
            </button>
          </div>
        </div>
      )}

      {/* Statement Tables */}
      {report && (
        <div className={`grid grid-cols-1 ${viewMode === "both" ? "xl:grid-cols-2" : ""} gap-4 pb-2`}>
          {(viewMode === "both" || viewMode === "b02") && (
            <StatementTable title={report.incomeStatement.title} rows={report.incomeStatement.rows} />
          )}
          {(viewMode === "both" || viewMode === "b01") && (
            <StatementTable
              title={report.balanceSheet.title}
              rows={[...report.balanceSheet.assetRows, ...report.balanceSheet.equityLiabilityRows]}
            />
          )}
        </div>
      )}
    </div>
  )
}

import React, { useCallback, useEffect, useMemo, useState } from "react"
import { Download, ArrowRightLeft, CheckCircle2, AlertTriangle, RefreshCw, GitCompareArrows } from "lucide-react"
import type { FinancialStatementRow, FinancialStatementsReport, WorkspaceDTO } from "@t-tax/core/browser"
import { useTransport } from "../transport/client.js"
import { formatMoney } from "../utils/format.js"

interface FinancialStatementsTabProps {
  workspace: WorkspaceDTO
  period?: "all" | "month" | "quarter" | "year"
  range: { dateFrom?: string; dateTo?: string }
  onChanged: () => void
  onToast: (msg: string, tone?: "ok" | "warn" | "err") => void
}

function pad2(n: number): string {
  return String(n).padStart(2, "0")
}

function lastDayIso(year: number, month1Based: number): string {
  const lastDay = new Date(year, month1Based, 0).getDate()
  return `${year}-${pad2(month1Based)}-${pad2(lastDay)}`
}

function computeDefaultCompareRange(
  period: "all" | "month" | "quarter" | "year",
  range: { dateFrom?: string; dateTo?: string }
): { compareDateFrom: string; compareDateTo: string } {
  const now = new Date()
  const ref = range.dateFrom ? new Date(`${range.dateFrom}T00:00:00`) : now
  const y = Number.isNaN(ref.getTime()) ? now.getFullYear() : ref.getFullYear()
  const m = Number.isNaN(ref.getTime()) ? now.getMonth() : ref.getMonth() // 0-based

  if (period === "month") {
    const prevY = m === 0 ? y - 1 : y
    const prevM = m === 0 ? 12 : m // 1-based
    return {
      compareDateFrom: `${prevY}-${pad2(prevM)}-01`,
      compareDateTo: lastDayIso(prevY, prevM)
    }
  }
  if (period === "quarter") {
    const curQ = Math.floor(m / 3) + 1
    const prevQ = curQ === 1 ? 4 : curQ - 1
    const prevY = curQ === 1 ? y - 1 : y
    const startM = (prevQ - 1) * 3 + 1
    const endM = startM + 2
    return {
      compareDateFrom: `${prevY}-${pad2(startM)}-01`,
      compareDateTo: lastDayIso(prevY, endM)
    }
  }
  // year or all -> compare against previous calendar year
  const prevY = (range.dateFrom ? y : now.getFullYear()) - 1
  return {
    compareDateFrom: `${prevY}-01-01`,
    compareDateTo: `${prevY}-12-31`
  }
}

function formatDeltaPct(current: number, prior: number | null | undefined): { label: string; tone: "up" | "down" | "flat" } {
  if (typeof prior !== "number" || prior === 0) {
    return { label: "—", tone: "flat" }
  }
  const pct = ((current - prior) / Math.abs(prior)) * 100
  if (Math.abs(pct) < 0.05) return { label: "0.0%", tone: "flat" }
  return {
    label: `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`,
    tone: pct > 0 ? "up" : "down"
  }
}

function StatementTable({
  title,
  subtitle,
  rows,
  showPrior
}: {
  title: string
  subtitle?: string
  rows: FinancialStatementRow[]
  showPrior?: boolean
}) {
  return (
    <div className="rounded-[14px] border border-[var(--line)] bg-[var(--panel)] overflow-hidden flex flex-col">
      <div className="px-4 py-2.5 border-b border-[var(--line)] bg-[var(--raised)] flex items-center justify-between gap-2">
        <div className="min-w-0">
          <span className="text-[12.5px] font-semibold text-[var(--text)]">{title}</span>
          {subtitle && <span className="ml-2 text-[10.5px] text-[var(--muted)]">{subtitle}</span>}
        </div>
        <span className="text-[10.5px] text-[var(--dim)] shrink-0">ĐVT: VND</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse text-[12px]">
          <thead className="bg-[var(--sheet-bg)] border-b border-[var(--line)] text-[10.5px] uppercase tracking-wider text-[var(--muted)]">
            <tr>
              <th className="py-2 px-3 w-[58px]">Mã số</th>
              <th className="py-2 px-3">Chỉ tiêu</th>
              <th className="py-2 px-3 w-[112px]">TK tham chiếu</th>
              <th className="py-2 px-3 text-right w-[142px]">Kỳ này</th>
              {showPrior && <th className="py-2 px-3 text-right w-[136px]">Kỳ trước</th>}
              {showPrior && <th className="py-2 px-3 text-right w-[86px]">% Biến động</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--line)]">
            {rows.map((row) => {
              const delta = showPrior ? formatDeltaPct(row.amountVnd, row.priorAmountVnd) : null
              return (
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
                    className={`py-2 px-3 text-right tnum whitespace-nowrap ${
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
                    <td className="py-2 px-3 text-right tnum whitespace-nowrap text-[var(--muted)]">
                      {typeof row.priorAmountVnd === "number" ? formatMoney(row.priorAmountVnd) : "—"}
                    </td>
                  )}
                  {showPrior && delta && (
                    <td
                      className={`py-2 px-3 text-right tnum whitespace-nowrap text-[11px] font-medium ${
                        delta.tone === "up"
                          ? "text-[var(--green)]"
                          : delta.tone === "down"
                            ? "text-[var(--rose)]"
                            : "text-[var(--dim)]"
                      }`}
                    >
                      {delta.label}
                    </td>
                  )}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}

export function FinancialStatementsTab({
  workspace,
  period = "all",
  range,
  onChanged,
  onToast
}: FinancialStatementsTabProps) {
  const transport = useTransport()
  const [report, setReport] = useState<FinancialStatementsReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [viewMode, setViewMode] = useState<"both" | "b02" | "b01" | "b03" | "all3">("both")
  const [showPrior, setShowPrior] = useState(false)
  const defaultCompare = useMemo(() => computeDefaultCompareRange(period, range), [period, range])
  const [compareFrom, setCompareFrom] = useState(defaultCompare.compareDateFrom)
  const [compareTo, setCompareTo] = useState(defaultCompare.compareDateTo)
  const [showClosingBox, setShowClosingBox] = useState(false)
  const [accrueCit, setAccrueCit] = useState(true)
  const [closingBusy, setClosingBusy] = useState(false)

  useEffect(() => {
    setCompareFrom(defaultCompare.compareDateFrom)
    setCompareTo(defaultCompare.compareDateTo)
  }, [defaultCompare])

  const effectiveQuery = useMemo(
    () => ({
      ...range,
      ...(showPrior ? { compareDateFrom: compareFrom || undefined, compareDateTo: compareTo || undefined } : {})
    }),
    [range, showPrior, compareFrom, compareTo]
  )

  const load = useCallback(async () => {
    if (!transport.getFinancialStatements) return
    setLoading(true)
    try {
      const res = await transport.getFinancialStatements(workspace.id, effectiveQuery)
      setReport(res)
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không tải được Báo cáo Tài chính", "err")
    } finally {
      setLoading(false)
    }
  }, [workspace.id, effectiveQuery, transport, onToast])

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
        `Đã kết chuyển 911 (${res.voucherNo}${res.citVoucherNo ? ` + ${res.citVoucherNo}` : ""}): ${res.lineCount} dòng · LNST ${formatMoney(res.netProfitVnd)}.`,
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
      const res = await transport.exportFinancialStatementsExcel(workspace.id, effectiveQuery)
      if (!res.canceled && res.savedPath) {
        onToast(`Đã xuất Bộ BCTC 4 sheet (B02 + B01 + B03 + CĐTK): ${res.savedPath}`, "ok")
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không thể xuất Excel BCTC", "err")
    }
  }

  const pl = report?.incomeStatement
  const bs = report?.balanceSheet
  const cf = report?.cashFlowStatement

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
            Biên gộp: {pl?.grossMarginPct !== null && pl?.grossMarginPct !== undefined ? `${pl.grossMarginPct}%` : "—"} · Biên ròng:{" "}
            {pl?.netMarginPct !== null && pl?.netMarginPct !== undefined ? `${pl.netMarginPct}%` : "—"}
          </div>
        </div>

        <div className="rounded-[12px] border border-[var(--line)] bg-[var(--panel)] p-3">
          <div className="text-[11px] text-[var(--muted)]">Lợi nhuận trước / sau thuế (50/60)</div>
          <div
            className={`text-[18px] font-bold tnum mt-0.5 ${
              (pl?.netProfitVnd ?? 0) >= 0 ? "text-[var(--green)]" : "text-[var(--rose)]"
            }`}
          >
            {formatMoney(pl?.netProfitVnd ?? 0)}
          </div>
          <div className="text-[10.5px] text-[var(--dim)] tnum">
            LNTT: {formatMoney(pl?.profitBeforeTaxVnd ?? 0)} · TNDN (821): {formatMoney(pl?.citPostedVnd ?? 0)}
          </div>
        </div>

        <div className="rounded-[12px] border border-[var(--line)] bg-[var(--panel)] p-3">
          <div className="text-[11px] text-[var(--muted)]">Tổng Tài sản (270) & Tiền (B03-70)</div>
          <div className="text-[18px] font-bold tnum text-[var(--cyan)] mt-0.5">
            {formatMoney(bs?.totalAssetsVnd ?? 0)}
          </div>
          <div className="text-[10.5px] text-[var(--dim)] tnum">
            LCTT ròng: {formatMoney(cf?.netCashChangeVnd ?? 0)} · Tiền CK: {formatMoney(cf?.closingCashVnd ?? 0)}
          </div>
        </div>

        <div className="rounded-[12px] border border-[var(--line)] bg-[var(--panel)] p-3 flex flex-col justify-between">
          <div className="flex items-center justify-between text-[11px] text-[var(--muted)]">
            <span>Cân đối BCTC (TS = NV)</span>
            {bs?.balanced !== false && cf?.reconciled !== false ? (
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
              : cf?.reconciled !== false
                ? `B03-DN khớp Tiền B01 [110] · ${workspace.accountingRegime.replace("_", " ")}`
                : "Kiểm tra đối chiếu Tiền B03-DN"}
          </div>
        </div>
      </div>

      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="seg">
          <button type="button" className={viewMode === "both" ? "on" : ""} onClick={() => setViewMode("both")}>
            B02 + B01
          </button>
          <button type="button" className={viewMode === "b02" ? "on" : ""} onClick={() => setViewMode("b02")}>
            KQKD ({pl?.formCode ?? "B02-DN"})
          </button>
          <button type="button" className={viewMode === "b01" ? "on" : ""} onClick={() => setViewMode("b01")}>
            Cân đối KT ({bs?.formCode ?? "B01-DN"})
          </button>
          <button type="button" className={viewMode === "b03" ? "on" : ""} onClick={() => setViewMode("b03")}>
            LCTT ({cf?.formCode ?? "B03-DN"})
          </button>
          <button type="button" className={viewMode === "all3" ? "on" : ""} onClick={() => setViewMode("all3")}>
            Cả 3 BCTC
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowPrior((v) => !v)}
            className={`gb ${showPrior ? "hl" : ""}`}
            title="So sánh Kỳ này với Kỳ trước và hiển thị % Biến động"
          >
            <GitCompareArrows size={13} />
            <span>{showPrior ? "Đang so sánh kỳ trước" : "So sánh kỳ trước"}</span>
          </button>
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
            <span>Xuất BCTC 4 Sheet</span>
          </button>
        </div>
      </div>

      {/* Period Comparison Range Picker */}
      {showPrior && (
        <div className="rounded-[12px] border border-[var(--line)] bg-[var(--raised)] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5 shrink-0 text-[12px]">
          <div className="flex items-center gap-2 text-[var(--muted)]">
            <GitCompareArrows size={14} className="text-[var(--cyan)] shrink-0" />
            <span className="font-medium text-[var(--text)]">Kỳ so sánh (Kỳ trước):</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="date"
              value={compareFrom}
              onChange={(e) => setCompareFrom(e.target.value)}
              aria-label="Kỳ so sánh từ ngày"
              className="h-8 px-2.5 rounded-[8px] bg-[var(--panel)] border border-[var(--line)] text-[12px] tnum"
            />
            <span className="text-[var(--dim)]">→</span>
            <input
              type="date"
              value={compareTo}
              onChange={(e) => setCompareTo(e.target.value)}
              aria-label="Kỳ so sánh đến ngày"
              className="h-8 px-2.5 rounded-[8px] bg-[var(--panel)] border border-[var(--line)] text-[12px] tnum"
            />
          </div>
        </div>
      )}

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
              <span>Tự động trích chi phí thuế TNDN 20% (bút toán riêng Nợ 821 / Có 3334) nếu có lãi trước thuế</span>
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
        <div className="space-y-4 pb-2">
          <div className={`grid grid-cols-1 ${viewMode === "both" || viewMode === "all3" ? "xl:grid-cols-2" : ""} gap-4`}>
            {(viewMode === "both" || viewMode === "b02" || viewMode === "all3") && (
              <StatementTable
                title={report.incomeStatement.title}
                rows={report.incomeStatement.rows}
                showPrior={showPrior}
              />
            )}
            {(viewMode === "both" || viewMode === "b01" || viewMode === "all3") && (
              <StatementTable
                title={report.balanceSheet.title}
                rows={[...report.balanceSheet.assetRows, ...report.balanceSheet.equityLiabilityRows]}
                showPrior={showPrior}
              />
            )}
          </div>
          {(viewMode === "b03" || viewMode === "all3") && (
            <StatementTable
              title={report.cashFlowStatement.title}
              subtitle={
                report.cashFlowStatement.reconciled
                  ? "Khớp Tiền cuối kỳ B01-DN [110]"
                  : `Lệch ${formatMoney(report.cashFlowStatement.closingCashVnd - report.cashFlowStatement.balanceSheetCashVnd)}`
              }
              rows={report.cashFlowStatement.rows}
              showPrior={showPrior}
            />
          )}
        </div>
      )}
    </div>
  )
}

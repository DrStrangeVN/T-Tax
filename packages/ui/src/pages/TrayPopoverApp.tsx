// language: TypeScript React, file: packages/ui/src/pages/TrayPopoverApp.tsx, runtime: Electron / React 19, target: T-Tax v0.4.0
import React, { useEffect, useState, useCallback, useRef } from "react"
import {
  Upload,
  ExternalLink,
  FileCheck2,
  CheckCircle2,
  Inbox,
  Calculator,
  Building2,
  Sparkles,
  Sun,
  Moon,
  Power,
  Loader2,
  ChevronRight,
  ChevronDown,
  ClipboardPaste
} from "lucide-react"
import type { RustEngineStatus, TaxAuditReport, UiPreferences, WorkspaceDTO } from "@t-tax/core"
import { useTransport, smartIngestFileList } from "../transport/client.js"

const PREFS_KEY = "ttax:ui-prefs:v1"

function readTrayPrefs(): Partial<UiPreferences> {
  try {
    const raw = localStorage.getItem(PREFS_KEY)
    return raw ? (JSON.parse(raw) as Partial<UiPreferences>) : {}
  } catch {
    return {}
  }
}

function writeTrayPrefs(patch: Partial<UiPreferences>) {
  try {
    const curr = readTrayPrefs()
    localStorage.setItem(PREFS_KEY, JSON.stringify({ ...curr, ...patch }))
  } catch {
    // ignore storage quota errors
  }
}

function currentMonthRange(): { from: string; to: string; label: string } {
  const now = new Date()
  const y = now.getFullYear()
  const m = now.getMonth()
  const lastDay = new Date(y, m + 1, 0).getDate()
  const mm = String(m + 1).padStart(2, "0")
  return {
    from: `${y}-${mm}-01`,
    to: `${y}-${mm}-${String(lastDay).padStart(2, "0")}`,
    label: `T${m + 1}/${y}`
  }
}

function formatCompactVnd(value: number): string {
  const abs = Math.abs(Math.round(value))
  const sign = value < 0 ? "-" : ""
  if (abs === 0) return "0 đ"
  if (abs >= 1_000_000_000) return `${sign}${(abs / 1_000_000_000).toFixed(1).replace(".", ",")} Tỷ`
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(1).replace(/\.0$/, "").replace(".", ",")} Tr`
  if (abs >= 1_000) return `${sign}${Math.round(abs / 1_000)} K`
  return `${sign}${abs} đ`
}

function methodLabel(method: unknown): string {
  const s = String(method || "").toLowerCase()
  if (s === "xml" || s.includes("tt78")) return "XML"
  if (s === "pdf_text" || s.includes("pdf")) return "PDF"
  if (s.includes("vision") || s.includes("ocr") || s.includes("ai")) return "AI OCR"
  if (s === "tray") return "Quick Drop"
  return s ? s.toUpperCase().slice(0, 10) : "Chờ xử lý"
}

function filesToFileList(files: File[]): FileList {
  const dt = new DataTransfer()
  for (const f of files) dt.items.add(f)
  return dt.files
}

function extractClipboardFiles(e: ClipboardEvent): File[] {
  const data = e.clipboardData
  if (!data) return []
  const collected: File[] = []
  if (data.files && data.files.length > 0) {
    for (let i = 0; i < data.files.length; i++) {
      const f = data.files[i]
      if (f) collected.push(f)
    }
    return collected
  }
  if (data.items) {
    for (let i = 0; i < data.items.length; i++) {
      const item = data.items[i]
      if (item && item.kind === "file") {
        const blob = item.getAsFile()
        if (!blob) continue
        const ext = blob.type.includes("jpeg") ? "jpg" : blob.type.includes("webp") ? "webp" : "png"
        const hasName = blob.name && blob.name !== "image.png"
        const named = hasName ? blob : new File([blob], `bill-paste-${Date.now()}-${i}.${ext}`, { type: blob.type || "image/png" })
        collected.push(named)
      }
    }
  }
  return collected
}

export function TrayPopoverApp() {
  const transport = useTransport()
  const rootRef = useRef<HTMLDivElement>(null)
  const [workspaces, setWorkspaces] = useState<WorkspaceDTO[]>([])
  const [activeWs, setActiveWs] = useState<WorkspaceDTO | null>(null)
  const [unreviewed, setUnreviewed] = useState<Array<Record<string, unknown>>>([])
  const [recentTxs, setRecentTxs] = useState<Array<Record<string, unknown>>>([])
  const [vatPayable, setVatPayable] = useState<number>(0)
  const [vatDetail, setVatDetail] = useState<{ outputVat: number; inputVat: number; label: string }>({
    outputVat: 0,
    inputVat: 0,
    label: currentMonthRange().label
  })
  const [complianceWarnings, setComplianceWarnings] = useState<number>(0)
  const [auditReport, setAuditReport] = useState<TaxAuditReport | null>(null)
  const [rustStatus, setRustStatus] = useState<RustEngineStatus | null>(null)
  const [isLight, setIsLight] = useState<boolean>(() => {
    const p = readTrayPrefs()
    if (typeof p.isLight === "boolean") return p.isLight
    return !window.matchMedia?.("(prefers-color-scheme: dark)").matches
  })
  const [ingesting, setIngesting] = useState(false)
  const [statusPill, setStatusPill] = useState<{ text: string; tone: "ok" | "warn" | "err" } | null>(null)
  const [dragging, setDragging] = useState(false)
  const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const activeWsRef = useRef<WorkspaceDTO | null>(null)
  activeWsRef.current = activeWs

  const showStatus = useCallback((text: string, tone: "ok" | "warn" | "err" = "ok") => {
    if (statusTimerRef.current) clearTimeout(statusTimerRef.current)
    setStatusPill({ text, tone })
    statusTimerRef.current = setTimeout(() => setStatusPill(null), 4000)
  }, [])

  const applyThemeClasses = useCallback((light: boolean) => {
    setIsLight(light)
    document.documentElement.classList.toggle("light", light)
    document.body.classList.toggle("light", light)
  }, [])

  const syncThemeFromPrefs = useCallback(() => {
    const prefs = readTrayPrefs()
    if (typeof prefs.isLight === "boolean") {
      applyThemeClasses(prefs.isLight)
    } else {
      applyThemeClasses(!window.matchMedia?.("(prefers-color-scheme: dark)").matches)
    }
  }, [applyThemeClasses])

  const loadWorkspaceMetrics = useCallback(
    async (ws: WorkspaceDTO) => {
      const range = currentMonthRange()
      const [files, stats, audit, rust, txRes] = await Promise.all([
        transport.listFiles(ws.id, true).catch(() => []),
        transport.getDashboardStats(ws.id, range.from, range.to).catch(() => null),
        transport.runTaxAudit(ws.id).catch(() => null),
        transport.getRustEngineStatus?.().catch(() => null) ?? Promise.resolve(null),
        transport.listTransactions(ws.id, { limit: 4 }).catch(() => ({ rows: [], total: 0 }))
      ])
      setUnreviewed(files)
      setRecentTxs(txRes.rows.slice(0, 4))
      if (stats) {
        const outV = Number(stats.outputVat ?? 0)
        const inV = Number(stats.inputVat ?? 0)
        setVatPayable(Number(stats.vatPayable ?? outV - inV))
        setVatDetail({ outputVat: outV, inputVat: inV, label: range.label })
        setComplianceWarnings(Number(stats.complianceWarnings ?? 0))
      }
      setAuditReport(audit)
      if (rust) setRustStatus(rust)
    },
    [transport]
  )

  const refresh = useCallback(
    async (overrideWsId?: string) => {
      syncThemeFromPrefs()
      const wss = await transport.listWorkspaces()
      setWorkspaces(wss)
      const prefId = overrideWsId || readTrayPrefs().activeWorkspaceId
      const ws = (prefId ? wss.find((w) => w.id === prefId) : undefined) ?? wss[0] ?? null
      if (!ws) return
      setActiveWs(ws)
      await loadWorkspaceMetrics(ws)
    },
    [transport, syncThemeFromPrefs, loadWorkspaceMetrics]
  )

  const ingestFiles = useCallback(
    async (fileList: FileList | null) => {
      const ws = activeWsRef.current
      if (!fileList?.length || !ws || ingesting) return
      setIngesting(true)
      try {
        const res = await smartIngestFileList(transport, ws.id, fileList, "tray")
        const created = res.createdFiles.length
        const dup = res.skippedDuplicates.length
        if (created > 0 && dup > 0) {
          showStatus(`Đã nạp ${created} · bỏ qua ${dup} trùng`, "ok")
        } else if (created > 0) {
          showStatus(`Đã nạp ${created} chứng từ`, "ok")
        } else if (dup > 0) {
          showStatus(`Bỏ qua ${dup} tệp trùng lặp`, "warn")
        } else {
          showStatus("Không tìm thấy chứng từ hợp lệ", "warn")
        }
        await loadWorkspaceMetrics(ws)
      } catch (err) {
        showStatus(err instanceof Error ? err.message : "Không thể nạp tệp", "err")
      } finally {
        setIngesting(false)
      }
    },
    [transport, ingesting, showStatus, loadWorkspaceMetrics]
  )

  useEffect(() => {
    const isMac = transport.platform === "macos"
    document.body.classList.toggle("platform-macos", isMac)
    if (isMac) {
      document.documentElement.style.background = "transparent"
      document.body.style.background = "transparent"
    }

    refresh().catch(() => {})

    const offDrop = transport.onFilesDroppedFromTray?.(() => {
      refresh().catch(() => {})
      // Clear browser auto-focus ring when Electron opens & focuses the popover
      requestAnimationFrame(() => rootRef.current?.focus({ preventScroll: true }))
    })
    const offTheme = transport.onNativeThemeChange?.((info) => {
      const prefs = readTrayPrefs()
      const light = typeof prefs.isLight === "boolean" ? prefs.isLight : !info.shouldUseDarkColors
      applyThemeClasses(light)
    })
    const onStorage = (e: StorageEvent) => {
      if (e.key === PREFS_KEY) refresh().catch(() => {})
    }
    const onWindowFocus = () => {
      // Prevent default focus outline from landing on "Mở App" when tray opens
      const ae = document.activeElement
      if (ae instanceof HTMLElement && ae !== rootRef.current && ae.tagName === "BUTTON") {
        rootRef.current?.focus({ preventScroll: true })
      }
    }
    const onPaste = (e: ClipboardEvent) => {
      const files = extractClipboardFiles(e)
      if (files.length === 0) return
      e.preventDefault()
      void ingestFiles(filesToFileList(files))
    }

    window.addEventListener("storage", onStorage)
    window.addEventListener("focus", onWindowFocus)
    window.addEventListener("paste", onPaste)
    return () => {
      offDrop?.()
      offTheme?.()
      window.removeEventListener("storage", onStorage)
      window.removeEventListener("focus", onWindowFocus)
      window.removeEventListener("paste", onPaste)
      if (statusTimerRef.current) clearTimeout(statusTimerRef.current)
    }
  }, [transport, refresh, applyThemeClasses, ingestFiles])

  const handleWorkspaceChange = async (nextId: string) => {
    writeTrayPrefs({ activeWorkspaceId: nextId })
    await transport.setActiveWorkspace?.(nextId).catch(() => {})
    await refresh(nextId)
  }

  const handleToggleTheme = () => {
    const nextLight = !isLight
    const nextMode = nextLight ? "light" : "dark"
    applyThemeClasses(nextLight)
    writeTrayPrefs({ isLight: nextLight, themeMode: nextMode })
    void transport.setThemeSource?.(nextMode)
  }

  const isMac = transport.platform === "macos"
  const healthScore = auditReport?.healthScore
  const healthColor =
    healthScore === undefined
      ? complianceWarnings > 0
        ? "text-[var(--amber)]"
        : "text-[var(--emerald)]"
      : healthScore >= 85
        ? "text-[var(--emerald)]"
        : healthScore >= 65
          ? "text-[var(--amber)]"
          : "text-[var(--rose)]"

  const surfaceStyle: React.CSSProperties = isMac
    ? {
        background: isLight ? "rgba(248, 250, 252, 0.78)" : "rgba(17, 21, 30, 0.78)",
        backdropFilter: "blur(28px) saturate(165%)",
        WebkitBackdropFilter: "blur(28px) saturate(165%)",
        boxShadow: isLight
          ? "inset 0 0.5px 0 rgba(255, 255, 255, 0.9)"
          : "inset 0 0.5px 0 rgba(255, 255, 255, 0.14)"
      }
    : {
        background: "var(--menu-bg)"
      }

  const cardBg = isLight
    ? "bg-white/65 border-black/[0.07] hover:bg-white/85"
    : "bg-white/[0.055] border-white/[0.09] hover:bg-white/[0.09]"

  const focusBtn = "outline-none focus-visible:ring-2 focus-visible:ring-[var(--cyan)]/60"

  const visibleQueue = unreviewed.slice(0, 6)

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      style={surfaceStyle}
      className="h-[100dvh] w-[368px] p-3 flex flex-col gap-2.5 text-[var(--text)] select-none overflow-hidden outline-none rounded-[14px]"
      onDragOver={(e) => {
        e.preventDefault()
        setDragging(true)
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node)) return
        setDragging(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        setDragging(false)
        void ingestFiles(e.dataTransfer.files)
      }}
    >
      {/* 1. Header: logo, title, workspace switcher & compact open button */}
      <div className="flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <div className="h-7 w-7 rounded-[8px] bg-gradient-to-br from-[#10B981] to-[#047857] text-white grid place-items-center shrink-0 shadow-[0_2px_8px_rgba(5,150,105,0.32)]">
            <span className="font-extrabold text-[11.5px] tracking-tight">T</span>
          </div>
          <div className="min-w-0 flex-1">
            <div className="font-bold text-[12.5px] leading-tight tracking-[-0.01em] truncate">
              T-Tax Quick Drop
            </div>
            {workspaces.length > 1 && activeWs ? (
              <div className="relative inline-flex items-center max-w-full">
                <select
                  value={activeWs.id}
                  onChange={(e) => void handleWorkspaceChange(e.target.value)}
                  className={`appearance-none bg-transparent pr-3.5 text-[10.5px] text-[var(--muted)] hover:text-[var(--text)] truncate cursor-pointer tnum ${focusBtn} rounded`}
                  title={`${activeWs.name} · MST ${activeWs.taxCode}`}
                >
                  {workspaces.map((ws) => (
                    <option key={ws.id} value={ws.id} className={isLight ? "text-slate-900 bg-white" : "text-slate-100 bg-slate-900"}>
                      {ws.name} · {ws.taxCode}
                    </option>
                  ))}
                </select>
                <ChevronDown size={10} className="pointer-events-none absolute right-0 text-[var(--dim)]" />
              </div>
            ) : activeWs ? (
              <div className="flex items-center gap-1 min-w-0 text-[10.5px] text-[var(--muted)] tnum leading-tight mt-0.5" title={`${activeWs.name} · MST ${activeWs.taxCode}`}>
                <span className="truncate min-w-0">{activeWs.name}</span>
                <span className="shrink-0 opacity-60">·</span>
                <span className="shrink-0 font-medium">{activeWs.taxCode}</span>
              </div>
            ) : null}
          </div>
        </div>
        <button
          type="button"
          onClick={() => void transport.windowAction?.("open-main")}
          className={`h-[26px] px-2.5 rounded-full text-[11px] font-medium border flex items-center gap-1.5 shrink-0 transition-colors cursor-pointer ${cardBg} ${focusBtn}`}
        >
          <ExternalLink size={11} className="text-[var(--cyan)]" />
          <span>Mở App</span>
        </button>
      </div>

      {/* 2. Live 3-KPI strip (clickable jump targets) */}
      <div className="grid grid-cols-3 gap-1.5 shrink-0">
        <button
          type="button"
          onClick={() => void transport.windowAction?.("open-unsorted")}
          className={`px-2.5 py-2 rounded-[10px] border text-left transition-colors cursor-pointer ${cardBg} ${focusBtn}`}
          title="Mở Hộp thư AI để duyệt chứng từ"
        >
          <div className="text-[9.5px] font-medium text-[var(--dim)] uppercase tracking-[0.03em]">
            Chờ duyệt
          </div>
          <div className={`text-[14px] font-bold tnum leading-tight mt-0.5 ${unreviewed.length > 0 ? "text-[var(--amber)]" : "text-[var(--emerald)]"}`}>
            {unreviewed.length}
          </div>
        </button>

        <button
          type="button"
          onClick={() => void transport.windowAction?.("open-accounting")}
          className={`px-2.5 py-2 rounded-[10px] border text-left transition-colors cursor-pointer ${cardBg} ${focusBtn}`}
          title={`VAT ${vatDetail.label} — Đầu ra: ${vatDetail.outputVat.toLocaleString("vi-VN")} đ | Đầu vào: ${vatDetail.inputVat.toLocaleString("vi-VN")} đ`}
        >
          <div className="text-[9.5px] font-medium text-[var(--dim)] uppercase tracking-[0.03em]">
            VAT {vatDetail.label}
          </div>
          <div className="text-[13.5px] font-bold tnum leading-tight mt-0.5 truncate">
            {formatCompactVnd(vatPayable)}
          </div>
        </button>

        <button
          type="button"
          onClick={() => void transport.windowAction?.("open-dashboard")}
          className={`px-2.5 py-2 rounded-[10px] border text-left transition-colors cursor-pointer ${cardBg} ${focusBtn}`}
          title={
            healthScore !== undefined
              ? `Điểm sức khỏe thuế: ${healthScore}/100 (${auditReport?.anomalies.length ?? 0} lưu ý)`
              : `${complianceWarnings} cảnh báo tuân thủ`
          }
        >
          <div className="text-[9.5px] font-medium text-[var(--dim)] uppercase tracking-[0.03em]">
            Điểm thuế
          </div>
          <div className={`text-[14px] font-bold tnum leading-tight mt-0.5 ${healthColor}`}>
            {healthScore !== undefined ? `${healthScore}/100` : `${complianceWarnings} CB`}
          </div>
        </button>
      </div>

      {/* 3. Compact Drop & Clipboard Paste Zone */}
      <label
        className={`relative shrink-0 h-[84px] rounded-[12px] border border-dashed px-3.5 flex items-center gap-3 cursor-pointer transition-all ${
          dragging
            ? "border-[var(--cyan)] bg-[var(--cyan-s)] scale-[0.99]"
            : isLight
              ? "border-black/[0.16] bg-white/55 hover:bg-white/75 hover:border-[var(--cyan)]/60"
              : "border-white/[0.16] bg-white/[0.04] hover:bg-white/[0.07] hover:border-[var(--cyan)]/60"
        }`}
      >
        <div className={`h-9 w-9 rounded-[10px] grid place-items-center shrink-0 ${dragging ? "bg-[var(--cyan)] text-white" : "bg-[var(--cyan-s)] text-[var(--cyan)]"}`}>
          {ingesting ? <Loader2 size={17} className="animate-spin" /> : <Upload size={17} />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[12px] font-semibold leading-snug truncate">
            {ingesting ? "Đang nạp & phân tích chứng từ..." : "Thả XML / PDF / ZIP hoặc ⌘V dán bill"}
          </div>
          <div className="text-[10.5px] text-[var(--muted)] flex items-center gap-1.5 mt-0.5">
            {statusPill ? (
              <span
                className={`inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-medium ${
                  statusPill.tone === "ok"
                    ? "bg-[var(--green-s)] text-[var(--green)]"
                    : statusPill.tone === "warn"
                      ? "bg-[var(--amber-s)] text-[var(--amber)]"
                      : "bg-[var(--rose-s)] text-[var(--rose)]"
                }`}
              >
                {statusPill.text}
              </span>
            ) : (
              <>
                <ClipboardPaste size={10.5} className="shrink-0 opacity-75" />
                <span className="truncate">Tự động ghép cặp & đẩy vào Hộp thư AI</span>
              </>
            )}
          </div>
        </div>
        <input
          type="file"
          multiple
          accept=".xml,.pdf,.zip,.png,.jpg,.jpeg,.webp"
          className="hidden"
          onChange={(e) => {
            void ingestFiles(e.target.files)
            e.target.value = ""
          }}
        />
      </label>

      {/* 4. Pending Queue — falls back to Recent Transactions when inbox is clean */}
      <div className="flex-1 min-h-0 flex flex-col gap-1.5">
        <div className="flex items-center justify-between px-0.5 shrink-0">
          <div className="flex items-center gap-1.5">
            <span className="text-[10.5px] font-semibold text-[var(--muted)] uppercase tracking-[0.03em]">
              {unreviewed.length > 0 ? "Hàng đợi chờ duyệt" : recentTxs.length > 0 ? "Chứng từ gần đây" : "Hàng đợi chờ duyệt"}
            </span>
            <span className="text-[10px] font-semibold px-1.5 py-[1px] rounded-full bg-[var(--track)] text-[var(--muted)] tnum">
              {unreviewed.length > 0 ? unreviewed.length : recentTxs.length}
            </span>
          </div>
          {unreviewed.length > 0 ? (
            <button
              type="button"
              onClick={() => void transport.windowAction?.("open-unsorted")}
              className={`text-[10.5px] font-medium text-[var(--cyan)] hover:underline cursor-pointer rounded ${focusBtn}`}
            >
              Xem tất cả
            </button>
          ) : recentTxs.length > 0 ? (
            <span className="inline-flex items-center gap-1 text-[10px] font-medium text-[var(--emerald)]">
              <CheckCircle2 size={10.5} />
              <span>Hộp thư sạch</span>
            </span>
          ) : null}
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto space-y-1 pr-0.5">
          {unreviewed.length > 0 ? (
            visibleQueue.map((f) => (
              <button
                key={String(f.id)}
                type="button"
                onClick={() => void transport.windowAction?.("open-unsorted")}
                className={`w-full px-2.5 py-1.5 rounded-[9px] border flex items-center gap-2 text-left transition-colors cursor-pointer ${cardBg} ${focusBtn}`}
              >
                <FileCheck2 size={13} className="text-[var(--cyan)] shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="text-[11.5px] font-medium truncate leading-tight">
                    {String(f.filename)}
                  </div>
                </div>
                <span className="text-[9.5px] font-medium px-1.5 py-0.5 rounded bg-[var(--track)] text-[var(--muted)] shrink-0">
                  {methodLabel(f.extractionMethod)}
                </span>
                <ChevronRight size={11} className="text-[var(--dim)] shrink-0" />
              </button>
            ))
          ) : recentTxs.length > 0 ? (
            recentTxs.map((tx) => {
              const isOut = String(tx.direction) === "output"
              const amt = Number(tx.convertedTotalVnd ?? tx.totalAmount ?? 0)
              const label = String(tx.merchant || tx.name || tx.invoiceNumber || "Giao dịch")
              const dateStr = String(tx.issuedAt || "").slice(0, 10)
              return (
                <button
                  key={String(tx.id)}
                  type="button"
                  onClick={() => void transport.windowAction?.("open-accounting")}
                  className={`w-full px-2.5 py-1.5 rounded-[9px] border flex items-center gap-2 text-left transition-colors cursor-pointer ${cardBg} ${focusBtn}`}
                >
                  <span
                    className={`text-[9px] font-semibold px-1.5 py-0.5 rounded shrink-0 ${
                      isOut ? "bg-[var(--green-s)] text-[var(--green)]" : "bg-[var(--cyan-s)] text-[var(--cyan)]"
                    }`}
                  >
                    {isOut ? "RA" : "VÀO"}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-[11.5px] font-medium truncate leading-tight">{label}</div>
                    {dateStr && <div className="text-[9.5px] text-[var(--dim)] tnum leading-tight">{dateStr}</div>}
                  </div>
                  <span className="text-[11px] font-semibold tnum shrink-0">
                    {formatCompactVnd(amt)}
                  </span>
                </button>
              )
            })
          ) : (
            <div className={`h-full px-3 rounded-[10px] border flex flex-col items-center justify-center gap-1 text-center ${isLight ? "bg-emerald-500/[0.05] border-emerald-600/15" : "bg-emerald-400/[0.06] border-emerald-400/15"}`}>
              <CheckCircle2 size={18} className="text-[var(--emerald)]" />
              <div className="text-[11.5px] font-medium text-[var(--text)]">Hộp thư sạch — không có chứng từ tồn đọng</div>
              <div className="text-[10px] text-[var(--dim)]">Kéo thả hoặc bấm ⌘V để dán hóa đơn mới</div>
            </div>
          )}
        </div>
      </div>

      {/* 5. 4 One-Click Quick Actions */}
      <div className="grid grid-cols-4 gap-1.5 shrink-0">
        {[
          { label: "Hộp thư", icon: Inbox, action: "open-unsorted" as const },
          { label: "Kế toán", icon: Calculator, action: "open-accounting" as const },
          { label: "Đối tác MST", icon: Building2, action: "open-counterparties" as const },
          { label: "AI Copilot", icon: Sparkles, action: "open-copilot" as const }
        ].map((item) => {
          const Icon = item.icon
          return (
            <button
              key={item.label}
              type="button"
              onClick={() => void transport.windowAction?.(item.action)}
              className={`py-2 px-1 rounded-[10px] border flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer ${cardBg} ${focusBtn}`}
            >
              <Icon size={13.5} className="text-[var(--cyan)]" />
              <span className="text-[10px] font-medium text-[var(--text)] leading-none truncate max-w-full">
                {item.label}
              </span>
            </button>
          )
        })}
      </div>

      {/* 6. Native Utility Footer */}
      <div className="pt-1.5 border-t border-[var(--line)] flex items-center justify-between text-[10.5px] text-[var(--dim)] shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <span
            className={`h-1.5 w-1.5 rounded-full shrink-0 ${rustStatus?.loaded ? "bg-[var(--emerald)]" : "bg-[var(--amber)]"}`}
          />
          <span className="truncate font-medium">
            {rustStatus?.loaded ? `Rust Engine ${rustStatus.version || "0.4.0"}` : "JS Engine"}
          </span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={handleToggleTheme}
            className={`h-[22px] w-[22px] rounded-[6px] grid place-items-center hover:bg-[var(--hover)] hover:text-[var(--text)] transition-colors cursor-pointer ${focusBtn}`}
            title={isLight ? "Chuyển sang nền tối" : "Chuyển sang nền sáng"}
            aria-label={isLight ? "Chuyển sang nền tối" : "Chuyển sang nền sáng"}
          >
            {isLight ? <Moon size={11.5} /> : <Sun size={11.5} />}
          </button>
          <button
            type="button"
            onClick={() => void transport.windowAction?.("quit")}
            className={`h-[22px] px-1.5 rounded-[6px] inline-flex items-center gap-1 hover:bg-[var(--rose-s)] hover:text-[var(--rose)] transition-colors cursor-pointer ${focusBtn}`}
            title="Thoát T-Tax"
          >
            <Power size={11} />
            <span className="text-[10.5px] font-medium">Thoát</span>
          </button>
        </div>
      </div>
    </div>
  )
}

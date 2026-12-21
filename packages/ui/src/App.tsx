import React, { Suspense, lazy, useEffect, useRef, useState, useCallback } from "react"
import { Upload } from "lucide-react"
import type { GlassIntensity, SidebarMode, ThemeMode, UiPreferences, WorkspaceDTO } from "@t-tax/core"
import type { AccountingTabId } from "./pages/AccountingPage.js"
import { useTransport, smartIngestFileList } from "./transport/client.js"
import { LiquidShell, type NavPage } from "./components/LiquidShell.js"
import { CommandPalette } from "./components/CommandPalette.js"
import { DashboardPage } from "./pages/DashboardPage.js"

const UnsortedPage = lazy(() => import("./pages/UnsortedPage.js").then((m) => ({ default: m.UnsortedPage })))
const TransactionsPage = lazy(() => import("./pages/TransactionsPage.js").then((m) => ({ default: m.TransactionsPage })))
const BatchConverterPage = lazy(() => import("./pages/BatchConverterPage.js").then((m) => ({ default: m.BatchConverterPage })))
const AccountingPage = lazy(() => import("./pages/AccountingPage.js").then((m) => ({ default: m.AccountingPage })))
const AiCopilotPage = lazy(() => import("./pages/AiCopilotPage.js").then((m) => ({ default: m.AiCopilotPage })))
const CounterpartiesPage = lazy(() => import("./pages/CounterpartiesPage.js").then((m) => ({ default: m.CounterpartiesPage })))
const MiniAppsPage = lazy(() => import("./pages/MiniAppsPage.js").then((m) => ({ default: m.MiniAppsPage })))
const VaultPage = lazy(() => import("./pages/VaultPage.js").then((m) => ({ default: m.VaultPage })))
const SettingsPage = lazy(() => import("./pages/SettingsPage.js").then((m) => ({ default: m.SettingsPage })))

const NAV_ORDER: NavPage[] = [
  "dashboard",
  "unsorted",
  "transactions",
  "converter",
  "accounting",
  "copilot",
  "counterparties",
  "apps",
  "vault",
  "settings"
]

const PREFS_KEY = "ttax:ui-prefs:v1"

function intensityToTransparencyPct(intensity: GlassIntensity): number {
  if (intensity === "solid") return 0
  if (intensity === "clear") return 85
  return 55
}

function transparencyPctToIntensity(pct: number): GlassIntensity {
  if (pct <= 15) return "solid"
  if (pct >= 75) return "clear"
  return "balanced"
}

function getSystemPrefersDark(): boolean {
  try {
    return typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : true
  } catch {
    return true
  }
}

function getSystemReducedTransparency(): boolean {
  try {
    return typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-transparency: reduce)").matches
      : false
  } catch {
    return false
  }
}

function loadUiPrefs(): UiPreferences {
  try {
    const raw = localStorage.getItem(PREFS_KEY)
    if (!raw) {
      return {
        isLight: !getSystemPrefersDark(),
        themeMode: "system",
        glassIntensity: "balanced",
        glassTransparencyPct: 55,
        sidebarMode: "expanded"
      }
    }
    const p = JSON.parse(raw) as Partial<UiPreferences>
    const themeMode: ThemeMode =
      p.themeMode === "light" || p.themeMode === "dark" || p.themeMode === "system"
        ? p.themeMode
        : "system"
    const glassIntensity: GlassIntensity =
      p.glassIntensity === "clear" || p.glassIntensity === "solid" ? p.glassIntensity : "balanced"
    const glassTransparencyPct =
      typeof p.glassTransparencyPct === "number" && Number.isFinite(p.glassTransparencyPct)
        ? Math.max(0, Math.min(100, Math.round(p.glassTransparencyPct)))
        : intensityToTransparencyPct(glassIntensity)
    return {
      isLight: themeMode === "light" ? true : themeMode === "dark" ? false : !getSystemPrefersDark(),
      themeMode,
      glassIntensity,
      glassTransparencyPct,
      sidebarMode: p.sidebarMode === "rail" || p.sidebarMode === "collapsed" ? p.sidebarMode : "expanded",
      activeWorkspaceId: typeof p.activeWorkspaceId === "string" ? p.activeWorkspaceId : undefined,
      visibleCols: Array.isArray(p.visibleCols) ? p.visibleCols : undefined,
      unsortedSplitPct: typeof p.unsortedSplitPct === "number" ? p.unsortedSplitPct : undefined,
      hkdSector: p.hkdSector
    }
  } catch {
    return {
      isLight: !getSystemPrefersDark(),
      themeMode: "system",
      glassIntensity: "balanced",
      glassTransparencyPct: 55,
      sidebarMode: "expanded"
    }
  }
}

export function TTaxApp() {
  const transport = useTransport()
  const initialPrefs = useRef(loadUiPrefs()).current

  const [workspaces, setWorkspaces] = useState<WorkspaceDTO[]>([])
  const [activeWsId, setActiveWsId] = useState<string>(initialPrefs.activeWorkspaceId ?? "")
  const [activePage, setActivePage] = useState<NavPage>("dashboard")
  const [unreviewedCount, setUnreviewedCount] = useState(0)
  const [complianceWarnings, setComplianceWarnings] = useState(0)
  const [unmatchedBankCount, setUnmatchedBankCount] = useState(0)

  const [themeMode, setThemeMode] = useState<ThemeMode>(initialPrefs.themeMode ?? "system")
  const [systemDark, setSystemDark] = useState<boolean>(() => getSystemPrefersDark())
  const isLight = themeMode === "light" || (themeMode === "system" && !systemDark)
  const setIsLight = useCallback((v: boolean) => setThemeMode(v ? "light" : "dark"), [])
  const [glassTransparencyPct, setGlassTransparencyPctState] = useState<number>(
    initialPrefs.glassTransparencyPct ?? intensityToTransparencyPct(initialPrefs.glassIntensity)
  )
  const glassIntensity: GlassIntensity = transparencyPctToIntensity(glassTransparencyPct)
  const setGlassIntensity = useCallback((g: GlassIntensity) => {
    setGlassTransparencyPctState(intensityToTransparencyPct(g))
  }, [])
  const setGlassTransparencyPct = useCallback((pct: number) => {
    setGlassTransparencyPctState(Math.max(0, Math.min(100, Math.round(pct))))
  }, [])
  const [reduceTransparency, setReduceTransparency] = useState<boolean>(() => getSystemReducedTransparency())
  const [sidebarMode, setSidebarMode] = useState<SidebarMode>(initialPrefs.sidebarMode)
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const [cmdOpen, setCmdOpen] = useState(false)
  const [globalDragOver, setGlobalDragOver] = useState(false)
  const [toast, setToast] = useState<{
    id: number
    msg: string
    tone: "ok" | "warn" | "err"
    undo?: { label: string; onClick: () => void | Promise<void> }
  } | null>(null)

  const [txCompliancePreset, setTxCompliancePreset] = useState<string>("")
  const [txCategoryPreset, setTxCategoryPreset] = useState<string>("")
  const [txDateFromPreset, setTxDateFromPreset] = useState<string>("")
  const [txDateToPreset, setTxDateToPreset] = useState<string>("")
  const [txOpenNewSignal, setTxOpenNewSignal] = useState(0)
  const [txInspectorOpen, setTxInspectorOpen] = useState(false)
  const [focusTxId, setFocusTxId] = useState<string | null>(null)
  const [accountingTabPreset, setAccountingTabPreset] = useState<AccountingTabId | undefined>(undefined)
  const [copilotTabPreset, setCopilotTabPreset] = useState<"chat" | "audit" | "forecast" | "mcp">("chat")
  const [accountingNewModalSignal, setAccountingNewModalSignal] = useState(0)
  const [counterpartySearchPreset, setCounterpartySearchPreset] = useState("")
  const [openNewWsSignal, setOpenNewWsSignal] = useState(0)

  const quickFileInputRef = useRef<HTMLInputElement>(null)
  const dragDepthRef = useRef(0)
  const userPinnedSidebarRef = useRef(false)
  const autoRailAppliedRef = useRef(false)
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const showToast = useCallback(
    (msg: string, tone: "ok" | "warn" | "err" = "ok", undo?: { label: string; onClick: () => void | Promise<void> }) => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
      const id = Date.now()
      setToast({ id, msg, tone, undo })
      toastTimerRef.current = setTimeout(
        () => setToast((curr) => (curr?.id === id ? null : curr)),
        undo ? 6500 : 3600
      )
    },
    []
  )

  const savePrefsPatch = useCallback((patch: Partial<UiPreferences>) => {
    try {
      const curr = loadUiPrefs()
      localStorage.setItem(PREFS_KEY, JSON.stringify({ ...curr, ...patch }))
    } catch {
      // ignore
    }
  }, [])

  useEffect(() => {
    savePrefsPatch({
      isLight,
      themeMode,
      glassIntensity,
      glassTransparencyPct,
      sidebarMode,
      activeWorkspaceId: activeWsId || undefined
    })
  }, [isLight, themeMode, glassIntensity, glassTransparencyPct, sidebarMode, activeWsId, savePrefsPatch])

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return
    const mq = window.matchMedia("(prefers-color-scheme: dark)")
    const onChange = (ev: MediaQueryListEvent) => setSystemDark(ev.matches)
    setSystemDark(mq.matches)
    mq.addEventListener?.("change", onChange)

    const rtMq = window.matchMedia("(prefers-reduced-transparency: reduce)")
    const onRtChange = (ev: MediaQueryListEvent) => setReduceTransparency(ev.matches)
    if (rtMq.matches) setReduceTransparency(true)
    rtMq.addEventListener?.("change", onRtChange)

    return () => {
      mq.removeEventListener?.("change", onChange)
      rtMq.removeEventListener?.("change", onRtChange)
    }
  }, [])

  useEffect(() => {
    if (activeWsId) {
      transport.setActiveWorkspace?.(activeWsId).catch(() => {})
    }
  }, [activeWsId, transport])

  // Auto Focus Rail (< 1440px) when opening multi-pane invoice/XML/inspector workbenches
  useEffect(() => {
    if (userPinnedSidebarRef.current || sidebarMode === "collapsed") return
    const isDenseWorkbench =
      activePage === "unsorted" ||
      activePage === "converter" ||
      (activePage === "transactions" && txInspectorOpen)
    if (isDenseWorkbench && window.innerWidth < 1440 && sidebarMode === "expanded") {
      autoRailAppliedRef.current = true
      setSidebarMode("rail")
    } else if (!isDenseWorkbench && autoRailAppliedRef.current) {
      autoRailAppliedRef.current = false
      setSidebarMode("expanded")
    }
  }, [activePage, sidebarMode, txInspectorOpen])

  const loadWorkspaces = useCallback(async () => {
    const list = await transport.listWorkspaces()
    setWorkspaces(list)
    if (list.length > 0 && (!activeWsId || !list.some((w) => w.id === activeWsId))) {
      setActiveWsId(list[0]!.id)
    }
  }, [transport, activeWsId])

  const activeWorkspace = workspaces.find((w) => w.id === activeWsId) ?? workspaces[0]

  const refreshCounts = useCallback(async () => {
    if (!activeWorkspace) return
    try {
      const counts = await transport.getSidebarBadgeCounts(activeWorkspace.id)
      setUnreviewedCount(counts.unreviewedCount ?? 0)
      setComplianceWarnings(counts.complianceWarnings ?? 0)
      setUnmatchedBankCount(counts.unmatchedBankCount ?? 0)
    } catch {
      // ignore
    }
  }, [activeWorkspace, transport])

  useEffect(() => {
    loadWorkspaces().catch(() => {})
  }, [loadWorkspaces])

  useEffect(() => {
    refreshCounts()
  }, [refreshCounts])

  // Sync body & html classes + Tahoe 26 0–100% Liquid Glass slider variables with Light/Dark/Reduce Transparency contrast
  useEffect(() => {
    const b = document.body
    const root = document.documentElement
    root.classList.toggle("light", isLight)
    b.classList.toggle("light", isLight)
    b.classList.toggle("glass-clear", glassIntensity === "clear")
    b.classList.toggle("glass-solid", glassIntensity === "solid")
    b.classList.toggle("reduce-transparency", reduceTransparency)
    b.classList.toggle("sb-rail", sidebarMode === "rail")
    b.classList.toggle("sb-off", sidebarMode === "collapsed")
    b.classList.toggle("mobile-nav-open", mobileNavOpen)
    b.classList.toggle("platform-macos", transport.platform === "macos")
    b.classList.toggle("desktop-vibrancy", transport.isDesktop && transport.platform === "macos")
    b.classList.toggle("web-mode", !transport.isDesktop)

    const managedVars = ["--side-bg", "--bg", "--sheet-bg", "--panel", "--glass-blur"]
    if (reduceTransparency) {
      for (const v of managedVars) root.style.removeProperty(v)
    } else {
      // t = 0 (opaque solid 100% alpha) -> 1 (maximum Tahoe 26 glass transparency), keeping WCAG AA text contrast intact
      const t = Math.max(0, Math.min(1, glassTransparencyPct / 100))
      const blurPx = Math.round(t * 28)
      const satPct = Math.round(100 + t * 55)
      if (isLight) {
        const sideAlpha = Number((1.0 - t * 0.28).toFixed(3))
        const bgAlpha = Number((1.0 - t * 0.26).toFixed(3))
        const sheetAlpha = Number((1.0 - t * 0.10).toFixed(3))
        const panelAlpha = Number((1.0 - t * 0.24).toFixed(3))
        root.style.setProperty("--side-bg", `rgba(244, 246, 250, ${sideAlpha})`)
        root.style.setProperty("--bg", `rgba(238, 241, 246, ${bgAlpha})`)
        root.style.setProperty("--sheet-bg", `rgba(255, 255, 255, ${sheetAlpha})`)
        root.style.setProperty("--panel", `rgba(255, 255, 255, ${panelAlpha})`)
      } else {
        const sideAlpha = Number((1.0 - t * 0.50).toFixed(3))
        const bgAlpha = Number((1.0 - t * 0.62).toFixed(3))
        const sheetAlpha = Number((1.0 - t * 0.15).toFixed(3))
        const panelAlpha = Number((0.08 - t * 0.052).toFixed(3))
        root.style.setProperty("--side-bg", `rgba(15, 19, 27, ${sideAlpha})`)
        root.style.setProperty("--bg", `rgba(17, 21, 30, ${bgAlpha})`)
        root.style.setProperty("--sheet-bg", `rgba(17, 21, 30, ${sheetAlpha})`)
        root.style.setProperty("--panel", `rgba(255, 255, 255, ${panelAlpha})`)
      }
      root.style.setProperty("--glass-blur", blurPx > 0 ? `blur(${blurPx}px) saturate(${satPct}%)` : "none")
    }

    transport.setThemeSource?.(themeMode)
  }, [isLight, themeMode, glassIntensity, glassTransparencyPct, reduceTransparency, sidebarMode, mobileNavOpen, transport])

  useEffect(() => {
    const offTheme = transport.onNativeThemeChange?.((info) => {
      setSystemDark(info.shouldUseDarkColors)
      setReduceTransparency(info.reduceTransparency)
    })
    const offDrop = transport.onFilesDroppedFromTray?.(() => {
      refreshCounts()
      setActivePage("unsorted")
    })
    const offMenu = transport.onMenuCommand?.(async (cmd) => {
      if (cmd === "open-upload") quickFileInputRef.current?.click()
      else if (cmd === "toggle-sidebar") {
        setSidebarMode((prev) => (prev === "collapsed" ? "expanded" : "collapsed"))
      } else if (cmd === "export-htkk" && activeWorkspace) {
        const res = await transport.exportReport(activeWorkspace.id, "htkk_in")
        if (!res.canceled) showToast(`Đã xuất tệp: ${res.savedPath}`, "ok")
      } else if (cmd.startsWith("nav:")) {
        const page = cmd.slice(4) as NavPage
        if (NAV_ORDER.includes(page)) setActivePage(page)
      } else if (cmd.startsWith("ws:")) {
        const wsId = cmd.slice(3)
        if (wsId && workspaces.some((w) => w.id === wsId)) {
          setActiveWsId(wsId)
        }
      }
    })
    const onStorage = (e: StorageEvent) => {
      if (e.key !== PREFS_KEY || !e.newValue) return
      try {
        const next = JSON.parse(e.newValue) as Partial<UiPreferences>
        if (next.themeMode) setThemeMode(next.themeMode)
        if (next.activeWorkspaceId && workspaces.some((w) => w.id === next.activeWorkspaceId)) {
          setActiveWsId(next.activeWorkspaceId)
        }
      } catch {
        // ignore malformed prefs
      }
    }
    window.addEventListener("storage", onStorage)
    return () => {
      offTheme?.()
      offDrop?.()
      offMenu?.()
      window.removeEventListener("storage", onStorage)
    }
  }, [transport, refreshCounts, activeWorkspace, workspaces, showToast])

  // Global keyboard shortcuts (⌘K, ⌘\, ⌘1..9)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return
      const k = e.key.toLowerCase()
      if (k === "k") {
        e.preventDefault()
        setCmdOpen((v) => !v)
      } else if (k === "j") {
        e.preventDefault()
        setActivePage("copilot")
      } else if (k === ",") {
        e.preventDefault()
        setActivePage("settings")
      } else if (e.key === "\\") {
        e.preventDefault()
        setSidebarMode((prev) => (prev === "collapsed" ? "expanded" : "collapsed"))
      } else if (/^[1-9]$/.test(k)) {
        const idx = Number(k) - 1
        const target = NAV_ORDER[idx]
        if (target) {
          e.preventDefault()
          setActivePage(target)
        }
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  const handleQuickUploadFiles = useCallback(
    async (fileList: FileList | null) => {
      if (!fileList?.length || !activeWorkspace) return
      const res = await smartIngestFileList(transport, activeWorkspace.id, fileList, "upload")
      refreshCounts()
      setActivePage("unsorted")
      showToast(
        `Đã nạp ${res.createdFiles.length} chứng từ.${res.skippedDuplicates.length ? ` Bỏ qua ${res.skippedDuplicates.length} tệp trùng.` : ""}`,
        "ok"
      )
    },
    [activeWorkspace, transport, refreshCounts, showToast]
  )
  const quickUploadRef = useRef(handleQuickUploadFiles)
  quickUploadRef.current = handleQuickUploadFiles

  // Global drag-drop across the entire window (registered once — zero per-render listener churn)
  useEffect(() => {
    const onDragEnter = (e: DragEvent) => {
      if (e.dataTransfer?.types?.includes("Files")) {
        e.preventDefault()
        dragDepthRef.current++
        setGlobalDragOver(true)
      }
    }
    const onDragOver = (e: DragEvent) => {
      if (e.dataTransfer?.types?.includes("Files")) e.preventDefault()
    }
    const onDragLeave = () => {
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
      if (dragDepthRef.current === 0) setGlobalDragOver(false)
    }
    const onDrop = (e: DragEvent) => {
      dragDepthRef.current = 0
      setGlobalDragOver(false)
      if (!e.dataTransfer?.files?.length) return
      // Pages with explicit drop handlers (Unsorted, BatchConverter) call stopPropagation
      if (e.defaultPrevented) return
      e.preventDefault()
      void quickUploadRef.current(e.dataTransfer.files)
    }
    window.addEventListener("dragenter", onDragEnter)
    window.addEventListener("dragover", onDragOver)
    window.addEventListener("dragleave", onDragLeave)
    window.addEventListener("drop", onDrop)
    return () => {
      window.removeEventListener("dragenter", onDragEnter)
      window.removeEventListener("dragover", onDragOver)
      window.removeEventListener("dragleave", onDragLeave)
      window.removeEventListener("drop", onDrop)
    }
  }, [])

  if (!activeWorkspace) {
    return (
      <div className="h-[100dvh] grid place-items-center bg-[#0C0E14] text-[#F3F5F9] text-[13px]">
        Đang khởi tạo không gian kế toán T-Tax...
      </div>
    )
  }

  return (
    <>
      <input
        ref={quickFileInputRef}
        type="file"
        multiple
        accept=".xml,.pdf,.zip,.png,.jpg,.jpeg,.webp"
        className="hidden"
        onChange={(e) => {
          handleQuickUploadFiles(e.target.files)
          e.target.value = ""
        }}
      />

      <LiquidShell
        activePage={activePage}
        onNavigate={(p) => {
          if (p !== "transactions") {
            setTxCompliancePreset("")
            setTxCategoryPreset("")
            setTxDateFromPreset("")
            setTxDateToPreset("")
            setTxInspectorOpen(false)
            setFocusTxId(null)
          }
          if (p !== "accounting") setAccountingTabPreset(undefined)
          if (p !== "counterparties") setCounterpartySearchPreset("")
          setActivePage(p)
        }}
        onOpenComplianceAlerts={() => {
          setTxCompliancePreset("warning_or_error")
          setTxCategoryPreset("")
          setTxDateFromPreset("")
          setTxDateToPreset("")
          setFocusTxId(null)
          setActivePage("transactions")
        }}
        workspaces={workspaces}
        activeWorkspace={activeWorkspace}
        onSwitchWorkspace={setActiveWsId}
        onCreateWorkspaceRequest={() => {
          setOpenNewWsSignal((n) => n + 1)
          setActivePage("settings")
        }}
        unreviewedCount={unreviewedCount}
        complianceWarnings={complianceWarnings}
        unmatchedBankCount={unmatchedBankCount}
        isLight={isLight}
        onToggleTheme={() => setThemeMode(isLight ? "dark" : "light")}
        sidebarMode={sidebarMode}
        onChangeSidebarMode={(mode) => {
          userPinnedSidebarRef.current = true
          autoRailAppliedRef.current = false
          setSidebarMode(mode)
        }}
        onOpenCommandPalette={() => setCmdOpen(true)}
        onQuickUploadClick={() => quickFileInputRef.current?.click()}
        mobileNavOpen={mobileNavOpen}
        setMobileNavOpen={setMobileNavOpen}
      >
        <Suspense
          fallback={
            <div className="h-full grid place-items-center text-[12px] text-[var(--dim)]">Đang tải phân hệ...</div>
          }
        >
          {activePage === "dashboard" && (
            <DashboardPage
              workspace={activeWorkspace}
              onNavigate={setActivePage}
              onOpenTransaction={(id) => {
                setFocusTxId(id)
                setActivePage("transactions")
              }}
              onDrillPeriod={(from, to) => {
                setTxDateFromPreset(from)
                setTxDateToPreset(to)
                setTxCategoryPreset("")
                setTxCompliancePreset("")
                setActivePage("transactions")
              }}
              onDrillCategory={(code) => {
                setTxCategoryPreset(code)
                setTxCompliancePreset("")
                setTxDateFromPreset("")
                setTxDateToPreset("")
                setActivePage("transactions")
              }}
              onOpenVatReport={() => {
                setAccountingTabPreset("vat")
                setActivePage("accounting")
              }}
              onOpenAccountingTab={(t) => {
                setAccountingTabPreset(t)
                setActivePage("accounting")
              }}
              onRefreshCounts={refreshCounts}
              onToast={showToast}
            />
          )}
          {activePage === "unsorted" && (
            <UnsortedPage workspace={activeWorkspace} onRefreshCounts={refreshCounts} onToast={showToast} />
          )}
          {activePage === "transactions" && (
            <TransactionsPage
              workspace={activeWorkspace}
              initialComplianceFilter={txCompliancePreset}
              initialCategoryFilter={txCategoryPreset}
              initialDateFrom={txDateFromPreset}
              initialDateTo={txDateToPreset}
              openNewSignal={txOpenNewSignal}
              initialFocusTxId={focusTxId}
              onInspectorOpenChange={setTxInspectorOpen}
              onClearPreset={() => {
                setTxCompliancePreset("")
                setTxCategoryPreset("")
                setTxDateFromPreset("")
                setTxDateToPreset("")
                setFocusTxId(null)
              }}
              onRefreshCounts={refreshCounts}
              onToast={showToast}
            />
          )}
          {activePage === "converter" && (
            <BatchConverterPage workspace={activeWorkspace} onRefreshCounts={refreshCounts} onToast={showToast} />
          )}
          {activePage === "accounting" && (
            <AccountingPage
              workspace={activeWorkspace}
              initialTab={accountingTabPreset}
              openNewVoucherSignal={accountingNewModalSignal}
              onRefreshCounts={refreshCounts}
              onToast={showToast}
            />
          )}
          {activePage === "copilot" && (
            <AiCopilotPage
              workspace={activeWorkspace}
              initialTab={copilotTabPreset}
              onNavigatePage={(p) => setActivePage(p)}
              onOpenTransaction={(id) => {
                setFocusTxId(id)
                setActivePage("transactions")
              }}
              onOpenAccountingTab={(t) => {
                setAccountingTabPreset(t)
                setActivePage("accounting")
              }}
              onToast={showToast}
            />
          )}
          {activePage === "counterparties" && (
            <CounterpartiesPage
              workspace={activeWorkspace}
              initialSearch={counterpartySearchPreset}
              onToast={showToast}
            />
          )}
          {activePage === "apps" && (
            <MiniAppsPage workspace={activeWorkspace} onRefreshCounts={refreshCounts} onToast={showToast} />
          )}
          {activePage === "vault" && (
            <VaultPage
              workspace={activeWorkspace}
              onOpenTransaction={(id) => {
                setFocusTxId(id)
                setActivePage("transactions")
              }}
              onRefreshCounts={refreshCounts}
              onToast={showToast}
            />
          )}
          {activePage === "settings" && (
            <SettingsPage
              workspace={activeWorkspace}
              openNewWsSignal={openNewWsSignal}
              onWorkspaceUpdated={loadWorkspaces}
              isLight={isLight}
              setIsLight={setIsLight}
              themeMode={themeMode}
              setThemeMode={setThemeMode}
              glassIntensity={glassIntensity}
              setGlassIntensity={setGlassIntensity}
              glassTransparencyPct={glassTransparencyPct}
              setGlassTransparencyPct={setGlassTransparencyPct}
              reduceTransparency={reduceTransparency}
              setReduceTransparency={setReduceTransparency}
              onToast={showToast}
            />
          )}
        </Suspense>
      </LiquidShell>

      {globalDragOver && activePage !== "unsorted" && activePage !== "converter" && (
        <div className="fixed inset-0 z-[140] pointer-events-none bg-black/45 grid place-items-center p-6">
          <div className="glass-overlay rounded-[18px] px-10 py-8 text-center border-2 border-dashed border-[var(--cyan)]">
            <Upload size={28} className="mx-auto text-[var(--cyan)] mb-2" />
            <div className="text-[15px] font-bold text-[var(--text)]">Thả chứng từ XML, PDF, ZIP hoặc ảnh vào đây</div>
            <div className="text-[12px] text-[var(--muted)] mt-1">Tự động ghép cặp XML ↔ PDF và đẩy vào Hộp thư AI</div>
          </div>
        </div>
      )}

      <CommandPalette
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        onNavigate={setActivePage}
        onOpenTransaction={(id) => {
          setFocusTxId(id)
          setActivePage("transactions")
        }}
        onOpenCounterparty={(mst) => {
          setCounterpartySearchPreset(mst)
          setActivePage("counterparties")
        }}
        onCreateTransaction={() => {
          setTxOpenNewSignal((n) => n + 1)
          setActivePage("transactions")
        }}
        onCreateJournalVoucher={() => {
          setAccountingTabPreset("journal")
          setAccountingNewModalSignal((n) => n + 1)
          setActivePage("accounting")
        }}
        onOpenAccountingTab={(t) => {
          setAccountingTabPreset(t)
          setActivePage("accounting")
        }}
        onOpenCopilotTab={(t) => {
          setCopilotTabPreset(t)
          setActivePage("copilot")
        }}
        workspaceId={activeWorkspace.id}
        workspaces={workspaces}
        onSwitchWorkspace={setActiveWsId}
        onToggleTheme={() => setThemeMode(isLight ? "dark" : "light")}
        onQuickExport={async (kind) => {
          if (kind === "vat01_xml") {
            const res = await transport.exportHtkk01GtgtXml?.(activeWorkspace.id)
            if (res && !res.canceled && res.savedPath) showToast(`Đã xuất XML 01/GTGT: ${res.savedPath}`, "ok")
            return
          }
          if (kind === "financial_statements") {
            const res = await transport.exportFinancialStatementsExcel?.(activeWorkspace.id)
            if (res && !res.canceled && res.savedPath) showToast(`Đã xuất Bộ BCTC Excel: ${res.savedPath}`, "ok")
            return
          }
          const res = await transport.exportReport(activeWorkspace.id, kind)
          if (!res.canceled) showToast(`Đã xuất tệp: ${res.savedPath}`, "ok")
        }}
        isLight={isLight}
      />

      {toast && (
        <div
          className="fixed bottom-5 left-1/2 -translate-x-1/2 z-[150] px-4 py-2 rounded-full glass-overlay text-[12.5px] font-medium flex items-center gap-2.5 shadow-lg"
          style={{
            borderColor:
              toast.tone === "ok"
                ? "var(--green)"
                : toast.tone === "warn"
                  ? "var(--amber)"
                  : "var(--rose)"
          }}
        >
          <span
            className="w-2 h-2 rounded-full shrink-0"
            style={{
              backgroundColor:
                toast.tone === "ok"
                  ? "var(--green)"
                  : toast.tone === "warn"
                    ? "var(--amber)"
                    : "var(--rose)"
            }}
          />
          <span className="cursor-pointer" onClick={() => setToast(null)}>
            {toast.msg}
          </span>
          {toast.undo && (
            <button
              type="button"
              onClick={async () => {
                const action = toast.undo
                setToast(null)
                await action?.onClick()
              }}
              className="ml-1 px-2.5 py-0.5 rounded-full bg-[var(--cyan-s)] text-[var(--cyan)] text-[11.5px] font-semibold hover:brightness-110"
            >
              {toast.undo.label}
            </button>
          )}
        </div>
      )}
    </>
  )
}

import { isolatePreviewHtml, svgImageSource } from "../utils/preview-security.js"
import React, { useEffect, useState, useCallback } from "react"
import { Mail, FilePlus2, Landmark, FileSpreadsheet, RefreshCw, Download, X, Plus, Trash2, Clock, Upload, Scale, AlertTriangle, CheckCircle2, Link2 } from "lucide-react"
import {
  DEFAULT_TCRM_BASE_URL,
  EMAIL_PROVIDER_PRESETS,
  VIETNAM_BANKS,
  type CrmInvoiceImportResult,
  type CrmInvoicePayload,
  type GdtCaptchaChallenge,
  type GdtInvoiceSummary,
  type GdtReconciliationReport,
  type OutgoingInvoiceTemplateData,
  type TransactionDirection,
  type WorkspaceDTO
} from "@t-tax/core/browser"
import { useTransport, fileToPayload } from "../transport/client.js"
import { MoneyInput } from "../components/MoneyInput.js"
import { formatMoney } from "../utils/format.js"

interface MiniAppsProps {
  workspace: WorkspaceDTO
  onRefreshCounts: () => void
  onToast: (msg: string, tone?: "ok" | "warn" | "err") => void
}

export function MiniAppsPage({ workspace, onRefreshCounts, onToast }: MiniAppsProps) {
  const transport = useTransport()
  const [activeApp, setActiveApp] = useState<"hub" | "email" | "invoice" | "gdt" | "import" | "crm">("hub")
  const [crmBaseUrl, setCrmBaseUrl] = useState(DEFAULT_TCRM_BASE_URL)
  const [crmToken, setCrmToken] = useState("")
  const [crmJsonInput, setCrmJsonInput] = useState("")
  const [crmBusy, setCrmBusy] = useState(false)
  const [crmResult, setCrmResult] = useState<CrmInvoiceImportResult | null>(null)

  // Email IMAP State
  const [emailServers, setEmailServers] = useState<Array<Record<string, unknown>>>([])
  const [emailSchedule, setEmailSchedule] = useState<{ enabled: boolean; intervalMinutes: number }>({
    enabled: false,
    intervalMinutes: 15
  })
  const [emailForm, setEmailForm] = useState({
    name: "Hóa đơn Gmail",
    provider: "gmail" as keyof typeof EMAIL_PROVIDER_PRESETS,
    host: "imap.gmail.com",
    port: 993,
    secure: true,
    username: "",
    password: "",
    folder: "INBOX"
  })
  const [syncingId, setSyncingId] = useState<string | null>(null)

  // Invoice Generator State
  const [invData, setInvData] = useState<OutgoingInvoiceTemplateData>({
    templateCode: "VN",
    title: "HÓA ĐƠN BÁN HÀNG / ĐỀ NGHỊ THANH TOÁN",
    invoiceNumber: "INV-2026-001",
    issueDate: new Date().toISOString().slice(0, 10),
    dueDate: new Date(Date.now() + 14 * 86400_000).toISOString().slice(0, 10),
    currency: workspace.baseCurrency || "VND",
    sellerDetails: `${workspace.name}\nMST: ${workspace.taxCode}\n${workspace.address ?? ""}`,
    buyerDetails: "Công ty Khách hàng\nMST: \nĐịa chỉ: ",
    items: [{ name: "Dịch vụ tư vấn & triển khai phần mềm", quantity: 1, unitPrice: 15_000_000, vatRate: 8 }],
    notes: "Vui lòng thanh toán qua chuyển khoản VietQR theo nội dung mã hóa đơn.",
    bankBin: workspace.bankDetails?.bankBin || "970436",
    bankAccountNo: workspace.bankDetails?.accountNo || "",
    bankAccountName: workspace.bankDetails?.accountName || workspace.name
  })
  const [invHtml, setInvHtml] = useState("")

  // GDT Portal State
  const [captcha, setCaptcha] = useState<GdtCaptchaChallenge | null>(null)
  const [gdtCreds, setGdtCreds] = useState({
    username: workspace.taxCode,
    password: "",
    captchaValue: "",
    direction: "input" as TransactionDirection,
    fromDateDmy: "01/01/2026",
    toDateDmy: new Date().toLocaleDateString("en-GB")
  })
  const [gdtToken, setGdtToken] = useState("")
  const [gdtInvoices, setGdtInvoices] = useState<GdtInvoiceSummary[]>([])
  const [gdtBusy, setGdtBusy] = useState(false)
  const [gdtReconcileReport, setGdtReconcileReport] = useState<GdtReconciliationReport | null>(null)
  const [gdtReconcileFilter, setGdtReconcileFilter] = useState<
    "all" | "issues" | "missing_in_ledger" | "missing_in_gdt" | "matched"
  >("all")

  // Tabular Import State
  const [tabPreview, setTabPreview] = useState<{
    headers: string[]
    rows: string[][]
    mapping: Record<string, string>
    direction: TransactionDirection
  } | null>(null)

  useEffect(() => {
    setInvData((prev) => ({
      ...prev,
      currency: workspace.baseCurrency || "VND",
      sellerDetails: `${workspace.name}\nMST: ${workspace.taxCode}\n${workspace.address ?? ""}`,
      bankBin: workspace.bankDetails?.bankBin || prev.bankBin || "970436",
      bankAccountNo: workspace.bankDetails?.accountNo || prev.bankAccountNo || "",
      bankAccountName: workspace.bankDetails?.accountName || workspace.name
    }))
    setGdtCreds((prev) => ({ ...prev, username: workspace.taxCode }))
  }, [workspace])

  const loadEmailServers = useCallback(async () => {
    const [data, sched] = await Promise.all([
      transport.getAppData(workspace.id, "email"),
      transport.getAppData(workspace.id, "email_schedule")
    ])
    setEmailServers((data.servers as Array<Record<string, unknown>>) ?? [])
    if (sched && typeof sched.intervalMinutes === "number") {
      setEmailSchedule({
        enabled: Boolean(sched.enabled),
        intervalMinutes: Number(sched.intervalMinutes) || 15
      })
    }
  }, [workspace.id, transport])

  useEffect(() => {
    if (activeApp === "email") loadEmailServers().catch(() => {})
  }, [activeApp, loadEmailServers])

  useEffect(() => {
    if (activeApp === "invoice") {
      transport.renderOutgoingInvoiceHtml(invData).then(setInvHtml).catch(() => {})
    }
  }, [activeApp, invData, transport])

  const handleSaveEmail = async (e: React.FormEvent) => {
    e.preventDefault()
    await transport.saveEmailServer(workspace.id, emailForm)
    setEmailForm({ ...emailForm, password: "" })
    onToast("Đã lưu cấu hình hộp thư IMAP an toàn.", "ok")
    loadEmailServers()
  }

  const handleSaveEmailSchedule = async (next: { enabled: boolean; intervalMinutes: number }) => {
    setEmailSchedule(next)
    await transport.saveAppData(workspace.id, "email_schedule", next)
    onToast(
      next.enabled
        ? `Đã bật đồng bộ Email tự động mỗi ${next.intervalMinutes} phút.`
        : "Đã tắt đồng bộ Email tự động.",
      "ok"
    )
  }

  const handleSyncEmail = async (serverId: string) => {
    setSyncingId(serverId)
    try {
      const res = await transport.syncEmailNow(workspace.id, serverId)
      onRefreshCounts()
      onToast(`Đồng bộ Email xong: đã nạp ${res.imported} chứng từ mới.`, "ok")
      loadEmailServers()
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Lỗi đồng bộ Email", "err")
    } finally {
      setSyncingId(null)
    }
  }

  const handleLoadCaptcha = async () => {
    setGdtBusy(true)
    try {
      const c = await transport.fetchGdtCaptcha()
      setCaptcha(c)
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không tải được CAPTCHA Cổng Thuế", "err")
    } finally {
      setGdtBusy(false)
    }
  }

  const handleGdtQuery = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!captcha) return
    setGdtBusy(true)
    try {
      const res = await transport.gdtLoginAndQuery({
        username: gdtCreds.username,
        password: gdtCreds.password,
        captchaKey: captcha.key,
        captchaValue: gdtCreds.captchaValue,
        direction: gdtCreds.direction,
        fromDateDmy: gdtCreds.fromDateDmy,
        toDateDmy: gdtCreds.toDateDmy
      })
      setGdtToken(res.token)
      setGdtInvoices(res.invoices)
      onToast(`Đã tải ${res.invoices.length} hóa đơn từ Cổng Thuế.`, "ok")
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Đăng nhập Cổng Thuế thất bại", "err")
      handleLoadCaptcha()
    } finally {
      setGdtBusy(false)
    }
  }

  const handleGdtDownloadAll = async () => {
    if (!gdtToken || !gdtInvoices.length) return
    setGdtBusy(true)
    try {
      const res = await transport.gdtDownloadAndIngest({
        workspaceId: workspace.id,
        token: gdtToken,
        invoices: gdtInvoices
      })
      onRefreshCounts()
      onToast(`Đã tải và nạp ${res.imported} hóa đơn XML từ Tổng cục Thuế.`, "ok")
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Lỗi tải XML Cổng Thuế", "err")
    } finally {
      setGdtBusy(false)
    }
  }

  const handleGdtReconcileLive = async () => {
    if (!transport.reconcileGdtInvoices || !gdtInvoices.length) return
    setGdtBusy(true)
    try {
      const dmyToIso = (dmy: string) => {
        const m = dmy.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/)
        return m ? `${m[3]}-${m[2]!.padStart(2, "0")}-${m[1]!.padStart(2, "0")}` : undefined
      }
      const rep = await transport.reconcileGdtInvoices(workspace.id, {
        direction: gdtCreds.direction,
        dateFrom: dmyToIso(gdtCreds.fromDateDmy),
        dateTo: dmyToIso(gdtCreds.toDateDmy),
        gdtInvoices
      })
      setGdtReconcileReport(rep)
      onToast(
        `Đối chiếu xong ${rep.gdtCount} HĐ Cổng Thuế ↔ ${rep.ledgerCount} HĐ Sổ cái (${rep.summary.missingInLedger} thiếu trên sổ, ${rep.summary.statusAlert} cảnh báo hủy/TT).`,
        rep.summary.statusAlert > 0 || rep.summary.amountMismatch > 0 ? "warn" : "ok"
      )
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Lỗi đối chiếu Cổng Thuế", "err")
    } finally {
      setGdtBusy(false)
    }
  }

  const handleGdtReconcileFile = async (files: FileList | null) => {
    const f = files?.[0]
    if (!f || !transport.reconcileGdtInvoices) return
    setGdtBusy(true)
    try {
      const p = await fileToPayload(f)
      const rep = await transport.reconcileGdtInvoices(workspace.id, {
        direction: gdtCreds.direction,
        file: { filename: p.filename, base64: p.base64 }
      })
      setGdtReconcileReport(rep)
      onToast(
        `Đã đối chiếu tệp ${p.filename}: ${rep.summary.matched} khớp · ${rep.summary.missingInLedger} thiếu trên sổ · ${rep.summary.missingInGdt} không thấy trên GDT.`,
        rep.summary.statusAlert > 0 || rep.summary.amountMismatch > 0 ? "warn" : "ok"
      )
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không thể đối chiếu tệp Cổng Thuế", "err")
    } finally {
      setGdtBusy(false)
    }
  }

  const formatGdtSym = (tmpl: string | number, sym: string) => {
    const s = String(sym ?? "").trim().toUpperCase()
    const t = String(tmpl ?? "").trim()
    if (t && s.startsWith(t) && /^[1-6][CK]\d{2}[A-Z]{3}$/.test(s)) return s
    return `${t}${s}`.trim()
  }

  const handleGdtDownloadMissingOnly = async () => {
    if (!gdtToken || !gdtInvoices.length || !gdtReconcileReport) return
    const normSym = (tmpl: string | number | undefined, sym: string | undefined) => {
      const s = String(sym ?? "").trim().toUpperCase().replace(/\s+/g, "")
      const t = String(tmpl ?? "").trim()
      if (t && s.startsWith(t) && s.length === t.length + 6) return s.slice(t.length)
      if (/^[1-6][CK]\d{2}[A-Z]{3}$/.test(s)) return s.slice(1)
      return s
    }
    const missingKeys = new Set(
      gdtReconcileReport.items.filter((it) => it.status === "missing_in_ledger").map((it) => it.key)
    )
    const targetInvoices = gdtInvoices.filter((inv) => {
      const cp = (gdtCreds.direction === "input" ? inv.nbmst : inv.nmmst ?? "").trim()
      const sym = normSym(inv.khmshdon, inv.khhdon)
      const no = String(inv.shdon ?? "").replace(/^0+/, "") || "0"
      return missingKeys.has(`${cp}|${sym}|${no}`)
    })
    if (targetInvoices.length === 0) {
      onToast("Không có hóa đơn thiếu trên sổ cần tải từ Cổng Thuế.", "warn")
      return
    }
    setGdtBusy(true)
    try {
      const res = await transport.gdtDownloadAndIngest({
        workspaceId: workspace.id,
        token: gdtToken,
        invoices: targetInvoices
      })
      onRefreshCounts()
      onToast(`Đã tải riêng và nạp ${res.imported}/${targetInvoices.length} hóa đơn XML thiếu trên sổ vào Hộp thư AI.`, "ok")
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Lỗi tải riêng XML thiếu từ Cổng Thuế", "err")
    } finally {
      setGdtBusy(false)
    }
  }

  const handleExportGdtReconcile = async () => {
    if (!gdtReconcileReport || !transport.exportGdtReconciliationExcel) return
    try {
      const res = await transport.exportGdtReconciliationExcel(workspace.id, gdtReconcileReport)
      if (!res.canceled && res.savedPath) {
        onToast(`Đã xuất Báo cáo Đối chiếu Cổng Thuế: ${res.savedPath}`, "ok")
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Lỗi xuất Báo cáo Đối chiếu GDT", "err")
    }
  }

  const handleImportFile = async (files: FileList | null) => {
    const f = files?.[0]
    if (!f) return
    const p = await fileToPayload(f)
    const prev = await transport.previewTabularImport(p.filename, p.base64)
    setTabPreview({
      headers: prev.headers,
      rows: prev.rows,
      mapping: prev.suggestedMapping,
      direction: "input"
    })
  }

  const handleCommitImport = async () => {
    if (!tabPreview) return
    const res = await transport.commitTabularImport(
      workspace.id,
      tabPreview.headers,
      tabPreview.rows,
      tabPreview.mapping,
      tabPreview.direction
    )
    setTabPreview(null)
    onRefreshCounts()
    onToast(`Đã nhập ${res.imported} giao dịch vào sổ.`, "ok")
  }

  if (activeApp === "hub") {
    const apps = [
      {
        id: "email",
        title: "Giám sát Email Hóa đơn (IMAP)",
        desc: "Tự động đọc Gmail, Outlook, iCloud, mail doanh nghiệp để tải cặp XML + PDF + ZIP về Hộp thư AI.",
        icon: Mail,
        tag: "Tự động"
      },
      {
        id: "invoice",
        title: "Trình Tạo Hóa đơn & VietQR",
        desc: "Tạo nhanh hóa đơn bán hàng / đề nghị thanh toán PDF chuẩn VN/EN/DE nhúng mã VietQR NAPAS 247.",
        icon: FilePlus2,
        tag: "PDF + QR"
      },
      {
        id: "gdt",
        title: "Đồng bộ Cổng HĐĐT Tổng cục Thuế",
        desc: "Kết nối hoadondientu.gdt.gov.vn với CAPTCHA người dùng nhập trực tiếp để tải hàng loạt XML gốc.",
        icon: Landmark,
        tag: "GDT Portal"
      },
      {
        id: "import",
        title: "Nhập Bảng kê CSV / Excel thông minh",
        desc: "Ánh xạ cột tự động từ file Excel kế toán cũ hoặc TaxHacker CSV, tự tạo danh mục & dự án còn thiếu.",
        icon: FileSpreadsheet,
        tag: "CSV / XLSX"
      },
      {
        id: "crm",
        title: "Đồng bộ Hóa đơn từ T-CRM (:18820)",
        desc: "Kéo hóa đơn khách hàng từ T-CRM localhost hoặc nạp lô JSON, ánh xạ MST/VAT/thanh toán chống trùng theo crmInvoiceId.",
        icon: Link2,
        tag: "T-CRM Bridge"
      }
    ] as const

    return (
      <div className="p-5 sm:p-6 grid grid-cols-1 md:grid-cols-2 gap-4">
        {apps.map((a) => {
          const Icon = a.icon
          return (
            <button
              key={a.id}
              type="button"
              onClick={() => setActiveApp(a.id)}
              className="text-left rounded-[16px] border border-[var(--line)] bg-[var(--panel)] p-5 hover:border-[var(--line2)] hover:bg-[var(--hover)] transition-colors space-y-3"
            >
              <div className="flex items-center justify-between">
                <div className="w-10 h-10 rounded-[11px] grid place-items-center bg-[var(--raised)] border border-[var(--line)] text-[var(--cyan)]">
                  <Icon size={19} strokeWidth={1.8} />
                </div>
                <span className="tag">{a.tag}</span>
              </div>
              <div>
                <div className="text-[14px] font-semibold text-[var(--text)]">{a.title}</div>
                <p className="text-[12px] text-[var(--muted)] mt-1">{a.desc}</p>
              </div>
            </button>
          )
        })}
      </div>
    )
  }

  return (
    <div className="h-full flex flex-col">
      <div className="px-5 py-3 border-b border-[var(--line)] flex items-center justify-between bg-[var(--sheet-bg)] shrink-0">
        <button type="button" onClick={() => setActiveApp("hub")} className="gb">
          <X size={13} />
          <span>Quay lại Danh sách Tiện ích</span>
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-5 sm:p-6">
        {activeApp === "email" && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <div className="space-y-4">
              <form onSubmit={handleSaveEmail} className="rounded-[14px] border border-[var(--line)] bg-[var(--panel)] p-4 space-y-3">
                <h3 className="text-[14px] font-semibold">Thêm Hộp thư nhận Hóa đơn</h3>
                <div className="grid grid-cols-2 gap-2.5">
                  <select
                    value={emailForm.provider}
                    onChange={(e) => {
                      const key = e.target.value as keyof typeof EMAIL_PROVIDER_PRESETS
                      const p = EMAIL_PROVIDER_PRESETS[key]
                      setEmailForm({ ...emailForm, provider: key, host: p.host, port: p.port, secure: p.secure })
                    }}
                    className="h-9 px-3 rounded-[9px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
                  >
                    {Object.entries(EMAIL_PROVIDER_PRESETS).map(([k, v]) => (
                      <option key={k} value={k} className="bg-[var(--panel-solid)]">{v.label}</option>
                    ))}
                  </select>
                  <input
                    required
                    placeholder="Tên gợi nhớ"
                    value={emailForm.name}
                    onChange={(e) => setEmailForm({ ...emailForm, name: e.target.value })}
                    className="h-9 px-3 rounded-[9px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
                  />
                </div>
                <div className="grid grid-cols-3 gap-2.5">
                  <input
                    required
                    placeholder="IMAP Host"
                    value={emailForm.host}
                    onChange={(e) => setEmailForm({ ...emailForm, host: e.target.value })}
                    className="col-span-2 h-9 px-3 rounded-[9px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
                  />
                  <input
                    type="number"
                    value={emailForm.port}
                    onChange={(e) => setEmailForm({ ...emailForm, port: Number(e.target.value) || 993 })}
                    className="h-9 px-3 rounded-[9px] bg-[var(--raised)] border border-[var(--line)] text-[12px] tnum"
                  />
                </div>
                <input
                  required
                  placeholder="Email đăng nhập"
                  value={emailForm.username}
                  onChange={(e) => setEmailForm({ ...emailForm, username: e.target.value })}
                  className="w-full h-9 px-3 rounded-[9px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
                />
                <input
                  required
                  type="password"
                  placeholder="Mật khẩu ứng dụng (App Password)"
                  value={emailForm.password}
                  onChange={(e) => setEmailForm({ ...emailForm, password: e.target.value })}
                  className="w-full h-9 px-3 rounded-[9px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
                />
                <button type="submit" className="pb">Lưu cấu hình IMAP</button>
              </form>

              {/* Background Auto Sync Scheduler */}
              <div className="rounded-[14px] border border-[var(--line)] bg-[var(--panel)] p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <Clock size={16} className="text-[var(--cyan)] shrink-0" />
                  <div>
                    <div className="text-[13px] font-semibold">Lịch đồng bộ IMAP tự động</div>
                    <div className="text-[11px] text-[var(--muted)]">Tự động kéo chứng từ XML/PDF mới khi mở T-Tax</div>
                  </div>
                </div>
                <div className="flex items-center gap-2.5">
                  <select
                    value={emailSchedule.intervalMinutes}
                    onChange={(e) =>
                      handleSaveEmailSchedule({
                        enabled: emailSchedule.enabled,
                        intervalMinutes: Number(e.target.value) || 15
                      })
                    }
                    className="h-8 px-2.5 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px] tnum"
                  >
                    <option value={5} className="bg-[var(--panel-solid)]">Mỗi 5 phút</option>
                    <option value={15} className="bg-[var(--panel-solid)]">Mỗi 15 phút</option>
                    <option value={30} className="bg-[var(--panel-solid)]">Mỗi 30 phút</option>
                    <option value={60} className="bg-[var(--panel-solid)]">Mỗi 60 phút</option>
                  </select>
                  <label className="sw">
                    <input
                      type="checkbox"
                      checked={emailSchedule.enabled}
                      onChange={(e) =>
                        handleSaveEmailSchedule({
                          enabled: e.target.checked,
                          intervalMinutes: emailSchedule.intervalMinutes
                        })
                      }
                    />
                    <i />
                  </label>
                </div>
              </div>
            </div>

            <div className="space-y-3">
              {emailServers.map((srv) => (
                <div
                  key={String(srv.id)}
                  className="rounded-[14px] border border-[var(--line)] bg-[var(--panel)] p-4 flex items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="font-semibold text-[13px]">{String(srv.name)}</div>
                    <div className="text-[11.5px] text-[var(--muted)] truncate">
                      {String(srv.username)} · {String(srv.host)}
                    </div>
                    <div className="text-[10.5px] text-[var(--dim)] mt-0.5">
                      Trạng thái: {String(srv.status ?? "idle")} · UID {String(srv.lastProcessedUid ?? 0)}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={syncingId === String(srv.id)}
                    onClick={() => handleSyncEmail(String(srv.id))}
                    className="gb hl shrink-0"
                  >
                    <RefreshCw size={13} className={syncingId === String(srv.id) ? "animate-spin" : ""} />
                    <span>Đồng bộ ngay</span>
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {activeApp === "invoice" && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            <div className="lg:col-span-5 space-y-3">
              <div className="grid grid-cols-3 gap-2">
                <select
                  value={invData.templateCode}
                  onChange={(e) => setInvData({ ...invData, templateCode: e.target.value as "VN" | "EN" | "DE" })}
                  className="h-9 px-3 rounded-[9px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
                >
                  <option value="VN" className="bg-[var(--panel-solid)]">Mẫu Tiếng Việt</option>
                  <option value="EN" className="bg-[var(--panel-solid)]">Mẫu English</option>
                  <option value="DE" className="bg-[var(--panel-solid)]">Mẫu Deutsch</option>
                </select>
                <input
                  value={invData.invoiceNumber}
                  onChange={(e) => setInvData({ ...invData, invoiceNumber: e.target.value })}
                  className="h-9 px-3 rounded-[9px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
                />
                <input
                  value={invData.currency}
                  onChange={(e) => setInvData({ ...invData, currency: e.target.value })}
                  className="h-9 px-3 rounded-[9px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
                />
              </div>

              <textarea
                rows={3}
                value={invData.buyerDetails}
                onChange={(e) => setInvData({ ...invData, buyerDetails: e.target.value })}
                placeholder="Thông tin khách hàng"
                className="w-full p-2.5 rounded-[9px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
              />

              <div className="grid grid-cols-2 gap-2">
                <select
                  value={invData.bankBin}
                  onChange={(e) => setInvData({ ...invData, bankBin: e.target.value })}
                  className="h-9 px-3 rounded-[9px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
                >
                  {VIETNAM_BANKS.map((b) => (
                    <option key={b.bin} value={b.bin} className="bg-[var(--panel-solid)]">{b.shortName}</option>
                  ))}
                </select>
                <input
                  placeholder="Số tài khoản nhận VietQR"
                  value={invData.bankAccountNo ?? ""}
                  onChange={(e) => setInvData({ ...invData, bankAccountNo: e.target.value })}
                  className="h-9 px-3 rounded-[9px] bg-[var(--raised)] border border-[var(--line)] text-[12px] tnum"
                />
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px] font-semibold text-[var(--muted)]">Dòng hàng hóa / Dịch vụ</span>
                  <button
                    type="button"
                    onClick={() =>
                      setInvData({
                        ...invData,
                        items: [...invData.items, { name: "Dịch vụ bổ sung", quantity: 1, unitPrice: 1_000_000, vatRate: 8 }]
                      })
                    }
                    className="gb"
                  >
                    <Plus size={12.5} />
                    <span>Thêm dòng</span>
                  </button>
                </div>

                {invData.items.map((it, idx) => {
                  const preAmt = Math.round((Number(it.quantity) || 0) * (Number(it.unitPrice) || 0))
                  const vatPct = Number(it.vatRate ?? 0)
                  const totalLine = preAmt + Math.round((preAmt * vatPct) / 100)
                  return (
                    <div key={idx} className="p-2.5 rounded-[10px] border border-[var(--line)] bg-[var(--panel)] space-y-2">
                      <div className="flex items-center gap-2">
                        <input
                          value={it.name}
                          placeholder="Tên hàng hóa / dịch vụ..."
                          onChange={(e) => {
                            const next = [...invData.items]
                            next[idx] = { ...it, name: e.target.value }
                            setInvData({ ...invData, items: next })
                          }}
                          className="flex-1 h-8 px-2.5 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
                        />
                        <button
                          type="button"
                          disabled={invData.items.length <= 1}
                          onClick={() =>
                            setInvData({
                              ...invData,
                              items: invData.items.filter((_, i) => i !== idx)
                            })
                          }
                          className="w-8 h-8 rounded-[8px] grid place-items-center text-[var(--rose)] hover:bg-[var(--rose-s)] disabled:opacity-30 shrink-0"
                          title="Xóa dòng"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                      <div className="grid grid-cols-12 gap-2 items-center">
                        <div className="col-span-3">
                          <label className="block text-[10px] text-[var(--dim)] mb-0.5">SL</label>
                          <input
                            type="number"
                            value={it.quantity}
                            onChange={(e) => {
                              const next = [...invData.items]
                              next[idx] = { ...it, quantity: Number(e.target.value) || 1 }
                              setInvData({ ...invData, items: next })
                            }}
                            className="w-full h-8 px-2 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px] tnum"
                          />
                        </div>
                        <div className="col-span-6">
                          <label className="block text-[10px] text-[var(--dim)] mb-0.5">Đơn giá</label>
                          <MoneyInput
                            value={it.unitPrice}
                            onChange={(val) => {
                              const next = [...invData.items]
                              next[idx] = { ...it, unitPrice: val }
                              setInvData({ ...invData, items: next })
                            }}
                            className="w-full h-8 px-2 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
                          />
                        </div>
                        <div className="col-span-3">
                          <label className="block text-[10px] text-[var(--dim)] mb-0.5">VAT %</label>
                          <select
                            value={it.vatRate}
                            onChange={(e) => {
                              const next = [...invData.items]
                              next[idx] = { ...it, vatRate: Number(e.target.value) }
                              setInvData({ ...invData, items: next })
                            }}
                            className="w-full h-8 px-1.5 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[11.5px] tnum"
                          >
                            {[0, 5, 8, 10].map((v) => (
                              <option key={v} value={v} className="bg-[var(--panel-solid)]">{v}%</option>
                            ))}
                          </select>
                        </div>
                      </div>
                      <div className="flex items-center justify-between pt-0.5 text-[11px]">
                        <span className="text-[var(--dim)]">Thành tiền sau VAT</span>
                        <span className="font-semibold tnum text-[var(--cyan)]">
                          {formatMoney(totalLine, invData.currency)}
                        </span>
                      </div>
                    </div>
                  )
                })}
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => transport.savePdfFromHtml(`${invData.invoiceNumber}.pdf`, invHtml)}
                  className="gb"
                >
                  <Download size={13.5} />
                  <span>Xuất PDF Hóa đơn</span>
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const preTax = invData.items.reduce((s, it) => s + Math.round((Number(it.quantity) || 0) * (Number(it.unitPrice) || 0)), 0)
                    const vatAmt = invData.items.reduce(
                      (s, it) =>
                        s + Math.round(((Number(it.quantity) || 0) * (Number(it.unitPrice) || 0) * Number(it.vatRate ?? 0)) / 100),
                      0
                    )
                    const buyerLine = invData.buyerDetails.split("\n")[0]?.trim() || "Khách hàng"
                    await transport.createTransaction(workspace.id, {
                      name: invData.items.map((x) => x.name).join(", ") || `Hóa đơn ${invData.invoiceNumber}`,
                      merchant: buyerLine,
                      direction: "output",
                      preTaxAmount: preTax,
                      vatAmount: vatAmt,
                      totalAmount: preTax + vatAmt,
                      currencyCode: invData.currency || workspace.baseCurrency,
                      vatRateCode: `${invData.items[0]?.vatRate ?? 8}%`,
                      invoiceNumber: invData.invoiceNumber,
                      issuedAt: invData.issueDate,
                      paymentMethod: "Chuyển khoản",
                      paymentStatus: "unpaid"
                    })
                    onRefreshCounts()
                    onToast(`Đã ghi nhận ${invData.invoiceNumber} vào Sổ Bán ra & định khoản Công nợ 131.`, "ok")
                    await transport.savePdfFromHtml(`${invData.invoiceNumber}.pdf`, invHtml)
                  }}
                  className="pb"
                >
                  <FilePlus2 size={13.5} />
                  <span>Lưu vào Sổ Bán ra & Xuất PDF</span>
                </button>
              </div>
            </div>

            <div className="lg:col-span-7">
              <iframe sandbox="" referrerPolicy="no-referrer" title="Outgoing Invoice Preview" srcDoc={isolatePreviewHtml(invHtml)} className="w-full h-[540px] rounded-[12px] bg-white border border-[var(--line)]" />
            </div>
          </div>
        )}

        {activeApp === "gdt" && (
          <div className="max-w-[980px] space-y-4">
            <div className="rounded-[14px] border border-[var(--line)] bg-[var(--panel)] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-[14px] font-semibold">Đồng bộ & Đối chiếu 3 bên Cổng HĐĐT Tổng cục Thuế (hoadondientu.gdt.gov.vn)</h3>
                  <p className="text-[11.5px] text-[var(--muted)]">
                    Đăng nhập trực tiếp bằng CAPTCHA hoặc nạp tệp Excel/CSV xuất từ Cổng Thuế để phát hiện hóa đơn thiếu, lệch tiền, bị hủy/thay thế.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <label className="gb hl cursor-pointer" title="Đối chiếu ngoại tuyến bằng file Excel/CSV xuất từ hoadondientu.gdt.gov.vn">
                    <Upload size={12.5} />
                    <span>Đối chiếu từ Excel/CSV GDT</span>
                    <input
                      type="file"
                      accept=".xlsx,.xls,.csv"
                      className="hidden"
                      onChange={(e) => {
                        void handleGdtReconcileFile(e.target.files)
                        e.target.value = ""
                      }}
                    />
                  </label>
                  <button type="button" onClick={handleLoadCaptcha} disabled={gdtBusy} className="gb">
                    <RefreshCw size={12.5} className={gdtBusy ? "animate-spin" : ""} />
                    <span>Tải mã CAPTCHA</span>
                  </button>
                </div>
              </div>
              <form onSubmit={handleGdtQuery} className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <input
                  required
                  placeholder="Tên đăng nhập (MST)"
                  value={gdtCreds.username}
                  onChange={(e) => setGdtCreds({ ...gdtCreds, username: e.target.value })}
                  className="h-9 px-3 rounded-[9px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
                />
                <input
                  required
                  type="password"
                  placeholder="Mật khẩu Cổng Thuế"
                  value={gdtCreds.password}
                  onChange={(e) => setGdtCreds({ ...gdtCreds, password: e.target.value })}
                  className="h-9 px-3 rounded-[9px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
                />
                <select
                  value={gdtCreds.direction}
                  onChange={(e) => setGdtCreds({ ...gdtCreds, direction: e.target.value as TransactionDirection })}
                  className="sm:col-span-2 h-9 px-3 rounded-[9px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
                >
                  <option value="input" className="bg-[var(--panel-solid)]">Hóa đơn Mua vào (Đầu vào)</option>
                  <option value="output" className="bg-[var(--panel-solid)]">Hóa đơn Bán ra (Đầu ra)</option>
                </select>
                <input
                  placeholder="Từ ngày (DD/MM/YYYY)"
                  value={gdtCreds.fromDateDmy}
                  onChange={(e) => setGdtCreds({ ...gdtCreds, fromDateDmy: e.target.value })}
                  className="h-9 px-3 rounded-[9px] bg-[var(--raised)] border border-[var(--line)] text-[12px] tnum"
                />
                <input
                  placeholder="Đến ngày (DD/MM/YYYY)"
                  value={gdtCreds.toDateDmy}
                  onChange={(e) => setGdtCreds({ ...gdtCreds, toDateDmy: e.target.value })}
                  className="h-9 px-3 rounded-[9px] bg-[var(--raised)] border border-[var(--line)] text-[12px] tnum"
                />

                {captcha && (
                  <div className="sm:col-span-2 flex items-center gap-3 p-3 rounded-[10px] bg-[var(--raised)] border border-[var(--line)]">
                    <img alt="CAPTCHA" src={svgImageSource(captcha.svgContent)} className="bg-white rounded p-1 shrink-0 max-w-[200px] h-12" />
                    <input
                      required
                      placeholder="Nhập chính xác mã CAPTCHA hiển thị bên trái"
                      value={gdtCreds.captchaValue}
                      onChange={(e) => setGdtCreds({ ...gdtCreds, captchaValue: e.target.value })}
                      className="flex-1 h-9 px-3 rounded-[9px] bg-[var(--panel)] border border-[var(--line)] text-[13px]"
                    />
                    <button type="submit" disabled={gdtBusy} className="pb">
                      <span>Truy vấn Hóa đơn</span>
                    </button>
                  </div>
                )}
              </form>
            </div>

            {gdtInvoices.length > 0 && (
              <div className="rounded-[14px] border border-[var(--line)] bg-[var(--panel)] p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-[13px] tnum">Tìm thấy {gdtInvoices.length} hóa đơn trên Cổng Thuế</span>
                  <div className="flex items-center gap-2">
                    <button type="button" onClick={() => void handleGdtReconcileLive()} disabled={gdtBusy} className="gb hl">
                      <Scale size={13} />
                      <span>Đối chiếu với Sổ T-Tax</span>
                    </button>
                    <button type="button" onClick={handleGdtDownloadAll} disabled={gdtBusy} className="pb">
                      <Download size={13} />
                      <span>Tải toàn bộ XML về Hộp thư</span>
                    </button>
                  </div>
                </div>
                <div className="max-h-[260px] overflow-auto divide-y divide-[var(--line)] text-[12px]">
                  {gdtInvoices.map((inv) => (
                    <div key={inv.id} className="py-2 flex items-center justify-between gap-2">
                      <div>
                        <div className="font-medium">{inv.nbten} ({inv.nbmst})</div>
                        <div className="text-[11px] text-[var(--dim)] tnum">{formatGdtSym(inv.khmshdon, inv.khhdon)} · Số {inv.shdon}</div>
                      </div>
                      <span className="font-semibold tnum">{formatMoney(inv.tgtttbso)}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* 3-Way Reconciliation Results Workbench */}
            {gdtReconcileReport && (
              <div className="rounded-[14px] border border-[var(--line)] bg-[var(--panel)] p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-[13.5px] font-semibold text-[var(--text)] flex items-center gap-2">
                      <Scale size={15} className="text-[var(--cyan)]" />
                      <span>
                        Kết quả Đối chiếu 3 bên ({gdtReconcileReport.direction === "input" ? "HĐ Mua vào" : "HĐ Bán ra"}) —{" "}
                        {gdtReconcileReport.gdtCount} GDT ↔ {gdtReconcileReport.ledgerCount} Sổ T-Tax
                      </span>
                    </div>
                    <div className="text-[11px] text-[var(--muted)] tnum mt-0.5">
                      VAT bỏ sót (thiếu trên sổ): <strong className="text-[var(--amber)]">{formatMoney(gdtReconcileReport.summary.missingInLedgerVatVnd)}</strong> · VAT có rủi ro (hủy/lệch/không thấy trên GDT):{" "}
                      <strong className="text-[var(--rose)]">{formatMoney(gdtReconcileReport.summary.riskVatVnd)}</strong>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {gdtToken && gdtInvoices.length > 0 && gdtReconcileReport.summary.missingInLedger > 0 && (
                      <button type="button" onClick={() => void handleGdtDownloadMissingOnly()} disabled={gdtBusy} className="gb hl">
                        <Download size={13} />
                        <span>Tải riêng {gdtReconcileReport.summary.missingInLedger} XML thiếu trên sổ</span>
                      </button>
                    )}
                    <button type="button" onClick={() => void handleExportGdtReconcile()} className="pb">
                      <Download size={13} />
                      <span>Xuất Báo cáo Đối chiếu Excel</span>
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-[11.5px]">
                  <div className="rounded-[10px] border border-[var(--line)] bg-[var(--raised)] p-2.5">
                    <div className="text-[var(--muted)]">Khớp chuẩn</div>
                    <div className="text-[16px] font-bold tnum text-[var(--green)]">{gdtReconcileReport.summary.matched}</div>
                  </div>
                  <div className="rounded-[10px] border border-[var(--line)] bg-[var(--raised)] p-2.5">
                    <div className="text-[var(--muted)]">Thiếu trên sổ</div>
                    <div className="text-[16px] font-bold tnum text-[var(--amber)]">{gdtReconcileReport.summary.missingInLedger}</div>
                  </div>
                  <div className="rounded-[10px] border border-[var(--line)] bg-[var(--raised)] p-2.5">
                    <div className="text-[var(--muted)]">Không thấy trên GDT</div>
                    <div className="text-[16px] font-bold tnum text-[var(--rose)]">{gdtReconcileReport.summary.missingInGdt}</div>
                  </div>
                  <div className="rounded-[10px] border border-[var(--line)] bg-[var(--raised)] p-2.5">
                    <div className="text-[var(--muted)]">Lệch số tiền</div>
                    <div className="text-[16px] font-bold tnum text-[var(--amber)]">{gdtReconcileReport.summary.amountMismatch}</div>
                  </div>
                  <div className="rounded-[10px] border border-[var(--line)] bg-[var(--raised)] p-2.5">
                    <div className="text-[var(--muted)]">HĐ Hủy / Thay thế</div>
                    <div className="text-[16px] font-bold tnum text-[var(--rose)]">{gdtReconcileReport.summary.statusAlert}</div>
                  </div>
                </div>

                <div className="seg">
                  {[
                    { id: "all", label: `Tất cả (${gdtReconcileReport.items.length})` },
                    {
                      id: "issues",
                      label: `Chênh lệch & Cảnh báo (${gdtReconcileReport.items.filter((i) => i.status !== "matched").length})`
                    },
                    { id: "missing_in_ledger", label: `Thiếu trên sổ (${gdtReconcileReport.summary.missingInLedger})` },
                    { id: "missing_in_gdt", label: `Thiếu trên GDT (${gdtReconcileReport.summary.missingInGdt})` },
                    { id: "matched", label: `Khớp (${gdtReconcileReport.summary.matched})` }
                  ].map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      className={gdtReconcileFilter === f.id ? "on" : ""}
                      onClick={() => setGdtReconcileFilter(f.id as typeof gdtReconcileFilter)}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>

                <div className="max-h-[340px] overflow-auto rounded-[10px] border border-[var(--line)]">
                  <table className="w-full text-left border-collapse text-[11.5px]">
                    <thead className="sticky top-0 bg-[var(--sheet-bg)] border-b border-[var(--line)] text-[10px] uppercase text-[var(--muted)]">
                      <tr>
                        <th className="py-2 px-2.5">Kết quả</th>
                        <th className="py-2 px-2.5">Ngày / Số HĐ</th>
                        <th className="py-2 px-2.5">Đối tác / MST</th>
                        <th className="py-2 px-2.5 text-right">Cổng Thuế</th>
                        <th className="py-2 px-2.5 text-right">Sổ T-Tax</th>
                        <th className="py-2 px-2.5">Chi tiết</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--line)]">
                      {gdtReconcileReport.items
                        .filter((it) => {
                          if (gdtReconcileFilter === "all") return true
                          if (gdtReconcileFilter === "issues") return it.status !== "matched"
                          return it.status === gdtReconcileFilter
                        })
                        .map((it) => (
                          <tr key={`${it.status}-${it.key}-${it.ledgerTransactionId ?? ""}`} className="hover:bg-[var(--hover)]">
                            <td className="py-2 px-2.5 whitespace-nowrap">
                              <span
                                className={`tag ${
                                  it.status === "matched"
                                    ? "tag-ok"
                                    : it.status === "status_alert" || it.status === "missing_in_gdt"
                                      ? "tag-err"
                                      : "tag-warn"
                                }`}
                              >
                                {it.status === "matched" ? <CheckCircle2 size={10} /> : <AlertTriangle size={10} />}
                                <span>
                                  {it.status === "matched"
                                    ? "Khớp"
                                    : it.status === "status_alert"
                                      ? it.gdtStatusLabel || "HĐ Hủy/TT"
                                      : it.status === "amount_mismatch"
                                        ? "Lệch tiền"
                                        : it.status === "missing_in_ledger"
                                          ? "Thiếu sổ"
                                          : "Thiếu GDT"}
                                </span>
                              </span>
                            </td>
                            <td className="py-2 px-2.5 tnum whitespace-nowrap">
                              <div className="font-mono font-semibold">{it.symbol} {it.invoiceNumber}</div>
                              <div className="text-[10px] text-[var(--dim)]">{it.issuedDate || "—"}</div>
                            </td>
                            <td className="py-2 px-2.5">
                              <div className="font-medium truncate max-w-[180px]">{it.counterpartyName}</div>
                              <div className="text-[10px] text-[var(--dim)] tnum">{it.taxCode}</div>
                            </td>
                            <td className="py-2 px-2.5 text-right tnum">
                              {it.gdtTotalVnd !== undefined ? formatMoney(it.gdtTotalVnd) : "—"}
                            </td>
                            <td className="py-2 px-2.5 text-right tnum">
                              {it.ledgerTotalVnd !== undefined ? formatMoney(it.ledgerTotalVnd) : "—"}
                            </td>
                            <td className="py-2 px-2.5 text-[11px] text-[var(--muted)]">{it.note}</td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}

        {activeApp === "import" && (
          <div className="max-w-[760px] space-y-4">
            <label className="block rounded-[14px] border border-dashed border-[var(--line2)] bg-[var(--panel)] p-6 text-center cursor-pointer">
              <div className="text-[13.5px] font-semibold">Chọn tệp CSV hoặc Excel (.xlsx) cần nhập</div>
              <p className="text-[11.5px] text-[var(--muted)] mt-1">Tự động nhận diện cột & tạo danh mục mới nếu chưa có.</p>
              <input type="file" accept=".csv,.xlsx,.xls" className="hidden" onChange={(e) => handleImportFile(e.target.files)} />
            </label>

            {tabPreview && (
              <div className="rounded-[14px] border border-[var(--line)] bg-[var(--panel)] p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-[13px] font-semibold tnum">Xem trước {tabPreview.rows.length} dòng</span>
                  <div className="flex items-center gap-2">
                    <select
                      value={tabPreview.direction}
                      onChange={(e) => setTabPreview({ ...tabPreview, direction: e.target.value as TransactionDirection })}
                      className="h-8 px-2.5 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
                    >
                      <option value="input" className="bg-[var(--panel-solid)]">Mua vào</option>
                      <option value="output" className="bg-[var(--panel-solid)]">Bán ra</option>
                    </select>
                    <button type="button" onClick={handleCommitImport} className="pb">Nhập tất cả vào Sổ</button>
                  </div>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {tabPreview.headers.map((h) => (
                    <div key={h} className="p-2 rounded-[9px] bg-[var(--raised)] border border-[var(--line)]">
                      <div className="text-[11px] text-[var(--muted)] truncate mb-1">{h}</div>
                      <select
                        value={tabPreview.mapping[h] ?? ""}
                        onChange={(e) =>
                          setTabPreview({ ...tabPreview, mapping: { ...tabPreview.mapping, [h]: e.target.value } })
                        }
                        className="w-full h-7 px-2 rounded bg-[var(--panel-solid)] border border-[var(--line)] text-[11.5px]"
                      >
                        <option value="">Bỏ qua</option>
                        <option value="name">Nội dung</option>
                        <option value="merchant">Đối tác</option>
                        <option value="merchantTaxCode">MST</option>
                        <option value="totalAmount">Tổng tiền</option>
                        <option value="preTaxAmount">Trước thuế</option>
                        <option value="vatAmount">Thuế GTGT</option>
                        <option value="issuedAt">Ngày lập</option>
                        <option value="categoryName">Danh mục</option>
                        <option value="projectName">Dự án</option>
                        <option value="currencyCode">Tiền tệ</option>
                      </select>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {activeApp === "crm" && (
          <div className="max-w-[780px] space-y-4">
            <div className="rounded-[14px] border border-[var(--line)] bg-[var(--panel)] p-4 space-y-3">
              <div>
                <h3 className="text-[14px] font-semibold">Cầu nối T-CRM ↔ T-Tax (Idempotent theo crmInvoiceId)</h3>
                <p className="text-[12px] text-[var(--muted)] mt-0.5">
                  Chỉ kết nối localhost (127.0.0.1 / localhost). Tự động ánh xạ MST khách hàng, dòng hàng, thuế suất GTGT và bỏ qua hóa đơn đã đồng bộ.
                </p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-[11px] text-[var(--muted)] mb-1">Địa chỉ T-CRM cục bộ</label>
                  <input
                    value={crmBaseUrl}
                    onChange={(e) => setCrmBaseUrl(e.target.value)}
                    placeholder="http://127.0.0.1:18820"
                    className="w-full h-9 px-3 rounded-[9px] bg-[var(--raised)] border border-[var(--line)] text-[12px] font-mono"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-[var(--muted)] mb-1">Bearer Token T-CRM (tùy chọn)</label>
                  <input
                    type="password"
                    value={crmToken}
                    onChange={(e) => setCrmToken(e.target.value)}
                    placeholder="Để trống nếu không yêu cầu"
                    className="w-full h-9 px-3 rounded-[9px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
                  />
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={crmBusy}
                  onClick={async () => {
                    if (!transport.importCrmInvoices) return
                    setCrmBusy(true)
                    try {
                      const res = await transport.importCrmInvoices(workspace.id, {
                        crmBaseUrl: crmBaseUrl.trim() || DEFAULT_TCRM_BASE_URL,
                        bearerToken: crmToken.trim() || undefined
                      })
                      setCrmResult(res)
                      onRefreshCounts()
                      onToast(
                        `Đồng bộ T-CRM xong: nạp mới ${res.imported}, bỏ qua trùng ${res.skippedDuplicates}, lỗi ${res.errors.length}.`,
                        res.errors.length > 0 ? "warn" : "ok"
                      )
                    } catch (err) {
                      onToast(err instanceof Error ? err.message : "Không thể đồng bộ từ T-CRM", "err")
                    } finally {
                      setCrmBusy(false)
                    }
                  }}
                  className="pb"
                >
                  <RefreshCw size={13} className={crmBusy ? "animate-spin" : ""} />
                  <span>Đồng bộ từ T-CRM (:18820)</span>
                </button>
              </div>
            </div>

            <div className="rounded-[14px] border border-[var(--line)] bg-[var(--panel)] p-4 space-y-2.5">
              <div className="text-[12.5px] font-semibold">Hoặc nạp trực tiếp JSON Hóa đơn T-CRM</div>
              <textarea
                rows={5}
                value={crmJsonInput}
                onChange={(e) => setCrmJsonInput(e.target.value)}
                placeholder='[{"crmInvoiceId":"CRM-001","customerName":"Công ty ABC","customerTaxCode":"0312345678","preTaxAmount":10000000,"vatRateCode":"8%"}]'
                className="w-full p-2.5 rounded-[9px] bg-[var(--raised)] border border-[var(--line)] font-mono text-[11.5px]"
              />
              <button
                type="button"
                disabled={crmBusy || !crmJsonInput.trim()}
                onClick={async () => {
                  if (!transport.importCrmInvoices) return
                  setCrmBusy(true)
                  try {
                    const parsed = JSON.parse(crmJsonInput) as CrmInvoicePayload | CrmInvoicePayload[]
                    const invoices = Array.isArray(parsed) ? parsed : [parsed]
                    const res = await transport.importCrmInvoices(workspace.id, { invoices })
                    setCrmResult(res)
                    onRefreshCounts()
                    onToast(
                      `Nạp JSON T-CRM: mới ${res.imported}, trùng ${res.skippedDuplicates}, lỗi ${res.errors.length}.`,
                      res.errors.length > 0 ? "warn" : "ok"
                    )
                  } catch (err) {
                    onToast(err instanceof Error ? err.message : "JSON hóa đơn T-CRM không hợp lệ", "err")
                  } finally {
                    setCrmBusy(false)
                  }
                }}
                className="gb"
              >
                <Upload size={13} />
                <span>Nhập từ JSON T-CRM</span>
              </button>
            </div>

            {crmResult && (
              <div className="rounded-[14px] border border-[var(--line)] bg-[var(--panel)] p-4 space-y-2 text-[12px]">
                <div className="font-semibold">
                  Kết quả đồng bộ: <span className="text-[var(--green)]">{crmResult.imported} mới</span> ·{" "}
                  <span className="text-[var(--amber)]">{crmResult.skippedDuplicates} trùng (đã bỏ qua)</span> ·{" "}
                  <span className="text-[var(--rose)]">{crmResult.errors.length} lỗi</span>
                </div>
                {crmResult.transactions.map((t) => (
                  <div key={t.crmInvoiceId} className="flex items-center justify-between border-t border-[var(--line)] pt-1.5 tnum">
                    <span className="font-mono">{t.crmInvoiceId} ({t.invoiceNumber || "—"})</span>
                    <span className={`tag ${t.status === "imported" ? "tag-ok" : "tag-warn"}`}>
                      {t.status === "imported" ? `Đã nạp · ${formatMoney(t.totalAmount)}` : "Trùng (bỏ qua)"}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

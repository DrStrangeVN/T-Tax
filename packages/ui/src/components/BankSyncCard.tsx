// language: TypeScript React, file: packages/ui/src/components/BankSyncCard.tsx, target: T-Tax UI (Desktop & Web)
import React, { useEffect, useState } from "react"
import { RefreshCw, Copy, Save, Landmark, ChevronDown, ChevronUp } from "lucide-react"
import type { BankSyncConnectionConfig, BankSyncProvider } from "@t-tax/core/browser"
import { useTransport } from "../transport/client.js"

interface BankSyncCardProps {
  workspaceId: string
  onSynced: () => void
  onToast: (msg: string, tone?: "ok" | "warn" | "err") => void
}

const PROVIDERS: Array<{ id: BankSyncProvider; label: string; secretHint: string }> = [
  { id: "sepay", label: "SePay", secretHint: "Webhook API Key (header Authorization: Apikey ...)" },
  { id: "casso", label: "Casso", secretHint: "Secure Token hoặc HMAC secret (X-Casso-Signature)" },
  { id: "payos", label: "PayOS", secretHint: "Checksum Key (HMAC-SHA256 dữ liệu webhook)" }
]

export function BankSyncCard({ workspaceId, onSynced, onToast }: BankSyncCardProps) {
  const transport = useTransport()
  const [open, setOpen] = useState(false)
  const [connections, setConnections] = useState<BankSyncConnectionConfig[]>([])
  const [selectedProvider, setSelectedProvider] = useState<BankSyncProvider>("sepay")
  const [accountNumber, setAccountNumber] = useState("")
  const [bankCode, setBankCode] = useState("VCB")
  const [apiKey, setApiKey] = useState("")
  const [webhookSecret, setWebhookSecret] = useState("")
  const [enabled, setEnabled] = useState(true)
  const [autoMatchThreshold, setAutoMatchThreshold] = useState(0.9)
  const [saving, setSaving] = useState(false)
  const [syncing, setSyncing] = useState(false)

  useEffect(() => {
    if (!open || !transport.getBankSyncConnections) return
    transport
      .getBankSyncConnections(workspaceId)
      .then((list) => {
        setConnections(list)
        const existing = list.find((c) => c.provider === selectedProvider)
        if (existing) {
          setAccountNumber(existing.accountNumber ?? "")
          setBankCode(existing.bankCode ?? "VCB")
          setApiKey(existing.apiKey ?? "")
          setWebhookSecret(existing.webhookSecret ?? "")
          setEnabled(existing.enabled)
          setAutoMatchThreshold(existing.autoMatchThreshold ?? 0.9)
        }
      })
      .catch(() => {})
  }, [open, workspaceId, transport, selectedProvider])

  if (!transport.getBankSyncConnections || !transport.saveBankSyncConnections) return null

  const activeConn = connections.find((c) => c.provider === selectedProvider)
  const webhookPath = `/api/webhooks/bank/${encodeURIComponent(workspaceId)}/${selectedProvider}`
  const webhookDisplay =
    typeof window !== "undefined" && window.location.protocol.startsWith("http")
      ? `${window.location.origin}${webhookPath}`
      : webhookPath

  const handleSave = async () => {
    setSaving(true)
    try {
      const nextItem: BankSyncConnectionConfig = {
        id: activeConn?.id || `bank-${selectedProvider}`,
        provider: selectedProvider,
        label: PROVIDERS.find((p) => p.id === selectedProvider)?.label ?? selectedProvider,
        enabled,
        apiKey,
        webhookSecret,
        accountNumber: accountNumber.trim() || undefined,
        bankCode: bankCode.trim() || undefined,
        autoMatchThreshold
      }
      const others = connections.filter((c) => c.id !== nextItem.id && c.provider !== selectedProvider)
      const saved = await transport.saveBankSyncConnections!(workspaceId, [...others, nextItem])
      setConnections(saved)
      onToast(`Đã lưu cấu hình đồng bộ ${nextItem.label} (khóa đã mã hóa).`, "ok")
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Lưu cấu hình đồng bộ thất bại.", "err")
    } finally {
      setSaving(false)
    }
  }

  const handleSyncNow = async () => {
    if (!activeConn?.id || !transport.syncBankConnectionNow) {
      onToast("Hãy lưu cấu hình kết nối trước khi đồng bộ.", "warn")
      return
    }
    setSyncing(true)
    try {
      const res = await transport.syncBankConnectionNow(workspaceId, activeConn.id)
      onToast(
        `Đồng bộ ${activeConn.label}: nhận ${res.fetched}, thêm ${res.inserted}, trùng ${res.skippedDuplicates}, khóa sổ ${res.skippedLocked}, tự khớp ${res.autoMatched}.`,
        "ok"
      )
      onSynced()
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Đồng bộ ngân hàng thất bại.", "err")
    } finally {
      setSyncing(false)
    }
  }

  return (
    <div className="rounded-[12px] border border-[var(--line)] bg-[var(--panel)] px-3.5 py-2.5 shrink-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex items-center gap-2 text-[12px] font-semibold text-[var(--text)]"
        >
          <Landmark size={13.5} className="text-[var(--cyan)]" />
          <span>Đồng bộ sao kê trực tiếp (SePay / Casso / PayOS)</span>
          {activeConn?.enabled && <span className="tag tag-ok">Đang bật</span>}
          {open ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
        </button>
        {activeConn?.lastSyncAt && (
          <span className="text-[11px] text-[var(--muted)] tnum">
            Lần gần nhất: {new Date(activeConn.lastSyncAt).toLocaleString("vi-VN")}
          </span>
        )}
      </div>

      {open && (
        <div className="mt-3 pt-3 border-t border-[var(--line)] space-y-2.5 text-[12px]">
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
            <label className="space-y-1">
              <span className="text-[10.5px] text-[var(--muted)]">Nhà cung cấp</span>
              <select
                value={selectedProvider}
                onChange={(e) => setSelectedProvider(e.target.value as BankSyncProvider)}
                className="w-full h-8 px-2.5 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
              >
                {PROVIDERS.map((p) => (
                  <option key={p.id} value={p.id} className="bg-[var(--panel-solid)]">
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-[10.5px] text-[var(--muted)]">Số tài khoản</span>
              <input
                value={accountNumber}
                onChange={(e) => setAccountNumber(e.target.value)}
                placeholder="VD: 0123456789"
                className="w-full h-8 px-2.5 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] font-mono text-[12px]"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[10.5px] text-[var(--muted)]">Ngân hàng</span>
              <input
                value={bankCode}
                onChange={(e) => setBankCode(e.target.value.toUpperCase())}
                placeholder="VCB"
                className="w-full h-8 px-2.5 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] font-mono text-[12px]"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[10.5px] text-[var(--muted)]">Ngưỡng tự khớp</span>
              <input
                type="number"
                min={0.5}
                max={1}
                step={0.05}
                value={autoMatchThreshold}
                onChange={(e) => setAutoMatchThreshold(Number(e.target.value))}
                className="w-full h-8 px-2.5 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] tnum text-[12px]"
              />
            </label>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <label className="space-y-1">
              <span className="text-[10.5px] text-[var(--muted)]">API Key (dùng khi kéo sao kê chủ động)</span>
              <input
                type="password"
                autoComplete="off"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="Dán API Key hoặc giữ ••••••••"
                className="w-full h-8 px-2.5 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] font-mono text-[11.5px]"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[10.5px] text-[var(--muted)]">
                {PROVIDERS.find((p) => p.id === selectedProvider)?.secretHint}
              </span>
              <input
                type="password"
                autoComplete="off"
                value={webhookSecret}
                onChange={(e) => setWebhookSecret(e.target.value)}
                placeholder="Bắt buộc để nhận Webhook an toàn"
                className="w-full h-8 px-2.5 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] font-mono text-[11.5px]"
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex items-center gap-2 min-w-0 max-w-full">
              <span className="text-[10.5px] text-[var(--muted)] whitespace-nowrap">Webhook URL:</span>
              <code className="px-2 py-1 rounded bg-[var(--raised)] border border-[var(--line)] text-[11px] truncate max-w-[340px]">
                {webhookDisplay}
              </code>
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard?.writeText(webhookDisplay).then(
                    () => onToast("Đã sao chép Webhook URL.", "ok"),
                    () => onToast("Không sao chép được URL.", "warn")
                  )
                }}
                className="gb h-7 px-2"
                title="Sao chép Webhook URL"
              >
                <Copy size={12} />
              </button>
            </div>

            <div className="flex items-center gap-2">
              <label className="inline-flex items-center gap-1.5 text-[11.5px] cursor-pointer">
                <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
                <span>Kích hoạt</span>
              </label>
              <button type="button" onClick={() => void handleSave()} disabled={saving} className="pb h-8">
                <Save size={12.5} />
                <span>Lưu</span>
              </button>
              <button type="button" onClick={() => void handleSyncNow()} disabled={syncing || !activeConn} className="gb h-8">
                <RefreshCw size={12.5} className={syncing ? "animate-spin" : ""} />
                <span>Đồng bộ ngay</span>
              </button>
            </div>
          </div>
          {activeConn?.lastError && (
            <div className="text-[11px] text-[var(--rose)]">Lỗi gần nhất: {activeConn.lastError}</div>
          )}
        </div>
      )}
    </div>
  )
}

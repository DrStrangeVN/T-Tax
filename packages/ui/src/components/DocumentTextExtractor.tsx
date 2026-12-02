import React, { useEffect, useRef, useState } from "react"
import { useTransport, fileToPayload } from "../transport/client.js"

export function DocumentTextExtractor({ workspaceId, onToast }: { workspaceId: string; onToast: (message: string, tone?: "ok" | "warn" | "err") => void }) {
  const transport = useTransport()
  const [result, setResult] = useState<{ text: string; markdown: string; filename: string; source: string } | null>(null)
  const [format, setFormat] = useState<"text" | "markdown">("markdown")
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState("")
  const activeJob = useRef<string | null>(null)
  useEffect(() => () => { const id = activeJob.current; activeJob.current = null; if (id) void transport.cancelDocumentExtraction?.(id).catch(() => {}) }, [transport, workspaceId])
  const content = result ? (format === "markdown" ? result.markdown : result.text) : ""
  const run = async (file?: File) => {
    if (!file) return
    const id = crypto.randomUUID()
    activeJob.current = id
    setBusy(true)
    setResult(null)
    try {
      setProgress("Đang nạp tài liệu...")
      const payload = await fileToPayload(file)
      if (activeJob.current !== id) return
      const ingested = await transport.ingestFiles(workspaceId, [payload])
      let fileId = ingested.createdFiles[0]?.id
      if (!fileId) {
        const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer())
        const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
        fileId = (await transport.listFiles(workspaceId)).find((row) => row.sha256 === hash)?.id
      }
      if (!fileId) throw new Error("Không tìm thấy tài liệu vừa nạp.")
      if (activeJob.current !== id) return
      setProgress("Đang đọc lớp chữ PDF; OCR qua nhà cung cấp AI khi cần...")
      const extracted = await transport.extractDocumentText(workspaceId, String(fileId), { format }, id)
      if (activeJob.current !== id) return
      setResult(extracted)
      onToast("Đã trích xuất văn bản. Kiểm tra nội dung trước khi sử dụng.", "ok")
    } catch (error) {
      if (activeJob.current === id) onToast(error instanceof Error ? error.message : "Lỗi trích xuất tài liệu", "err")
    } finally {
      if (activeJob.current === id) { activeJob.current = null; setBusy(false); setProgress("") }
    }
  }
  const download = () => {
    if (!result) return
    const url = URL.createObjectURL(new Blob([content], { type: `${format === "markdown" ? "text/markdown" : "text/plain"};charset=utf-8` }))
    const anchor = document.createElement("a")
    anchor.href = url
    anchor.download = `${result.filename.replace(/\.[^.]+$/, "")}.${format === "markdown" ? "md" : "txt"}`
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return <details className="m-3 rounded-xl border border-[var(--line)] bg-[var(--panel)] p-3 text-[12px]">
    <summary className="cursor-pointer font-semibold">PDF / Ảnh → Văn bản / Markdown</summary>
    <div className="mt-3 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <label className={`pb cursor-pointer ${busy ? "opacity-50" : ""}`}>Chọn PDF / Ảnh<input aria-label="Chọn tài liệu trích xuất" disabled={busy} type="file" accept=".pdf,.png,.jpg,.jpeg,.webp" className="hidden" onChange={(event) => { void run(event.target.files?.[0]); event.target.value = "" }} /></label>
        <select aria-label="Định dạng văn bản" value={format} onChange={(event) => setFormat(event.target.value as "text" | "markdown")} className="h-8 rounded bg-[var(--raised)] border border-[var(--line)] px-2"><option value="markdown">Markdown (.md)</option><option value="text">Văn bản (.txt)</option></select>
        {busy && <><span role="status" className="text-[var(--muted)]">{progress}</span><button className="gb" onClick={() => { const id = activeJob.current; activeJob.current = null; setBusy(false); setProgress(""); if (id) void transport.cancelDocumentExtraction?.(id).catch((error) => onToast(String(error), "err")) }}>Hủy trích xuất</button></>}
        {result && <><button type="button" className="gb" onClick={async () => { try { await navigator.clipboard.writeText(content); onToast("Đã sao chép văn bản.", "ok") } catch { onToast("Trình duyệt chưa cho phép clipboard; dùng tải tệp.", "warn") } }}>Sao chép</button><button type="button" className="gb" onClick={download}>Tải .{format === "markdown" ? "md" : "txt"}</button><span className="text-[var(--muted)]">{result.filename} · {result.source === "pdf" ? "Lớp chữ PDF" : "OCR AI"}</span></>}
      </div>
      {result && <textarea aria-label="Nội dung trích xuất" readOnly value={content} rows={12} className="w-full p-3 rounded border border-[var(--line)] bg-[var(--raised)] text-[var(--text)] font-mono resize-y" />}
    </div>
  </details>
}

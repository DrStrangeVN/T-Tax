import React, { useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import { TransportProvider, TTaxApp, createHttpTransport } from "@t-tax/ui"
import "./index.css"

const transport = createHttpTransport("/api")
function WebApp() {
  const [ready, setReady] = useState(false)
  const [checking, setChecking] = useState(true)
  const [token, setToken] = useState("")
  const [error, setError] = useState("")
  const check = async () => {
    try {
      const response = await fetch("/api/auth", { credentials: "same-origin", cache: "no-store" })
      if (!response.ok) throw new Error("Không kết nối được máy chủ T-Tax.")
      const status = await response.json()
      setReady(status.authenticated)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Lỗi kết nối")
    } finally { setChecking(false) }
  }
  useEffect(() => { void check() }, [])
  useEffect(() => {
    const expired = () => { setReady(false); setError("Phiên truy cập đã hết hạn. Nhập lại token máy chủ.") }
    window.addEventListener("ttax:auth-required", expired)
    return () => window.removeEventListener("ttax:auth-required", expired)
  }, [])
  if (ready) return <TransportProvider transport={transport}><TTaxApp /></TransportProvider>
  return <main className="min-h-screen grid place-items-center bg-[#0C0E14] text-[#F3F5F9] p-6">
    <form className="w-full max-w-sm space-y-4" onSubmit={async (event) => {
      event.preventDefault()
      setChecking(true)
      setError("")
      try {
        const response = await fetch("/api/auth", { method: "POST", credentials: "same-origin", headers: { Authorization: `Bearer ${token}` } })
        if (!response.ok) throw new Error("Token truy cập không hợp lệ.")
        setToken("")
        await check()
      } catch (err) { setError(err instanceof Error ? err.message : "Lỗi đăng nhập"); setChecking(false) }
    }}>
      <h1 className="text-xl font-semibold">T-Tax Web</h1>
      <p className="text-sm text-slate-300">Nhập token truy cập do quản trị máy chủ cung cấp. Phiên đăng nhập có hiệu lực 12 giờ.</p>
      <label className="block text-sm">Token truy cập<input autoFocus required type="password" autoComplete="off" value={token} onChange={(event) => setToken(event.target.value)} className="block w-full mt-2 p-3 rounded border border-slate-500 bg-slate-900" /></label>
      {error && <p role="alert" className="text-sm text-rose-300">{error}</p>}
      <button disabled={checking || !token} type="submit" className="w-full rounded p-3 bg-cyan-700 font-semibold disabled:opacity-50">{checking ? "Đang kiểm tra..." : "Mở không gian kế toán"}</button>
    </form>
  </main>
}
createRoot(document.getElementById("root")!).render(<WebApp />)

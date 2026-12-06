import { test, expect } from "@playwright/test"
import { spawn } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createServer } from "node:net"

async function unusedPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const port = (server.address() as { port: number }).port
  await new Promise<void>((done) => server.close(() => done()))
  return port
}

function textPdf(): Buffer {
  const stream = "BT /F1 18 Tf 50 750 Td (T-Tax document text 00004321 Total 12960000 VND) Tj ET"
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>", `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
  let content = "%PDF-1.4\n"
  const offsets = [0]
  for (const [index, object] of objects.entries()) { offsets.push(Buffer.byteLength(content)); content += `${index + 1} 0 obj\n${object}\nendobj\n` }
  const xref = Buffer.byteLength(content)
  content += `xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n `).join("\n")}\ntrailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`
  return Buffer.from(content)
}

test("Web: protected API, token session, exports, responsive accounting pages and no renderer errors", async ({ page, request }) => {
  const dataDir = mkdtempSync(join(tmpdir(), "ttax-web-e2e-"))
  const port = await unusedPort()
  const base = `http://localhost:${port}`
  const server = spawn(process.execPath, [resolve("apps/web/dist/server.js")], {
    env: { ...process.env, PORT: String(port), TTAX_USER_DATA_DIR: dataDir, TTAX_DATA_DIR: dataDir, TTAX_WEB_TOKEN: "e2e-temporary-token" },
    stdio: ["ignore", "pipe", "pipe"]
  })
  let serverLog = ""
  server.stdout?.on("data", (chunk) => { serverLog += String(chunk) })
  server.stderr?.on("data", (chunk) => { serverLog += String(chunk) })
  try {
    await expect.poll(async () => { try { if (server.exitCode !== null) throw new Error(`Web exited: ${serverLog}`); return (await request.get(`${base}/api/health`)).status() } catch { return 0 } }, { timeout: 20000, message: "Web server must start using a temporary DB" }).toBe(200)
    const denied = await request.post(`${base}/api/rpc`, { data: { method: "listWorkspaces" } })
    expect(denied.status()).toBe(401)
    await page.goto(base)
    await page.getByLabel("Token truy cập").fill("wrong")
    await page.getByRole("button", { name: "Mở không gian kế toán" }).click()
    await expect(page.getByRole("alert")).toContainText("không hợp lệ")
    await page.getByLabel("Token truy cập").fill("e2e-temporary-token")
    await page.getByRole("button", { name: "Mở không gian kế toán" }).click()
    await expect(page.locator(".ttax-shell")).toBeVisible()
    const cookies = await page.context().cookies()
    expect(cookies.find((c) => c.name === "ttax_session")?.httpOnly).toBe(true)
    const errors: string[] = []
    page.on("pageerror", (e) => errors.push(e.message))
    const workspaces = await page.evaluate(async () => (await fetch("/api/rpc", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ method: "listWorkspaces" }) })).json())
    const ws = workspaces[0].id as string
    const result = await page.evaluate(async (wsId) => {
      const response = await fetch("/api/export-custom", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "ledger", workspaceId: wsId, accountCode: "1111" }) })
      const bctcRes = await fetch("/api/export-custom", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "financial_statements", workspaceId: wsId }) })
      const s07Res = await fetch("/api/export-custom", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "cash_s07", workspaceId: wsId }) })
      const s08Res = await fetch("/api/export-custom", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "bank_s08", workspaceId: wsId }) })
      const xmlRes = await fetch("/api/export-custom", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "vat01_xml", workspaceId: wsId, ct37AdjustDecreaseVnd: 100000 }) })
      const xmlText = await xmlRes.text()
      const citXmlRes = await fetch("/api/export-custom", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "cit03_xml", workspaceId: wsId }) })
      const citXmlText = await citXmlRes.text()
      const citXlsxRes = await fetch("/api/export-custom", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "cit03_excel", workspaceId: wsId }) })
      const hkdXmlRes = await fetch("/api/export-custom", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "hkd01_xml", workspaceId: wsId }) })
      const hkdXmlText = await hkdXmlRes.text()
      return {
        status: response.status,
        size: (await response.arrayBuffer()).byteLength,
        bctcStatus: bctcRes.status,
        bctcSize: (await bctcRes.arrayBuffer()).byteLength,
        s07Status: s07Res.status,
        s07Size: (await s07Res.arrayBuffer()).byteLength,
        s08Status: s08Res.status,
        s08Size: (await s08Res.arrayBuffer()).byteLength,
        xmlStatus: xmlRes.status,
        xmlHasHeader: xmlText.includes("<HSoThueDTu"),
        xmlHasBounds: xmlText.includes("<kyKKhaiTuNgay>") && xmlText.includes("<kyKKhaiDenNgay>") && xmlText.includes("<ct37>100000</ct37>"),
        citXmlStatus: citXmlRes.status,
        citXmlValid: citXmlText.includes("<maTKhai>892</maTKhai>"),
        citXlsxStatus: citXlsxRes.status,
        citXlsxSize: (await citXlsxRes.arrayBuffer()).byteLength,
        hkdXmlStatus: hkdXmlRes.status,
        hkdXmlValid: hkdXmlText.includes("<maTKhai>473</maTKhai>")
      }
    }, ws)
    expect(result.status).toBe(200)
    expect(result.size).toBeGreaterThan(1000)
    expect(result.bctcStatus).toBe(200)
    expect(result.bctcSize).toBeGreaterThan(1000)
    expect(result.s07Status).toBe(200)
    expect(result.s07Size).toBeGreaterThan(1000)
    expect(result.s08Status).toBe(200)
    expect(result.s08Size).toBeGreaterThan(1000)
    expect(result.xmlStatus).toBe(200)
    expect(result.xmlHasHeader).toBe(true)
    expect(result.xmlHasBounds).toBe(true)
    expect(result.citXmlStatus).toBe(200)
    expect(result.citXmlValid).toBe(true)
    expect(result.citXlsxStatus).toBe(200)
    expect(result.citXlsxSize).toBeGreaterThan(1000)
    expect(result.hkdXmlStatus).toBe(200)
    expect(result.hkdXmlValid).toBe(true)
    await page.locator('[data-nav="converter"]').click()
    await page.locator("summary").filter({ hasText: "PDF / Ảnh" }).click()
    const input = page.getByLabel("Chọn tài liệu trích xuất")
    const document = textPdf()
    await input.setInputFiles({ name: "text-original.pdf", mimeType: "application/pdf", buffer: document })
    await expect(page.getByLabel("Nội dung trích xuất")).toHaveValue(/00004321.*12960000/)
    await input.setInputFiles({ name: "same-document-renamed.pdf", mimeType: "application/pdf", buffer: document })
    await expect(page.getByLabel("Nội dung trích xuất")).toHaveValue(/00004321.*12960000/)
    const download = page.waitForEvent("download")
    await page.getByRole("button", { name: "Tải .md" }).click()
    expect((await download).suggestedFilename()).toBe("text-original.md")
    const shotDir = process.env.TTAX_SHOT_DIR
    const contrast: Array<{ theme: string; ratio: number }> = []
    const checkNavContrast = async (theme: string) => {
      const ratio = () => page.locator('[data-nav="transactions"]').evaluate((nav) => {
        const rgb = (value: string) => (value.match(/[\d.]+/g) || []).map(Number)
        const fg = rgb(getComputedStyle(nav).color)
        const layer = rgb(getComputedStyle(document.querySelector(".side")!).backgroundColor)
        const wall = rgb(getComputedStyle(document.querySelector(".lg-wallpaper")!).backgroundColor)
        const alpha = layer[3] ?? 1
        const bg = layer.slice(0, 3).map((value, index) => value * alpha + wall[index]! * (1 - alpha))
        const luminance = (values: number[]) => values.slice(0, 3).map((value) => { const s = value / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 }).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index]!, 0)
        const a = luminance(fg); const b = luminance(bg)
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
      })
      await expect.poll(ratio).toBeGreaterThanOrEqual(4.5)
      contrast.push({ theme, ratio: await ratio() })
    }
    if (shotDir) mkdirSync(shotDir, { recursive: true })
    for (const viewport of [{ width: 1280, height: 800 }, { width: 1440, height: 900 }]) {
      await page.setViewportSize(viewport)
      for (const nav of ["dashboard", "unsorted", "transactions", "accounting", "counterparties", "converter"]) {
        await page.locator(`[data-nav="${nav}"]`).click()
        await expect(page.locator("main")).toBeVisible()
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
      }
      await page.locator('[data-nav="dashboard"]').click()
      await checkNavContrast(`dark-${viewport.width}`)
      if (shotDir) await page.screenshot({ path: join(shotDir, `web-dark-${viewport.width}.png`) })
      await page.locator('[title="Đổi Sáng / Tối"]').click()
      await expect(page.locator("body")).toHaveClass(/light/)
      await checkNavContrast(`light-${viewport.width}`)
      if (shotDir) await page.screenshot({ path: join(shotDir, `web-light-${viewport.width}.png`) })
      await page.locator('[title="Đổi Sáng / Tối"]').click()
    }
    await page.locator('[data-nav="settings"]').click()
    await page.getByRole("button", { name: "Liquid Glass", exact: true }).click()
    await page.getByRole("button", { name: "Trong", exact: true }).click()
    await expect(page.locator("body")).toHaveClass(/glass-clear/)
    await page.locator('[data-nav="dashboard"]').click()
    await checkNavContrast("clear-dark")
    if (shotDir) await page.screenshot({ path: join(shotDir, "web-clear-dark.png") })
    await page.locator('[title="Đổi Sáng / Tối"]').click()
    await checkNavContrast("clear-light")
    if (shotDir) {
      await page.screenshot({ path: join(shotDir, "web-clear-light.png") })
      writeFileSync(join(shotDir, "navigation-contrast.json"), JSON.stringify(contrast, null, 2))
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
    expect(errors).toEqual([])
  } finally {
    if (test.info().status !== test.info().expectedStatus && serverLog) await test.info().attach("web-server.log", { body: serverLog, contentType: "text/plain" })
    server.kill("SIGTERM")
    await new Promise<void>((done) => { if (server.exitCode !== null) done(); else server.once("exit", () => done()) })
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

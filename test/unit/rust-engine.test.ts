// language: TypeScript, file: test/unit/rust-engine.test.ts, runtime: Node.js 24 / Vitest, target: T-Tax v0.4.0
import { describe, expect, it } from "vitest"
import { createHash } from "node:crypto"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { performance } from "node:perf_hooks"
import ExcelJS from "exceljs"

const coreRequire = createRequire(resolve("packages/core/package.json"))
const JSZip = coreRequire("jszip") as typeof import("jszip")
const sharp = coreRequire("sharp") as typeof import("sharp")
import {
  batchExtractTT78Xml,
  computeReceiptDhash,
  dhashHammingDistance,
  exportHtkkExcelBuffer,
  extractTT78Xml,
  getRustEngineStatus,
  inspectAndRenderPdf,
  renderNativeInvoicePdf,
  tryBuildZipWithManifestRs,
  tryExportStructuredXlsxRs,
  tryNormalizeImageRs
} from "@t-tax/core"

function makeTt78Xml(opts: {
  number: string
  symbol?: string
  date?: string
  sellerName?: string
  sellerMst?: string
  currency?: string
  fxRate?: number
  preTax?: number
  discount?: number
  vatRate?: string
  vat?: number
  total?: number
  multiRate?: boolean
}): string {
  const cur = opts.currency ?? "VND"
  const rate = opts.fxRate ?? 1
  const preTax = opts.preTax ?? 10_000_000
  const discount = opts.discount ?? 0
  const vatRate = opts.vatRate ?? "8%"
  const vat = opts.vat ?? Math.round(preTax * 0.08)
  const total = opts.total ?? preTax + vat - discount
  const sellerName = opts.sellerName ?? "CÔNG TY TNHH ĐẦU TƯ &amp; PHÁT TRIỂN PHƯƠNG ĐÔNG"
  const sellerMst = opts.sellerMst ?? "0101234567"
  const extraLine = opts.multiRate
    ? `<inv:HHDVu><inv:TChat>1</inv:TChat><inv:STT>2</inv:STT><inv:THHDVu>Dịch vụ bảo trì</inv:THHDVu><inv:DVTinh>Tháng</inv:DVTinh><inv:SLuong>1</inv:SLuong><inv:DGia>2000000</inv:DGia><inv:ThTien>2000000</inv:ThTien><inv:TSuat>10%</inv:TSuat></inv:HHDVu>`
    : ""
  const extraVat = opts.multiRate
    ? `<inv:LTSuat><inv:TSuat>10%</inv:TSuat><inv:ThTien>2000000</inv:ThTien><inv:TThue>200000</inv:TThue></inv:LTSuat>`
    : ""

  return `<?xml version="1.0" encoding="UTF-8"?>
<inv:HDon xmlns:inv="http://hoadondientu.gdt.gov.vn/schema">
  <inv:DLieu>
    <inv:DLHDon Id="InvoiceData">
      <inv:TTChung>
        <inv:PBan>2.1.0</inv:PBan>
        <inv:THDon>HÓA ĐƠN GIÁ TRỊ GIA TĂNG</inv:THDon>
        <inv:KHMSHDon>1</inv:KHMSHDon>
        <inv:KHHDon>${opts.symbol ?? "C26TAA"}</inv:KHHDon>
        <inv:SHDon>${opts.number}</inv:SHDon>
        <inv:NLap>${opts.date ?? "2026-06-15"}</inv:NLap>
        <inv:DVTTe>${cur}</inv:DVTTe>
        <inv:TGia>${rate}</inv:TGia>
        <inv:HTTToan>Chuyển khoản</inv:HTTToan>
      </inv:TTChung>
      <inv:NDHDon>
        <inv:NBan>
          <inv:Ten>${sellerName}</inv:Ten>
          <inv:MST>${sellerMst}</inv:MST>
          <inv:DChi>Số 18 Nguyễn Trãi, Đống Đa, Hà Nội</inv:DChi>
        </inv:NBan>
        <inv:NMua>
          <inv:Ten>CÔNG TY CỔ PHẦN KIỂM THỬ T-TAX</inv:Ten>
          <inv:MST>0312345678</inv:MST>
          <inv:DChi>Quận 1, TP. Hồ Chí Minh</inv:DChi>
        </inv:NMua>
        <inv:DSHHDVu>
          <inv:HHDVu>
            <inv:TChat>1</inv:TChat>
            <inv:STT>1</inv:STT>
            <inv:THHDVu>Thuế giá trị gia tăng — Ước tính dịch vụ phần mềm</inv:THHDVu>
            <inv:DVTinh>Gói</inv:DVTinh>
            <inv:SLuong>1</inv:SLuong>
            <inv:DGia>${preTax}</inv:DGia>
            <inv:ThTien>${preTax}</inv:ThTien>
            <inv:TSuat>${vatRate}</inv:TSuat>
          </inv:HHDVu>
          ${extraLine}
        </inv:DSHHDVu>
        <inv:TToan>
          <inv:THTTLTSuat>
            <inv:LTSuat>
              <inv:TSuat>${vatRate}</inv:TSuat>
              <inv:ThTien>${preTax}</inv:ThTien>
              <inv:TThue>${vat}</inv:TThue>
            </inv:LTSuat>
            ${extraVat}
          </inv:THTTLTSuat>
          <inv:TgTCThue>${opts.multiRate ? preTax + 2_000_000 : preTax}</inv:TgTCThue>
          <inv:TTCKTMai>${discount}</inv:TTCKTMai>
          <inv:TgTThue>${opts.multiRate ? vat + 200_000 : vat}</inv:TgTThue>
          <inv:TgTTTBSo>${opts.multiRate ? total + 2_200_000 : total}</inv:TgTTTBSo>
          <inv:TgTTTBChu>Mười triệu tám trăm nghìn đồng</inv:TgTTTBChu>
        </inv:TToan>
      </inv:NDHDon>
    </inv:DLHDon>
  </inv:DLieu>
  <inv:MCCQT>00AABBCCDDEEFF112233445566778899</inv:MCCQT>
</inv:HDon>`
}

describe("@t-tax/engine-rs native acceleration & parity", () => {
  it("loads native Rust addon with all 5 engines enabled", () => {
    const status = getRustEngineStatus()
    expect(status.loaded).toBe(true)
    expect(status.error).toBeNull()
    expect(status.version).toBe("0.4.0")
    expect(status.features.length).toBeGreaterThanOrEqual(5)
    console.log(`[engine-rs] Loaded ${status.name} v${status.version} (${status.filename}) features=${status.features.join(",")}`)
  })

  it("matches JS extractTT78Xml on normal, discount, multi-rate, negative, and FX invoices", () => {
    const fixtures = [
      makeTt78Xml({ number: "00000001" }),
      makeTt78Xml({ number: "00000002", preTax: 15_000_000, discount: 500_000, vat: 1_200_000, total: 15_700_000 }),
      makeTt78Xml({ number: "00000003", preTax: 5_000_000, vat: 400_000, total: 5_400_000, multiRate: true }),
      makeTt78Xml({ number: "00000004", preTax: -1_000_000, vat: -80_000, total: -1_080_000 }),
      makeTt78Xml({ number: "00000005", currency: "USD", fxRate: 25450, preTax: 1000, vat: 80, total: 1080 })
    ]

    const rustResults = batchExtractTT78Xml(fixtures)
    const jsResults = fixtures.map((x) => extractTT78Xml(x))

    expect(rustResults).toHaveLength(fixtures.length)
    for (let i = 0; i < fixtures.length; i++) {
      const res = rustResults[i]!
      expect(res.ok).toBe(true)
      expect(res.engine).toBe("rust")
      const r = res.parsed!
      const j = jsResults[i]!
      expect(r.invoiceNumber).toBe(j.invoiceNumber)
      expect(r.symbol).toBe(j.symbol)
      expect(r.seller.taxCode).toBe(j.seller.taxCode)
      expect(r.buyer.taxCode).toBe(j.buyer.taxCode)
      expect(r.currencyCode).toBe(j.currencyCode)
      expect(r.exchangeRate).toBe(j.exchangeRate)
      expect(r.totals.totalBeforeVat).toBe(j.totals.totalBeforeVat)
      expect(r.totals.totalDiscount).toBe(j.totals.totalDiscount)
      expect(r.totals.totalVat).toBe(j.totals.totalVat)
      expect(r.totals.totalPayable).toBe(j.totals.totalPayable)
      expect(r.items.length).toBe(j.items.length)
    }
  })

  it("exports structured XLSX via Rust preserving leading-zero MST, formulas, and merges", async () => {
    const buf = tryExportStructuredXlsxRs({
      sheets: [
        {
          name: "BangKe",
          columnWidths: [20, 20, 18],
          merges: [{ firstRow: 0, firstCol: 0, lastRow: 0, lastCol: 2, value: "BẢNG KÊ KIỂM THỬ RUST", style: { bold: true, align: "center" } }],
          rows: [
            { height: 22, cells: [{ kind: "blank" }, { kind: "blank" }, { kind: "blank" }] },
            {
              cells: [
                { kind: "text", valueStr: "MST", style: { bold: true } },
                { kind: "text", valueStr: "Tên", style: { bold: true } },
                { kind: "text", valueStr: "Số tiền", style: { bold: true } }
              ]
            },
            {
              cells: [
                { kind: "text", valueStr: "0101234567", style: { numFmt: "@" } },
                { kind: "text", valueStr: "Phương Đông" },
                { kind: "number", valueNum: 15_000_000, style: { numFmt: "#,##0" } }
              ]
            },
            {
              cells: [
                { kind: "text", valueStr: "0312345678", style: { numFmt: "@" } },
                { kind: "text", valueStr: "T-Tax" },
                { kind: "number", valueNum: 5_000_000, style: { numFmt: "#,##0" } }
              ]
            },
            {
              cells: [
                { kind: "text", valueStr: "TỔNG", style: { bold: true } },
                { kind: "blank" },
                { kind: "formula", valueStr: "SUM(C3:C4)", style: { bold: true, numFmt: "#,##0" } }
              ]
            }
          ]
        }
      ]
    })
    expect(buf).not.toBeNull()
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(buf! as unknown as ExcelJS.Buffer)
    const ws = wb.getWorksheet("BangKe")!
    expect(ws.getCell("A1").value).toBe("BẢNG KÊ KIỂM THỬ RUST")
    expect(ws.getCell("A3").value).toBe("0101234567")
    expect(ws.getCell("A4").value).toBe("0312345678")
    expect(ws.getCell("C3").value).toBe(15_000_000)
    const formulaCell = ws.getCell("C5").value as { formula?: string }
    expect(formulaCell.formula).toBe("SUM(C3:C4)")
    expect(ws.hasMerges).toBe(true)
  })

  it("renders native Vietnamese PDF via krilla and recovers accented text with pdfjs-dist", async () => {
    const parsed = extractTT78Xml(makeTt78Xml({ number: "00009999" }))
    const pdfBuf = renderNativeInvoicePdf(parsed, {
      status: "unverified_ca",
      signerCn: "CÔNG TY TNHH ĐẦU TƯ & PHÁT TRIỂN PHƯƠNG ĐÔNG",
      warnings: ["Chứng thư tự ký test"]
    })
    expect(pdfBuf).not.toBeNull()
    expect(pdfBuf!.subarray(0, 5).toString("ascii")).toBe("%PDF-")

    const inspected = await inspectAndRenderPdf(pdfBuf!, { maxPages: 2, renderImages: false })
    expect(inspected.pageCount).toBeGreaterThanOrEqual(1)
    const text = inspected.extractedText.normalize("NFC")
    expect(text).toContain("PHƯƠNG ĐÔNG")
    expect(text).toContain("Thuế giá trị gia tăng")
    expect(text).toContain("Ước tính")
    expect(text).toContain("0101234567")
    expect(text).toContain("00009999")
  })

  it("normalizes receipt image and computes stable dHash for near-duplicate detection", async () => {
    const basePng = await sharp({
      create: { width: 400, height: 300, channels: 4, background: { r: 245, g: 245, b: 245, alpha: 1 } }
    })
      .composite([
        {
          input: await sharp({
            create: { width: 120, height: 180, channels: 4, background: { r: 25, g: 30, b: 40, alpha: 1 } }
          })
            .png()
            .toBuffer(),
          top: 40,
          left: 30
        }
      ])
      .png()
      .toBuffer()

    const resizedPng = await sharp(basePng).resize(280, 210).jpeg({ quality: 82 }).toBuffer()
    const distinctPng = await sharp({
      create: { width: 400, height: 300, channels: 4, background: { r: 20, g: 20, b: 20, alpha: 1 } }
    })
      .composite([
        {
          input: await sharp({
            create: { width: 180, height: 100, channels: 4, background: { r: 240, g: 240, b: 240, alpha: 1 } }
          })
            .png()
            .toBuffer(),
          top: 150,
          left: 190
        }
      ])
      .png()
      .toBuffer()

    const norm = tryNormalizeImageRs(basePng, { maxDimension: 300, format: "jpeg", quality: 85 })
    expect(norm).not.toBeNull()
    expect(norm!.width).toBeLessThanOrEqual(300)
    expect(norm!.mediaType).toBe("image/jpeg")

    const h1 = computeReceiptDhash(basePng)
    const h2 = computeReceiptDhash(resizedPng)
    const h3 = computeReceiptDhash(distinctPng)
    expect(h1).not.toBeNull()
    expect(h2).not.toBeNull()
    expect(h3).not.toBeNull()
    expect(h1!.dhashHex).toMatch(/^[0-9a-f]{16}$/)
    expect(dhashHammingDistance(h1!.dhashHex, h2!.dhashHex)).toBeLessThanOrEqual(6)
    expect(dhashHammingDistance(h1!.dhashHex, h3!.dhashHex)).toBeGreaterThan(6)
  })

  it("builds ZIP with SHA256SUMS.txt manifest and rejects path traversal entries", async () => {
    expect(() =>
      tryBuildZipWithManifestRs([{ path: "../evil.txt", data: Buffer.from("nope") }])
    ).toThrow()

    const fileA = Buffer.from("Hoá đơn A - T-Tax 0.4.0", "utf8")
    const fileB = Buffer.from("Bảng kê B", "utf8")
    const res = tryBuildZipWithManifestRs([
      { path: "docs/a.txt", data: fileA },
      { path: "docs/b.txt", data: fileB }
    ])
    expect(res).not.toBeNull()
    const expectedShaA = createHash("sha256").update(fileA).digest("hex")
    expect(res!.manifestText).toContain(`${expectedShaA}  docs/a.txt`)

    const zip = await JSZip.loadAsync(res!.zipBuffer)
    expect(zip.file("docs/a.txt")).not.toBeNull()
    expect(zip.file("docs/b.txt")).not.toBeNull()
    expect(zip.file("SHA256SUMS.txt")).not.toBeNull()
  })

  it("benchmarks 500 TT78 XML batch parse and 5,000-row XLSX export", async () => {
    const xmlBatch = Array.from({ length: 500 }, (_, i) =>
      makeTt78Xml({ number: String(i + 1).padStart(8, "0"), preTax: 1_000_000 + i * 1000 })
    )

    const t0JsXml = performance.now()
    const jsParsed = xmlBatch.map((x) => extractTT78Xml(x))
    const jsXmlMs = performance.now() - t0JsXml

    const t0RsXml = performance.now()
    const rsParsed = batchExtractTT78Xml(xmlBatch)
    const rsXmlMs = performance.now() - t0RsXml
    expect(rsParsed.length).toBe(jsParsed.length)
    expect(rsParsed.every((r) => r.ok && r.engine === "rust")).toBe(true)

    const rows = Array.from({ length: 5000 }, (_, i) => ({
      direction: "input" as const,
      templateCode: "1",
      symbol: "C26TAA",
      invoiceNumber: String(i + 1).padStart(8, "0"),
      issuedAt: "2026-06-15",
      merchant: `Công ty TNHH Đối tác ${i + 1}`,
      merchantTaxCode: "0101234567",
      name: `Hàng hóa dịch vụ số ${i + 1}`,
      preTaxAmount: 1_000_000 + i * 100,
      vatRate: "8%",
      vatAmount: Math.round((1_000_000 + i * 100) * 0.08),
      note: ""
    }))

    const t0RsXlsx = performance.now()
    const rsBuf = await exportHtkkExcelBuffer({
      workspaceName: "T-Tax Benchmark",
      workspaceTaxCode: "0312345678",
      periodLabel: "Q2/2026",
      direction: "input",
      rows
    })
    const rsXlsxMs = performance.now() - t0RsXlsx

    const t0JsXlsx = performance.now()
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet("JS")
    ws.addRow(["STT", "Ký hiệu", "Số HĐ", "Ngày", "Tên", "MST", "Hàng hóa", "Trước thuế", "Thuế suất", "VAT"])
    rows.forEach((r, idx) =>
      ws.addRow([idx + 1, r.symbol, r.invoiceNumber, r.issuedAt, r.merchant, r.merchantTaxCode, r.name, r.preTaxAmount, r.vatRate, r.vatAmount])
    )
    const jsBuf = Buffer.from(await wb.xlsx.writeBuffer())
    const jsXlsxMs = performance.now() - t0JsXlsx

    expect(rsBuf.byteLength).toBeGreaterThan(50_000)
    expect(jsBuf.byteLength).toBeGreaterThan(50_000)
    console.log(
      `[bench] 500 TT78 XML: Rust=${rsXmlMs.toFixed(1)}ms vs JS=${jsXmlMs.toFixed(1)}ms (${(jsXmlMs / Math.max(0.1, rsXmlMs)).toFixed(2)}x) | ` +
        `5000-row XLSX: Rust=${rsXlsxMs.toFixed(1)}ms vs ExcelJS=${jsXlsxMs.toFixed(1)}ms (${(jsXlsxMs / Math.max(0.1, rsXlsxMs)).toFixed(2)}x)`
    )
  })
})

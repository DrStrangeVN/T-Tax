import ExcelJS from "exceljs"
import JSZip from "jszip"
import { format as formatCsv } from "@fast-csv/format"
import type {
  AccountLedgerRow,
  CitDeclaration03Report,
  FinancialStatementsReport,
  GdtReconciliationReport,
  HkdDeclaration01CnkdReport,
  ParsedEInvoice,
  TrialBalanceRow,
  XmlSignatureVerification
} from "../types.js"

function escapeHtml(value: string | null | undefined): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}
import { safeAsciiFilename } from "./filename-ascii.js"
import { generateVietQrDataUrl } from "./vietqr.js"
import { tryExportStructuredXlsxRs, type XlsxCellStyle, type XlsxRowSpec } from "../native/engine-rs.js"

const RS_HEADER_STYLE: XlsxCellStyle = {
  bold: true,
  fontSize: 10,
  align: "center",
  valign: "middle",
  wrapText: true,
  bgHex: 0xf1f5f9,
  borderThin: true
}

const rsText = (value: string | null | undefined, numFmt?: string) => ({
  kind: "text" as const,
  valueStr: value ?? "",
  style: numFmt ? { numFmt } : undefined
})

const rsNum = (value: number, bold = false) => ({
  kind: "number" as const,
  valueNum: Number.isFinite(Number(value)) ? Number(value) : 0,
  style: { numFmt: "#,##0", bold }
})

export interface ExportInvoiceRow {
  id: string
  direction: "input" | "output"
  templateCode?: string | null
  symbol?: string | null
  invoiceNumber?: string | null
  issuedAt?: string | null
  merchant?: string | null
  merchantTaxCode?: string | null
  name?: string | null
  description?: string | null
  preTaxAmount: number
  vatRate?: string | null
  vatAmount: number
  totalAmount: number
  currencyCode?: string | null
  convertedTotalVnd?: number | null
  categoryCode?: string | null
  categoryName?: string | null
  projectCode?: string | null
  projectName?: string | null
  debitAccount?: string | null
  creditAccount?: string | null
  taxAccount?: string | null
  note?: string | null
  extra?: Record<string, unknown> | null
  attachments?: Array<{ filename: string; buffer: Buffer }>
}

function setTextCell(cell: ExcelJS.Cell, value: string | null | undefined) {
  cell.value = value ?? ""
  cell.numFmt = "@" // Strictly preserve leading zeros in MST & Invoice Number
}

function styleHeaderRow(row: ExcelJS.Row) {
  row.font = { bold: true, size: 10, name: "Arial" }
  row.alignment = { vertical: "middle", horizontal: "center", wrapText: true }
  row.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF1F5F9" } }
  row.eachCell((cell) => {
    cell.border = {
      top: { style: "thin" },
      left: { style: "thin" },
      bottom: { style: "thin" },
      right: { style: "thin" }
    }
  })
}

/**
 * Generates HTKK Purchase/Sales VAT Schedule Excel workbook (.xlsx)
 * Preserves leading zeros on Tax Code (MST) & Invoice Number.
 */
export async function exportHtkkExcelBuffer(params: {
  workspaceName: string
  workspaceTaxCode: string
  periodLabel: string
  direction: "input" | "output"
  rows: ExportInvoiceRow[]
}): Promise<Buffer> {
  const title = params.direction === "input" ? "Bang ke Mua vao" : "Bang ke Ban ra"
  const heading =
    params.direction === "input"
      ? `BẢNG KÊ HÓA ĐƠN, CHỨNG TỪ HÀNG HÓA, DỊCH VỤ MUA VÀO (${params.periodLabel})`
      : `BẢNG KÊ HÓA ĐƠN, CHỨNG TỪ HÀNG HÓA, DỊCH VỤ BÁN RA (${params.periodLabel})`
  const filtered = params.rows.filter((r) => r.direction === params.direction)
  const headers = [
    "STT",
    "Ký hiệu mẫu số",
    "Ký hiệu hóa đơn",
    "Số hóa đơn",
    "Ngày lập",
    params.direction === "input" ? "Tên người bán" : "Tên người mua",
    params.direction === "input" ? "MST người bán" : "MST người mua",
    "Mặt hàng / Diễn giải",
    "Doanh số chưa thuế",
    "Thuế suất",
    "Thuế GTGT",
    "Ghi chú"
  ]

  const rsRows: XlsxRowSpec[] = [
    { cells: [{ kind: "blank" as const }] },
    { cells: [{ kind: "blank" as const }] },
    { height: 24, cells: headers.map((h) => ({ kind: "text" as const, valueStr: h, style: RS_HEADER_STYLE })) },
    ...filtered.map((r, idx) => ({
      cells: [
        { kind: "number" as const, valueNum: idx + 1, style: { numFmt: "0" } },
        rsText(r.templateCode, "@"),
        rsText(r.symbol, "@"),
        rsText(r.invoiceNumber, "@"),
        rsText(r.issuedAt),
        rsText(r.merchant),
        rsText(r.merchantTaxCode, "@"),
        rsText(r.name ?? r.description),
        rsNum(r.preTaxAmount),
        rsText(r.vatRate),
        rsNum(r.vatAmount),
        rsText(r.note)
      ]
    }))
  ]
  if (filtered.length > 0) {
    const firstExcelRow = 4
    const lastExcelRow = firstExcelRow + filtered.length - 1
    rsRows.push({
      cells: [
        rsText(""),
        rsText(""),
        rsText(""),
        rsText(""),
        rsText(""),
        { kind: "text" as const, valueStr: "TỔNG CỘNG", style: { bold: true } },
        rsText(""),
        rsText(""),
        { kind: "formula" as const, valueStr: `SUM(I${firstExcelRow}:I${lastExcelRow})`, style: { bold: true, numFmt: "#,##0" } },
        rsText(""),
        { kind: "formula" as const, valueStr: `SUM(K${firstExcelRow}:K${lastExcelRow})`, style: { bold: true, numFmt: "#,##0" } },
        rsText("")
      ]
    })
  }
  const rsBuf = tryExportStructuredXlsxRs({
    sheets: [
      {
        name: title,
        columnWidths: [6, 12, 14, 14, 13, 32, 16, 34, 18, 11, 16, 22],
        merges: [
          { firstRow: 0, firstCol: 0, lastRow: 0, lastCol: 9, value: heading, style: { bold: true, fontSize: 13, align: "center" } },
          {
            firstRow: 1,
            firstCol: 0,
            lastRow: 1,
            lastCol: 9,
            value: `Người nộp thuế: ${params.workspaceName} — MST: ${params.workspaceTaxCode}`,
            style: { italic: true, fontSize: 10 }
          }
        ],
        rows: rsRows
      }
    ]
  })
  if (rsBuf) return rsBuf

  const wb = new ExcelJS.Workbook()
  wb.creator = "T-Tax"
  const ws = wb.addWorksheet(title)

  ws.mergeCells("A1:J1")
  ws.getCell("A1").value = heading
  ws.getCell("A1").font = { bold: true, size: 13, name: "Arial" }
  ws.getCell("A1").alignment = { horizontal: "center" }

  ws.mergeCells("A2:J2")
  ws.getCell("A2").value = `Người nộp thuế: ${params.workspaceName} — MST: ${params.workspaceTaxCode}`
  ws.getCell("A2").font = { size: 10, italic: true, name: "Arial" }

  const headerRow = ws.addRow(headers)
  styleHeaderRow(headerRow)

  const firstDataRow = headerRow.number + 1

  filtered.forEach((r, idx) => {
    const row = ws.addRow([
      idx + 1,
      r.templateCode ?? "",
      r.symbol ?? "",
      r.invoiceNumber ?? "",
      r.issuedAt ?? "",
      r.merchant ?? "",
      r.merchantTaxCode ?? "",
      r.name ?? r.description ?? "",
      r.preTaxAmount,
      r.vatRate ?? "",
      r.vatAmount,
      r.note ?? ""
    ])
    setTextCell(row.getCell(2), r.templateCode ?? "")
    setTextCell(row.getCell(3), r.symbol ?? "")
    setTextCell(row.getCell(4), r.invoiceNumber ?? "")
    setTextCell(row.getCell(7), r.merchantTaxCode ?? "")
    row.getCell(9).numFmt = "#,##0"
    row.getCell(11).numFmt = "#,##0"
  })

  if (filtered.length > 0) {
    const lastDataRow = firstDataRow + filtered.length - 1
    const totalRow = ws.addRow([
      "",
      "",
      "",
      "",
      "",
      "TỔNG CỘNG",
      "",
      "",
      { formula: `SUM(I${firstDataRow}:I${lastDataRow})` },
      "",
      { formula: `SUM(K${firstDataRow}:K${lastDataRow})` },
      ""
    ])
    totalRow.font = { bold: true, name: "Arial" }
    totalRow.getCell(9).numFmt = "#,##0"
    totalRow.getCell(11).numFmt = "#,##0"
  }

  ws.columns = [
    { width: 6 },
    { width: 12 },
    { width: 14 },
    { width: 14 },
    { width: 13 },
    { width: 32 },
    { width: 16 },
    { width: 34 },
    { width: 18 },
    { width: 11 },
    { width: 16 },
    { width: 22 }
  ]

  const out = await wb.xlsx.writeBuffer()
  return Buffer.from(out)
}

/**
 * Generates MISA SME / AMIS Excel import template workbook.
 */
export async function exportMisaImportExcelBuffer(params: {
  direction: "input" | "output"
  rows: ExportInvoiceRow[]
}): Promise<Buffer> {
  const sheetName = params.direction === "input" ? "ChungTuMuaHang" : "ChungTuBanHang"
  const list = params.rows.filter((r) => r.direction === params.direction)
  const headers = [
    "Ngày hạch toán",
    "Ngày chứng từ",
    "Số chứng từ",
    "Mẫu số HĐ",
    "Ký hiệu HĐ",
    "Số hóa đơn",
    "Mã đối tượng (MST)",
    "Tên đối tượng",
    "Diễn giải",
    "TK Nợ",
    "TK Có",
    "Thành tiền",
    "Thuế suất GTGT",
    "Tiền thuế GTGT",
    "TK Thuế GTGT",
    "Tổng thanh toán"
  ]
  const rsBuf = tryExportStructuredXlsxRs({
    sheets: [
      {
        name: sheetName,
        columnWidths: headers.map(() => 18),
        rows: [
          { height: 24, cells: headers.map((h) => ({ kind: "text" as const, valueStr: h, style: RS_HEADER_STYLE })) },
          ...list.map((r, idx) => ({
            cells: [
              rsText(r.issuedAt),
              rsText(r.issuedAt),
              rsText(`${params.direction === "input" ? "MH" : "BH"}${String(idx + 1).padStart(5, "0")}`, "@"),
              rsText(r.templateCode, "@"),
              rsText(r.symbol, "@"),
              rsText(r.invoiceNumber, "@"),
              rsText(r.merchantTaxCode, "@"),
              rsText(r.merchant),
              rsText(r.name ?? r.description),
              rsText(r.debitAccount ?? (params.direction === "input" ? "6427" : "131"), "@"),
              rsText(r.creditAccount ?? (params.direction === "input" ? "331" : "5111"), "@"),
              rsNum(r.preTaxAmount),
              rsText(r.vatRate),
              rsNum(r.vatAmount),
              rsText(r.taxAccount ?? (params.direction === "input" ? "1331" : "33311"), "@"),
              rsNum(r.totalAmount)
            ]
          }))
        ]
      }
    ]
  })
  if (rsBuf) return rsBuf

  const wb = new ExcelJS.Workbook()
  wb.creator = "T-Tax"
  const ws = wb.addWorksheet(sheetName)

  const header = ws.addRow(headers)
  styleHeaderRow(header)
  list.forEach((r, idx) => {
    const voucherNo = `${params.direction === "input" ? "MH" : "BH"}${String(idx + 1).padStart(5, "0")}`
    const row = ws.addRow([
      r.issuedAt ?? "",
      r.issuedAt ?? "",
      voucherNo,
      r.templateCode ?? "",
      r.symbol ?? "",
      r.invoiceNumber ?? "",
      r.merchantTaxCode ?? "",
      r.merchant ?? "",
      r.name ?? r.description ?? "",
      r.debitAccount ?? (params.direction === "input" ? "6427" : "131"),
      r.creditAccount ?? (params.direction === "input" ? "331" : "5111"),
      r.preTaxAmount,
      r.vatRate ?? "",
      r.vatAmount,
      r.taxAccount ?? (params.direction === "input" ? "1331" : "33311"),
      r.totalAmount
    ])
    setTextCell(row.getCell(4), r.templateCode ?? "")
    setTextCell(row.getCell(5), r.symbol ?? "")
    setTextCell(row.getCell(6), r.invoiceNumber ?? "")
    setTextCell(row.getCell(7), r.merchantTaxCode ?? "")
    row.getCell(12).numFmt = "#,##0"
    row.getCell(14).numFmt = "#,##0"
    row.getCell(16).numFmt = "#,##0"
  })

  ws.columns.forEach((c) => {
    c.width = 18
  })
  const out = await wb.xlsx.writeBuffer()
  return Buffer.from(out)
}

/**
 * Generates Fast Accounting / Bravo compatible flat ledger Excel import.
 */
export async function exportFastBravoExcelBuffer(rows: ExportInvoiceRow[]): Promise<Buffer> {
  const headers = [
    "ngay_ct",
    "so_ct",
    "ma_kh",
    "ten_kh",
    "mst",
    "mau_so",
    "ky_hieu",
    "so_hd",
    "dien_giai",
    "tk_no",
    "tk_co",
    "tien_hang",
    "thue_suat",
    "tien_thue",
    "tk_thue",
    "tong_tt"
  ]
  const rsBuf = tryExportStructuredXlsxRs({
    sheets: [
      {
        name: "Import_ChungTu",
        columnWidths: headers.map(() => 16),
        rows: [
          { height: 24, cells: headers.map((h) => ({ kind: "text" as const, valueStr: h, style: RS_HEADER_STYLE })) },
          ...rows.map((r, idx) => ({
            cells: [
              rsText(r.issuedAt),
              rsText(`CT${String(idx + 1).padStart(5, "0")}`, "@"),
              rsText(r.merchantTaxCode, "@"),
              rsText(r.merchant),
              rsText(r.merchantTaxCode, "@"),
              rsText(r.templateCode, "@"),
              rsText(r.symbol, "@"),
              rsText(r.invoiceNumber, "@"),
              rsText(r.name),
              rsText(r.debitAccount ?? "6428", "@"),
              rsText(r.creditAccount ?? "331", "@"),
              rsNum(r.preTaxAmount),
              rsText(r.vatRate),
              rsNum(r.vatAmount),
              rsText(r.taxAccount ?? "1331", "@"),
              rsNum(r.totalAmount)
            ]
          }))
        ]
      }
    ]
  })
  if (rsBuf) return rsBuf

  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet("Import_ChungTu")
  const header = ws.addRow(headers)
  styleHeaderRow(header)

  rows.forEach((r, idx) => {
    const row = ws.addRow([
      r.issuedAt ?? "",
      `CT${String(idx + 1).padStart(5, "0")}`,
      r.merchantTaxCode ?? "",
      r.merchant ?? "",
      r.merchantTaxCode ?? "",
      r.templateCode ?? "",
      r.symbol ?? "",
      r.invoiceNumber ?? "",
      r.name ?? "",
      r.debitAccount ?? "6428",
      r.creditAccount ?? "331",
      r.preTaxAmount,
      r.vatRate ?? "",
      r.vatAmount,
      r.taxAccount ?? "1331",
      r.totalAmount
    ])
    setTextCell(row.getCell(3), r.merchantTaxCode ?? "")
    setTextCell(row.getCell(5), r.merchantTaxCode ?? "")
    setTextCell(row.getCell(6), r.templateCode ?? "")
    setTextCell(row.getCell(7), r.symbol ?? "")
    setTextCell(row.getCell(8), r.invoiceNumber ?? "")
    row.getCell(12).numFmt = "#,##0"
    row.getCell(14).numFmt = "#,##0"
    row.getCell(16).numFmt = "#,##0"
  })

  ws.columns.forEach((c) => {
    c.width = 16
  })
  return Buffer.from(await wb.xlsx.writeBuffer())
}

/**
 * Generates TaxHacker-compatible CSV + ZIP Archive with ASCII filenames.
 */
export async function exportTransactionsCsvAndZip(params: {
  rows: ExportInvoiceRow[]
  fields: Array<{ code: string; name: string; isExtra?: boolean }>
  includeAttachments: boolean
}): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
  const csvStream = formatCsv({ writeBOM: true })
  const chunks: string[] = []
  const donePromise = new Promise<string>((resolve, reject) => {
    csvStream.on("data", (d) => chunks.push(d.toString()))
    csvStream.on("error", reject)
    csvStream.on("end", () => resolve(chunks.join("")))
  })

  csvStream.write(params.fields.map((f) => f.name))
  const zip = params.includeAttachments ? new JSZip() : null
  const filesFolder = zip?.folder("files")

  for (const row of params.rows) {
    const attachmentPaths: string[] = []
    if (params.includeAttachments && filesFolder && row.attachments?.length) {
      const monthFolder = (row.issuedAt ?? new Date().toISOString()).slice(0, 7) || "undated"
      for (const att of row.attachments) {
        const asciiName = safeAsciiFilename(`${row.issuedAt ?? "doc"}_${row.merchant ?? "tx"}_${att.filename}`)
        const relPath = `${monthFolder}/${asciiName}`
        filesFolder.file(relPath, att.buffer)
        attachmentPaths.push(`files/${relPath}`)
      }
    }

    const line = params.fields.map((f) => {
      if (f.code === "files") return attachmentPaths.join(";")
      if (f.isExtra) return String(row.extra?.[f.code] ?? "")
      const val = (row as unknown as Record<string, unknown>)[f.code]
      return val === null || val === undefined ? "" : String(val)
    })
    csvStream.write(line)
  }

  csvStream.end()
  const csvContent = await donePromise

  if (!zip) {
    return {
      filename: "transactions.csv",
      mimeType: "text/csv; charset=utf-8",
      buffer: Buffer.from(csvContent, "utf8")
    }
  }

  zip.file("transactions.csv", csvContent)
  const zipBuf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" })
  return {
    filename: "t_tax_export.zip",
    mimeType: "application/zip",
    buffer: zipBuf
  }
}

export interface OutgoingInvoiceTemplateData {
  templateCode: "EN" | "DE" | "VN"
  title: string
  invoiceNumber: string
  issueDate: string
  dueDate: string
  currency: string
  sellerDetails: string
  buyerDetails: string
  items: Array<{ name: string; subtitle?: string; quantity: number; unitPrice: number; vatRate: number }>
  notes?: string
  bankBin?: string
  bankAccountNo?: string
  bankAccountName?: string
}

export async function renderOutgoingInvoiceHtml(data: OutgoingInvoiceTemplateData): Promise<string> {
  const rows = data.items.map((it) => {
    const sub = it.quantity * it.unitPrice
    const vat = Math.round((sub * it.vatRate) / 100)
    return { ...it, sub, vat, total: sub + vat }
  })
  const subTotal = rows.reduce((s, r) => s + r.sub, 0)
  const vatTotal = rows.reduce((s, r) => s + r.vat, 0)
  const grandTotal = subTotal + vatTotal

  let qrImg = ""
  if (data.bankBin && data.bankAccountNo && data.currency.toUpperCase() === "VND") {
    qrImg = await generateVietQrDataUrl({
      bankBin: data.bankBin,
      accountNo: data.bankAccountNo,
      amountVnd: grandTotal,
      description: `TT ${data.invoiceNumber}`
    })
  }

  const fmt = (n: number) =>
    new Intl.NumberFormat(data.templateCode === "VN" ? "vi-VN" : "en-US", {
      maximumFractionDigits: data.currency === "VND" ? 0 : 2
    }).format(n)

  const lbl =
    data.templateCode === "DE"
      ? { from: "Rechnungssteller", to: "Rechnungsempfänger", issue: "Rechnungsdatum", due: "Fällig am", item: "Position", qty: "Menge", price: "Einzelpreis", sub: "Summe", total: "Gesamtbetrag" }
      : data.templateCode === "VN"
        ? { from: "Đơn vị phát hành", to: "Khách hàng", issue: "Ngày lập", due: "Hạn thanh toán", item: "Hàng hóa / Dịch vụ", qty: "SL", price: "Đơn giá", sub: "Thành tiền", total: "Tổng thanh toán" }
        : { from: "Bill From", to: "Bill To", issue: "Issue Date", due: "Due Date", item: "Item", qty: "Qty", price: "Unit Price", sub: "Subtotal", total: "Total" }

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8" />
<style>
  @page { size: A4; margin: 14mm; }
  body { font: 12px/1.5 -apple-system, BlinkMacSystemFont, "Inter", Arial, sans-serif; color: #141622; margin: 0; padding: 28px; background: #fff; font-variant-numeric: tabular-nums; }
  .top { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; border-bottom: 1.5px solid #141622; padding-bottom: 16px; margin-bottom: 18px; }
  .top-dates { text-align: right; white-space: nowrap; flex-shrink: 0; font-size: 11.5px; }
  h1 { margin: 0; font-size: 20px; line-height: 1.25; letter-spacing: -0.02em; }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; margin-bottom: 20px; }
  .box { border: 1px solid #E2E8F0; border-radius: 8px; padding: 12px 14px; white-space: pre-line; }
  .box-lbl { font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.05em; color: #64748B; font-weight: 600; margin-bottom: 4px; }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; }
  th, td { border-bottom: 1px solid #E2E8F0; padding: 9px 8px; text-align: left; }
  th { font-size: 11px; text-transform: uppercase; color: #475569; background: #F8FAFC; }
  .r { text-align: right; white-space: nowrap; }
  .sum-wrap { margin-top: 18px; display: flex; justify-content: space-between; align-items: flex-start; gap: 24px; }
  .sum-box { width: 280px; margin-left: auto; border: 1px solid #CBD5E1; border-radius: 8px; padding: 12px 14px; }
  .sum-row { display: flex; justify-content: space-between; padding: 3px 0; }
  .sum-grand { border-top: 1px solid #CBD5E1; margin-top: 6px; padding-top: 8px; font-weight: 700; font-size: 14px; }
</style>
</head>
<body>
  <div class="top">
    <div>
      <h1>${escapeHtml(data.title)}</h1>
      <div style="color:#475569">#${escapeHtml(data.invoiceNumber)}</div>
    </div>
    <div class="top-dates">
      <div>${lbl.issue}: <b>${escapeHtml(data.issueDate)}</b></div>
      <div>${lbl.due}: <b>${escapeHtml(data.dueDate)}</b></div>
    </div>
  </div>
  <div class="grid2">
    <div class="box"><div class="box-lbl">${lbl.from}</div>${escapeHtml(data.sellerDetails)}</div>
    <div class="box"><div class="box-lbl">${lbl.to}</div>${escapeHtml(data.buyerDetails)}</div>
  </div>
  <table>
    <thead>
      <tr>
        <th>${lbl.item}</th>
        <th class="r">${lbl.qty}</th>
        <th class="r">${lbl.price}</th>
        <th class="r">VAT %</th>
        <th class="r">${lbl.sub}</th>
      </tr>
    </thead>
    <tbody>
      ${rows.map((r) => `<tr><td><b>${escapeHtml(r.name)}</b>${r.subtitle ? `<div style="font-size:11px;color:#64748B">${escapeHtml(r.subtitle)}</div>` : ""}</td><td class="r">${r.quantity}</td><td class="r">${fmt(r.unitPrice)}</td><td class="r">${r.vatRate}%</td><td class="r"><b>${fmt(r.total)} ${escapeHtml(data.currency)}</b></td></tr>`).join("")}
    </tbody>
  </table>
  <div class="sum-wrap">
    ${qrImg ? `<div style="display:flex;align-items:center;gap:12px;border:1px solid #E2E8F0;border-radius:8px;padding:10px 14px"><img src="${qrImg}" width="92" height="92" /><div><div style="font-weight:600">VietQR NAPAS 247</div><div style="font-size:11px;color:#475569">STK: ${escapeHtml(data.bankAccountNo)}<br/>${escapeHtml(data.bankAccountName ?? "")}</div></div></div>` : "<div></div>"}
    <div class="sum-box">
      <div class="sum-row"><span>${lbl.sub}</span><span>${fmt(subTotal)} ${escapeHtml(data.currency)}</span></div>
      <div class="sum-row"><span>VAT</span><span>${fmt(vatTotal)} ${escapeHtml(data.currency)}</span></div>
      <div class="sum-row sum-grand"><span>${lbl.total}</span><span>${fmt(grandTotal)} ${escapeHtml(data.currency)}</span></div>
    </div>
  </div>
  ${data.notes ? `<div style="margin-top:20px;font-size:11.5px;color:#475569"><b>Notes:</b> ${escapeHtml(data.notes)}</div>` : ""}
</body>
</html>`
}

export async function exportAccountLedgerExcelBuffer(params: {
  workspaceName: string
  workspaceTaxCode: string
  accountCode: string
  accountName: string
  openingBalance: number
  closingBalance: number
  rows: AccountLedgerRow[]
}): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet(`SoTK_${params.accountCode}`)
  ws.addRow([`Đơn vị: ${params.workspaceName}`, `MST: ${params.workspaceTaxCode}`]).font = { bold: true, size: 10 }
  ws.addRow([`SỔ CHI TIẾT TÀI KHOẢN ${params.accountCode} — ${params.accountName}`]).font = { bold: true, size: 12 }
  ws.addRow([`Số dư đầu kỳ (Nợ dương / Có âm): ${params.openingBalance.toLocaleString("vi-VN")} VND`])
  ws.addRow([])
  const header = ws.addRow(["Ngày CT", "Số CT", "Diễn giải", "TK đối ứng", "Phát sinh Nợ", "Phát sinh Có", "Dư lũy tiến"])
  styleHeaderRow(header)

  for (const r of params.rows) {
    const row = ws.addRow([r.voucherDate, r.voucherNo, r.description, r.counterAccount, r.debitAmount, r.creditAmount, r.runningBalance])
    setTextCell(row.getCell(2), r.voucherNo)
    setTextCell(row.getCell(4), r.counterAccount)
    for (const c of [5, 6, 7]) row.getCell(c).numFmt = "#,##0"
  }
  const foot = ws.addRow(["", "", "Số dư cuối kỳ", "", "", "", params.closingBalance])
  foot.font = { bold: true }
  foot.getCell(7).numFmt = "#,##0"
  ws.columns = [{ width: 14 }, { width: 16 }, { width: 42 }, { width: 12 }, { width: 16 }, { width: 16 }, { width: 18 }]
  return Buffer.from(await wb.xlsx.writeBuffer())
}

export async function exportHkdBookExcelBuffer(params: {
  workspaceName: string
  workspaceTaxCode: string
  sectorLabel: string
  rows: ExportInvoiceRow[]
  declaration?: HkdDeclaration01CnkdReport
}): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  wb.creator = "T-Tax"
  const s1 = wb.addWorksheet("S1-HKD Doanh thu")
  s1.addRow([`HỘ KINH DOANH: ${params.workspaceName}`, `MST: ${params.workspaceTaxCode}`]).font = { bold: true }
  s1.addRow([`SỔ DOANH THU BÁN HÀNG HÓA, DỊCH VỤ (S1-HKD) — ${params.sectorLabel}`]).font = { bold: true, size: 12 }
  s1.addRow([])
  const h1 = s1.addRow(["Ngày chứng từ", "Số hóa đơn", "Khách hàng / MST", "Diễn giải", "Doanh thu tính thuế (VND)"])
  styleHeaderRow(h1)
  for (const r of params.rows.filter((x) => x.direction === "output")) {
    const row = s1.addRow([r.issuedAt ?? "", r.invoiceNumber ?? "", r.merchant ?? "", r.name ?? "", r.convertedTotalVnd ?? r.totalAmount])
    setTextCell(row.getCell(2), r.invoiceNumber)
    row.getCell(5).numFmt = "#,##0"
  }
  s1.columns = [{ width: 14 }, { width: 14 }, { width: 32 }, { width: 36 }, { width: 22 }]

  const s2 = wb.addWorksheet("S2-HKD Chi phi")
  s2.addRow([`HỘ KINH DOANH: ${params.workspaceName}`, `MST: ${params.workspaceTaxCode}`]).font = { bold: true }
  s2.addRow(["SỔ CHI PHÍ SẢN XUẤT, KINH DOANH (S2-HKD)"]).font = { bold: true, size: 12 }
  s2.addRow([])
  const h2 = s2.addRow(["Ngày chứng từ", "Số hóa đơn", "Nhà cung cấp", "MST", "Nội dung chi phí", "Tổng chi (VND)"])
  styleHeaderRow(h2)
  for (const r of params.rows.filter((x) => x.direction !== "output")) {
    const row = s2.addRow([r.issuedAt ?? "", r.invoiceNumber ?? "", r.merchant ?? "", r.merchantTaxCode ?? "", r.name ?? "", r.convertedTotalVnd ?? r.totalAmount])
    setTextCell(row.getCell(2), r.invoiceNumber)
    setTextCell(row.getCell(4), r.merchantTaxCode)
    row.getCell(6).numFmt = "#,##0"
  }
  s2.columns = [{ width: 14 }, { width: 14 }, { width: 28 }, { width: 15 }, { width: 34 }, { width: 18 }]

  if (params.declaration) {
    const d = params.declaration
    const s3 = wb.addWorksheet("01-CNKD To khai HKD")
    s3.addRow([`HỘ KINH DOANH: ${params.workspaceName}`, "", `MST: ${params.workspaceTaxCode}`]).font = { bold: true, size: 10, name: "Arial" }
    s3.addRow([`TỜ KHAI THUẾ HỘ KINH DOANH MẪU 01/CNKD — Kỳ: ${d.periodLabel} (${d.periodFromDmy} – ${d.periodToDmy})`]).font = { bold: true, size: 12, name: "Arial" }
    s3.addRow([
      `Doanh thu lũy kế năm: ${d.ytdRevenueVnd.toLocaleString("vi-VN")} VND · Ngưỡng miễn thuế (${d.annualExemptThresholdVnd.toLocaleString("vi-VN")} đ): ${d.belowExemptThreshold ? "DƯỚI NGƯỠNG" : "ĐẾN NGƯỠNG KÊ KHAI"} · HĐĐT Máy tính tiền (1 tỷ): ${d.cashRegisterRequired ? "BẮT BUỘC (NĐ 70/2025)" : "Chưa tới ngưỡng"}`
    ]).font = { italic: true, size: 10, name: "Arial" }
    s3.addRow([])
    const h3 = s3.addRow(["Chỉ tiêu", "Nhóm ngành nghề (TT 40/2021)", "TK S1", "Doanh thu (VND)", "Thuế suất GTGT", "Thuế GTGT (VND)", "Thuế suất TNCN", "Thuế TNCN (VND)", "Tổng thuế (VND)"])
    styleHeaderRow(h3)
    for (const sec of d.sectors) {
      const row = s3.addRow([
        sec.boxCode,
        sec.label,
        sec.accountCode,
        sec.revenueVnd,
        `${sec.vatRatePct}%`,
        sec.vatTaxVnd,
        `${sec.pitRatePct}%`,
        sec.pitTaxVnd,
        sec.totalTaxVnd
      ])
      setTextCell(row.getCell(1), sec.boxCode)
      setTextCell(row.getCell(3), sec.accountCode)
      for (const c of [4, 6, 8, 9]) row.getCell(c).numFmt = "#,##0"
    }
    const tot = s3.addRow(["[32]", "TỔNG CỘNG DOANH THU & THUẾ PHẢI NỘP", "", d.totalRevenueVnd, "", d.totalVatTaxVnd, "", d.totalPitTaxVnd, d.totalTaxPayableVnd])
    tot.font = { bold: true, name: "Arial" }
    for (const c of [4, 6, 8, 9]) tot.getCell(c).numFmt = "#,##0"

    s3.addRow([])
    s3.addRow(["PHỤ LỤC 01-2/BK-HĐKD — TỔNG HỢP CHI PHÍ HOẠT ĐỘNG SXKD TRONG KỲ"]).font = { bold: true, size: 11, name: "Arial" }
    const expRows: Array<[string, number]> = [
      ["1. Chi phí nguyên vật liệu, hàng hóa", d.expenseBreakdown.materialsVnd],
      ["2. Chi phí nhân công", d.expenseBreakdown.laborVnd],
      ["3. Chi phí điện, nước, viễn thông, thuê mặt bằng", d.expenseBreakdown.utilitiesRentVnd],
      ["4. Chi phí quản lý & dịch vụ mua ngoài khác", d.expenseBreakdown.otherExpenseVnd],
      ["Tổng cộng chi phí S2-HKD", d.expenseBreakdown.totalExpenseVnd],
      ["Chênh lệch Thu − Chi trong kỳ", d.netOperatingMarginVnd]
    ]
    for (const [lbl, val] of expRows) {
      const er = s3.addRow(["", lbl, "", val])
      er.getCell(4).numFmt = "#,##0"
      if (lbl.startsWith("Tổng") || lbl.startsWith("Chênh")) er.font = { bold: true, name: "Arial" }
    }
    s3.columns = [{ width: 10 }, { width: 44 }, { width: 12 }, { width: 18 }, { width: 12 }, { width: 16 }, { width: 12 }, { width: 16 }, { width: 18 }]
  }

  return Buffer.from(await wb.xlsx.writeBuffer())
}

export async function exportBatchXmlExcelBuffer(params: {
  items: Array<{
    filename: string
    status: string
    parsed?: ParsedEInvoice
    signature?: XmlSignatureVerification
    issueSummary?: string
  }>
}): Promise<Buffer> {
  const headers = ["Tên tệp", "Ngày lập", "Ký hiệu", "Số HĐ", "MST Người bán", "Tên Người bán", "Chữ ký số", "Trước thuế", "Thuế GTGT", "Tổng thanh toán", "Trạng thái", "Lưu ý kiểm toán"]
  const rsBuf = tryExportStructuredXlsxRs({
    sheets: [
      {
        name: "Ket qua quet XML",
        columnWidths: [24, 13, 11, 12, 15, 32, 14, 15, 14, 16, 12, 36],
        rows: [
          { height: 24, cells: headers.map((h) => ({ kind: "text" as const, valueStr: h, style: RS_HEADER_STYLE })) },
          ...params.items.map((it) => {
            const p = it.parsed
            return {
              cells: [
                rsText(it.filename),
                rsText(p?.issuedDate),
                rsText(p ? `${p.templateCode}${p.symbol}` : "", "@"),
                rsText(p?.invoiceNumber, "@"),
                rsText(p?.seller.taxCode, "@"),
                rsText(p?.seller.name),
                rsText(it.signature?.status),
                rsNum(p?.totals.totalBeforeVat ?? 0),
                rsNum(p?.totals.totalVat ?? 0),
                rsNum(p?.totals.totalPayable ?? 0),
                rsText(it.status),
                rsText(it.issueSummary)
              ]
            }
          })
        ]
      }
    ]
  })
  if (rsBuf) return rsBuf

  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet("Ket qua quet XML")
  const header = ws.addRow(headers)
  styleHeaderRow(header)
  for (const it of params.items) {
    const p = it.parsed
    const row = ws.addRow([
      it.filename,
      p?.issuedDate ?? "",
      p ? `${p.templateCode}${p.symbol}` : "",
      p?.invoiceNumber ?? "",
      p?.seller.taxCode ?? "",
      p?.seller.name ?? "",
      it.signature?.status ?? "",
      p?.totals.totalBeforeVat ?? 0,
      p?.totals.totalVat ?? 0,
      p?.totals.totalPayable ?? 0,
      it.status,
      it.issueSummary ?? ""
    ])
    setTextCell(row.getCell(4), p?.invoiceNumber)
    setTextCell(row.getCell(5), p?.seller.taxCode)
    for (const c of [8, 9, 10]) row.getCell(c).numFmt = "#,##0"
  }
  ws.columns = [{ width: 24 }, { width: 13 }, { width: 11 }, { width: 12 }, { width: 15 }, { width: 32 }, { width: 14 }, { width: 15 }, { width: 14 }, { width: 16 }, { width: 12 }, { width: 36 }]
  return Buffer.from(await wb.xlsx.writeBuffer())
}

export async function exportArApAgingExcelBuffer(params: {
  workspaceName: string
  workspaceTaxCode: string
  report: {
    asOfDate: string
    rows: Array<{
      name: string
      taxCode: string
      direction: "receivable" | "payable"
      invoiceCount: number
      oldestDate: string
      buckets: { current0To30: number; days31To60: number; days61To90: number; over90: number; total: number }
    }>
  }
}): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet("Cong no AR-AP")
  ws.addRow([`ĐƠN VỊ: ${params.workspaceName}`, `MST: ${params.workspaceTaxCode}`]).font = { bold: true }
  ws.addRow([`BÁO CÁO PHÂN TÍCH TUỔI NỢ CÔNG NỢ PHẢI THU / PHẢI TRẢ (TÍNH ĐẾN ${params.report.asOfDate})`]).font = { bold: true, size: 12 }
  ws.addRow([])
  const header = ws.addRow(["Loại công nợ", "MST", "Tên đối tác", "Số HĐ", "Ngày cũ nhất", "0–30 ngày", "31–60 ngày", "61–90 ngày", "Trên 90 ngày", "Tổng công nợ"])
  styleHeaderRow(header)
  for (const r of params.report.rows) {
    const row = ws.addRow([
      r.direction === "receivable" ? "Phải thu (131)" : "Phải trả (331)",
      r.taxCode,
      r.name,
      r.invoiceCount,
      r.oldestDate,
      r.buckets.current0To30,
      r.buckets.days31To60,
      r.buckets.days61To90,
      r.buckets.over90,
      r.buckets.total
    ])
    setTextCell(row.getCell(2), r.taxCode)
    for (const c of [6, 7, 8, 9, 10]) row.getCell(c).numFmt = "#,##0"
  }
  ws.columns = [{ width: 16 }, { width: 16 }, { width: 32 }, { width: 8 }, { width: 13 }, { width: 15 }, { width: 15 }, { width: 15 }, { width: 15 }, { width: 17 }]
  return Buffer.from(await wb.xlsx.writeBuffer())
}

/**
 * Generates multi-sheet Vietnam VAS Financial Statements workbook (4 sheets):
 * Sheet 1: B02-DN / B02-DNN (Income Statement)
 * Sheet 2: B01-DN / B01a-DNN (Balance Sheet)
 * Sheet 3: B03-DN / B03-DNN (Cash Flow Statement — Direct Method)
 * Sheet 4: CDTK (Trial Balance)
 */
export async function exportFinancialStatementsExcelBuffer(params: {
  workspaceName: string
  workspaceTaxCode: string
  periodLabel: string
  report: FinancialStatementsReport
  trialBalance: TrialBalanceRow[]
}): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  wb.creator = "T-Tax"
  const hasPrior = Boolean(params.report.compareDateFrom || params.report.compareDateTo)

  const calcDeltaPct = (cur: number, prev: number | null | undefined): string => {
    if (typeof prev !== "number" || prev === 0) return ""
    const pct = ((cur - prev) / Math.abs(prev)) * 100
    return `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`
  }

  // Sheet 1: B02-DN Income Statement
  const wsPl = wb.addWorksheet("B02-DN Ket qua KD")
  wsPl.addRow([`ĐƠN VỊ: ${params.workspaceName}`, "", `MST: ${params.workspaceTaxCode}`]).font = { bold: true, size: 10, name: "Arial" }
  wsPl.addRow([`${params.report.incomeStatement.title.toUpperCase()} — Kỳ: ${params.periodLabel}`]).font = { bold: true, size: 13, name: "Arial" }
  wsPl.addRow([
    hasPrior
      ? `Đơn vị tính: VND · Kỳ so sánh: ${params.report.compareDateFrom ?? "..."} → ${params.report.compareDateTo ?? "..."}`
      : "Đơn vị tính: VND"
  ]).font = { italic: true, size: 10, name: "Arial" }
  wsPl.addRow([])
  const plHeader = wsPl.addRow(
    hasPrior
      ? ["Mã số", "Chỉ tiêu", "Tài khoản tham chiếu", "Kỳ này (VND)", "Kỳ trước (VND)", "% Biến động"]
      : ["Mã số", "Chỉ tiêu", "Tài khoản tham chiếu", "Kỳ này (VND)", "Kỳ trước (VND)"]
  )
  styleHeaderRow(plHeader)
  for (const r of params.report.incomeStatement.rows) {
    const vals = [
      r.code,
      `${r.indent ? "   " : ""}${r.name}`,
      r.accountHint ?? "",
      r.amountVnd,
      r.priorAmountVnd ?? "",
      ...(hasPrior ? [calcDeltaPct(r.amountVnd, r.priorAmountVnd)] : [])
    ]
    const row = wsPl.addRow(vals)
    setTextCell(row.getCell(1), r.code)
    setTextCell(row.getCell(3), r.accountHint ?? "")
    row.getCell(4).numFmt = "#,##0"
    if (typeof r.priorAmountVnd === "number") row.getCell(5).numFmt = "#,##0"
    if (r.isTotal || r.isSubtotal) row.font = { bold: true, name: "Arial" }
  }
  wsPl.addRow([])
  wsPl.addRow(["", "Người lập biểu", "", "Kế toán trưởng", "Giám đốc / Đại diện pháp luật"]).font = { bold: true, size: 10, name: "Arial" }
  wsPl.columns = hasPrior
    ? [{ width: 10 }, { width: 48 }, { width: 18 }, { width: 20 }, { width: 20 }, { width: 14 }]
    : [{ width: 10 }, { width: 48 }, { width: 18 }, { width: 20 }, { width: 20 }]

  // Sheet 2: B01-DN Balance Sheet
  const wsBs = wb.addWorksheet("B01-DN Can doi KT")
  wsBs.addRow([`ĐƠN VỊ: ${params.workspaceName}`, "", `MST: ${params.workspaceTaxCode}`]).font = { bold: true, size: 10, name: "Arial" }
  wsBs.addRow([`${params.report.balanceSheet.title.toUpperCase()} — Tính đến: ${params.periodLabel}`]).font = { bold: true, size: 13, name: "Arial" }
  wsBs.addRow([`Trạng thái cân đối: ${params.report.balanceSheet.balanced ? "CÂN ĐỐI (Tài sản = Nguồn vốn)" : `CHÊNH LỆCH ${params.report.balanceSheet.diffVnd.toLocaleString("vi-VN")} VND`}`]).font = { italic: true, size: 10, name: "Arial" }
  wsBs.addRow([])
  const bsHeader = wsBs.addRow(
    hasPrior
      ? ["Mã số", "Chỉ tiêu Tài sản / Nguồn vốn", "Tài khoản", "Số cuối kỳ (VND)", "Kỳ trước (VND)", "% Biến động"]
      : ["Mã số", "Chỉ tiêu Tài sản / Nguồn vốn", "Tài khoản", "Số cuối kỳ (VND)"]
  )
  styleHeaderRow(bsHeader)
  for (const r of [...params.report.balanceSheet.assetRows, ...params.report.balanceSheet.equityLiabilityRows]) {
    const row = wsBs.addRow(
      hasPrior
        ? [r.code, `${r.indent ? "   " : ""}${r.name}`, r.accountHint ?? "", r.amountVnd, r.priorAmountVnd ?? "", calcDeltaPct(r.amountVnd, r.priorAmountVnd)]
        : [r.code, `${r.indent ? "   " : ""}${r.name}`, r.accountHint ?? "", r.amountVnd]
    )
    setTextCell(row.getCell(1), r.code)
    setTextCell(row.getCell(3), r.accountHint ?? "")
    row.getCell(4).numFmt = "#,##0"
    if (hasPrior && typeof r.priorAmountVnd === "number") row.getCell(5).numFmt = "#,##0"
    if (r.isTotal || r.isSubtotal) row.font = { bold: true, name: "Arial" }
  }
  wsBs.addRow([])
  wsBs.addRow(["", "Người lập biểu", "Kế toán trưởng", "Giám đốc"]).font = { bold: true, size: 10, name: "Arial" }
  wsBs.columns = hasPrior
    ? [{ width: 10 }, { width: 52 }, { width: 18 }, { width: 22 }, { width: 20 }, { width: 14 }]
    : [{ width: 10 }, { width: 52 }, { width: 18 }, { width: 22 }]

  // Sheet 3: B03-DN Cash Flow Statement (Direct Method)
  const wsCf = wb.addWorksheet("B03-DN Luu chuyen TT")
  const cf = params.report.cashFlowStatement
  wsCf.addRow([`ĐƠN VỊ: ${params.workspaceName}`, "", `MST: ${params.workspaceTaxCode}`]).font = { bold: true, size: 10, name: "Arial" }
  wsCf.addRow([`${cf.title.toUpperCase()} — Kỳ: ${params.periodLabel}`]).font = { bold: true, size: 13, name: "Arial" }
  wsCf.addRow([
    `Đối chiếu tiền cuối kỳ với B01-DN [110]: ${cf.reconciled ? "KHỚP TUYỆT ĐỐI" : `LỆCH ${(cf.closingCashVnd - cf.balanceSheetCashVnd).toLocaleString("vi-VN")} VND`}`
  ]).font = { italic: true, size: 10, name: "Arial" }
  wsCf.addRow([])
  const cfHeader = wsCf.addRow(
    hasPrior
      ? ["Mã số", "Chỉ tiêu Lưu chuyển tiền tệ", "TK đối ứng", "Kỳ này (VND)", "Kỳ trước (VND)", "% Biến động"]
      : ["Mã số", "Chỉ tiêu Lưu chuyển tiền tệ", "TK đối ứng", "Kỳ này (VND)", "Kỳ trước (VND)"]
  )
  styleHeaderRow(cfHeader)
  for (const r of cf.rows) {
    const row = wsCf.addRow([
      r.code,
      `${r.indent ? "   " : ""}${r.name}`,
      r.accountHint ?? "",
      r.amountVnd,
      r.priorAmountVnd ?? "",
      ...(hasPrior ? [calcDeltaPct(r.amountVnd, r.priorAmountVnd)] : [])
    ])
    setTextCell(row.getCell(1), r.code)
    setTextCell(row.getCell(3), r.accountHint ?? "")
    row.getCell(4).numFmt = "#,##0"
    if (typeof r.priorAmountVnd === "number") row.getCell(5).numFmt = "#,##0"
    if (r.isTotal || r.isSubtotal) row.font = { bold: true, name: "Arial" }
  }
  wsCf.addRow([])
  wsCf.addRow(["", "Người lập biểu", "", "Kế toán trưởng", "Giám đốc / Đại diện pháp luật"]).font = { bold: true, size: 10, name: "Arial" }
  wsCf.columns = hasPrior
    ? [{ width: 10 }, { width: 54 }, { width: 18 }, { width: 20 }, { width: 20 }, { width: 14 }]
    : [{ width: 10 }, { width: 54 }, { width: 18 }, { width: 20 }, { width: 20 }]

  // Sheet 4: Trial Balance (CDTK)
  const wsTb = wb.addWorksheet("CDTK Can doi TK")
  wsTb.addRow([`BẢNG CÂN ĐỐI TÀI KHOẢN — ${params.workspaceName} (MST: ${params.workspaceTaxCode})`]).font = { bold: true, size: 12, name: "Arial" }
  wsTb.addRow([])
  const tbHeader = wsTb.addRow(["Số hiệu TK", "Tên tài khoản", "Dư Nợ ĐK", "Dư Có ĐK", "PS Nợ", "PS Có", "Dư Nợ CK", "Dư Có CK"])
  styleHeaderRow(tbHeader)
  const firstRow = tbHeader.number + 1
  for (const r of params.trialBalance) {
    const row = wsTb.addRow([r.code, r.name, r.openingDebit, r.openingCredit, r.periodDebit, r.periodCredit, r.closingDebit, r.closingCredit])
    setTextCell(row.getCell(1), r.code)
    for (const c of [3, 4, 5, 6, 7, 8]) row.getCell(c).numFmt = "#,##0"
  }
  if (params.trialBalance.length > 0) {
    const lastRow = firstRow + params.trialBalance.length - 1
    const tot = wsTb.addRow([
      "",
      "TỔNG CỘNG",
      { formula: `SUM(C${firstRow}:C${lastRow})` },
      { formula: `SUM(D${firstRow}:D${lastRow})` },
      { formula: `SUM(E${firstRow}:E${lastRow})` },
      { formula: `SUM(F${firstRow}:F${lastRow})` },
      { formula: `SUM(G${firstRow}:G${lastRow})` },
      { formula: `SUM(H${firstRow}:H${lastRow})` }
    ])
    tot.font = { bold: true, name: "Arial" }
    for (const c of [3, 4, 5, 6, 7, 8]) tot.getCell(c).numFmt = "#,##0"
  }
  wsTb.columns = [{ width: 13 }, { width: 38 }, { width: 16 }, { width: 16 }, { width: 16 }, { width: 16 }, { width: 16 }, { width: 16 }]

  return Buffer.from(await wb.xlsx.writeBuffer())
}

/**
 * Generates official Vietnam Cash Book (S07-DN — Sổ Quỹ Tiền mặt)
 * or Bank Deposit Book (S08-DN — Sổ Tiền gửi Ngân hàng) Excel workbook.
 */
export async function exportCashBankBookExcelBuffer(params: {
  kind: "cash_s07" | "bank_s08"
  workspaceName: string
  workspaceTaxCode: string
  periodLabel: string
  accountPrefix: string
  openingBalance: number
  closingBalance: number
  rows: AccountLedgerRow[]
}): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  wb.creator = "T-Tax"
  const isCash = params.kind === "cash_s07"
  const ws = wb.addWorksheet(isCash ? "S07-DN So quy tien mat" : "S08-DN So tien gui NH")

  ws.addRow([`ĐƠN VỊ: ${params.workspaceName}`, "", "", `MST: ${params.workspaceTaxCode}`]).font = { bold: true, size: 10, name: "Arial" }
  ws.addRow([
    isCash
      ? `SỔ QUỸ TIỀN MẶT (MẪU SỐ S07-DN — TK ${params.accountPrefix}) — Kỳ: ${params.periodLabel}`
      : `SỔ TIỀN GỬI NGÂN HÀNG (MẪU SỐ S08-DN — TK ${params.accountPrefix}) — Kỳ: ${params.periodLabel}`
  ]).font = { bold: true, size: 13, name: "Arial" }
  ws.addRow(["Đơn vị tính: VND"]).font = { italic: true, size: 10, name: "Arial" }
  ws.addRow([])

  const header = ws.addRow(
    isCash
      ? ["Ngày ghi sổ", "Số CT Thu", "Số CT Chi", "Diễn giải", "TK đối ứng", "Thu (Nợ)", "Chi (Có)", "Tồn quỹ (VND)"]
      : ["Ngày ghi sổ", "Số hiệu CT", "Diễn giải", "TK đối ứng", "Gửi vào (Nợ)", "Rút ra (Có)", "Còn lại (VND)"]
  )
  styleHeaderRow(header)

  const openRow = ws.addRow(
    isCash
      ? ["", "", "", "Số dư đầu kỳ", "", "", "", params.openingBalance]
      : ["", "", "Số dư đầu kỳ", "", "", "", params.openingBalance]
  )
  openRow.font = { bold: true, italic: true, name: "Arial" }
  openRow.getCell(isCash ? 8 : 7).numFmt = "#,##0"

  const firstDataRow = openRow.number + 1
  for (const r of params.rows) {
    if (isCash) {
      const row = ws.addRow([
        r.voucherDate,
        r.debitAmount > 0 ? r.voucherNo : "",
        r.creditAmount > 0 ? r.voucherNo : "",
        r.description,
        r.counterAccount,
        r.debitAmount,
        r.creditAmount,
        r.runningBalance
      ])
      setTextCell(row.getCell(2), r.debitAmount > 0 ? r.voucherNo : "")
      setTextCell(row.getCell(3), r.creditAmount > 0 ? r.voucherNo : "")
      setTextCell(row.getCell(5), r.counterAccount)
      for (const c of [6, 7, 8]) row.getCell(c).numFmt = "#,##0"
    } else {
      const row = ws.addRow([
        r.voucherDate,
        r.voucherNo,
        r.description,
        r.counterAccount,
        r.debitAmount,
        r.creditAmount,
        r.runningBalance
      ])
      setTextCell(row.getCell(2), r.voucherNo)
      setTextCell(row.getCell(4), r.counterAccount)
      for (const c of [5, 6, 7]) row.getCell(c).numFmt = "#,##0"
    }
  }

  const lastDataRow = firstDataRow + params.rows.length - 1
  if (params.rows.length > 0) {
    const totRow = ws.addRow(
      isCash
        ? [
            "",
            "",
            "",
            "Cộng số phát sinh trong kỳ",
            "",
            { formula: `SUM(F${firstDataRow}:F${lastDataRow})` },
            { formula: `SUM(G${firstDataRow}:G${lastDataRow})` },
            ""
          ]
        : [
            "",
            "",
            "Cộng số phát sinh trong kỳ",
            "",
            { formula: `SUM(E${firstDataRow}:E${lastDataRow})` },
            { formula: `SUM(F${firstDataRow}:F${lastDataRow})` },
            ""
          ]
    )
    totRow.font = { bold: true, name: "Arial" }
    for (const c of isCash ? [6, 7] : [5, 6]) totRow.getCell(c).numFmt = "#,##0"
  }

  const closeRow = ws.addRow(
    isCash
      ? ["", "", "", "Số dư cuối kỳ", "", "", "", params.closingBalance]
      : ["", "", "Số dư cuối kỳ", "", "", "", params.closingBalance]
  )
  closeRow.font = { bold: true, name: "Arial" }
  closeRow.getCell(isCash ? 8 : 7).numFmt = "#,##0"

  ws.addRow([])
  ws.addRow(
    isCash
      ? ["", "Người ghi sổ", "", "Thủ quỹ", "", "Kế toán trưởng", "", "Giám đốc"]
      : ["", "Người ghi sổ", "", "Kế toán trưởng", "", "Giám đốc"]
  ).font = { bold: true, size: 10, name: "Arial" }

  ws.columns = isCash
    ? [{ width: 13 }, { width: 15 }, { width: 15 }, { width: 42 }, { width: 12 }, { width: 16 }, { width: 16 }, { width: 18 }]
    : [{ width: 13 }, { width: 16 }, { width: 44 }, { width: 12 }, { width: 16 }, { width: 16 }, { width: 18 }]

  return Buffer.from(await wb.xlsx.writeBuffer())
}

/**
 * Generates Vietnam General Journal Book (Sổ Nhật ký chung — Mẫu số S03a-DN) Excel workbook.
 */
export async function exportGeneralJournalExcelBuffer(params: {
  workspaceName: string
  workspaceTaxCode: string
  periodLabel: string
  lines: Array<{
    voucherDate: string
    voucherNo: string
    description: string
    debitAccount: string
    creditAccount: string
    amountVnd: number
  }>
}): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  wb.creator = "T-Tax"
  const ws = wb.addWorksheet("S03a-DN Nhat ky chung")
  ws.addRow([`ĐƠN VỊ: ${params.workspaceName}`, "", `MST: ${params.workspaceTaxCode}`]).font = { bold: true, size: 10, name: "Arial" }
  ws.addRow([`SỔ NHẬT KÝ CHUNG (MẪU SỐ S03a-DN) — Kỳ: ${params.periodLabel}`]).font = { bold: true, size: 13, name: "Arial" }
  ws.addRow([])
  const header = ws.addRow(["STT", "Ngày ghi sổ", "Số hiệu CT", "Diễn giải", "TK Nợ", "TK Có", "Số phát sinh (VND)"])
  styleHeaderRow(header)
  const firstRow = header.number + 1
  params.lines.forEach((ln, idx) => {
    const row = ws.addRow([idx + 1, ln.voucherDate, ln.voucherNo, ln.description, ln.debitAccount, ln.creditAccount, ln.amountVnd])
    setTextCell(row.getCell(3), ln.voucherNo)
    setTextCell(row.getCell(5), ln.debitAccount)
    setTextCell(row.getCell(6), ln.creditAccount)
    row.getCell(7).numFmt = "#,##0"
  })
  if (params.lines.length > 0) {
    const lastRow = firstRow + params.lines.length - 1
    const tot = ws.addRow(["", "", "", "TỔNG CỘNG PHÁT SINH (∑Nợ = ∑Có)", "", "", { formula: `SUM(G${firstRow}:G${lastRow})` }])
    tot.font = { bold: true, name: "Arial" }
    tot.getCell(7).numFmt = "#,##0"
  }
  ws.columns = [{ width: 7 }, { width: 13 }, { width: 16 }, { width: 46 }, { width: 12 }, { width: 12 }, { width: 20 }]
  return Buffer.from(await wb.xlsx.writeBuffer())
}

/**
 * Generates Corporate Income Tax Finalization (03/TNDN) + B4 Non-Deductible Expense Schedule Excel workbook.
 */
export async function exportCitDeclaration03ExcelBuffer(params: {
  report: CitDeclaration03Report
}): Promise<Buffer> {
  const { report } = params
  const wb = new ExcelJS.Workbook()
  wb.creator = "T-Tax"

  const ws = wb.addWorksheet("03-TNDN Quyet toan")
  ws.addRow([`ĐƠN VỊ: ${report.workspaceName}`, "", `MST: ${report.workspaceTaxCode}`]).font = { bold: true, size: 10, name: "Arial" }
  ws.addRow([`TỜ KHAI QUYẾT TOÁN THUẾ THU NHẬP DOANH NGHIỆP (MẪU 03/TNDN) — ${report.periodLabel}`]).font = { bold: true, size: 13, name: "Arial" }
  ws.addRow([
    `Kỳ tính thuế: ${report.periodFromDmy} – ${report.periodToDmy} · Thuế suất: ${report.citRatePct}% · Kiểm tra tạm nộp 80% (NĐ 91/2022): ${report.provisionalRatioPct}% (${report.compliant80PctRule ? "ĐẠT" : `THIẾU ${report.shortfall80PctVnd.toLocaleString("vi-VN")} đ`})`
  ]).font = { italic: true, size: 10, name: "Arial" }
  ws.addRow([])
  const header = ws.addRow(["Mã chỉ tiêu", "Chỉ tiêu Quyết toán Thuế TNDN (TT 80/2021)", "Công thức / Nguồn", "Số tiền (VND)"])
  styleHeaderRow(header)
  for (const r of report.rows) {
    const row = ws.addRow([r.code, r.name, r.formula ?? "", r.amountVnd])
    setTextCell(row.getCell(1), r.code)
    row.getCell(4).numFmt = "#,##0"
    if (r.isTotal || r.isSubtotal) row.font = { bold: true, name: "Arial" }
  }
  ws.addRow([])
  ws.addRow(["", "Người lập biểu", "Kế toán trưởng", "Giám đốc / Đại diện pháp luật"]).font = { bold: true, size: 10, name: "Arial" }
  ws.columns = [{ width: 12 }, { width: 58 }, { width: 32 }, { width: 20 }]

  const wsB4 = wb.addWorksheet("Bang ke B4 Loai tru")
  wsB4.addRow([`BẢNG KÊ CHI PHÍ KHÔNG ĐƯỢC TRỪ [B4] — ${report.workspaceName} (${report.periodLabel})`]).font = { bold: true, size: 12, name: "Arial" }
  wsB4.addRow([])
  const h4 = wsB4.addRow(["STT", "Ngày HĐ", "Số HĐ", "Nhà cung cấp", "MST", "Chi phí loại trừ (VND)", "VAT liên quan (VND)", "Lý do loại trừ"])
  styleHeaderRow(h4)
  report.nonDeductibleItems.forEach((it, idx) => {
    const row = wsB4.addRow([
      idx + 1,
      it.issuedAt,
      it.invoiceNumber,
      it.merchant,
      it.merchantTaxCode,
      it.preTaxAmountVnd,
      it.vatAmountVnd,
      it.reasons.join("; ")
    ])
    setTextCell(row.getCell(3), it.invoiceNumber)
    setTextCell(row.getCell(5), it.merchantTaxCode)
    row.getCell(6).numFmt = "#,##0"
    row.getCell(7).numFmt = "#,##0"
  })
  wsB4.columns = [{ width: 6 }, { width: 13 }, { width: 14 }, { width: 30 }, { width: 15 }, { width: 20 }, { width: 18 }, { width: 52 }]

  return Buffer.from(await wb.xlsx.writeBuffer())
}

/**
 * Generates GDT E-Invoice Portal <-> T-Tax Ledger 3-Way Reconciliation Excel workbook.
 */
export async function exportGdtReconciliationExcelBuffer(params: {
  workspaceName: string
  workspaceTaxCode: string
  report: GdtReconciliationReport
}): Promise<Buffer> {
  const { report } = params
  const wb = new ExcelJS.Workbook()
  wb.creator = "T-Tax"
  const ws = wb.addWorksheet("Doi chieu GDT vs So cai")
  ws.addRow([`ĐƠN VỊ: ${params.workspaceName}`, "", `MST: ${params.workspaceTaxCode}`]).font = { bold: true, size: 10, name: "Arial" }
  ws.addRow([
    `BÁO CÁO ĐỐI CHIẾU HÓA ĐƠN CỔNG TỔNG CỤC THUẾ ↔ SỔ CÁI (${report.direction === "input" ? "MUA VÀO" : "BÁN RA"})`
  ]).font = { bold: true, size: 13, name: "Arial" }
  ws.addRow([
    `GDT: ${report.gdtCount} HĐ · Sổ T-Tax: ${report.ledgerCount} HĐ · Khớp: ${report.summary.matched} · Thiếu trên sổ: ${report.summary.missingInLedger} · Thiếu trên GDT: ${report.summary.missingInGdt} · Lệch tiền: ${report.summary.amountMismatch} · Cảnh báo hủy/TT: ${report.summary.statusAlert}`
  ]).font = { italic: true, size: 10, name: "Arial" }
  ws.addRow([])

  const statusVi: Record<string, string> = {
    matched: "Khớp hoàn toàn",
    status_alert: "Cảnh báo trạng thái GDT",
    amount_mismatch: "Lệch số tiền / VAT",
    missing_in_ledger: "Thiếu trên sổ T-Tax",
    missing_in_gdt: "Không thấy trên GDT"
  }

  const header = ws.addRow([
    "STT",
    "Kết quả đối chiếu",
    "Ngày lập",
    "Ký hiệu",
    "Số HĐ",
    "MST Đối tác",
    "Tên đối tác",
    "Tổng GDT (VND)",
    "VAT GDT (VND)",
    "Tổng Sổ (VND)",
    "VAT Sổ (VND)",
    "Chênh lệch Tổng",
    "Trạng thái GDT",
    "Ghi chú"
  ])
  styleHeaderRow(header)
  report.items.forEach((it, idx) => {
    const row = ws.addRow([
      idx + 1,
      statusVi[it.status] ?? it.status,
      it.issuedDate,
      it.symbol,
      it.invoiceNumber,
      it.taxCode,
      it.counterpartyName,
      it.gdtTotalVnd ?? "",
      it.gdtVatVnd ?? "",
      it.ledgerTotalVnd ?? "",
      it.ledgerVatVnd ?? "",
      it.diffTotalVnd,
      it.gdtStatusLabel ?? "",
      it.note
    ])
    setTextCell(row.getCell(4), it.symbol)
    setTextCell(row.getCell(5), it.invoiceNumber)
    setTextCell(row.getCell(6), it.taxCode)
    for (const c of [8, 9, 10, 11, 12]) {
      if (typeof row.getCell(c).value === "number") row.getCell(c).numFmt = "#,##0"
    }
  })
  ws.columns = [
    { width: 6 },
    { width: 22 },
    { width: 12 },
    { width: 12 },
    { width: 13 },
    { width: 15 },
    { width: 30 },
    { width: 16 },
    { width: 14 },
    { width: 16 },
    { width: 14 },
    { width: 16 },
    { width: 20 },
    { width: 46 }
  ]
  return Buffer.from(await wb.xlsx.writeBuffer())
}

/**
 * Generates Bank Statement Reconciliation Statement Excel workbook.
 */
export async function exportBankReconciliationExcelBuffer(params: {
  workspaceName: string
  workspaceTaxCode: string
  rows: Array<{
    bankCode: string
    txDate: string
    description: string
    debitAmount: number
    creditAmount: number
    matchStatus: string
    matchedInvoiceSummary: string
    matchedTotalVnd: number
  }>
}): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  wb.creator = "T-Tax"
  const ws = wb.addWorksheet("Doi chieu Sao ke NH")
  ws.addRow([`ĐƠN VỊ: ${params.workspaceName}`, "", `MST: ${params.workspaceTaxCode}`]).font = { bold: true, size: 10, name: "Arial" }
  ws.addRow(["BIÊN BẢN ĐỐI CHIẾU SAO KÊ NGÂN HÀNG ↔ HÓA ĐƠN / SỔ CÁI"]).font = { bold: true, size: 13, name: "Arial" }
  ws.addRow([])
  const header = ws.addRow(["STT", "Ngân hàng", "Ngày GD", "Nội dung chuyển khoản", "Tiền ra (Nợ)", "Tiền vào (Có)", "Trạng thái", "Chứng từ đối chiếu", "Số tiền đã khớp"])
  styleHeaderRow(header)
  params.rows.forEach((r, idx) => {
    const row = ws.addRow([
      idx + 1,
      r.bankCode,
      r.txDate,
      r.description,
      r.debitAmount,
      r.creditAmount,
      r.matchStatus === "matched" ? "Đã khớp" : r.matchStatus === "suggested" ? "Gợi ý khớp" : "Chưa khớp",
      r.matchedInvoiceSummary,
      r.matchedTotalVnd
    ])
    for (const c of [5, 6, 9]) row.getCell(c).numFmt = "#,##0"
  })
  ws.columns = [{ width: 6 }, { width: 10 }, { width: 12 }, { width: 44 }, { width: 16 }, { width: 16 }, { width: 14 }, { width: 32 }, { width: 16 }]
  return Buffer.from(await wb.xlsx.writeBuffer())
}

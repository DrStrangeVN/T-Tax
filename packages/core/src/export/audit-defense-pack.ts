import JSZip from "jszip"
import { createHash } from "node:crypto"
import { tryBuildZipWithManifestRs, tryExportStructuredXlsxRs, type XlsxWorkbookSpec } from "../native/engine-rs.js"
import { renderNativeAuditIndexPdf } from "./pdf-native.js"

export interface AuditPackRowInput {
  index: number
  id: string
  issuedAt: string
  direction: "input" | "output"
  invoiceNumber: string
  symbol: string
  merchant: string
  merchantTaxCode: string
  preTaxVnd: number
  vatVnd: number
  totalVnd: number
  paymentMethod: string
  paymentStatus: string
  nonCashRequired: boolean
  hasBankProof: boolean
  signatureStatus: string
  counterpartyRiskStatus: string
  attachmentCount: number
  folderPath: string
}

export interface AuditPackAnomalyInput {
  severity: string
  code: string
  title: string
  recommendation: string
  amountVnd: number
}

export interface AuditDefensePackBuildInput {
  workspaceName: string
  workspaceTaxCode: string
  periodLabel: string
  generatedAt: string
  healthScore: number
  rows: AuditPackRowInput[]
  anomalies: AuditPackAnomalyInput[]
  extraFiles: Array<{ path: string; data: Buffer }>
}

export interface AuditDefensePackResult {
  zipBuffer: Buffer
  sha256Hex: string
  blake3Hex: string
  manifestText: string
  engineUsed: "rust" | "js-fallback"
  filename: string
  entryCount: number
}

export function buildAuditPackWorkbookSpec(input: AuditDefensePackBuildInput): XlsxWorkbookSpec {
  const totalPreTax = input.rows.reduce((s, r) => s + r.preTaxVnd, 0)
  const totalVat = input.rows.reduce((s, r) => s + r.vatVnd, 0)
  const totalAll = input.rows.reduce((s, r) => s + r.totalVnd, 0)
  const needBankProof = input.rows.filter((r) => r.nonCashRequired).length
  const missingBankProof = input.rows.filter((r) => r.nonCashRequired && !r.hasBankProof).length
  const riskCounterparties = input.rows.filter(
    (r) => r.counterpartyRiskStatus === "risk_flagged" || r.counterpartyRiskStatus === "closed" || r.counterpartyRiskStatus === "inactive"
  ).length

  return {
    sheets: [
      {
        name: "Tong quan giai trinh",
        columnWidths: [34, 42],
        merges: [
          {
            firstRow: 0,
            firstCol: 0,
            lastRow: 0,
            lastCol: 1,
            value: "HỒ SƠ GIẢI TRÌNH THANH TRA THUẾ — T-TAX",
            style: { bold: true, fontSize: 13, align: "center", bgHex: 0xecfdf5, fgHex: 0x065f46 }
          }
        ],
        rows: [
          { height: 26, cells: [{ kind: "blank" }, { kind: "blank" }] },
          {
            cells: [
              { kind: "text", valueStr: "Đơn vị nộp thuế", style: { bold: true, borderThin: true } },
              { kind: "text", valueStr: input.workspaceName, style: { borderThin: true } }
            ]
          },
          {
            cells: [
              { kind: "text", valueStr: "Mã số thuế", style: { bold: true, borderThin: true } },
              { kind: "text", valueStr: input.workspaceTaxCode, style: { numFmt: "@", borderThin: true } }
            ]
          },
          {
            cells: [
              { kind: "text", valueStr: "Kỳ hồ sơ", style: { bold: true, borderThin: true } },
              { kind: "text", valueStr: input.periodLabel, style: { borderThin: true } }
            ]
          },
          {
            cells: [
              { kind: "text", valueStr: "Thời điểm kết xuất", style: { bold: true, borderThin: true } },
              { kind: "text", valueStr: input.generatedAt, style: { borderThin: true } }
            ]
          },
          {
            cells: [
              { kind: "text", valueStr: "Điểm sức khỏe thuế", style: { bold: true, borderThin: true } },
              { kind: "number", valueNum: input.healthScore, style: { numFmt: "0", borderThin: true } }
            ]
          },
          {
            cells: [
              { kind: "text", valueStr: "Tổng số chứng từ đóng gói", style: { bold: true, borderThin: true } },
              { kind: "number", valueNum: input.rows.length, style: { numFmt: "#,##0", borderThin: true } }
            ]
          },
          {
            cells: [
              { kind: "text", valueStr: "Tổng giá trị trước thuế (VND)", style: { bold: true, borderThin: true } },
              { kind: "number", valueNum: totalPreTax, style: { numFmt: "#,##0", borderThin: true } }
            ]
          },
          {
            cells: [
              { kind: "text", valueStr: "Tổng thuế GTGT (VND)", style: { bold: true, borderThin: true } },
              { kind: "number", valueNum: totalVat, style: { numFmt: "#,##0", borderThin: true } }
            ]
          },
          {
            cells: [
              { kind: "text", valueStr: "Tổng thanh toán (VND)", style: { bold: true, borderThin: true } },
              { kind: "number", valueNum: totalAll, style: { numFmt: "#,##0", bold: true, borderThin: true } }
            ]
          },
          {
            cells: [
              { kind: "text", valueStr: "HĐ thuộc diện phải có UNC (NĐ 181/2025)", style: { bold: true, borderThin: true } },
              { kind: "number", valueNum: needBankProof, style: { numFmt: "#,##0", borderThin: true } }
            ]
          },
          {
            cells: [
              { kind: "text", valueStr: "HĐ thiếu chứng từ thanh toán ngân hàng", style: { bold: true, borderThin: true } },
              { kind: "number", valueNum: missingBankProof, style: { numFmt: "#,##0", borderThin: true } }
            ]
          },
          {
            cells: [
              { kind: "text", valueStr: "HĐ có đối tác MST rủi ro/ngừng HĐ", style: { bold: true, borderThin: true } },
              { kind: "number", valueNum: riskCounterparties, style: { numFmt: "#,##0", borderThin: true } }
            ]
          }
        ]
      },
      {
        name: "Danh sach chung tu",
        columnWidths: [6, 12, 10, 14, 12, 30, 16, 16, 14, 16, 18, 16, 16, 26],
        freezeRow: 1,
        rows: [
          {
            height: 24,
            cells: [
              "STT",
              "Ngày lập",
              "Chiều",
              "Số HĐ",
              "Ký hiệu",
              "Đối tác",
              "MST",
              "Trước thuế",
              "VAT",
              "Tổng tiền",
              "Chữ ký số",
              "Rủi ro MST",
              "Chứng từ UNC",
              "Thư mục gốc"
            ].map((h) => ({
              kind: "text" as const,
              valueStr: h,
              style: { bold: true, align: "center" as const, valign: "middle" as const, bgHex: 0xf1f5f9, borderThin: true }
            }))
          },
          ...input.rows.map((r) => ({
            cells: [
              { kind: "number" as const, valueNum: r.index, style: { numFmt: "0", borderThin: true } },
              { kind: "text" as const, valueStr: r.issuedAt, style: { numFmt: "@", borderThin: true } },
              { kind: "text" as const, valueStr: r.direction === "input" ? "Mua vào" : "Bán ra", style: { borderThin: true } },
              { kind: "text" as const, valueStr: r.invoiceNumber, style: { numFmt: "@", borderThin: true } },
              { kind: "text" as const, valueStr: r.symbol, style: { numFmt: "@", borderThin: true } },
              { kind: "text" as const, valueStr: r.merchant, style: { borderThin: true } },
              { kind: "text" as const, valueStr: r.merchantTaxCode, style: { numFmt: "@", borderThin: true } },
              { kind: "number" as const, valueNum: r.preTaxVnd, style: { numFmt: "#,##0", borderThin: true } },
              { kind: "number" as const, valueNum: r.vatVnd, style: { numFmt: "#,##0", borderThin: true } },
              { kind: "number" as const, valueNum: r.totalVnd, style: { numFmt: "#,##0", borderThin: true } },
              { kind: "text" as const, valueStr: r.signatureStatus, style: { borderThin: true } },
              { kind: "text" as const, valueStr: r.counterpartyRiskStatus, style: { borderThin: true } },
              {
                kind: "text" as const,
                valueStr: !r.nonCashRequired ? "Không bắt buộc" : r.hasBankProof ? "Đã khớp UNC" : "Cần bổ sung UNC",
                style: { borderThin: true }
              },
              { kind: "text" as const, valueStr: r.folderPath, style: { borderThin: true } }
            ]
          }))
        ]
      },
      {
        name: "Canh bao & Giai trinh",
        columnWidths: [12, 26, 38, 46, 18],
        freezeRow: 1,
        rows: [
          {
            height: 22,
            cells: ["Mức độ", "Mã quy tắc", "Nội dung cảnh báo", "Khuyến nghị giải trình", "Giá trị (VND)"].map((h) => ({
              kind: "text" as const,
              valueStr: h,
              style: { bold: true, align: "center" as const, bgHex: 0xf1f5f9, borderThin: true }
            }))
          },
          ...input.anomalies.map((a) => ({
            cells: [
              { kind: "text" as const, valueStr: a.severity, style: { borderThin: true } },
              { kind: "text" as const, valueStr: a.code, style: { borderThin: true } },
              { kind: "text" as const, valueStr: a.title, style: { wrapText: true, borderThin: true } },
              { kind: "text" as const, valueStr: a.recommendation, style: { wrapText: true, borderThin: true } },
              { kind: "number" as const, valueNum: a.amountVnd, style: { numFmt: "#,##0", borderThin: true } }
            ]
          }))
        ]
      }
    ]
  }
}

export async function assembleAuditDefensePack(input: AuditDefensePackBuildInput): Promise<AuditDefensePackResult> {
  const entries: Array<{ path: string; data: Buffer }> = []

  // 1. Cover & Index PDF (Rust Krilla)
  try {
    const missingBank = input.rows.filter((r) => r.nonCashRequired && !r.hasBankProof).length
    const riskCount = input.rows.filter((r) =>
      ["risk_flagged", "closed", "inactive"].includes(r.counterpartyRiskStatus)
    ).length
    const pdfBuf = renderNativeAuditIndexPdf({
      title: "HỒ SƠ GIẢI TRÌNH THANH TRA THUẾ",
      workspaceName: input.workspaceName,
      workspaceTaxCode: input.workspaceTaxCode,
      periodLabel: input.periodLabel,
      generatedAt: input.generatedAt,
      summaryLines: [
        `Tổng số chứng từ đóng gói: ${input.rows.length} chứng từ  |  Điểm sức khỏe thuế: ${input.healthScore}/100`,
        `HĐ thiếu chứng từ thanh toán ngân hàng (NĐ 181/2025): ${missingBank}  |  Đối tác MST rủi ro: ${riskCount}`,
        `Tổng số cảnh báo kiểm toán sổ sách: ${input.anomalies.length} mục`
      ],
      entries: input.rows.map((r) => ({
        index: String(r.index),
        date: r.issuedAt,
        invoiceNo: r.invoiceNumber || "-",
        partner: r.merchant || "(Chưa rõ)",
        taxCode: r.merchantTaxCode || "-",
        totalVnd: `${r.totalVnd.toLocaleString("vi-VN")}`,
        status: !r.nonCashRequired ? "Hợp lệ" : r.hasBankProof ? "Có UNC" : "Thiếu UNC"
      })),
      footerNote: "Kiểm tra tính toàn vẹn tệp bằng SHA256SUMS.txt kèm trong gói ZIP. Kết xuất bởi T-Tax."
    })
    entries.push({ path: "00_MUC_LUC_GIAI_TRINH.pdf", data: pdfBuf })
  } catch {
    // Graceful text index fallback if native engine is absent
    const fallbackText = [
      "HỒ SƠ GIẢI TRÌNH THANH TRA THUẾ",
      `Đơn vị: ${input.workspaceName} (${input.workspaceTaxCode})`,
      `Kỳ: ${input.periodLabel}`,
      `Số chứng từ: ${input.rows.length}`
    ].join("\n")
    entries.push({ path: "00_MUC_LUC_GIAI_TRINH.txt", data: Buffer.from(fallbackText, "utf8") })
  }

  // 2. Summary Excel (Rust rust_xlsxwriter)
  const spec = buildAuditPackWorkbookSpec(input)
  const xlsxBuf = tryExportStructuredXlsxRs(spec)
  if (xlsxBuf) {
    entries.push({ path: "01_BANG_TONG_HOP_GIAI_TRINH.xlsx", data: xlsxBuf })
  } else {
    entries.push({ path: "01_BANG_TONG_HOP_GIAI_TRINH.json", data: Buffer.from(JSON.stringify(spec, null, 2), "utf8") })
  }

  // 3. Original XML/PDF/Images + verification JSON per invoice
  for (const extra of input.extraFiles) {
    entries.push(extra)
  }

  const safePeriod = input.periodLabel.replace(/[^a-zA-Z0-9_-]+/g, "_")
  const filename = `HoSo_GiaiTrinh_${input.workspaceTaxCode}_${safePeriod}.zip`

  const rsZip = tryBuildZipWithManifestRs(entries, true)
  if (rsZip) {
    return {
      zipBuffer: rsZip.zipBuffer,
      sha256Hex: rsZip.sha256Hex,
      blake3Hex: rsZip.blake3Hex,
      manifestText: rsZip.manifestText,
      engineUsed: "rust",
      filename,
      entryCount: rsZip.entryCount
    }
  }

  // Pure-JS fallback
  const zip = new JSZip()
  const manifestLines: string[] = []
  for (const e of entries) {
    const hash = createHash("sha256").update(e.data).digest("hex")
    manifestLines.push(`${hash}  ${e.path}`)
    zip.file(e.path, e.data)
  }
  const manifestText = manifestLines.join("\n")
  zip.file("SHA256SUMS.txt", `${manifestText}\n`)
  const zipBuffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" })
  const sha256Hex = createHash("sha256").update(zipBuffer).digest("hex")
  return {
    zipBuffer,
    sha256Hex,
    blake3Hex: "",
    manifestText,
    engineUsed: "js-fallback",
    filename,
    entryCount: entries.length
  }
}

import type { ParsedEInvoice, XmlSignatureVerification } from "../types.js"
import { tryRenderVietnamesePdfRs } from "../native/engine-rs.js"

function fmtVnd(amount: number, currencyCode = "VND"): string {
  const n = Math.round(Number(amount || 0))
  const cur = currencyCode.toUpperCase()
  if (cur === "VND") return `${n.toLocaleString("vi-VN")} đ`
  return `${Number(amount || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${cur}`
}

export interface AuditIndexPdfInput {
  title: string
  workspaceName: string
  workspaceTaxCode: string
  periodLabel: string
  generatedAt: string
  summaryLines: string[]
  entries: Array<{
    index: string
    date: string
    invoiceNo: string
    partner: string
    taxCode: string
    totalVnd: string
    status: string
  }>
  footerNote?: string
}

/**
 * Generates a crisp Vietnamese A4 PDF display sheet for a parsed TT78/NĐ70 e-invoice using the pure-Rust Krilla engine.
 * Works identically on Desktop and Web/Docker with zero Chromium dependency.
 */
export function renderNativeInvoicePdf(
  parsed: ParsedEInvoice,
  signature?: XmlSignatureVerification
): Buffer {
  const sigStatus = !signature
    ? "Chưa xác minh chữ ký số"
    : signature.status === "valid"
      ? "Chữ ký số hợp lệ (CA tin cậy)"
      : signature.status === "unverified_ca"
        ? "Chữ ký hợp lệ (CA chưa xác lập chuỗi tin cậy)"
        : signature.status === "unsigned"
          ? "Chưa có chữ ký số"
          : `Cảnh báo chữ ký (${signature.status})`

  const sigDetail = signature
    ? [
        signature.signerCn ? `Người ký: ${signature.signerCn}` : "",
        signature.signerTaxCode ? `MST ký: ${signature.signerTaxCode}` : "",
        signature.validTo ? `Hiệu lực đến: ${signature.validTo.slice(0, 10)}` : ""
      ]
        .filter(Boolean)
        .join(" · ")
    : undefined

  const payload = {
    kind: "invoice",
    title: parsed.invoiceTitle || "HÓA ĐƠN GIÁ TRỊ GIA TĂNG",
    subtitle: "Bản thể hiện điện tử kết xuất bởi T-Tax Native Rust PDF Engine (Krilla)",
    templateCode: parsed.templateCode || "",
    symbol: parsed.symbol || "",
    invoiceNumber: parsed.invoiceNumber || "",
    issuedDate: parsed.issuedDate || "",
    mccqt: parsed.mccqt,
    sellerName: parsed.seller.name || "(Chưa rõ tên người bán)",
    sellerTaxCode: parsed.seller.taxCode,
    sellerAddress: parsed.seller.address,
    buyerName: parsed.buyer.name || parsed.buyer.contactName || "Khách lẻ / Không lấy hóa đơn",
    buyerTaxCode: parsed.buyer.taxCode,
    buyerAddress: parsed.buyer.address,
    paymentMethod: parsed.paymentMethod,
    currencyCode: parsed.currencyCode || "VND",
    exchangeRate: parsed.exchangeRate || "1",
    items: parsed.items.map((it, i) => ({
      index: String(it.index || i + 1),
      name: it.name || "(Hàng hóa/Dịch vụ)",
      unit: it.unit,
      quantity: it.quantity,
      unitPrice: it.unitPrice,
      preTaxAmount: Number(it.preTaxAmount || 0).toLocaleString("vi-VN"),
      vatRate: it.vatRate || "",
      vatAmount: Number(it.vatAmount ?? 0).toLocaleString("vi-VN"),
      totalAmount: Number(it.amount || 0).toLocaleString("vi-VN")
    })),
    vatBreakdown: parsed.vatBreakdown.map((v) => ({
      vatRate: v.vatRate || "KCT",
      taxableAmount: fmtVnd(v.taxableAmount, parsed.currencyCode),
      vatAmount: fmtVnd(v.vatAmount, parsed.currencyCode)
    })),
    totalBeforeVat: fmtVnd(parsed.totals.totalBeforeVat, parsed.currencyCode),
    totalDiscount: parsed.totals.totalDiscount ? fmtVnd(parsed.totals.totalDiscount, parsed.currencyCode) : undefined,
    totalVat: fmtVnd(parsed.totals.totalVat, parsed.currencyCode),
    totalPayable: fmtVnd(parsed.totals.totalPayable, parsed.currencyCode),
    totalInWords: parsed.totals.totalPayableInWords,
    signatureStatus: sigStatus,
    signatureDetail: sigDetail
  }

  const buf = tryRenderVietnamesePdfRs(payload)
  if (!buf) {
    throw new Error("T-Tax Rust PDF engine (@t-tax/engine-rs) chưa được nạp để xuất PDF native.")
  }
  return buf
}

/**
 * Generates the Audit Defense Pack cover & invoice index PDF using the pure-Rust Krilla engine.
 */
export function renderNativeAuditIndexPdf(input: AuditIndexPdfInput): Buffer {
  const buf = tryRenderVietnamesePdfRs({
    kind: "audit_index",
    ...input
  })
  if (!buf) {
    throw new Error("T-Tax Rust PDF engine (@t-tax/engine-rs) chưa được nạp để xuất mục lục PDF.")
  }
  return buf
}

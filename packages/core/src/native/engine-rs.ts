import {
  batchParseTt78Xml,
  buildZipWithManifest,
  computeImageDhash,
  engineInfo,
  exportStructuredXlsx,
  getNativeLoadInfo,
  hammingDistanceHex,
  normalizeImageNative,
  renderVietnamesePdf,
  type EngineInfo,
  type ZipManifestEntryInput,
  type ZipManifestResult
} from "@t-tax/engine-rs"
import type { ParsedEInvoice, PartyInfo, LineItemDTO, VatBreakdownEntry, RelatedInvoiceRef } from "../types.js"
import { decodeInvoiceSymbol } from "../xml/symbol-decoder.js"

export interface RustEngineStatus {
  loaded: boolean
  name?: string
  version?: string
  platform: string
  arch: string
  filename: string | null
  error: string | null
  features: string[]
}

export function getRustEngineStatus(): RustEngineStatus {
  const load = getNativeLoadInfo()
  if (!load.loaded) {
    return {
      loaded: false,
      platform: load.platform,
      arch: load.arch,
      filename: load.filename,
      error: load.error,
      features: []
    }
  }
  const info: EngineInfo | null = engineInfo()
  return {
    loaded: true,
    name: info?.name ?? "@t-tax/engine-rs",
    version: info?.version ?? "0.4.0",
    platform: info?.platform ?? load.platform,
    arch: info?.arch ?? load.arch,
    filename: load.filename,
    error: null,
    features: info?.features ?? []
  }
}

export function isRustEngineLoaded(): boolean {
  return getNativeLoadInfo().loaded
}

export interface XlsxCellStyle {
  bold?: boolean
  italic?: boolean
  fontSize?: number
  numFmt?: string
  align?: "left" | "center" | "right"
  valign?: "top" | "middle" | "bottom"
  wrapText?: boolean
  bgHex?: number
  fgHex?: number
  borderThin?: boolean
}

export interface XlsxCellSpec {
  kind: "text" | "number" | "formula" | "blank"
  valueStr?: string
  valueNum?: number
  style?: XlsxCellStyle
}

export interface XlsxRowSpec {
  height?: number
  cells: XlsxCellSpec[]
}

export interface XlsxMergeSpec {
  firstRow: number
  firstCol: number
  lastRow: number
  lastCol: number
  value: string
  style?: XlsxCellStyle
}

export interface XlsxSheetSpec {
  name: string
  columnWidths?: number[]
  merges?: XlsxMergeSpec[]
  rows: XlsxRowSpec[]
  freezeRow?: number
}

export interface XlsxWorkbookSpec {
  sheets: XlsxSheetSpec[]
}

export function tryExportStructuredXlsxRs(spec: XlsxWorkbookSpec): Buffer | null {
  if (!isRustEngineLoaded()) return null
  return exportStructuredXlsx(JSON.stringify(spec))
}

export interface RawBatchXmlOutcome {
  ok: boolean
  parsed?: {
    templateCode: string
    symbol: string
    invoiceNumber: string
    issuedDate: string
    invoiceName?: string
    mccqt?: string
    currencyCode: string
    exchangeRate: string
    paymentMethod?: string
    seller: PartyInfo
    buyer: PartyInfo
    items: LineItemDTO[]
    vatBreakdown: VatBreakdownEntry[]
    totalBeforeVat: number
    totalDiscount: number
    totalVat: number
    totalPayable: number
    totalInWords?: string
    relatedInvoice?: RelatedInvoiceRef
    arithmeticValid: boolean
    arithmeticDiff: number
    hasSignature: boolean
    signatureCount: number
  }
  error?: string
}

export function tryBatchParseTT78XmlRs(
  xmlList: string[]
): Array<{ ok: boolean; parsed?: ParsedEInvoice; error?: string }> | null {
  if (!isRustEngineLoaded()) return null
  const rawJson = batchParseTt78Xml(xmlList)
  const rawItems = JSON.parse(rawJson) as RawBatchXmlOutcome[]
  return rawItems.map((item) => {
    if (!item.ok || !item.parsed) {
      return { ok: false, error: item.error || "XML parse error" }
    }
    const p = item.parsed
    const decoded = decodeInvoiceSymbol(p.templateCode, p.symbol)
    const uniqueKey = `${p.seller.taxCode ?? ""}|${p.templateCode}|${p.symbol}|${p.invoiceNumber}`
    const parsed: ParsedEInvoice = {
      uniqueKey,
      invoiceTitle: p.invoiceName,
      templateCode: p.templateCode,
      symbol: p.symbol,
      decodedSymbol: decoded,
      invoiceNumber: p.invoiceNumber,
      issuedDate: p.issuedDate,
      currencyCode: p.currencyCode || "VND",
      exchangeRate: p.exchangeRate || "1",
      paymentMethod: p.paymentMethod,
      mccqt: p.mccqt,
      relatedInvoice: p.relatedInvoice,
      seller: p.seller,
      buyer: p.buyer,
      items: p.items,
      vatBreakdown: p.vatBreakdown,
      totals: {
        totalBeforeVat: p.totalBeforeVat,
        totalDiscount: p.totalDiscount,
        totalVat: p.totalVat,
        totalPayable: p.totalPayable,
        totalPayableInWords: p.totalInWords
      },
      hasDigitalSignature: p.hasSignature,
      rawSignatureXmlPresent: p.hasSignature
    }
    return { ok: true, parsed }
  })
}

export function tryRenderVietnamesePdfRs(doc: Record<string, unknown>): Buffer | null {
  if (!isRustEngineLoaded()) return null
  return renderVietnamesePdf(JSON.stringify(doc))
}

export function tryNormalizeImageRs(
  buffer: Buffer,
  opts: {
    format?: "png" | "jpeg" | "webp"
    maxDimension?: number
    rotateDeg?: number
    enhanceHandwriting?: boolean
    jpegQuality?: number
  }
): { buffer: Buffer; mediaType: string; width: number; height: number } | null {
  if (!isRustEngineLoaded()) return null
  const out = normalizeImageNative(buffer, JSON.stringify(opts))
  return {
    buffer: out.buffer,
    mediaType: out.mediaType,
    width: out.width,
    height: out.height
  }
}

export function tryComputeImageDhashRs(buffer: Buffer): { dhashHex: string; width: number; height: number } | null {
  if (!isRustEngineLoaded()) return null
  try {
    return computeImageDhash(buffer)
  } catch {
    return null
  }
}

export function dhashHammingDistance(hexA: string, hexB: string): number | null {
  if (!hexA || !hexB || hexA.length !== 16 || hexB.length !== 16) return null
  if (isRustEngineLoaded()) {
    try {
      return hammingDistanceHex(hexA, hexB)
    } catch {
      // fall through to JS XOR
    }
  }
  try {
    let x = BigInt(`0x${hexA}`) ^ BigInt(`0x${hexB}`)
    let dist = 0
    while (x > 0n) {
      dist += Number(x & 1n)
      x >>= 1n
    }
    return dist
  } catch {
    return null
  }
}

export function tryBuildZipWithManifestRs(
  entries: ZipManifestEntryInput[],
  includeSha256Sums = true
): ZipManifestResult | null {
  if (!isRustEngineLoaded()) return null
  return buildZipWithManifest(entries, includeSha256Sums)
}

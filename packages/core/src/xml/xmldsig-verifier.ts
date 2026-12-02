import { SignedXml } from "xml-crypto"
import { XMLParser, XMLValidator } from "fast-xml-parser"
import forge from "node-forge"
import { extractTT78Xml } from "./tt78-parser.js"
import type { XmlSignatureDetail, XmlSignatureVerification } from "../types.js"

const SIGNATURE = /<(?:[\w-]+:)?Signature\b[^>]*>[\s\S]*?<\/(?:[\w-]+:)?Signature>/g
const CERT = /<(?:[\w-]+:)?X509Certificate\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?X509Certificate>/g
const TIME = /<(?:[\w-]+:)?SigningTime\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?SigningTime>/

function field(attrs: forge.pki.CertificateField[], name: string): string | undefined {
  const attr = attrs.find((a) => a.shortName === name || a.name === name)
  return typeof attr?.value === "string" ? attr.value : undefined
}

function taxCode(cert: forge.pki.Certificate): string | undefined {
  for (const attr of cert.subject.attributes) {
    const val = String(attr.value ?? "")
    const match = val.match(/(?:MST|TaxCode|UID)[=:\s]*(\d{10}(?:-?\d{3})?)(?!\d)/i)
    if (match) return match[1]
    if ((attr.shortName === "serialNumber" || attr.name === "serialNumber") && /^\d{10}(?:-?\d{3})?$/.test(val)) return val
  }
  return undefined
}

export function verifyEInvoiceXmlSignature(rawXml: string, options: { sellerTaxCode?: string; now?: Date } = {}): XmlSignatureVerification {
  const xml = rawXml.replace(/^\uFEFF/, "").trim()
  const blocks = xml.match(SIGNATURE) ?? []
  const issues: string[] = []
  const roles: XmlSignatureDetail["role"][] = []
  const counts = new Map<string, number>()
  const ids = new Set<string>()
  const malformed = /<!DOCTYPE|<!ENTITY/i.test(xml) || XMLValidator.validate(xml) !== true
  if (!malformed) {
    const tree = new XMLParser({ preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: "", removeNSPrefix: true, parseTagValue: false }).parse(xml) as unknown
    const visit = (nodes: unknown, ancestors: string[]) => {
      if (!Array.isArray(nodes)) return
      for (const item of nodes as Array<Record<string, unknown>>) {
        for (const [tag, value] of Object.entries(item)) {
          if (tag === ":@" || tag.startsWith("#") || tag.startsWith("?")) continue
          counts.set(tag, (counts.get(tag) ?? 0) + 1)
          const attrs = item[":@"] as Record<string, unknown> | undefined
          for (const [key, id] of Object.entries(attrs ?? {})) {
            if (/^(?:Id|ID|id)$/.test(key) && typeof id === "string") {
              if (ids.has(id)) issues.push(`ID XML trùng lặp: ${id}.`)
              ids.add(id)
            }
          }
          if (tag === "Signature") {
            const parent = ancestors.at(-1)
            roles.push(parent === "NBan" && ancestors.includes("DSCKS") ? "seller" : parent === "CQT" && ancestors.includes("DSCKS") ? "tax_authority" : "other")
          }
          visit(value, [...ancestors, tag])
        }
      }
    }
    visit(tree, [])
  }
  if (malformed) issues.push("XML không hợp lệ hoặc chứa DTD/entity không được hỗ trợ.")
  if ((counts.get("DLHDon") ?? 0) > 1 || (counts.get("HDon") ?? 0) > 1) issues.push("XML chứa nhiều khối hóa đơn; từ chối xác nhận để tránh XML signature wrapping.")
  if (roles.length !== blocks.length) issues.push("Không xác định duy nhất được các khối Signature trong cây XML.")
  if (!blocks.length && !issues.length) return { status: "unsigned", sellerSigned: false, taxAuthoritySigned: false, digestMatched: false, signatureCryptographicValid: false, signatures: [], issues: ["Hóa đơn XML chưa có khối chữ ký số (<Signature>)."] }

  let sellerMst = options.sellerTaxCode
  try { sellerMst ??= extractTT78Xml(xml).seller.taxCode } catch { /* Non-invoice signed XML remains explicitly unverified. */ }
  const signatures: XmlSignatureDetail[] = blocks.map((block, index) => {
    const detail: XmlSignatureDetail = { index: index + 1, role: roles[index] ?? "other", cryptographicValid: false, invoiceDataCovered: false, referenceUris: [], trustChainVerified: false, issues: [] }
    const candidates = [...block.matchAll(CERT)]
    let certPem: string | undefined
    if (!candidates.length) detail.issues.push("Khối chữ ký thiếu X509Certificate.")
    for (const match of candidates) {
      try {
        const b64 = match[1]!.replace(/\s+/g, "")
        const pem = `-----BEGIN CERTIFICATE-----\n${b64.match(/.{1,64}/g)?.join("\n")}\n-----END CERTIFICATE-----`
        const cert = forge.pki.certificateFromPem(pem)
        // X509Data can carry a chain. Only the certificate whose key verifies this Signature is the signer.
        const verifier = new SignedXml({ publicCert: pem, getCertFromKeyInfo: () => pem })
        verifier.loadSignature(block)
        const refs = verifier.getReferences()
        if (!refs.length || refs.some((r) => r.uri && !r.uri.startsWith("#"))) throw new Error("Reference phải trỏ nội bộ XML.")
        detail.referenceUris = refs.map((r) => r.uri ?? "")
        const valid = issues.length === 0 && verifier.checkSignature(xml)
        if (!valid) continue
        certPem = pem
        detail.cryptographicValid = true
        detail.signerCn = field(cert.subject.attributes, "CN")
        detail.signerTaxCode = taxCode(cert)
        detail.signerIssuer = field(cert.issuer.attributes, "O") ?? field(cert.issuer.attributes, "CN")
        detail.validFrom = cert.validity.notBefore.toISOString()
        detail.validTo = cert.validity.notAfter.toISOString()
        detail.signingTime = block.match(TIME)?.[1]?.trim()
        const evaluatedAt = detail.signingTime ? new Date(detail.signingTime) : (options.now ?? new Date())
        if (!Number.isFinite(evaluatedAt.getTime())) detail.issues.push("SigningTime không hợp lệ.")
        else if (evaluatedAt < cert.validity.notBefore || evaluatedAt > cert.validity.notAfter) detail.issues.push(detail.signingTime ? "Thời điểm ký nằm ngoài thời hạn hiệu lực chứng thư số." : "Chứng thư số đã hết hạn hoặc chưa có hiệu lực tại thời điểm kiểm tra; XML không có SigningTime.")
        const original = (() => { try { return extractTT78Xml(xml) } catch { return undefined } })()
        detail.invoiceDataCovered = verifier.getSignedReferences().some((ref) => {
          if (!/<(?:[\w-]+:)?DLHDon\b/.test(ref)) return false
          try {
            const parsed = extractTT78Xml(/<(?:[\w-]+:)?HDon\b/.test(ref) ? ref : `<HDon>${ref}</HDon>`)
            if (!original) return false
            const signedData = (invoice: typeof parsed) => ({ version: invoice.version, invoiceTitle: invoice.invoiceTitle, templateCode: invoice.templateCode, symbol: invoice.symbol, invoiceNumber: invoice.invoiceNumber, issuedDate: invoice.issuedDate, currencyCode: invoice.currencyCode, exchangeRate: invoice.exchangeRate, paymentMethod: invoice.paymentMethod, relatedInvoice: invoice.relatedInvoice, seller: invoice.seller, buyer: invoice.buyer, items: invoice.items, vatBreakdown: invoice.vatBreakdown, totals: invoice.totals })
            return JSON.stringify(signedData(parsed)) === JSON.stringify(signedData(original))
          } catch { return false }
        })
        if (detail.role !== "tax_authority" && !detail.invoiceDataCovered) detail.issues.push("Chữ ký không bao phủ duy nhất dữ liệu DLHDon đang được đọc; không xác nhận tính toàn vẹn hóa đơn.")
        if (detail.role === "seller" && detail.signerTaxCode && sellerMst && detail.signerTaxCode.replace(/\D/g, "") !== sellerMst.replace(/\D/g, "")) detail.issues.push(`MST chứng thư người bán (${detail.signerTaxCode}) khác MST hóa đơn (${sellerMst}); kiểm tra ủy quyền ký.`)
        break
      } catch (err) {
        detail.issues.push(`Không xác thực được XMLDSig: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (!certPem) detail.issues.push("Chữ ký số XMLDSig không khớp dữ liệu/chứng thư đi kèm hoặc không được hỗ trợ.")
    return detail
  })
  for (const detail of signatures) issues.push(...detail.issues.map((issue) => `Chữ ký #${detail.index} (${detail.role}): ${issue}`))
  const allCryptoValid = signatures.length > 0 && signatures.every((s) => s.cryptographicValid)
  const allRequiredCoverage = signatures.every((s) => s.role === "tax_authority" || s.invoiceDataCovered)
  const primary = signatures.find((s) => s.role === "seller") ?? signatures[0]
  // Embedded issuer names are metadata, never a substitute for CA chain/revocation verification.
  const trustNotice = "Chưa xác minh chuỗi CA, trạng thái thu hồi OCSP/CRL hoặc dấu thời gian tin cậy; kết quả chỉ kiểm mật mã và dữ liệu được ký."
  return {
    status: allCryptoValid && allRequiredCoverage && !malformed && !issues.some((i) => /wrapping|trùng lặp|duy nhất được/.test(i)) ? "unverified_ca" : "invalid",
    sellerSigned: signatures.some((s) => s.role === "seller"),
    taxAuthoritySigned: signatures.some((s) => s.role === "tax_authority"),
    digestMatched: allCryptoValid,
    signatureCryptographicValid: allCryptoValid,
    signerCn: primary?.signerCn, signerTaxCode: primary?.signerTaxCode, signerIssuer: primary?.signerIssuer,
    validFrom: primary?.validFrom, validTo: primary?.validTo, signingTime: primary?.signingTime,
    signatures, issues: [...issues, trustNotice]
  }
}

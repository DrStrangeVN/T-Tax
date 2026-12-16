import { SignedXml } from "xml-crypto"
import { XMLParser, XMLValidator } from "fast-xml-parser"
import forge from "node-forge"
import { extractTT78Xml } from "./tt78-parser.js"
import {
  buildVnCaStore,
  verifyCertificateTrustChain,
  type CaTrustStoreOptions
} from "./vn-ca-trust-store.js"
import type { XmlSignatureDetail, XmlSignatureVerification } from "../types.js"

const SIGNATURE = /<(?:[\w-]+:)?Signature\b[^>]*>[\s\S]*?<\/(?:[\w-]+:)?Signature>/g
const CERT = /<(?:[\w-]+:)?X509Certificate\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?X509Certificate>/g
const TIME = /<(?:[\w-]+:)?SigningTime\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?SigningTime>/
const UID_OID = "0.9.2342.19200300.100.1.1"
const SERIAL_OID = "2.5.4.5"

function field(attrs: forge.pki.CertificateField[], name: string): string | undefined {
  const attr = attrs.find((a) => a.shortName === name || a.name === name)
  return typeof attr?.value === "string" ? attr.value : undefined
}

function extractMstFromAttrValue(val: string, allowBareDigits: boolean): string | undefined {
  const trimmed = val.trim()
  if (!trimmed) return undefined
  const prefixed = trimmed.match(/(?:MST|TaxCode|UID)[=:\s]*(\d{10}(?:-?\d{3})?)(?!\d)/i)
  if (prefixed) return prefixed[1]
  if (allowBareDigits) {
    const bare = trimmed.match(/^(\d{10}(?:-\d{3}|\d{3})?)$/)
    if (bare) return bare[1]
  }
  return undefined
}

function taxCode(cert: forge.pki.Certificate): string | undefined {
  // Priority 1: Official numeric UID OID (0.9.2342.19200300.100.1.1) and serialNumber (2.5.4.5)
  for (const attr of cert.subject.attributes) {
    const isUidOrSerial =
      attr.type === UID_OID ||
      attr.type === SERIAL_OID ||
      attr.shortName === "UID" ||
      attr.name === "userId" ||
      attr.shortName === "serialNumber" ||
      attr.name === "serialNumber"
    if (!isUidOrSerial) continue
    const found = extractMstFromAttrValue(String(attr.value ?? ""), true)
    if (found) return found
  }
  // Priority 2: Explicit MST:/TaxCode:/UID: label in CN / O / OU / other subject attributes
  for (const attr of cert.subject.attributes) {
    const found = extractMstFromAttrValue(String(attr.value ?? ""), false)
    if (found) return found
  }
  return undefined
}

export interface VerifyXmlSignatureOptions extends CaTrustStoreOptions {
  sellerTaxCode?: string
  now?: Date
}

export function verifyEInvoiceXmlSignature(
  rawXml: string,
  options: VerifyXmlSignatureOptions = {}
): XmlSignatureVerification {
  const xml = rawXml.replace(/^\uFEFF/, "").trim()
  const blocks = xml.match(SIGNATURE) ?? []
  const issues: string[] = []
  const roles: XmlSignatureDetail["role"][] = []
  const counts = new Map<string, number>()
  const ids = new Set<string>()
  const malformed = /<!DOCTYPE|<!ENTITY/i.test(xml) || XMLValidator.validate(xml) !== true
  if (!malformed) {
    const tree = new XMLParser({
      preserveOrder: true,
      ignoreAttributes: false,
      attributeNamePrefix: "",
      removeNSPrefix: true,
      parseTagValue: false
    }).parse(xml) as unknown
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
            roles.push(
              parent === "NBan" && ancestors.includes("DSCKS")
                ? "seller"
                : parent === "CQT" && ancestors.includes("DSCKS")
                  ? "tax_authority"
                  : "other"
            )
          }
          visit(value, [...ancestors, tag])
        }
      }
    }
    visit(tree, [])
  }
  if (malformed) issues.push("XML không hợp lệ hoặc chứa DTD/entity không được hỗ trợ.")
  if ((counts.get("DLHDon") ?? 0) > 1 || (counts.get("HDon") ?? 0) > 1) {
    issues.push("XML chứa nhiều khối hóa đơn; từ chối xác nhận để tránh XML signature wrapping.")
  }
  if (roles.length !== blocks.length) {
    issues.push("Không xác định duy nhất được các khối Signature trong cây XML.")
  }
  if (!blocks.length && !issues.length) {
    return {
      status: "unsigned",
      sellerSigned: false,
      taxAuthoritySigned: false,
      digestMatched: false,
      signatureCryptographicValid: false,
      signatures: [],
      issues: ["Hóa đơn XML chưa có khối chữ ký số (<Signature>)."]
    }
  }

  let sellerMst = options.sellerTaxCode
  try {
    sellerMst ??= extractTT78Xml(xml).seller.taxCode
  } catch {
    /* Non-invoice signed XML remains explicitly unverified. */
  }

  const { store: caStore, bundledIntermediates } = buildVnCaStore(options)

  const signatures: XmlSignatureDetail[] = blocks.map((block, index) => {
    const detail: XmlSignatureDetail = {
      index: index + 1,
      role: roles[index] ?? "other",
      cryptographicValid: false,
      invoiceDataCovered: false,
      referenceUris: [],
      trustChainVerified: false,
      timeValid: false,
      issues: []
    }
    const candidates = [...block.matchAll(CERT)]
    const parsedChainCerts: Array<{ pem: string; cert: forge.pki.Certificate }> = []
    for (const match of candidates) {
      try {
        const b64 = match[1]!.replace(/\s+/g, "")
        const pem = `-----BEGIN CERTIFICATE-----\n${b64.match(/.{1,64}/g)?.join("\n")}\n-----END CERTIFICATE-----`
        const cert = forge.pki.certificateFromPem(pem)
        parsedChainCerts.push({ pem, cert })
      } catch {
        // Ignore unparseable extra cert in X509Data
      }
    }

    let certPem: string | undefined
    if (!candidates.length) detail.issues.push("Khối chữ ký thiếu X509Certificate.")

    for (const { pem, cert } of parsedChainCerts) {
      try {
        // X509Data can carry a chain. Only the certificate whose key verifies this Signature is the signer.
        const verifier = new SignedXml({ publicCert: pem, getCertFromKeyInfo: () => pem })
        verifier.loadSignature(block)
        const refs = verifier.getReferences()
        if (!refs.length || refs.some((r) => r.uri && !r.uri.startsWith("#"))) {
          throw new Error("Reference phải trỏ nội bộ XML.")
        }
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
        const signingTimeMatch = block.match(TIME)
        const hasSigningTimeTag = signingTimeMatch !== null
        detail.signingTime = signingTimeMatch?.[1]?.trim()

        const parseStrictSigningTime = (raw: string): Date | null => {
          if (!raw) return null
          const isoDateMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/)
          const dt = new Date(raw)
          if (!Number.isFinite(dt.getTime())) return null
          if (isoDateMatch) {
            const y = Number(isoDateMatch[1])
            const m = Number(isoDateMatch[2])
            const d = Number(isoDateMatch[3])
            // Reject rolled-over impossible calendar dates like 2026-02-31
            const check = new Date(Date.UTC(y, m - 1, d))
            if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
              return null
            }
          }
          return dt
        }

        const evaluatedAt = hasSigningTimeTag
          ? parseStrictSigningTime(detail.signingTime ?? "")
          : (options.now ?? new Date())
        if (!evaluatedAt || !Number.isFinite(evaluatedAt.getTime())) {
          detail.timeValid = false
          detail.issues.push("SigningTime không hợp lệ.")
        } else if (evaluatedAt < cert.validity.notBefore || evaluatedAt > cert.validity.notAfter) {
          detail.timeValid = false
          detail.issues.push(
            hasSigningTimeTag
              ? "Thời điểm ký nằm ngoài thời hạn hiệu lực chứng thư số."
              : "Chứng thư số đã hết hạn hoặc chưa có hiệu lực tại thời điểm kiểm tra; XML không có SigningTime."
          )
        } else {
          detail.timeValid = true
        }

        // Verify cryptographic certificate trust chain against Vietnam/Public CA trust store
        if (detail.timeValid && evaluatedAt) {
          const intermediates = parsedChainCerts.filter((c) => c.cert !== cert).map((c) => c.cert)
          const chainCheck = verifyCertificateTrustChain({
            leafCert: cert,
            intermediateCerts: intermediates,
            bundledIntermediates,
            evaluatedAt,
            store: caStore
          })
          detail.trustChainVerified = chainCheck.verified
          if (chainCheck.trustedCaSubject) {
            detail.trustedCaSubject = chainCheck.trustedCaSubject
          }
        }

        const original = (() => {
          try {
            return extractTT78Xml(xml)
          } catch {
            return undefined
          }
        })()
        detail.invoiceDataCovered = verifier.getSignedReferences().some((ref) => {
          if (!/<(?:[\w-]+:)?DLHDon\b/.test(ref)) return false
          try {
            const parsed = extractTT78Xml(/<(?:[\w-]+:)?HDon\b/.test(ref) ? ref : `<HDon>${ref}</HDon>`)
            if (!original) return false
            const signedData = (invoice: typeof parsed) => ({
              version: invoice.version,
              invoiceTitle: invoice.invoiceTitle,
              templateCode: invoice.templateCode,
              symbol: invoice.symbol,
              invoiceNumber: invoice.invoiceNumber,
              issuedDate: invoice.issuedDate,
              currencyCode: invoice.currencyCode,
              exchangeRate: invoice.exchangeRate,
              paymentMethod: invoice.paymentMethod,
              relatedInvoice: invoice.relatedInvoice,
              seller: invoice.seller,
              buyer: invoice.buyer,
              items: invoice.items,
              vatBreakdown: invoice.vatBreakdown,
              totals: invoice.totals
            })
            return JSON.stringify(signedData(parsed)) === JSON.stringify(signedData(original))
          } catch {
            return false
          }
        })
        if (detail.role !== "tax_authority" && !detail.invoiceDataCovered) {
          detail.issues.push("Chữ ký không bao phủ duy nhất dữ liệu DLHDon đang được đọc; không xác nhận tính toàn vẹn hóa đơn.")
        }
        if (
          detail.role === "seller" &&
          detail.signerTaxCode &&
          sellerMst &&
          detail.signerTaxCode.replace(/\D/g, "") !== sellerMst.replace(/\D/g, "")
        ) {
          detail.issues.push(
            `MST chứng thư người bán (${detail.signerTaxCode}) khác MST hóa đơn (${sellerMst}); kiểm tra ủy quyền ký.`
          )
        }
        break
      } catch (err) {
        detail.issues.push(`Không xác thực được XMLDSig: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (!certPem) {
      detail.issues.push("Chữ ký số XMLDSig không khớp dữ liệu/chứng thư đi kèm hoặc không được hỗ trợ.")
    }
    return detail
  })

  for (const detail of signatures) {
    issues.push(...detail.issues.map((issue) => `Chữ ký #${detail.index} (${detail.role}): ${issue}`))
  }

  const allCryptoValid = signatures.length > 0 && signatures.every((s) => s.cryptographicValid)
  const allRequiredCoverage = signatures.every((s) => s.role === "tax_authority" || s.invoiceDataCovered)
  const allTimeValid = signatures.length > 0 && signatures.every((s) => s.timeValid === true)
  const allTrustChainValid = signatures.length > 0 && signatures.every((s) => s.trustChainVerified === true)
  const hasStructuralIssue = malformed || issues.some((i) => /wrapping|trùng lặp|duy nhất được/.test(i))
  const primary = signatures.find((s) => s.role === "seller") ?? signatures[0]

  // CRITICAL: Expired certs, not-yet-valid certs, invalid SigningTime, broken crypto, or wrapping ALWAYS return "invalid"!
  const status: XmlSignatureVerification["status"] =
    !allCryptoValid || !allRequiredCoverage || !allTimeValid || hasStructuralIssue
      ? "invalid"
      : allTrustChainValid
        ? "valid"
        : "unverified_ca"

  const finalIssues = [...issues]
  if (status === "unverified_ca") {
    // Embedded issuer names are metadata, never a substitute for CA chain/revocation verification.
    finalIssues.push(
      "Chưa xác minh được chuỗi CA trong kho chứng thư tin cậy (hoặc chưa cấu hình gói CA Việt Nam); kết quả chỉ kiểm mật mã và thời hạn hiệu lực."
    )
  }

  return {
    status,
    sellerSigned: signatures.some((s) => s.role === "seller"),
    taxAuthoritySigned: signatures.some((s) => s.role === "tax_authority"),
    digestMatched: allCryptoValid,
    signatureCryptographicValid: allCryptoValid,
    signerCn: primary?.signerCn,
    signerTaxCode: primary?.signerTaxCode,
    signerIssuer: primary?.signerIssuer,
    validFrom: primary?.validFrom,
    validTo: primary?.validTo,
    signingTime: primary?.signingTime,
    signatures,
    issues: finalIssues
  }
}

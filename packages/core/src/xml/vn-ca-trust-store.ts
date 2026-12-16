import { existsSync, readFileSync } from "node:fs"
import { rootCertificates } from "node:tls"
import forge from "node-forge"
import { BUNDLED_VN_INTERMEDIATE_CAS, BUNDLED_VN_ROOT_CAS } from "./vn-root-ca-bundle.js"

export interface VnPublicCaDescriptor {
  id: string
  name: string
  organization: string
  oidOrPrefix?: string
  note: string
}

/**
 * Registry of Vietnam National Root CA (NEAC/MIC) & licensed public CA providers used on TT78 / NĐ 70 e-invoices.
 * Cryptographic trust is NEVER inferred from issuer name strings — certificates MUST verify cryptographically
 * against an actual PEM root/intermediate loaded in the trust store.
 */
export const VN_PUBLIC_CA_REGISTRY: readonly VnPublicCaDescriptor[] = [
  { id: "mic-root-ca", name: "Vietnam National Root CA (MIC/NEAC)", organization: "Ministry of Information and Communications", note: "Root CA Quốc gia Việt Nam (rootca.gov.vn)" },
  { id: "vnpt-ca", name: "VNPT-CA", organization: "VNPT", note: "Tổ chức cung cấp dịch vụ chứng thực chữ ký số công cộng VNPT-CA" },
  { id: "viettel-ca", name: "Viettel-CA", organization: "Viettel", note: "Tổ chức cung cấp dịch vụ chứng thực chữ ký số công cộng Viettel-CA" },
  { id: "bkav-ca", name: "BkavCA", organization: "Bkav", note: "Tổ chức cung cấp dịch vụ chứng thực chữ ký số công cộng BkavCA" },
  { id: "fpt-ca", name: "FPT-CA", organization: "FPT IS", note: "Tổ chức cung cấp dịch vụ chứng thực chữ ký số công cộng FPT-CA" },
  { id: "misa-ca", name: "MISA-CA", organization: "MISA", note: "Tổ chức cung cấp dịch vụ chứng thực chữ ký số công cộng MISA-CA" },
  { id: "ca2", name: "CA2 (NACENCOMM)", organization: "NACENCOMM", note: "Tổ chức cung cấp dịch vụ chứng thực chữ ký số công cộng CA2" },
  { id: "newca", name: "NewCA", organization: "NewTel-CA", note: "Tổ chức cung cấp dịch vụ chứng thực chữ ký số công cộng NewCA" },
  { id: "easyca", name: "EasyCA (SoftDreams)", organization: "SoftDreams", note: "Tổ chức cung cấp dịch vụ chứng thực chữ ký số công cộng EasyCA" },
  { id: "fastca", name: "FastCA", organization: "FastCA", note: "Tổ chức cung cấp dịch vụ chứng thực chữ ký số công cộng FastCA" },
  { id: "smartsign", name: "Vina-CA / SmartSign", organization: "Vina-CA", note: "Tổ chức cung cấp dịch vụ chứng thực chữ ký số công cộng SmartSign" },
  { id: "trustca", name: "TrustCA / LCS-CA / I-CA / WinCA", organization: "Licensed VN CAs", note: "Các tổ chức CA công cộng được Bộ TT&TT cấp phép" }
]

const PEM_BLOCK_RE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g

const customTrustedPems: string[] = []

export function extractPemBlocks(rawBundle: string): string[] {
  return (rawBundle.match(PEM_BLOCK_RE) ?? []).map((p) => p.trim())
}

/**
 * Registers additional trusted CA PEM certificate(s) (e.g. Vietnam National Root CA / VNPT-CA / Viettel-CA bundle)
 * at runtime for XMLDSig chain verification.
 */
export function registerTrustedCaPems(pems: string[]): number {
  let added = 0
  for (const raw of pems) {
    for (const block of extractPemBlocks(raw)) {
      if (!customTrustedPems.includes(block)) {
        customTrustedPems.push(block)
        added += 1
      }
    }
  }
  return added
}

export function clearCustomTrustedCaPems(): void {
  customTrustedPems.length = 0
}

export function loadPemBundleFromFile(filePath: string): string[] {
  if (!filePath || !existsSync(filePath)) return []
  return extractPemBlocks(readFileSync(filePath, "utf8"))
}

export interface CaTrustStoreOptions {
  trustedCaPems?: string[]
  trustedCaBundlePath?: string
  includeSystemRoots?: boolean
  includeBundledVnRoots?: boolean
}

let cachedBundledIntermediates: forge.pki.Certificate[] | null = null
function getBundledVnIntermediateCerts(): forge.pki.Certificate[] {
  if (!cachedBundledIntermediates) {
    cachedBundledIntermediates = []
    for (const entry of BUNDLED_VN_INTERMEDIATE_CAS) {
      try {
        cachedBundledIntermediates.push(forge.pki.certificateFromPem(entry.pem))
      } catch {
        // ignore unparseable entry
      }
    }
  }
  return cachedBundledIntermediates
}

/**
 * Builds a node-forge CAStore combining:
 * 1. Explicit `trustedCaPems` passed per verification call
 * 2. Runtime registered PEMs (`registerTrustedCaPems`)
 * 3. Optional PEM bundle file (`trustedCaBundlePath` or `process.env.TTAX_VN_CA_BUNDLE`)
 * 4. Official bundled Vietnam National Root CAs (MIC/NEAC `rootca.gov.vn`) when `includeBundledVnRoots !== false`
 * 5. Node.js/OpenSSL built-in public root certificates (`tls.rootCertificates`) when `includeSystemRoots !== false`
 */
export function buildVnCaStore(opts: CaTrustStoreOptions = {}): {
  store: forge.pki.CAStore
  certCount: number
  bundledIntermediates: forge.pki.Certificate[]
} {
  const allPems: string[] = []
  const seen = new Set<string>()
  const pushPems = (items: readonly string[]) => {
    for (const raw of items) {
      for (const block of extractPemBlocks(raw)) {
        if (!seen.has(block)) {
          seen.add(block)
          allPems.push(block)
        }
      }
    }
  }

  if (opts.trustedCaPems?.length) pushPems(opts.trustedCaPems)
  if (customTrustedPems.length) pushPems(customTrustedPems)

  const bundlePath = opts.trustedCaBundlePath || process.env.TTAX_VN_CA_BUNDLE
  if (bundlePath) {
    try {
      pushPems(loadPemBundleFromFile(bundlePath))
    } catch {
      // Ignore unreadable custom bundle path cleanly
    }
  }

  if (opts.includeBundledVnRoots !== false) {
    pushPems(BUNDLED_VN_ROOT_CAS.map((c) => c.pem))
  }

  if (opts.includeSystemRoots !== false) {
    pushPems(rootCertificates)
  }

  const parsed: forge.pki.Certificate[] = []
  for (const pem of allPems) {
    try {
      parsed.push(forge.pki.certificateFromPem(pem))
    } catch {
      // Skip non-RSA/ECDSA cert formats unsupported by node-forge (e.g. Ed25519 system roots)
    }
  }

  return {
    store: forge.pki.createCaStore(parsed),
    certCount: parsed.length,
    bundledIntermediates: opts.includeBundledVnRoots !== false ? getBundledVnIntermediateCerts() : []
  }
}

function formatCertName(attrs: forge.pki.CertificateField[]): string | undefined {
  const cn = attrs.find((a) => a.shortName === "CN" || a.name === "commonName")?.value
  const org = attrs.find((a) => a.shortName === "O" || a.name === "organizationName")?.value
  const val = cn || org
  return val ? String(val) : undefined
}

function runVerifyChain(
  store: forge.pki.CAStore,
  chain: forge.pki.Certificate[],
  evaluatedAt: Date
): { verified: boolean; trustedCaSubject?: string; error?: string } {
  let matchedAnchor: string | undefined
  try {
    const ok = forge.pki.verifyCertificateChain(store, chain, {
      validityCheckDate: evaluatedAt,
      verify: (verified, depth, certs) => {
        // NEVER override a verification failure — return false to reject untrusted/invalid chains!
        if (verified !== true) return false
        if (depth === 0 && certs.length > 0) {
          const top = certs[certs.length - 1]
          if (top) {
            if (store.hasCertificate(top)) {
              matchedAnchor = formatCertName(top.subject.attributes) ?? "Trusted CA"
            } else {
              const rawIssuer = store.getIssuer(top) as
                | forge.pki.Certificate
                | forge.pki.Certificate[]
                | null
              const candidates = Array.isArray(rawIssuer) ? rawIssuer : rawIssuer ? [rawIssuer] : []
              const anchor =
                candidates.find((c) => {
                  try {
                    return c.verify(top)
                  } catch {
                    return false
                  }
                }) ?? candidates[0]
              matchedAnchor =
                (anchor ? formatCertName(anchor.subject.attributes) : undefined) ??
                formatCertName(top.issuer.attributes) ??
                "Trusted CA"
            }
          }
        }
        return true
      }
    })
    return ok === true ? { verified: true, trustedCaSubject: matchedAnchor } : { verified: false }
  } catch (err) {
    return {
      verified: false,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

export function verifyCertificateTrustChain(params: {
  leafCert: forge.pki.Certificate
  intermediateCerts?: forge.pki.Certificate[]
  bundledIntermediates?: forge.pki.Certificate[]
  evaluatedAt: Date
  store: forge.pki.CAStore
}): { verified: boolean; trustedCaSubject?: string; error?: string } {
  const embeddedChain: forge.pki.Certificate[] = [params.leafCert]
  for (const extra of params.intermediateCerts ?? []) {
    if (extra !== params.leafCert) embeddedChain.push(extra)
  }

  const direct = runVerifyChain(params.store, embeddedChain, params.evaluatedAt)
  if (direct.verified) return direct

  // Vietnamese TT78 / NĐ 70 e-invoices frequently embed only the leaf X509Certificate without the licensed Sub-CA.
  // Match bundled official Sub-CA intermediates that cryptographically signed the leaf (still verified to a Root CA!).
  const candidates = params.bundledIntermediates ?? []
  for (const sub of candidates) {
    if (sub === params.leafCert) continue
    let issuedLeaf = false
    try {
      issuedLeaf = params.leafCert.isIssuer(sub) && sub.verify(params.leafCert)
    } catch {
      issuedLeaf = false
    }
    if (!issuedLeaf) continue
    const res = runVerifyChain(params.store, [params.leafCert, sub], params.evaluatedAt)
    if (res.verified) return res
  }

  return direct
}

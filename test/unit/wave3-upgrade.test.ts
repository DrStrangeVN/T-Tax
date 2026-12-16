import { afterEach, describe, expect, it, vi } from "vitest"
import { createServer as createHttpServer } from "node:http"
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import forge from "node-forge"
import { SignedXml } from "xml-crypto"
import {
  BUNDLED_VN_INTERMEDIATE_CAS,
  BUNDLED_VN_ROOT_CAS,
  buildVnCaStore,
  computeCitDeclaration03,
  computeFinancialStatements,
  computeHkdDeclaration01Cnkd,
  computeMonthlyPit,
  computePitDeclaration05,
  computeVatDeclaration01,
  CrossFormatSecretCodec,
  DEFAULT_VN_LEGAL_RULES,
  downloadGdtInvoiceXmlZip,
  isLegalRuleExpired,
  normalizeCrmInvoicePayload,
  normalizeVatRateCode,
  queryGdtInvoices,
  renderHtkk01CnkdXml,
  renderHtkk05TncnXml,
  replayInventoryMovements,
  suggestCitSmeRate,
  verifyCertificateTrustChain,
  verifyEInvoiceXmlSignature
} from "@t-tax/core"
import { openTTaxDatabase, TTaxService, VaultStorage } from "@t-tax/db"
import {
  Client,
  DEFAULT_TTAX_MCP_PORT,
  invokeBuiltInMcpTool,
  resolveTHubMcpTokensPath,
  StreamableHTTPClientTransport,
  syncTHubMcpToken,
  TTAX_MCP_TOOL_CATALOG,
  TTaxLocalMcpHttpHost
} from "@t-tax/mcp"

const safeStorageState = vi.hoisted(() => ({
  available: true,
  throwOnDecrypt: false
}))

vi.mock("../../apps/desktop/node_modules/electron/index.js", () => ({
  safeStorage: {
    isEncryptionAvailable: () => safeStorageState.available,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (buf: Buffer) => {
      if (safeStorageState.throwOnDecrypt) throw new Error("macOS Keychain ACL invalidated after ad-hoc rebuild")
      return buf.toString("utf8").replace(/^enc:/, "")
    }
  }
}))

function buildSampleXml(signingTime?: string): string {
  const sigTimeBlock = signingTime
    ? `<Object><SignatureProperties><SignatureProperty><SigningTime>${signingTime}</SigningTime></SignatureProperty></SignatureProperties></Object>`
    : ""
  return `<HDon><DLHDon Id="InvoiceData"><TTChung><KHMSHDon>1</KHMSHDon><KHHDon>C26TAA</KHHDon><SHDon>0000123</SHDon><NLap>2026-06-15</NLap><DVTTe>VND</DVTTe><TGia>1</TGia><HTTToan>Chuyển khoản</HTTToan></TTChung><NDHDon><NBan><Ten>CONG TY TNHH TEST VN</Ten><MST>0312345678</MST></NBan><NMua><Ten>KHACH HANG A</Ten><MST>0109998888</MST></NMua><DSHHDVu><HHDVu><TChat>1</TChat><STT>1</STT><THHDVu>Dịch vụ kế toán</THHDVu><SLuong>1</SLuong><DGia>10000000</DGia><ThTien>10000000</ThTien><TSuat>8%</TSuat></HHDVu></DSHHDVu><TToan><TgTCThue>10000000</TgTCThue><TgTThue>800000</TgTThue><TgTTTBSo>10800000</TgTTTBSo></TToan></NDHDon></DLHDon><DSCKS><NBan>${sigTimeBlock}</NBan><CQT></CQT></DSCKS></HDon>`
}

function createCaHierarchyAndSign(opts: {
  uidOidMst?: string
  notBefore: Date
  notAfter: Date
  signingTime?: string
}): { signedXml: string; rootCaPem: string } {
  const rootKeys = forge.pki.rsa.generateKeyPair(2048)
  const rootCert = forge.pki.createCertificate()
  rootCert.publicKey = rootKeys.publicKey
  rootCert.serialNumber = "01"
  rootCert.validity.notBefore = new Date("2020-01-01T00:00:00Z")
  rootCert.validity.notAfter = new Date("2040-01-01T00:00:00Z")
  const rootAttrs = [
    { name: "commonName", value: "Vietnam National Root CA Test" },
    { name: "organizationName", value: "MIC NEAC Test" },
    { name: "countryName", value: "VN" }
  ]
  rootCert.setSubject(rootAttrs)
  rootCert.setIssuer(rootAttrs)
  rootCert.setExtensions([{ name: "basicConstraints", cA: true }])
  rootCert.sign(rootKeys.privateKey, forge.md.sha256.create())

  const leafKeys = forge.pki.rsa.generateKeyPair(2048)
  const leafCert = forge.pki.createCertificate()
  leafCert.publicKey = leafKeys.publicKey
  leafCert.serialNumber = "02"
  leafCert.validity.notBefore = opts.notBefore
  leafCert.validity.notAfter = opts.notAfter
  const leafSubject: forge.pki.CertificateField[] = [
    { name: "commonName", value: "CONG TY TNHH TEST VN" },
    { name: "countryName", value: "VN" }
  ]
  if (opts.uidOidMst) {
    // Official numeric UID OID 0.9.2342.19200300.100.1.1 carrying bare or prefixed MST
    leafSubject.push({ type: "0.9.2342.19200300.100.1.1", value: opts.uidOidMst })
  }
  leafCert.setSubject(leafSubject)
  leafCert.setIssuer(rootAttrs)
  leafCert.setExtensions([{ name: "basicConstraints", cA: false }])
  leafCert.sign(rootKeys.privateKey, forge.md.sha256.create())

  const rootCaPem = forge.pki.certificateToPem(rootCert)
  const leafPem = forge.pki.certificateToPem(leafCert)
  const leafB64 = leafPem.replace(/-----BEGIN CERTIFICATE-----|-----END CERTIFICATE-----|\s+/g, "")

  const sig = new SignedXml({
    privateKey: forge.pki.privateKeyToPem(leafKeys.privateKey),
    publicCert: leafPem,
    canonicalizationAlgorithm: "http://www.w3.org/2001/10/xml-exc-c14n#",
    signatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"
  })
  sig.addReference({
    xpath: "//*[local-name()='DLHDon']",
    digestAlgorithm: "http://www.w3.org/2001/04/xmlenc#sha256",
    transforms: ["http://www.w3.org/2001/10/xml-exc-c14n#"]
  })
  sig.keyInfoProvider = {
    getKeyInfo: () => `<X509Data><X509Certificate>${leafB64}</X509Certificate></X509Data>`,
    getKey: () => Buffer.from(leafPem)
  } as never

  sig.computeSignature(buildSampleXml(), {
    location: { reference: "//*[local-name()='DSCKS']/*[local-name()='NBan']", action: "append" }
  })
  let signedXml = sig.getSignedXml()
  if (opts.signingTime) {
    signedXml = signedXml.replace(
      "</Signature>",
      `<Object><SignatureProperties><SignatureProperty><SigningTime>${opts.signingTime}</SigningTime></SignatureProperty></SignatureProperties></Object></Signature>`
    )
  }
  return { signedXml, rootCaPem }
}

afterEach(() => {
  vi.restoreAllMocks()
  safeStorageState.available = true
  safeStorageState.throwOnDecrypt = false
})

describe("Wave 3 — Security, Secret Cross-Read & Crash Safety", () => {
  it("cross-reads Desktop (aes:) and Web (v1:) .ttax_secret formats and survives Keychain decrypt crashes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ttax-secret-cross-"))
    try {
      const desktopCodec = new CrossFormatSecretCodec({ dataDir: dir, defaultFormat: "aes" })
      const webCodec = new CrossFormatSecretCodec({ dataDir: dir, defaultFormat: "v1" })

      const encDesktop = desktopCodec.encrypt("secret-from-desktop")
      const encWeb = webCodec.encrypt("secret-from-web")
      expect(encDesktop).toMatch(/^aes:/)
      expect(encWeb).toMatch(/^v1:/)

      // Cross-read both directions seamlessly on same dataDir
      expect(webCodec.decrypt(encDesktop)).toBe("secret-from-desktop")
      expect(desktopCodec.decrypt(encWeb)).toBe("secret-from-web")
      expect(desktopCodec.decrypt("aes:broken:envelope")).toBe("")

      // Crash-safe SecretVault when Electron safeStorage.decryptString throws after ad-hoc rebuild
      const { SecretVault } = await import("../../apps/desktop/src/main/secrets.js")
      const vault = new SecretVault(dir)
      const osStored = vault.encrypt("my-keychain-token")
      expect(osStored).toMatch(/^os:/)
      expect(vault.decrypt(osStored)).toBe("my-keychain-token")

      safeStorageState.throwOnDecrypt = true
      expect(() => vault.decrypt(osStored)).not.toThrow()
      expect(vault.decrypt(osStored)).toBe("")
      expect(vault.lastDecryptWarning).toContain("Keychain")
      // Still cross-reads Web v1: secrets even when Keychain fails!
      expect(vault.decrypt(encWeb)).toBe("secret-from-web")

      // Ad-hoc macOS mode (skipOsKeychain: true): writes aes: directly & skips blocking os: decrypt without throwing
      const adHocVault = new SecretVault(dir, { skipOsKeychain: true })
      const adHocStored = adHocVault.encrypt("ad-hoc-mcp-token")
      expect(adHocStored).toMatch(/^aes:/)
      expect(adHocVault.decrypt(adHocStored)).toBe("ad-hoc-mcp-token")
      expect(adHocVault.decrypt(osStored)).toBe("")
      expect(adHocVault.lastDecryptWarning).toContain("Ad-hoc")
      expect(adHocVault.decrypt(encWeb)).toBe("secret-from-web")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("enforces loopback bind policy, /api/auth rate limits, bounded sessions, body caps, and live MCP workspace switch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ttax-web-p0-"))
    const prevEnv = {
      data: process.env.TTAX_DATA_DIR,
      userData: process.env.TTAX_USER_DATA_DIR,
      noListen: process.env.TTAX_NO_LISTEN,
      token: process.env.TTAX_WEB_TOKEN,
      maxRpc: process.env.TTAX_MAX_RPC_BODY_BYTES,
      maxBak: process.env.TTAX_MAX_BACKUP_BODY_BYTES
    }
    vi.resetModules()
    process.env.TTAX_USER_DATA_DIR = dir
    process.env.TTAX_DATA_DIR = dir
    process.env.TTAX_NO_LISTEN = "1"
    process.env.TTAX_WEB_TOKEN = "p0-test-secret"
    process.env.TTAX_MAX_RPC_BODY_BYTES = "2048"
    process.env.TTAX_MAX_BACKUP_BODY_BYTES = "2048"

    const web = await import("../../apps/web/src/server.js")
    try {
      // 1. Bind policy: default 127.0.0.1, refuse unauthenticated 0.0.0.0, allow authenticated 0.0.0.0
      expect(web.resolveWebBindConfig({}).host).toBe("127.0.0.1")
      expect(() => web.resolveWebBindConfig({ HOST: "0.0.0.0" })).toThrow(/Refusing to bind/)
      expect(web.resolveWebBindConfig({ HOST: "0.0.0.0", TTAX_WEB_TOKEN: "tok" })).toMatchObject({
        host: "0.0.0.0",
        tokenRequired: true
      })

      const authHeaders = { Authorization: "Bearer p0-test-secret", "Content-Type": "application/json" }

      // 2. Body size caps on /api/rpc and /api/backup/restore -> 413 / 400
      const bigPayload = JSON.stringify({ method: "listWorkspaces", args: ["x".repeat(3000)] })
      const tooBigRpc = await web.app.request("/api/rpc", { method: "POST", headers: authHeaders, body: bigPayload })
      expect(tooBigRpc.status).toBe(413)

      const badJsonRpc = await web.app.request("/api/rpc", { method: "POST", headers: authHeaders, body: "{broken" })
      expect(badJsonRpc.status).toBe(400)

      const tooBigBak = await web.app.request("/api/backup/restore", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ base64: "A".repeat(3000) })
      })
      expect(tooBigBak.status).toBe(413)

      const missingBak = await web.app.request("/api/backup/restore", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({})
      })
      expect(missingBak.status).toBe(400)

      // 3. Dynamic activeWorkspaceId reflected live by webMcpHandler
      const createWsRes = await web.app.request("/api/rpc", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          method: "createWorkspace",
          args: [{ name: "Công ty Thứ Hai", taxCode: "0399887766", entityType: "enterprise", accountingRegime: "TT99_2025" }]
        })
      })
      expect(createWsRes.status).toBe(200)
      const ws2 = (await createWsRes.json()) as { id: string; taxCode: string }

      const switchRes = await web.app.request("/api/rpc", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ method: "setActiveWorkspace", args: [ws2.id] })
      })
      expect(switchRes.status).toBe(200)

      const mcpReadRes = await web.app.request("/mcp", {
        method: "POST",
        headers: {
          Host: "127.0.0.1",
          Authorization: "Bearer p0-test-secret",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "resources/read",
          params: { uri: "ttax://workspace/info" }
        })
      })
      expect(mcpReadRes.status).toBe(200)
      expect(await mcpReadRes.text()).toContain("0399887766")

      // 4. Rate limiting on POST /api/auth
      let got429 = false
      for (let i = 0; i < web.AUTH_RATE_LIMIT_MAX + 3; i++) {
        const res = await web.app.request("/api/auth", {
          method: "POST",
          headers: { Authorization: "Bearer wrong-token", "X-Forwarded-For": "10.0.0.99" }
        })
        if (res.status === 429) {
          got429 = true
          expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1)
          break
        }
      }
      expect(got429).toBe(true)
    } finally {
      web.closeWebServer()
      for (const [k, v] of Object.entries({
        TTAX_DATA_DIR: prevEnv.data,
        TTAX_USER_DATA_DIR: prevEnv.userData,
        TTAX_NO_LISTEN: prevEnv.noListen,
        TTAX_WEB_TOKEN: prevEnv.token,
        TTAX_MAX_RPC_BODY_BYTES: prevEnv.maxRpc,
        TTAX_MAX_BACKUP_BODY_BYTES: prevEnv.maxBak
      })) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("Wave 3 — MCP Port 54847, Anti-DNS-Rebinding /health & Dynamic Workspace", () => {
  it("aligns default port to 54847, enforces Host header on /health, and reflects live workspace switch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ttax-mcp-w3-"))
    const conn = openTTaxDatabase(join(dir, "ttax.db"))
    const service = new TTaxService(conn.db, conn.sqlite, new VaultStorage(join(dir, "vault")))
    const ws1 = service.ensureWorkspace()
    const ws2 = service.createWorkspace({
      name: "Second Live Workspace",
      taxCode: "0102030405",
      entityType: "enterprise",
      accountingRegime: "TT99_2025"
    })

    const host = new TTaxLocalMcpHttpHost(service, "live-tok-54847")
    expect(DEFAULT_TTAX_MCP_PORT).toBe(54847)
    expect(host.getStatus().port).toBe(54847)
    host.setDefaultWorkspaceId(ws1.id)
    const st = await host.start(0)
    try {
      // Valid localhost /health check
      const healthRes = await fetch(`http://127.0.0.1:${st.port}/health`)
      expect(healthRes.status).toBe(200)
      const healthJson = (await healthRes.json()) as Record<string, unknown>
      expect(healthJson).toMatchObject({
        ok: true,
        server: "t-tax-mcp",
        port: st.port,
        tools: TTAX_MCP_TOOL_CATALOG.length
      })

      // DNS-rebinding Host header blocked on /health with 403
      const evilStatus = await new Promise<number>((resolve, reject) => {
        import("node:http").then(({ request }) => {
          const req = request(
            { hostname: "127.0.0.1", port: st.port, path: "/health", headers: { Host: "evil.rebind.test:54847" } },
            (res) => {
              res.resume()
              resolve(res.statusCode ?? 0)
            }
          )
          req.on("error", reject)
          req.end()
        })
      })
      expect(evilStatus).toBe(403)

      // Switch workspace live WITHOUT restarting host
      host.setDefaultWorkspaceId(ws2.id)
      const client = new Client({ name: "ws-switch-test", version: "1.0.0" })
      const transport = new StreamableHTTPClientTransport(new URL(st.url), {
        requestInit: { headers: { Authorization: `Bearer ${st.bearerToken}` } }
      })
      await client.connect(transport)
      const info = await client.readResource({ uri: "ttax://workspace/info" })
      const text = info.contents[0] && "text" in info.contents[0] ? info.contents[0].text : ""
      expect(text).toContain("0102030405")
      await client.close()
    } finally {
      await host.stop()
      conn.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("Wave 3 — GDT Portal Pagination, POS /sco-query & XMLDSig Trust Store / Expiry", () => {
  it("paginates GDT invoices via state cursor (>50 invoices), queries /sco-query POS endpoints, and attaches timeout signals", async () => {
    const calledUrls: string[] = []
    const signals: Array<AbortSignal | null | undefined> = []

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input)
      calledUrls.push(url)
      signals.push(init?.signal)

      if (url.includes("/query/invoices/purchase")) {
        if (!url.includes("state=")) {
          return new Response(
            JSON.stringify({
              datas: Array.from({ length: 50 }, (_, i) => ({
                id: `std-${i + 1}`,
                nbmst: "0311111111",
                khmshdon: 1,
                khhdon: "C26TAA",
                shdon: i + 1,
                tdlap: "2026-07-01",
                nbten: "NCC",
                tgtcthue: 1000,
                tgtthue: 100,
                tgtttbso: 1100,
                tthai: 1,
                ttxly: 5
              })),
              state: "cursor-page-2"
            }),
            { status: 200 }
          )
        }
        if (url.includes("state=cursor-page-2")) {
          return new Response(
            JSON.stringify({
              datas: Array.from({ length: 25 }, (_, i) => ({
                id: `std-${i + 51}`,
                nbmst: "0311111111",
                khmshdon: 1,
                khhdon: "C26TAA",
                shdon: i + 51,
                tdlap: "2026-07-02",
                nbten: "NCC",
                tgtcthue: 1000,
                tgtthue: 100,
                tgtttbso: 1100,
                tthai: 1,
                ttxly: 5
              })),
              state: null
            }),
            { status: 200 }
          )
        }
      }

      if (url.includes("/sco-query/invoices/purchase")) {
        return new Response(
          JSON.stringify({
            datas: [
              {
                id: "sco-1",
                nbmst: "0312222222",
                khmshdon: 1,
                khhdon: "C26MAA",
                shdon: 9001,
                tdlap: "2026-07-03",
                nbten: "POS Cafe",
                tgtcthue: 50000,
                tgtthue: 4000,
                tgtttbso: 54000,
                tthai: 1,
                ttxly: 5
              }
            ],
            state: null
          }),
          { status: 200 }
        )
      }

      if (url.includes("/sco-query/invoices/export-xml")) {
        return new Response(Buffer.from("PK\x03\x04mockzip"), { status: 200 })
      }
      return new Response("not found", { status: 404 })
    })

    const rows = await queryGdtInvoices({
      token: "gdt-tok",
      direction: "input",
      fromDateDmy: "01/07/2026",
      toDateDmy: "31/07/2026"
    })
    expect(rows).toHaveLength(76) // 50 + 25 standard + 1 POS /sco-query
    expect(calledUrls.some((u) => u.includes("state=cursor-page-2"))).toBe(true)
    expect(calledUrls.some((u) => u.includes("/sco-query/invoices/purchase"))).toBe(true)
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true)

    const zipBuf = await downloadGdtInvoiceXmlZip({
      token: "gdt-tok",
      nbmst: "0312222222",
      khhdon: "C26MAA",
      shdon: 9001,
      khmshdon: 1,
      sourceEndpoint: "sco"
    })
    expect(zipBuf.byteLength).toBeGreaterThan(4)
    expect(calledUrls.some((u) => u.includes("/sco-query/invoices/export-xml"))).toBe(true)
  })

  it("validates VN CA chain to 'valid', parses numeric UID OID 0.9.2342.19200300.100.1.1, and ALWAYS returns 'invalid' on expired/not-yet-valid/bad SigningTime", () => {
    const validPkg = createCaHierarchyAndSign({
      uidOidMst: "0312345678",
      notBefore: new Date("2025-01-01T00:00:00Z"),
      notAfter: new Date("2028-01-01T00:00:00Z"),
      signingTime: "2026-06-15T10:00:00Z"
    })

    // Without CA in trust store -> unverified_ca, but numeric UID OID MST extracted!
    const withoutCa = verifyEInvoiceXmlSignature(validPkg.signedXml)
    expect(withoutCa.status).toBe("unverified_ca")
    expect(withoutCa.signerTaxCode).toBe("0312345678")
    expect(withoutCa.signatures?.[0]?.trustChainVerified).toBe(false)

    // With VN Root CA in pluggable trust store -> "valid"!
    const withCa = verifyEInvoiceXmlSignature(validPkg.signedXml, { trustedCaPems: [validPkg.rootCaPem] })
    expect(withCa.status).toBe("valid")
    expect(withCa.signatures?.[0]?.trustChainVerified).toBe(true)
    expect(withCa.signatures?.[0]?.trustedCaSubject).toContain("Vietnam National Root CA")

    // Expired cert (even with trusted CA!) MUST ALWAYS return "invalid" (never "unverified_ca")
    const expiredPkg = createCaHierarchyAndSign({
      uidOidMst: "MST:0312345678",
      notBefore: new Date("2020-01-01T00:00:00Z"),
      notAfter: new Date("2022-01-01T00:00:00Z")
    })
    expect(verifyEInvoiceXmlSignature(expiredPkg.signedXml, { now: new Date("2026-06-15T00:00:00Z") }).status).toBe("invalid")
    expect(
      verifyEInvoiceXmlSignature(expiredPkg.signedXml, {
        now: new Date("2026-06-15T00:00:00Z"),
        trustedCaPems: [expiredPkg.rootCaPem]
      }).status
    ).toBe("invalid")

    // Not-yet-valid cert MUST ALWAYS return "invalid"
    const futurePkg = createCaHierarchyAndSign({
      uidOidMst: "0312345678",
      notBefore: new Date("2030-01-01T00:00:00Z"),
      notAfter: new Date("2032-01-01T00:00:00Z")
    })
    expect(verifyEInvoiceXmlSignature(futurePkg.signedXml, { now: new Date("2026-06-15T00:00:00Z") }).status).toBe("invalid")

    // Invalid SigningTime MUST ALWAYS return "invalid"
    const badTimePkg = createCaHierarchyAndSign({
      uidOidMst: "0312345678",
      notBefore: new Date("2025-01-01T00:00:00Z"),
      notAfter: new Date("2028-01-01T00:00:00Z"),
      signingTime: "not-a-valid-date"
    })
    expect(verifyEInvoiceXmlSignature(badTimePkg.signedXml, { trustedCaPems: [badTimePkg.rootCaPem] }).status).toBe("invalid")
  })
})

describe("Wave 3 — Luật 149/2025 HKD 500M, Luật 67/2025 CIT SME Tiers & Refreshed Legal Rules", () => {
  it("computes HKD 500M boundary (=0), multi-sector proportional excess PIT, and multi-quarter conservation", () => {
    // Exact boundary: ytdRevenueVnd === 500,000,000 -> BOTH VAT and PIT = 0
    const atBoundary = computeHkdDeclaration01Cnkd({
      workspaceName: "HKD Đúng 500tr",
      workspaceTaxCode: "8310000001",
      periodLabel: "2026",
      primarySector: "dv",
      transactions: [{ id: "1", direction: "output", totalAmount: 500_000_000 }],
      ytdRevenueVnd: 500_000_000,
      annualExemptThresholdVnd: 500_000_000
    })
    expect(atBoundary.belowExemptThreshold).toBe(true)
    expect(atBoundary.totalVatTaxVnd).toBe(0)
    expect(atBoundary.totalPitTaxVnd).toBe(0)
    expect(renderHtkk01CnkdXml(atBoundary)).toContain("<ct32_TongThueGTGT>0</ct32_TongThueGTGT>")
    expect(renderHtkk01CnkdXml(atBoundary)).toContain("<ct32_TongThueTNCN>0</ct32_TongThueTNCN>")

    // Multi-sector exceeding 500M: pp=600M (1%/0.5%) + dv=400M (5%/2%) = 1B -> VAT on 1B = 26M, PIT on 500M excess = 300M*0.5% + 200M*2% = 5.5M
    const multiOver = computeHkdDeclaration01Cnkd({
      workspaceName: "HKD 1 Tỷ Đa Ngành",
      workspaceTaxCode: "8310000002",
      periodLabel: "2026",
      primarySector: "pp",
      transactions: [],
      sectorAccountTotals: {
        pp: { revenueVnd: 600_000_000, count: 10 },
        dv: { revenueVnd: 400_000_000, count: 5 }
      },
      ytdRevenueVnd: 1_000_000_000,
      annualExemptThresholdVnd: 500_000_000
    })
    expect(multiOver.belowExemptThreshold).toBe(false)
    expect(multiOver.totalVatTaxVnd).toBe(26_000_000)
    expect(multiOver.periodPitTaxableRevenueVnd).toBe(500_000_000)
    expect(multiOver.totalPitTaxVnd).toBe(5_500_000)

    // Multi-quarter conservation: Q1=300M (exempt), Q2=400M (YTD 700M, prior 300M -> excess 200M), Q3=400M (YTD 1.1B, prior 700M -> excess 400M)
    const q2 = computeHkdDeclaration01Cnkd({
      workspaceName: "HKD Quý",
      workspaceTaxCode: "8310000003",
      periodLabel: "Q2/2026",
      primarySector: "pp",
      transactions: [{ id: "q2", direction: "output", totalAmount: 400_000_000 }],
      ytdRevenueVnd: 700_000_000,
      ytdPriorRevenueVnd: 300_000_000,
      annualExemptThresholdVnd: 500_000_000
    })
    expect(q2.totalVatTaxVnd).toBe(4_000_000) // full 400M * 1%
    expect(q2.periodPitTaxableRevenueVnd).toBe(200_000_000)
    expect(q2.totalPitTaxVnd).toBe(1_000_000) // 200M * 0.5%
  })

  it("auto-suggests & guards CIT SME tiers (15%/17%/20%) per Law 67/2025/QH15 and refreshes legal rule expiry dates", () => {
    expect(suggestCitSmeRate(2_500_000_000).ratePct).toBe(15)
    expect(suggestCitSmeRate(3_000_000_000).ratePct).toBe(15)
    expect(suggestCitSmeRate(10_000_000_000).ratePct).toBe(17)
    expect(suggestCitSmeRate(50_000_000_000).ratePct).toBe(17)
    expect(suggestCitSmeRate(60_000_000_000).ratePct).toBe(20)

    const makeFs = (rev: number, exp: number) =>
      computeFinancialStatements({
        regime: "TT99_2025",
        trialBalance: [
          { code: "5111", name: "DT", nature: "credit", openingDebit: 0, openingCredit: 0, periodDebit: 0, periodCredit: rev, closingDebit: 0, closingCredit: rev },
          { code: "6427", name: "CP", nature: "debit", openingDebit: 0, openingCredit: 0, periodDebit: exp, periodCredit: 0, closingDebit: exp, closingCredit: 0 }
        ]
      })

    // Micro enterprise (2B rev) defaults to 15% when citRatePct not overridden
    const micro = computeCitDeclaration03({
      workspaceName: "DN Siêu Nhỏ",
      workspaceTaxCode: "0311111111",
      regime: "TT99_2025",
      fiscalYear: 2026,
      financialStatements: makeFs(2_000_000_000, 1_500_000_000),
      transactions: [],
      categories: [],
      counterparties: []
    })
    expect(micro.citRatePct).toBe(15)
    expect(micro.suggestedSmeCitRatePct).toBe(15)
    expect(micro.c10TotalCitPayableVnd).toBe(75_000_000)

    // Small enterprise (10B rev) claiming 15% triggers guard warning
    const mismatch = computeCitDeclaration03({
      workspaceName: "DN Nhỏ",
      workspaceTaxCode: "0312222222",
      regime: "TT99_2025",
      fiscalYear: 2026,
      financialStatements: makeFs(10_000_000_000, 8_000_000_000),
      transactions: [],
      categories: [],
      counterparties: [],
      citRatePct: 15
    })
    expect(mismatch.suggestedSmeCitRatePct).toBe(17)
    expect(mismatch.smeRateMismatchWarning).toContain("17%")

    // Legal rules refreshed & not expired in 2026
    const ref2026 = new Date("2026-12-16T00:00:00Z")
    expect(DEFAULT_VN_LEGAL_RULES.some((r) => r.ruleKey === "cit_sme_tiers_law_67_2025")).toBe(true)
    expect(DEFAULT_VN_LEGAL_RULES.every((r) => !isLegalRuleExpired(r, ref2026))).toBe(true)
  })
})

describe("Wave 3 — Hardened Fixed Assets, PIT (05/KK & 05/QTT), Inventory (152/156 + 632) & T-CRM Bridge", () => {
  it("supports TT 45/2013 pro-rata, skipped-month backfill, period reversal, and TK 711/811/214/211 disposal", () => {
    const dir = mkdtempSync(join(tmpdir(), "ttax-fa-w3-"))
    const conn = openTTaxDatabase(join(dir, "ttax.db"))
    try {
      const svc = new TTaxService(conn.db, conn.sqlite, new VaultStorage(join(dir, "vault")))
      const ws = svc.ensureWorkspace()

      // Purchased mid-month 2026-06-16 (15/30 days = 50% of 1,000,000 = 500,000 in June)
      const asset = svc.createFixedAsset(ws.id, {
        name: "Máy chủ Dell PowerEdge",
        assetType: "tscd",
        purchaseDate: "2026-06-16",
        originalCostVnd: 36_000_000,
        usefulLifeMonths: 36
      })

      // Post July first (full month 1,000,000), then backfill skipped June (pro-rata 500,000)!
      const jul = svc.runMonthlyDepreciation(ws.id, "2026-07")
      expect(jul.postedCount).toBe(1)
      expect(jul.totalAmountVnd).toBe(1_000_000)

      const junBackfill = svc.runMonthlyDepreciation(ws.id, "2026-06")
      expect(junBackfill.postedCount).toBe(1)
      expect(junBackfill.totalAmountVnd).toBe(500_000)

      // Duplicate backfill for June must be idempotent (0)
      expect(svc.runMonthlyDepreciation(ws.id, "2026-06").postedCount).toBe(0)

      const mid = svc.listFixedAssets(ws.id)[0]!
      expect(mid.accumulatedDepreciationVnd).toBe(1_500_000)
      expect(mid.depreciatedPeriods).toEqual(["2026-06", "2026-07"])

      // Reverse June run
      const rev = svc.reverseDepreciationPeriod(ws.id, "2026-06")
      expect(rev.reversedCount).toBe(1)
      expect(rev.reversedAmountVnd).toBe(500_000)
      expect(svc.listFixedAssets(ws.id)[0]!.accumulatedDepreciationVnd).toBe(1_000_000)

      // Dispose asset for 38,000,000 VND (NBV = 35,000,000 -> Gain = 3,000,000)
      const disp = svc.disposeFixedAsset(ws.id, asset.id, {
        disposalDate: "2026-08-10",
        proceedsVnd: 38_000_000,
        paymentAccount: "1121"
      })
      expect(disp.asset.status).toBe("disposed")
      expect(disp.netBookValueVnd).toBe(35_000_000)
      expect(disp.gainLossVnd).toBe(3_000_000)

      const dispEntry = svc.listJournalEntries(ws.id).find((e) => e.voucherNo === disp.voucherNo)
      expect(dispEntry).toBeDefined()
      expect(dispEntry!.lines.some((l) => l.debitAccount === "214" && l.creditAccount === "211" && l.amountVnd === 1_000_000)).toBe(true)
      expect(dispEntry!.lines.some((l) => l.debitAccount === "811" && l.creditAccount === "211" && l.amountVnd === 35_000_000)).toBe(true)
      expect(dispEntry!.lines.some((l) => l.debitAccount === "1121" && l.creditAccount === "711" && l.amountVnd === 38_000_000)).toBe(true)
    } finally {
      conn.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("computes PIT 2026 5-bracket & 10% non-contract withholding, posts VAS journals, exports 05/KK & 05/QTT HTKK XML, and works via MCP", async () => {
    // Pure calculation checks: 2026 NQ 110/2025 (15.5M personal + 6.2M dependent)
    // Gross 40M, BHXH 3.3M, 1 dependent (6.2M) -> Taxable = 40 - 3.3 - 15.5 - 6.2 = 15,000,000
    // 2026 5-bracket: 10M * 5% = 500k + 5M * 10% = 500k -> Total PIT = 1,000,000
    const calc2026 = computeMonthlyPit({
      contractType: "labor_contract",
      grossIncomeVnd: 40_000_000,
      socialInsuranceVnd: 3_300_000,
      dependentCount: 1,
      year: 2026
    })
    expect(calc2026.lawRegime).toBe("2026_NQ110_5BRACKET")
    expect(calc2026.taxableIncomeVnd).toBe(15_000_000)
    expect(calc2026.pitWithheldVnd).toBe(1_000_000)

    // Non-contract 10%: >= 2M -> 10%, < 2M -> 0, with commitment 08 -> 0
    expect(computeMonthlyPit({ contractType: "non_contract", grossIncomeVnd: 5_000_000, year: 2026 }).pitWithheldVnd).toBe(500_000)
    expect(computeMonthlyPit({ contractType: "non_contract", grossIncomeVnd: 1_900_000, year: 2026 }).pitWithheldVnd).toBe(0)
    expect(
      computeMonthlyPit({ contractType: "non_contract", grossIncomeVnd: 5_000_000, year: 2026, hasCommitment08: true }).pitWithheldVnd
    ).toBe(0)

    const dir = mkdtempSync(join(tmpdir(), "ttax-pit-w3-"))
    const conn = openTTaxDatabase(join(dir, "ttax.db"))
    try {
      const svc = new TTaxService(conn.db, conn.sqlite, new VaultStorage(join(dir, "vault")))
      const ws = svc.ensureWorkspace()

      const mcpPost = await invokeBuiltInMcpTool(svc, ws.id, "ttax_post_pit_payroll", {
        employee_name: "Nguyễn Văn An",
        employee_tax_code: "8012345678",
        contract_type: "labor_contract",
        period_ym: "2026-07",
        gross_income_vnd: 40_000_000,
        social_insurance_vnd: 3_300_000,
        dependent_count: 1
      })
      expect(mcpPost.isError).toBe(false)

      const freelancer = svc.upsertPitEmployee(ws.id, {
        fullName: "Trần Thị CTV",
        contractType: "non_contract",
        baseSalaryVnd: 5_000_000
      })
      svc.postPitPayrollEntry(ws.id, {
        employeeId: freelancer.id,
        periodYm: "2026-07",
        grossIncomeVnd: 5_000_000
      })

      const kk = svc.getPitDeclaration05(ws.id, { formCode: "05/KK-TNCN", periodYm: "2026-07" })
      expect(kk.totalEmployees).toBe(2)
      expect(kk.progressivePitVnd).toBe(1_000_000)
      expect(kk.flat10PitVnd).toBe(500_000)
      expect(kk.totalPitWithheldVnd).toBe(1_500_000)

      const kkXml = svc.exportHtkk05TncnXml(ws.id, { formCode: "05/KK-TNCN", periodYm: "2026-07" }).buffer.toString("utf8")
      expect(kkXml).toContain("<maTKhai>894</maTKhai>")
      expect(kkXml).toContain("<ct36_TongThueTNCNDaKhauTru>1500000</ct36_TongThueTNCNDaKhauTru>")

      const qttXml = svc.exportHtkk05TncnXml(ws.id, { formCode: "05/QTT-TNCN", year: 2026 }).buffer.toString("utf8")
      expect(qttXml).toContain("<maTKhai>895</maTKhai>")
      expect(qttXml).toContain("Nguyễn Văn An")
      expect(qttXml).toContain("Trần Thị CTV")

      // Verify TK 3335 credited in journal
      const ledger3335 = svc.getAccountLedger(ws.id, "3335")
      expect(ledger3335.totalCredit).toBe(1_500_000)
    } finally {
      conn.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("computes Inventory Stock Card (FIFO vs Weighted-Average), posts Nợ 632 / Có 156 COGS, blocks negative stock, and works via MCP", async () => {
    // Pure engine check: 10 @ 100k + 10 @ 200k; out 15 -> FIFO = 2,000,000 vs Weighted Avg = 2,250,000
    const fifo = replayInventoryMovements("fifo", [
      { movementType: "in", quantity: 10, unitCostVnd: 100_000 },
      { movementType: "in", quantity: 10, unitCostVnd: 200_000 },
      { movementType: "out", quantity: 15 }
    ])
    expect(fifo.steps[2]!.totalCostVnd).toBe(2_000_000)
    expect(fifo.quantityOnHand).toBe(5)
    expect(fifo.totalValueVnd).toBe(1_000_000)

    const wavg = replayInventoryMovements("weighted_average", [
      { movementType: "in", quantity: 10, unitCostVnd: 100_000 },
      { movementType: "in", quantity: 10, unitCostVnd: 200_000 },
      { movementType: "out", quantity: 15 }
    ])
    expect(wavg.steps[2]!.totalCostVnd).toBe(2_250_000)
    expect(wavg.totalValueVnd).toBe(750_000)

    const dir = mkdtempSync(join(tmpdir(), "ttax-inv-w3-"))
    const conn = openTTaxDatabase(join(dir, "ttax.db"))
    try {
      const svc = new TTaxService(conn.db, conn.sqlite, new VaultStorage(join(dir, "vault")))
      const ws = svc.ensureWorkspace()

      await invokeBuiltInMcpTool(svc, ws.id, "ttax_record_inventory_movement", {
        sku: "LAP-M4",
        item_name: "MacBook Pro M4",
        account_code: "156",
        costing_method: "fifo",
        movement_type: "in",
        movement_date: "2026-07-01",
        quantity: 2,
        unit_cost_vnd: 40_000_000,
        counter_account: "331"
      })
      await invokeBuiltInMcpTool(svc, ws.id, "ttax_record_inventory_movement", {
        sku: "LAP-M4",
        movement_type: "in",
        movement_date: "2026-07-05",
        quantity: 2,
        unit_cost_vnd: 45_000_000,
        counter_account: "331"
      })
      const outRes = await invokeBuiltInMcpTool(svc, ws.id, "ttax_record_inventory_movement", {
        sku: "LAP-M4",
        movement_type: "out",
        movement_date: "2026-07-10",
        quantity: 3
      })
      expect(outRes.isError).toBe(false)
      // FIFO COGS for 3 units = 2*40M + 1*45M = 125M
      const outStructured = outRes.structuredContent as { movement: { totalCostVnd: number }; item: { quantityOnHand: number } }
      expect(outStructured.movement.totalCostVnd).toBe(125_000_000)
      expect(outStructured.item.quantityOnHand).toBe(1)

      // Negative stock must fail cleanly
      const overRes = await invokeBuiltInMcpTool(svc, ws.id, "ttax_record_inventory_movement", {
        sku: "LAP-M4",
        movement_type: "out",
        movement_date: "2026-07-11",
        quantity: 5
      })
      expect(overRes.isError).toBe(true)

      // Verify COGS journal posted Nợ 632 / Có 156 = 125M
      const ledger632 = svc.getAccountLedger(ws.id, "632")
      expect(ledger632.totalDebit).toBe(125_000_000)

      // Stock card query via MCP
      const cardRes = await invokeBuiltInMcpTool(svc, ws.id, "ttax_list_inventory_stock", {
        sku: "LAP-M4",
        response_format: "json"
      })
      expect(cardRes.isError).toBe(false)
      expect((cardRes.structuredContent as { closingQty: number; closingValueVnd: number }).closingValueVnd).toBe(45_000_000)
    } finally {
      conn.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("bridges T-CRM (:18820) invoices idempotently (deduped by crmInvoiceId), enforces localhost SSRF guard, and round-trips backup ZIP", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ttax-crm-w3-"))
    const conn = openTTaxDatabase(join(dir, "ttax.db"))
    const crmServer = createHttpServer((req, res) => {
      if (req.headers.authorization !== "Bearer crm-local-tok") {
        res.writeHead(401)
        res.end("Unauthorized")
        return
      }
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(
        JSON.stringify({
          invoices: [
            {
              crmInvoiceId: "CRM-INV-1001",
              crmOrderCode: "ORD-2026-01",
              customerName: "Công ty TNHH Khách Hàng CRM",
              customerTaxCode: "0318889991",
              invoiceSymbol: "1C26TAA",
              invoiceNumber: "00001001",
              issuedAt: "2026-07-15",
              paymentMethod: "bank_transfer",
              paymentStatus: "paid",
              lines: [
                { name: "Gói SaaS Enterprise", quantity: 2, unitPrice: 10_000_000, vatRate: "8%" }
              ]
            }
          ]
        })
      )
    })

    await new Promise<void>((resolve) => crmServer.listen(0, "127.0.0.1", () => resolve()))
    const addr = crmServer.address()
    const crmPort = typeof addr === "object" && addr ? addr.port : 18820

    try {
      const svc = new TTaxService(conn.db, conn.sqlite, new VaultStorage(join(dir, "vault")))
      const ws = svc.ensureWorkspace()

      // 1. SSRF protection: remote host rejected
      await expect(svc.importCrmInvoices(ws.id, { crmBaseUrl: "https://evil.example.com" })).rejects.toThrow(/localhost/)

      // 2. First pull from local T-CRM -> imports 1 invoice (20M + 1.6M VAT = 21.6M)
      const first = await invokeBuiltInMcpTool(svc, ws.id, "ttax_import_crm_invoices", {
        crm_base_url: `http://127.0.0.1:${crmPort}`,
        bearer_token: "crm-local-tok"
      })
      expect(first.isError).toBe(false)
      expect(first.structuredContent).toMatchObject({ imported: 1, skippedDuplicates: 0, errors: [] })

      // 3. Second pull -> idempotent deduplication (0 imported, 1 skippedDuplicate)
      const second = await invokeBuiltInMcpTool(svc, ws.id, "ttax_import_crm_invoices", {
        crm_base_url: `http://127.0.0.1:${crmPort}`,
        bearer_token: "crm-local-tok"
      })
      expect(second.isError).toBe(false)
      expect(second.structuredContent).toMatchObject({ imported: 0, skippedDuplicates: 1, errors: [] })

      // 4. Direct ttax_receive_crm_invoice with same crmInvoiceId is also deduplicated
      const directDup = await invokeBuiltInMcpTool(svc, ws.id, "ttax_receive_crm_invoice", {
        crm_invoice_id: "CRM-INV-1001",
        customer_name: "Công ty TNHH Khách Hàng CRM",
        pre_tax_amount: 20_000_000
      })
      expect(directDup.isError).toBe(false)
      expect((directDup.structuredContent as { status: string }).status).toBe("duplicate")

      const txs = svc.listTransactions(ws.id)
      expect(txs.total).toBe(1)
      expect(txs.rows[0]!.preTaxAmount).toBe(20_000_000)
      expect(txs.rows[0]!.vatAmount).toBe(1_600_000)
      expect(txs.rows[0]!.totalAmount).toBe(21_600_000)
      expect(txs.rows[0]!.merchantTaxCode).toBe("0318889991")

      // 5. Full workspace backup & restore ZIP round-trip with new tables populated
      const emp = svc.upsertPitEmployee(ws.id, { fullName: "Backup Tester", baseSalaryVnd: 30_000_000 })
      svc.postPitPayrollEntry(ws.id, { employeeId: emp.id, periodYm: "2026-07", grossIncomeVnd: 30_000_000 })
      const item = svc.upsertInventoryItem(ws.id, { sku: "BK-01", name: "Hàng test backup" })
      svc.recordInventoryMovement(ws.id, { itemId: item.id, movementType: "in", movementDate: "2026-07-01", quantity: 5, unitCostVnd: 100_000 })
      const zip = await svc.exportBackup(ws.id)
      const restored = await svc.restoreBackup(zip)
      expect(restored.workspaceId).toBe(ws.id)
      expect(svc.listPitEmployees(ws.id)).toHaveLength(1)
      expect(svc.listInventoryItems(ws.id)).toHaveLength(1)
    } finally {
      await new Promise<void>((resolve) => crmServer.close(() => resolve()))
      conn.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("Wave 3 Review Hardening — Security, Bundled VN CAs, Real T-CRM Schema, Backfills & Invariants", () => {
  it("blocks GET /api/auth brute-force bypass, ignores untrusted X-Forwarded-For spoofing, and caps /api/export bodies", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ttax-web-hardening-"))
    const prevEnv = {
      data: process.env.TTAX_DATA_DIR,
      userData: process.env.TTAX_USER_DATA_DIR,
      noListen: process.env.TTAX_NO_LISTEN,
      token: process.env.TTAX_WEB_TOKEN,
      trustProxy: process.env.TTAX_TRUST_PROXY,
      maxRpc: process.env.TTAX_MAX_RPC_BODY_BYTES
    }
    vi.resetModules()
    process.env.TTAX_USER_DATA_DIR = dir
    process.env.TTAX_DATA_DIR = dir
    process.env.TTAX_NO_LISTEN = "1"
    process.env.TTAX_WEB_TOKEN = "hardened-secret"
    delete process.env.TTAX_TRUST_PROXY
    process.env.TTAX_MAX_RPC_BODY_BYTES = "1536"

    const web = await import("../../apps/web/src/server.js")
    try {
      // Rotating spoofed X-Forwarded-For on GET /api/auth with Bearer MUST still hit 429!
      let got429 = false
      for (let i = 0; i < web.AUTH_RATE_LIMIT_MAX + 3; i++) {
        const res = await web.app.request("/api/auth", {
          method: "GET",
          headers: {
            Authorization: `Bearer guess-${i}`,
            "X-Forwarded-For": `203.0.113.${i + 1}`
          }
        })
        if (res.status === 429) {
          got429 = true
          break
        }
      }
      expect(got429).toBe(true)

      // /api/export and /api/backup/export enforce body size cap (413) and malformed JSON (400)
      const auth = { Authorization: "Bearer hardened-secret", "Content-Type": "application/json" }
      const bigExp = await web.app.request("/api/export", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ workspaceId: "x".repeat(2000), kind: "csv" })
      })
      expect(bigExp.status).toBe(413)

      const badExp = await web.app.request("/api/backup/export", {
        method: "POST",
        headers: auth,
        body: "{not-json"
      })
      expect(badExp.status).toBe(400)
    } finally {
      web.closeWebServer()
      for (const [k, v] of Object.entries({
        TTAX_DATA_DIR: prevEnv.data,
        TTAX_USER_DATA_DIR: prevEnv.userData,
        TTAX_NO_LISTEN: prevEnv.noListen,
        TTAX_WEB_TOKEN: prevEnv.token,
        TTAX_TRUST_PROXY: prevEnv.trustProxy,
        TTAX_MAX_RPC_BODY_BYTES: prevEnv.maxRpc
      })) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("bundles verified official Vietnam National Root CAs + licensed Public CA intermediates and rejects empty/impossible SigningTime", () => {
    expect(BUNDLED_VN_ROOT_CAS.length).toBeGreaterThanOrEqual(5)
    expect(BUNDLED_VN_INTERMEDIATE_CAS.length).toBeGreaterThanOrEqual(20)

    const { store, bundledIntermediates } = buildVnCaStore({ includeSystemRoots: false })
    expect(bundledIntermediates.length).toBe(BUNDLED_VN_INTERMEDIATE_CAS.length)

    // Verify a genuine bundled Viettel-CA / MISA-CA intermediate chains to Vietnam National Root CA out of the box
    const sampleSub = bundledIntermediates.find((c) => {
      const cn = String(c.subject.getField("CN")?.value ?? "")
      return cn.includes("Viettel-CA SHA2") || cn.includes("MISA-CA SHA256")
    })
    expect(sampleSub).toBeDefined()
    const chainRes = verifyCertificateTrustChain({
      leafCert: sampleSub!,
      evaluatedAt: new Date("2026-06-15T00:00:00Z"),
      store
    })
    expect(chainRes.verified).toBe(true)
    expect(chainRes.trustedCaSubject).toContain("Vietnam National Root CA")

    // Empty <SigningTime></SigningTime> MUST be rejected as "invalid" (never fallback to now!)
    const emptySigTime = createCaHierarchyAndSign({
      uidOidMst: "MST:0312345678",
      notBefore: new Date("2025-01-01T00:00:00Z"),
      notAfter: new Date("2028-12-31T23:59:59Z"),
      signingTime: "   "
    })
    const emptyRes = verifyEInvoiceXmlSignature(emptySigTime.signedXml, {
      trustedCaPems: [emptySigTime.rootCaPem],
      includeSystemRoots: false
    })
    expect(emptyRes.status).toBe("invalid")

    // Impossible calendar date 2026-02-31 MUST be rejected as "invalid"
    const impossibleDate = createCaHierarchyAndSign({
      uidOidMst: "MST:0312345678",
      notBefore: new Date("2025-01-01T00:00:00Z"),
      notAfter: new Date("2028-12-31T23:59:59Z"),
      signingTime: "2026-02-31T10:00:00Z"
    })
    const impRes = verifyEInvoiceXmlSignature(impossibleDate.signedXml, {
      trustedCaPems: [impossibleDate.rootCaPem],
      includeSystemRoots: false
    })
    expect(impRes.status).toBe("invalid")
  })

  it("handles HKD ytdPriorRevenueVnd without explicit ytdRevenueVnd and manual S1 prior-period entries", () => {
    // Pure computation: ytdPrior=400M + period=200M (without ytdRevenueVnd) -> YTD=600M (>500M), PIT taxable=100M
    const res = computeHkdDeclaration01Cnkd({
      workspaceName: "Hộ KD Q2",
      workspaceTaxCode: "8300000011",
      periodLabel: "Q2/2026",
      taxPeriodType: "quarterly",
      year: 2026,
      periodNumber: 2,
      primarySector: "dv",
      ytdPriorRevenueVnd: 400_000_000,
      annualExemptThresholdVnd: 500_000_000,
      transactions: [{ id: "q2-1", direction: "output", totalAmount: 200_000_000, issuedAt: "2026-05-10" }]
    })
    expect(res.ytdRevenueVnd).toBe(600_000_000)
    expect(res.belowExemptThreshold).toBe(false)
    expect(res.periodPitTaxableRevenueVnd).toBe(100_000_000)
    expect(res.totalVatTaxVnd).toBe(10_000_000) // 5% on full 200M
    expect(res.totalPitTaxVnd).toBe(2_000_000) // 2% on excess 100M

    // DB service: manual S1-DT-PP journal in Q1 (400M) + manual S1-DT-PP in Q2 (200M)
    const dir = mkdtempSync(join(tmpdir(), "ttax-hkd-manual-"))
    const conn = openTTaxDatabase(join(dir, "ttax.db"))
    try {
      const svc = new TTaxService(conn.db, conn.sqlite, new VaultStorage(join(dir, "vault")))
      const ws = svc.createWorkspace({
        name: "HKD S1 Manual",
        taxCode: "8399000011",
        entityType: "household",
        accountingRegime: "HKD_2026"
      })
      svc.createManualJournalEntry(ws.id, {
        voucherDate: "2026-02-15",
        description: "Doanh thu Q1",
        lines: [{ debitAccount: "S4-TM", creditAccount: "S1-DT-PP", amountVnd: 400_000_000 }]
      })
      svc.createManualJournalEntry(ws.id, {
        voucherDate: "2026-05-15",
        description: "Doanh thu Q2",
        lines: [{ debitAccount: "S4-TM", creditAccount: "S1-DT-PP", amountVnd: 200_000_000 }]
      })
      const q2 = svc.getHkdDeclaration01Cnkd(ws.id, {
        dateFrom: "2026-04-01",
        dateTo: "2026-06-30",
        taxPeriodType: "quarterly",
        primarySector: "pp"
      })
      expect(q2.ytdRevenueVnd).toBe(600_000_000)
      expect(q2.ytdPriorRevenueVnd).toBe(400_000_000)
      expect(q2.belowExemptThreshold).toBe(false)
      expect(q2.periodPitTaxableRevenueVnd).toBe(100_000_000)
      expect(q2.totalVatTaxVnd).toBe(2_000_000) // 1% of 200M
      expect(q2.totalPitTaxVnd).toBe(500_000) // 0.5% of 100M
    } finally {
      conn.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("backfills pre-Wave-3 fixed_assets depreciation runs on DB open and prevents double-depreciation or lastPeriod wipe", () => {
    const dir = mkdtempSync(join(tmpdir(), "ttax-fa-migrate-"))
    const dbPath = join(dir, "ttax.db")
    let conn = openTTaxDatabase(dbPath)
    let wsId = ""
    let assetId = ""
    try {
      const svc = new TTaxService(conn.db, conn.sqlite, new VaultStorage(join(dir, "vault")))
      const ws = svc.ensureWorkspace()
      wsId = ws.id
      const asset = svc.createFixedAsset(ws.id, {
        code: "TSCD-LEG1",
        name: "Máy chủ Legacy",
        assetType: "tscd",
        purchaseDate: "2026-01-01",
        originalCostVnd: 36_000_000,
        usefulLifeMonths: 36
      })
      assetId = asset.id
      // Run Jan, Feb, Mar normally, then simulate a pre-Wave-3 DB by clearing fixed_asset_depreciation_runs
      svc.runMonthlyDepreciation(ws.id, "2026-01")
      svc.runMonthlyDepreciation(ws.id, "2026-02")
      svc.runMonthlyDepreciation(ws.id, "2026-03")
      conn.sqlite.exec("DELETE FROM fixed_asset_depreciation_runs;")
      conn.close()

      // Re-open DB -> triggers backfillLegacyFixedAssetRuns
      conn = openTTaxDatabase(dbPath)
      const svc2 = new TTaxService(conn.db, conn.sqlite, new VaultStorage(join(dir, "vault")))
      // Previously depreciated legacy months MUST NOT double-post!
      expect(svc2.runMonthlyDepreciation(wsId, "2026-02").postedCount).toBe(0)
      expect(svc2.runMonthlyDepreciation(wsId, "2026-03").postedCount).toBe(0)
      // Running 2026-04 and reversing 2026-04 MUST preserve lastDepreciatedPeriod = "2026-03" (not wipe to null!)
      expect(svc2.runMonthlyDepreciation(wsId, "2026-04").postedCount).toBe(1)
      expect(svc2.reverseDepreciationPeriod(wsId, "2026-04").reversedCount).toBe(1)
      const afterRev = svc2.listFixedAssets(wsId).find((a) => a.id === assetId)!
      expect(afterRev.lastDepreciatedPeriod).toBe("2026-03")
      expect(afterRev.accumulatedDepreciationVnd).toBe(3_000_000)

      // Initial fully depreciated with residualValue check
      const residualAsset = svc2.createFixedAsset(wsId, {
        name: "Xe nâng cũ",
        assetType: "tscd",
        purchaseDate: "2026-01-01",
        originalCostVnd: 10_000_000,
        residualValueVnd: 2_000_000,
        usefulLifeMonths: 12,
        accumulatedDepreciationVnd: 8_000_000
      })
      expect(residualAsset.status).toBe("fully_depreciated")
    } finally {
      conn.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("handles PIT 0-gross payroll without FK crash, seeds VAS 3383, reports true TNCT in HTKK 05 XML, and splits mid-year contract changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "ttax-pit-hardening-"))
    const conn = openTTaxDatabase(join(dir, "ttax.db"))
    try {
      const svc = new TTaxService(conn.db, conn.sqlite, new VaultStorage(join(dir, "vault")))
      const ws = svc.ensureWorkspace()
      expect(svc.listAccounts(ws.id).some((a) => a.code === "3383")).toBe(true)

      const emp = svc.upsertPitEmployee(ws.id, {
        fullName: "Trần Thị Bảo Hiểm",
        taxCode: "8888111122",
        contractType: "labor_contract",
        dependentCount: 0
      })
      // 0-gross with postJournal=true MUST NOT crash with SQLite FOREIGN KEY error
      const zeroEntry = svc.postPitPayrollEntry(ws.id, {
        employeeId: emp.id,
        periodYm: "2026-06",
        grossIncomeVnd: 0,
        postJournal: true
      })
      expect(zeroEntry.journalEntryId).toBeNull()

      // Non-taxable allowance excluded from TNCT (<ct26_TongTNCTTraChoCaNhan> and <tongThuNhapChiuThue>)
      svc.postPitPayrollEntry(ws.id, {
        employeeId: emp.id,
        periodYm: "2026-07",
        grossIncomeVnd: 30_000_000,
        nonTaxableAllowanceVnd: 3_000_000,
        socialInsuranceVnd: 3_000_000
      })
      const rep = svc.getPitDeclaration05(ws.id, { formCode: "05/KK-TNCN", periodYm: "2026-07" })
      expect(rep.totalAssessableIncomeVnd).toBe(27_000_000)
      const xml = svc.exportHtkk05TncnXml(ws.id, { formCode: "05/KK-TNCN", periodYm: "2026-07" }).buffer.toString("utf8")
      expect(xml).toContain("<ct26_TongTNCTTraChoCaNhan>27000000</ct26_TongTNCTTraChoCaNhan>")
      expect(xml).toContain("<tongThuNhapChiuThue>27000000</tongThuNhapChiuThue>")
      // Verify HTKK reconciliation: TNCT(27M) - BH(3M) - GTBT(15.5M) = TNTT(8.5M)
      expect(xml).toContain("<thuNhapTinhThue>8500000</thuNhapTinhThue>")

      // Mid-year contract switch (non_contract -> labor_contract) must appear in BOTH 05-1 and 05-2
      const synthetic = computePitDeclaration05({
        workspaceName: ws.name,
        workspaceTaxCode: ws.taxCode,
        formCode: "05/QTT-TNCN",
        taxPeriodType: "annual",
        year: 2026,
        entries: [
          { ...zeroEntry, id: "e1", contractType: "non_contract", grossIncomeVnd: 5_000_000, nonTaxableAllowanceVnd: 0, pitWithheldVnd: 500_000, taxableIncomeVnd: 5_000_000 },
          { ...zeroEntry, id: "e2", contractType: "labor_contract", grossIncomeVnd: 25_000_000, nonTaxableAllowanceVnd: 0, personalDeductionVnd: 15_500_000, taxableIncomeVnd: 9_500_000, pitWithheldVnd: 475_000 }
        ]
      })
      const annualXml = renderHtkk05TncnXml(synthetic)
      expect(annualXml).toMatch(/<PLuc_05_1_BK_QTT_TNCN>[\s\S]*<thueTNCNDaKhauTru>475000<\/thueTNCNDaKhauTru>[\s\S]*<\/PLuc_05_1_BK_QTT_TNCN>/)
      expect(annualXml).toMatch(/<PLuc_05_2_BK_QTT_TNCN>[\s\S]*<thueTNCNDaKhauTru>500000<\/thueTNCNDaKhauTru>[\s\S]*<\/PLuc_05_2_BK_QTT_TNCN>/)
    } finally {
      conn.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("preserves FIFO invariant on negative adjustment, replays backdated inventory movements chronologically, and locks costingMethod", () => {
    // 1. Pure FIFO negative adjustment preserves sum(layers) === totalValueVnd (no invented COGS!)
    const fifoRes = replayInventoryMovements("fifo", [
      { movementType: "in", quantity: 10, unitCostVnd: 100_000 },
      { movementType: "in", quantity: 10, unitCostVnd: 200_000 },
      { movementType: "adjustment", quantity: -5 }, // consumes 5 from 100k layer = 500k (NOT 750k!)
      { movementType: "out", quantity: 15 } // consumes remaining 5@100k + 10@200k = 2.5M
    ])
    expect(fifoRes.steps[2]!.totalCostVnd).toBe(500_000)
    expect(fifoRes.steps[3]!.totalCostVnd).toBe(2_500_000)
    expect(fifoRes.steps[2]!.totalCostVnd + fifoRes.steps[3]!.totalCostVnd).toBe(3_000_000)
    expect(fifoRes.totalValueVnd).toBe(0)

    // 2. DB chronological replay on backdated movement + synced COGS journal + exact openingValueVnd
    const dir = mkdtempSync(join(tmpdir(), "ttax-inv-backdate-"))
    const conn = openTTaxDatabase(join(dir, "ttax.db"))
    try {
      const svc = new TTaxService(conn.db, conn.sqlite, new VaultStorage(join(dir, "vault")))
      const ws = svc.ensureWorkspace()
      const item = svc.upsertInventoryItem(ws.id, {
        sku: "SP-BD",
        name: "Hàng Backdate",
        accountCode: "156",
        costingMethod: "weighted_average"
      })
      svc.recordInventoryMovement(ws.id, { itemId: item.id, movementType: "in", movementDate: "2026-06-10", quantity: 10, unitCostVnd: 100_000 })
      const outRes = svc.recordInventoryMovement(ws.id, { itemId: item.id, movementType: "out", movementDate: "2026-06-15", quantity: 5, postJournal: true })
      expect(outRes.movement.totalCostVnd).toBe(500_000)

      // Now backdate an IN on 2026-06-12: 10 @ 200k -> avg before 06-15 becomes 150k -> COGS on 06-15 updates to 750k!
      svc.recordInventoryMovement(ws.id, { itemId: item.id, movementType: "in", movementDate: "2026-06-12", quantity: 10, unitCostVnd: 200_000 })
      const card = svc.getInventoryStockCard(ws.id, item.id)
      expect(card.movements.map((m) => m.movementDate)).toEqual(["2026-06-10", "2026-06-12", "2026-06-15"])
      expect(card.movements[2]!.totalCostVnd).toBe(750_000)
      expect(card.movements[2]!.remainingQtyAfter).toBe(15)
      expect(card.closingValueVnd).toBe(2_250_000)

      // Linked COGS journal entry was also updated from 500k to 750k
      const j = svc.listJournalEntries(ws.id).find((e) => e.id === outRes.movement.journalEntryId)
      expect(j?.lines[0]?.amountVnd).toBe(750_000)

      // Cannot switch costingMethod once movements exist
      expect(() =>
        svc.upsertInventoryItem(ws.id, { id: item.id, sku: "SP-BD", name: "Hàng Backdate", costingMethod: "fifo" })
      ).toThrow(/phương pháp tính giá/)

      // Exact openingValueVnd without rounding drift on dateFrom slice
      const subCard = svc.getInventoryStockCard(ws.id, item.id, { dateFrom: "2026-06-15" })
      expect(subCard.openingQty).toBe(20)
      expect(subCard.openingValueVnd).toBe(3_000_000)
    } finally {
      conn.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("syncs real T-CRM /api/v1/einvoices schema and guarantees concurrency-safe idempotency", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ttax-tcrm-v1-"))
    const conn = openTTaxDatabase(join(dir, "ttax.db"))
    const crmServer = createHttpServer((req, res) => {
      if (req.url?.startsWith("/api/v1/einvoices")) {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(
          JSON.stringify([
            {
              id: "einv-tcrm-real-001",
              refId: "HD-2026-009",
              contractCode: "CT-2026-009",
              buyerLegalName: "Công ty TNHH Khách Hàng Thực Tế",
              buyerTaxCode: "0317776655",
              buyerAddress: "Quận 3, TP.HCM",
              invoiceSeries: "1C26TAA",
              invoiceNumber: "0000999",
              invoiceDate: "2026-08-20",
              currency: "VND",
              subtotalAmount: 50_000_000,
              vatAmount: 4_000_000,
              totalAmount: 54_000_000,
              paymentMethod: "TM/CK",
              status: "published",
              items: [
                {
                  itemCode: "SVC-CRM",
                  itemName: "Triển khai phần mềm CRM",
                  unit: "Gói",
                  quantity: 1,
                  unitPrice: 50_000_000,
                  lineSubtotal: 50_000_000,
                  vatRateCode: "8%",
                  lineVat: 4_000_000,
                  lineTotal: 54_000_000
                }
              ]
            }
          ])
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => crmServer.listen(0, "127.0.0.1", () => resolve()))
    const port = (crmServer.address() as { port: number }).port

    try {
      const svc = new TTaxService(conn.db, conn.sqlite, new VaultStorage(join(dir, "vault")))
      const ws = svc.ensureWorkspace()

      const res = await svc.importCrmInvoices(ws.id, { crmBaseUrl: `http://127.0.0.1:${port}` })
      expect(res.imported).toBe(1)
      expect(res.errors).toHaveLength(0)

      const txs = svc.listTransactions(ws.id)
      expect(txs.total).toBe(1)
      expect(txs.rows[0]!.merchant).toBe("Công ty TNHH Khách Hàng Thực Tế")
      expect(txs.rows[0]!.merchantTaxCode).toBe("0317776655")
      expect(txs.rows[0]!.invoiceSymbol).toBe("1C26TAA")
      expect(txs.rows[0]!.preTaxAmount).toBe(50_000_000)
      expect(txs.rows[0]!.vatAmount).toBe(4_000_000)
      expect(txs.rows[0]!.totalAmount).toBe(54_000_000)
      expect(txs.rows[0]!.vatRateCode).toBe("8%")
      expect(JSON.parse(txs.rows[0]!.itemsJson)).toHaveLength(1)

      // Concurrent receiveCrmInvoice race test: 5 parallel calls with same crmInvoiceId -> only 1 tx created!
      const racePayload = {
        crmInvoiceId: "CRM-RACE-999",
        customerName: "Công ty Race Test",
        customerTaxCode: "0311112222",
        preTaxAmount: 10_000_000,
        vatRateCode: "10%"
      }
      const raceResults = await Promise.all(Array.from({ length: 5 }, () => svc.receiveCrmInvoice(ws.id, racePayload)))
      expect(raceResults.filter((r) => r.status === "imported")).toHaveLength(1)
      expect(raceResults.filter((r) => r.status === "duplicate")).toHaveLength(4)
      expect(svc.listTransactions(ws.id).total).toBe(2)
    } finally {
      await new Promise<void>((resolve) => crmServer.close(() => resolve()))
      conn.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("allocates mixed-VAT (8% + 10% and 0% + 5% + KCT) T-CRM invoices accurately across 01/GTGT buckets and posts balanced journalEntries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ttax-mixed-vat-"))
    const conn = openTTaxDatabase(join(dir, "ttax.db"))
    try {
      const svc = new TTaxService(conn.db, conn.sqlite, new VaultStorage(join(dir, "vault")))
      const ws = svc.ensureWorkspace()

      // 1) Mixed 8% + 10% invoice pushed from T-CRM with vatRateCode: "mixed"
      const mixedRes = await svc.receiveCrmInvoice(ws.id, {
        crmInvoiceId: "einv-mixed-8-10",
        crmOrderCode: "HD-MIX-01",
        customerName: "Công ty TNHH Hỗn Hợp Thuế",
        customerTaxCode: "0318889999",
        invoiceSymbol: "1C26TAA",
        invoiceNumber: "0001001",
        issuedAt: "2026-08-15",
        currencyCode: "VND",
        paymentMethod: "Chuyển khoản",
        paymentStatus: "paid",
        preTaxAmount: 30_000_000,
        vatAmount: 2_800_000,
        totalAmount: 32_800_000,
        vatRateCode: "mixed",
        lines: [
          {
            name: "Dịch vụ triển khai CRM (giảm VAT 8%)",
            quantity: 1,
            unitPrice: 10_000_000,
            preTaxAmount: 10_000_000,
            vatRate: "8%",
            vatAmount: 800_000,
            amount: 10_800_000
          },
          {
            name: "Hạ tầng máy chủ & bản quyền (VAT 10%)",
            quantity: 2,
            unitPrice: 10_000_000,
            preTaxAmount: 20_000_000,
            vatRate: "10%",
            vatAmount: 2_000_000,
            amount: 22_000_000
          }
        ]
      })
      expect(mixedRes.status).toBe("imported")
      const savedTx = svc.listTransactions(ws.id).rows.find((r) => r.id === mixedRes.transactionId)!
      expect(savedTx.vatRateCode).toBe("mixed")

      // Verify exact 01/GTGT boxes for mixed 8% + 10% invoice
      const vat01 = svc.getVatDeclaration01(ws.id, { dateFrom: "2026-07-01", dateTo: "2026-09-30" })
      expect(vat01.outputInvoiceCount).toBe(1)
      expect(vat01.ct34TotalSalesPreTaxVnd).toBe(30_000_000)
      expect(vat01.ct35TotalSalesVatVnd).toBe(2_800_000)
      expect(vat01.ct32Sales10PreTaxVnd).toBe(30_000_000)
      expect(vat01.ct33Sales10VatVnd).toBe(2_800_000)
      expect(vat01.sales8ReducedPreTaxVnd).toBe(10_000_000)
      expect(vat01.sales8ReducedVatVnd).toBe(800_000)
      expect(vat01.sales8VatSavedVnd).toBe(200_000)
      expect(vat01.sales8ReducedInvoiceCount).toBe(1)
      expect(vat01.sales10OnlyPreTaxVnd).toBe(20_000_000)
      expect(vat01.sales10OnlyVatVnd).toBe(2_000_000)
      const rate8 = vat01.byRate.find((r) => r.vatRate === "8%")
      const rate10 = vat01.byRate.find((r) => r.vatRate === "10%")
      expect(rate8).toMatchObject({ outputPreTax: 10_000_000, outputVat: 800_000 })
      expect(rate10).toMatchObject({ outputPreTax: 20_000_000, outputVat: 2_000_000 })

      // Verify exact balanced VAS journalEntries lines for the mixed invoice
      const journal = svc.listJournalEntries(ws.id).find((e) => e.transactionId === mixedRes.transactionId)
      expect(journal).toBeTruthy()
      const revenueLine = journal!.lines.find((l) => l.creditAccount.startsWith("511"))
      const vatLine = journal!.lines.find((l) => l.creditAccount.startsWith("3331"))
      expect(revenueLine?.amountVnd).toBe(30_000_000)
      expect(vatLine?.amountVnd).toBe(2_800_000)
      const totalJournalAmount = journal!.lines.reduce((s, l) => s + l.amountVnd, 0)
      expect(totalJournalAmount).toBe(32_800_000)

      // 2) Multi-rate 0% + 5% + KCT invoice (even if caller sent stale header rate "5%") must still split by line items
      await svc.receiveCrmInvoice(ws.id, {
        crmInvoiceId: "einv-mixed-0-5-kct",
        customerName: "Công ty Đa Thuế Suất",
        issuedAt: "2026-08-20",
        preTaxAmount: 19_000_000,
        vatAmount: 500_000,
        totalAmount: 19_500_000,
        vatRateCode: "5%",
        lines: [
          { name: "Phần mềm KCT", preTaxAmount: 4_000_000, vatRate: "KCT", vatAmount: 0, amount: 4_000_000 },
          { name: "Xuất khẩu 0%", preTaxAmount: 5_000_000, vatRate: "0%", vatAmount: 0, amount: 5_000_000 },
          { name: "Thiết bị y tế 5%", preTaxAmount: 10_000_000, vatRate: "5%", vatAmount: 500_000, amount: 10_500_000 }
        ]
      })
      const vatAll = svc.getVatDeclaration01(ws.id, { dateFrom: "2026-07-01", dateTo: "2026-09-30" })
      expect(vatAll.outputInvoiceCount).toBe(2)
      expect(vatAll.ct26SalesExemptVnd).toBe(4_000_000)
      expect(vatAll.ct29Sales0Vnd).toBe(5_000_000)
      expect(vatAll.ct30Sales5PreTaxVnd).toBe(10_000_000)
      expect(vatAll.ct31Sales5VatVnd).toBe(500_000)
      expect(vatAll.ct34TotalSalesPreTaxVnd).toBe(49_000_000)
      expect(vatAll.ct35TotalSalesVatVnd).toBe(3_300_000)

      // 3) KKKNT must stay distinct from KCT (routes to [32a], never [26])
      expect(normalizeVatRateCode("KKKNT")).toBe("KKKNT")
      expect(normalizeVatRateCode("KCT")).toBe("KCT")
      await svc.receiveCrmInvoice(ws.id, {
        crmInvoiceId: "einv-mixed-kct-kkknt",
        customerName: "Công ty KCT + KKKNT",
        issuedAt: "2026-08-22",
        preTaxAmount: 9_000_000,
        vatAmount: 0,
        totalAmount: 9_000_000,
        lines: [
          { name: "Dịch vụ KCT", preTaxAmount: 3_000_000, vatRate: "KCT", vatAmount: 0, amount: 3_000_000 },
          { name: "Thu hộ KKKNT", preTaxAmount: 6_000_000, vatRate: "KKKNT", vatAmount: 0, amount: 6_000_000 }
        ]
      })
      const vatWithKkknt = svc.getVatDeclaration01(ws.id, { dateFrom: "2026-07-01", dateTo: "2026-09-30" })
      expect(vatWithKkknt.ct26SalesExemptVnd).toBe(7_000_000) // 4M + 3M
      expect(vatWithKkknt.ct32aSalesNoDeclareVnd).toBe(6_000_000)

      // 4) Negative mixed-VAT credit note allocates accurately into 8% & 10% (never collapses into KHAC)
      const creditReport = computeVatDeclaration01({
        workspaceName: "Credit Test",
        workspaceTaxCode: "0318889999",
        periodLabel: "Q3/2026",
        transactions: [
          {
            direction: "output",
            preTaxAmount: -10_000_000,
            vatAmount: -900_000,
            totalAmount: -10_900_000,
            vatRateCode: "mixed",
            itemsJson: JSON.stringify([
              { preTaxAmount: -5_000_000, vatRate: "8%", vatAmount: -400_000, amount: -5_400_000 },
              { preTaxAmount: -5_000_000, vatRate: "10%", vatAmount: -500_000, amount: -5_500_000 }
            ])
          }
        ]
      })
      expect(creditReport.sales8ReducedPreTaxVnd).toBe(-5_000_000)
      expect(creditReport.sales8ReducedVatVnd).toBe(-400_000)
      expect(creditReport.sales10OnlyPreTaxVnd).toBe(-5_000_000)
      expect(creditReport.sales10OnlyVatVnd).toBe(-500_000)
      expect(creditReport.byRate.find((r) => r.vatRate === "KHAC")).toBeUndefined()

      // 5) USD fractional mixed-VAT invoice preserves cents in crm-bridge & reconciles FX cleanly in 01/GTGT
      const usdNorm = normalizeCrmInvoicePayload({
        crmInvoiceId: "USD-MIX-001",
        customerName: "Global Client LLC",
        currencyCode: "USD",
        lines: [
          { name: "Svc 8%", quantity: 1, unitPrice: 100.5, preTaxAmount: 100.5, vatRate: "8%", vatAmount: 8.04, amount: 108.54 },
          { name: "Svc 10%", quantity: 1, unitPrice: 200.5, preTaxAmount: 200.5, vatRate: "10%", vatAmount: 20.05, amount: 220.55 }
        ]
      })
      expect(usdNorm.preTaxAmount).toBe(301)
      expect(usdNorm.vatAmount).toBe(28.09)
      expect(usdNorm.vatRateCode).toBe("mixed")
      const usdReport = computeVatDeclaration01({
        workspaceName: "USD Test",
        workspaceTaxCode: "0318889999",
        periodLabel: "Q3/2026",
        transactions: [
          {
            direction: "output",
            preTaxAmount: usdNorm.preTaxAmount,
            vatAmount: usdNorm.vatAmount,
            totalAmount: usdNorm.totalAmount,
            fxRateDecimal: "25432.5",
            vatRateCode: usdNorm.vatRateCode,
            itemsJson: JSON.stringify(usdNorm.items)
          }
        ]
      })
      expect(usdReport.ct34TotalSalesPreTaxVnd).toBe(Math.round(301 * 25432.5))
      expect(usdReport.ct35TotalSalesVatVnd).toBe(Math.round(28.09 * 25432.5))
      expect(usdReport.sales8ReducedPreTaxVnd).toBe(Math.round(100.5 * 25432.5))
      expect(usdReport.sales10OnlyPreTaxVnd).toBe(usdReport.ct34TotalSalesPreTaxVnd - usdReport.sales8ReducedPreTaxVnd)
    } finally {
      conn.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("atomically syncs T-Tax MCP bearer token to THUB_MCP_TOKENS_PATH (0600) on start & rotation while skipping real file in isolated modes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ttax-thub-sync-"))
    const tokensPath = join(dir, "T-Hub", "mcp-tokens.json")
    mkdirSync(join(dir, "T-Hub"), { recursive: true })
    writeFileSync(
      tokensPath,
      JSON.stringify({
        "t-crm": "keep-crm-tok",
        "custom-app": { token: "nested-secret", scopes: ["read"] },
        schema_version: 2
      }),
      "utf8"
    )

    // Without THUB_MCP_TOKENS_PATH, isolated Vitest/TTAX_USER_DATA_DIR env returns null (never mutates real user file)
    expect(resolveTHubMcpTokensPath({ TTAX_USER_DATA_DIR: dir })).toBeNull()
    expect(syncTHubMcpToken("ignored", { env: { TTAX_USER_DATA_DIR: dir } })).toBeNull()

    const prevEnv = process.env.THUB_MCP_TOKENS_PATH
    process.env.THUB_MCP_TOKENS_PATH = tokensPath
    const conn = openTTaxDatabase(join(dir, "ttax.db"))
    const svc = new TTaxService(conn.db, conn.sqlite, new VaultStorage(join(dir, "vault")))
    svc.ensureWorkspace()
    const host = new TTaxLocalMcpHttpHost(svc, "ttax_sync_initial")
    try {
      await host.start(0)
      const afterStart = JSON.parse(readFileSync(tokensPath, "utf8")) as Record<string, unknown>
      expect(afterStart["t-crm"]).toBe("keep-crm-tok")
      expect(afterStart["t-tax"]).toBe("ttax_sync_initial")
      expect(afterStart["custom-app"]).toEqual({ token: "nested-secret", scopes: ["read"] })
      expect(afterStart["schema_version"]).toBe(2)
      expect(statSync(tokensPath).mode & 0o777).toBe(0o600)

      const rotated = host.rotateToken()
      const afterRotate = JSON.parse(readFileSync(tokensPath, "utf8")) as Record<string, unknown>
      expect(afterRotate["t-crm"]).toBe("keep-crm-tok")
      expect(afterRotate["t-tax"]).toBe(rotated)
      expect(afterRotate["custom-app"]).toEqual({ token: "nested-secret", scopes: ["read"] })
      expect(afterRotate["schema_version"]).toBe(2)
      expect(statSync(tokensPath).mode & 0o777).toBe(0o600)

      // Holding an active lock, dangling symlink, or stale directory lock must fail closed within timeout without mutating tokens
      const lockPath = `${tokensPath}.lock`
      const beforeLockRaw = readFileSync(tokensPath, "utf8")
      writeFileSync(lockPath, `${process.pid} ${Math.floor(Date.now() / 1000)}\n`, "ascii")
      try {
        const blocked = syncTHubMcpToken("ttax_must_not_write", { tokensPath, lockTimeoutMs: 80 })
        expect(blocked).toBeNull()
        expect(readFileSync(tokensPath, "utf8")).toBe(beforeLockRaw)
        expect(statSync(lockPath).isFile()).toBe(true)
      } finally {
        try {
          unlinkSync(lockPath)
        } catch {
          // ignore
        }
      }

      symlinkSync("/nonexistent/ttax/lock", lockPath)
      try {
        const t0 = performance.now()
        const blockedSym = syncTHubMcpToken("ttax_must_not_write_sym", { tokensPath, lockTimeoutMs: 60 })
        expect(blockedSym).toBeNull()
        expect(performance.now() - t0).toBeLessThan(800)
        expect(readFileSync(tokensPath, "utf8")).toBe(beforeLockRaw)
        expect(lstatSync(lockPath).isSymbolicLink()).toBe(true)
      } finally {
        try {
          unlinkSync(lockPath)
        } catch {
          // ignore
        }
      }

      mkdirSync(lockPath)
      const oldDate = new Date(Date.now() - 60_000)
      utimesSync(lockPath, oldDate, oldDate)
      try {
        const t0 = performance.now()
        const blockedDir = syncTHubMcpToken("ttax_must_not_write_dir", { tokensPath, lockTimeoutMs: 60 })
        expect(blockedDir).toBeNull()
        expect(performance.now() - t0).toBeLessThan(800)
        expect(readFileSync(tokensPath, "utf8")).toBe(beforeLockRaw)
        expect(statSync(lockPath).isDirectory()).toBe(true)
      } finally {
        rmSync(lockPath, { recursive: true, force: true })
      }
    } finally {
      await host.stop()
      conn.close()
      if (prevEnv === undefined) delete process.env.THUB_MCP_TOKENS_PATH
      else process.env.THUB_MCP_TOKENS_PATH = prevEnv
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

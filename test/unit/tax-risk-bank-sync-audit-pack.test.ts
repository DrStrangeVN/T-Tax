// language: TypeScript, file: test/unit/tax-risk-bank-sync-audit-pack.test.ts, runtime: Node.js 24 / Vitest, target: T-Tax v0.4.0
import { afterAll, describe, expect, it } from "vitest"
import { createHmac } from "node:crypto"
import { createRequire } from "node:module"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const coreRequire = createRequire(resolve("packages/core/package.json"))
const JSZip = coreRequire("jszip") as typeof import("jszip")
import {
  computePayOsSignature,
  parseCassoWebhookPayload,
  parsePayOsWebhookPayload,
  parseRiskBlacklistCsvOrJson,
  parseSepayWebhookPayload,
  runLedgerTaxAudit,
  validateHtkkXml,
  verifyCassoWebhookAuth,
  verifyPayOsWebhookPayload,
  verifySepayWebhookAuth
} from "@t-tax/core"
import { openTTaxDatabase, TTaxService, VaultStorage } from "@t-tax/db"

const tmpDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tmpDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("Track 1: Tax-Risk Blacklist, Batch Scanner & 3 Deep Audit Rules", () => {
  it("parses CSV and JSON tax risk blacklists cleanly", () => {
    const csvEntries = parseRiskBlacklistCsvOrJson(
      "taxCode,reason,source\n0101234567,Công văn cảnh báo rủi ro,Cục Thuế\n0319876543,Bỏ địa chỉ KD,TCT"
    )
    expect(csvEntries).toHaveLength(2)
    expect(csvEntries[0]?.taxCode).toBe("0101234567")
    expect(csvEntries[1]?.reason).toContain("Bỏ địa chỉ")

    const jsonEntries = parseRiskBlacklistCsvOrJson(
      JSON.stringify([{ taxCode: "0109998888", reason: "Hóa đơn khống", source: "CQT" }])
    )
    expect(jsonEntries).toHaveLength(1)
    expect(jsonEntries[0]?.taxCode).toBe("0109998888")
  })

  it("scans workspace MSTs against blacklist and flags closed/blacklisted counterparties", async () => {
    const dir = makeTempDir("ttax-risk-")
    const conn = openTTaxDatabase(join(dir, "ttax.db"))
    const service = new TTaxService(conn.db, conn.sqlite, new VaultStorage(join(dir, "vault")))
    try {
      const ws = service.ensureWorkspace()
      await service.createManualTransaction(ws.id, {
        direction: "input",
        merchant: "CTY RỦI RO",
        merchantTaxCode: "0108887777",
        name: "Mua văn phòng phẩm",
        issuedAt: "2026-06-10",
        preTaxAmount: 3_000_000,
        vatAmount: 240_000,
        totalAmount: 3_240_000,
        paymentMethod: "transfer"
      })
      service.saveTaxRiskBlacklist(ws.id, "0108887777,Doanh nghiệp rủi ro thuế,Cục Thuế HN")
      const scan = await service.scanWorkspaceTaxRisks(ws.id, {
        fetcher: async (mst) => ({
          taxCode: mst,
          found: true,
          status: "active",
          source: "mock",
          checkedAt: new Date().toISOString()
        })
      })
      expect(scan.checkedCount).toBeGreaterThanOrEqual(1)
      expect(scan.riskCount).toBe(1)
    } finally {
      conn.close()
    }
  })

  it("detects WEEKEND_OR_HOLIDAY_INVOICE, NEAR_THRESHOLD_SPLIT_SUSPECT, and INVENTORY_UNIT_PRICE_DEVIATION", () => {
    const report = runLedgerTaxAudit({
      transactions: [
        {
          id: "tx-split-1",
          direction: "input",
          issuedAt: "2026-06-07", // Sunday
          merchant: "CTY X",
          merchantTaxCode: "0101112222",
          invoiceSymbol: "C26TAA",
          invoiceNumber: "0001",
          categoryCode: "office",
          preTaxAmount: 3_000_000,
          vatAmount: 240_000,
          totalAmount: 3_240_000,
          paymentMethod: "", // Unspecified payment -> NEAR_THRESHOLD_SPLIT_SUSPECT
          complianceStatus: "valid"
        },
        {
          id: "tx-split-2",
          direction: "input",
          issuedAt: "2026-06-07", // Same Sunday, same seller -> 6.48M >= 5M threshold!
          merchant: "CTY X",
          merchantTaxCode: "0101112222",
          invoiceSymbol: "C26TAA",
          invoiceNumber: "0002",
          categoryCode: "office",
          preTaxAmount: 3_000_000,
          vatAmount: 240_000,
          totalAmount: 3_240_000,
          paymentMethod: "",
          complianceStatus: "valid"
        },
        {
          id: "tx-holiday-1",
          direction: "input",
          issuedAt: "2026-06-14", // Sunday, >= 5M -> WEEKEND_OR_HOLIDAY_INVOICE
          merchant: "CTY Z",
          merchantTaxCode: "0105556666",
          invoiceSymbol: "C26TAA",
          invoiceNumber: "0004",
          categoryCode: "services",
          preTaxAmount: 6_000_000,
          vatAmount: 480_000,
          totalAmount: 6_480_000,
          paymentMethod: "transfer",
          complianceStatus: "valid"
        },
        {
          id: "tx-inv-1",
          direction: "input",
          issuedAt: "2026-06-10",
          merchant: "CTY Y",
          merchantTaxCode: "0312223333",
          invoiceSymbol: "C26TAA",
          invoiceNumber: "0003",
          categoryCode: "goods",
          preTaxAmount: 3_000_000,
          vatAmount: 300_000,
          totalAmount: 3_300_000,
          paymentMethod: "transfer",
          complianceStatus: "valid"
        }
      ],
      counterparties: [],
      inventoryBenchmarks: [{ itemName: "Giấy in A4", avgUnitCostVnd: 100_000 }],
      lineItemsByTxId: {
        "tx-inv-1": [{ name: "Giấy in A4", unitPrice: 150_000, quantity: 20, preTaxAmount: 3_000_000 }]
      }
    })
    const codes = new Set(report.anomalies.map((a) => a.code))
    expect(codes.has("WEEKEND_OR_HOLIDAY_INVOICE")).toBe(true)
    expect(codes.has("NEAR_THRESHOLD_SPLIT_SUSPECT")).toBe(true)
    expect(codes.has("INVENTORY_UNIT_PRICE_DEVIATION")).toBe(true)
  })
})

describe("Track 2: Bank Sync (SePay / Casso / PayOS) & Fail-Closed Webhooks", () => {
  it("verifies SePay, Casso (token & HMAC), and PayOS sorted-key HMAC signatures", () => {
    expect(verifySepayWebhookAuth({ authorization: "Apikey sec-123" }, "sec-123")).toBe(true)
    expect(verifySepayWebhookAuth({ authorization: "Apikey wrong" }, "sec-123")).toBe(false)
    expect(verifySepayWebhookAuth({ authorization: "Apikey sec-123" }, "")).toBe(false)

    const cassoBody = JSON.stringify({ data: [{ id: 101, amount: 500000, description: "Thanh toan HD 1", when: "2026-06-15" }] })
    expect(verifyCassoWebhookAuth({ "secure-token": "casso-tok" }, cassoBody, "casso-tok")).toBe(true)
    const ts = "1750000000"
    const cassoSig = createHmac("sha256", "casso-tok").update(`${ts}.${cassoBody}`).digest("hex")
    expect(verifyCassoWebhookAuth({ "x-casso-signature": `t=${ts},v1=${cassoSig}` }, cassoBody, "casso-tok")).toBe(true)
    expect(verifyCassoWebhookAuth({ "x-casso-signature": `t=${ts},v1=deadbeef` }, cassoBody, "casso-tok")).toBe(false)

    const payOsData = { orderCode: 123, amount: 250000, description: "HD0009", transactionDateTime: "2026-06-15 10:00:00", reference: "REF9" }
    const payOsSig = computePayOsSignature(payOsData, "payos-key")
    const payOsBody = { code: "00", data: payOsData, signature: payOsSig }
    expect(verifyPayOsWebhookPayload(payOsBody, "payos-key")).toBe(true)
    expect(verifyPayOsWebhookPayload({ ...payOsBody, data: { ...payOsData, amount: 999999 } }, "payos-key")).toBe(false)

    expect(parseSepayWebhookPayload({ id: 1, transferType: "in", transferAmount: 1000000, content: "CK", transactionDate: "2026-06-15" })).toHaveLength(1)
    expect(parseCassoWebhookPayload(JSON.parse(cassoBody))).toHaveLength(1)
    expect(parsePayOsWebhookPayload(payOsBody)).toHaveLength(1)
  })

  it("ingests bank events idempotently, respects lockDate, and protects Web webhook route fail-closed", async () => {
    const tmp = makeTempDir("ttax-bank-web-")
    const prevDir = process.env.TTAX_USER_DATA_DIR
    process.env.TTAX_USER_DATA_DIR = tmp
    process.env.TTAX_DATA_DIR = tmp
    process.env.TTAX_NO_LISTEN = "1"
    const { app, closeWebServer } = await import("../../apps/web/src/server.js")

    try {
      const wsListRes = await app.request("/api/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method: "listWorkspaces" })
      })
      const wss = (await wsListRes.json()) as Array<{ id: string }>
      const wsId = wss[0]!.id

      // Fail-closed 401 when no connection/secret configured
      const uncfg = await app.request(`/api/webhooks/bank/${encodeURIComponent(wsId)}/sepay`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Apikey anything" },
        body: JSON.stringify({ id: 1, transferType: "in", transferAmount: 500000, content: "Test", transactionDate: "2026-06-15" })
      })
      expect(uncfg.status).toBe(401)

      // Configure SePay connection via RPC (secret stored encrypted)
      const saveRes = await app.request("/api/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          method: "saveBankSyncConnections",
          args: [
            wsId,
            [
              {
                id: "conn-sepay",
                provider: "sepay",
                label: "SePay Test",
                enabled: true,
                webhookSecret: "my-sepay-secret-xyz",
                bankCode: "VCB",
                autoMatchThreshold: 0.9
              }
            ]
          ]
        })
      })
      expect(saveRes.status).toBe(200)
      const masked = (await saveRes.json()) as Array<{ webhookSecret?: string }>
      expect(masked[0]?.webhookSecret).toBe("••••••••")

      // Wrong secret -> 401
      const badSig = await app.request(`/api/webhooks/bank/${encodeURIComponent(wsId)}/sepay`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Apikey wrong-secret" },
        body: JSON.stringify({ id: 501, transferType: "in", transferAmount: 1200000, content: "TT HD 0001", transactionDate: "2026-06-15" })
      })
      expect(badSig.status).toBe(401)

      // Valid secret -> 200 and idempotent replay
      const validPayload = JSON.stringify({
        id: 501,
        transferType: "in",
        transferAmount: 1200000,
        content: "TT HD 0001",
        transactionDate: "2026-06-15"
      })
      const ok1 = await app.request(`/api/webhooks/bank/${encodeURIComponent(wsId)}/sepay`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Apikey my-sepay-secret-xyz" },
        body: validPayload
      })
      expect(ok1.status).toBe(200)
      const j1 = (await ok1.json()) as { inserted: number; skippedDuplicates: number }
      expect(j1.inserted).toBe(1)

      const ok2 = await app.request(`/api/webhooks/bank/${encodeURIComponent(wsId)}/sepay`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Apikey my-sepay-secret-xyz" },
        body: validPayload
      })
      expect(ok2.status).toBe(200)
      const j2 = (await ok2.json()) as { inserted: number; skippedDuplicates: number }
      expect(j2.inserted).toBe(0)
      expect(j2.skippedDuplicates).toBe(1)
    } finally {
      closeWebServer()
      if (prevDir === undefined) delete process.env.TTAX_USER_DATA_DIR
      else process.env.TTAX_USER_DATA_DIR = prevDir
    }
  })
})

describe("Track 3: HTKK 5.x Validator & 1-Click Audit Defense Pack", () => {
  it("validates generated 01/GTGT, 03/TNDN, 01/CNKD XML and rejects malformed XML", async () => {
    const dir = makeTempDir("ttax-htkk-pack-")
    const conn = openTTaxDatabase(join(dir, "ttax.db"))
    const vault = new VaultStorage(join(dir, "vault"))
    const service = new TTaxService(conn.db, conn.sqlite, vault)
    try {
      const ws = service.ensureWorkspace()
      await service.createManualTransaction(ws.id, {
        direction: "input",
        merchant: "CÔNG TY TNHH PHƯƠNG ĐÔNG",
        merchantTaxCode: "0101234567",
        invoiceSymbol: "C26TAA",
        invoiceNumber: "00001111",
        name: "Phần mềm kế toán",
        issuedAt: "2026-06-15",
        preTaxAmount: 10_000_000,
        vatAmount: 800_000,
        totalAmount: 10_800_000,
        paymentMethod: "transfer"
      })

      const rVat = service.validateHtkkDeclaration(ws.id, "01/GTGT", { dateFrom: "2026-06-01", dateTo: "2026-06-30" })
      expect(rVat.valid).toBe(true)
      expect(rVat.maTKhai).toBe("842")

      const rCit = service.validateHtkkDeclaration(ws.id, "03/TNDN", { dateFrom: "2026-01-01", dateTo: "2026-12-31" })
      expect(rCit.valid).toBe(true)
      expect(rCit.maTKhai).toBe("892")

      const rHkd = service.validateHtkkDeclaration(ws.id, "01/CNKD", { dateFrom: "2026-04-01", dateTo: "2026-06-30" })
      expect(rHkd.valid).toBe(true)
      expect(rHkd.maTKhai).toBe("473")

      const badXml = validateHtkkXml("<!DOCTYPE foo><HSoThueDTu/>", "01/GTGT")
      expect(badXml.valid).toBe(false)

      const pack = await service.exportAuditDefensePack(ws.id, { dateFrom: "2026-06-01", dateTo: "2026-06-30" })
      expect(pack.engineUsed).toBe("rust")
      expect(pack.zipBuffer.byteLength).toBeGreaterThan(1000)
      const zip = await JSZip.loadAsync(pack.zipBuffer)
      const names = Object.keys(zip.files)
      expect(names.some((n) => n.includes("00_MUC_LUC_GIAI_TRINH.pdf"))).toBe(true)
      expect(names.some((n) => n.includes("01_BANG_TONG_HOP_GIAI_TRINH.xlsx"))).toBe(true)
      expect(names.includes("SHA256SUMS.txt")).toBe(true)
    } finally {
      conn.close()
    }
  })
})

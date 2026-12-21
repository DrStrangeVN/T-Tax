import { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell } from "electron"
import { randomUUID } from "node:crypto"
import { basename, join } from "node:path"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import {
  authenticateGdtSession,
  discoverLocalOllamaModels,
  discoverMuse2Api,
  downloadGdtInvoiceXmlZip,
  fetchGdtCaptcha,
  getHistoricalExchangeRate,
  getRustEngineStatus,
  queryGdtInvoices,
  renderNativeInvoicePdf,
  safeAsciiFilename,
  testProviderVisionSupport,
  type AccountingRegime,
  type BankSyncConnectionConfig,
  type CopilotAttachmentInput,
  type GdtInvoiceSummary,
  type HtkkFormCode,
  type LLMProviderConfig,
  type LLMProviderType,
  type LineItemDTO,
  type OutgoingInvoiceTemplateData,
  type ParsedEInvoice,
  type TaxRiskBlacklistEntry,
  type TransactionDirection,
  type XmlSignatureVerification
} from "@t-tax/core"
import type { TTaxService } from "@t-tax/db"
import {
  buildCopilotExternalMcpTools,
  callExternalMcpTool,
  invokeBuiltInMcpTool,
  testExternalMcpServer,
  TTAX_MCP_PROMPTS_CATALOG,
  TTAX_MCP_RESOURCES_CATALOG,
  TTAX_MCP_TOOL_CATALOG,
  TTAX_MCP_VERSION,
  type TTaxLocalMcpHttpHost
} from "@t-tax/mcp"
import type { SecretVault } from "./secrets.js"

async function renderHtmlListToPdfBuffers(htmlList: string[]): Promise<Buffer[]> {
  const win = new BrowserWindow({
    show: false,
    width: 794,
    height: 1123,
    webPreferences: { offscreen: true, sandbox: true, javascript: false, webSecurity: true }
  })
  const tmpDir = mkdtempSync(join(tmpdir(), "ttax-pdf-"))
  try {
    const out: Buffer[] = []
    for (let i = 0; i < htmlList.length; i++) {
      const htmlPath = join(tmpDir, `doc_${i}.html`)
      writeFileSync(htmlPath, htmlList[i]!, "utf8")
      await win.loadFile(htmlPath)
      const pdfBuf = await win.webContents.printToPDF({
        printBackground: true,
        pageSize: "A4",
        margins: { top: 0.4, bottom: 0.4, left: 0.4, right: 0.4 }
      })
      out.push(Buffer.from(pdfBuf))
    }
    return out
  } finally {
    if (!win.isDestroyed()) win.destroy()
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

async function renderHtmlToPdfBuffer(html: string): Promise<Buffer> {
  const [buf] = await renderHtmlListToPdfBuffers([html])
  return buf!
}

let batchCancelled = false
let batchAbort: AbortController | null = null
const documentExtractions = new Map<string, AbortController>()

export function registerIpcHandlers(params: {
  service: TTaxService
  secrets: SecretVault
  mcpHost: TTaxLocalMcpHttpHost
  getMainWindow: () => BrowserWindow | null
  onCountsChanged: () => void
  onWorkspaceChanged?: (workspaceId: string) => void
  onBeforeDbRestore?: () => void
  onAfterDbRestore?: () => void
}) {
  const { service, secrets, mcpHost } = params

  const getDecryptedProviders = (workspaceId: string): LLMProviderConfig[] => {
    const data = service.getAppData<{ providers?: LLMProviderConfig[] }>(workspaceId, "llm_providers")
    return (data.providers ?? []).map((p) => ({
      ...p,
      apiKey: p.apiKey ? secrets.decrypt(p.apiKey) : ""
    }))
  }

  ipcMain.handle("ttax:platform", () => {
    if (process.platform === "darwin") return "macos"
    if (process.platform === "win32") return "windows"
    return "linux"
  })

  ipcMain.handle("ttax:set-theme-source", (_ev, mode: "dark" | "light" | "system") => {
    nativeTheme.themeSource = mode
  })

  ipcMain.handle(
    "ttax:window-action",
    (
      _ev,
      action:
        | "minimize"
        | "maximize"
        | "close"
        | "open-main"
        | "quit"
        | "open-dashboard"
        | "open-unsorted"
        | "open-accounting"
        | "open-counterparties"
        | "open-copilot"
        | "open-settings"
    ) => {
      if (action === "quit") {
        app.quit()
        return
      }
      const win = params.getMainWindow()
      if (!win) return
      if (action === "minimize") win.minimize()
      else if (action === "maximize") {
        if (win.isMaximized()) win.unmaximize()
        else win.maximize()
      } else if (action === "close") win.close()
      else if (action === "open-main" || action.startsWith("open-")) {
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
        if (action !== "open-main") {
          win.webContents.send("ttax:menu-command", `nav:${action.slice(5)}`)
        }
      }
    }
  )

  ipcMain.handle("ttax:rpc", async (_ev, method: string, args: unknown[] = []) => {
    switch (method) {
      case "listWorkspaces":
        service.ensureWorkspace()
        return service.listWorkspaces()
      case "setActiveWorkspace": {
        const wsId = String(args[0] || "")
        params.onWorkspaceChanged?.(wsId)
        if (wsId) {
          params.getMainWindow()?.webContents.send("ttax:menu-command", `ws:${wsId}`)
        }
        return
      }
      case "createWorkspace":
        return service.createWorkspace(args[0] as Parameters<TTaxService["createWorkspace"]>[0])
      case "updateWorkspace":
        return service.updateWorkspace(args[0] as string, args[1] as Record<string, unknown>)

      case "getSettings":
        return service.getSettings(args[0] as string)
      case "setSetting":
        return service.setSetting(args[0] as string, args[1] as string, args[2] as string)
      case "getLLMProviders":
        return getDecryptedProviders(args[0] as string).map((p) => ({ ...p, apiKey: p.apiKey ? "••••••••" : "" }))
      case "saveLLMProviders": {
        const wsId = args[0] as string
        const list = args[1] as LLMProviderConfig[]
        const saved = getDecryptedProviders(wsId)
        const encrypted = list.map((p) => ({
          ...p,
          apiKey: p.apiKey === "••••••••" ? secrets.encrypt(saved.find((s) => s.provider === p.provider)?.apiKey ?? "") : secrets.encrypt(p.apiKey)
        }))
        service.saveAppData(wsId, "llm_providers", { providers: encrypted })
        return
      }
      case "testLLMProvider": {
        const cfg = args[0] as LLMProviderConfig
        const saved = cfg.apiKey === "••••••••" ? getDecryptedProviders(args[1] as string).find((p) => p.provider === cfg.provider) : undefined
        if (saved && (cfg.baseUrl !== saved.baseUrl || cfg.provider !== saved.provider)) throw new Error("Lưu địa chỉ provider mới trước khi kiểm thử khóa đã lưu.")
        return testProviderVisionSupport({ ...cfg, apiKey: cfg.apiKey === "••••••••" ? saved?.apiKey ?? "" : cfg.apiKey })
      }
      case "discoverOllamaModels":
        return discoverLocalOllamaModels(args[0] as string | undefined)
      case "discoverMuse2Api": {
        const saved = args[1] === "••••••••" ? getDecryptedProviders(args[2] as string).find((p) => p.provider === "muse2api") : undefined
        if (saved && args[0] !== saved.baseUrl) throw new Error("Lưu địa chỉ provider mới trước khi khám phá bằng khóa đã lưu.")
        return discoverMuse2Api(args[0] as string | undefined, args[1] === "••••••••" ? saved?.apiKey : args[1] as string | undefined)
      }

      case "listCategories":
        return service.listCategories(args[0] as string)
      case "upsertCategory":
        return service.upsertCategory(args[0] as string, args[1] as never)
      case "deleteCategory":
        return service.deleteCategory(args[0] as string, args[1] as string)
      case "listProjects":
        return service.listProjects(args[0] as string)
      case "upsertProject":
        return service.upsertProject(args[0] as string, args[1] as never)
      case "deleteProject":
        return service.deleteProject(args[0] as string, args[1] as string)
      case "listFields":
        return service.listFields(args[0] as string)
      case "upsertField":
        return service.upsertField(args[0] as string, args[1] as never)
      case "deleteField":
        return service.deleteField(args[0] as string, args[1] as string)
      case "listCurrencies":
        return service.listCurrencies(args[0] as string)
      case "listAccounts":
        return service.listAccounts(args[0] as string, args[1] as AccountingRegime | undefined)
      case "listLegalRules":
        return service.listLegalRules()

      case "ingestFiles": {
        const wsId = args[0] as string
        const rawFiles = args[1] as Array<{ filename: string; mimetype?: string; base64: string }>
        const src = (args[2] as "upload" | "drop" | "email" | "gdt" | "tray") || "upload"
        const res = await service.ingestFiles(
          wsId,
          rawFiles.map((f) => ({ filename: f.filename, mimetype: f.mimetype, buffer: Buffer.from(f.base64, "base64") })),
          src
        )
        params.onCountsChanged()
        return res
      }
      case "ingestFilePaths": {
        const wsId = args[0] as string
        const paths = args[1] as string[]
        const src = (args[2] as "upload" | "drop" | "email" | "gdt" | "tray") || "upload"
        const inputs = await Promise.all(paths.map(async (fp) => ({ filename: basename(fp), buffer: await readFile(fp) })))
        const res = await service.ingestFiles(wsId, inputs, src)
        params.onCountsChanged()
        return res
      }
      case "listFiles":
        return service.listFiles(args[0] as string, { unreviewedOnly: Boolean(args[1]) })
      case "readFilePreview":
        return service.readFilePreviewData(args[0] as string, args[1] as string)
      case "renderXmlHtmlPreview":
        return service.renderXmlHtmlPreview(args[0] as string, args[1] as string)
      case "cancelDocumentExtraction":
        documentExtractions.get(String(args[0]))?.abort()
        return { ok: true }
      case "extractDocumentText": {
        if (documentExtractions.size >= 4) throw new Error("Đang trích xuất nhiều tài liệu; hãy đợi hoặc hủy tác vụ cũ.")
        const id = String(args[3] || randomUUID())
        if (documentExtractions.has(id)) throw new Error("Yêu cầu trích xuất bị trùng.")
        const controller = new AbortController()
        documentExtractions.set(id, controller)
        try { return await service.extractDocumentText(args[0] as string, args[1] as string, getDecryptedProviders(args[0] as string), args[2] as never, controller.signal) } finally { documentExtractions.delete(id) }
      }
      case "analyzeFile": {
        const wsId = args[0] as string
        const fileId = args[1] as string
        const opts = args[2] as { preferredProvider?: LLMProviderType } | undefined
        const providers = getDecryptedProviders(wsId)
        return service.analyzeFile(wsId, fileId, providers, undefined, opts)
      }
      case "adviseOnFile": {
        const wsId = args[0] as string
        const fileId = args[1] as string
        const question = args[2] as string | undefined
        const providers = getDecryptedProviders(wsId)
        return service.adviseOnFile(wsId, fileId, providers, question)
      }
      case "analyzeFilesBatch": {
        const wsId = args[0] as string
        const fileIds = args[1] as string[]
        const opts = args[2] as { preferredProvider?: LLMProviderType } | undefined
        const providers = getDecryptedProviders(wsId)
        if (batchAbort) throw new Error("Một lô AI khác đang chạy; hãy hủy trước khi chạy lô mới.")
        batchCancelled = false
        const controller = new AbortController()
        batchAbort = controller
        try { return await service.analyzeFilesBatch(
          wsId,
          fileIds,
          providers,
          (ev) => {
            const win = params.getMainWindow()
            if (win && !win.isDestroyed()) {
              win.webContents.send("ttax:batch-progress", ev)
            }
          },
          () => batchCancelled,
          { ...opts, signal: controller.signal }
        ) } finally { if (batchAbort === controller) batchAbort = null }
      }
      case "cancelBatchAnalyze": {
        batchCancelled = true
        batchAbort?.abort()
        return { ok: true }
      }
      case "batchApproveCleanXml": {
        const res = await service.batchApproveCleanXml(args[0] as string, args[1] as string[])
        params.onCountsChanged()
        return res
      }
      case "approveFileToTransaction": {
        const res = await service.approveFileToTransaction(args[0] as string, args[1] as string, args[2] as never)
        params.onCountsChanged()
        return res
      }
      case "splitFileItems": {
        const res = await service.splitFileItemsToTransactions(
          args[0] as string,
          args[1] as string,
          args[2] as LineItemDTO[],
          args[3] as never
        )
        params.onCountsChanged()
        return res
      }
      case "deleteFile": {
        const ok = service.deleteFile(args[0] as string, args[1] as string, args[2] as never)
        params.onCountsChanged()
        return ok
      }
      case "revealFileInFolder": {
        const info = service.getVaultFilePath(args[0] as string, args[1] as string)
        shell.showItemInFolder(info.absPath)
        return true
      }

      case "batchProcessXml": {
        const wsId = args[0] as string
        const rawFiles = args[1] as Array<{ filename: string; mimetype?: string; base64: string }>
        const save = Boolean(args[2])
        const res = await service.batchProcessXmlFiles(
          wsId,
          rawFiles.map((f) => ({ filename: f.filename, mimetype: f.mimetype, buffer: Buffer.from(f.base64, "base64") })),
          save
        )
        if (save) params.onCountsChanged()
        return res
      }
      case "batchProcessXmlSession": {
        const wsId = args[0] as string
        const rawFiles = args[1] as Array<{ filename: string; mimetype?: string; base64: string }>
        return service.batchProcessXmlSession(
          wsId,
          rawFiles.map((f) => ({ filename: f.filename, mimetype: f.mimetype, buffer: Buffer.from(f.base64, "base64") }))
        )
      }
      case "commitBatchXmlSession": {
        const res = await service.commitBatchXmlSession(args[0] as string, args[1] as string, args[2] as number[] | undefined)
        params.onCountsChanged()
        return res
      }
      case "renderParsedXmlHtml":
        return service.renderParsedXmlHtml(args[0] as ParsedEInvoice, args[1] as XmlSignatureVerification | undefined)
      case "savePdfFromHtml": {
        const defaultName = safeAsciiFilename(String(args[0] || "invoice.pdf"))
        const html = String(args[1] || "")
        const saveRes = await dialog.showSaveDialog({
          defaultPath: join(app.getPath("downloads"), defaultName),
          filters: [{ name: "PDF Document", extensions: ["pdf"] }]
        })
        if (saveRes.canceled || !saveRes.filePath) return { canceled: true }
        const buf = await renderHtmlToPdfBuffer(html)
        await writeFile(saveRes.filePath, buf)
        return { savedPath: saveRes.filePath }
      }
      case "saveBatchPdfsFromHtml": {
        const items = args[0] as Array<{ filename: string; html: string }>
        const folderRes = await dialog.showOpenDialog({
          title: "Chọn thư mục lưu các tệp PDF",
          properties: ["openDirectory", "createDirectory"]
        })
        if (folderRes.canceled || !folderRes.filePaths[0]) return { count: 0, canceled: true }
        const outDir = folderRes.filePaths[0]
        mkdirSync(outDir, { recursive: true })
        const bufs = await renderHtmlListToPdfBuffers(items.map((i) => i.html))
        await Promise.all(
          items.map(async (item, idx) => {
            const b = bufs[idx]
            if (b) await writeFile(join(outDir, safeAsciiFilename(item.filename)), b)
          })
        )
        return { folderPath: outDir, count: items.length }
      }

      case "listTransactions":
        return service.listTransactions(args[0] as string, args[1] as never)
      case "getTransactionDetail":
        return service.getTransactionDetail(args[0] as string, args[1] as string)
      case "createTransaction": {
        const tx = await service.createManualTransaction(args[0] as string, args[1] as never)
        params.onCountsChanged()
        return tx
      }
      case "updateTransaction": {
        const tx = service.updateTransaction(args[0] as string, args[1] as string, args[2] as never, {
          repostJournal: args[3] !== false
        })
        params.onCountsChanged()
        return tx
      }
      case "bulkUpdateTransactions": {
        const n = service.bulkUpdateTransactions(args[0] as string, args[1] as string[], args[2] as never)
        params.onCountsChanged()
        return n
      }
      case "deleteTransactions": {
        const n = service.deleteTransactions(args[0] as string, args[1] as string[], args[2] as never)
        params.onCountsChanged()
        return n
      }
      case "reopenTransactionToInbox": {
        const res = service.reopenTransactionToInbox(args[0] as string, args[1] as string)
        params.onCountsChanged()
        return res
      }
      case "getDashboardStats":
        return service.getDashboardStats(args[0] as string, args[1] as string | undefined, args[2] as string | undefined)
      case "getSidebarBadgeCounts":
        return service.getSidebarBadgeCounts(args[0] as string)
      case "searchGlobal":
        return service.searchGlobal(args[0] as string, args[1] as string)
      case "lookupFxRate":
        return getHistoricalExchangeRate(
          args[1] as string,
          args[2] as string,
          args[3] as string,
          service.createFxCacheAdapter()
        )

      case "listJournalEntries":
        return service.listJournalEntries(args[0] as string, args[1] as never)
      case "updateJournalLine":
        service.updateJournalLine(args[0] as string, args[1] as never)
        return
      case "createManualJournalEntry":
        return service.createManualJournalEntry(args[0] as string, args[1] as never)
      case "postVatClosingEntry":
        return service.postVatClosingEntry(args[0] as string, args[1] as never)
      case "getFinancialStatements":
        return service.getFinancialStatements(args[0] as string, args[1] as never)
      case "postPeriodClosingEntry": {
        const res = service.postPeriodClosingEntry(args[0] as string, args[1] as never)
        params.onCountsChanged()
        return res
      }
      case "getVatDeclaration01":
        return service.getVatDeclaration01(args[0] as string, args[1] as never)
      case "exportHtkk01GtgtXml": {
        const res = service.exportHtkk01GtgtXml(args[0] as string, args[1] as never)
        const saveRes = await dialog.showSaveDialog({
          defaultPath: join(app.getPath("downloads"), safeAsciiFilename(res.filename)),
          filters: [{ name: "HTKK XML", extensions: ["xml"] }]
        })
        if (saveRes.canceled || !saveRes.filePath) return { canceled: true }
        await writeFile(saveRes.filePath, res.buffer)
        return { savedPath: saveRes.filePath }
      }
      case "exportFinancialStatementsExcel": {
        const res = await service.exportFinancialStatementsExcel(args[0] as string, args[1] as never)
        const saveRes = await dialog.showSaveDialog({
          defaultPath: join(app.getPath("downloads"), safeAsciiFilename(res.filename))
        })
        if (saveRes.canceled || !saveRes.filePath) return { canceled: true }
        await writeFile(saveRes.filePath, res.buffer)
        return { savedPath: saveRes.filePath }
      }
      case "exportGeneralJournalExcel": {
        const res = await service.exportGeneralJournalExcel(args[0] as string, args[1] as never)
        const saveRes = await dialog.showSaveDialog({
          defaultPath: join(app.getPath("downloads"), safeAsciiFilename(res.filename))
        })
        if (saveRes.canceled || !saveRes.filePath) return { canceled: true }
        await writeFile(saveRes.filePath, res.buffer)
        return { savedPath: saveRes.filePath }
      }
      case "exportCashBankBookExcel": {
        const res = await service.exportCashBankBookExcel(
          args[0] as string,
          args[1] as "cash_s07" | "bank_s08",
          args[2] as never
        )
        const saveRes = await dialog.showSaveDialog({
          defaultPath: join(app.getPath("downloads"), safeAsciiFilename(res.filename))
        })
        if (saveRes.canceled || !saveRes.filePath) return { canceled: true }
        await writeFile(saveRes.filePath, res.buffer)
        return { savedPath: saveRes.filePath }
      }
      case "getTrialBalance":
        return service.getTrialBalance(args[0] as string, args[1] as never)
      case "listOpeningBalances":
        return service.listOpeningBalances(args[0] as string)
      case "saveOpeningBalances":
        return service.saveOpeningBalances(args[0] as string, args[1] as never)
      case "getAccountLedger":
        return service.getAccountLedger(args[0] as string, args[1] as string, args[2] as never)
      case "listCounterparties":
        return service.listCounterparties(args[0] as string)
      case "updateCounterparty":
        return service.updateCounterparty(args[0] as string, args[1] as string, args[2] as never)
      case "batchRefreshCounterparties":
        return service.batchRefreshCounterparties(args[0] as string)
      case "refreshCounterpartyRisk":
        return service.refreshCounterpartyRisk(args[0] as string, args[1] as string)
      case "importBankStatement": {
        const res = await service.importBankStatementAndMatch(
          args[0] as string,
          args[1] as string,
          Buffer.from(args[2] as string, "base64"),
          args[3] as string
        )
        params.onCountsChanged()
        return res
      }
      case "listBankStatements":
        return service.listBankStatements(args[0] as string)
      case "addBankMatch":
        service.addBankMatch(args[0] as string, args[1] as string, args[2] as string, args[3] as number | undefined)
        params.onCountsChanged()
        return
      case "removeBankMatch":
        service.removeBankMatch(args[0] as string, args[1] as string, args[2] as string | undefined)
        params.onCountsChanged()
        return
      case "confirmBankMatch":
        service.confirmBankMatch(args[0] as string, args[1] as string, args[2] as string)
        params.onCountsChanged()
        return
      case "unmatchBankStatement":
        service.unmatchBankStatement(args[0] as string, args[1] as string)
        params.onCountsChanged()
        return
      case "quickPostBankStatement": {
        const tx = await service.quickPostBankStatement(args[0] as string, args[1] as string, args[2] as never)
        params.onCountsChanged()
        return tx
      }
      case "autoConfirmHighConfidenceBankMatches": {
        const res = service.autoConfirmHighConfidenceBankMatches(args[0] as string, args[1] as number | undefined)
        params.onCountsChanged()
        return res
      }
      case "exportBankReconciliationExcel": {
        const res = await service.exportBankReconciliationExcel(args[0] as string)
        const saveRes = await dialog.showSaveDialog({
          defaultPath: join(app.getPath("downloads"), safeAsciiFilename(res.filename)),
          filters: [{ name: "Excel Workbook", extensions: ["xlsx"] }]
        })
        if (saveRes.canceled || !saveRes.filePath) return { canceled: true }
        await writeFile(saveRes.filePath, res.buffer)
        return { savedPath: saveRes.filePath }
      }
      case "getCitDeclaration03":
        return service.getCitDeclaration03(args[0] as string, args[1] as never)
      case "exportHtkk03TndnXml": {
        const res = service.exportHtkk03TndnXml(args[0] as string, args[1] as never)
        const saveRes = await dialog.showSaveDialog({
          defaultPath: join(app.getPath("downloads"), safeAsciiFilename(res.filename)),
          filters: [{ name: "HTKK XML", extensions: ["xml"] }]
        })
        if (saveRes.canceled || !saveRes.filePath) return { canceled: true }
        await writeFile(saveRes.filePath, res.buffer)
        return { savedPath: saveRes.filePath }
      }
      case "exportCitDeclaration03Excel": {
        const res = await service.exportCitDeclaration03Excel(args[0] as string, args[1] as never)
        const saveRes = await dialog.showSaveDialog({
          defaultPath: join(app.getPath("downloads"), safeAsciiFilename(res.filename)),
          filters: [{ name: "Excel Workbook", extensions: ["xlsx"] }]
        })
        if (saveRes.canceled || !saveRes.filePath) return { canceled: true }
        await writeFile(saveRes.filePath, res.buffer)
        return { savedPath: saveRes.filePath }
      }
      case "getHkdDeclaration01Cnkd":
        return service.getHkdDeclaration01Cnkd(args[0] as string, args[1] as never)
      case "exportHtkk01CnkdXml": {
        const res = service.exportHtkk01CnkdXml(args[0] as string, args[1] as never)
        const saveRes = await dialog.showSaveDialog({
          defaultPath: join(app.getPath("downloads"), safeAsciiFilename(res.filename)),
          filters: [{ name: "HTKK XML", extensions: ["xml"] }]
        })
        if (saveRes.canceled || !saveRes.filePath) return { canceled: true }
        await writeFile(saveRes.filePath, res.buffer)
        return { savedPath: saveRes.filePath }
      }
      case "reconcileGdtInvoices":
        return service.reconcileGdtInvoices(args[0] as string, args[1] as never)
      case "exportGdtReconciliationExcel": {
        const res = await service.exportGdtReconciliationExcel(args[0] as string, args[1] as never)
        const saveRes = await dialog.showSaveDialog({
          defaultPath: join(app.getPath("downloads"), safeAsciiFilename(res.filename)),
          filters: [{ name: "Excel Workbook", extensions: ["xlsx"] }]
        })
        if (saveRes.canceled || !saveRes.filePath) return { canceled: true }
        await writeFile(saveRes.filePath, res.buffer)
        return { savedPath: saveRes.filePath }
      }

      case "getAppData": {
        if (["llm_providers", "mcp_host"].includes(String(args[1]))) throw new Error("Use the dedicated settings API for secrets.")
        const data = service.getAppData<Record<string, unknown>>(args[0] as string, args[1] as string)
        if (args[1] === "email" && Array.isArray(data.servers)) return { ...data, servers: data.servers.map((s) => ({ ...s, encryptedPassword: undefined, password: undefined })) }
        return data
      }
      case "saveAppData":
        if (["llm_providers", "mcp_host", "email"].includes(String(args[1]))) throw new Error("Use the dedicated settings API for secrets.")
        return service.saveAppData(args[0] as string, args[1] as string, args[2])
      case "saveEmailServer": {
        const wsId = args[0] as string
        const form = args[1] as {
          name: string
          provider: string
          host: string
          port: number
          secure: boolean
          username: string
          password: string
          folder: string
        }
        const curr = service.getAppData<{ servers?: Array<Record<string, unknown>> }>(wsId, "email")
        const servers = curr.servers ?? []
        servers.push({
          id: randomUUID(),
          name: form.name,
          provider: form.provider,
          host: form.host,
          port: form.port,
          secure: form.secure,
          username: form.username,
          encryptedPassword: secrets.encrypt(form.password),
          folder: form.folder || "INBOX",
          allowedExtensions: [".xml", ".pdf", ".zip", ".png", ".jpg", ".jpeg", ".webp"],
          lastProcessedUid: 0,
          status: "idle",
          isActive: true
        })
        service.saveAppData(wsId, "email", { servers })
        return { servers: servers.map((s) => ({ ...s, encryptedPassword: undefined, password: undefined })) }
      }
      case "syncEmailNow": {
        const res = await service.syncEmailNow(args[0] as string, args[1] as string, (enc) => secrets.decrypt(enc))
        params.onCountsChanged()
        return res
      }

      case "fetchGdtCaptcha":
        return fetchGdtCaptcha()
      case "gdtLoginAndQuery": {
        const p = args[0] as {
          username: string
          password: string
          captchaKey: string
          captchaValue: string
          direction: TransactionDirection
          fromDateDmy: string
          toDateDmy: string
        }
        const { token } = await authenticateGdtSession({
          username: p.username,
          password: p.password,
          captchaKey: p.captchaKey,
          captchaValue: p.captchaValue
        })
        const invoices = await queryGdtInvoices({
          token,
          direction: p.direction,
          fromDateDmy: p.fromDateDmy,
          toDateDmy: p.toDateDmy
        })
        return { token, invoices }
      }
      case "gdtDownloadAndIngest": {
        const p = args[0] as { workspaceId: string; token: string; invoices: GdtInvoiceSummary[] }
        let imported = 0
        for (const inv of p.invoices.slice(0, 500)) {
          try {
            const zipBuf = await downloadGdtInvoiceXmlZip({
              token: p.token,
              nbmst: inv.nbmst,
              khhdon: inv.khhdon,
              shdon: inv.shdon,
              khmshdon: inv.khmshdon,
              sourceEndpoint: inv.sourceEndpoint
            })
            const ing = await service.ingestFiles(
              p.workspaceId,
              [{ filename: `${inv.nbmst}_${inv.khhdon}_${inv.shdon}.zip`, mimetype: "application/zip", buffer: zipBuf }],
              "gdt"
            )
            imported += ing.createdFiles.length
          } catch {
            // Skip individual failed download without aborting batch
          }
        }
        params.onCountsChanged()
        return { imported }
      }

      case "exportReport": {
        const wsId = args[0] as string
        const kind = args[1] as "htkk_in" | "htkk_out" | "misa_in" | "misa_out" | "fast_bravo" | "csv" | "zip"
        const filters = args[2] as Record<string, unknown> | undefined
        const res = await service.exportReport(wsId, kind, filters as never)
        const saveRes = await dialog.showSaveDialog({
          defaultPath: join(app.getPath("downloads"), safeAsciiFilename(res.filename))
        })
        if (saveRes.canceled || !saveRes.filePath) return { canceled: true }
        writeFileSync(saveRes.filePath, res.buffer)
        return { savedPath: saveRes.filePath }
      }
      case "exportAccountLedgerExcel": {
        const res = await service.exportAccountLedgerExcel(args[0] as string, args[1] as string, args[2] as never)
        const saveRes = await dialog.showSaveDialog({
          defaultPath: join(app.getPath("downloads"), safeAsciiFilename(res.filename))
        })
        if (saveRes.canceled || !saveRes.filePath) return { canceled: true }
        await writeFile(saveRes.filePath, res.buffer)
        return { savedPath: saveRes.filePath }
      }
      case "exportHkdBookExcel": {
        const res = await service.exportHkdBookExcel(args[0] as string, args[1] as never, args[2] as never)
        const saveRes = await dialog.showSaveDialog({
          defaultPath: join(app.getPath("downloads"), safeAsciiFilename(res.filename))
        })
        if (saveRes.canceled || !saveRes.filePath) return { canceled: true }
        await writeFile(saveRes.filePath, res.buffer)
        return { savedPath: saveRes.filePath }
      }
      case "exportBatchXmlExcel": {
        const res = await service.exportBatchXmlExcel(args[0] as never)
        const saveRes = await dialog.showSaveDialog({
          defaultPath: join(app.getPath("downloads"), safeAsciiFilename(res.filename))
        })
        if (saveRes.canceled || !saveRes.filePath) return { canceled: true }
        await writeFile(saveRes.filePath, res.buffer)
        return { savedPath: saveRes.filePath }
      }
      case "previewTabularImport":
        return service.previewTabularImport(args[0] as string, Buffer.from(args[1] as string, "base64"))
      case "commitTabularImport": {
        const res = service.commitTabularImport(
          args[0] as string,
          args[1] as string[],
          args[2] as string[][],
          args[3] as Record<string, string>,
          args[4] as TransactionDirection
        )
        params.onCountsChanged()
        return res
      }
      case "renderOutgoingInvoiceHtml":
        return service.renderOutgoingInvoice(args[0] as OutgoingInvoiceTemplateData)

      case "exportBackupZip": {
        const buf = await service.exportBackup(args[0] as string)
        const saveRes = await dialog.showSaveDialog({
          defaultPath: join(app.getPath("downloads"), `t_tax_backup_${new Date().toISOString().slice(0, 10)}.zip`),
          filters: [{ name: "ZIP Archive", extensions: ["zip"] }]
        })
        if (saveRes.canceled || !saveRes.filePath) return { canceled: true }
        writeFileSync(saveRes.filePath, buf)
        return { savedPath: saveRes.filePath }
      }
      case "restoreBackupZip": {
        const openRes = await dialog.showOpenDialog({
          title: "Chọn tệp sao lưu T-Tax (.zip)",
          filters: [{ name: "ZIP Archive", extensions: ["zip"] }],
          properties: ["openFile"]
        })
        if (openRes.canceled || !openRes.filePaths[0]) return { canceled: true }
        const zipBuf = await readFile(openRes.filePaths[0])
        const res = await service.restoreBackup(zipBuf)
        params.onCountsChanged()
        return res
      }

      // Round 4: AI Copilot, Tax Audit, Cashflow Forecast, AR/AP Aging, Fixed Assets, Smart Rules & MCP Hub
      case "runTaxAudit":
        return service.runTaxAudit(args[0] as string)
      case "getCashflowAnalytics":
        return service.getCashflowAnalytics(args[0] as string, args[1] as number | undefined)
      case "getArApAging":
        return service.getArApAging(args[0] as string, args[1] as string | undefined)
      case "exportArApAgingExcel": {
        const res = await service.exportArApAgingExcel(args[0] as string, args[1] as string | undefined)
        const saveRes = await dialog.showSaveDialog({
          defaultPath: join(app.getPath("downloads"), safeAsciiFilename(res.filename))
        })
        if (saveRes.canceled || !saveRes.filePath) return { canceled: true }
        await writeFile(saveRes.filePath, res.buffer)
        return { savedPath: saveRes.filePath }
      }
      case "listSmartRules":
        return service.listSmartRules(args[0] as string)
      case "upsertSmartRule":
        return service.upsertSmartRule(args[0] as string, args[1] as never)
      case "deleteSmartRule":
        return service.deleteSmartRule(args[0] as string, args[1] as string)
      case "proposeSmartRules":
        return service.proposeSmartRules(args[0] as string)
      case "applySmartRulesToLedger": {
        const res = service.applySmartRulesToLedger(args[0] as string)
        params.onCountsChanged()
        return res
      }
      case "listFixedAssets":
        return service.listFixedAssets(args[0] as string)
      case "createFixedAsset":
        return service.createFixedAsset(args[0] as string, args[1] as never)
      case "deleteFixedAsset":
        return service.deleteFixedAsset(args[0] as string, args[1] as string)
      case "runMonthlyDepreciation": {
        const res = service.runMonthlyDepreciation(args[0] as string, args[1] as string)
        params.onCountsChanged()
        return res
      }
      case "reverseDepreciationPeriod": {
        const res = service.reverseDepreciationPeriod(args[0] as string, args[1] as string)
        params.onCountsChanged()
        return res
      }
      case "disposeFixedAsset": {
        const res = service.disposeFixedAsset(args[0] as string, args[1] as string, args[2] as never)
        params.onCountsChanged()
        return res
      }
      case "listPitEmployees":
        return service.listPitEmployees(args[0] as string)
      case "upsertPitEmployee":
        return service.upsertPitEmployee(args[0] as string, args[1] as never)
      case "deletePitEmployee":
        return service.deletePitEmployee(args[0] as string, args[1] as string)
      case "listPitPayrollEntries":
        return service.listPitPayrollEntries(args[0] as string, args[1] as never)
      case "postPitPayrollEntry": {
        const res = service.postPitPayrollEntry(args[0] as string, args[1] as never)
        params.onCountsChanged()
        return res
      }
      case "deletePitPayrollEntry": {
        const res = service.deletePitPayrollEntry(args[0] as string, args[1] as string)
        params.onCountsChanged()
        return res
      }
      case "getPitDeclaration05":
        return service.getPitDeclaration05(args[0] as string, args[1] as never)
      case "exportHtkk05TncnXml": {
        const res = service.exportHtkk05TncnXml(args[0] as string, args[1] as never)
        const saveRes = await dialog.showSaveDialog({
          defaultPath: join(app.getPath("downloads"), safeAsciiFilename(res.filename)),
          filters: [{ name: "HTKK XML", extensions: ["xml"] }]
        })
        if (saveRes.canceled || !saveRes.filePath) return { canceled: true }
        await writeFile(saveRes.filePath, res.buffer)
        return { savedPath: saveRes.filePath }
      }
      case "listInventoryItems":
        return service.listInventoryItems(args[0] as string)
      case "upsertInventoryItem":
        return service.upsertInventoryItem(args[0] as string, args[1] as never)
      case "deleteInventoryItem":
        return service.deleteInventoryItem(args[0] as string, args[1] as string)
      case "recordInventoryMovement": {
        const res = service.recordInventoryMovement(args[0] as string, args[1] as never)
        params.onCountsChanged()
        return res
      }
      case "getInventoryStockCard":
        return service.getInventoryStockCard(args[0] as string, args[1] as string, args[2] as never)
      case "receiveCrmInvoice": {
        const res = await service.receiveCrmInvoice(args[0] as string, args[1] as never)
        params.onCountsChanged()
        return res
      }
      case "importCrmInvoices": {
        const res = await service.importCrmInvoices(args[0] as string, args[1] as never)
        params.onCountsChanged()
        return res
      }
      case "listAiSessions":
        return service.listAiSessions(args[0] as string)
      case "listAiMessages":
        return service.listAiMessages(args[0] as string)
      case "deleteAiSession":
        return service.deleteAiSession(args[0] as string, args[1] as string)
      case "chatWithCopilot": {
        const wsId = args[0] as string
        const payload = args[1] as {
          sessionId?: string
          prompt: string
          attachments?: CopilotAttachmentInput[]
          preferredProvider?: LLMProviderType
        }
        const providers = getDecryptedProviders(wsId)
        const externalServers = service.listExternalMcpServers(wsId)
        const externalMcpTools = buildCopilotExternalMcpTools(externalServers)
        const res = await service.chatWithCopilot(wsId, {
          sessionId: payload.sessionId,
          prompt: payload.prompt,
          attachments: payload.attachments,
          preferredProvider: payload.preferredProvider,
          providers,
          externalMcpTools
        })
        if (payload.attachments && payload.attachments.length > 0) {
          params.onCountsChanged()
        }
        return res
      }
      case "getMcpCatalog":
        return {
          version: TTAX_MCP_VERSION,
          tools: TTAX_MCP_TOOL_CATALOG,
          resources: TTAX_MCP_RESOURCES_CATALOG,
          prompts: TTAX_MCP_PROMPTS_CATALOG,
          stdioCliHint: `TTAX_DATA_DIR="${app.getPath("userData")}" npx t-tax-mcp`
        }
      case "getMcpHostStatus":
        return mcpHost.getStatus()
      case "startMcpHost": {
        const st = await mcpHost.start(args[0] as number | undefined)
        const ws = service.ensureWorkspace()
        const prev = service.getAppData<Record<string, unknown>>(ws.id, "mcp_host")
        service.saveAppData(ws.id, "mcp_host", {
          ...prev,
          bearerToken: secrets.encrypt(st.bearerToken),
          port: st.port,
          autoStart: true
        })
        return st
      }
      case "stopMcpHost": {
        const st = await mcpHost.stop()
        const ws = service.ensureWorkspace()
        const prev = service.getAppData<Record<string, unknown>>(ws.id, "mcp_host")
        service.saveAppData(ws.id, "mcp_host", {
          ...prev,
          bearerToken: secrets.encrypt(st.bearerToken),
          port: st.port,
          autoStart: false
        })
        return st
      }
      case "rotateMcpToken": {
        const token = mcpHost.rotateToken()
        const ws = service.ensureWorkspace()
        const prev = service.getAppData<Record<string, unknown>>(ws.id, "mcp_host")
        service.saveAppData(ws.id, "mcp_host", {
          ...prev,
          bearerToken: secrets.encrypt(token)
        })
        return mcpHost.getStatus()
      }
      case "getMuseMcpStatus":
        return mcpHost.getMuseStatus(args[0] === true)
      case "updateMuseMcpConfig":
        return mcpHost.updateMuseConfig((args[0] as { enabled?: boolean; permission?: "read_only" | "safe_control" | "full" }) ?? {})
      case "rotateMuseMcpToken":
        return mcpHost.rotateMuseToken()
      case "invokeBuiltInMcpTool":
        return invokeBuiltInMcpTool(
          service,
          args[0] as string,
          args[1] as string,
          (args[2] as Record<string, unknown>) ?? {}
        )
      case "listExternalMcpServers":
        return service.listExternalMcpServers(args[0] as string)
      case "saveExternalMcpServer":
        return service.saveExternalMcpServer(args[0] as string, args[1] as never)
      case "deleteExternalMcpServer":
        return service.deleteExternalMcpServer(args[0] as string, args[1] as string)
      case "testExternalMcpServer": {
        const wsId = args[0] as string
        const cfg = args[1] as Parameters<typeof testExternalMcpServer>[0]
        const res = await testExternalMcpServer(cfg)
        if (cfg.id) {
          service.saveExternalMcpServer(wsId, {
            ...cfg,
            cachedTools: res.ok ? res.tools : cfg.cachedTools,
            lastConnectedAt: res.ok ? new Date().toISOString() : cfg.lastConnectedAt,
            lastError: res.ok ? undefined : res.message
          })
        }
        return res
      }
      case "callExternalMcpTool":
        return callExternalMcpTool(args[0] as never, args[1] as string, (args[2] as Record<string, unknown>) ?? {})

      // v0.4.0 Rust Engine + Tax Risk Scanner + Bank Sync + HTKK Validator + Audit Defense Pack
      case "getRustEngineStatus":
        return getRustEngineStatus()
      case "getTaxRiskBlacklist":
        return service.getTaxRiskBlacklist(args[0] as string)
      case "saveTaxRiskBlacklist":
        return service.saveTaxRiskBlacklist(args[0] as string, args[1] as TaxRiskBlacklistEntry[] | string)
      case "scanWorkspaceTaxRisks":
        return service.scanWorkspaceTaxRisks(
          args[0] as string,
          args[1] as { dateFrom?: string; dateTo?: string; forceRefresh?: boolean } | undefined
        )
      case "getBankSyncConnections":
        return service.getBankSyncConnections(args[0] as string, { maskSecrets: true })
      case "saveBankSyncConnections":
        return service.saveBankSyncConnections(
          args[0] as string,
          args[1] as BankSyncConnectionConfig[],
          (v) => secrets.encrypt(v),
          (v) => secrets.decrypt(v)
        )
      case "syncBankConnectionNow": {
        const res = await service.syncBankConnectionNow(
          args[0] as string,
          args[1] as string,
          (v) => secrets.decrypt(v)
        )
        params.onCountsChanged()
        return res
      }
      case "validateHtkkDeclaration":
        return service.validateHtkkDeclaration(
          args[0] as string,
          args[1] as HtkkFormCode,
          (args[2] as Record<string, unknown>) ?? {}
        )
      case "exportAuditDefensePack": {
        const pack = await service.exportAuditDefensePack(
          args[0] as string,
          args[1] as { dateFrom?: string; dateTo?: string; transactionIds?: string[] } | undefined
        )
        const saveRes = await dialog.showSaveDialog({
          defaultPath: join(app.getPath("downloads"), safeAsciiFilename(pack.filename)),
          filters: [{ name: "ZIP Archive", extensions: ["zip"] }]
        })
        if (saveRes.canceled || !saveRes.filePath) return { canceled: true }
        await writeFile(saveRes.filePath, pack.zipBuffer)
        return {
          savedPath: saveRes.filePath,
          filename: pack.filename,
          entryCount: pack.entryCount,
          engineUsed: pack.engineUsed,
          sha256Hex: pack.sha256Hex
        }
      }
      case "exportNativeInvoicePdf": {
        const parsed = args[0] as ParsedEInvoice
        const signature = args[1] as XmlSignatureVerification | undefined
        const defaultName = safeAsciiFilename(String(args[2] || `${parsed.symbol || "HD"}_${parsed.invoiceNumber || "export"}.pdf`))
        const pdfBuf = renderNativeInvoicePdf(parsed, signature)
        if (!pdfBuf) {
          throw new Error("Rust PDF engine chưa sẵn sàng trên kiến trúc này.")
        }
        const saveRes = await dialog.showSaveDialog({
          defaultPath: join(app.getPath("downloads"), defaultName.endsWith(".pdf") ? defaultName : `${defaultName}.pdf`),
          filters: [{ name: "PDF Document", extensions: ["pdf"] }]
        })
        if (saveRes.canceled || !saveRes.filePath) return { canceled: true }
        await writeFile(saveRes.filePath, pdfBuf)
        return { savedPath: saveRes.filePath }
      }

      default:
        throw new Error(`Unknown IPC method: ${method}`)
    }
  })
}

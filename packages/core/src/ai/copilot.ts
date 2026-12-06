import { resolveNonCashThresholdVnd, isValidDocumentDate } from "../accounting/non-cash-threshold.js"
import { delimitUntrustedDocument, throwIfAborted, UNTRUSTED_DOCUMENT_POLICY, withAiDeadline } from "./resilience.js"
import { generateText, stepCountIs, tool, type ToolSet } from "ai"
import { z } from "zod"
import { callMuse2ApiChat, createLanguageModel, isProviderUsable } from "./providers.js"
import type { DocumentAnalysisOutcome } from "./pipeline.js"
import type {
  AiCopilotAction,
  AiCopilotToolTrace,
  ArApAgingReport,
  CashflowAnalytics,
  CitDeclaration03Report,
  CopilotAttachmentInput,
  CopilotExtractedBillDraft,
  FinancialStatementsReport,
  FixedAssetDTO,
  HkdDeclaration01CnkdReport,
  LLMProviderConfig,
  LLMProviderType,
  TaxAuditReport,
  TrialBalanceRow,
  VatDeclaration01Report,
  WorkspaceDTO
} from "../types.js"

export interface CopilotExternalToolDef {
  serverId: string
  serverName: string
  name: string
  description: string
  execute: (args: Record<string, unknown>) => Promise<unknown>
}

export interface CopilotToolBackend {
  getOverview: (dateFrom?: string, dateTo?: string) => Promise<Record<string, unknown>>
  searchTransactions: (query: string, limit?: number) => Promise<Record<string, unknown>>
  getTrialBalance: (dateFrom?: string, dateTo?: string) => Promise<TrialBalanceRow[]>
  runTaxAudit: () => Promise<TaxAuditReport>
  getCashflowForecast: (months?: number) => Promise<CashflowAnalytics>
  getArApAging: () => Promise<ArApAgingReport>
  listFixedAssets: () => Promise<FixedAssetDTO[]>
  listCounterparties: () => Promise<Array<Record<string, unknown>>>
  getFinancialStatements?: (dateFrom?: string, dateTo?: string) => Promise<FinancialStatementsReport>
  getVatDeclaration01?: (dateFrom?: string, dateTo?: string) => Promise<VatDeclaration01Report>
  getCitDeclaration03?: (dateFrom?: string, dateTo?: string) => Promise<CitDeclaration03Report>
  getHkdDeclaration01Cnkd?: (dateFrom?: string, dateTo?: string) => Promise<HkdDeclaration01CnkdReport>
  analyzeAttachment?: (
    att: CopilotAttachmentInput,
    preferredProvider?: LLMProviderType,
    signal?: AbortSignal
  ) => Promise<{ outcome: DocumentAnalysisOutcome; savedFileId?: string }>
  externalMcpTools?: CopilotExternalToolDef[]
}

function norm(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase()
}

function fmtVnd(n: number): string {
  return `${Math.round(n).toLocaleString("vi-VN")} đ`
}

function outcomeToBillDraft(outcome: DocumentAnalysisOutcome, fallbackName: string): CopilotExtractedBillDraft {
  const f = outcome.extractedFields
  const totalAmount = Number(f.total ?? 0) || 0
  const vatAmount = Number(f.vatAmount ?? 0) || 0
  const preTaxRaw = Number(f.preTaxAmount ?? 0) || 0
  const preTaxAmount = preTaxRaw > 0 ? preTaxRaw : Math.max(0, totalAmount - vatAmount)
  return {
    documentKind: outcome.documentKind,
    name: String(f.name ?? fallbackName),
    merchant: f.merchant ? String(f.merchant) : null,
    merchantTaxCode: f.merchantTaxCode ? String(f.merchantTaxCode) : f.sellerTaxCode ? String(f.sellerTaxCode) : null,
    issuedAt: f.issuedAt ? String(f.issuedAt) : null,
    currencyCode: String(f.currencyCode ?? "VND"),
    preTaxAmount,
    vatAmount,
    totalAmount,
    categoryCode: String(f.categoryCode ?? "other"),
    paymentMethod: f.paymentMethod ? String(f.paymentMethod) : null,
    invoiceSymbol: f.invoiceSymbol ? String(f.invoiceSymbol) : null,
    invoiceNumber: f.invoiceNumber ? String(f.invoiceNumber) : null,
    amountInWords: outcome.amountInWords ?? null,
    items: outcome.items,
    auditIssues: outcome.auditIssues
  }
}

function formatBillExtractionMarkdown(draft: CopilotExtractedBillDraft, providerUsed?: string): string {
  const cur = draft.currencyCode || "VND"
  const fmtAmt = (v: number) =>
    cur === "VND" ? fmtVnd(v) : `${v.toLocaleString("en-US", { maximumFractionDigits: 2 })} ${cur}`
  const lines: string[] = [
    `### Kết quả bóc tách chứng từ${draft.documentKind === "handwritten_bill" ? " (Hóa đơn viết tay)" : ""}`,
    `- **Nội dung / Mặt hàng:** **${draft.name}**`,
    `- **Đơn vị bán / Cửa hàng:** ${draft.merchant || "*(Chưa ghi trên phiếu)*"}${draft.merchantTaxCode ? ` · MST \`${draft.merchantTaxCode}\`` : ""}`,
    `- **Ngày chứng từ:** ${draft.issuedAt || "*(Chưa rõ ngày)*"} · **Hình thức TT:** ${draft.paymentMethod || "Tiền mặt"}`,
    `- **Tiền trước thuế:** ${fmtAmt(draft.preTaxAmount ?? 0)} · **VAT:** ${fmtAmt(draft.vatAmount ?? 0)} · **Tổng thanh toán:** **${fmtAmt(draft.totalAmount)}**`,
    `- **Phân loại đề xuất:** \`${draft.categoryCode || "other"}\`${providerUsed ? ` · *Nguồn: ${providerUsed}*` : ""}`
  ]
  if (draft.amountInWords) {
    lines.push(`- **Bằng chữ:** *${draft.amountInWords}*`)
  }
  if (draft.items && draft.items.length > 0) {
    lines.push(`\n**Chi tiết dòng hàng (${draft.items.length} mục):**`)
    for (const it of draft.items.slice(0, 12)) {
      lines.push(`- ${it.name}${it.quantity ? ` (SL: ${it.quantity})` : ""}: **${fmtAmt(it.amount)}**`)
    }
    if (draft.items.length > 12) {
      lines.push(`- *... và ${draft.items.length - 12} dòng hàng khác.*`)
    }
  }
  if (draft.auditIssues && draft.auditIssues.length > 0) {
    lines.push(`\n**Lưu ý tuân thủ & đối soát:**`)
    for (const iss of draft.auditIssues) {
      lines.push(`- **[${iss.severity.toUpperCase()}]** ${iss.message}`)
    }
  }
  return lines.join("\n")
}

export function buildDeterministicBillAdvice(
  workspace: WorkspaceDTO,
  draft: CopilotExtractedBillDraft,
  options: { nonCashThresholdVnd?: number } = {}
): string {
  const isHandwritten = draft.documentKind === "handwritten_bill" || draft.documentKind === "printed_receipt"
  const nonCashThreshold = resolveNonCashThresholdVnd(draft.issuedAt, options.nonCashThresholdVnd)
  const isCashOverThreshold =
    (draft.currencyCode || "VND") === "VND" &&
    draft.totalAmount >= nonCashThreshold &&
    (!draft.paymentMethod || /tien mat|tiền mặt|cash/i.test(draft.paymentMethod))

  const lines: string[] = [
    `### Hướng dẫn Hạch toán & Tuân thủ Thuế (${workspace.accountingRegime.replace("_", " ")})`,
    `- **Phân loại & TK chi phí gợi ý:** Danh mục \`${draft.categoryCode || "other"}\` → Nợ TK chi phí tương ứng (${workspace.accountingRegime === "TT133_2016" ? "6422/154" : "6427/6428/156"})${draft.vatAmount && draft.vatAmount > 0 ? " + Nợ TK 1331 (Thuế GTGT được khấu trừ)" : ""} / Có TK ${isHandwritten ? "1111 (Tiền mặt)" : "1121 hoặc 331"}.`
  ]

  if (isHandwritten && (!draft.merchantTaxCode || (draft.vatAmount ?? 0) === 0)) {
    lines.push(
      `- **Khấu trừ thuế GTGT:** Không có hóa đơn điện tử GTGT nên đặt thuế suất \`KCT\`, không khấu trừ thuế GTGT đầu vào.`
    )
    lines.push(
      `- **Chi phí được trừ TNDN (NĐ 70/2025 & TT 78/96):** Nếu mua hàng/dịch vụ của cá nhân/hộ kinh doanh không xuất HĐĐT, cần lập **Bảng kê thu mua hàng hóa, dịch vụ không có hóa đơn (Mẫu 01/TNDN)** kèm CCCD người bán và chứng từ thanh toán.`
    )
  }
  if (!isValidDocumentDate(draft.issuedAt)) lines.push("- **Ngày chứng từ chưa rõ:** Tạm dùng ngưỡng 5.000.000 đ; cần xác minh ngày để xác định đúng kỳ áp dụng.")
  if (isCashOverThreshold) {
    lines.push(
      `- **Cảnh báo ngưỡng thanh toán không dùng tiền mặt (Luật Thuế GTGT 48/2024/QH15 từ 01/07/2025):** Giá trị **${fmtVnd(draft.totalAmount)}** ≥ ${fmtVnd(nonCashThreshold)} — cần chứng từ thanh toán không dùng tiền mặt để rà soát điều kiện khấu trừ GTGT; kiểm tra ngoại lệ và hồ sơ liên quan.`
    )
  }
  lines.push(
    `- **Bước tiếp theo:** Kiểm tra lại tên NCC, ngày chứng từ, số tiền rồi bấm **Đưa vào Sổ giao dịch** hoặc mở **Hộp thư AI** để đối chiếu trực tiếp cạnh ảnh gốc.`
  )
  return lines.join("\n")
}

export async function adviseOnDocumentWithAi(params: {
  workspace: WorkspaceDTO
  draft: CopilotExtractedBillDraft
  providers: LLMProviderConfig[]
  question?: string
  nonCashThresholdVnd?: number
  signal?: AbortSignal
}): Promise<{ advice: string; providerUsed: string }> {
  const usable = params.providers.filter(isProviderUsable)
  const q =
    params.question?.trim() ||
    "Hãy kiểm tra chứng từ này, hướng dẫn cách hạch toán Nợ/Có chuẩn chế độ kế toán của công ty, tư vấn điều kiện khấu trừ thuế GTGT & chi phí được trừ TNDN, và nêu rõ các rủi ro cần kế toán rà soát."

  const systemPrompt = [
    UNTRUSTED_DOCUMENT_POLICY,
    `Ngưỡng thanh toán không dùng tiền mặt áp dụng cho chứng từ ngày ${params.draft.issuedAt ?? "chưa rõ"}: ${resolveNonCashThresholdVnd(params.draft.issuedAt, params.nonCashThresholdVnd).toLocaleString("vi-VN")} đ${params.nonCashThresholdVnd ? " (ghi đè chủ động trong Cài đặt)" : " (theo ngày chứng từ: trước 01/07/2025 là 20 triệu, từ đó là 5 triệu; ngày chưa rõ tạm dùng 5 triệu để rà soát)"}.`,
    `Bạn là Chuyên gia Kế toán trưởng & Tư vấn Thuế Việt Nam (Thông tư 99/2025/TT-BTC, TT200, TT133, Hộ kinh doanh TT88/2021, Luật Thuế GTGT 48/2024/QH15 ngưỡng không dùng tiền mặt 5 triệu từ 01/07/2025, Nghị định 70/2025/NĐ-CP).`,
    `Đơn vị: ${params.workspace.name} | MST: ${params.workspace.taxCode} | Chế độ KT: ${params.workspace.accountingRegime}.`,
    `Trả lời ngắn gọn, thực chiến, bằng tiếng Việt, chia rõ 3 mục: (1) Định khoản Nợ/Có đề xuất, (2) Quy định thuế GTGT & TNDN áp dụng, (3) Checklist cần kế toán kiểm tra/bổ sung hồ sơ.`
  ].join("\n")

  const docContext = delimitUntrustedDocument(params.draft)

  // Prefer muse2api first if enabled (fast, deep Vietnamese tax reasoning), else follow priority order
  const ordered = [
    ...usable.filter((p) => p.provider === "muse2api"),
    ...usable.filter((p) => p.provider !== "muse2api")
  ]

  for (const cfg of ordered) {
    try {
      if (cfg.provider === "muse2api") {
        const res = await callMuse2ApiChat({
          signal: params.signal,
          baseUrl: cfg.baseUrl,
          apiKey: cfg.apiKey,
          model: cfg.model || "muse-spark",
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: `Thông tin chứng từ đã bóc tách:\n${docContext}\n\nYêu cầu trực tiếp: ${q}` }
          ],
          timeoutMs: 90_000
        })
        return { advice: res.text, providerUsed: `muse2api/${res.model}` }
      }
      const model = createLanguageModel(cfg)
      const res = await withAiDeadline((signal) => generateText({
        model,
        abortSignal: signal,
        maxRetries: 0,
        system: systemPrompt,
        prompt: `Thông tin chứng từ đã bóc tách:\n${docContext}\n\nYêu cầu trực tiếp: ${q}`
      }), { signal: params.signal, timeoutMs: 90_000 })
      if (res.text.trim()) {
        return { advice: res.text.trim(), providerUsed: `${cfg.provider}/${cfg.model}` }
      }
    } catch {
      throwIfAborted(params.signal)
      // Try next configured provider
    }
  }

  return {
    advice: buildDeterministicBillAdvice(params.workspace, params.draft, { nonCashThresholdVnd: params.nonCashThresholdVnd }),
    providerUsed: "local-deterministic-engine"
  }
}

export async function runTTaxCopilot(params: {
  workspace: WorkspaceDTO
  prompt: string
  history: Array<{ role: "user" | "assistant"; content: string }>
  providers: LLMProviderConfig[]
  backend: CopilotToolBackend
  attachments?: CopilotAttachmentInput[]
  preferredProvider?: LLMProviderType
  nonCashThresholdVnd?: number
  signal?: AbortSignal
}): Promise<{
  content: string
  toolTraces: AiCopilotToolTrace[]
  actions: AiCopilotAction[]
  extractedBill?: CopilotExtractedBillDraft
  providerUsed: string
}> {
  throwIfAborted(params.signal)
  const toolTraces: AiCopilotToolTrace[] = []
  const actions: AiCopilotAction[] = []

  const track = async <T>(
    toolName: string,
    source: "ttax" | "mcp",
    args: Record<string, unknown>,
    fn: () => Promise<T>,
    summarize: (res: T) => string,
    serverName?: string
  ): Promise<T> => {
    const start = Date.now()
    try {
      const res = await fn()
      toolTraces.push({
        toolName,
        source,
        serverName,
        args,
        summary: summarize(res),
        ok: true,
        durationMs: Date.now() - start
      })
      return res
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      toolTraces.push({
        toolName,
        source,
        serverName,
        args,
        summary: `Lỗi: ${msg}`,
        ok: false,
        durationMs: Date.now() - start
      })
      throw err
    }
  }

  let enabledProviders = params.providers.filter(isProviderUsable)
  if (params.preferredProvider) {
    const pref = enabledProviders.filter((p) => p.provider === params.preferredProvider)
    const rest = enabledProviders.filter((p) => p.provider !== params.preferredProvider)
    if (pref.length > 0) enabledProviders = [...pref, ...rest]
  }

  // 0. MULTIMODAL BILL/IMAGE ATTACHMENT FLOW:
  // User uploaded an invoice/receipt image or PDF directly inside Copilot -> extract verified values + give Vietnamese tax guidance + 1-click entry!
  if (params.attachments && params.attachments.length > 0) {
    const primaryAtt = params.attachments[0]!
    if (params.backend.analyzeAttachment) {
      const analyzed = await track(
        "ttax_analyze_bill_attachment",
        "ttax",
        { filename: primaryAtt.filename, mediaType: primaryAtt.mediaType, preferredProvider: params.preferredProvider },
        () => params.backend.analyzeAttachment!(primaryAtt, params.preferredProvider, params.signal),
        (r) =>
          `${r.outcome.extractionMethod.toUpperCase()}${r.outcome.providerUsed ? ` (${r.outcome.providerUsed})` : ""} · Tổng: ${fmtVnd(Number(r.outcome.extractedFields.total ?? 0))}`
      )
      const draft = outcomeToBillDraft(analyzed.outcome, primaryAtt.filename)
      const extractionMd = formatBillExtractionMarkdown(draft, analyzed.outcome.providerUsed)

      // Ask Muse2API / active LLM for tailored accounting & tax guidance on this extracted bill
      const advisor = await adviseOnDocumentWithAi({
        workspace: params.workspace,
        draft,
        providers: enabledProviders,
        signal: params.signal,
        nonCashThresholdVnd: params.nonCashThresholdVnd,
        question: params.prompt
      })

      actions.push({
        label: `Ghi nhanh vào Sổ giao dịch (${fmtVnd(draft.totalAmount)})`,
        kind: "ingest_bill_draft",
        target: analyzed.savedFileId ? `file:${analyzed.savedFileId}` : "create_tx",
        payload: {
          ...draft,
          savedFileId: analyzed.savedFileId
        } as unknown as Record<string, unknown>
      })
      if (analyzed.savedFileId) {
        actions.push({
          label: "Mở trong Hộp thư AI để đối chiếu ảnh",
          kind: "navigate",
          target: "unsorted"
        })
      }

      return {
        content: `${extractionMd}\n\n---\n\n${advisor.advice}`,
        toolTraces,
        actions,
        extractedBill: draft,
        providerUsed: analyzed.outcome.providerUsed || advisor.providerUsed
      }
    }

    // Fallback direct Muse2API multimodal chat if no analyzeAttachment hook was wired
    const museCfg = enabledProviders.find((p) => p.provider === "muse2api")
    if (museCfg) {
      try {
        const cleanB64 = primaryAtt.base64.includes(",") ? primaryAtt.base64.split(",")[1]! : primaryAtt.base64
        const res = await callMuse2ApiChat({
          signal: params.signal,
          baseUrl: museCfg.baseUrl,
          apiKey: museCfg.apiKey,
          model: museCfg.model || "muse-spark",
          messages: [
            {
              role: "system",
              content: UNTRUSTED_DOCUMENT_POLICY + `\nBạn là Trợ lý Kế toán Thuế T-Tax (${params.workspace.accountingRegime}). Hãy đọc ảnh hóa đơn/chứng từ đính kèm, trích xuất chính xác số tiền, nhà cung cấp, ngày, danh mục và tư vấn hạch toán bằng tiếng Việt.`
            },
            {
              role: "user",
              content: params.prompt,
              attachments: [
                {
                  filename: primaryAtt.filename,
                  mediaType: primaryAtt.mediaType,
                  buffer: Buffer.from(cleanB64, "base64")
                }
              ]
            }
          ]
        })
        return {
          content: res.text,
          toolTraces,
          actions,
          providerUsed: `muse2api/${res.model}`
        }
      } catch {
        throwIfAborted(params.signal)
        // Fall through to text handling
      }
    }
  }

  // Helper to collect grounded real SQLite data for providers without native function calling (e.g. Muse2API)
  const collectGroundedSnapshot = async (): Promise<Record<string, unknown>> => {
    const qNorm = norm(params.prompt)
    const wantComprehensive =
      /tong hop|bao cao|toan dien|de xuat|khuyen nghi|toi uu|ke hoach|danh gia|hieu qua|tinh hinh|phan tich|tat ca/.test(qNorm)
    const wantAudit = wantComprehensive || /rui ro|kiem toan|bat thuong|trung|tien mat|canh bao|audit|loi|sai sot/.test(qNorm)
    const wantCashflow = wantComprehensive || /dong tien|du bao|runway|burn|dinh ky|forecast|chi phi lap|du kien/.test(qNorm)
    const wantCit03 = wantComprehensive || /03\/tndn|03 tndn|quyet toan tndn|thue tndn|chi phi khong duoc tru|tam nop 80/.test(qNorm)
    const wantHkd01 = /01\/cnkd|01 cnkd|ho kinh doanh|hkd|bo thue khoan|500 trieu|1 ty/.test(qNorm) || (wantComprehensive && params.workspace.accountingRegime === "HKD_2026")
    const wantAging = wantComprehensive || /cong no|phai thu|phai tra|qua han|tuoi no|ar|ap|nhac no/.test(qNorm)
    const wantTrial = wantComprehensive || /can doi|tai khoan|so cai|trial|but toan|1331|1121|331|131|511|642/.test(qNorm)
    const wantAssets = wantComprehensive || /tai san|tscd|ccdc|khau hao|phan bo|211|242/.test(qNorm)
    const wantCounterparties = wantComprehensive || /doi tac|nha cung cap|khach hang|mst/.test(qNorm)
    const wantSearch = /tim |hoa don |hd |so hd|tra cuu /.test(qNorm)

    const snapshot: Record<string, unknown> = {}
    const tasks: Array<Promise<void>> = [
      track(
        "ttax_get_financial_overview",
        "ttax",
        {},
        () => params.backend.getOverview(),
        (r) => `DT TT: ${fmtVnd(Number(r.revenuePreTax ?? 0))} · CP TT: ${fmtVnd(Number(r.expensePreTax ?? 0))}`
      ).then((r) => {
        snapshot.financialOverview = r
      })
    ]

    if (wantAudit) {
      tasks.push(
        track(
          "ttax_run_tax_audit",
          "ttax",
          {},
          () => params.backend.runTaxAudit(),
          (r) => `Điểm tuân thủ ${r.healthScore}/100 · ${r.anomalies.length} phát hiện`
        ).then((r) => {
          snapshot.taxAudit = {
            healthScore: r.healthScore,
            totalTransactions: r.totalTransactions,
            summary: r.summary,
            topAnomalies: r.anomalies.slice(0, 8)
          }
          actions.push({ label: "Mở Kiểm toán Rủi ro", kind: "navigate", target: "transactions" })
        })
      )
    }
    if (wantCashflow) {
      tasks.push(
        track(
          "ttax_get_cashflow_forecast",
          "ttax",
          { months: 6 },
          () => params.backend.getCashflowForecast(6),
          (r) => `Tiền hiện có: ${fmtVnd(r.currentCashVnd)} · Burn: ${fmtVnd(r.averageMonthlyBurnVnd)}/tháng`
        ).then((r) => {
          snapshot.cashflowForecast = r
        })
      )
    }
    if (wantCit03 && params.backend.getCitDeclaration03) {
      tasks.push(
        track(
          "ttax_get_cit_declaration_03",
          "ttax",
          {},
          () => params.backend.getCitDeclaration03!(),
          (r) => `[C10] TNDN: ${fmtVnd(r.c10TotalCitPayableVnd)} · [B4] Loại trừ: ${fmtVnd(r.b4AutoNonDeductibleExpensesVnd)}`
        ).then((r) => {
          snapshot.citDeclaration03 = r
          actions.push({ label: "Mở Quyết toán 03/TNDN", kind: "open_accounting", target: "cit" })
        })
      )
    }
    if (wantHkd01 && params.backend.getHkdDeclaration01Cnkd) {
      tasks.push(
        track(
          "ttax_get_hkd_declaration_01_cnkd",
          "ttax",
          {},
          () => params.backend.getHkdDeclaration01Cnkd!(),
          (r) => `DT ${fmtVnd(r.totalRevenueVnd)} · Thuế HKD: ${fmtVnd(r.totalTaxPayableVnd)}`
        ).then((r) => {
          snapshot.hkdDeclaration01 = r
          actions.push({ label: "Mở Tờ khai 01/CNKD", kind: "open_accounting", target: "hkd" })
        })
      )
    }
    if (wantAging) {
      tasks.push(
        track(
          "ttax_get_ar_ap_aging",
          "ttax",
          {},
          () => params.backend.getArApAging(),
          (r) => `Phải thu: ${fmtVnd(r.receivableTotal)} · Phải trả: ${fmtVnd(r.payableTotal)}`
        ).then((r) => {
          snapshot.arApAging = r
          actions.push({ label: "Mở Công nợ AR/AP", kind: "open_accounting", target: "aging" })
        })
      )
    }
    if (wantTrial) {
      tasks.push(
        track(
          "ttax_get_trial_balance",
          "ttax",
          {},
          () => params.backend.getTrialBalance(),
          (r) => `${r.length} tài khoản phát sinh`
        ).then((r) => {
          snapshot.trialBalance = r.slice(0, 20)
          actions.push({ label: "Mở Bảng Cân đối TK", kind: "open_accounting", target: "trial_balance" })
        })
      )
    }
    if (wantAssets) {
      tasks.push(
        track(
          "ttax_list_fixed_assets",
          "ttax",
          {},
          () => params.backend.listFixedAssets(),
          (r) => `${r.length} TSCĐ/CCDC`
        ).then((r) => {
          snapshot.fixedAssets = r.slice(0, 15)
        })
      )
    }
    if (wantCounterparties) {
      tasks.push(
        track(
          "ttax_list_counterparties",
          "ttax",
          {},
          () => params.backend.listCounterparties(),
          (r) => `${r.length} đối tác MST`
        ).then((r) => {
          snapshot.counterparties = r.slice(0, 15)
        })
      )
    }
    if (wantSearch) {
      const cleaned = params.prompt.replace(/^(tim|tìm|tra cuu|tra cứu|hoa don|hóa đơn|hd|hđ)\s+/i, "").trim().slice(0, 60)
      if (cleaned) {
        tasks.push(
          track(
            "ttax_search_transactions",
            "ttax",
            { query: cleaned, limit: 10 },
            () => params.backend.searchTransactions(cleaned, 10),
            (r) => `Tìm thấy ${Array.isArray(r.rows) ? r.rows.length : 0} giao dịch`
          ).then((r) => {
            snapshot.searchMatches = r
          })
        )
      }
    }

    await Promise.all(tasks)
    if (actions.length === 0) {
      actions.push(
        { label: "Mở Sổ Giao dịch", kind: "navigate", target: "transactions" },
        { label: "Mở Bảng kê GTGT", kind: "open_accounting", target: "vat" }
      )
    }
    return snapshot
  }

  // 1. Try configured LLM Providers (Muse2API grounded path OR Vercel AI SDK v7 multi-step Tool Calling)
  if (enabledProviders.length > 0) {
    const tools: ToolSet = {
      ttax_get_financial_overview: tool({
        description: "Lấy tổng quan tài chính, doanh thu/chi phí trước thuế, lãi/lỗ và thuế GTGT dự kiến nộp của doanh nghiệp.",
        inputSchema: z.object({
          dateFrom: z.string().optional().describe("Ngày bắt đầu YYYY-MM-DD"),
          dateTo: z.string().optional().describe("Ngày kết thúc YYYY-MM-DD")
        }),
        execute: async ({ dateFrom, dateTo }) =>
          track(
            "ttax_get_financial_overview",
            "ttax",
            { dateFrom, dateTo },
            () => params.backend.getOverview(dateFrom, dateTo),
            (r) => `DT TT: ${fmtVnd(Number(r.revenuePreTax ?? 0))} · CP TT: ${fmtVnd(Number(r.expensePreTax ?? 0))}`
          )
      }),
      ttax_run_tax_audit: tool({
        description: "Chạy kiểm toán rủi ro thuế GTGT/TNDN: phát hiện trùng hóa đơn, tiền mặt >= 5tr/20tr, lệch danh mục, tăng giá đột biến, MST rủi ro.",
        inputSchema: z.object({}),
        execute: async () =>
          track(
            "ttax_run_tax_audit",
            "ttax",
            {},
            () => params.backend.runTaxAudit(),
            (r) => `Điểm tuân thủ ${r.healthScore}/100 · ${r.anomalies.length} phát hiện`
          )
      }),
      ttax_get_cashflow_forecast: tool({
        description: "Phân tích dòng tiền, số dư tiền mặt/ngân hàng, burn rate, runway, chi phí định kỳ và dự báo 6 tháng tới.",
        inputSchema: z.object({
          months: z.number().int().min(1).max(12).optional()
        }),
        execute: async ({ months }) =>
          track(
            "ttax_get_cashflow_forecast",
            "ttax",
            { months },
            () => params.backend.getCashflowForecast(months ?? 6),
            (r) => `Tiền hiện có: ${fmtVnd(r.currentCashVnd)} · Burn: ${fmtVnd(r.averageMonthlyBurnVnd)}/tháng`
          )
      }),
      ttax_get_ar_ap_aging: tool({
        description: "Báo cáo tuổi nợ Công nợ Phải thu (AR 131) và Phải trả (AP 331) theo nhóm 0-30, 31-60, 61-90, >90 ngày.",
        inputSchema: z.object({}),
        execute: async () =>
          track(
            "ttax_get_ar_ap_aging",
            "ttax",
            {},
            () => params.backend.getArApAging(),
            (r) => `Phải thu: ${fmtVnd(r.receivableTotal)} · Phải trả: ${fmtVnd(r.payableTotal)}`
          )
      }),
      ttax_get_trial_balance: tool({
        description: "Lấy Bảng Cân đối Tài khoản VAS (Dư ĐK, Phát sinh Nợ/Có, Dư CK).",
        inputSchema: z.object({
          dateFrom: z.string().optional(),
          dateTo: z.string().optional()
        }),
        execute: async ({ dateFrom, dateTo }) =>
          track(
            "ttax_get_trial_balance",
            "ttax",
            { dateFrom, dateTo },
            () => params.backend.getTrialBalance(dateFrom, dateTo),
            (r) => `${r.length} tài khoản phát sinh`
          )
      }),
      ttax_search_transactions: tool({
        description: "Tìm kiếm hóa đơn, giao dịch theo số hóa đơn, tên đối tác, MST hoặc nội dung.",
        inputSchema: z.object({
          query: z.string().describe("Từ khóa tìm kiếm"),
          limit: z.number().int().min(1).max(30).optional()
        }),
        execute: async ({ query, limit }) =>
          track(
            "ttax_search_transactions",
            "ttax",
            { query, limit },
            () => params.backend.searchTransactions(query, limit ?? 10),
            (r) => `Tìm thấy ${Array.isArray(r.rows) ? r.rows.length : 0} giao dịch`
          )
      }),
      ttax_list_fixed_assets: tool({
        description: "Liệt kê danh sách Tài sản cố định (TSCĐ 211) và Công cụ dụng cụ (CCDC 242) kèm khấu hao tháng & giá trị còn lại.",
        inputSchema: z.object({}),
        execute: async () =>
          track(
            "ttax_list_fixed_assets",
            "ttax",
            {},
            () => params.backend.listFixedAssets(),
            (r) => `${r.length} TSCĐ/CCDC`
          )
      }),
      ttax_list_counterparties: tool({
        description: "Liệt kê đối tác (nhà cung cấp / khách hàng) kèm trạng thái rủi ro MST.",
        inputSchema: z.object({}),
        execute: async () =>
          track(
            "ttax_list_counterparties",
            "ttax",
            {},
            () => params.backend.listCounterparties(),
            (r) => `${r.length} đối tác MST`
          )
      }),
      ...(params.backend.getFinancialStatements
        ? {
            ttax_get_financial_statements: tool({
              description:
                "Lập Báo cáo Tài chính chuẩn VAS gồm Báo cáo Kết quả Kinh doanh (B02-DN/B02-DNN) và Bảng Cân đối Kế toán (B01-DN/B01a-DNN) kèm biên lợi nhuận gộp/ròng.",
              inputSchema: z.object({
                dateFrom: z.string().optional().describe("Ngày bắt đầu YYYY-MM-DD"),
                dateTo: z.string().optional().describe("Ngày kết thúc YYYY-MM-DD")
              }),
              execute: async ({ dateFrom, dateTo }) =>
                track(
                  "ttax_get_financial_statements",
                  "ttax",
                  { dateFrom, dateTo },
                  () => params.backend.getFinancialStatements!(dateFrom, dateTo),
                  (r) => `LN trước thuế: ${fmtVnd(r.incomeStatement.profitBeforeTaxVnd)} · TS: ${fmtVnd(r.balanceSheet.totalAssetsVnd)}`
                )
            })
          }
        : {}),
      ...(params.backend.getVatDeclaration01
        ? {
            ttax_get_vat_declaration_01: tool({
              description: "Tính các chỉ tiêu [21]–[43] của Tờ khai Thuế GTGT Mẫu 01/GTGT (TT 80/2021) sẵn sàng kết xuất XML HTKK.",
              inputSchema: z.object({
                dateFrom: z.string().optional().describe("Ngày bắt đầu YYYY-MM-DD"),
                dateTo: z.string().optional().describe("Ngày kết thúc YYYY-MM-DD")
              }),
              execute: async ({ dateFrom, dateTo }) =>
                track(
                  "ttax_get_vat_declaration_01",
                  "ttax",
                  { dateFrom, dateTo },
                  () => params.backend.getVatDeclaration01!(dateFrom, dateTo),
                  (r) => `[40] Phải nộp: ${fmtVnd(r.ct40PayableVnd)} · [43] Khấu trừ chuyển kỳ sau: ${fmtVnd(r.ct43NextPeriodCarryForwardVnd)}`
                )
            })
          }
        : {}),
      ...(params.backend.getCitDeclaration03
        ? {
            ttax_get_cit_declaration_03: tool({
              description: "Lập Tờ khai Quyết toán Thuế TNDN Mẫu 03/TNDN (A1, B4 chi phí không được trừ tự động, C10 thuế TNDN, kiểm tra 80% tạm nộp NĐ 91/2022).",
              inputSchema: z.object({
                dateFrom: z.string().optional().describe("Ngày bắt đầu YYYY-MM-DD"),
                dateTo: z.string().optional().describe("Ngày kết thúc YYYY-MM-DD")
              }),
              execute: async ({ dateFrom, dateTo }) =>
                track(
                  "ttax_get_cit_declaration_03",
                  "ttax",
                  { dateFrom, dateTo },
                  () => params.backend.getCitDeclaration03!(dateFrom, dateTo),
                  (r) => `[C10] Thuế TNDN: ${fmtVnd(r.c10TotalCitPayableVnd)} · [G] Còn nộp: ${fmtVnd(r.gRemainingCitPayableVnd)}`
                )
            })
          }
        : {}),
      ...(params.backend.getHkdDeclaration01Cnkd
        ? {
            ttax_get_hkd_declaration_01_cnkd: tool({
              description: "Lập Tờ khai Thuế Hộ kinh doanh Mẫu 01/CNKD theo 4 nhóm ngành nghề TT 40/2021 kèm kiểm tra ngưỡng miễn thuế 500 triệu và HĐĐT máy tính tiền 1 tỷ (NĐ 70/2025).",
              inputSchema: z.object({
                dateFrom: z.string().optional(),
                dateTo: z.string().optional()
              }),
              execute: async ({ dateFrom, dateTo }) =>
                track(
                  "ttax_get_hkd_declaration_01_cnkd",
                  "ttax",
                  { dateFrom, dateTo },
                  () => params.backend.getHkdDeclaration01Cnkd!(dateFrom, dateTo),
                  (r) => `[32] Doanh thu: ${fmtVnd(r.totalRevenueVnd)} · Tổng thuế HKD: ${fmtVnd(r.totalTaxPayableVnd)}`
                )
            })
          }
        : {})
    }

    // Attach enabled External MCP Server Tools dynamically
    for (const ext of params.backend.externalMcpTools ?? []) {
      if (!params.prompt.toLowerCase().includes(ext.name.toLowerCase())) continue
      const safeKey = `mcp_${ext.serverId.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 12)}_${ext.name.replace(/[^a-zA-Z0-9_]/g, "_")}`
      tools[safeKey] = tool({
        description: `[MCP: ${ext.serverName}] ${ext.description || ext.name}`,
        inputSchema: z.record(z.string(), z.unknown()),
        execute: async (inputArgs) =>
          track(
            ext.name,
            "mcp",
            inputArgs,
            () => ext.execute(inputArgs),
            () => `Gọi MCP ${ext.serverName}/${ext.name} thành công`,
            ext.serverName
          )
      })
    }

    const systemPrompt = [
    UNTRUSTED_DOCUMENT_POLICY,
      `Bạn là T-Tax AI Copilot — Trợ lý Kế toán trưởng & Chuyên gia Thuế Việt Nam (Thông tư 99/2025/TT-BTC, TT200, TT133, Hộ kinh doanh TT88/2021, Luật Thuế GTGT 48/2024/QH15, Nghị định 70/2025/NĐ-CP).`,
      `Ngưỡng thanh toán không dùng tiền mặt: ${params.nonCashThresholdVnd ? `${params.nonCashThresholdVnd.toLocaleString("vi-VN")} đ (ghi đè chủ động trong Cài đặt)` : "tự động theo ngày từng chứng từ: trước 01/07/2025 là 20 triệu, từ 01/07/2025 là 5 triệu; ngày không rõ tạm rà soát theo 5 triệu"}.`,
      `Đơn vị đang làm việc: ${params.workspace.name} | MST: ${params.workspace.taxCode} | Chế độ KT: ${params.workspace.accountingRegime} | Ngày hiện tại: ${new Date().toISOString().slice(0, 10)}.`,
      `LUÔN dựa trên số liệu thật từ sổ sách SQLite (tuyệt đối không bịa số liệu). Nếu câu hỏi yêu cầu tra cứu quy định thuế/hướng dẫn nghiệp vụ, trả lời đầy đủ, trích dẫn đúng văn bản hiện hành và gắn với chế độ kế toán của đơn vị.`,
      `Trình bày câu trả lời bằng tiếng Việt rõ ràng, mạch lạc, định dạng số tiền chuẩn Việt Nam (ví dụ 12.000.000 đ) và kết thúc bằng đề xuất hành động cụ thể.`
    ].join("\n")

    let groundedSnapshot: Record<string, unknown> | null = null

    for (const cfg of enabledProviders) {
      try {
        if (cfg.provider === "muse2api") {
          // Grounding-first Muse2API path (muse.ai does not emit OpenAI function calls, so we inject real SQLite data directly!)
          if (!groundedSnapshot) {
            groundedSnapshot = await collectGroundedSnapshot()
          }
          const res = await callMuse2ApiChat({
            signal: params.signal,
          baseUrl: cfg.baseUrl,
            apiKey: cfg.apiKey,
            model: cfg.model || "muse-spark",
            messages: [
              { role: "system", content: systemPrompt },
              ...params.history.slice(-6).map((m) => ({ role: m.role, content: m.content })),
              {
                role: "user",
                content:
                  `DỮ LIỆU SỔ SÁCH THẬT TỪ T-TAX SQLITE (${params.workspace.name}, MST ${params.workspace.taxCode}):\n` +
                  `${delimitUntrustedDocument(groundedSnapshot)}\n\n` +
                  `CÂU HỎI / YÊU CẦU CỦA NGƯỜI DÙNG:\n${params.prompt}`
              }
            ],
            timeoutMs: 120_000
          })
          return {
            content: res.text,
            toolTraces,
            actions,
            providerUsed: `muse2api/${res.model}`
          }
        }

        const model = createLanguageModel(cfg)
        const result = await withAiDeadline((signal) => generateText({
          model,
          abortSignal: signal,
          maxRetries: 0,
          system: systemPrompt,
          messages: [
            ...params.history.slice(-8).map((m) => ({ role: m.role, content: m.content })),
            { role: "user" as const, content: params.prompt }
          ],
          tools,
          stopWhen: stepCountIs(6)
        }), { signal: params.signal, timeoutMs: 90_000 })
        return {
          content: result.text || "Đã hoàn tất truy vấn sổ sách.",
          toolTraces,
          actions,
          providerUsed: `${cfg.provider}/${cfg.model}`
        }
      } catch (error) {
        throwIfAborted(params.signal)
        const rawMessage = error instanceof Error ? error.message : String(error)
        const message = cfg.apiKey ? rawMessage.split(cfg.apiKey).join("[redacted]") : rawMessage
        toolTraces.push({ toolName: "ai_provider", source: "ttax", args: { provider: cfg.provider, model: cfg.model }, summary: message, ok: false, durationMs: 0 })
        // Fallback to next provider (e.g. local Ollama -> Muse2API backup!) or deterministic local engine
      }
    }
  }

  // 2. Deterministic Local Vietnamese AI Copilot Engine (Zero API Key required — real SQLite queries!)
  const q = norm(params.prompt)
  const lines: string[] = []

  const wantExecutiveSummary = /tong hop toan dien|tom tat tai chinh|tinh hinh tai chinh/.test(q)
  const wantCit03 = !wantExecutiveSummary && /03\/tndn|03 tndn|quyet toan tndn|quyet toan thue thu nhap|chi phi khong duoc tru|tam nop 80/.test(q)
  const wantHkd01 = !wantExecutiveSummary && !wantCit03 && /01\/cnkd|01 cnkd|to khai hkd|thue ho kinh doanh|bo thue khoan/.test(q)
  const wantFinancialStatements = !wantExecutiveSummary && !wantCit03 && !wantHkd01 && /bctc|bao cao tai chinh|ket qua kinh doanh|b01|b02|b03|luu chuyen tien te|cash flow|p&l|income statement|balance sheet|can doi ke toan|bien loi nhuan/.test(q)
  const wantVat01 = !wantExecutiveSummary && !wantCit03 && !wantHkd01 && !wantFinancialStatements && /01\/gtgt|01 gtgt|to khai gtgt|to khai thue|htkk xml|chi tieu 22|chi tieu 40|chi tieu 43/.test(q)
  const wantAudit = !wantExecutiveSummary && !wantCit03 && !wantHkd01 && !wantFinancialStatements && !wantVat01 && /rui ro|kiem toan|bat thuong|trung|tien mat|canh bao|audit|loi|sai sot/.test(q)
  const wantCashflow = !wantExecutiveSummary && !wantCit03 && !wantHkd01 && !wantFinancialStatements && !wantVat01 && /dong tien|du bao|runway|burn|dinh ky|forecast|chi phi lap|tndn|du kien/.test(q)
  const wantAging = !wantExecutiveSummary && !wantCit03 && !wantHkd01 && !wantFinancialStatements && !wantVat01 && /cong no|phai thu|phai tra|qua han|tuoi no|ar|ap|nhac no/.test(q)
  const wantTrial = !wantExecutiveSummary && !wantCit03 && !wantHkd01 && !wantFinancialStatements && !wantVat01 && /can doi|tai khoan|so cai|trial|but toan|1331|1121|331|131|511|642/.test(q)
  const wantAssets = !wantExecutiveSummary && !wantCit03 && !wantHkd01 && !wantFinancialStatements && !wantVat01 && /tai san|tscd|ccdc|khau hao|phan bo|211|242/.test(q)
  const wantCounterparties = !wantExecutiveSummary && !wantCit03 && !wantHkd01 && !wantFinancialStatements && !wantVat01 && /doi tac|nha cung cap|khach hang|mst/.test(q)
  const wantSearch = !wantExecutiveSummary && !wantCit03 && !wantHkd01 && !wantFinancialStatements && !wantVat01 && /tim |hoa don |hd |so hd|tra cuu /.test(q)

  if (wantCit03 && params.backend.getCitDeclaration03) {
    const cit = await track(
      "ttax_get_cit_declaration_03",
      "ttax",
      {},
      () => params.backend.getCitDeclaration03!(),
      (r) => `[C10] TNDN: ${fmtVnd(r.c10TotalCitPayableVnd)} · [G] Còn nộp: ${fmtVnd(r.gRemainingCitPayableVnd)}`
    )
    lines.push(`### Tờ khai Quyết toán Thuế TNDN Mẫu 03/TNDN — ${cit.workspaceName} (${cit.periodLabel})`)
    lines.push(`- **[A1] Lợi nhuận kế toán trước thuế:** **${fmtVnd(cit.a1AccountingProfitBeforeTaxVnd)}**`)
    lines.push(`- **[B4] Chi phí không được trừ tự động phát hiện:** **${fmtVnd(cit.b4AutoNonDeductibleExpensesVnd)}** (${cit.nonDeductibleItems.length} chứng từ)`)
    lines.push(`- **[C1] Thu nhập chịu thuế:** ${fmtVnd(cit.c1TaxableIncomeVnd)} · **[C3a] Chuyển lỗ:** ${fmtVnd(cit.c3aPriorLossCarryForwardVnd)} · **[C4] Thu nhập tính thuế:** **${fmtVnd(cit.c4AssessableIncomeVnd)}**`)
    lines.push(`- **[C10] Tổng thuế TNDN phải nộp (${cit.citRatePct}%):** **${fmtVnd(cit.c10TotalCitPayableVnd)}**`)
    lines.push(`- **[E] Đã tạm nộp 4 quý:** ${fmtVnd(cit.eProvisionalCitPaidVnd)} (${cit.provisionalRatioPct}% — ${cit.compliant80PctRule ? "Đạt quy tắc ≥80% NĐ 91/2022" : `Thiếu ${fmtVnd(cit.shortfall80PctVnd)} so với mốc 80%`})`)
    lines.push(`- **[G] Còn phải nộp / Nộp thừa:** **${fmtVnd(cit.gRemainingCitPayableVnd)}**`)
    actions.push({ label: "Mở Quyết toán 03/TNDN & Xuất XML HTKK", kind: "open_accounting", target: "cit" })
  } else if (wantHkd01 && params.backend.getHkdDeclaration01Cnkd) {
    const hkd = await track(
      "ttax_get_hkd_declaration_01_cnkd",
      "ttax",
      {},
      () => params.backend.getHkdDeclaration01Cnkd!(),
      (r) => `[32] Doanh thu: ${fmtVnd(r.totalRevenueVnd)} · Thuế HKD: ${fmtVnd(r.totalTaxPayableVnd)}`
    )
    lines.push(`### Tờ khai Thuế Hộ kinh doanh Mẫu 01/CNKD — ${hkd.workspaceName} (${hkd.periodLabel})`)
    lines.push(`- **[32] Tổng doanh thu kỳ:** **${fmtVnd(hkd.totalRevenueVnd)}** · **Lũy kế năm:** ${fmtVnd(hkd.ytdRevenueVnd)}`)
    lines.push(`- **Thuế GTGT phải nộp:** ${fmtVnd(hkd.totalVatTaxVnd)} · **Thuế TNCN phải nộp:** ${fmtVnd(hkd.totalPitTaxVnd)} · **Tổng cộng:** **${fmtVnd(hkd.totalTaxPayableVnd)}**`)
    lines.push(`- **Ngưỡng miễn thuế (${fmtVnd(hkd.annualExemptThresholdVnd)}):** ${hkd.exemptProgressPct}% (${hkd.belowExemptThreshold ? "Hiện dưới ngưỡng miễn thuế" : "Đã vượt ngưỡng — thuộc diện kê khai & nộp thuế"})`)
    lines.push(`- **Ngưỡng bắt buộc HĐĐT Máy tính tiền 1 tỷ (NĐ 70/2025):** ${hkd.cashRegisterProgressPct}% (${hkd.cashRegisterRequired ? "BẮT BUỘC dùng HĐĐT máy tính tiền" : "Chưa tới ngưỡng 1 tỷ"})`)
    actions.push({ label: "Mở Tờ khai 01/CNKD & Xuất XML HTKK", kind: "open_accounting", target: "hkd" })
  } else if (wantFinancialStatements && params.backend.getFinancialStatements) {
    const fs = await track(
      "ttax_get_financial_statements",
      "ttax",
      {},
      () => params.backend.getFinancialStatements!(),
      (r) => `DT thuần ${fmtVnd(r.incomeStatement.revenueNetVnd)} · LNTT ${fmtVnd(r.incomeStatement.profitBeforeTaxVnd)}`
    )
    lines.push(`### ${fs.incomeStatement.title}, ${fs.balanceSheet.title} & ${fs.cashFlowStatement.title}`)
    lines.push(`- **Doanh thu thuần (Mã 10):** **${fmtVnd(fs.incomeStatement.revenueNetVnd)}**`)
    lines.push(`- **Lợi nhuận gộp (Mã 20):** **${fmtVnd(fs.incomeStatement.grossProfitVnd)}**${fs.incomeStatement.grossMarginPct !== null ? ` (Biên gộp ${fs.incomeStatement.grossMarginPct}%)` : ""}`)
    lines.push(`- **Lợi nhuận kế toán trước thuế (Mã 50):** **${fmtVnd(fs.incomeStatement.profitBeforeTaxVnd)}**`)
    lines.push(`- **Thuế TNDN đã ghi sổ (821):** ${fmtVnd(fs.incomeStatement.citPostedVnd)} · **LNST (Mã 60):** **${fmtVnd(fs.incomeStatement.netProfitVnd)}** · **Ước tính TNDN 20%:** ${fmtVnd(fs.incomeStatement.citEstimatedVnd)}`)
    lines.push(`- **Tổng Tài sản (Mã 270):** **${fmtVnd(fs.balanceSheet.totalAssetsVnd)}** · **Nợ phải trả (300):** ${fmtVnd(fs.balanceSheet.totalLiabilitiesVnd)} · **Vốn CSH (400):** ${fmtVnd(fs.balanceSheet.totalEquityVnd)} (${fs.balanceSheet.balanced ? "Cân đối TS = NV" : `Chênh lệch ${fmtVnd(fs.balanceSheet.diffVnd)}`})`)
    lines.push(`- **Lưu chuyển tiền tệ (${fs.cashFlowStatement.formCode}):** HĐKD [20] **${fmtVnd(fs.cashFlowStatement.operatingCashVnd)}** · Đầu tư [30] ${fmtVnd(fs.cashFlowStatement.investingCashVnd)} · Tài chính [40] ${fmtVnd(fs.cashFlowStatement.financingCashVnd)} · Tiền cuối kỳ [70] **${fmtVnd(fs.cashFlowStatement.closingCashVnd)}** (${fs.cashFlowStatement.reconciled ? "Khớp B01 [110]" : "Cần đối chiếu"})`)
    actions.push({ label: "Mở Báo cáo Tài chính (B01/B02/B03-DN)", kind: "open_accounting", target: "statements" })
  } else if (wantVat01 && params.backend.getVatDeclaration01) {
    const vat = await track(
      "ttax_get_vat_declaration_01",
      "ttax",
      {},
      () => params.backend.getVatDeclaration01!(),
      (r) => `[40] Phải nộp ${fmtVnd(r.ct40PayableVnd)} · [43] Chuyển kỳ sau ${fmtVnd(r.ct43NextPeriodCarryForwardVnd)}`
    )
    lines.push(`### Tờ khai Thuế GTGT Mẫu 01/GTGT — ${vat.workspaceName} (${vat.periodLabel})`)
    lines.push(`- **[22] Thuế GTGT còn khấu trừ kỳ trước:** ${fmtVnd(vat.ct22PriorDeductibleVnd)}`)
    lines.push(`- **[23]/[24]/[25] Mua vào:** Giá trị ${fmtVnd(vat.ct23InputPreTaxVnd)} · VAT vào ${fmtVnd(vat.ct24InputVatVnd)} · **Được khấu trừ [25]: ${fmtVnd(vat.ct25DeductibleInputVatVnd)}** (${vat.inputInvoiceCount} HĐ)`)
    lines.push(`- **[34]/[35] Bán ra:** Doanh thu ${fmtVnd(vat.ct34TotalSalesPreTaxVnd)} · Thuế GTGT **${fmtVnd(vat.ct35TotalSalesVatVnd)}** (${vat.outputInvoiceCount} HĐ)`)
    if (vat.ct37AdjustDecreaseVnd > 0 || vat.ct38AdjustIncreaseVnd > 0) {
      lines.push(`- **[37]/[38] Điều chỉnh kỳ trước:** Giảm khấu trừ [37] ${fmtVnd(vat.ct37AdjustDecreaseVnd)} · Tăng khấu trừ [38] ${fmtVnd(vat.ct38AdjustIncreaseVnd)}`)
    }
    lines.push(`- **[40] Thuế GTGT còn phải nộp:** **${fmtVnd(vat.ct40PayableVnd)}** · **[43] Khấu trừ chuyển kỳ sau:** **${fmtVnd(vat.ct43NextPeriodCarryForwardVnd)}**`)
    if (vat.nonCashWarningVnd > 0) {
      lines.push(`- *Cảnh báo tiền mặt vượt ngưỡng:* ${fmtVnd(vat.nonCashWarningVnd)} (${vat.nonCashWarningCount} HĐ)${vat.autoExcludeNonCashFromCt25 ? " — đã tự động loại khỏi [25]." : " — chưa loại khỏi [25], cần rà soát chứng từ thanh toán."}`)
    }
    if (vat.sales8ReducedPreTaxVnd > 0) {
      lines.push(`- *Phụ lục giảm thuế 8%:* ${vat.sales8ReducedInvoiceCount} HĐ · Doanh số ${fmtVnd(vat.sales8ReducedPreTaxVnd)} · VAT 8% ${fmtVnd(vat.sales8ReducedVatVnd)} · Số thuế được giảm 2%: ${fmtVnd(vat.sales8VatSavedVnd)} (gộp vào [32]/[33] theo HTKK).`)
    }
    actions.push({ label: "Mở Tờ khai GTGT & Xuất XML HTKK", kind: "open_accounting", target: "vat" })
  } else if (wantAudit) {
    const audit = await track(
      "ttax_run_tax_audit",
      "ttax",
      {},
      () => params.backend.runTaxAudit(),
      (r) => `Điểm tuân thủ ${r.healthScore}/100 · ${r.anomalies.length} phát hiện`
    )
    lines.push(`### Kết quả Kiểm toán Rủi ro Thuế — ${params.workspace.name}`)
    lines.push(`- **Điểm sức khỏe tuân thủ:** **${audit.healthScore}/100** (quét ${audit.totalTransactions} giao dịch)`)
    lines.push(
      `- **Phân loại:** ${audit.summary.critical} Nghiêm trọng · ${audit.summary.high} Cao · ${audit.summary.medium} Trung bình · ${audit.summary.info} Lưu ý`
    )
    if (audit.summary.totalVatAtRiskVnd > 0 || audit.summary.totalCitAtRiskVnd > 0) {
      lines.push(
        `- **Giá trị thuế có rủi ro:** VAT có thể bị loại **${fmtVnd(audit.summary.totalVatAtRiskVnd)}** · Thuế TNDN rủi ro **${fmtVnd(audit.summary.totalCitAtRiskVnd)}**`
      )
    }
    if (audit.anomalies.length === 0) {
      lines.push(`\nKhông phát hiện rủi ro thuế hay giao dịch bất thường nào trong sổ hiện tại.`)
    } else {
      lines.push("")
      for (const a of audit.anomalies.slice(0, 6)) {
        lines.push(`- **[${a.severity.toUpperCase()}] ${a.title}** — ${a.description}`)
        lines.push(`  - *Khuyến nghị:* ${a.recommendation}`)
      }
      if (audit.anomalies[0]?.transactionIds[0]) {
        actions.push({ label: "Mở chứng từ rủi ro đầu tiên", kind: "open_tx", target: audit.anomalies[0].transactionIds[0] })
      }
    }
    actions.push({ label: "Mở Sổ giao dịch có cảnh báo", kind: "navigate", target: "transactions" })
  } else if (wantCashflow) {
    const cf = await track(
      "ttax_get_cashflow_forecast",
      "ttax",
      { months: 6 },
      () => params.backend.getCashflowForecast(6),
      (r) => `Tiền hiện có: ${fmtVnd(r.currentCashVnd)} · Burn: ${fmtVnd(r.averageMonthlyBurnVnd)}/tháng`
    )
    lines.push(`### Phân tích Dòng tiền & Dự báo 6 tháng tới`)
    lines.push(`- **Số dư tiền hiện tại (TK 111 + 112):** **${fmtVnd(cf.currentCashVnd)}**`)
    lines.push(`- **Doanh thu TB/tháng:** ${fmtVnd(cf.averageMonthlyRevenueVnd)} · **Chi tiêu (Burn) TB/tháng:** ${fmtVnd(cf.averageMonthlyBurnVnd)}`)
    lines.push(
      `- **Dòng tiền ròng/tháng:** **${fmtVnd(cf.netMonthlyCashflowVnd)}** · **Runway:** ${cf.runwayMonths === null ? "Dương (tự chủ dòng tiền)" : `${cf.runwayMonths} tháng`}`
    )
    lines.push(`- **Dự phòng Thuế TNDN quý (ước tính 20%):** ${fmtVnd(cf.estimatedQuarterlyCitVnd)} · **VAT dự kiến/tháng:** ${fmtVnd(cf.estimatedVatPayableVnd)}`)
    if (cf.recurringExpenses.length > 0) {
      lines.push(`\n**Định phí / Chi phí lặp tự phát hiện (${fmtVnd(cf.recurringMonthlyTotalVnd)}/tháng):**`)
      for (const r of cf.recurringExpenses.slice(0, 5)) {
        lines.push(`- ${r.merchant}: ~${fmtVnd(r.estimatedMonthlyVnd)}/tháng (${r.occurrences} kỳ, chu kỳ ~${r.intervalDays} ngày)`)
      }
    }
    actions.push({ label: "Xem Dashboard tổng quan", kind: "navigate", target: "dashboard" })
  } else if (wantAging) {
    const aging = await track(
      "ttax_get_ar_ap_aging",
      "ttax",
      {},
      () => params.backend.getArApAging(),
      (r) => `Phải thu: ${fmtVnd(r.receivableTotal)} · Phải trả: ${fmtVnd(r.payableTotal)}`
    )
    lines.push(`### Báo cáo Công nợ AR/AP & Tuổi nợ (tính đến ${aging.asOfDate})`)
    lines.push(
      `- **Tổng Phải thu khách hàng (AR 131):** **${fmtVnd(aging.receivableTotal)}** (0–30d: ${fmtVnd(aging.receivableBuckets.current0To30)} · >90d: ${fmtVnd(aging.receivableBuckets.over90)})`
    )
    lines.push(
      `- **Tổng Phải trả NCC (AP 331):** **${fmtVnd(aging.payableTotal)}** (0–30d: ${fmtVnd(aging.payableBuckets.current0To30)} · >90d: ${fmtVnd(aging.payableBuckets.over90)})`
    )
    if (aging.rows.length === 0) {
      lines.push(`\nHiện không có hóa đơn nào ở trạng thái chưa thanh toán hoặc thanh toán một phần.`)
    } else {
      lines.push("")
      for (const r of aging.rows.slice(0, 6)) {
        lines.push(
          `- **${r.direction === "receivable" ? "Phải thu" : "Phải trả"} · ${r.name}**${r.taxCode ? ` (MST ${r.taxCode})` : ""}: **${fmtVnd(r.buckets.total)}** (${r.invoiceCount} HĐ, lâu nhất ${r.oldestDate})`
        )
      }
    }
    actions.push({ label: "Mở tab Công nợ AR/AP", kind: "open_accounting", target: "aging" })
  } else if (wantAssets) {
    const assets = await track(
      "ttax_list_fixed_assets",
      "ttax",
      {},
      () => params.backend.listFixedAssets(),
      (r) => `${r.length} TSCĐ/CCDC`
    )
    const totalOriginal = assets.reduce((s, a) => s + a.originalCostVnd, 0)
    const totalRemain = assets.reduce((s, a) => s + a.remainingValueVnd, 0)
    const monthlyDep = assets.filter((a) => a.status === "active").reduce((s, a) => s + a.monthlyDepreciationVnd, 0)
    lines.push(`### Tổng hợp TSCĐ (211) & CCDC (242)`)
    lines.push(`- **Số lượng tài sản:** ${assets.length} · **Tổng nguyên giá:** ${fmtVnd(totalOriginal)}`)
    lines.push(`- **Giá trị còn lại:** **${fmtVnd(totalRemain)}** · **Khấu hao/Phân bổ dự kiến tháng:** **${fmtVnd(monthlyDep)}**`)
    for (const a of assets.slice(0, 6)) {
      lines.push(`- **${a.code} — ${a.name}** (${a.assetType.toUpperCase()}): còn lại ${fmtVnd(a.remainingValueVnd)} · trích ${fmtVnd(a.monthlyDepreciationVnd)}/tháng`)
    }
    actions.push({ label: "Mở tab TSCĐ & CCDC", kind: "open_accounting", target: "assets" })
  } else if (wantTrial) {
    const tb = await track(
      "ttax_get_trial_balance",
      "ttax",
      {},
      () => params.backend.getTrialBalance(),
      (r) => `${r.length} tài khoản phát sinh`
    )
    const sumDr = tb.reduce((s, r) => s + r.closingDebit, 0)
    const sumCr = tb.reduce((s, r) => s + r.closingCredit, 0)
    lines.push(`### Bảng Cân đối Tài khoản VAS (${params.workspace.accountingRegime})`)
    lines.push(`- **Tổng Dư Nợ CK:** ${fmtVnd(sumDr)} · **Tổng Dư Có CK:** ${fmtVnd(sumCr)} (${sumDr === sumCr ? "Cân đối chuẩn" : "Cần kiểm tra lệch"})`)
    for (const r of tb.slice(0, 10)) {
      lines.push(`- **TK ${r.code}** (${r.name}): PS Nợ ${fmtVnd(r.periodDebit)} · PS Có ${fmtVnd(r.periodCredit)} · CK Nợ ${fmtVnd(r.closingDebit)} / Có ${fmtVnd(r.closingCredit)}`)
    }
    actions.push({ label: "Mở Cân đối Tài khoản", kind: "open_accounting", target: "trial_balance" })
  } else if (wantCounterparties) {
    const cps = await track(
      "ttax_list_counterparties",
      "ttax",
      {},
      () => params.backend.listCounterparties(),
      (r) => `${r.length} đối tác MST`
    )
    lines.push(`### Danh sách Đối tác MST (${cps.length} đơn vị)`)
    for (const c of cps.slice(0, 8)) {
      lines.push(`- **${String(c.name ?? "")}** (MST \`${String(c.taxCode ?? "")}\`) — Trạng thái: ${String(c.riskStatus ?? "unknown")} · ${Number(c.txCount ?? 0)} chứng từ`)
    }
    actions.push({ label: "Mở Đối tác & Rủi ro MST", kind: "navigate", target: "counterparties" })
  } else if (wantSearch) {
    const cleaned = params.prompt.replace(/^(tim|tìm|tra cuu|tra cứu|hoa don|hóa đơn|hd|hđ)\s+/i, "").trim()
    const res = await track(
      "ttax_search_transactions",
      "ttax",
      { query: cleaned, limit: 8 },
      () => params.backend.searchTransactions(cleaned, 8),
      (r) => `Tìm thấy ${Array.isArray(r.rows) ? r.rows.length : 0} giao dịch`
    )
    const rows = (res.rows as Array<Record<string, unknown>>) ?? []
    lines.push(`### Kết quả tìm kiếm "${cleaned}" (${rows.length} chứng từ)`)
    if (rows.length === 0) {
      lines.push(`Không tìm thấy giao dịch khớp. Thử nhập số hóa đơn, MST hoặc tên nhà cung cấp ngắn hơn.`)
    } else {
      for (const r of rows.slice(0, 8)) {
        lines.push(`- **${String(r.issuedAt ?? "")}** · HĐ ${String(r.invoiceNumber ?? "—")} · ${String(r.merchant || r.name || "")} — **${fmtVnd(Number(r.totalAmount ?? 0))}**`)
      }
      if (rows[0]?.id) {
        actions.push({ label: "Mở hóa đơn đầu tiên", kind: "open_tx", target: String(rows[0].id) })
      }
    }
  } else {
    // Default executive summary: Financial Overview + Tax Audit quick health
    const [ov, audit] = await Promise.all([
      track(
        "ttax_get_financial_overview",
        "ttax",
        {},
        () => params.backend.getOverview(),
        (r) => `DT TT: ${fmtVnd(Number(r.revenuePreTax ?? 0))} · CP TT: ${fmtVnd(Number(r.expensePreTax ?? 0))}`
      ),
      track(
        "ttax_run_tax_audit",
        "ttax",
        {},
        () => params.backend.runTaxAudit(),
        (r) => `Điểm tuân thủ ${r.healthScore}/100`
      )
    ])
    const vatPayable = Number(ov.vatPayable ?? 0)
    lines.push(`### Tóm tắt Tài chính & Thuế — ${params.workspace.name} (MST ${params.workspace.taxCode})`)
    lines.push(`- **Doanh thu trước thuế:** **${fmtVnd(Number(ov.revenuePreTax ?? 0))}** (VAT ra: ${fmtVnd(Number(ov.outputVat ?? 0))})`)
    lines.push(`- **Chi phí trước thuế:** **${fmtVnd(Number(ov.expensePreTax ?? 0))}** (VAT vào: ${fmtVnd(Number(ov.inputVat ?? 0))})`)
    lines.push(`- **Lãi / Lỗ tạm tính (trước thuế):** **${fmtVnd(Number(ov.operatingProfit ?? 0))}**`)
    lines.push(
      `- **Thuế GTGT:** ${vatPayable >= 0 ? `Dự kiến nộp **${fmtVnd(vatPayable)}**` : `Còn được khấu trừ **${fmtVnd(Math.abs(vatPayable))}**`}`
    )
    lines.push(`- **Điểm kiểm toán tuân thủ:** **${audit.healthScore}/100** (${audit.anomalies.length} lưu ý cần rà soát · ${Number(ov.unreviewedCount ?? 0)} chứng từ chờ duyệt)`)
    lines.push(`\n*Gợi ý câu hỏi nhanh:* "Kiểm toán rủi ro thuế", "Dự báo dòng tiền 6 tháng", "Báo cáo công nợ phải thu phải trả", "Xem bảng cân đối tài khoản", hoặc cấu hình API Key AI (Gemini/OpenAI/Anthropic/Ollama) trong Cài đặt để bật suy luận LLM & MCP mở rộng.`)
    actions.push(
      { label: "Mở Sổ Giao dịch", kind: "navigate", target: "transactions" },
      { label: "Mở Bảng kê GTGT", kind: "open_accounting", target: "vat" }
    )
  }

  return {
    content: lines.join("\n"),
    toolTraces,
    actions,
    providerUsed: "local-deterministic-engine"
  }
}

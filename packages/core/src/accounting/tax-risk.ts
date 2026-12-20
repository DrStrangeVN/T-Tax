export interface TaxCodeLookupResult {
  taxCode: string
  found: boolean
  name?: string
  shortName?: string
  address?: string
  status: "active" | "inactive" | "closed" | "risk_flagged" | "unknown"
  source: string
  checkedAt: string
}

export function isValidVietnamTaxCodeFormat(mst: string): boolean {
  const clean = mst.trim()
  return /^\d{10}(?:-\d{3})?$/.test(clean)
}

/**
 * Looks up Vietnam enterprise info by tax code (MST) via public VietQR Business API.
 * Gracefully degrades to `unknown` when offline or rate-limited.
 */
export async function lookupVietnamTaxCode(taxCode: string): Promise<TaxCodeLookupResult> {
  const clean = taxCode.trim()
  const now = new Date().toISOString()

  if (!isValidVietnamTaxCodeFormat(clean)) {
    return {
      taxCode: clean,
      found: false,
      status: "unknown",
      source: "format-check",
      checkedAt: now
    }
  }

  try {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 5000)
    const res = await fetch(`https://api.vietqr.io/v2/business/${encodeURIComponent(clean)}`, {
      signal: controller.signal,
      headers: { Accept: "application/json" }
    })
    clearTimeout(timeout)

    if (!res.ok) {
      return { taxCode: clean, found: false, status: "unknown", source: "vietqr", checkedAt: now }
    }

    const json = (await res.json()) as {
      code?: string
      data?: { id?: string; name?: string; internationalName?: string; shortName?: string; address?: string; status?: string }
    }

    if (json.code !== "00" || !json.data) {
      return { taxCode: clean, found: false, status: "unknown", source: "vietqr", checkedAt: now }
    }

    const rawStatus = (json.data.status ?? "").toLowerCase()
    let status: TaxCodeLookupResult["status"] = "active"
    if (rawStatus.includes("ngừng") || rawStatus.includes("đóng") || rawStatus.includes("giải thể")) {
      status = "closed"
    } else if (rawStatus.includes("tạm nghỉ") || rawStatus.includes("không hoạt động")) {
      status = "inactive"
    }

    return {
      taxCode: clean,
      found: true,
      name: json.data.name,
      shortName: json.data.shortName,
      address: json.data.address,
      status,
      source: "vietqr",
      checkedAt: now
    }
  } catch {
    return { taxCode: clean, found: false, status: "unknown", source: "offline", checkedAt: now }
  }
}

export interface TaxRiskBlacklistEntry {
  taxCode: string
  reason: string
  source: string
  flaggedAt: string
}

export interface BatchTaxCodeLookupOptions {
  concurrency?: number
  cacheTtlHours?: number
  existingCache?: Map<string, TaxCodeLookupResult>
  blacklist?: TaxRiskBlacklistEntry[]
  fetcher?: (taxCode: string) => Promise<TaxCodeLookupResult>
}

/**
 * Parses a GDT / internal tax-risk enterprise blacklist from JSON or CSV (`mst,reason,source`).
 */
export function parseRiskBlacklistCsvOrJson(raw: string): TaxRiskBlacklistEntry[] {
  const text = String(raw ?? "").replace(/^\uFEFF/, "").trim()
  if (!text) return []
  const now = new Date().toISOString()

  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as unknown
      const arr = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { entries?: unknown[] }).entries)
          ? (parsed as { entries: unknown[] }).entries
          : []
      const out: TaxRiskBlacklistEntry[] = []
      for (const item of arr) {
        if (typeof item === "string") {
          const mst = item.trim()
          if (isValidVietnamTaxCodeFormat(mst)) {
            out.push({ taxCode: mst, reason: "Danh sách MST rủi ro nạp thủ công", source: "manual-json", flaggedAt: now })
          }
          continue
        }
        if (item && typeof item === "object") {
          const rec = item as Record<string, unknown>
          const mst = String(rec.taxCode ?? rec.mst ?? "").trim()
          if (!isValidVietnamTaxCodeFormat(mst)) continue
          out.push({
            taxCode: mst,
            reason: String(rec.reason ?? rec.note ?? "Danh sách MST rủi ro về thuế").trim(),
            source: String(rec.source ?? "manual-json").trim(),
            flaggedAt: String(rec.flaggedAt ?? now)
          })
        }
      }
      return out
    } catch {
      return []
    }
  }

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const out: TaxRiskBlacklistEntry[] = []
  for (const line of lines) {
    const cols = line.split(/[;,\t]/).map((c) => c.trim().replace(/^"|"$/g, ""))
    const mst = (cols[0] ?? "").trim()
    if (!isValidVietnamTaxCodeFormat(mst)) continue
    out.push({
      taxCode: mst,
      reason: cols[1] || "Danh sách MST rủi ro (CSV)",
      source: cols[2] || "manual-csv",
      flaggedAt: now
    })
  }
  return out
}

/**
 * Batch-scans unique Vietnam tax codes with bounded concurrency, TTL cache, and local blacklist overrides.
 */
export async function batchLookupVietnamTaxCodes(
  taxCodes: string[],
  opts: BatchTaxCodeLookupOptions = {}
): Promise<Map<string, TaxCodeLookupResult>> {
  const concurrency = Math.max(1, Math.min(8, opts.concurrency ?? 4))
  const ttlMs = Math.max(0, opts.cacheTtlHours ?? 24) * 3_600_000
  const fetcher = opts.fetcher ?? lookupVietnamTaxCode
  const blacklistMap = new Map((opts.blacklist ?? []).map((b) => [b.taxCode.trim(), b]))
  const results = new Map<string, TaxCodeLookupResult>()
  const unique = [...new Set(taxCodes.map((t) => t.trim()).filter(Boolean))]
  const queue: string[] = []
  const nowMs = Date.now()

  for (const mst of unique) {
    const blk = blacklistMap.get(mst)
    if (blk) {
      results.set(mst, {
        taxCode: mst,
        found: true,
        status: "risk_flagged",
        source: `blacklist:${blk.source}`,
        name: undefined,
        address: blk.reason,
        checkedAt: new Date(nowMs).toISOString()
      })
      continue
    }
    const cached = opts.existingCache?.get(mst)
    if (cached && ttlMs > 0) {
      const ts = Date.parse(cached.checkedAt)
      if (!Number.isNaN(ts) && nowMs - ts < ttlMs && cached.source !== "offline") {
        results.set(mst, cached)
        continue
      }
    }
    queue.push(mst)
  }

  let cursor = 0
  const worker = async () => {
    while (cursor < queue.length) {
      const idx = cursor++
      const mst = queue[idx]!
      let res = await fetcher(mst)
      if (res.source === "offline") {
        // One short retry for transient rate-limit / blip
        await new Promise((r) => setTimeout(r, 250))
        res = await fetcher(mst)
      }
      results.set(mst, res)
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, () => worker())
  await Promise.all(workers)
  return results
}

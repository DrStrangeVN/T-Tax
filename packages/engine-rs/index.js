import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const pkgDir = dirname(fileURLToPath(import.meta.url))

function candidateFilenames() {
  const plat = process.platform
  const arch = process.arch
  return [
    `ttax-engine.${plat}-${arch}.node`,
    plat === "darwin" ? `ttax-engine.darwin-${arch}.node` : null,
    plat === "win32" ? `ttax-engine.win32-${arch}.node` : null,
    plat === "linux" ? `ttax-engine.linux-${arch}.node` : null
  ].filter(Boolean)
}

function loadNative() {
  const candidates = candidateFilenames()
  let lastErr = null
  for (const name of candidates) {
    const abs = join(pkgDir, name)
    if (!existsSync(abs)) continue
    try {
      return { binding: require(abs), filename: name, error: null }
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err)
    }
  }
  return { binding: null, filename: null, error: lastErr || `No native binary found (${candidates.join(", ")})` }
}

const loaded = loadNative()

export function getNativeLoadInfo() {
  return {
    loaded: Boolean(loaded.binding),
    filename: loaded.filename,
    error: loaded.error,
    platform: process.platform,
    arch: process.arch
  }
}

export function engineInfo() {
  if (!loaded.binding) return null
  return loaded.binding.engineInfo()
}

export function batchParseTt78Xml(xmlList) {
  if (!loaded.binding) throw new Error(loaded.error || "Rust engine not loaded")
  return loaded.binding.batchParseTt78Xml(xmlList)
}

export function exportStructuredXlsx(specJson) {
  if (!loaded.binding) throw new Error(loaded.error || "Rust engine not loaded")
  return loaded.binding.exportStructuredXlsx(specJson)
}

export function renderVietnamesePdf(docJson) {
  if (!loaded.binding) throw new Error(loaded.error || "Rust engine not loaded")
  return loaded.binding.renderVietnamesePdf(docJson)
}

export function normalizeImageNative(buffer, optionsJson) {
  if (!loaded.binding) throw new Error(loaded.error || "Rust engine not loaded")
  return loaded.binding.normalizeImageNative(buffer, optionsJson)
}

export function computeImageDhash(buffer) {
  if (!loaded.binding) throw new Error(loaded.error || "Rust engine not loaded")
  return loaded.binding.computeImageDhash(buffer)
}

export function hammingDistanceHex(hexA, hexB) {
  if (!loaded.binding) throw new Error(loaded.error || "Rust engine not loaded")
  return loaded.binding.hammingDistanceHex(hexA, hexB)
}

export function buildZipWithManifest(entries, includeSha256Sums = true) {
  if (!loaded.binding) throw new Error(loaded.error || "Rust engine not loaded")
  return loaded.binding.buildZipWithManifest(entries, includeSha256Sums)
}

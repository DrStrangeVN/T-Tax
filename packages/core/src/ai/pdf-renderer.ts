import { throwIfAborted } from "./resilience.js"
import { tryComputeImageDhashRs, tryNormalizeImageRs } from "../native/engine-rs.js"
import sharp from "sharp"
import { createCanvas, type Canvas, type SKRSContext2D } from "@napi-rs/canvas"
import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

export type AttachmentImageFormat = "webp" | "png" | "jpeg"

export interface RenderedPage {
  pageIndex: number
  mediaType: string
  buffer: Buffer
}

export interface PdfInspectionResult {
  pageCount: number
  extractedText: string
  hasRichTextLayer: boolean
  pages: RenderedPage[]
  pageTexts: string[]
}

export interface NormalizedImageResult {
  mediaType: string
  buffer: Buffer
  rotatedDeg: number
}

class NodeCanvasFactory {
  create(width: number, height: number): { canvas: Canvas; context: SKRSContext2D } {
    const canvas = createCanvas(Math.max(1, Math.ceil(width)), Math.max(1, Math.ceil(height)))
    const context = canvas.getContext("2d")
    return { canvas, context }
  }
  reset(canvasAndContext: { canvas: Canvas; context: SKRSContext2D }, width: number, height: number) {
    canvasAndContext.canvas.width = Math.max(1, Math.ceil(width))
    canvasAndContext.canvas.height = Math.max(1, Math.ceil(height))
  }
  destroy(canvasAndContext: { canvas: Canvas; context: SKRSContext2D }) {
    canvasAndContext.canvas.width = 0
    canvasAndContext.canvas.height = 0
  }
}

/**
 * Uses local Tesseract OSD (`--psm 0`) to detect 90° / 180° / 270° rotated phone photos
 * that lack EXIF orientation tags. Returns 0 silently if Tesseract is unavailable or uncertain.
 */
export async function detectImageOrientationDeg(buffer: Buffer, signal?: AbortSignal): Promise<number> {
  throwIfAborted(signal)
  let dir: string | null = null
  try {
    const meta = await sharp(buffer, { failOn: "none" }).metadata()
    if ((meta.width ?? 0) < 500 || (meta.height ?? 0) < 500) {
      return 0
    }
    // Preserve detail for small receipts in phone frames while respecting EXIF orientation first
    const probeBuf = await sharp(buffer, { failOn: "none" })
      .rotate()
      .resize({ width: 1800, height: 1800, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 88 })
      .toBuffer()

    dir = await mkdtemp(join(tmpdir(), "ttax-osd-"))
    const imgPath = join(dir, "probe.jpg")
    await writeFile(imgPath, probeBuf)

    const { stdout, stderr } = await execFileAsync("tesseract", [imgPath, "stdout", "--psm", "0"], {
      signal,
      timeout: 6000,
      maxBuffer: 1024 * 512
    })
    const combined = `${stdout}\n${stderr}`
    const rotMatch = combined.match(/Rotate:\s*(\d+)/i)
    const confMatch = combined.match(/Orientation confidence:\s*([\d.]+)/i)
    const rot = rotMatch ? Number(rotMatch[1]) : 0
    const conf = confMatch ? Number(confMatch[1]) : 0

    // High-confidence threshold prevents false 180° flips on messy Vietnamese handwriting
    if ((rot === 90 || rot === 180 || rot === 270) && conf >= 2.2) {
      return rot
    }
    return 0
  } catch {
    throwIfAborted(signal)
    return 0
  } finally {
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }
}

/**
 * Runs local offline Tesseract OCR (`vie+eng`, falling back to `eng`) on an image buffer.
 * Returns empty string silently if Tesseract CLI is not installed on the host.
 */
export async function runLocalTesseractOcr(buffer: Buffer, signal?: AbortSignal): Promise<string> {
  throwIfAborted(signal)
  let dir: string | null = null
  try {
    const cleanBuf = await sharp(buffer, { failOn: "none" })
      .rotate()
      .resize({ width: 1800, height: 1800, fit: "inside", withoutEnlargement: true })
      .greyscale()
      .normalise()
      .sharpen({ sigma: 0.9 })
      .png()
      .toBuffer()

    dir = await mkdtemp(join(tmpdir(), "ttax-ocr-"))
    const imgPath = join(dir, "page.png")
    await writeFile(imgPath, cleanBuf)

    try {
      const { stdout } = await execFileAsync("tesseract", [imgPath, "stdout", "-l", "vie+eng", "--psm", "6"], {
        signal,
        timeout: 15000,
        maxBuffer: 1024 * 1024 * 4
      })
      return stdout.trim()
    } catch {
      throwIfAborted(signal)
      const { stdout } = await execFileAsync("tesseract", [imgPath, "stdout", "-l", "eng", "--psm", "6"], {
        signal,
        timeout: 15000,
        maxBuffer: 1024 * 1024 * 4
      })
      return stdout.trim()
    }
  } catch {
    throwIfAborted(signal)
    return ""
  } finally {
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }
}

export async function normalizeImageForLLM(
  buffer: Buffer,
  format: AttachmentImageFormat = "webp",
  maxDimension = 1800,
  options: { autoOrient?: boolean; enhanceHandwriting?: boolean; signal?: AbortSignal } = {}
): Promise<NormalizedImageResult> {
  throwIfAborted(options.signal)
  const rotatedDeg = options.autoOrient ? await detectImageOrientationDeg(buffer, options.signal) : 0
  throwIfAborted(options.signal)

  // Fast pure-Rust SIMD path for PNG/JPEG (falls back to sharp for WebP lossy or EXIF-heavy formats)
  if (format === "jpeg" || format === "png") {
    try {
      const rsOut = tryNormalizeImageRs(buffer, {
        format,
        maxDimension,
        rotateDeg: rotatedDeg,
        enhanceHandwriting: options.enhanceHandwriting,
        jpegQuality: 88
      })
      if (rsOut) {
        return { mediaType: rsOut.mediaType, buffer: rsOut.buffer, rotatedDeg }
      }
    } catch {
      // Fall back to sharp seamlessly
    }
  }

  let img = sharp(buffer, { failOn: "none" }).rotate()
  if (rotatedDeg !== 0) {
    img = img.rotate(rotatedDeg)
  }
  img = img.resize({ width: maxDimension, height: maxDimension, fit: "inside", withoutEnlargement: true })

  if (options.enhanceHandwriting) {
    // Gentle contrast stretch & ink sharpening that preserves pen color cues on carbon paper
    img = img.normalise({ lower: 1, upper: 99 }).sharpen({ sigma: 0.85 })
  }

  if (format === "png") {
    return { mediaType: "image/png", buffer: await img.png({ compressionLevel: 8 }).toBuffer(), rotatedDeg }
  }
  if (format === "jpeg") {
    return { mediaType: "image/jpeg", buffer: await img.jpeg({ quality: 88 }).toBuffer(), rotatedDeg }
  }
  return { mediaType: "image/webp", buffer: await img.webp({ quality: 84 }).toBuffer(), rotatedDeg }
}

/**
 * Computes a 64-bit perceptual difference hash (dHash) using the Rust SIMD engine for near-duplicate receipt detection.
 */
export function computeReceiptDhash(buffer: Buffer): { dhashHex: string; width: number; height: number } | null {
  return tryComputeImageDhashRs(buffer)
}

/**
 * Extracts text layer and renders up to `maxPages` pages to images using pdfjs-dist + @napi-rs/canvas + sharp.
 * Requires zero external Ghostscript or GraphicsMagick binaries on macOS or Windows.
 */
export async function inspectAndRenderPdf(
  pdfBuffer: Buffer,
  options: { maxPages?: number; format?: AttachmentImageFormat; renderImages?: boolean; pageNumbers?: number[]; signal?: AbortSignal } = {}
): Promise<PdfInspectionResult> {
  throwIfAborted(options.signal)
  const maxPages = Math.max(1, options.maxPages ?? 4)
  const format = options.format ?? "webp"
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs")
  throwIfAborted(options.signal)
  const loadingTask = pdfjs.getDocument({ data: new Uint8Array(pdfBuffer), useSystemFonts: true, disableFontFace: true, CanvasFactory: NodeCanvasFactory, verbosity: 0 })
  const abort = () => { void loadingTask.destroy().catch(() => {}) }
  options.signal?.addEventListener("abort", abort, { once: true })
  const pages: RenderedPage[] = []
  const pageTexts: string[] = []
  const factory = new NodeCanvasFactory()
  try {
    const doc = await loadingTask.promise
    const selected = options.pageNumbers ?? Array.from({ length: Math.min(doc.numPages, maxPages) }, (_, i) => i + 1)
    for (const p of selected) {
      throwIfAborted(options.signal)
      if (p < 1 || p > doc.numPages) throw new Error(`Trang PDF không tồn tại: ${p}.`)
      const page = await doc.getPage(p)
      try {
        const content = await page.getTextContent()
        let previousY: number | undefined
        let pageText = ""
        for (const item of content.items) {
          if (!("str" in item)) continue
          const y = item.transform[5] as number
          if (previousY !== undefined && Math.abs(y - previousY) > 2 && !pageText.endsWith("\n")) pageText += "\n"
          pageText += item.str + (item.hasEOL ? "\n" : " ")
          previousY = y
        }
        pageTexts.push(pageText.replace(/[ \t]+\n/g, "\n").trim())
        if (options.renderImages ?? true) {
          const initial = page.getViewport({ scale: 1 })
          const viewport = page.getViewport({ scale: Math.min(2, 2400 / Math.max(initial.width, initial.height)) })
          const surface = factory.create(viewport.width, viewport.height)
          try {
            surface.context.fillStyle = "#ffffff"
            surface.context.fillRect(0, 0, surface.canvas.width, surface.canvas.height)
            const render = page.render({ canvas: surface.canvas as unknown as HTMLCanvasElement, canvasContext: surface.context as unknown as CanvasRenderingContext2D, viewport })
            const cancelRender = () => render.cancel()
            options.signal?.addEventListener("abort", cancelRender, { once: true })
            try { await render.promise } finally { options.signal?.removeEventListener("abort", cancelRender) }
            throwIfAborted(options.signal)
            const normalized = await normalizeImageForLLM(surface.canvas.toBuffer("image/png"), format, 1800, { signal: options.signal })
            pages.push({ pageIndex: p, mediaType: normalized.mediaType, buffer: normalized.buffer })
          } finally { factory.destroy(surface) }
        }
      } finally { page.cleanup() }
    }
    const extractedText = pageTexts.join("\n\n").trim()
    return { pageCount: doc.numPages, extractedText, hasRichTextLayer: extractedText.length >= 120, pages, pageTexts }
  } catch (error) {
    throwIfAborted(options.signal)
    throw error
  } finally {
    options.signal?.removeEventListener("abort", abort)
    await loadingTask.destroy().catch(() => {})
  }
}

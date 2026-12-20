export interface NativeLoadInfo {
  loaded: boolean
  filename: string | null
  error: string | null
  platform: string
  arch: string
}

export interface EngineInfo {
  name: string
  version: string
  platform: string
  arch: string
  features: string[]
}

export interface ZipManifestEntryInput {
  path: string
  data: Buffer
}

export interface ZipManifestResult {
  zipBuffer: Buffer
  sha256Hex: string
  blake3Hex: string
  manifestText: string
  entryCount: number
}

export interface NormalizedImageOutput {
  buffer: Buffer
  mediaType: string
  width: number
  height: number
  originalWidth: number
  originalHeight: number
}

export interface ImageDhashOutput {
  dhashHex: string
  width: number
  height: number
}

export function getNativeLoadInfo(): NativeLoadInfo
export function engineInfo(): EngineInfo | null
export function batchParseTt78Xml(xmlList: string[]): string
export function exportStructuredXlsx(specJson: string): Buffer
export function renderVietnamesePdf(docJson: string): Buffer
export function normalizeImageNative(buffer: Buffer, optionsJson: string): NormalizedImageOutput
export function computeImageDhash(buffer: Buffer): ImageDhashOutput
export function hammingDistanceHex(hexA: string, hexB: string): number
export function buildZipWithManifest(entries: ZipManifestEntryInput[], includeSha256Sums?: boolean): ZipManifestResult

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

export function readMachOCpus(bytes) {
  if (bytes.length < 8) return []
  if ([0xfeedface, 0xfeedfacf].includes(bytes.readUInt32LE(0))) return [bytes.readUInt32LE(4)]
  if ([0xfeedface, 0xfeedfacf].includes(bytes.readUInt32BE(0))) return [bytes.readUInt32BE(4)]
  const magic = bytes.readUInt32BE(0)
  if (![0xcafebabe, 0xcafebabf].includes(magic)) return []
  const stride = magic === 0xcafebabf ? 32 : 20
  const count = bytes.readUInt32BE(4)
  if (count > 32 || bytes.length < 8 + count * stride) return []
  return Array.from({ length: count }, (_, index) => bytes.readUInt32BE(8 + index * stride))
}

export function verifyMacNative(root = fileURLToPath(new URL("../release", import.meta.url))) {
  const verified = []
  for (const arch of ["arm64", "x64"]) {
    const cpu = arch === "arm64" ? 0x0100000c : 0x01000007
    const modules = join(root, arch === "arm64" ? "mac-arm64" : "mac", "T-Tax.app/Contents/Resources/app.asar.unpacked/node_modules")
    const sharpVersion = JSON.parse(readFileSync(join(modules, `@img/sharp-darwin-${arch}/package.json`), "utf8")).version
    const paths = [
      `better-sqlite3/prebuilds/darwin-${arch}.node`,
      `@napi-rs/canvas-darwin-${arch}/skia.darwin-${arch}.node`,
      `pdfjs-dist/node_modules/@napi-rs/canvas-darwin-${arch}/skia.darwin-${arch}.node`,
      `@img/sharp-darwin-${arch}/lib/sharp-darwin-${arch}-${sharpVersion}.node`,
      `@t-tax/engine-rs/ttax-engine.darwin-${arch}.node`
    ]
    for (const relative of paths) {
      const path = join(modules, relative)
      if (!readMachOCpus(readFileSync(path)).includes(cpu)) throw new Error(`Native binary architecture mismatch: ${arch}: ${path}`)
      verified.push({ arch, module: relative })
    }
  }
  return verified
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(JSON.stringify({ verified: verifyMacNative() }, null, 2))

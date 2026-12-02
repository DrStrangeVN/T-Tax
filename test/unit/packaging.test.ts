import { expect, it } from "vitest"
import { createRequire } from "node:module"
import { readFileSync, readdirSync } from "node:fs"
import { dirname, resolve } from "node:path"

it.skipIf(!["darwin", "win32"].includes(process.platform))("installs both target CPU variants for sharp and both canvas versions before cross-architecture packaging", async () => {
  const coreRequire = createRequire(resolve("packages/core/package.json"))
  const pdfRequire = createRequire(coreRequire.resolve("pdfjs-dist/package.json"))
  const contexts = [
    { req: createRequire(coreRequire.resolve("@napi-rs/canvas")), kind: "canvas" },
    { req: createRequire(pdfRequire.resolve("@napi-rs/canvas")), kind: "canvas" },
    { req: createRequire(coreRequire.resolve("sharp")), kind: "sharp" }
  ]
  for (const { req, kind } of contexts) {
    for (const arch of ["arm64", "x64"]) {
      const name = kind === "canvas" ? `@napi-rs/canvas-${process.platform}-${arch}${process.platform === "win32" ? "-msvc" : ""}` : `@img/sharp-${process.platform}-${arch}/sharp.node`
      const entry = req.resolve(name)
      const nativeFiles = kind === "sharp" ? readdirSync(resolve(dirname(entry), "lib")).filter((name) => name.endsWith(".node")) : []
      if (kind === "sharp") expect(nativeFiles, name).toHaveLength(1)
      const binary = readFileSync(kind === "canvas" ? entry : resolve(dirname(entry), "lib", nativeFiles[0]!))
      expect(binary.byteLength, name).toBeGreaterThan(1000)
      if (process.platform === "darwin") {
        const cpu = binary.readUInt32LE(4)
        expect(cpu, name).toBe(arch === "arm64" ? 0x0100000c : 0x01000007)
      } else {
        expect(binary.toString("ascii", 0, 2), name).toBe("MZ")
        const pe = binary.readUInt32LE(0x3c)
        expect(binary.readUInt16LE(pe + 4), name).toBe(arch === "arm64" ? 0xaa64 : 0x8664)
      }
    }
  }
})

import { createHash, randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { safeAsciiFilename } from "@t-tax/core"

export class VaultStorage {
  private readonly rootDir: string

  constructor(rootDir: string) {
    const root = resolve(rootDir)
    if (existsSync(root) && lstatSync(root).isSymbolicLink()) throw new Error("Invalid vault root symlink")
    mkdirSync(root, { recursive: true })
    this.rootDir = realpathSync(root)
  }

  getRoot(): string {
    return this.rootDir
  }

  saveBuffer(params: {
    workspaceId: string
    filename: string
    buffer: Buffer
    dateHint?: string
  }): {
    fileId: string
    asciiName: string
    relativePath: string
    absolutePath: string
    sha256: string
    sizeBytes: number
  } {
    if (!params.workspaceId || /[\\/:\0]/.test(params.workspaceId) || [".", ".."].includes(params.workspaceId)) {
      throw new Error("Invalid vault workspace identifier")
    }
    const fileId = randomUUID()
    const asciiName = safeAsciiFilename(params.filename)
    const monthFolder = (params.dateHint ?? new Date().toISOString()).slice(0, 7)
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(monthFolder)) throw new Error("Invalid vault date hint")
    const relDir = `${params.workspaceId}/${monthFolder}`
    const absDir = this.resolvePath(relDir)
    mkdirSync(absDir, { recursive: true })

    const diskName = `${fileId}_${asciiName}`
    const relativePath = `${relDir}/${diskName}`
    const absolutePath = this.resolvePath(relativePath)
    writeFileSync(absolutePath, params.buffer, { flag: "wx" })

    const sha256 = createHash("sha256").update(params.buffer).digest("hex")
    return { fileId, asciiName, relativePath, absolutePath, sha256, sizeBytes: params.buffer.byteLength }
  }

  resolvePath(relativePath: string): string {
    if (typeof relativePath !== "string" || !relativePath || /[\\:\0]/.test(relativePath) || isAbsolute(relativePath) || /^[A-Za-z]:/.test(relativePath)) {
      throw new Error("Invalid vault path traversal attempt")
    }
    const parts = relativePath.split("/")
    if (parts.some((part) => !part || part === "." || part === "..")) throw new Error("Invalid vault path traversal attempt")
    const abs = resolve(this.rootDir, relativePath)
    const rel = relative(this.rootDir, abs)
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error("Invalid vault path traversal attempt")
    }
    if (lstatSync(this.rootDir).isSymbolicLink() || realpathSync(this.rootDir) !== this.rootDir) {
      throw new Error("Invalid vault root symlink")
    }
    let current = this.rootDir
    for (const part of parts) {
      current = join(current, part)
      try {
        if (lstatSync(current).isSymbolicLink()) throw new Error("Invalid vault symlink path")
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        break
      }
    }
    return abs
  }

  readFile(relativePath: string): Buffer {
    return readFileSync(this.resolvePath(relativePath))
  }

  exists(relativePath: string): boolean {
    try {
      return existsSync(this.resolvePath(relativePath))
    } catch {
      return false
    }
  }

  deleteFile(relativePath: string): boolean {
    try {
      const abs = this.resolvePath(relativePath)
      if (existsSync(abs)) {
        unlinkSync(abs)
        return true
      }
      return false
    } catch {
      return false
    }
  }

  fileSize(relativePath: string): number {
    try {
      return statSync(this.resolvePath(relativePath)).size
    } catch {
      return 0
    }
  }
}

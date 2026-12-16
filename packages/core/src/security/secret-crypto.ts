import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

export const DESKTOP_SECRET_SALT = "t-tax-local-secret-salt"
export const WEB_SECRET_SALT = "t-tax-web-secret"

export type SecretEnvelopeFormat = "aes" | "v1"

export interface LocalSecretStoreOptions {
  dataDir: string
  envSecret?: string
  defaultFormat: SecretEnvelopeFormat
  onWarning?: (message: string) => void
}

/**
 * Unified, crash-safe AES-256-GCM secret helper shared between T-Tax Desktop (`aes:`) and Web (`v1:`).
 * Reads the same `.ttax_secret` file and transparently cross-decrypts both Desktop and Web envelopes
 * without breaking existing stored secrets.
 */
export class CrossFormatSecretCodec {
  private rawSecret: string | null = null
  private desktopKey: Buffer | null = null
  private webKey: Buffer | null = null

  constructor(private readonly opts: LocalSecretStoreOptions) {}

  private getRawSecret(): string {
    if (this.rawSecret) return this.rawSecret
    const envVal = this.opts.envSecret?.trim()
    if (envVal) {
      this.rawSecret = envVal
      return this.rawSecret
    }
    const secretFile = join(this.opts.dataDir, ".ttax_secret")
    if (existsSync(secretFile)) {
      const existing = readFileSync(secretFile, "utf8").trim()
      if (existing) {
        this.rawSecret = existing
        return this.rawSecret
      }
    }
    mkdirSync(dirname(secretFile), { recursive: true })
    const generated = randomBytes(32).toString("hex")
    writeFileSync(secretFile, generated, { mode: 0o600 })
    this.rawSecret = generated
    return this.rawSecret
  }

  private getKey(format: SecretEnvelopeFormat): Buffer {
    if (format === "aes") {
      if (!this.desktopKey) this.desktopKey = scryptSync(this.getRawSecret(), DESKTOP_SECRET_SALT, 32)
      return this.desktopKey
    }
    if (!this.webKey) this.webKey = scryptSync(this.getRawSecret(), WEB_SECRET_SALT, 32)
    return this.webKey
  }

  encrypt(plaintext: string, format: SecretEnvelopeFormat = this.opts.defaultFormat): string {
    if (!plaintext) return ""
    const iv = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", this.getKey(format), iv)
    const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
    const tag = cipher.getAuthTag()
    return `${format}:${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`
  }

  private tryDecryptWith(key: Buffer, ivB64: string, tagB64: string, dataB64: string): string | null {
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"))
      decipher.setAuthTag(Buffer.from(tagB64, "base64"))
      return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8")
    } catch {
      return null
    }
  }

  decrypt(stored: string): string {
    if (!stored) return ""
    if (stored.startsWith("aes:") || stored.startsWith("v1:")) {
      const parts = stored.split(":")
      const prefix = parts[0] as SecretEnvelopeFormat
      const [, ivB64, tagB64, dataB64] = parts
      if (!ivB64 || !tagB64 || !dataB64) {
        this.opts.onWarning?.(`Malformed ${prefix}: secret envelope; returning empty fallback.`)
        return ""
      }
      const primary: SecretEnvelopeFormat = prefix === "aes" ? "aes" : "v1"
      const secondary: SecretEnvelopeFormat = primary === "aes" ? "v1" : "aes"
      const first = this.tryDecryptWith(this.getKey(primary), ivB64, tagB64, dataB64)
      if (first !== null) return first
      const fallback = this.tryDecryptWith(this.getKey(secondary), ivB64, tagB64, dataB64)
      if (fallback !== null) return fallback
      this.opts.onWarning?.(`Unable to decrypt ${prefix}: secret envelope with current .ttax_secret; returning empty fallback.`)
      return ""
    }
    return stored
  }
}

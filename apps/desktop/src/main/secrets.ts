import { spawnSync } from "node:child_process"
import { safeStorage } from "electron"
import { CrossFormatSecretCodec } from "@t-tax/core"

let cachedAdHocMacBundle: boolean | null = null

/**
 * Detects whether the current process is a packaged macOS `.app` bundle with an ad-hoc signature.
 * Ad-hoc macOS builds get a new CDHash on every rebuild; calling Electron `safeStorage` on an ad-hoc
 * bundle triggers a blocking macOS Keychain (`SecurityAgent`) modal prompt or ACL failure that freezes startup.
 * Developer-ID-signed macOS builds, Windows/Linux builds, and non-bundle (dev/test) processes return `false`.
 */
export function isAdHocMacAppBundle(execPath: string = process.execPath): boolean {
  if (process.platform !== "darwin") return false
  if (process.env.TTAX_FORCE_KEYCHAIN === "1") return false
  if (process.env.TTAX_DISABLE_KEYCHAIN === "1") return true
  const appMatch = execPath.match(/^(.*?\.app)\/Contents\/MacOS\/[^/]+$/)
  if (!appMatch?.[1]) return false
  if (cachedAdHocMacBundle !== null && execPath === process.execPath) return cachedAdHocMacBundle
  try {
    const res = spawnSync("/usr/bin/codesign", ["-dv", appMatch[1]], {
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "pipe"]
    })
    const info = `${res.stdout ?? ""}\n${res.stderr ?? ""}`
    const isAdHoc = /Signature=adhoc|flags=0x[0-9a-f]+\(adhoc\)|TeamIdentifier=not set/i.test(info)
    if (execPath === process.execPath) cachedAdHocMacBundle = isAdHoc
    return isAdHoc
  } catch {
    return false
  }
}

export class SecretVault {
  private readonly codec: CrossFormatSecretCodec
  private readonly skipOsKeychain: boolean
  public lastDecryptWarning: string | null = null

  constructor(private readonly userDataDir: string, opts: { skipOsKeychain?: boolean } = {}) {
    this.skipOsKeychain = opts.skipOsKeychain ?? isAdHocMacAppBundle()
    this.codec = new CrossFormatSecretCodec({
      dataDir: this.userDataDir,
      envSecret: process.env.TTAX_SECRET,
      defaultFormat: "aes",
      onWarning: (msg) => {
        this.lastDecryptWarning = msg
        console.warn(`[T-Tax SecretVault] ${msg}`)
      }
    })
  }

  encrypt(plaintext: string): string {
    if (!plaintext) return ""
    if (!this.skipOsKeychain) {
      try {
        if (safeStorage.isEncryptionAvailable()) {
          const buf = safeStorage.encryptString(plaintext)
          return `os:${buf.toString("base64")}`
        }
      } catch (err) {
        this.lastDecryptWarning = `safeStorage.encryptString failed; falling back to local AES-256-GCM: ${err instanceof Error ? err.message : String(err)}`
        console.warn(`[T-Tax SecretVault] ${this.lastDecryptWarning}`)
      }
    }
    return this.codec.encrypt(plaintext, "aes")
  }

  /**
   * Crash-safe, non-blocking decryption supporting:
   * - `os:` (Electron safeStorage / macOS Keychain — skipped gracefully on ad-hoc macOS bundles or ACL invalidation)
   * - `aes:` (Desktop local AES-256-GCM using "t-tax-local-secret-salt")
   * - `v1:` (Web local AES-256-GCM using "t-tax-web-secret" — seamless cross-read on shared dataDir)
   */
  decrypt(stored: string): string {
    if (!stored) return ""
    if (stored.startsWith("os:")) {
      if (this.skipOsKeychain) {
        this.lastDecryptWarning =
          "Ad-hoc macOS app signature detected; skipping blocking OS Keychain os: decrypt and falling back safely to local AES-256-GCM."
        console.warn(`[T-Tax SecretVault] ${this.lastDecryptWarning}`)
        return ""
      }
      try {
        if (!safeStorage.isEncryptionAvailable()) {
          this.lastDecryptWarning = "OS Keychain safeStorage unavailable; unable to decrypt os: secret."
          console.warn(`[T-Tax SecretVault] ${this.lastDecryptWarning}`)
          return ""
        }
        const buf = Buffer.from(stored.slice(3), "base64")
        return safeStorage.decryptString(buf)
      } catch (err) {
        this.lastDecryptWarning = `OS Keychain decrypt failed (app signature or Keychain ACL changed); returning empty fallback safely: ${err instanceof Error ? err.message : String(err)}`
        console.warn(`[T-Tax SecretVault] ${this.lastDecryptWarning}`)
        return ""
      }
    }
    return this.codec.decrypt(stored)
  }
}

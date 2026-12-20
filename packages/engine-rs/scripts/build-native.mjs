import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const pkgDir = dirname(dirname(fileURLToPath(import.meta.url)))
const macAll = process.argv.includes("--mac-all")

function libFilename(target) {
  if (target.includes("apple-darwin")) return "libttax_engine.dylib"
  if (target.includes("windows")) return "ttax_engine.dll"
  return "libttax_engine.so"
}

function nodeFilename(target) {
  if (target === "aarch64-apple-darwin") return "ttax-engine.darwin-arm64.node"
  if (target === "x86_64-apple-darwin") return "ttax-engine.darwin-x64.node"
  if (target === "x86_64-pc-windows-msvc") return "ttax-engine.win32-x64.node"
  if (target === "aarch64-pc-windows-msvc") return "ttax-engine.win32-arm64.node"
  if (target === "x86_64-unknown-linux-gnu") return "ttax-engine.linux-x64.node"
  if (target === "aarch64-unknown-linux-gnu") return "ttax-engine.linux-arm64.node"
  throw new Error(`Unsupported Rust target: ${target}`)
}

function currentTarget() {
  if (process.platform === "darwin") {
    return process.arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin"
  }
  if (process.platform === "win32") {
    return process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc"
  }
  if (process.platform === "linux") {
    return process.arch === "arm64" ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu"
  }
  throw new Error(`Unsupported host platform: ${process.platform}-${process.arch}`)
}

const targets =
  macAll && process.platform === "darwin"
    ? ["aarch64-apple-darwin", "x86_64-apple-darwin"]
    : [process.env.TTAX_RUST_TARGET || currentTarget()]

for (const target of targets) {
  console.log(`[engine-rs] Building release binary for ${target}...`)
  execFileSync("cargo", ["build", "--release", "--locked", "--target", target], {
    cwd: pkgDir,
    stdio: "inherit"
  })
  const src = join(pkgDir, "target", target, "release", libFilename(target))
  const dst = join(pkgDir, nodeFilename(target))
  if (!existsSync(src)) {
    throw new Error(`Built Rust library not found at ${src}`)
  }
  copyFileSync(src, dst)
  console.log(`[engine-rs] Ready: ${dst}`)
}

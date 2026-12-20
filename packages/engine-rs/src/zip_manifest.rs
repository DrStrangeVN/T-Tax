use sha2::{Digest, Sha256};
use std::io::{Cursor, Write};
use thiserror::Error;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

#[derive(Debug, Error)]
pub enum ZipManifestError {
    #[error("Unsafe ZIP entry path rejected: {0}")]
    UnsafePath(String),
    #[error("ZIP write error: {0}")]
    Zip(#[from] zip::result::ZipError),
    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),
}

pub struct ZipManifestBuildOutput {
    pub zip_bytes: Vec<u8>,
    pub sha256_hex: String,
    pub blake3_hex: String,
    pub manifest_text: String,
    pub entry_count: u32,
}

pub fn sanitize_entry_path(raw: &str) -> Result<String, ZipManifestError> {
    if raw.contains('\0') {
        return Err(ZipManifestError::UnsafePath(raw.to_string()));
    }
    let normalized = raw.replace('\\', "/");
    if normalized.starts_with('/') {
        return Err(ZipManifestError::UnsafePath(raw.to_string()));
    }
    // Reject Windows drive prefixes like C:/...
    if normalized.len() >= 2 && normalized.as_bytes()[1] == b':' {
        return Err(ZipManifestError::UnsafePath(raw.to_string()));
    }
    let mut parts = Vec::new();
    for seg in normalized.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(ZipManifestError::UnsafePath(raw.to_string()));
        }
        parts.push(seg);
    }
    if parts.is_empty() {
        return Err(ZipManifestError::UnsafePath(raw.to_string()));
    }
    Ok(parts.join("/"))
}

pub fn build_zip_with_manifest(
    entries: &[(String, Vec<u8>)],
    include_sha256_sums: bool,
) -> Result<ZipManifestBuildOutput, ZipManifestError> {
    let mut buf = Vec::new();
    let mut manifest_lines = Vec::with_capacity(entries.len());
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    {
        let mut cursor = Cursor::new(&mut buf);
        let mut zip = ZipWriter::new(&mut cursor);

        for (raw_path, data) in entries {
            let safe_path = sanitize_entry_path(raw_path)?;
            let mut hasher = Sha256::new();
            hasher.update(data);
            let digest = hex::encode(hasher.finalize());
            manifest_lines.push(format!("{digest}  {safe_path}"));

            zip.start_file(&safe_path, options)?;
            zip.write_all(data)?;
        }

        let manifest_text = manifest_lines.join("\n");
        if include_sha256_sums && !manifest_text.is_empty() {
            zip.start_file("SHA256SUMS.txt", options)?;
            zip.write_all(manifest_text.as_bytes())?;
            zip.write_all(b"\n")?;
        }
        zip.finish()?;
    }

    let mut archive_sha = Sha256::new();
    archive_sha.update(&buf);
    let sha256_hex = hex::encode(archive_sha.finalize());
    let blake3_hex = blake3::hash(&buf).to_hex().to_string();

    Ok(ZipManifestBuildOutput {
        zip_bytes: buf,
        sha256_hex,
        blake3_hex,
        manifest_text: manifest_lines.join("\n"),
        entry_count: entries.len() as u32,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_traversal_and_absolute_paths() {
        assert!(sanitize_entry_path("../secret.txt").is_err());
        assert!(sanitize_entry_path("a/../../b").is_err());
        assert!(sanitize_entry_path("/etc/passwd").is_err());
        assert!(sanitize_entry_path("C:/Windows/win.ini").is_err());
        assert!(sanitize_entry_path("bad\0name").is_err());
        assert_eq!(
            sanitize_entry_path("02_CHUNG_TU/01_inv.xml").unwrap_or_default(),
            "02_CHUNG_TU/01_inv.xml"
        );
    }

    #[test]
    fn creates_zip_with_sha256_manifest() {
        let out = build_zip_with_manifest(&[("a.txt".to_string(), b"hello".to_vec())], true);
        assert!(out.is_ok());
        let res = out.unwrap_or(ZipManifestBuildOutput {
            zip_bytes: Vec::new(),
            sha256_hex: String::new(),
            blake3_hex: String::new(),
            manifest_text: String::new(),
            entry_count: 0,
        });
        assert_eq!(&res.zip_bytes[..2], b"PK");
        assert!(res.manifest_text.contains("  a.txt"));
        assert_eq!(res.sha256_hex.len(), 64);
        assert_eq!(res.blake3_hex.len(), 64);
    }
}

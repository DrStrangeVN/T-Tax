mod image_ops;
mod pdf_render;
mod xlsx_export;
mod xml_batch;
mod zip_manifest;

use napi::bindgen_prelude::{Buffer, Result};
use napi_derive::napi;

#[napi(object)]
pub struct EngineInfo {
    pub name: String,
    pub version: String,
    pub platform: String,
    pub arch: String,
    pub features: Vec<String>,
}

#[napi(object)]
pub struct ZipManifestEntryInput {
    pub path: String,
    pub data: Buffer,
}

#[napi(object)]
pub struct ZipManifestResult {
    pub zip_buffer: Buffer,
    pub sha256_hex: String,
    pub blake3_hex: String,
    pub manifest_text: String,
    pub entry_count: u32,
}

#[napi(object)]
pub struct NormalizedImageOutput {
    pub buffer: Buffer,
    pub media_type: String,
    pub width: u32,
    pub height: u32,
    pub original_width: u32,
    pub original_height: u32,
}

#[napi(object)]
pub struct ImageDhashOutput {
    pub dhash_hex: String,
    pub width: u32,
    pub height: u32,
}

#[napi]
pub fn engine_info() -> EngineInfo {
    EngineInfo {
        name: "@t-tax/engine-rs".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        platform: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        features: vec![
            "quick-xml-rayon".to_string(),
            "rust-xlsxwriter".to_string(),
            "krilla-vietnamese-pdf".to_string(),
            "image-dhash-simd".to_string(),
            "zip-sha256-blake3".to_string(),
        ],
    }
}

#[napi]
pub fn batch_parse_tt78_xml(xml_list: Vec<String>) -> Result<String> {
    let results = xml_batch::batch_parse_tt78(&xml_list);
    serde_json::to_string(&results).map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn export_structured_xlsx(spec_json: String) -> Result<Buffer> {
    let bytes = xlsx_export::build_xlsx_from_json(&spec_json)
        .map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(Buffer::from(bytes))
}

#[napi]
pub fn render_vietnamese_pdf(doc_json: String) -> Result<Buffer> {
    let bytes = pdf_render::render_pdf_from_json(&doc_json)
        .map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(Buffer::from(bytes))
}

#[napi]
pub fn normalize_image_native(
    buffer: Buffer,
    options_json: String,
) -> Result<NormalizedImageOutput> {
    let out = image_ops::normalize_image(buffer.as_ref(), &options_json)
        .map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(NormalizedImageOutput {
        buffer: Buffer::from(out.bytes),
        media_type: out.media_type,
        width: out.width,
        height: out.height,
        original_width: out.original_width,
        original_height: out.original_height,
    })
}

#[napi]
pub fn compute_image_dhash(buffer: Buffer) -> Result<ImageDhashOutput> {
    let out = image_ops::compute_dhash(buffer.as_ref())
        .map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(ImageDhashOutput {
        dhash_hex: out.dhash_hex,
        width: out.width,
        height: out.height,
    })
}

#[napi]
pub fn hamming_distance_hex(hex_a: String, hex_b: String) -> Result<u32> {
    image_ops::hamming_distance_hex(&hex_a, &hex_b)
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn build_zip_with_manifest(
    entries: Vec<ZipManifestEntryInput>,
    include_sha256_sums: Option<bool>,
) -> Result<ZipManifestResult> {
    let mapped: Vec<(String, Vec<u8>)> = entries
        .into_iter()
        .map(|e| (e.path, e.data.to_vec()))
        .collect();
    let res = zip_manifest::build_zip_with_manifest(&mapped, include_sha256_sums.unwrap_or(true))
        .map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(ZipManifestResult {
        zip_buffer: Buffer::from(res.zip_bytes),
        sha256_hex: res.sha256_hex,
        blake3_hex: res.blake3_hex,
        manifest_text: res.manifest_text,
        entry_count: res.entry_count,
    })
}

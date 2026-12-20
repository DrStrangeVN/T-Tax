use fast_image_resize::images::Image as FirImage;
use fast_image_resize::{FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer};
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::{DynamicImage, GenericImageView, ImageEncoder, ImageFormat};
use serde::Deserialize;
use std::io::Cursor;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum ImageOpError {
    #[error("Invalid options JSON: {0}")]
    InvalidOptions(#[from] serde_json::Error),
    #[error("Image decode/encode error: {0}")]
    Image(#[from] image::ImageError),
    #[error("Resize error: {0}")]
    Resize(String),
    #[error("Invalid hex hash: {0}")]
    InvalidHash(String),
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizeOptions {
    #[serde(default = "default_format")]
    pub format: String,
    #[serde(default = "default_max_dim")]
    pub max_dimension: u32,
    #[serde(default)]
    pub rotate_deg: i32,
    #[serde(default)]
    pub enhance_handwriting: bool,
    #[serde(default = "default_jpeg_quality")]
    pub jpeg_quality: u8,
}

fn default_format() -> String {
    "jpeg".to_string()
}

fn default_max_dim() -> u32 {
    1800
}

fn default_jpeg_quality() -> u8 {
    88
}

pub struct NormalizedImage {
    pub bytes: Vec<u8>,
    pub media_type: String,
    pub width: u32,
    pub height: u32,
    pub original_width: u32,
    pub original_height: u32,
}

pub struct DhashResult {
    pub dhash_hex: String,
    pub width: u32,
    pub height: u32,
}

fn apply_rotation(img: DynamicImage, deg: i32) -> DynamicImage {
    match deg.rem_euclid(360) {
        90 => img.rotate90(),
        180 => img.rotate180(),
        270 => img.rotate270(),
        _ => img,
    }
}

fn resize_fast(img: DynamicImage, max_dim: u32) -> Result<DynamicImage, ImageOpError> {
    let (w, h) = img.dimensions();
    if max_dim == 0 || (w <= max_dim && h <= max_dim) {
        return Ok(img);
    }
    let scale = (max_dim as f64 / w as f64).min(max_dim as f64 / h as f64);
    let new_w = ((w as f64 * scale).round() as u32).max(1);
    let new_h = ((h as f64 * scale).round() as u32).max(1);

    let rgba = img.to_rgba8();
    let src = FirImage::from_vec_u8(w, h, rgba.into_raw(), PixelType::U8x4)
        .map_err(|e| ImageOpError::Resize(e.to_string()))?;
    let mut dst = FirImage::new(new_w, new_h, PixelType::U8x4);
    let mut resizer = Resizer::new();
    let opts = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FilterType::CatmullRom));
    resizer
        .resize(&src, &mut dst, &opts)
        .map_err(|e| ImageOpError::Resize(e.to_string()))?;
    let buf = image::RgbaImage::from_raw(new_w, new_h, dst.into_vec()).ok_or_else(|| {
        ImageOpError::Resize("Failed to construct resized RGBA buffer".to_string())
    })?;
    Ok(DynamicImage::ImageRgba8(buf))
}

fn enhance_handwriting_contrast(img: DynamicImage) -> DynamicImage {
    let mut rgb = img.to_rgb8();
    let mut hist = [0u64; 256];
    let total = (rgb.width() as u64) * (rgb.height() as u64);
    if total == 0 {
        return DynamicImage::ImageRgb8(rgb);
    }
    for p in rgb.pixels() {
        let luma =
            ((u16::from(p[0]) * 77 + u16::from(p[1]) * 150 + u16::from(p[2]) * 29) >> 8) as usize;
        hist[luma.min(255)] += 1;
    }
    let low_target = total / 100;
    let high_target = total.saturating_mul(99) / 100;
    let mut acc = 0u64;
    let mut lo = 0u8;
    let mut hi = 255u8;
    for (i, &count) in hist.iter().enumerate() {
        acc += count;
        if acc >= low_target {
            lo = i as u8;
            break;
        }
    }
    acc = 0;
    for (i, &count) in hist.iter().enumerate() {
        acc += count;
        if acc >= high_target {
            hi = i as u8;
            break;
        }
    }
    if hi > lo.saturating_add(16) {
        let range = f32::from(hi - lo);
        let lo_f = f32::from(lo);
        for p in rgb.pixels_mut() {
            for ch in &mut p.0 {
                let v = ((f32::from(*ch) - lo_f) * 255.0 / range).clamp(0.0, 255.0);
                *ch = v.round() as u8;
            }
        }
    }
    DynamicImage::ImageRgb8(rgb).unsharpen(0.85, 2)
}

pub fn normalize_image(input: &[u8], options_json: &str) -> Result<NormalizedImage, ImageOpError> {
    let opts: NormalizeOptions = serde_json::from_str(options_json)?;
    let decoded = image::load_from_memory(input)?;
    let (orig_w, orig_h) = decoded.dimensions();

    let rotated = apply_rotation(decoded, opts.rotate_deg);
    let mut resized = resize_fast(rotated, opts.max_dimension)?;
    if opts.enhance_handwriting {
        resized = enhance_handwriting_contrast(resized);
    }

    let (w, h) = resized.dimensions();
    let mut out_bytes = Vec::new();
    let media_type = match opts.format.to_ascii_lowercase().as_str() {
        "png" => {
            let rgba = resized.to_rgba8();
            let enc = PngEncoder::new(&mut out_bytes);
            enc.write_image(rgba.as_raw(), w, h, image::ExtendedColorType::Rgba8)?;
            "image/png".to_string()
        }
        "webp" => {
            let rgb = resized.to_rgb8();
            let mut cursor = Cursor::new(&mut out_bytes);
            DynamicImage::ImageRgb8(rgb).write_to(&mut cursor, ImageFormat::WebP)?;
            "image/webp".to_string()
        }
        _ => {
            let rgb = resized.to_rgb8();
            let enc =
                JpegEncoder::new_with_quality(&mut out_bytes, opts.jpeg_quality.clamp(40, 98));
            enc.write_image(rgb.as_raw(), w, h, image::ExtendedColorType::Rgb8)?;
            "image/jpeg".to_string()
        }
    };

    Ok(NormalizedImage {
        bytes: out_bytes,
        media_type,
        width: w,
        height: h,
        original_width: orig_w,
        original_height: orig_h,
    })
}

pub fn compute_dhash(input: &[u8]) -> Result<DhashResult, ImageOpError> {
    let decoded = image::load_from_memory(input)?;
    let (w, h) = decoded.dimensions();
    let small = decoded
        .grayscale()
        .resize_exact(9, 8, image::imageops::FilterType::Triangle)
        .to_luma8();

    let mut hash: u64 = 0;
    let mut bit: u32 = 0;
    for y in 0..8u32 {
        for x in 0..8u32 {
            let left = small.get_pixel(x, y)[0];
            let right = small.get_pixel(x + 1, y)[0];
            if left > right {
                hash |= 1u64 << bit;
            }
            bit += 1;
        }
    }

    Ok(DhashResult {
        dhash_hex: format!("{hash:016x}"),
        width: w,
        height: h,
    })
}

pub fn hamming_distance_hex(hex_a: &str, hex_b: &str) -> Result<u32, ImageOpError> {
    let a = u64::from_str_radix(hex_a.trim(), 16)
        .map_err(|_| ImageOpError::InvalidHash(hex_a.to_string()))?;
    let b = u64::from_str_radix(hex_b.trim(), 16)
        .map_err(|_| ImageOpError::InvalidHash(hex_b.to_string()))?;
    Ok((a ^ b).count_ones())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dhash_is_stable_across_resizes() {
        let mut img = image::RgbImage::new(120, 80);
        for (x, y, px) in img.enumerate_pixels_mut() {
            let r = ((x * 255) / 120) as u8;
            let g = ((y * 255) / 80) as u8;
            *px = image::Rgb([r, g, r ^ g]);
        }
        let mut png_large = Vec::new();
        DynamicImage::ImageRgb8(img.clone())
            .write_to(&mut Cursor::new(&mut png_large), ImageFormat::Png)
            .ok();
        let mut png_small = Vec::new();
        DynamicImage::ImageRgb8(img)
            .resize(60, 40, image::imageops::FilterType::Lanczos3)
            .write_to(&mut Cursor::new(&mut png_small), ImageFormat::Png)
            .ok();

        let h1 = compute_dhash(&png_large)
            .map(|r| r.dhash_hex)
            .unwrap_or_default();
        let h2 = compute_dhash(&png_small)
            .map(|r| r.dhash_hex)
            .unwrap_or_default();
        assert_eq!(h1.len(), 16);
        assert!(hamming_distance_hex(&h1, &h2).unwrap_or(64) <= 4);
    }
}

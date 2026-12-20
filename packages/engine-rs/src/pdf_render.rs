use krilla::color::rgb;
use krilla::geom::{PathBuilder, Point};
use krilla::page::PageSettings;
use krilla::paint::Fill;
use krilla::surface::Surface;
use krilla::text::Font;
use krilla::{Data, Document};
use serde::Deserialize;
use thiserror::Error;

const FONT_REGULAR: &[u8] = include_bytes!("../assets/fonts/Carlito-Regular.ttf");
const FONT_BOLD: &[u8] = include_bytes!("../assets/fonts/Carlito-Bold.ttf");

const PAGE_W: f32 = 595.28; // A4 pt
const PAGE_H: f32 = 841.89;
const MARGIN_X: f32 = 34.0;
const MARGIN_TOP: f32 = 36.0;
const MARGIN_BOTTOM: f32 = 38.0;
const CONTENT_W: f32 = PAGE_W - MARGIN_X * 2.0;

#[derive(Debug, Error)]
pub enum PdfRenderError {
    #[error("Invalid PDF document JSON: {0}")]
    InvalidJson(#[from] serde_json::Error),
    #[error("Failed to load embedded font: {0}")]
    FontLoad(String),
    #[error("PDF serialization failed")]
    SerializeFailed,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PdfDocInput {
    Invoice(Box<InvoicePdfDoc>),
    AuditIndex(Box<AuditIndexPdfDoc>),
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InvoicePdfDoc {
    pub title: String,
    #[serde(default)]
    pub subtitle: Option<String>,
    pub template_code: String,
    pub symbol: String,
    pub invoice_number: String,
    pub issued_date: String,
    #[serde(default)]
    pub mccqt: Option<String>,
    pub seller_name: String,
    #[serde(default)]
    pub seller_tax_code: Option<String>,
    #[serde(default)]
    pub seller_address: Option<String>,
    pub buyer_name: String,
    #[serde(default)]
    pub buyer_tax_code: Option<String>,
    #[serde(default)]
    pub buyer_address: Option<String>,
    #[serde(default)]
    pub payment_method: Option<String>,
    #[serde(default)]
    pub currency_code: Option<String>,
    #[serde(default)]
    pub exchange_rate: Option<String>,
    #[serde(default)]
    pub items: Vec<InvoicePdfItem>,
    #[serde(default)]
    pub vat_breakdown: Vec<InvoicePdfVatRow>,
    pub total_before_vat: String,
    #[serde(default)]
    pub total_discount: Option<String>,
    pub total_vat: String,
    pub total_payable: String,
    #[serde(default)]
    pub total_in_words: Option<String>,
    #[serde(default)]
    pub signature_status: Option<String>,
    #[serde(default)]
    pub signature_detail: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InvoicePdfItem {
    pub index: String,
    pub name: String,
    #[serde(default)]
    pub unit: Option<String>,
    #[serde(default)]
    pub quantity: Option<String>,
    #[serde(default)]
    pub unit_price: Option<String>,
    pub pre_tax_amount: String,
    #[serde(default)]
    pub vat_rate: Option<String>,
    #[serde(default)]
    pub vat_amount: Option<String>,
    pub total_amount: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InvoicePdfVatRow {
    pub vat_rate: String,
    pub taxable_amount: String,
    pub vat_amount: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditIndexPdfDoc {
    pub title: String,
    pub workspace_name: String,
    pub workspace_tax_code: String,
    pub period_label: String,
    pub generated_at: String,
    pub summary_lines: Vec<String>,
    #[serde(default)]
    pub entries: Vec<AuditIndexPdfEntry>,
    #[serde(default)]
    pub footer_note: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditIndexPdfEntry {
    pub index: String,
    pub date: String,
    pub invoice_no: String,
    pub partner: String,
    pub tax_code: String,
    pub total_vnd: String,
    pub status: String,
}

fn fill_rect(surface: &mut Surface<'_>, x: f32, y: f32, w: f32, h: f32, color: (u8, u8, u8)) {
    let Some(rect) = krilla::geom::Rect::from_xywh(x, y, w, h) else {
        return;
    };
    let mut pb = PathBuilder::new();
    pb.push_rect(rect);
    if let Some(path) = pb.finish() {
        surface.set_fill(Some(Fill {
            paint: rgb::Color::new(color.0, color.1, color.2).into(),
            opacity: krilla::num::NormalizedF32::ONE,
            rule: Default::default(),
        }));
        surface.draw_path(&path);
    }
}

fn stroke_line(
    surface: &mut Surface<'_>,
    x1: f32,
    y1: f32,
    x2: f32,
    y2: f32,
    width: f32,
    color: (u8, u8, u8),
) {
    let mut pb = PathBuilder::new();
    pb.move_to(x1, y1);
    pb.line_to(x2, y2);
    if let Some(path) = pb.finish() {
        surface.set_fill(None);
        surface.set_stroke(Some(krilla::paint::Stroke {
            paint: rgb::Color::new(color.0, color.1, color.2).into(),
            width,
            ..Default::default()
        }));
        surface.draw_path(&path);
        surface.set_stroke(None);
    }
}

fn draw_text(
    surface: &mut Surface<'_>,
    font: Font,
    size: f32,
    x: f32,
    y: f32,
    text: &str,
    color: (u8, u8, u8),
) {
    if text.is_empty() {
        return;
    }
    surface.set_fill(Some(Fill {
        paint: rgb::Color::new(color.0, color.1, color.2).into(),
        opacity: krilla::num::NormalizedF32::ONE,
        rule: Default::default(),
    }));
    surface.draw_text(
        Point::from_xy(x, y),
        font,
        size,
        text,
        false,
        krilla::text::TextDirection::Auto,
    );
}

fn estimate_char_width(ch: char, size: f32, bold: bool) -> f32 {
    let base = match ch {
        'i' | 'l' | 'I' | '.' | ',' | ':' | ';' | '!' | ' ' | 'j' | 't' | 'f' => 0.28,
        'm' | 'w' | 'M' | 'W' | 'Đ' => 0.72,
        '0'..='9' => 0.50,
        c if c.is_uppercase() => 0.58,
        _ => 0.46,
    };
    let weight = if bold { 1.06 } else { 1.0 };
    base * size * weight
}

fn wrap_text(text: &str, max_width: f32, size: f32, bold: bool) -> Vec<String> {
    if text.is_empty() {
        return vec![String::new()];
    }
    let mut lines = Vec::new();
    for raw_line in text.split('\n') {
        let mut current = String::new();
        let mut cur_w = 0.0_f32;
        for word in raw_line.split_whitespace() {
            let word_w: f32 = word
                .chars()
                .map(|c| estimate_char_width(c, size, bold))
                .sum();
            let space_w = if current.is_empty() {
                0.0
            } else {
                estimate_char_width(' ', size, bold)
            };
            if !current.is_empty() && cur_w + space_w + word_w > max_width {
                lines.push(std::mem::take(&mut current));
                cur_w = 0.0;
            }
            if !current.is_empty() {
                current.push(' ');
                cur_w += space_w;
            }
            current.push_str(word);
            cur_w += word_w;
        }
        if !current.is_empty() {
            lines.push(current);
        } else if lines.is_empty() {
            lines.push(String::new());
        }
    }
    lines
}

fn draw_rect_safe(surface: &mut Surface<'_>, x: f32, y: f32, w: f32, h: f32, color: (u8, u8, u8)) {
    if w <= 0.0 || h <= 0.0 {
        return;
    }
    fill_rect(surface, x, y, w, h, color);
}

fn load_fonts() -> Result<(Font, Font), PdfRenderError> {
    let regular = Font::new(Data::from(FONT_REGULAR), 0)
        .ok_or_else(|| PdfRenderError::FontLoad("Carlito-Regular.ttf".to_string()))?;
    let bold = Font::new(Data::from(FONT_BOLD), 0)
        .ok_or_else(|| PdfRenderError::FontLoad("Carlito-Bold.ttf".to_string()))?;
    Ok((regular, bold))
}

fn page_settings() -> PageSettings {
    PageSettings::from_wh(PAGE_W, PAGE_H).unwrap_or_default()
}

fn render_invoice(doc: &InvoicePdfDoc) -> Result<Vec<u8>, PdfRenderError> {
    let (font_reg, font_bold) = load_fonts()?;
    let mut pdf = Document::new();
    let cols: [f32; 9] = [24.0, 173.28, 34.0, 34.0, 56.0, 62.0, 30.0, 54.0, 60.0];
    let headers = [
        "STT",
        "Tên hàng hóa, dịch vụ",
        "ĐVT",
        "SL",
        "Đơn giá",
        "Trước thuế",
        "TS",
        "GTGT",
        "Tổng cộng",
    ];

    let draw_table_header = |s: &mut Surface<'_>, top_y: f32| {
        draw_rect_safe(s, MARGIN_X, top_y, CONTENT_W, 20.0, (226, 232, 240));
        let mut cx = MARGIN_X;
        for (i, h) in headers.iter().enumerate() {
            draw_text(
                s,
                font_bold.clone(),
                7.6,
                cx + 3.0,
                top_y + 13.0,
                h,
                (15, 23, 42),
            );
            cx += cols[i];
        }
    };

    let draw_invoice_totals = |s: &mut Surface<'_>, mut y: f32| {
        y += 14.0;
        let box_x = MARGIN_X + CONTENT_W - 245.0;
        draw_rect_safe(s, box_x, y, 245.0, 62.0, (241, 245, 249));
        draw_text(
            s,
            font_reg.clone(),
            8.5,
            box_x + 10.0,
            y + 13.0,
            "Tổng tiền trước thuế:",
            (51, 65, 85),
        );
        draw_text(
            s,
            font_bold.clone(),
            8.5,
            box_x + 145.0,
            y + 13.0,
            &doc.total_before_vat,
            (15, 23, 42),
        );
        if let Some(ref disc) = doc.total_discount {
            if !disc.is_empty() && disc != "0" && disc != "0 đ" {
                draw_text(
                    s,
                    font_reg.clone(),
                    7.3,
                    box_x + 10.0,
                    y + 22.0,
                    &format!("Chiết khấu: {disc}"),
                    (100, 116, 139),
                );
            }
        }
        draw_text(
            s,
            font_reg.clone(),
            8.5,
            box_x + 10.0,
            y + 32.0,
            "Tổng tiền thuế GTGT:",
            (51, 65, 85),
        );
        draw_text(
            s,
            font_bold.clone(),
            8.5,
            box_x + 145.0,
            y + 32.0,
            &doc.total_vat,
            (15, 23, 42),
        );
        stroke_line(
            s,
            box_x + 8.0,
            y + 38.0,
            box_x + 237.0,
            y + 38.0,
            0.5,
            (148, 163, 184),
        );
        draw_text(
            s,
            font_bold.clone(),
            9.5,
            box_x + 10.0,
            y + 53.0,
            "Tổng thanh toán:",
            (16, 128, 88),
        );
        draw_text(
            s,
            font_bold.clone(),
            9.5,
            box_x + 145.0,
            y + 53.0,
            &doc.total_payable,
            (15, 23, 42),
        );

        let sig_status = doc
            .signature_status
            .as_deref()
            .unwrap_or("Chưa xác minh chữ ký số");
        draw_rect_safe(s, MARGIN_X, y, 265.0, 62.0, (236, 253, 245));
        draw_text(
            s,
            font_bold.clone(),
            8.5,
            MARGIN_X + 10.0,
            y + 16.0,
            "TRẠNG THÁI CHỮ KÝ SỐ",
            (16, 128, 88),
        );
        draw_text(
            s,
            font_bold.clone(),
            8.5,
            MARGIN_X + 10.0,
            y + 31.0,
            sig_status,
            (15, 23, 42),
        );
        if let Some(ref det) = doc.signature_detail {
            for (i, ln) in wrap_text(det, 245.0, 7.6, false)
                .into_iter()
                .take(2)
                .enumerate()
            {
                draw_text(
                    s,
                    font_reg.clone(),
                    7.6,
                    MARGIN_X + 10.0,
                    y + 43.0 + i as f32 * 9.5,
                    &ln,
                    (51, 65, 85),
                );
            }
        }
        y += 74.0;
        if let Some(ref words) = doc.total_in_words {
            for ln in wrap_text(
                &format!("Số tiền viết bằng chữ: {words}"),
                CONTENT_W,
                8.6,
                true,
            ) {
                draw_text(s, font_bold.clone(), 8.6, MARGIN_X, y, &ln, (51, 65, 85));
                y += 11.5;
            }
        }
        if !doc.vat_breakdown.is_empty() {
            y += 6.0;
            let summary = doc
                .vat_breakdown
                .iter()
                .map(|v| {
                    format!(
                        "Thuế {}: {} (GTGT {})",
                        v.vat_rate, v.taxable_amount, v.vat_amount
                    )
                })
                .collect::<Vec<_>>()
                .join("  |  ");
            for ln in wrap_text(
                &format!("Chi tiết thuế suất: {summary}"),
                CONTENT_W,
                7.8,
                false,
            ) {
                draw_text(s, font_reg.clone(), 7.8, MARGIN_X, y, &ln, (71, 85, 105));
                y += 10.0;
            }
        }
    };

    let mut row_idx = 0usize;
    let mut is_first_page = true;
    let mut totals_drawn = false;

    while !totals_drawn {
        let mut page = pdf.start_page_with(page_settings());
        {
            // Keep a SINGLE Surface per krilla Page so earlier content is never overwritten.
            let mut s = page.surface();
            let mut y = MARGIN_TOP;

            if is_first_page {
                is_first_page = false;
                draw_rect_safe(&mut s, MARGIN_X, y, CONTENT_W, 4.0, (16, 128, 88));
                y += 22.0;

                draw_text(
                    &mut s,
                    font_bold.clone(),
                    16.0,
                    MARGIN_X,
                    y,
                    &doc.title,
                    (15, 23, 42),
                );
                y += 14.0;
                if let Some(ref sub) = doc.subtitle {
                    draw_text(
                        &mut s,
                        font_reg.clone(),
                        9.0,
                        MARGIN_X,
                        y,
                        sub,
                        (71, 85, 105),
                    );
                    y += 12.0;
                }

                draw_rect_safe(&mut s, MARGIN_X, y, CONTENT_W, 38.0, (241, 245, 249));
                let meta_y1 = y + 14.0;
                let meta_y2 = y + 29.0;
                draw_text(
                    &mut s,
                    font_bold.clone(),
                    8.5,
                    MARGIN_X + 10.0,
                    meta_y1,
                    &format!(
                        "Mẫu số: {}  |  Ký hiệu: {}  |  Số HĐ: {}",
                        doc.template_code, doc.symbol, doc.invoice_number
                    ),
                    (15, 23, 42),
                );
                draw_text(
                    &mut s,
                    font_reg.clone(),
                    8.5,
                    MARGIN_X + 320.0,
                    meta_y1,
                    &format!("Ngày lập: {}", doc.issued_date),
                    (51, 65, 85),
                );
                let mccqt_str = doc.mccqt.as_deref().unwrap_or("Không có / Chưa cấp mã");
                draw_text(
                    &mut s,
                    font_reg.clone(),
                    8.0,
                    MARGIN_X + 10.0,
                    meta_y2,
                    &format!("Mã CQT: {mccqt_str}"),
                    (71, 85, 105),
                );
                let cur = doc.currency_code.as_deref().unwrap_or("VND");
                let fx = doc.exchange_rate.as_deref().unwrap_or("1");
                draw_text(
                    &mut s,
                    font_reg.clone(),
                    8.0,
                    MARGIN_X + 320.0,
                    meta_y2,
                    &format!("Tiền tệ: {cur} (TG: {fx})"),
                    (71, 85, 105),
                );
                y += 50.0;

                draw_text(
                    &mut s,
                    font_bold.clone(),
                    9.0,
                    MARGIN_X,
                    y,
                    "ĐƠN VỊ BÁN HÀNG",
                    (16, 128, 88),
                );
                y += 12.0;
                draw_text(
                    &mut s,
                    font_bold.clone(),
                    9.5,
                    MARGIN_X,
                    y,
                    &doc.seller_name,
                    (15, 23, 42),
                );
                y += 11.5;
                if let Some(ref mst) = doc.seller_tax_code {
                    draw_text(
                        &mut s,
                        font_reg.clone(),
                        8.5,
                        MARGIN_X,
                        y,
                        &format!("MST: {mst}"),
                        (51, 65, 85),
                    );
                    y += 11.0;
                }
                if let Some(ref addr) = doc.seller_address {
                    for ln in wrap_text(&format!("Địa chỉ: {addr}"), CONTENT_W, 8.2, false) {
                        draw_text(
                            &mut s,
                            font_reg.clone(),
                            8.2,
                            MARGIN_X,
                            y,
                            &ln,
                            (71, 85, 105),
                        );
                        y += 10.5;
                    }
                }
                y += 6.0;
                stroke_line(
                    &mut s,
                    MARGIN_X,
                    y,
                    MARGIN_X + CONTENT_W,
                    y,
                    0.5,
                    (203, 213, 225),
                );
                y += 12.0;

                draw_text(
                    &mut s,
                    font_bold.clone(),
                    9.0,
                    MARGIN_X,
                    y,
                    "NGƯỜI MUA HÀNG",
                    (16, 128, 88),
                );
                y += 12.0;
                draw_text(
                    &mut s,
                    font_bold.clone(),
                    9.5,
                    MARGIN_X,
                    y,
                    &doc.buyer_name,
                    (15, 23, 42),
                );
                y += 11.5;
                if let Some(ref mst) = doc.buyer_tax_code {
                    draw_text(
                        &mut s,
                        font_reg.clone(),
                        8.5,
                        MARGIN_X,
                        y,
                        &format!("MST: {mst}"),
                        (51, 65, 85),
                    );
                    y += 11.0;
                }
                if let Some(ref addr) = doc.buyer_address {
                    for ln in wrap_text(&format!("Địa chỉ: {addr}"), CONTENT_W, 8.2, false) {
                        draw_text(
                            &mut s,
                            font_reg.clone(),
                            8.2,
                            MARGIN_X,
                            y,
                            &ln,
                            (71, 85, 105),
                        );
                        y += 10.5;
                    }
                }
                if let Some(ref pm) = doc.payment_method {
                    draw_text(
                        &mut s,
                        font_reg.clone(),
                        8.2,
                        MARGIN_X,
                        y,
                        &format!("Hình thức TT: {pm}"),
                        (71, 85, 105),
                    );
                    y += 10.5;
                }
                y += 10.0;
                draw_table_header(&mut s, y);
                y += 20.0;
            } else if row_idx < doc.items.len() {
                draw_table_header(&mut s, y);
                y += 20.0;
            }

            while row_idx < doc.items.len() {
                let item = &doc.items[row_idx];
                let name_lines = wrap_text(&item.name, cols[1] - 6.0, 7.6, false);
                let row_h = (name_lines.len() as f32 * 10.0 + 7.0).max(18.0);
                if y + row_h > PAGE_H - MARGIN_BOTTOM - 90.0 && y > MARGIN_TOP + 24.0 {
                    break;
                }
                if row_idx % 2 == 1 {
                    draw_rect_safe(&mut s, MARGIN_X, y, CONTENT_W, row_h, (248, 250, 252));
                }
                let mut cx = MARGIN_X;
                draw_text(
                    &mut s,
                    font_reg.clone(),
                    7.6,
                    cx + 3.0,
                    y + 11.5,
                    &item.index,
                    (15, 23, 42),
                );
                cx += cols[0];
                for (li, ln) in name_lines.iter().enumerate() {
                    draw_text(
                        &mut s,
                        font_reg.clone(),
                        7.6,
                        cx + 3.0,
                        y + 11.5 + li as f32 * 10.0,
                        ln,
                        (15, 23, 42),
                    );
                }
                cx += cols[1];
                draw_text(
                    &mut s,
                    font_reg.clone(),
                    7.4,
                    cx + 3.0,
                    y + 11.5,
                    item.unit.as_deref().unwrap_or(""),
                    (51, 65, 85),
                );
                cx += cols[2];
                draw_text(
                    &mut s,
                    font_reg.clone(),
                    7.4,
                    cx + 3.0,
                    y + 11.5,
                    item.quantity.as_deref().unwrap_or(""),
                    (51, 65, 85),
                );
                cx += cols[3];
                draw_text(
                    &mut s,
                    font_reg.clone(),
                    7.4,
                    cx + 3.0,
                    y + 11.5,
                    item.unit_price.as_deref().unwrap_or(""),
                    (51, 65, 85),
                );
                cx += cols[4];
                draw_text(
                    &mut s,
                    font_reg.clone(),
                    7.5,
                    cx + 3.0,
                    y + 11.5,
                    &item.pre_tax_amount,
                    (15, 23, 42),
                );
                cx += cols[5];
                draw_text(
                    &mut s,
                    font_reg.clone(),
                    7.4,
                    cx + 3.0,
                    y + 11.5,
                    item.vat_rate.as_deref().unwrap_or(""),
                    (51, 65, 85),
                );
                cx += cols[6];
                draw_text(
                    &mut s,
                    font_reg.clone(),
                    7.4,
                    cx + 3.0,
                    y + 11.5,
                    item.vat_amount.as_deref().unwrap_or("0"),
                    (51, 65, 85),
                );
                cx += cols[7];
                draw_text(
                    &mut s,
                    font_bold.clone(),
                    7.5,
                    cx + 3.0,
                    y + 11.5,
                    &item.total_amount,
                    (15, 23, 42),
                );
                y += row_h;
                stroke_line(
                    &mut s,
                    MARGIN_X,
                    y,
                    MARGIN_X + CONTENT_W,
                    y,
                    0.35,
                    (226, 232, 240),
                );
                row_idx += 1;
            }

            if row_idx >= doc.items.len() && y + 110.0 <= PAGE_H - MARGIN_BOTTOM {
                draw_invoice_totals(&mut s, y);
                totals_drawn = true;
            }
            s.finish();
        }
        page.finish();
    }

    pdf.finish().map_err(|_| PdfRenderError::SerializeFailed)
}

fn render_audit_index(doc: &AuditIndexPdfDoc) -> Result<Vec<u8>, PdfRenderError> {
    let (font_reg, font_bold) = load_fonts()?;
    let mut pdf = Document::new();
    let cols: [f32; 7] = [26.0, 56.0, 62.0, 152.28, 72.0, 76.0, 83.0];
    let headers = [
        "STT",
        "Ngày",
        "Số HĐ",
        "Đối tác",
        "MST",
        "Tổng tiền (đ)",
        "Trạng thái",
    ];
    let draw_header = |s: &mut Surface<'_>, top_y: f32| {
        draw_rect_safe(s, MARGIN_X, top_y, CONTENT_W, 19.0, (226, 232, 240));
        let mut cx = MARGIN_X;
        for (i, h) in headers.iter().enumerate() {
            draw_text(
                s,
                font_bold.clone(),
                7.6,
                cx + 3.0,
                top_y + 12.5,
                h,
                (15, 23, 42),
            );
            cx += cols[i];
        }
    };

    let mut idx = 0usize;
    let mut is_first_page = true;
    let mut done = false;

    while !done {
        let mut page = pdf.start_page_with(page_settings());
        {
            // Keep a SINGLE Surface per krilla Page so earlier content is never overwritten.
            let mut s = page.surface();
            let mut y = MARGIN_TOP;

            if is_first_page {
                is_first_page = false;
                draw_rect_safe(&mut s, MARGIN_X, y, CONTENT_W, 4.0, (16, 128, 88));
                y += 22.0;
                draw_text(
                    &mut s,
                    font_bold.clone(),
                    16.0,
                    MARGIN_X,
                    y,
                    &doc.title,
                    (15, 23, 42),
                );
                y += 16.0;
                draw_text(
                    &mut s,
                    font_bold.clone(),
                    9.5,
                    MARGIN_X,
                    y,
                    &format!("{} — MST: {}", doc.workspace_name, doc.workspace_tax_code),
                    (16, 128, 88),
                );
                y += 13.0;
                draw_text(
                    &mut s,
                    font_reg.clone(),
                    8.5,
                    MARGIN_X,
                    y,
                    &format!(
                        "Kỳ hồ sơ: {}  |  Ngày lập: {}",
                        doc.period_label, doc.generated_at
                    ),
                    (71, 85, 105),
                );
                y += 16.0;

                let box_h = (doc.summary_lines.len() as f32 * 12.5 + 14.0).max(34.0);
                draw_rect_safe(&mut s, MARGIN_X, y, CONTENT_W, box_h, (241, 245, 249));
                for (i, line) in doc.summary_lines.iter().enumerate() {
                    draw_text(
                        &mut s,
                        font_reg.clone(),
                        8.5,
                        MARGIN_X + 10.0,
                        y + 16.0 + i as f32 * 12.5,
                        line,
                        (15, 23, 42),
                    );
                }
                y += box_h + 16.0;
                draw_header(&mut s, y);
                y += 19.0;
            } else if idx < doc.entries.len() {
                draw_header(&mut s, y);
                y += 19.0;
            }

            while idx < doc.entries.len() {
                let e = &doc.entries[idx];
                let partner_lines = wrap_text(&e.partner, cols[3] - 6.0, 7.4, false);
                let row_h = (partner_lines.len().min(2) as f32 * 9.5 + 7.0).max(17.0);
                if y + row_h > PAGE_H - MARGIN_BOTTOM - 24.0 && y > MARGIN_TOP + 24.0 {
                    break;
                }
                if idx % 2 == 1 {
                    draw_rect_safe(&mut s, MARGIN_X, y, CONTENT_W, row_h, (248, 250, 252));
                }
                let mut cx = MARGIN_X;
                draw_text(
                    &mut s,
                    font_reg.clone(),
                    7.4,
                    cx + 3.0,
                    y + 11.0,
                    &e.index,
                    (15, 23, 42),
                );
                cx += cols[0];
                draw_text(
                    &mut s,
                    font_reg.clone(),
                    7.3,
                    cx + 3.0,
                    y + 11.0,
                    &e.date,
                    (51, 65, 85),
                );
                cx += cols[1];
                draw_text(
                    &mut s,
                    font_reg.clone(),
                    7.3,
                    cx + 3.0,
                    y + 11.0,
                    &e.invoice_no,
                    (15, 23, 42),
                );
                cx += cols[2];
                for (li, ln) in partner_lines.iter().take(2).enumerate() {
                    draw_text(
                        &mut s,
                        font_reg.clone(),
                        7.4,
                        cx + 3.0,
                        y + 11.0 + li as f32 * 9.5,
                        ln,
                        (15, 23, 42),
                    );
                }
                cx += cols[3];
                draw_text(
                    &mut s,
                    font_reg.clone(),
                    7.3,
                    cx + 3.0,
                    y + 11.0,
                    &e.tax_code,
                    (51, 65, 85),
                );
                cx += cols[4];
                draw_text(
                    &mut s,
                    font_bold.clone(),
                    7.4,
                    cx + 3.0,
                    y + 11.0,
                    &e.total_vnd,
                    (15, 23, 42),
                );
                cx += cols[5];
                draw_text(
                    &mut s,
                    font_reg.clone(),
                    7.2,
                    cx + 3.0,
                    y + 11.0,
                    &e.status,
                    (51, 65, 85),
                );
                y += row_h;
                stroke_line(
                    &mut s,
                    MARGIN_X,
                    y,
                    MARGIN_X + CONTENT_W,
                    y,
                    0.35,
                    (226, 232, 240),
                );
                idx += 1;
            }

            if idx >= doc.entries.len() {
                if let Some(ref note) = doc.footer_note {
                    if y + 24.0 <= PAGE_H - MARGIN_BOTTOM {
                        y += 14.0;
                        draw_text(
                            &mut s,
                            font_reg.clone(),
                            7.6,
                            MARGIN_X,
                            y,
                            note,
                            (100, 116, 139),
                        );
                        done = true;
                    }
                } else {
                    done = true;
                }
            }
            s.finish();
        }
        page.finish();
    }

    pdf.finish().map_err(|_| PdfRenderError::SerializeFailed)
}

pub fn render_pdf_from_json(doc_json: &str) -> Result<Vec<u8>, PdfRenderError> {
    let parsed: PdfDocInput = serde_json::from_str(doc_json)?;
    match parsed {
        PdfDocInput::Invoice(inv) => render_invoice(&inv),
        PdfDocInput::AuditIndex(idx) => render_audit_index(&idx),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_vietnamese_invoice_pdf() {
        let doc = serde_json::json!({
            "kind": "invoice",
            "title": "HÓA ĐƠN GIÁ TRỊ GIA TĂNG",
            "templateCode": "1",
            "symbol": "C26TAA",
            "invoiceNumber": "00000123",
            "issuedDate": "2026-12-20",
            "sellerName": "Công ty TNHH Giải pháp Công nghệ Việt",
            "sellerTaxCode": "0312345678",
            "buyerName": "Công ty Cổ phần Đầu tư Thương mại",
            "totalBeforeVat": "10.000.000 đ",
            "totalVat": "800.000 đ",
            "totalPayable": "10.800.000 đ",
            "items": [{
                "index": "1",
                "name": "Dịch vụ triển khai phần mềm kế toán T-Tax",
                "preTaxAmount": "10.000.000",
                "vatRate": "8%",
                "vatAmount": "800.000",
                "totalAmount": "10.800.000"
            }]
        });
        let bytes = render_pdf_from_json(&doc.to_string()).unwrap_or_default();
        assert!(bytes.starts_with(b"%PDF-"));
        assert!(bytes.len() > 2000);
    }
}

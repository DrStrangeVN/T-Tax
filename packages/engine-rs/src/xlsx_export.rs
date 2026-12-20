use rust_xlsxwriter::{Color, Format, FormatAlign, FormatBorder, Formula, Workbook};
use serde::Deserialize;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum XlsxExportError {
    #[error("Invalid workbook JSON: {0}")]
    InvalidJson(#[from] serde_json::Error),
    #[error("XLSX write error: {0}")]
    Write(#[from] rust_xlsxwriter::XlsxError),
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkbookSpec {
    pub sheets: Vec<SheetSpec>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SheetSpec {
    pub name: String,
    #[serde(default)]
    pub column_widths: Vec<f64>,
    #[serde(default)]
    pub merges: Vec<MergeSpec>,
    #[serde(default)]
    pub rows: Vec<RowSpec>,
    #[serde(default)]
    pub freeze_row: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeSpec {
    pub first_row: u32,
    pub first_col: u16,
    pub last_row: u32,
    pub last_col: u16,
    pub value: String,
    #[serde(default)]
    pub style: CellStyle,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RowSpec {
    #[serde(default)]
    pub height: Option<f64>,
    pub cells: Vec<CellSpec>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CellSpec {
    #[serde(default)]
    pub kind: CellKind,
    #[serde(default)]
    pub value_str: Option<String>,
    #[serde(default)]
    pub value_num: Option<f64>,
    #[serde(default)]
    pub style: CellStyle,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CellKind {
    #[default]
    Text,
    Number,
    Formula,
    Blank,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CellStyle {
    #[serde(default)]
    pub bold: bool,
    #[serde(default)]
    pub italic: bool,
    #[serde(default)]
    pub font_size: Option<f64>,
    #[serde(default)]
    pub num_fmt: Option<String>,
    #[serde(default)]
    pub align: Option<String>,
    #[serde(default)]
    pub valign: Option<String>,
    #[serde(default)]
    pub wrap_text: bool,
    #[serde(default)]
    pub bg_hex: Option<u32>,
    #[serde(default)]
    pub fg_hex: Option<u32>,
    #[serde(default)]
    pub border_thin: bool,
}

fn build_format(style: &CellStyle, default_num_fmt: Option<&str>) -> Format {
    let mut fmt = Format::new().set_font_name("Arial");
    if style.bold {
        fmt = fmt.set_bold();
    }
    if style.italic {
        fmt = fmt.set_italic();
    }
    if let Some(sz) = style.font_size {
        if sz > 0.0 {
            fmt = fmt.set_font_size(sz);
        }
    }
    if let Some(ref nf) = style.num_fmt {
        fmt = fmt.set_num_format(nf);
    } else if let Some(nf) = default_num_fmt {
        fmt = fmt.set_num_format(nf);
    }
    match style.align.as_deref() {
        Some("center") => fmt = fmt.set_align(FormatAlign::Center),
        Some("right") => fmt = fmt.set_align(FormatAlign::Right),
        Some("left") => fmt = fmt.set_align(FormatAlign::Left),
        _ => {}
    }
    match style.valign.as_deref() {
        Some("middle") | Some("vcenter") => fmt = fmt.set_align(FormatAlign::VerticalCenter),
        Some("top") => fmt = fmt.set_align(FormatAlign::Top),
        Some("bottom") => fmt = fmt.set_align(FormatAlign::Bottom),
        _ => {}
    }
    if style.wrap_text {
        fmt = fmt.set_text_wrap();
    }
    if let Some(bg) = style.bg_hex {
        fmt = fmt.set_background_color(Color::RGB(bg));
    }
    if let Some(fg) = style.fg_hex {
        fmt = fmt.set_font_color(Color::RGB(fg));
    }
    if style.border_thin {
        fmt = fmt.set_border(FormatBorder::Thin);
    }
    fmt
}

fn sanitize_sheet_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| match c {
            '\\' | '/' | '?' | '*' | '[' | ']' | ':' => ' ',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "Sheet1".to_string()
    } else {
        trimmed.chars().take(31).collect()
    }
}

pub fn build_xlsx_from_json(spec_json: &str) -> Result<Vec<u8>, XlsxExportError> {
    let spec: WorkbookSpec = serde_json::from_str(spec_json)?;
    let mut wb = Workbook::new();

    for sheet_spec in &spec.sheets {
        let ws = wb.add_worksheet();
        ws.set_name(sanitize_sheet_name(&sheet_spec.name))?;

        for (col_idx, width) in sheet_spec.column_widths.iter().enumerate() {
            if *width > 0.0 {
                ws.set_column_width(col_idx as u16, *width)?;
            }
        }

        if let Some(fr) = sheet_spec.freeze_row {
            ws.set_freeze_panes(fr, 0)?;
        }

        for (row_idx, row_spec) in sheet_spec.rows.iter().enumerate() {
            let r = row_idx as u32;
            if let Some(h) = row_spec.height {
                if h > 0.0 {
                    ws.set_row_height(r, h)?;
                }
            }
            for (col_idx, cell) in row_spec.cells.iter().enumerate() {
                let c = col_idx as u16;
                match cell.kind {
                    CellKind::Text => {
                        let fmt = build_format(&cell.style, None);
                        ws.write_string_with_format(
                            r,
                            c,
                            cell.value_str.as_deref().unwrap_or(""),
                            &fmt,
                        )?;
                    }
                    CellKind::Number => {
                        let fmt = build_format(&cell.style, Some("#,##0"));
                        let v = cell.value_num.unwrap_or(0.0);
                        ws.write_number_with_format(
                            r,
                            c,
                            if v.is_finite() { v } else { 0.0 },
                            &fmt,
                        )?;
                    }
                    CellKind::Formula => {
                        let fmt = build_format(&cell.style, Some("#,##0"));
                        let f = cell.value_str.as_deref().unwrap_or("0");
                        ws.write_formula_with_format(r, c, Formula::new(f), &fmt)?;
                    }
                    CellKind::Blank => {
                        let fmt = build_format(&cell.style, None);
                        ws.write_blank(r, c, &fmt)?;
                    }
                }
            }
        }

        for merge in &sheet_spec.merges {
            let fmt = build_format(&merge.style, None);
            if merge.first_row == merge.last_row && merge.first_col == merge.last_col {
                ws.write_string_with_format(merge.first_row, merge.first_col, &merge.value, &fmt)?;
            } else {
                ws.merge_range(
                    merge.first_row,
                    merge.first_col,
                    merge.last_row,
                    merge.last_col,
                    &merge.value,
                    &fmt,
                )?;
            }
        }
    }

    Ok(wb.save_to_buffer()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_valid_xlsx_buffer() {
        let spec = serde_json::json!({
            "sheets": [{
                "name": "Bang ke Mua vao",
                "columnWidths": [16, 20],
                "rows": [
                    { "cells": [
                        { "kind": "text", "valueStr": "0312345678", "style": { "numFmt": "@" } },
                        { "kind": "number", "valueNum": 12500000, "style": { "numFmt": "#,##0" } }
                    ]}
                ]
            }]
        });
        let bytes = build_xlsx_from_json(&spec.to_string()).unwrap_or_default();
        assert!(bytes.len() > 1000);
        // ZIP signature PK\x03\x04
        assert_eq!(&bytes[..2], b"PK");
    }
}

use quick_xml::events::Event;
use quick_xml::Reader;
use rayon::prelude::*;
use serde::Serialize;

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ParsedParty {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tax_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub address: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phone: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bank_account: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bank_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub contact_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub buyer_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub citizen_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub budget_unit_code: Option<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ParsedLineItem {
    pub index: i64,
    pub nature: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quantity: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit_price: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub discount_rate: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub discount_amount: Option<f64>,
    pub pre_tax_amount: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vat_rate: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vat_amount: Option<f64>,
    pub amount: f64,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ParsedVatBreakdown {
    pub vat_rate: String,
    pub taxable_amount: f64,
    pub vat_amount: f64,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ParsedRelatedInvoice {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nature: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub template_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symbol: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub number: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issued_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ParsedInvoiceRs {
    pub template_code: String,
    pub symbol: String,
    pub invoice_number: String,
    pub issued_date: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invoice_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mccqt: Option<String>,
    pub currency_code: String,
    pub exchange_rate: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payment_method: Option<String>,
    pub seller: ParsedParty,
    pub buyer: ParsedParty,
    pub items: Vec<ParsedLineItem>,
    pub vat_breakdown: Vec<ParsedVatBreakdown>,
    pub total_before_vat: f64,
    pub total_discount: f64,
    pub total_vat: f64,
    pub total_payable: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_in_words: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub related_invoice: Option<ParsedRelatedInvoice>,
    pub arithmetic_valid: bool,
    pub arithmetic_diff: f64,
    pub has_signature: bool,
    pub signature_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchXmlParseOutcome {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parsed: Option<ParsedInvoiceRs>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn local_tag_name(raw: &str) -> String {
    match raw.rsplit_once(':') {
        Some((_, local)) => local.to_string(),
        None => raw.to_string(),
    }
}

fn clean_opt(s: String) -> Option<String> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn round_to(val: f64, precision: u32) -> f64 {
    if !val.is_finite() {
        return 0.0;
    }
    let factor = 10_f64.powi(precision as i32);
    let scaled = val * factor;
    // Match ROUND_HALF_UP for both positive and negative values
    let rounded = if scaled >= 0.0 {
        (scaled + 0.5).floor()
    } else {
        (scaled - 0.5).ceil()
    };
    rounded / factor
}

fn parse_number(raw: Option<&str>, precision: u32) -> f64 {
    let Some(s) = raw else { return 0.0 };
    let cleaned = s.replace(',', "").trim().to_string();
    if cleaned.is_empty() {
        return 0.0;
    }
    match cleaned.parse::<f64>() {
        Ok(v) if v.is_finite() => round_to(v, precision),
        _ => 0.0,
    }
}

fn parse_i64(raw: Option<&str>, fallback: i64) -> i64 {
    let Some(s) = raw else { return fallback };
    let cleaned = s.replace(',', "").trim().to_string();
    if cleaned.is_empty() {
        return fallback;
    }
    cleaned
        .parse::<i64>()
        .or_else(|_| cleaned.parse::<f64>().map(|v| v.round() as i64))
        .unwrap_or(fallback)
}

fn normalize_date(raw: &str) -> String {
    let t = raw.trim();
    if t.len() >= 10 && t.as_bytes()[4] == b'-' && t.as_bytes()[7] == b'-' {
        return t[..10].to_string();
    }
    if t.len() >= 10 && t.as_bytes()[2] == b'/' && t.as_bytes()[5] == b'/' {
        return format!("{}-{}-{}", &t[6..10], &t[3..5], &t[0..2]);
    }
    t.to_string()
}

fn has_forbidden_dtd_or_entity(xml: &str) -> bool {
    let upper = xml.to_ascii_uppercase();
    upper.contains("<!DOCTYPE") || upper.contains("<!ENTITY")
}

pub fn parse_single_tt78(raw_xml: &str) -> Result<ParsedInvoiceRs, String> {
    let cleaned = raw_xml.trim_start_matches('\u{feff}').trim();
    if !cleaned.starts_with('<') {
        return Err("Tệp không phải định dạng XML hợp lệ.".to_string());
    }
    if has_forbidden_dtd_or_entity(cleaned) {
        return Err("XML không hợp lệ hoặc chứa DTD/entity không được hỗ trợ.".to_string());
    }

    let mut reader = Reader::from_str(cleaned);
    reader.config_mut().trim_text(true);

    let mut stack: Vec<String> = Vec::with_capacity(16);
    let mut current_text = String::new();
    let mut buf = Vec::with_capacity(256);

    let mut out = ParsedInvoiceRs {
        currency_code: "VND".to_string(),
        exchange_rate: "1".to_string(),
        arithmetic_valid: true,
        ..Default::default()
    };

    let mut cur_item: Option<ParsedLineItem> = None;
    let mut cur_item_vat_raw: Option<String> = None;
    let mut cur_item_discount_raw: Option<String> = None;
    let mut cur_ltsuat: Option<ParsedVatBreakdown> = None;
    let mut cur_rel: Option<ParsedRelatedInvoice> = None;
    let mut found_ttchung = false;
    let mut found_ndhdon = false;
    let mut has_total_before_vat = false;
    let mut has_total_vat = false;
    let mut has_total_payable = false;
    let mut next_item_idx: i64 = 1;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name = local_tag_name(e.name().as_ref());
                current_text.clear();
                match name.as_str() {
                    "TTChung" => found_ttchung = true,
                    "NDHDon" => found_ndhdon = true,
                    "HHDVu" => {
                        cur_item = Some(ParsedLineItem {
                            index: next_item_idx,
                            nature: 1,
                            ..Default::default()
                        });
                        cur_item_vat_raw = None;
                        cur_item_discount_raw = None;
                        next_item_idx += 1;
                    }
                    "LTSuat" => {
                        cur_ltsuat = Some(ParsedVatBreakdown::default());
                    }
                    "TTHDLQuan" => {
                        cur_rel = Some(ParsedRelatedInvoice::default());
                    }
                    "Signature" => {
                        out.has_signature = true;
                        out.signature_count += 1;
                    }
                    _ => {}
                }
                stack.push(name);
            }
            Ok(Event::Empty(e)) => {
                let name = local_tag_name(e.name().as_ref());
                if name == "Signature" {
                    out.has_signature = true;
                    out.signature_count += 1;
                }
            }
            Ok(Event::Text(e)) => {
                current_text.push_str(e.as_ref());
            }
            Ok(Event::CData(e)) => {
                current_text.push_str(e.as_ref());
            }
            Ok(Event::GeneralRef(e)) => {
                if let Ok(Some(ch)) = e.resolve_char_ref() {
                    current_text.push(ch);
                } else {
                    match e.as_ref() {
                        "amp" => current_text.push('&'),
                        "lt" => current_text.push('<'),
                        "gt" => current_text.push('>'),
                        "quot" => current_text.push('"'),
                        "apos" => current_text.push('\''),
                        _ => {}
                    }
                }
            }
            Ok(Event::End(e)) => {
                let name = local_tag_name(e.name().as_ref());
                let val_opt = clean_opt(std::mem::take(&mut current_text));
                let parent = if stack.len() >= 2 {
                    stack[stack.len() - 2].as_str()
                } else {
                    ""
                };
                let precision = if out.currency_code.eq_ignore_ascii_case("VND") {
                    0
                } else {
                    2
                };

                if let Some(ref val) = val_opt {
                    match (parent, name.as_str()) {
                        ("TTChung", "KHMSHDon") => out.template_code = val.clone(),
                        ("TTChung", "KHHDon") => out.symbol = val.clone(),
                        ("TTChung", "SHDon") => out.invoice_number = val.clone(),
                        ("TTChung", "NLap") => out.issued_date = normalize_date(val),
                        ("TTChung", "THDon") => out.invoice_name = Some(val.clone()),
                        ("TTChung", "DVTTe") => {
                            if !val.trim().is_empty() {
                                out.currency_code = val.trim().to_ascii_uppercase();
                            }
                        }
                        ("TTChung", "TGia") => out.exchange_rate = val.clone(),
                        ("TTChung", "HTTToan") => out.payment_method = Some(val.clone()),
                        (_, "MCCQT") => {
                            if out.mccqt.is_none() {
                                out.mccqt = Some(val.clone());
                            }
                        }
                        ("NBan", "Ten") => out.seller.name = Some(val.clone()),
                        ("NBan", "MST") => out.seller.tax_code = Some(val.clone()),
                        ("NBan", "DChi") => out.seller.address = Some(val.clone()),
                        ("NBan", "SDThoai") => out.seller.phone = Some(val.clone()),
                        ("NBan", "DCTDTu") => out.seller.email = Some(val.clone()),
                        ("NBan", "STKNHang") => out.seller.bank_account = Some(val.clone()),
                        ("NBan", "TNHang") => out.seller.bank_name = Some(val.clone()),
                        ("NMua", "Ten") => out.buyer.name = Some(val.clone()),
                        ("NMua", "MST") => out.buyer.tax_code = Some(val.clone()),
                        ("NMua", "DChi") => out.buyer.address = Some(val.clone()),
                        ("NMua", "SDThoai") => out.buyer.phone = Some(val.clone()),
                        ("NMua", "DCTDTu") => out.buyer.email = Some(val.clone()),
                        ("NMua", "STKNHang") => out.buyer.bank_account = Some(val.clone()),
                        ("NMua", "TNHang") => out.buyer.bank_name = Some(val.clone()),
                        ("NMua", "HVTNMHang") => out.buyer.contact_name = Some(val.clone()),
                        ("NMua", "MKHang") => out.buyer.buyer_code = Some(val.clone()),
                        ("NMua", "CCCDan") | ("NMua", "SoCMND") => {
                            if out.buyer.citizen_id.is_none() {
                                out.buyer.citizen_id = Some(val.clone());
                            }
                        }
                        ("NMua", "MDVQHNSach") | ("NMua", "MaDVQHNS") => {
                            if out.buyer.budget_unit_code.is_none() {
                                out.buyer.budget_unit_code = Some(val.clone());
                            }
                        }
                        ("TToan", "TgTCThue") => {
                            out.total_before_vat = parse_number(Some(val), precision);
                            has_total_before_vat = true;
                        }
                        ("TToan", "TTCKTMai") | ("TToan", "TgCKTMai") => {
                            out.total_discount = parse_number(Some(val), precision);
                        }
                        ("TToan", "TgTThue") => {
                            out.total_vat = parse_number(Some(val), precision);
                            has_total_vat = true;
                        }
                        ("TToan", "TgTTTBSo") => {
                            out.total_payable = parse_number(Some(val), precision);
                            has_total_payable = true;
                        }
                        ("TToan", "TgTTTBChu") => out.total_in_words = Some(val.clone()),
                        ("HHDVu", "STT") => {
                            if let Some(it) = cur_item.as_mut() {
                                it.index = parse_i64(Some(val), it.index);
                            }
                        }
                        ("HHDVu", "TChat") => {
                            if let Some(it) = cur_item.as_mut() {
                                it.nature = parse_i64(Some(val), 1);
                            }
                        }
                        ("HHDVu", "MHHDVu") => {
                            if let Some(it) = cur_item.as_mut() {
                                it.code = Some(val.clone());
                            }
                        }
                        ("HHDVu", "THHDVu") => {
                            if let Some(it) = cur_item.as_mut() {
                                it.name = val.clone();
                            }
                        }
                        ("HHDVu", "DVTinh") => {
                            if let Some(it) = cur_item.as_mut() {
                                it.unit = Some(val.clone());
                            }
                        }
                        ("HHDVu", "SLuong") => {
                            if let Some(it) = cur_item.as_mut() {
                                it.quantity = Some(val.replace(',', ""));
                            }
                        }
                        ("HHDVu", "DGia") => {
                            if let Some(it) = cur_item.as_mut() {
                                it.unit_price = Some(val.replace(',', ""));
                            }
                        }
                        ("HHDVu", "TLCKhau") => {
                            if let Some(it) = cur_item.as_mut() {
                                it.discount_rate = Some(val.replace(',', ""));
                            }
                        }
                        ("HHDVu", "STCKhau") => {
                            cur_item_discount_raw = Some(val.clone());
                        }
                        ("HHDVu", "ThTien") => {
                            if let Some(it) = cur_item.as_mut() {
                                it.pre_tax_amount = parse_number(Some(val), precision);
                            }
                        }
                        ("HHDVu", "TSuat") => {
                            if let Some(it) = cur_item.as_mut() {
                                it.vat_rate = Some(val.clone());
                            }
                        }
                        ("HHDVu", "TThue") => {
                            cur_item_vat_raw = Some(val.clone());
                        }
                        ("LTSuat", "TSuat") => {
                            if let Some(l) = cur_ltsuat.as_mut() {
                                l.vat_rate = val.clone();
                            }
                        }
                        ("LTSuat", "ThTien") => {
                            if let Some(l) = cur_ltsuat.as_mut() {
                                l.taxable_amount = parse_number(Some(val), precision);
                            }
                        }
                        ("LTSuat", "TThue") => {
                            if let Some(l) = cur_ltsuat.as_mut() {
                                l.vat_amount = parse_number(Some(val), precision);
                            }
                        }
                        ("TTHDLQuan", "TCHDon") => {
                            if let Some(r) = cur_rel.as_mut() {
                                r.nature = Some(parse_i64(Some(val), 0));
                            }
                        }
                        ("TTHDLQuan", "KHMSHDCLQuan") => {
                            if let Some(r) = cur_rel.as_mut() {
                                r.template_code = Some(val.clone());
                            }
                        }
                        ("TTHDLQuan", "KHHDCLQuan") => {
                            if let Some(r) = cur_rel.as_mut() {
                                r.symbol = Some(val.clone());
                            }
                        }
                        ("TTHDLQuan", "SHDCLQuan") => {
                            if let Some(r) = cur_rel.as_mut() {
                                r.number = Some(val.clone());
                            }
                        }
                        ("TTHDLQuan", "NLHDCLQuan") => {
                            if let Some(r) = cur_rel.as_mut() {
                                r.issued_date = Some(normalize_date(val));
                            }
                        }
                        ("TTHDLQuan", "GChu") => {
                            if let Some(r) = cur_rel.as_mut() {
                                r.note = Some(val.clone());
                            }
                        }
                        _ => {}
                    }
                }

                match name.as_str() {
                    "HHDVu" => {
                        if let Some(mut it) = cur_item.take() {
                            let disc = parse_number(cur_item_discount_raw.as_deref(), precision);
                            if disc != 0.0 {
                                it.discount_amount = Some(disc);
                            }
                            let mut vat_opt = cur_item_vat_raw
                                .as_deref()
                                .map(|s| parse_number(Some(s), precision));
                            if vat_opt.is_none() {
                                if let Some(ref rate_str) = it.vat_rate {
                                    let trimmed = rate_str.trim().trim_end_matches('%');
                                    if let Ok(r) = trimmed.parse::<f64>() {
                                        if r.is_finite() {
                                            vat_opt = Some(round_to(
                                                it.pre_tax_amount * r / 100.0,
                                                precision,
                                            ));
                                        }
                                    }
                                }
                            }
                            it.vat_amount = vat_opt;
                            it.amount = it.pre_tax_amount + vat_opt.unwrap_or(0.0);
                            out.items.push(it);
                        }
                    }
                    "LTSuat" => {
                        if let Some(l) = cur_ltsuat.take() {
                            out.vat_breakdown.push(l);
                        }
                    }
                    "TTHDLQuan" => {
                        if let Some(r) = cur_rel.take() {
                            out.related_invoice = Some(r);
                        }
                    }
                    _ => {}
                }

                if let Some(top) = stack.last() {
                    if top == &name {
                        stack.pop();
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(err) => return Err(format!("XML parse error: {err}")),
            _ => {}
        }
        buf.clear();
    }

    if !found_ttchung && !found_ndhdon {
        return Err("Không tìm thấy cấu trúc hóa đơn TT78 (TTChung/NDHDon).".to_string());
    }

    let precision = if out.currency_code.eq_ignore_ascii_case("VND") {
        0
    } else {
        2
    };
    if !has_total_before_vat {
        out.total_before_vat = round_to(
            out.items
                .iter()
                .map(|i| {
                    if i.nature == 3 {
                        -i.pre_tax_amount
                    } else {
                        i.pre_tax_amount
                    }
                })
                .sum(),
            precision,
        );
    }
    if !has_total_vat {
        out.total_vat = round_to(
            out.vat_breakdown.iter().map(|v| v.vat_amount).sum(),
            precision,
        );
    }
    if !has_total_payable {
        out.total_payable = round_to(out.total_before_vat + out.total_vat, precision);
    }

    let expected_total = out.total_before_vat + out.total_vat;
    let diff = round_to(out.total_payable - expected_total, precision);
    out.arithmetic_diff = diff;
    out.arithmetic_valid = diff.abs() <= if precision == 0 { 2.0 } else { 0.05 };

    Ok(out)
}

pub fn batch_parse_tt78(xml_list: &[String]) -> Vec<BatchXmlParseOutcome> {
    xml_list
        .par_iter()
        .map(|xml| match parse_single_tt78(xml) {
            Ok(parsed) => BatchXmlParseOutcome {
                ok: true,
                parsed: Some(parsed),
                error: None,
            },
            Err(error) => BatchXmlParseOutcome {
                ok: false,
                parsed: None,
                error: Some(error),
            },
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_tt78_preserving_leading_zeros() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<HDon>
  <DLHDon>
    <TTChung>
      <KHMSHDon>1</KHMSHDon>
      <KHHDon>C26TAA</KHHDon>
      <SHDon>00000123</SHDon>
      <NLap>2026-12-05</NLap>
      <DVTTe>VND</DVTTe>
      <HTTToan>TM/CK</HTTToan>
    </TTChung>
    <NDHDon>
      <NBan><Ten>Công ty TNHH Mẫu</Ten><MST>0312345678</MST></NBan>
      <NMua><Ten>Công ty Mua</Ten><MST>0109876543-001</MST></NMua>
      <DSHHDVu>
        <HHDVu>
          <STT>1</STT><TChat>1</TChat><THHDVu>Dịch vụ phần mềm</THHDVu>
          <SLuong>1</SLuong><DGia>10000000</DGia><ThTien>10000000</ThTien><TSuat>8%</TSuat><TThue>800000</TThue>
        </HHDVu>
      </DSHHDVu>
      <TToan>
        <TgTCThue>10000000</TgTCThue><TgTThue>800000</TgTThue><TgTTTBSo>10800000</TgTTTBSo>
      </TToan>
    </NDHDon>
  </DLHDon>
</HDon>"#;
        let parsed = parse_single_tt78(xml);
        assert!(parsed.is_ok());
        let p = parsed.unwrap_or_default();
        assert_eq!(p.invoice_number, "00000123");
        assert_eq!(p.seller.tax_code.as_deref(), Some("0312345678"));
        assert_eq!(p.buyer.tax_code.as_deref(), Some("0109876543-001"));
        assert_eq!(p.items.len(), 1);
        assert_eq!(p.total_payable, 10_800_000.0);
        assert!(p.arithmetic_valid);
    }

    #[test]
    fn rejects_dtd_entity() {
        let xml = r#"<!DOCTYPE foo [<!ENTITY xxe "bad">]><HDon></HDon>"#;
        assert!(parse_single_tt78(xml).is_err());
    }
}

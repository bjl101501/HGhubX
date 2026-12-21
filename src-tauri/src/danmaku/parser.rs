//! Multi-format danmaku parser (DanDanPlay v2 JSON, Bilibili XML, DPlayer JSON, and inline arrays).

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const MAX_DANMAKU_ITEMS: usize = 25_000;
const MAX_DANMAKU_TEXT_CHARS: usize = 240;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DanmakuItem {
    /// Timestamp in seconds (`>= 0`).
    pub t: f64,
    /// Display mode: `1` = scroll, `4` = bottom fixed, `5` = top fixed.
    pub m: u8,
    /// 24-bit RGB color (`0x000000..=0xFFFFFF`).
    pub c: u32,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DanmakuFetchResult {
    pub items: Vec<DanmakuItem>,
    pub total_raw: usize,
}

fn normalize_mode(raw: u32) -> u8 {
    match raw {
        4 => 4,
        5 => 5,
        _ => 1,
    }
}

fn normalize_dplayer_mode(val: Option<&Value>) -> u8 {
    match val {
        Some(Value::Number(n)) => match n.as_u64() {
            Some(1) => 5,
            Some(2) => 4,
            _ => 1,
        },
        Some(Value::String(s)) => match s.trim().to_ascii_lowercase().as_str() {
            "top" | "5" => 5,
            "bottom" | "4" => 4,
            _ => 1,
        },
        _ => 1,
    }
}

fn parse_color_value(val: Option<&Value>) -> u32 {
    match val {
        Some(Value::Number(n)) => n
            .as_u64()
            .map(|v| (v as u32) & 0x00FF_FFFF)
            .unwrap_or(0x00FF_FFFF),
        Some(Value::String(s)) => parse_color_str(s),
        _ => 0x00FF_FFFF,
    }
}

fn parse_color_str(raw: &str) -> u32 {
    let trimmed = raw.trim();
    if let Some(hex) = trimmed.strip_prefix('#') {
        if let Ok(v) = u32::from_str_radix(hex, 16) {
            return if hex.len() == 3 {
                let r = (v >> 8) & 0xF;
                let g = (v >> 4) & 0xF;
                let b = v & 0xF;
                ((r * 17) << 16) | ((g * 17) << 8) | (b * 17)
            } else {
                v & 0x00FF_FFFF
            };
        }
    }
    if let Some(hex) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        if let Ok(v) = u32::from_str_radix(hex, 16) {
            return v & 0x00FF_FFFF;
        }
    }
    trimmed
        .parse::<u32>()
        .map(|v| v & 0x00FF_FFFF)
        .unwrap_or(0x00FF_FFFF)
}

fn sanitize_text(raw: &str) -> Option<String> {
    let mut out = String::with_capacity(raw.len().min(MAX_DANMAKU_TEXT_CHARS));
    let mut chars = 0usize;
    let mut prev_space = false;
    for ch in raw.chars() {
        if ch.is_control() {
            if matches!(ch, '\n' | '\r' | '\t') && !out.is_empty() && !prev_space {
                out.push(' ');
                prev_space = true;
                chars += 1;
            }
            continue;
        }
        if ch.is_whitespace() {
            if out.is_empty() || prev_space {
                continue;
            }
            out.push(' ');
            prev_space = true;
            chars += 1;
        } else {
            out.push(ch);
            prev_space = false;
            chars += 1;
        }
        if chars >= MAX_DANMAKU_TEXT_CHARS {
            break;
        }
    }
    let trimmed = out.trim();
    if trimmed.is_empty() {
        None
    } else if trimmed.len() == out.len() {
        Some(out)
    } else {
        Some(trimmed.to_string())
    }
}

fn sanitize_time(raw: f64) -> Option<f64> {
    if !raw.is_finite() {
        return None;
    }
    Some(if raw < 0.0 { 0.0 } else { raw })
}

fn finalize_items(mut items: Vec<DanmakuItem>) -> DanmakuFetchResult {
    let total_raw = items.len();
    items.sort_by(|a, b| a.t.total_cmp(&b.t));
    if items.len() > MAX_DANMAKU_ITEMS {
        let len = items.len();
        let mut sampled = Vec::with_capacity(MAX_DANMAKU_ITEMS);
        for i in 0..MAX_DANMAKU_ITEMS {
            let idx = (i * len) / MAX_DANMAKU_ITEMS;
            sampled.push(items[idx].clone());
        }
        items = sampled;
    }
    DanmakuFetchResult { items, total_raw }
}

/// DanDanPlay v2 JSON `p` format: `"time,mode,color,uid"`.
fn parse_dandan_p(p: &str) -> Option<(f64, u8, u32)> {
    let mut parts = p.split(',');
    let t = sanitize_time(parts.next()?.trim().parse::<f64>().ok()?)?;
    let mode = parts
        .next()
        .and_then(|s| s.trim().parse::<u32>().ok())
        .map(normalize_mode)
        .unwrap_or(1);
    let color = parts.next().map(parse_color_str).unwrap_or(0x00FF_FFFF);
    Some((t, mode, color))
}

/// Bilibili XML `p` format: `"time,mode,size,color,timestamp,pool,uid,rowId"`.
fn parse_bilibili_p(p: &str) -> Option<(f64, u8, u32)> {
    let mut parts = p.split(',');
    let t = sanitize_time(parts.next()?.trim().parse::<f64>().ok()?)?;
    let mode = parts
        .next()
        .and_then(|s| s.trim().parse::<u32>().ok())
        .map(normalize_mode)
        .unwrap_or(1);
    // Field index 2 is font size in Bilibili XML; color is field index 3.
    let _size = parts.next();
    let color = parts.next().map(parse_color_str).unwrap_or(0x00FF_FFFF);
    Some((t, mode, color))
}

fn decode_xml_entities(raw: &str) -> String {
    if !raw.contains('&') {
        return raw.to_string();
    }
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        if let Some(semi) = after.find(';').filter(|&pos| pos <= 12) {
            let ent = &after[..semi];
            let decoded = match ent {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                _ if ent.starts_with("#x") || ent.starts_with("#X") => {
                    u32::from_str_radix(&ent[2..], 16)
                        .ok()
                        .and_then(char::from_u32)
                }
                _ if ent.starts_with('#') => ent[1..].parse::<u32>().ok().and_then(char::from_u32),
                _ => None,
            };
            if let Some(ch) = decoded {
                out.push(ch);
                rest = &after[semi + 1..];
                continue;
            }
        }
        out.push('&');
        rest = after;
    }
    out.push_str(rest);
    out
}

fn extract_xml_attr<'a>(attrs: &'a str, name: &str) -> Option<&'a str> {
    let mut rest = attrs;
    while let Some(eq) = rest.find('=') {
        let key_part = rest[..eq].trim_end();
        let key_start = key_part
            .rfind(|c: char| c.is_whitespace() || c == '\'' || c == '"')
            .map(|i| i + 1)
            .unwrap_or(0);
        let key = &key_part[key_start..];
        let val_part = rest[eq + 1..].trim_start();
        let (quote, after_q) = match val_part.as_bytes().first().copied() {
            Some(b'"') => ('"', &val_part[1..]),
            Some(b'\'') => ('\'', &val_part[1..]),
            _ => {
                rest = val_part;
                continue;
            }
        };
        let end = after_q.find(quote)?;
        if key == name {
            return Some(&after_q[..end]);
        }
        rest = &after_q[end + 1..];
    }
    None
}

fn parse_bilibili_xml(raw: &str) -> Vec<DanmakuItem> {
    let mut items = Vec::new();
    let mut cursor = 0usize;
    let bytes = raw.as_bytes();
    while cursor < bytes.len() {
        let Some(rel) = raw[cursor..].find("<d") else {
            break;
        };
        let tag_start = cursor + rel;
        let after_d = tag_start + 2;
        let next_ch = bytes.get(after_d).copied();
        if !matches!(next_ch, Some(b' ' | b'\t' | b'\r' | b'\n')) {
            cursor = after_d;
            continue;
        }
        let Some(gt_rel) = raw[after_d..].find('>') else {
            break;
        };
        let tag_end = after_d + gt_rel;
        if tag_end > after_d && bytes[tag_end - 1] == b'/' {
            cursor = tag_end + 1;
            continue;
        }
        let attrs = &raw[after_d..tag_end];
        let content_start = tag_end + 1;
        let Some(close_rel) = raw[content_start..].find("</d>") else {
            break;
        };
        let content_end = content_start + close_rel;
        cursor = content_end + 4;
        if let Some(p_attr) = extract_xml_attr(attrs, "p") {
            let p_decoded = decode_xml_entities(p_attr);
            if let Some((t, m, c)) = parse_bilibili_p(&p_decoded) {
                let text_decoded = decode_xml_entities(&raw[content_start..content_end]);
                if let Some(text) = sanitize_text(&text_decoded) {
                    items.push(DanmakuItem { t, m, c, text });
                }
            }
        }
    }
    items
}

fn parse_json_item(val: &Value) -> Option<DanmakuItem> {
    match val {
        Value::Object(obj) => {
            // DanDanPlay v2 `{ cid?, p: "time,mode,color,...", m: "text" }`
            if let (Some(p_str), Some(text_raw)) = (
                obj.get("p").and_then(Value::as_str),
                obj.get("m")
                    .and_then(Value::as_str)
                    .or_else(|| obj.get("text").and_then(Value::as_str)),
            ) {
                let (t, m, c) = parse_dandan_p(p_str)?;
                let text = sanitize_text(text_raw)?;
                return Some(DanmakuItem { t, m, c, text });
            }
            // Compact inline `{ t | time, m | mode, c | color, text | content | m }`
            let t_val = obj
                .get("t")
                .or_else(|| obj.get("time"))
                .and_then(|v| v.as_f64().or_else(|| v.as_str()?.trim().parse::<f64>().ok()))?;
            let t = sanitize_time(t_val)?;
            let text_raw = obj
                .get("text")
                .or_else(|| obj.get("content"))
                .or_else(|| obj.get("m").filter(|v| v.is_string()))
                .and_then(Value::as_str)?;
            let text = sanitize_text(text_raw)?;
            let mode = obj
                .get("mode")
                .or_else(|| obj.get("type"))
                .or_else(|| obj.get("m").filter(|v| v.is_number()))
                .and_then(|v| v.as_u64().or_else(|| v.as_str()?.trim().parse::<u64>().ok()))
                .map(|m| normalize_mode(m as u32))
                .unwrap_or(1);
            let color = parse_color_value(obj.get("c").or_else(|| obj.get("color")));
            Some(DanmakuItem {
                t,
                m: mode,
                c: color,
                text,
            })
        }
        // DPlayer tuple `[time, type, color, author, text]`
        Value::Array(arr) if arr.len() >= 5 => {
            let t_val = arr[0]
                .as_f64()
                .or_else(|| arr[0].as_str()?.trim().parse::<f64>().ok())?;
            let t = sanitize_time(t_val)?;
            let m = normalize_dplayer_mode(arr.get(1));
            let c = parse_color_value(arr.get(2));
            let text = sanitize_text(arr.get(4)?.as_str()?)?;
            Some(DanmakuItem { t, m, c, text })
        }
        _ => None,
    }
}

pub fn parse_inline_danmaku_items(val: &Value) -> DanmakuFetchResult {
    let mut items = Vec::new();
    let arr = match val {
        Value::Array(a) => Some(a),
        Value::Object(o) => o
            .get("items")
            .or_else(|| o.get("comments"))
            .or_else(|| o.get("data"))
            .and_then(Value::as_array),
        _ => None,
    };
    if let Some(list) = arr {
        items.reserve(list.len().min(MAX_DANMAKU_ITEMS));
        for entry in list {
            if let Some(item) = parse_json_item(entry) {
                items.push(item);
            }
        }
    }
    finalize_items(items)
}

pub fn parse_danmaku_payload(raw: &str) -> Result<DanmakuFetchResult, String> {
    let trimmed = raw.trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return Ok(DanmakuFetchResult {
            items: Vec::new(),
            total_raw: 0,
        });
    }
    if trimmed.starts_with('<') {
        let lower_head = trimmed
            .chars()
            .take(64)
            .collect::<String>()
            .to_ascii_lowercase();
        if lower_head.starts_with("<!doctype html") || lower_head.starts_with("<html") {
            return Err(crate::i18n_err::key("error.danmakuInvalidResponse"));
        }
        return Ok(finalize_items(parse_bilibili_xml(trimmed)));
    }
    let val: Value = serde_json::from_str(trimmed)
        .map_err(|_| crate::i18n_err::key("error.danmakuInvalidResponse"))?;
    if let Some(obj) = val.as_object() {
        if let Some(comments) = obj.get("comments").and_then(Value::as_array) {
            let items = comments.iter().filter_map(parse_json_item).collect();
            return Ok(finalize_items(items));
        }
        if let Some(data) = obj.get("data").and_then(Value::as_array) {
            let items = data.iter().filter_map(parse_json_item).collect();
            return Ok(finalize_items(items));
        }
        if let Some(data) = obj.get("items").and_then(Value::as_array) {
            let items = data.iter().filter_map(parse_json_item).collect();
            return Ok(finalize_items(items));
        }
        if obj.get("success").and_then(Value::as_bool) == Some(false) {
            return Err(crate::i18n_err::key("error.danmakuServerError"));
        }
        return Ok(DanmakuFetchResult {
            items: Vec::new(),
            total_raw: 0,
        });
    }
    if let Some(arr) = val.as_array() {
        let items = arr.iter().filter_map(parse_json_item).collect();
        return Ok(finalize_items(items));
    }
    Err(crate::i18n_err::key("error.danmakuInvalidResponse"))
}

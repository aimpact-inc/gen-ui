//! Generic narrative number comparator (ADR-068 O3 (b)).
//!
//! Zero domain-specific units or exemptions: financial units (`bn`, `mn`, `倍`, `x`) and domain
//! exemptions are supplied via `NumberComparatorConfig` hooks by domain packages.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::report::{EvidenceNumber, EvidenceUnit, NumberCheckResult, NumberCheckScope, NumberCheckScopeKind};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NumberTokenUnit {
    None,
    Percent,
    Multiple,
    Scaled,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReportNumberToken {
    pub text: String,
    pub value: f64,
    pub decimals: usize,
    pub signed: bool,
    pub unit: NumberTokenUnit,
    pub scale: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NumberUnitExtension {
    pub token: String,
    pub kind: NumberTokenUnit,
    #[serde(default)]
    pub scale: Option<f64>,
    #[serde(default)]
    pub whole_word: bool,
    #[serde(default)]
    pub letter_boundary: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NumberExemptionInput {
    pub text: String,
    pub digits: String,
    pub value: f64,
    pub decimals: usize,
    pub signed: bool,
    pub integer: bool,
    pub unit: NumberTokenUnit,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_unit: Option<String>,
    pub before: String,
    pub after: String,
    pub cited: bool,
}

#[derive(Debug, Clone, Default)]
pub struct NumberComparatorConfig {
    pub extra_units: Vec<NumberUnitExtension>,
}

pub struct NumberScanOptions<'a> {
    pub cited: bool,
    pub extra_scrubber: Option<&'a mut dyn FnMut(&str) -> String>,
    pub is_exempt: Option<&'a mut dyn FnMut(&NumberExemptionInput) -> bool>,
}

pub struct NumberCheckOptions<'a> {
    pub evidence: &'a [EvidenceNumber],
    pub cited: bool,
    pub extra_scrubber: Option<&'a mut dyn FnMut(&str) -> String>,
    pub is_exempt: Option<&'a mut dyn FnMut(&NumberExemptionInput) -> bool>,
}

/// Generic magnitude and percentage unit table (zero domain units).
#[must_use]
pub fn generic_number_units() -> Vec<NumberUnitExtension> {
    vec![
        NumberUnitExtension { token: "万亿".into(), kind: NumberTokenUnit::Scaled, scale: Some(1e12), whole_word: false, letter_boundary: false },
        NumberUnitExtension { token: "兆".into(), kind: NumberTokenUnit::Scaled, scale: Some(1e12), whole_word: false, letter_boundary: false },
        NumberUnitExtension { token: "亿".into(), kind: NumberTokenUnit::Scaled, scale: Some(1e8), whole_word: false, letter_boundary: false },
        NumberUnitExtension { token: "百万".into(), kind: NumberTokenUnit::Scaled, scale: Some(1e6), whole_word: false, letter_boundary: false },
        NumberUnitExtension { token: "万".into(), kind: NumberTokenUnit::Scaled, scale: Some(1e4), whole_word: false, letter_boundary: false },
        NumberUnitExtension { token: "千".into(), kind: NumberTokenUnit::Scaled, scale: Some(1e3), whole_word: false, letter_boundary: false },
        NumberUnitExtension { token: "trillion".into(), kind: NumberTokenUnit::Scaled, scale: Some(1e12), whole_word: true, letter_boundary: false },
        NumberUnitExtension { token: "billion".into(), kind: NumberTokenUnit::Scaled, scale: Some(1e9), whole_word: true, letter_boundary: false },
        NumberUnitExtension { token: "million".into(), kind: NumberTokenUnit::Scaled, scale: Some(1e6), whole_word: true, letter_boundary: false },
        NumberUnitExtension { token: "thousand".into(), kind: NumberTokenUnit::Scaled, scale: Some(1e3), whole_word: true, letter_boundary: false },
        NumberUnitExtension { token: "%".into(), kind: NumberTokenUnit::Percent, scale: None, whole_word: false, letter_boundary: false },
        NumberUnitExtension { token: "T".into(), kind: NumberTokenUnit::Scaled, scale: Some(1e12), whole_word: false, letter_boundary: true },
        NumberUnitExtension { token: "B".into(), kind: NumberTokenUnit::Scaled, scale: Some(1e9), whole_word: false, letter_boundary: true },
        NumberUnitExtension { token: "b".into(), kind: NumberTokenUnit::Scaled, scale: Some(1e9), whole_word: false, letter_boundary: true },
        NumberUnitExtension { token: "M".into(), kind: NumberTokenUnit::Scaled, scale: Some(1e6), whole_word: false, letter_boundary: true },
        NumberUnitExtension { token: "m".into(), kind: NumberTokenUnit::Scaled, scale: Some(1e6), whole_word: false, letter_boundary: true },
        NumberUnitExtension { token: "K".into(), kind: NumberTokenUnit::Scaled, scale: Some(1e3), whole_word: false, letter_boundary: true },
        NumberUnitExtension { token: "k".into(), kind: NumberTokenUnit::Scaled, scale: Some(1e3), whole_word: false, letter_boundary: true },
    ]
}

/// Static display reference matching the JS `GENERIC_NUMBER_UNITS` count.
pub const GENERIC_NUMBER_UNITS: &[(&str, NumberTokenUnit, f64, bool, bool)] = &[
    ("万亿", NumberTokenUnit::Scaled, 1e12, false, false),
    ("兆", NumberTokenUnit::Scaled, 1e12, false, false),
    ("亿", NumberTokenUnit::Scaled, 1e8, false, false),
    ("百万", NumberTokenUnit::Scaled, 1e6, false, false),
    ("万", NumberTokenUnit::Scaled, 1e4, false, false),
    ("千", NumberTokenUnit::Scaled, 1e3, false, false),
    ("trillion", NumberTokenUnit::Scaled, 1e12, true, false),
    ("billion", NumberTokenUnit::Scaled, 1e9, true, false),
    ("million", NumberTokenUnit::Scaled, 1e6, true, false),
    ("thousand", NumberTokenUnit::Scaled, 1e3, true, false),
    ("%", NumberTokenUnit::Percent, 1.0, false, false),
    ("T", NumberTokenUnit::Scaled, 1e12, false, true),
    ("B", NumberTokenUnit::Scaled, 1e9, false, true),
    ("b", NumberTokenUnit::Scaled, 1e9, false, true),
    ("M", NumberTokenUnit::Scaled, 1e6, false, true),
    ("m", NumberTokenUnit::Scaled, 1e6, false, true),
    ("K", NumberTokenUnit::Scaled, 1e3, false, true),
    ("k", NumberTokenUnit::Scaled, 1e3, false, true),
];

/// Complete sorted table of Unicode 16.0 General Category `Nd` 10-digit zero codepoints.
const UNICODE_ND_ZEROS: &[u32] = &[
    0x0030, 0x0660, 0x06F0, 0x07C0, 0x0966, 0x09E6, 0x0A66, 0x0AE6, 0x0B66, 0x0BE6, 0x0C66, 0x0CE6,
    0x0D66, 0x0DE6, 0x0E50, 0x0ED0, 0x0F20, 0x1040, 0x1090, 0x17E0, 0x1810, 0x1946, 0x19D0, 0x1A80,
    0x1A90, 0x1B50, 0x1BB0, 0x1C40, 0x1C50, 0xA620, 0xA8D0, 0xA900, 0xA9D0, 0xA9F0, 0xAA50, 0xABF0,
    0xFF10, 0x104A0, 0x10D30, 0x10D40, 0x11066, 0x110F0, 0x11136, 0x111D0, 0x112F0, 0x11450,
    0x114D0, 0x11650, 0x116C0, 0x116D0, 0x116DA, 0x11730, 0x118E0, 0x11950, 0x11BF0, 0x11C50,
    0x11D50, 0x11DA0, 0x11F50, 0x16130, 0x16A60, 0x16AC0, 0x16B50, 0x16D70, 0x1CCF0, 0x1D7CE,
    0x1D7D8, 0x1D7E2, 0x1D7EC, 0x1D7F6, 0x1E140, 0x1E2F0, 0x1E4F0, 0x1E5F1, 0x1E950, 0x1FBF0,
];

fn unicode_decimal_digit_to_ascii(ch: char) -> Option<char> {
    let cp = ch as u32;
    if (0x30..=0x39).contains(&cp) {
        return Some(ch);
    }
    if (0xFF10..=0xFF19).contains(&cp) {
        return Some((b'0' + (cp - 0xFF10) as u8) as char);
    }
    if cp < 0x80 {
        return None;
    }
    let idx = match UNICODE_ND_ZEROS.binary_search(&cp) {
        Ok(i) => i,
        Err(0) => return None,
        Err(i) => i - 1,
    };
    let zero = UNICODE_ND_ZEROS[idx];
    if cp >= zero && cp < zero + 10 {
        Some((b'0' + (cp - zero) as u8) as char)
    } else {
        None
    }
}

/// Normalizes Unicode decimal digits and full-width/Arabic numeric punctuation to ASCII,
/// keeping a 1:1 char-to-original-UTF-8-byte map (`orig_byte_at.len() == chars.len() + 1`).
fn normalize_for_scan(text: &str) -> (Vec<char>, Vec<usize>) {
    let mut chars = Vec::with_capacity(text.len());
    let mut orig_byte_at = Vec::with_capacity(text.len() + 1);
    for (byte_idx, ch) in text.char_indices() {
        let mapped = if let Some(d) = unicode_decimal_digit_to_ascii(ch) {
            d
        } else {
            match ch {
                '\u{FF0B}' => '+',
                '\u{FF0D}' => '-',
                '\u{FF0E}' | '\u{066B}' => '.',
                '\u{FF05}' => '%',
                _ => ch,
            }
        };
        chars.push(mapped);
        orig_byte_at.push(byte_idx);
    }
    orig_byte_at.push(text.len());
    (chars, orig_byte_at)
}

fn blank_range(chars: &mut [char], start: usize, end: usize) {
    for c in &mut chars[start..end] {
        *c = ' ';
    }
}

fn scrub_emphasis(chars: &mut [char]) {
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '*' {
            let mut end = i;
            while end < chars.len() && end - i < 3 && chars[end] == '*' {
                end += 1;
            }
            blank_range(chars, i, end);
            i = end;
        } else if chars[i] == '_' && i + 1 < chars.len() && chars[i + 1] == '_' {
            let mut end = i + 2;
            if end < chars.len() && chars[end] == '_' {
                end += 1;
            }
            blank_range(chars, i, end);
            i = end;
        } else {
            i += 1;
        }
    }
}

fn is_ascii_digit(c: char) -> bool {
    c.is_ascii_digit()
}

fn is_space(c: char) -> bool {
    c.is_whitespace() || c == '\u{FEFF}'
}

fn parse_1_or_2_digits(chars: &[char], pos: usize) -> Option<(u32, usize)> {
    if pos >= chars.len() || !is_ascii_digit(chars[pos]) {
        return None;
    }
    let d1 = (chars[pos] as u32) - ('0' as u32);
    if pos + 1 < chars.len() && is_ascii_digit(chars[pos + 1]) {
        let d2 = (chars[pos + 1] as u32) - ('0' as u32);
        Some((d1 * 10 + d2, pos + 2))
    } else {
        Some((d1, pos + 1))
    }
}

fn match_valid_month(chars: &[char], pos: usize) -> Option<usize> {
    if pos >= chars.len() || !is_ascii_digit(chars[pos]) {
        return None;
    }
    // Try 2 digits first (`10`-`12` or `01`-`09`), then 1 digit (`1`-`9`).
    if pos + 1 < chars.len() && is_ascii_digit(chars[pos + 1]) {
        let v = ((chars[pos] as u32) - ('0' as u32)) * 10 + ((chars[pos + 1] as u32) - ('0' as u32));
        if (1..=12).contains(&v) {
            return Some(pos + 2);
        }
    }
    let v1 = (chars[pos] as u32) - ('0' as u32);
    if (1..=9).contains(&v1) {
        return Some(pos + 1);
    }
    None
}

fn match_valid_day(chars: &[char], pos: usize) -> Option<usize> {
    if pos >= chars.len() || !is_ascii_digit(chars[pos]) {
        return None;
    }
    if pos + 1 < chars.len() && is_ascii_digit(chars[pos + 1]) {
        let v = ((chars[pos] as u32) - ('0' as u32)) * 10 + ((chars[pos + 1] as u32) - ('0' as u32));
        if (1..=31).contains(&v) {
            return Some(pos + 2);
        }
    }
    let v1 = (chars[pos] as u32) - ('0' as u32);
    if (1..=9).contains(&v1) {
        return Some(pos + 1);
    }
    None
}

fn skip_spaces(chars: &[char], mut pos: usize) -> usize {
    while pos < chars.len() && is_space(chars[pos]) {
        pos += 1;
    }
    pos
}

fn match_zh_day_range_sep(chars: &[char], pos: usize) -> Option<usize> {
    let mut p = skip_spaces(chars, pos);
    if p < chars.len() && chars[p] == '日' {
        p += 1;
    }
    p = skip_spaces(chars, p);
    if p < chars.len() && matches!(chars[p], '-' | '–' | '—' | '~' | '～' | '至' | '到') {
        p += 1;
        return Some(skip_spaces(chars, p));
    }
    None
}

fn match_zh_days(chars: &[char], pos: usize) -> Option<usize> {
    let after_first = match_valid_day(chars, pos)?;
    let mut p = after_first;
    // Optional range `-19` / `至 19`.
    if let Some(after_sep) = match_zh_day_range_sep(chars, p)
        && let Some(after_second) = match_valid_day(chars, after_sep)
    {
        let p2 = skip_spaces(chars, after_second);
        if p2 < chars.len() && chars[p2] == '日' {
            return Some(p2 + 1);
        }
    }
    p = skip_spaces(chars, after_first);
    if p < chars.len() && chars[p] == '日' {
        return Some(p + 1);
    }
    None
}

fn match_zh_month_detail(chars: &[char], pos: usize) -> Option<usize> {
    if let Some(end) = match_zh_days(chars, pos) {
        return Some(end);
    }
    if pos + 1 < chars.len()
        && matches!(chars[pos], '上' | '中' | '下')
        && chars[pos + 1] == '旬'
    {
        return Some(pos + 2);
    }
    if pos < chars.len() && matches!(chars[pos], '初' | '底' | '末') {
        return Some(pos + 1);
    }
    None
}

fn match_zh_month(chars: &[char], pos: usize) -> Option<usize> {
    let after_m = match_valid_month(chars, pos)?;
    let p = skip_spaces(chars, after_m);
    if p < chars.len() && chars[p] == '月' {
        Some(p + 1)
    } else {
        None
    }
}

fn has_raw_zh_day_suffix(chars: &[char], pos: usize) -> bool {
    let mut p = skip_spaces(chars, pos);
    let start_d = p;
    while p < chars.len() && is_ascii_digit(chars[p]) {
        p += 1;
    }
    if p == start_d {
        return false;
    }
    if let Some(after_sep) = match_zh_day_range_sep(chars, p) {
        let mut q = after_sep;
        let start_d2 = q;
        while q < chars.len() && is_ascii_digit(chars[q]) {
            q += 1;
        }
        if q > start_d2 {
            let r = skip_spaces(chars, q);
            if r < chars.len() && chars[r] == '日' {
                return true;
            }
        }
    }
    let r = skip_spaces(chars, p);
    r < chars.len() && chars[r] == '日'
}

fn match_en_month(chars: &[char], pos: usize) -> Option<usize> {
    const MONTHS: &[&str] = &[
        "January", "Jan", "February", "Feb", "March", "Mar", "April", "Apr", "May", "June", "Jun",
        "July", "Jul", "August", "Aug", "September", "Sept", "Sep", "October", "Oct", "November",
        "Nov", "December", "Dec",
    ];
    for &m in MONTHS {
        let m_chars: Vec<char> = m.chars().collect();
        if pos + m_chars.len() <= chars.len() && chars[pos..pos + m_chars.len()] == m_chars[..] {
            let mut end = pos + m_chars.len();
            if end < chars.len() && chars[end] == '.' {
                end += 1;
            }
            return Some(end);
        }
    }
    None
}

fn match_en_days(chars: &[char], pos: usize) -> Option<usize> {
    let after_first = match_valid_day(chars, pos)?;
    // Optional range `18–19` / `18 to 19`
    let mut p = skip_spaces(chars, after_first);
    let after_sep = if p < chars.len() && matches!(chars[p], '-' | '–' | '—' | '~') {
        Some(skip_spaces(chars, p + 1))
    } else if p + 2 <= chars.len() && chars[p] == 't' && chars[p + 1] == 'o' {
        Some(skip_spaces(chars, p + 2))
    } else {
        None
    };
    if let Some(s2) = after_sep
        && let Some(after_second) = match_valid_day(chars, s2)
        && !chars.get(after_second).is_some_and(|c| is_ascii_digit(*c))
    {
        return Some(after_second);
    }
    p = after_first;
    if !chars.get(p).is_some_and(|c| is_ascii_digit(*c)) {
        Some(p)
    } else {
        None
    }
}

fn is_word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

fn scrub_generic_patterns(chars: &mut [char]) {
    // 1. ISO date: \d{4}-\d{1,2}-\d{1,2}
    let mut i = 0;
    while i < chars.len() {
        if i + 4 < chars.len()
            && chars[i..i + 4].iter().all(|&c| is_ascii_digit(c))
            && chars[i + 4] == '-'
            && let Some((_, p1)) = parse_1_or_2_digits(chars, i + 5)
            && p1 < chars.len()
            && chars[p1] == '-'
            && let Some((_, end)) = parse_1_or_2_digits(chars, p1 + 1)
        {
            blank_range(chars, i, end);
            i = end;
            continue;
        }
        i += 1;
    }

    // 2. Slash year date: \d{4}/\d{1,2}(/\d{1,2})?
    i = 0;
    while i < chars.len() {
        if i + 4 < chars.len()
            && chars[i..i + 4].iter().all(|&c| is_ascii_digit(c))
            && chars[i + 4] == '/'
            && let Some((_, mut end)) = parse_1_or_2_digits(chars, i + 5)
        {
            if end < chars.len()
                && chars[end] == '/'
                && let Some((_, end2)) = parse_1_or_2_digits(chars, end + 1)
            {
                end = end2;
            }
            blank_range(chars, i, end);
            i = end;
            continue;
        }
        i += 1;
    }

    // 3. Slash month/day: (?<![\d/.,])(1[0-2]|0?[1-9])/(3[01]|[12]\d|0?[1-9])(?![\d/.,%])
    i = 0;
    while i < chars.len() {
        let prev_ok = i == 0
            || !(is_ascii_digit(chars[i - 1]) || matches!(chars[i - 1], '/' | '.' | ','));
        if prev_ok
            && let Some(p_slash) = match_valid_month(chars, i)
            && p_slash < chars.len()
            && chars[p_slash] == '/'
            && let Some(end) = match_valid_day(chars, p_slash + 1)
        {
            let next_ok = end == chars.len()
                || !(is_ascii_digit(chars[end]) || matches!(chars[end], '/' | '.' | ',' | '%'));
            if next_ok {
                blank_range(chars, i, end);
                i = end;
                continue;
            }
        }
        i += 1;
    }

    // 4. Chinese year date: \d{4}\s*年(?:\s*ZH_MONTH(?:\s*ZH_MONTH_DETAIL)?)?
    i = 0;
    while i < chars.len() {
        if i + 4 < chars.len() && chars[i..i + 4].iter().all(|&c| is_ascii_digit(c)) {
            let p = skip_spaces(chars, i + 4);
            if p < chars.len() && chars[p] == '年' {
                let mut end = p + 1;
                let p_m = skip_spaces(chars, end);
                if let Some(after_m) = match_zh_month(chars, p_m) {
                    end = after_m;
                    let p_d = skip_spaces(chars, end);
                    if let Some(after_d) = match_zh_month_detail(chars, p_d) {
                        end = after_d;
                    }
                }
                blank_range(chars, i, end);
                i = end;
                continue;
            }
        }
        i += 1;
    }

    // 5. Chinese month date: (?<!\d\.?)ZH_MONTH(?:\s*ZH_MONTH_DETAIL|ZH_BARE_MONTH_END)
    i = 0;
    while i < chars.len() {
        let preceded_by_digit_or_decimal = if i == 0 {
            false
        } else if is_ascii_digit(chars[i - 1]) {
            true
        } else {
            chars[i - 1] == '.' && i >= 2 && is_ascii_digit(chars[i - 2])
        };
        if !preceded_by_digit_or_decimal && let Some(after_m) = match_zh_month(chars, i) {
            let p_d = skip_spaces(chars, after_m);
            if let Some(after_d) = match_zh_month_detail(chars, p_d) {
                blank_range(chars, i, after_d);
                i = after_d;
                continue;
            } else if !has_raw_zh_day_suffix(chars, after_m) {
                blank_range(chars, i, after_m);
                i = after_m;
                continue;
            }
        }
        i += 1;
    }

    // 6. English month + day: \bEN_MONTH\s+EN_DAYS
    i = 0;
    while i < chars.len() {
        let word_boundary = i == 0 || !is_word_char(chars[i - 1]);
        if word_boundary && let Some(after_m) = match_en_month(chars, i) {
            let p = skip_spaces(chars, after_m);
            if p > after_m && let Some(end) = match_en_days(chars, p) {
                blank_range(chars, i, end);
                i = end;
                continue;
            }
        }
        i += 1;
    }

    // 7. English day + month: (?<![\d.,])EN_DAYS\s+EN_MONTH(?![A-Za-z])
    i = 0;
    while i < chars.len() {
        let prev_ok =
            i == 0 || !(is_ascii_digit(chars[i - 1]) || matches!(chars[i - 1], '.' | ','));
        if prev_ok && let Some(after_d) = match_en_days(chars, i) {
            let p = skip_spaces(chars, after_d);
            if p > after_d
                && let Some(end) = match_en_month(chars, p)
                && !chars.get(end).is_some_and(char::is_ascii_alphabetic)
            {
                blank_range(chars, i, end);
                i = end;
                continue;
            }
        }
        i += 1;
    }

    // 8. Display floor: <0\.0*1%
    i = 0;
    while i < chars.len() {
        if i + 4 < chars.len()
            && chars[i] == '<'
            && chars[i + 1] == '0'
            && chars[i + 2] == '.'
        {
            let mut p = i + 3;
            while p < chars.len() && chars[p] == '0' {
                p += 1;
            }
            if p + 1 < chars.len() && chars[p] == '1' && chars[p + 1] == '%' {
                blank_range(chars, i, p + 2);
                i = p + 2;
                continue;
            }
        }
        i += 1;
    }
}

fn is_ordinal_before(before: &str) -> bool {
    before.ends_with('第')
        || before.ends_with('前')
        || before.ends_with("Top")
        || before.ends_with("Top ")
        || before.ends_with("TOP")
        || before.ends_with("TOP ")
        || before.ends_with("No.")
        || before.ends_with("No. ")
        || before.ends_with('#')
}

fn is_generic_period_after(after: &str) -> bool {
    let trimmed = if let Some(rest) = after.strip_prefix('-') {
        rest
    } else {
        after.trim_start_matches(is_space)
    };
    const ZH_PERIODS: &[&str] = &["个季度", "季度", "个月", "日", "天", "周", "月", "年"];
    for &p in ZH_PERIODS {
        if trimmed.starts_with(p) {
            return true;
        }
    }
    const EN_PERIODS: &[&str] = &[
        "days", "day", "weeks", "week", "months", "month", "quarters", "quarter", "years", "year",
    ];
    for &p in EN_PERIODS {
        if let Some(rest) = trimmed.strip_prefix(p)
            && !rest.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
        {
            return true;
        }
    }
    false
}

fn is_run_separator(between: &str) -> bool {
    let s = between.trim_matches(is_space);
    if matches!(s, "、" | "," | "，" | "→" | "~" | "～" | "–" | "—" | "to" | "至" | "到") {
        return true;
    }
    let Some(prefix) = s.strip_suffix('至').or_else(|| s.strip_suffix('到')) else {
        return false;
    };
    // Optional trend adverb + direction verb (`增|降|升|减|涨|跌|抬`).
    let Some(last_ch) = prefix.chars().last() else {
        return false;
    };
    if !matches!(last_ch, '增' | '降' | '升' | '减' | '涨' | '跌' | '抬') {
        return false;
    }
    let adv = &prefix[..prefix.len() - last_ch.len_utf8()];
    if adv.is_empty() {
        return true;
    }
    const TREND_ADVERBS: &[&str] = &[
        "逐年",
        "逐步",
        "逐季",
        "逐月",
        "大幅",
        "小幅",
        "稳步",
        "持续",
        "进一步",
        "一路",
        "再",
        "续",
        "回",
    ];
    TREND_ADVERBS.contains(&adv)
}

fn displayed_values(token: &ReportNumberToken, evidence: &EvidenceNumber) -> Vec<f64> {
    match token.unit {
        NumberTokenUnit::Percent => match evidence.unit {
            EvidenceUnit::Percent => vec![evidence.value],
            EvidenceUnit::Ratio => vec![evidence.value * 100.0],
            EvidenceUnit::Plain => Vec::new(),
        },
        NumberTokenUnit::Multiple => match evidence.unit {
            EvidenceUnit::Plain => vec![evidence.value],
            _ => Vec::new(),
        },
        NumberTokenUnit::Scaled => match evidence.unit {
            EvidenceUnit::Plain => vec![evidence.value / token.scale],
            _ => Vec::new(),
        },
        NumberTokenUnit::None => match evidence.unit {
            EvidenceUnit::Plain | EvidenceUnit::Percent => vec![evidence.value],
            EvidenceUnit::Ratio => Vec::new(),
        },
    }
}

/// Whether one evidence value, displayed in `token`'s unit and decimal precision, rounds to `token.value`.
#[must_use]
pub fn report_number_matches(token: &ReportNumberToken, evidence: &EvidenceNumber) -> bool {
    if !token.value.is_finite() || !evidence.value.is_finite() {
        return false;
    }
    let tolerance = 0.5 * 10_f64.powi(-(token.decimals as i32));
    if !tolerance.is_finite() {
        return false;
    }
    let target = if token.signed {
        token.value
    } else {
        token.value.abs()
    };
    let eps = 1e-9 * tolerance.max(target.abs());
    displayed_values(token, evidence).into_iter().any(|cand| {
        if !cand.is_finite() {
            return false;
        }
        let compared = if token.signed { cand } else { cand.abs() };
        (compared - target).abs() <= tolerance + eps
    })
}

#[derive(Debug, Clone)]
pub struct NumberComparator {
    sorted_units: Vec<(Vec<char>, NumberUnitExtension)>,
    unit_map: BTreeMap<String, NumberUnitExtension>,
}

impl Default for NumberComparator {
    fn default() -> Self {
        Self::new(&NumberComparatorConfig::default())
    }
}

impl NumberComparator {
    #[must_use]
    pub fn new(config: &NumberComparatorConfig) -> Self {
        let mut deduped: BTreeMap<String, NumberUnitExtension> = BTreeMap::new();
        for u in generic_number_units() {
            deduped.insert(u.token.clone(), u);
        }
        for u in &config.extra_units {
            deduped.insert(u.token.clone(), u.clone());
        }
        let mut sorted: Vec<(Vec<char>, NumberUnitExtension)> = deduped
            .values()
            .cloned()
            .map(|u| (u.token.chars().collect::<Vec<_>>(), u))
            .collect();
        // Longer tokens come first (by UTF-16 length matching JS `b.token.length - a.token.length`).
        sorted.sort_by(|a, b| {
            let la: usize = a.1.token.encode_utf16().count();
            let lb: usize = b.1.token.encode_utf16().count();
            lb.cmp(&la)
        });
        Self {
            sorted_units: sorted,
            unit_map: deduped,
        }
    }

    fn match_unit(&self, chars: &[char], pos: usize) -> Option<(usize, String)> {
        let p = skip_spaces(chars, pos);
        for (unit_chars, unit) in &self.sorted_units {
            let end = p + unit_chars.len();
            if end <= chars.len() && chars[p..end] == unit_chars[..] {
                if unit.whole_word && chars.get(end).is_some_and(char::is_ascii_alphabetic) {
                    continue;
                }
                return Some((end, unit.token.clone()));
            }
        }
        None
    }

    /// Extracts all governed numeric tokens from `text`.
    pub fn extract_numbers(
        &self,
        text: &str,
        options: &mut NumberScanOptions<'_>,
    ) -> Vec<ReportNumberToken> {
        let (mut chars, orig_byte_at) = normalize_for_scan(text);
        scrub_emphasis(&mut chars);
        scrub_generic_patterns(&mut chars);

        if let Some(scrubber) = options.extra_scrubber.as_deref_mut() {
            let current: String = chars.iter().collect();
            let next = scrubber(&current);
            let next_chars: Vec<char> = next.chars().collect();
            if next_chars.len() == chars.len() {
                chars = next_chars;
            }
        }

        struct FoundToken {
            token: ReportNumberToken,
            start: usize,
            end: usize,
        }

        let mut found: Vec<FoundToken> = Vec::new();
        let mut idx = 0usize;
        let len = chars.len();

        while idx < len {
            let start = idx;
            let mut p = idx;
            let sign: Option<char> = if matches!(chars[p], '+' | '-' | '−') {
                let s = chars[p];
                p += 1;
                Some(s)
            } else {
                None
            };

            if p >= len || !is_ascii_digit(chars[p]) {
                idx += 1;
                continue;
            }

            // Whole part: `\d{1,3}(?:,\d{3})+|\d+`
            let whole_start = p;
            let mut whole_end = p;
            // Try comma-grouped form first: 1..3 digits followed by 1+ `,ddd` groups.
            let mut q = p;
            let mut lead = 0usize;
            while q < len && is_ascii_digit(chars[q]) && lead < 3 {
                q += 1;
                lead += 1;
            }
            if lead >= 1 && q + 4 <= len && chars[q] == ',' && chars[q + 1..q + 4].iter().all(|&c| is_ascii_digit(c)) {
                let mut r = q;
                while r + 4 <= len && chars[r] == ',' && chars[r + 1..r + 4].iter().all(|&c| is_ascii_digit(c)) {
                    r += 4;
                }
                whole_end = r;
            } else {
                while whole_end < len && is_ascii_digit(chars[whole_end]) {
                    whole_end += 1;
                }
            }
            p = whole_end;

            // Optional decimal fraction `(?:\.(\d+))?`
            let mut frac_range: Option<(usize, usize)> = None;
            if p + 1 < len && chars[p] == '.' && is_ascii_digit(chars[p + 1]) {
                let f_start = p + 1;
                let mut f_end = f_start;
                while f_end < len && is_ascii_digit(chars[f_end]) {
                    f_end += 1;
                }
                frac_range = Some((f_start, f_end));
                p = f_end;
            }
            let core_end = p;

            // Optional exponent `([eEｅＥ][+\-−]?\d+)?`
            let mut has_exponent = false;
            if p < len && matches!(chars[p], 'e' | 'E' | 'ｅ' | 'Ｅ') {
                let mut ep = p + 1;
                if ep < len && matches!(chars[ep], '+' | '-' | '−') {
                    ep += 1;
                }
                let d_start = ep;
                while ep < len && is_ascii_digit(chars[ep]) {
                    ep += 1;
                }
                if ep > d_start {
                    has_exponent = true;
                    p = ep;
                }
            }

            // Optional unit
            let mut raw_unit: Option<String> = None;
            let mut end = p;
            if let Some((u_end, u_tok)) = self.match_unit(&chars, p) {
                raw_unit = Some(u_tok);
                end = u_end;
            }

            // Advance scan index past this full match (matching regex `matchAll` semantics).
            let next_scan_idx = end;

            let orig_core = &text[orig_byte_at[start]..orig_byte_at[core_end]];
            let has_non_ascii_digit = orig_core
                .chars()
                .any(|c| !(c.is_ascii_digit() || matches!(c, '+' | '-' | '−' | ',' | '.')));

            let whole_has_comma = chars[whole_start..whole_end].contains(&',');
            let is_plain_id_digits = sign.is_none()
                && frac_range.is_none()
                && !has_exponent
                && !has_non_ascii_digit
                && !whole_has_comma;

            // Short letter unit followed by `[A-Za-z_]` retraction / identifier skip.
            if let Some(ref u_tok) = raw_unit {
                let matched_unit = self.unit_map.get(u_tok);
                if matched_unit.is_some_and(|u| u.letter_boundary)
                    && chars
                        .get(end)
                        .is_some_and(|&c| c.is_ascii_alphabetic() || c == '_')
                {
                    let u_char_len = u_tok.chars().count();
                    let unit_start = end - u_char_len;
                    let spaced = unit_start > start && is_space(chars[unit_start - 1]);
                    end = unit_start;
                    raw_unit = None;
                    while spaced && end > start && is_space(chars[end - 1]) {
                        end -= 1;
                    }
                    if !spaced && is_plain_id_digits {
                        idx = next_scan_idx;
                        continue;
                    }
                }
            }

            let before: String = chars[..start].iter().collect();
            let after: String = chars[end..].iter().collect();

            // Part of an identifier (`FY25`, `H1`, `1H25`, `Q3`, `b_xxx`, `0700.HK`, `v2`).
            if is_plain_id_digits {
                if before
                    .chars()
                    .last()
                    .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
                {
                    idx = next_scan_idx;
                    continue;
                }
                if raw_unit.is_none()
                    && after
                        .chars()
                        .next()
                        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
                {
                    idx = next_scan_idx;
                    continue;
                }
                let mut after_chars = after.chars();
                if after_chars.next() == Some('.')
                    && after_chars.next().is_some_and(|c| c.is_ascii_alphabetic())
                {
                    idx = next_scan_idx;
                    continue;
                }
            }

            let digits: String = chars[whole_start..whole_end]
                .iter()
                .copied()
                .filter(|&c| c != ',')
                .collect();
            let decimals = frac_range.map_or(0, |(a, b)| b - a);
            let num_str = match frac_range {
                Some((a, b)) => {
                    let frac: String = chars[a..b].iter().collect();
                    format!("{digits}.{frac}")
                }
                None => digits.clone(),
            };
            let parsed: f64 = num_str.parse().unwrap_or(f64::NAN);
            let valid_notation = !has_exponent && parsed.is_finite();
            let value = if valid_notation { parsed } else { f64::NAN };

            let unit_def = raw_unit.as_deref().and_then(|u| self.unit_map.get(u));
            let unit = unit_def.map_or(NumberTokenUnit::None, |u| u.kind);
            let scale = if unit == NumberTokenUnit::Scaled {
                unit_def.and_then(|u| u.scale).unwrap_or(1.0)
            } else {
                1.0
            };
            let integer = valid_notation && decimals == 0 && unit == NumberTokenUnit::None;
            let signed = sign.is_some();
            let signed_value = if valid_notation {
                if matches!(sign, Some('-') | Some('−')) {
                    -value
                } else {
                    value
                }
            } else {
                f64::NAN
            };
            let raw_text = text[orig_byte_at[start]..orig_byte_at[end]].trim().to_owned();

            // Standalone calendar years (`1900`-`2099`).
            if integer
                && !signed
                && digits.len() == 4
                && (digits.starts_with("19") || digits.starts_with("20"))
            {
                idx = next_scan_idx;
                continue;
            }
            // Ordinals and markdown list markers.
            if integer && is_ordinal_before(&before) {
                idx = next_scan_idx;
                continue;
            }
            let line_start = match before.rfind('\n') {
                Some(nl) => &before[nl + 1..],
                None => &before,
            };
            if integer
                && line_start.chars().all(is_space)
                && after
                    .chars()
                    .next()
                    .is_some_and(|c| matches!(c, '.' | ')' | '、'))
            {
                idx = next_scan_idx;
                continue;
            }
            // Generic calendar period counts in uncited text.
            if integer && !signed && !options.cited && is_generic_period_after(&after) {
                idx = next_scan_idx;
                continue;
            }

            if valid_notation && let Some(is_exempt) = options.is_exempt.as_deref_mut() {
                let exemption_input = NumberExemptionInput {
                    text: raw_text.clone(),
                    digits,
                    value: signed_value,
                    decimals,
                    signed,
                    integer,
                    unit,
                    raw_unit: raw_unit.clone(),
                    before,
                    after,
                    cited: options.cited,
                };
                if is_exempt(&exemption_input) {
                    idx = next_scan_idx;
                    continue;
                }
            }

            found.push(FoundToken {
                token: ReportNumberToken {
                    text: raw_text,
                    value: signed_value,
                    decimals,
                    signed,
                    unit,
                    scale,
                },
                start,
                end,
            });
            idx = next_scan_idx;
        }

        // Propagate shared trailing scale word across list/trend chains.
        if found.len() >= 2 {
            for i in (0..found.len() - 1).rev() {
                if found[i].token.unit != NumberTokenUnit::None
                    || found[i + 1].token.unit != NumberTokenUnit::Scaled
                {
                    continue;
                }
                let between: String = chars[found[i].end..found[i + 1].start].iter().collect();
                if !is_run_separator(&between) {
                    continue;
                }
                let next_scale = found[i + 1].token.scale;
                found[i].token.unit = NumberTokenUnit::Scaled;
                found[i].token.scale = next_scale;
            }
        }

        found.into_iter().map(|f| f.token).collect()
    }

    /// Returns the first token in `text` not supported by `options.evidence`, or `None`.
    pub fn find_unsupported_number(
        &self,
        text: &str,
        options: &mut NumberCheckOptions<'_>,
    ) -> Option<ReportNumberToken> {
        let mut scan_opts = NumberScanOptions {
            cited: options.cited,
            extra_scrubber: options.extra_scrubber.take(),
            is_exempt: options.is_exempt.take(),
        };
        let tokens = self.extract_numbers(text, &mut scan_opts);
        options.extra_scrubber = scan_opts.extra_scrubber;
        options.is_exempt = scan_opts.is_exempt;
        tokens.into_iter().find(|token| {
            !options
                .evidence
                .iter()
                .any(|ev| report_number_matches(token, ev))
        })
    }
}

/// Returns a fresh default generic comparator (no domain units or exemptions).
#[must_use]
pub fn default_number_comparator() -> NumberComparator {
    NumberComparator::default()
}

/// Runs the default comparator against a [`NumberCheckScope`].
#[must_use]
pub fn check_scope_with_comparator(
    comparator: &NumberComparator,
    scope: &NumberCheckScope,
) -> NumberCheckResult {
    let mut opts = NumberCheckOptions {
        evidence: &scope.evidence,
        cited: scope.cited,
        extra_scrubber: None,
        is_exempt: None,
    };
    let Some(bad) = comparator.find_unsupported_number(&scope.text, &mut opts) else {
        return NumberCheckResult::Ok;
    };
    let subject_label = match scope.scope {
        NumberCheckScopeKind::OwnBinding => {
            format!("Host-bound component \"{}\" text", scope.component_id)
        }
        NumberCheckScopeKind::Cited => {
            format!("Report {} \"{}\"", scope.component_type, scope.component_id)
        }
        NumberCheckScopeKind::Uncited => format!(
            "Report {} \"{}\" text",
            scope.component_type, scope.component_id
        ),
    };
    NumberCheckResult::Err {
        reason: format!("{subject_label} contains unsupported number \"{}\"", bad.text),
        token: bad.text,
    }
}

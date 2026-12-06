//! fast_grep's regex scan (src/utils/regex-worker.ts), for the texts where the
//! Rust and JavaScript engines cannot disagree.
//!
//! The JavaScript worker runs the pattern line by line (one trailing `\r`
//! removed from each line), or over the whole text with the `m` flag when the
//! pattern matches line breaks itself. It iterates like `RegExp.exec` with
//! `lastIndex`: a match ends where the next search starts, an empty match moves
//! it one UTF-16 unit on, and the 10 000th match ends the scan as "truncated".
//!
//! The caller (src/native/accelerator.ts) spells the pattern out with
//! JavaScript's meaning: explicit sets of code points, the ASCII `\b`, no case
//! folding left to Rust. What is left is the text. JavaScript without the u
//! flag reads a character outside the BMP as two UTF-16 units, each matched on
//! its own, so each unit is scanned here as a stand-in character (units_as_chars)
//! and the pattern's sets name the stand-ins where JavaScript's name surrogates.
//! Only the whole-text mode sends texts back: those with `\r`, U+2028 or
//! U+2029, where JavaScript's `^` and `$` also stop. Offsets go back in UTF-16 units.

use std::borrow::Cow;

use rayon::prelude::*;
use regex::Regex;

/// The stand-in of the first surrogate, U+D800; U+DFFF's is U+F07FF.
pub const STAND_IN_BASE: u32 = 0xF0000;

/// `text` with one character per UTF-16 unit: a character outside the BMP
/// becomes the stand-ins of its two surrogates (U+F0000 + unit - 0xD800).
pub fn units_as_chars(text: &str) -> Cow<'_, str> {
    if !text.as_bytes().iter().any(|&b| b >= 0xF0) {
        return Cow::Borrowed(text);
    }
    let mut out = String::with_capacity(text.len() + text.len() / 2);
    for c in text.chars() {
        let cp = c as u32;
        if cp <= 0xFFFF {
            out.push(c);
            continue;
        }
        let v = cp - 0x10000;
        for unit in [0xD800 + (v >> 10), 0xDC00 + (v & 0x3FF)] {
            out.push(char::from_u32(STAND_IN_BASE + unit - 0xD800).unwrap_or(char::REPLACEMENT_CHARACTER));
        }
    }
    Cow::Owned(out)
}

/// The matches of one text, as UTF-16 offsets.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Scan {
    pub truncated: bool,
    pub starts: Vec<u32>,
    pub ends: Vec<u32>,
}

/// True when the scan below gives the JavaScript worker's answer for `text`.
pub fn eligible(text: &str, multiline: bool) -> bool {
    !multiline || (memchr::memchr(b'\r', text.as_bytes()).is_none() && !text.contains(['\u{2028}', '\u{2029}']))
}

/// Every text in parallel. `None`: the JavaScript worker must scan that text.
pub fn scan_all(re: &Regex, texts: &[String], multiline: bool, max: usize) -> Vec<Option<Scan>> {
    texts.par_iter().map(|text| scan_text(re, text, multiline, max)).collect()
}

pub fn scan_text(re: &Regex, text: &str, multiline: bool, max: usize) -> Option<Scan> {
    if !eligible(text, multiline) {
        return None;
    }
    let text = units_as_chars(text);
    let text = text.as_ref();
    let mut out = Scan::default();
    let mut units = Units::new(text);
    if multiline {
        scan_span(re, text, 0, max, &mut units, &mut out);
        return Some(out);
    }
    let bytes = text.as_bytes();
    let mut pos = 0;
    while pos < bytes.len() {
        let nl = memchr::memchr(b'\n', &bytes[pos..]).map(|i| pos + i);
        let line_end = nl.unwrap_or(bytes.len());
        let clean_end = if line_end > pos && bytes[line_end - 1] == b'\r' { line_end - 1 } else { line_end };
        if scan_span(re, &text[pos..clean_end], pos, max, &mut units, &mut out) {
            break;
        }
        match nl {
            Some(n) => pos = n + 1,
            None => break,
        }
    }
    Some(out)
}

/// UTF-16 offsets of byte offsets, counted forward from the last one asked
/// (the scan asks in order). After units_as_chars each character is one unit.
struct Units<'a> {
    bytes: &'a [u8],
    ascii: bool,
    byte: usize,
    unit: usize,
}

impl<'a> Units<'a> {
    fn new(text: &'a str) -> Self {
        Units { bytes: text.as_bytes(), ascii: text.is_ascii(), byte: 0, unit: 0 }
    }

    fn of(&mut self, byte: usize) -> u32 {
        if self.ascii {
            return byte as u32;
        }
        if byte < self.byte {
            self.byte = 0;
            self.unit = 0;
        }
        // Every byte but a continuation byte (10xxxxxx) starts a character.
        self.unit += self.bytes[self.byte..byte].iter().filter(|&&b| b & 0xC0 != 0x80).count();
        self.byte = byte;
        self.unit as u32
    }
}

/// The worker's exec loop over one haystack. True once the scan is truncated.
fn scan_span(re: &Regex, hay: &str, offset: usize, max: usize, units: &mut Units, out: &mut Scan) -> bool {
    let mut start = 0;
    while let Some(m) = re.find_at(hay, start) {
        out.starts.push(units.of(offset + m.start()));
        out.ends.push(units.of(offset + m.end()));
        if m.start() == m.end() {
            // As the worker: an empty match at the end stops before the limit check.
            if m.end() >= hay.len() {
                break;
            }
            // `lastIndex++`: one UTF-16 unit, one character here.
            start = m.end() + hay[m.end()..].chars().next().map_or(1, char::len_utf8);
        } else {
            start = m.end();
        }
        if out.starts.len() >= max {
            out.truncated = true;
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spans(pattern: &str, text: &str, multiline: bool) -> Option<Vec<(u32, u32)>> {
        let re = Regex::new(pattern).unwrap();
        scan_text(&re, text, multiline, 10_000).map(|s| s.starts.into_iter().zip(s.ends).collect())
    }

    #[test]
    fn per_line_offsets_skip_the_newline_and_the_stripped_cr() {
        assert_eq!(spans("b", "ab\r\nb\r\nxb", false), Some(vec![(1, 2), (4, 5), (8, 9)]));
        assert_eq!(spans("^$", "a\n\nb\r\n\r\n", false), Some(vec![(2, 2), (6, 6)]));
        assert_eq!(spans("x$", "ax\r", false), Some(vec![(1, 2)]));
        // A `\r` that ends no line stays in it, as in the worker.
        assert_eq!(spans("a\\r", "a\rb\na\r\r\n", false), Some(vec![(0, 2), (4, 6)]));
    }

    #[test]
    fn offsets_are_utf16_units() {
        // é is two bytes and one UTF-16 unit.
        assert_eq!(spans("a", "caf\u{e9} a", false), Some(vec![(1, 2), (5, 6)]));
        assert_eq!(spans("\u{e9}+", "x\u{e9}\u{e9}\ny\u{e9}", false), Some(vec![(1, 3), (5, 6)]));
        // JavaScript's \b without the u flag: é is no word character.
        assert_eq!(spans("(?-u:\\b)", "a\u{e9} b", false), Some(vec![(0, 0), (1, 1), (3, 3), (4, 4)]));
    }

    #[test]
    fn empty_matches_advance_like_last_index() {
        // As exec: after "aa" ends at 3, the next search finds the empty match at 3.
        assert_eq!(spans("a*", "baa", false), Some(vec![(0, 0), (1, 3), (3, 3)]));
        assert_eq!(spans("", "ab", false), Some(vec![(0, 0), (1, 1), (2, 2)]));
        assert_eq!(spans("a*?", "aa", false), Some(vec![(0, 0), (1, 1), (2, 2)]));
        // One unit on is one character, whatever its UTF-8 length.
        assert_eq!(spans("", "\u{e9}\u{4e2d}a", false), Some(vec![(0, 0), (1, 1), (2, 2), (3, 3)]));
    }

    #[test]
    fn a_character_outside_the_bmp_is_two_units() {
        assert_eq!(spans("a", "a\u{1F600}a", false), Some(vec![(0, 1), (3, 4)]));
        assert_eq!(spans("", "\u{1F600}", false), Some(vec![(0, 0), (1, 1), (2, 2)]));
        // 😀 is D83D DE00: the stand-ins U+F003D and U+F0600, each matched alone.
        assert_eq!(spans("[\\x{F0000}-\\x{F07FF}]", "x\u{1F600}", false), Some(vec![(1, 2), (2, 3)]));
        assert_eq!(spans("\\x{F003D}", "\u{1F600}", false), Some(vec![(0, 1)]));
        assert_eq!(units_as_chars("a\u{e9}"), Cow::Borrowed("a\u{e9}"));
    }

    #[test]
    fn texts_the_engines_could_read_differently_go_back() {
        assert_eq!(spans("a\\nb", "a\r\nb", true), None);
        assert_eq!(spans("a", "a\u{2028}b", true), None);
        assert_eq!(spans("a", "a\u{2028}b", false), Some(vec![(0, 1)]));
        assert_eq!(spans("a\\nb", "xa\nb", true), Some(vec![(1, 4)]));
        assert_eq!(spans("(?m)^b", "a\nb\nb", true), Some(vec![(2, 3), (4, 5)]));
    }

    #[test]
    fn the_limit_counts_like_the_worker() {
        let re = Regex::new("a").unwrap();
        let s = scan_text(&re, "aaaa", false, 3).unwrap();
        assert!(s.truncated);
        assert_eq!(s.starts, vec![0, 1, 2]);
        // An empty match at the end of the text stops the loop before the check.
        let re = Regex::new("x*").unwrap();
        let s = scan_text(&re, "x", false, 2).unwrap();
        assert!(!s.truncated);
        assert_eq!(s.starts, vec![0, 1]);
    }
}

//! `valid`, `clean` and `coerce`: node-semver's functions of those names.
//!
//! They read a version by node-semver's strict grammar. [`Version::parse`](crate::Version::parse) is the
//! package manager's reading, which also takes `=1.2.3`, `01.2.3` and `1.0.0rc1`.

use core::ops::Range;
use std::borrow::Cow;

use bun_collections::HashMap;
use bun_core::strings;

/// node-semver's `MAX_LENGTH`, in UTF-16 code units.
const MAX_LENGTH: usize = 256;
/// node-semver's `MAX_SAFE_COMPONENT_LENGTH`: the digits of a number that `coerce` takes.
const MAX_COERCED_DIGITS: usize = 16;
/// How many digits `\d*` takes in node-semver's patterns, which bound every repetition.
const MAX_REPEATED_DIGITS: usize = MAX_LENGTH;
/// node-semver's `MAX_SAFE_BUILD_LENGTH`: how many characters `[a-zA-Z0-9-]*` takes in its patterns.
const MAX_REPEATED_IDENTIFIER_CHARACTERS: usize = 250;
/// `Number.MAX_SAFE_INTEGER`: the largest major, minor or patch number.
const MAX_SAFE_INTEGER: &[u8] = b"9007199254740991";

/// The version in `input`, as node-semver prints it: without a `v` in front of it and without its build
/// metadata. `None` for what is not a version.
pub fn valid(input: &[u8]) -> Option<&[u8]> {
    if utf16_len(input) > MAX_LENGTH {
        return None;
    }
    strict(trim(input))
}

/// [`valid`], after the `=` and `v` characters in front of the version are taken off.
pub fn clean(input: &[u8]) -> Option<&[u8]> {
    let mut text = trim(input);
    while let [b'=' | b'v', rest @ ..] = text {
        text = rest;
    }
    valid(text)
}

#[derive(Clone, Copy, Default)]
pub struct CoerceOptions {
    /// Take the last version of the text, not the first.
    pub rtl: bool,
    /// Keep the prerelease and the build metadata that follow the numbers.
    pub include_prerelease: bool,
}

/// The first version that can be made of the numbers in `input`: `v2` is `2.0.0`, and `1.2.3.4` is `1.2.3`.
pub fn coerce(input: &[u8], options: CoerceOptions) -> Option<Vec<u8>> {
    let text = &*code_units(input);
    let mut tags = options.include_prerelease.then(TagEnds::default);
    let found = if options.rtl {
        // The last match that does not end where one further to the left ends: of `1.2.3.4` that is
        // `2.3.4`, and neither `3.4` nor `4`.
        let mut found: Option<Coerced> = None;
        let mut from = 0;
        while found.as_ref().is_none_or(|found| found.end != text.len()) {
            let Some(next) = Coerced::find(text, from, tags.as_mut()) else {
                break;
            };
            from = next.major.end;
            if found.as_ref().is_none_or(|found| found.end != next.end) {
                found = Some(next);
            }
        }
        found
    } else {
        Coerced::find(text, 0, tags.as_mut())
    }?;

    let mut version = Vec::with_capacity(text.len().min(MAX_LENGTH));
    version.extend_from_slice(&text[found.major]);
    for number in [found.minor, found.patch] {
        version.push(b'.');
        version.extend_from_slice(number.map_or(b"0", |number| &text[number]));
    }
    for (sign, tag) in [(b'-', found.prerelease), (b'+', found.build)] {
        if let Some(tag) = tag {
            version.push(sign);
            version.extend_from_slice(&text[tag]);
        }
    }
    // The numbers can have leading zeros and be too large, and the tags can be too long.
    valid(&version)?;
    Some(version)
}

/// A match of node-semver's `COERCE` pattern, or of `COERCEFULL`, which has the two tags.
struct Coerced {
    major: Range<usize>,
    minor: Option<Range<usize>>,
    patch: Option<Range<usize>>,
    prerelease: Option<Range<usize>>,
    build: Option<Range<usize>>,
    /// Behind the character that follows the version, which the pattern takes, or the end of the text.
    end: usize,
}

impl Coerced {
    /// The first match that starts at `from` or behind it, as `RegExp.prototype.exec` finds it with that
    /// `lastIndex`:
    ///
    /// ```text
    /// (^|[^\d])(\d{1,16})(?:\.(\d{1,16}))?(?:\.(\d{1,16}))?(?:PRERELEASE)?(?:BUILD)?(?:$|[^\d])
    /// ```
    ///
    /// A number is all of its digits, so one with more than 16 digits is no number here. The tags are in the
    /// pattern with `tags` only.
    fn find(text: &[u8], from: usize, mut tags: Option<&mut TagEnds>) -> Option<Coerced> {
        let mut at = from;
        while let Some(next_digit) = strings::index_of_any(text.get(at..)?, b"0123456789") {
            at += next_digit;
            let digits = digits_at(text, at);
            // The pattern starts at the start of the text, or with the character in front of the number.
            let is_preceded = at == 0 || at > from;
            if !is_preceded || digits > MAX_COERCED_DIGITS {
                at += digits;
                continue;
            }

            let major = at..at + digits;
            let minor = Self::next_number(text, major.end);
            let patch = minor
                .as_ref()
                .and_then(|minor| Self::next_number(text, minor.end));
            let mut end = (patch.as_ref().or(minor.as_ref())).map_or(major.end, |last| last.end);

            let (mut prerelease, mut build) = (None, None);
            if let Some(tags) = tags.as_deref_mut() {
                if text.get(end) == Some(&b'-') {
                    let tag_end = tags
                        .prerelease
                        .end(text, end + 1, prerelease_identifier_end);
                    prerelease = tag_end.map(|tag_end| end + 1..tag_end);
                    end = tag_end.unwrap_or(end);
                }
                if text.get(end) == Some(&b'+') {
                    let tag_end = tags.build.end(text, end + 1, build_identifier_end);
                    build = tag_end.map(|tag_end| end + 1..tag_end);
                    end = tag_end.unwrap_or(end);
                }
            }
            return Some(Coerced {
                major,
                minor,
                patch,
                prerelease,
                build,
                end: (end + 1).min(text.len()),
            });
        }
        None
    }

    /// `(?:\.(\d{1,16}))?` at `at`.
    fn next_number(text: &[u8], at: usize) -> Option<Range<usize>> {
        if text.get(at) != Some(&b'.') {
            return None;
        }
        let digits = digits_at(text, at + 1);
        (1..=MAX_COERCED_DIGITS)
            .contains(&digits)
            .then_some(at + 1..at + 1 + digits)
    }
}

/// Where the prerelease and the build metadata end that start at a position of the text.
#[derive(Default)]
struct TagEnds {
    prerelease: TagEnd,
    build: TagEnd,
}

/// `rtl` reads the tag behind each number of the text, and a tag has the numbers in it that come next.
/// So that no identifier is read twice, this keeps where the tag ends that starts at each of them, or that no
/// tag starts there.
#[derive(Default)]
struct TagEnd(HashMap<usize, Option<usize>>);

impl TagEnd {
    /// Where the tag that starts at `start` ends, as a backtracking match of `IDENTIFIER(?:\.IDENTIFIER)*` in
    /// front of `(?:$|[^\d])` finds it. That match takes each identifier up to the first end that no digit
    /// follows, which is what `identifier_end` returns, and an identifier that has no such end ends the tag in
    /// front of its `.`.
    fn end(
        &mut self,
        text: &[u8],
        start: usize,
        identifier_end: fn(&[u8], usize) -> Option<usize>,
    ) -> Option<usize> {
        let mut read = Vec::new();
        let mut end = None;
        let mut at = start;
        loop {
            if let Some(&known) = self.0.get(&at) {
                end = known.or(end);
                break;
            }
            let Some(identifier_end) = identifier_end(text, at) else {
                self.0.insert(at, None);
                break;
            };
            read.push(at);
            end = Some(identifier_end);
            if text.get(identifier_end) != Some(&b'.') {
                break;
            }
            at = identifier_end + 1;
        }
        for identifier in read {
            self.0.insert(identifier, end);
        }
        end
    }
}

/// `(?:\d{0,256}[a-zA-Z-][a-zA-Z0-9-]{0,250}|0|[1-9]\d{0,256})` at `at`, in that order.
fn prerelease_identifier_end(text: &[u8], at: usize) -> Option<usize> {
    let digits = digits_at(text, at);
    let is_followed_by_digit = |end: usize| text.get(end).is_some_and(u8::is_ascii_digit);

    let letter = at + digits;
    if digits <= MAX_REPEATED_DIGITS
        && text
            .get(letter)
            .is_some_and(|&character| is_letter_or_dash(character))
    {
        let first_end = letter + 1;
        let last_end = first_end + identifier_characters_at(text, first_end);
        let end = (first_end..=last_end)
            .rev()
            .find(|&end| !is_followed_by_digit(end));
        if end.is_some() {
            return end;
        }
    }
    match text.get(at) {
        Some(b'0') if !is_followed_by_digit(at + 1) => Some(at + 1),
        Some(b'1'..=b'9') if digits <= 1 + MAX_REPEATED_DIGITS => Some(at + digits),
        _ => None,
    }
}

/// `[a-zA-Z0-9-]{1,250}` at `at`.
fn build_identifier_end(text: &[u8], at: usize) -> Option<usize> {
    let last_end = at + identifier_characters_at(text, at);
    (at + 1..=last_end)
        .rev()
        .find(|&end| !text.get(end).is_some_and(u8::is_ascii_digit))
}

/// node-semver's `FULL` pattern on all of `text`: an optional `v`, three numbers, a prerelease behind a `-`
/// and build metadata behind a `+`. Returns the numbers and the prerelease.
fn strict(text: &[u8]) -> Option<&[u8]> {
    let text = text.strip_prefix(b"v").unwrap_or(text);
    let mut at = 0;
    for separator in [Some(b'.'), Some(b'.'), None] {
        let digits = digits_at(text, at);
        if !is_number(&text[at..at + digits]) {
            return None;
        }
        at += digits;
        if separator.is_some() {
            if text.get(at) != separator.as_ref() {
                return None;
            }
            at += 1;
        }
    }
    let mut version_len = at;
    if text.get(at) == Some(&b'-') {
        at = tag_end(text, at + 1, is_prerelease_identifier)?;
        version_len = at;
    }
    if text.get(at) == Some(&b'+') {
        at = tag_end(text, at + 1, |identifier| !identifier.is_empty())?;
    }
    (at == text.len()).then_some(&text[..version_len])
}

/// The end of the dot-separated identifiers that start at `start`, if each one `is_identifier`.
fn tag_end(text: &[u8], start: usize, is_identifier: impl Fn(&[u8]) -> bool) -> Option<usize> {
    let mut at = start;
    loop {
        let end = at + identifier_characters_in(&text[at..]);
        if !is_identifier(&text[at..end]) {
            return None;
        }
        if text.get(end) != Some(&b'.') {
            return Some(end);
        }
        at = end + 1;
    }
}

/// A major, minor or patch number: no leading zero, and not above `Number.MAX_SAFE_INTEGER`.
fn is_number(digits: &[u8]) -> bool {
    match digits {
        [] => false,
        [b'0', _, ..] => false,
        _ => {
            digits.len() < MAX_SAFE_INTEGER.len()
                || (digits.len() == MAX_SAFE_INTEGER.len() && digits <= MAX_SAFE_INTEGER)
        }
    }
}

/// `identifier` is made of `[0-9A-Za-z-]`. One that is a number has no leading zero.
fn is_prerelease_identifier(identifier: &[u8]) -> bool {
    match identifier {
        [] => false,
        [b'0', _, ..] => digits_at(identifier, 0) != identifier.len(),
        _ => true,
    }
}

fn is_letter_or_dash(character: u8) -> bool {
    character.is_ascii_alphabetic() || character == b'-'
}

/// How many digits `text` has at `at`.
fn digits_at(text: &[u8], at: usize) -> usize {
    let rest = text.get(at..).unwrap_or_default();
    rest.iter()
        .position(|character| !character.is_ascii_digit())
        .unwrap_or(rest.len())
}

/// How many characters of `[a-zA-Z0-9-]` `text` starts with.
fn identifier_characters_in(text: &[u8]) -> usize {
    text.iter()
        .position(|character| !character.is_ascii_alphanumeric() && !is_letter_or_dash(*character))
        .unwrap_or(text.len())
}

/// [`identifier_characters_in`] at `at`, for a pattern: no more than it takes in one repetition.
fn identifier_characters_at(text: &[u8], at: usize) -> usize {
    let rest = text.get(at..).unwrap_or_default();
    identifier_characters_in(&rest[..rest.len().min(MAX_REPEATED_IDENTIFIER_CHARACTERS)])
}

/// `String.prototype.trim` on UTF-8.
fn trim(mut text: &[u8]) -> &[u8] {
    loop {
        text = match text {
            [b'\t' | b'\n' | 0x0B | 0x0C | b'\r' | b' ', rest @ ..]
            | [0xC2, 0xA0, rest @ ..]
            | [0xE1, 0x9A, 0x80, rest @ ..]
            | [0xE2, 0x80, 0x80..=0x8A | 0xA8 | 0xA9 | 0xAF, rest @ ..]
            | [0xE2, 0x81, 0x9F, rest @ ..]
            | [0xE3, 0x80, 0x80, rest @ ..]
            | [0xEF, 0xBB, 0xBF, rest @ ..] => rest,
            _ => break,
        };
    }
    loop {
        text = match text {
            [rest @ .., b'\t' | b'\n' | 0x0B | 0x0C | b'\r' | b' ']
            | [rest @ .., 0xC2, 0xA0]
            | [rest @ .., 0xE1, 0x9A, 0x80]
            | [rest @ .., 0xE2, 0x80, 0x80..=0x8A | 0xA8 | 0xA9 | 0xAF]
            | [rest @ .., 0xE2, 0x81, 0x9F]
            | [rest @ .., 0xE3, 0x80, 0x80]
            | [rest @ .., 0xEF, 0xBB, 0xBF] => rest,
            _ => break,
        };
    }
    text
}

/// The length of UTF-8 `text` as a JavaScript string.
fn utf16_len(text: &[u8]) -> usize {
    if strings::is_all_ascii(text) {
        return text.len();
    }
    text.iter().map(|&byte| utf16_units_of(byte)).sum()
}

/// How many UTF-16 code units the character has that this byte of UTF-8 starts.
fn utf16_units_of(byte: u8) -> usize {
    match byte {
        0x80..=0xBF => 0,
        0xF0..=0xFF => 2,
        _ => 1,
    }
}

/// `text` with one byte for each UTF-16 code unit of it, so that an index is the one that JavaScript has.
/// What is not ASCII is no part of a version, and becomes a byte that is not ASCII.
fn code_units(text: &[u8]) -> Cow<'_, [u8]> {
    if strings::is_all_ascii(text) {
        return Cow::Borrowed(text);
    }
    let mut units = Vec::with_capacity(text.len());
    for &byte in text {
        match byte {
            0..=0x7F => units.push(byte),
            _ => units.extend_from_slice(&[0x80; 2][..utf16_units_of(byte)]),
        }
    }
    Cow::Owned(units)
}

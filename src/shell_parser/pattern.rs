//! The patterns of `${NAME#pattern}`, `${NAME##pattern}`, `${NAME%pattern}` and `${NAME%%pattern}`.

#![forbid(unsafe_code)]

use bun_core::strings;

/// Which end of the value a pattern is taken off, and how much of it.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Trim {
    /// `#`
    ShortestPrefix,
    /// `##`
    LongestPrefix,
    /// `%`
    ShortestSuffix,
    /// `%%`
    LongestSuffix,
}

/// What is left of `value` when the part that `pattern` matches is taken off one end.
///
/// `stars` has the offsets into `pattern`, ascending, of the bytes that are a `*` of the script: each stands for any
/// run of bytes, empty or with a `/` in it. Every other byte of `pattern` stands for itself (a `*`, `?` or `[` that came
/// from a quoted string or from the value of a variable is such a byte). When no prefix (or suffix) of `value` matches,
/// all of `value` is left.
pub fn trim<'v>(value: &'v [u8], pattern: &[u8], stars: &[u32], trim: Trim) -> &'v [u8] {
    let stars = ascending(stars, pattern.len());
    // What is before the first star, between each two, and after the last.
    let end = |nth: usize| stars.get(nth).map_or(pattern.len(), |&star| star as usize);
    let segments = (0..=stars.len()).map(|nth| {
        let start = if nth == 0 { 0 } else { end(nth - 1) + 1 };
        &pattern[start..end(nth)]
    });
    let longest = matches!(trim, Trim::LongestPrefix | Trim::LongestSuffix);
    let left = match trim {
        Trim::ShortestPrefix | Trim::LongestPrefix => after_prefix(value, segments, longest),
        Trim::ShortestSuffix | Trim::LongestSuffix => before_suffix(value, segments, longest),
    };
    left.unwrap_or(value)
}

/// The offsets before the first that is not after the one before it or not in the pattern. The others are not stars.
fn ascending(stars: &[u32], pattern_len: usize) -> &[u32] {
    let run = stars
        .chunk_by(|before, after| before < after)
        .next()
        .unwrap_or_default();
    &run[..run.partition_point(|&star| (star as usize) < pattern_len)]
}

/// `value` without its shortest (or its longest) prefix that matches the segments with a star between each two.
fn after_prefix<'v, 'p>(
    value: &'v [u8],
    mut segments: impl DoubleEndedIterator<Item = &'p [u8]>,
    longest: bool,
) -> Option<&'v [u8]> {
    let mut rest = value.strip_prefix(segments.next()?)?;
    let Some(last) = segments.next_back() else {
        return Some(rest);
    };
    // The earliest match of a segment leaves the most of the value to those after it.
    for segment in segments {
        rest = &rest[first_index_of(rest, segment)? + segment.len()..];
    }
    let at = if longest {
        strings::last_index_of(rest, last)?
    } else {
        first_index_of(rest, last)?
    };
    Some(&rest[at + last.len()..])
}

/// `value` without its shortest (or its longest) suffix that matches the segments with a star between each two.
fn before_suffix<'v, 'p>(
    value: &'v [u8],
    mut segments: impl DoubleEndedIterator<Item = &'p [u8]>,
    longest: bool,
) -> Option<&'v [u8]> {
    let mut rest = value.strip_suffix(segments.next_back()?)?;
    let Some(first) = segments.next() else {
        return Some(rest);
    };
    for segment in segments.rev() {
        rest = &rest[..strings::last_index_of(rest, segment)?];
    }
    let at = if longest {
        first_index_of(rest, first)?
    } else {
        strings::last_index_of(rest, first)?
    };
    Some(&rest[..at])
}

/// [`strings::index_of`], but an empty `needle` is at the start, as [`strings::last_index_of`] has it at the end.
fn first_index_of(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() {
        Some(0)
    } else {
        strings::index_of(haystack, needle)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KINDS: [Trim; 4] = [
        Trim::ShortestPrefix,
        Trim::LongestPrefix,
        Trim::ShortestSuffix,
        Trim::LongestSuffix,
    ];

    /// `${NAME<expansion>}` for a `NAME` that has `value`. Every `*` of the pattern is a star.
    fn expand<'v>(value: &'v str, expansion: &str) -> &'v str {
        let operators = [
            ("##", Trim::LongestPrefix),
            ("#", Trim::ShortestPrefix),
            ("%%", Trim::LongestSuffix),
            ("%", Trim::ShortestSuffix),
        ];
        let (pattern, kind) = operators
            .iter()
            .find_map(|&(operator, kind)| Some((expansion.strip_prefix(operator)?, kind)))
            .unwrap();
        let pattern = pattern.as_bytes();
        let stars: Vec<u32> = (0..pattern.len() as u32)
            .filter(|&at| pattern[at as usize] == b'*')
            .collect();
        core::str::from_utf8(trim(value.as_bytes(), pattern, &stars, kind)).unwrap()
    }

    #[test]
    fn expands_as_dash_and_bash_do() {
        let path = "a/b/c.tar.gz";
        // The value, what follows the name in `${NAME...}`, and what dash 0.5.12 and bash 5.2 make of it.
        let rows = [
            (path, "#*/", "b/c.tar.gz"),
            (path, "##*/", "c.tar.gz"),
            (path, "%.*", "a/b/c.tar"),
            (path, "%%.*", "a/b/c"),
            (path, "%/*", "a/b"),
            (path, "#a/", "b/c.tar.gz"),
            (path, "%gz", "a/b/c.tar."),
            (path, "#nomatch", path),
            (path, "#*", path),
            (path, "##*", ""),
            (path, "%*", path),
            (path, "%%*", ""),
            (path, "#a*c", ".tar.gz"),
            (path, "##a*c", ".tar.gz"),
            ("aXbXc", "#a*X", "bXc"),
            ("aXbXc", "##a*X", "c"),
            ("aXbXc", "%X*c", "aXb"),
            ("aXbXc", "%%X*c", "a"),
            (path, "#", path),
            (path, "%%", path),
            ("", "##*", ""),
            ("", "%a", ""),
            (path, "#a/b/c.tar.gz", ""),
            (path, "%a/b/c.tar.gz", ""),
            (path, "#a/b/c.tar.gzz", path),
            (path, "%aa/b/c.tar.gz", path),
            (path, "#gz", path),
            (path, "%a/", path),
            (path, "##**/", "c.tar.gz"),
            (path, "%/**", "a/b"),
            (path, "%%/**", "a"),
            (path, "#*/*/", "c.tar.gz"),
            (path, "%.*.*", "a/b/c"),
            ("a", "#a*a", "a"),
            ("a", "%a*a", "a"),
            ("aa", "#a*a", ""),
            ("aaa", "#a*a", "a"),
            ("aaa", "##a*a", ""),
            ("aaa", "%a*a", "a"),
            ("aaa", "%%a*a", ""),
            ("aaa", "#*aa", "a"),
            ("aaa", "%%aa*", ""),
            ("abab", "#*ab*b", ""),
            ("abab", "%a*ab*", ""),
            ("banana", "#*an", "ana"),
            ("banana", "##*an", "a"),
            ("banana", "%an*", "ban"),
            ("banana", "%%an*", "b"),
            ("banana", "#b*n", "ana"),
            ("banana", "##b*n", "a"),
            ("banana", "%n*a", "bana"),
            ("banana", "%%n*a", "ba"),
            ("banana", "#*a*a", "na"),
            ("banana", "%a*a*", "ban"),
            ("banana", "%%a*a*", "b"),
            ("banana", "%na*na*", "ba"),
            ("banana", "#an*", "banana"),
            ("banana", "%*an", "banana"),
            ("banana", "#bana*nana", "banana"),
            ("banana", "%bana*nana", "banana"),
            ("a-b-c-b-c", "#a*b*c", "-b-c"),
            ("a-b-c-b-c", "##a*b*c", ""),
            ("a-b-c-b-c", "#a-*-*-", "b-c"),
            ("a-b-c-b-c", "##a-*-*-", "c"),
            ("a-b-c-b-c", "%-*-*-c", "a-b"),
            ("a-b-c-b-c", "%%-*-*-c", "a"),
            ("a-b-c-b-c", "#a*c*c*c", "a-b-c-b-c"),
            ("a-b-c-b-c", "#*b*c*", "-b-c"),
            ("a-b-c-b-c", "#*c*b*", "-c"),
            ("a-b-c-b-c", "%*b*c*", "a-b-c-"),
            ("a-b-c-b-c", "%*c*b*", "a-b-"),
            ("日本語.txt", "#*本", "語.txt"),
            ("日本語.txt", "%%本*", "日"),
        ];
        for (value, expansion, left) in rows {
            assert_eq!(
                expand(value, expansion),
                left,
                "${{X{expansion}}} of {value}"
            );
        }
    }

    #[test]
    fn a_star_that_is_not_in_stars_is_literal() {
        for kind in [Trim::ShortestPrefix, Trim::LongestPrefix] {
            assert_eq!(trim(b"*a", b"*", &[], kind), b"a");
            assert_eq!(trim(b"a*", b"*", &[], kind), b"a*");
        }
        for kind in [Trim::ShortestSuffix, Trim::LongestSuffix] {
            assert_eq!(trim(b"*a", b"*", &[], kind), b"*a");
            assert_eq!(trim(b"a*", b"*", &[], kind), b"a");
        }
        // `"*".*` in a script.
        assert_eq!(
            trim(b"*.tar.gz", b"*.*", &[2], Trim::ShortestPrefix),
            b"tar.gz"
        );
        assert_eq!(trim(b"*.tar.gz", b"*.*", &[2], Trim::LongestPrefix), b"");
        assert_eq!(
            trim(b"a.tar.gz", b"*.*", &[2], Trim::LongestPrefix),
            b"a.tar.gz"
        );
    }

    /// Whether `pattern` matches all of `text`. `None` is a star.
    fn matches(pattern: &[Option<u8>], text: &[u8]) -> bool {
        match pattern.split_first() {
            None => text.is_empty(),
            Some((None, rest)) => (0..=text.len()).any(|skipped| matches(rest, &text[skipped..])),
            Some((Some(byte), rest)) => text.first() == Some(byte) && matches(rest, &text[1..]),
        }
    }

    /// What [`trim`] returns, found by trying every place to cut `value`.
    fn reference<'v>(value: &'v [u8], pattern: &[Option<u8>], kind: Trim) -> &'v [u8] {
        let mut cuts = 0..=value.len();
        let prefix = |&cut: &usize| matches(pattern, &value[..cut]);
        let suffix = |&cut: &usize| matches(pattern, &value[cut..]);
        match kind {
            Trim::ShortestPrefix => cuts.find(prefix).map(|cut| &value[cut..]),
            Trim::LongestPrefix => cuts.rfind(prefix).map(|cut| &value[cut..]),
            Trim::ShortestSuffix => cuts.rfind(suffix).map(|cut| &value[..cut]),
            Trim::LongestSuffix => cuts.find(suffix).map(|cut| &value[..cut]),
        }
        .unwrap_or(value)
    }

    /// Every sequence of at most `longest` units of `alphabet`.
    fn sequences<T: Copy>(alphabet: &[T], longest: usize) -> Vec<Vec<T>> {
        let mut all = vec![vec![]];
        let mut from = 0;
        for _ in 0..longest {
            let until = all.len();
            for shorter in from..until {
                for &unit in alphabet {
                    let mut sequence = all[shorter].clone();
                    sequence.push(unit);
                    all.push(sequence);
                }
            }
            from = until;
        }
        all
    }

    #[test]
    #[cfg_attr(miri, ignore = "six million calls take Miri hours")]
    fn agrees_with_trying_every_cut() {
        let values = sequences(b"ab/", 6);
        for units in sequences(&[Some(b'a'), Some(b'b'), Some(b'/'), None], 5) {
            let pattern: Vec<u8> = units.iter().map(|unit| unit.unwrap_or(b'*')).collect();
            let stars: Vec<u32> = (0..units.len() as u32)
                .filter(|&at| units[at as usize].is_none())
                .collect();
            for value in &values {
                for kind in KINDS {
                    let left = trim(value, &pattern, &stars, kind);
                    let expected = reference(value, &units, kind);
                    assert!(
                        left == expected,
                        "{kind:?} of {} by {} leaves {} and not {}",
                        value.escape_ascii(),
                        pattern.escape_ascii(),
                        left.escape_ascii(),
                        expected.escape_ascii(),
                    );
                }
            }
        }
    }

    #[test]
    fn offsets_that_are_not_stars_are_ignored() {
        // The offsets, and those of them that are stars in a pattern of 3 bytes.
        let rows: [(&[u32], &[u32]); 8] = [
            (&[3], &[]),
            (&[u32::MAX], &[]),
            (&[1, 1], &[1]),
            (&[2, 1], &[2]),
            (&[1, 0, 2], &[1]),
            (&[0, 7, 2], &[0]),
            (&[0, 1, 2, 3], &[0, 1, 2]),
            (&[u32::MAX, 0], &[]),
        ];
        for (offsets, stars) in rows {
            for value in [&b"a*b"[..], b"", b"ab", b"*b", b"a*", b"a*bab", b"ba*ba*b"] {
                for kind in KINDS {
                    assert_eq!(
                        trim(value, b"a*b", offsets, kind),
                        trim(value, b"a*b", stars, kind),
                        "{kind:?} of {} with {offsets:?}",
                        value.escape_ascii(),
                    );
                }
            }
        }
        for kind in KINDS {
            assert_eq!(trim(b"ab", b"", &[0], kind), b"ab");
        }
    }

    /// Ends at once only if no search starts again for each byte of the value or for each star.
    #[test]
    #[cfg_attr(miri, ignore = "megabytes take Miri too long")]
    fn a_megabyte_and_half_a_million_stars() {
        let len = 1 << 20;
        let value = vec![b'a'; len];
        for kind in KINDS {
            assert_eq!(trim(&value, b"*b", &[0], kind).len(), len);
            assert_eq!(trim(&value, b"*a*b*a*", &[0, 2, 4, 6], kind).len(), len);
        }
        let pattern = b"*a".repeat(len / 2);
        let stars: Vec<u32> = (0..len as u32).step_by(2).collect();
        let left = |kind| trim(&value, &pattern, &stars, kind).len();
        assert_eq!(left(Trim::ShortestPrefix), len / 2);
        assert_eq!(left(Trim::LongestPrefix), 0);
        assert_eq!(left(Trim::ShortestSuffix), len / 2);
        assert_eq!(left(Trim::LongestSuffix), 0);
    }
}

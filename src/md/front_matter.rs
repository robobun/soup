//! Front matter: the block that a Markdown document can start with, between two lines of `---` (YAML) or of `+++`
//! (TOML). The parser does not know it: CommonMark reads the first `---` as a thematic break and the last as the
//! underline of a heading. A consumer takes the block away before it gives the document to the parser.
//!
//! The delimiters are those of Prettier (`src/main/front-matter/parse.js`) and of `bun fmt`
//! (`src/format/front_matter.rs`). Those keep a block in any language as it is. Here the language is one that the
//! block is parsed in, so a first line of `---js` starts no front matter.

use core::ops::Range;

use bun_core::strings;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Language {
    Yaml,
    Toml,
}

/// The ranges are offsets into the text that was searched.
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct FrontMatter {
    pub language: Language,
    /// The lines between the two delimiters.
    pub value: Range<usize>,
    /// Where the document goes on: behind the line of the closing delimiter.
    pub end: usize,
}

const BOM: &[u8] = b"\xEF\xBB\xBF";

/// The front matter that `text` starts with.
///
/// The first line is `---` or `+++`, and `yaml` or `toml` can follow it. The block ends at the next line that is the
/// same delimiter, or `...` for YAML. A delimiter is three characters, and only spaces and tabs follow it on its
/// line: `----` is a thematic break. A block that no line ends is not front matter.
pub fn find(text: &[u8]) -> Option<FrontMatter> {
    let start = if text.starts_with(BOM) { BOM.len() } else { 0 };
    let (opening, value_start) = line_at(text, start);
    let delimiter: &[u8] = match opening.get(..3)? {
        b"---" => b"---",
        b"+++" => b"+++",
        _ => return None,
    };
    let language = match strings::trim(&opening[3..], b" \t") {
        b"" if delimiter == b"+++" => Language::Toml,
        b"" | b"yaml" => Language::Yaml,
        b"toml" => Language::Toml,
        _ => return None,
    };
    let mut line_start = value_start;
    while line_start < text.len() {
        let (line, next) = line_at(text, line_start);
        let line = strings::trim_right(line, b" \t");
        if line == delimiter || (language == Language::Yaml && line == b"...") {
            return Some(FrontMatter {
                language,
                value: value_start..line_start,
                end: next,
            });
        }
        line_start = next;
    }
    None
}

/// `text` without the front matter that it starts with.
pub fn content(text: &[u8]) -> &[u8] {
    match find(text) {
        Some(found) => &text[found.end..],
        None => text,
    }
}

/// The line at `from` without its line break, and where the next line starts.
fn line_at(text: &[u8], from: usize) -> (&[u8], usize) {
    let rest = &text[from..];
    match strings::index_of_char_usize(rest, b'\n') {
        Some(at) => {
            let line = &rest[..at];
            (line.strip_suffix(b"\r").unwrap_or(line), from + at + 1)
        }
        None => (rest, text.len()),
    }
}

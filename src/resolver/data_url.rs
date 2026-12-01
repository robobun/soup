use std::borrow::Cow;

use bun_core::strings;
use bun_http_types::MimeType as mime_type;

struct PercentEncoding;

/// possible errors for decode and encode
#[derive(thiserror::Error, Debug, Clone, Copy, PartialEq, Eq)]
pub enum EncodeError {
    #[error("InvalidCharacter")]
    InvalidCharacter,
    #[error("OutOfMemory")]
    OutOfMemory,
}

/// Error set of [`DataURL::parse`] / [`DataURL::parse_without_check`].
#[derive(thiserror::Error, strum::IntoStaticStr, Debug, Clone, Copy, PartialEq, Eq)]
pub enum ParseDataURLError {
    #[error("InvalidDataURL")]
    InvalidDataURL,
}

impl ParseDataURLError {
    /// Returns the error name string.
    pub fn name(self) -> &'static str {
        self.into()
    }
}

/// Error set of [`DataURL::decode_data`]: `EncodeError || error{Base64DecodeError}`.
#[derive(thiserror::Error, strum::IntoStaticStr, Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecodeDataError {
    #[error("InvalidCharacter")]
    InvalidCharacter,
    #[error("OutOfMemory")]
    OutOfMemory,
    #[error("Base64DecodeError")]
    Base64DecodeError,
}

impl DecodeDataError {
    /// Returns the error name string.
    pub fn name(self) -> &'static str {
        self.into()
    }
}

impl From<EncodeError> for DecodeDataError {
    fn from(e: EncodeError) -> Self {
        match e {
            EncodeError::InvalidCharacter => Self::InvalidCharacter,
            EncodeError::OutOfMemory => Self::OutOfMemory,
        }
    }
}

impl PercentEncoding {
    /// returns true if str starts with a valid path character or a percent encoded octet
    fn is_pchar(str: &[u8]) -> bool {
        debug_assert!(!str.is_empty());
        match str[0] {
            b'a'..=b'z'
            | b'A'..=b'Z'
            | b'0'..=b'9'
            | b'-'
            | b'.'
            | b'_'
            | b'~'
            | b'!'
            | b'$'
            | b'&'
            | b'\''
            | b'('
            | b')'
            | b'*'
            | b'+'
            | b','
            | b';'
            | b'='
            | b':'
            | b'@' => true,
            b'%' => str.len() >= 3 && str[1].is_ascii_hexdigit() && str[2].is_ascii_hexdigit(),
            _ => false,
        }
    }

    /// Replaces percent encoded entities within `path` without throwing an error if other URL unsafe characters are present
    fn decode_unstrict(path: &[u8]) -> Result<Option<Vec<u8>>, EncodeError> {
        Self::decode(path, false)
    }

    fn decode(path: &[u8], strict: bool) -> Result<Option<Vec<u8>>, EncodeError> {
        let mut ret: Option<Vec<u8>> = None;
        // errdefer: `ret` is a Vec — drops automatically on `?` error path
        let mut ret_index: usize = 0;
        let mut i: usize = 0;

        while i < path.len() {
            if path[i] == b'%'
                && path[i..].len() >= 3
                && path[i + 1].is_ascii_hexdigit()
                && path[i + 2].is_ascii_hexdigit()
            {
                if ret.is_none() {
                    let mut buf = vec![0u8; path.len()];
                    buf[..i].copy_from_slice(&path[0..i]);
                    ret = Some(buf);
                    ret_index = i;
                }

                // charToDigit can't fail because the chars are validated earlier
                ret.as_mut().unwrap()[ret_index] =
                    bun_core::fmt::hex_pair_value(path[i + 1], path[i + 2]).unwrap();
                ret_index += 1;
                i += 2;
            } else if path[i] != b'/' && !Self::is_pchar(&path[i..]) && strict {
                return Err(EncodeError::InvalidCharacter);
            } else if let Some(some) = ret.as_mut() {
                some[ret_index] = path[i];
                ret_index += 1;
            }

            i += 1;
        }

        if let Some(mut some) = ret {
            some.truncate(ret_index);
            return Ok(Some(some));
        }
        Ok(None)
    }
}

/// TAB, LF, FF, CR, SPACE (https://infra.spec.whatwg.org/#ascii-whitespace)
const ASCII_WHITESPACE: &[u8] = b"\t\n\x0C\r ";

/// Data: URL processor step 11: `;`, optional spaces, case-insensitive `base64`.
fn strip_base64_marker(mime_type: &[u8]) -> Option<&[u8]> {
    const MARKER: &[u8] = b"base64";
    let (rest, marker) = mime_type.split_at(mime_type.len().checked_sub(MARKER.len())?);
    if !strings::eql_case_insensitive_ascii_check_length(marker, MARKER) {
        return None;
    }
    strings::trim_right(rest, b" ").strip_suffix(b";")
}

/// The `Content-Type` to expose and the decoded body, from [`DataURL::process_for_fetch`].
pub struct FetchDataURL {
    pub mime_type: Vec<u8>,
    pub body: Vec<u8>,
}

// `mime_type`/`data` are slices into the caller-provided `url` string.
// Classified as BORROW_PARAM — struct gets a lifetime parameter.
pub struct DataURL<'a> {
    pub mime_type: &'a [u8],
    pub(crate) data: &'a [u8],
    pub(crate) is_base64: bool,
}

impl<'a> DataURL<'a> {
    pub fn parse(url: &'a [u8]) -> Result<Option<DataURL<'a>>, ParseDataURLError> {
        if !url.starts_with(b"data:") {
            return Ok(None);
        }

        Ok(Some(Self::parse_without_check(url)?))
    }

    /// https://fetch.spec.whatwg.org/#data-url-processor
    pub fn parse_without_check(url: &'a [u8]) -> Result<DataURL<'a>, ParseDataURLError> {
        let comma =
            strings::index_of_char(url, b',').ok_or(ParseDataURLError::InvalidDataURL)? as usize;

        let mut parsed = DataURL {
            mime_type: strings::trim(&url[b"data:".len()..comma], ASCII_WHITESPACE),
            data: &url[comma + 1..url.len()],
            is_base64: false,
        };

        if let Some(mime_type) = strip_base64_marker(parsed.mime_type) {
            parsed.mime_type = mime_type;
            parsed.is_base64 = true;
        }

        Ok(parsed)
    }

    pub fn decode_mime_type(&self) -> bun_http_types::MimeType::MimeType {
        bun_http_types::MimeType::MimeType::init(self.mime_type)
    }

    /// The loader that the MIME type of the URL names: JavaScript, CSS or JSON. Another type names none.
    pub fn loader(&self) -> Option<bun_ast::Loader> {
        use bun_http_types::MimeType::Category;
        match self.decode_mime_type().category {
            Category::Javascript => Some(bun_ast::Loader::Js),
            Category::Css => Some(bun_ast::Loader::Css),
            Category::Json => Some(bun_ast::Loader::Json),
            _ => None,
        }
    }

    /// Decodes the data from the data URL. Always returns an owned slice.
    pub fn decode_data(&self) -> Result<Vec<u8>, DecodeDataError> {
        // `import` and the bundler also take the URL-safe alphabet.
        self.decode_data_with(|base64| {
            let decoded = bun_base64::decode_alloc(base64).ok()?;
            (decoded.len() == bun_base64::decode_len(base64)).then_some(decoded)
        })
    }

    fn decode_data_with(
        &self,
        decode_base64: impl FnOnce(&[u8]) -> Option<Vec<u8>>,
    ) -> Result<Vec<u8>, DecodeDataError> {
        let percent_decoded_owned: Option<Vec<u8>> = PercentEncoding::decode_unstrict(self.data)?;
        let percent_decoded: &[u8] = percent_decoded_owned.as_deref().unwrap_or(self.data);

        if self.is_base64 {
            return decode_base64(percent_decoded).ok_or(DecodeDataError::Base64DecodeError);
        }

        Ok(percent_decoded.to_vec())
    }

    /// https://fetch.spec.whatwg.org/#data-url-processor; `input` is the serialized URL without its fragment.
    pub fn process_for_fetch(input: &[u8]) -> Option<FetchDataURL> {
        let parsed = DataURL::parse(input).ok()??;
        let body = parsed
            .decode_data_with(|base64| bun_base64::decode_forgiving_alloc(base64).ok())
            .ok()?;

        let mut mime_type = parsed.mime_type;
        let mime_type_buf;
        if mime_type.first() == Some(&b';') {
            mime_type_buf = [b"text/plain".as_slice(), mime_type].concat();
            mime_type = &mime_type_buf;
        }

        Some(FetchDataURL {
            mime_type: bun_http_types::MimeType::serialize_mime_type(mime_type)
                .unwrap_or_else(|| b"text/plain;charset=US-ASCII".to_vec()),
            body,
        })
    }

    /// The MIME type that the `dataurl` loader writes for a file, and that the URL of a `base64` file in a CSS `url()` has.
    ///
    /// - `path` is a `data:` URL: the type it declares, as it is written.
    /// - Otherwise what the extension means, which is what `Bun.file(path).type` answers. A `text/` type without a
    ///   parameter gets `;charset=utf-8`: a browser reads the text of a `data:` URL as windows-1252 otherwise.
    /// - An extension that means nothing (none, an unknown one, `application/octet-stream`): an image by its first
    ///   bytes, then `application/octet-stream` for bytes that no text has, and `text/plain;charset=utf-8` for the rest.
    pub fn mime_type_of_file(path: &'a [u8], contents: &[u8]) -> Cow<'a, [u8]> {
        if let Ok(Some(url)) = DataURL::parse(path) {
            return Cow::Borrowed(url.mime_type);
        }
        let extension = strings::trim_leading_char(bun_paths::extension(path), b'.');
        let found = mime_type::by_extension_no_default(extension)
            .filter(|by_extension| by_extension.value != mime_type::OTHER.value)
            .or_else(|| mime_type::sniff(contents))
            .unwrap_or_else(|| match mime_type::has_binary_data_byte(contents) {
                true => mime_type::OTHER,
                false => mime_type::TEXT,
            })
            .value;
        if found.starts_with(b"text/") && !strings::contains_char(&found, b';') {
            return Cow::Owned([&found[..], b";charset=utf-8"].concat());
        }
        found
    }

    /// The `data:` URL of the `dataurl` loader, in a buffer of its own.
    pub fn encode_string_as_shortest_data_url(mime_type: &[u8], text: &[u8]) -> Vec<u8> {
        let encoding = FileEncoding::data_url(Cow::Borrowed(mime_type), text);
        let mut url = vec![0; encoding.len()];
        encoding.write(&mut url);
        url
    }

    pub fn encode_as_base64_data_url(mime_type: &[u8], bytes: &[u8]) -> Vec<u8> {
        let mut url = Vec::with_capacity(
            b"data:".len() + mime_type.len() + b";base64,".len() + bun_base64::encode_len(bytes),
        );
        url.extend_from_slice(b"data:");
        url.extend_from_slice(mime_type);
        url.extend_from_slice(b";base64,");
        bun_base64::encode_append(&mut url, bytes);
        url
    }

    /// Vite's `svgToDataURL`, except that invalid UTF-8 is base64-encoded instead of replaced with U+FFFD.
    pub fn encode_svg_as_data_url(svg: &[u8]) -> Vec<u8> {
        const MIME_TYPE: &[u8] = b"image/svg+xml";
        // Vite's `/"[^"']*'[^"]*"|'[^'"]*"[^']*'/`, i.e. a quote, then the other kind, then the first kind again.
        let has_nested_quotes = || {
            let mut quotes = svg.iter().filter(|c| matches!(c, b'"' | b'\''));
            let mut previous = quotes.next();
            while let Some(quote) = quotes.next() {
                if previous.is_some_and(|it| it != quote) && quotes.clone().any(|it| it != quote) {
                    return true;
                }
                previous = Some(quote);
            }
            false
        };
        if !strings::is_valid_utf8(svg)
            || strings::contains(svg, b"<text")
            || strings::contains(svg, b"<foreignObject")
            || has_nested_quotes()
        {
            return Self::encode_as_base64_data_url(MIME_TYPE, svg);
        }

        let text = strings::trim_js_whitespace(svg);
        let mut url = Vec::with_capacity(b"data:,".len() + MIME_TYPE.len() + text.len() * 2);
        url.extend_from_slice(b"data:");
        url.extend_from_slice(MIME_TYPE);
        url.push(b',');
        let mut at = 0;
        while at < text.len() {
            let mut end = at;
            while let len @ 1.. = strings::js_whitespace_len(&text[end..]) {
                end += len;
            }
            if end > at {
                if !(text[at - 1] == b'>' && text[end] == b'<') {
                    url.extend_from_slice(b"%20");
                }
                at = end;
                continue;
            }
            match text[at] {
                b'"' => url.push(b'\''),
                b'%' => url.extend_from_slice(b"%25"),
                b'#' => url.extend_from_slice(b"%23"),
                b'<' => url.extend_from_slice(b"%3c"),
                b'>' => url.extend_from_slice(b"%3e"),
                byte => url.push(byte),
            }
            at += 1;
        }
        url
    }
}

/// What a `dataurl` or a `base64` module exports for a file. It is measured first, so that `write` fills memory of
/// exactly `len()` bytes and allocates nothing.
///
/// The bundler, the runtime, `--no-bundle` and the ahead-of-time compiler all make the module from this, so one
/// file is one string in each of them.
pub struct FileEncoding<'a> {
    /// Written after `data:`. `None` writes the base64 text and nothing in front of it.
    mime_type: Option<Cow<'a, [u8]>>,
    bytes: &'a [u8],
    /// The other form is base64.
    percent_escaped: bool,
    /// Where the bytes start that the percent-escaped form escapes only for being last.
    trailing_start: usize,
    len: usize,
    is_ascii: bool,
    module_start: usize,
}

const BASE64_MARKER: &[u8] = b";base64,";

impl<'a> FileEncoding<'a> {
    /// The module of `loader`, which is `Loader::Dataurl` or `Loader::Base64`, for the file at `path`.
    pub fn module(loader: bun_ast::Loader, path: &'a [u8], bytes: &'a [u8]) -> Self {
        match loader {
            bun_ast::Loader::Base64 => Self::base64(bytes),
            _ => Self::data_url(DataURL::mime_type_of_file(path, bytes), bytes),
        }
    }

    /// The `data:` URL that a CSS `url()` of the file becomes. The module starts at `module_start()` of it: for
    /// `Loader::Base64` it is the base64 text alone.
    pub fn module_in_url(loader: bun_ast::Loader, path: &'a [u8], bytes: &'a [u8]) -> Self {
        let mime_type = DataURL::mime_type_of_file(path, bytes);
        match loader {
            bun_ast::Loader::Base64 => Self {
                module_start: Self::url_len(&mime_type, BASE64_MARKER.len()),
                ..Self::base64_url(mime_type, bytes)
            },
            _ => Self::data_url(mime_type, bytes),
        }
    }

    /// The bytes in base64.
    pub fn base64(bytes: &'a [u8]) -> Self {
        Self {
            mime_type: None,
            bytes,
            percent_escaped: false,
            trailing_start: bytes.len(),
            len: bun_base64::encode_len(bytes),
            is_ascii: true,
            module_start: 0,
        }
    }

    /// `data:<mime type>;base64,<bytes>`.
    pub fn base64_url(mime_type: Cow<'a, [u8]>, bytes: &'a [u8]) -> Self {
        Self {
            len: Self::url_len(
                &mime_type,
                BASE64_MARKER.len() + bun_base64::encode_len(bytes),
            ),
            is_ascii: strings::is_all_ascii(&mime_type),
            mime_type: Some(mime_type),
            bytes,
            percent_escaped: false,
            trailing_start: bytes.len(),
            module_start: 0,
        }
    }

    /// By esbuild's rule: `data:<mime type>,<bytes>` with the few characters escaped that a URL would lose, or the
    /// base64 form where that one is not longer or the bytes are not UTF-8.
    pub fn data_url(mime_type: Cow<'a, [u8]>, bytes: &'a [u8]) -> Self {
        if !strings::is_valid_utf8(bytes) {
            return Self::base64_url(mime_type, bytes);
        }
        // Each escape is two bytes more than the byte it stands for.
        let base64_body_len = BASE64_MARKER.len() + bun_base64::encode_len(bytes);
        let most_escapes = (base64_body_len - b",".len() - bytes.len() - 1) / 2;
        let trailing_start = Self::trailing_start(bytes);
        let mut escapes = 0;
        let mut seen = 0;
        for (at, byte) in bytes.iter().enumerate() {
            seen |= *byte;
            if Self::is_escaped(bytes, at, trailing_start) {
                escapes += 1;
                if escapes > most_escapes {
                    return Self::base64_url(mime_type, bytes);
                }
            }
        }
        Self {
            len: Self::url_len(&mime_type, b",".len() + bytes.len() + 2 * escapes),
            is_ascii: seen < 0x80 && strings::is_all_ascii(&mime_type),
            mime_type: Some(mime_type),
            bytes,
            percent_escaped: true,
            trailing_start,
            module_start: 0,
        }
    }

    fn url_len(mime_type: &[u8], body_len: usize) -> usize {
        b"data:".len() + mime_type.len() + body_len
    }

    /// How many bytes `write` writes.
    pub fn len(&self) -> usize {
        self.len
    }

    /// Whether `write` writes only ASCII, which the runtime puts into a string without decoding it.
    pub fn is_ascii(&self) -> bool {
        self.is_ascii
    }

    /// Where the module starts in what `write` writes. It is 0 but for the `base64` module in its URL.
    pub fn module_start(&self) -> usize {
        self.module_start
    }

    /// `destination` is `len()` bytes long.
    pub fn write(&self, destination: &mut [u8]) {
        debug_assert_eq!(destination.len(), self.len);
        let mut written = 0;
        let mut put = |part: &[u8]| {
            destination[written..written + part.len()].copy_from_slice(part);
            written += part.len();
        };
        if let Some(mime_type) = &self.mime_type {
            put(b"data:");
            put(mime_type);
            put(match self.percent_escaped {
                true => b",",
                false => BASE64_MARKER,
            });
        }
        if !self.percent_escaped {
            bun_base64::encode(&mut destination[written..], self.bytes);
            return;
        }
        let mut run_start = 0;
        for at in 0..self.bytes.len() {
            if Self::is_escaped(self.bytes, at, self.trailing_start) {
                put(&self.bytes[run_start..at]);
                let [high, low] = bun_core::fmt::hex_byte_upper(self.bytes[at]);
                put(&[b'%', high, low]);
                run_start = at + 1;
            }
        }
        put(&self.bytes[run_start..]);
    }

    /// A URL parser drops the spaces and the control characters that a URL ends with.
    fn trailing_start(text: &[u8]) -> usize {
        let mut trailing_start = text.len();
        while trailing_start > 0 {
            let c = text[trailing_start - 1];
            if c > 0x20 || c == b'\t' || c == b'\n' || c == b'\r' {
                break;
            }
            trailing_start -= 1;
        }
        trailing_start
    }

    /// The characters that do not come back out of a `data:` URL as they went in: a URL parser removes tabs and
    /// line ends, `#` starts the fragment, and `%` in front of two hex digits is an escape already. esbuild leaves
    /// a NUL as it is, which a style sheet cannot hold: CSS reads it as U+FFFD.
    fn is_escaped(text: &[u8], at: usize, trailing_start: usize) -> bool {
        let byte = text[at];
        byte == 0
            || byte == b'\t'
            || byte == b'\n'
            || byte == b'\r'
            || byte == b'#'
            || at >= trailing_start
            || (byte == b'%'
                && at + 2 < text.len()
                && text[at + 1].is_ascii_hexdigit()
                && text[at + 2].is_ascii_hexdigit())
    }
}

#[cfg(test)]
mod tests {
    use bstr::BStr;

    use super::*;

    /// Round-trips a data URL produced by `encode_string_as_shortest_data_url`
    /// back through `parse` + `decode_data` and asserts the original bytes.
    fn round_trip(mime_type: &[u8], text: &[u8]) -> DataURL<'static> {
        let url = DataURL::encode_string_as_shortest_data_url(mime_type, text);
        let url: &'static [u8] = Vec::leak(url);
        let parsed = DataURL::parse(url)
            .expect("emitted data URL must parse")
            .expect("emitted data URL must start with data:");
        assert_eq!(parsed.mime_type, mime_type);
        let decoded = parsed.decode_data().expect("emitted data URL must decode");
        assert_eq!(decoded, text);
        parsed
    }

    #[test]
    fn shortest_data_url_percent_path() {
        // Plain ASCII: percent-escaped form is shorter than base64.
        let url = DataURL::encode_string_as_shortest_data_url(b"text/plain", b"hello");
        assert_eq!(url, b"data:text/plain,hello");
        round_trip(b"text/plain", b"hello");
    }

    #[test]
    fn shortest_data_url_base64_fallback_invalid_utf8() {
        // Non-UTF-8 input makes the percent-escape path bail; the fallback
        // must emit a real base64 payload.
        let text: &[u8] = &[0xff, 0xfe, 0x00, 0x01, b'a', 0x80];
        let url = DataURL::encode_string_as_shortest_data_url(b"application/octet-stream", text);
        assert!(url.starts_with(b"data:application/octet-stream;base64,"));
        let parsed = round_trip(b"application/octet-stream", text);
        assert!(parsed.is_base64);
    }

    fn written(encoding: &FileEncoding<'_>) -> Vec<u8> {
        let mut text = vec![0; encoding.len()];
        encoding.write(&mut text);
        assert_eq!(encoding.is_ascii(), text.is_ascii());
        text
    }

    fn data_url_of_file(path: &str, bytes: &[u8]) -> Vec<u8> {
        let dataurl = bun_ast::Loader::Dataurl;
        let url = written(&FileEncoding::module(dataurl, path.as_bytes(), bytes));
        let in_url = FileEncoding::module_in_url(dataurl, path.as_bytes(), bytes);
        assert_eq!(in_url.module_start(), 0);
        assert_eq!(url, written(&in_url));
        let mime_type = DataURL::mime_type_of_file(path.as_bytes(), bytes);
        assert_eq!(
            url,
            DataURL::encode_string_as_shortest_data_url(&mime_type, bytes)
        );
        url
    }

    const PNG: &[u8] = &[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

    /// The answers of esbuild 0.21.5 for `--loader:<extension>=dataurl`.
    #[test]
    fn data_url_of_a_file_is_the_one_of_esbuild() {
        let long_text = [&[b'a'; 512][..], b"\x01b"].concat();
        let long_url = [&b"data:text/plain;charset=utf-8,"[..], &long_text].concat();
        let long_binary_url = [&b"data:application/octet-stream,"[..], &long_text[1..]].concat();
        let cases: &[(&str, &[u8], &[u8])] = &[
            ("empty.txt", b"", b"data:text/plain;charset=utf-8,"),
            ("hello.txt", b"hello", b"data:text/plain;charset=utf-8,hello"),
            ("space-lf.txt", b" \n", b"data:text/plain;charset=utf-8, %0A"),
            ("lf3.txt", b"\n\n\n", b"data:text/plain;charset=utf-8,%0A%0A%0A"),
            ("lf4.txt", b"\n\n\n\n", b"data:text/plain;charset=utf-8,%0A%0A%0A%0A"),
            // As long as the base64 form: that one wins.
            ("lf5.txt", b"\n\n\n\n\n", b"data:text/plain;charset=utf-8;base64,CgoKCgo="),
            ("lf6.txt", b"\n\n\n\n\n\n", b"data:text/plain;charset=utf-8;base64,CgoKCgoK"),
            ("ff.txt", b"\xff", b"data:text/plain;charset=utf-8;base64,/w=="),
            ("utf8-bom.txt", b"\xef\xbb\xbfhi", b"data:text/plain;charset=utf-8,\xef\xbb\xbfhi"),
            ("hash.txt", b"a#b", b"data:text/plain;charset=utf-8,a%23b"),
            (
                "percent.txt",
                b"%, %4, %41, %411, %zz, 100%",
                b"data:text/plain;charset=utf-8,%, %4, %2541, %25411, %zz, 100%",
            ),
            // An escape as it is read: `%` and two hex digits behind it, at the end of the file too.
            ("percent-at-the-end.txt", b"a%41", b"data:text/plain;charset=utf-8,a%2541"),
            ("percent-cut-off.txt", b"a%4", b"data:text/plain;charset=utf-8,a%4"),
            ("trailing.txt", b"a b  ", b"data:text/plain;charset=utf-8,a b%20%20"),
            ("tab-cr.txt", b"a\tb\r\nc", b"data:text/plain;charset=utf-8,a%09b%0D%0Ac"),
            (
                "unicode.txt",
                "h\u{e9}llo \u{1f600}".as_bytes(),
                "data:text/plain;charset=utf-8,h\u{e9}llo \u{1f600}".as_bytes(),
            ),
            (
                "crlf.txt?dataurl",
                b"\r\nhello world\r\n",
                b"data:text/plain;charset=utf-8,%0D%0Ahello world%0D%0A",
            ),
            ("png.bin", PNG, b"data:image/png;base64,iVBORw0KGgo="),
            ("png.unknownext", PNG, b"data:image/png;base64,iVBORw0KGgo="),
            ("UPPER.PNG", PNG, b"data:image/png;base64,iVBORw0KGgo="),
            ("text.unknownext", b"just text", b"data:text/plain;charset=utf-8,just text"),
            ("binary.unknownext", b"\x00\x01\x02\x03", b"data:application/octet-stream,%00%01%02%03"),
            ("controls.unknownext", b"a\x01\x02 \x1f", b"data:application/octet-stream,a%01%02%20%1F"),
            // A byte that no text has, in the first 512 bytes and behind them.
            ("0x08.unknownext", b"ab\x08cd", b"data:application/octet-stream,ab\x08cd"),
            ("0x0b.unknownext", b"ab\x0bcd", b"data:application/octet-stream,ab\x0bcd"),
            ("0x0e.unknownext", b"ab\x0ecd", b"data:application/octet-stream,ab\x0ecd"),
            ("0x1a.unknownext", b"ab\x1acd", b"data:application/octet-stream,ab\x1acd"),
            ("0x1c.unknownext", b"ab\x1ccd", b"data:application/octet-stream,ab\x1ccd"),
            ("0x1f.unknownext", b"ab\x1fcd", b"data:application/octet-stream,ab\x1fcd"),
            ("0x0c.unknownext", b"ab\x0ccd", b"data:text/plain;charset=utf-8,ab\x0ccd"),
            ("0x1b.unknownext", b"ab\x1bcd", b"data:text/plain;charset=utf-8,ab\x1bcd"),
            ("0x7f.unknownext", b"ab\x7fcd", b"data:text/plain;charset=utf-8,ab\x7fcd"),
            ("0x80.unknownext", b"ab\x80cd", b"data:text/plain;charset=utf-8;base64,YWKAY2Q="),
            ("512.unknownext", &long_text, &long_url),
            ("511.unknownext", &long_text[1..], &long_binary_url),
            ("noext", b"no extension", b"data:text/plain;charset=utf-8,no extension"),
            ("bm.unknownext", b"BMW", b"data:image/bmp,BMW"),
            (
                "logo.svg",
                br##"<svg xmlns="http://www.w3.org/2000/svg"><rect fill="#f00"/></svg>"##,
                br#"data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"><rect fill="%23f00"/></svg>"#,
            ),
            ("a.css", b"css", b"data:text/css;charset=utf-8,css"),
            ("a.eot", b"eot", b"data:application/vnd.ms-fontobject,eot"),
            ("a.gif", b"gif", b"data:image/gif,gif"),
            ("a.htm", b"htm", b"data:text/html;charset=utf-8,htm"),
            ("a.html", b"html", b"data:text/html;charset=utf-8,html"),
            ("a.jpeg", b"jpeg", b"data:image/jpeg,jpeg"),
            ("a.jpg", b"jpg", b"data:image/jpeg,jpg"),
            ("a.js", b"js", b"data:text/javascript;charset=utf-8,js"),
            ("a.json", b"json", b"data:application/json;charset=utf-8,json"),
            ("a.md", b"md", b"data:text/markdown;charset=utf-8,md"),
            ("a.mjs", b"mjs", b"data:text/javascript;charset=utf-8,mjs"),
            ("a.otf", b"otf", b"data:font/otf,otf"),
            ("a.pdf", b"pdf", b"data:application/pdf,pdf"),
            ("a.png", b"png", b"data:image/png,png"),
            ("a.ttf", b"ttf", b"data:font/ttf,ttf"),
            ("a.wasm", b"wasm", b"data:application/wasm,wasm"),
            ("a.webp", b"webp", b"data:image/webp,webp"),
            ("a.woff", b"woff", b"data:font/woff,woff"),
            ("a.woff2", b"woff2", b"data:font/woff2,woff2"),
            ("a.avif", b"avif", b"data:image/avif,avif"),
            ("a.webmanifest", b"{}", b"data:application/manifest+json,{}"),
        ];
        for (path, bytes, url) in cases {
            assert_eq!(
                BStr::new(&data_url_of_file(path, bytes)),
                BStr::new(url),
                "{path}"
            );
        }
    }

    /// Where esbuild 0.21.5 answers another string. But for the first row it has the same bytes under another type:
    /// Bun asks its table first, which is what `Bun.file(path).type` answers, and looks for an image alone in the bytes.
    #[test]
    fn data_url_of_a_file_where_it_is_not_the_one_of_esbuild() {
        let cases: &[(&str, &[u8], &[u8])] = &[
            // esbuild leaves the NUL as it is. A style sheet cannot hold one.
            (
                "nul.unknownext",
                b"a\x00b",
                b"data:application/octet-stream,a%00b",
            ),
            ("nul.txt", b"a\x00b", b"data:text/plain;charset=utf-8,a%00b"),
            (
                "utf16le-bom.txt",
                b"\xff\xfeh\x00i\x00",
                b"data:text/plain;charset=utf-8;base64,//5oAGkA",
            ),
            ("a.xml", b"xml", b"data:application/xml,xml"),
            ("a.xhtml", b"xhtml", b"data:application/xhtml+xml,xhtml"),
            ("a.csv", b"a,b", b"data:text/csv;charset=utf-8,a,b"),
            ("a.ts", b"ts", b"data:text/javascript;charset=utf-8,ts"),
            ("a.sfnt", b"sfnt", b"data:text/plain;charset=utf-8,sfnt"),
            (
                "page.unknownext",
                b"<html></html>",
                b"data:text/plain;charset=utf-8,<html></html>",
            ),
            // esbuild knows more kinds of file by their first bytes: this one is `image/webp` there.
            (
                "riff.unknownext",
                b"RIFFabcdWEBPVP8 ",
                b"data:text/plain;charset=utf-8,RIFFabcdWEBPVP8%20",
            ),
        ];
        for (path, bytes, url) in cases {
            assert_eq!(
                BStr::new(&data_url_of_file(path, bytes)),
                BStr::new(url),
                "{path}"
            );
        }
    }

    #[test]
    fn a_data_url_gives_the_type_that_it_declares() {
        for (url, mime_type) in [
            ("data:text/csv,a,b.png", "text/csv"),
            (
                "data:text/csv;charset=utf-8;base64,YSxi",
                "text/csv;charset=utf-8",
            ),
            ("data:,a.png", ""),
        ] {
            let found = DataURL::mime_type_of_file(url.as_bytes(), PNG);
            assert_eq!(BStr::new(&found), mime_type, "{url}");
        }
    }

    #[test]
    fn base64_of_a_file() {
        let base64 = bun_ast::Loader::Base64;
        for (bytes, text) in [
            (&b""[..], &b""[..]),
            (b"hello", b"aGVsbG8="),
            (b"\x00\xff\x80\x7f", b"AP+Afw=="),
            (b"\xef\xbb\xbfhi", b"77u/aGk="),
        ] {
            let alone = FileEncoding::module(base64, b"/a.png", bytes);
            assert_eq!(alone.module_start(), 0);
            assert_eq!(written(&alone), text);

            let in_url = FileEncoding::module_in_url(base64, b"/a.png", bytes);
            let url = written(&in_url);
            assert_eq!(&url[..in_url.module_start()], b"data:image/png;base64,");
            assert_eq!(&url[in_url.module_start()..], text);
        }
    }

    #[test]
    fn a_type_that_is_not_ascii_makes_the_url_not_ascii() {
        let mime_type = || Cow::Borrowed("text/\u{e9}".as_bytes());
        assert!(!FileEncoding::base64_url(mime_type(), b"a").is_ascii());
        assert!(!FileEncoding::data_url(mime_type(), b"a").is_ascii());
        assert!(!FileEncoding::data_url(mime_type(), b"\xff").is_ascii());
        assert!(FileEncoding::base64(b"\xff").is_ascii());
    }

    #[test]
    fn base64_marker_is_case_insensitive_and_space_tolerant() {
        for url in [
            &b"data:text/plain;base64,aGk="[..],
            b"data:text/plain;BASE64,aGk=",
            b"data:text/plain;Base64,aGk=",
            b"data:text/plain; base64,aGk=",
            b"data:text/plain;base64 ,aGk=",
            b"data: text/plain;  bAsE64  ,aGk=",
        ] {
            let parsed = DataURL::parse(url).unwrap().unwrap();
            assert!(parsed.is_base64, "{}", String::from_utf8_lossy(url));
            assert_eq!(parsed.mime_type, b"text/plain");
            assert_eq!(parsed.decode_data().unwrap(), b"hi");
        }

        let parsed = DataURL::parse(b"data:;base64,aGk=").unwrap().unwrap();
        assert!(parsed.is_base64);
        assert_eq!(parsed.mime_type, b"");

        for url in [
            &b"data:text/plain;base64x,aGk="[..],
            b"data:text/plain;charset=base64,aGk=",
            b"data:text/plain base64,aGk=",
            b"data:base64,aGk=",
            b"data:text/plain;base 64,aGk=",
        ] {
            let parsed = DataURL::parse(url).unwrap().unwrap();
            assert!(!parsed.is_base64, "{}", String::from_utf8_lossy(url));
            assert_eq!(parsed.decode_data().unwrap(), b"aGk=");
        }
    }

    #[test]
    fn shortest_data_url_base64_fallback_when_shorter() {
        // Every byte needs escaping (3 bytes each) so base64 (4/3 per byte)
        // wins and the fallback path is taken.
        let text = vec![b'\n'; 96];
        let url = DataURL::encode_string_as_shortest_data_url(b"text/plain", &text);
        assert!(url.starts_with(b"data:text/plain;base64,"));
        // 96 bytes -> 128 base64 chars, no padding.
        assert_eq!(url.len(), b"data:text/plain;base64,".len() + 128);
        let parsed = round_trip(b"text/plain", &text);
        assert!(parsed.is_base64);
    }
}

//! The `integrity` option of `fetch()`: <https://w3c.github.io/webappsec-subresource-integrity/>.

use bun_base64::zig_base64::{STANDARD, STANDARD_NO_PAD};
use bun_core::String as BunString;
use bun_core::strings;
use bun_jsc::{self as jsc, JSGlobalObject, JSValue, JsResult, StringJsc as _};
use bun_sha_hmac::sha;

const MAX_DIGEST_LEN: usize = sha::SHA512::DIGEST;
/// The base64 digits of a SHA-512 digest, with padding.
const MAX_BASE64_LEN: usize = MAX_DIGEST_LEN.div_ceil(3) * 4;

/// A hash algorithm that integrity metadata can name. The order is the strength: the weakest is first.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Algorithm {
    Sha256,
    Sha384,
    Sha512,
}

impl Algorithm {
    const ALL: [Algorithm; 3] = [Algorithm::Sha256, Algorithm::Sha384, Algorithm::Sha512];

    fn named(name: &[u8]) -> Option<Algorithm> {
        Self::ALL.into_iter().find(|algorithm| {
            strings::eql_case_insensitive_ascii(name, algorithm.name().as_bytes(), true)
        })
    }

    fn name(self) -> &'static str {
        match self {
            Algorithm::Sha256 => "sha256",
            Algorithm::Sha384 => "sha384",
            Algorithm::Sha512 => "sha512",
        }
    }

    fn digest_len(self) -> usize {
        match self {
            Algorithm::Sha256 => sha::SHA256::DIGEST,
            Algorithm::Sha384 => sha::SHA384::DIGEST,
            Algorithm::Sha512 => sha::SHA512::DIGEST,
        }
    }

    /// The digest of `bytes`, in the first `digest_len()` bytes of the result.
    fn digest(self, bytes: &[u8]) -> [u8; MAX_DIGEST_LEN] {
        let mut out = [0u8; MAX_DIGEST_LEN];
        macro_rules! hash {
            ($Hasher:ty) => {{
                let mut digest = [0u8; <$Hasher>::DIGEST];
                let mut hasher = <$Hasher>::init();
                hasher.update(bytes);
                hasher.r#final(&mut digest);
                out[..digest.len()].copy_from_slice(&digest);
            }};
        }
        match self {
            Algorithm::Sha256 => hash!(sha::SHA256),
            Algorithm::Sha384 => hash!(sha::SHA384),
            Algorithm::Sha512 => hash!(sha::SHA512),
        }
        out
    }
}

/// Integrity metadata that is not the empty string, parsed: the digests of the strongest algorithm that it names.
pub(crate) struct Metadata {
    /// `None`: the metadata names no supported algorithm, so every body matches.
    algorithm: Option<Algorithm>,
    /// The values of `algorithm` that are one of its digests. With none of them, no body matches.
    digests: Vec<[u8; MAX_DIGEST_LEN]>,
    /// From [`Self::hash`]: the digest of a body, and where that body is. [`Self::check`] uses it for that body only.
    hashed: Option<(core::ops::Range<usize>, [u8; MAX_DIGEST_LEN])>,
}

/// [`Metadata::check`] hashes a body up to this long where it is called. The SHA-256 pass over it takes about as
/// long as the way to a thread of the work pool and back (16 µs), and the SHA-512 pass twice as long.
const INLINE_HASH_MAX_LEN: usize = 32 * 1024;

/// Why a fetch with `integrity` does not give its caller a `Response`.
pub(crate) enum Failure {
    /// The body does not have a digest that the metadata lists. `digest` is the one that it has.
    Mismatch {
        algorithm: Algorithm,
        digest: [u8; MAX_DIGEST_LEN],
    },
    /// The strongest algorithm in the metadata has no value that is one of its digests.
    NoValidDigest(Algorithm),
    /// The response has no body: <https://fetch.spec.whatwg.org/#main-fetch>, step 22.
    NullBody,
    /// A kind of request whose whole response body fetch() does not have before the promise settles.
    Unsupported,
}

impl Metadata {
    /// `None` for the empty string, which asks for no check.
    pub(crate) fn parse(metadata: &[u8]) -> Option<Box<Metadata>> {
        if metadata.is_empty() {
            return None;
        }
        let mut parsed = Metadata {
            algorithm: None,
            digests: Vec::new(),
            hashed: None,
        };
        for token in strings::tokenize_any(metadata, b" \t\n\x0C\r") {
            let expression = match strings::index_of_char_usize(token, b'?') {
                Some(options) => &token[..options],
                None => token,
            };
            let (name, value) =
                strings::split_once_char(expression, b'-').unwrap_or((expression, &[]));
            let Some(algorithm) = Algorithm::named(name) else {
                continue;
            };
            if parsed
                .algorithm
                .is_some_and(|strongest| algorithm < strongest)
            {
                continue;
            }
            if parsed.algorithm != Some(algorithm) {
                parsed.algorithm = Some(algorithm);
                parsed.digests.clear();
            }
            // A value that is not a digest of its algorithm adds nothing, but its algorithm still counts as named.
            if let Some(digest) = decode_digest(algorithm, value) {
                parsed.digests.push(digest);
            }
        }
        Some(Box::new(parsed))
    }

    /// [`Self::parse`] of the `integrity` member of a `RequestInit`, or of what a `Request` stores.
    pub(crate) fn from_string(metadata: &BunString) -> Option<Box<Metadata>> {
        if metadata.is_empty() {
            return None;
        }
        Self::parse(metadata.to_utf8().slice())
    }

    /// Whether [`Self::check`] reads the body. It does not when nothing, or everything, matches the metadata.
    pub(crate) fn hashes_body(&self) -> bool {
        self.algorithm.is_some() && !self.digests.is_empty()
    }

    /// Whether a body of `len` bytes is one to [`Self::hash`] off the JS thread before [`Self::check`] gets it.
    pub(crate) fn is_long_to_hash(&self, len: usize) -> bool {
        len > INLINE_HASH_MAX_LEN && self.hashes_body() && self.hashed.is_none()
    }

    /// Does the SHA pass of [`Self::check`] ahead of it, for a `body` that is not moved or changed in between.
    pub(crate) fn hash(&mut self, body: &[u8]) {
        if let Some(algorithm) = self.algorithm.filter(|_| self.hashes_body()) {
            self.hashed = Some((place_of(body), algorithm.digest(body)));
        }
    }

    /// Whether `body` is what the metadata allows. The body is hashed once, and not at all when nothing can match it.
    pub(crate) fn check(&self, body: &[u8]) -> Result<(), Failure> {
        let Some(algorithm) = self.algorithm else {
            return Ok(());
        };
        if self.digests.is_empty() {
            return Err(Failure::NoValidDigest(algorithm));
        }
        let digest = match &self.hashed {
            Some((place, digest)) if *place == place_of(body) => *digest,
            _ => algorithm.digest(body),
        };
        let len = algorithm.digest_len();
        if self
            .digests
            .iter()
            .any(|expected| expected[..len] == digest[..len])
        {
            return Ok(());
        }
        Err(Failure::Mismatch { algorithm, digest })
    }
}

/// The addresses of `body`, which tell the buffer that [`Metadata::hash`] got from every other one.
fn place_of(body: &[u8]) -> core::ops::Range<usize> {
    let place = body.as_ptr_range();
    place.start.addr()..place.end.addr()
}

/// The bytes of `value` when it is the base64 or base64url form of one digest of `algorithm`, with or without padding.
fn decode_digest(algorithm: Algorithm, value: &[u8]) -> Option<[u8; MAX_DIGEST_LEN]> {
    let mut buffer = [0u8; MAX_BASE64_LEN];
    let standard = buffer.get_mut(..value.len())?;
    for (to, &from) in standard.iter_mut().zip(value) {
        *to = match from {
            b'-' => b'+',
            b'_' => b'/',
            other => other,
        };
    }
    let mut digits: &[u8] = standard;
    for _ in 0..2 {
        if let [rest @ .., b'='] = digits {
            digits = rest;
        }
    }
    let decoder = &STANDARD_NO_PAD.decoder;
    let len = algorithm.digest_len();
    if decoder.calc_size_for_slice(digits).ok()? != len {
        return None;
    }
    let mut digest = [0u8; MAX_DIGEST_LEN];
    decoder.decode(&mut digest[..len], digits).ok()?;
    Some(digest)
}

impl Failure {
    /// The `TypeError` that fetch() rejects with. It has no `errno`: the request itself did not fail.
    /// `url` is the URL of the response, or of the request when there is no response, without its userinfo.
    pub(crate) fn to_js(&self, global: &JSGlobalObject, url: &BunString) -> JSValue {
        self.to_error(global, url)
            .unwrap_or_else(|err| global.take_exception(err))
    }

    fn to_error(&self, global: &JSGlobalObject, url: &BunString) -> JsResult<JSValue> {
        let code = jsc::ErrorCode::INTEGRITY_CHECK_FAILED;
        let error = match self {
            Failure::Mismatch { algorithm, digest } => {
                let mut base64 = [0u8; MAX_BASE64_LEN];
                let digest = STANDARD
                    .encoder
                    .encode(&mut base64, &digest[..algorithm.digest_len()]);
                code.fmt(
                    global,
                    format_args!(
                        "Integrity check failed: the response body has the digest \"{}-{}\", which is not in the 'integrity' option",
                        algorithm.name(),
                        bstr::BStr::new(digest),
                    ),
                )
            }
            Failure::NoValidDigest(algorithm) => code.fmt(
                global,
                format_args!(
                    "Integrity check failed: the 'integrity' option has no valid {} digest",
                    algorithm.name(),
                ),
            ),
            Failure::NullBody => code.fmt(
                global,
                format_args!(
                    "Integrity check failed: a response without a body cannot match the 'integrity' option"
                ),
            ),
            Failure::Unsupported => code.fmt(
                global,
                format_args!(
                    "Integrity check failed: fetch() cannot check the response to this kind of request against the 'integrity' option"
                ),
            ),
        };
        if !url.is_empty() {
            error.put(global, b"path".as_slice(), url.to_js(global)?);
        }
        Ok(error)
    }
}

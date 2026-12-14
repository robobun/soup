//! Signed cookie values. A signed value is the value, a `.`, and the HMAC-SHA256 of the value
//! under a secret, in base64 without padding. That is the format of the `cookie-signature`
//! package, which Express signs its cookies with.
#![forbid(unsafe_code)]

use bun_core::strings;
use bun_sha_hmac::{Algorithm, hmac};

/// The base64 of 32 bytes, without the `=` at its end.
const SIGNATURE_LEN: usize = 43;

/// `None`: BoringSSL has no memory for the HMAC.
fn signature(value: &[u8], secret: &[u8]) -> Option<[u8; SIGNATURE_LEN]> {
    let mut digest = [0u8; hmac::EVP_MAX_MD_SIZE];
    let digest = hmac::generate(secret, value, Algorithm::Sha256, &mut digest)?;
    let mut text = [0u8; SIGNATURE_LEN + 1];
    let len = bun_base64::encode(&mut text, digest);
    debug_assert_eq!(len, SIGNATURE_LEN + 1);
    Some(bun_core::bytes_at(&text, 0))
}

/// `value`, a `.` and its signature.
pub(crate) fn sign(value: &[u8], secret: &[u8]) -> Option<Vec<u8>> {
    let signature = signature(value, secret)?;
    let mut signed = Vec::with_capacity(value.len() + 1 + SIGNATURE_LEN);
    signed.extend_from_slice(value);
    signed.push(b'.');
    signed.extend_from_slice(&signature);
    Some(signed)
}

/// The value that `signed` was made of, if `secret` made its signature.
///
/// The signature is what follows the last `.`, so the value can have one. Signatures in the
/// URL-safe alphabet and with the `=` are read too: other libraries write those.
pub(crate) fn unsign<'a>(signed: &'a [u8], secret: &[u8]) -> Option<&'a [u8]> {
    let dot = strings::last_index_of_char(signed, b'.')?;
    let (value, received) = (&signed[..dot], &signed[dot + 1..]);
    let received = received.strip_suffix(b"=").unwrap_or(received);
    let mut normalized: [u8; SIGNATURE_LEN] = received.try_into().ok()?;
    for unit in &mut normalized {
        *unit = match *unit {
            b'-' => b'+',
            b'_' => b'/',
            unit => unit,
        };
    }
    // The time of the comparison must not tell how much of a forged signature is right.
    let expected = signature(value, secret)?;
    bun_boringssl_sys::constant_time_eq(&expected, &normalized).then_some(value)
}

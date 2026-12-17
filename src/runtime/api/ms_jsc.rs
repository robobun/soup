//! `Bun.ms()`: the durations of the npm package `ms`, which [`bun_core::ms`] reads and writes.

use bun_core::ms::{self, UnitName};
use bun_jsc::bindgen::{Error, JsHeap, JsLocal, Result};
use bun_jsc::{ErrorCode, JSString, RangeErrorOptions};

use crate::generated_bindgen::ms_jsc::MsOptions;

/// `Bun.ms("2 days")` is 172800000. `None`, which is `undefined`, for a string that is no duration.
pub(crate) fn parse<'a>(
    heap: &JsHeap<'a>,
    value: JsLocal<'a, JSString>,
) -> Result<'a, Option<f64>> {
    if let Some(text) = value.latin1() {
        let text = text.characters();
        return if text.is_empty() {
            Err(heap.invalid_arguments(format_args!(
                "Bun.ms() expects a non-empty string or a finite number"
            )))
        } else {
            Ok(ms::parse(text))
        };
    }
    // A 16-bit string or a rope, and so not the empty string. A rope has its length at hand and
    // its characters in pieces, so the length decides first how many of them are read.
    let length = value.length();
    if length > ms::MAX_PARSED_LEN {
        return Ok(None);
    }
    let mut units = [0u16; ms::MAX_PARSED_LEN];
    let copied = value.first_characters(&mut units);
    let mut text = [0u8; ms::MAX_PARSED_LEN];
    for (byte, unit) in text.iter_mut().zip(&units[..copied]) {
        let Ok(latin1) = u8::try_from(*unit) else {
            return Ok(None);
        };
        *byte = latin1;
    }
    Ok(ms::parse(&text[..copied]))
}

/// `Bun.ms(60000)` is `1m`, and `1 minute` with `long`.
pub(crate) fn format<'a>(
    heap: &JsHeap<'a>,
    value: f64,
    options: &MsOptions,
) -> Result<'a, JsLocal<'a, JSString>> {
    if !value.is_finite() {
        return Err(not_finite(heap, value));
    }
    let unit_name = if options.long_form {
        UnitName::Long
    } else {
        UnitName::Short
    };
    let mut text = [0u8; ms::MAX_FORMATTED_LEN];
    Ok(heap.create_latin1_string(ms::format(value, unit_name, &mut text)))
}

#[cold]
fn not_finite<'a>(heap: &JsHeap<'a>, value: f64) -> Error<'a> {
    let range = RangeErrorOptions {
        field_name: b"value",
        msg: b"a finite number",
        ..Default::default()
    };
    heap.error_with_code(
        ErrorCode::OUT_OF_RANGE,
        format_args!("{}", bun_core::fmt::out_of_range(value, range)),
    )
}

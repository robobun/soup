//! The durations of the npm package `ms`, as its version 2.1.3 reads and writes them: `2 days` is
//! 172800000, and 60000 is `1m`. A port of its `index.js`.
//! https://github.com/vercel/ms/blob/2.1.3/index.js
//!
//! [`crate::fmt::parse_seconds`] is another grammar, for the durations in Bun's own options.
//
// ms is Copyright (c) 2020 Vercel, Inc., licensed under the MIT License.

use crate::fmt::{FormatDouble, parse_f64};

const SECOND: f64 = 1000.0;
const MINUTE: f64 = 60.0 * SECOND;
const HOUR: f64 = 60.0 * MINUTE;
const DAY: f64 = 24.0 * HOUR;
const WEEK: f64 = 7.0 * DAY;
/// The year of the package. The mean year of the Gregorian calendar has 365.2425 days.
const YEAR: f64 = 365.25 * DAY;

/// The package reads no string of more UTF-16 code units.
pub const MAX_PARSED_LEN: usize = 100;

/// What `FormatDouble::dtoa` writes a number into.
const NUMBER_LEN: usize = 124;

/// Room for any text of [`format`]: a number as JavaScript writes it, and ` minutes`.
pub const MAX_FORMATTED_LEN: usize = NUMBER_LEN + " minutes".len();

/// How [`format`] names the unit.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum UnitName {
    /// `1m`
    Short,
    /// `1 minute`
    Long,
}

/// The milliseconds that `text` names. `None` where the package gives `undefined`.
///
/// `text` is Latin-1 or UTF-8. A byte that is not ASCII is in no duration, so the two read alike.
pub fn parse(text: &[u8]) -> Option<f64> {
    if text.len() > MAX_PARSED_LEN {
        return None;
    }
    let digits = |bytes: &[u8]| {
        bytes
            .iter()
            .take_while(|byte| byte.is_ascii_digit())
            .count()
    };
    let unsigned = text.strip_prefix(b"-").unwrap_or(text);
    let whole = digits(unsigned);
    // Without a digit behind it, a `.` is not of the number: `1.` is `1` with a unit that there is not.
    let fraction = match &unsigned[whole..] {
        [b'.', rest @ ..] if digits(rest) > 0 => 1 + digits(rest),
        _ => 0,
    };
    if whole + fraction == 0 {
        return None;
    }
    let (number, rest) = text.split_at(text.len() - unsigned.len() + whole + fraction);
    // Only spaces, and only here: ` 1s`, `1s ` and a tab are no durations. `1 ` is.
    let spaces = rest.iter().take_while(|byte| **byte == b' ').count();
    let unit = &rest[spaces..];

    let mut lowercase = [0u8; "milliseconds".len()];
    let lowercase = lowercase.get_mut(..unit.len())?;
    lowercase.copy_from_slice(unit);
    lowercase.make_ascii_lowercase();
    let milliseconds_per_unit = match &*lowercase {
        b"" | b"ms" | b"msec" | b"msecs" | b"millisecond" | b"milliseconds" => 1.0,
        b"s" | b"sec" | b"secs" | b"second" | b"seconds" => SECOND,
        b"m" | b"min" | b"mins" | b"minute" | b"minutes" => MINUTE,
        b"h" | b"hr" | b"hrs" | b"hour" | b"hours" => HOUR,
        b"d" | b"day" | b"days" => DAY,
        b"w" | b"week" | b"weeks" => WEEK,
        b"y" | b"yr" | b"yrs" | b"year" | b"years" => YEAR,
        _ => return None,
    };
    // One multiplication of what `parseFloat` gives, as in the package: `4.35h` is 15659999.999999998.
    Some(parse_f64(number)? * milliseconds_per_unit)
}

/// `milliseconds`, which is finite, in its largest unit up to the day: `1m` for 60000, or
/// `1 minute`.
pub fn format(milliseconds: f64, unit_name: UnitName, out: &mut [u8; MAX_FORMATTED_LEN]) -> &[u8] {
    const UNITS: [(f64, &str, &str); 4] = [
        (DAY, "d", " day"),
        (HOUR, "h", " hour"),
        (MINUTE, "m", " minute"),
        (SECOND, "s", " second"),
    ];
    let magnitude = milliseconds.abs();
    let unit = UNITS.iter().find(|unit| magnitude >= unit.0);
    let (number, name, plural) = match (unit, unit_name) {
        (Some(&(per_unit, short, _)), UnitName::Short) => {
            (js_round(milliseconds / per_unit), short, "")
        }
        // Not from the number that is written: the package says `-1 seconds` for -1500.
        (Some(&(per_unit, _, long)), UnitName::Long) => (
            js_round(milliseconds / per_unit),
            long,
            if magnitude >= per_unit * 1.5 { "s" } else { "" },
        ),
        (None, UnitName::Short) => (milliseconds, "ms", ""),
        (None, UnitName::Long) => (milliseconds, " ms", ""),
    };

    let (digits, _) = out
        .split_first_chunk_mut::<NUMBER_LEN>()
        .expect("`out` is longer than a number");
    let mut len = FormatDouble::dtoa(digits, number).len();
    for part in [name, plural] {
        out[len..len + part.len()].copy_from_slice(part.as_bytes());
        len += part.len();
    }
    &out[..len]
}

/// `Math.round` of JavaScript: a tie goes up, so -1.5 is -1. `f64::round` gives -2.
fn js_round(number: f64) -> f64 {
    let floor = number.floor();
    if number - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

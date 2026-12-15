//! `Bun.analyzeMetafile()`: the report that `bun build --analyze` prints, for any metafile.

use bun_bundler::linker_context::analyze_metafile::{Options, analyze};
use bun_jsc::bindgen::{JsLocal, JsScope};
use bun_jsc::bun_string_jsc::owned_utf8_into_js;
use bun_jsc::{JSValue, JsResult};

use crate::generated_bindgen::analyze_metafile::AnalyzeMetafileOptions;

pub(crate) fn analyze_metafile<'a>(
    cx: &mut JsScope<'a>,
    metafile: JsLocal<'a>,
    options: &AnalyzeMetafileOptions,
) -> JsResult<JSValue> {
    let global = cx.global();
    let metafile = metafile.to_js();

    // `result.metafile` of `Bun.build()` is the object, and `--metafile` writes its JSON.
    let json = if metafile.is_string() {
        metafile.to_utf8(global)?
    } else if metafile.is_object()
        && !metafile.is_callable()
        && !metafile.js_type().is_array_buffer_like()
    {
        metafile.json_stringify_fast(global)?.into_utf8()
    } else {
        return Err(global.throw_invalid_argument_type_value(
            b"metafile",
            b"string or object",
            metafile,
        ));
    };

    let options = Options {
        verbose: options.verbose,
        color: options.color,
    };
    match analyze(&json, options) {
        Ok(report) => owned_utf8_into_js(global, report.into_vec()),
        Err(_) => Err(global.throw_invalid_arguments(format_args!(
            "Expected a metafile: an object with \"outputs\", or its JSON"
        ))),
    }
}

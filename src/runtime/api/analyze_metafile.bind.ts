import * as b from "../../codegen/bindgen-lib.ts";

export default b.module({ rustPath: "crate::api::analyze_metafile" });

export const AnalyzeMetafileOptions = b.dictionary(
  { verbose: b.bool.default(false), color: b.bool.default(false) },
  { reportedAs: "options" },
);

/** `Bun.analyzeMetafile(metafile, options?)`. The metafile is an object, which is read with `JSON.stringify`, or its JSON. */
export const analyzeMetafile = b.fn({
  args: { metafile: b.any, options: AnalyzeMetafileOptions.default({}) },
  returns: b.any,
  capability: "js",
  throws: true,
});

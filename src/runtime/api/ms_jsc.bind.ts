import * as b from "../../codegen/bindgen-lib.ts";

export default b.module({ rustPath: "crate::api::ms_jsc" });

export const MsOptions = b.dictionary(
  { long: { type: b.bool.loose.default(false), rustName: "long_form" } },
  { allowArray: true, nonObjectAsEmpty: true },
);

const signature = {
  // One text for every value that is neither. The body has it too, for the empty string.
  expected: { value: "Bun.ms() expects a non-empty string or a finite number" },
  capability: "heap",
  throws: true,
} as const;

/** `Bun.ms(value, options?)`: the npm package `ms`. A string is read as a duration, and a number is written as one. */
export const ms = b.overloads(
  { ...signature, args: { value: b.string.local }, returns: b.f64.optional, rustPath: "crate::api::ms_jsc::parse" },
  {
    ...signature,
    // Not `.finite`: the body refuses NaN and the infinities, with a message that names the value.
    args: { value: b.f64, options: MsOptions.nullable.default({}) },
    returns: b.string.local,
    rustPath: "crate::api::ms_jsc::format",
  },
);

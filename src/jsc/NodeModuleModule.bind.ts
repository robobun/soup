import * as b from "../codegen/bindgen-lib.ts";

export const _stat = b.fn({
  args: {
    str: b.string.loose.utf8,
  },
  returns: b.i32,
  rustPath: "crate::node_module_module::stat",
});

/**
 * `module.findPackageJSON(specifier[, base])`. The body counts its arguments, as the function of Node.js does: a
 * call without any throws, and a `specifier` that is written as `undefined` is the text "undefined". `base` is a
 * string or a `URL`, which the body tells apart as Node.js does.
 */
export const findPackageJSON = b.fn({
  args: { args: b.any.variadic },
  returns: b.string,
  length: 1,
  capability: "js",
  throws: true,
  rustPath: "crate::node_module_module::find_package_json",
});

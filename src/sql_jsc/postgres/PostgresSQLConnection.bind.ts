import * as b from "../../codegen/bindgen-lib.ts";

export const PostgresSQLConnection = b.class({
  rustPath: "crate::postgres::PostgresSQLConnection",
  refCounted: true,
  finalize: true,
  thisValue: "js_value",
  // `onnotice` has no setter: it is the `onNotice` of `createConnection`, or empty.
  internalFields: [
    "onconnect",
    "onclose",
    "onretire",
    "checkServerIdentity",
    "columnTransform",
    "onnotification",
    "onnotice",
  ],
  proto: {
    close: { capability: "js", rustName: "do_close" },
    flush: {},
    hold: {},
    inTransaction: { getter: b.bool },
    onnotification: { setter: true, internalField: "onnotification" },
    ref: {},
    sasl: { getter: b.bool },
    unhold: { capability: "js" },
  },
});

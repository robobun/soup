import * as b from "../../codegen/bindgen-lib.ts";

/** What `Bun.file(path).lock()` and `tryLock()` resolve to: a lock on the file, held until `unlock()`. */
export const FileLock = b.class({
  rustPath: "crate::webcore::blob::file_lock::FileLock",
  refCounted: true,
  internalFields: ["promise"],
  proto: {
    unlock: {},
    "@@dispose": { rustName: "unlock" },
  },
});

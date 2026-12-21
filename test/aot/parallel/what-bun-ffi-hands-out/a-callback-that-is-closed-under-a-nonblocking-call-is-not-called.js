// A callback that is closed while a nonblocking call of C has still to call it is not called, and no other callback is called in its place.
import { dlopen, JSCallback } from "bun:ffi";

const names =
  process.platform === "darwin"
    ? ["libSystem.B.dylib"]
    : process.platform === "win32"
      ? ["ucrtbase.dll"]
      : ["libc.so.6", `libc.musl-${process.arch === "arm64" ? "aarch64" : "x86_64"}.so.1`, "libc.so.7", "libc.so"];

function open(symbols) {
  for (const name of names) {
    try {
      return dlopen(name, symbols);
    } catch {}
  }
  throw new Error("could not find libc");
}

const library = open({
  qsort: { args: ["ptr", "usize", "usize", "callback"], returns: "void", nonblocking: true },
});
const signature = { args: ["ptr", "ptr"], returns: "i32", threadsafe: true };
let callsOfTheNext = 0;
const compare = new JSCallback(() => 0, signature);
const sorted = library.symbols.qsort(new Int32Array([2, 1]), 2, 4, compare);
compare.close();
// It would get the entry of the closed callback, and the call of C with it, if the call in flight did not hold that entry.
const next = new JSCallback(() => {
  callsOfTheNext++;
  return 0;
}, signature);
await sorted;
for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve));
console.log(String(compare.ptr), String(callsOfTheNext));
next.close();
library.close();

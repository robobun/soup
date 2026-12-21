// A function whose signature says `nonblocking` answers a promise, and the call of C has not settled it when the program goes on.
import { dlopen } from "bun:ffi";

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
  abs: { args: ["i32"], returns: "i32", nonblocking: true },
  strlen: { args: ["cstring"], returns: "usize", nonblocking: true },
});
const answers = [library.symbols.abs(-42), library.symbols.strlen("six and twenty letters")];
// By the place of its call: the two calls settle in either order.
const steps = ["called"];
answers.forEach((answer, index) => answer.then(value => (steps[index + 1] = String(value))));
console.log(answers.map(answer => answer instanceof Promise).join(), steps.join());
await Promise.all(answers);
console.log(steps.join());
library.close();

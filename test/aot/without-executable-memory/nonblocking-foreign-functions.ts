import { dlopen, FFIType } from "bun:ffi";
const library = dlopen(process.platform === "win32" ? "ucrtbase.dll" : process.platform === "darwin" ? "libSystem.B.dylib" : process.platform === "android" ? "libc.so" : "libc.so.6", {
  abs: { args: [FFIType.i32], returns: FFIType.i32, nonblocking: true },
  strlen: { args: [FFIType.cstring], returns: FFIType.u64, nonblocking: true },
});
const answers = [library.symbols.abs(-5), library.symbols.strlen("five!")];
console.log(answers.map(answer => answer instanceof Promise).join(), (await Promise.all(answers)).join());

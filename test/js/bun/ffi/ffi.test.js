import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, realpathSync } from "fs";
import {
  bunEnv,
  bunExe,
  compileFixture,
  isASAN,
  isDebug,
  isGlibc,
  isGlibcVersionAtLeast,
  isLinux,
  isMusl,
  isWindows,
  tempDir,
} from "harness";
import { StringDecoder } from "node:string_decoder";
import { platform } from "os";
import { join } from "path";

import {
  cc,
  CFunction,
  CString,
  dlopen,
  JSCallback,
  linkSymbols,
  native,
  ptr,
  read,
  suffix,
  toArrayBuffer,
  toBuffer,
  viewSource,
} from "bun:ffi";

let FFI_FIXTURE_PATH = null;
let ABI_FIXTURE_PATH = null;
let NONBLOCKING_FIXTURE_PATH = null;
try {
  FFI_FIXTURE_PATH = compileFixture(import.meta.dir + "/ffi-test.c");
  ABI_FIXTURE_PATH = compileFixture(import.meta.dir + "/ffi-abi-fixture.c");
  NONBLOCKING_FIXTURE_PATH = compileFixture(import.meta.dir + "/ffi-nonblocking-fixture.c");
} catch (e) {
  if (!String(e?.message ?? e).includes("no C compiler")) throw e;
  console.warn(`[ffi.test] fixture-dependent tests skipped: ${e?.message ?? e}`);
}

it("ffi print", async () => {
  await Bun.write(
    import.meta.dir + "/ffi.test.fixture.callback.c",
    viewSource(
      {
        returns: "bool",
        args: ["ptr"],
      },
      true,
    ),
  );
  await Bun.write(
    import.meta.dir + "/ffi.test.fixture.receiver.c",
    viewSource(
      {
        not_a_callback: {
          returns: "float",
          args: ["float"],
        },
      },
      false,
    )[0],
  );
  expect(
    viewSource(
      {
        returns: "int8_t",
        args: [],
      },
      true,
    ).length > 0,
  ).toBe(true);
  expect(
    viewSource(
      {
        a: {
          returns: "int8_t",
          args: [],
        },
      },
      false,
    ).length > 0,
  ).toBe(true);
});

it("viewSource throws its error though Error.isError is replaced", () => {
  const original = Error.isError;
  Error.isError = () => false;
  try {
    expect(() => viewSource({ made_up: { args: ["no such type"], returns: "void" } })).toThrow(TypeError);
  } finally {
    Error.isError = original;
  }
});

function getTypes(fast) {
  const int64_t = fast ? "i64_fast" : "int64_t";
  const uint64_t = fast ? "u64_fast" : "uint64_t";
  return {
    returns_true: {
      returns: "bool",
      args: [],
    },
    returns_false: {
      returns: "bool",
      args: [],
    },
    returns_42_char: {
      returns: "char",
      args: [],
    },
    returns_42_float: {
      returns: "float",
      args: [],
    },
    returns_42_double: {
      returns: "double",
      args: [],
    },
    returns_42_uint8_t: {
      returns: "uint8_t",
      args: [],
    },
    returns_neg_42_int8_t: {
      returns: "int8_t",
      args: [],
    },
    returns_42_uint16_t: {
      returns: "uint16_t",
      args: [],
    },
    returns_42_uint32_t: {
      returns: "uint32_t",
      args: [],
    },
    returns_42_uint64_t: {
      returns: uint64_t,
      args: [],
    },
    returns_neg_42_int16_t: {
      returns: "int16_t",
      args: [],
    },
    returns_neg_42_int32_t: {
      returns: "int32_t",
      args: [],
    },
    returns_neg_42_int64_t: {
      returns: int64_t,
      args: [],
    },

    identity_char: {
      returns: "char",
      args: ["char"],
    },
    identity_float: {
      returns: "float",
      args: ["float"],
    },
    identity_bool: {
      returns: "bool",
      args: ["bool"],
    },
    identity_double: {
      returns: "double",
      args: ["double"],
    },
    identity_int8_t: {
      returns: "int8_t",
      args: ["int8_t"],
    },
    identity_int16_t: {
      returns: "int16_t",
      args: ["int16_t"],
    },
    identity_int32_t: {
      returns: "int32_t",
      args: ["int32_t"],
    },
    returns_cstring: {
      returns: "cstring",
      args: [],
    },
    returns_null_cstring: {
      returns: "cstring",
      args: [],
    },
    echoes_cstring: {
      returns: "cstring",
      args: ["cstring"],
    },
    strlen_cstring: {
      returns: "uint64_t",
      args: ["cstring"],
    },
    identity_int64_t: {
      returns: int64_t,
      args: [int64_t],
    },
    identity_uint8_t: {
      returns: "uint8_t",
      args: ["uint8_t"],
    },
    identity_uint16_t: {
      returns: "uint16_t",
      args: ["uint16_t"],
    },
    identity_uint32_t: {
      returns: "uint32_t",
      args: ["uint32_t"],
    },
    identity_uint64_t: {
      returns: uint64_t,
      args: [uint64_t],
    },

    add_char: {
      returns: "char",
      args: ["char", "char"],
    },
    add_float: {
      returns: "float",
      args: ["float", "float"],
    },
    add_double: {
      returns: "double",
      args: ["double", "double"],
    },
    add_int8_t: {
      returns: "int8_t",
      args: ["int8_t", "int8_t"],
    },
    add_int16_t: {
      returns: "int16_t",
      args: ["int16_t", "int16_t"],
    },
    add_int32_t: {
      returns: "int32_t",
      args: ["int32_t", "int32_t"],
    },
    add_int64_t: {
      returns: int64_t,
      args: [int64_t, int64_t],
    },
    add_uint8_t: {
      returns: "uint8_t",
      args: ["uint8_t", "uint8_t"],
    },
    add_uint16_t: {
      returns: "uint16_t",
      args: ["uint16_t", "uint16_t"],
    },
    add_uint32_t: {
      returns: "uint32_t",
      args: ["uint32_t", "uint32_t"],
    },

    is_null: {
      returns: "bool",
      args: ["ptr"],
    },

    does_pointer_equal_42_as_int32_t: {
      returns: "bool",
      args: ["ptr"],
    },

    ptr_should_point_to_42_as_int32_t: {
      returns: "ptr",
      args: [],
    },
    identity_ptr: {
      returns: "ptr",
      args: ["ptr"],
    },
    add_uint64_t: {
      returns: uint64_t,
      args: [uint64_t, uint64_t],
    },

    cb_identity_true: {
      returns: "bool",
      args: ["ptr"],
    },
    cb_identity_false: {
      returns: "bool",
      args: ["ptr"],
    },
    cb_identity_42_char: {
      returns: "char",
      args: ["ptr"],
    },
    cb_identity_42_float: {
      returns: "float",
      args: ["ptr"],
    },
    cb_identity_42_double: {
      returns: "double",
      args: ["ptr"],
    },
    cb_identity_42_uint8_t: {
      returns: "uint8_t",
      args: ["ptr"],
    },
    cb_identity_neg_42_int8_t: {
      returns: "int8_t",
      args: ["ptr"],
    },
    cb_identity_42_uint16_t: {
      returns: "uint16_t",
      args: ["ptr"],
    },
    cb_identity_42_uint32_t: {
      returns: "uint32_t",
      args: ["ptr"],
    },
    cb_identity_42_uint64_t: {
      returns: uint64_t,
      args: ["ptr"],
    },
    cb_identity_neg_42_int16_t: {
      returns: "int16_t",
      args: ["ptr"],
    },
    cb_identity_neg_42_int32_t: {
      returns: "int32_t",
      args: ["ptr"],
    },
    cb_identity_neg_42_int64_t: {
      returns: int64_t,
      args: ["ptr"],
    },

    return_a_function_ptr_to_function_that_returns_true: {
      returns: "ptr",
      args: [],
    },

    getDeallocatorCalledCount: {
      returns: "int32_t",
      args: [],
    },
    getDeallocatorCallback: {
      returns: "ptr",
      args: [],
    },
    getDeallocatorBuffer: {
      returns: "ptr",
      args: [],
    },
  };
}

function ffiRunner(fast) {
  describe("FFI runner" + (fast ? " (fast int)" : ""), () => {
    const types = getTypes(fast);
    const {
      symbols: {
        returns_true,
        returns_false,
        return_a_function_ptr_to_function_that_returns_true,
        returns_42_char,
        returns_42_float,
        returns_42_double,
        returns_42_uint8_t,
        returns_neg_42_int8_t,
        returns_42_uint16_t,
        returns_42_uint32_t,
        returns_42_uint64_t,
        returns_neg_42_int16_t,
        returns_neg_42_int32_t,
        returns_neg_42_int64_t,
        identity_char,
        identity_float,
        identity_bool,
        identity_double,
        identity_int8_t,
        identity_int16_t,
        identity_int32_t,
        identity_int64_t,
        identity_uint8_t,
        identity_uint16_t,
        identity_uint32_t,
        identity_uint64_t,
        add_char,
        add_float,
        add_double,
        add_int8_t,
        add_int16_t,
        add_int32_t,
        add_int64_t,
        add_uint8_t,
        add_uint16_t,
        identity_ptr,
        add_uint32_t,
        add_uint64_t,
        is_null,
        does_pointer_equal_42_as_int32_t,
        ptr_should_point_to_42_as_int32_t,
        cb_identity_true,
        cb_identity_false,
        cb_identity_42_char,
        cb_identity_42_float,
        cb_identity_42_double,
        cb_identity_42_uint8_t,
        cb_identity_neg_42_int8_t,
        cb_identity_42_uint16_t,
        cb_identity_42_uint32_t,
        cb_identity_42_uint64_t,
        cb_identity_neg_42_int16_t,
        cb_identity_neg_42_int32_t,
        cb_identity_neg_42_int64_t,
        getDeallocatorCalledCount,
        getDeallocatorCallback,
        getDeallocatorBuffer,
      },
      close,
    } = dlopen(FFI_FIXTURE_PATH, types);
    it("primitives", () => {
      Bun.gc(true);
      expect(returns_true()).toBe(true);
      Bun.gc(true);
      expect(returns_false()).toBe(false);

      expect(returns_42_char()).toBe(42);
      if (fast) expect(returns_42_uint64_t().valueOf()).toBe(42);
      else expect(returns_42_uint64_t().valueOf()).toBe(42n);
      Bun.gc(true);
      expect(Math.fround(returns_42_float())).toBe(Math.fround(42.41999804973602));
      expect(returns_42_double()).toBe(42.42);
      expect(returns_42_uint8_t()).toBe(42);
      expect(returns_neg_42_int8_t()).toBe(-42);
      expect(returns_42_uint16_t()).toBe(42);
      expect(returns_42_uint32_t()).toBe(42);
      if (fast) expect(returns_42_uint64_t()).toBe(42);
      else expect(returns_42_uint64_t()).toBe(42n);
      expect(returns_neg_42_int16_t()).toBe(-42);
      expect(returns_neg_42_int32_t()).toBe(-42);
      expect(identity_int32_t(10)).toBe(10);
      Bun.gc(true);
      if (fast) expect(returns_neg_42_int64_t()).toBe(-42);
      else expect(returns_neg_42_int64_t()).toBe(-42n);

      expect(identity_char(10)).toBe(10);

      expect(identity_float(10.199999809265137)).toBe(10.199999809265137);

      expect(identity_bool(true)).toBe(true);

      expect(identity_bool(false)).toBe(false);
      expect(identity_double(10.100000000000364)).toBe(10.100000000000364);

      expect(identity_int8_t(10)).toBe(10);
      expect(identity_int16_t(10)).toBe(10);

      if (fast) expect(identity_int64_t(10)).toBe(10);
      else expect(identity_int64_t(10)).toBe(10n);
      expect(identity_uint8_t(10)).toBe(10);
      expect(identity_uint16_t(10)).toBe(10);
      expect(identity_uint32_t(10)).toBe(10);
      if (fast) expect(identity_uint64_t(10)).toBe(10);
      else expect(identity_uint64_t(10)).toBe(10n);
      Bun.gc(true);
      var bigArray = new BigUint64Array(8);
      new Uint8Array(bigArray.buffer).fill(255);
      var bigIntArray = new BigInt64Array(bigArray.buffer);
      expect(identity_uint64_t(bigArray[0])).toBe(bigArray[0]);
      expect(identity_uint64_t(bigArray[0] - BigInt(1))).toBe(bigArray[0] - BigInt(1));
      if (fast) {
        expect(add_uint64_t(BigInt(-1) * bigArray[0], bigArray[0])).toBe(0);
        expect(add_uint64_t(BigInt(-1) * bigArray[0] + BigInt(10), bigArray[0])).toBe(10);
      } else {
        expect(add_uint64_t(BigInt(-1) * bigArray[0], bigArray[0])).toBe(0n);
        expect(add_uint64_t(BigInt(-1) * bigArray[0] + BigInt(10), bigArray[0])).toBe(10n);
      }
      if (fast) {
        expect(identity_uint64_t(0)).toBe(0);
        expect(identity_uint64_t(100)).toBe(100);
        expect(identity_uint64_t(BigInt(100))).toBe(100);

        expect(identity_int64_t(bigIntArray[0])).toBe(-1);
        expect(identity_int64_t(bigIntArray[0] - BigInt(1))).toBe(-2);
      } else {
        expect(identity_uint64_t(0)).toBe(0n);
        expect(identity_uint64_t(100)).toBe(100n);
        expect(identity_uint64_t(BigInt(100))).toBe(100n);

        expect(identity_int64_t(bigIntArray[0])).toBe(bigIntArray[0]);
        expect(identity_int64_t(bigIntArray[0] - BigInt(1))).toBe(bigIntArray[0] - BigInt(1));
      }
      Bun.gc(true);
      expect(add_char.native(1, 1)).toBe(2);

      expect(add_float(2.4, 2.8)).toBe(Math.fround(5.2));
      expect(add_double(4.2, 0.1)).toBe(4.3);
      expect(add_int8_t(1, 1)).toBe(2);
      expect(add_int16_t(1, 1)).toBe(2);
      expect(add_int32_t(1, 1)).toBe(2);
      if (fast) expect(add_int64_t(1, 1)).toBe(2);
      else expect(add_int64_t(1n, 1n)).toBe(2n);
      expect(add_uint8_t(1, 1)).toBe(2);
      expect(add_uint16_t(1, 1)).toBe(2);
      expect(add_uint32_t(1, 1)).toBe(2);
      Bun.gc(true);
      expect(is_null(null)).toBe(true);
      const cptr = ptr_should_point_to_42_as_int32_t();
      expect(cptr != 0).toBe(true);
      expect(typeof cptr === "number").toBe(true);
      expect(does_pointer_equal_42_as_int32_t(cptr)).toBe(true);
      {
        // No finalizer: both views borrow `cptr` (static storage in the fixture),
        // so the GC below must not free it. See oven-sh/bun#35405.
        const buffer = toBuffer(cptr, 0, 4);
        expect(buffer.readInt32(0)).toBe(42);
        expect(new DataView(toArrayBuffer(cptr, 0, 4), 0, 4).getInt32(0, true)).toBe(42);
        expect(ptr(buffer)).toBe(cptr);
      }
      Bun.gc(true);
      expect(new CString(cptr, 0, 1).toString()).toBe("*");
      expect(identity_ptr(cptr)).toBe(cptr);
      const second_ptr = ptr(new Buffer(8));
      expect(identity_ptr(second_ptr)).toBe(second_ptr);
      expect(new CString(ptr(Buffer.from([97, 97, 97, 0, 97, 98, 99, 0, 0])), 4).toString()).toBe("abc");
      expect(new CString(ptr(Buffer.from([97, 97, 97, 0, 97, 98, 99, 0, 0])), 4, 2).toString()).toBe("ab");
    });

    it("CFunction", () => {
      var myCFunction = new CFunction({
        ptr: return_a_function_ptr_to_function_that_returns_true(),
        returns: "bool",
      });
      expect(myCFunction()).toBe(true);
    });

    const typeMap = {
      int8_t: -8,
      int16_t: -16,
      int32_t: -32,
      int64_t: -64n,
      uint8_t: 8,
      uint16_t: 16,
      uint32_t: 32,
      uint64_t: 64n,
      float: 32.5,
      double: 64.5,
      ptr: 0xdeadbeef,
      "void*": null,
    };

    it("JSCallback", () => {
      var toClose = new JSCallback(
        input => {
          return input;
        },
        {
          returns: "bool",
          args: ["bool"],
        },
      );
      expect(toClose.ptr > 0).toBe(true);
      toClose.close();
      expect(toClose.ptr === null).toBe(true);
    });

    describe("callbacks", () => {
      // Return types, 1 argument
      for (let [returnName, returnValue] of Object.entries(typeMap)) {
        it("fn(" + returnName + ") " + returnName, () => {
          var roundtripFunction = new CFunction({
            ptr: new JSCallback(
              input => {
                return input;
              },
              {
                returns: returnName,
                args: [returnName],
              },
            ).ptr,
            returns: returnName,
            args: [returnName],
          });
          expect(roundtripFunction(returnValue)).toBe(returnValue);
        });
      }
      // Return types, no args
      for (let [name, value] of Object.entries(typeMap)) {
        it("fn() " + name, () => {
          var roundtripFunction = new CFunction({
            ptr: new JSCallback(() => value, {
              returns: name,
            }).ptr,
            returns: name,
          });
          expect(roundtripFunction()).toBe(value);
        });
      }
    });

    describe("threadsafe callback", done => {
      // 1 arg, threadsafe
      for (let [name, value] of Object.entries(typeMap)) {
        it("fn(" + name + ") " + name, async () => {
          const cb = new JSCallback(
            arg1 => {
              expect(arg1).toBe(value);
            },
            {
              args: [name],
              threadsafe: true,
            },
          );
          var roundtripFunction = new CFunction({
            ptr: cb.ptr,
            returns: "void",
            args: [name],
          });
          roundtripFunction(value);
          await 1;
        });
      }
    });

    describe("integer identities work for all possible values", () => {
      const cases = [
        { type: "int8_t", min: -128, max: 127, fn: identity_int8_t },
        { type: "int16_t", min: -32768, max: 32767, fn: identity_int16_t },
        { type: "int32_t", min: -2147483648, max: 2147483647, fn: identity_int32_t },
        { type: "int64_t", min: -9223372036854775808n, max: 9223372036854775807n, fn: identity_int64_t },
        { type: "uint8_t", min: 0, max: 255, fn: identity_uint8_t },
        { type: "uint16_t", min: 0, max: 65535, fn: identity_uint16_t },
        { type: "uint32_t", min: 0, max: 4294967295, fn: identity_uint32_t },
        { type: "uint64_t", min: 0n, max: 18446744073709551615n, fn: identity_uint64_t },
      ];

      for (const { type, min, max, fn } of cases) {
        const bigint = typeof min === "bigint";
        const inc = bigint
          ? //
            (max - min) / 32768n
          : Math.ceil((max - min) / 32768);
        it(type, () => {
          expect(bigint ? BigInt(fn(min)) : fn(min)).toBe(min);
          expect(bigint ? BigInt(fn(max)) : fn(max)).toBe(max);
          expect(bigint ? BigInt(fn(0n)) : fn(0)).toBe(bigint ? 0n : 0);

          for (let i = min; i <= max; i += inc) {
            expect(bigint ? BigInt(fn(i)) : fn(i)).toBe(i);
          }
        });
      }
    });

    afterAll(() => {
      close();
    });
  });
}

it("read", () => {
  // The usage of globalThis is a GC thing we should really fix
  globalThis.buffer = new BigInt64Array(16);
  const dataView = new DataView(buffer.buffer);
  const addr = ptr(buffer);

  for (let i = 0; i < buffer.length; i++) {
    buffer[i] = BigInt(i);
    expect(read.intptr(addr, i * 8)).toBe(Number(dataView.getBigInt64(i * 8, true)));
    expect(read.ptr(addr, i * 8)).toBe(Number(dataView.getBigUint64(i * 8, true)));
    expect(read.f64(addr, i + 8)).toBe(dataView.getFloat64(i + 8, true));
    expect(read.i64(addr, i * 8)).toBe(dataView.getBigInt64(i * 8, true));
    expect(read.u64(addr, i * 8)).toBe(dataView.getBigUint64(i * 8, true));
  }

  for (let i = 0; i < buffer.byteLength - 4; i++) {
    // read is intended to behave like DataView
    // but instead of doing
    //    new DataView(toArrayBuffer(myPtr)).getInt8(0, true)
    // you can do
    //    read.i8(myPtr, 0)
    expect(read.i8(addr, i)).toBe(dataView.getInt8(i, true));
    expect(read.i16(addr, i)).toBe(dataView.getInt16(i, true));
    expect(read.i32(addr, i)).toBe(dataView.getInt32(i, true));
    expect(read.u8(addr, i)).toBe(dataView.getUint8(i, true));
    expect(read.u16(addr, i)).toBe(dataView.getUint16(i, true));
    expect(read.u32(addr, i)).toBe(dataView.getUint32(i, true));
    expect(read.f32(addr, i)).toBe(dataView.getFloat32(i, true));
  }

  delete globalThis.buffer;
});

describe.skipIf(!FFI_FIXTURE_PATH)("run ffi", () => {
  if (!FFI_FIXTURE_PATH) return;
  ffiRunner(false);
  ffiRunner(true);
});

it("dlopen throws an error instead of returning it", () => {
  let err;
  try {
    dlopen("nonexistent", { x: {} });
  } catch (error) {
    err = error;
  }
  expect(err).toBeTruthy();
});

// Windows: dlopen must accept paths with non-ASCII characters. Previously the
// path was handed to LoadLibraryA as UTF-8, which the OS decodes as the system
// ANSI codepage, so any non-ASCII byte mangled the path.
it.skipIf(!isWindows)("dlopen accepts non-ASCII library paths on Windows", async () => {
  const fixture = `
    const { dlopen, FFIType } = require("bun:ffi");
    const { mkdirSync, copyFileSync } = require("node:fs");
    const { join } = require("node:path");

    const src = join(process.env.SystemRoot || "C:\\\\Windows", "System32", "version.dll");
    const results = {};
    for (const name of ["caf\\u00e9", "\\u65e5\\u672c\\u8a9e"]) {
      const dir = join(process.env.FIXTURE_DIR, "bun-ffi-" + name);
      mkdirSync(dir, { recursive: true });
      const dll = join(dir, "version.dll");
      copyFileSync(src, dll);
      const lib = dlopen(dll, {
        GetFileVersionInfoSizeW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.u32 },
      });
      results[name] = typeof lib.symbols.GetFileVersionInfoSizeW;
      lib.close();
    }
    console.log(JSON.stringify(results));
  `;
  using dir = tempDir("ffi-dlopen-unicode", {});
  await using proc = Bun.spawn({
    cmd: [bunExe(), "-e", fixture],
    env: { ...bunEnv, FIXTURE_DIR: String(dir) },
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  const results = stdout.startsWith("{") ? JSON.parse(stdout) : stdout;
  expect({ results, stderr, exitCode }).toMatchObject({
    results: { "caf\u00e9": "function", "\u65e5\u672c\u8a9e": "function" },
    exitCode: 0,
  });
});

it('suffix does not start with a "."', () => {
  expect(suffix).not.toMatch(/^\./);
});

it(".ptr is not leaked", () => {
  for (let fn of [Bun.password.hash, Bun.password.verify, it]) {
    expect(fn).not.toHaveProperty("ptr");
    expect(fn.ptr).toBeUndefined();
  }
});

describe.skipIf(!FFI_FIXTURE_PATH)("engine-native cstring", () => {
  it("dlopen returns:'cstring' yields a string primitive; NULL yields null", () => {
    const {
      symbols: { returns_cstring, returns_null_cstring },
    } = dlopen(FFI_FIXTURE_PATH, {
      returns_cstring: { returns: "cstring", args: [] },
      returns_null_cstring: { returns: "cstring", args: [] },
    });
    const value = returns_cstring();
    expect(typeof value).toBe("string");
    expect(value).toBe("engine cstring");
    expect(returns_null_cstring()).toBe(null);
  });

  it("args:['cstring'] accepts a JS string, a TypedArray, and a pointer", () => {
    const {
      symbols: { echoes_cstring, strlen_cstring },
    } = dlopen(FFI_FIXTURE_PATH, {
      echoes_cstring: { returns: "cstring", args: ["cstring"] },
      strlen_cstring: { returns: "uint64_t", args: ["cstring"] },
    });
    expect(echoes_cstring("round trip")).toBe("round trip");
    expect(strlen_cstring("héllo")).toBe(6n);
    const bytes = Buffer.from("bytes\0", "utf8");
    expect(strlen_cstring(bytes)).toBe(5n);
    expect(strlen_cstring(ptr(bytes))).toBe(5n);
  });

  it("a JSCallback receiving a cstring parameter gets a string", () => {
    const {
      symbols: { echoes_cstring },
    } = dlopen(FFI_FIXTURE_PATH, {
      echoes_cstring: { returns: "cstring", args: ["cstring"] },
    });
    let received;
    const cb = new JSCallback(s => (received = s), { args: ["cstring"], returns: "void" });
    try {
      const call = CFunction({ ptr: cb.ptr, args: ["cstring"], returns: "void" });
      call("hello from js");
    } finally {
      cb.close();
    }
    expect(received).toBe("hello from js");
    expect(typeof received).toBe("string");
    expect(echoes_cstring(received)).toBe("hello from js");
  });
});

describe("read edge cases", () => {
  it("a negative byteOffset does not abort the process", () => {
    const buf = new Uint8Array([9, 8, 7, 6]);
    const base = ptr(buf) + 2;
    expect(read.u8(base, -1)).toBe(8);
    expect(read.u8(base, -2)).toBe(9);
    expect(() => read.u8(1, -5)).toThrow("ptr cannot be zero");
    expect(() => read.u8(0)).toThrow("ptr cannot be zero");
  });

  it("read.* and toArrayBuffer accept a BigInt pointer", () => {
    const buf = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const address = BigInt(ptr(buf));
    expect(read.u8(address, 0)).toBe(1);
    expect(read.u8(address, 3)).toBe(4);
    expect(new Uint8Array(toArrayBuffer(address, 0, 8))).toEqual(buf);
    expect(() => read.u8(-1n, 0)).toThrow("Expected a pointer");
    expect(() => CFunction({ ptr: -1n, args: [], returns: "void" })).toThrow(/out of range/);
  });

  // Runs in a subprocess because a truncated offset reads unmapped memory.
  it("doesn't truncate a byteOffset outside the int32 range", async () => {
    const src = `
      import { ptr, read } from "bun:ffi";
      const buf = new Uint8Array(32).map((_, i) => 0x80 + i);
      const p = ptr(buf);
      const large = [2 ** 31, 2 ** 32 + 1];
      console.log(JSON.stringify([...large, ...large.map(off => -off - 1)].map(off => read.u8(p + 8 - off, off))));
    `;
    await using proc = Bun.spawn({ cmd: [bunExe(), "-e", src], env: bunEnv, stdout: "pipe", stderr: "inherit" });
    const [stdout, exitCode] = await Promise.all([proc.stdout.text(), proc.exited]);
    expect({ stdout, exitCode }).toEqual({ stdout: "[136,136,136,136]\n", exitCode: 0 });
  });

  it("reads at the pointer for an undefined or null byteOffset and throws for other non-numbers", () => {
    const buf = new Uint8Array([0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc]);
    const p = ptr(buf);
    expect([read.u8(p), read.u8(p, undefined), read.u8(p, null)]).toEqual([buf[0], buf[0], buf[0]]);
    for (const offset of ["1", 1n, {}]) {
      expect(() => read.u8(p, offset)).toThrow("Expected number for byteOffset");
    }
    for (const offset of [Infinity, -Infinity, NaN]) {
      expect(() => read.u8(p, offset)).toThrow("byteOffset must be a finite number");
    }
  });
});

describe("CString", () => {
  it("call and construct forms are identical for falsy pointers", () => {
    for (const falsy of [null, undefined, 0]) {
      expect(CString(falsy)).toBe("");
      expect(new CString(falsy)).toBe("");
    }
  });
  it("accepts a BigInt pointer", () => {
    const buf = Buffer.from("bigint ok\0", "utf8");
    const address = BigInt(ptr(buf));
    expect(new CString(address)).toBe("bigint ok");
    expect(CString(address)).toBe("bigint ok");
  });
  it("throws (not stringifies) on an invalid pointer", () => {
    expect(() => new CString(-1)).toThrow("ptr must be a number");
    expect(() => CString(-1)).toThrow("ptr must be a number");
    expect(() => new CString(-1n)).toThrow(/out of range/);
    expect(() => CString(-1n)).toThrow(/out of range/);
  });
  const hello = Buffer.from("Hello, world!\0", "utf8");
  (globalThis.__ffiTestPinnedBuffers ??= []).push(hello);
  const helloPtr = ptr(hello);

  it("yields a string primitive", () => {
    const cs = new CString(helloPtr);
    expect(typeof cs).toBe("string");
    expect(cs).toBe("Hello, world!");
    expect(cs === "Hello, world!").toBe(true);
    expect(cs.length).toBe(13);
    expect(cs.slice(7)).toBe("world!");
    expect(JSON.stringify(cs)).toBe('"Hello, world!"');
  });

  it("takes byteOffset and byteLength", () => {
    expect(new CString(helloPtr, 7, 5)).toBe("world");
    expect(new CString(helloPtr, 0, 5)).toBe("Hello");
  });

  it("a falsy pointer yields an empty string", () => {
    for (const value of [0, null, undefined]) {
      const cs = new CString(value);
      expect(typeof cs).toBe("string");
      expect(cs).toBe("");
    }
  });

  it("Bun.FFI.CString is the same constructor, callable with and without new", () => {
    expect(Bun.FFI.CString).toBe(CString);
    expect(new Bun.FFI.CString(helloPtr, 0, 5)).toBe("Hello");
    expect(Bun.FFI.CString(helloPtr, 0, 5)).toBe("Hello");
    expect(CString(helloPtr, 0, 5)).toBe("Hello");
    expect(CString.name).toBe("CString");
  });
});

describe("CFunction", () => {
  it("returns the engine-native callable with a working .close()", () => {
    const callback = new JSCallback(() => 42, { returns: "int32_t", args: [] });
    try {
      const fn = new CFunction({ ptr: callback.ptr, returns: "int32_t", args: [] });
      expect(typeof fn).toBe("function");
      expect(fn()).toBe(42);
      expect(fn()).toBe(42);
      expect(fn.close).toBeFunction();
      expect(fn.close()).toBeUndefined();
      expect(fn.close()).toBeUndefined();
    } finally {
      callback.close();
    }
  });

  it("passes arguments and marshals the return value", () => {
    const add = new JSCallback((a, b) => a + b, { returns: "int32_t", args: ["int32_t", "int32_t"] });
    try {
      const fn = new CFunction({ ptr: add.ptr, returns: "int32_t", args: ["int32_t", "int32_t"] });
      expect(fn(40, 2)).toBe(42);
      expect(fn(-1, 1)).toBe(0);
      fn.close();
    } finally {
      add.close();
    }
  });

  it("reports a missing ptr the same way linkSymbols() does", () => {
    expect(() => new CFunction({ returns: "int32_t", args: [] })).toThrow(/CFunction.*ptr.*(linkSymbols|CFunction)/);
  });
});

// Runs in a subprocess: `bun test`'s exit path does not finalize the CFunction's native handle,
// which the ASan lane's leak checker then reports against this file.
it("JSCallback exceptions propagate out of the native call", async () => {
  await using proc = Bun.spawn({
    cmd: [
      bunExe(),
      "-e",
      `import { CFunction, JSCallback } from "bun:ffi";
      const callback = new JSCallback(
        () => {
          throw new Error("boom");
        },
        { returns: "int32_t", args: [] },
      );
      const call = new CFunction({ ptr: callback.ptr, returns: "int32_t", args: [] });
      try {
        call();
        console.log("did not throw");
      } catch (e) {
        console.log("caught", e.message);
      }
      call.close();
      callback.close();`,
    ],
    env: bunEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  expect({ stdout, stderr, exitCode }).toEqual({
    stdout: "caught boom\n",
    stderr: "",
    exitCode: 0,
  });
});

// A `ptr` argument that is a cell but not a typed array view (here: a plain ArrayBuffer) must convert
// correctly in FTL-compiled callers too. The optimizing tier used to read JSArrayBufferView::m_mode from
// any cell before checking its type; when the ArrayBuffer was the last cell in its MarkedBlock and the
// following page was not committed, that read faulted. Allocating many small ArrayBuffers per round makes
// block-final cells common; the check itself is that every call returns the buffer's data pointer.
it.skipIf(!FFI_FIXTURE_PATH)("ptr argument: ArrayBuffer cells through an FTL-compiled call site", async () => {
  await using proc = Bun.spawn({
    cmd: [
      bunExe(),
      "-e",
      `import { dlopen, read } from "bun:ffi";
      const { symbols } = dlopen(process.env.FFI_FIXTURE_PATH, { identity_ptr: { args: ["ptr"], returns: "ptr" } });
      function callIt(value) { return symbols.identity_ptr(value); }
      const view = new Uint8Array(16);
      for (let i = 0; i < 300_000; i++) callIt(view);
      const rounds = ${isDebug ? 3 : 60};
      const perRound = ${isDebug ? 100_000 : 200_000};
      let mismatches = 0;
      for (let round = 0; round < rounds; round++) {
        const buffers = [];
        for (let i = 0; i < perRound; i++) buffers.push(new ArrayBuffer(8));
        for (let i = 0; i < buffers.length; i++) if (i % 10 !== 0) buffers[i] = null;
        Bun.gc(true);
        for (let i = 0; i < buffers.length; i += 10) {
          const buffer = buffers[i];
          new Uint8Array(buffer)[0] = i & 0xff;
          const address = callIt(buffer);
          if (read.u8(address, 0) !== (i & 0xff)) mismatches++;
        }
      }
      console.log("mismatches", mismatches);`,
    ],
    env: { ...bunEnv, FFI_FIXTURE_PATH },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  expect({ stdout, stderr, exitCode }).toEqual({ stdout: "mismatches 0\n", stderr: "", exitCode: 0 });
});

it.concurrent("ptr() keeps its buffer alive until the function that called it returns", async () => {
  await using proc = Bun.spawn({
    cmd: [bunExe(), join(import.meta.dir, "ptr-keeps-its-buffer.fixture.ts")],
    env: {
      ...bunEnv,
      // Reach the FTL in few calls. It drops a local after the last use.
      BUN_JSC_useConcurrentJIT: "0",
      BUN_JSC_thresholdForJITAfterWarmUp: "10",
      BUN_JSC_thresholdForOptimizeAfterWarmUp: "20",
      BUN_JSC_thresholdForFTLOptimizeAfterWarmUp: "50",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  expect({ stdout, stderr, exitCode }).toEqual({
    stdout: [
      "local ab kept",
      "temporary ab kept",
      "twoInOneCall ab kept",
      "callsOthers ab kept",
      "tailCall ab kept",
      "released in a loop: true",
      "",
    ].join("\n"),
    stderr: "",
    exitCode: 0,
  });
});

it("worker teardown drops queued threadsafe JSCallback invocations without crashing", async () => {
  using dir = tempDir("ffi-jscallback-terminate-queued", {
    "main.js": `
      import { join } from "node:path";
      import { Worker } from "node:worker_threads";

      const sab = new SharedArrayBuffer(4);
      const queued = new Int32Array(sab);

      const worker = new Worker(join(import.meta.dir, "worker.js"), { workerData: sab });
      worker.on("error", err => {
        console.error("worker error:", err);
        process.exit(1);
      });

      // Wait until the worker has queued a batch of threadsafe invocations that its blocked
      // event loop cannot drain, then tear it down with those tasks still pending.
      await Atomics.waitAsync(queued, 0, 0).value;
      await worker.terminate();
      console.log("done");
    `,
    "worker.js": `
      import { CFunction, JSCallback } from "bun:ffi";
      import { workerData } from "node:worker_threads";

      const queued = new Int32Array(workerData);
      let ran = 0;
      const callback = new JSCallback(() => { ran++; }, { returns: "void", args: [], threadsafe: true });
      const fire = new CFunction({ ptr: callback.ptr, returns: "void", args: [] });

      // Each call enqueues an invocation onto this worker's event loop; none can run while
      // this module keeps the loop occupied, so they are all still queued at terminate().
      for (let i = 0; i < 200; i++) fire();

      Atomics.store(queued, 0, 1);
      Atomics.notify(queued, 0);
      while (true) {}
    `,
  });

  await using proc = Bun.spawn({
    cmd: [bunExe(), "main.js"],
    env: bunEnv,
    cwd: String(dir),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  expect({ stdout, stderr, exitCode, signalCode: proc.signalCode }).toEqual({
    stdout: "done\n",
    stderr: "",
    exitCode: 0,
    signalCode: null,
  });
});

// worker.terminate() delivered inside a threadsafe JSCallback used to trip
// "ASSERTION FAILED: !isTerminationException(exception) || hasTerminationRequest()"
// in JSC::VM::setException on the worker thread and re-enter the terminated VM.
it("JSCallback tolerates worker.terminate() arriving inside the callback", async () => {
  using dir = tempDir("ffi-jscallback-terminate", {
    "main.js": `
      import { join } from "node:path";
      import { Worker } from "node:worker_threads";

      const sab = new SharedArrayBuffer(4);
      const flag = new Int32Array(sab);

      const worker = new Worker(join(import.meta.dir, "worker.js"), { workerData: sab });
      let terminating = false;
      worker.on("error", err => {
        console.error("worker error:", err);
        process.exit(1);
      });
      worker.on("exit", code => {
        if (!terminating) {
          console.error("worker exited early:", code);
          process.exit(1);
        }
      });

      // Wait until the worker thread is inside the native -> JS callback frame.
      await Atomics.waitAsync(flag, 0, 0).value;

      terminating = true;
      await worker.terminate();
      console.log("done");
    `,
    "worker.js": `
      import { CFunction, JSCallback } from "bun:ffi";
      import { workerData } from "node:worker_threads";

      const flag = new Int32Array(workerData);

      const callback = new JSCallback(
        () => {
          // Tell the parent we are inside the native -> JS callback frame, then
          // spin until worker.terminate() delivers the TerminationException.
          Atomics.store(flag, 0, 1);
          Atomics.notify(flag, 0);
          while (true) {}
        },
        { returns: "void", args: [], threadsafe: true },
      );

      // CFunction makes the callback's native function pointer callable from JS. A threadsafe
      // JSCallback enqueues a task instead of running synchronously, so the callback runs at
      // the top of the worker's event loop once this module finishes evaluating.
      const fire = new CFunction({ ptr: callback.ptr, returns: "void", args: [] });
      fire();

      // Keep the worker alive until the queued callback task runs.
      setInterval(() => {}, 1000);
    `,
  });

  await using proc = Bun.spawn({
    cmd: [bunExe(), "main.js"],
    env: bunEnv,
    cwd: String(dir),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  expect({ stdout, stderr, exitCode, signalCode: proc.signalCode }).toEqual({
    stdout: "done\n",
    stderr: "",
    exitCode: 0,
    signalCode: null,
  });
});

const libPath =
  platform() === "darwin"
    ? "/usr/lib/libSystem.B.dylib"
    : existsSync("/lib/x86_64-linux-gnu/libc.so.6") && isGlibcVersionAtLeast("2.36.0")
      ? "/lib/x86_64-linux-gnu/libc.so.6"
      : null;

const libSymbols = {
  memchr: {
    returns: "ptr",
    args: ["ptr", "int", "usize"],
  },
  strcpy: {
    returns: "ptr",
    args: ["ptr", "ptr"],
  },
  strcat: {
    returns: "ptr",
    args: ["ptr", "ptr"],
  },
  strncat: {
    returns: "ptr",
    args: ["ptr", "ptr", "usize"],
  },
  strcmp: {
    returns: "int",
    args: ["ptr", "ptr"],
  },
  strncmp: {
    returns: "int",
    args: ["ptr", "ptr", "usize"],
  },
  strcoll: {
    returns: "int",
    args: ["ptr", "ptr"],
  },
  strxfrm: {
    returns: "int",
    args: ["ptr", "ptr", "usize"],
  },
  strchr: {
    returns: "ptr",
    args: ["ptr", "int"],
  },
  strrchr: {
    returns: "ptr",
    args: ["ptr", "int"],
  },
  strcspn: {
    returns: "usize",
    args: ["ptr", "ptr"],
  },
  strspn: {
    returns: "usize",
    args: ["ptr", "ptr"],
  },
  strpbrk: {
    returns: "ptr",
    args: ["ptr", "ptr"],
  },
  strstr: {
    returns: "ptr",
    args: ["ptr", "ptr"],
  },
  strtok: {
    returns: "ptr",
    args: ["ptr", "ptr"],
  },
  strerror: {
    returns: "ptr",
    args: ["int"],
  },
  strerror_r: {
    returns: "ptr",
    args: ["int", "ptr", "usize"],
  },
  strsep: {
    returns: "ptr",
    args: ["ptr", "ptr"],
  },
  strsignal: {
    returns: "ptr",
    args: ["int"],
  },
  stpcpy: {
    returns: "ptr",
    args: ["ptr", "ptr"],
  },
  stpncpy: {
    returns: "ptr",
    args: ["ptr", "ptr", "usize"],
  },
  basename: {
    returns: "ptr",
    args: ["ptr"],
  },
  bcmp: {
    returns: "int",
    args: ["ptr", "ptr", "usize"],
  },
  getdate: {
    returns: "ptr",
    args: ["ptr"],
  },
  gmtime: {
    returns: "ptr",
    args: ["ptr"],
  },
  localtime: {
    returns: "ptr",
    args: ["ptr"],
  },
  ctime: {
    returns: "ptr",
    args: ["ptr"],
  },
  asctime: {
    returns: "ptr",
    args: ["ptr"],
  },
  strftime: {
    returns: "usize",
    args: ["ptr", "usize", "ptr", "ptr"],
  },
  strptime: {
    returns: "ptr",
    args: ["ptr", "ptr", "ptr"],
  },
  asctime_r: {
    returns: "ptr",
    args: ["ptr", "ptr"],
  },
  ctime_r: {
    returns: "ptr",
    args: ["ptr", "ptr"],
  },
  gmtime_r: {
    returns: "ptr",
    args: ["ptr", "ptr"],
  },
  localtime_r: {
    returns: "ptr",
    args: ["ptr", "ptr"],
  },
  bcopy: {
    returns: "int",
    args: ["ptr", "ptr", "usize"],
  },
  bzero: {
    returns: "void",
    args: ["ptr", "usize"],
  },
  index: {
    returns: "ptr",
    args: ["ptr", "int"],
  },
  rindex: {
    returns: "ptr",
    args: ["ptr", "int"],
  },
  ffs: {
    returns: "int",
    args: ["int"],
  },
  strcasecmp: {
    returns: "int",
    args: ["ptr", "ptr"],
  },
  strncasecmp: {
    returns: "int",
    args: ["ptr", "ptr", "usize"],
  },
  pthread_attr_init: {
    returns: "int",
    args: ["ptr"],
  },
  pthread_attr_destroy: {
    returns: "int",
    args: ["ptr"],
  },
  pthread_attr_getdetachstate: {
    returns: "int",
    args: ["ptr", "ptr"],
  },
  pthread_attr_setdetachstate: {
    returns: "int",
    args: ["ptr", "int"],
  },
  pthread_attr_getguardsize: {
    returns: "int",
    args: ["ptr", "ptr"],
  },
  pthread_attr_setguardsize: {
    returns: "int",
    args: ["ptr", "usize"],
  },
  pthread_attr_getschedparam: {
    returns: "int",
    args: ["ptr", "ptr"],
  },
  pthread_attr_setschedparam: {
    returns: "int",
    args: ["ptr", "ptr"],
  },
  pthread_attr_getschedpolicy: {
    returns: "int",
    args: ["ptr", "ptr"],
  },
  pthread_attr_setschedpolicy: {
    returns: "int",
    args: ["ptr", "int"],
  },
  pthread_attr_getinheritsched: {
    returns: "int",
    args: ["ptr", "ptr"],
  },
  pthread_attr_setinheritsched: {
    returns: "int",
    args: ["ptr", "int"],
  },
  pthread_attr_getscope: {
    returns: "int",
    args: ["ptr", "ptr"],
  },
  pthread_attr_setscope: {
    returns: "int",
    args: ["ptr", "int"],
  },
  pthread_attr_getstackaddr: {
    returns: "int",
    args: ["ptr", "ptr"],
  },
  pthread_attr_setstackaddr: {
    returns: "int",
    args: ["ptr", "ptr"],
  },
  pthread_attr_getstacksize: {
    returns: "int",
    args: ["ptr", "ptr"],
  },
  pthread_attr_setstacksize: {
    returns: "int",
    args: ["ptr", "usize"],
  },
  pthread_attr_getstack: {
    returns: "int",
    args: ["ptr", "ptr", "ptr"],
  },
  pthread_attr_setstack: {
    returns: "int",
    args: ["ptr", "ptr", "usize"],
  },
  login_tty: {
    returns: "int",
    args: ["int"],
  },
  login: {
    returns: "int",
    args: ["ptr"],
  },
  logout: {
    returns: "int",
    args: ["ptr"],
  },
  strlen: {
    returns: "usize",
    args: ["ptr"],
  },
};

describe.if(!!libPath)("can open more than 63 symbols via", () => {
  for (const [description, libFn] of [
    // For file: URLs since one might do import.meta.resolve()
    ["URL", () => Bun.pathToFileURL(libPath)],

    // file: URLs as a string
    ["file: URL", () => Bun.pathToFileURL(libPath).href],

    // For embedding files since one might do Bun.file(embeddedFile)
    ["Bun.file", () => Bun.file(libPath)],

    // For file path strings
    ["string", () => libPath],
  ]) {
    it(description, () => {
      const libPath = libFn();
      const lib = dlopen(libPath, libSymbols);
      expect(Object.keys(lib.symbols).length).toBe(Object.keys(libSymbols).length);
      expect(lib.symbols.strcasecmp(Buffer.from("ciro\0"), Buffer.from("CIRO\0"))).toBe(0);
      expect(lib.symbols.strlen(Buffer.from("bunbun\0", "ascii"))).toBe(6n);
    });
  }
});

it("linkSymbols() supports a symbol whose name is an array index", () => {
  const callback = new JSCallback(() => 7, { args: [], returns: "int32_t" });
  try {
    const fn = { ptr: callback.ptr, args: [], returns: "int32_t" };
    const lib = linkSymbols({ "0": fn, named: fn });
    try {
      expect(Object.keys(lib.symbols)).toEqual(["0", "named"]);
      expect(lib.symbols[0]()).toBe(7);
    } finally {
      lib.close();
    }
  } finally {
    callback.close();
  }
});

// oven-sh/bun#35405: toBuffer without a finalizer used to mi_free caller-owned
// memory on GC. Subprocess because unpatched builds crash.
describe("toBuffer borrowed-pointer ownership (no bad-free on GC)", () => {
  async function runsClean(script) {
    await using proc = Bun.spawn({
      cmd: [bunExe(), "-e", script],
      env: bunEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    return { stdout, stderr, exitCode };
  }

  const gcLoop = `for (let i = 0; i < 20; i++) { Bun.gc(true); Buffer.alloc(1024 * 1024); }`;

  // Drops the borrowed view first, then the owner, so an invalid free shows up as
  // corrupted caller memory rather than only as a crash.
  const originalSurvives = (index, expected) => `
      adopted = null;
      ${gcLoop}
      if (original[${index}] !== ${expected}) throw new Error("caller memory corrupted after adopted GC: " + original[${index}]);
      original[${index}] = 0x55;
      if (original[${index}] !== 0x55) throw new Error("caller memory not writable after adopted GC");
      original = null;
      ${gcLoop}
  `;

  it.concurrent("toBuffer(ptr(buffer)) does not free caller-owned memory on GC", async () => {
    expect(
      await runsClean(`
      import { ptr, toBuffer } from "bun:ffi";
      let original = Buffer.alloc(64, 0x41);
      let adopted = toBuffer(ptr(original), 0, 64);
      if (adopted[0] !== 0x41) throw new Error("expected a zero-copy view");
      adopted[0] = 0x42;
      if (original[0] !== 0x42) throw new Error("expected an aliasing view");
      ${originalSurvives(0, "0x42")}
      console.log("survived-gc");
    `),
    ).toEqual({ stdout: "survived-gc\n", stderr: "", exitCode: 0 });
  });

  it.concurrent("toBuffer(ptr(buffer), offset) does not free an interior pointer on GC", async () => {
    expect(
      await runsClean(`
      import { ptr, toBuffer } from "bun:ffi";
      let original = Buffer.alloc(64, 0x41);
      let adopted = toBuffer(ptr(original), 8, 48);
      if (adopted[0] !== 0x41) throw new Error("expected a zero-copy view");
      adopted[0] = 0x42;
      if (original[8] !== 0x42) throw new Error("expected a view aliasing original[8]");
      ${originalSurvives(8, "0x42")}
      console.log("survived-gc");
    `),
    ).toEqual({ stdout: "survived-gc\n", stderr: "", exitCode: 0 });
  });

  it.concurrent("toBuffer(ptr(typedArray)) does not free caller-owned memory on GC", async () => {
    expect(
      await runsClean(`
      import { ptr, toBuffer } from "bun:ffi";
      let original = new Uint8Array(64).fill(0x41);
      let adopted = toBuffer(ptr(original), 0, 64);
      if (adopted[0] !== 0x41) throw new Error("expected a zero-copy view");
      adopted[0] = 0x42;
      if (original[0] !== 0x42) throw new Error("expected an aliasing view");
      ${originalSurvives(0, "0x42")}
      console.log("survived-gc");
    `),
    ).toEqual({ stdout: "survived-gc\n", stderr: "", exitCode: 0 });
  });

  // Regression guard: an explicit finalizer still controls disposal and runs exactly
  // once on GC. getDeallocatorBuffer/getDeallocatorCallback each reset the counter.
  it.skipIf(!FFI_FIXTURE_PATH)(
    "toBuffer with an explicit finalizer calls the deallocator exactly once on GC",
    async () => {
      const {
        symbols: { getDeallocatorCallback, getDeallocatorBuffer, getDeallocatorCalledCount },
      } = dlopen(FFI_FIXTURE_PATH, {
        getDeallocatorCallback: { args: [], returns: "ptr" },
        getDeallocatorBuffer: { args: [], returns: "ptr" },
        getDeallocatorCalledCount: { args: [], returns: "int" },
      });
      (() => {
        const bufPtr = getDeallocatorBuffer();
        let buf = toBuffer(bufPtr, 0, 128, getDeallocatorCallback());
        expect(buf.length).toBe(128);
        expect(getDeallocatorCalledCount()).toBe(0);
        buf = null;
      })();
      for (let i = 0; i < 100 && getDeallocatorCalledCount() === 0; i++) {
        Bun.gc(true);
        Buffer.alloc(1024 * 1024);
        await Bun.sleep(0);
      }
      expect(getDeallocatorCalledCount()).toBe(1);
      Bun.gc(true);
      expect(getDeallocatorCalledCount()).toBe(1);
    },
  );
});

// toBuffer hands an arbitrary (pointer, byteLength) pair straight to the Buffer
// hand-off that spawnSync, Bun.$ and others use for their output. That makes it
// the one way to reach the hand-off with a byteLength above kMaxLength (2^32)
// without 4 GiB of real bytes; the views below never touch the memory they
// describe. Subprocess because unpatched builds abort inside JSC.
describe("toBuffer at the Buffer length limit", () => {
  it.concurrent("throws a RangeError above 2^32 bytes and still creates a view of exactly 2^32 bytes", async () => {
    await using proc = Bun.spawn({
      cmd: [
        bunExe(),
        "-e",
        `
        import { ptr, toBuffer } from "bun:ffi";
        const backing = new Uint8Array(16);
        let aboveLimit;
        try {
          aboveLimit = { length: toBuffer(ptr(backing), 0, 2 ** 32 + 1).length };
        } catch (e) {
          aboveLimit = { isRangeError: e instanceof RangeError };
        }
        const atLimit = { length: toBuffer(ptr(backing), 0, 2 ** 32).length };
        console.log(JSON.stringify({ aboveLimit, atLimit }));
        `,
      ],
      env: bunEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    expect({ result: JSON.parse(stdout.trim() || "null"), stderr, exitCode, signalCode: proc.signalCode }).toEqual({
      result: { aboveLimit: { isRangeError: true }, atLimit: { length: 2 ** 32 } },
      stderr: "",
      exitCode: 0,
      signalCode: null,
    });
  });
});

describe.skipIf(!FFI_FIXTURE_PATH)("engine-native FFI (single implementation)", () => {
  const lib = FFI_FIXTURE_PATH;
  it("linkSymbols() binds and calls symbols from raw pointers", () => {
    const {
      symbols: { returns_true, add_int32_t, identity_ptr },
    } = dlopen(lib, {
      returns_true: { args: [], returns: "bool" },
      add_int32_t: { args: ["i32", "i32"], returns: "i32" },
      identity_ptr: { args: ["ptr"], returns: "ptr" },
    });
    const linked = linkSymbols({
      isTrue: { ptr: returns_true.ptr, args: [], returns: "bool" },
      sum: { ptr: add_int32_t.ptr, args: ["i32", "i32"], returns: "i32" },
      echoPtr: { ptr: identity_ptr.ptr, args: ["ptr"], returns: "ptr" },
    });
    expect(linked.symbols.isTrue()).toBe(true);
    expect(linked.symbols.sum(40, 2)).toBe(42);
    expect(linked.symbols.sum(-1, -2)).toBe(-3);
    expect(linked.symbols.echoPtr(1234)).toBe(1234);
    expect(typeof linked.symbols.sum.ptr).toBe("number");
    linked.close();
  });

  it("buffer_length passes the view's byteLength, atomically paired with the pointer", () => {
    const {
      symbols: { bl_echo_len, bl_last_byte },
    } = dlopen(lib, {
      bl_echo_len: { args: ["buffer", "buffer_length"], returns: "u64" },
      bl_last_byte: { args: ["buffer", "buffer_length"], returns: "u32" },
    });
    const u8 = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80]);
    expect(bl_echo_len(u8, u8)).toBe(8n);
    const sub = u8.subarray(2, 5);
    expect(bl_echo_len(sub, sub)).toBe(3n);
    expect(bl_last_byte(sub, sub)).toBe(50);
    const dv = new DataView(u8.buffer, 1, 4);
    expect(bl_echo_len(dv, dv)).toBe(4n);
    expect(bl_last_byte(dv, dv)).toBe(50);
    expect(bl_echo_len(new Float64Array(3), new Float64Array(3))).toBe(24n);
    expect(bl_echo_len(new Uint8Array(0), new Uint8Array(0))).toBe(0n);
    expect(() => bl_echo_len(u8, 8)).toThrow(TypeError);
    expect(() => bl_echo_len(u8, "8")).toThrow(TypeError);
    expect(() =>
      cc({
        source: import.meta.dir + "/ffi-test.c",
        symbols: { bl_echo_len: { args: ["ptr", "buffer_length"], returns: "u64" } },
      }),
    ).toThrow(/buffer_length/);
    expect(() => viewSource({ f: { args: ["buffer_length"], returns: "void" } })).toThrow(/buffer_length/);
    expect(() => viewSource({ f: { args: [], returns: "buffer_length" } })).toThrow(/buffer_length/);
    expect(() => dlopen(lib, { f: { args: [], returns: "buffer_length" } })).toThrow(/buffer_length/);
    expect(() => new JSCallback(() => {}, { args: ["buffer_length"], returns: "void" })).toThrow(/buffer_length/);
  });

  it("u32 arguments >= 2^31 are not sign-flipped (#7007)", () => {
    const {
      symbols: { identity_uint32_t },
    } = dlopen(lib, { identity_uint32_t: { args: ["u32"], returns: "u32" } });
    expect(identity_uint32_t(2 ** 31)).toBe(2 ** 31);
    expect(identity_uint32_t(2 ** 32 - 1)).toBe(2 ** 32 - 1);
    expect(identity_uint32_t(0)).toBe(0);
  });

  it("integer parameters WRAP to width instead of clamping", () => {
    const {
      symbols: { identity_uint8_t },
    } = dlopen(lib, { identity_uint8_t: { args: ["u8"], returns: "u8" } });
    expect(identity_uint8_t(256)).toBe(0);
    expect(identity_uint8_t(257)).toBe(1);
    expect(identity_uint8_t(-1)).toBe(255);
  });

  it("pointers above 2^53 round-trip as exact BigInt (#28068) and BigInt addresses are accepted (#22751)", () => {
    const {
      symbols: { identity_ptr },
    } = dlopen(lib, { identity_ptr: { args: ["ptr"], returns: "ptr" } });
    const big = (1n << 60n) + 7n;
    const round = identity_ptr(big);
    expect(typeof round).toBe("bigint");
    expect(round).toBe(big);
    expect(identity_ptr(1024)).toBe(1024);
    expect(identity_ptr(null)).toBe(null);
  });

  it("numeric strings for numeric parameters throw (intentional behavior change)", () => {
    const {
      symbols: { identity_int32_t },
    } = dlopen(lib, { identity_int32_t: { args: ["i32"], returns: "i32" } });
    expect(() => identity_int32_t("42")).toThrow(TypeError);
    expect(identity_int32_t(42)).toBe(42);
  });

  it("dlopen symbols expose intrinsic .ptr (a real address) and .native", () => {
    const {
      symbols: { returns_true },
    } = dlopen(lib, { returns_true: { args: [], returns: "bool" } });
    expect(typeof returns_true.ptr).toBe("number");
    expect(returns_true.ptr).toBeGreaterThan(0);
    expect(returns_true.native).toBe(returns_true);
    expect(returns_true()).toBe(true);
  });

  it("CFunction returns the engine cell itself with a callable close()", () => {
    const {
      symbols: { returns_42_char },
    } = dlopen(lib, { returns_42_char: { args: [], returns: "char" } });
    const fn = new CFunction({ ptr: returns_42_char.ptr, args: [], returns: "char" });
    expect(fn()).toBe(42);
    expect(typeof fn.close).toBe("function");
    fn.close();
    expect(fn()).toBe(42);
  });

  it("passing a JSCallback OBJECT (not .ptr) as a function-typed argument works", () => {
    const {
      symbols: { cb_identity_42_double },
    } = dlopen(lib, { cb_identity_42_double: { args: ["callback"], returns: "double" } });
    const cb = new JSCallback(() => 42.42, { returns: "double", args: [] });
    try {
      expect(cb_identity_42_double(cb.ptr)).toBe(42.42);
      expect(cb_identity_42_double(cb)).toBe(42.42);
    } finally {
      cb.close();
    }
  });

  it("a JSCallback instance is the engine cell (instanceof + own ptr) and close() is idempotent", () => {
    const cb = new JSCallback(a => a * 2, { args: ["i32"], returns: "i32" });
    expect(cb instanceof JSCallback).toBe(true);
    expect(typeof cb.ptr).toBe("number");
    expect(cb.threadsafe).toBe(false);
    cb.close();
    cb.close();
  });

  it("an omitted callback argument throws instead of calling through NULL", () => {
    const {
      symbols: { cb_identity_true },
    } = dlopen(lib, { cb_identity_true: { args: ["callback"], returns: "bool" } });
    expect(() => cb_identity_true(undefined)).toThrow(TypeError);
  });

  it("napi_env / napi_value are rejected outside cc()", () => {
    expect(() => dlopen(lib, { returns_true: { args: ["napi_env"], returns: "napi_value" } })).toThrow(
      /napi_env \/ napi_value are only supported in bun:ffi cc\(\)/,
    );
    expect(() => new CFunction({ ptr: 1, args: ["napi_env"], returns: "void" })).toThrow(
      /napi_env \/ napi_value are only supported in bun:ffi cc\(\)/,
    );
    expect(() => new JSCallback(() => {}, { args: ["napi_env"], returns: "void" })).toThrow(
      /napi_env \/ napi_value are only supported in bun:ffi cc\(\)/,
    );
    expect(() => linkSymbols({ f: { ptr: 1, args: ["napi_env"], returns: "void" } })).toThrow(
      /napi_env \/ napi_value are only supported in bun:ffi cc\(\)/,
    );
  });

  it("a hot polymorphic call site stays correct across tiers (CallFFI)", () => {
    const {
      symbols: { identity_int32_t },
    } = dlopen(lib, { identity_int32_t: { args: ["i32"], returns: "i32" } });
    const wrappers = [() => identity_int32_t(7), () => identity_int32_t(9)];
    let sum = 0;
    for (let i = 0; i < 400000; ++i) sum += wrappers[i & 1]();
    expect(sum).toBe(200000 * 7 + 200000 * 9);
  });
});

describe.skipIf(!ABI_FIXTURE_PATH)("ABI conformance", () => {
  if (!ABI_FIXTURE_PATH) return;
  const w = (vals, big = false) =>
    big ? vals.reduce((s, v, i) => s + BigInt(v) * BigInt(i + 1), 0n) : vals.reduce((s, v, i) => s + v * (i + 1), 0);

  it("integer widths and signedness at their boundaries", () => {
    const { symbols: s } = dlopen(ABI_FIXTURE_PATH, {
      abi_i8: { args: ["i8"], returns: "i8" },
      abi_u8: { args: ["u8"], returns: "u8" },
      abi_i16: { args: ["i16"], returns: "i16" },
      abi_u16: { args: ["u16"], returns: "u16" },
      abi_i32: { args: ["i32"], returns: "i32" },
      abi_u32: { args: ["u32"], returns: "u32" },
      abi_i64: { args: ["i64"], returns: "i64" },
      abi_u64: { args: ["u64"], returns: "u64" },
      abi_bool: { args: ["bool"], returns: "bool" },
      abi_char: { args: ["char"], returns: "char" },
      abi_f32: { args: ["f32"], returns: "f32" },
      abi_f64: { args: ["f64"], returns: "f64" },
    });
    for (const v of [-128, -1, 0, 1, 127]) expect(s.abi_i8(v)).toBe(v);
    for (const v of [0, 1, 127, 128, 255]) expect(s.abi_u8(v)).toBe(v);
    for (const v of [-32768, -1, 0, 32767]) expect(s.abi_i16(v)).toBe(v);
    for (const v of [0, 32767, 32768, 65535]) expect(s.abi_u16(v)).toBe(v);
    for (const v of [-2147483648, -1, 0, 2147483647]) expect(s.abi_i32(v)).toBe(v);
    for (const v of [0, 2147483647, 2147483648, 4294967295]) expect(s.abi_u32(v)).toBe(v);
    for (const v of [-(2n ** 63n), -1n, 0n, 2n ** 63n - 1n]) expect(s.abi_i64(v)).toBe(v);
    for (const v of [0n, 2n ** 63n, 2n ** 64n - 1n]) expect(s.abi_u64(v)).toBe(v);
    expect(s.abi_bool(true)).toBe(false);
    expect(s.abi_bool(false)).toBe(true);
    for (const v of [0, 65, 127]) expect(s.abi_char(v)).toBe(v);
    for (const v of [0, 1.5, -2.25, 3.4028234663852886e38]) expect(s.abi_f32(v)).toBeCloseTo(v, 6);
    for (const v of [0, 1e-300, 1.7976931348623157e308, -Number.EPSILON, Math.PI]) expect(s.abi_f64(v)).toBe(v);
  });

  it("i32 args past the register count (stack spill, all ABIs)", () => {
    const {
      symbols: { abi_sum_i32_x10 },
    } = dlopen(ABI_FIXTURE_PATH, { abi_sum_i32_x10: { args: Array(10).fill("i32"), returns: "i64" } });
    const cases = [
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      [-1, -2, -3, -4, -5, -6, -7, -8, -9, -10],
      [2147483647, -2147483648, 0, 1, -1, 7, 7, 7, 7, 7],
      [100000, 4, 5, -1, 6, 8, 1, 2, 2, 3],
    ];
    for (const a of cases) expect(abi_sum_i32_x10(...a)).toBe(w(a, true));
  });

  it("i64 args past the register count", () => {
    const {
      symbols: { abi_sum_i64_x10 },
    } = dlopen(ABI_FIXTURE_PATH, { abi_sum_i64_x10: { args: Array(10).fill("i64"), returns: "i64" } });
    const a = [1n, -2n, 3n, 2n ** 40n, -(2n ** 40n), 5n, 6n, -7n, 8n, 9n];
    expect(abi_sum_i64_x10(...a)).toBe(w(a, true));
  });

  it("f64 args past the FP register count", () => {
    const {
      symbols: { abi_sum_f64_x10 },
    } = dlopen(ABI_FIXTURE_PATH, { abi_sum_f64_x10: { args: Array(10).fill("f64"), returns: "f64" } });
    const a = [0.5, 1.25, -2.5, 3.125, 4, -5.5, 6.75, 7, 8.5, -9.25];
    expect(abi_sum_f64_x10(...a)).toBeCloseTo(w(a), 9);
  });

  it("f32 args past the FP register count (single-precision handling)", () => {
    const {
      symbols: { abi_sum_f32_x10 },
    } = dlopen(ABI_FIXTURE_PATH, { abi_sum_f32_x10: { args: Array(10).fill("f32"), returns: "f64" } });
    const a = [0.5, 1.25, -2.5, 3.125, 4, -5.5, 6.75, 7, 8.5, -9.25];
    expect(abi_sum_f32_x10(...a)).toBeCloseTo(w(a), 5);
  });

  it("mixed alternating int/float, 12 args (Win64 positional vs SysV/AAPCS64 separate)", () => {
    const args = ["i32", "f64", "i32", "f64", "i32", "f64", "i32", "f64", "i32", "f64", "i32", "f64"];
    const {
      symbols: { abi_mix12 },
    } = dlopen(ABI_FIXTURE_PATH, { abi_mix12: { args, returns: "f64" } });
    const a = [1, 0.5, -3, 1.5, 5, -2.5, 7, 3.5, -9, 4.5, 11, -5.5];
    expect(abi_mix12(...a)).toBeCloseTo(w(a), 9);
    const b = [2147483647, 1e-3, -2147483648, 1e6, 3, 4.25, -6, 7.75, 8, -9.5, 10, 0.125];
    expect(abi_mix12(...b)).toBeCloseTo(w(b), 6);
  });

  it("mixed i64/f64 past the register count", () => {
    const args = ["i64", "f64", "i64", "f64", "i64", "f64", "i64", "f64", "i64", "f64"];
    const {
      symbols: { abi_mix_i64f64 },
    } = dlopen(ABI_FIXTURE_PATH, { abi_mix_i64f64: { args, returns: "i64" } });
    const a = [10n, 2, 30n, 4, 50n, 6, 70n, 8, 90n, 10];
    const expected = a.reduce((s, v, i) => s + (typeof v === "bigint" ? v * BigInt(i + 1) : BigInt(v * (i + 1))), 0n);
    expect(abi_mix_i64f64(...a)).toBe(expected);
  });

  it("u8 args past the register count (sub-word stack packing / Darwin natural alignment)", () => {
    const {
      symbols: { abi_sum_u8_x12 },
    } = dlopen(ABI_FIXTURE_PATH, { abi_sum_u8_x12: { args: Array(12).fill("u8"), returns: "i64" } });
    const a = [255, 1, 128, 0, 200, 3, 17, 254, 99, 42, 7, 250];
    expect(abi_sum_u8_x12(...a)).toBe(w(a, true));
  });

  it("i8 args past the register count (stacked byte sign-extension)", () => {
    const {
      symbols: { abi_sum_i8_x12 },
    } = dlopen(ABI_FIXTURE_PATH, { abi_sum_i8_x12: { args: Array(12).fill("i8"), returns: "i64" } });
    const a = [-128, 127, -1, 0, -100, 3, 17, -2, 99, -42, 7, -50];
    expect(abi_sum_i8_x12(...a)).toBe(w(a, true));
  });

  it("i16 args past the register count", () => {
    const {
      symbols: { abi_sum_i16_x12 },
    } = dlopen(ABI_FIXTURE_PATH, { abi_sum_i16_x12: { args: Array(12).fill("i16"), returns: "i64" } });
    const a = [-32768, 32767, -1, 0, -1000, 3, 1717, -2, 9999, -4242, 7, -50];
    expect(abi_sum_i16_x12(...a)).toBe(w(a, true));
  });

  it("bool args past the register count (each exactly 0/1)", () => {
    const {
      symbols: { abi_bools_x10 },
    } = dlopen(ABI_FIXTURE_PATH, { abi_bools_x10: { args: Array(10).fill("bool"), returns: "i32" } });
    const bits = [true, false, true, true, false, false, true, false, true, true];
    expect(abi_bools_x10(...bits)).toBe(bits.reduce((s, b, i) => s + (b ? 1 << i : 0), 0));
  });

  it("callback direction: C invokes JS callbacks with many-arg shapes", () => {
    const { symbols: s } = dlopen(ABI_FIXTURE_PATH, {
      abi_cb_i32_x10: { args: ["callback", "i32"], returns: "i64" },
      abi_cb_f64_x10: { args: ["callback", "f64"], returns: "f64" },
      abi_cb_mix12: { args: ["callback", "i32", "f64"], returns: "f64" },
      abi_cb_i64_x10: { args: ["callback", "i64"], returns: "i64" },
    });
    const cbI = new JSCallback((...a) => a.reduce((t, v, i) => t + BigInt(v) * BigInt(i + 1), 0n), {
      args: Array(10).fill("i32"),
      returns: "i64",
    });
    const cbF = new JSCallback((...a) => a.reduce((t, v, i) => t + v * (i + 1), 0), {
      args: Array(10).fill("f64"),
      returns: "f64",
    });
    const cbM = new JSCallback((...a) => a.reduce((t, v, i) => t + v * (i + 1), 0), {
      args: ["i32", "f64", "i32", "f64", "i32", "f64", "i32", "f64", "i32", "f64", "i32", "f64"],
      returns: "f64",
    });
    const cbL = new JSCallback((...a) => a.reduce((t, v, i) => t + BigInt(v) * BigInt(i + 1), 0n), {
      args: Array(10).fill("i64"),
      returns: "i64",
    });
    try {
      const ki = 5;
      const ai = Array.from({ length: 10 }, (_, i) => ki + i);
      expect(s.abi_cb_i32_x10(cbI, ki)).toBe(w(ai, true));
      const kf = 1.5;
      const af = Array.from({ length: 10 }, (_, i) => kf + i * 0.5);
      expect(s.abi_cb_f64_x10(cbF, kf)).toBeCloseTo(w(af), 9);
      const i0 = 7,
        d0 = 2.5;
      const am = [i0, d0, i0 + 1, d0 + 1, i0 + 2, d0 + 2, i0 + 3, d0 + 3, i0 + 4, d0 + 4, i0 + 5, d0 + 5];
      expect(s.abi_cb_mix12(cbM, i0, d0)).toBeCloseTo(w(am), 9);
      const kl = 2n ** 40n;
      const al = Array.from({ length: 10 }, (_, i) => kl + BigInt(i));
      expect(s.abi_cb_i64_x10(cbL, kl)).toBe(w(al, true));
    } finally {
      cbI.close();
      cbF.close();
      cbM.close();
      cbL.close();
    }
  });
});

describe.skipIf(!NONBLOCKING_FIXTURE_PATH || !ABI_FIXTURE_PATH || !FFI_FIXTURE_PATH)("nonblocking", () => {
  const lib = NONBLOCKING_FIXTURE_PATH;

  // A native function that waits at a gate returns after open(). So a test decides when a call ends, and nothing
  // waits for a clock. See ffi-nonblocking-fixture.c.
  const gate = () => new Int32Array(new SharedArrayBuffer(4));
  const open = gate => Atomics.store(gate, 0, 1);
  const isSet = flag => Atomics.load(flag, 0) === 1;
  // One turn of the event loop.
  const turn = () => new Promise(resolve => setImmediate(resolve));
  const until = async condition => {
    while (!condition()) await turn();
  };
  // The class and the message of what a promise is rejected with, or undefined for one that is fulfilled.
  const rejection = promise =>
    promise.then(
      () => undefined,
      error => `${error.constructor.name}: ${error.message}`,
    );

  const addAtGate = { args: ["ptr", "i32", "i32"], returns: "i32", nonblocking: true };
  const fillAtGate = { args: ["ptr", "ptr", "ptr", "u64", "u8"], returns: "void", nonblocking: true };
  const refused = api => `nonblocking is only supported in bun:ffi dlopen/linkSymbols/CFunction, not in ${api}`;

  // A function that ignored the option would block, and a call that waits at a gate would never return.
  beforeAll(() => {
    const library = dlopen(lib, { nb_nothing: { returns: "void", nonblocking: true } });
    try {
      expect(library.symbols.nb_nothing()).toBeInstanceOf(Promise);
    } finally {
      library.close();
    }
  });

  it("the function returns a promise, and the native function runs on another thread", async () => {
    const here = dlopen(lib, { nb_thread: { returns: "u64" } });
    const there = dlopen(lib, { nb_thread: { returns: "u64", nonblocking: true } });
    try {
      const result = there.symbols.nb_thread();
      expect(result).toBeInstanceOf(Promise);
      const thread = await result;
      expect(typeof thread).toBe("bigint");
      expect(thread).not.toBe(here.symbols.nb_thread());
    } finally {
      here.close();
      there.close();
    }
  });

  it("a native function that uses 6 MB of stack returns", async () => {
    const library = dlopen(lib, { nb_burn: { args: ["i32"], returns: "i32", nonblocking: true } });
    try {
      // More than the 4 MB that a thread of the work pool has in a release build for Linux or macOS. The function
      // writes one byte in every 4096 of them, and returns how many it wrote.
      expect(await library.symbols.nb_burn(6)).toBe((6 << 20) / 4096);
    } finally {
      library.close();
    }
  });

  it("timers and file reads are served while three native calls wait", async () => {
    const library = dlopen(lib, { nb_add_at_gate: addAtGate });
    const { nb_add_at_gate } = library.symbols;
    const g = gate();
    try {
      const all = Promise.all([nb_add_at_gate(g, 1, 2), nb_add_at_gate(g, 3, 4), nb_add_at_gate(g, 5, 6)]);
      let isSettled = false;
      all.finally(() => (isSettled = true)).catch(() => {});

      // The timer is what is tested: it fires although none of the three calls can return.
      const fired = Promise.withResolvers();
      setTimeout(fired.resolve, 1);
      await fired.promise;
      expect((await Bun.file(import.meta.path).text()).length).toBeGreaterThan(0);
      await turn();
      expect(isSettled).toBe(false);

      open(g);
      expect(await all).toEqual([3, 7, 11]);
    } finally {
      open(g);
      library.close();
    }
  });

  it("dlopen(), linkSymbols(), CFunction() and the functions of Bun.FFI behind them take the option", async () => {
    const signature = { args: ["i32", "i32"], returns: "i32", nonblocking: true };
    const opened = dlopen(lib, { nb_add: signature });
    const withAddress = { ...signature, ptr: opened.symbols.nb_add.ptr };
    const linked = linkSymbols({ add: withAddress });
    const openedByNative = native.dlopen(lib, { nb_add: signature });
    const linkedByBunFFI = Bun.FFI.linkSymbols({ add: withAddress });
    try {
      const functions = {
        dlopen: opened.symbols.nb_add,
        linkSymbols: linked.symbols.add,
        CFunction: new CFunction(withAddress),
        "native.dlopen": openedByNative.symbols.nb_add,
        "Bun.FFI.linkSymbols": linkedByBunFFI.symbols.add,
      };
      for (const [api, add] of Object.entries(functions)) {
        const result = add(40, 2);
        expect([api, result instanceof Promise]).toEqual([api, true]);
        expect([api, await result]).toEqual([api, 42]);
      }
    } finally {
      for (const library of [opened, linked, openedByNative, linkedByBunFFI]) library.close();
    }
  });

  it("a call resolves to what a blocking call returns, for every type", async () => {
    const signatures = {
      abi_i8: { args: ["i8"], returns: "i8" },
      abi_u8: { args: ["u8"], returns: "u8" },
      abi_i16: { args: ["i16"], returns: "i16" },
      abi_u16: { args: ["u16"], returns: "u16" },
      abi_i32: { args: ["i32"], returns: "i32" },
      abi_u32: { args: ["u32"], returns: "u32" },
      abi_i64: { args: ["i64"], returns: "i64" },
      abi_u64: { args: ["u64"], returns: "u64" },
      abi_f32: { args: ["f32"], returns: "f32" },
      abi_f64: { args: ["f64"], returns: "f64" },
      abi_bool: { args: ["bool"], returns: "bool" },
      abi_char: { args: ["char"], returns: "char" },
      abi_sum_i32_x10: { args: Array(10).fill("i32"), returns: "i64" },
      abi_sum_f64_x10: { args: Array(10).fill("f64"), returns: "f64" },
      abi_sum_f32_x10: { args: Array(10).fill("f32"), returns: "f64" },
      abi_sum_u8_x12: { args: Array(12).fill("u8"), returns: "i64" },
      abi_mix12: { args: Array.from({ length: 12 }, (_, index) => (index % 2 ? "f64" : "i32")), returns: "f64" },
      abi_mix_i64f64: { args: Array.from({ length: 10 }, (_, index) => (index % 2 ? "f64" : "i64")), returns: "i64" },
      abi_bools_x10: { args: Array(10).fill("bool"), returns: "i32" },
    };
    const fast = {
      abi_i64: { args: ["i64_fast"], returns: "i64_fast" },
      abi_u64: { args: ["u64_fast"], returns: "u64_fast" },
    };
    const pointers = { identity_ptr: { args: ["ptr"], returns: "ptr" } };
    const count = length => Array.from({ length }, (_, index) => index + 1);
    const cases = [
      [signatures, "abi_i8", -128],
      [signatures, "abi_u8", 255],
      [signatures, "abi_i16", -32768],
      [signatures, "abi_u16", 65535],
      [signatures, "abi_i32", -2147483648],
      [signatures, "abi_u32", 4294967295],
      [signatures, "abi_i64", -(2n ** 63n)],
      [signatures, "abi_u64", 2n ** 64n - 1n],
      [signatures, "abi_f32", 0.1],
      [signatures, "abi_f64", Math.PI],
      [signatures, "abi_f64", NaN],
      [signatures, "abi_bool", true],
      [signatures, "abi_bool", false],
      [signatures, "abi_char", 65],
      [signatures, "abi_sum_i32_x10", ...count(10)],
      [signatures, "abi_sum_f64_x10", ...count(10).map(value => value + 0.5)],
      [signatures, "abi_sum_f32_x10", ...count(10).map(value => value + 0.25)],
      [signatures, "abi_sum_u8_x12", ...count(12).map(value => 255 - value)],
      [signatures, "abi_mix12", ...count(12).map(value => (value % 2 ? value : value + 0.5))],
      [signatures, "abi_mix_i64f64", ...count(10).map(value => (value % 2 ? 2n ** 40n + BigInt(value) : value + 0.5))],
      [signatures, "abi_bools_x10", ...count(10).map(value => value % 3 === 0)],
      [fast, "abi_i64", -42],
      [fast, "abi_i64", -(2n ** 62n)],
      [fast, "abi_u64", 42],
      [fast, "abi_u64", 2n ** 63n],
      [pointers, "identity_ptr", 1234],
      [pointers, "identity_ptr", null],
      [pointers, "identity_ptr", 2n ** 60n],
    ];
    const nonblocking = symbols =>
      Object.fromEntries(
        Object.entries(symbols).map(([name, signature]) => [name, { ...signature, nonblocking: true }]),
      );
    const path = symbols => (symbols === pointers ? FFI_FIXTURE_PATH : ABI_FIXTURE_PATH);
    const libraries = new Map(
      [signatures, fast, pointers].map(symbols => [
        symbols,
        { blocking: dlopen(path(symbols), symbols), nonblocking: dlopen(path(symbols), nonblocking(symbols)) },
      ]),
    );
    try {
      for (const [symbols, name, ...args] of cases) {
        const library = libraries.get(symbols);
        const expected = library.blocking.symbols[name](...args);
        expect([name, args, await library.nonblocking.symbols[name](...args)]).toEqual([name, args, expected]);
      }
    } finally {
      for (const { blocking, nonblocking } of libraries.values()) {
        blocking.close();
        nonblocking.close();
      }
    }
  });

  it("an argument that is not passed converts as undefined does, and a void function resolves to undefined", async () => {
    const library = dlopen(lib, {
      nb_add: { args: ["i32", "i32"], returns: "i32", nonblocking: true },
      nb_nothing: { returns: "void", nonblocking: true },
    });
    try {
      expect(await library.symbols.nb_add(40)).toBe(40);
      expect(await library.symbols.nb_add(40, 2, 1000)).toBe(42);
      expect(await library.symbols.nb_nothing()).toBeUndefined();
    } finally {
      library.close();
    }
  });

  it("a value that the type refuses rejects the promise with the error of a blocking call", async () => {
    const signature = { args: ["i32", "i32"], returns: "i32" };
    const blocking = dlopen(lib, { nb_add: signature });
    const nonblocking = dlopen(lib, { nb_add: { ...signature, nonblocking: true } });
    try {
      const thrown = (() => {
        try {
          blocking.symbols.nb_add(Symbol("not a number"), 1);
        } catch (error) {
          return error;
        }
      })();
      expect(thrown).toBeInstanceOf(TypeError);

      // Nothing is thrown where the function is called.
      const result = nonblocking.symbols.nb_add(Symbol("not a number"), 1);
      expect(result).toBeInstanceOf(Promise);
      const rejected = await result.then(
        () => undefined,
        error => error,
      );
      expect(rejected).toBeInstanceOf(TypeError);
      expect(rejected.message).toBe(thrown.message);
    } finally {
      blocking.close();
      nonblocking.close();
    }
  });

  it("a text is passed and returned as in a blocking call", async () => {
    const texts = dlopen(FFI_FIXTURE_PATH, {
      returns_cstring: { returns: "cstring", nonblocking: true },
      returns_null_cstring: { returns: "cstring", nonblocking: true },
      echoes_cstring: { args: ["cstring"], returns: "cstring", nonblocking: true },
    });
    const library = dlopen(lib, {
      nb_strlen_at_gate: { args: ["ptr", "cstring"], returns: "u64", nonblocking: true },
    });
    const g = gate();
    try {
      expect(await texts.symbols.returns_cstring()).toBe("engine cstring");
      expect(await texts.symbols.returns_null_cstring()).toBeNull();
      expect(await texts.symbols.echoes_cstring("héllo, wörld ✓")).toBe("héllo, wörld ✓");
      expect(await texts.symbols.echoes_cstring(Buffer.from("from a buffer\0"))).toBe("from a buffer");
      expect(await texts.symbols.echoes_cstring(null)).toBeNull();

      // Each call has the bytes of its own text for as long as it runs, also when the texts are garbage by then.
      const lengths = Promise.all(
        ["one", "a longer one", "héllo"].map(text => library.symbols.nb_strlen_at_gate(g, text + "!")),
      );
      await turn();
      Bun.gc(true);
      open(g);
      expect(await lengths).toEqual([4n, 13n, 7n]);
    } finally {
      open(g);
      texts.close();
      library.close();
    }
  });

  it("a text result is copied when the native function returns, before its storage is written again", async () => {
    // The copy of the fixture that has nb_text_in_scratch(), which returns the one buffer of its thread.
    const copy = compileFixture(import.meta.dir + "/ffi-nonblocking-fixture.c", {
      flags: ["-DFFI_FIXTURE_WITH_SCRATCH"],
    });
    const library = dlopen(copy, { nb_text_in_scratch: { args: ["cstring"], returns: "cstring", nonblocking: true } });
    // More calls than the pool has threads, so that a thread makes more than one.
    const texts = Array.from({ length: 100 }, (_, index) => `text ${index}`);
    try {
      // The JS thread settles no promise while it starts the calls. So a text that it read from the buffer when it
      // settles a promise would be that of a later call of the same thread.
      expect(await Promise.all(texts.map(text => library.symbols.nb_text_in_scratch(text)))).toEqual(texts);
    } finally {
      library.close();
    }
  });

  describe("what the native code writes to", () => {
    const kinds = [
      ["a small Uint8Array", () => new Uint8Array(16), true],
      ["a large Uint8Array", () => new Uint8Array(1 << 20), true],
      ["a Float64Array", () => new Float64Array(8), true],
      ["a view in the middle of an ArrayBuffer", () => new Uint8Array(new ArrayBuffer(256), 64, 32), true],
      // The ArrayBuffer of the pool belongs to every small Buffer, so the test does not transfer it.
      ["a Buffer of the pool", () => Buffer.allocUnsafe(32), false],
      ["a DataView", () => new DataView(new ArrayBuffer(64)), true],
      ["an ArrayBuffer", () => new ArrayBuffer(64), true],
      ["a view of a SharedArrayBuffer", () => new Uint8Array(new SharedArrayBuffer(64)), false],
      // The other types that a buffer is passed for.
      ["a Uint8Array for a `buffer`", () => new Uint8Array(16), true, "buffer"],
      ["a Uint8Array for a `cstring`", () => new Uint8Array(16), true, "cstring"],
    ];
    it.each(kinds)("%s stays where it is until the call has returned", async (_, make, canTransfer, type = "ptr") => {
      const library = dlopen(lib, { nb_fill_at_gate: { ...fillAtGate, args: ["ptr", "ptr", type, "u64", "u8"] } });
      const g = gate();
      const entered = gate();
      // Nothing but the call holds what it writes to.
      const start = () => {
        const target = make();
        return {
          weak: new WeakRef(target),
          call: library.symbols.nb_fill_at_gate(g, entered, target, target.byteLength, 0x5a),
        };
      };
      try {
        const { weak, call } = start();
        await until(() => isSet(entered));
        Bun.gc(true);
        const target = weak.deref();
        expect(target).toBeDefined();

        const buffer = ArrayBuffer.isView(target) ? target.buffer : target;
        const bytes = () =>
          ArrayBuffer.isView(target) ? Buffer.from(buffer, target.byteOffset, target.byteLength) : Buffer.from(buffer);
        // While the native code can write to the bytes, a transfer copies them and the buffer stays attached.
        if (canTransfer) {
          buffer.transfer();
          expect(buffer.detached).toBe(false);
        }

        open(g);
        await call;
        expect(bytes().equals(Buffer.alloc(target.byteLength, 0x5a))).toBe(true);

        if (canTransfer) {
          buffer.transfer();
          expect(buffer.detached).toBe(true);
        }
      } finally {
        open(g);
        library.close();
      }
    });

    it("the first call moves the bytes of a small view that has no ArrayBuffer, and no later call does", async () => {
      const library = dlopen(lib, { nb_fill_at_gate: fillAtGate });
      // The gate is open, so each call returns at once.
      const g = gate();
      open(g);
      const views = {
        small: new Uint8Array(16),
        smallOverAnArrayBuffer: new Uint8Array(new ArrayBuffer(16)),
        large: new Uint8Array(1001),
      };
      const addresses = () => Object.values(views).map(view => ptr(view));
      const fill = byte =>
        Promise.all(
          Object.values(views).map(view => library.symbols.nb_fill_at_gate(g, gate(), view, view.length, byte)),
        );
      try {
        const before = addresses();
        await fill(1);
        const after = addresses();
        await fill(2);
        // The docs say so: an address that ptr() returned for such a view before the first call is not its address
        // any more. Memory whose address native code keeps is to be a view over an ArrayBuffer.
        expect({
          movedByTheFirstCall: Object.keys(views).filter((_, index) => before[index] !== after[index]),
          movedByTheSecondCall: Object.keys(views).filter((_, index) => after[index] !== addresses()[index]),
          bytes: Object.values(views).map(view => view.every(byte => byte === 2)),
        }).toEqual({ movedByTheFirstCall: ["small"], movedByTheSecondCall: [], bytes: [true, true, true] });
      } finally {
        library.close();
      }
    });

    it("a view of a SharedArrayBuffer can be read as a text while the native function writes it", async () => {
      const library = dlopen(lib, {
        nb_rewrite_at_gate: { args: ["ptr", "ptr", "ptr", "u64"], returns: "void", nonblocking: true },
      });
      const g = gate();
      const entered = gate();
      const shared = Buffer.from(new SharedArrayBuffer(4096));
      const decoder = new TextDecoder();
      const stringDecoder = new StringDecoder("utf8");
      try {
        const call = library.symbols.nb_rewrite_at_gate(g, entered, shared, shared.length);
        await until(() => isSet(entered));
        // A reader measures the text and then converts it. Bytes that change between the two would make it write past
        // what it allocated, so a reader takes a copy of shared memory first. Memory that is not shared has no such
        // copy: the docs say to leave it alone until the promise has settled.
        let longest = 0;
        for (let round = 0; round < 200; round++) {
          for (const text of [shared.toString("utf8"), decoder.decode(shared), stringDecoder.write(shared)]) {
            longest = Math.max(longest, text.length);
          }
        }
        open(g);
        await call;
        expect(longest).toBeWithin(1, shared.length + 1);
      } finally {
        open(g);
        library.close();
      }
    });

    const asNumber = address => address;
    const inObject = address => ({ ptr: address });
    it.each([
      ["a small Uint8Array whose ptr() is passed", () => new Uint8Array(16), asNumber],
      ["a large Uint8Array whose ptr() is passed", () => new Uint8Array(1 << 20), asNumber],
      ["a small Uint8Array whose ptr() is passed in an object", () => new Uint8Array(16), inObject],
      ["a large Uint8Array whose ptr() is passed in an object", () => new Uint8Array(1 << 20), inObject],
    ])("%s is kept until the call has returned", async (_, make, pass) => {
      const library = dlopen(lib, { nb_fill_at_gate: fillAtGate });
      const g = gate();
      const entered = gate();
      // The function that called ptr() returns, and then nothing but the call holds the buffer.
      const start = () => {
        const target = make();
        return {
          weak: new WeakRef(target),
          call: library.symbols.nb_fill_at_gate(g, entered, pass(ptr(target)), target.byteLength, 0x5a),
        };
      };
      try {
        const { weak, call } = start();
        await until(() => isSet(entered));
        Bun.gc(true);
        const target = weak.deref();
        expect(target).toBeDefined();

        open(g);
        await call;
        expect(Buffer.alloc(target.byteLength, 0x5a).equals(target)).toBe(true);
      } finally {
        open(g);
        library.close();
      }
    });

    it("an object with a `ptr` is kept until the call has returned", async () => {
      const library = dlopen(lib, { nb_fill_at_gate: fillAtGate });
      const g = gate();
      const entered = gate();
      // Stands for native memory that a wrapper frees when its object is collected. The test keeps it.
      const memory = new Uint8Array(16);
      const collected = [];
      const registry = new FinalizationRegistry(name => collected.push(name));
      // Nothing but the call holds the object.
      const start = () => {
        const wrapper = { ptr: ptr(memory) };
        registry.register(wrapper, "wrapper");
        return {
          weak: new WeakRef(wrapper),
          call: library.symbols.nb_fill_at_gate(g, entered, wrapper, memory.byteLength, 0x5a),
        };
      };
      try {
        const { weak, call } = start();
        await until(() => isSet(entered));
        // The registry tells of an object that was collected in the turn after the collection.
        Bun.gc(true);
        await turn();
        expect({ isAlive: weak.deref() !== undefined, collected }).toEqual({ isAlive: true, collected: [] });

        open(g);
        await call;
        expect(memory.every(byte => byte === 0x5a)).toBe(true);
      } finally {
        open(g);
        library.close();
      }
    });

    it("a buffer that resize() or grow() can free is refused", async () => {
      const library = dlopen(lib, { nb_fill_at_gate: fillAtGate });
      const g = gate();
      const entered = gate();
      // The native function is not called. If it were, it would not wait.
      open(g);
      try {
        const resizable = new Uint8Array(new ArrayBuffer(16, { maxByteLength: 64 }));
        const memory = new Uint8Array(new WebAssembly.Memory({ initial: 1 }).buffer, 0, 16);
        for (const target of [resizable, resizable.buffer, memory]) {
          await expect(library.symbols.nb_fill_at_gate(g, entered, target, 16, 1)).rejects.toThrow(
            "bun:ffi: a nonblocking function takes no resizable ArrayBuffer and no memory of a WebAssembly.Memory, which resize() and grow() free while the call runs",
          );
        }
        expect(isSet(entered)).toBe(false);
        expect(resizable.every(byte => byte === 0)).toBe(true);

        // A SharedArrayBuffer that grows keeps its bytes where they are.
        const growable = new Uint8Array(new SharedArrayBuffer(16, { maxByteLength: 64 }));
        await library.symbols.nb_fill_at_gate(g, entered, growable, 16, 7);
        expect(growable.every(byte => byte === 7)).toBe(true);
      } finally {
        library.close();
      }
    });
  });

  it("a JSCallback has to be threadsafe, in whatever form it reaches the function", async () => {
    const signature = { args: ["i32"], returns: "void" };
    const libraries = [];
    const symbolsOf = library => {
      libraries.push(library);
      return library.symbols;
    };
    // nb_call_with(callback, value), with the callback declared as a type that can hold its address.
    const taking = type => {
      const symbols = { nb_call_with: { args: [type, "i32"], returns: "void", nonblocking: true } };
      return symbolsOf(dlopen(lib, symbols)).nb_call_with;
    };
    const asCallback = taking("callback");
    const asPointer = taking("ptr");
    const asInteger = taking("u64");
    // A nonblocking function whose native function is the JSCallback itself.
    const over = callback => ({ ...signature, ptr: callback.ptr, nonblocking: true });
    const linked = callback => symbolsOf(linkSymbols({ call: over(callback) })).call;
    const passed =
      'bun:ffi: a nonblocking function runs on another thread, so a JSCallback that is passed to it needs "threadsafe: true"';
    const madeOver =
      'bun:ffi: a nonblocking function runs on another thread, so a JSCallback that it is made over needs "threadsafe: true"';
    // Each makes native code call the JSCallback with 7, on a thread of the pool.
    const forms = [
      ["the JSCallback", passed, callback => asCallback(callback, 7)],
      ["its ptr", passed, callback => asCallback(callback.ptr, 7)],
      ["its ptr as a BigInt", passed, callback => asCallback(BigInt(callback.ptr), 7)],
      ["an object with its ptr", passed, callback => asCallback({ ptr: callback.ptr }, 7)],
      ["the JSCallback as a number", passed, callback => asCallback(+callback, 7)],
      ["the JSCallback for a `ptr`", passed, callback => asPointer(callback, 7)],
      ["its ptr for a `ptr`", passed, callback => asPointer(callback.ptr, 7)],
      ["its ptr for a `u64`", passed, callback => asInteger(callback.ptr, 7)],
      ["a CFunction over its ptr", madeOver, callback => new CFunction(over(callback))(7)],
      ["a function of linkSymbols() over its ptr", madeOver, callback => linked(callback)(7)],
    ];
    const received = [];
    const plain = new JSCallback(() => void received.push("plain"), signature);
    const threadsafe = new JSCallback(value => void received.push(value), { ...signature, threadsafe: true });
    try {
      for (const [form, message, call] of forms) {
        expect({
          form,
          plain: await rejection(call(plain)),
          threadsafe: await rejection(call(threadsafe)),
          received: received.splice(0),
        }).toEqual({ form, plain: "TypeError: " + message, threadsafe: undefined, received: [7] });
      }
      // The plain callback was never called. The turns are for a call of it that came late.
      for (let i = 0; i < 3; i++) await turn();
      expect(received).toEqual([]);
    } finally {
      plain.close();
      threadsafe.close();
      for (const library of libraries) library.close();
    }
  });

  it("the calls that the native function made of a JSCallback have run when the promise settles", async () => {
    const library = dlopen(lib, { nb_call_n: { args: ["callback", "i32"], returns: "void", nonblocking: true } });
    const received = [];
    const callback = new JSCallback(value => void received.push(value), {
      args: ["i32"],
      returns: "void",
      threadsafe: true,
    });
    const inOrder = Array.from({ length: 100 }, (_, index) => index);
    try {
      for (const passed of [callback, callback.ptr]) {
        await library.symbols.nb_call_n(passed, 100);
        // Nothing else is awaited: the 100 calls ran before the promise settled, in the order of the native calls.
        expect(received.splice(0)).toEqual(inOrder);
      }
    } finally {
      callback.close();
      library.close();
    }
  });

  it("a JSCallback that is closed under its calls is closed at once, and those calls call nothing", async () => {
    const library = dlopen(lib, {
      nb_call_at_gate: { args: ["ptr", "callback", "i32"], returns: "void", nonblocking: true },
    });
    const signature = { args: ["i32"], returns: "void", threadsafe: true };
    const received = [];
    const receivedByNext = [];
    const callback = new JSCallback(value => received.push(value), signature);
    const address = callback.ptr;
    const gates = [gate(), gate()];
    let next;
    try {
      const calls = gates.map((g, index) => library.symbols.nb_call_at_gate(g, callback, index + 1));
      callback.close();
      // To close it once more is allowed.
      callback.close();
      // Both native functions have still to call the address. A callback that is made now does not get it.
      next = new JSCallback(value => receivedByNext.push(value), signature);
      expect({ ptr: callback.ptr, nextTookTheAddress: next.ptr === address }).toEqual({
        ptr: null,
        nextTookTheAddress: false,
      });

      open(gates[0]);
      expect(await calls[0]).toBeUndefined();
      open(gates[1]);
      expect(await calls[1]).toBeUndefined();
      // A call of a callback is delivered before the promise settles. These turns are for one that came late.
      for (let i = 0; i < 3; i++) await turn();
      expect({ received, receivedByNext }).toEqual({ received: [], receivedByNext: [] });
    } finally {
      gates.forEach(open);
      callback.close();
      next?.close();
      library.close();
    }
  });

  it("a JSCallback that `using` disposes under its call is closed at once, and that call calls nothing", async () => {
    const library = dlopen(lib, {
      nb_call_at_gate: { args: ["ptr", "callback", "i32"], returns: "void", nonblocking: true },
    });
    const signature = { args: ["i32"], returns: "void", threadsafe: true };
    const received = [];
    const receivedByNext = [];
    const g = gate();
    const start = () => {
      using callback = new JSCallback(value => received.push(value), signature);
      return { callback, call: library.symbols.nb_call_at_gate(g, callback, 7) };
    };
    let next;
    try {
      const { callback, call } = start();
      next = new JSCallback(value => receivedByNext.push(value), signature);
      expect(callback.ptr).toBe(null);

      open(g);
      expect(await call).toBeUndefined();
      for (let i = 0; i < 3; i++) await turn();
      expect({ received, receivedByNext }).toEqual({ received: [], receivedByNext: [] });
    } finally {
      open(g);
      next?.close();
      library.close();
    }
  });

  it("close() leaves the library loaded until the calls in flight have returned", async () => {
    // A copy of the fixture that nothing else has open, so that to close it is to unload it.
    const copy = compileFixture(import.meta.dir + "/ffi-nonblocking-fixture.c", { flags: ["-DFFI_FIXTURE_TO_CLOSE"] });
    const isLoaded = () => readFileSync("/proc/self/maps", "utf8").includes(realpathSync(copy));
    const library = dlopen(copy, { nb_add_at_gate: addAtGate });
    const { nb_add_at_gate } = library.symbols;
    const g = gate();
    try {
      const inFlight = nb_add_at_gate(g, 40, 2);
      library.close();
      if (isLinux) expect(isLoaded()).toBe(true);
      // For a new call the library is closed.
      await expect(nb_add_at_gate(g, 1, 1)).rejects.toThrow(
        new TypeError("bun:ffi: cannot call 'nb_add_at_gate' because its library was closed"),
      );

      open(g);
      expect(await inFlight).toBe(42);
      // The dlclose() of musl never unmaps a library.
      if (isGlibc) expect(isLoaded()).toBe(false);
      // To close it once more is allowed.
      library.close();
    } finally {
      open(g);
    }
  });

  it("a call that is rejected gives back its buffers and its library", async () => {
    const copy = compileFixture(import.meta.dir + "/ffi-nonblocking-fixture.c", {
      flags: ["-DFFI_FIXTURE_TO_CLOSE_AFTER_REJECTIONS"],
    });
    const isLoaded = () => readFileSync("/proc/self/maps", "utf8").includes(realpathSync(copy));
    const library = dlopen(copy, { nb_fill_at_gate: fillAtGate });
    const plain = new JSCallback(() => {}, { args: ["i32"], returns: "void" });
    // The last three arguments of a call, and what it is rejected with. Its first argument is a buffer, which is
    // pinned by then.
    const rejections = [
      [[new Uint8Array(8), Symbol("not a number"), 1], "TypeError: bun:ffi cannot convert argument to 'u64'"],
      [
        [new Uint8Array(new ArrayBuffer(8, { maxByteLength: 16 })), 0, 1],
        "TypeError: bun:ffi: a nonblocking function takes no resizable ArrayBuffer and no memory of a WebAssembly.Memory, which resize() and grow() free while the call runs",
      ],
      [
        [plain, 0, 1],
        'TypeError: bun:ffi: a nonblocking function runs on another thread, so a JSCallback that is passed to it needs "threadsafe: true"',
      ],
      [
        [
          {
            get ptr() {
              throw new RangeError("from the getter");
            },
          },
          0,
          1,
        ],
        "RangeError: from the getter",
      ],
    ];
    try {
      for (const [lastThree, error] of rejections) {
        // Passed as the gate, and open: a native function that ran after all would return, and write nothing.
        const first = new Uint8Array(64).fill(1);
        const rejected = await rejection(library.symbols.nb_fill_at_gate(first, gate(), ...lastThree));
        // A buffer that were still pinned would be copied, and would stay attached.
        first.buffer.transfer();
        expect({ rejected, isGivenBack: first.buffer.detached }).toEqual({ rejected: error, isGivenBack: true });
      }
      if (isLinux) expect(isLoaded()).toBe(true);
      library.close();
      // A call that were still counted as in flight would keep the library loaded.
      if (isGlibc) expect(isLoaded()).toBe(false);
    } finally {
      plain.close();
      library.close();
    }
  });

  it.each([
    [
      "a getter of `ptr`",
      close => [
        {
          get ptr() {
            close();
            return 0;
          },
        },
        0,
        1,
      ],
    ],
    [
      "valueOf() of a number",
      close => [
        new Uint8Array(8),
        0,
        {
          valueOf() {
            close();
            return 1;
          },
        },
      ],
    ],
  ])("close() from %s under a call leaves the library loaded until the call is rejected", async (_, lastThree) => {
    const copy = compileFixture(import.meta.dir + "/ffi-nonblocking-fixture.c", {
      flags: ["-DFFI_FIXTURE_TO_CLOSE_IN_A_CONVERSION"],
    });
    const isLoaded = () => readFileSync("/proc/self/maps", "utf8").includes(realpathSync(copy));
    const library = dlopen(copy, { nb_fill_at_gate: fillAtGate });
    const entered = gate();
    // Passed as the gate, and open: a native function that ran after all would return, and the call would resolve.
    const first = new Uint8Array(64).fill(1);
    let isLoadedInTheConversion;
    const close = () => {
      library.close();
      if (isLinux) isLoadedInTheConversion = isLoaded();
    };
    try {
      const rejected = await rejection(library.symbols.nb_fill_at_gate(first, entered, ...lastThree(close)));
      first.buffer.transfer();
      expect({ rejected, ran: isSet(entered), isGivenBack: first.buffer.detached }).toEqual({
        rejected: "TypeError: bun:ffi: cannot call 'nb_fill_at_gate' because its library was closed",
        ran: false,
        isGivenBack: true,
      });
      if (isLinux) expect(isLoadedInTheConversion).toBe(true);
      // No other call was in flight, so nothing keeps the library now.
      if (isGlibc) expect(isLoaded()).toBe(false);
    } finally {
      library.close();
    }
  });

  it("`nonblocking` is a boolean, and nothing else makes a function of one kind or the other", () => {
    const signature = { ptr: 1, args: [], returns: "void" };
    const message = 'Expected "nonblocking" to be a boolean';
    for (const nonblocking of [1, 0, "true", "", {}, [], 1n, Symbol("true")]) {
      expect(() => dlopen(lib, { nb_nothing: { returns: "void", nonblocking } })).toThrow(new TypeError(message));
      expect(() => linkSymbols({ f: { ...signature, nonblocking } })).toThrow(new TypeError(message));
      expect(() => new CFunction({ ...signature, nonblocking })).toThrow(new TypeError(message));
      expect(() => new JSCallback(() => {}, { args: [], returns: "void", nonblocking })).toThrow(
        new TypeError(message),
      );
      expect(() => viewSource({ f: { returns: "void", nonblocking } })).toThrow(new TypeError(message));
      expect(() => viewSource({ returns: "void", nonblocking }, true)).toThrow(new TypeError(message));
    }

    // Without the option, and with `false`, the function blocks.
    for (const nonblocking of [undefined, null, false]) {
      const library = dlopen(lib, { nb_add: { args: ["i32", "i32"], returns: "i32", nonblocking } });
      try {
        expect(library.symbols.nb_add(40, 2)).toBe(42);
      } finally {
        library.close();
      }
      const callback = new JSCallback(() => {}, { args: [], returns: "void", nonblocking });
      callback.close();
      expect(viewSource({ returns: "void", nonblocking }, true)).toBeString();
    }
  });

  it("JSCallback, viewSource() and cc() refuse a signature that is nonblocking", () => {
    const signature = { args: [], returns: "void", nonblocking: true };
    expect(() => new JSCallback(() => {}, signature)).toThrow(new TypeError(refused("JSCallback")));
    expect(() => viewSource({ f: signature })).toThrow(new TypeError(refused("viewSource")));
    expect(() => viewSource(signature, true)).toThrow(new TypeError(refused("viewSource")));

    // cc() reads the signatures before it compiles anything. A Bun without TinyCC has no cc() to refuse anything.
    const thrownByCC = nonblocking => {
      try {
        cc({ source: join(import.meta.dir, "cc-fixture.c"), symbols: { main: { ...signature, nonblocking } } });
      } catch (error) {
        return /TinyCC is disabled/.test(error.message) ? undefined : [error.constructor, error.message];
      }
    };
    expect(thrownByCC(true) ?? [TypeError, refused("cc()")]).toEqual([TypeError, refused("cc()")]);
    const notBoolean = [TypeError, 'Expected "nonblocking" to be a boolean'];
    expect(thrownByCC(1) ?? notBoolean).toEqual(notBoolean);
  });

  // TinyCC's setjmp/longjmp error handling conflicts with ASan, as cc.test.ts says.
  it.skipIf(isASAN)("a function of cc() runs on another thread through linkSymbols(), with its errno", async () => {
    // TinyCC has no headers of the C library. The variable is that of the thread that runs the function.
    using dir = tempDir("ffi-nonblocking-cc", {
      "out_of_range.c": `
        #if defined(_WIN32)
        extern int *_errno(void);
        #define errno (*_errno())
        #elif defined(__APPLE__)
        extern int *__error(void);
        #define errno (*__error())
        #else
        extern int *__errno_location(void);
        #define errno (*__errno_location())
        #endif
        extern long strtol(const char *, char **, int);

        // What a blocking call would have to read from errno afterwards comes back through \`error\`.
        int out_of_range(const char *text, int *error) {
          errno = 0;
          strtol(text, 0, 10);
          *error = errno;
          return errno != 0;
        }
      `,
    });
    const signature = { args: ["cstring", "ptr"], returns: "i32" };
    let compiled;
    try {
      compiled = cc({ source: join(String(dir), "out_of_range.c"), symbols: { out_of_range: signature } });
    } catch (error) {
      // A Bun without TinyCC has no cc().
      if (/TinyCC is disabled/.test(error.message)) return;
      throw error;
    }
    const linked = linkSymbols({
      out_of_range: { ...signature, ptr: compiled.symbols.out_of_range.ptr, nonblocking: true },
    });
    try {
      const ERANGE = 34;
      const results = [];
      for (const text of ["12", "123456789012345678901234567890"]) {
        const error = new Int32Array(1).fill(-1);
        results.push([await linked.symbols.out_of_range(text, error), error[0]]);
      }
      expect(results).toEqual([
        [0, 0],
        [1, ERANGE],
      ]);
    } finally {
      linked.close();
      // The calls have settled, so nothing runs in the compiled code.
      compiled.close();
    }
  });

  it("the function has the properties of a blocking function", () => {
    const signature = { args: ["ptr", "i32", "i32"], returns: "i32" };
    const blocking = dlopen(lib, { nb_add_at_gate: signature });
    const nonblocking = dlopen(lib, { nb_add_at_gate: { ...signature, nonblocking: true } });
    const describeFunction = fn => ({
      type: typeof fn,
      tag: Object.prototype.toString.call(fn),
      isBelowFunction: Object.getPrototypeOf(fn) === Function.prototype,
      name: fn.name,
      length: fn.length,
      isItsOwnNative: fn.native === fn,
      properties: Object.entries(Object.getOwnPropertyDescriptors(fn)).map(([key, descriptor]) => [
        key,
        { ...descriptor, value: descriptor.value === fn ? "the function" : descriptor.value },
      ]),
    });
    try {
      expect(describeFunction(nonblocking.symbols.nb_add_at_gate)).toEqual(
        describeFunction(blocking.symbols.nb_add_at_gate),
      );
      expect(nonblocking.symbols.nb_add_at_gate.ptr).toBeNumber();
    } finally {
      blocking.close();
      nonblocking.close();
    }
  });

  it("what a call holds survives collections, while it waits for a thread and while it runs", async () => {
    const symbols = {
      nb_strlen_at_gate: { args: ["ptr", "cstring"], returns: "u64", nonblocking: true },
      nb_fill_at_gate: fillAtGate,
    };
    // In a function of its own: when it has returned, nothing but the calls holds the library, the functions and the
    // arguments. There are more calls than threads, so most of them wait for a thread at first.
    const start = (g, round, written) => {
      const library = dlopen(lib, symbols);
      const { nb_strlen_at_gate, nb_fill_at_gate } = library.symbols;
      const terminated = (bytes, length) => bytes.fill(0x78, 0, length);
      const lengths = [];
      const expected = [];
      for (let index = 0; index < 100; index++) {
        const length = 1 + ((round * 7 + index) % 200);
        let text;
        switch (index % 5) {
          case 0:
            text = terminated(new Uint8Array(length + 1), length);
            break;
          case 1:
            text = terminated(Buffer.alloc(length + 1), length);
            break;
          case 2:
            text = terminated(new Uint8Array(new ArrayBuffer(length + 1)), length).buffer;
            break;
          case 3:
            text = Buffer.alloc(length, "x").toString();
            break;
          case 4:
            // ptr() is called here, by the function that makes the call: that is what keeps the buffer.
            text = { ptr: ptr(terminated(new Uint8Array(length + 1), length)) };
            break;
        }
        lengths.push(nb_strlen_at_gate(g, text));
        expected.push(BigInt(length));
      }
      // Nothing holds the promise of this call. It writes the byte of its round.
      nb_fill_at_gate(g, gate(), written.subarray(round, round + 1), 1, 1);
      return { lengths, expected };
    };
    const written = new Uint8Array(new SharedArrayBuffer(10));
    // Bytes without an end. They take the place of a text that was collected, and strlen() does not stop in them.
    const noise = [];
    for (let round = 0; round < written.length; round++) {
      const g = gate();
      try {
        const { lengths, expected } = start(g, round, written);
        Bun.gc(true);
        await turn();
        Bun.gc(true);
        for (let index = 0; index < 400; index++) noise.push(new Uint8Array(1 + (index % 201)).fill(0x79));
        open(g);
        Bun.gc(true);
        expect(await Promise.all(lengths)).toEqual(expected);
      } finally {
        open(g);
      }
    }
    await until(() => written.every(byte => byte === 1));
  });

  // A child process for each: the number of threads and the end of a process are those of a whole program.
  const run = async (source, env = {}, files = {}) => {
    using dir = tempDir("ffi-nonblocking", { "main.js": source, ...files });
    await using proc = Bun.spawn({
      cmd: [bunExe(), "main.js", lib],
      env: { ...bunEnv, ...env },
      cwd: String(dir),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    return { stdout, stderr, exitCode, signalCode: proc.signalCode };
  };
  const gates = `
    const gate = () => new Int32Array(new SharedArrayBuffer(4));
    const isSet = flag => Atomics.load(flag, 0) === 1;
    const turn = () => new Promise(resolve => setImmediate(resolve));
    // With a deadline: a program that waited for ever would end only when the test that waits for it times out.
    const until = async (condition, what) => {
      const deadline = performance.now() + 4000;
      while (!condition()) {
        if (performance.now() > deadline) throw new Error("waited 4 seconds for " + what);
        await turn();
      }
    };
    // For a call that is not to be rejected, and for a worker that is not to throw.
    const fail = error => {
      console.error(error);
      process.exit(1);
    };
  `;

  it.concurrent("32 calls run at a time, on threads that are not those of the work pool", async () => {
    const source = `
      import { dlopen } from "bun:ffi";
      import { readFile } from "node:fs/promises";
      ${gates}
      const library = dlopen(process.argv[2], {
        nb_fill_at_gate: { args: ["ptr", "ptr", "ptr", "u64", "u8"], returns: "void", nonblocking: true },
      });
      const g = gate();
      const entered = Array.from({ length: 40 }, gate);
      const outputs = entered.map(() => new Uint8Array(8));
      const calls = entered.map((flag, index) =>
        library.symbols.nb_fill_at_gate(g, flag, outputs[index], 8, index + 1).catch(fail),
      );
      const running = () => entered.filter(isSet).length;
      await until(() => running() === 32, "32 calls to run");

      // Both are jobs of the work pool, which has two threads here.
      const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(8));
      const file = await readFile(import.meta.path);
      const runningWhileParked = running();

      Atomics.store(g, 0, 1);
      await Promise.all(calls);
      library.close();
      console.log(JSON.stringify({
        runningWhileParked,
        workPool: [digest.byteLength, file.length > 0],
        ran: running(),
        filled: outputs.every((output, index) => output.every(byte => byte === index + 1)),
      }));
    `;
    const { stdout, stderr, exitCode, signalCode } = await run(source, { UV_THREADPOOL_SIZE: "2" });
    expect({ result: JSON.parse(stdout.trim() || "null"), stderr, exitCode, signalCode }).toEqual({
      result: { runningWhileParked: 32, workPool: [32, true], ran: 40, filled: true },
      stderr: "",
      exitCode: 0,
      signalCode: null,
    });
  });

  it.concurrent("a call in flight keeps the process alive until it has settled", async () => {
    const source = `
      import { dlopen } from "bun:ffi";
      ${gates}
      const library = dlopen(process.argv[2], {
        nb_add_at_gate: { args: ["ptr", "i32", "i32"], returns: "i32", nonblocking: true },
      });
      const g = gate();
      library.symbols.nb_add_at_gate(g, 40, 2).then(result => {
        library.close();
        console.log("settled with", result);
      }, fail);
      // After this the event loop has nothing left but the call.
      setImmediate(() => Atomics.store(g, 0, 1));
    `;
    expect(await run(source)).toEqual({ stdout: "settled with 42\n", stderr: "", exitCode: 0, signalCode: null });
  });

  it.concurrent("process.exit() does not wait for a call that never returns", async () => {
    const source = `
      import { dlopen } from "bun:ffi";
      ${gates}
      const library = dlopen(process.argv[2], { nb_forever: { args: ["ptr"], returns: "void", nonblocking: true } });
      const entered = gate();
      library.symbols.nb_forever(entered).catch(fail);
      await until(() => isSet(entered), "the call to run");
      console.log("the call runs");
      process.exit(0);
    `;
    // With BUN_DESTRUCT_VM_ON_EXIT, which finds leaks in a test run, the process frees its VM, and a VM waits for
    // its calls. A program does not set it.
    const env = { BUN_DESTRUCT_VM_ON_EXIT: "0", ASAN_OPTIONS: "detect_leaks=0" };
    expect(await run(source, env)).toEqual({ stdout: "the call runs\n", stderr: "", exitCode: 0, signalCode: null });
  });

  it.concurrent.skipIf(!isLinux || isMusl)(
    "a call is rejected while the system starts no thread for the pool, and the next call runs",
    async () => {
      // As in node-dns.test.js: while the file "refuse" is there, pthread_create() fails for a thread that asks for
      // the stack of the pool.
      using shim = tempDir("ffi-nonblocking-shim", {
        "shim.c": `
          #define _GNU_SOURCE
          #include <dlfcn.h>
          #include <errno.h>
          #include <pthread.h>
          #include <unistd.h>
          typedef int create(pthread_t *, const pthread_attr_t *, void *(*)(void *), void *);
          int pthread_create(pthread_t *thread, const pthread_attr_t *attr, void *(*start)(void *), void *arg) {
            size_t stack = 0;
            if (attr) pthread_attr_getstacksize(attr, &stack);
            if (stack == ${isASAN ? 32 : 18} << 20 && !access("refuse", F_OK)) {
              return write(2, "refused\\n", 8) == 8 ? EAGAIN : EIO;
            }
            return ((create *)dlsym(RTLD_NEXT, "pthread_create"))(thread, attr, start, arg);
          }
        `,
      });
      const preloaded = compileFixture(join(String(shim), "shim.c"), { flags: ["-ldl"] });
      const source = `
        import { dlopen } from "bun:ffi";
        import fs from "node:fs";
        ${gates}
        const library = dlopen(process.argv[2], {
          nb_add_at_gate: { args: ["ptr", "i32", "i32"], returns: "i32", nonblocking: true },
        });
        const threadsOfThePool = () =>
          fs.readdirSync("/proc/self/task").filter(id => {
            try {
              return fs.readFileSync("/proc/self/task/" + id + "/comm", "latin1").startsWith("Bun FFI");
            } catch {
              // The thread has ended.
              return false;
            }
          }).length;

        // The gates are open, so that a call that runs returns. The call that is refused has pinned its gate by then.
        const pinned = new Int32Array(1).fill(1);
        fs.writeFileSync("refuse", "");
        const refused = library.symbols.nb_add_at_gate(pinned, 40, 2);
        const isPromise = refused instanceof Promise;
        let rejection;
        refused.then(
          sum => (rejection = "fulfilled with " + sum),
          error => (rejection = error.constructor.name + ": " + error.message),
        );
        await until(() => rejection !== undefined, "the call that has no thread to settle");
        const threadsWhileRefused = threadsOfThePool();
        fs.unlinkSync("refuse");

        pinned.buffer.transfer();
        const next = await library.symbols.nb_add_at_gate(new Int32Array(1).fill(1), 40, 2).catch(fail);
        library.close();
        console.log(JSON.stringify({
          isPromise,
          rejection,
          threadsWhileRefused,
          isGivenBack: pinned.buffer.detached,
          next,
          hasThreadsAfterwards: threadsOfThePool() > 0,
        }));
      `;
      const env = { LD_PRELOAD: [preloaded, bunEnv.LD_PRELOAD].filter(Boolean).join(":") };
      const { stdout, stderr, exitCode, signalCode } = await run(source, env);
      expect({ result: JSON.parse(stdout.trim() || "null"), stderr, exitCode, signalCode }).toEqual({
        result: {
          isPromise: true,
          rejection: "Error: bun:ffi: failed to start a thread for the nonblocking call",
          threadsWhileRefused: 0,
          isGivenBack: true,
          next: 42,
          hasThreadsAfterwards: true,
        },
        // Of the shim: the pool asked for one thread.
        stderr: "refused\n",
        exitCode: 0,
        signalCode: null,
      });
    },
  );

  it.concurrent("a Worker that is terminated ends when its call has returned", async () => {
    const source = `
      import { Worker } from "node:worker_threads";
      ${gates}
      const worker = file => new Worker(new URL(file, import.meta.url), { workerData: { path: process.argv[2], gate: g, entered } });
      const g = gate();
      const entered = gate();

      const first = worker("./worker.js");
      const result = Promise.withResolvers();
      first.on("message", result.resolve);
      first.on("error", fail);
      await until(() => isSet(entered), "the call of the first worker to run");
      Atomics.store(g, 0, 1);
      console.log("the worker got", await result.promise);
      await first.terminate();

      Atomics.store(g, 0, 0);
      Atomics.store(entered, 0, 0);
      const second = worker("./worker.js");
      second.on("error", fail);
      await until(() => isSet(entered), "the call of the second worker to run");
      const terminated = second.terminate();
      // The thread of the worker is not ended under the native function.
      Atomics.store(g, 0, 1);
      await terminated;
      console.log("terminated");
    `;
    // What the worker throws, also when its call is rejected, is an error event of the Worker.
    const worker = `
      import { dlopen } from "bun:ffi";
      import { parentPort, workerData } from "node:worker_threads";
      const library = dlopen(workerData.path, {
        nb_fill_at_gate: { args: ["ptr", "ptr", "ptr", "u64", "u8"], returns: "void", nonblocking: true },
      });
      const output = new Uint8Array(4);
      const call = library.symbols.nb_fill_at_gate(workerData.gate, workerData.entered, output, 4, 9);
      // The library is unloaded when the call has returned, also in a worker that is terminated before that.
      library.close();
      await call;
      parentPort.postMessage([...output]);
    `;
    expect(await run(source, {}, { "worker.js": worker })).toEqual({
      stdout: "the worker got [ 9, 9, 9, 9 ]\nterminated\n",
      stderr: "",
      exitCode: 0,
      signalCode: null,
    });
  });

  it.concurrent("a Worker that calls process.exit() ends when its call has returned", async () => {
    const source = `
      import { Worker } from "node:worker_threads";
      ${gates}
      const g = gate();
      const entered = gate();
      const exiting = gate();
      const ranOn = gate();
      const output = new Uint8Array(new SharedArrayBuffer(4));
      const worker = new Worker(new URL("./worker.js", import.meta.url), {
        workerData: { path: process.argv[2], gate: g, entered, exiting, ranOn, output },
      });
      worker.on("error", fail);
      let exit;
      worker.on("exit", code => (exit = { code, isFilled: output.every(byte => byte === 9) }));

      // The exit handlers of the worker have run, and its native function is still in the library.
      await until(() => isSet(exiting), "the worker to call process.exit()");
      // A worker that is started only now, and has no call, comes to its end. The worker that waits for its call
      // has not ended by then.
      let hasOtherEnded = false;
      new Worker("process.exit(0)", { eval: true }).on("error", fail).on("exit", () => (hasOtherEnded = true));
      await until(() => hasOtherEnded, "a worker without a call to end");
      const hasEndedUnderTheCall = exit !== undefined;

      Atomics.store(g, 0, 1);
      await until(() => exit !== undefined, "the exit event of the worker");
      console.log(JSON.stringify({ hasEndedUnderTheCall, ...exit, ranOn: isSet(ranOn) }));
    `;
    const worker = `
      import { dlopen } from "bun:ffi";
      import { workerData } from "node:worker_threads";
      ${gates}
      const library = dlopen(workerData.path, {
        nb_fill_at_gate: { args: ["ptr", "ptr", "ptr", "u64", "u8"], returns: "void", nonblocking: true },
      });
      // process.exit() ends the script of the worker where it is called: nothing sets this flag.
      const ranOn = () => Atomics.store(workerData.ranOn, 0, 1);
      library.symbols.nb_fill_at_gate(workerData.gate, workerData.entered, workerData.output, 4, 9).then(ranOn);
      // The call keeps the library loaded. Without this the library would stay open when the worker has ended, and a
      // build that looks for leaks at the end of the process would report what dlopen() allocated.
      library.close();
      process.on("exit", () => Atomics.store(workerData.exiting, 0, 1));
      await until(() => isSet(workerData.entered), "the call to run");
      process.exit(7);
      ranOn();
    `;
    const { stdout, stderr, exitCode, signalCode } = await run(source, {}, { "worker.js": worker });
    expect({ result: JSON.parse(stdout.trim() || "null"), stderr, exitCode, signalCode }).toEqual({
      result: { hasEndedUnderTheCall: false, code: 7, isFilled: true, ranOn: false },
      stderr: "",
      exitCode: 0,
      signalCode: null,
    });
  });

  it.concurrent("the calls of a Worker and those of the main thread wait for the same 32 threads", async () => {
    const source = `
      import { dlopen } from "bun:ffi";
      import { readFile } from "node:fs/promises";
      import { Worker } from "node:worker_threads";
      ${gates}
      const library = dlopen(process.argv[2], { nb_add: { args: ["i32", "i32"], returns: "i32", nonblocking: true } });
      const g = gate();
      const entered = Array.from({ length: 32 }, gate);
      const worker = new Worker(new URL("./worker.js", import.meta.url), {
        workerData: { path: process.argv[2], gate: g, entered },
      });
      worker.on("error", fail);
      let exitCode;
      worker.on("exit", code => (exitCode = code));
      await until(() => entered.every(isSet), "the 32 calls of the worker to run");

      // Every thread of the pool is in a call of the worker. The file is read by a thread of the work pool: a thread
      // for this call, if there were one, would have returned from nb_add() in that time too.
      let sum = "pending";
      library.symbols.nb_add(40, 2).then(value => (sum = value), fail);
      await readFile(import.meta.path);
      for (let i = 0; i < 3; i++) await turn();
      const whileTheWorkerHasTheThreads = sum;

      Atomics.store(g, 0, 1);
      await until(() => sum !== "pending", "the call of the main thread to settle");
      library.close();
      await until(() => exitCode !== undefined, "the worker to end");
      console.log(JSON.stringify({ whileTheWorkerHasTheThreads, afterwards: sum, exitCode }));
    `;
    const worker = `
      import { dlopen } from "bun:ffi";
      import { workerData } from "node:worker_threads";
      const { path, gate, entered } = workerData;
      const library = dlopen(path, {
        nb_fill_at_gate: { args: ["ptr", "ptr", "ptr", "u64", "u8"], returns: "void", nonblocking: true },
      });
      const outputs = entered.map(() => new Uint8Array(1));
      const fill = library.symbols.nb_fill_at_gate;
      await Promise.all(entered.map((flag, index) => fill(gate, flag, outputs[index], 1, 1)));
      library.close();
      if (!outputs.every(output => output[0] === 1)) throw new Error("a call of the worker did not fill its output");
    `;
    const { stdout, stderr, exitCode, signalCode } = await run(source, {}, { "worker.js": worker });
    expect({ result: JSON.parse(stdout.trim() || "null"), stderr, exitCode, signalCode }).toEqual({
      result: { whileTheWorkerHasTheThreads: "pending", afterwards: 42, exitCode: 0 },
      stderr: "",
      exitCode: 0,
      signalCode: null,
    });
  });

  it.concurrent("without the JIT the function is refused as a blocking function is", async () => {
    const source = `
      import { dlopen } from "bun:ffi";
      const messages = [false, true].map(nonblocking => {
        try {
          dlopen(process.argv[2], { nb_nothing: { returns: "void", nonblocking } }).close();
          return "made";
        } catch (error) {
          return error.constructor.name + ": " + error.message;
        }
      });
      console.log(JSON.stringify(messages));
    `;
    const { stdout, stderr, exitCode, signalCode } = await run(source, { BUN_JSC_useJIT: "0" });
    const [blocking, nonblocking] = JSON.parse(stdout.trim() || "[]");
    expect({ nonblocking, stderr, exitCode, signalCode }).toEqual({
      nonblocking: blocking,
      stderr: "",
      exitCode: 0,
      signalCode: null,
    });
    expect(blocking).toBe("TypeError: bun:ffi requires the JIT");
  });
});

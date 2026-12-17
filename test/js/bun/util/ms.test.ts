import { isRope, jscDescribe } from "bun:jsc";
import { describe, expect, test } from "bun:test";
import { bunEnv, bunExe, tempDir } from "harness";
import npmMs from "ms";

// `Bun.ms` gives what the npm package gives, so the package is the table of expected values.
type Ms = (value?: unknown, options?: unknown) => unknown;
const npm = npmMs as Ms;
const ms = Bun.ms as Ms;

const refusal = "Bun.ms() expects a non-empty string or a finite number";

// A copy of the text in a string of its own, 8-bit or 16-bit. A string that JavaScript makes from Latin-1 text is 8-bit.
const narrow = (text: string) => Buffer.from(text, "latin1").toString("latin1");
const wide = (text: string) => Buffer.from(text, "utf16le").toString("utf16le");
const is8Bit = (value: string) => jscDescribe(value).includes("8Bit:(1)");
const repeat = (text: string, count: number) => Buffer.alloc(count, text).toString();

// The ways in which a Latin-1 text of more than two characters reaches `Bun.ms` as something else than one run of
// characters. Each is made from copies and for one call: a string that was read before is one run of characters.
const isLatin1 = (text: string) => !/[^\x00-\xff]/.test(text);
const halves = (text: string) => [text.slice(0, text.length >> 1), text.slice(text.length >> 1)];
const forms: [name: string, make: (text: string) => string, is8Bit: boolean][] = [
  [
    "a rope",
    text =>
      halves(text)
        .map(narrow)
        .reduce((first, second) => first + second),
    true,
  ],
  ["a rope with a 16-bit piece", text => narrow(halves(text)[0]) + wide(halves(text)[1]), false],
  ["a part of an 8-bit string", text => narrow("<<" + text + ">>>").slice(2, -3), true],
  ["a part of a 16-bit string", text => wide("\u65e5<" + text + ">>>").slice(2, -3), false],
];

const show = (value: unknown) =>
  Object.is(value, -0) ? "-0" : typeof value === "string" ? `"${value}"` : String(value);

// Each input that `Bun.ms` and the package do not agree on: in what they return, or in whether they throw.
function differences<Input>(inputs: Iterable<Input>, call: (ms: Ms, input: Input) => unknown) {
  const thrown = Symbol("thrown");
  const outcome = (ms: Ms, input: Input) => {
    try {
      return call(ms, input);
    } catch {
      return thrown;
    }
  };
  const found: string[] = [];
  for (const input of inputs) {
    const [actual, expected] = [outcome(ms, input), outcome(npm, input)];
    if (!Object.is(actual, expected)) found.push(`${JSON.stringify(input)}: ${show(actual)}, not ${show(expected)}`);
  }
  return found;
}

const units =
  "ms msec msecs millisecond milliseconds s sec secs second seconds m min mins minute minutes h hr hrs hour hours d day days w week weeks y yr yrs year years".split(
    " ",
  );
// Close to a unit, and units of other grammars.
const noUnits = "mo month months wk mss msecss se secon dayss ys x e3 us ns µs \u017F m\u212A".split(" ");
const numbers = "0 1 01 100 -0 -1 .5 -.5 0.5 1.5 -1.5 0.001 1.005 4.35 2.675 99.99 0.30000000000000004".split(" ");
const noNumbers = ["", "-", ".", "-.", "1.", "+1", "--1", "1e3", "0x10", "1_000", "1,000", "1..5", "1.5.5", "\u0663"];
const gaps = ["", " ", "  ", "   ", "\t", "\n", "\u00A0"];

function* durations() {
  const cases = (word: string) =>
    new Set([
      word,
      word.toUpperCase(),
      word[0].toUpperCase() + word.slice(1),
      word.slice(0, -1) + word.at(-1)!.toUpperCase(),
    ]);
  const words = ["", ...[...units, ...noUnits].flatMap(word => [...cases(word)])];
  for (const number of numbers) {
    for (const gap of gaps) {
      for (const word of words) {
        yield number + gap + word;
      }
    }
  }
  for (const number of noNumbers) {
    for (const word of ["", "s", " s", "ms", " days"]) {
      yield number + word;
    }
  }
  // Nothing may be before the number or behind the unit. A number without a unit can have spaces behind it.
  for (const duration of ["1", "1s", "1 s", "1.5h", "-1m"]) {
    for (const space of [" ", "  ", "\t", "\n", "\r\n", "\u00A0", "\uFEFF"]) {
      yield space + duration;
      yield duration + space;
    }
  }
  yield* ["abc", "s", "ms", "1 d s", "Infinity", "-Infinity", "NaN", "null", "true", "1h30m", "1 hour 30 minutes"];
  // The 100 characters that the package reads, and one more.
  yield* [repeat("9", 100), repeat("9", 101), repeat("9", 98) + "ms", repeat("9", 99) + "y", repeat("9", 99) + "ms"];
  yield* [98, 99, 100].map(spaces => "1" + repeat(" ", spaces) + "s");
  yield* ["0.1" + repeat("0", 90) + "1", "0." + repeat("0", 97) + "1", "123456789012345678901234567890"];
  yield repeat("1", 50) + "." + repeat("1", 49);
}

describe("Bun.ms", () => {
  test("is a function of two arguments on Bun, with the name of the package", () => {
    expect(Object.getOwnPropertyDescriptor(Bun, "ms")).toEqual({
      value: Bun.ms,
      writable: true,
      enumerable: true,
      configurable: false,
    });
    expect({ type: typeof Bun.ms, name: Bun.ms.name, length: Bun.ms.length, packageLength: npm.length }).toEqual({
      type: "function",
      name: "ms",
      length: 2,
      packageLength: 2,
    });
  });

  test("is the export of the module too", async () => {
    const module = await import("bun");
    expect([typeof module.ms, module.ms === Bun.ms, require("bun").ms === Bun.ms]).toEqual(["function", true, true]);
  });

  describe("a string", () => {
    test("is a number of milliseconds, with or without a unit", () => {
      expect({
        "2 days": Bun.ms("2 days"),
        "1d": Bun.ms("1d"),
        "10h": Bun.ms("10h"),
        "2.5 hrs": Bun.ms("2.5 hrs"),
        "1m": Bun.ms("1m"),
        "5s": Bun.ms("5s"),
        "1y": Bun.ms("1y"),
        "1w": Bun.ms("1w"),
        "100": Bun.ms("100"),
        "-3 days": Bun.ms("-3 days"),
        "-.5h": Bun.ms("-.5h"),
        "1 MiNuTe": Bun.ms("1 MiNuTe"),
        "53 milliseconds": Bun.ms("53 milliseconds"),
      }).toEqual({
        "2 days": 172800000,
        "1d": 86400000,
        "10h": 36000000,
        "2.5 hrs": 9000000,
        "1m": 60000,
        "5s": 5000,
        "1y": 31557600000,
        "1w": 604800000,
        "100": 100,
        "-3 days": -259200000,
        "-.5h": -1800000,
        "1 MiNuTe": 60000,
        "53 milliseconds": 53,
      });
    });

    test("that is no duration is undefined", () => {
      const strings = [
        "soon",
        "1 fortnight",
        "1mo",
        " 1s",
        "1s ",
        "1\ts",
        "+1h",
        "1.",
        "1e3",
        "0x10",
        "Infinity",
        "1h30m",
        "5 µs",
      ];
      expect(strings.map(string => [string, Bun.ms(string)])).toEqual(strings.map(string => [string, undefined]));
      // So a default is one `??` away.
      expect(Bun.ms("soon") ?? 30_000).toBe(30_000);
    });

    test("of more than 100 characters is undefined", () => {
      expect([Bun.ms("1" + repeat(" ", 98) + "s"), Bun.ms("1" + repeat(" ", 99) + "s")]).toEqual([1000, undefined]);
      expect([Bun.ms(repeat("9", 100)), Bun.ms(repeat("9", 101))]).toEqual([1e100, undefined]);
    });

    test("has the sign of its number, also for zero", () => {
      expect([Bun.ms("-0"), Bun.ms("-0s"), Bun.ms("-0 days"), Bun.ms("0")].map(show)).toEqual(["-0", "-0", "-0", "0"]);
    });

    test("gives what the package gives", () => {
      const inputs = [...durations()];
      expect(inputs.length).toBeGreaterThan(20_000);
      expect(differences(inputs, (ms, input) => ms(input))).toEqual([]);
      // Not only because both say undefined.
      expect(inputs.filter(input => input !== "" && Bun.ms(input) !== undefined).length).toBeGreaterThan(5_000);
    });

    test("gives the same as a 16-bit string", () => {
      // A string of one Latin-1 character is always the 8-bit one that the engine keeps.
      const inputs = [...durations()].filter((input, index) => index % 3 === 0 && input.length > 1).map(wide);
      expect([is8Bit("2 days"), inputs.some(is8Bit), inputs.some(isRope)]).toEqual([true, false, false]);
      expect(differences(inputs, (ms, input) => ms(input))).toEqual([]);
      expect(inputs.filter(input => Bun.ms(input) !== undefined).length).toBeGreaterThan(1_000);
    });

    test.each(forms)("gives the same as %s, which it leaves as it is", (_, make, is8BitForm) => {
      const inputs = [...durations()].filter((input, index) => index % 3 === 0 && input.length > 2 && isLatin1(input));
      const wrong: string[] = [];
      let parsed = 0;
      for (const input of inputs) {
        const made = make(input);
        const arrived = [isRope(made), is8Bit(made)];
        const actual = Bun.ms(made);
        if (actual !== undefined) parsed++;
        if (!Object.is(actual, npm(input)) || !arrived[0] || arrived[1] !== is8BitForm || !isRope(made)) {
          wrong.push(
            `${JSON.stringify(input)}: ${show(actual)}, not ${show(npm(input))}, rope ${arrived[0]} then ${isRope(made)}`,
          );
        }
      }
      expect(wrong).toEqual([]);
      expect([inputs.length > 5_000, parsed > 1_000]).toEqual([true, true]);
    });

    test("that is not ASCII is undefined, whatever its characters look like", () => {
      // U+017F and U+212A are `s` and `k` to a regular expression that ignores case with the `u` flag. The package has no `u`.
      const strings = [
        "1\u017F",
        "1 m\u017F",
        "1\u212A",
        "1\u00B5s",
        "\u0661s",
        "1\uFF53",
        "1 \u0441",
        "1s\u0000",
        "\u00001s",
        "1\u0000s",
        "🕐",
        "1 d\u00E5y",
      ];
      expect(strings.map(string => Bun.ms(string))).toEqual(strings.map(() => undefined));
      expect(differences(strings, (ms, input) => ms(input))).toEqual([]);
      // In a rope of two 16-bit pieces too.
      const ropes = strings.map(halves).map(([first, second]) => wide(first) + wide(second));
      expect(ropes.map(rope => [isRope(rope), Bun.ms(rope)])).toEqual(strings.map(() => [true, undefined]));
    });

    // A duration in a rope is most often made for the one call, as `count + "s"` is. To read it in place allocates
    // nothing then. A rope that is read again and again would be read faster after it was resolved once.
    test("is read where it is: a rope stays a rope", () => {
      const short = forms[0][1]("2 days");
      expect([isRope(short), Bun.ms(short), isRope(short)]).toEqual([true, 172800000, true]);

      // What is too long is not read at all, however many pieces it has.
      let long = "";
      for (let i = 0; i < 10_000; i++) long += "1 day and ";
      expect([isRope(long), Bun.ms(long), isRope(long)]).toEqual([true, undefined, true]);
    });

    test("takes no options", () => {
      let reads = 0;
      const options = {
        get long() {
          reads++;
          return true;
        },
      };
      expect([ms("1m", options), ms("1 minute", { long: true }), reads]).toEqual([60000, 60000, 0]);
      // `map` passes the index and the array behind the string.
      expect(["1s", "x", "2 days"].map(Bun.ms)).toEqual([1000, undefined, 172800000]);
    });
  });

  describe("a number", () => {
    test("is written in its largest unit, up to the day", () => {
      expect({
        500: Bun.ms(500),
        1000: Bun.ms(1000),
        60_000: Bun.ms(60_000),
        3_600_000: Bun.ms(3_600_000),
        86_400_000: Bun.ms(86_400_000),
        "a week": Bun.ms(7 * 86_400_000),
        "a year": Bun.ms(31_557_600_000),
        "-3 minutes": Bun.ms(-3 * 60_000),
        "round trip": Bun.ms(Bun.ms("10 hours")!),
      }).toEqual({
        500: "500ms",
        1000: "1s",
        60_000: "1m",
        3_600_000: "1h",
        86_400_000: "1d",
        "a week": "7d",
        "a year": "365d",
        "-3 minutes": "-3m",
        "round trip": "10h",
      });
    });

    test("is written with the word of the unit if long", () => {
      const long = (value: number) => Bun.ms(value, { long: true });
      expect({
        500: long(500),
        1000: long(1000),
        1200: long(1200),
        10_000: long(10_000),
        60_000: long(60_000),
        "2 minutes": long(2 * 60_000),
        3_600_000: long(3_600_000),
        "10 hours": long(10 * 3_600_000),
        86_400_000: long(86_400_000),
        "6 days": long(6 * 86_400_000),
        "-3 minutes": long(-3 * 60_000),
      }).toEqual({
        500: "500 ms",
        1000: "1 second",
        1200: "1 second",
        10_000: "10 seconds",
        60_000: "1 minute",
        "2 minutes": "2 minutes",
        3_600_000: "1 hour",
        "10 hours": "10 hours",
        86_400_000: "1 day",
        "6 days": "6 days",
        "-3 minutes": "-3 minutes",
      });
    });

    test("is rounded to the unit, a half upwards, and not rounded below a second", () => {
      expect([1499, 1500, 2500, -1500, -1501, -2500].map(value => Bun.ms(value))).toEqual([
        "1s",
        "2s",
        "3s",
        "-1s",
        "-2s",
        "-2s",
      ]);
      expect([89_999, 90_000, 5_399_999, 5_400_000, 129_599_999, 129_600_000].map(value => Bun.ms(value))).toEqual([
        "1m",
        "2m",
        "1h",
        "2h",
        "1d",
        "2d",
      ]);
      expect([0, -0, 0.5, 1.5, 999.9999, 1e-7, 5e-324, -0.25].map(value => Bun.ms(value))).toEqual([
        "0ms",
        "0ms",
        "0.5ms",
        "1.5ms",
        "999.9999ms",
        "1e-7ms",
        "5e-324ms",
        "-0.25ms",
      ]);
      // The package decides the plural from the number before it is rounded.
      expect([-1500, 1499, 1500].map(value => Bun.ms(value, { long: true }))).toEqual([
        "-1 seconds",
        "1 second",
        "2 seconds",
      ]);
    });

    test("that is large is written as JavaScript writes a number", () => {
      expect(
        [1e21, 1e25, 8.64e28, 1.296e29, 1e300, Number.MAX_VALUE, Number.MAX_SAFE_INTEGER].map(value => Bun.ms(value)),
      ).toEqual([
        "11574074074074d",
        // The digits of the double, not those of the integer that it is.
        "115740740740740750d",
        "999999999999999900000d",
        "1.5e+21d",
        "1.1574074074074075e+292d",
        "2.0806633505350875e+300d",
        "104249991d",
      ]);
      expect(Bun.ms(-Number.MAX_VALUE, { long: true })).toBe("-2.0806633505350875e+300 days");
    });

    const values = () => {
      const list = [
        0, -0, 1, 0.5, 1.5, 0.1, 1e-7, 5e-324, 999, 999.5, 999.9999, 1234.5678, 1e21, 8.64e28, 1.296e29, 1e300,
      ];
      list.push(Number.MAX_VALUE, Number.MIN_VALUE, Number.MAX_SAFE_INTEGER, 2 ** 53, 2 ** 31, 2 ** 32, 0.1 + 0.2);
      // Whole numbers of days that an integer has other digits for than a double, and one that tells `Math.round(x)`
      // from `Math.floor(x + 0.5)`.
      list.push(1e24, 1e25, 3.7495820762901054e24, (2 ** 54 + 8) * 86_400_000, 7.9e26, 5e23);
      for (const unit of [1000, 60_000, 3_600_000, 86_400_000, 604_800_000, 31_557_600_000]) {
        for (const times of [1, 1.5, 2, 2.5, 3.5, 10, 59, 59.5, 60, 23.5, 24, 364.5, 1e6]) {
          for (const nudge of [-1, -0.5, -1e-9, 0, 1e-9, 0.5, 1]) list.push(unit * times + nudge);
        }
      }
      return list.flatMap(value => [value, -value]);
    };

    test("gives what the package gives", () => {
      const options = [undefined, null, {}, { long: true }, { long: false }];
      const inputs = values().flatMap(value => options.map(option => [value, option] as const));
      expect(inputs.length).toBeGreaterThan(5_000);
      expect(differences(inputs, (ms, [value, option]) => ms(value, option))).toEqual([]);
    });

    test("reads long as the package does, from an object and what it inherits", () => {
      const withLong = Object.assign(() => {}, { long: true });
      const inherited = Object.create({ long: 1 });
      class Options {
        get long() {
          return "yes";
        }
      }
      const options = [
        { long: 1 },
        { long: "yes" },
        { long: {} },
        { long: 0 },
        { long: "" },
        { long: null },
        { long: NaN },
      ];
      const others = [
        true,
        false,
        5,
        "long",
        10n,
        Symbol.iterator,
        [],
        ["long"],
        () => {},
        withLong,
        inherited,
        new Options(),
      ];
      const inputs = [...options, ...others].flatMap(option => [[90_000, option] as const, [500, option] as const]);
      expect(differences(inputs, (ms, [value, option]) => ms(value, option))).toEqual([]);
      expect([withLong, inherited, new Options(), { long: 1 }].map(option => ms(90_000, option))).toEqual(
        Array(4).fill("2 minutes"),
      );
      expect([5, "long", [], { long: 0 }, null].map(option => ms(90_000, option))).toEqual(Array(5).fill("2m"));
    });

    test("reads long once, after the number", () => {
      let reads = 0;
      const options = {
        get long() {
          reads++;
          return true;
        },
      };
      expect([Bun.ms(60_000, options), reads]).toEqual(["1 minute", 1]);
      // A value that is no number is refused before the options are read. A number that is not finite is refused after.
      expect(() => ms({}, options)).toThrow(refusal);
      expect(reads).toBe(1);
      expect(() => Bun.ms(NaN, options)).toThrow(RangeError);
      expect(reads).toBe(2);
      // `map` passes the index where the options are, and a number is no options.
      expect([1000, 60_000, 3_600_000].map(ms)).toEqual(["1s", "1m", "1h"]);
    });

    // The one difference in what is returned. An API of Bun is not configured through Object.prototype.
    test("does not read long from Object.prototype, where the package does", () => {
      const prototype = Object.prototype as { long?: boolean };
      prototype.long = true;
      try {
        expect([ms(60_000, {}), npm(60_000, {}), ms(60_000, { long: true })]).toEqual(["1m", "1 minute", "1 minute"]);
      } finally {
        delete prototype.long;
      }
    });
  });

  describe("refuses", () => {
    const thrownBy = (call: () => unknown) => {
      try {
        call();
      } catch (error) {
        return error as Error & { code?: string };
      }
      throw new Error("nothing was thrown");
    };
    const values = () => [
      "",
      undefined,
      null,
      true,
      false,
      {},
      [],
      ["1h"],
      new String("1h"),
      new Number(1000),
      10n,
      Symbol("1h"),
      () => "1h",
      new Date(0),
      { valueOf: () => 1000, toString: () => "1s" },
    ];

    // The package throws an Error that is no TypeError and has no code.
    test("what is neither a string with characters nor a number, with one error", () => {
      for (const options of [[], [undefined], [{ long: true }], [null]]) {
        const errors = values().map(value => thrownBy(() => ms(value, ...options)));
        expect(errors.map(error => [error instanceof TypeError, error.code, error.message])).toEqual(
          errors.map(() => [true, "ERR_INVALID_ARG_TYPE", refusal]),
        );
      }
      expect(thrownBy(() => ms())).toMatchObject({ name: "TypeError", code: "ERR_INVALID_ARG_TYPE", message: refusal });
      // The package refuses each of them too.
      expect(values().map(value => thrownBy(() => npm(value)).constructor)).toEqual(
        values().map(value => (typeof value === "bigint" ? TypeError : Error)),
      );
    });

    // The package throws the same Error for it as for a value that is no number.
    test("a number that is not finite, with a RangeError that names it", () => {
      for (const [value, received] of [
        [NaN, "NaN"],
        [Infinity, "Infinity"],
        [-Infinity, "-Infinity"],
      ] as const) {
        for (const options of [[], [{ long: true }], [null]]) {
          const error = thrownBy(() => ms(value, ...options));
          expect([error instanceof RangeError, error.code, error.message]).toEqual([
            true,
            "ERR_OUT_OF_RANGE",
            `The value of "value" is out of range. It must be a finite number. Received ${received}`,
          ]);
          expect(thrownBy(() => npm(value, ...options)).constructor).toBe(Error);
        }
      }
    });
  });

  test("is in a Worker", async () => {
    const source = `postMessage([Bun.ms("2 days"), Bun.ms(90_000, { long: true }), Bun.ms("soon")]);`;
    const url = URL.createObjectURL(new Blob([source], { type: "application/javascript" }));
    const worker = new Worker(url);
    try {
      const { promise, resolve, reject } = Promise.withResolvers<unknown>();
      worker.onmessage = event => resolve(event.data);
      worker.onerror = event => reject(new Error(event.message));
      expect(await promise).toEqual([172800000, "2 minutes", undefined]);
    } finally {
      worker.terminate();
      URL.revokeObjectURL(url);
    }
  });

  test("is evaluated by bun build when it is imported as a macro", async () => {
    using dir = tempDir("bun-ms-macro", {
      "timeouts.ts": [
        `import { ms } from "bun" with { type: "macro" };`,
        `export const session = ms("2 days");`,
        `export const label = ms(90_000, { long: true });`,
        `export const unknown = ms("soon");`,
        ``,
      ].join("\n"),
    });
    await using build = Bun.spawn({
      cmd: [bunExe(), "build", "timeouts.ts"],
      cwd: String(dir),
      env: bunEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([build.stdout.text(), build.stderr.text(), build.exited]);
    expect(stderr).toBe("");
    expect(stdout).toContain("session = 172800000");
    expect(stdout).toContain('label = "2 minutes"');
    expect(stdout).toContain("unknown = undefined");
    expect(stdout).not.toContain("ms(");
    expect(exitCode).toBe(0);
  });
});

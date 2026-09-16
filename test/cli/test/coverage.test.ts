import { beforeAll, describe, expect, test } from "bun:test";
import { bunEnv, bunExe, isWindows, MAX_PATH_BYTES, normalizeBunSnapshot, tempDir } from "harness";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "path";

test("coverage crash", () => {
  using dir = tempDir("cov", {
    "demo.test.ts": `class Y {
  #hello
}`,
  });
  const result = Bun.spawnSync([bunExe(), "test", "--coverage"], {
    cwd: dir,
    env: {
      ...bunEnv,
    },
    stdio: ["inherit", "inherit", "inherit"],
  });
  expect(result.exitCode).toBe(0);
  expect(result.signalCode).toBeUndefined();
});

test("lcov coverage reporter", () => {
  using dir = tempDir("cov", {
    "demo2.ts": `
import { Y } from "./demo1";

export function covered() {
  // this function IS covered
  return Y;
}

export function uncovered() {
  // this function is not covered
  return 42;
}

covered();
`,
    "demo1.ts": `
export class Y {
#hello;
};
    `,
  });
  const result = Bun.spawnSync([bunExe(), "test", "--coverage", "--coverage-reporter", "lcov", "./demo2.ts"], {
    cwd: dir,
    env: {
      ...bunEnv,
    },
    stdio: ["inherit", "inherit", "inherit"],
  });
  expect(result.exitCode).toBe(0);
  expect(result.signalCode).toBeUndefined();
  expect(normalizeBunSnapshot(readFileSync(path.join(dir, "coverage", "lcov.info"), "utf-8"), dir)).toMatchSnapshot(
    "lcov-coverage-reporter-output",
  );
});

// https://github.com/oven-sh/bun/issues/17501
test.each([
  ["an older one", "an older report"],
  ["an empty directory", {}],
])("the lcov report takes the place of %s", async (_, older) => {
  using dir = tempDir("cov-replace", {
    "demo.ts": `export function demo() {}\n`,
    "demo.test.ts": `import { test } from "bun:test";\nimport { demo } from "./demo";\ntest("demo", demo);\n`,
    "coverage/lcov.info": older,
  });
  await using proc = Bun.spawn({
    cmd: [bunExe(), "test", "--coverage", "--coverage-reporter=lcov"],
    env: bunEnv,
    cwd: String(dir),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [, , exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  expect(readdirSync(path.join(String(dir), "coverage"))).toEqual(["lcov.info"]);
  expect(readFileSync(path.join(String(dir), "coverage", "lcov.info"), "utf-8")).toContain("SF:demo.ts\n");
  expect(exitCode).toBe(0);
});

test("a backslash separates in --coverage-dir", async () => {
  using dir = tempDir("cov-dir-backslash", {
    "lib.ts": `export const one = () => 1;`,
    "a.test.ts": `import { test } from "bun:test"; import { one } from "./lib"; test("t", () => { one(); });`,
  });
  await using proc = Bun.spawn({
    cmd: [bunExe(), "test", "--coverage", "--coverage-reporter=lcov", "--coverage-dir=cv\\r", "./a.test.ts"],
    env: bunEnv,
    cwd: String(dir),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  expect(stderr).toContain("1 pass");
  expect(readdirSync(String(dir)).sort()).toEqual(["a.test.ts", "cv", "lib.ts"]);
  expect(readdirSync(path.join(String(dir), "cv", "r"))).toEqual(["lcov.info"]);
  expect(exitCode).toBe(0);
});

// https://github.com/oven-sh/bun/issues/17502
describe("--coverage-reporter without --coverage turns coverage on", () => {
  const files = {
    "math.ts": `export function add(a: number, b: number) {
  return a + b;
}
export function sub(a: number, b: number) {
  return a - b;
}
`,
    "add.test.ts": `import { expect, test } from "bun:test";
import { add } from "./math";
test("add", () => {
  expect(add(1, 2)).toBe(3);
});
`,
    "sub.test.ts": `import { expect, test } from "bun:test";
import { sub } from "./math";
test("sub", () => {
  expect(sub(3, 2)).toBe(1);
});
`,
  };
  const cases = [
    { flags: ["--coverage-reporter=lcov"], lcov: true, table: false },
    { flags: ["--coverage-reporter", "lcov"], lcov: true, table: false },
    { flags: ["--coverage-reporter=text"], lcov: false, table: true },
    { flags: ["--coverage-reporter=text", "--coverage-reporter=lcov"], lcov: true, table: true },
    { flags: ["--coverage-reporter=lcov", "--parallel=2"], lcov: true, table: false },
  ];

  test.concurrent.each(cases.map(c => [c.flags.join(" "), c] as const))(
    "bun test %s",
    async (_, { flags, lcov, table }) => {
      using dir = tempDir("cov-reporter-alone", files);
      await using proc = Bun.spawn({
        cmd: [bunExe(), "test", ...flags],
        env: bunEnv,
        cwd: String(dir),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      const report = Bun.file(path.join(String(dir), "coverage", "lcov.info"));
      expect({
        lcov: (await report.exists()) && (await report.text()).includes("SF:math.ts"),
        table: / math\.ts +\| +100\.00 +\| +100\.00 +\|/.test(stderr),
        exitCode,
      }).toEqual({ lcov, table, exitCode: 0 });
    },
  );
});

test("coverage excludes node_modules directory", () => {
  using dir = tempDir("cov", {
    "node_modules/pi/index.js": `
    export const pi = 3.14;
    `,
    "demo.test.ts": `
    import { pi } from 'pi';
    console.log(pi);
    `,
  });
  const result = Bun.spawnSync([bunExe(), "test", "--coverage"], {
    cwd: dir,
    env: {
      ...bunEnv,
    },
    stdio: [null, null, "pipe"],
  });
  expect(result.stderr.toString("utf-8")).toContain("demo.test.ts");
  expect(result.stderr.toString("utf-8")).not.toContain("node_modules");
  expect(result.exitCode).toBe(0);
  expect(result.signalCode).toBeUndefined();
});

test("coverage leaves out the modules generated for ?worker, ?init and ?inline, and nothing else that has a query", async () => {
  using dir = tempDir("cov", {
    "bunfig.toml": `[test]\ncoverageSkipTestFiles = true\n`,
    "echo.ts": `postMessage("started");`,
    "empty.wasm": Buffer.from("0061736d01000000", "hex"),
    "lib.ts": `export const used = () => 1;`,
    "preload.ts": `
      Bun.plugin({
        name: "supplies a module",
        setup(build) {
          build.onLoad({ filter: /\\?supplied$/ }, () => ({ contents: "export const supplied = () => 2;", loader: "ts" }));
        },
      });
    `,
    "generated.test.ts": `
      import { expect, test, vi } from "bun:test";
      import EchoWorker from "./echo.ts?worker";
      import EchoSharedWorker from "./echo.ts?sharedworker";
      import init from "./empty.wasm?init";
      import url from "./empty.wasm?inline";
      import { used } from "./lib.ts?again";
      import { supplied } from "./lib.ts?supplied";
      test("uses them", () => {
        vi.stubGlobal("Worker", class {});
        new EchoWorker();
        expect([used(), supplied(), typeof init, typeof EchoSharedWorker, url]).toEqual([1, 2, "function", "function", "data:application/wasm;base64,AGFzbQEAAAA="]);
      });
    `,
  });
  await using proc = Bun.spawn({
    cmd: [bunExe(), "test", "--preload", "./preload.ts", "--coverage", "--coverage-reporter=lcov"],
    cwd: String(dir),
    env: bunEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  expect(stderr).toContain("1 pass");
  expect(readFileSync(path.join(String(dir), "coverage", "lcov.info"), "utf-8").match(/^SF:.*$/gm)).toEqual([
    "SF:lib.ts",
    "SF:lib.ts?supplied",
    "SF:preload.ts",
  ]);
  expect(exitCode).toBe(0);
});

// Windows doesn't allow `?` in a file name.
test.skipIf(isWindows)("a file with ? in its name is not left out of coverage: it cannot be loaded", async () => {
  using dir = tempDir("cov", {
    "bunfig.toml": `[test]\ncoverageSkipTestFiles = true\n`,
    "named.ts": `export const file = "named.ts";`,
    "named.ts?worker": `export const file = "named.ts?worker";`,
    "only?init.ts": `export const file = "only?init.ts";`,
    "names.test.ts": `
      const results = {};
      for (const specifier of ["./named.ts?x", "./only?init.ts", "./only%3Finit.ts", new URL("./only%3Finit.ts", import.meta.url).href]) {
        results[specifier.replace(/^file:.*\\//, "file:")] = await import(specifier).then(({ file }) => file, error => error.code);
      }
      results.glob = Object.keys(import.meta.glob("./named*"));
      results.worker = typeof (await import("./named.ts?worker")).default;
      console.log("@" + JSON.stringify(results));
    `,
  });
  await using proc = Bun.spawn({
    cmd: [bunExe(), "test", "--coverage", "--coverage-reporter=lcov"],
    cwd: String(dir),
    env: bunEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, , exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  expect(
    JSON.parse(
      stdout
        .split("\n")
        .find(line => line.startsWith("@"))!
        .slice(1),
    ),
  ).toEqual({
    "./named.ts?x": "named.ts",
    "./only?init.ts": "ERR_MODULE_NOT_FOUND",
    "./only%3Finit.ts": "ERR_MODULE_NOT_FOUND",
    "file:only%3Finit.ts": "ERR_MODULE_NOT_FOUND",
    glob: ["./named.ts"],
    worker: "function",
  });
  expect(readFileSync(path.join(String(dir), "coverage", "lcov.info"), "utf-8").match(/^SF:.*$/gm)).toEqual([
    "SF:named.ts",
  ]);
  expect(exitCode).toBe(0);
});

test("coveragePathIgnorePatterns - single pattern string", () => {
  using dir = tempDir("cov", {
    "bunfig.toml": `
[test]
coveragePathIgnorePatterns = "ignore-me.ts"
coverageSkipTestFiles = false
`,
    "include-me.ts": `
export function includeMe() {
  return "included";
}
`,
    "ignore-me.ts": `
export function ignoreMe() {
  return "ignored";
}
`,
    "test.test.ts": `
import { test, expect } from "bun:test";
import { includeMe } from "./include-me";
import { ignoreMe } from "./ignore-me";

test("should call both functions", () => {
  expect(includeMe()).toBe("included");
  expect(ignoreMe()).toBe("ignored");
});
`,
  });

  const result = Bun.spawnSync([bunExe(), "test", "--coverage"], {
    cwd: dir,
    env: {
      ...bunEnv,
    },
    stdio: [null, null, "pipe"],
  });

  let stderr = result.stderr.toString("utf-8");
  // Normalize output for cross-platform consistency
  stderr = normalizeBunSnapshot(stderr, dir);

  expect(stderr).toMatchInlineSnapshot(`
"test.test.ts:
(pass) should call both functions
---------------|---------|---------|-------------------
File           | % Funcs | % Lines | Uncovered Line #s
---------------|---------|---------|-------------------
All files      |  100.00 |  100.00 |
 include-me.ts |  100.00 |  100.00 | 
 test.test.ts  |  100.00 |  100.00 | 
---------------|---------|---------|-------------------

 1 pass
 0 fail
 2 expect() calls
Ran 1 test across 1 file."
`);
  expect(result.exitCode).toBe(0);
});

test("a directive in a function body is a line of that function", () => {
  using dir = tempDir("cov", {
    "bunfig.toml": `
[test]
coverageSkipTestFiles = true
`,
    "lib.cjs": `"use strict";
function called() {
  "use strict";
  return 1;
}
function notCalled() {
  "use strict";
  return 2;
}
module.exports = { called, notCalled };
`,
    "lib.test.js": `
import { test, expect } from "bun:test";
const { called } = require("./lib.cjs");
test("calls one function", () => {
  expect(called()).toBe(1);
});
`,
  });

  const result = Bun.spawnSync([bunExe(), "test", "--coverage"], {
    cwd: dir,
    env: {
      ...bunEnv,
    },
    stdio: [null, null, "pipe"],
  });

  let stderr = result.stderr.toString("utf-8");
  // Normalize output for cross-platform consistency
  stderr = normalizeBunSnapshot(stderr, dir);

  expect(stderr).toMatchInlineSnapshot(`
"lib.test.js:
(pass) calls one function
-----------|---------|---------|-------------------
File       | % Funcs | % Lines | Uncovered Line #s
-----------|---------|---------|-------------------
All files  |   50.00 |   62.50 |
 lib.cjs   |   50.00 |   62.50 | 6-8
-----------|---------|---------|-------------------

 1 pass
 0 fail
 1 expect() calls
Ran 1 test across 1 file."
`);
  expect(result.exitCode).toBe(0);
});

test("coveragePathIgnorePatterns - partial coverage without nan", () => {
  using dir = tempDir("cov", {
    "bunfig.toml": `
[test]
coveragePathIgnorePatterns = "ignore-me.ts"
coverageSkipTestFiles = false
`,
    "include-me.ts": `
export function includeMe() {
  return "included";
}

export function neverCalled() {
  return "never called";
}
`,
    "ignore-me.ts": `
export function ignoreMe() {
  return "ignored";
}
`,
    "test.test.ts": `
import { test, expect } from "bun:test";
import { includeMe } from "./include-me";
import { ignoreMe } from "./ignore-me";

test("should call only some functions", () => {
  expect(includeMe()).toBe("included");
  expect(ignoreMe()).toBe("ignored");
  // Note: neverCalled() is not called, so coverage should be partial
});
`,
  });

  const result = Bun.spawnSync([bunExe(), "test", "--coverage"], {
    cwd: dir,
    env: {
      ...bunEnv,
    },
    stdio: [null, null, "pipe"],
  });

  let stderr = result.stderr.toString("utf-8");
  // Normalize output for cross-platform consistency
  stderr = normalizeBunSnapshot(stderr, dir);

  expect(stderr).toMatchInlineSnapshot(`
"test.test.ts:
(pass) should call only some functions
---------------|---------|---------|-------------------
File           | % Funcs | % Lines | Uncovered Line #s
---------------|---------|---------|-------------------
All files      |   75.00 |   75.00 |
 include-me.ts |   50.00 |   50.00 | 6-7
 test.test.ts  |  100.00 |  100.00 | 
---------------|---------|---------|-------------------

 1 pass
 0 fail
 2 expect() calls
Ran 1 test across 1 file."
`);
  expect(result.exitCode).toBe(0);
});

test("coveragePathIgnorePatterns - array of patterns", () => {
  using dir = tempDir("cov", {
    "bunfig.toml": `
[test]
coveragePathIgnorePatterns = ["utils/**", "*.config.ts"]
coverageSkipTestFiles = false
`,
    "src/main.ts": `
export function main() {
  return "main";
}
`,
    "utils/helper.ts": `
export function helper() {
  return "helper";
}
`,
    "build.config.ts": `
export const config = { build: true };
`,
    "test.test.ts": `
import { test, expect } from "bun:test";
import { main } from "./src/main";
import { helper } from "./utils/helper";
import { config } from "./build.config";

test("should call all functions", () => {
  expect(main()).toBe("main");
  expect(helper()).toBe("helper");
  expect(config.build).toBe(true);
});
`,
  });

  const result = Bun.spawnSync([bunExe(), "test", "--coverage"], {
    cwd: dir,
    env: {
      ...bunEnv,
    },
    stdio: [null, null, "pipe"],
  });

  let stderr = result.stderr.toString("utf-8");
  // Normalize output for cross-platform consistency
  stderr = normalizeBunSnapshot(stderr, dir);

  expect(stderr).toMatchInlineSnapshot(`
"test.test.ts:
(pass) should call all functions
--------------|---------|---------|-------------------
File          | % Funcs | % Lines | Uncovered Line #s
--------------|---------|---------|-------------------
All files     |  100.00 |  100.00 |
 src/main.ts  |  100.00 |  100.00 | 
 test.test.ts |  100.00 |  100.00 | 
--------------|---------|---------|-------------------

 1 pass
 0 fail
 3 expect() calls
Ran 1 test across 1 file."
`);
  expect(result.exitCode).toBe(0);
});

test("coveragePathIgnorePatterns - glob patterns", () => {
  using dir = tempDir("cov", {
    "bunfig.toml": `
[test]
coveragePathIgnorePatterns = ["**/*.spec.ts", "test-utils/**"]
coverageSkipTestFiles = false
`,
    "src/feature.ts": `
export function feature() {
  return "feature";
}
`,
    "src/feature.spec.ts": `
export function featureSpec() {
  return "spec";
}
`,
    "test-utils/index.ts": `
export function testUtils() {
  return "utils";
}
`,
    "main.test.ts": `
import { test, expect } from "bun:test";
import { feature } from "./src/feature";
import { featureSpec } from "./src/feature.spec";
import { testUtils } from "./test-utils";

test("should call all functions", () => {
  expect(feature()).toBe("feature");
  expect(featureSpec()).toBe("spec");
  expect(testUtils()).toBe("utils");
});
`,
  });

  const result = Bun.spawnSync([bunExe(), "test", "--coverage"], {
    cwd: dir,
    env: {
      ...bunEnv,
    },
    stdio: [null, null, "pipe"],
  });

  let stderr = result.stderr.toString("utf-8");
  // Normalize output for cross-platform consistency
  stderr = normalizeBunSnapshot(stderr, dir);

  expect(stderr).toMatchInlineSnapshot(`
"main.test.ts:
(pass) should call all functions

src/feature.spec.ts:
----------------|---------|---------|-------------------
File            | % Funcs | % Lines | Uncovered Line #s
----------------|---------|---------|-------------------
All files       |  100.00 |  100.00 |
 main.test.ts   |  100.00 |  100.00 | 
 src/feature.ts |  100.00 |  100.00 | 
----------------|---------|---------|-------------------

 1 pass
 0 fail
 3 expect() calls
Ran 1 test across 2 files."
`);
  expect(result.exitCode).toBe(0);
});

test("coveragePathIgnorePatterns - lcov reporter", () => {
  using dir = tempDir("cov", {
    "bunfig.toml": `
[test]
coveragePathIgnorePatterns = "ignore-me.ts"
coverageSkipTestFiles = false
`,
    "include-me.ts": `
export function includeMe() {
  return "included";
}
`,
    "ignore-me.ts": `
export function ignoreMe() {
  return "ignored";
}
`,
    "test.test.ts": `
import { test, expect } from "bun:test";
import { includeMe } from "./include-me";
import { ignoreMe } from "./ignore-me";

test("should call both functions", () => {
  expect(includeMe()).toBe("included");
  expect(ignoreMe()).toBe("ignored");
});
`,
  });

  const result = Bun.spawnSync([bunExe(), "test", "--coverage", "--coverage-reporter", "lcov"], {
    cwd: dir,
    env: {
      ...bunEnv,
    },
    stdio: [null, null, "pipe"],
  });

  let lcovContent = readFileSync(path.join(dir, "coverage", "lcov.info"), "utf-8");
  // Normalize LCOV content for cross-platform consistency
  lcovContent = normalizeBunSnapshot(lcovContent, dir);

  expect(lcovContent).toMatchInlineSnapshot(`
"TN:
SF:include-me.ts
FNF:1
FNH:1
DA:2,1
DA:3,1
LF:2
LH:2
end_of_record
TN:
SF:test.test.ts
FNF:1
FNH:1
DA:2,1
DA:3,1
DA:4,1
DA:6,1
DA:7,1
DA:8,1
DA:9,1
LF:7
LH:7
end_of_record"
`);
  expect(result.exitCode).toBe(0);
});

test("coveragePathIgnorePatterns - invalid config type", () => {
  using dir = tempDir("cov", {
    "bunfig.toml": `
[test]
coveragePathIgnorePatterns = 123
coverageSkipTestFiles = false
`,
    "test.test.ts": `
import { test, expect } from "bun:test";

test("should pass", () => {
  expect(true).toBe(true);
});
`,
  });

  const result = Bun.spawnSync([bunExe(), "test", "--coverage"], {
    cwd: dir,
    env: {
      ...bunEnv,
    },
    stdio: [null, null, "pipe"],
  });

  let stderr = result.stderr.toString("utf-8");
  // Normalize error output for cross-platform consistency
  stderr = normalizeBunSnapshot(stderr, dir);

  expect(stderr).toMatchInlineSnapshot(`
"3 | coveragePathIgnorePatterns = 123
                                 ^
error: coveragePathIgnorePatterns must be a string or array of strings
    at <dir>/bunfig.toml:3:30

Invalid Bunfig: failed to load bunfig"
`);
  expect(result.exitCode).toBe(1);
});

test("coveragePathIgnorePatterns - invalid array item", () => {
  using dir = tempDir("cov", {
    "bunfig.toml": `
[test]
coveragePathIgnorePatterns = ["valid-pattern", 123]
coverageSkipTestFiles = false
`,
    "test.test.ts": `
import { test, expect } from "bun:test";

test("should pass", () => {
  expect(true).toBe(true);
});
`,
  });

  const result = Bun.spawnSync([bunExe(), "test", "--coverage"], {
    cwd: dir,
    env: {
      ...bunEnv,
    },
    stdio: [null, null, "pipe"],
  });

  let stderr = result.stderr.toString("utf-8");
  // Normalize error output for cross-platform consistency
  stderr = normalizeBunSnapshot(stderr, dir);

  expect(stderr).toMatchInlineSnapshot(`
"3 | coveragePathIgnorePatterns = ["valid-pattern", 123]
                                                   ^
error: coveragePathIgnorePatterns array must contain only strings
    at <dir>/bunfig.toml:3:48

Invalid Bunfig: failed to load bunfig"
`);
  expect(result.exitCode).toBe(1);
});

test("coveragePathIgnorePatterns - empty array", () => {
  using dir = tempDir("cov", {
    "bunfig.toml": `
[test]
coveragePathIgnorePatterns = []
coverageSkipTestFiles = false
`,
    "include-me.ts": `
export function includeMe() {
  return "included";
}
`,
    "test.test.ts": `
import { test, expect } from "bun:test";
import { includeMe } from "./include-me";

test("should call function", () => {
  expect(includeMe()).toBe("included");
});
`,
  });

  const result = Bun.spawnSync([bunExe(), "test", "--coverage"], {
    cwd: dir,
    env: {
      ...bunEnv,
    },
    stdio: [null, null, "pipe"],
  });

  let stderr = result.stderr.toString("utf-8");
  // Normalize output for cross-platform consistency
  stderr = normalizeBunSnapshot(stderr, dir);

  expect(stderr).toMatchInlineSnapshot(`
"test.test.ts:
(pass) should call function
---------------|---------|---------|-------------------
File           | % Funcs | % Lines | Uncovered Line #s
---------------|---------|---------|-------------------
All files      |  100.00 |  100.00 |
 include-me.ts |  100.00 |  100.00 | 
 test.test.ts  |  100.00 |  100.00 | 
---------------|---------|---------|-------------------

 1 pass
 0 fail
 1 expect() calls
Ran 1 test across 1 file."
`);
  expect(result.exitCode).toBe(0);
});

test("coveragePathIgnorePatterns - ignore all files", () => {
  using dir = tempDir("cov", {
    "bunfig.toml": `
[test]
coveragePathIgnorePatterns = "**"
coverageSkipTestFiles = false
`,
    "include-me.ts": `
export function includeMe() {
  return "included";
}
`,
    "test.test.ts": `
import { test, expect } from "bun:test";
import { includeMe } from "./include-me";

test("should call function", () => {
  expect(includeMe()).toBe("included");
});
`,
  });

  const result = Bun.spawnSync([bunExe(), "test", "--coverage"], {
    cwd: dir,
    env: {
      ...bunEnv,
    },
    stdio: [null, null, "pipe"],
  });

  let stderr = result.stderr.toString("utf-8");
  // Normalize output for cross-platform consistency
  stderr = normalizeBunSnapshot(stderr, dir);

  expect(stderr).toMatchInlineSnapshot(`
"test.test.ts:
(pass) should call function
-----------|---------|---------|-------------------
File       | % Funcs | % Lines | Uncovered Line #s
-----------|---------|---------|-------------------
All files  |    0.00 |    0.00 |
-----------|---------|---------|-------------------

 1 pass
 0 fail
 1 expect() calls
Ran 1 test across 1 file."
`);
  expect(result.exitCode).toBe(0);
});

// https://github.com/oven-sh/bun/issues/39930
// One worker executes count(), the other only imports the module. The
// import-only worker reports the unexecuted function's whole line range
// (blank line 5 included) as executable with zero hits. The merge must not
// let that over-approximation mark the fully executed function as
// partially covered.
test("--parallel merges line coverage across workers", async () => {
  using dir = tempDir("cov-parallel-merge", {
    "subject.ts": `await Bun.sleep(100);

export default function count(values: string[]) {
  const count = values.length;

  return count;
}
`,
    "execute.test.ts": `
import { expect, test } from "bun:test";
import count from "./subject.ts";

test("executes the function", () => {
  expect(count(["first", "second"])).toBe(2);
});
`,
    "importOnly.test.ts": `
import { expect, test } from "bun:test";
import count from "./subject.ts";

test("only imports the function", () => {
  expect(typeof count).toBe("function");
});
`,
  });
  await using proc = Bun.spawn({
    cmd: [bunExe(), "test", "--coverage", "--coverage-reporter=text", "--coverage-reporter=lcov", "--parallel=2"],
    env: bunEnv,
    cwd: String(dir),
    stderr: "pipe",
  });
  const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);

  const lcov = readFileSync(path.join(String(dir), "coverage", "lcov.info"), "utf-8");
  const record = lcov.split("end_of_record").find(r => r.includes("SF:subject.ts"));
  expect(record).toBeDefined();
  // Blank line 5 is only "executable" in the worker that never ran count().
  expect(record).not.toContain("DA:5,");
  expect(record).toMatch(/LF:4\nLH:4\n/);

  expect(stderr).toMatch(/ subject\.ts +\| +100\.00 +\| +100\.00 +\| +\n/);
  expect(exitCode).toBe(0);
});

// https://github.com/oven-sh/bun/issues/40586
// Each worker executes a different function of the same module; the merged
// report must count a function as covered if any worker ran it.
test("--parallel merges function coverage across workers", async () => {
  // Each test file waits at import time until the other has started, so the
  // two can only make progress in two different workers.
  const rendezvous = (me: string, other: string) => `
await Bun.write("${me}.started", "");
for (const deadline = Date.now() + 60_000; !(await Bun.file("${other}.started").exists()); ) {
  if (Date.now() > deadline) throw new Error("${other} never started in another worker");
  await Bun.sleep(5);
}
`;
  using dir = tempDir("cov-parallel-fn-merge", {
    "bunfig.toml": `[test]\ncoverageSkipTestFiles = true\ncoverageThreshold = { lines = 1.0, functions = 1.0 }\n`,
    "subject.ts": `export function first() {
  return 1;
}
export function second() {
  return 2;
}
`,
    "first.test.ts": `${rendezvous("first", "second")}
import { expect, test } from "bun:test";
import { first } from "./subject.ts";

test("calls first", () => {
  expect(first()).toBe(1);
});
`,
    "second.test.ts": `${rendezvous("second", "first")}
import { expect, test } from "bun:test";
import { second } from "./subject.ts";

test("calls second", () => {
  expect(second()).toBe(2);
});
`,
  });
  await using proc = Bun.spawn({
    cmd: [bunExe(), "test", "--coverage", "--coverage-reporter=text", "--coverage-reporter=lcov", "--parallel=2"],
    env: { ...bunEnv, BUN_TEST_PARALLEL_SCALE_MS: "0" },
    cwd: String(dir),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);

  expect(stderr).toContain("2 pass");
  expect(stderr).toMatch(/ subject\.ts +\| +100\.00 +\| +100\.00 +\| +\n/);
  const lcov = readFileSync(path.join(String(dir), "coverage", "lcov.info"), "utf-8");
  const record = lcov.split("end_of_record").find(r => r.includes("SF:subject.ts"));
  expect(record).toMatch(/FNF:2\nFNH:2\n/);
  expect(exitCode).toBe(0);
});

// JSC records coverage per SourceProvider, and a file has one for each time
// it is loaded. Each case has a subject file of its own. Where a case loads
// its subject twice, one load runs the `if` branch and the other runs the
// `return` after it.
test("what is after a rejected await at the top level of a module did not run", async () => {
  using dir = tempDir("cov-top-level-await", {
    "subject.ts": `let ran = 0;
export const first = await 1;
ran++;
try {
  await Promise.reject(new Error());
  ran++;
} catch {
  ran++;
}
export default await ran;
export { ran };
`,
    "subject.test.ts": `
import { expect, test } from "bun:test";
import ran from "./subject.ts";

test("ran", () => {
  expect(ran).toBe(2);
});
`,
  });
  await using proc = Bun.spawn({
    cmd: [bunExe(), "test", "--coverage", "--coverage-reporter=lcov"],
    env: bunEnv,
    cwd: String(dir),
    stderr: "pipe",
  });
  const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);

  const lcov = readFileSync(path.join(String(dir), "coverage", "lcov.info"), "utf-8");
  const record = lcov.split("end_of_record").find(r => r.includes("SF:subject.ts"));
  expect(record?.match(/^DA:.*$/gm)).toEqual([
    "DA:1,1",
    "DA:2,1",
    "DA:3,1",
    "DA:4,1",
    "DA:5,1",
    "DA:6,0",
    "DA:7,1",
    "DA:8,1",
    "DA:10,1",
    "DA:11,1",
  ]);
  expect(stderr).toContain(" 1 pass");
  expect(exitCode).toBe(0);
});

describe("a file loaded more than once counts every load", () => {
  const esm = `export function covered(n: number): number {
  if (n > 5) {
    return n * 2;
  }
  return n + 1;
}
`;
  const cjs = `exports.covered = function covered(n) {
  if (n > 5) {
    return n * 2;
  }
  return n + 1;
};
`;
  const compiledText =
    Buffer.alloc(12, "\n").toString() +
    "exports.other = function other(n) {\n  if (n > 5) {\n    return 1;\n  }\n  return 2;\n};\nexports.other(1);\n";

  const files = {
    "host-and-graph.ts": esm,
    "two-graphs.ts": esm,
    "cjs-host-and-graph.cjs": cjs,
    "query-strings.ts": esm,
    "overlapping-imports.ts": esm,
    "require-cache.cjs": cjs,
    // https://github.com/oven-sh/bun/issues/35345
    "issue-35345.ts": `export const MODULE_SCOPE = "evaluated";

export function fnA(x: number): number {
  const a = x + 1;
  return a * 2;
}

export function fnB(x: number): number {
  const b = x + 10;
  return b * 3;
}
`,
    "functions.ts": `export function first() {
  return 1;
}
export function second() {
  return 2;
}
export function third() {
  return 3;
}
`,
    "cjs-graph-alone.cjs": cjs,
    "compile-target.cjs": cjs,
    "compile.cjs": `
const Module = require("node:module");
exports.compileAs = (filename, text) => {
  const module = new Module(filename);
  module.filename = filename;
  module._compile(text, filename);
  return module.exports;
};
`,
    // With ONE_LOAD=1 the last three cases leave out the load under test, to compare against.
    "loads.test.ts": `
import { expect, test } from "bun:test";
import { codeCoverageForFile } from "bun:jsc";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { covered as hostAndGraph } from "./host-and-graph.ts";
import { first } from "./functions.ts";
const cjsHostAndGraph = require("./cjs-host-and-graph.cjs");
const compileTarget = require("./compile-target.cjs");

const oneLoad = !!process.env.ONE_LOAD;
// codeCoverageForFile() takes the path as the module loader spells it.
const here = name => join(import.meta.dir, name);

test("host-and-graph.ts", async () => {
  expect(hostAndGraph(1)).toBe(2);
  const hostAlone = codeCoverageForFile(here("host-and-graph.ts"), false);
  using graph = new Bun.ModuleGraph({});
  const subject = await graph.import(here("host-and-graph.ts"));
  expect(graph.run(() => subject.covered(10))).toBe(20);
  console.log(JSON.stringify({ hostAlone, both: codeCoverageForFile(here("host-and-graph.ts"), false) }));
  expect(() => codeCoverageForFile(here("never-loaded.ts"), false)).toThrow("No source for file");
});

test("two-graphs.ts", async () => {
  using a = new Bun.ModuleGraph({});
  using b = new Bun.ModuleGraph({});
  const inA = await a.import(here("two-graphs.ts"));
  const inB = await b.import(here("two-graphs.ts"));
  expect(a.run(() => inA.covered(10))).toBe(20);
  expect(b.run(() => inB.covered(1))).toBe(2);
});

test("cjs-host-and-graph.cjs", async () => {
  expect(cjsHostAndGraph.covered(1)).toBe(2);
  using graph = new Bun.ModuleGraph({});
  const subject = await graph.import(here("cjs-host-and-graph.cjs"));
  expect(graph.run(() => subject.covered(10))).toBe(20);
});

test("query-strings.ts", async () => {
  const a = await import("./query-strings.ts?a");
  const b = await import("./query-strings.ts?b");
  expect(a.covered).not.toBe(b.covered);
  expect(a.covered(10)).toBe(20);
  expect(b.covered(1)).toBe(2);
});

test("overlapping-imports.ts", async () => {
  const [a, b] = await Promise.all([import("./overlapping-imports.ts"), import("./overlapping-imports.ts")]);
  expect(a).toBe(b);
  expect(a.covered(10)).toBe(20);
  expect(b.covered(1)).toBe(2);
});

test("issue-35345.ts", async () => {
  const first = await import("./issue-35345.ts?bun-spec=1");
  expect(first.fnA(1)).toBe(4);
  const second = await import("./issue-35345.ts?bun-spec=2");
  expect(second.fnB(1)).toBe(33);
});

test("require-cache.cjs", () => {
  const a = require("./require-cache.cjs");
  delete require.cache[require.resolve("./require-cache.cjs")];
  const b = require("./require-cache.cjs");
  expect(a.covered).not.toBe(b.covered);
  expect(a.covered(10)).toBe(20);
  expect(b.covered(1)).toBe(2);
});

test("functions.ts", async () => {
  expect(first()).toBe(1);
  using graph = new Bun.ModuleGraph({});
  const subject = await graph.import(here("functions.ts"));
  expect(graph.run(() => subject.second())).toBe(2);
});

test("cjs-graph-alone.cjs", async () => {
  if (oneLoad) {
    expect(require("./cjs-graph-alone.cjs").covered(10)).toBe(20);
    return;
  }
  using graph = new Bun.ModuleGraph({});
  const subject = await graph.import(here("cjs-graph-alone.cjs"));
  expect(graph.run(() => subject.covered(10))).toBe(20);
});

test("compile-target.cjs", async () => {
  expect(compileTarget.covered(1)).toBe(2);
  if (oneLoad) return;
  using graph = new Bun.ModuleGraph({});
  const { compileAs } = await graph.import(here("compile.cjs"));
  const compiled = graph.run(() => compileAs(here("compile-target.cjs"), ${JSON.stringify(compiledText)}));
  expect(compiled.other(10)).toBe(1);
});

test("changed.ts", async () => {
  if (!oneLoad) {
    writeFileSync(here("changed.ts"), ${JSON.stringify(esm)});
    const before = await import("./changed.ts?before");
    expect(before.covered(10)).toBe(20);
  }
  writeFileSync(here("changed.ts"), ${JSON.stringify("export function unused() {\n  return 0;\n}\n" + esm)});
  const after = await import("./changed.ts?after");
  expect(after.covered(1)).toBe(2);
});
`,
  };

  // A plugin's onLoad result gets a new SourceProvider for every load, under --isolate too.
  // https://github.com/oven-sh/bun/issues/40386
  const pluginFiles = {
    "bunfig.toml": `[test]\npreload = ["./plugin.ts"]\n`,
    "plugin.ts": `
import { plugin } from "bun";

plugin({
  name: "passthrough",
  setup(build) {
    build.onLoad({ filter: /plugin-loaded\\.ts$/ }, async ({ path }) => {
      return { contents: await Bun.file(path).text(), loader: "ts" };
    });
  },
});
`,
    "plugin-loaded.ts": esm,
    "a.test.ts": `
import { expect, test } from "bun:test";
import { covered } from "./plugin-loaded.ts";

test("a", () => {
  expect(covered(10)).toBe(20);
});
`,
    "b.test.ts": `
import { expect, test } from "bun:test";
import { covered } from "./plugin-loaded.ts";

test("b", () => {
  expect(covered(1)).toBe(2);
});
`,
  };

  type Row = { functions: string; lines: string; uncovered: string };
  async function run(fixture: Record<string, string>, args: string[], env: Record<string, string> = {}) {
    using dir = tempDir("cov-loaded-twice", fixture);
    await using proc = Bun.spawn({
      cmd: [bunExe(), "test", "--coverage", "--coverage-reporter=text", "--coverage-reporter=lcov", ...args],
      env: { ...bunEnv, ...env },
      cwd: String(dir),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    if (exitCode !== 0) throw new Error(stderr);
    const rows: Record<string, Row> = {};
    for (const line of stderr.split("\n")) {
      const [file, functions, lines, uncovered] = line.split("|").map(column => column.trim());
      if (uncovered !== undefined) rows[file] = { functions, lines, uncovered };
    }
    const lcov: Record<string, string> = {};
    for (const record of readFileSync(path.join(String(dir), "coverage", "lcov.info"), "utf-8").split(
      "end_of_record",
    )) {
      const file = record.match(/^SF:(.+)$/m)?.[1];
      if (file) lcov[file] = record;
    }
    return { rows, lcov, stdout };
  }

  let loaded: Awaited<ReturnType<typeof run>>;
  let oneLoad: Awaited<ReturnType<typeof run>>;
  let pluginUnderIsolate: Awaited<ReturnType<typeof run>>;
  beforeAll(async () => {
    [loaded, oneLoad, pluginUnderIsolate] = await Promise.all([
      run(files, ["./loads.test.ts"]),
      run(files, ["./loads.test.ts"], { ONE_LOAD: "1" }),
      run(pluginFiles, ["--isolate", "./a.test.ts", "./b.test.ts"]),
    ]);
  });

  const fullyCovered: Row = { functions: "100.00", lines: "100.00", uncovered: "" };

  describe.each([
    ["by the host and by a Bun.ModuleGraph", "host-and-graph.ts"],
    ["by two Bun.ModuleGraphs", "two-graphs.ts"],
    ["CommonJS, by the host and by a Bun.ModuleGraph", "cjs-host-and-graph.cjs"],
    ["under two query strings", "query-strings.ts"],
    ["by two overlapping import()s", "overlapping-imports.ts"],
    ["again after a require.cache delete", "require-cache.cjs"],
  ])("%s", (_, file) => {
    test("is fully covered", () => {
      expect(loaded.rows[file]).toEqual(fullyCovered);
    });
  });

  test("from a plugin's onLoad, by two test files under --isolate", () => {
    expect(pluginUnderIsolate.rows["plugin-loaded.ts"]).toEqual(fullyCovered);
  });

  test("lcov has the functions and the lines of both loads (#35345)", () => {
    expect(loaded.lcov["issue-35345.ts"]).toMatch(/FNF:2\nFNH:2\n/);
    expect(loaded.lcov["issue-35345.ts"]).not.toMatch(/DA:\d+,0\n/);
  });

  test("a function counts if any load ran it, and not if none did", () => {
    // The host runs first(), a graph runs second(). third() spans lines 7 to 9.
    expect(loaded.rows["functions.ts"]).toEqual({
      functions: "66.67",
      lines: expect.any(String),
      uncovered: expect.stringMatching(/^[789](-[89])?$/),
    });
  });

  test("CommonJS, by a Bun.ModuleGraph alone, reports what the host alone reports", () => {
    expect(oneLoad.rows["cjs-graph-alone.cjs"].uncovered).not.toBe("");
    expect(loaded.rows["cjs-graph-alone.cjs"]).toEqual(oneLoad.rows["cjs-graph-alone.cjs"]);
  });

  // module._compile() names a file and brings a text of its own, which no
  // line table describes. In a graph it runs under a wrapping SourceProvider,
  // like the graph's load of the file itself, and must not count as one.
  test("module._compile() in a Bun.ModuleGraph does not count as a load of the file it names", () => {
    expect(oneLoad.rows["compile-target.cjs"].uncovered).not.toBe("");
    expect(loaded.rows["compile-target.cjs"]).toEqual(oneLoad.rows["compile-target.cjs"]);
  });

  // The line table and the source map on record describe one text, so a load
  // of another text starts the file's coverage over.
  test("a file that changed between two loads reports the last text alone", () => {
    expect(oneLoad.rows["changed.ts"].functions).toBe("50.00");
    expect(loaded.rows["changed.ts"]).toEqual(oneLoad.rows["changed.ts"]);
  });

  test("bun:jsc codeCoverageForFile()", () => {
    expect(JSON.parse(loaded.stdout.split("\n").find(line => line.startsWith("{"))!)).toEqual({
      hostAlone: expect.stringMatching(/host-and-graph\.ts \| +100\.00 \| +\d+\.\d+ \| \d/),
      both: expect.stringMatching(/host-and-graph\.ts \| +100\.00 \| +100\.00 \| $/),
    });
  });
});

test("prints the report when a data: URL is longer than the path buffer", async () => {
  using dir = tempDir("cov-long-data", {
    "bunfig.toml": `[test]\ncoverageSkipTestFiles = false\n`,
    "data.test.ts": `
import { test, expect } from "bun:test";

test("imports a data: URL", async () => {
  const url = "data:text/javascript," + encodeURIComponent("export default 1; //") + Buffer.alloc(${MAX_PATH_BYTES}, "x").toString();
  expect((await import(url)).default).toBe(1);
});
`,
  });
  await using proc = Bun.spawn({
    cmd: [bunExe(), "test", "--coverage", "--coverage-reporter=text", "--coverage-reporter=lcov"],
    cwd: String(dir),
    env: bunEnv,
    stdout: "ignore",
    stderr: "pipe",
  });
  const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);
  expect(stderr).toContain(" 1 pass");
  expect(readFileSync(path.join(String(dir), "coverage", "lcov.info"), "utf-8")).toContain("SF:data.test.ts\n");
  expect(exitCode).toBe(0);
});

test("decorators on #private members add no functions that a test has to call", async () => {
  using dir = tempDir("cov-private-decorators", {
    "lib.js": `const keep = () => {};
export class Box {
  @keep #field = 1;
  @keep accessor #accessor = 2;
  @keep static #shared = 3;
  @keep #method() {
    return this.#field + this.#accessor;
  }
  @keep get #getter() {
    return Box.#shared;
  }
  @keep set #setter(value) {}
  constructor() {
    this.#setter = this.#method() + this.#getter;
  }
}
`,
    "uncalled.js": `const keep = () => {};
export class Box {
  @keep static #method() {}
}
`,
    "lib.test.js": `import { Box } from "./lib.js"; import "./uncalled.js"; test("box", () => void new Box());`,
  });
  await using proc = Bun.spawn({
    cmd: [bunExe(), "test", "--coverage"],
    env: bunEnv,
    cwd: String(dir),
    stdout: "ignore",
    stderr: "pipe",
  });
  const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);
  expect(stderr).toMatch(/ lib\.js +\| +100\.00 \| +100\.00 \|/);
  expect(stderr).toMatch(/ uncalled\.js +\| +50\.00 \|/);
  expect(exitCode).toBe(0);
});

test("reports an uncalled function on the last line of a // @bun file without a final newline", async () => {
  using dir = tempDir("cov-no-final-newline", {
    "prebuilt.js": "// @bun\nexport function first() {\n  return 1;\n}\nexport const second = () => 2;",
    "a.test.ts": `
      import { expect, test } from "bun:test";
      import { first } from "./prebuilt.js";
      test("calls first", () => { expect(first()).toBe(1); });
    `,
  });
  await using proc = Bun.spawn({
    cmd: [bunExe(), "test", "--coverage"],
    env: bunEnv,
    cwd: String(dir),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);
  expect(stderr).toMatch(/prebuilt\.js +\| +50\.00 \|/);
  expect(exitCode).toBe(0);
});

// `braces.ts` in `source-positions-corpus.ts` has this for a file that Bun transpiles and reports by its source map.
test.concurrent.each(["// @bun", "// @bun with a source map", "coverageIgnoreSourcemaps"])(
  "both braces of an object are listed and no brace of a block is: %s",
  async mode => {
    // Laid out as the printer prints it, so that the lines are the same with coverageIgnoreSourcemaps.
    const lib = `export function f() {
  {
    globalThis.list = [
      {
        one: 1
      }
    ];
  }
  for (const item of globalThis.list) {
    return item;
  }
}
`;
    using dir = tempDir("cov-braces", {
      "lib.test.ts": `
        import { expect, test } from "bun:test";
        import { f } from "./lib.js";
        test("f", () => { expect(f()).toEqual({ one: 1 }); });
      `,
      ...(mode === "// @bun"
        ? { "lib.js": "// @bun\n" + lib + "await 0;\nif (false) globalThis.list = [\n  {\n  }\n];\n" }
        : mode === "// @bun with a source map"
          ? { "src/lib.js": lib }
          : { "lib.js": lib, "bunfig.toml": "[test]\ncoverageIgnoreSourcemaps = true\n" }),
    });
    if (mode === "// @bun with a source map") {
      await using build = Bun.spawn({
        cmd: [bunExe(), "build", "./src/lib.js", "--target=bun", "--sourcemap=linked", "--outdir=."],
        env: bunEnv,
        cwd: String(dir),
        stdout: "ignore",
        stderr: "inherit",
      });
      expect(await build.exited).toBe(0);
      expect(readFileSync(path.join(String(dir), "lib.js"), "utf-8")).toStartWith("// @bun\n");
    }
    await using proc = Bun.spawn({
      cmd: [bunExe(), "test", "--coverage", "--coverage-reporter=lcov"],
      env: bunEnv,
      cwd: String(dir),
      stdout: "ignore",
      stderr: "inherit",
    });
    const exitCode = await proc.exited;

    const lcov = readFileSync(path.join(String(dir), "coverage", "lcov.info"), "utf-8");
    const record = lcov.split("end_of_record").find(r => r.includes("lib.js\n"));
    expect(record).toBeDefined();
    const above = mode === "// @bun" ? 1 : 0;
    const count = (line: number) => record!.match(new RegExp(`^DA:${line + above},(\\d+)$`, "m"))?.[1];
    expect([2, 4, 6, 8, 11, 12].map(count)).toEqual([undefined, "1", "1", undefined, undefined, undefined]);
    if (mode === "// @bun") {
      expect(record).toContain("DA:16,0");
      expect(record).toContain("DA:17,0");
    }
    expect(exitCode).toBe(0);
  },
);

test("the braces of an object are listed when the file comes from the transpiler cache", async () => {
  using dir = tempDir("cov-transpiler-cache", {
    // The cache leaves out a file of less than 4 KB.
    "lib.ts": `export const list = [
  {
    one: 1,
  },
];
// ${Buffer.alloc(4096, "-")}
`,
    "lib.test.ts": `
import { test } from "bun:test";
import { list } from "./lib.ts";
test("list", () => { Object(list); });
`,
  });
  const cache = path.join(String(dir), "cache");
  const run = async () => {
    await using proc = Bun.spawn({
      cmd: [bunExe(), "test", "--coverage", "--coverage-reporter=lcov"],
      env: {
        ...bunEnv,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: cache,
        // A debug build only writes the cache without it.
        BUN_DEBUG_ENABLE_RESTORE_FROM_TRANSPILER_CACHE: "1",
      },
      cwd: String(dir),
      stdout: "ignore",
      stderr: "inherit",
    });
    const exitCode = await proc.exited;
    const lcov = readFileSync(path.join(String(dir), "coverage", "lcov.info"), "utf-8");
    return { record: lcov.split("end_of_record").find(r => r.includes("lib.ts\n")), exitCode };
  };
  // A run that does not take the entry writes it again.
  const written = () =>
    readdirSync(cache).map(name => [name, statSync(path.join(cache, name), { bigint: true }).mtimeNs]);
  const printed = await run();
  const entries = written();
  expect(entries).not.toBeEmpty();
  expect(printed.record).toContain("DA:2,1\n");
  expect(printed.record).toContain("DA:4,1\n");
  expect(await run()).toEqual(printed);
  expect(written()).toEqual(entries);
  expect(printed.exitCode).toBe(0);
});

test("objects that are not in the file do not move the lines that are listed", async () => {
  using dir = tempDir("cov-generated-objects", {
    "macro.ts": `export const make = () => ({ a: { b: 1 }, c: [{}] });`,
    "lib.ts": `// 1
// 2
// 3
// 4
import { make } from "./macro.ts" with { type: "macro" };
declare const DEFINED: object;
export const made = make();
export const defined =
  DEFINED;
export const list = [
  {
    one: 1,
  },
];
`,
    "lib.test.ts": `
import { test } from "bun:test";
import * as lib from "./lib.ts";
test("lib", () => { Object(lib); });
`,
  });
  await using proc = Bun.spawn({
    cmd: [
      bunExe(),
      "test",
      "--coverage",
      "--coverage-reporter=lcov",
      "--define",
      'DEFINED={"a":1, "b":  { "c": [{  }] }}',
    ],
    env: bunEnv,
    cwd: String(dir),
    stdout: "ignore",
    stderr: "inherit",
  });
  const exitCode = await proc.exited;
  const lcov = readFileSync(path.join(String(dir), "coverage", "lcov.info"), "utf-8");
  const record = lcov.split("end_of_record").find(r => r.includes("lib.ts\n"));
  expect(record!.match(/^DA:.*$/gm)).toEqual([7, 8, 9, 10, 11, 12, 13, 14].map(line => `DA:${line},1`));
  expect(exitCode).toBe(0);
});

test("node:inspector turns the profiler on and no brace is listed", async () => {
  const lib = `export const never = () => (
  {
    one: 1,
  }
);
`;
  using dir = tempDir("cov-inspector", {
    "lib.ts": lib,
    "bundled.js": "// @bun\n" + lib,
    "main.ts": `
import { codeCoverageForFile } from "bun:jsc";
import inspector from "node:inspector";
import { join } from "node:path";
const session = new inspector.Session();
session.connect();
session.post("Profiler.enable");
session.post("Profiler.startPreciseCoverage");
for (const file of ["lib.ts", "bundled.js"]) {
  await import("./" + file);
  console.log(codeCoverageForFile(join(import.meta.dir, file), false).split("|").at(-1));
}
`,
  });
  await using proc = Bun.spawn({
    cmd: [bunExe(), "main.ts"],
    env: bunEnv,
    cwd: String(dir),
    stdout: "pipe",
    stderr: "inherit",
  });
  const [stdout, exitCode] = await Promise.all([proc.stdout.text(), proc.exited]);
  expect(stdout).toBe(" 3\n 4\n");
  expect(exitCode).toBe(0);
});

test("an error has the same position with --coverage", async () => {
  using dir = tempDir("cov-error-position", {
    "lib.ts": `export function disposes() {
  {
    using thrower = { [Symbol.dispose]() { throw new Error("disposed"); } };
    Object(thrower);
  }
}
`,
    "lib.test.ts": `
import { test } from "bun:test";
import { disposes } from "./lib.ts";
test("disposes", () => {
  try {
    disposes();
  } catch (error) {
    console.log(error.stack.split("\\n").find(line => line.includes("at disposes")));
  }
});
`,
  });
  const [plain, covered] = await Promise.all(
    [[], ["--coverage"]].map(async flags => {
      await using proc = Bun.spawn({
        cmd: [bunExe(), "test", ...flags],
        env: bunEnv,
        cwd: String(dir),
        stdout: "pipe",
        stderr: "ignore",
      });
      const [stdout, exitCode] = await Promise.all([proc.stdout.text(), proc.exited]);
      return { frame: stdout.split("\n").find(line => line.includes("at disposes")), exitCode };
    }),
  );
  expect(plain.frame).toEndWith("lib.ts:5:3)");
  expect(covered).toEqual(plain);
  expect(plain.exitCode).toBe(0);
});

test("reports an error for a coverage directory longer than the path buffer", async () => {
  // A bunfig value can be longer than the buffer on every platform.
  using dir = tempDir("coverage-dir-too-long", {
    "bunfig.toml": `[test]\ncoverageDir = "${Buffer.alloc(100_000, "c").toString()}"\n`,
    "lib.ts": `export const covered = () => 1;`,
    "covered.test.ts": `
      import { test, expect } from "bun:test";
      import { covered } from "./lib";
      test("covered", () => { expect(covered()).toBe(1); });
    `,
  });
  await using proc = Bun.spawn({
    cmd: [bunExe(), "test", "--coverage", "--coverage-reporter=lcov"],
    env: bunEnv,
    cwd: String(dir),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);

  expect(stderr).toContain("(pass) covered");
  expect(stderr).toContain("ENAMETOOLONG: File name too long: Failed to write lcov.info");
  expect(exitCode).toBe(1);
});

// The file has no exports, so an import takes it for an ES module. A .cjs or .cts file has run as CommonJS by then and doesn't run again.
test.concurrent.each([
  ["s.cjs", "in one test", { "a.test.mjs": `require("./s.cjs"); await import("./s.cjs");` }],
  ["s.cjs", "in two test files", { "a.test.mjs": `require("./s.cjs");`, "b.test.mjs": `await import("./s.cjs");` }],
  [
    "s.cjs",
    "by another file",
    { "a.test.mjs": `require("./r.cjs"); await import("./s.cjs");`, "r.cjs": `require("./s.cjs");` },
  ],
  ["s.cts", "in one test", { "a.test.mjs": `require("./s.cts"); await import("./s.cts");` }],
  // require() takes it for an ES module too, so both load the same module.
  ["s.js", "in one test", { "a.test.mjs": `require("./s.js"); await import("./s.js");` }],
])("reports %s, which is required and then imported %s", async (file, _, files) => {
  using dir = tempDir("coverage-require-then-import", {
    "bunfig.toml": `[test]\ncoverageSkipTestFiles = true\ncoverageThreshold = 0.99\n`,
    [file]: `globalThis.f = a => {
  if (a) return 1;
  return 2;
};
f(1);
`,
    ...Object.fromEntries(
      Object.entries(files).map(([name, body]) => [
        name,
        name.includes(".test.") ? `import { test } from "bun:test"; test("loads", async () => { ${body} });` : body,
      ]),
    ),
  });
  await using proc = Bun.spawn({
    cmd: [bunExe(), "test", "--coverage", "--coverage-reporter=text", "--coverage-reporter=lcov"],
    env: bunEnv,
    cwd: String(dir),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);

  const row = (stdout + stderr).split("\n").find(line => line.trim().startsWith(file));
  expect(row?.split("|").map(cell => cell.trim())).toEqual([file, "100.00", "75.00", "3"]);
  const lcov = readFileSync(path.join(String(dir), "coverage", "lcov.info"), "utf-8");
  expect(lcov.split("end_of_record").find(record => record.includes(`SF:${file}\n`))).toContain(
    "DA:3,0\nDA:5,1\nLF:4\nLH:3",
  );
  // Below the threshold.
  expect(exitCode).toBe(1);
});

// https://github.com/oven-sh/bun/issues/7662
// In these fixtures a line that has to be missing from the report says
// "ignored", and a line that has to be reported as never run says "uncovered".
function linesThatSay(source: string, word: string) {
  return source.split("\n").flatMap((text, index) => (text.includes(word) ? [index + 1] : []));
}

// What lcov.info says about `file`: functions hit/found, the lines with no
// hits, and the lines it lists although the source says they are ignored.
function readLcov(dir: string, file: string, source: string) {
  const lcov = readFileSync(path.join(dir, "coverage", "lcov.info"), "utf-8");
  const record = lcov.split("end_of_record").find(record => record.includes(`SF:${file}\n`));
  if (!record) return undefined;
  const lines = [...record.matchAll(/^DA:(\d+),(\d+)$/gm)].map(match => [Number(match[1]), Number(match[2])]);
  const ignored = linesThatSay(source, "ignored");
  return {
    functions: `${/^FNH:(\d+)$/m.exec(record)![1]}/${/^FNF:(\d+)$/m.exec(record)![1]}`,
    uncovered: lines.filter(([, hits]) => hits === 0).map(([line]) => line),
    ignoredButListed: lines.map(([line]) => line).filter(line => ignored.includes(line)),
  };
}

const ignoreHintFixtures = {
  "bunfig.toml": `[test]\ncoverageSkipTestFiles = true\n`,
  "lines.ts": `export function run(flag: boolean) {
  if (flag) {
    /* v8 ignore next */
    console.log("ignored");
    console.log("uncovered");
  }
  if (flag) {
    // c8 ignore next 2
    console.log("ignored");
    console.log("ignored");
    console.log("uncovered");
  }
  if (flag) {
    console.log("ignored: the hint is after code"); /* istanbul ignore next */
    console.log("uncovered");
  }
  /* node:coverage disable */
  if (flag) { // ignored
    console.log("ignored");
  } // ignored
  /* node:coverage enable */
  /** v8 ignore start -- a reason, or @preserve for other tools */
  if (flag) { // ignored
    console.log("ignored");
  } // ignored
  /* v8 ignore stop */
  if (flag) {
    /* node:coverage ignore next 1 */
    console.log("ignored");
    console.log("uncovered");
  }
  if (flag) {
    /* istanbul ignore next: with a reason */
    console.log("ignored");
    console.log("ignored: after a string with // in it", "http://host/*"); // v8 ignore next
    console.log("uncovered");
  }
  return "done";
}
`,
  // A function that starts on an ignored line is ignored with its body and
  // with the functions inside it, whether it ran (debug) or not.
  "functions.ts": `export class Shape {
  sides: number;
  constructor() {
    this.sides = 4;
  }
  area() {
    return this.sides;
  }
  /* v8 ignore next */
  debug() { // ignored
    const inner = () => { // ignored
      return "ignored";
    }; // ignored
    return inner(); // ignored
  }
  // The first token of these has no source mapping of its own. Each is
  // followed by a method that is not ignored and has to stay in the report.
  get corners() {
    return this.sides;
  }
  /* v8 ignore next */
  async ignoredAsync() {
    return "ignored";
  }
  get edges() {
    return this.sides;
  }
  /* v8 ignore next */
  static async *ignoredGenerator() {
    yield "ignored";
  }
  set edges(value: number) {
    this.sides = value;
  }
  /* v8 ignore next */
  get ignoredGetter() {
    return "ignored";
  }
  ["computed"]() {
    return this.sides;
  }
  /* v8 ignore next */
  ["ignoredComputed"]() {
    return "ignored";
  }
  perimeter() {
    return this.sides;
  }
}

// c8 ignore next
export const ignoredArrow = (x: number) => {
  return "ignored" + x;
};

/* istanbul ignore next */
export function ignoredDeclaration() {
  return "ignored";
}
`,
  // A function at the very start of the transpiled code.
  "first-statement.ts": `/* v8 ignore next */
function ignoredHelper() {
  return "ignored";
}
export function used() {
  return 1;
}
`,
  // A module without functions. The hint is for line 2 and must not take the
  // whole file with it.
  "no-functions.ts": `/* v8 ignore next */
export const a = process.env.NEVER_SET_BY_ANYONE ?? "ignored";
export const b = 1;
export const c = b + 1;
`,
  // The function that wraps a CommonJS module has no line of its own: it
  // must not count as starting on line 2 and take the whole file with it.
  "commonjs.cjs": `/* v8 ignore next */
const optional = process.env.NEVER_SET_BY_ANYONE ? require("./never") : "ignored";
function used(flag) {
  if (flag) {
    return "uncovered";
  }
  return "used";
}
module.exports = { used, optional };
`,
  "crlf.js": `export function crlf(flag) {\r\n  if (flag) {\r\n    /* v8 ignore next */\r\n    console.log("ignored");\r\n    console.log("uncovered");\r\n  }\r\n  return 1;\r\n}\r\n`,
  "not-hints.ts": `export function notHints(flag: boolean) {
  if (flag) {
    /* v8 ignore if */
    console.log("uncovered");
    /* v8 ignores next */
    console.log("uncovered");
    /* eslint-disable-next-line -- v8 ignore next */
    console.log("uncovered");
    /* v8 ignore next
     */
    console.log("uncovered");
    /* v8 ignore stop */
    console.log("uncovered");
  }
  return 1;
}
`,
  "unterminated.ts": `export function first() {
  return 1;
}
/* v8 ignore start */
export function second() {
  return "ignored";
}
`,
  "whole-file.ts": `// A header comment.
/* istanbul ignore file */
export function a() {
  return 1;
}
export function b() {
  return 2;
}
`,
  "hints.test.ts": `
import { expect, test } from "bun:test";
import { run } from "./lines";
import { Shape } from "./functions";
import { used } from "./commonjs.cjs";
import { crlf } from "./crlf.js";
import { notHints } from "./not-hints";
import { first } from "./unterminated";
import { a } from "./whole-file";
import { used as usedAfterHelper } from "./first-statement";
import { c } from "./no-functions";

test("runs some of it", () => {
  expect(run(false)).toBe("done");
  const shape = new Shape();
  expect(shape.area()).toBe(4);
  expect(shape.debug()).toBe("ignored");
  shape.edges = 4;
  expect([shape.corners, shape.edges, shape.computed(), shape.perimeter()]).toEqual([4, 4, 4, 4]);
  expect(usedAfterHelper()).toBe(1);
  expect(c).toBe(2);
  expect(used(false)).toBe("used");
  expect(crlf(false)).toBe(1);
  expect(notHints(false)).toBe(1);
  expect(first()).toBe(1);
  expect(a()).toBe(1);
});
`,
  // A second file, so that --parallel has something to hand to a worker.
  "more.test.ts": `
import { expect, test } from "bun:test";
import { run } from "./lines";

test("runs it again", () => {
  expect(run(false)).toBe("done");
});
`,
};

test.concurrent.each([
  ["in one process", []],
  ["in --parallel workers", ["--parallel=2"]],
])("coverage ignore hints %s", async (_, flags) => {
  using dir = tempDir("cov-ignore-hints", ignoreHintFixtures);
  await using proc = Bun.spawn({
    cmd: [bunExe(), "test", "--coverage", "--coverage-reporter=text", "--coverage-reporter=lcov", ...flags],
    // Start both workers at once instead of when the first one is busy.
    env: { ...bunEnv, BUN_TEST_PARALLEL_SCALE_MS: "0" },
    cwd: String(dir),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);

  expect(stderr).toContain("2 pass");
  const functions = {
    "lines.ts": "1/1",
    // The constructor, area, corners, both edges, computed and perimeter.
    "functions.ts": "7/7",
    "first-statement.ts": "1/1",
    "commonjs.cjs": "1/1",
    "crlf.js": "1/1",
    "not-hints.ts": "1/1",
    "unterminated.ts": "1/1",
  };
  for (const [file, expected] of Object.entries(functions)) {
    const source = ignoreHintFixtures[file as keyof typeof ignoreHintFixtures];
    expect({ file, ...readLcov(String(dir), file, source) }).toEqual({
      file,
      functions: expected,
      uncovered: linesThatSay(source, "uncovered"),
      ignoredButListed: [],
    });
  }
  expect(readLcov(String(dir), "whole-file.ts", "")).toBeUndefined();
  // Line 2 is gone, lines 3 and 4 are still there.
  expect(readLcov(String(dir), "no-functions.ts", ignoreHintFixtures["no-functions.ts"])).toMatchObject({
    uncovered: [],
    ignoredButListed: [],
  });
  expect(stderr).toMatch(/ no-functions\.ts +\| +\d+\.\d+ +\| +100\.00 +\| *\n/);
  expect(stderr).toMatch(/ lines\.ts +\| +100\.00 +\| +\d+\.\d+ +\| 5,11,15,30,36\n/);
  expect(stderr).not.toContain("whole-file.ts");
  expect(exitCode).toBe(0);
});

test.concurrent("coverage ignore hints count towards coverageThreshold", async () => {
  const source = (hint: string) => `export function parse(input: string) {
  ${hint}
  if (typeof input !== "string") {
    throw new TypeError("never happens in the tests");
  }
  return input.trim();
}
`;
  const files = (hint: string) => ({
    "bunfig.toml": `[test]\ncoverageSkipTestFiles = true\ncoverageThreshold = 1.0\n`,
    "parse.ts": source(hint),
    "parse.test.ts": `
import { expect, test } from "bun:test";
import { parse } from "./parse";

test("parse", () => {
  expect(parse(" a ")).toBe("a");
});
`,
  });
  using without = tempDir("cov-ignore-threshold", files("// no hint here"));
  using withHint = tempDir("cov-ignore-threshold", files("/* v8 ignore next 3 */"));
  const run = async (cwd: string) => {
    await using proc = Bun.spawn({
      cmd: [bunExe(), "test", "--coverage"],
      env: bunEnv,
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    return { row: / parse\.ts +\|[^\n]*/.exec(stderr)?.[0].replace(/ +/g, " "), exitCode };
  };
  expect(await Promise.all([run(String(without)), run(String(withHint))])).toEqual([
    { row: " parse.ts | 100.00 | 75.00 | 4", exitCode: 1 },
    { row: " parse.ts | 100.00 | 100.00 | ", exitCode: 0 },
  ]);
});

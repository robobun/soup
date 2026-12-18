import { spawnSync } from "bun";
import { beforeAll, describe, expect, it, test } from "bun:test";
import {
  bunEnv,
  bunExe,
  isASAN,
  isLinux,
  isWindows,
  normalizeBunSnapshot,
  tempDir,
  tempDirWithFiles,
  tmpdirSync,
} from "harness";
import { mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

describe("bun test", () => {
  test("running a non-existent absolute file path is a 1 exit code", () => {
    const spawn = Bun.spawnSync({
      cmd: [bunExe(), "test", join(import.meta.dirname, "non-existent.test.ts")],
      env: bunEnv,
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    });
    expect(spawn.exitCode).toBe(1);
  });
  test("can provide no arguments", () => {
    const stderr = runTest({
      args: [],
      input: [
        `
          import { test, expect } from "bun:test";
          test("test #1", () => {
            expect(true).toBe(true);
          });
        `,
        `
          import { test, expect } from "bun:test";
          test.todo("test #2");
        `,
        `
          import { test, expect } from "bun:test";
          test("test #3", () => {
            expect(true).toBe(false);
          });
        `,
      ],
    });
    expect(stderr).toContain("test #1");
    expect(stderr).toContain("test #2");
    expect(stderr).toContain("test #3");
  });
  test("can provide a relative file", () => {
    const path = join("path", "to", "relative.test.ts");
    const cwd = createTest(
      `
      import { test, expect } from "bun:test";
      test("${path}", () => {
        expect(true).toBe(true);
      });
    `,
      path,
    );
    const stderr = runTest({
      cwd,
      args: [path],
    });
    expect(stderr).toContain(path);
  });
  // This fails on macOS because /private/var symlinks to /var
  test.todo("can provide an absolute file", () => {
    const path = join("path", "to", "absolute.test.ts");
    const cwd = createTest(
      `
      import { test, expect } from "bun:test";
      test("${path}", () => {
        expect(true).toBe(true);
      });
    `,
      path,
    );
    const absolutePath = resolve(cwd, path);
    const stderr = runTest({
      cwd,
      args: [absolutePath],
    });
    expect(stderr).toContain(path);
  });
  test("can provide a relative directory", () => {
    const path = join("path", "to", "relative.test.ts");
    const dir = dirname(path);
    const cwd = createTest(
      `
      import { test, expect } from "bun:test";
      test("${dir}", () => {
        expect(true).toBe(true);
      });
    `,
      path,
    );
    const stderr = runTest({
      cwd,
      args: [dir],
    });
    expect(stderr).toContain(dir);
  });
  test.todo("can provide an absolute directory", () => {
    const path = join("path", "to", "absolute.test.ts");
    const cwd = createTest(
      `
      import { test, expect } from "bun:test";
      test("${path}", () => {
        expect(true).toBe(true);
      });
    `,
      path,
    );
    const absoluteDir = resolve(cwd, dirname(path));
    const stderr = runTest({
      cwd,
      args: [absoluteDir],
    });
    expect(stderr).toContain(path);
  });

  test.each([
    ["arrays and objects", "i % 2 ? [value] : { a: value }"],
    ["instances of a class", "new (class A { a = value; })()"],
    ["JSX children", `{ $$typeof: Symbol.for("react.element"), type: "div", props: { children: value } }`],
    ["JSX props", `{ $$typeof: Symbol.for("react.element"), type: "div", props: { a: value } }`],
    ["the data of events", `new MessageEvent("message", { data: value })`],
    ["asymmetric matchers", "expect.objectContaining({ a: value })"],
  ])("%s nested too deeply to print are a RangeError", (_, wrap) => {
    const stderr = runTest({
      input: `
        import { test, expect } from "bun:test";
        function thrownFor(depth) {
          let value = 1;
          for (let i = 0; i < depth; i++) value = ${wrap};
          try {
            expect(value).toMatchInlineSnapshot('"x"');
          } catch (error) {
            return error.constructor.name;
          }
        }
        test("deep", () => {
          expect([thrownFor(10), thrownFor(100_000)]).toEqual(["Error", "RangeError"]);
        }, 60_000);
      `,
      expectExitCode: 0,
    });
    expect(stderr).toContain("1 pass");
  });
  describe("when filters are provided", () => {
    let dir: string;
    beforeAll(() => {
      const makeTest = (name: string, pass = true) => `
      import { test, expect } from "bun:test";
      test("${name}", () => {
        expect(1).toBe(${pass ? 1 : 0});
      });
      `;
      dir = tempDirWithFiles("bun-test-filtering", {
        "foo.test.js": makeTest("foo"),
        bar: {
          "bar1.spec.tsx": makeTest("bar1"),
          "bar2.spec.ts": makeTest("bar2"),
        },
      });
    });

    it("if that filter is a path to a directory, will run all tests in that directory", () => {
      const stderr = runTest({ cwd: dir, args: ["./bar"] });
      expect(stderr).toContain("2 pass");
      expect(stderr).not.toContain("foo");
    });
  });

  test("works with require", () => {
    const stderr = runTest({
      args: [],
      input: [
        `
          const { test, expect } = require("bun:test");
          test("test #1", () => {
            expect().pass();
          })
        `,
      ],
    });
    expect(stderr).toContain("test #1");
  });
  test("works with dynamic import", () => {
    const stderr = runTest({
      args: [],
      input: `
        const { test, expect } = await import("bun:test");
        test("test #1", () => {
          expect().pass();
        })
      `,
    });
    expect(stderr).toContain("test #1");
  });
  test("works with cjs require", () => {
    const cwd = createTest(
      `
        const { test, expect } = require("bun:test");
        test("test #1", () => {
          expect().pass();
        })
      `,
      "test.test.cjs",
    );
    const stderr = runTest({
      cwd,
    });
    expect(stderr).toContain("test #1");
  });
  test("works with cjs dynamic import", () => {
    const cwd = createTest(
      `
        const { test, expect } = await import("bun:test");
        test("test #1", () => {
          expect().pass();
        })
      `,
      "test.test.cjs",
    );
    const stderr = runTest({
      cwd,
    });
    expect(stderr).toContain("test #1");
  });
  test.todo("can provide a mix of files and directories");
  describe("--rerun-each", () => {
    test.todo("can rerun with a default value");
    test.todo("can rerun with a provided value");
  });
  describe("--todo", () => {
    test("should not run todo by default", () => {
      const stderr = runTest({
        input: `
          import { test, expect } from "bun:test";
          test.todo("todo", async () => {
            console.error("should not run");
          });
        `,
      });
      expect(stderr).not.toContain("should not run");
    });
    test("should run todo when enabled", () => {
      const stderr = runTest({
        args: ["--todo"],
        input: `
          import { test, expect } from "bun:test";
          test.todo("todo", async () => {
            console.error("should run");
          });
        `,
      });
      expect(stderr).toContain("should run");
    });
  });
  describe("only", () => {
    test("should run nested describe.only", () => {
      const stderr = runTest({
        args: [],
        input: `
            import { test, describe } from "bun:test";
            describe("outer", () => {
              describe.only("inner (nested)", () => {
                test("test", () => {
                  console.error("reachable");
                })
              })
              describe("inner (skipped)", () => {
                test("test", () => {
                  console.error("unreachable");
                })
              })
            })
            `,
        env: { CI: "false" },
      });
      expect(stderr).toContain("reachable");
      expect(stderr).not.toContain("unreachable");
      expect(stderr.match(/reachable/g)).toHaveLength(1);
    });
    test("should skip non-only tests", () => {
      const stderr = runTest({
        args: [],
        input: `
          import { test, describe } from "bun:test";
          test("test #1", () => {
            console.error("unreachable");
          });
          test.only("test #2", () => {
            console.error("reachable");
          });
          test("test #3", () => {
            console.error("unreachable");
          });
          test.skip("test #4", () => {
            console.error("unreachable");
          });
          test.todo("test #5");
          describe("describe #1", () => {
            test("test #6", () => {
              console.error("unreachable");
            });
            test.only("test #7", () => {
              console.error("reachable");
            });
          });
          describe.only("describe #2", () => {
            test("test #8", () => {
              console.error("unreachable");
            });
            test.skip("test #9", () => {
              console.error("unreachable");
            });
            test.only("test #10", () => {
              console.error("reachable");
            });
          });
        `,
        env: { CI: "false" },
      });
      expect(stderr).toContain("reachable");
      expect(stderr).not.toContain("unreachable");
      expect(stderr.match(/reachable/g)).toHaveLength(3);
    });
  });
  describe.concurrent("--dry-run", () => {
    // Every callback logs "RAN ..." to stdout, so stdout doubles as proof that nothing executed.
    const files = {
      "a.test.ts": `
        import { test, describe, beforeAll, beforeEach, afterEach, afterAll } from "bun:test";
        beforeAll(() => console.log("RAN beforeAll"));
        beforeEach(() => console.log("RAN beforeEach"));
        afterEach(() => console.log("RAN afterEach"));
        afterAll(() => console.log("RAN afterAll"));
        describe("math", () => {
          test("adds", () => console.log("RAN adds"));
          test.skip("subtracts", () => console.log("RAN subtracts"));
          test.todo("multiplies");
          test.todo("divides", () => console.log("RAN divides"));
          test.failing("throws", () => console.log("RAN throws"));
          test.each([1, 2])("squares %i", () => console.log("RAN squares"));
        });
        test("top level", () => console.log("RAN top level"));
      `,
      "b.test.ts": `
        import { test, describe } from "bun:test";
        describe.skip("disabled", () => {
          test("inside", () => console.log("RAN inside"));
        });
        test("b works", () => console.log("RAN b works"));
      `,
      "only.test.ts": `
        import { test, describe } from "bun:test";
        test("a", () => console.log("RAN a"));
        test.only("b", () => console.log("RAN b"));
        describe("d", () => {
          test("c", () => console.log("RAN c"));
          test.only("e", () => console.log("RAN e"));
        });
      `,
      "broken.test.ts": `
        import { test } from "bun:test";
        test("never listed", () => console.log("RAN never listed"));
        throw new Error("boom at load time");
      `,
      "preload.ts": `
        import { beforeAll, afterAll } from "bun:test";
        beforeAll(() => console.log("RAN preload beforeAll"));
        afterAll(() => console.log("RAN preload afterAll"));
      `,
    };

    async function dryRun(args: string[], env: Record<string, string> = {}) {
      using dir = tempDir("bun-test-dry-run", files);
      await using proc = Bun.spawn({
        cmd: [bunExe(), "test", "--dry-run", ...args],
        env: { ...bunEnv, ...env },
        cwd: String(dir),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      return {
        stdout: normalizeBunSnapshot(stdout, String(dir)),
        stderr: normalizeBunSnapshot(stderr, String(dir)),
        exitCode,
      };
    }

    test("lists every test with the result it would get, without running tests or hooks", async () => {
      const { stdout, stderr, exitCode } = await dryRun(["--preload", "./preload.ts", "./a.test.ts", "./b.test.ts"]);
      expect(stdout).toBe("bun test <version> (<revision>) DRY RUN");
      expect(stderr).toMatchInlineSnapshot(`
        "a.test.ts:
        (pending) math > adds
        (skip) math > subtracts
        (todo) math > multiplies
        (todo) math > divides
        (pending) math > throws
        (pending) math > squares 1
        (pending) math > squares 2
        (pending) top level

        b.test.ts:
        (skip) disabled > inside
        (pending) b works

         6 pending
         2 skip
         2 todo
        Found 10 tests across 2 files."
      `);
      expect(exitCode).toBe(0);
    });

    test("--todo makes todo tests with a callback pending", async () => {
      const { stdout, stderr, exitCode } = await dryRun(["--todo", "./a.test.ts"]);
      expect(stdout).not.toContain("RAN");
      expect(stderr).toContain("(pending) math > divides");
      expect(stderr).toContain("(todo) math > multiplies");
      expect(stderr).toContain(" 6 pending");
      expect(stderr).toContain(" 1 todo");
      expect(exitCode).toBe(0);
    });

    test("applies -t like a real run", async () => {
      const { stdout, stderr, exitCode } = await dryRun(["-t", "adds", "./a.test.ts", "./b.test.ts"]);
      expect(stdout).not.toContain("RAN");
      expect(stderr).toMatchInlineSnapshot(`
        "a.test.ts:
        (pending) math > adds

        b.test.ts:
        (skip) disabled > inside

         1 pending
         1 skip
        Found 2 tests across 2 files."
      `);
      expect(exitCode).toBe(0);
    });

    test("still fails when -t matches nothing", async () => {
      const { stdout, stderr, exitCode } = await dryRun(["-t", "no such test", "./a.test.ts"]);
      expect(stdout).toBe("bun test <version> (<revision>) DRY RUN");
      expect(stderr).toContain('regex "no such test" matched 0 tests');
      expect(exitCode).toBe(1);
    });

    test("honors .only", async () => {
      const { stdout, stderr, exitCode } = await dryRun(["./only.test.ts"], { CI: "false" });
      expect(stdout).not.toContain("RAN");
      expect(stderr).toMatchInlineSnapshot(`
        "only.test.ts:
        (pending) b
        (pending) d > e

         2 pending
        Found 2 tests across 1 file."
      `);
      expect(exitCode).toBe(0);
    });

    test("a file that fails to load is reported and fails the run", async () => {
      const { stderr, exitCode } = await dryRun(["./broken.test.ts", "./b.test.ts"]);
      expect(stderr).toContain("boom at load time");
      expect(stderr).not.toContain("(pending) never listed");
      expect(stderr).toContain("(pending) b works");
      expect(stderr).toContain(" 1 fail");
      expect(exitCode).toBe(1);
    });

    test("lists each file once, in this process, even with --rerun-each and --parallel", async () => {
      const { stdout, stderr, exitCode } = await dryRun(["--rerun-each=3", "--parallel=2", "./b.test.ts"]);
      expect(stdout).toBe("bun test <version> (<revision>) DRY RUN");
      expect(stderr.match(/b\.test\.ts:/g)).toHaveLength(1);
      expect(stderr).toContain("Found 2 tests across 1 file.");
      expect(exitCode).toBe(0);
    });

    test("writes pending tests to the junit report as skipped", async () => {
      using dir = tempDir("bun-test-dry-run-junit", files);
      await using proc = Bun.spawn({
        cmd: [bunExe(), "test", "--dry-run", "--reporter=junit", "--reporter-outfile=report.xml", "./b.test.ts"],
        env: bunEnv,
        cwd: String(dir),
        stdout: "ignore",
        stderr: "pipe",
      });
      const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);
      expect(stderr).toContain("Found 2 tests across 1 file.");
      expect(exitCode).toBe(0);
      const report = await Bun.file(join(String(dir), "report.xml")).text();
      expect(report).toContain(
        '<testsuite name="b.test.ts" file="b.test.ts" tests="2" assertions="0" failures="0" skipped="2"',
      );
      expect(report).toMatch(/<testcase name="b works"[^>]*>\s*<skipped message="dry run" \/>/);
      expect(report).toMatch(/<testcase name="inside"[^>]*>\s*<skipped \/>/);
    });
  });
  describe.concurrent("--reporter=json", () => {
    const files = {
      "a.test.ts": `
        import { test, describe, expect } from "bun:test";
        describe("math", () => {
          test("adds", () => {
            expect(1 + 1).toBe(2);
          });
          test("subtracts", () => {
            expect(2 - 1).toBe(2);
          });
          describe("nested", () => {
            test.skip("skipped", () => {});
            test.todo("todo");
          });
        });
        test("top level", () => {});
        test("times out", async () => {
          await new Promise(() => {});
        }, { timeout: 10 });
        test.failing("failing passes", () => {});
      `,
      "b.test.ts": `
        import { test } from "bun:test";
        test.skip("only skipped", () => {});
      `,
      "broken.test.ts": `
        import { test } from "bun:test";
        test("never listed", () => {});
        throw new Error("boom at load time");
      `,
    };

    type Report = {
      numTotalTestSuites: number;
      numPassedTestSuites: number;
      numFailedTestSuites: number;
      numPendingTestSuites: number;
      numRuntimeErrorTestSuites: number;
      numTotalTests: number;
      numPassedTests: number;
      numFailedTests: number;
      numPendingTests: number;
      numTodoTests: number;
      startTime: number;
      success: boolean;
      testResults: {
        name: string;
        status: string;
        startTime: number;
        endTime: number;
        message: string;
        assertionResults: {
          ancestorTitles: string[];
          fullName: string;
          title: string;
          status: string;
          duration: number;
          failureMessages: string[];
          location: { line: number; column: number } | null;
        }[];
      }[];
    };

    async function run(args: string[], outfile?: string, extraFiles: Record<string, string> = {}) {
      using dir = tempDir("bun-test-json-reporter", { ...files, ...extraFiles });
      await using proc = Bun.spawn({
        cmd: [bunExe(), "test", ...args],
        env: bunEnv,
        cwd: String(dir),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      const report: Report = JSON.parse(outfile ? await Bun.file(join(String(dir), outfile)).text() : stdout);
      return { stdout, stderr, exitCode, report, dir: realpathSync(String(dir)) };
    }

    test("writes a Jest-compatible document with every test and the errors", async () => {
      const { stderr, exitCode, report, dir } = await run(
        ["--reporter=json", "--reporter-outfile=report.json", "./a.test.ts", "./b.test.ts", "./broken.test.ts"],
        "report.json",
      );
      // The console reporter is unchanged.
      expect(stderr).toContain("(fail) math > subtracts");
      expect(stderr).toContain("Ran 9 tests across 3 files.");
      expect(exitCode).toBe(1);

      const { testResults, startTime, ...counts } = report;
      expect(counts).toEqual({
        numTotalTestSuites: 3,
        numPassedTestSuites: 0,
        numFailedTestSuites: 2,
        numPendingTestSuites: 1,
        numRuntimeErrorTestSuites: 1,
        numTotalTests: 8,
        numPassedTests: 2,
        numFailedTests: 3,
        numPendingTests: 2,
        numTodoTests: 1,
        success: false,
      });
      expect(startTime).toBeGreaterThan(1_600_000_000_000);

      expect(testResults.map(f => [basename(f.name), f.status])).toEqual([
        ["a.test.ts", "failed"],
        ["b.test.ts", "skipped"],
        ["broken.test.ts", "failed"],
      ]);
      for (const file of testResults) {
        expect(file.name).toBe(join(dir, basename(file.name)));
        expect(file.endTime).toBeGreaterThanOrEqual(file.startTime);
        expect(file.startTime).toBeGreaterThanOrEqual(startTime);
      }

      const [a, b, broken] = testResults;
      expect(a.message).toBe("");
      expect(a.assertionResults.map(t => ({ ...t, duration: typeof t.duration }))).toEqual([
        {
          ancestorTitles: ["math"],
          fullName: "math adds",
          title: "adds",
          status: "passed",
          duration: "number",
          failureMessages: [],
          location: { line: 4, column: 11 },
        },
        {
          ancestorTitles: ["math"],
          fullName: "math subtracts",
          title: "subtracts",
          status: "failed",
          duration: "number",
          failureMessages: [
            expect.stringMatching(
              /^AssertionError: expect\(received\)\.toBe\(expected\)\n\nExpected: 2\nReceived: 1\n\n\s+at .*a\.test\.ts:8:27\n$/,
            ),
          ],
          location: { line: 7, column: 11 },
        },
        {
          ancestorTitles: ["math", "nested"],
          fullName: "math nested skipped",
          title: "skipped",
          status: "pending",
          duration: "number",
          failureMessages: [],
          location: { line: 11, column: 18 },
        },
        {
          ancestorTitles: ["math", "nested"],
          fullName: "math nested todo",
          title: "todo",
          status: "todo",
          duration: "number",
          failureMessages: [],
          location: { line: 12, column: 18 },
        },
        {
          ancestorTitles: [],
          fullName: "top level",
          title: "top level",
          status: "passed",
          duration: "number",
          failureMessages: [],
          location: { line: 15, column: 9 },
        },
        {
          ancestorTitles: [],
          fullName: "times out",
          title: "times out",
          status: "failed",
          duration: "number",
          failureMessages: ["TimeoutError: test timed out"],
          location: { line: 16, column: 9 },
        },
        {
          ancestorTitles: [],
          fullName: "failing passes",
          title: "failing passes",
          status: "failed",
          duration: "number",
          failureMessages: ["AssertionError: test marked with .failing() did not throw"],
          location: { line: 19, column: 14 },
        },
      ]);
      expect(a.assertionResults[5].duration).toBeGreaterThan(0);

      expect(b.assertionResults).toEqual([
        {
          ancestorTitles: [],
          fullName: "only skipped",
          title: "only skipped",
          status: "pending",
          duration: 0,
          failureMessages: [],
          location: { line: 3, column: 14 },
        },
      ]);

      // A file that throws while loading has no tests; the error is its message.
      expect(broken.assertionResults).toEqual([]);
      expect(broken.message).toMatch(/^Error: boom at load time\n\s+at .*broken\.test\.ts:4:19\n$/);
    });

    test("prints the document to stdout when there is no outfile, with nothing else", async () => {
      const { stdout, stderr, exitCode, report } = await run(["--reporter=json", "./b.test.ts"]);
      expect(stdout).toStartWith("{\n");
      expect(stdout).toEndWith("}\n");
      expect(stderr).toContain("(skip) only skipped");
      expect(report.success).toBe(true);
      expect(report.numTotalTests).toBe(1);
      expect(report.testResults.map(f => f.status)).toEqual(["skipped"]);
      expect(exitCode).toBe(0);
    });

    test("reads the outfile from bunfig.toml", async () => {
      const { stdout, exitCode, report } = await run(["./b.test.ts"], "from-bunfig.json", {
        "bunfig.toml": `
          [test.reporter]
          json = "from-bunfig.json"
        `,
      });
      expect(stdout).toStartWith("bun test v");
      expect(report.numPendingTests).toBe(1);
      expect(exitCode).toBe(0);
    });

    test("is written when --bail stops the run", async () => {
      const { exitCode, report } = await run(["--bail", "--reporter=json", "./a.test.ts"]);
      expect(report.success).toBe(false);
      expect(report.numTotalTests).toBe(2);
      expect(report.testResults[0].assertionResults.map(t => t.status)).toEqual(["passed", "failed"]);
      expect(exitCode).toBe(1);
    });

    test("leaves out the tests -t filters out, and lists --dry-run tests as pending", async () => {
      const filtered = await run(["--reporter=json", "-t", "adds", "./a.test.ts"]);
      expect(filtered.report.numTotalTests).toBe(1);
      expect(filtered.report.testResults[0].assertionResults.map(t => t.fullName)).toEqual(["math adds"]);
      expect(filtered.exitCode).toBe(0);

      const dry = await run(["--reporter=json", "--dry-run", "./a.test.ts"]);
      expect(dry.report.success).toBe(true);
      expect(dry.report.testResults[0].assertionResults.map(t => t.status)).toEqual([
        "pending",
        "pending",
        "pending",
        "todo",
        "pending",
        "pending",
        "pending",
      ]);
      expect(dry.exitCode).toBe(0);
    });

    test("takes an unknown reporter for a module that is not there", async () => {
      using dir = tempDir("bun-test-json-reporter-unknown", files);
      await using proc = Bun.spawn({
        cmd: [bunExe(), "test", "--reporter=yaml", "./b.test.ts"],
        env: bunEnv,
        cwd: String(dir),
        stdout: "ignore",
        stderr: "pipe",
      });
      const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);
      expect(stderr).toContain('reporter not found: "yaml"');
      expect(stderr).toContain("'json'");
      expect(exitCode).toBe(1);
    });
  });
  describe.concurrent("--reporter=<module>", () => {
    const tests = {
      "a.test.ts": `
        import { test, describe, expect } from "bun:test";
        describe("math", () => {
          test("adds", () => {
            expect(1 + 1).toBe(2);
          });
          test("subtracts", () => {
            expect(2 - 1).toBe(2);
          });
          test.skip("skipped", () => {});
          test.todo("todo");
        });
      `,
      "b.test.ts": `
        import { test, expect } from "bun:test";
        test("b works", () => {
          expect(1).toBe(1);
          expect(2).toBe(2);
        });
      `,
    };

    // Appends every call it gets to a log, one JSON document per line, with what a test can compare.
    const recorder = (name: string) => `
      const { appendFileSync } = require("node:fs");
      const { basename } = require("node:path");
      const log = (call, data = {}) =>
        appendFileSync(process.env.REPORTER_LOG, JSON.stringify({ reporter: ${JSON.stringify(name)}, call, ...data }) + "\\n");
      const counts = ({ numFailedTestSuites, numFailedTests, numPassedTestSuites, numPassedTests, numPendingTestSuites, numPendingTests, numRuntimeErrorTestSuites, numTodoTests, numTotalTestSuites, numTotalTests }) =>
        ({ numFailedTestSuites, numFailedTests, numPassedTestSuites, numPassedTests, numPendingTestSuites, numPendingTests, numRuntimeErrorTestSuites, numTodoTests, numTotalTestSuites, numTotalTests });
      class Recorder {
        constructor(globalConfig, options, context) {
          log("constructor", { rootDir: globalConfig.rootDir, options, context });
        }
        onRunStart(results, options) {
          log("onRunStart", { ...counts(results), options, startTime: typeof results.startTime });
        }
        onTestFileStart(test) {
          log("onTestFileStart", { file: basename(test.path), rootDir: test.context.config.rootDir });
        }
        onTestCaseResult(test, result) {
          const { duration, failureMessages, failureDetails, ...rest } = result;
          log("onTestCaseResult", { file: basename(test.path), ...rest, duration: typeof duration, failureMessages: failureMessages.map(message => message.split("\\n")[0]) });
        }
        onTestFileResult(test, result, aggregated) {
          const { numFailingTests, numPassingTests, numPendingTests, numTodoTests, skipped, testExecError, failureMessage } = result;
          log("onTestFileResult", {
            file: basename(test.path),
            isSameFile: result.testFilePath === test.path,
            numFailingTests, numPassingTests, numPendingTests, numTodoTests, skipped,
            testExecError: testExecError?.message.split("\\n")[0],
            failureMessage: failureMessage?.split("\\n")[0] ?? null,
            titles: result.testResults.map(test => test.title),
            isTimed: result.perfStats.end >= result.perfStats.start && result.perfStats.runtime === result.perfStats.end - result.perfStats.start,
            aggregated: counts(aggregated),
          });
        }
        onRunComplete(contexts, results) {
          log("onRunComplete", {
            ...counts(results),
            contexts: [...contexts].map(context => context.config.rootDir),
            files: results.testResults.map(result => basename(result.testFilePath)),
            success: results.success,
            wasInterrupted: results.wasInterrupted,
          });
        }
      }
    `;

    type Call = { reporter: string; call: string; [key: string]: any };

    async function run(files: Record<string, string>, args: string[], written?: string) {
      using dir = tempDir("bun-test-custom-reporter", { ...tests, ...files });
      const cwd = realpathSync(String(dir));
      const log = join(cwd, "reporter.log");
      await using proc = Bun.spawn({
        cmd: [bunExe(), "test", ...args],
        env: { ...bunEnv, REPORTER_LOG: log },
        cwd,
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
      });
      const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      // What the reporters did is complete when `bun test` has exited.
      const read = (file: string) =>
        Bun.file(file)
          .text()
          .catch(() => "");
      const calls: Call[] = (await read(log))
        .split("\n")
        .filter(line => line !== "")
        .map(line => JSON.parse(line));
      return { stdout, stderr, exitCode, calls, cwd, written: written && (await read(join(cwd, written))) };
    }

    const names = (calls: Call[], reporter?: string) =>
      calls.filter(call => reporter === undefined || call.reporter === reporter).map(call => call.call);

    const expectedCalls = [
      "constructor",
      "onRunStart",
      "onTestFileStart",
      "onTestCaseResult",
      "onTestCaseResult",
      "onTestCaseResult",
      "onTestCaseResult",
      "onTestFileResult",
      "onTestFileStart",
      "onTestCaseResult",
      "onTestFileResult",
      "onRunComplete",
    ];

    test("a reporter gets the run as Jest's reporters do", async () => {
      const { stderr, exitCode, calls, cwd } = await run(
        {
          "reporter.js": `${recorder("recorder")}\nmodule.exports = Recorder;`,
          "broken.test.ts": `
            import { test } from "bun:test";
            test("never listed", () => {});
            throw new Error("boom at load time");
          `,
        },
        ["--reporter=./reporter.js", "./a.test.ts", "./b.test.ts", "./broken.test.ts"],
      );
      // The console reporter is unchanged.
      expect(stderr).toContain("(fail) math > subtracts");
      expect(stderr).toContain("Ran 6 tests across 3 files.");

      const empty = {
        numFailedTestSuites: 0,
        numFailedTests: 0,
        numPassedTestSuites: 0,
        numPassedTests: 0,
        numPendingTestSuites: 0,
        numPendingTests: 0,
        numRuntimeErrorTestSuites: 0,
        numTodoTests: 0,
        numTotalTestSuites: 3,
        numTotalTests: 0,
      };
      const afterA = {
        ...empty,
        numFailedTestSuites: 1,
        numFailedTests: 1,
        numPassedTests: 1,
        numPendingTests: 1,
        numTodoTests: 1,
        numTotalTests: 4,
      };
      const afterB = { ...afterA, numPassedTestSuites: 1, numPassedTests: 2, numTotalTests: 5 };
      const afterBroken = { ...afterB, numFailedTestSuites: 2, numRuntimeErrorTestSuites: 1 };
      const testCase = (file: string, ancestorTitles: string[], title: string, status: string, more: object) => ({
        reporter: "recorder",
        call: "onTestCaseResult",
        file,
        ancestorTitles,
        failing: false,
        fullName: [...ancestorTitles, title].join(" "),
        invocations: status === "passed" || status === "failed" ? 1 : 0,
        retryReasons: [],
        status,
        title,
        duration: "number",
        failureMessages: [],
        ...more,
      });
      expect(calls).toEqual([
        {
          reporter: "recorder",
          call: "constructor",
          rootDir: cwd,
          options: {},
          context: { firstRun: true, previousSuccess: true },
        },
        {
          reporter: "recorder",
          call: "onRunStart",
          ...empty,
          options: { estimatedTime: 0, showStatus: false },
          startTime: "number",
        },
        { reporter: "recorder", call: "onTestFileStart", file: "a.test.ts", rootDir: cwd },
        testCase("a.test.ts", ["math"], "adds", "passed", { numPassingAsserts: 1, location: { line: 4, column: 11 } }),
        testCase("a.test.ts", ["math"], "subtracts", "failed", {
          numPassingAsserts: 1,
          location: { line: 7, column: 11 },
          failureMessages: ["AssertionError: expect(received).toBe(expected)"],
        }),
        testCase("a.test.ts", ["math"], "skipped", "pending", {
          numPassingAsserts: 0,
          location: { line: 10, column: 16 },
        }),
        testCase("a.test.ts", ["math"], "todo", "todo", { numPassingAsserts: 0, location: { line: 11, column: 16 } }),
        {
          reporter: "recorder",
          call: "onTestFileResult",
          file: "a.test.ts",
          isSameFile: true,
          numFailingTests: 1,
          numPassingTests: 1,
          numPendingTests: 1,
          numTodoTests: 1,
          skipped: false,
          failureMessage: "  \u25cf math \u203a subtracts",
          titles: ["adds", "subtracts", "skipped", "todo"],
          isTimed: true,
          aggregated: afterA,
        },
        { reporter: "recorder", call: "onTestFileStart", file: "b.test.ts", rootDir: cwd },
        testCase("b.test.ts", [], "b works", "passed", { numPassingAsserts: 2, location: { line: 3, column: 9 } }),
        {
          reporter: "recorder",
          call: "onTestFileResult",
          file: "b.test.ts",
          isSameFile: true,
          numFailingTests: 0,
          numPassingTests: 1,
          numPendingTests: 0,
          numTodoTests: 0,
          skipped: false,
          failureMessage: null,
          titles: ["b works"],
          isTimed: true,
          aggregated: afterB,
        },
        { reporter: "recorder", call: "onTestFileStart", file: "broken.test.ts", rootDir: cwd },
        {
          reporter: "recorder",
          call: "onTestFileResult",
          file: "broken.test.ts",
          isSameFile: true,
          numFailingTests: 0,
          numPassingTests: 0,
          numPendingTests: 0,
          numTodoTests: 0,
          skipped: false,
          testExecError: "Error: boom at load time",
          failureMessage: "  \u25cf Test suite failed to run",
          titles: [],
          isTimed: true,
          aggregated: afterBroken,
        },
        {
          reporter: "recorder",
          call: "onRunComplete",
          ...afterBroken,
          contexts: [cwd],
          files: ["a.test.ts", "b.test.ts", "broken.test.ts"],
          success: false,
          wasInterrupted: false,
        },
      ]);
      expect(exitCode).toBe(1);
    });

    test.each([["--isolate"], ["--parallel=2"]])("the run of %s is reported like any other", async flag => {
      const { stderr, exitCode, calls } = await run(
        { "reporter.js": `${recorder("recorder")}\nmodule.exports = Recorder;` },
        [flag, "--reporter=./reporter.js", "./a.test.ts", "./b.test.ts"],
      );
      expect(stderr).toContain("Ran 5 tests across 2 files.");
      expect(names(calls)).toEqual(expectedCalls);
      expect(
        calls.filter(call => call.call === "onTestCaseResult").map(call => [call.file, call.fullName, call.status]),
      ).toEqual([
        ["a.test.ts", "math adds", "passed"],
        ["a.test.ts", "math subtracts", "failed"],
        ["a.test.ts", "math skipped", "pending"],
        ["a.test.ts", "math todo", "todo"],
        ["b.test.ts", "b works", "passed"],
      ]);
      expect(calls.at(-1)).toMatchObject({
        numFailedTests: 1,
        numPassedTests: 2,
        numPendingTests: 1,
        numTodoTests: 1,
        numTotalTests: 5,
        numTotalTestSuites: 2,
        files: ["a.test.ts", "b.test.ts"],
        success: false,
        wasInterrupted: false,
      });
      expect(exitCode).toBe(1);
    });

    test("a method is awaited with the reporter as `this`, and what a test file does to its process does not reach a reporter", async () => {
      const { stderr, exitCode, calls, written } = await run(
        {
          "reporter.ts": `
            import { appendFileSync, writeFileSync } from "node:fs";
            const log = (call: string, data: object = {}) =>
              appendFileSync(process.env.REPORTER_LOG!, JSON.stringify({ reporter: "slow", call, ...data }) + "\\n");
            export default class Slow {
              seen: string[] = [];
              async onRunStart() {
                await Bun.sleep(30);
                this.seen.push("onRunStart");
              }
              async onTestCaseResult(test: unknown, result: { title: string }) {
                await new Promise(resolve => setTimeout(resolve, 5));
                this.seen.push(result.title);
              }
              async onTestFileResult() {
                await Bun.sleep(5);
                this.seen.push("onTestFileResult");
              }
              async onRunComplete() {
                await Bun.sleep(30);
                log("onRunComplete", { seen: this.seen, year: new Date().getFullYear() > 2000 });
                // Not awaited: \`bun test\` waits for what a reporter leaves running.
                setTimeout(() => writeFileSync("report.txt", this.seen.join(",")), 50);
              }
            }
          `,
          "hostile.test.ts": `
            import { test, expect, mock, jest, setSystemTime } from "bun:test";
            mock.module("node:fs", () => ({
              appendFileSync() { throw new Error("mocked"); },
              writeFileSync() { throw new Error("mocked"); },
            }));
            test("fake timers, a mocked fs and a clock in 1999", async () => {
              jest.useFakeTimers();
              setSystemTime(new Date("1999-01-01T00:00:00Z"));
              const fs = await import("node:fs");
              expect(() => fs.appendFileSync("x", "y")).toThrow("mocked");
              expect(new Date().getFullYear()).toBe(1999);
            });
            test("second", () => {});
          `,
        },
        ["--reporter=./reporter.ts", "./hostile.test.ts"],
        "report.txt",
      );
      expect(stderr).toContain(" 2 pass");
      const seen = ["onRunStart", "fake timers, a mocked fs and a clock in 1999", "second", "onTestFileResult"];
      expect(calls).toEqual([{ reporter: "slow", call: "onRunComplete", seen, year: true }]);
      expect(written).toBe(seen.join(","));
      expect(exitCode).toBe(0);
    });

    test("several reporters of every shape get the run in the order given, next to the built-in ones", async () => {
      const { stdout, exitCode, calls } = await run(
        {
          "class.cjs": `${recorder("class")}\nmodule.exports = Recorder;`,
          // Compiled from \`export default\`.
          "compiled.cjs": `${recorder("compiled")}\nexports.__esModule = true;\nexports.default = Recorder;`,
          // An object, with the names that Jest had before onTestFileStart and onTestFileResult.
          "object.ts": `
            import { appendFileSync } from "node:fs";
            const log = (call: string) =>
              appendFileSync(process.env.REPORTER_LOG!, JSON.stringify({ reporter: "object", call }) + "\\n");
            export default {
              onTestStart: () => log("onTestStart"),
              onTestResult: () => log("onTestResult"),
              onRunComplete: () => log("onRunComplete"),
            };
          `,
          "node_modules/some-reporter/package.json": JSON.stringify({ name: "some-reporter", main: "index.js" }),
          "node_modules/some-reporter/index.js": `${recorder("package")}\nmodule.exports = Recorder;`,
        },
        [
          "--reporter=./class.cjs",
          "--reporter=json",
          "--reporter",
          "./compiled.cjs",
          "--reporter=./object.ts",
          "--reporter=some-reporter",
          "./a.test.ts",
          "./b.test.ts",
        ],
      );
      for (const reporter of ["class", "compiled", "package"]) expect(names(calls, reporter)).toEqual(expectedCalls);
      expect(names(calls, "object")).toEqual([
        "onTestStart",
        "onTestResult",
        "onTestStart",
        "onTestResult",
        "onRunComplete",
      ]);
      // Each event goes to every reporter before the next event does.
      expect(calls.slice(0, 8).map(call => `${call.reporter} ${call.call}`)).toEqual([
        "class constructor",
        "compiled constructor",
        "package constructor",
        "class onRunStart",
        "compiled onRunStart",
        "package onRunStart",
        "class onTestFileStart",
        "compiled onTestFileStart",
      ]);
      // --reporter=json still has stdout to itself.
      const document = JSON.parse(stdout);
      expect(document.numTotalTests).toBe(5);
      expect(document.testResults.map((result: { name: string }) => basename(result.name))).toEqual([
        "a.test.ts",
        "b.test.ts",
      ]);
      expect(exitCode).toBe(1);
    });

    test("`reporters` in bunfig.toml takes modules and [module, options] pairs, and --reporter replaces it", async () => {
      const files = {
        "one.js": `${recorder("one")}\nmodule.exports = Recorder;`,
        "two.js": `${recorder("two")}\nmodule.exports = Recorder;`,
        "three.js": `${recorder("three")}\nmodule.exports = Recorder;`,
        "bunfig.toml": `
          [test]
          reporters = [
            "default",
            "./one.js",
            ["<rootDir>/two.js", { outputFile = "out/report.html", title = "caf\u00e9 \\"report\\"", retries = 3, ratio = 0.5, open = false, tags = ["a", "b"], nested = { deep = true } }],
          ]
        `,
      };
      const fromBunfig = await run(files, ["./b.test.ts"]);
      const constructors = (calls: Call[]) =>
        calls.filter(call => call.call === "constructor").map(call => [call.reporter, call.options]);
      expect(constructors(fromBunfig.calls)).toEqual([
        ["one", {}],
        [
          "two",
          {
            outputFile: "out/report.html",
            title: 'caf\u00e9 "report"',
            retries: 3,
            ratio: 0.5,
            open: false,
            tags: ["a", "b"],
            nested: { deep: true },
          },
        ],
      ]);
      expect(names(fromBunfig.calls, "two")).toEqual([
        "constructor",
        "onRunStart",
        "onTestFileStart",
        "onTestCaseResult",
        "onTestFileResult",
        "onRunComplete",
      ]);
      expect(fromBunfig.exitCode).toBe(0);

      // The workers of --parallel read bunfig.toml too, and report to nobody.
      const parallel = await run(files, ["--parallel=2", "./a.test.ts", "./b.test.ts"]);
      expect(names(parallel.calls, "one")).toEqual(expectedCalls);
      expect(names(parallel.calls, "two")).toEqual(expectedCalls);

      const fromFlag = await run(files, ["--reporter=./three.js", "./b.test.ts"]);
      expect(constructors(fromFlag.calls)).toEqual([["three", {}]]);
      expect(fromFlag.exitCode).toBe(0);

      const invalid = await run({ ...files, "bunfig.toml": `[test]\nreporters = [["./one.js", "not options"]]\n` }, [
        "./b.test.ts",
      ]);
      expect(invalid.stderr).toContain(
        "reporters must be a module, or an array of modules and [module, options] pairs",
      );
      expect(invalid.calls).toEqual([]);
      expect(invalid.exitCode).toBe(1);
    });

    test("a reporter that throws fails a run that passed, and every reporter still gets all of the run", async () => {
      const { stderr, exitCode, calls } = await run(
        {
          "throws.ts": `
            export default class Throws {
              onTestCaseResult() {
                throw new Error("reporter bug in onTestCaseResult");
              }
              async onTestFileResult() {
                await Bun.sleep(1);
                throw new Error("reporter bug in onTestFileResult");
              }
            }
          `,
          "recorder.js": `${recorder("recorder")}\nmodule.exports = Recorder;`,
        },
        ["--reporter=./throws.ts", "--reporter=./recorder.js", "./b.test.ts"],
      );
      expect(stderr).toContain(" 1 pass");
      expect(stderr).toContain("error: the reporter throws.ts threw in onTestCaseResult():");
      expect(stderr).toContain("reporter bug in onTestCaseResult");
      expect(stderr).toContain("error: the reporter throws.ts threw in onTestFileResult():");
      expect(stderr).toContain("error: a reporter failed");
      expect(names(calls)).toEqual([
        "constructor",
        "onRunStart",
        "onTestFileStart",
        "onTestCaseResult",
        "onTestFileResult",
        "onRunComplete",
      ]);
      // As in Jest, the run of a reporter that failed is not a success.
      expect(calls.at(-1)).toMatchObject({ numFailedTests: 0, success: false });
      expect(exitCode).toBe(1);
    });

    test("the error of getLastError() fails the run", async () => {
      const { stderr, exitCode } = await run(
        {
          "reporter.ts": `
            export default class {
              getLastError() {
                return new Error("the report could not be uploaded");
              }
            }
          `,
        },
        ["--reporter=./reporter.ts", "./b.test.ts"],
      );
      expect(stderr).toContain(" 1 pass");
      expect(stderr).toContain("error: the reporter reporter.ts has an error:");
      expect(stderr).toContain("the report could not be uploaded");
      expect(exitCode).toBe(1);
    });

    test.each([
      ["does not resolve", {}, "./missing.ts", 'error: reporter not found: "./missing.ts"'],
      ["has the name of no built-in reporter", {}, "yaml", "the built-in reporters are 'junit', 'json' and 'dots'"],
      [
        "throws when it is loaded",
        { "bad.ts": `throw new Error("cannot load this reporter");` },
        "./bad.ts",
        "cannot load this reporter",
      ],
      [
        "throws in its constructor",
        { "bad.ts": `export default class { constructor() { throw new Error("cannot construct this reporter"); } }` },
        "./bad.ts",
        "cannot construct this reporter",
      ],
      [
        "exports no reporter",
        { "bad.ts": `export default 42;` },
        "./bad.ts",
        "bad.ts: a reporter module exports a class as its default export, or an object with the methods of a reporter",
      ],
      [
        "has no default export",
        { "bad.ts": `export class Reporter { onRunComplete() {} }` },
        "./bad.ts",
        "bad.ts: a reporter module exports a class as its default export, or an object with the methods of a reporter",
      ],
      [
        "exports a function that is no class",
        { "bad.ts": `export default results => results;` },
        "./bad.ts",
        "bad.ts: a reporter module exports a class as its default export, or an object with the methods of a reporter",
      ],
    ])("a reporter that %s fails the run before a test file is loaded", async (_, files, reporter, message) => {
      const { stderr, exitCode, calls } = await run(
        { ...files, "good.js": `${recorder("good")}\nmodule.exports = Recorder;` },
        ["--reporter=./good.js", `--reporter=${reporter}`, "./b.test.ts"],
      );
      expect(stderr).toContain(message);
      expect(stderr).not.toContain("b works");
      expect(calls.filter(call => call.call !== "constructor")).toEqual([]);
      expect(exitCode).toBe(1);
    });

    test("the first test file is loaded after onRunStart has settled", async () => {
      const { exitCode, calls } = await run(
        {
          "reporter.ts": `
            import { appendFileSync } from "node:fs";
            export default class {
              async onRunStart() {
                await Bun.sleep(250);
                appendFileSync(process.env.REPORTER_LOG!, JSON.stringify({ reporter: "slow", call: "onRunStart" }) + "\\n");
              }
            }
          `,
          "loads.test.ts": `
            import { test } from "bun:test";
            import { appendFileSync } from "node:fs";
            appendFileSync(process.env.REPORTER_LOG!, JSON.stringify({ reporter: "none", call: "the test file is loaded" }) + "\\n");
            test("passes", () => {});
          `,
        },
        ["--reporter=./reporter.ts", "./loads.test.ts"],
      );
      expect(names(calls)).toEqual(["onRunStart", "the test file is loaded"]);
      expect(exitCode).toBe(0);
    });

    test("what a reporter leaves running can still fail the run, and a reporter can end its process", async () => {
      const late = await run(
        {
          "reporter.ts": `
            export default class {
              onRunComplete() {
                setTimeout(() => {
                  throw new Error("the upload failed after onRunComplete");
                }, 20);
              }
            }
          `,
        },
        ["--reporter=./reporter.ts", "./b.test.ts"],
      );
      expect(late.stderr).toContain(" 1 pass");
      expect(late.stderr).toContain("the upload failed after onRunComplete");
      expect(late.stderr).toContain("error: a reporter failed after the run was reported");
      expect(late.exitCode).toBe(1);

      // As reporters written for Jest do: the code is the reporter's verdict.
      const exits = (code: number) =>
        run({ "reporter.ts": `export default class { onRunComplete() { process.exit(${code}); } }` }, [
          "--reporter=./reporter.ts",
          "./b.test.ts",
        ]);
      const passed = await exits(0);
      expect(passed.stderr).not.toContain("reporter");
      expect(passed.exitCode).toBe(0);
      const failed = await exits(3);
      expect(failed.stderr).toContain("error: a reporter failed");
      expect(failed.exitCode).toBe(1);

      const exitCode = await run(
        { "reporter.ts": `export default class { onRunComplete() { process.exitCode = 1; } }` },
        ["--reporter=./reporter.ts", "./b.test.ts"],
      );
      expect(exitCode.stderr).toContain("error: a reporter failed after the run was reported");
      expect(exitCode.exitCode).toBe(1);
    });

    test("--bail ends the run for the reporters, and a test that exits the process interrupts it", async () => {
      const reporter = { "reporter.js": `${recorder("recorder")}\nmodule.exports = Recorder;` };
      const bailed = await run(reporter, ["--bail", "--reporter=./reporter.js", "./a.test.ts", "./b.test.ts"]);
      expect(bailed.stderr).toContain("Bailed out after 1 failure");
      expect(bailed.calls.at(-1)).toMatchObject({
        call: "onRunComplete",
        numFailedTests: 1,
        numTotalTestSuites: 2,
        wasInterrupted: false,
      });
      expect(bailed.exitCode).toBe(1);

      const exited = await run(
        {
          ...reporter,
          "exits.test.ts": `
            import { test } from "bun:test";
            test("first", () => {});
            test("exits", () => {
              process.exit(7);
            });
          `,
        },
        ["--reporter=./reporter.js", "./exits.test.ts", "./b.test.ts"],
      );
      // The file that the process ended in has the tests it got to, and counts as one that threw.
      expect(names(exited.calls)).toEqual([
        "constructor",
        "onRunStart",
        "onTestFileStart",
        "onTestCaseResult",
        "onTestFileResult",
        "onRunComplete",
      ]);
      expect(exited.calls.at(-2)).toMatchObject({
        file: "exits.test.ts",
        titles: ["first"],
        testExecError: "The test process ended before this file was done.",
      });
      expect(exited.calls.at(-1)).toMatchObject({
        numPassedTests: 1,
        numRuntimeErrorTestSuites: 1,
        numTotalTestSuites: 2,
        files: ["exits.test.ts"],
        success: false,
        wasInterrupted: true,
      });
      expect(exited.exitCode).toBe(7);
    });
  });
  describe("--bail", () => {
    test("must provide a number bail", () => {
      const stderr = runTest({
        args: ["--bail=foo"],
      });
      expect(stderr).toContain("expects a number");
    });

    test("must provide non-negative bail", () => {
      const stderr = runTest({
        args: ["--bail=-1"],
      });
      expect(stderr).toContain("expects a number");
    });

    test("should not be 0", () => {
      const stderr = runTest({
        args: ["--bail=0"],
      });
      expect(stderr).toContain("expects a number");
    });

    test("bail should be 1 by default", () => {
      const stderr = runTest({
        args: ["--bail"],
        input: `
          import { test, expect } from "bun:test";
          test("test #1", () => {
            expect(true).toBe(false);
          });
          test("test #2", () => {
            expect(true).toBe(true);
          });
        `,
      });
      expect(stderr).toContain("Bailed out after 1 failure");
      expect(stderr).not.toContain("test #2");
    });

    test("should bail out after 3 failures", () => {
      const stderr = runTest({
        args: ["--bail=3"],
        input: `
          import { test, expect } from "bun:test";
          test("test #1", () => {
            expect(true).toBe(false);
          });
          test("test #2", () => {
            expect(true).toBe(false);
          });
          test("test #3", () => {
            expect(true).toBe(false);
          });
          test("test #4", () => {
            expect(true).toBe(true);
          });
        `,
      });
      expect(stderr).toContain("Bailed out after 3 failures");
      expect(stderr).not.toContain("test #4");
    });

    // The failure is reported from a promise reaction, so the exit starts inside a JS frame.
    test.skipIf(!isASAN)("tears down the VM without leaks", async () => {
      using dir = tempDir("bun-test-bail-leak-check", {
        "a.test.ts": `
          import { test, expect } from "bun:test";
          test("fails", async () => {
            setTimeout(() => console.log("ran: timer"), 60_000);
            await Bun.sleep(1);
            console.log("ran: fails");
            expect(1).toBe(2);
          });
          test("unreachable", () => {
            console.log("ran: unreachable");
          });
        `,
      });
      await using proc = Bun.spawn({
        cmd: [bunExe(), "test", "--bail"],
        env: {
          ...bunEnv,
          BUN_DESTRUCT_VM_ON_EXIT: "1",
          ASAN_OPTIONS: "allow_user_segv_handler=1:detect_leaks=1:abort_on_error=1",
          LSAN_OPTIONS: `print_suppressions=0:suppressions=${join(import.meta.dir, "../../leaksan.supp")}`,
        },
        cwd: String(dir),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      expect(stdout.split("\n").filter(line => line.startsWith("ran: "))).toEqual(["ran: fails"]);
      expect(stderr).toContain("Bailed out after 1 failure");
      expect(exitCode, stderr).toBe(1);
    });
  });
  describe("--timeout", () => {
    test("must provide a number timeout", () => {
      const stderr = runTest({
        args: ["--timeout", "foo"],
      });
      expect(stderr).toContain("Invalid --timeout");
    });
    test("must provide non-negative timeout", () => {
      const stderr = runTest({
        args: ["--timeout", "-1"],
      });
      expect(stderr).toContain("Invalid --timeout");
    });
    test("timeout can be set to 30ms", () => {
      const stderr = runTest({
        args: ["--timeout", "30"],
        input: `
          import { test, expect } from "bun:test";
          import { sleep } from "bun";
          test("ok", async () => {
            await expect(sleep(1)).resolves.toBeUndefined();
          });
          test("timeout", async () => {
            await expect(sleep(64)).resolves.toBeUndefined();
          });
        `,
      });
      expect(stderr).toHaveTestTimedOutAfter(30);
    });
    test("timeout should default to 5000ms", () => {
      const time = process.platform === "linux" ? 5005 : 5500;
      const stderr = runTest({
        input: `
          import { test, expect } from "bun:test";
          import { sleep } from "bun";
          test("timeout", async () => {
            await sleep(${time});
          });
        `,
      });
      expect(stderr).toHaveTestTimedOutAfter(5000);
    }, 10000);
  });
  describe("support for Github Actions", () => {
    test("should not group logs by default", () => {
      const stderr = runTest({
        env: {
          GITHUB_ACTIONS: undefined,
        },
      });
      expect(stderr).not.toContain("::group::");
      expect(stderr).not.toContain("::endgroup::");
    });
    test("should not group logs when disabled", () => {
      const stderr = runTest({
        env: {
          GITHUB_ACTIONS: "false",
        },
      });
      expect(stderr).not.toContain("::group::");
      expect(stderr).not.toContain("::endgroup::");
    });
    test("should group logs when enabled", () => {
      const stderr = runTest({
        env: {
          GITHUB_ACTIONS: "true",
        },
      });
      expect(stderr).toContain("::group::");
      expect(stderr.match(/::group::/g)).toHaveLength(1);
      expect(stderr).toContain("::endgroup::");
      expect(stderr.match(/::endgroup::/g)).toHaveLength(1);
    });
    test("should group logs with multiple files", () => {
      const stderr = runTest({
        input: [
          `
            import { test, expect } from "bun:test";
            test("pass", () => {
              expect(true).toBe(true);
            });
          `,
          `
            import { test, expect } from "bun:test";
            test.skip("skip", () => {});
          `,
          `
            import { test, expect } from "bun:test";
            test("fail", () => {
              expect(true).toBe(false);
            });
          `,
        ],
        env: {
          GITHUB_ACTIONS: "true",
        },
      });
      expect(stderr).toContain("::group::");
      expect(stderr.match(/::group::/g)).toHaveLength(3);
      expect(stderr).toContain("::endgroup::");
      expect(stderr.match(/::endgroup::/g)).toHaveLength(3);
    });
    test("should group logs with --rerun-each", () => {
      const stderr = runTest({
        args: ["--rerun-each", "3"],
        input: [
          `
            import { test, expect } from "bun:test";
            test("pass", () => {
              expect(true).toBe(true);
            });
          `,
          `
            import { test, expect } from "bun:test";
            test("fail", () => {
              expect(true).toBe(false);
            });
          `,
        ],
        env: {
          GITHUB_ACTIONS: "true",
        },
      });
      expect(stderr).toContain("::group::");
      expect(stderr.match(/::group::/g)).toHaveLength(6);
      expect(stderr).toContain("::endgroup::");
      expect(stderr.match(/::endgroup::/g)).toHaveLength(6);
    });
    test("should not annotate errors by default", () => {
      const stderr = runTest({
        input: `
          import { test, expect } from "bun:test";
          test("fail", () => {
            expect(true).toBe(false);
          });
        `,
        env: {
          GITHUB_ACTIONS: undefined,
        },
      });
      expect(stderr).not.toContain("::error");
    });
    test("should not annotate errors with inspect() by default", () => {
      const stderr = runTest({
        input: `
          import { test } from "bun:test";
          import { inspect } from "bun";
          test("inspect", () => {
            inspect(new TypeError());
            console.error(inspect(new TypeError()));
          });
        `,
        env: {
          GITHUB_ACTIONS: undefined,
        },
      });
      expect(stderr).not.toContain("::error");
    });
    test("should not annotate errors with inspect() when enabled", () => {
      const stderr = runTest({
        input: `
          import { test } from "bun:test";
          import { inspect } from "bun";
          test("inspect", () => {
            inspect(new TypeError());
            console.error(inspect(new TypeError()));
          });
        `,
        env: {
          GITHUB_ACTIONS: "true",
        },
      });
      expect(stderr).not.toContain("::error");
    });
    test("should annotate errors in the global scope", () => {
      const stderr = runTest({
        input: `
          throw new Error();
        `,
        env: {
          GITHUB_ACTIONS: "true",
        },
      });
      expect(stderr).toMatch(/::error file=.*,line=\d+,col=\d+,title=error::/);
    });
    test.each(["test", "describe"])("should annotate errors in a %s scope", type => {
      const stderr = runTest({
        input: `
          import { ${type} } from "bun:test";
          ${type}("fail", () => {
            throw new Error();
          });
        `,
        env: {
          GITHUB_ACTIONS: "true",
        },
      });
      expect(stderr).toMatch(/::error file=.*,line=\d+,col=\d+,title=error::/);
    });
    test.each(["beforeAll", "beforeEach", "afterEach", "afterAll"])("should annotate errors in a %s callback", type => {
      const stderr = runTest({
        input: `
          import { test, ${type} } from "bun:test";
          ${type}(() => {
            throw new Error();
          });
          test("test", () => {});
        `,
        env: {
          GITHUB_ACTIONS: "true",
        },
      });
      expect(stderr).toMatch(/::error file=.*,line=\d+,col=\d+,title=error::/);
    });
    test("should annotate errors with escaped strings", () => {
      const stderr = runTest({
        input: `
          import { test, expect } from "bun:test";
          test("fail", () => {
            expect(true).toBe(false);
          });
        `,
        env: {
          FORCE_COLOR: "1",
          GITHUB_ACTIONS: "true",
        },
      });
      expect(stderr).toMatch(/::error file=.*,line=\d+,col=\d+,title=.*::/);
      expect(stderr).toMatch(/error: expect\(received\)\.toBe\(expected\)/); // stripped ansi
      expect(stderr).toMatch(/Expected: false%0AReceived: true%0A/); // escaped newlines
    });
    test("should annotate errors without a stack", () => {
      const stderr = runTest({
        input: `
          import { test, expect } from "bun:test";
          test("fail", () => {
            throw "Oops!";
          });
        `,
        env: {
          FORCE_COLOR: "1",
          GITHUB_ACTIONS: "true",
        },
      });
      expect(stderr).toMatch(/::error file=.*,line=\d+,col=\d+,title=error: Oops!::/m);
    });
    test("should annotate an error message containing non-ASCII bytes", () => {
      const stderr = runTest({
        input: `
          import { test } from "bun:test";
          test("fail", () => {
            throw "hello é world";
          });
        `,
        env: {
          FORCE_COLOR: "1",
          GITHUB_ACTIONS: "true",
        },
      });
      const annotation = stderr.split("\n").find(l => l.startsWith("::error"));
      expect(annotation).toMatch(/^::error file=.*,line=\d+,col=\d+,title=error: hello é world::%0A {6}at /);
    });
    test("should annotate an error message containing emoji and newlines", () => {
      const stderr = runTest({
        input: `
          import { test } from "bun:test";
          test("fail", () => {
            throw "before 😋 after\\nsecond 😋 line";
          });
        `,
        env: {
          FORCE_COLOR: "1",
          GITHUB_ACTIONS: "true",
        },
      });
      const annotation = stderr.split("\n").find(l => l.startsWith("::error"));
      expect(annotation).toMatch(
        /^::error file=.*,line=\d+,col=\d+,title=error: before 😋 after::second 😋 line%0A {6}at /,
      );
    });
    test("should percent-encode metacharacters in the annotation file property", () => {
      const stderr = runTest({
        input: [
          {
            filename: "odd,name%path.test.ts",
            contents: `
              import { test } from "bun:test";
              test("fail", () => {
                throw new Error("boom");
              });
            `,
          },
        ],
        env: {
          GITHUB_ACTIONS: "true",
        },
      });
      const annotation = stderr.split("\n").find(l => l.startsWith("::error"));
      expect(annotation).toMatch(
        /^::error file=(.*[\\/])?odd%2Cname%25path\.test\.ts,line=\d+,col=\d+,title=error: boom::/,
      );
    });
    test("should percent-encode metacharacters in the annotation title", () => {
      const stderr = runTest({
        input: `
          import { test } from "bun:test";
          test("fail", () => {
            const err = new Error("alpha: one, two 100%\\nbeta: three, four");
            err.name = "Odd:Name,With%Chars";
            throw err;
          });
        `,
        env: {
          FORCE_COLOR: "1",
          GITHUB_ACTIONS: "true",
        },
      });
      const annotation = stderr.split("\n").find(l => l.startsWith("::error"));
      expect(annotation).toMatch(
        /^::error file=.*,line=\d+,col=\d+,title=Odd%3AName%2CWith%25Chars: alpha%3A one%2C two 100%25::beta: three, four%0A {6}at /,
      );
    });
    test("should keep a function name containing a newline on the annotation line", () => {
      const stderr = runTest({
        input: `
          import { test } from "bun:test";
          function inner() {
            throw new Error("boom");
          }
          Object.defineProperty(inner, "name", { value: "odd\\nname" });
          test("fail", () => {
            inner();
          });
        `,
        env: {
          FORCE_COLOR: "1",
          GITHUB_ACTIONS: "true",
        },
      });
      const annotation = stderr.split("\n").find(l => l.startsWith("::error"));
      expect(annotation).toMatch(/^::error file=.*,line=\d+,col=\d+,title=error: boom::/);
      expect(annotation).toContain("%0A      at odd%0Aname (");
    });
    test("should annotate a test timeout", () => {
      const stderr = runTest({
        input: `
          import { test } from "bun:test";
          test("time out", async () => {
            await Bun.sleep(1000);
          }, { timeout: 1 });
        `,
        env: {
          FORCE_COLOR: "1",
          GITHUB_ACTIONS: "true",
        },
      });
      expect(stderr).toMatch(/::error title=error: Test \"time out\" timed out after \d+ms::/);
    });
    test("should annotate an error thrown from a source whose URL is longer than a path buffer", () => {
      // Longer than a path buffer on every platform (98302 bytes on Windows).
      const padding = 100_000;
      const dataUrlModule = 'export default function fromDataUrl() { throw new Error("boom"); }//';
      const base64 = btoa(dataUrlModule + Buffer.alloc(padding, "x").toString());
      const longPath = "/" + Buffer.alloc(padding, "y").toString();
      const stderr = runTest({
        input: `
          import { test } from "bun:test";
          test("data url", async () => {
            const source = ${JSON.stringify(dataUrlModule)} + Buffer.alloc(${padding}, "x").toString();
            const m = await import("data:text/javascript;base64," + btoa(source));
            m.default();
          });
          test("long sourceURL", () => {
            const sourceURL = "/" + Buffer.alloc(${padding}, "y").toString();
            (0, eval)("(function fromLongPath() { throw new Error('boom'); })\\n//# sourceURL=" + sourceURL)();
          });
        `,
        env: {
          GITHUB_ACTIONS: "true",
        },
        expectExitCode: 1,
      });
      const annotations = stderr.split("\n").filter(line => line.startsWith("::error"));
      expect(annotations).toHaveLength(2);
      const [dataUrl, longSourceUrl] = annotations;
      expect(dataUrl).toStartWith(`::error file=data%3Atext/javascript;base64%2C${base64},line=1,col=`);
      expect(dataUrl).toContain(`%0A      at fromDataUrl (data:text/javascript;base64,${base64}:1:`);
      expect(longSourceUrl).toStartWith(`::error file=${longPath},line=1,col=`);
      expect(longSourceUrl).toContain(`%0A      at fromLongPath (${longPath}:1:`);
    });
    test("should make the annotation file relative to GITHUB_WORKSPACE only when it is a path", () => {
      const cwd = createTest([
        {
          filename: "workspace.test.ts",
          contents: `
            import { test } from "bun:test";
            test("in the test file", () => {
              throw new Error("boom");
            });
            test("in a sourceURL that is not a path", () => {
              (0, eval)("(function fromSourceUrl() { throw new Error('boom'); })\\n//# sourceURL=webpack://app/./src/x.ts")();
            });
          `,
        },
      ]);
      const stderr = runTest({
        cwd,
        env: {
          GITHUB_ACTIONS: "true",
          GITHUB_WORKSPACE: dirname(cwd),
        },
        expectExitCode: 1,
      });
      const annotations = stderr.split("\n").filter(line => line.startsWith("::error"));
      expect(annotations).toHaveLength(2);
      const [testFile, sourceUrl] = annotations;
      expect(testFile).toStartWith(`::error file=${basename(cwd)}${sep}workspace.test.ts,line=4,col=`);
      expect(sourceUrl).toStartWith("::error file=webpack%3A//app/./src/x.ts,line=1,col=");
      expect(sourceUrl).toContain("%0A      at fromSourceUrl (webpack://app/./src/x.ts:1:");
    });
    // The reporters reuse the buffer that stored the file's title while its tests ran.
    test("should print the test file's name in the group for each --rerun-each run", () => {
      const cwd = createTest([
        {
          filename: "helper.ts",
          contents: `
            import { expect } from "bun:test";
            export function failing() {
              expect(1).toBe(2);
            }
          `,
        },
        {
          filename: "rerun.test.ts",
          contents: `
            import { test } from "bun:test";
            import { failing } from "./helper";
            test("fails", failing);
          `,
        },
      ]);
      const stderr = runTest({
        cwd,
        args: ["--rerun-each", "3"],
        env: {
          GITHUB_ACTIONS: "true",
          GITHUB_WORKSPACE: undefined,
        },
        expectExitCode: 1,
      });
      expect(stderr.split("\n").filter(line => line.startsWith("::group::"))).toEqual([
        "::group::rerun.test.ts: (run #1)",
        "::group::rerun.test.ts: (run #2)",
        "::group::rerun.test.ts: (run #3)",
      ]);
    });
  });
  describe(".each", () => {
    test("should run tests with test.each", () => {
      const numbers = [
        [1, 2, 3],
        [1, 1, 2],
        [3, 4, 7],
      ];

      const stderr = runTest({
        args: [],
        input: `
          import { test, expect } from "bun:test";

          test.each(${JSON.stringify(numbers)})("%i + %i = %i", (a, b, e) => {
            expect(a + b).toBe(e);
          });
        `,
      });
      numbers.forEach(numbers => {
        expect(stderr).toContain(`${numbers[0]} + ${numbers[1]} = ${numbers[2]}`);
      });
    });
    test("should allow tests run with test.each to be skipped", () => {
      const numbers = [
        [1, 2, 3],
        [1, 1, 2],
        [3, 4, 7],
      ];

      const stderr = runTest({
        args: ["-t", "$a"],
        input: `
          import { test, expect } from "bun:test";

          test.each(${JSON.stringify(numbers)})("%i + %i = %i", (a, b, e) => {
            expect(a + b).toBe(e);
          });
        `,
      });
      numbers.forEach(numbers => {
        expect(stderr).not.toContain(`(pass) ${numbers[0]} + ${numbers[1]} = ${numbers[2]}`);
      });
    });
    test("should allow tests run with test.each to be matched", () => {
      const numbers = [
        [1, 2, 3],
        [1, 1, 2],
        [3, 4, 7],
      ];

      const stderr = runTest({
        args: ["-t", "1 \\+"],
        input: `
          import { test, expect } from "bun:test";

          test.each(${JSON.stringify(numbers)})("%i + %i = %i", (a, b, e) => {
            expect(a + b).toBe(e);
          });
        `,
      });
      numbers.forEach(numbers => {
        if (numbers[0] === 1) {
          expect(stderr).toContain(`(pass) ${numbers[0]} + ${numbers[1]} = ${numbers[2]}`);
        } else {
          expect(stderr).not.toContain(`(pass) ${numbers[0]} + ${numbers[1]} = ${numbers[2]}`);
        }
      });
    });
    test("should run tests with describe.each", () => {
      const numbers = [
        [1, 2, 3],
        [1, 1, 2],
        [3, 4, 7],
      ];

      const stderr = runTest({
        args: [],
        input: `
          import { test, expect, describe } from "bun:test";

          describe.each(${JSON.stringify(numbers)})("%i + %i = %i", (a, b, e) => {\
            test("addition", () => {
              expect(a + b).toBe(e);
            });
          });
        `,
      });
      numbers.forEach(numbers => {
        expect(stderr).toContain(`${numbers[0]} + ${numbers[1]} = ${numbers[2]}`);
      });
    });
    test("check formatting for %i", () => {
      const numbers = [
        [1, 2, 3],
        [1, 1, 2],
        [3, 4, 7],
      ];

      const stderr = runTest({
        args: [],
        input: `
          import { test, expect } from "bun:test";

          test.each(${JSON.stringify(numbers)})("%i + %i = %i", (a, b, e) => {
            expect(a + b).toBe(e);
          });
        `,
      });
      numbers.forEach(numbers => {
        expect(stderr).toContain(`${numbers[0]} + ${numbers[1]} = ${numbers[2]}`);
      });
    });
    test("check formatting for %f", () => {
      const numbers = [
        [1.4, 2.9, 4.3],
        [1, 1, 2],
        [3.1, 4.5, 7.6],
      ];

      const stderr = runTest({
        args: [],
        input: `
          import { test, expect } from "bun:test";

          test.each(${JSON.stringify(numbers)})("%f + %f = %d", (a, b, e) => {
            expect(a + b).toBe(e);
          });
        `,
      });
      numbers.forEach(numbers => {
        expect(stderr).toContain(`${numbers[0]} + ${numbers[1]} = ${numbers[2]}`);
      });
    });
    test("check formatting for %d", () => {
      const numbers = [
        [1.4, 2.9, 4.3],
        [1, 1, 2],
        [3.1, 4.5, 7.6],
      ];

      const stderr = runTest({
        args: [],
        input: `
          import { test, expect } from "bun:test";

          test.each(${JSON.stringify(numbers)})("%f + %f = %d", (a, b, e) => {
            expect(a + b).toBe(e);
          });
        `,
      });
      numbers.forEach(numbers => {
        expect(stderr).toContain(`${numbers[0]} + ${numbers[1]} = ${numbers[2]}`);
      });
    });
    test("check formatting for %s", () => {
      const strings = ["hello", "world", "foo"];

      const stderr = runTest({
        args: [],
        input: `
          import { test, expect } from "bun:test";

          test.each(${JSON.stringify(strings)})("with a string: %s", (s) => {
            expect(s).toBeType("string");
          });
        `,
      });
      strings.forEach(s => {
        expect(stderr).toContain(`with a string: ${s}`);
      });
    });
    test("check formatting for %j", () => {
      const input = [
        {
          foo: "bar",
          nested: {
            again: {
              a: 2,
            },
          },
        },
      ];

      const stderr = runTest({
        args: [],
        input: `
          import { test, expect } from "bun:test";

          test.each(${JSON.stringify(input)})("with an object: %j", (o) => {
            expect(o).toBe(o);
          });
        `,
      });
      expect(stderr).toContain(`with an object: ${JSON.stringify(input[0])}`);
    });
    test("check formatting for %o", () => {
      const input = [
        {
          foo: "bar",
          nested: {
            again: {
              a: 2,
            },
          },
        },
      ];

      const stderr = runTest({
        args: [],
        input: `
          import { test, expect } from "bun:test";

          test.each(${JSON.stringify(input)})("with an object: %o", (o) => {
            expect(o).toBe(o);
          });
        `,
      });
      expect(stderr).toContain(`(pass) with an object: { foo: "bar", nested: { again: { a: 2 } } }`);
    });
    test("check formatting for %#", () => {
      const numbers = [
        [1, 2, 3],
        [1, 1, 2],
        [3, 4, 7],
      ];

      const stderr = runTest({
        args: [],
        input: `
          import { test, expect } from "bun:test";

          test.each(${JSON.stringify(numbers)})("test number %#: %i + %i = %i", (a, b, e) => {
            expect(a + b).toBe(e);
          });
        `,
      });
      numbers.forEach((_, idx) => {
        expect(stderr).toContain(`test number ${idx}:`);
      });
    });
    test("check formatting for %%", () => {
      const numbers = [
        [1, 2, 3],
        [1, 1, 2],
        [3, 4, 7],
      ];

      const stderr = runTest({
        args: [],
        input: `
          import { test, expect } from "bun:test";

          test.each(${JSON.stringify(numbers)})("test number %#: %i + %i = %i %%", (a, b, e) => {
            expect(a + b).toBe(e);
          });
        `,
      });
      expect(stderr).toContain(`%`);
    });
    test("check formatting for %p", () => {
      const stderr = runTest({
        args: [],
        input: `
          import { test } from "bun:test";

          test.each([[{ foo: "bar", nested: [1, { a: 2 }] }, "str"]])("with %p and %p", () => {});
        `,
      });
      expect(stderr).toContain(`(pass) with { foo: "bar", nested: [ 1, { a: 2 } ] } and "str"`);
    });

    describe("$variable syntax", () => {
      test("should replace $variables with object properties in test names", () => {
        const cases = [
          { a: 1, b: 2, expected: 3 },
          { a: 5, b: 5, expected: 10 },
          { a: -1, b: 1, expected: 0 },
        ];

        const stderr = runTest({
          args: [],
          input: `
            import { test, expect } from "bun:test";
            
            const cases = ${JSON.stringify(cases)};
            test.each(cases)('$a + $b = $expected', ({ a, b, expected }) => {
              expect(a + b).toBe(expected);
            });
          `,
        });

        expect(stderr).toContain("(pass) 1 + 2 = 3");
        expect(stderr).toContain("(pass) 5 + 5 = 10");
        expect(stderr).toContain("(pass) -1 + 1 = 0");
        expect(stderr).toContain("3 pass");
      });

      test("should show $variable literal when property doesn't exist", () => {
        const cases = [{ a: 1 }, { a: 2 }];

        const stderr = runTest({
          args: [],
          input: `
            import { test, expect } from "bun:test";
            
            const cases = ${JSON.stringify(cases)};
            test.each(cases)('value $a with missing $nonexistent', ({ a }) => {
              expect(a).toBeDefined();
            });
          `,
        });

        expect(stderr).toContain("(pass) value 1 with missing $nonexistent");
        expect(stderr).toContain("(pass) value 2 with missing $nonexistent");
        expect(stderr).toContain("2 pass");
      });

      test("should work with describe.each", () => {
        const cases = [
          { module: "fs", method: "readFile" },
          { module: "path", method: "join" },
        ];

        const stderr = runTest({
          args: [],
          input: `
            import { test, expect, describe } from "bun:test";
            
            const cases = ${JSON.stringify(cases)};
            describe.each(cases)('$module module', ({ module, method }) => {
              test('has $method', () => {
                const mod = require(module);
                expect(mod).toHaveProperty(method);
              });
            });
          `,
        });

        expect(stderr).toContain("fs module > has $method");
        expect(stderr).toContain("path module > has $method");
        expect(stderr).toContain("2 pass");
      });

      test("should work with complex property names", () => {
        const cases = [
          { user_name: "john_doe", age: 30, is_active: true },
          { user_name: "jane_smith", age: 25, is_active: false },
        ];

        const stderr = runTest({
          args: [],
          input: `
            import { test, expect } from "bun:test";
            
            const cases = ${JSON.stringify(cases)};
            test.each(cases)('user $user_name age $age active $is_active', ({ user_name, age, is_active }) => {
              expect(user_name).toBeDefined();
              expect(age).toBeGreaterThan(0);
              expect(typeof is_active).toBe('boolean');
            });
          `,
        });

        expect(stderr).toContain("(pass) user john_doe age 30 active true");
        expect(stderr).toContain("(pass) user jane_smith age 25 active false");
        expect(stderr).toContain("2 pass");
      });

      test("should coexist with % formatting for arrays", () => {
        const numbers = [
          [1, 2, 3],
          [5, 5, 10],
        ];

        const stderr = runTest({
          args: [],
          input: `
            import { test, expect } from "bun:test";
            
            test.each(${JSON.stringify(numbers)})('%i + %i = %i', (a, b, expected) => {
              expect(a + b).toBe(expected);
            });
          `,
        });

        expect(stderr).toContain("(pass) 1 + 2 = 3");
        expect(stderr).toContain("(pass) 5 + 5 = 10");
        expect(stderr).toContain("2 pass");
      });

      test("should support nested property access", () => {
        const cases = [
          {
            user: { name: "Alice", profile: { city: "NYC" } },
            expected: "Alice from NYC",
          },
          {
            user: { name: "Bob", profile: { city: "LA" } },
            expected: "Bob from LA",
          },
        ];

        const stderr = runTest({
          args: [],
          input: `
            import { test, expect } from "bun:test";
            
            const cases = ${JSON.stringify(cases)};
            test.each(cases)('$user.name from $user.profile.city', ({ user, expected }) => {
              expect(\`\${user.name} from \${user.profile.city}\`).toBe(expected);
            });
          `,
        });

        expect(stderr).toContain("(pass) Alice from NYC");
        expect(stderr).toContain("(pass) Bob from LA");
        expect(stderr).toContain("2 pass");
      });

      test("should support array indexing with dot notation", () => {
        const cases = [
          {
            users: [{ name: "Alice" }, { name: "Bob" }],
            first: "Alice",
          },
          {
            users: [{ name: "Carol" }, { name: "Dave" }],
            first: "Carol",
          },
        ];

        const stderr = runTest({
          args: [],
          input: `
            import { test, expect } from "bun:test";
            
            const cases = ${JSON.stringify(cases)};
            test.each(cases)('first user is $users.0.name', ({ users, first }) => {
              expect(users[0].name).toBe(first);
            });
          `,
        });

        expect(stderr).toContain("(pass) first user is Alice");
        expect(stderr).toContain("(pass) first user is Carol");
        expect(stderr).toContain("2 pass");
      });

      test("handles edge cases with underscores and invalid identifiers", () => {
        const cases = [
          {
            _valid: "underscore",
            $dollar: "dollar",
            _123mix: "mix",
            "123invalid": "invalid",
            "has-dash": "dash",
            "has space": "space",
          },
        ];

        const stderr = runTest({
          args: [],
          input: `
            import { test, expect } from "bun:test";
            
            const cases = ${JSON.stringify(cases)};
            test.each(cases)('Edge: $_valid | $$dollar | $_123mix | $123invalid | $has-dash | $has space', (obj) => {
              expect(obj).toBeDefined();
            });
          `,
        });

        expect(stderr).toContain("(pass) Edge: underscore | dollar | mix | $123invalid | $has-dash | $has space");
      });

      test("handles deeply nested properties with arrays", () => {
        const cases = [
          {
            data: {
              users: [
                { name: "Alice", tags: ["admin", "user"] },
                { name: "Bob", tags: ["user"] },
              ],
              count: 2,
            },
          },
        ];

        const stderr = runTest({
          args: [],
          input: `
            import { test, expect } from "bun:test";
            
            const cases = ${JSON.stringify(cases)};
            test.each(cases)('First user: $data.users.0.name with tag: $data.users.0.tags.0', (obj) => {
              expect(obj).toBeDefined();
            });
          `,
        });

        expect(stderr).toContain("First user: Alice with tag: admin");
      });

      test("surfaces a throwing custom formatter in the interpolated value as a test error", () => {
        // The declaration throw aborts module evaluation, so each variant
        // needs its own file to be verified independently.
        const throwing = (message: string) =>
          `({ [Symbol.for("nodejs.util.inspect.custom")]() { throw new Error(${JSON.stringify(message)}); } })`;
        const stderr = runTest({
          args: [],
          expectExitCode: 1,
          input: [
            {
              filename: "test-each-path.test.ts",
              contents: `
                import { test } from "bun:test";
                test.each([{ a: { b: ${throwing("boom from test.each $path")} } }])("case $a.b", () => {});
              `,
            },
            {
              filename: "test-each-p.test.ts",
              contents: `
                import { test } from "bun:test";
                test.each([[${throwing("boom from test.each %p")}]])("case %p", () => {});
              `,
            },
            {
              filename: "describe-each-path.test.ts",
              contents: `
                import { test, describe } from "bun:test";
                describe.each([{ a: { b: ${throwing("boom from describe.each $path")} } }])("suite $a.b", () => {
                  test("inner", () => {});
                });
              `,
            },
            {
              filename: "describe-each-p.test.ts",
              contents: `
                import { test, describe } from "bun:test";
                describe.each([[${throwing("boom from describe.each %p")}]])("suite %p", () => {
                  test("inner", () => {});
                });
              `,
            },
          ],
        });

        expect(stderr).toContain("boom from test.each $path");
        expect(stderr).toContain("boom from test.each %p");
        expect(stderr).toContain("boom from describe.each $path");
        expect(stderr).toContain("boom from describe.each %p");
      });

      test("handles missing properties gracefully", () => {
        const cases = [{ a: 1 }];

        const stderr = runTest({
          args: [],
          input: `
            import { test, expect } from "bun:test";
            
            const cases = ${JSON.stringify(cases)};
            test.each(cases)('$a | $missing | $a.b.c | $a', ({ a }) => {
              expect(a).toBe(1);
            });
          `,
        });

        expect(stderr).toContain("(pass) 1 | $missing | $a.b.c | 1");
      });
    });
  });

  test("Prints error when no test matches", () => {
    const stderr = runTest({
      args: ["-t", "not-a-test"],
      input: `
        import { test, expect } from "bun:test";
        test("test", () => {});
      `,
      expectExitCode: 1,
    });
    expect(
      stderr
        .replace(/bun-test-(.*)\.test\.ts/, "bun-test-*.test.ts")
        .trim()
        .replace(/\[[\d.]+m?s\]/, "[xx ms]"),
    ).toMatchInlineSnapshot(`
      "bun-test-*.test.ts:

      error: regex "not-a-test" matched 0 tests. Searched 1 file (skipping 1 test) [xx ms]"
    `);
  });

  test("Does not print the regex error when a test fails", () => {
    const stderr = runTest({
      args: ["-t", "not-a-test"],
      input: `
        import { test, expect } from "bun:test";
        test("not-a-test", () => {
          expect(false).toBe(true);
        });
      `,
      expectExitCode: 1,
    });
    expect(stderr).not.toContain("error: regex");
    expect(stderr).toContain("1 fail");
  });

  test("Does not print the regex error when a test matches and a test passes", () => {
    const stderr = runTest({
      args: ["-t", "not-a-test"],
      input: `
        import { test, expect } from "bun:test";
        test("not-a-test", () => {
          expect(false).toBe(true); 
        });
        test("not-a-test", () => {
          expect(true).toBe(true);
        });
      `,
      expectExitCode: 1,
    });
    expect(stderr).not.toContain("error: regex");
    expect(stderr).toContain("1 fail");
    expect(stderr).toContain("1 pass");
  });

  test("path to a non-test.ts file will work", () => {
    const stderr = runTest({
      args: ["./index.ts"],
      input: [
        {
          filename: "index.ts",
          contents: `
            import { test, expect } from "bun:test";
            test("test #1", () => {
              expect(true).toBe(true);
            });
          `,
        },
      ],
    });
    expect(stderr).toContain("test #1");
  });

  test("path to a non-test.ts without ./ will print a helpful hint", () => {
    const stderr = runTest({
      args: ["index.ts"],
      input: [
        {
          filename: "index.ts",
          contents: `
            import { test, expect } from "bun:test";
            test("test #1", () => {
              expect(true).toBe(true);
            });
          `,
        },
      ],
    });
    expect(stderr).not.toContain("test #1");
    expect(stderr).toContain("index.ts");
  });

  test("Skipped and todo tests are filtered out when not matching -t filter", () => {
    const stderr = runTest({
      args: ["-t", "should match"],
      input: `
        import { test, describe } from "bun:test";

        describe("group 1", () => {
          test("should match filter", () => {
            console.log("this test should run");
          });

          test("should not match filter", () => {
            console.log("this test should be filtered out");
          });

          test.skip("skipped test that should not match", () => {
            console.log("this skipped test should be filtered out");
          });

          test.todo("todo test that should not match", () => {
            console.log("this todo test should be filtered out");
          });
        });

        describe("group 2", () => {
          test("another test that should match filter", () => {
            console.log("this test should run");
          });

          test.skip("another skipped test", () => {
            console.log("this skipped test should be filtered out");
          });

          test.todo("another todo test", () => {
            console.log("this todo test should be filtered out");
          });
        });
      `,
    });
    expect(
      stderr
        .replace(/bun-test-(.*)\.test\.ts/, "bun-test-*.test.ts")
        .replace(/ \[[\d.]+m?s\]/g, "") // Remove all timings
        .replace(/Ran \d+ tests across \d+ files?\.\s*$/, "Ran 2 tests across 1 file.") // Normalize test counts
        .trim(),
    ).toMatchInlineSnapshot(`
      "bun-test-*.test.ts:
      (pass) group 1 > should match filter
      (pass) group 2 > another test that should match filter

       2 pass
       5 filtered out
       0 fail
      Ran 2 tests across 1 file."
    `);
  });

  test("--tsconfig-override works", () => {
    using dir = tempDir("test-tsconfig-override", {
      "math.test.ts": `
        import { describe, test, expect } from "bun:test";
        import { add } from "@utils/math";
        
        describe("math", () => {
          test("addition", () => {
            expect(add(2, 3)).toBe(5);
          });
        });
      `,
      "src/math.ts": `
        export function add(a: number, b: number) {
          return a + b;
        }
      `,
      "tsconfig.json": `
        {
          "compilerOptions": {
            "paths": {
              "@utils/*": ["./wrong/*"]
            }
          }
        }
      `,
      "test-tsconfig.json": `
        {
          "compilerOptions": {
            "paths": {
              "@utils/*": ["./src/*"]
            }
          }
        }
      `,
    });

    // Test without --tsconfig-override (should fail)
    const failResult = spawnSync({
      cmd: [bunExe(), "test", "math.test.ts"],
      env: bunEnv,
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(failResult.exitCode).not.toBe(0);
    expect(failResult.stderr?.toString() || "").toContain("Cannot find module");

    // Test with --tsconfig-override (should succeed)
    const successResult = spawnSync({
      cmd: [bunExe(), "test", "--tsconfig-override", "test-tsconfig.json", "math.test.ts"],
      env: bunEnv,
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(successResult.exitCode).toBe(0);
    const stdout = successResult.stdout?.toString() || "";
    const stderr = successResult.stderr?.toString() || "";
    const output = stdout + stderr;
    expect(output).toContain("1 pass");
    expect(output).toContain("addition");
  });

  test("--tsconfig-override works with monorepo spec tsconfig", () => {
    using dir = tempDir("test-tsconfig-monorepo", {
      "packages/app/src/index.ts": `
        export function getMessage() {
          return "Hello from app";
        }
      `,
      "packages/app/src/index.test.ts": `
        import { test, expect } from "bun:test";
        import { getMessage } from "@app/index";
        import { formatMessage } from "@shared/utils";
        
        test("app message", () => {
          expect(getMessage()).toBe("Hello from app");
          expect(formatMessage("test")).toBe("Formatted: test");
        });
      `,
      "packages/shared/utils.ts": `
        export function formatMessage(msg: string) {
          return "Formatted: " + msg;
        }
      `,
      "packages/app/tsconfig.json": `
        {
          "compilerOptions": {
            "paths": {
              "@app/*": ["./src/*"]
            }
          }
        }
      `,
      "packages/app/tsconfig.spec.json": `
        {
          "extends": "./tsconfig.json",
          "compilerOptions": {
            "baseUrl": "../..",
            "paths": {
              "@app/*": ["packages/app/src/*"],
              "@shared/*": ["packages/shared/*"]
            }
          }
        }
      `,
    });

    const result = spawnSync({
      cmd: [
        bunExe(),
        "test",
        "--tsconfig-override",
        "./packages/app/tsconfig.spec.json",
        "./packages/app/src/index.test.ts",
      ],
      env: bunEnv,
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(result.exitCode).toBe(0);
    const stdout = result.stdout?.toString() || "";
    const stderr = result.stderr?.toString() || "";
    const output = stdout + stderr;
    expect(output).toContain("1 pass");
    expect(output).toContain("app message");
  });

  // jest and vitest never run a test file's process.on('exit') listeners; node's test harness asserts from them.
  describe.concurrent("process.on('exit') listeners", () => {
    async function runFiles(files: Record<string, string>, ...args: string[]) {
      using dir = tempDir("bun-test-exit-listener", files);
      await using proc = Bun.spawn({
        cmd: [bunExe(), "test", ...args],
        env: bunEnv,
        cwd: String(dir),
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      return { stdout, stderr, exitCode };
    }

    function runFile(name: string, contents: string) {
      return runFiles({ [name]: contents }, name);
    }

    const bunTestFile = (n: number) => `
      import { test } from "bun:test";
      process.on("exit", () => {
        console.log("exit listener ${n} ran");
        process.exit(1);
      });
      test("test ${n}", () => {});
    `;
    const nodeTestFile = (n: number) => `
      import { test } from "node:test";
      process.on("exit", () => process.exit(1));
      test("test ${n}", () => {});
    `;

    test("are not run for a bun:test file", async () => {
      const { stdout, stderr, exitCode } = await runFile("exit.test.ts", bunTestFile(1));
      expect(stdout).not.toContain("exit listener");
      expect(stderr).toContain("1 pass");
      expect(exitCode).toBe(0);
    });

    test("are not run for a file that registers globals-style tests", async () => {
      const { stdout, stderr, exitCode } = await runFile(
        "globals.test.ts",
        `
          process.on("exit", () => {
            console.log("exit listener ran");
            process.exit(1);
          });
          test("a passing test", () => {});
        `,
      );
      expect(stdout).not.toContain("exit listener ran");
      expect(stderr).toContain("1 pass");
      expect(exitCode).toBe(0);
    });

    test("are not run when node:test is only imported", async () => {
      const { stdout, stderr, exitCode } = await runFile(
        "node-import-only.test.ts",
        `
          import { test } from "bun:test";
          import { mock } from "node:test";
          void mock;
          process.on("exit", () => {
            console.log("exit listener ran");
            process.exit(1);
          });
          test("a passing test", () => {});
        `,
      );
      expect(stdout).not.toContain("exit listener ran");
      expect(stderr).toContain("1 pass");
      expect(exitCode).toBe(0);
    });

    test("are not run when only a Worker uses node:test", async () => {
      const { stdout, stderr, exitCode } = await runFiles(
        {
          "worker-uses-node-test.test.ts": `
            import { test } from "bun:test";
            process.on("exit", () => {
              console.log("exit listener ran");
              process.exit(1);
            });
            test("a Worker uses node:test", async () => {
              const worker = new Worker(new URL("./worker.ts", import.meta.url));
              await new Promise((resolve, reject) => {
                worker.addEventListener("message", resolve, { once: true });
                worker.addEventListener("error", e => reject(e.error ?? new Error(e.message)), { once: true });
              });
              worker.terminate();
            });
          `,
          "worker.ts": `
            import { mock } from "node:test";
            mock.fn(() => {});
            postMessage("used");
          `,
        },
        "worker-uses-node-test.test.ts",
      );
      expect(stdout).not.toContain("exit listener ran");
      expect(stderr).toContain("1 pass");
      expect(exitCode).toBe(0);
    });

    test("still run when the file itself calls process.exit()", async () => {
      const { stdout, exitCode } = await runFile(
        "explicit-exit.test.ts",
        `
          import { test } from "bun:test";
          process.on("exit", code => console.log("exit listener ran with", code));
          test("exits", () => process.exit(3));
        `,
      );
      expect(stdout).toContain("exit listener ran with 3");
      expect(exitCode).toBe(3);
    });

    test("run once a node:test API registers a test", async () => {
      const { stdout, stderr, exitCode } = await runFile(
        "node.test.ts",
        `
          import { test } from "node:test";
          process.on("exit", code => console.log("exit listener ran with", code));
          test("a passing test", () => {});
        `,
      );
      expect(stdout).toContain("exit listener ran with 0");
      expect(stderr).toContain("1 pass");
      expect(exitCode).toBe(0);
    });

    test("can fail the run once node:test registered a test, like node's common.mustCall()", async () => {
      const { stderr, exitCode } = await runFile("node-exit-code.test.ts", nodeTestFile(1));
      expect(stderr).toContain("1 pass");
      expect(exitCode).toBe(1);
    });

    test("run when --bail stops a file that registered a node:test test", async () => {
      const { stdout, stderr, exitCode } = await runFiles(
        {
          "node-bail.test.ts": `
            import { test } from "node:test";
            import assert from "node:assert";
            process.on("exit", code => console.log("exit listener ran with", code));
            test("fails", () => assert.strictEqual(1, 2));
          `,
        },
        "--bail",
        "node-bail.test.ts",
      );
      expect(stdout).toContain("exit listener ran with 1");
      expect(stderr).toContain("Bailed out after 1 failure");
      expect(exitCode).toBe(1);
    });

    test("run for a bun:test file under BUN_TEST_DRAIN_EVENT_LOOP, which the vendored node tests set", async () => {
      using dir = tempDir("bun-test-exit-listener", { "drain.test.ts": bunTestFile(1) });
      await using proc = Bun.spawn({
        cmd: [bunExe(), "test", "drain.test.ts"],
        env: { ...bunEnv, BUN_TEST_DRAIN_EVENT_LOOP: "1" },
        cwd: String(dir),
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      expect(stdout).toContain("exit listener 1 ran");
      expect(stderr).toContain("1 pass");
      expect(exitCode).toBe(1);
    });

    test.each(
      Object.entries({
        "bun:test": `test("fails", done => { setInterval(() => {}, 1000); done(new Error("reported")); });`,
        "node:test": `test("fails", () => { setInterval(() => {}, 1000); throw new Error("reported"); });`,
      }),
    )(
      "%s: BUN_TEST_DRAIN_EVENT_LOOP doesn't wait for a timer that a failed test left running",
      async (from, failing) => {
        using dir = tempDir("bun-test-drain-failed", {
          "drain.test.ts": `import { test } from "${from}";\n${failing}`,
        });
        await using proc = Bun.spawn({
          cmd: [bunExe(), "test", "drain.test.ts"],
          env: { ...bunEnv, BUN_TEST_DRAIN_EVENT_LOOP: "1" },
          cwd: String(dir),
          stderr: "pipe",
        });
        const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);
        expect(stderr).toContain("error: reported");
        expect(stderr).toContain("1 fail");
        expect(exitCode).toBe(1);
      },
    );

    test("are not run in --parallel workers for bun:test files", async () => {
      const { stdout, stderr, exitCode } = await runFiles(
        { "a.test.ts": bunTestFile(1), "b.test.ts": bunTestFile(2) },
        "--parallel=2",
        "a.test.ts",
        "b.test.ts",
      );
      // Worker output is relayed on the coordinator's stderr.
      expect(stdout + stderr).not.toContain("exit listener");
      expect(stderr).toContain("2 pass");
      expect(exitCode).toBe(0);
    });

    // --parallel implies --isolate, and a file's listeners are torn down with its global before the worker exits.
    test("--parallel workers exit cleanly after node:test files; listeners do not reach the run's exit code", async () => {
      const { stderr, exitCode } = await runFiles(
        { "a.test.ts": nodeTestFile(1), "b.test.ts": nodeTestFile(2) },
        "--parallel=2",
        "a.test.ts",
        "b.test.ts",
      );
      expect(stderr).not.toContain("worker crashed");
      expect(stderr).toContain("2 pass");
      expect(exitCode).toBe(0);
    });
  });
});

function createTest(input?: string | (string | { filename: string; contents: string })[], filename?: string): string {
  const cwd = tmpdirSync();
  const inputs = Array.isArray(input) ? input : [input ?? ""];
  for (const input of inputs) {
    const contents = typeof input === "string" ? input : input.contents;
    const name = typeof input === "string" ? (filename ?? `bun-test-${Math.random()}.test.ts`) : input.filename;

    const path = join(cwd, name);
    try {
      writeFileSync(path, contents);
    } catch {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents);
    }
  }
  return cwd;
}

function runTest({
  input = "",
  cwd,
  args = [],
  env = {},
  expectExitCode = undefined,
}: {
  input?: string | (string | { filename: string; contents: string })[];
  cwd?: string;
  args?: string[];
  env?: Record<string, string | undefined>;
  expectExitCode?: number;
} = {}): string {
  cwd ??= createTest(input);
  try {
    const { stderr, exitCode } = spawnSync({
      cwd,
      cmd: [bunExe(), "test", ...args],
      env: { ...bunEnv, AGENT: "0", ...env },
      stderr: "pipe",
      stdout: "ignore",
    });
    if (expectExitCode !== undefined) {
      expect(exitCode).toBe(expectExitCode);
    }
    return stderr.toString();
  } finally {
    rmSync(cwd, { recursive: true });
  }
}

test.concurrent.each([
  ["America/New_York", "America/New_York"],
  [undefined, "UTC"],
  // ICU rejects this name, so the run uses the system's zone.
  [":/etc/localtime", undefined],
])("delete process.env.TZ goes back to the time zone the run started with: TZ=%s", async (TZ, expected) => {
  using dir = tempDir("bun-test-delete-tz", {
    "tz.test.js": `
      test("time zones", () => {
        const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
        const zones = [zone()];
        process.env.TZ = "Asia/Tokyo";
        zones.push(zone());
        delete process.env.TZ;
        zones.push(zone());
        console.log(JSON.stringify(zones));
      });
    `,
  });
  await using proc = Bun.spawn({
    cmd: [bunExe(), "test"],
    env: { ...bunEnv, TZ },
    cwd: String(dir),
    stdout: "pipe",
    stderr: "ignore",
  });
  const [stdout, exitCode] = await Promise.all([proc.stdout.text(), proc.exited]);
  const zones = JSON.parse(stdout.split("\n").find(line => line.startsWith("["))!);
  expect(zones).toEqual([expected ?? zones[0], "Asia/Tokyo", zones[0]]);
  expect(exitCode).toBe(0);
});

// A test's console in Jest and Vitest is a `new Console()`, which has none. React's development build logs each render
// where it finds one, and reads into the props for that: a getter that throws there breaks every later render.
describe.concurrent("--react-compiler", () => {
  const component = (name: string, directive = "") => `
    export function ${name}({ items }) {
      ${directive}
      const doubled = items.map(item => item * 2);
      return <ul>{doubled.map(item => <li key={item}>{item}</li>)}</ul>;
    }
  `;
  const printCompiled = `console.log("compiled: " + Object.keys(all).filter(name => /\\$\\[\\d+\\]/.test(String(all[name]))).join(" "));`;
  const files = {
    "node_modules/react/package.json": JSON.stringify({
      name: "react",
      version: "19.0.0",
      exports: {
        ".": "./index.js",
        "./compiler-runtime": "./compiler-runtime.js",
        "./jsx-runtime": "./jsx.js",
        "./jsx-dev-runtime": "./jsx.js",
      },
    }),
    "node_modules/react/index.js": `export const useState = value => [value, () => {}];`,
    "node_modules/react/compiler-runtime.js": `export const c = size => Array(size).fill(Symbol.for("react.memo_cache_sentinel"));`,
    "node_modules/react/jsx.js": `export const jsxDEV = (type, props) => ({ type, props }), jsx = jsxDEV, jsxs = jsxDEV;`,
    "node_modules/library/package.json": JSON.stringify({ name: "library", main: "./index.jsx" }),
    "node_modules/library/index.jsx": component("Library"),
    "src/List.tsx": component("List"),
    "src/List.stories.tsx": component("Story"),
    "src/OptOut.tsx": component("OptOut", `"use no memo";`),
    "src/shared.test.tsx": component("InATestFile"),
    "src/useTotal.ts": `
      import { useState } from "react";
      export function useTotal(items: number[]) {
        const [factor] = useState(2);
        const scaled = items.map(item => item * factor);
        return { scaled, factor };
      }
    `,
    "other/Other.jsx": component("Other"),
    "setup.tsx": component("InAPreload") + `globalThis.InAPreload = InAPreload;`,
    "compiled.test.tsx": `
      import { expect, test } from "bun:test";
      import { Library } from "library";
      import { Other } from "./other/Other";
      import { List } from "./src/List";
      import { Story } from "./src/List.stories";
      import { OptOut } from "./src/OptOut";
      import { InATestFile } from "./src/shared.test";
      import { useTotal } from "./src/useTotal";
      ${component("InThisFile")}
      test("which are compiled", () => {
        const all = { List, useTotal, Story, Other, OptOut, Library, InATestFile, InThisFile, InAPreload: globalThis.InAPreload };
        ${printCompiled}
        expect(JSON.stringify(List({ items: [1, 2] }))).toBe(JSON.stringify(OptOut({ items: [1, 2] })));
        expect(useTotal([1, 2])).toEqual({ scaled: [2, 4], factor: 2 });
      });
    `,
  };
  async function compiled(more: Record<string, string>, args: string[] = []) {
    using dir = tempDir("react-compiler", { ...files, ...more });
    await using proc = Bun.spawn({
      cmd: [bunExe(), "test", "--preload=./setup.tsx", ...args, "./compiled.test.tsx"],
      cwd: String(dir),
      env: bunEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    return { compiled: stdout.match(/compiled: (.*)/)?.[1] ?? stderr, stderr, exitCode };
  }

  const everything = "List useTotal Story Other";
  test.each([
    ["nothing without it", "", [], ""],
    ["the flag", "", ["--react-compiler"], everything],
    ["the flag, in workers", "", ["--react-compiler", "--parallel=2"], everything],
    ["the flag, with --isolate", "", ["--react-compiler", "--isolate"], everything],
    ["true", `reactCompiler = true`, [], everything],
    ["false", `reactCompiler = false`, [], ""],
    ["false, and the flag", `reactCompiler = false`, ["--react-compiler"], everything],
    ["folders", `reactCompiler = ["./src/"]`, [], "List useTotal Story"],
    ["a pattern", `reactCompiler = ["**/*.jsx"]`, [], "Other"],
    ["exclude alone", `reactCompiler = { exclude = "src" }`, [], "Other"],
    [
      "include and exclude",
      `reactCompiler = { include = ["src", "other"], exclude = ["**/*.stories.*", "other"] }`,
      [],
      "List useTotal",
    ],
    [
      "include and exclude, in workers",
      `reactCompiler = { include = ["src"], exclude = ["**/*.stories.*"] }`,
      ["--parallel=2"],
      "List useTotal",
    ],
  ])("%s", async (_, config, args, expected) => {
    const result = await compiled({ "bunfig.toml": `[test]\n${config}` }, args);
    expect(result.compiled).toBe(expected);
    expect(result.exitCode).toBe(0);
  });

  describe("in a workspace, run from apps/web", () => {
    const workspace = {
      ...Object.fromEntries(Object.entries(files).filter(([path]) => path.startsWith("node_modules/react/"))),
      "apps/web/Root.tsx": component("Root"),
      "apps/web/src/Local.tsx": component("Local"),
      "apps/web/test/Helper.tsx": component("Helper"),
      "packages/ui/Ui.tsx": component("Ui"),
      "packages/ui2/Ui2.tsx": component("Ui2"),
      "packages/linked/package.json": JSON.stringify({ name: "linked", main: "./index.tsx" }),
      "packages/linked/index.tsx": component("Linked"),
      "apps/web/node_modules/.keep": "",
      "apps/web/where.test.tsx": `
        import { test } from "bun:test";
        import { Linked } from "linked";
        import { Ui } from "../../packages/ui/Ui";
        import { Ui2 } from "../../packages/ui2/Ui2";
        import { Root } from "./Root";
        import { Local } from "./src/Local";
        import { Helper } from "./test/Helper";
        test("which are compiled", () => {
          const all = { Root, Local, Helper, Ui, Ui2, Linked };
          ${printCompiled}
        });
      `,
    };
    const inWeb = "Root Local Helper";
    test.each([
      ["a package linked into node_modules is compiled", `true`, `${inWeb} Ui Ui2 Linked`],
      ["a linked package is included by its real path", `["../../packages/linked"]`, "Linked"],
      [`"." is the run directory`, `["."]`, inWeb],
      [`"../../apps/web" is the run directory too`, `["../../apps/web"]`, inWeb],
      ["a path that goes up and back down into the run directory", `["../../apps/web/src/"]`, "Local"],
      ["a folder above the run directory includes it", `["../.."]`, `${inWeb} Ui Ui2 Linked`],
      ["an absolute path", `["<dir>/apps/web/src"]`, "Local"],
      [
        "exclude with a path that goes up and back down",
        `{ exclude = ["../../apps/web/test", "../../packages"] }`,
        "Root Local",
      ],
      ["a folder doesn't match a sibling whose name starts the same", `["../../packages/ui"]`, "Ui"],
      ["a pattern reaches outside the run directory", `{ exclude = ["**/U*.tsx"] }`, `${inWeb} Linked`],
      ["a pattern that goes up and back down only matches inside that folder", `["../../apps/web/**/*.tsx"]`, inWeb],
    ])("%s", async (_, config, expected) => {
      using dir = tempDir("react-compiler-workspace", workspace);
      const root = String(dir).replaceAll("\\", "/");
      symlinkSync(join(String(dir), "packages/linked"), join(String(dir), "apps/web/node_modules/linked"), "junction");
      await Bun.write(
        join(String(dir), "apps/web/bunfig.toml"),
        `[test]\nreactCompiler = ${config.replace("<dir>", root)}`,
      );
      await using proc = Bun.spawn({
        cmd: [bunExe(), "test", "./where.test.tsx"],
        cwd: join(String(dir), "apps/web"),
        env: bunEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      expect(stdout.match(/compiled: (.*)/)?.[1] ?? stderr).toBe(expected);
      expect(exitCode).toBe(0);
    });
  });

  // The fifth is OptOut.tsx: the compiler still has to read it to find out there is nothing to compile.
  test.each([
    [["--react-compiler"], everything, 5],
    [[], "", 0],
  ])("a compiled file is cached whatever its size %j", async (args, expected, entries) => {
    using dir = tempDir("react-compiler", files);
    const cache = join(String(dir), "cache");
    mkdirSync(cache);
    for (let run = 0; run < 2; run++) {
      await using proc = Bun.spawn({
        cmd: [bunExe(), "test", "--preload=./setup.tsx", ...args, "./compiled.test.tsx"],
        cwd: String(dir),
        env: { ...bunEnv, BUN_RUNTIME_TRANSPILER_CACHE_PATH: cache },
        stdout: "pipe",
        stderr: "inherit",
      });
      const [stdout, exitCode] = await Promise.all([proc.stdout.text(), proc.exited]);
      expect(stdout.match(/compiled: (.*)/)?.[1]).toBe(expected);
      expect(readdirSync(cache)).toHaveLength(entries);
      expect(exitCode).toBe(0);
    }
  });

  test("the original of a mocked module is compiled", async () => {
    const result = await compiled(
      {
        "compiled.test.tsx": `
          import { test, vi } from "bun:test";
          vi.mock("./src/List", async importOriginal => ({ ...(await importOriginal()), extra: 1 }));
          import { List } from "./src/List";
          test("which are compiled", async () => {
            const all = { List, actual: (await vi.importActual("./src/List")).List };
            ${printCompiled}
          });
        `,
      },
      ["--react-compiler"],
    );
    expect(result.compiled).toBe("List actual");
    expect(result.exitCode).toBe(0);
  });

  test("a data: URL that is longer than a path can be is not compiled", async () => {
    const result = await compiled(
      {
        "compiled.test.tsx": `
          import { test } from "bun:test";
          test("which are compiled", async () => {
            const hook = "export function useDoubled(items) { return { doubled: items.map(item => item * 2) }; }";
            const all = await import("data:text/javascript," + hook + "/*" + Buffer.alloc(70_000, "-") + "*/");
            ${printCompiled}
          });
        `,
      },
      ["--react-compiler"],
    );
    expect(result.compiled).toBe("");
    expect(result.exitCode).toBe(0);
  });

  test.each([
    `reactCompiler = 1`,
    `reactCompiler = [1]`,
    `reactCompiler = { include = 1 }`,
    `reactCompiler = { exclude = [1] }`,
  ])("%s is an error", async config => {
    const result = await compiled({ "bunfig.toml": `[test]\n${config}` });
    expect(result.stderr).toContain("reactCompiler");
    expect(result.exitCode).toBe(1);
  });
});

describe.concurrent("console.timeStamp", () => {
  test.each([[[]], [["--isolate"]], [["--isolate=modules"]]])(
    "is not defined in a preload or a test file %j",
    async args => {
      using dir = tempDir("console-timestamp", {
        "preload.js": `globalThis.inPreload = [typeof console.timeStamp, "timeStamp" in console];`,
        "first.test.js": `
        import { expect, test } from "bun:test";
        test("the console", () => {
          expect(globalThis.inPreload).toEqual(["undefined", false]);
          expect([typeof console.timeStamp, "timeStamp" in console]).toEqual(["undefined", false]);
          expect([typeof console.time, typeof console.timeEnd, typeof console.timeLog]).toEqual(["function", "function", "function"]);
        });
      `,
        "second.test.js": `
        import { expect, test } from "bun:test";
        test("a file can define it", () => {
          console.timeStamp = () => "mine";
          expect(console.timeStamp()).toBe("mine");
        });
      `,
      });
      await using proc = Bun.spawn({
        cmd: [bunExe(), "test", "--preload", "./preload.js", ...args],
        cwd: String(dir),
        env: bunEnv,
        stdout: "ignore",
        stderr: "pipe",
      });
      const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);
      expect(stderr).toContain(" 2 pass\n 0 fail\n");
      expect(exitCode).toBe(0);
    },
  );

  test("is a function outside of bun test", async () => {
    await using proc = Bun.spawn({
      cmd: [bunExe(), "-e", "console.log(typeof console.timeStamp)"],
      env: bunEnv,
      stdout: "pipe",
      stderr: "inherit",
    });
    const [stdout, exitCode] = await Promise.all([proc.stdout.text(), proc.exited]);
    expect(stdout).toBe("function\n");
    expect(exitCode).toBe(0);
  });
});

describe.concurrent("test file discovery (scanner)", () => {
  test("discovers tests in deeply nested directories and prunes dot-dirs and node_modules", async () => {
    const files: Record<string, string> = {
      "a_first.test.ts": `import { test } from "bun:test"; test("a", () => { console.log("RAN a_first"); });`,
      "b_second.test.ts": `import { test } from "bun:test"; test("b", () => { console.log("RAN b_second"); });`,
      "styles.spec.tsx": `import { test } from "bun:test"; test("spec", () => { console.log("RAN spec"); });`,
      "not-a-test.ts": `console.log("SHOULD NOT RUN plain");`,
      "nested/deep/inner.test.ts": `import { test } from "bun:test"; test("inner", () => { console.log("RAN inner"); });`,
      "nested/util.ts": `export const x = 1;`,
      ".hidden/skipped.test.ts": `import { test } from "bun:test"; test("hidden", () => { console.log("SHOULD NOT RUN hidden"); });`,
      "node_modules/pkg/skipped.test.ts": `import { test } from "bun:test"; test("nm", () => { console.log("SHOULD NOT RUN node_modules"); });`,
    };
    // Long directory chain so the scanner's directory FIFO and per-directory
    // reads are exercised many times in a single scan.
    let prefix = "chain";
    for (let i = 0; i < 32; i++) {
      prefix += `/d${i}`;
      files[`${prefix}/leaf${i}.test.ts`] = `import { test } from "bun:test"; test("leaf${i}", () => {});`;
    }
    using dir = tempDir("scanner-discovery", files);

    await using proc = Bun.spawn({
      cmd: [bunExe(), "test"],
      env: bunEnv,
      cwd: String(dir),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);

    expect(stdout).toContain("RAN a_first");
    expect(stdout).toContain("RAN b_second");
    expect(stdout).toContain("RAN spec");
    expect(stdout).toContain("RAN inner");
    expect(stdout).not.toContain("SHOULD NOT RUN");
    // 4 named tests + 32 chain leaves
    expect(stderr).toContain(" 36 pass");
    expect(exitCode).toBe(0);
  });

  test.each([
    { cwd: ".", args: ["./a", "."], ran: ["a", "b", "deep", "root"] },
    { cwd: ".", args: ["./", "./a"], ran: ["a", "b", "deep", "root"] },
    { cwd: "a", args: ["../b", "./"], ran: ["a", "b", "deep"] },
    { cwd: "a", args: ["../"], ran: ["a", "b", "deep", "root"] },
    { cwd: "a", args: ["--isolate", "./a.test.ts", "../"], ran: ["a", "b", "deep", "root"] },
    { cwd: "a", args: ["--isolate", "../", "./a.test.ts"], ran: ["a", "b", "deep", "root"] },
    { cwd: "a/deep", args: ["../../"], ran: ["a", "b", "deep", "root"] },
    { cwd: "b", args: [], ran: ["a", "b", "deep", "root"] },
  ])("runs each test once when the scan reaches the working directory: %j", async ({ cwd, args, ran }) => {
    const file = (name: string) => `import { test } from "bun:test"; test("t", () => console.log("RAN ${name}"));`;
    using dir = tempDir("scanner-cwd", {
      "root.test.ts": file("root"),
      "a/a.test.ts": file("a"),
      "a/deep/deep.test.ts": file("deep"),
      "b/b.test.ts": file("b"),
      "b/bunfig.toml": `[test]\nroot = ".."\n`,
    });

    await using proc = Bun.spawn({
      cmd: [bunExe(), "test", ...args],
      env: bunEnv,
      cwd: join(String(dir), cwd),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);

    expect(Array.from(stdout.matchAll(/RAN (\w+)/g), match => match[1]).sort()).toEqual([...ran]);
    expect(stderr).toContain(`across ${ran.length} files`);
    expect(exitCode).toBe(0);
  });

  test("scanning a relative subdirectory only runs tests under it", async () => {
    using dir = tempDir("scanner-subdir", {
      "root_only.test.ts": `import { test } from "bun:test"; test("root", () => { console.log("RAN root"); });`,
      "nested/inner.test.ts": `import { test } from "bun:test"; test("inner", () => { console.log("RAN inner"); });`,
      "nested/deeper/most.test.ts": `import { test } from "bun:test"; test("most", () => { console.log("RAN most"); });`,
    });

    await using proc = Bun.spawn({
      cmd: [bunExe(), "test", "./nested"],
      env: bunEnv,
      cwd: String(dir),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);

    expect(stdout).toContain("RAN inner");
    expect(stdout).toContain("RAN most");
    expect(stdout).not.toContain("RAN root");
    expect(stderr).toContain(" 2 pass");
    expect(exitCode).toBe(0);
  });

  test("scanning a relative file path that is not a directory runs that single file", async () => {
    using dir = tempDir("scanner-single-file", {
      "solo.test.ts": `import { test } from "bun:test"; test("solo", () => { console.log("RAN solo"); });`,
      "other.test.ts": `import { test } from "bun:test"; test("other", () => { console.log("RAN other"); });`,
    });

    await using proc = Bun.spawn({
      cmd: [bunExe(), "test", "./solo.test.ts"],
      env: bunEnv,
      cwd: String(dir),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);

    expect(stdout).toContain("RAN solo");
    expect(stdout).not.toContain("RAN other");
    expect(stderr).toContain(" 1 pass");
    expect(exitCode).toBe(0);
  });

  test.each([
    ["named twice", ["./a.test.ts", "./a.test.ts"], ["LOADED a"], "Ran 1 test across 2 files."],
    ["named in three ways", ["./a.test.ts", "a.test.ts", "ABSOLUTE"], ["LOADED a"], "Ran 1 test across 3 files."],
    [
      "imported by the file after it",
      ["./a.test.ts", "./b.test.ts"],
      ["LOADED a", "LOADED b"],
      "Ran 2 tests across 2 files.",
    ],
    [
      "imported by the file before it",
      ["./b.test.ts", "./a.test.ts"],
      ["LOADED a", "LOADED b"],
      "Ran 2 tests across 2 files.",
    ],
  ])("a test file that is %s is loaded once", async (_, args, loaded, ran) => {
    using dir = tempDir("test-file-twice", {
      "a.test.ts": `import { test } from "bun:test"; console.log("LOADED a"); test("a", () => {});`,
      "b.test.ts": `import { test } from "bun:test"; import "./a.test.ts"; console.log("LOADED b"); test("b", () => {});`,
    });

    await using proc = Bun.spawn({
      cmd: [bunExe(), "test", ...args.map(arg => (arg === "ABSOLUTE" ? join(String(dir), "a.test.ts") : arg))],
      env: bunEnv,
      cwd: String(dir),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);

    expect(stdout.split("\n").filter(line => line.startsWith("LOADED"))).toEqual(loaded);
    expect(stderr).toContain(ran);
    expect(exitCode).toBe(0);
  });

  // The scanner builds every absolute path in a PathBuffer of MAX_PATH_BYTES:
  // 4096 on Linux, 1024 on every other POSIX (src/bun_core/util.rs). On Windows
  // it is 32767*3+1 bytes, more than a command line or an NT path can hold, so
  // the overflow is unreachable there.
  const maxPathBytes = isLinux ? 4096 : 1024;
  const existsTest = `import { test } from "bun:test"; test("exists", () => {});`;

  for (const [kind, prefix, len] of [
    ["absolute", "/", 5000],
    ["absolute", "/", 100_000],
    ["relative", "./", 5000],
  ] as const) {
    test.skipIf(isWindows)(
      `${kind} path argument of ${len} bytes (longer than MAX_PATH_BYTES) reports no match instead of panicking`,
      async () => {
        using dir = tempDir("scanner-long-arg", { "exists.test.ts": existsTest });
        const longArg = prefix + Buffer.alloc(len, "a").toString() + ".test.ts";

        await using proc = Bun.spawn({
          cmd: [bunExe(), "test", longArg],
          env: bunEnv,
          cwd: String(dir),
          stderr: "pipe",
        });
        const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);

        expect(stderr).toContain("had no matches");
        expect(exitCode).toBe(1);
      },
    );
  }

  test.skipIf(isWindows)(
    "a path argument longer than MAX_PATH_BYTES is skipped like a missing path when other arguments match",
    async () => {
      using dir = tempDir("scanner-long-arg-mixed", { "exists.test.ts": existsTest });
      const longArg = "/" + Buffer.alloc(5000, "a").toString() + ".test.ts";

      await using proc = Bun.spawn({
        cmd: [bunExe(), "test", "./exists.test.ts", longArg],
        env: bunEnv,
        cwd: String(dir),
        stderr: "pipe",
      });
      const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);

      expect(stderr).toContain("Ran 1 test across 1 file.");
      expect(exitCode).toBe(0);
    },
  );

  test.skipIf(isWindows)("scans a\\b and a/b", async () => {
    using dir = tempDir("scanner-backslash", {
      "a\\b": { "exists.test.ts": existsTest },
      "a": { "b": { "exists.test.ts": existsTest } },
      "c\\d.test.ts": existsTest,
    });

    await using proc = Bun.spawn({
      cmd: [bunExe(), "test"],
      env: bunEnv,
      cwd: String(dir),
      stdout: "ignore",
      stderr: "pipe",
    });
    const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);

    expect(stderr.match(/^.*\.test\.ts:$/gm)!.sort()).toEqual([
      "a/b/exists.test.ts:",
      "a\\b/exists.test.ts:",
      "c\\d.test.ts:",
    ]);
    expect(stderr).toContain(" 3 pass");
    expect(exitCode).toBe(0);
  });

  test.skipIf(isWindows)("does not look below a/b for a root that a\\b lacks", async () => {
    using dir = tempDir("scanner-backslash-root", {
      "a\\b": { "bunfig.toml": `[test]\nroot = "tests"\n` },
      "a": { "b": { "tests": { "exists.test.ts": existsTest } } },
    });

    await using proc = Bun.spawn({
      cmd: [bunExe(), "test"],
      env: bunEnv,
      cwd: join(String(dir), "a\\b"),
      stdout: "ignore",
      stderr: "pipe",
    });
    const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);

    expect(stderr).toMatch(/error: the test root directory .* does not exist/);
    expect(exitCode).toBe(1);
  });

  // The directory walk joins parent + entry name for every directory it
  // descends into and every candidate test file.
  for (const [config, files] of [
    ["no bunfig", {}],
    ["pathIgnorePatterns configured", { "bunfig.toml": `[test]\npathIgnorePatterns = ["unrelated/**"]\n` }],
  ] as const) {
    test.skipIf(isWindows)(
      `entries whose absolute path exceeds MAX_PATH_BYTES are skipped during the directory walk (${config})`,
      async () => {
        using dir = tempDir("scanner-deep-tree", {
          ...files,
          "shallow.test.ts": `import { test } from "bun:test"; test("shallow", () => {});`,
        });
        const root = String(dir);
        // Each level adds "/" + segment = 255 bytes. The deepest directory the
        // scanner can still open is the last one whose path is at most
        // maxPathBytes - 1 (it reserves one byte for the NUL); the directory
        // below it is skipped. A 255-byte name in the deepest directory
        // overflows too: that directory is at most 254 bytes short of the limit
        // and the name adds 256. The deepest directory gets three such entries:
        // a test file, a subdirectory, and a symlink. readdir does not report a
        // symlink's kind, so the scanner stats it first, and that stat builds
        // the path through the resolver (RealFS::kind) rather than through the
        // scanner's own joins.
        const segment = Buffer.alloc(254, "d").toString();
        const longTestFile = Buffer.alloc(247, "f").toString() + ".test.ts";
        const longTestLink = Buffer.alloc(247, "l").toString() + ".test.ts";
        const fitDepth = Math.floor((maxPathBytes - 1 - root.length) / (segment.length + 1));
        expect([longTestFile.length, longTestLink.length]).toEqual([255, 255]);
        expect(root.length + fitDepth * 255 + 256).toBeGreaterThan(maxPathBytes);

        // The over-long entries cannot be addressed by absolute path
        // (ENAMETOOLONG), so walk down the chain and create them relative to
        // the deepest directory.
        const script = ["set -e"];
        for (let level = 1; level <= fitDepth; level++) {
          script.push(`mkdir ${segment} && cd ${segment}`);
        }
        script.push(`touch ${longTestFile}`, `ln -s ${longTestFile} ${longTestLink}`, `mkdir ${segment}`);
        await using setup = Bun.spawn({
          cmd: ["bash", "-c", script.join("\n")],
          env: bunEnv,
          cwd: root,
          stderr: "pipe",
        });
        const [setupStderr, setupExitCode] = await Promise.all([setup.stderr.text(), setup.exited]);
        expect(setupStderr).toBe("");
        expect(setupExitCode).toBe(0);

        await using proc = Bun.spawn({
          cmd: [bunExe(), "test"],
          env: bunEnv,
          cwd: root,
          stderr: "pipe",
        });
        const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);

        expect(stderr).toContain("shallow.test.ts:");
        expect(stderr).toContain("Ran 1 test across 1 file.");
        expect(exitCode).toBe(0);
      },
    );
  }

  // https://github.com/oven-sh/bun/issues/39852
  test.skipIf(isWindows)("does not keep a directory fd open per scanned directory", async () => {
    const N = 64;
    const files: Record<string, string> = {};
    for (let i = 0; i < N; i++) {
      files[`sub${i}/a/b/c/.gitkeep`] = "";
    }
    files["sub0/probe.test.ts"] = /* ts */ `
      import { test } from "bun:test";
      import { readdirSync } from "node:fs";
      test("probe", () => {
        console.log("OPEN_FDS=" + readdirSync(process.platform === "linux" ? "/proc/self/fd" : "/dev/fd").length);
      });
    `;
    using dir = tempDir("scanner-dir-fds", files);

    await using proc = Bun.spawn({
      cmd: [bunExe(), "test", "probe"],
      env: bunEnv,
      cwd: String(dir),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    // 4N+1 directories are scanned; none of them may stay open.
    expect(Number(stdout.match(/OPEN_FDS=(\d+)/)?.[1])).toBeLessThan(N);
    expect(stderr).toContain(" 1 pass");
    expect(exitCode).toBe(0);
  });

  // An argument with `*` in it is a pattern, unless a file has that name. The earlier attempt is oven-sh/bun#35666.
  describe("glob patterns", () => {
    const prints = (name: string) => `import { test } from "bun:test"; test("t", () => console.log("RAN ${name}"));`;
    const fixture = {
      "test/a.test.ts": prints("a"),
      "test/.wip.test.ts": prints("wip"),
      "test/helper.ts": prints("helper"),
      "test/dir/b.test.ts": prints("b"),
      "e2e/login.ts": prints("login"),
      "e2e/sub/deep.ts": prints("deep"),
      "app/[slug]/page.test.ts": prints("slug"),
      "packages/a/test/a1.test.ts": prints("a1"),
      "packages/b/test/b1.test.ts": prints("b1"),
      "packages/stray.ts": prints("stray"),
      "node_modules/pkg/nm.test.ts": prints("nm"),
      ".hidden/h.test.ts": prints("hidden"),
    };

    /** `<dir>` in an argument is the directory of the files, and `cwd` is the working directory in it. */
    async function run(args: string[], files: Record<string, string> = fixture, cwd = ".") {
      using dir = tempDir("scanner-glob", files);
      await using proc = Bun.spawn({
        cmd: [bunExe(), "test", ...args.map(arg => arg.replaceAll("<dir>", String(dir)))],
        env: bunEnv,
        cwd: join(String(dir), cwd),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      // With --parallel what the tests print is on stderr.
      const order = Array.from((stdout + stderr).matchAll(/RAN (\w+)/g), match => match[1]);
      const fileCount = Number(stderr.match(/across (\d+) files?/)?.[1] ?? 0);
      return { ran: order.toSorted(), order, fileCount, stderr, exitCode };
    }
    type Run = Awaited<ReturnType<typeof run>>;
    const outcome = ({ ran, fileCount, exitCode }: Run) => ({ ran, fileCount, exitCode });
    /** The files are listed once each, so there are as many as names. */
    const ranOnce = (ran: string[]) => ({ ran, fileCount: ran.length, exitCode: 0 });
    const matchedNothing = { ran: [], fileCount: 0, exitCode: 1 };

    describe("a filter selects the test files whose path from the working directory it matches", () => {
      test.each<[string[], string[]]>([
        // The pattern of oven-sh/bun#10353. sh without globstar reads its `**` as `*` and leaves the first two out.
        [["test/**/*.test.ts"], ["a", "b", "wip"]],
        [["test/*.test.ts"], ["a", "wip"]],
        [["**/*.test.ts"], ["a", "a1", "b", "b1", "slug", "wip"]],
        [["*/dir/*"], ["b"]],
        // Only `*` is special: `[slug]` is the name of a directory.
        [["app/[slug]/*.test.ts"], ["slug"]],
        // A directory that matches stands for the test files in it, as its name does where the shell expands the pattern.
        [["packages/*"], ["a1", "b1"]],
        [["packages/*/"], ["a1", "b1"]],
        [["packages/*/test"], ["a1", "b1"]],
        [
          ["test/*.test.ts", "slug"],
          ["a", "slug", "wip"],
        ],
        // A filter that matches nothing is passed over beside one that matches.
        [["nomatch/*.ts", "a.test"], ["a"]],
        [
          ["**/*.test.ts", "--path-ignore-patterns", "packages/**"],
          ["a", "b", "slug", "wip"],
        ],
        // The names decide first, then the filter.
        [["--test-match", "e2e/**", "e2e/*.ts"], ["login"]],
      ])("%j runs %j", async (args, ran) => {
        expect(outcome(await run(args))).toEqual(ranOnce(ran));
      });

      test.each<[string, string]>([
        ["a directory", `[test]\nroot = "test"\n`],
        ["a file", `[test]\nroot = "test/a.test.ts"\n`],
      ])("the pattern starts at the working directory when [test] root is %s", async (_, bunfig) => {
        const files = { ...fixture, "bunfig.toml": bunfig };
        // The last one matches the directories above the working directory.
        const patterns = ["test/a.*", "a.*", "**/scanner-glob*/**"];
        const runs = await Promise.all(patterns.map(pattern => run([pattern], files)));
        expect(runs.map(outcome)).toEqual([ranOnce(["a"]), matchedNothing, matchedNothing]);
      });

      test("a pattern that only files without a test name match says how to run them", async () => {
        const { ran, stderr, exitCode } = await run(["e2e/*.ts"]);
        expect(ran).toEqual([]);
        expect(stderr).toContain("The following filters did not match any test files:\n e2e/*.ts\n");
        expect(stderr).toContain(
          `note: To run the files that "e2e/*.ts" matches whatever their names, run: bun test "./e2e/*.ts"`,
        );
        expect(exitCode).toBe(1);
      });

      test("a filter without `*` is still text, and its note is the one for a file", async () => {
        const runs = await Promise.all([run(["[slug]"]), run(["!wip"]), run(["test/?.test.ts"]), run(["helper.ts"])]);
        expect(runs.map(outcome)).toEqual([ranOnce(["slug"]), matchedNothing, matchedNothing, matchedNothing]);
        expect(runs[3].stderr).toContain(`note: To treat the "helper.ts" filter as a path, run "bun test ./helper.ts"`);
      });
    });

    describe("a path runs what it matches, whatever the names", () => {
      test.each<[string[], string[]]>([
        [["./e2e/*.ts"], ["login"]],
        [["<dir>/e2e/*.ts"], ["login"]],
        [["./e2e/**/*.ts"], ["deep", "login"]],
        [["./e2e/**"], ["deep", "login"]],
        [["./*/dir/*"], ["b"]],
        [["./app/[slug]/*"], ["slug"]],
        [["./*/[slug]/*.ts"], ["slug"]],
        // As in a shell, a `*` takes no name that starts with a dot, and a dot that is written takes one.
        [["./test/*.test.ts"], ["a"]],
        [["./test/.*.ts"], ["wip"]],
        // Beside a path every argument is a path.
        [
          ["e2e/*.ts", "./test/a.test.ts"],
          ["a", "login"],
        ],
        // A file that two arguments name runs once.
        [["./test/*.test.ts", "./test/a.test.ts"], ["a"]],
        [["./test/a.test.ts", "./test/*.test.ts"], ["a"]],
        [
          ["./test", "./test/*.test.ts"],
          ["a", "b", "wip"],
        ],
        [
          ["./test/*.test.ts", "./test"],
          ["a", "b", "wip"],
        ],
        [
          ["./test/*.ts", "./test/a*"],
          ["a", "helper"],
        ],
        [["./test/**"], ["a", "b", "helper"]],
        // A directory that matches is scanned for test files, as one that is typed. With a separator at its end the
        // pattern matches directories only.
        [["./packages/*"], ["a1", "b1", "stray"]],
        [["./packages/*/"], ["a1", "b1"]],
        [["./pack*"], ["a1", "b1"]],
        // A path that matches nothing is passed over beside one that matches, as a path that is not there is.
        [["./nomatch/*.ts", "./test/a.test.ts"], ["a"]],
        [["./test/zzz.*", "./test/a.*"], ["a"]],
        // A wildcard enters neither node_modules nor a hidden directory.
        [["./**/*.ts"], ["a", "a1", "b", "b1", "deep", "helper", "login", "slug", "stray"]],
        [["./node_modules/*/*.test.ts"], ["nm"]],
        [["./e2e/**/*.ts", "--path-ignore-patterns", "e2e/sub/**"], ["login"]],
        // `testMatch` says which files of a directory are tests, also of one that a pattern matches or that comes after it.
        [
          ["--test-match", "e2e/**", "./test/*.test.ts", "./e2e"],
          ["a", "deep", "login"],
        ],
        [
          ["--test-match", "e2e/**", "./e2e/*"],
          ["deep", "login"],
        ],
        [["--test-match", "e2e/**", "./packages/*"], ["stray"]],
      ])("%j runs %j", async (args, ran) => {
        expect(outcome(await run(args))).toEqual(ranOnce(ran));
      });

      test("a pattern starts at the working directory, also with `..` in front", async () => {
        const runs = await Promise.all([
          run(["../e2e/*.ts"], fixture, "packages"),
          run(["../../e2e/**/*.ts", "*/*.test.ts"], fixture, "packages/a"),
        ]);
        expect(runs.map(outcome)).toEqual([ranOnce(["login"]), ranOnce(["a1", "deep", "login"])]);
      });

      test("includeSource is for the directories that a pattern matches, and not for its files", async () => {
        const inSource = (name: string) =>
          `if (import.meta.vitest) import.meta.vitest.test("t", () => console.log("RAN ${name}"));`;
        const files = {
          "bunfig.toml": `[test]\nincludeSource = ["src/**/*.ts"]\n`,
          "src/plain.ts": prints("plain"),
          "src/inline.ts": inSource("inline"),
          "src/inner/deep.ts": inSource("innerdeep"),
          "src/inner/helper.ts": `export const helper = 1;`,
        };
        const runs = await Promise.all([run(["./src/p*.ts"], files), run(["./src/in*"], files)]);
        expect(runs.map(outcome)).toEqual([ranOnce(["plain"]), ranOnce(["inline", "innerdeep"])]);
      });

      test("the files of a pattern run in the order of their paths", async () => {
        const names = Array.from({ length: 12 }, (_, index) => `n${String(index + 1).padStart(2, "0")}`);
        const files = Object.fromEntries(names.map(name => [`e2e/${name}.ts`, prints(name)]));
        expect((await run(["./e2e/*.ts"], files)).order).toEqual(names);
      });

      test("a directory that cannot hold a match is not read", async () => {
        const searched = async (pattern: string) =>
          Number((await run([pattern])).stderr.match(/(\d+) files were searched/)?.[1]);
        const patterns = ["./e2e/*.nomatch.ts", "./*/*.nomatch.ts", "./**/*.nomatch.ts", "./*/[slug]/*.nomatch.ts"];
        // One file of e2e. Then the four directories that are not skipped for their name and the five files in them.
        // Then all eleven directories and ten files. A name with `[` in it behind a `*` has every directory read too.
        expect(await Promise.all(patterns.map(searched))).toEqual([1, 9, 21, 21]);
      });

      test("a directory that matches is scanned once, with the directories in it", async () => {
        const files = { "deep/w/v/.gitkeep": "", "deep/x/y/.gitkeep": "" };
        // Six for the pattern, and two for each of deep/w and deep/x. deep/w/v and deep/x/y match too.
        expect((await run(["./deep/**"], files)).stderr).toContain("10 files were searched");
      });
    });

    test("parentheses and an exclamation mark are parts of a name", async () => {
      const files = { "app/(group)/x!y/z.test.ts": prints("group") };
      const runs = await Promise.all([
        run(["*/(group)/x!y/*.test.ts"], files),
        run(["./*/(group)/x!y/*"], files),
        run(["./app/*/x!y/*.ts"], files),
      ]);
      expect(runs.map(outcome)).toEqual([ranOnce(["group"]), ranOnce(["group"]), ranOnce(["group"])]);
    });

    test.each<[string[], number]>([
      [["nomatch/*.test.ts"], 1],
      [["./nomatch/*.ts"], 1],
      [["<dir>/nomatch/*.ts"], 1],
      // What is in front of the `*` is a file, or longer than a path can be.
      [["./test/a.test.ts/*"], 1],
      [["./test/a.test.ts/*.ts"], 1],
      [[`./${Buffer.alloc(5000, "x").toString()}/*.ts`], 1],
      // Braces and question marks are names too, as for the entry points of `bun build`.
      [["test/{dir,x}/*.test.ts"], 1],
      [["test/?.test.*"], 1],
      [["./test/{dir,x}/*.test.ts"], 1],
      [["./*/{dir,x}/*.test.ts"], 1],
      [["./test/?.test.*"], 1],
      [["nomatch/*.test.ts", "--pass-with-no-tests"], 0],
      [["./nomatch/*.ts", "--pass-with-no-tests"], 0],
    ])("%j matches nothing and exits with %d", async (args, code) => {
      const { ran, stderr, exitCode } = await run(args);
      expect(ran).toEqual([]);
      expect(stderr).toContain("The following filters did not match any test files:");
      expect(stderr).not.toContain("had no matches");
      expect(exitCode).toBe(code);
    });

    test.each(["test/*.{test,spec}.ts", "./test/*.{test,spec}.ts", "!test/*.ts"])(
      "%s has what only --test-match reads, and the note says so",
      async pattern => {
        const { ran, stderr, exitCode } = await run([pattern]);
        expect(ran).toEqual([]);
        expect(stderr).toContain(
          `note: Only "*" and "**" are wildcards in "${pattern}". --test-match reads every part of a glob`,
        );
        expect(stderr).not.toContain("note: To ");
        expect(exitCode).toBe(1);
      },
    );

    test.each<[string[]]>([[["./nomatch/*.ts"]], [["./nope1.ts", "./nope2.ts"]], [["nope1.ts", "./nope2.ts"]]])(
      "%j are paths already, and no note says to write ./ in front",
      async args => {
        const { stderr, exitCode } = await run(args);
        expect(stderr).toContain("The following filters did not match any test files:");
        expect(stderr).not.toContain("note: To ");
        expect(exitCode).toBe(1);
      },
    );

    test("--shard, --parallel and --dry-run get the files of a pattern", async () => {
      const runs = await Promise.all([
        run(["test/**/*.test.ts", "--shard=1/2"]),
        run(["test/**/*.test.ts", "--shard=2/2"]),
        run(["./e2e/**/*.ts", "--shard=1/2"]),
        run(["./e2e/**/*.ts", "--shard=2/2"]),
        run(["./e2e/**/*.ts", "./test/*", "--parallel=2"]),
        run(["./e2e/**/*.ts", "test/*", "--dry-run"]),
      ]);
      expect(runs.map(({ exitCode }) => exitCode)).toEqual([0, 0, 0, 0, 0, 0]);
      expect([...runs[0].ran, ...runs[1].ran].sort()).toEqual(["a", "b", "wip"]);
      expect([runs[0].ran.length, runs[1].ran.length].sort()).toEqual([1, 2]);
      expect([runs[2].ran, runs[3].ran].sort()).toEqual([["deep"], ["login"]]);
      expect(outcome(runs[4])).toEqual(ranOnce(["a", "b", "deep", "helper", "login"]));
      expect(outcome(runs[5])).toEqual({ ran: [], fileCount: 5, exitCode: 0 });
    });

    test("a line of --files-from is never a pattern, and a pattern can be typed beside the list", async () => {
      const files = { ...fixture, "list.txt": "./e2e/*.ts\n", "tests.txt": "test/a.test.ts\n" };
      const runs = await Promise.all([
        run(["--files-from", "list.txt"], files),
        run(["--files-from", "tests.txt", "./e2e/*.ts"], files),
        run(["--files-from", "tests.txt", "e2e/*.ts"], files),
      ]);
      expect(runs.map(outcome)).toEqual([matchedNothing, ranOnce(["a", "login"]), matchedNothing]);
      expect(runs[0].stderr).toContain(`Test filter "./e2e/*.ts" had no matches`);
      expect(runs[2].stderr).toContain(
        `e2e/*.ts is a filter, and --files-from can't be combined with filters. To run the files that it matches whatever their names, write ./e2e/*.ts`,
      );
    });

    // node:test's run() starts `bun test --test-run-child <file>` for each of its files.
    test("the file of a node:test run() is never a pattern", async () => {
      const { ran, stderr, exitCode } = await run(["--test-run-child", "./e2e/*.ts"]);
      expect(ran).toEqual([]);
      expect(stderr).toContain(`Test filter "./e2e/*.ts" had no matches`);
      expect(exitCode).toBe(1);
    });

    test.skipIf(isWindows)("a name with `*` or `\\` in it is run by its name", async () => {
      const files = {
        "lit*x.test.ts": prints("literal"),
        "litAx.test.ts": prints("other"),
        "sub/lit*x.test.ts/inner.test.ts": prints("inner"),
        "sub/back\\slash.test.ts": prints("backslash"),
        "sub/backslash.test.ts": prints("plain"),
      };
      const runs = await Promise.all([
        // Text, and a pattern too.
        run(["lit*x"], files),
        run(["lit*x.test.ts"], files),
        run(["./lit*x.test.ts"], files),
        run(["./sub/lit*x.test.ts"], files),
        run(["./lit*.test.ts"], files),
        // A backslash escapes nothing.
        run(["*/back\\slash.test.ts"], files),
        run(["./*/back\\slash.test.ts"], files),
        run(["./*/back\\*.test.ts"], files),
      ]);
      expect(runs.map(outcome)).toEqual([
        ranOnce(["inner", "literal"]),
        ranOnce(["inner", "literal"]),
        ranOnce(["literal"]),
        ranOnce(["inner"]),
        ranOnce(["literal", "other"]),
        ranOnce(["backslash"]),
        ranOnce(["backslash"]),
        ranOnce(["backslash"]),
      ]);
      // In front of the first `*` a backslash is read as in a path without `*`: it separates when nothing has that name.
      expect(outcome(await run(["./e2e\\sub/*.ts"]))).toEqual(ranOnce(["deep"]));
    });

    test.skipIf(!isWindows)("a backslash separates the parts of a pattern on Windows", async () => {
      const runs = await Promise.all([
        run(["test\\**\\*.test.ts"]),
        run([".\\e2e\\*.ts"]),
        run(["<dir>\\e2e\\**\\*.ts"]),
      ]);
      expect(runs.map(outcome)).toEqual([ranOnce(["a", "b", "wip"]), ranOnce(["login"]), ranOnce(["deep", "login"])]);
    });
  });

  describe.concurrent("symlinked directories", () => {
    const testThatPrints = (name: string) =>
      `import { test } from "bun:test"; test("t", () => console.log("ran ${name}"));`;

    /** Runs in `project`. `symlinks` maps each symlink to its target, both relative to the parent of `project`. */
    async function runTests(files: Record<string, string>, symlinks: Record<string, string>, ...args: string[]) {
      using dir = tempDir("scanner-symlinks", { "project/package.json": "{}", ...files });
      for (const [symlink, target] of Object.entries(symlinks)) {
        mkdirSync(dirname(join(String(dir), symlink)), { recursive: true });
        symlinkSync(join(String(dir), target), join(String(dir), symlink), "junction");
      }
      await using proc = Bun.spawn({
        cmd: [bunExe(), "test", ...args],
        env: bunEnv,
        cwd: join(String(dir), "project"),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      return {
        ran: [...stdout.matchAll(/^ran (\w+)/gm)].map(match => match[1]).sort(),
        fileCount: Number(stderr.match(/across (\d+) files?/)?.[1]),
        exitCode,
      };
    }

    test.each<[string, Record<string, string>, number]>([
      ["one symlink to the root", { "project/x": "project" }, 2],
      ["two symlinks to the root", { "project/x": "project", "project/y": "project" }, 2],
      ["symlinks to the root in two subdirectories", { "project/a/up": "project", "project/b/up": "project" }, 2],
      ["nested symlinks to the root", { "project/out": "out", "out/x": "project", "out/y": "project" }, 1],
      ["two symlinks to the parent of the root", { "project/x": ".", "project/y": "." }, 1],
    ])("terminates on a cycle: %s", async (_, symlinks, fileCount) => {
      const files = { "project/a.test.ts": testThatPrints("a"), "out/.gitkeep": "" };
      const runs = [runTests(files, symlinks), runTests(files, symlinks, "a.test"), runTests(files, symlinks, "./")];
      expect(await Promise.all(runs)).toEqual(runs.map(() => ({ ran: ["a"], fileCount, exitCode: 0 })));
    });

    test("terminates when every directory has a symlink to every other directory", async () => {
      const names = [..."abcdefghijkl"];
      const symlinks = names.flatMap(from =>
        names.filter(to => to !== from).map(to => [`project/${from}/${to}`, `project/${to}`]),
      );
      const files = Object.fromEntries(names.map(name => [`project/${name}/.gitkeep`, ""]));
      files["project/a/a.test.ts"] = testThatPrints("a");
      expect(await runTests(files, Object.fromEntries(symlinks))).toEqual({
        ran: ["a"],
        fileCount: names.length,
        exitCode: 0,
      });
    });

    test("finds tests in a sibling directory once through two symlinks to the parent of the root", async () => {
      const files = { "project/a.test.ts": testThatPrints("a"), "sibling/b.test.ts": testThatPrints("b") };
      expect(await runTests(files, { "project/x": ".", "project/y": "." })).toEqual({
        ran: ["a", "b"],
        fileCount: 2,
        exitCode: 0,
      });
    });

    test.each(["a/up/t", "b/up/t", "b/up", "p/t"])(
      "filter %s matches through one of two symlinks to the root",
      async filter => {
        const files = { "project/t.test.ts": testThatPrints("t") };
        const symlinks = { "project/a/up": "project", "project/b/up": "project" };
        expect(await runTests(files, symlinks, filter)).toEqual({ ran: ["t"], fileCount: 1, exitCode: 0 });
      },
    );

    // A pattern is asked about the whole path, so the two symlinks are two places for it.
    test.each<[string[], number]>([
      [["b/*/t.test.ts"], 1],
      [["./b/*/t.test.ts"], 1],
      [["*/up/t.test.ts"], 2],
      [["./*/up/t.test.ts"], 2],
    ])("%j matches through each of two symlinks to the root", async (args, fileCount) => {
      const files = { "project/t.test.ts": testThatPrints("t") };
      const symlinks = { "project/a/up": "project", "project/b/up": "project" };
      // The two paths are one module, which runs once.
      expect(await runTests(files, symlinks, ...args)).toEqual({ ran: ["t"], fileCount, exitCode: 0 });
    });

    test("a pattern ends when every directory has a symlink to every other directory", async () => {
      const names = [..."abcdefghijkl"];
      const symlinks = Object.fromEntries(
        names.flatMap(from => names.filter(to => to !== from).map(to => [`project/${from}/${to}`, `project/${to}`])),
      );
      const files = Object.fromEntries(names.map(name => [`project/${name}/.gitkeep`, ""]));
      files["project/a/a.test.ts"] = testThatPrints("a");
      const runs = await Promise.all(
        [[], ["**/*.test.ts"], ["./**/*.test.ts"]].map(args => runTests(files, symlinks, ...args)),
      );
      expect(runs).toEqual(runs.map(() => ({ ran: ["a"], fileCount: names.length, exitCode: 0 })));
    });

    test("a pattern ends when symlinked directories each have a symlink above their ancestors", async () => {
      const names = [..."abcdefgh"];
      const symlinks = Object.fromEntries(names.map(name => [`out/${name}/top`, "."]));
      const files = { "sibling/a.test.ts": testThatPrints("a") };
      const runs = await Promise.all(
        [[], ["**/*.test.ts"], ["./**/*.test.ts"]].map(args =>
          runTests(files, { ...symlinks, "project/out": "out" }, ...args),
        ),
      );
      expect(runs).toEqual(runs.map(() => ({ ran: ["a"], fileCount: 1, exitCode: 0 })));
    });

    test("a directory that a pattern matches again through a symlink in it is scanned once", async () => {
      const files = { "project/sub/t.test.ts": testThatPrints("t") };
      const symlinks = { "project/sub/up": "project" };
      expect(await runTests(files, symlinks, "./**/sub")).toEqual({ ran: ["t"], fileCount: 1, exitCode: 0 });
    });

    test("`**` in a pattern follows a symlink to a directory", async () => {
      const files = { "project/a/.gitkeep": "", "out/x.test.ts": testThatPrints("x"), "out/y.ts": testThatPrints("y") };
      const symlinks = { "project/a/link": "out" };
      expect(
        await Promise.all([
          runTests(files, symlinks, "a/**/*.test.ts"),
          runTests(files, symlinks, "./a/**/*.ts"),
          runTests(files, symlinks, "./a/*"),
        ]),
      ).toEqual([
        { ran: ["x"], fileCount: 1, exitCode: 0 },
        { ran: ["x", "y"], fileCount: 2, exitCode: 0 },
        { ran: ["x"], fileCount: 1, exitCode: 0 },
      ]);
    });

    test("a filter that starts with the end of a symlink's name does not cause another scan", async () => {
      const files = { "project/t.test.ts": testThatPrints("t") };
      const symlinks = { "project/x": "project", "project/xt": "project" };
      expect(await runTests(files, symlinks, "t.test")).toEqual({ ran: ["t"], fileCount: 2, exitCode: 0 });
    });

    test("a filter matches a path through a symlink to its own directory that has another symlink to it", async () => {
      const files = { "project/pkg/a.test.ts": testThatPrints("a") };
      const symlinks = { "project/pkg/current": "project/pkg", "project/x": "project/pkg" };
      expect(await runTests(files, symlinks, "pkg/current/a")).toEqual({ ran: ["a"], fileCount: 1, exitCode: 0 });
    });

    test.each<[string, Record<string, string>, number]>([
      [
        "nested symlinks",
        {
          "project/a/x": "out",
          "project/b/x": "out",
          "out/self": "out",
          "out/c": "project/c",
          "project/c/self": "project/c",
        },
        2,
      ],
      [
        "symlinks above the argument",
        { "project/a/up": "project", "project/b/x": "out", "out/up": "project", "project/b/longer": "project" },
        3,
      ],
    ])("a cycle found under one path argument does not affect the next: %s", async (_, symlinks, fileCount) => {
      const files = { "project/c/c.test.ts": testThatPrints("c") };
      expect(await runTests(files, symlinks, "./a", "./b")).toEqual({ ran: ["c"], fileCount, exitCode: 0 });
    });

    test("terminates when symlinked directories each have a symlink above their ancestors", async () => {
      const names = [..."abcdefgh"];
      const symlinks = Object.fromEntries(names.map(name => [`out/${name}/top`, "."]));
      const files = { "sibling/a.test.ts": testThatPrints("a") };
      expect(await runTests(files, { ...symlinks, "project/out": "out" })).toEqual({
        ran: ["a"],
        fileCount: 1,
        exitCode: 0,
      });
    });

    test("--shard does not depend on the readdir order of symlinks", async () => {
      const files = { "project/dir/m.test.ts": testThatPrints("m"), "sibling/n.test.ts": testThatPrints("n") };
      const symlinks = Object.fromEntries([..."nopqrstauvwxyz"].map(name => [`project/dir/${name}`, "."]));
      // Sorted: dir/a/sibling/n.test.ts, dir/m.test.ts
      expect(
        await Promise.all([runTests(files, symlinks, "--shard=1/2"), runTests(files, symlinks, "--shard=2/2")]),
      ).toEqual([
        { ran: ["n"], fileCount: 1, exitCode: 0 },
        { ran: ["m"], fileCount: 1, exitCode: 0 },
      ]);
    });

    test("follows every path when there is no cycle", async () => {
      const symlinks: Record<string, string> = { "project/x": "0", "project/y": "0" };
      const files: Record<string, string> = { "2/a.test.ts": testThatPrints("a") };
      for (const level of [0, 1]) {
        symlinks[`${level}/x`] = symlinks[`${level}/y`] = String(level + 1);
        files[`${level}/.gitkeep`] = "";
      }
      expect(await runTests(files, symlinks)).toEqual({ ran: ["a"], fileCount: 8, exitCode: 0 });
    });

    test("follows both symlinks to the parent of a hidden directory, which is not a cycle", async () => {
      const files = { "out/a.test.ts": testThatPrints("a") };
      const symlinks = { "out/.hidden/x": "out", "out/.hidden/y": "out", "project/hidden": "out/.hidden" };
      expect(await runTests(files, symlinks)).toEqual({ ran: ["a"], fileCount: 2, exitCode: 0 });
    });

    describe.each<[string, Record<string, string>]>([
      ["without a cycle", {}],
      ["that contains a cycle", { "shared/self": "shared", "shared/nested/up": "shared" }],
    ])("two symlinks to one directory %s", (_, cycleSymlinks) => {
      const files = { "shared/a.test.ts": testThatPrints("a"), "shared/nested/b.test.ts": testThatPrints("b") };
      const symlinks = { "project/admin/shared": "shared", "project/web/shared": "shared", ...cycleSymlinks };

      describe.each(["admin", "web"])("%s", app => {
        test("a filter matches the path through this symlink", async () => {
          expect(await runTests(files, symlinks, `${app}/shared/nested/b`)).toEqual({
            ran: ["b"],
            fileCount: 1,
            exitCode: 0,
          });
        });

        test("a file ignored through this symlink still runs through the other", async () => {
          const pattern = `@(${app}/shared/nested|other)/**`;
          expect(await runTests(files, symlinks, "--path-ignore-patterns", pattern)).toEqual({
            ran: ["a", "b"],
            fileCount: 3,
            exitCode: 0,
          });
        });
      });

      test.each(["admin", "web"])("a filter matches the path through nested symlink %s", async app => {
        const nestedSymlinks = { "apps/admin/shared": "shared", "apps/web/shared": "shared", "project/apps": "apps" };
        expect(await runTests(files, { ...nestedSymlinks, ...cycleSymlinks }, `${app}/shared/nested/b`)).toEqual({
          ran: ["b"],
          fileCount: 1,
          exitCode: 0,
        });
      });

      test("--preserve-symlinks runs a file once per symlink", async () => {
        const filesImportingParent = {
          "shared/a.test.ts": `import { test } from "bun:test"; import app from "../app"; test("t", () => console.log("ran " + app));`,
          "shared/nested/.gitkeep": "",
          "project/admin/app.ts": `export default "admin";`,
          "project/web/app.ts": `export default "web";`,
        };
        expect(await runTests(filesImportingParent, symlinks, "--preserve-symlinks")).toEqual({
          ran: ["admin", "web"],
          fileCount: 2,
          exitCode: 0,
        });
      });
    });
  });
});

describe.concurrent("in-source tests", () => {
  const passing = (name: string) =>
    `import { test, expect } from "bun:test";\ntest(${JSON.stringify(name)}, () => {\n  expect(1).toBe(1);\n});\n`;

  /** A module that exports `name` and tests it in place, the way the Vitest guide writes it. */
  const source = (name: string, imports = "") => `${imports}
console.log("LOAD ${name}");
export function ${name}(a: number, b: number) {
  return a + b;
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;
  test("${name} in source", () => {
    expect(${name}(1, 2)).toBe(3);
  });
}
`;

  async function bun(cwd: string, ...cmd: string[]) {
    await using proc = Bun.spawn({
      cmd: [bunExe(), ...cmd],
      cwd,
      env: bunEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    return { stdout, stderr, exitCode };
  }

  /** Runs `bun test` in `cwd`. `files` is the test files that ran and `passed` the tests that passed, both sorted. */
  async function run(cwd: string, args: string[] = []) {
    const { stdout, stderr, exitCode } = await bun(cwd, "test", ...args);
    const files = Array.from(stderr.matchAll(/^(\S+):$/gm), match => match[1].replaceAll("\\", "/")).sort();
    const passed = Array.from(stderr.matchAll(/^\(pass\) (.+?)(?: \[[\d.]+m?s\])?$/gm), match => match[1]).sort();
    return { files, passed, stdout, stderr, exitCode };
  }

  /** What the modules of a run printed as they were evaluated, in that order. */
  const loaded = (stdout: string) => stdout.split("\n").filter(line => line.startsWith("LOAD "));
  const loads = (stdout: string, name: string) => loaded(stdout).filter(line => line === `LOAD ${name}`).length;

  test("import.meta.vitest is the vitest module in the test file that runs", async () => {
    using dir = tempDir("in-source", {
      "math.ts": `
export const add = (a: number, b: number) => a + b;

if (import.meta.vitest) {
  const { describe, test, expect, vi } = import.meta.vitest;
  describe("add", () => {
    test("adds", async context => {
      expect(add(1, 2)).toBe(3);
      // A test of "vitest" gets the test context, where one of "bun:test" gets a done callback.
      expect(context.task.name).toBe("adds");
      const vitest = await import("vitest");
      expect(test).toBe(vitest.test);
      expect(expect).toBe(vitest.expect);
      expect(vi).toBe(vitest.vi);
      // The keys of import.meta are what they were.
      expect(Object.keys(import.meta)).toEqual([]);
    });
  });
}
`,
    });

    const { files, passed, stderr, exitCode } = await run(String(dir), ["./math.ts"]);
    expect(stderr).toContain(" 1 pass");
    expect({ files, passed }).toEqual({ files: ["math.ts"], passed: ["add > adds"] });
    expect(exitCode).toBe(0);
  });

  test("it is undefined in what the test file imports, in a preload, in a Worker and outside of bun test", async () => {
    using dir = tempDir("in-source", {
      "bunfig.toml": `[test]\npreload = ["./preload.ts"]\n`,
      "preload.ts": `console.log("preload:", typeof import.meta.vitest);\n`,
      "dep.ts": `console.log("dep:", typeof import.meta.vitest);\nexport const dep = 1;\n`,
      "worker.ts": `postMessage(typeof import.meta.vitest);\n`,
      "entry.ts": `
import { dep } from "./dep";
console.log("entry:", typeof import.meta.vitest, "vitest" in import.meta);

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;
  test("in a worker", async () => {
    const worker = new Worker(new URL("./worker.ts", import.meta.url).href);
    const { promise, resolve, reject } = Promise.withResolvers();
    worker.onmessage = event => resolve(event.data);
    worker.onerror = reject;
    expect(await promise).toBe("undefined");
    await worker.terminate();
    expect(dep).toBe(1);
  });
}
`,
    });

    const [tested, ran] = await Promise.all([run(String(dir), ["./entry.ts"]), bun(String(dir), "entry.ts")]);

    expect(tested.stderr).toContain(" 1 pass");
    expect(tested.stdout.split("\n").filter(line => /^(preload|dep|entry):/.test(line))).toEqual([
      "preload: undefined",
      "dep: undefined",
      "entry: object true",
    ]);
    expect(tested.exitCode).toBe(0);

    // The import.meta of a program is what it was.
    expect(ran.stderr).toBe("");
    expect(ran.stdout).toBe("dep: undefined\nentry: undefined false\n");
    expect(ran.exitCode).toBe(0);
  });

  test("includeSource names the source files that can have tests", async () => {
    using dir = tempDir("in-source", {
      "bunfig.toml": `[test]\nincludeSource = ["src/**/*.ts", "tools/*.mjs"]\n`,
      "src/math.ts": source("math"),
      "src/deep/er/nested.ts": source("nested"),
      // Named by a pattern, with no test in it: not loaded.
      "src/plain.ts": `console.log("LOAD plain");\nexport const plain = 1;\n`,
      // A test in it, named by no pattern.
      "src/view.tsx": source("view"),
      "lib/other.ts": source("other"),
      "tools/gen.mjs": source("gen").replaceAll(": number", ""),
      "tools/deep/gen.mjs": source("deepgen").replaceAll(": number", ""),
      // The scan reads a file in pieces of 64 KiB. Here the text begins in the first and ends in the second.
      "src/late.ts": `// ${Buffer.alloc(65536 - 3 - 1 - source("late").indexOf("import.meta.vitest") - 9, "x").toString()}\n${source("late")}`,
      "a.test.ts": passing("a"),
    });

    const { files, passed, stdout, stderr, exitCode } = await run(String(dir));
    expect(stderr).toContain(" 5 pass");
    expect({ files, passed }).toEqual({
      files: ["a.test.ts", "src/deep/er/nested.ts", "src/late.ts", "src/math.ts", "tools/gen.mjs"],
      passed: ["a", "gen in source", "late in source", "math in source", "nested in source"],
    });
    expect(loaded(stdout).sort()).toEqual(["LOAD gen", "LOAD late", "LOAD math", "LOAD nested"]);
    expect(exitCode).toBe(0);
  });

  test("includeSource as one string, next to testMatch and to a file with a test name", async () => {
    using dir = tempDir("in-source", {
      "bunfig.toml": `[test]\nincludeSource = "src/*.ts"\ntestMatch = ["**/*.unit.ts"]\n`,
      "src/math.ts": source("math"),
      "src/deep/nested.ts": source("nested"),
      // A file with a test name can be written the same way.
      "src/guarded.unit.ts": source("guarded"),
      "src/plain.unit.ts": passing("plain unit"),
      "src/old.test.ts": passing("default name"),
    });

    const { files, passed, stderr, exitCode } = await run(String(dir));
    expect(stderr).toContain(" 3 pass");
    expect({ files, passed }).toEqual({
      files: ["src/guarded.unit.ts", "src/math.ts", "src/plain.unit.ts"],
      passed: ["guarded in source", "math in source", "plain unit"],
    });
    expect(exitCode).toBe(0);
  });

  test("the patterns of includeSource are read as those of testMatch: ./ and ! have their meaning", async () => {
    const files = {
      "src/math.ts": source("math"),
      "src/gen/out.ts": source("out"),
      "a.test.ts": passing("a"),
    };
    using named = tempDir("in-source", {
      ...files,
      "bunfig.toml": `[test]\nincludeSource = ["./src/**/*.ts", "!src/gen/**"]\n`,
    });
    // Patterns that only take files away name none.
    using takenAway = tempDir("in-source", { ...files, "bunfig.toml": `[test]\nincludeSource = ["!src/gen/**"]\n` });

    const [some, none] = await Promise.all([run(String(named)), run(String(takenAway))]);
    expect(some.stderr).toContain(" 2 pass");
    expect(some.files).toEqual(["a.test.ts", "src/math.ts"]);
    expect(some.exitCode).toBe(0);
    expect(none.stderr).toContain(" 1 pass");
    expect(none.files).toEqual(["a.test.ts"]);
    expect(none.exitCode).toBe(0);
  });

  test("filters, pathIgnorePatterns, node_modules and hidden directories still decide", async () => {
    using dir = tempDir("in-source", {
      "bunfig.toml": `[test]\nincludeSource = ["**"]\npathIgnorePatterns = ["vendor/**"]\n`,
      "src/math.ts": source("math"),
      "src/text.ts": source("text"),
      "vendor/lib.ts": source("vendor"),
      "node_modules/pkg/index.ts": source("pkg"),
      ".cache/gen.ts": source("gen"),
      // Not code, though the pattern names it.
      "src/notes.md": "import.meta.vitest\n",
    });

    const [all, filtered] = await Promise.all([run(String(dir)), run(String(dir), ["math"])]);
    expect(all.stderr).toContain(" 2 pass");
    expect(all.files).toEqual(["src/math.ts", "src/text.ts"]);
    expect(all.exitCode).toBe(0);
    expect(filtered.stderr).toContain(" 1 pass");
    expect(filtered.files).toEqual(["src/math.ts"]);
    expect(filtered.exitCode).toBe(0);
  });

  test("a source file that other files imported runs its tests in a copy of its own", async () => {
    using dir = tempDir("in-source", {
      "a.test.ts": `
import { test, expect } from "bun:test";
import { add } from "./src/add";
test("a", () => {
  expect(add(1, 1)).toBe(2);
});
`,
      "src/add.ts": source("add", `import { sub } from "./sub";\nexport { sub };`),
      "src/sub.ts": source("sub"),
      "z.test.ts": `
import { test, expect } from "bun:test";
import { add, sub } from "./src/add";
test("z", () => {
  expect(add(1, 1) + sub(1, 1)).toBe(4);
});
`,
    });

    const { files, passed, stdout, stderr, exitCode } = await run(String(dir), [
      "./a.test.ts",
      "./src/add.ts",
      "./src/sub.ts",
      "./z.test.ts",
    ]);
    expect(stderr).toContain(" 4 pass");
    expect({ files, passed }).toEqual({
      files: ["a.test.ts", "src/add.ts", "src/sub.ts", "z.test.ts"],
      passed: ["a", "add in source", "sub in source", "z"],
    });
    // For a.test.ts, then one for the turn of each file. The turn of `add` does not evaluate `sub`, and z.test.ts
    // evaluates neither: the copies that a.test.ts loaded are back.
    expect(loaded(stdout)).toEqual(["LOAD sub", "LOAD add", "LOAD add", "LOAD sub"]);
    expect(exitCode).toBe(0);
  });

  test("the text decides, not the name: a test file with the guard, one without the text, and a file named twice", async () => {
    using dir = tempDir("in-source", {
      "a.test.ts": `import "./b.test";\nimport "./guarded.test";\nimport "./helper";\n` + passing("a"),
      // Without the text, a file that something imported is not evaluated for its turn, as it never was.
      "b.test.ts": `console.log("LOAD b");\n` + passing("b"),
      "helper.ts": `console.log("LOAD helper");\n`,
      "guarded.test.ts": `
console.log("LOAD guarded");
if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;
  test("guarded", () => {
    expect(1).toBe(1);
  });
}
`,
      "src/zed.ts": source("zed"),
    });

    // The scan finds the three test files in the order of the directory, and the counts are the same in every order.
    const [scanned, named] = await Promise.all([
      run(String(dir)),
      // `./helper.ts` is a path, so it runs as a test file. `./src/zed.ts` has had its turn when it is named again.
      run(String(dir), [
        "./a.test.ts",
        "./b.test.ts",
        "./guarded.test.ts",
        "./helper.ts",
        "./src/zed.ts",
        "./src/zed.ts",
      ]),
    ]);
    expect(scanned.stderr).toContain(" 3 pass");
    expect({ files: scanned.files, passed: scanned.passed }).toEqual({
      files: ["a.test.ts", "b.test.ts", "guarded.test.ts"],
      passed: ["a", "b", "guarded"],
    });
    expect(loaded(scanned.stdout).sort()).toEqual(["LOAD b", "LOAD guarded", "LOAD guarded", "LOAD helper"]);
    expect(scanned.exitCode).toBe(0);

    expect(named.stderr).toContain(" 4 pass");
    expect(named.passed).toEqual(["a", "b", "guarded", "zed in source"]);
    expect(loaded(named.stdout)).toEqual([
      "LOAD b",
      "LOAD guarded",
      "LOAD helper",
      "LOAD guarded",
      "LOAD zed",
      // The second turn is an import like any other.
      "LOAD zed",
    ]);
    expect(named.exitCode).toBe(0);
  });

  test("after the turn of the file, other test files have the copies that they had", async () => {
    const importer = (name: string) => `
import { test, expect } from "bun:test";
import { Thing } from "./src/thing";
import { made } from "./src/factory";
import { lazily } from "./src/lazy";
export const fixture = "${name}";
test("${name}", () => {
  expect(made()).toBeInstanceOf(Thing);
  expect(lazily()).toBeInstanceOf(Thing);
});
`;
    using dir = tempDir("in-source", {
      "src/thing.ts": `
console.log("LOAD thing");
export class Thing {}
export const make = () => new Thing();

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;
  test("thing in source", () => {
    expect(make()).toBeInstanceOf(Thing);
  });
}
`,
      "src/factory.ts": `import { make } from "./thing";\nconsole.log("LOAD factory");\nexport const made = () => make();\n`,
      // No import statement ties this one to the file.
      "src/lazy.ts": `const { Thing } = await import("./thing");\nconsole.log("LOAD lazy");\nexport const lazily = () => new Thing();\n`,
      "a.test.ts": importer("a"),
      "z.test.ts": importer("z"),
      // A test file that had its turn is not evaluated for the file that imports it.
      "last.test.ts": `
import { test, expect } from "bun:test";
import { fixture } from "./a.test";
test("last", () => {
  expect(fixture).toBe("a");
});
`,
    });

    const { passed, stdout, stderr, exitCode } = await run(String(dir), [
      "./a.test.ts",
      "./src/thing.ts",
      "./z.test.ts",
      "./last.test.ts",
    ]);
    expect(stderr).toContain(" 4 pass");
    expect(passed).toEqual(["a", "last", "thing in source", "z"]);
    expect(loaded(stdout)).toEqual(["LOAD thing", "LOAD factory", "LOAD lazy", "LOAD thing"]);
    expect(exitCode).toBe(0);
  });

  test("a module that imports the file back is evaluated with it for the turn", async () => {
    using dir = tempDir("in-source", {
      "src/even.ts": `
import { isOdd } from "./odd";
console.log("LOAD even");
export const calls = { count: 0 };
export const isEven = (n: number): boolean => {
  calls.count++;
  return n === 0 || isOdd(n - 1);
};

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;
  test("even in source", () => {
    expect(isEven(4)).toBe(true);
    // 4, 2 and 0 came to this copy: the copy of odd.ts that it imports calls no other.
    expect(calls.count).toBe(3);
  });
}
`,
      "src/odd.ts": `import { isEven } from "./even";\nconsole.log("LOAD odd");\nexport const isOdd = (n: number): boolean => n !== 0 && isEven(n - 1);\n`,
      "a.test.ts": `
import { test, expect } from "bun:test";
import { isOdd } from "./src/odd";
test("a", () => {
  expect(isOdd(3)).toBe(true);
});
`,
    });

    const { passed, stdout, stderr, exitCode } = await run(String(dir), ["./a.test.ts", "./src/even.ts"]);
    expect(stderr).toContain(" 2 pass");
    expect(passed).toEqual(["a", "even in source"]);
    expect(loaded(stdout).sort()).toEqual(["LOAD even", "LOAD even", "LOAD odd", "LOAD odd"]);
    expect(exitCode).toBe(0);
  });

  test("a block that throws fails its file and no other", async () => {
    const importer = (name: string) => `
import { test, expect } from "bun:test";
import { add } from "./src/math";
test("${name}", () => {
  expect(add(1, 2)).toBe(3);
});
`;
    using dir = tempDir("in-source", {
      "src/math.ts": `
export const add = (a: number, b: number) => a + b;

if (import.meta.vitest) {
  throw new Error("thrown in the block");
}
`,
      "a.test.ts": importer("a"),
      "z.test.ts": importer("z"),
    });

    for (const { passed, stderr, exitCode } of await Promise.all([
      run(String(dir), ["./a.test.ts", "./src/math.ts", "./z.test.ts"]),
      run(String(dir), ["./src/math.ts", "./a.test.ts", "./z.test.ts"]),
    ])) {
      expect(stderr).toContain("error: thrown in the block");
      expect(stderr).toContain(" 2 pass");
      expect(passed).toEqual(["a", "z"]);
      expect(exitCode).toBe(1);
    }
  });

  test("a test file can mock the file, before its turn and after", async () => {
    const real = (name: string) => `
import { test, expect } from "bun:test";
import { user } from "./src/user";
test("${name}", () => {
  expect(user()).toBe("real");
});
`;
    using dir = tempDir("in-source", {
      "src/api.ts": `
export const fetchUser = () => "real";

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;
  test("api in source", () => {
    expect(fetchUser()).toBe("real");
  });
}
`,
      "src/user.ts": `import { fetchUser } from "./api";\nexport const user = () => fetchUser();\n`,
      "before.test.ts": real("before"),
      "after.test.ts": real("after"),
      "mocked.test.ts": `
import { mock, test, expect } from "bun:test";
mock.module("./src/api", () => ({ fetchUser: () => "mocked" }));
const { user } = await import("./src/user");
test("mocked", () => {
  expect(user()).toBe("mocked");
});
`,
    });

    const [mockedLater, mockedFirst] = await Promise.all([
      run(String(dir), ["./before.test.ts", "./src/api.ts", "./mocked.test.ts", "./after.test.ts"]),
      run(String(dir), ["./mocked.test.ts", "./src/api.ts", "./after.test.ts"]),
    ]);
    expect(mockedLater.stderr).toContain(" 4 pass");
    expect(mockedLater.passed).toEqual(["after", "api in source", "before", "mocked"]);
    expect(mockedLater.exitCode).toBe(0);
    expect(mockedFirst.stderr).toContain(" 3 pass");
    expect(mockedFirst.passed).toEqual(["after", "api in source", "mocked"]);
    expect(mockedFirst.exitCode).toBe(0);
  });

  test("the tests of the file can mock a module, and the file is a module like any other afterwards", async () => {
    using dir = tempDir("in-source", {
      "src/counter.ts": `
export let count = 0;
export const inc = () => ++count;
export const send = async () => (await import("./transport")).send();

if (import.meta.vitest) {
  const { test, expect, vi } = import.meta.vitest;
  test("counter in source", async () => {
    vi.doMock("./transport", () => ({ send: () => "mocked" }));
    expect(await send()).toBe("mocked");
    expect(inc()).toBe(1);
  });
}
`,
      "src/transport.ts": `export const send = () => "sent";\n`,
      "z.test.ts": `
import { test, expect } from "bun:test";
import { count, inc, send } from "./src/counter";
test("z", async () => {
  expect(await send()).toBe("sent");
  // A binding of the module, and not a copy of what it was.
  expect([count, inc(), count]).toEqual([0, 1, 1]);
});
`,
    });

    const [once, twice] = await Promise.all([
      run(String(dir), ["./src/counter.ts", "./z.test.ts"]),
      run(String(dir), ["--rerun-each=2", "./src/counter.ts"]),
    ]);
    expect(once.stderr).toContain(" 2 pass");
    expect(once.passed).toEqual(["counter in source", "z"]);
    expect(once.exitCode).toBe(0);
    expect(twice.stderr).toContain(" 2 pass");
    expect(twice.passed).toEqual(["counter in source", "counter in source"]);
    expect(twice.exitCode).toBe(0);
  });

  test("a preload that mocks the file fails the file, where no test of it would run", async () => {
    using dir = tempDir("in-source", {
      "bunfig.toml": `[test]\npreload = ["./setup.ts"]\n`,
      "setup.ts": `import { mock } from "bun:test";\nmock.module("./src/db.ts", () => ({ query: () => "stubbed" }));\n`,
      "src/db.ts": `
export const query = () => "real";

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;
  test("db in source", () => {
    expect(query()).toBe("real");
  });
}
`,
      "a.test.ts": `
import { test, expect } from "bun:test";
import { query } from "./src/db";
test("a", () => {
  expect(query()).toBe("stubbed");
});
`,
    });

    const { passed, stderr, exitCode } = await run(String(dir), ["./a.test.ts", "./src/db.ts"]);
    expect(stderr).toContain("error: A preload mocks ");
    expect(stderr).toContain(`db.ts", so its in-source tests cannot run`);
    expect(stderr).toContain(" 1 pass");
    expect(passed).toEqual(["a"]);
    expect(exitCode).toBe(1);
  });

  test("a copy of the test file is not the test file", async () => {
    using dir = tempDir("in-source", {
      "src/self.ts": `
const kinds: string[] = ((globalThis as any).kinds ??= []);
kinds.push(typeof import.meta.vitest);
export const readLater = () => typeof import.meta.vitest;

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;
  test("self in source", async () => {
    // The copy that first.test.ts imported reads what it read then, also in the turn of its file.
    const first = (globalThis as any).first;
    expect(first).not.toBe(readLater);
    expect([first(), readLater()]).toEqual(["undefined", "object"]);
    await import("./self.ts?copy");
    using graph = new Bun.ModuleGraph();
    await graph.import(import.meta.path);
    expect(kinds).toEqual(["undefined", "object", "undefined", "undefined"]);
  });
}
`,
      "first.test.ts": `
import { test, expect } from "bun:test";
import { readLater } from "./src/self";
(globalThis as any).first = readLater;
test("first", () => {
  expect(readLater()).toBe("undefined");
});
`,
      // The copy that ran the tests is gone, and the one of first.test.ts is back.
      "last.test.ts": `
import { test, expect } from "bun:test";
import { readLater } from "./src/self";
test("last", () => {
  expect(readLater).toBe((globalThis as any).first);
  expect((globalThis as any).kinds).toHaveLength(4);
});
`,
    });

    const { passed, stderr, exitCode } = await run(String(dir), ["./first.test.ts", "./src/self.ts", "./last.test.ts"]);
    expect(stderr).toContain(" 3 pass");
    expect(passed).toEqual(["first", "last", "self in source"]);
    expect(exitCode).toBe(0);
  });

  // One at a time: a debug build takes seconds to load each file's modules afresh.
  test.serial.each([
    ["in one process", []],
    ["--isolate", ["--isolate"]],
    ["--isolate=modules", ["--isolate=modules"]],
    ["--parallel=2", ["--parallel=2"]],
  ] as [string, string[]][])(
    "a preload that imports the file has its own copy, without the tests: %s",
    async (mode, flags) => {
      using dir = tempDir("in-source", {
        "bunfig.toml": `[test]\npreload = ["./setup.ts"]\n`,
        "setup.ts": `
import { beforeEach } from "bun:test";
import { items } from "./src/store";
beforeEach(() => {
  items.length = 0;
});
`,
        "src/store.ts": `
console.log("LOAD store as", typeof import.meta.vitest);
export const items: string[] = [];

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;
  test("store in source", () => {
    expect(items).toEqual([]);
  });
}
`,
        "other.test.ts": `
import { test, expect } from "bun:test";
import { items } from "./src/store";
test("other", () => {
  items.push("other");
  expect(items).toEqual(["other"]);
});
test("other again", () => {
  expect(items).toEqual([]);
});
`,
      });

      const { passed, stdout, stderr, exitCode } = await run(String(dir), [
        ...flags,
        "./src/store.ts",
        "./other.test.ts",
      ]);
      expect(stderr).toContain(" 3 pass");
      expect(stderr).toContain(" 0 fail");
      expect(passed).toEqual(["other", "other again", "store in source"]);
      // What a worker prints comes out of the stderr of the run.
      if (mode !== "--parallel=2") {
        expect(loaded(stdout).filter(line => line === "LOAD store as object")).toHaveLength(1);
      }
      expect(exitCode).toBe(0);
    },
  );

  test("a CommonJS file that a test file required runs its tests too", async () => {
    using dir = tempDir("in-source", {
      "src/add.cjs": `
console.log("LOAD add");
exports.add = (a, b) => a + b;

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;
  test("add in source", () => {
    expect(exports.add(1, 2)).toBe(3);
  });
}
`,
      "a.test.ts": `
import { test, expect } from "bun:test";
const { add } = require("./src/add.cjs");
test("a", () => {
  expect(add(1, 1)).toBe(2);
});
`,
    });

    const [once, twice] = await Promise.all([
      run(String(dir), ["./a.test.ts", "./src/add.cjs"]),
      run(String(dir), ["--rerun-each=2", "./a.test.ts", "./src/add.cjs"]),
    ]);
    expect(once.stderr).toContain(" 2 pass");
    expect(once.passed).toEqual(["a", "add in source"]);
    expect(loads(once.stdout, "add")).toBe(2);
    expect(once.exitCode).toBe(0);
    // The one that a.test.ts required, and one for each run of the file.
    expect(twice.stderr).toContain(" 4 pass");
    expect(twice.passed).toEqual(["a", "a", "add in source", "add in source"]);
    expect(loads(twice.stdout, "add")).toBe(3);
    expect(twice.exitCode).toBe(0);
  });

  test("a path that is not ASCII", async () => {
    using dir = tempDir("in-source", {
      "bunfig.toml": `[test]\nincludeSource = ["src/**"]\n`,
      "src/数学-café.ts": source("math"),
      "a.test.ts": `
import { test, expect } from "bun:test";
import { math } from "./src/数学-café";
test("a", () => {
  expect(math(1, 1)).toBe(2);
});
`,
    });

    const [scanned, named] = await Promise.all([
      run(String(dir)),
      run(String(dir), ["./a.test.ts", "./src/数学-café.ts"]),
    ]);
    expect(scanned.stderr).toContain(" 2 pass");
    expect(scanned.files).toEqual(["a.test.ts", "src/数学-café.ts"]);
    expect(scanned.exitCode).toBe(0);
    expect(named.stderr).toContain(" 2 pass");
    expect(named.passed).toEqual(["a", "math in source"]);
    expect(loads(named.stdout, "math")).toBe(2);
    expect(named.exitCode).toBe(0);
  });

  // One at a time: a debug build takes seconds to load each file's modules afresh.
  test.serial.each([
    ["--isolate"],
    ["--isolate=modules"],
    ["--parallel=2"],
    ["--parallel=2 --no-isolate"],
    ["--rerun-each=2"],
  ])("with %s", async flags => {
    using dir = tempDir("in-source", {
      "bunfig.toml": `[test]\nincludeSource = ["src/**"]\n`,
      "a.test.ts": `
import { test, expect } from "bun:test";
import { add } from "./src/add";
test("a", () => {
  expect(add(1, 1)).toBe(2);
});
`,
      "src/add.ts": source("add", `import { sub } from "./sub";\nexport { sub };`),
      "src/sub.ts": source("sub"),
    });

    const { passed, stderr, exitCode } = await run(String(dir), flags.split(" "));
    const twice = flags === "--rerun-each=2";
    expect(stderr).toContain(twice ? " 6 pass" : " 3 pass");
    expect(stderr).toContain(" 0 fail");
    const once = ["a", "add in source", "sub in source"];
    expect(passed).toEqual(twice ? [...once, ...once].sort() : once);
    expect(exitCode).toBe(0);
  });

  test("coverageSkipTestFiles keeps a source file with tests in the report", async () => {
    using dir = tempDir("in-source", {
      "bunfig.toml": `[test]\nincludeSource = ["src/**"]\ncoverage = true\ncoverageSkipTestFiles = true\n`,
      "src/math.ts": source("math"),
      "src/math.test.ts": `
import { test, expect } from "bun:test";
import { math } from "./math";
test("math", () => {
  expect(math(2, 2)).toBe(4);
});
`,
    });

    const { files, stderr, exitCode } = await run(String(dir));
    expect(stderr).toContain(" 2 pass");
    expect(files).toEqual(["src/math.test.ts", "src/math.ts"]);
    const covered = stderr
      .split("\n")
      .filter(line => line.includes("|"))
      .map(line => line.split("|")[0].trim().replaceAll("\\", "/"))
      .filter(file => file !== "File" && file !== "All files" && !/^-+$/.test(file));
    expect(covered).toEqual(["src/math.ts"]);
    expect(exitCode).toBe(0);
  });

  test.each([
    [`includeSource = 1`, "includeSource must be a string or array of strings"],
    [`includeSource = ["src/**", 1]`, "includeSource must be a string or array of strings"],
    [`includeSource = [""]`, "includeSource cannot be an empty string"],
  ])("bunfig: %s is an error", async (line, message) => {
    using dir = tempDir("in-source", {
      "bunfig.toml": `[test]\n${line}\n`,
      "a.test.ts": passing("a"),
    });

    const { stderr, exitCode } = await run(String(dir));
    expect(stderr).toContain(message);
    expect(stderr).not.toContain(" 1 pass");
    expect(exitCode).toBe(1);
  });

  test("a run that finds no test says what makes a source file a test file", async () => {
    using dir = tempDir("in-source", {
      "bunfig.toml": `[test]\nincludeSource = ["src/**"]\n`,
      "src/plain.ts": `export const plain = 1;\n`,
    });

    const { stderr, exitCode } = await run(String(dir));
    expect(stderr).toContain("No tests found!");
    expect(stderr).toContain(
      `note: A file that includeSource names is a test file if it has "import.meta.vitest" in it`,
    );
    expect(exitCode).toBe(1);
  });

  test("a define of import.meta.vitest keeps the tests out of a bundle, and is not for bun test", async () => {
    // The [define] of bunfig.toml is for every command, and the flag is for one.
    using configured = tempDir("in-source", {
      "bunfig.toml": `[define]\n"import.meta.vitest" = "undefined"\n`,
      "math.ts": source("math"),
    });
    using plain = tempDir("in-source", { "math.ts": source("math") });

    const [built, tested, testedWithFlag] = await Promise.all([
      bun(String(configured), "build", "./math.ts"),
      run(String(configured), ["./math.ts"]),
      run(String(plain), ["--define", "import.meta.vitest=undefined", "./math.ts"]),
    ]);
    expect(built.stderr).toBe("");
    expect(built.stdout).toContain("function math(");
    expect(built.stdout).not.toContain("in source");
    expect(built.stdout).not.toContain("vitest");
    expect(built.exitCode).toBe(0);

    for (const { passed, stderr, exitCode } of [tested, testedWithFlag]) {
      expect(stderr).toContain(" 1 pass");
      expect(passed).toEqual(["math in source"]);
      expect(exitCode).toBe(0);
    }
  });
});

function runFiles(files: Record<string, string>, ...args: string[]) {
  return runFilesWithEnv({}, files, ...args);
}

async function runFilesWithEnv(env: Record<string, string>, files: Record<string, string>, ...args: string[]) {
  using dir = tempDir("bun-test-waits", files);
  await using proc = Bun.spawn({
    cmd: [bunExe(), "test", ...args],
    env: { ...bunEnv, ...env },
    cwd: String(dir),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  return {
    stdout,
    stderr,
    errors: stderr
      .split(/\r?\n/)
      .filter(line => /^(error|note): /.test(line))
      .map(line => line.replace(/"[^"]*[\\/]([^"\\/]+)"/g, '"$1"')),
    counts: stderr.match(/^ \d+ (pass|fail)$/gm),
    exitCode,
  };
}

// No test has started yet, so no test timeout can end these waits.
describe.concurrent("a test file that can never finish loading", () => {
  const nothingLeft = "note: the event loop is empty, so nothing can settle it anymore";
  const neverLoads = `
    import { test } from "bun:test";
    await new Promise(() => {});
    test("never registered", () => {});
  `;
  const passes = `
    import { test } from "bun:test";
    test("passes", () => {});
  `;

  test.each([[[]], [["--isolate"]], [["--parallel=2"]], [["--parallel=2", "--isolate"]]])(
    "fails immediately and the run continues %j",
    async flags => {
      const { errors, counts, exitCode } = await runFiles(
        { "a.test.ts": neverLoads, "b.test.ts": passes, "c.test.ts": passes },
        ...flags,
      );
      expect({ errors, counts, exitCode }).toEqual({
        errors: [
          'error: "a.test.ts" never finished loading',
          nothingLeft,
          'note: unsettled top-level await in "a.test.ts"',
        ],
        counts: [" 2 pass", " 1 fail"],
        exitCode: 1,
      });
    },
  );

  test("once the last timer has fired", async () => {
    const { errors, counts, exitCode } = await runFiles({
      "a.test.ts": `
        await new Promise(() => setTimeout(() => console.log("fired"), 1));
      `,
    });
    expect({ errors, counts, exitCode }).toEqual({
      errors: [
        'error: "a.test.ts" never finished loading',
        nothingLeft,
        'note: unsettled top-level await in "a.test.ts"',
      ],
      counts: [" 0 pass", " 1 fail"],
      exitCode: 1,
    });
  });

  // Both are pipes here, and their writers register with the event loop. An idle writer must not count as work left.
  test.each([
    ["process.stdout", []],
    ["process.stderr", []],
    [`process.stdout.write("written\\n")`, []],
    ["process.stdout", ["--isolate"]],
    ["process.stdout", ["--parallel=2"]],
  ] as [string, string[]][])("after %s %j", async (touch, flags) => {
    const { errors, counts, exitCode } = await runFiles(
      {
        "a.test.ts": `
          ${touch};
          await new Promise(() => {});
        `,
        "b.test.ts": passes,
      },
      ...flags,
    );
    expect({ errors, counts, exitCode }).toEqual({
      errors: [
        'error: "a.test.ts" never finished loading',
        nothingLeft,
        'note: unsettled top-level await in "a.test.ts"',
      ],
      counts: [" 1 pass", " 1 fail"],
      exitCode: 1,
    });
  });

  test("names the modules that wait, in the order they were evaluated, not their importers", async () => {
    const { errors, counts, exitCode } = await runFiles({
      "a.test.ts": `
        import "./middle.ts";
      `,
      "middle.ts": `
        import "./y.ts";
      `,
      "y.ts": `
        export const y = 1;
        await import("./x.ts");
      `,
      "x.ts": `
        export const x = 1;
        await import("./y.ts");
      `,
    });
    expect({ errors, counts, exitCode }).toEqual({
      errors: [
        'error: "a.test.ts" never finished loading',
        nothingLeft,
        'note: unsettled top-level await in "y.ts"',
        'note: unsettled top-level await in "x.ts"',
      ],
      counts: [" 0 pass", " 1 fail"],
      exitCode: 1,
    });
  });

  test("names at most five modules", async () => {
    const files: Record<string, string> = { "a.test.ts": "" };
    for (let i = 0; i < 7; i++) {
      files["a.test.ts"] += `import "./dep${i}.ts";\n`;
      files[`dep${i}.ts`] = "await new Promise(() => {});";
    }
    const { errors } = await runFiles(files);
    expect(errors).toEqual([
      'error: "a.test.ts" never finished loading',
      nothingLeft,
      ...[0, 1, 2, 3, 4].map(i => `note: unsettled top-level await in "dep${i}.ts"`),
      "note: and 2 more",
    ]);
  });

  test("names a module whose onLoad() plugin never settles", async () => {
    const { errors, counts, exitCode } = await runFiles({
      "a.test.ts": `
        Bun.plugin({
          name: "stuck",
          setup(build) {
            build.onLoad({ filter: /stuck\\.ts$/ }, () => new Promise(() => {}));
          },
        });
        await import("./importer.ts");
      `,
      "importer.ts": `
        import "./stuck.ts";
      `,
      "stuck.ts": "",
    });
    expect({ errors, counts, exitCode }).toEqual({
      errors: [
        'error: "a.test.ts" never finished loading',
        nothingLeft,
        'note: unsettled top-level await in "a.test.ts"',
        'note: an onLoad() plugin or a mock.module() factory never settled for "stuck.ts"',
      ],
      counts: [" 0 pass", " 1 fail"],
      exitCode: 1,
    });
  });

  test("the next file re-evaluates the modules it left unfinished", async () => {
    const { stdout, errors, counts, exitCode } = await runFiles(
      {
        "a.test.ts": `
          globalThis.gate = new Promise(() => {});
          await import("./importer.ts");
        `,
        "b.test.ts": `
          import { test, expect } from "bun:test";
          globalThis.gate = Promise.resolve("open");
          const { gate } = await import("./importer.ts");
          test("gate", () => expect(gate).toBe("open"));
        `,
        "importer.ts": `
          export { gate } from "./gated.ts";
        `,
        "gated.ts": `
          console.log("evaluating gated.ts");
          export const gate = await globalThis.gate;
        `,
      },
      "./a.test.ts",
      "./b.test.ts",
    );
    expect({ stdout, errors: errors.slice(2), counts, exitCode }).toEqual({
      stdout: expect.stringMatching(/^(bun test .*\n)?evaluating gated.ts\nevaluating gated.ts\n$/),
      errors: ['note: unsettled top-level await in "a.test.ts"', 'note: unsettled top-level await in "gated.ts"'],
      counts: [" 1 pass", " 1 fail"],
      exitCode: 1,
    });
  });

  const mockNeverSettles = {
    "a.test.ts": `
      import { test, mock } from "bun:test";
      mock.module("./a.ts", async () => ({ ...(await import("./a.ts?actual")), a: await new Promise(() => {}) }));
      await import("./b.ts");
      test("never registered", () => {});
    `,
    "a.ts": `
      import { b } from "./b.ts";
      export const a = "real a";
      export const viaB = () => b;
    `,
    "b.ts": `
      import { a } from "./a.ts";
      export const b = "real b";
      export const viaA = () => a;
    `,
  };

  test("a mock.module() factory that never settles, for a module in an import cycle", async () => {
    const { stderr, counts, exitCode } = await runFiles(
      { ...mockNeverSettles, "b.test.ts": passes },
      "./a.test.ts",
      "./b.test.ts",
    );
    expect(stderr).toContain("a.test.ts");
    expect({ counts, exitCode }).toEqual({ counts: [" 1 pass", " 1 fail"], exitCode: 1 });
  });

  test("the next file gets the real modules of that cycle", async () => {
    const { counts, exitCode } = await runFiles(
      {
        ...mockNeverSettles,
        "b.test.ts": `
          import { test, expect } from "bun:test";
          import { viaA } from "./b.ts";
          test("real", () => expect(viaA()).toBe("real a"));
        `,
      },
      "./a.test.ts",
      "./b.test.ts",
    );
    expect({ counts, exitCode }).toEqual({ counts: [" 1 pass", " 1 fail"], exitCode: 1 });
  });

  test("a mock.module() factory for a loaded module that never settles", async () => {
    const { errors, counts, exitCode } = await runFiles(
      {
        "a.test.ts": `
          import { test, mock } from "bun:test";
          import "./dep.ts";
          mock.module("./dep.ts", () => new Promise(() => {}));
          test("never runs", () => console.log("ran"));
        `,
        "b.test.ts": passes,
        "dep.ts": "export const dep = 1;",
      },
      "./a.test.ts",
      "./b.test.ts",
    );
    expect({ errors, counts, exitCode }).toEqual({
      errors: ['error: A mock.module() factory never settled in "a.test.ts"', nothingLeft],
      counts: [" 1 pass", " 1 fail"],
      exitCode: 1,
    });
  });

  test("--preload", async () => {
    const { errors, counts, exitCode } = await runFiles(
      { "preload.ts": "await new Promise(() => {});", "a.test.ts": passes },
      "--preload",
      "./preload.ts",
    );
    expect({ errors, counts, exitCode }).toEqual({
      errors: [
        "error: A preload never finished loading",
        nothingLeft,
        'note: unsettled top-level await in "preload.ts"',
      ],
      counts: [" 0 pass", " 1 fail"],
      exitCode: 1,
    });
  });

  test("--bail", async () => {
    const { stderr, errors, exitCode } = await runFiles(
      { "a.test.ts": neverLoads, "b.test.ts": passes },
      "--bail",
      "./a.test.ts",
      "./b.test.ts",
    );
    expect(errors[0]).toBe('error: "a.test.ts" never finished loading');
    expect(stderr).toContain("Bailed out after 1 failure");
    expect(stderr).not.toContain("b.test.ts");
    expect(exitCode).toBe(1);
  });

  test("waiting on a fake timer that nothing fires", async () => {
    const { errors, counts, exitCode } = await runFiles({
      "a.test.ts": `
        import { jest } from "bun:test";
        jest.useFakeTimers();
        await new Promise(resolve => setTimeout(resolve, 1));
      `,
    });
    expect({ errors, counts, exitCode }).toEqual({
      errors: [
        'error: "a.test.ts" never finished loading',
        nothingLeft,
        'note: unsettled top-level await in "a.test.ts"',
      ],
      counts: [" 0 pass", " 1 fail"],
      exitCode: 1,
    });
  });

  test("a test environment that never finishes closing", async () => {
    const { errors, counts, exitCode } = await runFiles(
      {
        "a.test.ts": passes,
        "b.test.ts": passes,
        "node_modules/happy-dom/package.json": JSON.stringify({ name: "happy-dom", main: "index.js" }),
        "node_modules/happy-dom/index.js": `
          exports.Window = class Window {
            document = {};
            happyDOM = { abort: () => new Promise(() => {}) };
            close() {}
          };
        `,
      },
      "--environment=happy-dom",
      "--isolate",
    );
    expect({ errors, counts, exitCode }).toEqual({
      errors: [
        "error: The test environment never finished closing",
        nothingLeft,
        "error: The test environment never finished closing",
        nothingLeft,
      ],
      counts: [" 2 pass", " 0 fail"],
      exitCode: 1,
    });
  });

  // An unref'd handle can still settle a promise, so the runner must wait for it, as Jest and vitest do.
  test.each(
    Object.entries({
      "timer": `await new Promise(resolve => setTimeout(resolve, 20, "ok"))`,
      "unref'd timer": `await new Promise(resolve => setTimeout(resolve, 20, "ok").unref())`,
      "unref'd interval": `await new Promise(resolve => {
        const interval = setInterval(() => (clearInterval(interval), resolve("ok")), 5).unref();
      })`,
      "immediate": `await new Promise(resolve => setImmediate(resolve, "ok"))`,
      "AbortSignal.timeout": `await new Promise(resolve => AbortSignal.timeout(20).addEventListener("abort", () => resolve("ok")))`,
      "Atomics.waitAsync": `(await Atomics.waitAsync(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20).value) && "ok"`,
      "subprocess": `(await Bun.spawn({ cmd: [process.execPath, "-e", ""], stdio: ["ignore", "ignore", "ignore"] }).exited) || "ok"`,
      "unref'd subprocess": `await (async () => {
        const child = Bun.spawn({ cmd: [process.execPath, "-e", ""], stdio: ["ignore", "ignore", "ignore"] });
        child.unref();
        return (await child.exited) || "ok";
      })()`,
      "output of an unref'd subprocess": `await (async () => {
        const child = require("node:child_process").spawn(process.execPath, ["-e", "console.log('ok'); setInterval(() => {}, 1000)"], {
          stdio: ["ignore", "pipe", "ignore"],
        });
        child.unref();
        const output = await new Promise(resolve => child.stdout.once("data", data => resolve(String(data).trim())));
        child.kill();
        return output;
      })()`,
      "fetch": `await (async () => {
        using server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
        return await (await fetch(server.url)).text();
      })()`,
      "unref'd socket": `await (async () => {
        using server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open: socket => void socket.end("ok"), data() {} } });
        server.unref();
        const { promise, resolve } = Promise.withResolvers();
        const socket = await Bun.connect({ hostname: "127.0.0.1", port: server.port, socket: { data: (_, data) => resolve(String(data)) } });
        socket.unref();
        return await promise;
      })()`,
      "worker": `await new Promise(resolve => {
        new Worker(URL.createObjectURL(new Blob(["postMessage('ok')"]))).onmessage = event => resolve(event.data);
      })`,
      "unref'd worker": `await new Promise(resolve => {
        const worker = new Worker(URL.createObjectURL(new Blob(["postMessage('ok')"])));
        worker.unref();
        worker.onmessage = event => resolve(event.data);
      })`,
      "file": `(await Bun.file(import.meta.path).text()) && "ok"`,
      "transpiling a big module on another thread": `(await import("./big.ts")).ok`,
    }),
  )("a file still waiting on real work isn't reported: %s", async (_, expression) => {
    const bigLine = "(function (a: number): number { return a + 1; });\n";
    const { errors, counts, exitCode } = await runFiles({
      "a.test.ts": `
        import { test, expect } from "bun:test";
        const result = ${expression};
        test("result", () => expect(result).toBe("ok"));
      `,
      "big.ts": `export const ok = "ok";\n` + Buffer.alloc(bigLine.length * 4_000, bigLine).toString(),
    });
    expect({ errors, counts, exitCode }).toEqual({ errors: [], counts: [" 1 pass", " 0 fail"], exitCode: 0 });
  });

  // macOS watchers miss changes made before their event stream starts, so keep writing until the run ends.
  // The writes come from here because a writer inside the test file would be one more thing to wait for.
  test.each([[[]], [["--isolate"]], [["--isolate=modules"]]])(
    "a file still waiting on real work isn't reported: unref'd fs.watch, with %j",
    async flags => {
      using dir = tempDir("bun-test-waits", {
        "a.test.ts": `
          import { test, expect } from "bun:test";
          import { watch } from "node:fs";
          const watcher = watch(import.meta.dir, { persistent: false });
          const result = await new Promise(resolve => watcher.once("change", () => resolve("ok")));
          watcher.close();
          test("result", () => expect(result).toBe("ok"));
        `,
      });
      await using proc = Bun.spawn({
        cmd: [bunExe(), "test", ...flags],
        env: bunEnv,
        cwd: String(dir),
        stdout: "ignore",
        stderr: "pipe",
      });
      const stderr = proc.stderr.text();
      let writes = 0;
      do {
        writeFileSync(join(String(dir), "changed.txt"), String(writes++));
      } while ((await Promise.race([proc.exited, Bun.sleep(10)])) === undefined);
      expect({ counts: (await stderr).match(/^ \d+ (pass|fail)$/gm), exitCode: await proc.exited }).toEqual({
        counts: [" 1 pass", " 0 fail"],
        exitCode: 0,
      });
    },
  );

  // Without pidfd_open(), a waiter thread waits for children instead of the event loop.
  test.skipIf(!isLinux)("waits for an unref'd subprocess on the waiter thread, but only until it exits", async () => {
    const { errors, counts, exitCode } = await runFilesWithEnv(
      { BUN_FEATURE_FLAG_FORCE_WAITER_THREAD: "1" },
      {
        "a.test.ts": `
          import { test, expect } from "bun:test";
          const child = Bun.spawn({ cmd: [process.execPath, "-e", ""], stdio: ["ignore", "ignore", "ignore"] });
          child.unref();
          const exitCode = await child.exited;
          test("exited", () => expect(exitCode).toBe(0));
        `,
        "b.test.ts": neverLoads,
      },
      "./a.test.ts",
      "./b.test.ts",
    );
    expect({ errors, counts, exitCode }).toEqual({
      errors: [
        'error: "b.test.ts" never finished loading',
        nothingLeft,
        'note: unsettled top-level await in "b.test.ts"',
      ],
      counts: [" 1 pass", " 1 fail"],
      exitCode: 1,
    });
  });

  test("a file that loads after an unhandled error isn't reported", async () => {
    const { errors, counts, exitCode } = await runFiles(
      {
        "a.test.ts": `
          Promise.reject(new Error("unhandled"));
        `,
        "b.test.ts": `
          import { test } from "bun:test";
          await new Promise(resolve => setTimeout(resolve, 1));
          test("passes", () => {});
        `,
      },
      "./a.test.ts",
      "./b.test.ts",
    );
    expect({ errors, counts, exitCode }).toEqual({
      errors: ["error: unhandled"],
      counts: [" 1 pass", " 0 fail"],
      exitCode: 1,
    });
  });

  // On Windows `bun test --watch` is a parent process that restarts the runner.
  test.skipIf(isWindows)("--watch reports it and keeps watching", async () => {
    using dir = tempDir("bun-test-waits-watch", { "a.test.ts": neverLoads });
    await using proc = Bun.spawn({
      cmd: [bunExe(), "test", "--watch", "--no-clear-screen"],
      env: bunEnv,
      cwd: String(dir),
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    const reader = proc.stderr.pipeThrough(new TextDecoderStream()).getReader();
    let output = "";
    async function waitFor(needle: string) {
      while (!output.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`exited before printing ${JSON.stringify(needle)}:\n${output}`);
        output += value;
      }
    }
    await waitFor("Ran 1 test across 1 file.");
    expect(output).toContain("never finished loading");
    expect(output).toContain(" 1 fail");

    output = "";
    writeFileSync(join(String(dir), "a.test.ts"), passes);
    await waitFor("Ran 1 test across 1 file.");
    expect(output).toContain(" 1 pass");
    expect(output).toContain(" 0 fail");
  });
});

// No test timeout ends these waits either.
describe.concurrent("a test file that can never finish running", () => {
  const nothingLeft = "note: the event loop is empty, so nothing can settle it anymore";
  const passes = `
    import { test } from "bun:test";
    test("passes", () => {});
  `;

  test("a describe() callback that never settles is reported and the run continues", async () => {
    const { stdout, errors, counts, exitCode } = await runFiles(
      {
        "a.test.ts": `
          import { describe, test } from "bun:test";
          describe("never settles", async () => {
            await new Promise(() => {});
            test("never registered", () => {});
          });
          describe("settles", () => {
            test("runs", () => console.log("ran"));
          });
        `,
        "b.test.ts": passes,
      },
      "./a.test.ts",
      "./b.test.ts",
    );
    expect({ stdout, errors, counts, exitCode }).toEqual({
      stdout: expect.stringMatching(/^(bun test .*\n)?ran\n$/),
      errors: ['error: A describe() callback never settled in "a.test.ts"', nothingLeft],
      counts: [" 2 pass", " 0 fail"],
      exitCode: 1,
    });
  });

  test("tests without a timeout that never settle fail and the run continues", async () => {
    const { stderr, errors, counts, exitCode } = await runFiles({
      "a.test.ts": `
        import { test } from "bun:test";
        test("first", () => new Promise(() => {}), 0);
        test("second", () => new Promise(() => {}), 0);
        test("third", () => {});
      `,
    });
    const neverSettled = ['error: A test or hook with no timeout never settled in "a.test.ts"', nothingLeft];
    expect({ results: stderr.match(/^\((pass|fail)\) \w+/gm), errors, counts, exitCode }).toEqual({
      results: ["(fail) first", "(fail) second", "(pass) third"],
      errors: [...neverSettled, ...neverSettled],
      counts: [" 1 pass", " 2 fail"],
      exitCode: 1,
    });
  });

  test.each([
    [
      "a hook",
      `
        import { afterEach, test } from "bun:test";
        afterEach(() => new Promise(() => {}), 0);
        test("first", () => {}, 0);
        test("second", () => {}, 0);
      `,
    ],
    [
      "concurrent tests",
      `
        import { test } from "bun:test";
        test.concurrent("first", () => new Promise(() => {}), 0);
        test.concurrent("second", () => new Promise(() => {}), 0);
      `,
    ],
  ])("the file stops at %s without a timeout that can never settle, and the run continues", async (_, contents) => {
    const { errors, counts, exitCode } = await runFiles(
      { "a.test.ts": contents, "b.test.ts": passes },
      "./a.test.ts",
      "./b.test.ts",
    );
    expect({ errors, counts, exitCode }).toEqual({
      errors: ['error: A test or hook with no timeout never settled in "a.test.ts"', nothingLeft],
      counts: [" 1 pass", " 0 fail"],
      exitCode: 1,
    });
  });
});

describe.concurrent("the runner sleeps while it waits", () => {
  const waitMs = 1000;
  const cpuMs = (stdout: string) => Number(stdout.match(/^cpu (\d+)$/m)?.[1]);
  const printCpu = `(usage => console.log("cpu " + Math.round((usage.user + usage.system) / 1000)))(process.cpuUsage(start))`;

  test("for a load that only an unref'd timer can settle", async () => {
    const { stdout, counts, exitCode } = await runFiles({
      "a.test.ts": `
        import { test } from "bun:test";
        const start = process.cpuUsage();
        await new Promise(resolve => setTimeout(resolve, ${waitMs}).unref());
        ${printCpu};
        test("passes", () => {});
      `,
    });
    expect(cpuMs(stdout)).toBeLessThan(waitMs / 2);
    expect({ counts, exitCode }).toEqual({ counts: [" 1 pass", " 0 fail"], exitCode: 0 });
  });

  test("for a test that times out with nothing on the event loop", async () => {
    const { stdout, counts, exitCode } = await runFiles({
      "a.test.ts": `
        import { test } from "bun:test";
        let start;
        test("times out", async () => {
          start = process.cpuUsage();
          await new Promise(() => {});
        }, ${waitMs});
        test("passes", () => ${printCpu});
      `,
    });
    expect(cpuMs(stdout)).toBeLessThan(waitMs / 2);
    expect({ counts, exitCode }).toEqual({ counts: [" 1 pass", " 1 fail"], exitCode: 1 });
  });

  test("for a hook that times out after fake timers were switched off", async () => {
    const { stdout, counts, exitCode } = await runFiles(
      {
        "a.test.ts": `
          import { test, beforeEach, afterEach, afterAll, jest } from "bun:test";
          let start;
          beforeEach(() => void jest.useFakeTimers());
          afterEach(async () => {
            jest.useRealTimers();
            start = process.cpuUsage();
            await new Promise(() => {});
          });
          afterAll(() => ${printCpu});
          test("arms a faked timer", () => void setTimeout(() => {}, 1));
        `,
      },
      `--timeout=${waitMs}`,
    );
    expect(cpuMs(stdout)).toBeLessThan(waitMs / 2);
    expect({ counts, exitCode }).toEqual({ counts: [" 0 pass", " 1 fail"], exitCode: 1 });
  });
});

describe.concurrent("the next test doesn't start inside the call that ended the previous test", () => {
  const results = (stderr: string) => stderr.match(/^\((pass|fail)\) [\w ]+/gm)?.map(line => line.trimEnd());

  test.each(
    Object.entries({
      "reportError()": `reportError(new Error("reported"));`,
      "done(error)": `done(new Error("reported"));`,
      "dispatchEvent() to a listener that throws": `
        const target = new EventTarget();
        target.addEventListener("event", () => {
          throw new Error("reported");
        });
        target.dispatchEvent(new Event("event"));
      `,
      "vi.advanceTimersByTime() to an abort listener that throws": `
        vi.useFakeTimers();
        AbortSignal.timeout(5).addEventListener("abort", () => {
          throw new Error("reported");
        });
        vi.advanceTimersByTime(10);
        vi.useRealTimers();
      `,
    }),
  )("%s", async (_, call) => {
    const { stderr, errors, exitCode } = await runFiles({
      "a.test.ts": `
        import { expect, test, vi } from "bun:test";
        let isCalling = false;
        test("ends", done => {
          setTimeout(() => {
            isCalling = true;
            ${call}
            isCalling = false;
          });
        });
        test("next", () => expect(isCalling).toBe(false));
      `,
    });
    expect({ results: results(stderr), errors, exitCode }).toEqual({
      results: ["(fail) ends", "(pass) next"],
      errors: ["error: reported"],
      exitCode: 1,
    });
  });

  test("Bun.spawnSync() that outlives the timeout of the test", async () => {
    const { stderr, exitCode } = await runFiles({
      "a.test.ts": `
        import { expect, test } from "bun:test";
        let isCalling = false;
        test("ends", done => {
          setTimeout(() => {
            isCalling = true;
            // The timeout of the test kills it.
            Bun.spawnSync({ cmd: [process.execPath, "-e", "setInterval(() => {}, 1e6)"] });
            isCalling = false;
          });
        }, 500);
        test("next", () => expect(isCalling).toBe(false));
      `,
    });
    expect({ results: results(stderr), exitCode }).toEqual({ results: ["(fail) ends", "(pass) next"], exitCode: 1 });
  });

  test("two rejections in one tick are both attributed to the running test", async () => {
    const { stderr, errors, exitCode } = await runFiles({
      "a.test.ts": `
        import { test } from "bun:test";
        test("rejects twice", done => {
          setTimeout(() => {
            Promise.reject(new Error("one"));
            Promise.reject(new Error("two"));
          });
        });
        test("next", async () => {
          await new Promise(resolve => setTimeout(resolve));
        });
      `,
    });
    expect({ results: results(stderr), errors, exitCode }).toEqual({
      results: ["(fail) rejects twice", "(pass) next"],
      errors: ["error: one", "error: two"],
      exitCode: 1,
    });
  });
});

describe.concurrent("an error that arrives while a test file loads", () => {
  const results = (stderr: string) => stderr.match(/^\((pass|fail)\) [\w >]+/gm)?.map(line => line.trimEnd());
  // Loading resumes one event-loop turn after the error.
  const file = (error: string) => `
    import { describe, test } from "bun:test";
    test("registered before", () => {});
    await new Promise(resolve => {
      setTimeout(() => {
        setTimeout(resolve);
        ${error}
      });
    });
    test("registered after", () => {});
    test("fails", () => {
      throw new Error("of the test");
    });
    describe("block", () => {
      test("test", () => {});
    });
  `;
  const all = ["(pass) registered before", "(pass) registered after", "(fail) fails", "(pass) block > test"];

  test.each(
    Object.entries({
      "an unhandled rejection": `Promise.reject(new Error("stray"));`,
      "an uncaught exception": `throw new Error("stray");`,
      "reportError()": `reportError(new Error("stray"));`,
    }),
  )("%s is reported, and the file's tests run", async (_, error) => {
    const { stderr, errors, exitCode } = await runFiles({ "a.test.ts": file(error) });
    expect({ results: results(stderr), errors, exitCode }).toEqual({
      results: all,
      errors: ["error: stray", "error: of the test"],
      exitCode: 1,
    });
    expect(stderr).toContain("Unhandled error between tests");
  });

  test("from code the previous file left behind is reported, and the file's tests run", async () => {
    const { stderr, errors, exitCode } = await runFiles(
      {
        "a.test.ts": `
          import { test } from "bun:test";
          test("leaves a function", () => {
            globalThis.left = () => Promise.reject(new Error("stray"));
          });
        `,
        "b.test.ts": file(`globalThis.left();`),
      },
      "./a.test.ts",
      "./b.test.ts",
    );
    expect({ results: results(stderr), errors, exitCode }).toEqual({
      results: ["(pass) leaves a function", ...all],
      errors: ["error: stray", "error: of the test"],
      exitCode: 1,
    });
  });
});

describe.concurrent("a task that is queued when the last step of a file ends", () => {
  // The results and errors that each file printed, by the header of the file. --parallel prints a header again
  // each time the output goes back to its file.
  function report(stderr: string) {
    const files: Record<string, string[]> = {};
    let file: string[] = [];
    for (const line of stderr.split(/\r?\n/)) {
      if (/^\S+\.test\.ts:/.test(line)) file = files[line.trimEnd()] ??= [];
      else if (/^(\((pass|fail|skip|todo)\) |# Unhandled error between tests$|error: )/.test(line))
        file.push(line.replace(/ \[[\d.]+ms\]$/, ""));
    }
    return files;
  }
  const imports = `import { afterAll, afterEach, expect, test } from "bun:test";`;
  // A task delivers the message. The handler throws, so the report shows whether the task ran.
  const channel = `
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      throw new Error("from the task");
    };
  `;
  // The timer callback queues the task and then ends the test or hook.
  const inTimer = (end: string) => `
    setTimeout(() => {
      port2.postMessage(0);
      ${end}
    }, 0);
  `;
  const awaitsTimer = `
    ${channel}
    await new Promise(resolve => {
      ${inTimer("resolve();")}
    });
  `;
  const one = `test("one", async () => {${awaitsTimer}});`;
  const fromTheTask = ["# Unhandled error between tests", "error: from the task"];

  test.each(
    Object.entries<[tests: string, results: string[]]>({
      "a timer ends the last test": [one, ["(pass) one"]],
      "Bun.sleep() ends the last test": [
        `test("one", async () => {
          ${channel}
          await Bun.sleep(1);
          port2.postMessage(0);
        });`,
        ["(pass) one"],
      ],
      "an immediate ends the last test": [
        `test("one", async () => {
          ${channel}
          await new Promise(resolve => {
            setImmediate(() => {
              port2.postMessage(0);
              resolve();
            });
          });
        });`,
        ["(pass) one"],
      ],
      "done() ends the last test": [
        `test("one", done => {
          ${channel}
          ${inTimer("done();")}
        });`,
        ["(pass) one"],
      ],
      "a socket's data callback ends the last test": [
        `test("one", async () => {
          ${channel}
          const opened = Promise.withResolvers();
          const received = Promise.withResolvers();
          using server = Bun.listen({
            hostname: "127.0.0.1",
            port: 0,
            socket: { open: opened.resolve, data() {} },
          });
          const client = await Bun.connect({
            hostname: "127.0.0.1",
            port: server.port,
            socket: {
              data() {
                port2.postMessage(0);
                received.resolve();
              },
            },
          });
          (await opened.promise).write("x");
          await received.promise;
          client.end();
        });`,
        ["(pass) one"],
      ],
      "afterEach is the last hook": [
        `afterEach(async () => {${awaitsTimer}});
        test("one", () => {});`,
        ["(pass) one"],
      ],
      "afterAll is the last hook": [
        `afterAll(async () => {${awaitsTimer}});
        test("one", () => {});`,
        ["(pass) one"],
      ],
      "only tests that don't wait follow": [
        `${one}
        test("synchronous", () => {});
        test.skip("skipped", () => {});
        test.todo("todo");`,
        ["(pass) one", "(pass) synchronous", "(skip) skipped", "(todo) todo"],
      ],
      // The file stays open for the matcher after its last test.
      "a matcher that nothing awaits settles last": [
        `let settle;
        expect(new Promise(resolve => (settle = resolve))).resolves.toBe(1);
        test("one", () => {
          ${channel}
          ${inTimer("settle(1);")}
        });`,
        ["(pass) one"],
      ],
    }),
  )("runs when %s", async (_, [tests, results]) => {
    const { stderr, exitCode } = await runFiles({ "a.test.ts": `${imports}\n${tests}` });
    expect({ report: report(stderr), exitCode }).toEqual({
      report: { "a.test.ts:": [...results, ...fromTheTask] },
      exitCode: 1,
    });
  });

  test.each([[[]], [["--isolate"]], [["--parallel=2"]]])("is reported under its own file %j", async flags => {
    const { stderr, exitCode } = await runFiles(
      {
        "a.test.ts": `${imports}\n${one}`,
        "b.test.ts": `
          import { test } from "bun:test";
          test("last", () => {});
        `,
      },
      ...flags,
      "./a.test.ts",
      "./b.test.ts",
    );
    const files = report(stderr);
    // A --parallel worker sends a result and an error through two pipes, so only the file of each line is fixed.
    for (const lines of Object.values(files)) lines.sort();
    expect({ report: files, exitCode }).toEqual({
      report: { "a.test.ts:": ["(pass) one", ...fromTheTask].sort(), "b.test.ts:": ["(pass) last"] },
      exitCode: 1,
    });
  });

  test("is reported in each run of --rerun-each", async () => {
    const { stderr, exitCode } = await runFiles({ "a.test.ts": `${imports}\n${one}` }, "--rerun-each=2");
    expect({ report: report(stderr), exitCode }).toEqual({
      report: {
        "a.test.ts: (run #1)": ["(pass) one", ...fromTheTask],
        "a.test.ts: (run #2)": ["(pass) one", ...fromTheTask],
      },
      exitCode: 1,
    });
  });

  test("runs before the immediates, and the file doesn't wait for a timer that it sets", async () => {
    const { stdout, exitCode } = await runFiles({
      "a.test.ts": `
        import { test } from "bun:test";
        test("one", async () => {
          const { port1, port2 } = new MessageChannel();
          port1.onmessage = () => {
            console.log("task");
            setImmediate(() => console.log("immediate of the task"));
            setTimeout(() => console.log("timer of the task"), 0);
          };
          await new Promise(resolve => {
            setTimeout(() => {
              port2.postMessage(0);
              setImmediate(() => console.log("immediate"));
              resolve();
            }, 0);
          });
        });
      `,
    });
    expect({ stdout: stdout.split(/\r?\n/).filter(line => line && !line.startsWith("bun test ")), exitCode }).toEqual({
      stdout: ["task", "immediate", "immediate of the task"],
      exitCode: 0,
    });
  });

  const logs = `
    import { test, vi } from "bun:test";
    process.on("beforeExit", () => console.log("beforeExit"));
    test("one", async () => {
      vi.stubGlobal("stubbed", true);
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => {
        console.log("task, stubbed:", globalThis.stubbed);
        port1.close();
      };
      await new Promise(resolve => {
        setTimeout(() => {
          port2.postMessage(0);
          setImmediate(() => console.log("immediate"));
          resolve();
        }, 0);
      });
    });
  `;
  const last = `
    import { test } from "bun:test";
    test("last", () => {});
  `;

  test("runs before the cleanup of its file", async () => {
    const files = { "a.test.ts": logs, "b.test.ts": last };
    const { stdout, exitCode } = await runFiles(files, "./a.test.ts", "./b.test.ts");
    expect({ stdout: stdout.split(/\r?\n/).filter(line => line && !line.startsWith("bun test ")), exitCode }).toEqual({
      stdout: ["task, stubbed: true", "immediate"],
      exitCode: 0,
    });
  });

  test("runs before the one beforeExit event of BUN_TEST_DRAIN_EVENT_LOOP", async () => {
    const { stdout, exitCode } = await runFilesWithEnv({ BUN_TEST_DRAIN_EVENT_LOOP: "1" }, { "a.test.ts": logs });
    expect({ stdout: stdout.split(/\r?\n/).filter(line => line && !line.startsWith("bun test ")), exitCode }).toEqual({
      stdout: ["task, stubbed: true", "immediate", "beforeExit"],
      exitCode: 0,
    });
  });

  // The callback that queues the task ends the test with an error.
  test.each(
    Object.entries<[tests: string, results: string[], flags?: string[]]>({
      "a test that throws": [
        `test("one", async () => {
          ${channel}
          await new Promise(() => {
            ${inTimer(`throw new Error("of the test");`)}
          });
        });`,
        ["error: of the test", "(fail) one"],
      ],
      "a test that calls done(error)": [
        `test("one", done => {
          ${channel}
          ${inTimer(`done(new Error("of the test"));`)}
        });`,
        ["error: of the test", "(fail) one"],
      ],
      "a test.failing() test that calls done(error)": [
        `test.failing("one", done => {
          ${channel}
          ${inTimer(`done(new Error("of the test"));`)}
        });`,
        ["(pass) one"],
      ],
      "a test.todo() test that calls done(error), with --todo": [
        `test.todo("one", done => {
          ${channel}
          ${inTimer(`done(new Error("of the test"));`)}
        });`,
        ["error: of the test", "(todo) one"],
        ["--todo"],
      ],
      "a test that calls done(error) and passes on its retry": [
        `let attempt = 0;
        test("one", done => {
          if (++attempt === 2) return done();
          ${channel}
          ${inTimer(`done(new Error("of the test"));`)}
        }, { retry: 1 });`,
        ["error: of the test", "(pass) one (attempt 2)"],
      ],
    }),
  )("runs behind %s", async (_, [tests, results, flags = []]) => {
    const { stderr, exitCode } = await runFiles({ "a.test.ts": `${imports}\n${tests}` }, ...flags);
    expect({ report: report(stderr), exitCode }).toEqual({
      report: { "a.test.ts:": [...results, ...fromTheTask] },
      exitCode: 1,
    });
  });
});

describe.concurrent("a test file that fails to load", () => {
  const turn = `await new Promise(resolve => setTimeout(resolve));`;
  const files = {
    "preload.ts": `
      import { afterAll, beforeAll } from "bun:test";
      beforeAll(async () => {
        ${turn}
        console.log("beforeAll");
        globalThis.isReady = true;
      });
      afterAll(async () => {
        ${turn}
        console.log("afterAll");
      });
    `,
    "missing.test.ts": `
      import { test } from "bun:test";
      import "./missing.ts";
      test("never registered", () => {});
    `,
    "throws.test.ts": `
      import { afterAll, beforeAll, describe, test } from "bun:test";
      beforeAll(() => console.log("unreachable"));
      afterAll(() => console.log("unreachable"));
      test("registered", () => console.log("unreachable"));
      describe("registered", () => {
        console.log("unreachable");
      });
      throw new Error("thrown by the file");
    `,
    "one.test.ts": `
      import { test } from "bun:test";
      test("one", () => console.log("one:", globalThis.isReady));
    `,
    "two.test.ts": `
      import { test } from "bun:test";
      test("two", () => console.log("two:", globalThis.isReady));
    `,
  };
  const both = ["beforeAll", "one: true", "two: true", "afterAll"];

  test.each([
    [["missing", "one", "two"], both],
    [["one", "missing", "two"], both],
    [["one", "two", "missing"], both],
    [["throws", "one", "two"], both],
    [["one", "two", "throws"], both],
    [["missing"], ["beforeAll", "afterAll"]],
    [
      ["missing", "throws"],
      ["beforeAll", "afterAll"],
    ],
    [
      ["--isolate", "missing", "one"],
      ["beforeAll", "afterAll", "beforeAll", "one: true", "afterAll"],
    ],
    [
      ["--parallel=1", "missing", "one"],
      ["beforeAll", "afterAll", "beforeAll", "one: true", "afterAll"],
    ],
    [
      ["--rerun-each=2", "missing", "one"],
      ["beforeAll", "one: true", "afterAll", "one: true", "afterAll"],
    ],
    [["--bail=1", "missing", "one"], ["beforeAll"]],
    [
      ["--bail=1", "one", "missing"],
      ["beforeAll", "one: true", "afterAll"],
    ],
  ])("runs none of its tests, but still runs the preload's beforeAll and afterAll: %j", async (args, expected) => {
    const { stdout, exitCode } = await runFiles(
      files,
      "--preload=./preload.ts",
      ...args.map(arg => (arg.startsWith("-") ? arg : `./${arg}.test.ts`)),
    );
    expect({ stdout: stdout.split(/\r?\n/).filter(line => line && !line.startsWith("bun test ")), exitCode }).toEqual({
      stdout: expected,
      exitCode: 1,
    });
  });

  test.each([[[]], [["--parallel=2"]]])('is listed under "tests failed:" %j', async args => {
    const { stderr, exitCode } = await runFiles(
      {
        "missing.test.ts": files["missing.test.ts"],
        // The list is only printed after more than 20 passes.
        "many.test.ts": `
          import { test } from "bun:test";
          for (let i = 0; i < 21; i++) test("passes " + i, () => {});
        `,
      },
      ...args,
    );
    expect(stderr.slice(stderr.indexOf("tests failed:")).split(/\r?\n/).slice(0, 2)).toEqual([
      "tests failed:",
      "(fail) missing.test.ts",
    ]);
    expect(exitCode).toBe(1);
  });
});

describe.concurrent("an error whose message getter throws", () => {
  test.each(
    Object.entries({
      "an own getter": `Object.defineProperty(new Error("unreadable"), "message", { get() { throw new Error("thrown by the getter"); } })`,
      "a getter of its class": `new (class extends Error { get message() { return this.details.join(); } })()`,
    }),
  )("%s: the tests after it still run", async (_, error) => {
    const { stdout, stderr, exitCode } = await runFiles({
      "a.test.ts": `
        import { afterEach, test } from "bun:test";
        const ran: string[] = [];
        let attempts = 0;
        afterEach(() => void ran.push("afterEach"));
        test("throws it from a timer", async () => {
          ran.push("attempt " + ++attempts);
          if (attempts > 1) throw new Error("of attempt 2");
          await new Promise(resolve => {
            setTimeout(() => {
              setTimeout(resolve);
              throw ${error};
            });
          });
        }, { retry: 1 });
        test("fails", () => {
          ran.push("fails");
          throw new Error("of the test");
        });
        test("passes", () => console.log([...ran, "passes"].join()));
      `,
    });
    expect({
      stdout: stdout.split(/\r?\n/).filter(line => line && !line.startsWith("bun test ")),
      results: stderr.match(/^\((pass|fail)\) [\w ]+/gm)?.map(line => line.trimEnd()),
      exitCode,
    }).toEqual({
      stdout: ["attempt 1,afterEach,attempt 2,afterEach,fails,afterEach,passes"],
      results: ["(fail) throws it from a timer", "(fail) fails", "(pass) passes"],
      exitCode: 1,
    });
  });
});

test("reports a bunfig [test] root longer than the path buffer like a missing directory", async () => {
  const root = Buffer.alloc(100_000, "r").toString();
  using dir = tempDir("bunfig-root-too-long", {
    "bunfig.toml": `[test]\nroot = "${root}"\n`,
    "top.test.ts": `import { test } from "bun:test"; test("top", () => {});`,
  });
  await using proc = Bun.spawn({
    cmd: [bunExe(), "test"],
    env: bunEnv,
    cwd: String(dir),
    stderr: "pipe",
  });
  const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);

  expect(stderr).toContain("error: the test root directory ");
  expect(stderr).toContain(root);
  expect(stderr).toContain(" does not exist");
  expect(exitCode).toBe(1);
});

test("hooks throw in a Worker", async () => {
  using dir = tempDir("bun-test-hooks-in-worker", {
    "hooks.test.ts": `
      import { afterAll, afterEach, onTestFinished, test } from "bun:test";
      import { isMainThread, parentPort, Worker } from "node:worker_threads";
      if (isMainThread) {
        test("starts a Worker", async () => {
          const worker = new Worker(import.meta.filename);
          worker.on("message", console.log);
          await new Promise(resolve => worker.once("exit", resolve));
        });
      } else {
        for (const hook of [afterEach, afterAll, onTestFinished]) {
          try {
            hook(() => {});
          } catch (e) {
            parentPort.postMessage(e.message);
          }
        }
      }
    `,
  });
  await using proc = Bun.spawn({
    cmd: [bunExe(), "test", "hooks.test.ts"],
    env: bunEnv,
    cwd: String(dir),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  expect(stdout).toContain(
    "Cannot use afterEach() in a Worker.\nCannot use afterAll() in a Worker.\nCannot use onTestFinished() in a Worker.\n",
  );
  expect(stderr).toContain(" 1 pass");
  expect(exitCode).toBe(0);
});

describe.concurrent("testMatch", () => {
  const passing = (name: string) =>
    `import { test, expect } from "bun:test";\ntest(${JSON.stringify(name)}, () => {\n  expect(1).toBe(1);\n});\n`;
  // Not a test, and says so when a run loads it.
  const script = `console.log("NOT A TEST");\n`;

  /** Runs `bun test` in `cwd`. `files` is the test files that ran, sorted. */
  async function run(cwd: string, args: string[] = [], env: Record<string, string> = {}) {
    await using proc = Bun.spawn({
      cmd: [bunExe(), "test", ...args],
      cwd,
      env: { ...bunEnv, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    // Every file that runs gets a line of its own: its path and a colon.
    const files = Array.from(stderr.matchAll(/^(\S+):$/gm), match => match[1].replaceAll("\\", "/")).sort();
    return { files, stdout, stderr, exitCode };
  }

  /** The file column of the `--coverage` table, without its two header rows. */
  function coveredFiles(stderr: string) {
    return stderr
      .split("\n")
      .filter(line => line.includes("|"))
      .map(line => line.split("|")[0].trim().replaceAll("\\", "/"))
      .filter(file => file !== "File" && file !== "All files" && !/^-+$/.test(file))
      .sort();
  }

  test("bunfig: the patterns replace the default names", async () => {
    using dir = tempDir("test-match", {
      "bunfig.toml": `[test]\ntestMatch = ["**/*.unit.ts", "**/*.int.ts"]\n`,
      "src/cart.unit.ts": passing("cart unit"),
      "src/db.int.ts": passing("db int"),
      "src/legacy.test.ts": passing("default name"),
      "src/cart.ts": `export const cart = [];\n`,
    });

    const { files, stderr, exitCode } = await run(String(dir));
    expect(files).toEqual(["src/cart.unit.ts", "src/db.int.ts"]);
    expect(stderr).toContain(" 2 pass");
    expect(exitCode).toBe(0);
  });

  test("bunfig: a single string, and a pattern that starts at the project root", async () => {
    using dir = tempDir("test-match", {
      "bunfig.toml": `[test]\ntestMatch = "checks/**"\n`,
      "checks/one.ts": passing("one"),
      "checks/deep/two.js": passing("two"),
      "src/checks/three.ts": passing("not at the root"),
      "other.test.ts": passing("default name"),
    });

    const { files, stderr, exitCode } = await run(String(dir));
    expect(files).toEqual(["checks/deep/two.js", "checks/one.ts"]);
    expect(stderr).toContain(" 2 pass");
    expect(exitCode).toBe(0);
  });

  test("bunfig: an empty array leaves the default names in place", async () => {
    using dir = tempDir("test-match", {
      "bunfig.toml": `[test]\ntestMatch = []\n`,
      "a.test.ts": passing("default name"),
      "b.unit.ts": passing("unit"),
    });

    const [plain, flag] = await Promise.all([run(String(dir)), run(String(dir), ["--test-match", "*.unit.ts"])]);
    expect(plain.files).toEqual(["a.test.ts"]);
    expect(plain.exitCode).toBe(0);
    expect(flag.files).toEqual(["b.unit.ts"]);
    expect(flag.exitCode).toBe(0);
  });

  test("a pattern for a directory runs the files in it that Bun loads as code", async () => {
    using dir = tempDir("test-match", {
      "bunfig.toml": `[test]\ntestMatch = ["tests/**"]\n`,
      "tests/api.ts": passing("api"),
      "tests/ui/button.tsx": passing("button"),
      "tests/data.json": `{"a": 1}\n`,
      "tests/README.md": `# tests\n`,
      "tests/styles.css": `body { color: red }\n`,
      "tests/__snapshots__/api.ts.snap": `// Bun Snapshot v1\n`,
      "src/api.test.ts": passing("default name"),
    });

    const { files, stderr, exitCode } = await run(String(dir));
    expect(files).toEqual(["tests/api.ts", "tests/ui/button.tsx"]);
    expect(stderr).toContain(" 2 pass");
    expect(exitCode).toBe(0);
  });

  test("the defaults of Jest and of Vitest work as they are written", async () => {
    const files = {
      "src/__tests__/a.js": passing("a"),
      "src/__tests__/util.tsx": passing("util"),
      "src/b.test.ts": passing("b"),
      "src/c.spec.jsx": passing("c"),
      "src/d.test.mts": passing("d"),
      "src/test.ts": passing("test"),
      "lib/e_test.ts": passing("a test for Bun only"),
      "lib/f.tests.ts": passing("not a test"),
    };
    using jest = tempDir("test-match", {
      ...files,
      "bunfig.toml": `[test]\ntestMatch = ["**/__tests__/**/*.[jt]s?(x)", "**/?(*.)+(spec|test).[jt]s?(x)"]\n`,
    });
    using vitest = tempDir("test-match", {
      ...files,
      "bunfig.toml": `[test]\ntestMatch = ["**/*.{test,spec}.?(c|m)[jt]s?(x)"]\n`,
    });

    const [asJest, asVitest] = await Promise.all([run(String(jest)), run(String(vitest))]);
    expect(asJest.files).toEqual([
      "src/__tests__/a.js",
      "src/__tests__/util.tsx",
      "src/b.test.ts",
      "src/c.spec.jsx",
      "src/test.ts",
    ]);
    expect(asJest.exitCode).toBe(0);
    expect(asVitest.files).toEqual(["src/b.test.ts", "src/c.spec.jsx", "src/d.test.mts"]);
    expect(asVitest.exitCode).toBe(0);
  });

  test("the default names of Bun, written as a pattern next to another", async () => {
    const files = {
      "top.test.ts": passing("top"),
      "src/a.test.tsx": passing("a"),
      "src/b_test.js": passing("b"),
      "src/c.spec.mjs": passing("c"),
      "src/deep/d_spec.cts": passing("d"),
      "src/e.test.d.ts": script,
      "src/f.test.helper.ts": script,
      "src/g.tests.ts": script,
      "src/test.ts": script,
      "src/h.unit.ts": passing("h"),
    };
    using defaults = tempDir("test-match", files);
    using pattern = tempDir("test-match", {
      ...files,
      "bunfig.toml": `[test]\ntestMatch = ["**/*{.,_}{test,spec}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}", "**/*.unit.ts"]\n`,
    });

    const [byDefault, byPattern] = await Promise.all([run(String(defaults)), run(String(pattern))]);
    expect(byDefault.files).toEqual([
      "src/a.test.tsx",
      "src/b_test.js",
      "src/c.spec.mjs",
      "src/deep/d_spec.cts",
      "top.test.ts",
    ]);
    expect(byPattern.files).toEqual([...byDefault.files, "src/h.unit.ts"].sort());
    expect(byPattern.stdout).not.toContain("NOT A TEST");
    expect(byPattern.exitCode).toBe(0);
  });

  test("a group with alternatives needs no prefix, as in Jest", async () => {
    using dir = tempDir("test-match", {
      "src/__tests__/api.js": passing("api"),
      "src/cart.test.js": passing("cart"),
      "src/user.spec.jsx": passing("user"),
      "src/a.unit.ts": passing("unit"),
      "src/b.int.ts": passing("int"),
      "src/cart.js": script,
      "app/(marketing)/page.check.ts": passing("in a directory with parentheses"),
      "app/marketing/page.check.ts": passing("in a directory without"),
    });

    const [oldJest, suffixes, directory, both] = await Promise.all([
      // The default of old Jest versions.
      run(String(dir), ["--test-match", "**/__tests__/**/*.js?(x)", "--test-match", "**/?(*.)(spec|test).js?(x)"]),
      run(String(dir), ["--test-match", "**/*.(unit|int).ts"]),
      // Parentheses without a `|` are text.
      run(String(dir), ["--test-match", "app/(marketing)/**"]),
      run(String(dir), ["--test-match", "(src|app)/**/*.(unit|check).ts", "--test-match", "!app/(marketing)/**"]),
    ]);
    expect(oldJest.files).toEqual(["src/__tests__/api.js", "src/cart.test.js", "src/user.spec.jsx"]);
    expect(oldJest.stdout).not.toContain("NOT A TEST");
    expect(suffixes.files).toEqual(["src/a.unit.ts", "src/b.int.ts"]);
    expect(directory.files).toEqual(["app/(marketing)/page.check.ts"]);
    expect(both.files).toEqual(["app/marketing/page.check.ts", "src/a.unit.ts"]);
  });

  test("--test-match, more than once", async () => {
    using dir = tempDir("test-match", {
      "src/cart.unit.ts": passing("unit"),
      "src/cart.e2e.ts": passing("e2e"),
      "src/cart.int.ts": passing("int"),
      "src/cart.test.ts": passing("default name"),
    });

    const { files, stderr, exitCode } = await run(String(dir), [
      "--test-match",
      "**/*.unit.ts",
      "--test-match=**/*.e2e.ts",
    ]);
    expect(files).toEqual(["src/cart.e2e.ts", "src/cart.unit.ts"]);
    expect(stderr).toContain(" 2 pass");
    expect(exitCode).toBe(0);
  });

  test("--test-match replaces testMatch from bunfig.toml", async () => {
    using dir = tempDir("test-match", {
      "bunfig.toml": `[test]\ntestMatch = ["**/*.unit.ts"]\n`,
      "src/cart.unit.ts": passing("unit"),
      "src/cart.int.ts": passing("int"),
    });

    const { files, exitCode } = await run(String(dir), ["--test-match", "**/*.int.ts"]);
    expect(files).toEqual(["src/cart.int.ts"]);
    expect(exitCode).toBe(0);
  });

  test("negated patterns: the last pattern that has a say decides", async () => {
    using dir = tempDir("test-match", {
      "bunfig.toml": `[test]\ntestMatch = ["tests/**", "!**/helpers/**", "tests/helpers/kept.ts"]\n`,
      "tests/a.ts": passing("a"),
      "tests/helpers/util.ts": script,
      "tests/helpers/kept.ts": passing("kept"),
    });

    const { files, stdout, exitCode } = await run(String(dir));
    expect(files).toEqual(["tests/a.ts", "tests/helpers/kept.ts"]);
    expect(stdout).not.toContain("NOT A TEST");
    expect(exitCode).toBe(0);
  });

  test("only negated patterns take files away from the default names", async () => {
    using dir = tempDir("test-match", {
      "bunfig.toml": `[test]\ntestMatch = ["!**/fixtures/**", "!e2e/**"]\n`,
      "src/a.test.ts": passing("a"),
      "lib/b_spec.js": passing("b"),
      "fixtures/c.test.ts": passing("fixture"),
      "e2e/d.test.ts": passing("e2e"),
      "scripts/deploy.ts": script,
    });

    const { files, stdout, stderr, exitCode } = await run(String(dir));
    expect(files).toEqual(["lib/b_spec.js", "src/a.test.ts"]);
    expect(stdout).not.toContain("NOT A TEST");
    expect(stderr).toContain(" 2 pass");
    expect(exitCode).toBe(0);
  });

  test("a !(a|b) group in front takes files away, as in Jest", async () => {
    using dir = tempDir("test-match", {
      "bunfig.toml": `[test]\ntestMatch = ["**/*.test.ts", "!(fixtures|e2e)/**"]\n`,
      "src/a.test.ts": passing("a"),
      "src/a.ts": script,
      "fixtures/f.test.ts": passing("fixture"),
      "e2e/x.test.ts": passing("e2e"),
    });

    const { files, stdout, exitCode } = await run(String(dir));
    expect(files).toEqual(["src/a.test.ts"]);
    expect(stdout).not.toContain("NOT A TEST");
    expect(exitCode).toBe(0);
  });

  test("a leading ./ or <rootDir>/ is dropped from a pattern", async () => {
    using dir = tempDir("test-match", {
      "bunfig.toml": `[test]\ntestMatch = ["./unit/**/*.ts", "<rootDir>/e2e/**/*.ts", "<rootDir>smoke/*.ts", "!./unit/skip/**"]\n`,
      "unit/a.ts": passing("a"),
      "unit/skip/c.ts": passing("skipped"),
      "e2e/b.ts": passing("b"),
      "smoke/e.ts": passing("e"),
      "other/d.ts": passing("other"),
    });

    const { files, exitCode } = await run(String(dir));
    expect(files).toEqual(["e2e/b.ts", "smoke/e.ts", "unit/a.ts"]);
    expect(exitCode).toBe(0);
  });

  test("what stands behind a dropped prefix keeps its meaning", async () => {
    using dir = tempDir("test-match", {
      "(group)/page.unit.ts": passing("in the group"),
      "(group)/plain.ts": script,
      "group/y.unit.ts": passing("y"),
      "other/x.unit.ts": passing("x"),
      "other/plain.ts": script,
      "!important/a.ts": passing("important"),
    });

    const [negated, rootDir, bang] = await Promise.all([
      // Not the group `!(group)/**`, which is every other directory.
      run(String(dir), ["--test-match", "**/*.unit.ts", "--test-match", "!./(group)/**"]),
      run(String(dir), ["--test-match", "**/*.unit.ts", "--test-match", "!<rootDir>/(group)/**"]),
      // Not a negation.
      run(String(dir), ["--test-match", "./!important/**"]),
    ]);
    expect(negated.files).toEqual(["group/y.unit.ts", "other/x.unit.ts"]);
    expect(negated.stdout).not.toContain("NOT A TEST");
    expect(rootDir.files).toEqual(["group/y.unit.ts", "other/x.unit.ts"]);
    expect(bang.files).toEqual(["!important/a.ts"]);
  });

  test("positional filters narrow what testMatch names", async () => {
    using dir = tempDir("test-match", {
      "bunfig.toml": `[test]\ntestMatch = ["**/*.unit.ts"]\n`,
      "src/cart.unit.ts": passing("cart unit"),
      "src/user.unit.ts": passing("user unit"),
      "src/cart.test.ts": passing("default name"),
    });

    const { files, exitCode } = await run(String(dir), ["cart"]);
    expect(files).toEqual(["src/cart.unit.ts"]);
    expect(exitCode).toBe(0);
  });

  test("pathIgnorePatterns, node_modules and hidden directories still exclude", async () => {
    using dir = tempDir("test-match", {
      "bunfig.toml": `[test]\ntestMatch = ["**/*.unit.ts"]\npathIgnorePatterns = ["vendor/**"]\n`,
      "src/a.unit.ts": passing("a"),
      "vendor/b.unit.ts": passing("vendored"),
      "node_modules/pkg/c.unit.ts": passing("dependency"),
      ".cache/d.unit.ts": passing("hidden"),
    });

    const { files, exitCode } = await run(String(dir));
    expect(files).toEqual(["src/a.unit.ts"]);
    expect(exitCode).toBe(0);
  });

  test("a file path on the command line runs whether or not it matches", async () => {
    using dir = tempDir("test-match", {
      "bunfig.toml": `[test]\ntestMatch = ["**/*.unit.ts"]\n`,
      "a.unit.ts": passing("unit"),
      "scratch.ts": passing("scratch"),
    });

    const [scanned, named] = await Promise.all([run(String(dir)), run(String(dir), ["./scratch.ts"])]);
    expect(scanned.files).toEqual(["a.unit.ts"]);
    expect(named.files).toEqual(["scratch.ts"]);
    expect(named.exitCode).toBe(0);
  });

  test("a directory on the command line is scanned with patterns relative to the project", async () => {
    using dir = tempDir("test-match", {
      "project/bunfig.toml": `[test]\ntestMatch = ["pkg/*.unit.ts", "../sibling/*.unit.ts"]\n`,
      "project/pkg/a.unit.ts": passing("a"),
      "project/pkg/b.test.ts": passing("default name"),
      "project/pkg/nested/c.unit.ts": passing("nested"),
      "project/other/d.unit.ts": passing("other"),
      "sibling/e.unit.ts": passing("outside the project"),
      "sibling/nested/f.unit.ts": passing("nested outside"),
    });
    const project = join(String(dir), "project");

    const [inside, outside] = await Promise.all([run(project, ["./pkg"]), run(project, ["../sibling"])]);
    expect(inside.files).toEqual(["pkg/a.unit.ts"]);
    expect(inside.exitCode).toBe(0);
    expect(outside.files).toEqual(["../sibling/e.unit.ts"]);
    expect(outside.exitCode).toBe(0);
  });

  test("root: patterns stay relative to the project, and <rootDir> is root", async () => {
    const files = {
      "packages/a/checks/x.ts": passing("x"),
      "packages/a/src/y.ts": `export const y = 1;\n`,
      "packages/a/src/y.test.ts": passing("default name"),
      "packages/b/checks/z.ts": passing("z"),
      "a/checks/outside.ts": passing("outside root"),
    };
    using relative = tempDir("test-match", {
      ...files,
      "bunfig.toml": `[test]\nroot = "packages"\ntestMatch = ["packages/*/checks/*.ts"]\n`,
    });
    using rootDir = tempDir("test-match", {
      ...files,
      "bunfig.toml": `[test]\nroot = "./packages/"\ntestMatch = ["<rootDir>/a/checks/*.ts"]\n`,
    });

    const [byProject, byRootDir] = await Promise.all([run(String(relative)), run(String(rootDir))]);
    expect(byProject.files).toEqual(["packages/a/checks/x.ts", "packages/b/checks/z.ts"]);
    expect(byProject.exitCode).toBe(0);
    expect(byRootDir.files).toEqual(["packages/a/checks/x.ts"]);
    expect(byRootDir.exitCode).toBe(0);
  });

  test("an extension needs a loader for code", async () => {
    const files = {
      "a.check": passing("check"),
      "b.test.ts": passing("default name"),
    };
    using without = tempDir("test-match", {
      ...files,
      "bunfig.toml": `[test]\ntestMatch = ["**/*.check"]\n`,
    });
    using withLoader = tempDir("test-match", {
      ...files,
      "bunfig.toml": `[test]\ntestMatch = ["**/*.check"]\n\n[loader]\n".check" = "ts"\n`,
    });

    const [none, loaded] = await Promise.all([run(String(without)), run(String(withLoader))]);
    expect(none.files).toEqual([]);
    expect(none.stderr).toContain("No tests found!");
    expect(none.stderr).toContain(
      `note: Bun does not run ".check" files as code. Map the extension in bunfig.toml: [loader] ".check" = "ts"`,
    );
    expect(none.exitCode).toBe(1);
    expect(loaded.files).toEqual(["a.check"]);
    expect(loaded.stderr).toContain(" 1 pass");
    expect(loaded.exitCode).toBe(0);
  });

  test("a plugin can load what testMatch names", async () => {
    using dir = tempDir("test-match", {
      "bunfig.toml": `[test]
testMatch = ["features/**/*.feature"]
preload = ["./feature-plugin.ts"]

[loader]
".feature" = "ts"
`,
      "feature-plugin.ts": `import { plugin } from "bun";

plugin({
  name: "feature",
  setup(build) {
    build.onLoad({ filter: /\\.feature$/ }, async args => {
      const text = await Bun.file(args.path).text();
      const scenarios = Array.from(text.matchAll(/^\\s*Scenario: (.+)$/gm), match => match[1]);
      return {
        contents:
          'import { test, expect } from "bun:test";\\n' +
          scenarios.map(name => "test(" + JSON.stringify(name) + ", () => { expect(true).toBe(true); });").join("\\n"),
        loader: "ts",
      };
    });
  },
});
`,
      "features/login.feature": `Feature: Login
  Scenario: a user logs in
    Given a user
  Scenario: a wrong password is rejected
    Given a user
`,
      "features/login.test.ts": passing("default name"),
    });

    const { files, stderr, exitCode } = await run(String(dir));
    expect(files).toEqual(["features/login.feature"]);
    expect(stderr).toContain("(pass) a user logs in");
    expect(stderr).toContain("(pass) a wrong password is rejected");
    expect(stderr).toContain(" 2 pass");
    expect(exitCode).toBe(0);
  });

  test("no file matches: the message names the patterns", async () => {
    using dir = tempDir("test-match", {
      "bunfig.toml": `[test]\ntestMatch = ["**/*.unit.ts", "checks/**"]\n`,
      "a.test.ts": passing("default name"),
    });

    const [plain, filtered, allowed, agent, flag] = await Promise.all([
      run(String(dir)),
      run(String(dir), ["cart"]),
      run(String(dir), ["--pass-with-no-tests"]),
      run(String(dir), [], { AGENT: "1" }),
      run(String(dir), ["--test-match", "nothing/**"]),
    ]);

    expect(plain.files).toEqual([]);
    expect(plain.stderr).toContain("No tests found!");
    expect(plain.stderr).toContain(`Tests need a path that matches testMatch: "**/*.unit.ts", "checks/**"`);
    expect(plain.stderr).not.toContain(`".test"`);
    expect(plain.stderr).not.toContain("note:");
    expect(plain.exitCode).toBe(1);

    expect(filtered.stderr).toContain("The following filters did not match any test files:");
    expect(filtered.stderr).toContain(`note: Tests need a path that matches testMatch: "**/*.unit.ts", "checks/**"`);
    expect(filtered.stderr).not.toContain(`".test"`);
    expect(filtered.exitCode).toBe(1);

    expect(allowed.exitCode).toBe(0);

    expect(agent.stderr).toContain(`error: 0 test files matching testMatch "**/*.unit.ts", "checks/**" in --cwd=`);
    expect(agent.exitCode).toBe(1);

    // The list that the scan asked.
    expect(flag.stderr).toContain(`Tests need a path that matches testMatch: "nothing/**"`);
    expect(flag.exitCode).toBe(1);
  });

  test.each([
    [`testMatch = 123`, "testMatch must be a string or array of strings"],
    [`testMatch = ["**/*.unit.ts", 123]`, "testMatch array must contain only strings"],
    [`testMatch = ""`, "testMatch cannot be an empty string"],
    [`testMatch = ["**/*.unit.ts", ""]`, "testMatch patterns cannot be empty strings"],
  ])("bunfig: %s is an error", async (line, message) => {
    using dir = tempDir("test-match", {
      "bunfig.toml": `[test]\n${line}\n`,
      "a.test.ts": passing("default name"),
    });

    // `--test-match` replaces a list. It does not make a wrong one right.
    const [plain, flag] = await Promise.all([run(String(dir)), run(String(dir), ["--test-match", "*.test.ts"])]);
    for (const { files, stderr, exitCode } of [plain, flag]) {
      expect(stderr).toContain(message);
      expect(files).toEqual([]);
      expect(exitCode).toBe(1);
    }
  });

  test("--test-match with an empty pattern is an error", async () => {
    using dir = tempDir("test-match", {
      "a.test.ts": passing("default name"),
    });

    const { files, stderr, exitCode } = await run(String(dir), ["--test-match", ""]);
    expect(stderr).toContain("error: --test-match expects a glob pattern");
    expect(files).toEqual([]);
    expect(exitCode).toBe(1);
  });

  describe("coverageSkipTestFiles", () => {
    const project = {
      "src/math.ts": `export function add(a: number, b: number) {\n  return a + b;\n}\n`,
      // Has a default test name, and is no test where bunfig.toml has a testMatch.
      "src/shared.test.ts": `export function twice(n: number) {\n  return n * 2;\n}\n`,
      "src/math.unit.ts": `import { test, expect } from "bun:test";
import { add } from "./math";
import { twice } from "./shared.test";
test("add", () => {
  expect(twice(add(1, 2))).toBe(6);
});
`,
      "src/more.unit.ts": `import { test, expect } from "bun:test";
import { add } from "./math";
test("add again", () => {
  expect(add(2, 2)).toBe(4);
});
`,
    };

    test("leaves out the files that testMatch names", async () => {
      using skipped = tempDir("test-match", {
        ...project,
        "bunfig.toml": `[test]\ntestMatch = ["**/*.unit.ts"]\ncoverageSkipTestFiles = true\n`,
      });
      using kept = tempDir("test-match", {
        ...project,
        "bunfig.toml": `[test]\ntestMatch = ["**/*.unit.ts"]\ncoverageSkipTestFiles = false\n`,
      });

      const [skip, keep] = await Promise.all([run(String(skipped), ["--coverage"]), run(String(kept), ["--coverage"])]);

      expect(skip.files).toEqual(["src/math.unit.ts", "src/more.unit.ts"]);
      expect(coveredFiles(skip.stderr)).toEqual(["src/math.ts", "src/shared.test.ts"]);
      expect(skip.exitCode).toBe(0);

      expect(coveredFiles(keep.stderr)).toEqual([
        "src/math.ts",
        "src/math.unit.ts",
        "src/more.unit.ts",
        "src/shared.test.ts",
      ]);
      expect(keep.exitCode).toBe(0);
    });

    test("--test-match leaves out the tests it did not ask for too", async () => {
      // Without a testMatch in bunfig.toml those are the default names.
      using defaults = tempDir("test-match", {
        ...project,
        "bunfig.toml": `[test]\ncoverageSkipTestFiles = true\n`,
      });
      // With one, they are what it names.
      using listed = tempDir("test-match", {
        ...project,
        "src/math.int.ts": `import { add } from "./math";\nexport const three = add(1, 2);\n`,
        "src/helper.ts": `import "./math.int";\nexport const helper = true;\n`,
        "src/more.unit.ts": `import { test, expect } from "bun:test";
import { add } from "./math";
import "./helper";
test("add again", () => {
  expect(add(2, 2)).toBe(4);
});
`,
        "bunfig.toml": `[test]\ntestMatch = ["**/*.unit.ts", "**/*.int.ts"]\ncoverageSkipTestFiles = true\n`,
      });

      const args = ["--coverage", "--test-match", "**/*.unit.ts"];
      const [serial, parallel, other] = await Promise.all([
        run(String(defaults), args),
        run(String(defaults), [...args, "--parallel=2"]),
        run(String(listed), args),
      ]);
      expect(serial.files).toEqual(["src/math.unit.ts", "src/more.unit.ts"]);
      expect(coveredFiles(serial.stderr)).toEqual(["src/math.ts"]);
      expect(serial.exitCode).toBe(0);

      expect(parallel.stderr).toContain("Ran 2 tests across 2 files.");
      expect(coveredFiles(parallel.stderr)).toEqual(["src/math.ts"]);
      expect(parallel.exitCode).toBe(0);

      expect(other.files).toEqual(["src/math.unit.ts", "src/more.unit.ts"]);
      expect(coveredFiles(other.stderr)).toEqual(["src/helper.ts", "src/math.ts", "src/shared.test.ts"]);
      expect(other.exitCode).toBe(0);
    });

    test("a test that changes directory changes nothing", async () => {
      using dir = tempDir("test-match", {
        "bunfig.toml": `[test]\ntestMatch = ["tests/**"]\ncoverageSkipTestFiles = true\npreload = ["./setup.ts"]\n`,
        "setup.ts": `process.chdir(import.meta.dir + "/sandbox");\n`,
        "sandbox/.keep": "",
        "src/math.ts": project["src/math.ts"],
        "tests/a.ts": `import { test, expect } from "bun:test";
import { add } from "../src/math";
test("a", () => {
  expect(add(1, 2)).toBe(3);
});
`,
      });

      const { files, stderr, exitCode } = await run(String(dir), ["--coverage"]);
      expect(files).toEqual(["tests/a.ts"]);
      // The table is relative to where the run is by then.
      expect(coveredFiles(stderr)).toEqual(["../setup.ts", "../src/math.ts"]);
      expect(exitCode).toBe(0);
    });

    test("--rerun-each prints the name of the test file for every run", async () => {
      using dir = tempDir("test-match", {
        ...project,
        "bunfig.toml": `[test]\ntestMatch = ["**/math.unit.ts"]\ncoverageSkipTestFiles = true\n`,
      });

      const { stderr, exitCode } = await run(String(dir), ["--coverage", "--rerun-each=3"]);
      expect(Array.from(stderr.matchAll(/^(.+): \(run #(\d)\)$/gm), match => [match[1], match[2]])).toEqual([
        ["src/math.unit.ts", "1"],
        ["src/math.unit.ts", "2"],
        ["src/math.unit.ts", "3"],
      ]);
      expect(exitCode).toBe(0);
    });
  });
});

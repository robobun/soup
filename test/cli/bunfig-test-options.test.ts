import { describe, expect, test } from "bun:test";
import { bunEnv, bunExe, tempDir } from "harness";

describe("bunfig.toml test options", () => {
  test("randomize with seed produces consistent order", async () => {
    await using dir = tempDir("bunfig-test-randomize-seed", {
      "test.test.ts": `
        import { test, expect } from "bun:test";
        test("alpha", () => {
          console.log("RUNNING: alpha");
          expect(1).toBe(1);
        });
        test("bravo", () => {
          console.log("RUNNING: bravo");
          expect(2).toBe(2);
        });
        test("charlie", () => {
          console.log("RUNNING: charlie");
          expect(3).toBe(3);
        });
        test("delta", () => {
          console.log("RUNNING: delta");
          expect(4).toBe(4);
        });
        test("echo", () => {
          console.log("RUNNING: echo");
          expect(5).toBe(5);
        });
      `,
      "bunfig.toml": `[test]\nrandomize = true\nseed = 2444615283`,
    });

    // Run twice to verify same order
    const outputs: string[] = [];
    for (let i = 0; i < 2; i++) {
      await using proc = Bun.spawn({
        cmd: [bunExe(), "test"],
        env: bunEnv,
        cwd: dir,
        stderr: "pipe",
        stdout: "pipe",
      });

      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);

      expect(exitCode).toBe(0);
      outputs.push(stdout + stderr);
    }

    // Extract the order tests ran in
    const extractOrder = (output: string) => {
      const matches = output.matchAll(/RUNNING: (\w+)/g);
      return Array.from(matches, m => m[1]);
    };

    const order1 = extractOrder(outputs[0]);
    const order2 = extractOrder(outputs[1]);

    // Should have all 5 tests
    expect(order1.length).toBe(5);
    expect(order2.length).toBe(5);

    // Order should be identical across runs
    expect(order1).toEqual(order2);

    // Order should NOT be alphabetical (tests randomization is working)
    const alphabetical = ["alpha", "bravo", "charlie", "delta", "echo"];
    expect(order1).not.toEqual(alphabetical);

    // Snapshot the actual order for regression testing
    expect(order1).toMatchSnapshot();
  });

  test("seed without randomize errors", async () => {
    await using dir = tempDir("bunfig-test-seed-no-randomize", {
      "test.test.ts": `
        import { test, expect } from "bun:test";
        test("test 1", () => expect(1).toBe(1));
      `,
      "bunfig.toml": `[test]\nseed = 2444615283`,
    });

    await using proc = Bun.spawn({
      cmd: [bunExe(), "test"],
      env: bunEnv,
      cwd: dir,
      stderr: "pipe",
      stdout: "pipe",
    });

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(exitCode).toBe(1);
    const output = stdout + stderr;
    expect(output).toContain("seed");
    expect(output).toContain("randomize");
  });

  test("seed with randomize=false errors", async () => {
    await using dir = tempDir("bunfig-test-seed-randomize-false", {
      "test.test.ts": `
        import { test, expect } from "bun:test";
        test("test 1", () => expect(1).toBe(1));
      `,
      "bunfig.toml": `[test]\nrandomize = false\nseed = 2444615283`,
    });

    await using proc = Bun.spawn({
      cmd: [bunExe(), "test"],
      env: bunEnv,
      cwd: dir,
      stderr: "pipe",
      stdout: "pipe",
    });

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(exitCode).toBe(1);
    const output = stdout + stderr;
    expect(output).toContain("seed");
    expect(output).toContain("randomize");
  });

  test("rerunEach option works", async () => {
    await using dir = tempDir("bunfig-test-rerun-each", {
      "test.test.ts": `
        import { test, expect } from "bun:test";
        let counter = 0;
        test("test 1", () => {
          counter++;
          expect(counter).toBeGreaterThan(0);
        });
      `,
      "bunfig.toml": `[test]\nrerunEach = 3`,
    });

    await using proc = Bun.spawn({
      cmd: [bunExe(), "test"],
      env: bunEnv,
      cwd: dir,
      stderr: "pipe",
      stdout: "pipe",
    });

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(exitCode).toBe(0);
    const output = stdout + stderr;
    // With rerunEach = 3, the test file should run 3 times
    // So we should see "3 pass" (1 test * 3 runs)
    expect(output).toContain("3 pass");
  });

  test("all test options together", async () => {
    await using dir = tempDir("bunfig-test-all-options", {
      "test.test.ts": `
        import { test, expect } from "bun:test";
        test("test 1", () => expect(1).toBe(1));
        test("test 2", () => expect(2).toBe(2));
      `,
      "bunfig.toml": `[test]\nrandomize = true\nseed = 12345\nrerunEach = 2`,
    });

    await using proc = Bun.spawn({
      cmd: [bunExe(), "test"],
      env: bunEnv,
      cwd: dir,
      stderr: "pipe",
      stdout: "pipe",
    });

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(exitCode).toBe(0);
    const output = stdout + stderr;
    // 2 tests * 2 reruns = 4 total test runs
    expect(output).toContain("4 pass");
  });
});

// `timeout` and `parallel` do what `--timeout` and `--parallel` do, and a flag replaces its key.
describe("bunfig.toml [test] timeout and parallel", () => {
  async function run(bunfig: string, files: Record<string, string>, ...flags: string[]) {
    using dir = tempDir("bunfig-test-timeout-parallel", { ...files, "bunfig.toml": bunfig });
    await using proc = Bun.spawn({
      cmd: [bunExe(), "test", ...flags],
      env: {
        ...bunEnv,
        // The second worker of a parallel run starts with the first, not once the first has been busy for a while.
        BUN_TEST_PARALLEL_SCALE_MS: "0",
        // This file can be one of a parallel run itself, and a `bun test` inside of one reads no `parallel`.
        BUN_TEST_WORKER_ID: undefined,
        JEST_WORKER_ID: undefined,
        VITEST_POOL_ID: undefined,
        VITEST_WORKER_ID: undefined,
      },
      cwd: String(dir),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    const output = stdout + stderr;
    // What `counts` below prints, one for each test file that ran.
    const ran = [...output.matchAll(/^RUNS=(\d+) SEEN=(\d+) PID=(\d+) PPID=(\d+) WORKER=(\w+)$/gm)].map(match => ({
      runs: Number(match[1]),
      seen: Number(match[2]),
      pid: Number(match[3]),
      ppid: Number(match[4]),
      worker: match[5],
    }));
    return {
      output,
      exitCode,
      // `bun test v1.2.3 (abcdef) 2x PARALLEL` -> `2x PARALLEL`
      banner: stdout.match(/^bun test v\S+(?: \(\S+\))?(.*)$/m)?.[1].trim(),
      summary: [...output.matchAll(/^ *(\d+ (?:pass|fail))$/gm)].map(match => match[1]),
      runs: ran.map(file => file.runs).sort(),
      seen: ran.map(file => file.seen).sort(),
      workers: [...new Set(ran.map(file => file.worker))].sort(),
      // Where the files ran: in the `bun test` that this started, or in processes that it started.
      inFirstProcess: ran.length > 0 && ran.every(file => file.pid === proc.pid),
      inWorkers: ran.length > 0 && ran.every(file => file.pid !== proc.pid && file.ppid === proc.pid),
    };
  }
  const test_ = (bunfig: string) => `[test]\n${bunfig}\n`;

  // A test that ends only when its timeout does: the message says which timeout that was.
  const hangs = { "hangs.test.ts": `import { test } from "bun:test";\ntest("hangs", () => new Promise(() => {}));` };
  // Each file counts the files that have run in its global object (`RUNS`) and in its process (`SEEN`: a
  // built-in module is the same object under --isolate=modules), and says where it runs.
  const counts = (files: number) =>
    Object.fromEntries(
      Array.from({ length: files }, (_, i) => [
        `counts-${i}.test.ts`,
        `
          import { test } from "bun:test";
          import os from "node:os";
          test("counts", () => {
            globalThis.runs = (globalThis.runs ?? 0) + 1;
            os.seen = (os.seen ?? 0) + 1;
            console.log(
              "RUNS=" + globalThis.runs + " SEEN=" + os.seen + " PID=" + process.pid + " PPID=" + process.ppid +
                " WORKER=" + process.env.BUN_TEST_WORKER_ID,
            );
          });
        `,
      ]),
    );

  describe("timeout", () => {
    test.concurrent("is the timeout of a test", async () => {
      const { output, summary, exitCode } = await run(test_("timeout = 250"), hangs);
      expect(output).toContain("this test timed out after 250ms");
      expect(summary).toEqual(["0 pass", "1 fail"]);
      expect(exitCode).toBe(1);
    });

    test.concurrent("0 is no timeout", async () => {
      const { output, summary, exitCode } = await run(test_("timeout = 0"), hangs);
      expect(output).toContain("A test or hook with no timeout never settled");
      expect(output).not.toContain("timed out");
      expect(summary).toEqual(["0 pass", "1 fail"]);
      expect(exitCode).toBe(1);
    });

    test.concurrent("the timeout that a test sets wins", async () => {
      const own = {
        "own.test.ts": `import { test } from "bun:test";\ntest("hangs", () => new Promise(() => {}), 150);`,
      };
      const { output, exitCode } = await run(test_("timeout = 2000"), own);
      expect(output).toContain("this test timed out after 150ms");
      expect(exitCode).toBe(1);
    });

    test.concurrent("--timeout wins", async () => {
      const [below, above] = await Promise.all([
        run(test_("timeout = 250"), hangs, "--timeout=150"),
        run(test_("timeout = 150"), hangs, "--timeout=250"),
      ]);
      expect(below.output).toContain("this test timed out after 150ms");
      expect(above.output).toContain("this test timed out after 250ms");
    });

    test.concurrent("--timeout wins with the value of the default too", async () => {
      // Longer than the 1ms of the file, and far from the 5000ms of the flag.
      const takes20ms = {
        "sleeps.test.ts": `import { test } from "bun:test";\ntest("sleeps", async () => { await Bun.sleep(20); });`,
      };
      const [key, flag] = await Promise.all([
        run(test_("timeout = 1"), takes20ms),
        run(test_("timeout = 1"), takes20ms, "--timeout=5000"),
      ]);
      expect(key.output).toContain("this test timed out after 1ms");
      expect(flag).toMatchObject({ summary: ["1 pass", "0 fail"], exitCode: 0 });
    });

    test.concurrent("is the timeout in the workers of a parallel run, and --timeout wins there too", async () => {
      const files = { ...hangs, "hangs-too.test.ts": hangs["hangs.test.ts"] };
      const [key, flag] = await Promise.all([
        run(test_("timeout = 250\nparallel = 2"), files),
        run(test_("timeout = 250\nparallel = 2"), files, "--timeout=150"),
      ]);
      expect(key).toMatchObject({ banner: "2x PARALLEL", summary: ["0 pass", "2 fail"], exitCode: 1 });
      expect(key.output.match(/this test timed out after 250ms/g)).toHaveLength(2);
      expect(flag.banner).toBe("2x PARALLEL");
      expect(flag.output.match(/this test timed out after 150ms/g)).toHaveLength(2);
      expect(flag.output).not.toContain("250ms");
    });

    test.concurrent.each([
      ["1.5", "1.5"],
      ["-1", "-1"],
      ["4294967296", "4294967296"],
      ["inf", "inf"],
      ["nan", "NaN"],
      [`"30s"`, `"30s"`],
      ["true", "boolean"],
    ])("refuses %s", async (value, received) => {
      const { output, exitCode } = await run(test_(`timeout = ${value}`), hangs);
      expect(output).toContain(
        `error: expected "timeout" to be a whole number of milliseconds from 0 to 4294967295 but received ${received}`,
      );
      expect(output).not.toContain("hangs.test.ts:");
      expect(exitCode).toBe(1);
    });

    test.concurrent("is checked also when --timeout is there", async () => {
      const { output, exitCode } = await run(test_(`timeout = "30s"`), hangs, "--timeout=150");
      expect(output).toContain(`but received "30s"`);
      expect(output).not.toContain("timed out");
      expect(exitCode).toBe(1);
    });
  });

  describe("parallel", () => {
    test.concurrent("runs the files in workers, each file in a global object of its own", async () => {
      const result = await run(test_("parallel = 2"), counts(4));
      expect(result).toMatchObject({
        banner: "2x PARALLEL",
        inWorkers: true,
        runs: [1, 1, 1, 1],
        seen: [1, 1, 1, 1],
        summary: ["4 pass", "0 fail"],
        exitCode: 0,
      });
      expect(["1", "2"]).toEqual(expect.arrayContaining(result.workers));
    });

    test.concurrent("true is --parallel without a number", async () => {
      const [key, flag] = await Promise.all([
        run(test_("parallel = true"), counts(2)),
        run("", counts(2), "--parallel"),
      ]);
      expect(flag.banner).toMatch(/^\d+x PARALLEL$/);
      expect(key).toMatchObject({ banner: flag.banner, inWorkers: true, runs: [1, 1], exitCode: 0 });
    });

    test.concurrent("false is the default: every file in the first process, in one global object", async () => {
      expect(await run(test_("parallel = false"), counts(2))).toMatchObject({
        banner: "",
        inFirstProcess: true,
        runs: [1, 2],
        workers: ["undefined"],
        exitCode: 0,
      });
    });

    test.concurrent("1 is --parallel=1: no workers, and still a global object for each file", async () => {
      const [key, flag] = await Promise.all([
        run(test_("parallel = 1"), counts(2)),
        run("", counts(2), "--parallel=1"),
      ]);
      const one = { banner: "1x PARALLEL", inFirstProcess: true, runs: [1, 1], workers: ["1"], exitCode: 0 };
      expect(key).toMatchObject(one);
      expect(flag).toMatchObject(one);
    });

    test.concurrent("--parallel wins", async () => {
      const [over_number, over_false] = await Promise.all([
        run(test_("parallel = 4"), counts(2), "--parallel=2"),
        run(test_("parallel = false"), counts(2), "--parallel=2"),
      ]);
      expect([over_number.banner, over_false.banner]).toEqual(["2x PARALLEL", "2x PARALLEL"]);
    });

    // Four files in at most two workers: one worker runs two of them, and counts to two in what it keeps.
    test.concurrent("--no-isolate leaves each worker one global object", async () => {
      const [key, flag] = await Promise.all([
        run(test_("parallel = 2"), counts(4), "--no-isolate"),
        run("", counts(4), "--parallel=2", "--no-isolate"),
      ]);
      for (const result of [key, flag]) {
        expect(result).toMatchObject({ banner: "2x PARALLEL", inWorkers: true, exitCode: 0 });
        expect(result.runs).toContain(2);
      }
    });

    test.concurrent("--isolate=modules is the isolation of the workers", async () => {
      const [key, flag] = await Promise.all([
        run(test_("parallel = 2"), counts(4), "--isolate=modules"),
        run("", counts(4), "--parallel=2", "--isolate=modules"),
      ]);
      for (const result of [key, flag]) {
        expect(result).toMatchObject({ banner: "2x PARALLEL", inWorkers: true, runs: [1, 1, 1, 1], exitCode: 0 });
        expect(result.seen).toContain(2);
      }
    });

    test.concurrent("a bun test that a test starts gets no workers", async () => {
      const starts = `
        import { test } from "bun:test";
        test("starts a bun test", async () => {
          await using inner = Bun.spawn({ cmd: [process.execPath, "test", "./inner"], stdout: "pipe", stderr: "pipe" });
          const [stdout, exitCode] = await Promise.all([inner.stdout.text(), inner.exited]);
          const banner = stdout.match(/^bun test v\\S+(?: \\(\\S+\\))?(.*)$/m)?.[1].trim();
          // The output of its tests is on its stdout, and they ran in it.
          const pids = [...stdout.matchAll(/ PID=(\\d+)/g)].map(match => Number(match[1]));
          console.log("INNER banner=[" + banner + "] exit=" + exitCode + " pids=" + pids.map(pid => pid === inner.pid));
        });
      `;
      const inner = Object.fromEntries(Object.entries(counts(2)).map(([name, text]) => [`inner/${name}`, text]));
      const files = { "outer-a.test.ts": starts, "outer-b.test.ts": starts, ...inner };
      const result = await run(test_("parallel = 2"), files, "outer-a.test.ts", "outer-b.test.ts");
      expect(result).toMatchObject({ banner: "2x PARALLEL", summary: ["2 pass", "0 fail"], exitCode: 0 });
      expect(result.output.match(/^INNER .*$/gm)).toEqual([
        "INNER banner=[] exit=0 pids=true,true",
        "INNER banner=[] exit=0 pids=true,true",
      ]);
    });

    test.concurrent("a file that run() of node:test starts gets no workers", async () => {
      expect(await run(test_("parallel = 2"), counts(1), "--test-run-child")).toMatchObject({
        banner: "",
        inFirstProcess: true,
        summary: ["1 pass", "0 fail"],
        exitCode: 0,
      });
    });

    test.concurrent.each([
      ["0", "0"],
      ["1.5", "1.5"],
      ["-2", "-2"],
      [`"all"`, `"all"`],
    ])("refuses %s, also when --parallel is there", async (value, received) => {
      const { output, exitCode } = await run(test_(`parallel = ${value}`), counts(1), "--parallel=2");
      expect(output).toContain(
        `error: expected "parallel" to be true, false or a whole number of workers from 1 to 4294967295 but received ${received}`,
      );
      expect(exitCode).toBe(1);
    });
  });
});

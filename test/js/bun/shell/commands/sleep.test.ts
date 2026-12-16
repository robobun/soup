import { $ } from "bun";
import { describe, expect, jest, test } from "bun:test";
import { bunEnv, bunExe, isWindows, tempDir } from "harness";
import { join } from "node:path";
import { createTestBuilder } from "../test_builder";
const TestBuilder = createTestBuilder(import.meta.path);

// On POSIX `sleep` is the system binary unless this flag is set. On Windows the builtin is the default.
const flag = "BUN_ENABLE_EXPERIMENTAL_SHELL_BUILTINS";
const builtinEnv = { ...bunEnv, [flag]: "1" };
// The flag is read once, from the environment that the process starts with.
const builtinIsOn = isWindows || process.env[flag] === "1";

// With an empty PATH the commands below can only be builtins.
const builtinsOnly = { PATH: "" };
// The same for a script that starts a process of Bun, which reads the flag again.
const builtinsOnlyEnv = { ...builtinEnv, ...builtinsOnly };

// Runs `script` on the event loop of this thread. `ms` is how long that took.
async function timed(script: string) {
  const start = Bun.nanoseconds();
  const { stdout, stderr, exitCode } = await $`${{ raw: script }}`.env(builtinsOnly).nothrow().quiet();
  return { ms: (Bun.nanoseconds() - start) / 1e6, stdout: stdout.toString(), stderr: stderr.toString(), exitCode };
}

// Runs `script` with `bun exec`, which has no JavaScript thread: the shell drives its own event loop.
async function exec(script: string) {
  await using proc = Bun.spawn({
    cmd: [bunExe(), "exec", script],
    env: builtinsOnlyEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  return { stdout, stderr, exitCode };
}

// Runs `source` in a process of its own, which is over only when nothing of it waits any more.
async function inChild(source: string) {
  await using proc = Bun.spawn({
    cmd: [bunExe(), "-e", source],
    env: builtinsOnlyEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  return { stdout, stderr, exitCode };
}

if (!builtinIsOn) {
  test("sleep (builtin): this file in a process that starts with the flag", async () => {
    await using proc = Bun.spawn({
      cmd: [bunExe(), "test", import.meta.path],
      env: builtinEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    if (exitCode !== 0) console.error(stdout + stderr);
    expect(stderr).toContain(" 0 fail");
    expect(exitCode).toBe(0);
  }, 120_000);
} else {
  describe.concurrent("sleep", () => {
    test("is a builtin", async () => {
      expect(await timed("sleep 0.01; echo done")).toMatchObject({ stdout: "done\n", stderr: "", exitCode: 0 });
    });

    // A `sleep` is never early. The tests say nothing of how late one is: that is the machine's.
    // A millisecond is left for two clocks: macOS has one for `Bun.nanoseconds()` and one for the event loop.
    test.each([
      ["0.1", 100],
      ["0.1s", 100],
      ["1e-1", 100],
      [".1", 100],
      // With the unit left out, these three would be over in 2 ms or less.
      ["0.002m", 120],
      ["0.00003h", 108],
      ["0.000001d", 86.4],
      // Several operands add up.
      ["0.05 0.05s 0.001m", 160],
    ])("sleep %s waits for %d ms", async (operands, expected) => {
      const { ms, stderr, exitCode } = await timed(`sleep ${operands}`);
      expect({ stderr, exitCode }).toEqual({ stderr: "", exitCode: 0 });
      expect(ms).toBeGreaterThanOrEqual(expected - 1);
    });

    TestBuilder.command`sleep 0; sleep -- 0; sleep 0 0s 0m; echo done`
      .env(builtinsOnly)
      .stdout("done\n")
      .runAsTest("zero does not wait");

    // sleep(1) reads its numbers with strtod(), which skips the space in front of one.
    TestBuilder.command`sleep ${" 0.01"} ${"\t1e-2s"} +0.01; echo done`
      .env(builtinsOnly)
      .stdout("done\n")
      .runAsTest("space or a plus sign in front of a number");

    // Each round parks a new command and arms the timer again. The (exec) half runs the script as a file.
    TestBuilder.command`for i in 1 2 3; do sleep 0.01; echo $i; done`
      .env(builtinsOnlyEnv)
      .stdout("1\n2\n3\n")
      .testMini()
      .runAsTest("one after another in a loop");

    describe("several at once", () => {
      // The one that is due first ends first, whichever started first.
      const script = "sleep 0.5 && echo slow & sleep 0.05 && echo fast & wait; echo after";

      test("on the event loop of a JavaScript thread", async () => {
        expect(await timed(script)).toMatchObject({ stdout: "fast\nslow\nafter\n", stderr: "", exitCode: 0 });
      });

      test("with bun exec", async () => {
        expect(await exec(script)).toEqual({ stdout: "fast\nslow\nafter\n", stderr: "", exitCode: 0 });
      });

      test("in a Worker", async () => {
        const source = `const { stdout } = await Bun.$\`\${{ raw: ${JSON.stringify(script)} }}\`.env({ PATH: "" }).quiet();
          postMessage(stdout.toString());`;
        const url = URL.createObjectURL(new Blob([source]));
        const worker = new Worker(url);
        const { promise, resolve, reject } = Promise.withResolvers<string>();
        worker.onmessage = event => resolve(event.data);
        worker.onerror = event => reject(event.error ?? event.message);
        try {
          expect(await promise).toBe("fast\nslow\nafter\n");
        } finally {
          await worker.terminate();
          URL.revokeObjectURL(url);
        }
      });

      test("one that is due does not end one that has no end", async () => {
        using dir = tempDir("shell-sleep-endless", {});
        const promise = $`sleep infinity && echo never & sleep 0.01; touch due`
          .cwd(String(dir))
          .env(builtinsOnly)
          .nothrow()
          .quiet()
          .run();
        // `touch due` runs after the turn of the event loop that ended `sleep 0.01`.
        while (!(await Bun.file(join(String(dir), "due")).exists())) await Bun.sleep(5);
        promise.kill();
        const { stdout, exitCode } = await promise;
        expect({ stdout: stdout.toString(), exitCode }).toEqual({ stdout: "", exitCode: 128 + 15 });
      });
    });

    describe("in a pipeline", () => {
      TestBuilder.command`sleep 0.02 | cat; echo after`
        .env(builtinsOnlyEnv)
        .stdout("after\n")
        .runAsTest("writes nothing");
      TestBuilder.command`echo ignored | sleep 0.02; echo after`
        .env(builtinsOnly)
        .stdout("after\n")
        .runAsTest("reads nothing");
    });

    describe("without a JavaScript thread", () => {
      test("bun exec waits between two commands", async () => {
        await using proc = Bun.spawn({
          cmd: [bunExe(), "exec", "echo ready; cat; sleep 0.3; echo after"],
          env: builtinsOnlyEnv,
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        });
        const reader = proc.stdout.getReader();
        const decoder = new TextDecoder();
        expect(decoder.decode((await reader.read()).value)).toBe("ready\n");
        // `cat` ends when its input does, so the `sleep` starts after this reading of the clock.
        const start = Bun.nanoseconds();
        proc.stdin.end();
        expect(decoder.decode((await reader.read()).value)).toBe("after\n");
        expect((Bun.nanoseconds() - start) / 1e6).toBeGreaterThanOrEqual(299);
        expect(await proc.exited).toBe(0);
      });

      test("a package.json script", async () => {
        using dir = tempDir("shell-sleep-script", {
          "package.json": JSON.stringify({ scripts: { wait: "sleep 0.05 && echo waited" } }),
        });
        await using proc = Bun.spawn({
          cmd: [bunExe(), "run", "--shell=bun", "--silent", "wait"],
          env: builtinsOnlyEnv,
          cwd: String(dir),
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
        expect({ stdout, stderr, exitCode }).toEqual({ stdout: "waited\n", stderr: "", exitCode: 0 });
      });

      test("sleep infinity waits until the process is killed", async () => {
        await using proc = Bun.spawn({
          cmd: [bunExe(), "exec", "echo started; sleep infinity; echo ended"],
          env: builtinsOnlyEnv,
          stdout: "pipe",
          stderr: "pipe",
        });
        const reader = proc.stdout.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toBe("started\n");
        proc.kill();
        expect({ exited: await proc.exited, signalCode: proc.signalCode }).toEqual({
          exited: 128 + 15,
          signalCode: "SIGTERM",
        });
        // Nothing more was written.
        expect((await reader.read()).done).toBe(true);
      });
    });

    describe("a script that is stopped", () => {
      test.each(["sleep infinity; echo after", "sleep 30 | cat", "sleep 30 & wait; echo after", "echo $(sleep 30)"])(
        "kill() ends %j at once",
        async script => {
          const promise = $`${{ raw: script }}`.env(builtinsOnlyEnv).nothrow().quiet().run();
          promise.kill();
          const { stdout, exitCode } = await promise;
          expect({ stdout: stdout.toString(), exitCode }).toEqual({ stdout: "", exitCode: 128 + 15 });
        },
      );

      // None of these has an end of its own: a year is as long as `infinity` to a test.
      test.each(["inf", "INFINITY", "1e30", "1e308 1e308", "99999999d"])(
        "sleep %s ends with the script",
        async time => {
          const { exitCode } = await $`sleep ${{ raw: time }}; echo after`
            .env(builtinsOnly)
            .nothrow()
            .quiet()
            .timeout(20);
          expect(exitCode).toBe(128 + 15);
        },
      );

      test("kill() takes the signal for the exit code", async () => {
        const promise = $`sleep 30`.env(builtinsOnly).nothrow().quiet().run();
        promise.kill("SIGKILL");
        expect((await promise).exitCode).toBe(128 + 9);
      });

      test("signal() ends it when the signal aborts", async () => {
        const controller = new AbortController();
        const promise = $`sleep 30; echo after`.env(builtinsOnly).nothrow().quiet().signal(controller.signal).run();
        controller.abort();
        const { stdout, exitCode } = await promise;
        expect({ stdout: stdout.toString(), exitCode }).toEqual({ stdout: "", exitCode: 128 + 15 });
      });

      test("a kill() before the command starts leaves it nothing to wait for", async () => {
        // The stream is pulled when the redirect is set up, which is before `sleep` starts.
        let promise: ReturnType<typeof $>;
        const body = new Response(
          new ReadableStream({
            pull(controller) {
              promise.kill();
              controller.close();
            },
          }),
        );
        // Not run() here: the script starts once `promise` is there for pull() to stop.
        promise = $`sleep 30 < ${body}`.env(builtinsOnly).nothrow().quiet();
        expect((await promise).exitCode).toBe(128 + 15);
      });

      test("a JavaScript error in another command ends it, and the process does not wait for it", async () => {
        const result = await inChild(/* js */ `
          import { $ } from "bun";
          const failing = new Response(
            new ReadableStream({
              async pull(controller) {
                await Bun.sleep(1);
                controller.error(new RangeError("the body failed"));
              },
            }),
          );
          // Not quiet: a \`sleep\` that is no builtin would say so on stderr.
          console.log(await $\`sleep 30 & cat < \${failing}\`.then(() => "no error", error => error.message));
        `);
        expect(result).toEqual({ stdout: "the body failed\n", stderr: "", exitCode: 0 });
      });

      test.skipIf(typeof Bun.ModuleGraph !== "function")(
        "a Bun.ModuleGraph that is disposed ends it, and the process does not wait for it",
        async () => {
          const result = await inChild(/* js */ `
          const graph = new Bun.ModuleGraph();
          graph.run(() => {
            const settled = () => console.log("settled");
            Bun.$\`sleep 30; echo after\`.nothrow().then(settled, settled);
          });
          graph.dispose();
          console.log("disposed");
        `);
          // The promise of a disposed graph never settles.
          expect(result).toEqual({ stdout: "disposed\n", stderr: "", exitCode: 0 });
        },
      );
    });

    describe("operands that are no time", () => {
      TestBuilder.command`sleep`
        .env(builtinsOnly)
        .exitCode(1)
        .stderr("usage: sleep number[smhd]...\n")
        .runAsTest("none");

      for (const operand of ["abc", "1x", "1.5.5", "nan", "0x10", "5 s", "", "s", "1_000"]) {
        TestBuilder.command`sleep ${operand}`
          .env(builtinsOnly)
          .exitCode(1)
          .stderr(`sleep: invalid time interval '${operand}'\n`)
          .runAsTest(JSON.stringify(operand));
      }

      // It says so before it waits for the first one.
      TestBuilder.command`sleep 30 soon`
        .env(builtinsOnly)
        .exitCode(1)
        .stderr("sleep: invalid time interval 'soon'\n")
        .runAsTest("after one that is");

      TestBuilder.command`sleep -1`
        .env(builtinsOnly)
        .exitCode(1)
        .stderr("sleep: illegal option -- 1\n")
        .runAsTest("a negative number");

      TestBuilder.command`sleep oops; echo $(sleep); echo next`
        .env(builtinsOnlyEnv)
        .stdout("\nnext\n")
        .stderr("sleep: invalid time interval 'oops'\nusage: sleep number[smhd]...\n")
        .testMini()
        .runAsTest("the script goes on");
    });
  });

  // Not with the tests above, which run at once: the clock of `jest` is the clock of the whole file.
  test.serial("sleep: fake timers do not hold it and do not end it", async () => {
    // The real clock: read before the fake one is on, and again after it is off.
    const start = Bun.nanoseconds();
    jest.useFakeTimers();
    try {
      // run() starts the script, so the fake clock jumps while the `sleep` waits.
      const script = $`sleep 0.3`.env(builtinsOnly).quiet().run();
      jest.advanceTimersByTime(60_000);
      expect((await script).exitCode).toBe(0);
    } finally {
      jest.useRealTimers();
    }
    expect((Bun.nanoseconds() - start) / 1e6).toBeGreaterThanOrEqual(299);
  });
}

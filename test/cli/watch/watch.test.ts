import type { Subprocess } from "bun";
import { spawn } from "bun";
import { afterEach, expect, it } from "bun:test";
import { bunEnv, bunExe, isLinux, isMacOS, isWindows, tempDir, tmpdirSync } from "harness";
import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";

let watchee: Subprocess;

function stdoutWaiter(proc: Subprocess<"ignore", "pipe", any>) {
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let output = "";
  return {
    waitFor: async (needle: string) => {
      while (!output.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`stream closed, output so far: ${JSON.stringify(output)}`);
        output += decoder.decode(value, { stream: true });
      }
    },
    release: () => reader.releaseLock(),
    output: () => output,
  };
}

/** One write. `Bun.write()` writes and then truncates, which can be a second restart, or one that reads half of each. */
function save(path: string, contents: string) {
  writeFileSync(path, contents.padEnd(statSync(path).size), { flag: "r+" });
}

for (const dir of ["dir", "©️"]) {
  it(`should watch files${dir === "dir" ? "" : " (non-ascii path)"}`, async () => {
    const cwd = join(tmpdirSync(), dir);
    const path = join(cwd, "watchee.js");

    const source = (i: number) => `console.log(${i}, __dirname);`;

    let i = 0;
    await Bun.write(path, source(i));
    await Bun.sleep(1000);
    watchee = spawn({
      cwd,
      cmd: [bunExe(), "--watch", "watchee.js"],
      env: bunEnv,
      stdout: "pipe",
      stderr: "inherit",
      stdin: "ignore",
    });

    for await (const line of watchee.stdout as ReadableStream<Uint8Array>) {
      if (i == 10) break;
      var str = new TextDecoder().decode(line);
      expect(str).toContain(`${i} ${cwd}`);
      i++;
      save(path, source(i));
    }
    rmSync(path);
  }, 10000);
}

afterEach(async () => {
  // SIGKILL, not the default SIGTERM: the wedge fixtures below register a
  // SIGTERM handler and never yield, so SIGTERM can't kill them — a leaked
  // pair spins at full CPU until someone notices. Await the exit so a test
  // failure can't strand the child past the suite.
  if (watchee) {
    watchee.kill("SIGKILL");
    await watchee.exited;
    watchee = undefined!;
  }
});

it.skipIf(isWindows)(
  "process.exit() in a watch kill-signal handler never returns to JS",
  async () => {
    using dir = tempDir("watch-exit-in-sigterm", {
      "exiter.js": `process.on("SIGTERM", () => {
  process.exit(0);
  require("fs").writeFileSync("should-not-write.txt", "hello");
});
process.on("SIGTERM", () => {
  require("fs").writeFileSync("second-listener-ran.txt", "hello");
});
setImmediate(() => console.log("started"));
setInterval(() => {}, 1000);
`,
    });
    const cwd = String(dir);
    const path = join(cwd, "exiter.js");
    watchee = spawn({
      cwd,
      cmd: [bunExe(), "--watch", "exiter.js"],
      env: bunEnv,
      stdout: "pipe",
      stderr: "inherit",
      stdin: "ignore",
    });
    let starts = 0;
    let touched = false;
    const decoder = new TextDecoder();
    await (async () => {
      // Output written before this reader attaches waits in the kernel pipe
      // buffer, so no start can be missed. Lines are reassembled across chunk
      // boundaries before matching.
      let buffered = "";
      for await (const chunk of watchee.stdout as ReadableStream<Uint8Array>) {
        buffered += decoder.decode(chunk);
        let newline;
        while ((newline = buffered.indexOf("\n")) !== -1) {
          const line = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          if (line.includes("started") && ++starts === 2) return;
          if (starts === 1 && !touched) {
            touched = true;
            // First boot seen: touch the file to trigger the kill-signal reload.
            save(path, (await Bun.file(path).text()) + "\n// touched");
          }
        }
      }
      // The child exiting before the reload start is a failure of the watch
      // path itself; without this the absent-file expects below pass vacuously.
      throw new Error(`watchee stdout ended after ${starts} start(s); expected 2`);
    })();
    expect(await Bun.file(join(cwd, "should-not-write.txt")).exists()).toBe(false);
    expect(await Bun.file(join(cwd, "second-listener-ran.txt")).exists()).toBe(false);
  },
  10000,
);

// While one thread is inside execve(2), Linux fails every clone(CLONE_FS) in
// the process with EAGAIN until the exec has killed the other threads
// (fs/exec.c check_unsafe_exec, kernel/fork.c copy_fs). The --watch reload
// runs execve on the watcher thread, so a GC marker or worker thread that the
// JS thread spawned at that moment failed, and WTF::Thread::create aborted the
// process. The fixture keeps the JS thread inside pthread_create for the whole
// run and records the first failure in a file that outlives each exec'd image.
it.skipIf(!isLinux)(
  "a --watch reload does not fail pthread_create on the other threads",
  async () => {
    using dir = tempDir("watch-reload-pthread-create", {
      "spinner.js": `import { spawnThreadsForTesting } from "bun:internal-for-testing";
import { openSync } from "node:fs";
const fd = openSync("failures.txt", "a");
console.log("started");
for (;;) spawnThreadsForTesting(1000, fd, 2);
`,
    });
    const cwd = String(dir);
    const path = join(cwd, "spinner.js");
    const proc = spawn({
      cwd,
      cmd: [bunExe(), "--watch", "--no-clear-screen", "spinner.js"],
      env: bunEnv,
      stdout: "pipe",
      stderr: "inherit",
      stdin: "ignore",
    });
    watchee = proc;
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let output = "";
    const waitForStarts = async (count: number) => {
      while (output.split("started\n").length - 1 < count) {
        const { value, done } = await reader.read();
        // stdout survives the exec, so a closed pipe means the process died
        // instead of reloading.
        if (done) throw new Error(`watchee exited after ${count - 1} reload(s): ${JSON.stringify(output)}`);
        output += decoder.decode(value, { stream: true });
      }
    };

    const reloads = 8;
    await waitForStarts(1);
    for (let i = 1; i <= reloads; i++) {
      save(path, (await Bun.file(path).text()) + `// touch ${i}\n`);
      await waitForStarts(i + 1);
    }
    reader.releaseLock();
    proc.kill("SIGKILL");
    await proc.exited;

    expect(await Bun.file(join(cwd, "failures.txt")).text()).toBe("");
  },
  30000,
);

// Environment variables are read once at startup, so the .env files bun loaded
// are watched too: editing one restarts the process like editing a module.
it("--watch restarts when a loaded .env file changes", async () => {
  using dir = tempDir("watch-dotenv", {
    ".env": "GREETING=hello\n",
    ".env.local": "TARGET=world\n",
    "app.js": `console.log(process.env.GREETING + " " + process.env.TARGET); setInterval(() => {}, 1000);`,
  });

  watchee = spawn({
    cmd: [bunExe(), "--watch", "app.js"],
    cwd: String(dir),
    // `bun test` runs with NODE_ENV=test, under which .env.local is not loaded.
    env: { ...bunEnv, NODE_ENV: "development" },
    stdout: "pipe",
    stderr: "inherit",
    stdin: "ignore",
  });

  const { waitFor, release } = stdoutWaiter(watchee);

  await waitFor("hello world");
  await Bun.write(join(String(dir), ".env"), "GREETING=bye\n");
  await waitFor("bye world");
  await Bun.write(join(String(dir), ".env.local"), "TARGET=moon\n");
  await waitFor("bye moon");

  release();
  watchee.kill("SIGKILL");
  await watchee.exited;
});

it("--watch restarts when an --env-file file changes", async () => {
  using dir = tempDir("watch-env-file-flag", {
    "config/app.env": "GREETING=hello\n",
    "app.js": `console.log(process.env.GREETING); setInterval(() => {}, 1000);`,
  });

  watchee = spawn({
    cmd: [bunExe(), "--watch", "--env-file=config/app.env", "app.js"],
    cwd: String(dir),
    env: bunEnv,
    stdout: "pipe",
    stderr: "inherit",
    stdin: "ignore",
  });

  const { waitFor, release } = stdoutWaiter(watchee);

  await waitFor("hello");
  await Bun.write(join(String(dir), "config/app.env"), "GREETING=bye\n");
  await waitFor("bye");

  release();
  watchee.kill("SIGKILL");
  await watchee.exited;
});

// The two tests below build an LD_PRELOAD shim around the libc calls that Watcher::init() and
// start() make on Linux. NO_CORE_C disables core files, which CI's runner would flag as a crash.
const cc = Bun.which("cc") || Bun.which("gcc") || Bun.which("clang");
const NO_CORE_C = /* c */ `
#include <sys/resource.h>
__attribute__((constructor)) static void no_core(void) {
  struct rlimit rl = {0, 0};
  setrlimit(RLIMIT_CORE, &rl);
}
`;

async function compileShim(dir: string): Promise<string> {
  const shimPath = join(dir, "shim.so");
  await using ccProc = Bun.spawn({
    cmd: [cc!, "-shared", "-fPIC", "-o", shimPath, join(dir, "shim.c"), "-ldl", "-lpthread"],
    env: bunEnv,
    stderr: "pipe",
    stdout: "pipe",
  });
  const [ccOut, ccErr, ccExit] = await Promise.all([ccProc.stdout.text(), ccProc.stderr.text(), ccProc.exited]);
  if (ccExit !== 0) throw new Error(`shim compile failed: ${ccErr || ccOut}`);
  return shimPath;
}

async function runWatcheeWithShim(dir: string, shimPath: string, args: string[]) {
  const existing = bunEnv.LD_PRELOAD;
  await using proc = Bun.spawn({
    // --debug-crash-handler-use-trace-string skips the debug build's slow
    // backtrace symbolication so an aborting child exits promptly.
    cmd: [bunExe(), "--debug-crash-handler-use-trace-string", ...args],
    cwd: dir,
    env: { ...bunEnv, LD_PRELOAD: existing ? `${shimPath}:${existing}` : shimPath },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  return { stdout, stderr, exitCode, signalCode: proc.signalCode };
}

// Watcher::start() must propagate a failed thread spawn as an Err through its
// Result return instead of aborting inside start() with `.expect()`. The shim
// arms on inotify_init1 (which Watcher::init() calls on Linux immediately
// before start()) and fails the very next pthread_create.
it.skipIf(!isLinux || !cc)("propagates FileWatcher thread spawn failure instead of panicking in start()", async () => {
  const SHIM_C = /* c */ `
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <pthread.h>
${NO_CORE_C}
static int (*real_inotify_init1)(int);
static int (*real_pthread_create)(pthread_t *, const pthread_attr_t *, void *(*)(void *), void *);
static volatile int armed = 0;

int inotify_init1(int flags) {
  if (!real_inotify_init1) real_inotify_init1 = dlsym(RTLD_NEXT, "inotify_init1");
  /* Watcher::start() retries once on EAGAIN; fail both attempts. */
  armed = 2;
  return real_inotify_init1(flags);
}

int pthread_create(pthread_t *t, const pthread_attr_t *a, void *(*f)(void *), void *arg) {
  if (!real_pthread_create) real_pthread_create = dlsym(RTLD_NEXT, "pthread_create");
  if (armed) {
    armed--;
    return EAGAIN;
  }
  return real_pthread_create(t, a, f, arg);
}
`;
  using dir = tempDir("watch-spawn-fail", {
    "shim.c": SHIM_C,
    "watchee.js": "console.log('unreachable');\n",
  });
  const shimPath = await compileShim(String(dir));
  const { stdout, stderr, exitCode } = await runWatcheeWithShim(String(dir), shimPath, ["--watch", "watchee.js"]);

  // The .expect("spawn FileWatcher thread") panic inside start() must be gone;
  // the error now reaches the caller, which reports it by errno name.
  expect(stderr).not.toContain("spawn FileWatcher thread");
  expect(stderr).toContain("Failed to start File Watcher: EAGAIN");
  expect(stdout).not.toContain("unreachable");
  expect(exitCode).not.toBe(0);
});

// EMFILE means the user is out of inotify instances or the process is out of file descriptors.
it.skipIf(!isLinux || !cc)("prints an error and exits with code 1 when inotify_init1 fails", async () => {
  using dir = tempDir("watch-init-fail", {
    "shim.c": /* c */ `
#include <errno.h>
${NO_CORE_C}
int inotify_init1(int flags) {
  (void)flags;
  errno = EMFILE;
  return -1;
}
`,
    "watchee.js": "console.log('unreachable');\n",
  });
  const shimPath = await compileShim(String(dir));
  expect(await runWatcheeWithShim(String(dir), shimPath, ["--watch", "watchee.js"])).toEqual({
    stdout: "",
    stderr: "error: Failed to enable File Watcher: EMFILE\n",
    exitCode: 1,
    signalCode: null,
  });
});

it.skipIf(isWindows)("--watch reports an error when its executable was deleted", async () => {
  using dir = tempDir("watch-exe-removed", {
    "app/entry.js": `console.log("iter first"); setInterval(() => {}, 1000);`,
  });
  const exe = join(String(dir), basename(bunExe()));
  copyFileSync(bunExe(), exe);
  const proc = spawn({
    // The flag skips a debug build's slow crash symbolication.
    cmd: [exe, "--debug-crash-handler-use-trace-string", "--watch", "entry.js"],
    cwd: join(String(dir), "app"),
    env: bunEnv,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  watchee = proc;
  const stderr = proc.stderr.text();

  const { waitFor, release } = stdoutWaiter(proc);
  await waitFor("iter first");
  release();

  rmSync(exe);
  save(join(String(dir), "app", "entry.js"), `console.log("iter second");`);

  expect(await stderr).toContain(`error: Failed to reload "${exe}`);
  expect(await stderr).toContain(`ENOENT (execve)`);
  expect(await proc.exited).toBe(1);
});

// On Windows, the first --watch process acts as a manager that restarts the script in a child process on every change.
it.skipIf(!isWindows)("--watch reports an error when its executable was renamed", async () => {
  // Windows can keep the renamed executable mapped briefly after the manager exits, so ignore a failed delete.
  const dir = tempDir("watch-exe-renamed", {
    "app/entry.js": `console.log("iter first"); setInterval(() => {}, 1000);`,
  });
  try {
    const exe = join(String(dir), basename(bunExe()));
    copyFileSync(bunExe(), exe);
    await using proc = spawn({
      cmd: [exe, "--watch", "entry.js"],
      cwd: join(String(dir), "app"),
      env: bunEnv,
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    const stderr = proc.stderr.text();

    const { waitFor, release } = stdoutWaiter(proc);
    await waitFor("iter first");
    release();

    renameSync(exe, exe + ".renamed");
    save(join(String(dir), "app", "entry.js"), `console.log("iter second");`);

    expect((await stderr).replaceAll("\r\n", "\n")).toBe(`error: Failed to start "${exe}": ENOENT (CreateProcessW)\n`);
    expect(await proc.exited).toBe(1);
  } finally {
    try {
      rmSync(String(dir), { recursive: true, force: true });
    } catch {}
  }
});

// The listeners of the kill signal are the last JavaScript that runs before the process starts again. A signal that
// arrives while they run used to be queued for a loop that did not turn again.
for (const [how, statement] of [
  ["returns", ""],
  ["calls process.exit()", "process.exit();"],
]) {
  it.skipIf(isWindows)(
    `a SIGTERM that arrives while --watch restarts the process ends it (the listener ${how})`,
    async () => {
      using dir = tempDir("watch-sigterm-during-restart", {
        "script.js": `
          const { spawnSync } = require("node:child_process");
          process.on("SIGTERM", () => {
            spawnSync("kill", ["-TERM", String(process.pid)]);
            ${statement}
          });
          setImmediate(() => console.log("ready"));
          setInterval(() => {}, 1000);
        `,
      });
      const proc = (watchee = spawn({
        cmd: [bunExe(), "--watch", "--no-clear-screen", "script.js"],
        cwd: String(dir),
        env: bunEnv,
        stdout: "pipe",
        stderr: "inherit",
        stdin: "ignore",
      }));
      const { waitFor, release, output } = stdoutWaiter(proc);
      await waitFor("ready\n");
      const path = join(String(dir), "script.js");
      save(path, readFileSync(path, "utf8") + "\n");
      await waitFor("ready\nready\n").catch(() => proc.exited);
      release();
      expect({ output: output(), signalCode: proc.signalCode }).toEqual({ output: "ready\n", signalCode: "SIGTERM" });
    },
  );

  // Node restarts the script whatever its listener does.
  it.skipIf(isWindows)(
    `a SIGTERM that the listener sends to its own process does not stop the restart (the listener ${how})`,
    async () => {
      using dir = tempDir("watch-sigterm-to-self-during-restart", {
        "script.js": `
          process.on("SIGTERM", () => {
            process.kill(process.pid, "SIGTERM");
            ${statement}
          });
          setImmediate(() => console.log("ready"));
          setInterval(() => {}, 1000);
        `,
      });
      const proc = (watchee = spawn({
        cmd: [bunExe(), "--watch", "--no-clear-screen", "script.js"],
        cwd: String(dir),
        env: bunEnv,
        stdout: "pipe",
        stderr: "inherit",
        stdin: "ignore",
      }));
      const { waitFor, release } = stdoutWaiter(proc);
      await waitFor("ready\n");
      const path = join(String(dir), "script.js");
      save(path, readFileSync(path, "utf8") + "\n");
      await waitFor("ready\nready\n");
      release();
    },
  );
}

it.skipIf(isWindows)("a SIGTERM whose listener has run does not stop the next restart", async () => {
  using dir = tempDir("watch-sigterm-seen", {
    "script.js": `
      process.on("SIGTERM", () => setImmediate(() => console.log("seen")));
      setImmediate(() => console.log("ready"));
      setInterval(() => {}, 1000);
    `,
  });
  const proc = (watchee = spawn({
    cmd: [bunExe(), "--watch", "--watch-kill-signal", "SIGINT", "--no-clear-screen", "script.js"],
    cwd: String(dir),
    env: bunEnv,
    stdout: "pipe",
    stderr: "inherit",
    stdin: "ignore",
  }));
  const { waitFor, release } = stdoutWaiter(proc);
  await waitFor("ready\n");
  proc.kill("SIGTERM");
  await waitFor("ready\nseen\n");
  const path = join(String(dir), "script.js");
  save(path, readFileSync(path, "utf8") + "\n");
  await waitFor("ready\nseen\nready\n");
  release();
});

// The watcher's thread starts the process again if the kill signal has no listeners, and if the script is busy.
for (const killSignal of ["SIGINT", "SIGTERM"]) {
  for (const sender of ["another process", "the script"]) {
    it.skipIf(isWindows)(
      `a SIGTERM that ${sender} sent ${sender === "the script" ? "does not stop" : "ends"} a busy script that --watch restarts (the kill signal is ${killSignal})`,
      async () => {
        using dir = tempDir("watch-sigterm-of-busy-script", {
          "script.js": `
            process.on("SIGTERM", () => {});
            ${sender === "the script" ? `process.kill(process.pid, "SIGTERM");` : ""}
            console.log("ready");
            const end = Date.now() + 30_000;
            while (Date.now() < end) {}
          `,
        });
        const proc = (watchee = spawn({
          cmd: [bunExe(), "--watch", "--watch-kill-signal", killSignal, "--no-clear-screen", "script.js"],
          cwd: String(dir),
          env: bunEnv,
          stdout: "pipe",
          stderr: "inherit",
          stdin: "ignore",
        }));
        const { waitFor, release, output } = stdoutWaiter(proc);
        await waitFor("ready\n");
        if (sender === "another process") proc.kill("SIGTERM");
        const path = join(String(dir), "script.js");
        save(path, readFileSync(path, "utf8") + "\n");
        await waitFor("ready\nready\n").catch(() => proc.exited);
        release();
        expect({ output: output(), signalCode: proc.signalCode }).toEqual(
          sender === "the script"
            ? { output: "ready\nready\n", signalCode: null }
            : { output: "ready\n", signalCode: "SIGTERM" },
        );
      },
    );
  }
}

// A script that registers a SIGTERM handler and then spins in synchronous
// code must still restart on file change: the watcher thread posts the reload
// to the JS thread first (so listeners can run), but forces the reload itself
// after a bounded grace window when the JS thread never drains the task.
it("--watch forces a restart when the kill-signal listener thread is stuck in sync code", async () => {
  using dir = tempDir("watch-busy-sigterm", {
    "busy.js": `
      process.on("SIGTERM", () => {});
      console.log("iter first");
      // The busy loop never yields to the event loop, so the posted
      // HotReloadTask cannot run and the watcher-thread fallback must
      // fire. Self-limiting: it spins far past the 500ms fallback window
      // but exits on its own, so a leaked watch pair cannot burn CPU
      // forever if the test dies before killing it.
      const end = Date.now() + 30_000;
      while (Date.now() < end) {}
      process.exit(1);
    `,
  });

  watchee = spawn({
    cmd: [bunExe(), "--watch", "busy.js"],
    cwd: String(dir),
    env: bunEnv,
    stdout: "pipe",
    stderr: "inherit",
  });

  const { waitFor, release } = stdoutWaiter(watchee);

  await waitFor("iter first");
  save(
    join(String(dir), "busy.js"),
    `process.on("SIGTERM", () => {});
     console.log("iter second");
     process.exit(0);`,
  );
  await waitFor("iter second");

  release();
  watchee.kill("SIGKILL");
  await watchee.exited;
}, 30000);

// Same fallback, but the wedge is *inside* the handler rather than before
// the posted task drains: the emit-flag stays true for the handler's full
// synchronous duration, and the grace thread must still force the reload
// when the handler never returns.
it("--watch forces a restart when the kill-signal handler itself never returns", async () => {
  using dir = tempDir("watch-sigterm-wedged-handler", {
    "busy.js": `
      process.on("SIGTERM", () => {
        const end = Date.now() + 30_000;
        while (Date.now() < end) {}
        process.exit(1);
      });
      setImmediate(() => console.log("iter first"));
      setInterval(() => {}, 1000);
    `,
  });

  watchee = spawn({
    cmd: [bunExe(), "--watch", "busy.js"],
    cwd: String(dir),
    env: bunEnv,
    stdout: "pipe",
    stderr: "inherit",
  });

  const { waitFor, release } = stdoutWaiter(watchee);

  await waitFor("iter first");
  save(
    join(String(dir), "busy.js"),
    `console.log("iter second");
     process.exit(0);`,
  );
  await waitFor("iter second");

  release();
  watchee.kill("SIGKILL");
  await watchee.exited;
}, 30000);

// With colors enabled, a reload also clears the terminal. The forced reload
// runs on the grace thread, which has its own thread-local Output state; the
// clear used to write through that thread's never-initialized writers and
// segfault instead of restarting.
it("--watch forced restart clears the terminal when colors are enabled", async () => {
  using dir = tempDir("watch-busy-sigterm-clear-screen", {
    "busy.js": `
      process.on("SIGTERM", () => {});
      console.log("iter first");
      const end = Date.now() + 30_000;
      while (Date.now() < end) {}
      process.exit(1);
    `,
  });

  const env: typeof bunEnv = { ...bunEnv, FORCE_COLOR: "1" };
  delete env.NO_COLOR;
  // stderr is piped, not inherited: the clear sequence below would otherwise
  // wipe the terminal running the test suite.
  const proc = spawn({
    cmd: [bunExe(), "--watch", "busy.js"],
    cwd: String(dir),
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  watchee = proc;
  const stderr = proc.stderr.text();

  const { waitFor, release, output } = stdoutWaiter(proc);

  await waitFor("iter first");
  save(
    join(String(dir), "busy.js"),
    `process.on("SIGTERM", () => {});
     console.log("iter second");
     process.exit(0);`,
  );
  await waitFor("iter second");

  release();
  proc.kill("SIGKILL");
  await proc.exited;

  const clearScreen = "\x1b[2J\x1b[3J\x1b[H";
  expect(output()).toContain(clearScreen);
  const [beforeReload, afterReload] = output().split(clearScreen);
  expect(beforeReload).toContain("iter first");
  expect(afterReload).toContain("iter second");
  expect(await stderr).toContain(clearScreen);
}, 30000);

// execve replaces the process without reaching on_exit(), so the compile
// cache must be flushed explicitly on the reload path; otherwise
// NODE_COMPILE_CACHE never writes anything under --watch.
it("NODE_COMPILE_CACHE persists across a --watch reload", async () => {
  using dir = tempDir("watch-compile-cache", {
    "dep.js": `module.exports = 1;`,
    "app.js": `require("./dep.js"); console.log("iter first");`,
  });
  const cacheDir = join(String(dir), ".cc");

  watchee = spawn({
    cmd: [bunExe(), "--watch", "app.js"],
    cwd: String(dir),
    env: { ...bunEnv, NODE_COMPILE_CACHE: cacheDir },
    stdout: "pipe",
    stderr: "inherit",
  });

  const { waitFor, release } = stdoutWaiter(watchee);

  await waitFor("iter first");
  save(join(String(dir), "app.js"), `require("./dep.js"); console.log("iter second");`);
  await waitFor("iter second");

  release();
  watchee.kill("SIGKILL");
  await watchee.exited;

  // The first iteration persisted before execve; the <version-tag>/<hash>
  // files must now exist on disk.
  const entries = readdirSync(cacheDir, { recursive: true, withFileTypes: true });
  expect(entries.filter(e => e.isFile()).length).toBeGreaterThan(0);
}, 30000);

// The workers of a parallel run load the test files, so the watcher of the first process had no file
// to restart for. Under --watch the files run in that process, as with --parallel=1.
async function rerunsParallelTestFiles(flags: string[], files: Record<string, string> = {}) {
  const prints = (name: string) =>
    `import { test } from "bun:test";\nimport { value } from "./helper.js";\ntest("${name}", () => console.log("${name} sees " + value));\n`;
  using dir = tempDir("watch-test-parallel", {
    "helper.js": `export const value = "one";\n`,
    "a.test.js": prints("a"),
    "b.test.js": prints("b"),
    ...files,
  });

  watchee = spawn({
    cmd: [bunExe(), "test", "--watch", ...flags],
    cwd: String(dir),
    // This file can be one of a parallel run itself, and a `bun test` inside of one reads no `parallel`.
    env: { ...bunEnv, BUN_TEST_WORKER_ID: undefined },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const out = stdoutWaiter(watchee as Subprocess<"ignore", "pipe", "pipe">);
  // The summary of a run goes to stderr, and after it the run has loaded all that it watches.
  const err = stdoutWaiter({ stdout: (watchee as Subprocess<"ignore", "pipe", "pipe">).stderr } as any);

  await out.waitFor("a sees one\n");
  await out.waitFor("b sees one\n");
  await err.waitFor("Ran 2 tests across 2 files.");
  expect(out.output()).toContain("1x PARALLEL");

  save(join(String(dir), "helper.js"), `export const value = "two";\n`);
  await out.waitFor("a sees two\n");
  await out.waitFor("b sees two\n");

  out.release();
  err.release();
  watchee.kill("SIGKILL");
  await watchee.exited;
}

it(
  "bun test --watch --parallel reruns the files when what they import changes",
  () => rerunsParallelTestFiles(["--parallel=2"]),
  30000,
);

it(
  "bun test --watch with parallel in bunfig.toml reruns the files when what they import changes",
  () => rerunsParallelTestFiles([], { "bunfig.toml": "[test]\nparallel = 2\n" }),
  30000,
);

// NODE_CHANNEL_FD survives in environ across execve; the fd it names must
// survive too, so the reloaded image re-attaches to a live socket instead
// of a closed one and the parent keeps receiving 'message' events.
it.skipIf(isWindows)(
  "IPC to the parent survives a --watch reload",
  async () => {
    using dir = tempDir("watch-ipc-reload", {
      "app.js": `process.send?.("iter first"); setInterval(() => {}, 1000);`,
    });

    const messages: string[] = [];
    watchee = spawn({
      cmd: [bunExe(), "--watch", "app.js"],
      cwd: String(dir),
      env: bunEnv,
      stdout: "inherit",
      stderr: "inherit",
      ipc(message) {
        messages.push(String(message));
      },
    });

    const deadline = Date.now() + 20000;
    while (!messages.includes("iter first") && Date.now() < deadline) await Bun.sleep(10);
    expect(messages).toContain("iter first");

    save(join(String(dir), "app.js"), `process.send?.("iter second");`);
    while (!messages.includes("iter second") && Date.now() < deadline) await Bun.sleep(10);
    expect(messages).toContain("iter second");

    watchee.kill("SIGKILL");
    await watchee.exited;
  },
  30000,
);

// The files and directories a process holds open, as (fd, path) pairs. Linux
// reads /proc, macOS asks lsof (the kernel has no per-process fd listing
// there). lsof also lists the cwd, the executable and mapped libraries under
// the fd names "cwd", "txt" and "mem"; a numbered fd is a real descriptor.
function openFds(pid: number): { fd: string; path: string }[] {
  if (isLinux) {
    const fdDir = `/proc/${pid}/fd`;
    return readdirSync(fdDir).flatMap(fd => {
      // The process is live, so an fd listed a moment ago can be closed by
      // the time it is read. A closed fd is not a held path.
      try {
        return [{ fd, path: readlinkSync(join(fdDir, fd)) }];
      } catch {
        return [];
      }
    });
  }
  const out = Bun.spawnSync({ cmd: ["lsof", "-Ffn", "-p", String(pid)], stdout: "pipe", stderr: "ignore" });
  const fds: { fd: string; path: string }[] = [];
  let fd = "";
  for (const line of out.stdout.toString().split("\n")) {
    if (line.startsWith("f")) fd = line.slice(1);
    else if (line.startsWith("n/")) fds.push({ fd, path: line.slice(1) });
  }
  return fds;
}

function openPaths(pid: number): string[] {
  return openFds(pid).map(e => e.path);
}

// Watch mode used to make the resolver keep every directory and symlink
// descriptor it opened, most of them under node_modules, which the watcher
// never registers. On macOS each one is an fd for the life of the dev
// server, and a monorepo with the isolated linker reached tens of thousands
// of them (#42702).
for (const [mode, args] of [
  ["--watch", ["--watch", "--no-clear-screen", "main.ts"]],
  ["--hot", ["--hot", "--no-clear-screen", "main.ts"]],
  ["test --watch", ["test", "--watch", "main.test.ts"]],
] as const) {
  it.skipIf(isWindows || (isMacOS && !Bun.which("lsof")))(
    `${mode} holds no file descriptors for paths under node_modules`,
    async () => {
      using dir = tempDir("watch-node-modules-fds", {
        "main.ts": `import { x } from "dep";
import { y } from "dep2";
console.log("ready", x, y);
setInterval(() => {}, 1e6);
`,
        "main.test.ts": `import { test } from "bun:test";
import { x } from "dep";
import { y } from "dep2";
test("ready", () => console.log("ready", x, y));
`,
        "node_modules/dep/package.json": JSON.stringify({
          name: "dep",
          type: "module",
          exports: { ".": { import: "./dist/esm/index.js" } },
        }),
        "node_modules/dep/dist/esm/index.js": "export const x = 1;",
        // The layout of the isolated linker: the real package lives under
        // node_modules/.bun and node_modules/dep2 is a symlink to it.
        "node_modules/.bun/dep2@1.0.0/node_modules/dep2/package.json": JSON.stringify({
          name: "dep2",
          type: "module",
          main: "./dist/index.js",
        }),
        "node_modules/.bun/dep2@1.0.0/node_modules/dep2/dist/index.js": "export const y = 2;",
      });
      const cwd = realpathSync(String(dir));
      symlinkSync(join(".bun", "dep2@1.0.0", "node_modules", "dep2"), join(cwd, "node_modules", "dep2"));

      watchee = spawn({
        cwd,
        cmd: [bunExe(), ...args],
        env: bunEnv,
        stdout: "pipe",
        stderr: "inherit",
        stdin: "ignore",
      });
      const waiter = stdoutWaiter(watchee);
      await waiter.waitFor("ready 1 2");

      const held = openPaths(watchee.pid);
      waiter.release();

      // stdin, stdout and stderr are always there, so an empty list means the
      // listing failed rather than that nothing is held.
      expect(held.length).toBeGreaterThan(0);
      expect(held.filter(p => p.startsWith(cwd) && p.includes("node_modules"))).toEqual([]);
    },
  );
}

// A --watch reload is an execve of the same binary. Linux marks every fd
// close-on-exec with close_range() first, macOS has no such sweep, so an fd
// the watcher opened without O_CLOEXEC survives into the new image and the
// watcher opens another one: one leaked directory fd per reload (#42700).
const watchCloexecFiles = {
  "dep.ts": `export const x = 1;`,
  "main.ts": `import { x } from "./dep";\nconsole.log("started", x);\nsetInterval(() => {}, 1e6);\n`,
};

// The numbered fds of `pid` under `cwd`, keyed by the path relative to it
// ("/" is the directory itself). The watcher thread registers the entrypoint,
// its import and their directory after the script starts, so this polls until
// all three are open.
async function watchedFds(pid: number, cwd: string): Promise<Map<string, string[]>> {
  for (;;) {
    const watched = new Map<string, string[]>();
    for (const { fd, path } of openFds(pid)) {
      if (!/^\d+$/.test(fd)) continue;
      if (path !== cwd && !path.startsWith(cwd + "/")) continue;
      const rel = path.slice(cwd.length) || "/";
      watched.set(rel, [...(watched.get(rel) ?? []), fd]);
    }
    if (watched.size >= 3) return watched;
    await Bun.sleep(10);
  }
}

// The leak as the issue reports it: the count of fds on the project directory
// after two reloads must equal the count after the first start.
it.skipIf(isWindows || (isMacOS && !Bun.which("lsof")))(
  "--watch reload does not leak the watched directory fd",
  async () => {
    using dir = tempDir("watch-cloexec-reload", watchCloexecFiles);
    const cwd = realpathSync(String(dir));
    watchee = spawn({
      cwd,
      cmd: [bunExe(), "--watch", "--no-clear-screen", "main.ts"],
      env: bunEnv,
      stdout: "pipe",
      stderr: "inherit",
      stdin: "ignore",
    });
    const out = stdoutWaiter(watchee);
    await out.waitFor("started 1");
    const before = (await watchedFds(watchee.pid, cwd)).get("/")!.length;

    for (let i = 2; i <= 3; i++) {
      save(join(cwd, "dep.ts"), `export const x = ${i};`);
      await out.waitFor(`started ${i}`);
    }
    const after = (await watchedFds(watchee.pid, cwd)).get("/")!.length;
    out.release();

    expect(before).toBe(1);
    expect(after).toBe(before);
  },
);

// The flag itself. Linux hides the leak behind its close_range() sweep, so
// this reads O_CLOEXEC from /proc for every fd the watcher holds instead of
// counting fds across reloads.
it.skipIf(!isLinux)("watcher opens the watched directory and files with O_CLOEXEC", async () => {
  using dir = tempDir("watch-cloexec", watchCloexecFiles);
  const cwd = realpathSync(String(dir));
  watchee = spawn({
    cwd,
    cmd: [bunExe(), "--watch", "--no-clear-screen", "main.ts"],
    env: bunEnv,
    stdout: "pipe",
    stderr: "inherit",
    stdin: "ignore",
  });
  const out = stdoutWaiter(watchee);
  await out.waitFor("started 1");
  const watched = await watchedFds(watchee.pid, cwd);
  out.release();

  const O_CLOEXEC = 0o2000000;
  const flagsOf = (fds: string[]) =>
    fds.map(fd => {
      const fdinfo = readFileSync(`/proc/${watchee.pid}/fdinfo/${fd}`, "utf8");
      return parseInt(/flags:\s*(\d+)/.exec(fdinfo)![1], 8) & O_CLOEXEC;
    });
  expect(Object.fromEntries([...watched].sort().map(([rel, fds]) => [rel, flagsOf(fds)]))).toEqual({
    "/": [O_CLOEXEC],
    "/dep.ts": [O_CLOEXEC],
    "/main.ts": [O_CLOEXEC],
  });
});

// --watch-path and --watch-exclude. Each fixture prints what it reads, so a
// test waits for the output of the run that saw the change, however many
// restarts the events of one write turn into.
function spawnWatchee(cwd: string, args: string[]) {
  watchee = spawn({
    cwd,
    cmd: [bunExe(), ...args],
    env: bunEnv,
    stdout: "pipe",
    stderr: "inherit",
    stdin: "ignore",
  });
  const out = stdoutWaiter(watchee as Subprocess<"ignore", "pipe", "inherit">);
  return {
    ...out,
    // Before the temporary directory goes: Windows cannot remove the working
    // directory of a running process.
    stop: async () => {
      out.release();
      watchee.kill("SIGKILL");
      await watchee.exited;
    },
    // "Nothing restarted" as something to wait for. A fixture built with
    // `stillAlive` names its run and, once the files it is given have the
    // contents it is given, prints a line every few milliseconds. A restart
    // ends the run within a millisecond or two of the write, so the third
    // line of the run that was current before the write means the write did
    // not restart it.
    stayedAlive: async () => {
      const run = out
        .output()
        .match(/run=(\w+)/g)!
        .at(-1)!;
      await out.waitFor(`alive ${run} 3\n`);
    },
  };
}

const stillAlive = (expected: Record<string, string>) => `
const run = "run=" + Date.now().toString(36) + Math.random().toString(36).slice(2);
{
  const { readFileSync } = require("node:fs");
  const expected = ${JSON.stringify(expected)};
  let lines = 0;
  setInterval(() => {
    for (const file in expected) {
      try {
        if (readFileSync(file, "utf8") !== expected[file]) return;
      } catch {
        return;
      }
    }
    console.log("alive " + run + " " + ++lines);
  }, 5);
}
`;

it("--watch-path restarts on a change below a directory that nothing imports, and turns on --watch", async () => {
  using dir = tempDir("watch-path-dir", {
    "views/index.html": "one",
    "main.js": `const { readFileSync, existsSync } = require("node:fs");
console.log("index=" + readFileSync("views/index.html", "utf8") + " partial=" + existsSync("views/partials/new.html"));
setInterval(() => {}, 1e6);
`,
  });
  const cwd = String(dir);
  const out = spawnWatchee(cwd, ["--watch-path", "./views", "main.js"]);

  await out.waitFor("index=one partial=false\n");
  await Bun.write(join(cwd, "views/index.html"), "two");
  await out.waitFor("index=two partial=false\n");
  // A file in a directory that did not exist when the watch began.
  await Bun.write(join(cwd, "views/partials/new.html"), "new");
  await out.waitFor("index=two partial=true\n");
  await out.stop();
});

it("--watch-path watches a single file: created later, saved by rename, and nothing next to it", async () => {
  using dir = tempDir("watch-path-file", {
    "other.json": "A",
    "main.js": `${stillAlive({ "other.json": "B" })}
const { readFileSync, existsSync } = require("node:fs");
const config = existsSync("config.json") ? readFileSync("config.json", "utf8") : "missing";
console.log("config=" + config + " other=" + readFileSync("other.json", "utf8") + " " + run);
`,
  });
  const cwd = String(dir);
  const save = (contents: string) => {
    writeFileSync(join(cwd, "config.json.tmp"), contents);
    renameSync(join(cwd, "config.json.tmp"), join(cwd, "config.json"));
  };
  const out = spawnWatchee(cwd, ["--watch", "--watch-path=./config.json", "main.js"]);

  await out.waitFor("config=missing other=A ");
  writeFileSync(join(cwd, "config.json"), "1");
  await out.waitFor("config=1 other=A ");
  // The rename replaces the inode; the next save is still seen.
  save("2");
  await out.waitFor("config=2 other=A ");
  writeFileSync(join(cwd, "other.json"), "B");
  await out.stayedAlive();
  save("3");
  await out.waitFor("config=3 other=B ");
  await out.stop();
  expect(out.output()).not.toContain("config=2 other=B");
});

it.skipIf(isWindows)("--watch-path follows a symlink to a file", async () => {
  using dir = tempDir("watch-path-symlink", {
    "real/target.json": "1",
    "main.js": `console.log("config=" + require("node:fs").readFileSync("config.json", "utf8"));
setInterval(() => {}, 1e6);
`,
  });
  const cwd = String(dir);
  symlinkSync(join("real", "target.json"), join(cwd, "config.json"));
  const out = spawnWatchee(cwd, ["--watch-path=config.json", "main.js"]);

  await out.waitFor("config=1\n");
  // Nothing happens in the directory of the link when its target changes.
  writeFileSync(join(cwd, "real/target.json"), "2");
  await out.waitFor("config=2\n");
  await out.stop();
});

it("--watch-exclude keeps an imported file and a file below --watch-path from restarting the process", async () => {
  using dir = tempDir("watch-exclude", {
    "gen/data.js": "module.exports = 1;",
    "lib.js": "module.exports = 1;",
    "views/a.txt": "1",
    "main.js": `${stillAlive({ "gen/data.js": "module.exports = 2;", "views/x.tmp": "T" })}
const { readFileSync } = require("node:fs");
console.log("data=" + require("./gen/data.js") + " lib=" + require("./lib.js") + " view=" + readFileSync("views/a.txt", "utf8") + " " + run);
`,
  });
  const cwd = String(dir);
  const out = spawnWatchee(cwd, [
    "--watch",
    "--watch-path=./views",
    // A directory and everything in it, and a glob.
    "--watch-exclude=./gen/",
    "--watch-exclude=**/*.tmp",
    "main.js",
  ]);

  await out.waitFor("data=1 lib=1 view=1 ");
  await Bun.write(join(cwd, "gen/data.js"), "module.exports = 2;");
  await Bun.write(join(cwd, "views/x.tmp"), "T");
  await out.stayedAlive();
  // What is not excluded still restarts, and the new run reads the rest.
  await Bun.write(join(cwd, "lib.js"), "module.exports = 2;");
  await out.waitFor("data=2 lib=2 view=1 ");
  await Bun.write(join(cwd, "views/a.txt"), "2");
  await out.waitFor("data=2 lib=2 view=2 ");
  await out.stop();
  expect(out.output()).not.toContain("data=2 lib=1");
});

it("--watch-exclude with a negated glob watches nothing but what the glob matches", async () => {
  using dir = tempDir("watch-exclude-negated", {
    "src/a.js": "module.exports = 1;",
    "lib/b.js": "module.exports = 1;",
    "main.js": `${stillAlive({ "lib/b.js": "module.exports = 2;" })}
console.log("a=" + require("./src/a.js") + " b=" + require("./lib/b.js") + " " + run);
`,
  });
  const cwd = String(dir);
  const out = spawnWatchee(cwd, ["--watch", "--watch-exclude=!src/**", "main.js"]);

  await out.waitFor("a=1 b=1 ");
  await Bun.write(join(cwd, "lib/b.js"), "module.exports = 2;");
  await out.stayedAlive();
  await Bun.write(join(cwd, "src/a.js"), "module.exports = 2;");
  await out.waitFor("a=2 b=2 ");
  await out.stop();
  expect(out.output()).not.toContain("a=1 b=2");
});

const hotFixture = (file: string) => `const { readFileSync, existsSync } = require("node:fs");
globalThis.loads = (globalThis.loads ?? 0) + 1;
console.log("file=" + (existsSync("${file}") ? readFileSync("${file}", "utf8") : "missing") + " loads=" + (globalThis.loads > 1 ? "many" : "one"));
globalThis.timer ??= setInterval(() => {}, 1e6);
`;

it("--hot --watch-path reloads in place", async () => {
  using dir = tempDir("watch-path-hot", {
    "views/index.html": "one",
    "main.js": hotFixture("views/index.html"),
  });
  const cwd = String(dir);
  const out = spawnWatchee(cwd, ["--hot", "--watch-path", "./views", "main.js"]);

  await out.waitFor("file=one loads=one\n");
  // globalThis survives, so this is a reload and not a restart. The watcher
  // survives the reload too, and a second write right behind the first is not
  // taken for a duplicate of it.
  await Bun.write(join(cwd, "views/index.html"), "two");
  await out.waitFor("file=two loads=many\n");
  await Bun.write(join(cwd, "views/index.html"), "three");
  await out.waitFor("file=three loads=many\n");
  await out.stop();
});

it("--hot --watch-path keeps watching a directory that is deleted and made again", async () => {
  using dir = tempDir("watch-path-hot-recreate", {
    "dist/out.js": "one",
    "main.js": hotFixture("dist/out.js"),
  });
  const cwd = String(dir);
  const out = spawnWatchee(cwd, ["--hot", "--watch-path=dist", "main.js"]);

  await out.waitFor("file=one loads=one\n");
  // What the clean step of a build does. The new directory can even have the
  // inode number of the old one.
  rmSync(join(cwd, "dist"), { recursive: true });
  mkdirSync(join(cwd, "dist"));
  writeFileSync(join(cwd, "dist/out.js"), "two");
  await out.waitFor("file=two loads=many\n");
  writeFileSync(join(cwd, "dist/out.js"), "three");
  await out.waitFor("file=three loads=many\n");
  await out.stop();
});

it("--hot --watch-path waits for a path whose directories do not exist yet", async () => {
  using dir = tempDir("watch-path-hot-nested", {
    "main.js": hotFixture("dist/client/app.js"),
  });
  const cwd = String(dir);
  const out = spawnWatchee(cwd, ["--hot", "--watch-path=dist/client", "main.js"]);

  await out.waitFor("file=missing loads=one\n");
  await Bun.write(join(cwd, "dist/client/app.js"), "one");
  await out.waitFor("file=one loads=many\n");
  await Bun.write(join(cwd, "dist/client/app.js"), "two");
  await out.waitFor("file=two loads=many\n");
  // Gone with a directory above it, and back.
  rmSync(join(cwd, "dist"), { recursive: true });
  await out.waitFor("file=missing loads=many\n");
  await Bun.write(join(cwd, "dist/client/app.js"), "three");
  await out.waitFor("file=three loads=many\n");
  await out.stop();
});

it("bun test --watch --watch-path reruns when a fixture changes", async () => {
  using dir = tempDir("watch-path-test", {
    "fixtures/data.txt": "one",
    "a.test.js": `import { test } from "bun:test";
import { readFileSync } from "node:fs";
test("a", () => console.log("data=" + readFileSync("fixtures/data.txt", "utf8")));
`,
  });
  const cwd = String(dir);
  const out = spawnWatchee(cwd, ["test", "--watch", "--watch-path=fixtures"]);

  await out.waitFor("data=one\n");
  await Bun.write(join(cwd, "fixtures/data.txt"), "two");
  await out.waitFor("data=two\n");
  await out.stop();
});

it("bun test --watch --isolate --watch-path still watches in the global of a later test file", async () => {
  // --isolate closes what a test file left open with its global, these
  // watchers too. Whichever file runs second in the first run saves the
  // fixture from its own global and waits for the rerun to replace the process.
  const testFile = `import { test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
test("reads the fixture", async () => {
  const data = readFileSync("fixtures/data.txt", "utf8");
  console.log("data=" + data);
  if (data !== "one") return;
  if (!existsSync("first-file-ran")) return writeFileSync("first-file-ran", "");
  writeFileSync("fixtures/data.txt", "two");
  await new Promise(() => {});
});
`;
  using dir = tempDir("watch-path-test-isolate", {
    "fixtures/data.txt": "one",
    "a.test.js": testFile,
    "b.test.js": testFile,
  });
  const out = spawnWatchee(String(dir), ["test", "--watch", "--isolate", "--watch-path=fixtures"]);

  await out.waitFor("data=two\n");
  await out.stop();
  expect(out.output()).toContain("data=one\ndata=one\n");
});

import { dlopen } from "bun:ffi";
import { describe, expect, test } from "bun:test";
import {
  closeSync,
  existsSync,
  linkSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
} from "fs";
import fsPromises from "fs/promises";
import { bunEnv, bunExe, isLinux, isMacOS, isMusl, isWindows, tempDir } from "harness";
import { join } from "path";

test("delete() and stat() should work with unicode paths", async () => {
  await using dir = tempDir("delete-stat-unicode-path", {
    "another-file.txt": "HEY",
  });
  const filename = join(dir, "🌟.txt");

  await expect(async () => {
    await Bun.file(filename).delete();
  }).toThrow(`ENOENT: no such file or directory, unlink '${filename}'`);

  await expect(async () => {
    await Bun.file(filename).stat();
  }).toThrow(`ENOENT: no such file or directory, stat '${filename}'`);

  await Bun.write(filename, "HI");

  expect(await Bun.file(filename).stat()).toMatchObject({ size: 2 });
  expect(await Bun.file(filename).delete()).toBe(undefined);

  expect(await Bun.file(filename).exists()).toBe(false);
});

test("writer.end() should not close the fd if it does not own the fd", async () => {
  await using dir = tempDir("writer-end-fd", {
    "tmp.txt": "HI",
  });
  const filename = join(dir, "tmp.txt");

  for (let i = 0; i < 30; i++) {
    const fileHandle = await fsPromises.open(filename, "w", 0o666);
    const fd = fileHandle.fd;

    await Bun.file(fd).writer().end();
    await fileHandle.close();
    expect(await Bun.file(filename).text()).toBe("");
  }
});

test("Bun.file() read errors include async stack frames", async () => {
  async function level2() {
    await Bun.file("/nonexistent-path/does-not-exist.txt").text();
  }
  async function level1() {
    await level2();
  }

  let caught: any;
  try {
    await level1();
  } catch (e) {
    caught = e;
  }

  expect(caught).toBeDefined();
  expect(caught.code).toBe("ENOENT");
  expect(caught.stack).toContain("at async level2");
  expect(caught.stack).toContain("at async level1");
});

test("Bun.write() errors include async stack frames", async () => {
  // Use a file-as-directory-component path so it fails on both POSIX and
  // Windows. Bun.write recursively creates directories, so a plain
  // /nonexistent-path/ would succeed on Windows where / is the drive root.
  await using dir = tempDir("bun-write-async-stack", { "blocker.txt": "x" });
  const badPath = join(dir, "blocker.txt", "cannot-write.txt");
  // Bun.write uses a sync fast path for inputs under 256KB on POSIX — use
  // 512KB to force the async (threadpool) path so we're actually testing the
  // rejected-from-native-callback stack attachment.
  const bigData = Buffer.alloc(512 * 1024, 0x78);

  async function level2() {
    await Bun.write(badPath, bigData);
  }
  async function level1() {
    await level2();
  }

  let caught: any;
  try {
    await level1();
  } catch (e) {
    caught = e;
  }

  expect(caught).toBeDefined();
  expect(["ENOTDIR", "ENOENT", "EEXIST"]).toContain(caught.code);
  expect(caught.stack).toContain("at async level2");
  expect(caught.stack).toContain("at async level1");
});

test("Bun.file().arrayBuffer() errors include async stack frames", async () => {
  async function caller() {
    await Bun.file("/nonexistent-path/x.bin").arrayBuffer();
  }

  let caught: any;
  try {
    await caller();
  } catch (e) {
    caught = e;
  }

  expect(caught).toBeDefined();
  expect(caught.code).toBe("ENOENT");
  expect(caught.stack).toContain("at async caller");
});

test("Bun.file().json() with UTF-8 BOM does not free an interior pointer", async () => {
  // When a file starts with EF BB BF, the BOM is stripped before parsing and
  // the temporary read buffer is freed. Previously the *post-strip* slice was
  // passed to the allocator, handing mimalloc `raw.ptr + 3` instead of `raw.ptr`.
  // In debug builds this surfaces as "mimalloc: error: mi_free: invalid
  // (unaligned) pointer" on stderr; in release it silently corrupts the heap.
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  await using dir = tempDir("bun-file-json-bom", {
    // pure-ASCII body: exercises the direct ZigString path
    "ascii.json": Buffer.concat([bom, Buffer.from(JSON.stringify({ a: 1, b: "two" }))]),
    // non-ASCII body: exercises the toUTF16Alloc path
    "utf8.json": Buffer.concat([bom, Buffer.from(JSON.stringify({ s: "wörld" }))]),
    // BOM only: exercises the empty-after-strip rejection path
    "empty.json": Buffer.from(bom),
    "read.js": `
      const { join } = require("path");
      const dir = process.argv[2];
      const ascii = await Bun.file(join(dir, "ascii.json")).json();
      const utf8 = await Bun.file(join(dir, "utf8.json")).json();
      let emptyErr;
      try {
        await Bun.file(join(dir, "empty.json")).json();
      } catch (e) {
        emptyErr = e.message;
      }
      console.log(JSON.stringify({ ascii, utf8, emptyErr }));
    `,
  });

  await using proc = Bun.spawn({
    cmd: [bunExe(), join(dir, "read.js"), dir],
    env: bunEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);

  expect(stderr).toBe("");
  expect(JSON.parse(stdout)).toEqual({
    ascii: { a: 1, b: "two" },
    utf8: { s: "wörld" },
    emptyErr: "Unexpected end of JSON input",
  });
  expect(exitCode).toBe(0);
});

test("Bun.file() copies a Uint8Array path", async () => {
  using dir = tempDir("bun-file-buffer-path", { "a.txt": "a", "b.txt": "b" });
  const path = new TextEncoder().encode(join(String(dir), "a.txt"));
  const file = Bun.file(path);
  path[path.length - "a.txt".length] = "b".charCodeAt(0);
  expect({ name: file.name, text: await file.text() }).toEqual({ name: join(String(dir), "a.txt"), text: "a" });
});

test("a Uint8Array path can still be transferred after Bun.file()", async () => {
  using dir = tempDir("bun-file-buffer-path", { "a.txt": "a" });
  const path = new TextEncoder().encode(join(String(dir), "a.txt"));
  const file = Bun.file(path);
  path.buffer.transfer();
  expect({ byteLength: path.byteLength, text: await file.text() }).toEqual({ byteLength: 0, text: "a" });
});

test.concurrent.each([
  "Bun.file(path.slice())",
  "s3.file(path.slice())",
  'await Bun.write(path.slice(), new Blob(["x"]))',
])("%s doesn't keep the Uint8Array path alive", async call => {
  using dir = tempDir("bun-file-buffer-path", {});
  await using proc = Bun.spawn({
    cmd: [
      bunExe(),
      "-e",
      `const path = new TextEncoder().encode(require("path").join(process.argv[1], "x"));
        const s3 = new Bun.S3Client({ accessKeyId: "a", secretAccessKey: "b", bucket: "c" });
        for (let i = 0; i < 200; i++) ${call};
        Bun.gc(true);
        console.log(require("bun:jsc").heapStats().objectTypeCounts.Uint8Array, path.length > 0);`,
      String(dir),
    ],
    env: bunEnv,
    stderr: "inherit",
  });
  const [stdout, exitCode] = await Promise.all([proc.stdout.text(), proc.exited]);
  const [live, pathIsAlive] = stdout.trim().split(" ");
  expect(pathIsAlive).toBe("true");
  expect(Number(live)).toBeWithin(1, 50);
  expect(exitCode).toBe(0);
});

describe("Bun.file(path).lock()", () => {
  /** Reads `stream` one line at a time. */
  function lineReader(stream: ReadableStream<Uint8Array>) {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let text = "";
    return async function nextLine() {
      while (!text.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) return text;
        text += decoder.decode(value, { stream: true });
      }
      const end = text.indexOf("\n");
      const line = text.slice(0, end);
      text = text.slice(end + 1);
      return line;
    };
  }

  /** A process that holds the lock on `path` from its line "locked" until its stdin ends. Then it runs `last`. */
  function holder(path: string, last = "") {
    const proc = Bun.spawn({
      cmd: [
        bunExe(),
        "-e",
        `const lock = await Bun.file(process.argv[1]).lock();
         console.log("locked");
         for await (const _ of Bun.stdin.stream());
         ${last}`,
        path,
      ],
      env: bunEnv,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    return { proc, nextLine: lineReader(proc.stdout) };
  }

  test.concurrent("resolves to a FileLock, and unlock() gives the lock back", async () => {
    using dir = tempDir("bun-file-lock", { "data.txt": "kept" });
    const path = join(String(dir), "data.txt");

    const lock = await Bun.file(path).lock();
    expect(Object.prototype.toString.call(lock)).toBe("[object FileLock]");
    // Another BunFile of the path is another taker, also in one process.
    expect(await Bun.file(path).tryLock()).toBeNull();
    expect(await structuredClone(Bun.file(path)).tryLock()).toBeNull();

    expect(lock.unlock()).toBeUndefined();
    const second = await Bun.file(path).tryLock();
    expect(Object.prototype.toString.call(second)).toBe("[object FileLock]");
    // The second unlock() of a lock does nothing, also not to the lock that another object holds by now.
    lock.unlock();
    lock[Symbol.dispose]();
    expect(await Bun.file(path).tryLock()).toBeNull();
    second!.unlock();

    {
      using scoped = await Bun.file(path).lock();
      expect(await Bun.file(path).tryLock()).toBeNull();
    }
    {
      await using scoped = await Bun.file(path).lock();
    }
    const third = await Bun.file(path).tryLock();
    expect(third).not.toBeNull();
    third!.unlock();
    expect(await Bun.file(path).text()).toBe("kept");
  });

  test.concurrent("makes a file that is missing, and no folder", async () => {
    using dir = tempDir("bun-file-lock", {});
    const path = join(String(dir), "new.lock");
    {
      using lock = await Bun.file(path).lock();
      expect(readFileSync(path, "utf8")).toBe("");
    }
    {
      using lock = await Bun.file(join(String(dir), "other.lock")).tryLock();
      expect(lock).not.toBeNull();
    }

    const inMissingFolder = join(String(dir), "missing", "new.lock");
    for (const method of ["lock", "tryLock"] as const) {
      const request = Bun.file(inMissingFolder)[method]();
      const error = await request.then(
        () => null,
        error => error,
      );
      expect(error).toMatchObject({ name: "Error", code: "ENOENT", syscall: "open", path: inMissingFolder });
    }
    expect(existsSync(join(String(dir), "missing"))).toBe(false);
    expect(
      await Bun.file(String(dir))
        .tryLock()
        .catch(error => error.code),
    ).toBe("EISDIR");
  });

  test.concurrent("the holder and others read and write the file as before", async () => {
    using dir = tempDir("bun-file-lock", { "data.txt": "one" });
    const path = join(String(dir), "data.txt");
    using lock = await Bun.file(path).lock();

    expect(await Bun.file(path).text()).toBe("one");
    expect(await Bun.write(path, "two")).toBe(3);
    expect(readFileSync(path, "utf8")).toBe("two");
    const writer = Bun.file(path).writer();
    writer.write("three");
    await writer.end();
    expect(await Bun.file(path).text()).toBe("three");
    // A lock is on the whole file, also through a slice of it.
    expect(await Bun.file(path).slice(0, 1).tryLock()).toBeNull();
    expect(await Bun.file(path).tryLock()).toBeNull();
  });

  test.concurrent("a lock() that waits is granted when the lock is given back", async () => {
    using dir = tempDir("bun-file-lock", {});
    const path = join(String(dir), "a.lock");
    const first = await Bun.file(path).lock();

    const events: string[] = [];
    const waiters = ["a", "b", "c"].map(async name => {
      const lock = await Bun.file(path).lock();
      events.push(`${name} has it`);
      // Whoever is next must not have it before this one gives it back.
      await Bun.file(path)
        .tryLock()
        .then(other => events.push(`${name} excludes: ${other === null}`));
      events.push(`${name} gives it back`);
      lock.unlock();
    });
    expect(await Bun.file(path).tryLock()).toBeNull();
    expect(events).toEqual([]);
    first.unlock();
    await Promise.all(waiters);

    expect(events.length).toBe(9);
    for (let i = 0; i < events.length; i += 3) {
      const name = events[i][0];
      expect(events.slice(i, i + 3)).toEqual([`${name} has it`, `${name} excludes: true`, `${name} gives it back`]);
    }
    expect(events.map(event => event[0]).sort()).toEqual(["a", "a", "a", "b", "b", "b", "c", "c", "c"]);
  });

  test.concurrent("a file has one lock under all of its names", async () => {
    using dir = tempDir("bun-file-lock", { "a.lock": "" });
    const path = join(String(dir), "a.lock");
    const otherName = join(String(dir), "b.lock");
    linkSync(path, otherName);

    const lock = await Bun.file(path).lock();
    expect(await Bun.file(otherName).tryLock()).toBeNull();
    let isGranted = false;
    const waiting = Bun.file(otherName)
      .lock()
      .then(lock => {
        isGranted = true;
        return lock;
      });
    expect(await Bun.file(otherName).tryLock()).toBeNull();
    expect(isGranted).toBe(false);
    lock.unlock();
    using second = await waiting;
    expect(await Bun.file(path).tryLock()).toBeNull();
  });

  // On Windows a file that is open cannot be replaced.
  test.skipIf(isWindows).concurrent("the lock is on the file that the path leads to when it is granted", async () => {
    using dir = tempDir("bun-file-lock", { "a.lock": "old", "new": "new" });
    const path = join(String(dir), "a.lock");
    const lock = await Bun.file(path).lock();
    const waiting = Bun.file(path).lock();
    expect(await Bun.file(path).tryLock()).toBeNull();

    // Another file takes the name before the lock is given back.
    renameSync(join(String(dir), "new"), path);
    lock.unlock();
    using second = await waiting;
    expect(await Bun.file(path).text()).toBe("new");
    // With the lock on the old file, this one would be granted.
    expect(await Bun.file(path).tryLock()).toBeNull();
  });

  test.concurrent("tasks of one process never hold the lock together", async () => {
    using dir = tempDir("bun-file-lock", { "counter.txt": "0" });
    const lockPath = join(String(dir), "counter.lock");
    const counter = join(String(dir), "counter.txt");
    let holders = 0;
    let mostHolders = 0;
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        for (let i = 0; i < 25; i++) {
          using lock = await Bun.file(lockPath).lock();
          mostHolders = Math.max(mostHolders, ++holders);
          const count = Number(await Bun.file(counter).text());
          await Bun.write(counter, String(count + 1));
          holders--;
        }
      }),
    );
    expect({ mostHolders, count: await Bun.file(counter).text() }).toEqual({ mostHolders: 1, count: "200" });
  });

  test.concurrent("excludes another process until unlock()", async () => {
    using dir = tempDir("bun-file-lock", { "data.txt": "before" });
    const path = join(String(dir), "data.txt");
    const { proc, nextLine } = holder(
      path,
      `await Bun.write(process.argv[1], "written under the lock"); lock.unlock(); console.log("unlocked");`,
    );
    await using _ = proc;
    expect(await nextLine()).toBe("locked");

    expect(await Bun.file(path).tryLock()).toBeNull();
    let isGranted = false;
    const pending = Bun.file(path)
      .lock()
      .then(lock => {
        isGranted = true;
        return lock;
      });
    expect(await Bun.file(path).tryLock()).toBeNull();
    expect(isGranted).toBe(false);

    proc.stdin.end();
    using lock = await pending;
    // The holder wrote before it gave the lock back.
    expect(await Bun.file(path).text()).toBe("written under the lock");
    expect(await nextLine()).toBe("unlocked");
    expect(await proc.exited).toBe(0);
  });

  test.concurrent("the lock of a process that is killed is free", async () => {
    using dir = tempDir("bun-file-lock", {});
    const path = join(String(dir), "a.lock");
    const { proc, nextLine } = holder(path);
    await using _ = proc;
    expect(await nextLine()).toBe("locked");
    expect(await Bun.file(path).tryLock()).toBeNull();

    proc.kill("SIGKILL");
    await proc.exited;
    using lock = await Bun.file(path).lock();
    expect(Object.prototype.toString.call(lock)).toBe("[object FileLock]");
  });

  test.concurrent("a lock that is held does not keep the process alive, and one that is waited for does", async () => {
    using dir = tempDir("bun-file-lock", {});
    const path = join(String(dir), "a.lock");
    // Leaves without unlock().
    await using leaver = Bun.spawn({
      cmd: [bunExe(), "-e", `await Bun.file(process.argv[1]).lock(); console.log("held");`, path],
      env: bunEnv,
      stdout: "pipe",
      stderr: "inherit",
    });
    expect(await leaver.stdout.text()).toBe("held\n");
    expect(await leaver.exited).toBe(0);

    const { proc, nextLine } = holder(path);
    await using _ = proc;
    expect(await nextLine()).toBe("locked");
    await using waiter = Bun.spawn({
      cmd: [
        bunExe(),
        "-e",
        `const file = Bun.file(process.argv[1]);
         file.lock().then(() => console.log("granted"));
         console.log("busy:", (await file.tryLock()) === null);`,
        path,
      ],
      env: bunEnv,
      stdout: "pipe",
      stderr: "inherit",
    });
    const nextLineOfWaiter = lineReader(waiter.stdout);
    expect(await nextLineOfWaiter()).toBe("busy: true");
    proc.stdin.end();
    expect(await nextLineOfWaiter()).toBe("granted");
    expect(await waiter.exited).toBe(0);
  });

  test.concurrent("locks that are waited for hold no thread of the work pool", async () => {
    using dir = tempDir("bun-file-lock", { "other.txt": "other" });
    await using proc = Bun.spawn({
      cmd: [
        bunExe(),
        "-e",
        `const [lockPath, other] = process.argv.slice(1);
         const lock = await Bun.file(lockPath).lock();
         let granted = 0;
         const waiters = Array.from({ length: 8 }, async () => {
           using lock = await Bun.file(lockPath).lock();
           granted++;
         });
         // Each of these needs a thread of the work pool, which has two.
         const text = await Bun.file(other).text();
         await Bun.write(other, text + "!");
         console.log(await Bun.file(other).text(), granted);
         lock.unlock();
         await Promise.all(waiters);
         console.log(granted);`,
        join(String(dir), "a.lock"),
        join(String(dir), "other.txt"),
      ],
      env: { ...bunEnv, UV_THREADPOOL_SIZE: "2" },
      stdout: "pipe",
      stderr: "inherit",
    });
    expect(await proc.stdout.text()).toBe("other! 0\n8\n");
    expect(await proc.exited).toBe(0);
  });

  test.concurrent("signal ends the wait", async () => {
    using dir = tempDir("bun-file-lock", {});
    const path = join(String(dir), "a.lock");

    // A signal that has fired already: nothing is opened.
    const reason = new Error("too late");
    expect(
      await Bun.file(path)
        .lock({ signal: AbortSignal.abort(reason) })
        .catch(error => error),
    ).toBe(reason);
    expect(existsSync(path)).toBe(false);

    const held = await Bun.file(path).lock();
    const controller = new AbortController();
    const waiting = Bun.file(path)
      .lock({ signal: controller.signal })
      .catch(error => error);
    // The lock is held, so the only way for `waiting` to settle is the signal.
    expect(await Bun.file(path).tryLock()).toBeNull();
    controller.abort("stop");
    expect(await waiting).toBe("stop");

    // Once the lock is granted the signal has no say.
    const other = new AbortController();
    held.unlock();
    const lock = await Bun.file(path).lock({ signal: other.signal });
    other.abort();
    expect(await Bun.file(path).tryLock()).toBeNull();
    lock.unlock();
    using free = await Bun.file(path).tryLock();
    expect(free).not.toBeNull();
  });

  test.concurrent("a wait that a signal ended leaves nothing behind", async () => {
    using dir = tempDir("bun-file-lock", {});
    await using proc = Bun.spawn({
      cmd: [
        bunExe(),
        "-e",
        `const { readdirSync } = require("fs");
         const path = process.argv[1];
         const descriptors = () => readdirSync("/dev/fd").length;
         const held = await Bun.file(path).lock();
         const before = process.platform === "win32" ? "not listed" : descriptors();
         const controller = new AbortController();
         const waiting = Array.from({ length: 16 }, () => Bun.file(path).lock({ signal: controller.signal }));
         // Some have tried by now and wait behind the lock of this thread, and the signal finds the others on the work pool.
         await Bun.file(path).tryLock();
         controller.abort("stop");
         console.log((await Promise.allSettled(waiting)).every(result => result.reason === "stop"));
         if (before !== "not listed") {
           // A try closes its descriptor on the work pool.
           const deadline = Date.now() + 10_000;
           while (descriptors() > before && Date.now() < deadline) await new Promise(resolve => setImmediate(resolve));
         }
         console.log(before === "not listed" ? before : descriptors() - before);
         held.unlock();
         using free = await Bun.file(path).tryLock();
         console.log(free !== null);`,
        join(String(dir), "a.lock"),
      ],
      env: bunEnv,
      stdout: "pipe",
      stderr: "inherit",
    });
    // It also exits: nothing of the waits keeps the process alive.
    expect(await proc.stdout.text()).toBe(`true\n${isWindows ? "not listed" : 0}\ntrue\n`);
    expect(await proc.exited).toBe(0);
  });

  test.concurrent("a wait that a signal ended takes no lock, also when its try was on the work pool", async () => {
    using dir = tempDir("bun-file-lock", {});
    await using proc = Bun.spawn({
      cmd: [
        bunExe(),
        "-e",
        `const path = process.argv[1];
         const controller = new AbortController();
         // The lock is free, so the try of this call gets it, now or in a moment.
         const waiting = Bun.file(path).lock({ signal: controller.signal }).catch(reason => reason);
         controller.abort("stop");
         // This thread does not return to its event loop before another process asks.
         const other = Bun.spawnSync({
           cmd: [process.execPath, "-e", 'console.log((await Bun.file(process.argv[1]).tryLock()) === null ? "taken" : "free")', path],
           env: process.env,
         });
         console.log(other.stdout.toString().trim());
         console.log(await waiting);`,
        join(String(dir), "a.lock"),
      ],
      env: bunEnv,
      stdout: "pipe",
      stderr: "inherit",
    });
    expect(await proc.stdout.text()).toBe("free\nstop\n");
    expect(await proc.exited).toBe(0);
  });

  test.concurrent(
    "locks of one thread are granted in the order of the calls, and only a held lock has a descriptor",
    async () => {
      using dir = tempDir("bun-file-lock", {});
      await using proc = Bun.spawn({
        cmd: [
          bunExe(),
          "-e",
          `const { readdirSync } = require("fs");
         const path = process.argv[1];
         const descriptors = () => readdirSync("/dev/fd").length;
         const first = await Bun.file(path).lock();
         const before = process.platform === "win32" ? "not listed" : descriptors();
         const order = [];
         const waiters = Array.from({ length: 64 }, async (_, i) => {
           using lock = await Bun.file(path).lock();
           order.push(i);
           // The next one must not be granted before this one has given the lock back.
           await Bun.file(path).tryLock().then(other => other && order.push("two at once"));
         });
         if (before !== "not listed") {
           // Each try opens the file, finds the lock taken and closes the file again.
           await Bun.file(path).tryLock();
           const deadline = Date.now() + 10_000;
           while (descriptors() > before && Date.now() < deadline) await new Promise(resolve => setImmediate(resolve));
         }
         console.log(before === "not listed" ? before : descriptors() - before);
         first.unlock();
         await Promise.all(waiters);
         console.log(order.join(" ") === Array.from({ length: 64 }, (_, i) => i).join(" "));`,
          join(String(dir), "a.lock"),
        ],
        env: bunEnv,
        stdout: "pipe",
        stderr: "inherit",
      });
      expect(await proc.stdout.text()).toBe(`${isWindows ? "not listed" : 0}\ntrue\n`);
      expect(await proc.exited).toBe(0);
    },
  );

  test.concurrent("a lock does not keep a process alive whose entry point cannot go on", async () => {
    using dir = tempDir("bun-file-lock", {});
    const run = async (source: string) => {
      await using proc = Bun.spawn({
        cmd: [bunExe(), "-e", source, join(String(dir), "a.lock")],
        env: bunEnv,
        stdout: "pipe",
        stderr: "ignore",
      });
      return { stdout: await proc.stdout.text(), exitCode: await proc.exited };
    };
    const [held, waitedForBehindItsOwn] = await Promise.all([
      run(
        `const lock = await Bun.file(process.argv[1] + "1").lock(); console.log("held"); await new Promise(() => {});`,
      ),
      // Only this thread can give the first lock back, and it has nothing left to run.
      run(
        `const file = Bun.file(process.argv[1] + "2"); const lock = await file.lock(); console.log("held"); await file.lock();`,
      ),
    ]);
    // 13: the top-level await of the entry point never settled.
    expect(held).toEqual({ stdout: "held\n", exitCode: 13 });
    expect(waitedForBehindItsOwn).toEqual({ stdout: "held\n", exitCode: 13 });
  });

  test.concurrent("rejects for what is no file with a path, and for options that are none", async () => {
    using dir = tempDir("bun-file-lock", { "a.txt": "a" });
    const path = join(String(dir), "a.txt");
    await using handle = await fsPromises.open(path, "r+");
    const s3 = new Bun.S3Client({ accessKeyId: "a", secretAccessKey: "b", bucket: "c" }).file("key");
    const noPath = { name: "TypeError", code: "ERR_INVALID_THIS" };
    const rejection = (promise: Promise<unknown>) =>
      promise.then(
        () => "resolved",
        ({ name, code }) => ({ name, code }),
      );

    for (const receiver of [
      Bun.file(handle.fd),
      Bun.stdin,
      Bun.stdout,
      new Blob(["bytes"]),
      new Blob([]),
      s3,
    ] as any[]) {
      expect(await rejection(receiver.lock())).toEqual(noPath);
      expect(await rejection(receiver.tryLock())).toEqual(noPath);
    }
    expect(await rejection(Bun.file(path).lock.call({}))).toEqual(noPath);

    const invalidArgument = { name: "TypeError", code: "ERR_INVALID_ARG_TYPE" };
    for (const options of [1, "signal", true, { signal: 1 }, { signal: {} }, { signal: "abort" }] as any[]) {
      expect(await rejection(Bun.file(path).lock(options))).toEqual(invalidArgument);
    }
    // None of them took the lock.
    for (const options of [undefined, null, {}, { signal: undefined }, { signal: null }] as any[]) {
      using lock = await Bun.file(path).lock(options);
      expect(await Bun.file(path).tryLock()).toBeNull();
    }
  });

  test.concurrent("a Worker that ends gives its locks back, and ends while it waits for one", async () => {
    using dir = tempDir("bun-file-lock", {
      "worker.js": `
        const [held, waitedFor] = require("worker_threads").workerData;
        await Bun.file(held).lock();
        Bun.file(waitedFor).lock().then(() => postMessage("granted"));
        postMessage("busy: " + ((await Bun.file(waitedFor).tryLock()) === null));`,
    });
    const held = join(String(dir), "held.lock");
    const waitedFor = join(String(dir), "waited-for.lock");
    const lock = await Bun.file(waitedFor).lock();

    const worker = new Worker(join(String(dir), "worker.js"), { workerData: [held, waitedFor] });
    const { promise: message, resolve, reject } = Promise.withResolvers<string>();
    worker.onmessage = event => resolve(event.data);
    worker.onerror = event => reject(event.error ?? event.message);
    expect(await message).toBe("busy: true");
    expect(await Bun.file(held).tryLock()).toBeNull();

    await worker.terminate();
    using free = await Bun.file(held).lock();
    lock.unlock();
    // The wait of the worker did not take it.
    using again = await Bun.file(waitedFor).tryLock();
    expect(again).not.toBeNull();
  });

  test.concurrent("bun test --isolate gives the locks of a test file back", async () => {
    using dir = tempDir("bun-file-lock", {
      "a.test.ts": `
        import { expect, test } from "bun:test";
        test("takes the lock and keeps it", async () => {
          const lock = await Bun.file(process.env.LOCK_PATH!).lock();
          expect(await Bun.file(process.env.LOCK_PATH!).tryLock()).toBeNull();
        });`,
      "b.test.ts": `
        import { expect, test } from "bun:test";
        test("finds the lock free", async () => {
          using lock = await Bun.file(process.env.LOCK_PATH!).tryLock();
          expect(lock).not.toBeNull();
        });`,
    });
    await using proc = Bun.spawn({
      cmd: [bunExe(), "test", "--isolate", "./a.test.ts", "./b.test.ts"],
      env: { ...bunEnv, LOCK_PATH: join(String(dir), "a.lock") },
      cwd: String(dir),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);
    expect(stderr).toContain(" 2 pass");
    expect(stderr).toContain(" 0 fail");
    expect(exitCode).toBe(0);
  });

  test.concurrent("jest.useFakeTimers() does not stop a wait", async () => {
    using dir = tempDir("bun-file-lock", {
      "wait.test.ts": `
        import { expect, jest, test } from "bun:test";
        test("a lock that another process holds is waited for on the real clock", async () => {
          const path = process.env.LOCK_PATH!;
          await using holder = Bun.spawn({
            cmd: [
              process.execPath,
              "-e",
              'const lock = await Bun.file(process.argv[1]).lock(); console.log("locked"); for await (const _ of Bun.stdin.stream());',
              path,
            ],
            stdin: "pipe",
            stdout: "pipe",
            stderr: "inherit",
          });
          await holder.stdout.getReader().read();
          jest.useFakeTimers();
          const waiting = Bun.file(path).lock();
          expect(await Bun.file(path).tryLock()).toBeNull();
          // The holder ends, and only a later try of this process finds the lock free.
          holder.stdin.end();
          using lock = await waiting;
          jest.useRealTimers();
        });`,
    });
    await using proc = Bun.spawn({
      cmd: [bunExe(), "test", "./wait.test.ts"],
      env: { ...bunEnv, LOCK_PATH: join(String(dir), "a.lock") },
      cwd: String(dir),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);
    expect(stderr).toContain(" 1 pass");
    expect(stderr).toContain(" 0 fail");
    expect(exitCode).toBe(0);
  });

  // /proc says which descriptor is open on the file, and with which flags.
  test.skipIf(!isLinux).concurrent("the descriptor of a lock is not inherited by a child process", async () => {
    using dir = tempDir("bun-file-lock", {});
    const path = join(String(dir), "a.lock");
    using lock = await Bun.file(path).lock();
    const opened = readdirSync("/proc/self/fd").filter(fd => {
      try {
        return readlinkSync(`/proc/self/fd/${fd}`) === realpathSync(path);
      } catch {
        return false;
      }
    });
    expect(opened.length).toBe(1);
    const flags = /^flags:\s*([0-7]+)$/m.exec(readFileSync(`/proc/self/fdinfo/${opened[0]}`, "utf8"))![1];
    const O_CLOEXEC = 0o2000000;
    expect(parseInt(flags, 8) & O_CLOEXEC).toBe(O_CLOEXEC);
  });

  test.skipIf(isWindows).concurrent("excludes flock(2), and is excluded by it", async () => {
    const name = isMacOS
      ? "libc.dylib"
      : isMusl
        ? `libc.musl-${process.arch === "arm64" ? "aarch64" : "x86_64"}.so.1`
        : "libc.so.6";
    const { flock } = dlopen(name, { flock: { args: ["int", "int"], returns: "int" } }).symbols;
    const [LOCK_EX, LOCK_NB, LOCK_UN] = [2, 4, 8];
    using dir = tempDir("bun-file-lock", { "a.lock": "" });
    const path = join(String(dir), "a.lock");
    const fd = openSync(path, "r+");
    try {
      expect(flock(fd, LOCK_EX | LOCK_NB)).toBe(0);
      expect(await Bun.file(path).tryLock()).toBeNull();
      expect(flock(fd, LOCK_UN)).toBe(0);
      using lock = await Bun.file(path).tryLock();
      expect(lock).not.toBeNull();
      expect(flock(fd, LOCK_EX | LOCK_NB)).toBe(-1);
    } finally {
      closeSync(fd);
    }
  });

  test.skipIf(!isMacOS).concurrent("a path that names a descriptor of the process has no lock", async () => {
    // To open it there gives the descriptor again, which the program owns.
    for (const path of ["/dev/fd/0", "/dev/stdin", "/dev/stdout", "/dev/stderr"]) {
      expect(
        await Bun.file(path)
          .tryLock()
          .catch(error => error.code),
      ).toBe("ERR_INVALID_THIS");
      expect(
        await Bun.file(path)
          .lock()
          .catch(error => error.code),
      ).toBe("ERR_INVALID_THIS");
    }
  });

  test.concurrent("a Bun.ModuleGraph that is disposed gives its locks back", async () => {
    using dir = tempDir("bun-file-lock", {});
    const held = join(String(dir), "held.lock");
    const waitedFor = join(String(dir), "waited-for.lock");
    await Bun.write(
      join(String(dir), "tenant.mjs"),
      `export const held = await Bun.file(${JSON.stringify(held)}).lock();
       export const waiting = Bun.file(${JSON.stringify(waitedFor)}).lock();`,
    );
    const lock = await Bun.file(waitedFor).lock();
    const graph = new Bun.ModuleGraph();
    const tenant = await graph.import(join(String(dir), "tenant.mjs"));
    expect(Object.prototype.toString.call(tenant.held)).toBe("[object FileLock]");
    expect(await Bun.file(held).tryLock()).toBeNull();

    graph.dispose();
    using free = await Bun.file(held).lock();
    lock.unlock();
    // The wait of the graph did not take it.
    using again = await Bun.file(waitedFor).tryLock();
    expect(again).not.toBeNull();
  });
});

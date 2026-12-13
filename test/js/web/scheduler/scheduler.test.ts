// The Prioritized Task Scheduling API: scheduler, Scheduler, TaskController, TaskSignal and
// TaskPriorityChangeEvent. https://wicg.github.io/scheduling-apis/
import * as internals from "bun:internal-for-testing";
import { heapStats } from "bun:jsc";
import { afterAll, afterEach, beforeEach, describe, expect, jest, onTestFinished, test, vi } from "bun:test";
import { bunEnv, bunExe, isASAN, isDebug, isWindows, tempDir, withVmTimeout } from "harness";
import { AsyncLocalStorage } from "node:async_hooks";
import { lookup } from "node:dns";
import { once } from "node:events";
import { createReadStream, readFile, renameSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep, scheduler as timersScheduler } from "node:timers/promises";
import { Worker as NodeWorker } from "node:worker_threads";

type Priority = "user-blocking" | "user-visible" | "background";
type Options = { priority?: Priority; signal?: AbortSignal; delay?: number };

// Lowest first: posting in this order is the opposite of the order the tasks run in.
const priorities = ["background", "user-visible", "user-blocking"] as const;

/**
 * The tasks and continuations that are queued, delayed or running, in every thread of the process.
 * Called inside the tests: a Bun without the API has no such function, and every test has to fail there on its own.
 */
function liveEntries(): number {
  return internals.schedulerEntryLiveCount();
}

/** The signal of a TaskController, as the TaskSignal that it is. */
function signalOf(controller: TaskController) {
  return controller.signal as TaskSignal;
}

/** Posts a task that adds `id` to `order`. */
function post(order: string[], id: string, options?: Options) {
  return scheduler.postTask(() => void order.push(id), options);
}

/** A background task is the last to run: everything that is queued now has run or is gone when this resolves. */
function queueDrained() {
  return scheduler.postTask(() => {}, { priority: "background" });
}

/** One turn of the event loop that is no task of the scheduler. */
function loopTurn() {
  return new Promise<void>(resolve => setImmediate(resolve));
}

/** The reason `promise` rejects with. The rejection is handled from the moment this is called. */
function reasonOf(promise: Promise<unknown>): Promise<any> {
  return promise.then(
    value => {
      throw new Error(`expected a rejection, and the promise fulfilled with ${Bun.inspect(value)}`);
    },
    reason => reason,
  );
}

function thrownBy(call: () => unknown): any {
  try {
    call();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
}

/**
 * Queues a user-visible task and a continuation together. The continuation goes first, unless it
 * inherited a priority below user-visible.
 */
function race(order: string[]) {
  const task = post(order, "task", { priority: "user-visible" });
  return scheduler.yield().then(() => (order.push("continuation"), task));
}

/**
 * Called outside of a task, it keeps the user-visible and background tasks in the queue until `done()`:
 * one of its continuations is always ahead of them, and the event loop has its turns in between.
 */
async function holdTheQueueUntil(done: () => boolean) {
  while (!done()) await scheduler.yield();
}

/** Holds the queue until every delay of at most `ms` that is running now has ended. */
async function delaysEnded(ms: number) {
  let ended = false;
  // Armed later and for longer than any of them: when it fires, their timers have fired.
  setTimeout(() => void (ended = true), ms + 2);
  await holdTheQueueUntil(() => ended);
}

/** Keeps the thread busy for `ms`, so that a timer set before is due when the event loop turns. */
function spin(ms: number) {
  const start = performance.now();
  while (performance.now() - start < ms);
}

describe("scheduler", () => {
  let baseline = 0;
  beforeEach(async () => {
    // What a test that failed left in the queue has run by now.
    await queueDrained();
    await loopTurn();
    baseline = liveEntries();
  });
  afterEach(async () => {
    jest.useRealTimers();
    // Every test waits for what it queued. One turn of the event loop later none of it is held any more.
    await loopTurn();
    expect(liveEntries()).toBeLessThanOrEqual(baseline);
  });

  describe("the globals", () => {
    test("scheduler is the Scheduler of the global object", () => {
      expect(typeof scheduler).toBe("object");
      expect(scheduler).toBeInstanceOf(Scheduler);
      expect(Object.getPrototypeOf(scheduler)).toBe(Scheduler.prototype);
      expect(globalThis.scheduler).toBe(scheduler);
      expect(Object.prototype.toString.call(scheduler)).toBe("[object Scheduler]");
      expect(Object.keys(scheduler)).toEqual([]);
      // The scheduler of node:timers/promises is another object, with other methods.
      expect(timersScheduler as unknown).not.toBe(scheduler);
      expect(timersScheduler).not.toBeInstanceOf(Scheduler);
      expect(typeof timersScheduler.wait).toBe("function");
      expect("postTask" in timersScheduler).toBe(false);
      expect("wait" in scheduler).toBe(false);
    });

    test("the classes have the shape of their interfaces", () => {
      const controller = new TaskController();
      const event = new TaskPriorityChangeEvent("prioritychange", { previousPriority: "background" });
      expect({
        names: [Scheduler.name, TaskController.name, TaskSignal.name, TaskPriorityChangeEvent.name],
        lengths: [
          Scheduler.length,
          TaskController.length,
          TaskSignal.length,
          TaskPriorityChangeEvent.length,
          scheduler.postTask.length,
          scheduler.yield.length,
          controller.setPriority.length,
          TaskSignal.any.length,
        ],
        parents: [
          Object.getPrototypeOf(Scheduler.prototype) === Object.prototype,
          Object.getPrototypeOf(TaskController) === AbortController,
          Object.getPrototypeOf(TaskController.prototype) === AbortController.prototype,
          Object.getPrototypeOf(TaskSignal) === AbortSignal,
          Object.getPrototypeOf(TaskSignal.prototype) === AbortSignal.prototype,
          Object.getPrototypeOf(TaskPriorityChangeEvent) === Event,
          Object.getPrototypeOf(TaskPriorityChangeEvent.prototype) === Event.prototype,
        ],
        // The members of an interface are enumerable.
        members: [Scheduler, TaskController, TaskSignal, TaskPriorityChangeEvent].map(constructor =>
          Object.keys(constructor.prototype).sort(),
        ),
        statics: Object.keys(TaskSignal),
        tags: [scheduler, controller, controller.signal, event].map(object => Object.prototype.toString.call(object)),
      }).toEqual({
        names: ["Scheduler", "TaskController", "TaskSignal", "TaskPriorityChangeEvent"],
        lengths: [0, 0, 0, 2, 1, 0, 1, 1],
        parents: [true, true, true, true, true, true, true],
        members: [["postTask", "yield"], ["setPriority"], ["onprioritychange", "priority"], ["previousPriority"]],
        statics: ["any"],
        tags: [
          "[object Scheduler]",
          "[object TaskController]",
          "[object TaskSignal]",
          "[object TaskPriorityChangeEvent]",
        ],
      });
      for (const [prototype, name] of [
        [TaskSignal.prototype, "priority"],
        [TaskPriorityChangeEvent.prototype, "previousPriority"],
      ] as const) {
        const { get, set } = Object.getOwnPropertyDescriptor(prototype, name)!;
        expect([name, typeof get, set]).toEqual([name, "function", undefined]);
      }
    });

    test("Scheduler and TaskSignal cannot be constructed", () => {
      for (const constructor of [Scheduler, TaskSignal] as any[]) {
        expect(() => new constructor()).toThrow(TypeError);
        expect(() => new constructor()).toThrow("Illegal constructor");
        expect(() => constructor()).toThrow(TypeError);
        expect(() => new (class extends constructor {})()).toThrow(TypeError);
      }
      // The other two are classes like any other: they need `new`.
      expect(() => (TaskController as any)()).toThrow(TypeError);
      expect(() => (TaskPriorityChangeEvent as any)("prioritychange", { previousPriority: "background" })).toThrow(
        TypeError,
      );
    });
  });

  describe("postTask()", () => {
    test("returns a promise for what the callback returns, and calls it later with no arguments", async () => {
      let ran = false;
      const promise = scheduler.postTask(function (this: unknown, ...args: unknown[]) {
        ran = true;
        return [this, args.length];
      });
      expect(promise).toBeInstanceOf(Promise);
      // No number of microtasks of the caller reaches the task.
      for (let i = 0; i < 10; i++) await null;
      expect(ran).toBe(false);
      expect(await promise).toEqual([undefined, 0]);

      expect(await scheduler.postTask(() => {})).toBeUndefined();
      expect(await scheduler.postTask(() => Promise.resolve("a promise"))).toBe("a promise");
      const thenable = { then: (resolve: (value: string) => void) => resolve("a thenable") };
      expect(await scheduler.postTask((() => thenable) as () => unknown)).toBe("a thenable");
      expect(await scheduler.postTask(async () => (await null, "an async function"))).toBe("an async function");
      expect(await scheduler.postTask(() => "no options", undefined)).toBe("no options");
      expect(await scheduler.postTask(() => "null for the options", null as any)).toBe("null for the options");
      expect(await scheduler.postTask(() => "empty options", {})).toBe("empty options");
    });

    test("rejects with what the callback throws, and goes on with the next task", async () => {
      const error = new Error("thrown by the callback");
      const order: string[] = [];
      const thrown = scheduler.postTask(() => {
        order.push("throws");
        throw error;
      });
      const rejected = scheduler.postTask(() => (order.push("rejects"), Promise.reject(error)));
      // What is thrown does not have to be an Error.
      const string = scheduler.postTask(() => {
        order.push("throws a string");
        throw "a string";
      });
      const after = post(order, "after");
      const reasons = Promise.all([thrown, rejected, string].map(reasonOf));
      await after;
      expect(order).toEqual(["throws", "rejects", "throws a string", "after"]);
      const [thrownReason, rejectedReason, stringReason] = await reasons;
      expect(thrownReason).toBe(error);
      expect(rejectedReason).toBe(error);
      expect(stringReason).toBe("a string");
    });

    test("runs one task per task of the event loop: the microtasks of a task run before the next one", async () => {
      const order: string[] = [];
      const first = scheduler.postTask(() => {
        order.push("task 1");
        queueMicrotask(() => {
          order.push("microtask of task 1");
          queueMicrotask(() => order.push("microtask of that microtask"));
        });
        Promise.resolve().then(() => order.push("promise job of task 1"));
      });
      // The promise of a task settles in its own turn too.
      let firstSettled = false;
      first.then(() => void (firstSettled = true));
      const second = scheduler.postTask(() => {
        order.push("task 2");
        return firstSettled;
      });
      expect(await second).toBe(true);
      expect(order).toEqual([
        "task 1",
        "microtask of task 1",
        "promise job of task 1",
        "microtask of that microtask",
        "task 2",
      ]);
    });

    test("runs the highest priority first, and the oldest task first within a priority", async () => {
      const order: string[] = [];
      await Promise.all([
        post(order, "background 1", { priority: "background" }),
        post(order, "user-visible 1", { priority: "user-visible" }),
        post(order, "user-blocking 1", { priority: "user-blocking" }),
        post(order, "default 1"),
        post(order, "background 2", { priority: "background" }),
        post(order, "user-blocking 2", { priority: "user-blocking" }),
        post(order, "user-visible 2", { priority: "user-visible" }),
        post(order, "default 2", {}),
      ]);
      expect(order).toEqual([
        "user-blocking 1",
        "user-blocking 2",
        "user-visible 1",
        "default 1",
        "user-visible 2",
        "default 2",
        "background 1",
        "background 2",
      ]);
    });

    test("chooses the next task when it is time to run one", async () => {
      const order: string[] = [];
      const posted: Promise<unknown>[] = [];
      await Promise.all([
        scheduler.postTask(() => {
          order.push("first");
          posted.push(
            post(order, "user-blocking, posted by first", { priority: "user-blocking" }),
            post(order, "user-visible, posted by first"),
            post(order, "background, posted by first", { priority: "background" }),
          );
        }),
        post(order, "second"),
        post(order, "background", { priority: "background" }),
      ]);
      await Promise.all(posted);
      expect(order).toEqual([
        "first",
        "user-blocking, posted by first",
        "second",
        "user-visible, posted by first",
        "background",
        "background, posted by first",
      ]);

      // The same for what is posted between two tasks.
      order.length = 0;
      const first = post(order, "first");
      const second = post(order, "second");
      await first;
      const urgent = post(order, "user-blocking, posted after first", { priority: "user-blocking" });
      const last = post(order, "user-visible, posted after first");
      await Promise.all([second, urgent, last]);
      expect(order).toEqual([
        "first",
        "user-blocking, posted after first",
        "second",
        "user-visible, posted after first",
      ]);
    });

    test("a task does not pass its priority on to the tasks it posts", async () => {
      const order: string[] = [];
      await scheduler.postTask(
        () =>
          Promise.all([
            post(order, "posted with background", { priority: "background" }),
            post(order, "posted without options"),
          ]),
        { priority: "background" },
      );
      expect(order).toEqual(["posted without options", "posted with background"]);
    });

    test("a continuation goes before the tasks of its priority and after everything of a higher one", async () => {
      const order: string[] = [];
      const gate = Promise.withResolvers<void>();
      const work: Promise<unknown>[] = [];
      // One task of each priority waits at the gate. What it does behind the gate is still part of it.
      for (const priority of priorities) {
        const waiting = Promise.withResolvers<void>();
        work.push(
          scheduler.postTask(
            async () => {
              waiting.resolve();
              await gate.promise;
              await scheduler.yield();
              order.push(`${priority} continuation`);
            },
            { priority },
          ),
        );
        await waiting.promise;
      }
      // The three tasks are queued first and the three continuations after them, each lowest priority first.
      for (const priority of priorities) work.push(post(order, `${priority} task`, { priority }));
      gate.resolve();
      await Promise.all(work);
      expect(order).toEqual([
        "user-blocking continuation",
        "user-blocking task",
        "user-visible continuation",
        "user-visible task",
        "background continuation",
        "background task",
      ]);
    });

    test("takes its priority from the option, else from a TaskSignal, else it is user-visible", async () => {
      const order: string[] = [];
      const background = new TaskController({ priority: "background" });
      const blocking = new TaskController({ priority: "user-blocking" });
      await Promise.all([
        post(order, "no options"),
        post(order, "signal at background", { signal: background.signal }),
        post(order, "signal at user-blocking", { signal: blocking.signal }),
        post(order, "option above its signal", { priority: "user-blocking", signal: background.signal }),
        post(order, "AbortSignal", { signal: new AbortController().signal }),
        post(order, "option below its signal", { priority: "background", signal: blocking.signal }),
        post(order, "TaskSignal.any() at background", { signal: TaskSignal.any([], { priority: "background" }) }),
        // AbortSignal.any() makes an AbortSignal, which has no priority.
        post(order, "AbortSignal.any() of a TaskSignal", { signal: AbortSignal.any([blocking.signal]) }),
      ]);
      expect(order).toEqual([
        "signal at user-blocking",
        "option above its signal",
        "no options",
        "AbortSignal",
        "AbortSignal.any() of a TaskSignal",
        "signal at background",
        "option below its signal",
        "TaskSignal.any() at background",
      ]);
    });

    test("a task with the priority option keeps it when its TaskSignal changes", async () => {
      const order: string[] = [];
      const low = new TaskController({ priority: "background" });
      const high = new TaskController({ priority: "user-blocking" });
      const tasks = [
        post(order, "user-visible"),
        post(order, "background signal, user-blocking option", { signal: low.signal, priority: "user-blocking" }),
        post(order, "signal only", { signal: low.signal }),
        post(order, "user-blocking signal, background option", { signal: high.signal, priority: "background" }),
      ];
      // Neither task with the option follows its signal.
      low.setPriority("user-visible");
      high.setPriority("user-visible");
      await Promise.all(tasks);
      expect(order).toEqual([
        "background signal, user-blocking option",
        "user-visible",
        "signal only",
        "user-blocking signal, background option",
      ]);
    });

    // s1, s2 and s3 share one TaskSignal, which starts at user-visible. They are posted between tasks whose
    // priority is fixed.
    test.each<[string, Priority[], string]>([
      ["background", ["background"], "ub,uv1,uv2,s1,s2,bg,s3"],
      ["user-blocking", ["user-blocking"], "s1,s2,ub,s3,uv1,uv2,bg"],
      ["user-blocking, then background", ["user-blocking", "background"], "ub,uv1,uv2,s1,s2,bg,s3"],
      ["background, then user-blocking", ["background", "user-blocking"], "s1,s2,ub,s3,uv1,uv2,bg"],
      [
        "background, user-blocking, then user-visible again",
        ["background", "user-blocking", "user-visible"],
        "ub,s1,uv1,s2,s3,uv2,bg",
      ],
    ])(
      "setPriority() moves the queued tasks of its signal, and they keep their age: to %s",
      async (_, moves, expected) => {
        const controller = new TaskController();
        const signal = signalOf(controller);
        const order: string[] = [];
        const tasks = [
          post(order, "s1", { signal }),
          post(order, "uv1", { priority: "user-visible" }),
          post(order, "s2", { signal }),
          post(order, "ub", { priority: "user-blocking" }),
          post(order, "bg", { priority: "background" }),
          post(order, "s3", { signal }),
          post(order, "uv2"),
        ];
        for (const priority of moves) {
          controller.setPriority(priority);
          expect(signal.priority).toBe(priority);
        }
        await Promise.all(tasks);
        expect(order.join()).toBe(expected);
      },
    );

    test("a task posted after setPriority() has the new priority, however often the signal has moved", async () => {
      const controller = new TaskController({ priority: "background" });
      const { signal } = controller;
      const order: string[] = [];
      await Promise.all([post(order, "s1", { signal }), post(order, "uv1")]);
      controller.setPriority("user-blocking");
      await Promise.all([post(order, "uv2"), post(order, "s2", { signal })]);
      controller.setPriority("background");
      await Promise.all([post(order, "s3", { signal }), post(order, "uv3")]);
      expect(order.join()).toBe("uv1,s1,s2,uv2,uv3,s3");
    });

    test("a running task can change the priority of the tasks behind it", async () => {
      const controller = new TaskController({ priority: "background" });
      const order: string[] = [];
      await Promise.all([
        post(order, "s1", { signal: controller.signal }),
        post(order, "s2", { signal: controller.signal }),
        post(order, "uv1"),
        scheduler.postTask(
          () => {
            order.push("ub");
            controller.setPriority("user-blocking");
          },
          { priority: "user-blocking" },
        ),
        post(order, "uv2"),
      ]);
      expect(order.join()).toBe("ub,s1,s2,uv1,uv2");
    });

    test("tasks of a higher priority that keep coming hold the others back", async () => {
      const order: string[] = [];
      let rounds = 0;
      const stopped = Promise.withResolvers<void>();
      const again = (): void => {
        if (++rounds === 500) return stopped.resolve();
        scheduler.postTask(again, { priority: "user-blocking" });
      };
      const tasks = [
        scheduler.postTask(() => void order.push(`background after ${rounds} rounds`), { priority: "background" }),
        scheduler.postTask(() => void order.push(`user-visible after ${rounds} rounds`)),
        scheduler.yield().then(() => void order.push(`continuation after ${rounds} rounds`)),
        stopped.promise,
      ];
      scheduler.postTask(again, { priority: "user-blocking" });
      await Promise.all(tasks);
      expect(order).toEqual([
        "continuation after 500 rounds",
        "user-visible after 500 rounds",
        "background after 500 rounds",
      ]);
    });

    test("the callback runs in the async context of the call to postTask()", async () => {
      const storage = new AsyncLocalStorage<string>();
      const results = await Promise.all([
        storage.run("poster", () => scheduler.postTask(() => storage.getStore())),
        storage.run("delayed poster", () => scheduler.postTask(() => storage.getStore(), { delay: 1 })),
        // Posted with no store, and queued behind a task that has one.
        scheduler.postTask(() => storage.getStore()),
        storage.run("yields", async () => (await scheduler.yield(), storage.getStore())),
        storage.run("posts and yields", () =>
          scheduler.postTask(async () => {
            const before = storage.getStore();
            await scheduler.yield();
            return [before, storage.getStore()];
          }),
        ),
      ]);
      expect(results).toEqual([
        "poster",
        "delayed poster",
        undefined,
        "yields",
        ["posts and yields", "posts and yields"],
      ]);
      expect(storage.getStore()).toBeUndefined();
    });

    // Last in a row: what race() gives where yield() inherits from the task. A background continuation goes last.
    test.each<[string, () => Options, string[]]>([
      ["a priority", () => ({ priority: "background" }), ["task", "continuation"]],
      ["an AbortSignal", () => ({ signal: new AbortController().signal }), ["continuation", "task"]],
      [
        "a TaskSignal",
        () => ({ signal: new TaskController({ priority: "user-blocking" }).signal }),
        ["continuation", "task"],
      ],
    ])(
      "a task posted with %s runs in the async context of its call to postTask(), and so do the tasks it posts",
      async (_, options, orderInTheTask) => {
        const storage = new AsyncLocalStorage<string>();
        const other = new AsyncLocalStorage<string>();
        const stores = () => [storage.getStore(), other.getStore()];
        const seen = await storage.run("poster", () =>
          scheduler.postTask(async () => {
            const inTheTask = stores();
            // The priority or the signal of the task is part of the async context while its callback runs. It is
            // above the store of the poster, and under the store of every run() that the callback calls.
            const posted = scheduler.postTask(stores);
            const postedInARun = other.run("entered by the task", () => scheduler.postTask(stores));
            const postedInANestedRun = other.run("entered by the task", () =>
              storage.run("nested", () => scheduler.postTask(stores)),
            );
            // After an await, only the async context says which task the code goes on in. A task that is posted in a
            // run() gets the stores without the priority or the signal, so yield() inherits nothing in it.
            const orderInAPostedTask: string[] = [];
            await other.run("entered by the task", () =>
              scheduler.postTask(async () => (await null, race(orderInAPostedTask))),
            );
            // An async function that the run() calls is a part of this task, so yield() inherits from the task in it.
            const orderInARun: string[] = [];
            await other.run("entered by the task", async () => (await null, race(orderInARun)));
            return {
              inTheTask,
              posted: await posted,
              postedInARun: await postedInARun,
              postedInANestedRun: await postedInANestedRun,
              afterTheAwaits: stores(),
              orderInAPostedTask,
              orderInARun,
            };
          }, options()),
        );
        expect(seen).toEqual({
          inTheTask: ["poster", undefined],
          posted: ["poster", undefined],
          postedInARun: ["poster", "entered by the task"],
          postedInANestedRun: ["nested", "entered by the task"],
          afterTheAwaits: ["poster", undefined],
          orderInAPostedTask: ["continuation", "task"],
          orderInARun: orderInTheTask,
        });
        expect(stores()).toEqual([undefined, undefined]);
      },
    );

    test("a task nobody holds the promise of still runs", async () => {
      const ran = Promise.withResolvers<string[]>();
      const seen: string[] = [];
      (() => {
        scheduler.postTask(() => void seen.push("task"));
        scheduler.postTask(() => void seen.push("task with a signal"), { signal: new TaskController().signal });
        scheduler.postTask(() => void seen.push("delayed task"), { delay: 1 });
        scheduler.yield().then(() => void seen.push("continuation"));
        // The last to be queued, at the lowest priority.
        scheduler.postTask(() => ran.resolve(seen), { priority: "background", delay: 2 });
      })();
      Bun.gc(true);
      expect((await ran.promise).sort()).toEqual(["continuation", "delayed task", "task", "task with a signal"]);
    });

    test("tasks that are queued, delayed, moved, aborted and running are intact across collections", async () => {
      // A debug or ASAN build runs the same checks on fewer rounds.
      const rounds = isDebug || isASAN ? 8 : 60;
      // Each round has 25 tasks: one for each of five signals and each of five things that happen to its controller.
      const signalOfTask = (n: number) => n % 5;
      const fate = (n: number) => Math.floor(n / 5);
      const [MOVED_BEFORE, MOVED_AFTER, ABORTED_BEFORE, ABORTED_AFTER] = [1, 2, 3, 4];
      // Signal 2 does not abort with the controller, and signal 3 comes with a priority of its own.
      const isAborted = (n: number) => fate(n) >= ABORTED_BEFORE && signalOfTask(n) !== 2;
      const isMoved = (n: number) => fate(n) === MOVED_BEFORE || fate(n) === MOVED_AFTER;
      const rank = (n: number) => (signalOfTask(n) === 3 ? 0 : isMoved(n) ? (n + 1) % 3 : n % 3);
      const all = Array.from({ length: 25 }, (_, n) => n);

      for (let round = 0; round < rounds; round++) {
        const controllers: TaskController[] = [];
        const reasons: object[] = [];
        const started: number[] = [];
        const change = (before: boolean) => {
          for (const n of all) {
            if (fate(n) === (before ? MOVED_BEFORE : MOVED_AFTER)) controllers[n].setPriority(priorities[(n + 1) % 3]);
            if (fate(n) === (before ? ABORTED_BEFORE : ABORTED_AFTER)) controllers[n].abort(reasons[n]);
          }
        };
        // The oldest task of the highest priority runs first. While it runs, every other task is queued or delayed.
        const own = new TaskController({ priority: "user-blocking" });
        const ownReason = { round };
        const collector = scheduler.postTask(
          () => {
            change(true);
            Bun.gc(true);
            change(false);
            // The entry of this callback is the one that is running.
            own.abort(ownReason);
          },
          { signal: own.signal },
        );
        // In each round one more task collects, while it waits for its continuation: of another signal each time,
        // and never one that is aborted.
        const collectsWhileWaiting = (n: number) => fate(n) === round % ABORTED_BEFORE && signalOfTask(n) === round % 5;
        let waitingCollections = 0;
        const outcomes = all.map(n => {
          const controller = new TaskController({ priority: priorities[n % 3] });
          const signal = signalOf(controller);
          controllers.push(controller);
          reasons.push({ n });
          // Once the task is posted, nothing but its entry refers to a signal that any() makes here.
          const options: Options[] = [
            { signal },
            { signal: TaskSignal.any([signal], { priority: signal }) },
            { signal: TaskSignal.any([], { priority: signal }) },
            { signal: AbortSignal.any([signal]), priority: "background" },
            // One that is aborted waits for its delay until then.
            { signal: TaskSignal.any([signal], { priority: signal }), delay: isAborted(n) ? 3_600_000 : 1 },
          ];
          const task = scheduler.postTask(async () => {
            started.push(n);
            // The job runs when this callback has returned and its continuation is queued: nothing but the queue
            // refers to what is left of the callback.
            if (collectsWhileWaiting(n)) queueMicrotask(() => void (Bun.gc(true), waitingCollections++));
            await scheduler.yield();
            return n;
          }, options[signalOfTask(n)]);
          return task.then(
            value => (value === n ? "ran" : `fulfilled with ${value}`),
            error => (error === reasons[n] ? "aborted" : `rejected with ${Bun.inspect(error)}`),
          );
        });

        expect(await reasonOf(collector)).toBe(ownReason);
        expect(await Promise.all(outcomes)).toEqual(all.map(n => (isAborted(n) ? "aborted" : "ran")));
        expect(waitingCollections).toBe(1);
        // A task without a delay starts by its priority after the changes, and by its age within one priority.
        const queued = all.filter(n => signalOfTask(n) !== 4 && !isAborted(n));
        expect(started.filter(n => signalOfTask(n) !== 4)).toEqual(queued.sort((a, b) => rank(b) - rank(a) || a - b));
        expect(liveEntries()).toBe(baseline);
      }
    });
  });

  describe("abort", () => {
    const controllers: [string, () => AbortController][] = [
      ["an AbortController", () => new AbortController()],
      ["a TaskController", () => new TaskController()],
    ];

    test("a signal that is aborted already rejects the promise at once with its reason, and nothing is queued", async () => {
      const reason = new Error("aborted before the call");
      const plain = new AbortController();
      plain.abort(reason);
      const task = new TaskController({ priority: "user-blocking" });
      task.abort(reason);
      let ran = false;
      const callback = () => void (ran = true);

      const signals = [
        plain.signal,
        task.signal,
        AbortSignal.abort(reason),
        AbortSignal.any([plain.signal]),
        TaskSignal.any([task.signal], { priority: "background" }),
      ];
      for (const signal of signals) {
        for (const options of [{ signal }, { signal, delay: 10 }, { signal, priority: "user-blocking" }] as Options[]) {
          const promise = scheduler.postTask(callback, options);
          expect(Bun.peek.status(promise)).toBe("rejected");
          expect(await reasonOf(promise)).toBe(reason);
        }
      }

      // Without a reason of its own the signal has an AbortError, and a reason can be any value.
      const withoutReason = AbortSignal.abort();
      const error = await reasonOf(scheduler.postTask(callback, { signal: withoutReason }));
      expect(error).toBe(withoutReason.reason);
      expect(error).toBeInstanceOf(DOMException);
      expect(error.name).toBe("AbortError");
      expect(await reasonOf(scheduler.postTask(callback, { signal: AbortSignal.abort("a string") }))).toBe("a string");

      expect(liveEntries()).toBe(baseline);
      await queueDrained();
      expect(ran).toBe(false);
    });

    test("aborting rejects the tasks that have not run and takes them out of the queue", async () => {
      const controller = new TaskController();
      const other = new AbortController();
      const reason = new Error("stop");
      const order: string[] = [];
      // Added before any task is posted. A task that follows the signal itself is rejected before this is called.
      let seenByListener: string[] = [];
      controller.signal.addEventListener("abort", () => {
        seenByListener = aborted.slice(0, 3).map(task => Bun.peek.status(task));
      });
      const aborted = [
        post(order, "aborted", { signal: controller.signal }),
        post(order, "aborted, with the priority option", { signal: controller.signal, priority: "user-blocking" }),
        post(order, "aborted, delayed", { signal: controller.signal, delay: 5 }),
        post(order, "aborted, AbortSignal.any() of the signal", { signal: AbortSignal.any([controller.signal]) }),
      ];
      const kept = [
        post(order, "kept, other signal", { signal: other.signal }),
        post(order, "kept, no signal", { priority: "background" }),
      ];
      const reasons = Promise.all(aborted.map(reasonOf));
      expect(liveEntries()).toBe(baseline + 6);

      controller.abort(reason);
      expect(seenByListener).toEqual(["rejected", "rejected", "rejected"]);
      expect(aborted.map(task => Bun.peek.status(task))).toEqual(["rejected", "rejected", "rejected", "rejected"]);
      expect(liveEntries()).toBe(baseline + 2);
      for (const rejectedWith of await reasons) expect(rejectedWith).toBe(reason);

      await Promise.all(kept);
      expect(order).toEqual(["kept, other signal", "kept, no signal"]);
    });

    test("a task can abort the tasks behind it", async () => {
      const controller = new AbortController();
      const order: string[] = [];
      const first = scheduler.postTask(
        () => {
          order.push("aborts");
          controller.abort();
        },
        { priority: "user-blocking" },
      );
      const behind = [
        post(order, "behind 1", { signal: controller.signal }),
        post(order, "behind 2", { signal: controller.signal, priority: "background" }),
      ];
      const other = post(order, "other");
      const reasons = Promise.all(behind.map(reasonOf));
      await Promise.all([first, other]);
      for (const rejectedWith of await reasons) expect(rejectedWith).toBe(controller.signal.reason);
      await queueDrained();
      expect(order).toEqual(["aborts", "other"]);
    });

    test("one signal aborts every task that was posted with it", async () => {
      const controller = new TaskController({ priority: "background" });
      let ran = 0;
      const tasks: Promise<unknown>[] = [];
      for (let i = 0; i < 2000; i++) tasks.push(scheduler.postTask(() => void ran++, { signal: controller.signal }));
      const settled = Promise.allSettled(tasks);
      expect(liveEntries()).toBe(baseline + 2000);

      controller.abort();
      expect(liveEntries()).toBe(baseline);
      const { reason } = controller.signal;
      const results = await settled;
      expect(results.filter(result => !(result.status === "rejected" && result.reason === reason))).toEqual([]);
      await queueDrained();
      expect(ran).toBe(0);
    });

    test.each(controllers)(
      "an abort while the callback runs rejects the promise with the reason: %s",
      async (_, create) => {
        const reason = new Error("aborted by its own callback");

        const returns = create();
        let wentOn = false;
        const returned = scheduler.postTask(
          () => {
            returns.abort(reason);
            wentOn = true;
            return "returned";
          },
          { signal: returns.signal },
        );
        expect(await reasonOf(returned)).toBe(reason);
        expect(wentOn).toBe(true);

        // The reason wins over what the callback throws afterwards.
        const throws = create();
        const threw = scheduler.postTask(
          () => {
            throws.abort(reason);
            throw new Error("thrown after the abort");
          },
          { signal: throws.signal },
        );
        expect(await reasonOf(threw)).toBe(reason);

        // The part of an async function before its first await runs in the task too.
        const beforeAwait = create();
        const finished = Promise.withResolvers<string>();
        const started = scheduler.postTask(
          async () => {
            beforeAwait.abort(reason);
            await null;
            finished.resolve("the callback went on");
            return "returned";
          },
          { signal: beforeAwait.signal },
        );
        expect(await reasonOf(started)).toBe(reason);
        expect(await finished.promise).toBe("the callback went on");
      },
    );

    test.each(controllers)("an abort after the callback has returned rejects nothing: %s", async (_, create) => {
      const reason = new Error("too late");

      // An async function returns at its first await.
      const afterAwait = create();
      const events: string[] = [];
      afterAwait.signal.addEventListener("abort", () => events.push("abort"));
      const resolved = scheduler.postTask(
        async () => {
          await null;
          afterAwait.abort(reason);
          return "returned";
        },
        { signal: afterAwait.signal },
      );
      expect(await resolved).toBe("returned");
      expect(events).toEqual(["abort"]);

      const inMicrotask = create();
      const value = scheduler.postTask(
        () => {
          queueMicrotask(() => inMicrotask.abort(reason));
          return "returned";
        },
        { signal: inMicrotask.signal },
      );
      expect(await value).toBe("returned");

      const afterTask = create();
      const done = scheduler.postTask(() => "returned", { signal: afterTask.signal });
      expect(await done).toBe("returned");
      afterTask.abort(reason);
      expect(await done).toBe("returned");
      // From then on it is a signal that is aborted already.
      expect(await reasonOf(scheduler.postTask(() => {}, { signal: afterTask.signal }))).toBe(reason);
    });

    test("AbortSignal.timeout() aborts a task that is queued, and one that waits for its delay", async () => {
      const signal = AbortSignal.timeout(1);
      let ran = false;
      const callback = () => void (ran = true);
      const queued = reasonOf(scheduler.postTask(callback, { signal, priority: "background" }));
      const delayed = reasonOf(scheduler.postTask(callback, { signal, delay: 3_600_000 }));
      // The continuations of this task keep the background task in the queue until the signal has timed out.
      await scheduler.postTask(
        async () => {
          while (!signal.aborted) await scheduler.yield();
        },
        { priority: "user-blocking" },
      );
      for (const rejectedWith of [await queued, await delayed]) {
        expect(rejectedWith).toBe(signal.reason);
        expect(rejectedWith).toBeInstanceOf(DOMException);
        expect(rejectedWith.name).toBe("TimeoutError");
      }
      await queueDrained();
      expect(ran).toBe(false);
    });
  });

  describe("delay", () => {
    test("the task is queued after at least that many milliseconds", async () => {
      const start = performance.now();
      const delayed = scheduler.postTask(() => performance.now() - start, { delay: 20, priority: "user-blocking" });
      expect(liveEntries()).toBe(baseline + 1);
      expect(await delayed).toBeGreaterThanOrEqual(20);
    });

    test("a delayed task takes its place in the queue when its delay ends", async () => {
      const order: string[] = [];
      const controller = new TaskController({ priority: "background" });
      const tasks = [
        post(order, "delayed 1 ms", { delay: 1 }),
        post(order, "delayed 1 ms, with a signal", { delay: 1, signal: controller.signal }),
        post(order, "delayed 2 ms", { delay: 2 }),
        post(order, "posted after them, not delayed"),
      ];
      // The signal changes while its task waits for the delay.
      controller.setPriority("user-blocking");
      // No user-visible task runs before the three delays have ended.
      await delaysEnded(2);
      await Promise.all(tasks);
      expect(order).toEqual([
        "delayed 1 ms, with a signal",
        "posted after them, not delayed",
        "delayed 1 ms",
        "delayed 2 ms",
      ]);
    });

    test("delays end in the order of their deadlines, and together in the order they were posted", async () => {
      jest.useFakeTimers();
      const order: string[] = [];
      const tasks = [
        post(order, "30 ms", { delay: 30 }),
        post(order, "10 ms, first", { delay: 10 }),
        post(order, "10 ms, second", { delay: 10 }),
        post(order, "20 ms, user-blocking", { delay: 20, priority: "user-blocking" }),
        post(order, "not delayed"),
      ];
      expect(jest.getTimerCount()).toBe(4);
      jest.advanceTimersByTime(30);
      expect(jest.getTimerCount()).toBe(0);
      // The end of a delay queues the task. The event loop runs it like any other.
      expect(order).toEqual([]);
      await Promise.all(tasks);
      expect(order).toEqual(["20 ms, user-blocking", "not delayed", "10 ms, first", "10 ms, second", "30 ms"]);
    });

    test("a task that is aborted during its delay is never queued", async () => {
      const controller = new TaskController();
      const reason = new Error("aborted during the delay");
      let ran = false;
      const task = scheduler.postTask(() => void (ran = true), { delay: 2, signal: controller.signal });
      const rejection = reasonOf(task);
      expect(liveEntries()).toBe(baseline + 1);

      controller.abort(reason);
      expect(Bun.peek.status(task)).toBe("rejected");
      expect(liveEntries()).toBe(baseline);
      expect(await rejection).toBe(reason);

      // Posted later, for longer and at the lowest priority: what the first delay queued would run before it.
      await scheduler.postTask(() => {}, { delay: 4, priority: "background" });
      expect(ran).toBe(false);
    });

    test("takes the largest delay there is, and a delay above 2^31 ms is not a short one", async () => {
      const controller = new AbortController();
      let ran = false;
      const tasks = [Number.MAX_SAFE_INTEGER, 2 ** 32].map(delay =>
        scheduler.postTask(() => void (ran = true), { delay, signal: controller.signal }),
      );
      const reasons = Promise.all(tasks.map(reasonOf));
      expect(liveEntries()).toBe(baseline + 2);
      // Long enough for a delay that wrapped around to end.
      await scheduler.postTask(() => {}, { delay: 5, priority: "background" });
      expect(ran).toBe(false);

      const waiting = liveEntries();
      controller.abort();
      expect(waiting - liveEntries()).toBe(2);
      for (const rejectedWith of await reasons) expect(rejectedWith).toBe(controller.signal.reason);
    });
  });

  describe("yield()", () => {
    test("resolves with undefined in a later task", async () => {
      const continuation = scheduler.yield();
      expect(continuation).toBeInstanceOf(Promise);
      expect(liveEntries()).toBe(baseline + 1);
      for (let i = 0; i < 10; i++) await null;
      expect(Bun.peek.status(continuation)).toBe("pending");
      expect(await continuation).toBeUndefined();
      // It takes no arguments, and ignores what it is given.
      expect(await (scheduler as any).yield({ priority: "background" }, 5)).toBeUndefined();
    });

    test("outside of a task, the continuation is user-visible", async () => {
      const order: string[] = [];
      await Promise.all([
        post(order, "background task", { priority: "background" }),
        post(order, "user-visible task"),
        post(order, "user-blocking task", { priority: "user-blocking" }),
        scheduler.yield().then(() => void order.push("continuation 1")),
        scheduler.yield().then(() => void order.push("continuation 2")),
      ]);
      expect(order).toEqual([
        "user-blocking task",
        "continuation 1",
        "continuation 2",
        "user-visible task",
        "background task",
      ]);
    });

    const asUserBlocking = "y0,y1,y2,y3,ub1,ub2,uv1,uv2,bg1,bg2";
    const asUserVisible = "ub1,ub2,y0,y1,y2,y3,uv1,uv2,bg1,bg2";
    const asBackground = "ub1,ub2,uv1,uv2,y0,y1,y2,y3,bg1,bg2";
    test.each<[string, () => Options, string]>([
      ["no options", () => ({}), asUserVisible],
      ["an AbortSignal", () => ({ signal: new AbortController().signal }), asUserVisible],
      ["the priority user-blocking", () => ({ priority: "user-blocking" }), asUserBlocking],
      ["the priority background", () => ({ priority: "background" }), asBackground],
      [
        "a TaskSignal at user-blocking",
        () => ({ signal: new TaskController({ priority: "user-blocking" }).signal }),
        asUserBlocking,
      ],
      [
        "a TaskSignal at background",
        () => ({ signal: new TaskController({ priority: "background" }).signal }),
        asBackground,
      ],
      [
        "a TaskSignal.any() signal at background",
        () => ({ signal: TaskSignal.any([], { priority: "background" }) }),
        asBackground,
      ],
      [
        "the priority background and a TaskSignal at user-blocking",
        () => ({ priority: "background", signal: new TaskController({ priority: "user-blocking" }).signal }),
        asBackground,
      ],
      [
        "the priority user-blocking and a TaskSignal at background",
        () => ({ priority: "user-blocking", signal: new TaskController({ priority: "background" }).signal }),
        asUserBlocking,
      ],
    ])("the continuations of a task posted with %s have its priority", async (_, options, expected) => {
      const order: string[] = [];
      const tasks: Promise<unknown>[] = [
        scheduler.postTask(async () => {
          order.push("y0");
          for (let i = 1; i <= 3; i++) {
            await scheduler.yield();
            order.push(`y${i}`);
          }
        }, options()),
      ];
      for (const [id, priority] of [
        ["ub", "user-blocking"],
        ["uv", "user-visible"],
        ["bg", "background"],
      ] as const) {
        tasks.push(post(order, `${id}1`, { priority }), post(order, `${id}2`, { priority }));
      }
      await Promise.all(tasks);
      expect(order.join()).toBe(expected);
    });

    test.each<[string, (order: string[]) => Promise<unknown>]>([
      ["in the callback", order => race(order)],
      ["after an await", async order => (await null, race(order))],
      [
        "in an async function that the callback calls",
        async order => {
          const helper = async () => (await null, race(order));
          await helper();
        },
      ],
      [
        "in an event listener that the callback calls",
        order => {
          const target = new EventTarget();
          let raced!: Promise<unknown>;
          target.addEventListener("run", () => void (raced = race(order)));
          target.dispatchEvent(new Event("run"));
          return raced;
        },
      ],
      [
        "in a promise reaction",
        order =>
          Promise.resolve()
            .then(() => {})
            .then(() => race(order)),
      ],
      [
        "in a queueMicrotask() callback",
        order => new Promise((resolve, reject) => queueMicrotask(() => race(order).then(resolve, reject))),
      ],
      ["after awaiting a thenable", async order => (await { then: (resolve: () => void) => resolve() }, race(order))],
      [
        "in the then() of a thenable",
        async order => {
          await {
            then(resolve: (value: unknown) => void, reject: (reason: unknown) => void) {
              race(order).then(resolve, reject);
            },
          };
        },
      ],
      [
        "after awaiting what a timer resolves",
        async order => (await new Promise(resolve => setTimeout(resolve, 0)), race(order)),
      ],
      [
        "after awaiting what an immediate resolves",
        async order => (await new Promise(resolve => setImmediate(resolve)), race(order)),
      ],
      [
        "after awaiting another task",
        async order => (await scheduler.postTask(() => {}, { priority: "user-blocking" }), race(order)),
      ],
      ["after awaiting a continuation", async order => (await scheduler.yield(), race(order))],
    ])("inherits the priority of its task %s", async (_, body) => {
      const order: string[] = [];
      await scheduler.postTask(() => body(order), { priority: "background" });
      expect(order).toEqual(["task", "continuation"]);

      // The same code outside of a task: the continuation is user-visible, and goes first.
      const outside: string[] = [];
      await body(outside);
      expect(outside).toEqual(["continuation", "task"]);
    });

    test("has the state of where then() was called, not of what resolves the promise", async () => {
      // then() is called outside of a task, and the promise is resolved in a user-blocking one.
      const order: string[] = [];
      const outside = Promise.withResolvers<void>();
      const reaction = outside.promise.then(async () => {
        await scheduler.yield();
        order.push("continuation");
      });
      await scheduler.postTask(() => outside.resolve(), { priority: "user-blocking" });
      const task = post(order, "user-blocking task", { priority: "user-blocking" });
      await Promise.all([reaction, task]);
      // A user-blocking continuation would have gone first.
      expect(order).toEqual(["user-blocking task", "continuation"]);

      // then() is called in a background task, and the promise is resolved outside of any task.
      order.length = 0;
      const inside = Promise.withResolvers<void>();
      const reactions: Promise<unknown>[] = [];
      await scheduler.postTask(() => void reactions.push(inside.promise.then(() => race(order))), {
        priority: "background",
      });
      inside.resolve();
      await Promise.all(reactions);
      expect(order).toEqual(["task", "continuation"]);
    });

    // What a task can start that calls back later. `fail` takes what goes wrong before the callback.
    type Start = (callback: () => void, fail: (error: unknown) => void) => void;

    // pull() of a ReadableStream that the task makes, inside the run() of an AsyncLocalStorage or not. The stream calls
    // pull() from its own promise callbacks until its queue holds `highWaterMark` chunks, and 1 is the default. The
    // last of these calls runs `callback`. With 0 the stream calls pull() for a read(), which a timer makes here.
    const pullOfStream =
      (highWaterMark: number, inStore: boolean): Start =>
      (callback, fail) => {
        let pulls = 0;
        const make = () =>
          new ReadableStream<number>(
            {
              async pull(controller) {
                if (++pulls < highWaterMark) {
                  await null;
                  controller.enqueue(pulls);
                  return;
                }
                controller.close();
                callback();
              },
            },
            highWaterMark === 1 ? undefined : { highWaterMark },
          );
        const stream = inStore ? new AsyncLocalStorage<string>().run("store", make) : make();
        if (highWaterMark === 0) setTimeout(() => void stream.getReader().read().catch(fail), 0);
      };

    const callbackKinds: [string, Start][] = [
      ["setTimeout()", callback => void setTimeout(callback, 0)],
      ["setImmediate()", callback => void setImmediate(callback)],
      [
        "setInterval()",
        callback => {
          const interval = setInterval(() => {
            clearInterval(interval);
            callback();
          }, 1);
        },
      ],
      ["process.nextTick()", callback => void process.nextTick(callback)],
      ["fs.readFile()", (callback, fail) => readFile(import.meta.path, error => (error ? fail(error) : callback()))],
      ["dns.lookup()", (callback, fail) => lookup("localhost", error => (error ? fail(error) : callback()))],
      [
        "stream 'data'",
        (callback, fail) => {
          const stream = createReadStream(import.meta.path);
          onTestFinished(() => void stream.destroy());
          stream.once("error", fail);
          stream.once("data", () => {
            stream.destroy();
            callback();
          });
        },
      ],
      [
        "socket 'data'",
        (callback, fail) => {
          const server = Bun.listen({
            hostname: "127.0.0.1",
            port: 0,
            socket: { open: socket => void socket.end("data"), data() {} },
          });
          onTestFinished(() => void server.stop(true));
          const socket = createConnection(server.port, "127.0.0.1");
          onTestFinished(() => void socket.destroy());
          socket.once("error", fail);
          socket.once("data", () => {
            socket.destroy();
            callback();
          });
        },
      ],
      [
        "child process exit",
        (callback, fail) => {
          // onExit can run inside Bun.spawn() for a child that is gone by then. This one waits for its stdin to end.
          const child = Bun.spawn({
            cmd: [bunExe(), "-e", "await Bun.stdin.text()"],
            env: bunEnv,
            stdio: ["pipe", "ignore", "ignore"],
            onExit: (_, exitCode, signalCode, error) =>
              exitCode === 0 ? callback() : fail(error ?? new Error(`the child ended with ${exitCode ?? signalCode}`)),
          });
          child.stdin.end();
        },
      ],
      [
        "Bun.serve() fetch",
        (callback, fail) => {
          const server = Bun.serve({
            port: 0,
            fetch() {
              callback();
              return new Response();
            },
          });
          onTestFinished(() => void server.stop(true));
          fetch(server.url)
            .then(response => response.arrayBuffer())
            .catch(fail);
        },
      ],
      ["ReadableStream pull()", pullOfStream(1, false)],
      ["ReadableStream (in a store) pull()", pullOfStream(1, true)],
      ["ReadableStream (highWaterMark 3) third pull()", pullOfStream(3, false)],
      ["ReadableStream (highWaterMark 3, in a store) third pull()", pullOfStream(3, true)],
      ["ReadableStream (highWaterMark 0) pull()", pullOfStream(0, false)],
      ["ReadableStream (highWaterMark 0, in a store) pull()", pullOfStream(0, true)],
      [
        "EventSource 'message'",
        (callback, fail) => {
          // The response stays open after the event, so the EventSource has no reason to connect again.
          const server = Bun.serve({
            port: 0,
            fetch: () =>
              new Response(
                new ReadableStream({
                  start: controller => controller.enqueue(new TextEncoder().encode("data: event\n\n")),
                }),
                { headers: { "content-type": "text/event-stream" } },
              ),
          });
          onTestFinished(() => void server.stop(true));
          const source = new EventSource(server.url);
          onTestFinished(() => source.close());
          source.onerror = () => fail(new Error("the EventSource lost its connection"));
          source.onmessage = () => {
            source.close();
            callback();
          };
        },
      ],
    ];

    test.each(callbackKinds)("inherits nothing in a %s callback that its task started", async (_, start) => {
      // Not the priority.
      const order: string[] = [];
      const raced = Promise.withResolvers<unknown>();
      await scheduler.postTask(() => start(() => raced.resolve(race(order)), raced.reject), { priority: "background" });
      await raced.promise;
      expect(order).toEqual(["continuation", "task"]);

      // And not the signal.
      const controller = new TaskController();
      const continued = Promise.withResolvers<string>();
      await scheduler.postTask(
        () =>
          start(() => {
            controller.abort();
            continued.resolve(
              scheduler.yield().then(
                () => "resolved",
                () => "rejected",
              ),
            );
          }, continued.reject),
        { signal: controller.signal },
      );
      expect(await continued.promise).toBe("resolved");
    });

    test.each(callbackKinds)(
      "inherits nothing after an await in a %s callback that its task started",
      async (_, start) => {
        const controller = new TaskController({ priority: "background" });
        const order: string[] = [];
        const afterAnAwait = async () => {
          await null;
          const task = post(order, "task");
          const continuation = scheduler.yield().then(
            () => void order.push("continuation"),
            () => void order.push("rejected continuation"),
          );
          // Not the signal: this rejects a continuation that has the signal of the task.
          controller.abort();
          await Promise.all([task, continuation]);
        };
        const continued = Promise.withResolvers<void>();
        await scheduler.postTask(() => start(() => continued.resolve(afterAnAwait()), continued.reject), {
          signal: controller.signal,
        });
        await continued.promise;
        // And not the priority: a background continuation runs behind the user-visible task.
        expect(order).toEqual(["continuation", "task"]);
      },
    );

    test("in a function that AsyncLocalStorage.bind() made in a task, inherits from the task while its callback runs, and nothing later", async () => {
      const storage = new AsyncLocalStorage<string>();
      const controller = new TaskController({ priority: "background" });
      // Queues a user-visible task and a continuation. The task aborts the signal, which rejects a continuation that has it.
      const inherited = () => {
        const order: string[] = [];
        const task = scheduler.postTask(() => {
          order.push("task");
          controller.abort();
        });
        const continuation = scheduler.yield().then(
          () => void order.push("continuation"),
          () => void order.push("rejected continuation"),
        );
        return Promise.all([task, continuation]).then(() => ({ store: storage.getStore(), order }));
      };
      let bound!: typeof inherited;
      const inItsTask = await scheduler.postTask(
        () =>
          storage.run("store", () => {
            bound = AsyncLocalStorage.bind(inherited);
            return bound();
          }),
        { signal: controller.signal },
      );
      // The test goes on in a promise callback, outside of the task.
      const later = await bound();
      expect({ inItsTask, later }).toEqual({
        // The callback of the task was running: the continuation is a background one, and has the signal.
        inItsTask: { store: "store", order: ["task", "rejected continuation"] },
        // The function still has its store. The continuation is user-visible, and the aborted signal does not reject it.
        later: { store: "store", order: ["continuation", "task"] },
      });
    });

    // A ReadableStream calls pull() in the async context that it kept when it was made, or in the one of its caller
    // where it kept none. Both are without the state of a task, as the context of a bound function is.
    test.each<[string, boolean]>([
      ["that kept no async context", false],
      ["that was made in a store", true],
    ])(
      "in pull() of a ReadableStream %s, inherits from the task whose callback reads the stream, and nothing after an await",
      async (_, inStore) => {
        const storage = new AsyncLocalStorage<string>();
        const controller = new TaskController({ priority: "background" });
        const outcome = (continuation: Promise<unknown>) =>
          continuation.then(
            () => "resolved",
            () => "rejected",
          );
        const make = () =>
          new ReadableStream<{ store: string | undefined; inTheRead: string; afterAnAwait: string }>(
            {
              async pull(streamController) {
                const inTheRead = outcome(scheduler.yield());
                await null;
                const afterAnAwait = outcome(scheduler.yield());
                // This rejects a continuation that has the signal of the task.
                controller.abort();
                streamController.enqueue({
                  store: storage.getStore(),
                  inTheRead: await inTheRead,
                  afterAnAwait: await afterAnAwait,
                });
              },
            },
            { highWaterMark: 0 },
          );
        const stream = inStore ? storage.run("store", make) : make();
        const chunk = Promise.withResolvers<unknown>();
        // The stream has started by the time the task runs, so read() calls pull() before it returns.
        await scheduler.postTask(
          () =>
            void stream
              .getReader()
              .read()
              .then(({ value }) => chunk.resolve(value), chunk.reject),
          { signal: controller.signal },
        );
        expect(await chunk.promise).toEqual({
          store: inStore ? "store" : undefined,
          // The callback of the task was running: the continuation has the signal of the task.
          inTheRead: "rejected",
          // pull() went on in a promise callback: the continuation has no signal.
          afterAnAwait: "resolved",
        });
      },
    );

    test("a Bun.serve() that a task started keeps answering requests that await yield() after the signal of the task has aborted", async () => {
      const controller = new TaskController({ priority: "background" });
      using server = await scheduler.postTask(
        () =>
          Bun.serve({
            port: 0,
            async fetch(request) {
              const body = await request.text();
              await scheduler.yield();
              return new Response(`answer to ${body}`);
            },
            error: error => new Response(`${error.name}: ${error.message}`, { status: 500 }),
          }),
        { signal: controller.signal },
      );
      const answer = async (body: string) => {
        const response = await fetch(server.url, { method: "POST", body });
        return { status: response.status, text: await response.text() };
      };
      const before = await answer("the first request");
      controller.abort();
      const after = await answer("the second request");
      expect({ before, after }).toEqual({
        before: { status: 200, text: "answer to the first request" },
        after: { status: 200, text: "answer to the second request" },
      });
    });

    test("follows the priority of the TaskSignal of its task", async () => {
      const order: string[] = [];
      const controller = new TaskController();
      await scheduler.postTask(
        async () => {
          order.push("y0");
          const tasks = [post(order, "uv1"), post(order, "uv2")];
          await scheduler.yield();
          order.push("y1");
          await scheduler.yield();
          order.push("y2");
          controller.setPriority("background");
          await scheduler.yield();
          order.push("y3");
          await scheduler.yield();
          order.push("y4");
          await Promise.all(tasks);
        },
        { signal: controller.signal },
      );
      expect(order.join()).toBe("y0,y1,y2,uv1,uv2,y3,y4");
    });

    test("setPriority() moves a continuation that is queued", async () => {
      const order: string[] = [];
      const controller = new TaskController();
      await scheduler.postTask(
        async () => {
          const task = post(order, "user-visible task");
          // Queued at user-visible, ahead of the task, and moved behind it while it waits.
          const continuation = scheduler.yield();
          controller.setPriority("background");
          await continuation;
          order.push("continuation");
          await task;
        },
        { signal: controller.signal },
      );
      expect(order).toEqual(["user-visible task", "continuation"]);
    });

    test("takes its priority from the priority option of its task, and its abort from the signal", async () => {
      const order: string[] = [];
      const controller = new TaskController({ priority: "user-blocking" });
      const reason = new Error("stop the task");
      const rejectedWith = await scheduler.postTask(
        async () => {
          const task = post(order, "user-visible task");
          await scheduler.yield();
          order.push("background continuation");
          await task;
          controller.abort(reason);
          return reasonOf(scheduler.yield());
        },
        { priority: "background", signal: controller.signal },
      );
      expect(order).toEqual(["user-visible task", "background continuation"]);
      expect(rejectedWith).toBe(reason);
    });

    const controllers: [string, () => AbortController][] = [
      ["an AbortController", () => new AbortController()],
      ["a TaskController", () => new TaskController()],
    ];

    test.each(controllers)("rejects at once when the signal of its task is aborted: %s", async (_, create) => {
      const controller = create();
      const reason = new Error("stop");
      let status: string | undefined;
      let rejection: Promise<unknown> | undefined;
      const task = scheduler.postTask(
        () => {
          controller.abort(reason);
          const continuation = scheduler.yield();
          status = Bun.peek.status(continuation);
          rejection = reasonOf(continuation);
        },
        { signal: controller.signal },
      );
      // The callback was still running, so the abort rejects the task as well.
      expect(await reasonOf(task)).toBe(reason);
      expect(status).toBe("rejected");
      expect(await rejection).toBe(reason);
    });

    test.each(controllers)("an abort rejects a continuation that waits in the queue: %s", async (_, create) => {
      const controller = create();
      const reason = new Error("stop");
      const result = await scheduler.postTask(
        async () => {
          // The callback returns at its first await. From then on an abort does not reject the task.
          await scheduler.yield();
          const before = liveEntries();
          const waiting = scheduler.yield();
          const whileWaiting = reasonOf(waiting);
          const queued = liveEntries() - before;
          controller.abort(reason);
          const left = liveEntries() - before;
          const status = Bun.peek.status(waiting);
          // And from then on yield() finds the signal aborted.
          const afterwards = reasonOf(scheduler.yield());
          return { queued, left, status, reasons: [await whileWaiting, await afterwards] };
        },
        { signal: controller.signal },
      );
      expect(result).toMatchObject({ queued: 1, left: 0, status: "rejected" });
      for (const rejectedWith of result.reasons) expect(rejectedWith).toBe(reason);
    });

    test("a store that the callback enters does not hide the task from yield()", async () => {
      const storage = new AsyncLocalStorage<string>();
      const order: string[] = [];
      const store = await scheduler.postTask(
        () =>
          storage.run("entered by the callback", async () => {
            await race(order);
            return storage.getStore();
          }),
        { priority: "background" },
      );
      expect(store).toBe("entered by the callback");
      expect(order).toEqual(["task", "continuation"]);
    });
  });

  describe("TaskController and TaskSignal", () => {
    test("the signal of a TaskController is a TaskSignal with the priority the controller was made with", () => {
      const controller = new TaskController();
      const signal = signalOf(controller);
      expect(controller).toBeInstanceOf(TaskController);
      expect(controller).toBeInstanceOf(AbortController);
      expect(signal).toBeInstanceOf(TaskSignal);
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal).toBeInstanceOf(EventTarget);
      expect(Object.getPrototypeOf(signal)).toBe(TaskSignal.prototype);
      expect(controller.signal).toBe(signal);
      expect([signal.priority, signal.aborted, signal.onprioritychange]).toEqual(["user-visible", false, null]);

      expect(priorities.map(priority => signalOf(new TaskController({ priority })).priority)).toEqual([...priorities]);
      for (const init of [undefined, null, {}, { priority: undefined }] as any[]) {
        expect(signalOf(new TaskController(init)).priority).toBe("user-visible");
      }
      // A priority is converted to a string first.
      const converted = new TaskController({ priority: { toString: () => "background" } as any });
      expect(signalOf(converted).priority).toBe("background");
      class Mine extends TaskController {}
      expect(signalOf(new Mine({ priority: "user-blocking" })).priority).toBe("user-blocking");
      for (const init of [{ priority: "high" }, { priority: null }, { priority: 1 }, 1, "background"] as any[]) {
        expect(() => new TaskController(init)).toThrow(TypeError);
      }

      // The priority is read-only.
      expect(() => ((signal as any).priority = "background")).toThrow(TypeError);
      expect(signal.priority).toBe("user-visible");
      // A signal that no TaskController and no TaskSignal.any() made is not a TaskSignal.
      for (const plain of [new AbortController().signal, AbortSignal.abort(), AbortSignal.any([signal])]) {
        expect(plain).not.toBeInstanceOf(TaskSignal);
      }
    });

    test("the signal is still a TaskSignal after a garbage collection", () => {
      const controllers = Array.from({ length: 50 }, () => new TaskController({ priority: "background" }));
      Bun.gc(true);
      expect(
        controllers.map(controller => controller.signal instanceof TaskSignal && signalOf(controller).priority),
      ).toEqual(controllers.map(() => "background"));
    });

    test("setPriority() changes the priority and fires prioritychange at the signal", () => {
      const controller = new TaskController();
      const signal = signalOf(controller);
      const seen: unknown[] = [];
      signal.addEventListener("prioritychange", function (this: unknown, event: Event) {
        seen.push({
          type: event.type,
          isEvent: event instanceof TaskPriorityChangeEvent && event instanceof Event,
          target: event.target === signal && event.currentTarget === signal && this === signal,
          previousPriority: (event as TaskPriorityChangeEvent).previousPriority,
          priority: signal.priority,
          bubbles: event.bubbles,
          cancelable: event.cancelable,
          // Browsers say true.
          isTrusted: event.isTrusted,
        });
      });
      // The priority it has already: nothing happens.
      expect(controller.setPriority("user-visible")).toBeUndefined();
      expect(seen).toEqual([]);

      expect(controller.setPriority("background")).toBeUndefined();
      expect(signal.priority).toBe("background");
      controller.setPriority("user-blocking");
      const event = { type: "prioritychange", isEvent: true, target: true, bubbles: false, cancelable: false };
      expect(seen).toEqual([
        { ...event, previousPriority: "user-visible", priority: "background", isTrusted: false },
        { ...event, previousPriority: "background", priority: "user-blocking", isTrusted: false },
      ]);

      // A signal that is aborted still has a priority to change.
      controller.abort();
      controller.setPriority("user-visible");
      expect([signal.priority, seen.length]).toEqual(["user-visible", 3]);

      expect(() => (controller as any).setPriority()).toThrow(TypeError);
      expect(() => controller.setPriority("high" as any)).toThrow(TypeError);
      expect(() => controller.setPriority(undefined as any)).toThrow(TypeError);
      for (const receiver of [new AbortController(), {}] as any[]) {
        expect(() => controller.setPriority.call(receiver, "background")).toThrow(TypeError);
      }
      expect([signal.priority, seen.length]).toEqual(["user-visible", 3]);
    });

    test("setPriority() throws a NotAllowedError while its signal dispatches prioritychange", () => {
      const controller = new TaskController();
      const other = new TaskController();
      const dependent = TaskSignal.any([], { priority: signalOf(controller) });
      const thrown: any[] = [];
      const listener = () => {
        // Also for the priority it has by now: this check comes first.
        for (const priority of ["user-blocking", "background"] as const) {
          thrown.push(thrownBy(() => controller.setPriority(priority)));
        }
        // Another controller is free to change.
        other.setPriority("background");
      };
      controller.signal.addEventListener("prioritychange", listener);
      // The signal is still dispatching while the signals that follow it have their events.
      dependent.addEventListener("prioritychange", listener);
      controller.setPriority("background");

      expect(thrown.map(error => [error instanceof DOMException, error.name])).toEqual(
        Array(4).fill([true, "NotAllowedError"]),
      );
      expect([signalOf(controller).priority, dependent.priority, signalOf(other).priority]).toEqual([
        "background",
        "background",
        "background",
      ]);

      // Once the events are over it can change again.
      controller.signal.removeEventListener("prioritychange", listener);
      dependent.removeEventListener("prioritychange", listener);
      controller.setPriority("user-blocking");
      expect([signalOf(controller).priority, dependent.priority]).toEqual(["user-blocking", "user-blocking"]);
    });

    test("onprioritychange is an event handler", () => {
      const controller = new TaskController();
      const signal = signalOf(controller);
      const calls: unknown[] = [];
      expect(signal.onprioritychange).toBeNull();
      expect(Object.hasOwn(signal, "onprioritychange")).toBe(false);

      signal.addEventListener("prioritychange", () => calls.push("listener 1"));
      const first = () => calls.push("first handler");
      signal.onprioritychange = first;
      expect(signal.onprioritychange).toBe(first);
      signal.addEventListener("prioritychange", () => calls.push("listener 2"));
      // A new handler takes the place that the old one has among the listeners.
      signal.onprioritychange = function (this: unknown, event) {
        calls.push(["second handler", this === signal, (event as TaskPriorityChangeEvent).previousPriority]);
      };
      controller.setPriority("background");
      expect(calls).toEqual(["listener 1", ["second handler", true, "user-visible"], "listener 2"]);

      calls.length = 0;
      signal.onprioritychange = null;
      expect(signal.onprioritychange).toBeNull();
      controller.setPriority("user-visible");
      expect(calls).toEqual(["listener 1", "listener 2"]);
      // A value that is not an object is null.
      (signal as any).onprioritychange = 1;
      expect(signal.onprioritychange).toBeNull();

      const priority = Object.getOwnPropertyDescriptor(TaskSignal.prototype, "priority")!.get!;
      const { get, set } = Object.getOwnPropertyDescriptor(TaskSignal.prototype, "onprioritychange")!;
      expect([priority.call(signal), get!.call(signal)]).toEqual(["user-visible", null]);
      // An AbortSignal is not a TaskSignal, and the prototype of one does not make it one.
      for (const plain of [
        new AbortController().signal,
        Object.setPrototypeOf(AbortSignal.abort(), TaskSignal.prototype),
        {},
      ]) {
        expect(() => priority.call(plain)).toThrow(TypeError);
        expect(() => get!.call(plain)).toThrow(TypeError);
        expect(() => set!.call(plain, null)).toThrow(TypeError);
      }
    });
  });

  describe("TaskSignal.any()", () => {
    test("returns a TaskSignal that aborts with any of the signals", () => {
      const first = new AbortController();
      const second = new TaskController();
      const signal = TaskSignal.any([first.signal, second.signal]);
      expect(signal).toBeInstanceOf(TaskSignal);
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(Object.prototype.toString.call(signal)).toBe("[object TaskSignal]");
      expect([signal.priority, signal.aborted]).toEqual(["user-visible", false]);

      const events: unknown[] = [];
      signal.addEventListener("abort", event => events.push(event.target === signal));
      const reason = new Error("from the second");
      second.abort(reason);
      first.abort(new Error("from the first, too late"));
      expect([signal.aborted, events]).toEqual([true, [true]]);
      expect(signal.reason).toBe(reason);

      // Aborted from the start when one of the signals is. Any iterable of signals will do.
      const aborted = TaskSignal.any(
        new Set([new AbortController().signal, second.signal]) as unknown as AbortSignal[],
        {
          priority: "background",
        },
      );
      expect([aborted.aborted, aborted.priority]).toEqual([true, "background"]);
      expect(aborted.reason).toBe(reason);
      expect(TaskSignal.any([]).aborted).toBe(false);
      expect(TaskSignal.any([])).not.toBe(TaskSignal.any([]));
    });

    test("takes a fixed priority, or follows the priority of a TaskSignal", () => {
      expect(priorities.map(priority => TaskSignal.any([], { priority }).priority)).toEqual([...priorities]);
      for (const init of [undefined, null, {}, { priority: undefined }] as any[]) {
        expect(TaskSignal.any([], init).priority).toBe("user-visible");
      }

      const controller = new TaskController({ priority: "user-blocking" });
      const source = signalOf(controller);
      const first = TaskSignal.any([], { priority: source });
      const second = TaskSignal.any([new AbortController().signal], { priority: source });
      // It follows the signal of the controller too, and not the signal it was given.
      const third = TaskSignal.any([], { priority: first });
      const fixed = TaskSignal.any([], { priority: "user-blocking" });
      const followsFixed = TaskSignal.any([], { priority: fixed });
      const all = { source, first, second, third, fixed, followsFixed };
      expect(Object.values(all).map(signal => signal.priority)).toEqual(Array(6).fill("user-blocking"));

      const events: string[] = [];
      // The listeners are added in another order than the signals were made in.
      for (const [name, signal] of Object.entries(all).reverse()) {
        signal.addEventListener("prioritychange", event => {
          const { previousPriority } = event as TaskPriorityChangeEvent;
          events.push(`${name}: ${previousPriority} to ${signal.priority}, at the signal: ${event.target === signal}`);
        });
      }
      const seenBySource: string[] = [];
      source.addEventListener("prioritychange", () =>
        seenBySource.push(first.priority, second.priority, third.priority),
      );
      controller.setPriority("background");
      // The source first, then the signals that follow it in the order they were made.
      expect(events).toEqual([
        "source: user-blocking to background, at the signal: true",
        "first: user-blocking to background, at the signal: true",
        "second: user-blocking to background, at the signal: true",
        "third: user-blocking to background, at the signal: true",
      ]);
      // A signal that follows changes when it has its own event, after the event of the source.
      expect(seenBySource).toEqual(["user-blocking", "user-blocking", "user-blocking"]);
      expect(Object.values(all).map(signal => signal.priority)).toEqual([
        "background",
        "background",
        "background",
        "background",
        "user-blocking",
        "user-blocking",
      ]);
    });

    test("a signal that starts to follow during prioritychange has the new priority and gets no event", () => {
      const controller = new TaskController();
      const early = TaskSignal.any([], { priority: signalOf(controller) });
      const events: string[] = [];
      const late: TaskSignal[] = [];
      const follow = () => {
        const signal = TaskSignal.any([], { priority: signalOf(controller) });
        signal.addEventListener("prioritychange", () => events.push("late"));
        late.push(signal);
      };
      // One starts during the event of the source, and one during the event of a signal that follows it.
      controller.signal.addEventListener("prioritychange", follow);
      early.addEventListener("prioritychange", follow);
      controller.setPriority("background");
      expect([late.map(signal => signal.priority), events]).toEqual([["background", "background"], []]);

      // They get the next one.
      controller.signal.removeEventListener("prioritychange", follow);
      early.removeEventListener("prioritychange", follow);
      controller.setPriority("user-blocking");
      expect([late.map(signal => signal.priority), events]).toEqual([
        ["user-blocking", "user-blocking"],
        ["late", "late"],
      ]);
    });

    test("setPriority() goes on to the signals that follow when the listeners of its signal have run, and to no later one", () => {
      const controller = new TaskController({ priority: "user-blocking" });
      const source = signalOf(controller);
      const events: string[] = [];
      const follow = (name: string, priority: TaskSignal) => {
        const signal = TaskSignal.any([], { priority });
        signal.addEventListener("prioritychange", event => {
          const { previousPriority } = event as TaskPriorityChangeEvent;
          events.push(`${name}: ${previousPriority} to ${signal.priority}`);
        });
        return signal;
      };
      const first = follow("first", source);
      const second = follow("second", source);
      const made: Record<string, TaskSignal> = {};
      // While the listeners of the signal of the controller run, no signal that follows has changed yet.
      const duringSource = () => {
        made.inSourceFromSource = follow("in source, from source", source);
        made.inSourceFromSecond = follow("in source, from second", second);
      };
      // While the listeners of `first` run, `second` is still to come.
      const duringFirst = () => {
        made.inFirstFromSource = follow("in first, from source", source);
        made.inFirstFromFirst = follow("in first, from first", first);
        made.inFirstFromSecond = follow("in first, from second", second);
      };
      source.addEventListener("prioritychange", duringSource, { once: true });
      first.addEventListener("prioritychange", duringFirst, { once: true });
      const prioritiesOfMade = () =>
        Object.fromEntries(Object.entries(made).map(([name, signal]) => [name, signal.priority]));

      controller.setPriority("background");
      // One that has the new priority gets no event. One that was made in time with the old priority gets its event.
      expect(events.splice(0)).toEqual([
        "first: user-blocking to background",
        "second: user-blocking to background",
        "in source, from second: user-blocking to background",
      ]);
      // One that a listener of a following signal made from a signal that was still to come has the old priority.
      expect(prioritiesOfMade()).toEqual({
        inSourceFromSource: "background",
        inSourceFromSecond: "background",
        inFirstFromSource: "background",
        inFirstFromFirst: "background",
        inFirstFromSecond: "user-blocking",
      });

      // A change to the priority that it kept is no change for it.
      controller.setPriority("user-blocking");
      expect(events.splice(0)).toEqual([
        "first: background to user-blocking",
        "second: background to user-blocking",
        "in source, from source: background to user-blocking",
        "in source, from second: background to user-blocking",
        "in first, from source: background to user-blocking",
        "in first, from first: background to user-blocking",
      ]);
      expect(Object.values(prioritiesOfMade())).toEqual(Array(5).fill("user-blocking"));
    });

    test("a signal made during prioritychange from a signal whose event is still to come ranks its tasks by the old priority until the next change", async () => {
      const controller = new TaskController({ priority: "user-blocking" });
      const source = signalOf(controller);
      const first = TaskSignal.any([], { priority: source });
      const second = TaskSignal.any([], { priority: source });
      let late!: TaskSignal;
      const events: string[] = [];
      first.addEventListener(
        "prioritychange",
        () => {
          late = TaskSignal.any([], { priority: second });
          late.addEventListener("prioritychange", event =>
            events.push(`${(event as TaskPriorityChangeEvent).previousPriority} to ${late.priority}`),
          );
        },
        { once: true },
      );
      controller.setPriority("background");
      expect([source.priority, second.priority, late.priority, events]).toEqual([
        "background",
        "background",
        "user-blocking",
        [],
      ]);

      // Its tasks go ahead of a user-visible task. Those of the controller and of the signal it was made from wait.
      const order: string[] = [];
      await Promise.all([
        post(order, "source", { signal: source }),
        post(order, "second", { signal: second }),
        post(order, "user-visible"),
        post(order, "late", { signal: late }),
      ]);
      expect(order).toEqual(["late", "user-visible", "source", "second"]);

      // The next change reaches it, and a task of it that is queued: the event has the priority it kept.
      order.length = 0;
      const tasks = [post(order, "late", { signal: late }), post(order, "user-visible")];
      controller.setPriority("user-visible");
      expect([late.priority, events]).toEqual(["user-visible", ["user-blocking to user-visible"]]);
      controller.setPriority("background");
      await Promise.all(tasks);
      expect(order).toEqual(["user-visible", "late"]);
    });

    test("setPriority() lets go of the collected signals that followed it, also of those made during prioritychange", async () => {
      const controller = new TaskController();
      // Made while the signal dispatches, and never referred to again.
      controller.signal.addEventListener(
        "prioritychange",
        () => void TaskSignal.any([], { priority: signalOf(controller) }),
      );
      const weakRefs = () => (Bun.gc(true), heapStats().objectTypeCounts.WeakRef ?? 0);
      const before = weakRefs();
      for (let round = 0; round < 10; round++) {
        for (let i = 0; i < 30; i++) controller.setPriority(priorities[(round * 30 + i) % 3]);
        // A WeakRef keeps its target until the job ends.
        await loopTurn();
        Bun.gc(true);
      }
      controller.setPriority(signalOf(controller).priority === "background" ? "user-visible" : "background");
      // One WeakRef for each of the 300 changes stays when the collected ones are not taken out.
      expect(weakRefs() - before).toBeLessThan(100);
    });

    test("a signal that follows can be collected after its prioritychange event, while its controller is not", async () => {
      const controllers = Array.from({ length: 50 }, () => new TaskController());
      const followers = controllers.map(
        controller => new WeakRef(TaskSignal.any([], { priority: signalOf(controller) })),
      );
      for (const controller of controllers) controller.setPriority("background");
      // Each one is the last signal that its controller fired an event at.
      expect(followers.map(follower => follower.deref()?.priority)).toEqual(Array(50).fill("background"));
      // A WeakRef keeps its target until the job ends.
      await loopTurn();
      Bun.gc(true);
      expect(followers.filter(follower => follower.deref() !== undefined).length).toBeLessThan(10);
      // The controllers outlive the collection, or it would prove nothing: what one keeps alive goes with it.
      for (const controller of controllers) controller.setPriority("user-blocking");
      expect(controllers.map(controller => signalOf(controller).priority)).toEqual(Array(50).fill("user-blocking"));
    });

    test("a prioritychange listener does not keep a signal that follows from being collected, and then it is not called", async () => {
      const controller = new TaskController();
      const called = { held: 0, notHeld: 0 };
      const held = (() => {
        // Nothing refers to these but their own listeners.
        for (let i = 0; i < 50; i++) {
          TaskSignal.any([], { priority: signalOf(controller) }).addEventListener(
            "prioritychange",
            () => void called.notHeld++,
          );
        }
        return Array.from({ length: 10 }, () => {
          const signal = TaskSignal.any([], { priority: signalOf(controller) });
          signal.addEventListener("prioritychange", () => void called.held++);
          return signal;
        });
      })();
      // A WeakRef keeps its target until the job ends.
      await loopTurn();
      Bun.gc(true);
      controller.setPriority("background");
      expect({ held: called.held, notHeld: called.notHeld < 10 }).toEqual({ held: 10, notHeld: true });
      // The ones that the test holds outlive the collection, or their count would prove nothing.
      expect(held.map(signal => signal.priority)).toEqual(Array(10).fill("background"));
    });

    test("a signal whose TaskController was collected keeps its priority, and TaskSignal.any() and postTask() take it", async () => {
      const sources: WeakRef<TaskSignal>[] = [];
      const followers = Array.from({ length: 50 }, (_, i) => {
        const source = signalOf(new TaskController({ priority: priorities[i % 3] }));
        sources.push(new WeakRef(source));
        return TaskSignal.any([], { priority: source });
      });
      const expected = followers.map((_, i) => priorities[i % 3]);
      // A WeakRef keeps its target until the job ends.
      await loopTurn();
      Bun.gc(true);
      expect(sources.filter(source => source.deref() !== undefined).length).toBeLessThan(10);

      expect(followers.map(follower => follower.priority)).toEqual(expected);
      // The priority is fixed from then on, also for a signal that is made to follow one of them.
      expect(followers.map(follower => TaskSignal.any([], { priority: follower }).priority)).toEqual(expected);
      const order: number[] = [];
      await Promise.all(followers.map((signal, i) => scheduler.postTask(() => void order.push(i), { signal })));
      expect(order).toEqual([...followers.keys()].sort((a, b) => (b % 3) - (a % 3) || a - b));
    });

    test("the abort of the signal it follows for its priority does not abort it", () => {
      const priority = new TaskController({ priority: "background" });
      const abort = new AbortController();
      const signal = TaskSignal.any([abort.signal], { priority: signalOf(priority) });
      priority.abort();
      expect([signal.aborted, signal.priority]).toEqual([false, "background"]);
      // It goes on following the priority of a signal that is aborted.
      priority.setPriority("user-blocking");
      expect(signal.priority).toBe("user-blocking");
      abort.abort();
      expect(signal.aborted).toBe(true);

      // One signal can be both.
      const both = new TaskController({ priority: "background" });
      const follower = TaskSignal.any([both.signal], { priority: signalOf(both) });
      both.setPriority("user-blocking");
      both.abort();
      expect([follower.priority, follower.aborted]).toEqual(["user-blocking", true]);
      expect(follower.reason).toBe(both.signal.reason);
    });

    test("queued tasks follow the priority of the signal that their signal follows", async () => {
      const controller = new TaskController();
      const follower = TaskSignal.any([], { priority: signalOf(controller) });
      const fixed = TaskSignal.any([controller.signal], { priority: "user-visible" });
      const order: string[] = [];
      const tasks = [
        post(order, "follower 0", { signal: follower }),
        post(order, "fixed 1", { signal: fixed }),
        post(order, "user-visible 2"),
        post(order, "follower 3", { signal: follower }),
      ];
      controller.setPriority("background");
      await Promise.all(tasks);
      expect(order).toEqual(["fixed 1", "user-visible 2", "follower 0", "follower 3"]);

      // The fixed one still aborts with the controller, and the follower does not.
      const aborted = reasonOf(post(order, "aborted", { signal: fixed }));
      const kept = post(order, "kept", { signal: follower });
      controller.abort();
      expect(await aborted).toBe(controller.signal.reason);
      await kept;
      expect(order.slice(4)).toEqual(["kept"]);
    });

    test("setPriority() moves a queued continuation whose signal nothing but the queue refers to, after a collection", async () => {
      const controller = new TaskController({ priority: "background" });
      let continuation!: Promise<void>;
      // The task leaves its continuation in the queue and attaches nothing to it. From then on only the queue
      // refers to the signal that ranks the continuation.
      await scheduler.postTask(() => void (continuation = scheduler.yield()), {
        signal: TaskSignal.any([], { priority: signalOf(controller) }),
      });
      // A continuation of the test is user-visible: it goes ahead of the one that waits at "background".
      await scheduler.yield();
      Bun.gc(true);
      controller.setPriority("user-blocking");
      const order: string[] = [];
      await Promise.all([
        scheduler.yield().then(() => order.push("continuation of the test")),
        continuation.then(() => order.push("continuation of the task")),
      ]);
      expect(order).toEqual(["continuation of the task", "continuation of the test"]);
    });

    test("throws a TypeError for arguments that are not signals or priorities", () => {
      const signal = new AbortController().signal;
      for (const call of [
        () => (TaskSignal.any as any)(),
        () => TaskSignal.any(1 as any),
        () => TaskSignal.any(signal as any),
        () => TaskSignal.any([{}] as any),
        () => TaskSignal.any([signal, null] as any),
        () => TaskSignal.any([], 1 as any),
        () => TaskSignal.any([], { priority: "high" as any }),
        () => TaskSignal.any([], { priority: null as any }),
        // A signal that is no TaskSignal is no priority either.
        () => TaskSignal.any([], { priority: signal as any }),
        () => TaskSignal.any([], { priority: {} as any }),
      ]) {
        expect(call).toThrow(TypeError);
      }
    });
  });

  describe("TaskPriorityChangeEvent", () => {
    test("is an Event with the previous priority", () => {
      const event = new TaskPriorityChangeEvent("prioritychange", { previousPriority: "user-blocking" });
      expect(event).toBeInstanceOf(Event);
      expect([event.type, event.previousPriority, event.bubbles, event.cancelable, event.isTrusted]).toEqual([
        "prioritychange",
        "user-blocking",
        false,
        false,
        false,
      ]);
      const custom = new TaskPriorityChangeEvent("custom", {
        previousPriority: "background",
        bubbles: true,
        cancelable: true,
      });
      expect([custom.type, custom.previousPriority, custom.bubbles, custom.cancelable]).toEqual([
        "custom",
        "background",
        true,
        true,
      ]);
      // The type and the priority are converted to strings.
      const converted = new TaskPriorityChangeEvent(5 as any, {
        previousPriority: { toString: () => "user-visible" } as any,
      });
      expect([converted.type, converted.previousPriority]).toEqual(["5", "user-visible"]);
      class Mine extends TaskPriorityChangeEvent {}
      expect(new Mine("mine", { previousPriority: "background" }).previousPriority).toBe("background");

      // A program can dispatch one. That changes no priority.
      const signal = signalOf(new TaskController());
      const received: unknown[] = [];
      signal.onprioritychange = dispatched => void received.push(dispatched);
      expect(signal.dispatchEvent(event)).toBe(true);
      expect(received).toHaveLength(1);
      expect(received[0]).toBe(event);
      expect([event.target === signal, signal.priority]).toEqual([true, "user-visible"]);

      const previousPriority = Object.getOwnPropertyDescriptor(TaskPriorityChangeEvent.prototype, "previousPriority")!;
      expect(previousPriority.get!.call(event)).toBe("user-blocking");
      for (const other of [new Event("prioritychange"), {}]) {
        expect(() => previousPriority.get!.call(other)).toThrow(TypeError);
      }
    });

    test("requires a type and a previous priority", () => {
      const Constructor = TaskPriorityChangeEvent as any;
      for (const args of [
        [],
        ["prioritychange"],
        ["prioritychange", undefined],
        ["prioritychange", null],
        ["prioritychange", {}],
        ["prioritychange", 1],
        ["prioritychange", "background"],
      ]) {
        expect(() => new Constructor(...args)).toThrow(TypeError);
      }
      for (const previousPriority of ["high", "Background", null, 1, undefined]) {
        expect(() => new Constructor("prioritychange", { previousPriority })).toThrow(TypeError);
      }
    });
  });

  describe("a TaskSignal is an AbortSignal", () => {
    test("abort listeners, AbortSignal.any(), Request and the APIs of Node.js take it", async () => {
      const controller = new TaskController();
      const { signal } = controller;
      const events: string[] = [];
      signal.onabort = event => events.push(`onabort, at the signal: ${event.target === signal}`);
      signal.addEventListener("abort", () => events.push("listener"));
      const derived = AbortSignal.any([signal]);
      const dependent = TaskSignal.any([signal]);
      const request = new Request("http://localhost/", { signal });
      const sleeping = reasonOf(sleep(3_600_000, undefined, { signal }));
      const waiting = reasonOf(once(new EventTarget(), "never", { signal }));
      expect(() => signal.throwIfAborted()).not.toThrow();

      const reason = new Error("stop");
      expect(controller.abort(reason)).toBeUndefined();
      expect(events).toEqual(["onabort, at the signal: true", "listener"]);
      for (const aborted of [signal, derived, dependent, request.signal]) {
        expect(aborted.aborted).toBe(true);
        expect(aborted.reason).toBe(reason);
      }
      expect(thrownBy(() => signal.throwIfAborted())).toBe(reason);
      expect(derived).not.toBeInstanceOf(TaskSignal);
      // Aborting does not change what the signal is.
      expect(signal).toBeInstanceOf(TaskSignal);
      expect(signalOf(controller).priority).toBe("user-visible");
      for (const error of [await sleeping, await waiting]) {
        expect(error).toMatchObject({ name: "AbortError", code: "ABORT_ERR" });
        expect(error.cause).toBe(reason);
      }
    });

    // A Request holds the native signal, and the priority of a TaskSignal is on its JS object. Where nothing else
    // holds that object, request.signal can be a plain AbortSignal after a collection. This asserts what is true of
    // both, and not which of the two request.signal is.
    test("after a collection request.signal still aborts with the TaskController, and a task with the signal of the controller keeps its priority", async () => {
      const controller = new TaskController({ priority: "background" });
      const requests = Array.from(
        { length: 20 },
        () =>
          new Request("http://localhost/", {
            signal: TaskSignal.any([controller.signal], { priority: signalOf(controller) }),
          }),
      );
      // A WeakRef keeps its target until the job ends.
      await loopTurn();
      Bun.gc(true);

      // The signal of the controller has its priority as before, and its tasks still follow setPriority().
      const order: string[] = [];
      await Promise.all([post(order, "background", { signal: controller.signal }), post(order, "user-visible")]);
      const queued = [post(order, "user-visible"), post(order, "user-blocking", { signal: controller.signal })];
      controller.setPriority("user-blocking");
      await Promise.all(queued);
      expect(order).toEqual(["user-visible", "background", "user-blocking", "user-visible"]);
      // It is the priority for TaskSignal.any() too, which takes request.signal as the signal that aborts.
      const ranked = requests.map(request => TaskSignal.any([request.signal], { priority: signalOf(controller) }));
      expect(ranked.map(signal => signal.priority)).toEqual(Array(20).fill("user-blocking"));

      const listener = jest.fn();
      for (const request of requests) request.signal.addEventListener("abort", listener);
      expect(requests.map(request => request.signal.aborted)).toEqual(Array(20).fill(false));
      const reason = new Error("stop");
      controller.abort(reason);
      expect(requests.map(request => [request.signal.aborted, request.signal.reason === reason])).toEqual(
        Array(20).fill([true, true]),
      );
      expect(listener).toHaveBeenCalledTimes(20);
      expect(ranked.map(signal => signal.reason === reason)).toEqual(Array(20).fill(true));
    });
  });

  describe("arguments", () => {
    let calls = 0;
    const callback = () => void calls++;

    test.each<[string, () => Promise<unknown>]>([
      ["no callback", () => (scheduler as any).postTask()],
      ["undefined for the callback", () => scheduler.postTask(undefined as any, {})],
      ["null for the callback", () => scheduler.postTask(null as any)],
      ["a number for the callback", () => scheduler.postTask(5 as any)],
      ["an object with a call() method for the callback", () => scheduler.postTask({ call() {} } as any)],
      ["a number for the options", () => scheduler.postTask(callback, 5 as any)],
      ["a string for the options", () => scheduler.postTask(callback, "background" as any)],
      ["true for the options", () => scheduler.postTask(callback, true as any)],
      ["a priority that does not exist", () => scheduler.postTask(callback, { priority: "high" as any })],
      ["a priority in another case", () => scheduler.postTask(callback, { priority: "Background" as any })],
      ["an empty priority", () => scheduler.postTask(callback, { priority: "" as any })],
      ["null for the priority", () => scheduler.postTask(callback, { priority: null as any })],
      ["a number for the priority", () => scheduler.postTask(callback, { priority: 1 as any })],
      ["a delay of -1", () => scheduler.postTask(callback, { delay: -1 })],
      ["a delay of NaN", () => scheduler.postTask(callback, { delay: NaN })],
      ["a delay of Infinity", () => scheduler.postTask(callback, { delay: Infinity })],
      ["a delay of -Infinity", () => scheduler.postTask(callback, { delay: -Infinity })],
      ["a delay of 2 ** 53", () => scheduler.postTask(callback, { delay: 2 ** 53 })],
      ["a delay of 2 ** 64", () => scheduler.postTask(callback, { delay: 2 ** 64 })],
      ["a string that is no number for the delay", () => scheduler.postTask(callback, { delay: "soon" as any })],
      ["an object for the delay", () => scheduler.postTask(callback, { delay: {} as any })],
      ["a BigInt for the delay", () => scheduler.postTask(callback, { delay: 1n as any })],
      ["null for the signal", () => scheduler.postTask(callback, { signal: null as any })],
      ["a number for the signal", () => scheduler.postTask(callback, { signal: 5 as any })],
      ["a string for the signal", () => scheduler.postTask(callback, { signal: "signal" as any })],
      ["an empty object for the signal", () => scheduler.postTask(callback, { signal: {} as any })],
      ["a function for the signal", () => scheduler.postTask(callback, { signal: (() => {}) as any })],
      [
        "an AbortController for the signal",
        () => scheduler.postTask(callback, { signal: new AbortController() as any }),
      ],
      ["postTask() on another object", () => scheduler.postTask.call({} as any, callback)],
      [
        "postTask() on an object with the prototype of the scheduler",
        () => Scheduler.prototype.postTask.call(Object.create(Scheduler.prototype), callback),
      ],
      ["postTask() without a receiver", () => scheduler.postTask.call(undefined as any, callback)],
      ["yield() without a receiver", () => scheduler.yield.call(undefined as any)],
      ["yield() on a number", () => scheduler.yield.call(1 as any)],
      ["yield() on Scheduler.prototype", () => Scheduler.prototype.yield.call(Scheduler.prototype)],
    ])("postTask() and yield() reject and do not throw: %s", async (_, call) => {
      const callsBefore = calls;
      const promise = call();
      expect(promise).toBeInstanceOf(Promise);
      expect(Bun.peek.status(promise)).toBe("rejected");
      expect(await reasonOf(promise)).toBeInstanceOf(TypeError);
      // And nothing is queued.
      expect(liveEntries()).toBe(baseline);
      await queueDrained();
      expect(calls - callsBefore).toBe(0);
    });

    test("postTask() looks at the callback first, and then reads delay, priority and signal once each", async () => {
      const callsBefore = calls;
      const read: string[] = [];
      const options = {
        get signal() {
          read.push("signal");
          return undefined;
        },
        get priority() {
          read.push("priority");
          return undefined;
        },
        get delay() {
          read.push("delay");
          return undefined;
        },
      };
      expect(await reasonOf(scheduler.postTask(5 as any, options))).toBeInstanceOf(TypeError);
      // A receiver that is not the scheduler is found before that.
      expect(await reasonOf(scheduler.postTask.call({} as any, callback, options))).toBeInstanceOf(TypeError);
      expect(read).toEqual([]);

      const task = scheduler.postTask(() => "ran", options);
      // Before postTask() returns.
      expect(read).toEqual(["delay", "priority", "signal"]);
      expect(await task).toBe("ran");
      expect(read).toEqual(["delay", "priority", "signal"]);

      // Each member is converted when it is read: a delay that cannot be one ends it there.
      read.length = 0;
      const invalid = {
        get signal() {
          read.push("signal");
          return undefined;
        },
        get priority() {
          read.push("priority");
          return undefined;
        },
        get delay() {
          read.push("delay");
          return -1;
        },
      };
      expect(await reasonOf(scheduler.postTask(callback, invalid))).toBeInstanceOf(TypeError);
      expect(read).toEqual(["delay"]);

      // What a getter throws is the reason.
      const error = new Error("thrown by a getter");
      const throws = {
        get priority(): Priority {
          throw error;
        },
      };
      expect(await reasonOf(scheduler.postTask(callback, throws))).toBe(error);
      await queueDrained();
      expect(calls - callsBefore).toBe(0);
    });

    test("postTask() converts its options the way the interface says", async () => {
      const order: string[] = [];
      await Promise.all([
        post(order, "0.9", { delay: 0.9 }),
        post(order, "-0.5", { delay: -0.5 }),
        post(order, "null", { delay: null as any }),
        post(order, "'0'", { delay: "0" as any }),
        post(order, "false", { delay: false as any }),
        post(order, "an object with valueOf()", { delay: { valueOf: () => 0.5 } as any }),
        post(order, "undefined", { delay: undefined, priority: undefined, signal: undefined }),
      ]);
      // Each of them is a delay of 0, so the tasks run in the order they were posted.
      expect(order).toEqual(["0.9", "-0.5", "null", "'0'", "false", "an object with valueOf()", "undefined"]);

      // A priority is converted to a string, and the options can be any object. A function is one.
      order.length = 0;
      await Promise.all([
        post(order, "an object with toString()", { priority: { toString: () => "background" } as any }),
        post(order, "a function", Object.assign(() => {}, { priority: "user-blocking" }) as any),
        post(order, "no options"),
      ]);
      expect(order).toEqual(["a function", "no options", "an object with toString()"]);
    });
  });

  describe("the event loop", () => {
    test("a continuation runs after the timers that are already due", async () => {
      // Browsers run the three continuations before the second timer.
      const order: string[] = [];
      const timers = [
        new Promise<void>((resolve, reject) =>
          setTimeout(async () => {
            order.push("timer 1");
            try {
              for (let i = 1; i <= 3; i++) {
                await scheduler.yield();
                order.push(`continuation ${i}`);
              }
              resolve();
            } catch (error) {
              reject(error);
            }
          }, 0),
        ),
        new Promise<void>(resolve => setTimeout(() => resolve(void order.push("timer 2")), 0)),
        new Promise<void>(resolve => setTimeout(() => resolve(void order.push("timer 3")), 0)),
      ];
      // A timer without a delay is due after 1 ms. All three are due when the event loop has its turn.
      spin(5);
      await Promise.all(timers);
      expect(order).toEqual(["timer 1", "timer 2", "timer 3", "continuation 1", "continuation 2", "continuation 3"]);
    });

    test("with nothing else in the queue, one continuation runs per turn of the event loop", async () => {
      // After this the scheduler has nothing left to run in the current turn.
      await scheduler.postTask(() => {});
      const order: string[] = [];
      let turning = true;
      const everyTurn = () => {
        order.push("immediate");
        if (turning) setImmediate(everyTurn);
      };
      setImmediate(everyTurn);
      for (let i = 0; i < 3; i++) {
        await scheduler.yield();
        order.push("continuation");
      }
      turning = false;
      expect(order).toEqual(["immediate", "continuation", "immediate", "continuation", "immediate", "continuation"]);
      // The immediate that is still set runs before the test ends.
      await loopTurn();
    });
  });
});

describe.concurrent("scheduler in a process of its own", () => {
  const names = ["scheduler", "Scheduler", "TaskController", "TaskSignal", "TaskPriorityChangeEvent"];

  // A test that runs out of time stops waiting for its process. Nothing kills that process for a concurrent test.
  const children = new Set<{ kill(): void }>();
  afterAll(() => {
    for (const child of children) child.kill();
  });

  async function run(source: string, env: Record<string, string> = {}) {
    await using proc = Bun.spawn({
      cmd: [bunExe(), "-e", source],
      env: { ...bunEnv, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    children.add(proc);
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    return { stdout, stderr, exitCode };
  }

  test("reading the property descriptors of the globals loads nothing", async () => {
    const { stdout, stderr, exitCode } = await run(`
        const { internalModulesCompiledFromSource, internalModulesLoadedFromBytecode } = require("bun:internal-for-testing");
        const loaded = () => internalModulesCompiledFromSource() + internalModulesLoadedFromBytecode();
        const names = ${JSON.stringify(names)};
        // The first descriptor that is read makes the other lazy properties of the global object. That is not counted.
        Object.getOwnPropertyDescriptor(globalThis, "scheduler");
        const before = loaded();
        const shape = names.map(name => {
          const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
          return [name in globalThis, Object.hasOwn(globalThis, name), descriptor.configurable, descriptor.enumerable].join();
        });
        const ownKeys = Reflect.ownKeys(globalThis);
        const keys = names.filter(name => ownKeys.includes(name));
        const byDescriptors = loaded() - before;
        const isScheduler = scheduler instanceof Scheduler;
        console.log(JSON.stringify({ shape, keys, byDescriptors, byFirstUse: loaded() - before > 0, isScheduler }));
      `);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({
      shape: [
        "true,true,true,true",
        "true,true,true,false",
        "true,true,true,false",
        "true,true,true,false",
        "true,true,true,false",
      ],
      keys: names,
      byDescriptors: 0,
      byFirstUse: true,
      isScheduler: true,
    });
    expect(exitCode).toBe(0);
  });

  // What native code keeps with a callback: a timer goes through the one function of AsyncContextFrame.cpp, a lookup of
  // node:dns through the other. Until a task has a state, both keep what they keep without `scheduler`: the object that
  // is the async context, in one wrapper. From then on they leave the state of a task out. The frames below it are
  // shared, and a frame above it is copied.
  test("a timer and a lookup keep the async context as it is until a task has a state, and without that state from then on", async () => {
    const { stdout, stderr, exitCode } = await run(`
        const { heapStats } = require("bun:jsc");
        const { AsyncLocalStorage } = require("node:async_hooks");
        const { lookup } = require("node:dns");
        const { current } = require("bun:internal-for-testing").exposedInternals["internal/async_context_frame"];
        const N = 200;
        const storage = new AsyncLocalStorage();
        const live = () => {
          Bun.gc(true);
          const { AsyncContextFrame = 0, Frame = 0, Object: objects = 0 } = heapStats().objectTypeCounts;
          return { wrappers: AsyncContextFrame, frames: Frame + objects };
        };
        const forEachTimer = made => (Math.abs(made - N) <= N / 10 ? "one for each" : Math.abs(made) <= N / 10 ? "none" : made);

        // What N timers that are set here keep, and the async context that a timer and a lookup that start here run in.
        async function measure(posted) {
          const head = current();
          const seen = () => {
            const frame = current();
            const context =
              frame === undefined ? "none" : frame === head ? "of the call" : frame === posted ? "of postTask()" : "another";
            return context + ", store " + storage.getStore();
          };
          const timers = [];
          const before = live();
          for (let i = 0; i < N; i++) timers.push(setTimeout(() => {}, 1e9));
          const after = live();
          for (const timer of timers) clearTimeout(timer);
          const [timer, lookedUp] = await Promise.all([
            new Promise(resolve => setTimeout(() => resolve(seen()), 0)),
            new Promise(resolve => lookup("localhost", () => resolve(seen()))),
          ]);
          return {
            wrappers: forEachTimer(after.wrappers - before.wrappers),
            copies: forEachTimer(after.frames - before.frames),
            timer,
            lookup: lookedUp,
          };
        }
        const inStore = callback => storage.run("kept", callback);
        const inTask = (callback, options) => {
          const posted = current();
          return scheduler.postTask(() => callback(posted), options);
        };
        const background = { priority: "background" };

        const untilATaskHasAState = {
          "without an async context": await measure(),
          "in a store": await inStore(() => measure()),
          // The module of scheduler loads here. A task without options has no state.
          "in a default task posted in a store": await inStore(() => inTask(measure)),
        };
        await scheduler.yield();
        await scheduler.postTask(() => {}, background);
        const fromThenOn = {
          "in a store": await inStore(() => measure()),
          "in a background task": await inTask(measure, background),
          "in a background task posted in a store": await inStore(() => inTask(measure, background)),
          "in a store entered in a background task": await inTask(() => inStore(() => measure()), background),
        };
        console.log(JSON.stringify({ untilATaskHasAState, fromThenOn }));
      `);
    const asItIs = {
      wrappers: "one for each",
      copies: "none",
      timer: "of the call, store kept",
      lookup: "of the call, store kept",
    };
    const nothing = {
      wrappers: "none",
      copies: "none",
      timer: "none, store undefined",
      lookup: "none, store undefined",
    };
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({
      untilATaskHasAState: {
        "without an async context": nothing,
        "in a store": asItIs,
        "in a default task posted in a store": asItIs,
      },
      fromThenOn: {
        "in a store": asItIs,
        "in a background task": nothing,
        "in a background task posted in a store": {
          wrappers: "one for each",
          copies: "none",
          timer: "of postTask(), store kept",
          lookup: "of postTask(), store kept",
        },
        "in a store entered in a background task": {
          wrappers: "one for each",
          copies: "one for each",
          timer: "another, store kept",
          lookup: "another, store kept",
        },
      },
    });
    expect(exitCode).toBe(0);
  });

  // AsyncLocalStorage.disable() masks the frame that is current. A timer and a lookup that started before it keep that
  // frame, so they lose the store, as in Node.js and as a promise callback does. In a task that has a state they keep
  // another object: the frame below the state, or a copy of the frames above it. The mask is not on that object, and
  // they still read the store.
  test("disable() of a store does not reach a timer and a lookup that a task with a state started before it", async () => {
    const { stdout, stderr, exitCode } = await run(`
        const { AsyncLocalStorage } = require("node:async_hooks");
        const { lookup } = require("node:dns");

        // A timer, a lookup and a promise callback start in the store, and the store is disabled in the same synchronous run.
        const disabledAfterTheStart = storage => {
          const read = () => String(storage.getStore());
          const started = [
            new Promise(resolve => setTimeout(() => resolve(read()), 0)),
            new Promise(resolve => lookup("localhost", () => resolve(read()))),
            Promise.resolve().then(read),
          ];
          storage.disable();
          return Promise.all(started).then(([timer, lookedUp, promiseCallback]) => ({
            timer,
            lookup: lookedUp,
            promiseCallback,
          }));
        };
        const entered = () => {
          const storage = new AsyncLocalStorage();
          return storage.run("kept", () => disabledAfterTheStart(storage));
        };
        const postedIn = options => {
          const storage = new AsyncLocalStorage();
          return storage.run("kept", () => scheduler.postTask(() => disabledAfterTheStart(storage), options));
        };
        const background = { priority: "background" };

        console.log(
          JSON.stringify({
            "outside of a task": await entered(),
            "in a task without options": await scheduler.postTask(entered),
            "in a task without options that was posted in the store": await postedIn(),
            "in a background task": await scheduler.postTask(entered, background),
            "in a background task that was posted in the store": await postedIn(background),
            "in a task with a signal": await scheduler.postTask(entered, { signal: new AbortController().signal }),
            "outside of a task, after tasks that had a state": await entered(),
          }),
        );
      `);
    const lost = { timer: "undefined", lookup: "undefined", promiseCallback: "undefined" };
    const kept = { timer: "kept", lookup: "kept", promiseCallback: "undefined" };
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({
      "outside of a task": lost,
      "in a task without options": lost,
      "in a task without options that was posted in the store": lost,
      "in a background task": kept,
      "in a background task that was posted in the store": kept,
      "in a task with a signal": kept,
      "outside of a task, after tasks that had a state": lost,
    });
    expect(exitCode).toBe(0);
  });

  // The same for what the built-in modules keep in JavaScript: the callback of process.nextTick() and of
  // navigator.locks.request(), a snapshot and an AsyncResource. In a task that has a state they keep the async context
  // without that state, which is another object than the frame that disable() masks.
  test("disable() of a store does not reach a tick, a lock request, a snapshot and an AsyncResource that a task with a state made before it", async () => {
    const { stdout, stderr, exitCode } = await run(`
        const { AsyncLocalStorage, AsyncResource } = require("node:async_hooks");

        // All of them are made in the store, and the store is disabled in the same synchronous run.
        let locks = 0;
        const disabledAfterTheStart = storage => {
          const read = () => String(storage.getStore());
          const snapshot = AsyncLocalStorage.snapshot();
          const resource = new AsyncResource("made in the store");
          const started = [
            new Promise(resolve => process.nextTick(() => resolve(read()))),
            navigator.locks.request("lock " + ++locks, read),
            Promise.resolve().then(read),
          ];
          storage.disable();
          const made = { snapshot: snapshot(read), resource: resource.runInAsyncScope(read) };
          return Promise.all(started).then(([tick, lock, promiseCallback]) => ({
            tick,
            lock,
            ...made,
            promiseCallback,
          }));
        };
        const entered = () => {
          const storage = new AsyncLocalStorage();
          return storage.run("kept", () => disabledAfterTheStart(storage));
        };
        const postedIn = options => {
          const storage = new AsyncLocalStorage();
          return storage.run("kept", () => scheduler.postTask(() => disabledAfterTheStart(storage), options));
        };
        const background = { priority: "background" };

        console.log(
          JSON.stringify({
            "outside of a task": await entered(),
            "in a task without options": await scheduler.postTask(entered),
            "in a task without options that was posted in the store": await postedIn(),
            "in a background task": await scheduler.postTask(entered, background),
            "in a background task that was posted in the store": await postedIn(background),
            "in a task with a signal": await scheduler.postTask(entered, { signal: new AbortController().signal }),
            "outside of a task, after tasks that had a state": await entered(),
          }),
        );
      `);
    const all = (store: string) => ({ tick: store, lock: store, snapshot: store, resource: store });
    const lost = { ...all("undefined"), promiseCallback: "undefined" };
    const kept = { ...all("kept"), promiseCallback: "undefined" };
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({
      "outside of a task": lost,
      "in a task without options": lost,
      "in a task without options that was posted in the store": lost,
      "in a background task": kept,
      "in a background task that was posted in the store": kept,
      "in a task with a signal": kept,
      "outside of a task, after tasks that had a state": lost,
    });
    expect(exitCode).toBe(0);
  });

  // yield() finds the state of its task by the storage of the frame that holds it. The calls of the first loop find
  // only the frame of a store, and the optimizing compiler has the search compiled for what they saw when the last
  // task begins: in this child it runs on the thread of the calls. That task has a state, and yield() finds it.
  test("yield() finds the state of its task after hundreds of calls in tasks that have a store and no state", async () => {
    const { stdout, stderr, exitCode } = await run(
      `
        const { AsyncLocalStorage } = require("node:async_hooks");
        const store = new AsyncLocalStorage();
        // A background task hands each item to a default task, in a store of the item. Each default task yields.
        await scheduler.postTask(
          async () => {
            for (let item = 0; item < 300; item++) {
              await store.run(item, () => scheduler.postTask(async () => void (await scheduler.yield())));
            }
          },
          { priority: "background" },
        );

        const controller = new TaskController({ priority: "background" });
        const order = [];
        let afterAbort = "fulfilled";
        await scheduler
          .postTask(
            async () => {
              await null;
              const continued = scheduler.yield();
              const task = scheduler.postTask(() => void order.push("user-visible task"));
              await continued;
              order.push("continuation of the background task");
              await task;
              controller.abort(new Error("stop"));
              await scheduler.yield().then(undefined, error => void (afterAbort = "rejected: " + error.message));
            },
            { signal: controller.signal },
          )
          .catch(() => {});
        console.log(JSON.stringify({ order, afterAbort }));
      `,
      { BUN_JSC_useConcurrentJIT: "0" },
    );
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({
      order: ["user-visible task", "continuation of the background task"],
      afterAbort: "rejected: stop",
    });
    expect(exitCode).toBe(0);
  });

  test("the globals can be replaced and deleted", async () => {
    const { stdout, stderr, exitCode } = await run(`
        const out = {};
        const original = scheduler;
        scheduler = "replaced";
        out.replaced = [globalThis.scheduler, Object.getOwnPropertyDescriptor(globalThis, "scheduler")];
        // The object still works without its name.
        out.originalWorks = [await original.postTask(() => "task ran"), await original.yield().then(() => "continued")];
        out.deleted = [delete globalThis.scheduler, "scheduler" in globalThis, typeof scheduler];
        globalThis.scheduler = original;
        out.definedAgain = scheduler === original;

        const controller = new TaskController({ priority: "background" });
        globalThis.TaskController = class Mine {};
        globalThis.TaskPriorityChangeEvent = 1;
        const { enumerable } = Object.getOwnPropertyDescriptor(globalThis, "TaskController");
        out.replacedClasses = [TaskController.name, TaskPriorityChangeEvent, enumerable];
        // The classes do not look each other up by name.
        controller.signal.onprioritychange = event => void (out.event = [event.constructor.name, event.previousPriority]);
        controller.setPriority("user-blocking");
        out.deletedClasses = ${JSON.stringify(names.slice(1))}.map(name => delete globalThis[name] && !(name in globalThis));
        out.stillATaskSignal = [typeof TaskSignal, Object.prototype.toString.call(controller.signal), controller.signal.priority];
        console.log(JSON.stringify(out));
      `);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({
      replaced: ["replaced", { value: "replaced", writable: true, enumerable: true, configurable: true }],
      originalWorks: ["task ran", "continued"],
      deleted: [true, false, "undefined"],
      definedAgain: true,
      replacedClasses: ["Mine", 1, false],
      event: ["TaskPriorityChangeEvent", "background"],
      deletedClasses: [true, true, true, true],
      stillATaskSignal: ["undefined", "[object TaskSignal]", "user-blocking"],
    });
    expect(exitCode).toBe(0);
  });

  test("the globals can be replaced and deleted before anything has read them", async () => {
    const { stdout, stderr, exitCode } = await run(`
        const out = {};
        scheduler = "replaced";
        (0, eval)("var Scheduler = 'declared'");
        globalThis.TaskSignal = 1;
        out.written = [scheduler, Object.getOwnPropertyDescriptor(globalThis, "scheduler"), Scheduler, TaskSignal];
        out.deleted = [
          delete globalThis.TaskPriorityChangeEvent,
          typeof TaskPriorityChangeEvent,
          delete globalThis.scheduler,
          typeof scheduler,
          "scheduler" in globalThis,
        ];
        // The one that is left works, with the classes that have lost their names.
        const controller = new TaskController({ priority: "background" });
        out.left = [typeof TaskController, Object.prototype.toString.call(controller.signal), controller.signal.priority];
        console.log(JSON.stringify(out));
      `);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({
      written: ["replaced", { value: "replaced", writable: true, enumerable: true, configurable: true }, "declared", 1],
      deleted: [true, "undefined", true, "undefined", false],
      left: ["function", "[object TaskSignal]", "background"],
    });
    expect(exitCode).toBe(0);
  });

  // By WebIDL the setter of a [Replaceable] attribute takes the global object when it is called on undefined or null.
  // Here it defines nothing then: the rows in src/codegen/builtins/host/globals.builtins.ts declare no such definition.
  test("the setter of a global defines the name on the object that it is called on, and nothing without one", async () => {
    const { stdout, stderr, exitCode } = await run(`
        const out = {};
        const names = ${JSON.stringify(names)};
        const setters = Object.fromEntries(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name).set]));
        const shapeOf = (object, name) => {
          const descriptor = Object.getOwnPropertyDescriptor(object, name);
          if (!("value" in descriptor)) return "accessor";
          return [descriptor.value, descriptor.writable, descriptor.enumerable, descriptor.configurable].join();
        };

        out.withoutAnObject = names.map(name => {
          for (const receiver of [undefined, null, 1, "text", true, 1n, Symbol()]) setters[name].call(receiver, "stored");
          Reflect.set(globalThis, name, "stored", undefined);
          (() => {
            const set = setters[name];
            set("stored");
          })();
          return shapeOf(globalThis, name);
        });
        // A bare call hands the setter the scope that holds its callee, and no scope gets the name. Inside "with", a
        // name is looked up in the scopes as the code runs.
        out.inTheScopeOfTheCallee = new Function(
          "set",
          '(() => set("stored"))(); with ({}) return typeof scheduler;',
        )(setters.scheduler);
        out.onAnObject = names.map(name => {
          const target = {};
          setters[name].call(target, "stored");
          return [shapeOf(target, name), shapeOf(globalThis, name)];
        });
        // The engine hands a bare call whose callee is a property of the global object the global object itself, as
        // it does for "scheduler = x".
        globalThis.replaceTaskSignal = setters.TaskSignal;
        replaceTaskSignal("stored");
        out.calledThroughAGlobal = shapeOf(globalThis, "TaskSignal");
        out.onTheGlobalObject = names
          .filter(name => name !== "TaskSignal")
          .map(name => {
            setters[name].call(globalThis, "stored");
            return shapeOf(globalThis, name);
          });
        console.log(JSON.stringify(out));
      `);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({
      withoutAnObject: ["accessor", "accessor", "accessor", "accessor", "accessor"],
      inTheScopeOfTheCallee: "object",
      onAnObject: names.map(() => ["stored,true,true,true", "accessor"]),
      calledThroughAGlobal: "stored,true,false,true",
      onTheGlobalObject: [
        "stored,true,true,true",
        "stored,true,false,true",
        "stored,true,false,true",
        "stored,true,false,true",
      ],
    });
    expect(exitCode).toBe(0);
  });

  // The module of the classes loads when a program first reads one of the globals. A DOM library for tests has
  // its own classes of these names in place by then, and a fake clock may have replaced the timers.
  test("the classes do not depend on the globals that are there when they are first read", async () => {
    const { stdout, stderr, exitCode } = await run(`
        const real = { Event, EventTarget, DOMException, AbortController, AbortSignal };
        const never = () => {};
        Object.assign(globalThis, {
          Event: class Event {},
          EventTarget: class EventTarget {},
          DOMException: class DOMException {},
          AbortController: class AbortController {},
          AbortSignal: class AbortSignal {},
          setImmediate: never,
          setTimeout: never,
          queueMicrotask: never,
        });

        const { TaskController, TaskSignal, TaskPriorityChangeEvent } = globalThis;
        console.log(
          Object.getPrototypeOf(TaskController) === real.AbortController,
          Object.getPrototypeOf(TaskSignal) === real.AbortSignal,
          Object.getPrototypeOf(TaskPriorityChangeEvent) === real.Event,
        );
        const controller = new TaskController();
        const dependent = TaskSignal.any([controller.signal], { priority: controller.signal });
        console.log(controller.signal instanceof real.AbortSignal, dependent instanceof real.AbortSignal);
        dependent.onprioritychange = event => {
          console.log("prioritychange", event instanceof real.Event, event.previousPriority);
          try {
            controller.setPriority("user-blocking");
          } catch (error) {
            console.log(error instanceof real.DOMException, error.name);
          }
        };
        controller.setPriority("background");

        console.log(await scheduler.postTask(() => "task", { delay: 1 }));
        await scheduler.yield();
        const aborted = scheduler.postTask(() => "unreachable", { signal: dependent });
        controller.abort();
        console.log(await aborted.catch(error => "aborted " + (error instanceof real.DOMException) + " " + error.name));
      `);
    expect({ stdout, stderr }).toEqual({
      stdout: [
        "true true true",
        "true true",
        "prioritychange true user-visible",
        "true NotAllowedError",
        "task",
        "aborted true AbortError",
        "",
      ].join("\n"),
      stderr: "",
    });
    expect(exitCode).toBe(0);
  });

  // The module of the classes runs once, at the first read of one of the globals. A library may have put keys of
  // its own on Object.prototype by then, and a property descriptor is read with the keys that it inherits.
  test.each([
    "writable: true",
    "writable: false, configurable: false, enumerable: false, value: 1",
    "get() {}, set() {}",
  ])("the classes have the same members with { %s } on Object.prototype at the first read", async keys => {
    const { stdout, stderr, exitCode } = await run(`
        const keys = { ${keys} };
        Object.assign(Object.prototype, keys);
        const first = globalThis.scheduler;
        for (const key of Object.keys(keys)) delete Object.prototype[key];

        const shape = (target, name) =>
          Object.fromEntries(
            Object.entries(Object.getOwnPropertyDescriptor(target, name)).map(([key, value]) => [
              key,
              typeof value === "function" ? "function" : value,
            ]),
          );
        const controller = new TaskController({ priority: "background" });
        const priority = [controller.signal.priority];
        controller.signal.onprioritychange = event => priority.push(event.previousPriority);
        controller.setPriority("user-blocking");
        priority.push(controller.signal.priority);
        console.log(
          JSON.stringify({
            attributes: [
              shape(TaskSignal.prototype, "priority"),
              shape(TaskSignal.prototype, "onprioritychange"),
              shape(TaskPriorityChangeEvent.prototype, "previousPriority"),
            ],
            operations: [
              shape(Scheduler.prototype, "postTask"),
              shape(Scheduler.prototype, "yield"),
              shape(TaskController.prototype, "setPriority"),
              shape(TaskSignal, "any"),
            ],
            tags: [Scheduler, TaskController, TaskSignal, TaskPriorityChangeEvent].map(constructor =>
              shape(constructor.prototype, Symbol.toStringTag),
            ),
            priority,
            ran: await first.postTask(() => "task ran", { signal: TaskSignal.any([controller.signal]) }),
          }),
        );
      `);
    const attribute = { get: "function", enumerable: true, configurable: true };
    const operation = { value: "function", writable: true, enumerable: true, configurable: true };
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({
      attributes: [attribute, { ...attribute, set: "function" }, attribute],
      operations: [operation, operation, operation, operation],
      tags: ["Scheduler", "TaskController", "TaskSignal", "TaskPriorityChangeEvent"].map(value => ({
        value,
        writable: false,
        enumerable: false,
        configurable: true,
      })),
      priority: ["background", "background", "user-blocking"],
      ran: "task ran",
    });
    expect(exitCode).toBe(0);
  });

  // What makes a signal a TaskSignal, and which signal it follows, is kept where a program cannot reach it.
  test("methods stored over those of WeakMap.prototype and WeakRef.prototype after the classes are read change nothing", async () => {
    const { stdout, stderr, exitCode } = await run(`
        const controller = new TaskController({ priority: "background" });
        const follower = TaskSignal.any([], { priority: controller.signal });
        const out = { events: [] };
        follower.onprioritychange = event => out.events.push(event.previousPriority + " to " + follower.priority);

        // The classes are loaded. From here on every lookup in a WeakMap finds the state of a signal that is
        // user-blocking, and every WeakRef says that its target was collected.
        const calls = [];
        const forged = { priority: 2, dependent: false };
        for (const name of ["get", "set", "has", "delete"]) {
          WeakMap.prototype[name] = function () {
            calls.push("WeakMap.prototype." + name);
            return name === "get" ? forged : name === "set" ? this : true;
          };
        }
        WeakRef.prototype.deref = function () {
          calls.push("WeakRef.prototype.deref");
        };
        for (const name of ["WeakMap", "WeakRef"]) {
          globalThis[name] = function () {
            calls.push("new " + name);
          };
        }

        out.priorities = [controller.signal.priority, follower.priority];
        // One that starts to follow now, and one that follows a signal that follows.
        const late = TaskSignal.any([controller.signal], { priority: controller.signal });
        const second = TaskSignal.any([], { priority: follower });
        const handler = () => {};
        late.onprioritychange = handler;
        out.handler = late.onprioritychange === handler;
        const order = [];
        const tasks = [
          scheduler.postTask(() => order.push("follower"), { signal: follower }),
          scheduler.postTask(() => order.push("default")),
          scheduler.postTask(
            async () => {
              order.push("task");
              await scheduler.yield();
              order.push("continuation");
            },
            { signal: late },
          ),
          scheduler.postTask(() => order.push("plain signal"), { signal: new AbortController().signal }),
        ];
        controller.setPriority("user-blocking");
        out.followed = [controller.signal.priority, follower.priority, late.priority, second.priority];
        await Promise.all(tasks);
        out.order = order;

        // A controller that is made now. The seventeenth signal that follows it looks for collected ones among
        // the others.
        const other = new TaskController();
        const many = Array.from({ length: 20 }, () => TaskSignal.any([], { priority: other.signal }));
        other.setPriority("background");
        out.many = [...new Set(many.map(signal => signal.priority))];
        out.calls = calls;
        console.log(JSON.stringify(out));
      `);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({
      events: ["background to user-blocking"],
      priorities: ["background", "background"],
      handler: true,
      followed: ["user-blocking", "user-blocking", "user-blocking", "user-blocking"],
      // The tasks of the two signals that follow moved ahead with the controller.
      order: ["follower", "task", "continuation", "default", "plain signal"],
      many: ["background"],
      calls: [],
    });
    expect(exitCode).toBe(0);
  });

  // A state that a program hands out for every object makes none of them a TaskSignal, and is not the state of
  // a real one.
  test("a forged TaskSignal has no priority, whatever a replaced WeakMap.prototype.get answers", async () => {
    const { stdout, stderr, exitCode } = await run(`
        const controller = new TaskController({ priority: "background" });
        const real = controller.signal;
        // The classes are loaded. From here on every lookup in a WeakMap finds the state of a signal that is
        // user-blocking.
        const state = { priority: 2, dependent: false };
        WeakMap.prototype.get = () => state;
        WeakMap.prototype.has = () => true;

        const { get, set } = Object.getOwnPropertyDescriptor(TaskSignal.prototype, "onprioritychange");
        const outcome = call => {
          try {
            return "returned " + call();
          } catch (error) {
            return error.constructor.name + " " + error.code;
          }
        };
        const plain = Object.setPrototypeOf(new AbortController().signal, TaskSignal.prototype);
        const forged = [Object.create(TaskSignal.prototype), plain, new Proxy(real, {}), {}, 1];
        const out = {};
        out.forged = forged.map(object => [
          object instanceof TaskSignal,
          outcome(() => Reflect.get(TaskSignal.prototype, "priority", object)),
          outcome(() => get.call(object)),
          outcome(() => set.call(object, null)),
          outcome(() => TaskSignal.any([], { priority: object }).priority),
        ]);
        out.real = [outcome(() => real.priority), outcome(() => TaskSignal.any([], { priority: real }).priority)];
        // A task takes no priority from a signal that only has the prototype.
        const order = [];
        await Promise.all([
          scheduler.postTask(() => order.push("default")),
          scheduler.postTask(() => order.push("forged"), { signal: plain }),
          scheduler.postTask(() => order.push("real"), { signal: real }),
        ]);
        out.order = order;
        console.log(JSON.stringify(out));
      `);
    const notATaskSignal = "TypeError ERR_INVALID_THIS";
    // Anything that is no TaskSignal is read as a TaskPriority, and none of these is one.
    const notAPriority = "TypeError undefined";
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({
      // The first three are instances of TaskSignal by their prototype.
      forged: [true, true, true, false, false].map(isInstance => [
        isInstance,
        notATaskSignal,
        notATaskSignal,
        notATaskSignal,
        notAPriority,
      ]),
      real: ["returned background", "returned background"],
      order: ["default", "forged", "real"],
    });
    expect(exitCode).toBe(0);
  });

  // The classes read `aborted` with the getter that AbortSignal.prototype has when their module loads, and a
  // program can replace that getter first. What queues the task looks at the signal itself.
  test("a signal that is aborted already queues nothing, whatever a replaced `aborted` getter says", async () => {
    const { stdout, stderr, exitCode } = await run(`
        Object.defineProperty(AbortSignal.prototype, "aborted", { get: () => false });
        const { schedulerEntryLiveCount } = require("bun:internal-for-testing");
        const reason = new Error("gone");
        const outcome = promise =>
          promise.then(
            value => "fulfilled with " + value,
            error => "rejected with " + (error === reason ? "the reason" : error),
          );
        const out = { postTask: {}, yield: {}, ran: 0 };
        const callback = () => ++out.ran;

        const fired = new TaskController({ priority: "user-blocking" });
        fired.abort(reason);
        const signals = { AbortSignal: AbortSignal.abort(reason), TaskSignal: fired.signal };
        for (const [kind, signal] of Object.entries(signals)) {
          const tasks = [
            scheduler.postTask(callback, { signal }),
            scheduler.postTask(callback, { signal, priority: "background" }),
            scheduler.postTask(callback, { signal, delay: 1 }),
          ];
          out.postTask[kind] = {
            aborted: signal.aborted,
            status: tasks.map(task => Bun.peek.status(task)),
            queued: schedulerEntryLiveCount(),
            outcomes: await Promise.all(tasks.map(outcome)),
          };
        }

        const controllers = { AbortController: new AbortController(), TaskController: new TaskController() };
        for (const [kind, controller] of Object.entries(controllers)) {
          let inTask;
          const task = outcome(
            scheduler.postTask(
              () => {
                controller.abort(reason);
                const before = schedulerEntryLiveCount();
                const continuation = scheduler.yield();
                inTask = {
                  status: Bun.peek.status(continuation),
                  queued: schedulerEntryLiveCount() - before,
                  outcome: outcome(continuation),
                };
              },
              { signal: controller.signal },
            ),
          );
          // The callback was still running, so the abort rejects the task as well.
          out.yield[kind] = { task: await task, ...inTask, outcome: await inTask.outcome };
        }

        // A task that disposes its graph goes on in a context that has stopped. Nothing is queued there and the
        // promise stays pending, unless the signal has fired: that is looked at first.
        const graph = new Bun.ModuleGraph();
        const afterDispose = Promise.withResolvers();
        graph.run(() => {
          scheduler.postTask(() => {
            graph.dispose();
            const before = schedulerEntryLiveCount();
            const withoutSignal = scheduler.postTask(callback);
            const withSignal = Object.values(signals).map(signal => scheduler.postTask(callback, { signal }));
            for (const task of withSignal) task.catch(() => {});
            // Read here, not awaited: a promise that was left pending never settles.
            afterDispose.resolve({
              withoutSignal: Bun.peek.status(withoutSignal),
              withSignal: withSignal.map(task => Bun.peek.status(task)),
              reasons: withSignal.map(task => Bun.peek(task) === reason),
              queued: schedulerEntryLiveCount() - before,
            });
          });
        });
        out.afterDispose = await afterDispose.promise;

        // A background task is the last to run.
        await scheduler.postTask(() => {}, { priority: "background" });
        console.log(JSON.stringify(out));
      `);
    const rejected = "rejected with the reason";
    const posted = {
      aborted: false,
      status: ["rejected", "rejected", "rejected"],
      queued: 0,
      outcomes: [rejected, rejected, rejected],
    };
    const yielded = { task: rejected, status: "rejected", queued: 0, outcome: rejected };
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({
      postTask: { AbortSignal: posted, TaskSignal: posted },
      yield: { AbortController: yielded, TaskController: yielded },
      afterDispose: {
        withoutSignal: "pending",
        withSignal: ["rejected", "rejected"],
        reasons: [true, true],
        queued: 0,
      },
      ran: 0,
    });
    expect(exitCode).toBe(0);
  });

  test("only the promises it returns reject", async () => {
    expect(
      await run(`
          let unhandled = 0;
          process.on("unhandledRejection", () => unhandled++);
          const first = new TaskController();
          const second = new TaskController();
          const settled = await Promise.allSettled([
            scheduler.postTask(() => {}, { signal: first.signal }),
            scheduler.postTask(() => {}, { signal: first.signal, delay: 3_600_000 }),
            scheduler.postTask(() => { throw new Error("thrown"); }),
            scheduler.postTask(() => Promise.reject(new Error("rejected"))),
            scheduler.postTask(async () => { await scheduler.yield(); }, { signal: first.signal, priority: "user-blocking" }),
            scheduler.postTask(async () => {
              await null;
              const waiting = scheduler.yield();
              second.abort();
              await waiting.catch(() => {});
            }, { signal: second.signal, priority: "user-blocking" }),
            scheduler.postTask(() => first.abort(), { priority: "user-blocking" }),
            scheduler.postTask(1),
            scheduler.yield.call(1),
          ]);
          await scheduler.postTask(() => {}, { priority: "background" });
          await new Promise(resolve => setImmediate(resolve));
          console.log(settled.map(result => result.status[0]).join(""), unhandled);
        `),
    ).toEqual({ stdout: "rrrrfffrr 0\n", stderr: "", exitCode: 0 });
  });

  // A termination runs no `finally`: what setPriority() keeps for the time of its events must not outlast them.
  test("setPriority() works again after a timeout of node:vm ends it in a prioritychange listener", async () => {
    expect(
      await withVmTimeout(prelude =>
        run(`${prelude}
          const { heapStats } = require("bun:jsc");
          const controller = new TaskController();
          const followers = Array.from({ length: 4 }, () => TaskSignal.any([], { priority: controller.signal }));
          const priorities = () => [controller.signal, ...followers].map(signal => signal.priority).join();
          const change = priority => {
            try {
              controller.setPriority(priority);
              return priorities();
            } catch (error) {
              return error.name;
            }
          };
          let waits = true;
          followers[2].onprioritychange = () => void (waits && hang());
          withTimeout(() => controller.setPriority("background"));
          waits = false;
          // The change got as far as the third of the four signals that follow.
          console.log(priorities());

          // Signals that start to follow now are let go of once they are collected.
          const weakRefs = () => (Bun.gc(true), heapStats().objectTypeCounts.WeakRef ?? 0);
          const before = weakRefs();
          for (let round = 0; round < 10; round++) {
            for (let i = 0; i < 100; i++) TaskSignal.any([], { priority: controller.signal });
            // A WeakRef keeps its target until the job ends.
            await new Promise(resolve => setImmediate(resolve));
            Bun.gc(true);
          }
          const left = weakRefs() - before;
          console.log(left < 500 ? "let go" : left + " of 1000 WeakRefs are left");

          console.log(change("user-blocking"));
          // During an event it still throws.
          let during;
          followers[0].onprioritychange = () => void (during = change("background"));
          console.log(change("user-visible"), during);
        `),
      ),
    ).toEqual({
      stdout: [
        "ERR_SCRIPT_EXECUTION_TIMEOUT",
        "background,background,background,background,user-visible",
        "let go",
        "user-blocking,user-blocking,user-blocking,user-blocking,user-blocking",
        "user-visible,user-visible,user-visible,user-visible,user-visible NotAllowedError",
        "",
      ].join("\n"),
      stderr: "",
      exitCode: 0,
    });
  });

  // In the three tests below the abort steps end before every task of the signal was told. A task that was not
  // told does not run: the queue tells it at its turn, or the abort steps do when they go on. A task whose
  // callback is running ends rejected when the callback is done.
  test("a timeout of node:vm in an abort listener leaves the tasks of a signal that follows to be told later", async () => {
    const rejected = "rejected with the reason";
    expect(
      await withVmTimeout(prelude =>
        run(`${prelude}
          const { schedulerEntryLiveCount } = require("bun:internal-for-testing");
          const before = schedulerEntryLiveCount();
          const reason = new Error("stop");
          // A listener of the source runs before the signal that follows it tells its tasks.
          const followed = () => {
            const controller = new AbortController();
            controller.signal.addEventListener("abort", () => hang());
            return { controller, signal: TaskSignal.any([controller.signal]) };
          };
          const outcomes = {};
          const follow = (name, task) => {
            outcomes[name] = "pending";
            task.then(
              value => void (outcomes[name] = "fulfilled with " + value),
              error => void (outcomes[name] = error === reason ? "${rejected}" : "rejected with " + error),
            );
            return task;
          };
          let ran = 0;

          const waiting = followed();
          const tasks = [
            follow("queued", scheduler.postTask(() => void ran++, { signal: waiting.signal })),
            follow("background", scheduler.postTask(() => void ran++, { signal: waiting.signal, priority: "background" })),
            follow("delayed", scheduler.postTask(() => void ran++, { signal: waiting.signal, delay: 3_600_000 })),
          ];
          const statuses = () => tasks.map(task => Bun.peek.status(task));
          // The next listener of the source runs when the abort steps go on.
          waiting.controller.signal.addEventListener("abort", () => {
            console.log(JSON.stringify({ whenTheStepsGoOn: statuses() }));
          });
          // A timer that is due runs before the tasks of its turn of the event loop, so the queue comes to the
          // first task before the abort steps go on.
          setTimeout(() => {
            withTimeout(() => waiting.controller.abort(reason));
            console.log(JSON.stringify({ aborted: waiting.signal.aborted, whenAbortEnded: statuses() }));
          }, 0);
          const start = performance.now();
          while (performance.now() - start < 5);
          await scheduler.postTask(() => {}, { priority: "background" });

          // The callback of a task is running when the timeout comes.
          const running = followed();
          const task = follow(
            "running",
            scheduler.postTask(
              () => {
                withTimeout(() => running.controller.abort(reason));
                console.log(JSON.stringify({ aborted: running.signal.aborted, whileItRuns: Bun.peek.status(task) }));
                return "what the callback returned";
              },
              { signal: running.signal },
            ),
          );
          await scheduler.postTask(() => {}, { priority: "background" });
          await new Promise(resolve => setImmediate(resolve));
          console.log(JSON.stringify({ ...outcomes, ran, live: schedulerEntryLiveCount() - before }));
        `),
      ),
    ).toEqual({
      stdout: [
        "ERR_SCRIPT_EXECUTION_TIMEOUT",
        JSON.stringify({ aborted: true, whenAbortEnded: ["pending", "pending", "pending"] }),
        JSON.stringify({ whenTheStepsGoOn: ["rejected", "pending", "pending"] }),
        "ERR_SCRIPT_EXECUTION_TIMEOUT",
        JSON.stringify({ aborted: true, whileItRuns: "pending" }),
        JSON.stringify({
          queued: rejected,
          background: rejected,
          delayed: rejected,
          running: rejected,
          ran: 0,
          live: 0,
        }),
        "",
      ].join("\n"),
      stderr: "",
      exitCode: 0,
    });
  });

  test("an abort at the stack limit, where nothing can be called, rejects the tasks of the signal", async () => {
    const rejected = "rejected with the reason";
    const { stdout, stderr, exitCode } = await run(`
        const { schedulerEntryLiveCount } = require("bun:internal-for-testing");
        const before = schedulerEntryLiveCount();
        const reason = new Error("stop");
        // Calls abort() in the deepest frame that can call it. What abort() calls in turn has no room there.
        const abortAtTheStackLimit = controller => {
          const deep = () => {
            try {
              deep();
            } catch {
              controller.abort(reason);
            }
          };
          deep();
        };
        const outcomes = {};
        const follow = (name, task) => {
          outcomes[name] = "pending";
          task.then(
            value => void (outcomes[name] = "fulfilled with " + value),
            error => void (outcomes[name] = error === reason ? "${rejected}" : "rejected with " + error),
          );
          return task;
        };
        let ran = 0;

        const waiting = new AbortController();
        const queued = follow("queued", scheduler.postTask(() => void ran++, { signal: waiting.signal }));
        const delayed = follow(
          "delayed",
          scheduler.postTask(() => void ran++, { signal: waiting.signal, delay: 3_600_000 }),
        );
        abortAtTheStackLimit(waiting);
        // Nothing told the two tasks: they are still there.
        const untold = {
          aborted: waiting.signal.aborted,
          statuses: [Bun.peek.status(queued), Bun.peek.status(delayed)],
          live: schedulerEntryLiveCount() - before,
        };

        // The callback of a task is running when its signal aborts, and then returns or throws.
        const returns = new TaskController();
        const throws = new TaskController();
        const whileRunning = [];
        const returning = follow(
          "returns",
          scheduler.postTask(
            () => {
              abortAtTheStackLimit(returns);
              whileRunning.push(Bun.peek.status(returning));
              return "what the callback returned";
            },
            { signal: returns.signal },
          ),
        );
        const throwing = follow(
          "throws",
          scheduler.postTask(
            () => {
              abortAtTheStackLimit(throws);
              whileRunning.push(Bun.peek.status(throwing));
              throw new Error("what the callback threw");
            },
            { signal: throws.signal },
          ),
        );
        await scheduler.postTask(() => {}, { priority: "background" });
        await new Promise(resolve => setImmediate(resolve));
        console.log(JSON.stringify({ untold, whileRunning, outcomes, ran, live: schedulerEntryLiveCount() - before }));
      `);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({
      untold: { aborted: true, statuses: ["pending", "pending"], live: 2 },
      whileRunning: ["pending", "pending"],
      outcomes: { queued: rejected, delayed: rejected, returns: rejected, throws: rejected },
      ran: 0,
      live: 0,
    });
    expect(exitCode).toBe(0);
  });

  test("a timeout of node:vm that comes while abort() tells the tasks ends abort() there, and the tasks are told later", async () => {
    const { stdout, stderr, exitCode } = await run(`
        const vm = require("node:vm");
        const { schedulerEntryLiveCount } = require("bun:internal-for-testing");
        const before = schedulerEntryLiveCount();
        const reason = new Error("stop");
        let out;
        // abort() tells the tasks one after the other, and the timeout has to come during that. A run in which it
        // came before the signal fired is repeated with a longer timeout, and one in which every task was told
        // first with more tasks.
        for (let count = 2_000, timeout = 5, attempt = 1; ; attempt++) {
          const controller = new AbortController();
          let ran = 0;
          let rejected = 0;
          for (let i = 0; i < count; i++) {
            scheduler
              .postTask(() => void ran++, { signal: controller.signal, delay: 3_600_000 })
              .then(undefined, error => void (rejected += error === reason));
          }
          let returned = false;
          const abort = () => {
            controller.abort(reason);
            returned = true;
          };
          let code = "no error";
          try {
            vm.runInNewContext("abort()", { abort }, { timeout });
          } catch (error) {
            code = error.code;
          }
          const aborted = controller.signal.aborted;
          // Not told: the task whose call the timeout ended, and the tasks after it.
          const untold = schedulerEntryLiveCount() - before;
          if (!aborted) controller.abort(reason);
          await scheduler.postTask(() => {}, { priority: "background" });
          await new Promise(resolve => setImmediate(resolve));
          out = {
            code,
            cut: aborted && untold > 0,
            returned,
            ran,
            allRejected: rejected === count,
            live: schedulerEntryLiveCount() - before,
          };
          if (out.cut || attempt === 10) break;
          if (aborted) count = Math.min(count * 4, 128_000);
          else timeout *= 2;
        }
        console.log(JSON.stringify(out));
      `);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({
      code: "ERR_SCRIPT_EXECUTION_TIMEOUT",
      cut: true,
      // The statement after abort() did not run: the timeout ended the script as well.
      returned: false,
      ran: 0,
      allRejected: true,
      live: 0,
    });
    expect(exitCode).toBe(0);
  });
});

describe("scheduler: workers, realms, teardown and the event loop", () => {
  // GENERATION_BUDGET in src/jsc/webcore/scheduler.rs: after this many tasks the event loop has a turn. It has one
  // sooner when the tasks of a turn take longer than GENERATION_MS.
  const TASKS_PER_TURN = 128;

  beforeEach(async () => {
    // What a test that failed left in the queue has run by now.
    await queueDrained();
    await loopTurn();
  });

  // A test that runs out of time stops waiting for its process. Nothing kills that process for a concurrent test.
  const children = new Set<{ kill(): void }>();
  afterAll(() => {
    for (const child of children) child.kill();
  });

  async function run(args: string[], options: { cwd?: string; env?: Record<string, string> } = {}) {
    await using proc = Bun.spawn({
      cmd: [bunExe(), ...args],
      cwd: options.cwd,
      env: { ...bunEnv, ...options.env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    children.add(proc);
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    return { stdout, stderr, exitCode };
  }

  /** What a run of `bun test` printed, without its banner. */
  const printed = (stdout: string) => stdout.split("\n").filter(line => line !== "" && !line.startsWith("bun test v"));

  // What a thread, a test file or a run leaves in the queue when it ends. The first task never ends, and one of
  // its continuations is always queued ahead of every other task of the thread, so none of them runs.
  const leftBehind = `
    scheduler.postTask(async () => { for (;;) await scheduler.yield(); }, { priority: "user-blocking" });
    scheduler.postTask(stale("user-blocking task"), { priority: "user-blocking" });
    scheduler.postTask(stale("user-visible task"));
    scheduler.postTask(stale("background task"), { priority: "background" });
    scheduler.postTask(stale("task with a TaskSignal"), { signal: new TaskController({ priority: "user-blocking" }).signal });
    scheduler.postTask(stale("delayed task"), { delay: 1 });
    scheduler.postTask(stale("task with a long delay"), { delay: 3_600_000 });
    scheduler.yield().then(stale("continuation"));
  `;
  const LEFT_BEHIND = 8;
  // What the next file or run does with the queue. Its last task is due after the delayed task that was left
  // behind. A delayed task is the last of its priority whenever its delay ends, so the order does not depend on time.
  const ownOrder = `
    const order = [];
    const log = label => () => void order.push(label);
    await Promise.all([
      scheduler.postTask(log("background"), { priority: "background" }),
      scheduler.postTask(log("user-visible")),
      scheduler.postTask(log("user-blocking"), { priority: "user-blocking" }),
      scheduler.yield().then(log("continuation")),
      scheduler.postTask(log("delayed"), { priority: "background", delay: 20 }),
    ]);
  `;
  const OWN_ORDER = ["user-blocking", "continuation", "user-visible", "background", "delayed"];

  describe("in another thread or realm", () => {
    const workers = {
      "Worker": (source: string) => {
        const worker = new Worker(
          "data:text/javascript," + encodeURIComponent(`const report = value => postMessage(value);\n${source}`),
        );
        return {
          message: new Promise<unknown>((resolve, reject) => {
            worker.onmessage = event => resolve(event.data);
            worker.onerror = event => reject(new Error(event.message));
          }),
          exited: new Promise<void>(resolve => worker.addEventListener("close", () => resolve())),
          terminate: () => void worker.terminate(),
        };
      },
      "node:worker_threads Worker": (source: string) => {
        const worker = new NodeWorker(
          `const report = value => require("node:worker_threads").parentPort.postMessage(value);\n${source}`,
          { eval: true },
        );
        return {
          message: new Promise<unknown>((resolve, reject) => {
            worker.once("message", resolve);
            worker.once("error", reject);
          }),
          exited: new Promise<void>(resolve => worker.once("exit", () => resolve())),
          terminate: () => void worker.terminate(),
        };
      },
    };

    test.each(Object.keys(workers) as (keyof typeof workers)[])(
      "a %s has a scheduler and a queue of its own, and runs until its tasks are done",
      async kind => {
        const before = liveEntries();
        // The queue of this thread is busy meanwhile: one continuation of this task is always queued, and nothing
        // of a lower priority runs here.
        let flooding = true;
        onTestFinished(() => void (flooding = false));
        const flood = scheduler.postTask(
          async () => {
            while (flooding) await scheduler.yield();
          },
          { priority: "user-blocking" },
        );
        const held = jest.fn();
        const heldTask = scheduler.postTask(held, { priority: "background" });
        const worker = workers[kind](`
          const order = [];
          const log = label => () => void order.push(label);
          scheduler.postTask(log("background"), { priority: "background" });
          scheduler.postTask(log("user-visible"));
          scheduler.postTask(log("user-blocking"), { priority: "user-blocking" });
          scheduler.yield().then(log("continuation"));
          // Once the others have run, only the delay of this task keeps the thread running.
          scheduler.postTask(() => report({ order, isScheduler: scheduler instanceof Scheduler }), {
            priority: "background",
            delay: 2,
          });
        `);
        try {
          expect(await worker.message).toEqual({
            order: ["user-blocking", "continuation", "user-visible", "background"],
            isScheduler: true,
          });
          expect(held).not.toHaveBeenCalled();
          await worker.exited;
        } finally {
          flooding = false;
          worker.terminate();
          await Promise.all([flood, heldTask]);
        }
        expect(held).toHaveBeenCalledTimes(1);
        expect(liveEntries() - before).toBe(0);
      },
    );

    test("terminating a Worker drops the tasks it had queued", async () => {
      const before = liveEntries();
      await using worker = new NodeWorker(
        `
          const { parentPort } = require("node:worker_threads");
          const stale = label => () => parentPort.postMessage("a " + label + " ran");
          ${leftBehind}
          parentPort.postMessage("queued");
        `,
        { eval: true },
      );
      // A test that runs out of time never leaves this block, and the first task of the Worker never ends.
      onTestFinished(() => worker.terminate());
      const messages: unknown[] = [];
      await new Promise<void>((resolve, reject) => {
        worker.on("message", message => {
          messages.push(message);
          resolve();
        });
        worker.once("error", reject);
      });
      // The count is of the whole process. The continuation of the Worker's first task comes and goes.
      const alive = liveEntries() - before;
      await worker.terminate();
      expect({ messages, alive: alive >= LEFT_BEHIND - 1, left: liveEntries() - before }).toEqual({
        messages: ["queued"],
        alive: true,
        left: 0,
      });
    });

    test("the tasks of a ShadowRealm and of the realm that made it run in one order", async () => {
      const order: string[] = [];
      const log = (label: string) => void order.push(label);
      const realm = new ShadowRealm();
      // Only functions and primitives cross the boundary of a realm, so these return nothing.
      const postInRealm: (log: (label: string) => void, label: string, priority: string) => void = realm.evaluate(`
        (log, label, priority) => {
          scheduler.postTask(() => log(label), { priority });
        }
      `);
      const yieldInRealm: (log: (label: string) => void, label: string) => void = realm.evaluate(`
        (log, label) => {
          scheduler.yield().then(() => log(label));
        }
      `);
      const post = (label: string, priority: "user-blocking" | "user-visible" | "background") =>
        scheduler.postTask(() => log(label), { priority });

      post("1 background, here", "background");
      postInRealm(log, "2 background, realm", "background");
      postInRealm(log, "3 user-visible, realm", "user-visible");
      post("4 user-visible, here", "user-visible");
      post("5 user-blocking, here", "user-blocking");
      postInRealm(log, "6 user-blocking, realm", "user-blocking");
      yieldInRealm(log, "7 continuation, realm");
      scheduler.yield().then(() => log("8 continuation, here"));
      postInRealm(log, "9 background, realm", "background");
      await post("10 background, here", "background");

      expect(order).toEqual([
        "5 user-blocking, here",
        "6 user-blocking, realm",
        "7 continuation, realm",
        "8 continuation, here",
        "3 user-visible, realm",
        "4 user-visible, here",
        "1 background, here",
        "2 background, realm",
        "9 background, realm",
        "10 background, here",
      ]);
      expect(
        realm.evaluate("scheduler instanceof Scheduler && new TaskController().signal instanceof TaskSignal"),
      ).toBe(true);
    });
  });

  describe("fake timers", () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    test("a delayed task waits for the fake clock, and joins the queue when its delay ends", async () => {
      jest.useFakeTimers();
      const order: string[] = [];
      const log = (label: string) => () => void order.push(label);
      const delayed = scheduler.postTask(log("delayed"), { delay: 1000 });
      expect(jest.getTimerCount()).toBe(1);

      // A task without a delay and a continuation wait for no clock.
      await Promise.all([
        scheduler.postTask(log("task")),
        scheduler.postTask(log("delay: 0"), { delay: 0 }),
        scheduler.yield().then(log("continuation")),
      ]);
      jest.advanceTimersByTime(999);
      await scheduler.postTask(log("posted at 999"), { priority: "background" });
      expect(order).toEqual(["continuation", "task", "delay: 0", "posted at 999"]);
      expect(jest.getTimerCount()).toBe(1);

      const earlier = scheduler.postTask(log("posted before the delay ended"));
      jest.advanceTimersByTime(1);
      const later = scheduler.postTask(log("posted after the delay ended"));
      // The end of the delay queued the task. It runs in a task of its own.
      expect(jest.getTimerCount()).toBe(0);
      expect(order).toHaveLength(4);
      await Promise.all([delayed, earlier, later]);
      expect(order.slice(4)).toEqual(["posted before the delay ended", "delayed", "posted after the delay ended"]);
    });

    test("runAllTimers() ends every delay, the shortest first", async () => {
      jest.useFakeTimers();
      const order: number[] = [];
      const tasks = [3000, 1000, 2000].map(delay => scheduler.postTask(() => void order.push(delay), { delay }));
      expect(jest.getTimerCount()).toBe(3);
      jest.runAllTimers();
      expect(jest.getTimerCount()).toBe(0);
      expect(order).toEqual([]);
      await Promise.all(tasks);
      expect(order).toEqual([1000, 2000, 3000]);
    });

    test("a delay waits its time after runAllTimers() ended the largest delay there is", async () => {
      jest.useFakeTimers();
      const largest = scheduler.postTask(() => "ran", { delay: Number.MAX_SAFE_INTEGER });
      jest.runAllTimers();
      expect(await largest).toBe("ran");

      // The fake clock now reads more nanoseconds than 64 bits hold.
      const callback = jest.fn();
      const task = scheduler.postTask(callback, { delay: 50 });
      expect(jest.getTimerCount()).toBe(1);
      jest.advanceTimersByTime(49);
      expect(jest.getTimerCount()).toBe(1);
      jest.advanceTimersByTime(1);
      expect(jest.getTimerCount()).toBe(0);
      await task;
      expect(callback).toHaveBeenCalledTimes(1);
    });

    test("clearAllTimers() drops a delayed task and does not settle it", async () => {
      jest.useFakeTimers();
      const before = liveEntries();
      const callback = jest.fn();
      const dropped = scheduler.postTask(callback, { delay: 1000 });
      expect({ timers: jest.getTimerCount(), entries: liveEntries() - before }).toEqual({ timers: 1, entries: 1 });
      jest.clearAllTimers();
      expect({ timers: jest.getTimerCount(), entries: liveEntries() - before }).toEqual({ timers: 0, entries: 0 });

      jest.advanceTimersByTime(1000);
      await scheduler.postTask(() => {}, { priority: "background" });
      expect(callback).not.toHaveBeenCalled();
      expect(Bun.peek.status(dropped)).toBe("pending");
    });

    test("useRealTimers() drops a task that waits for the fake clock", async () => {
      jest.useFakeTimers();
      const before = liveEntries();
      const callback = jest.fn();
      const dropped = scheduler.postTask(callback, { delay: 1000 });
      expect(liveEntries() - before).toBe(1);
      jest.useRealTimers();
      expect(liveEntries() - before).toBe(0);

      await scheduler.postTask(() => {}, { priority: "background" });
      expect(callback).not.toHaveBeenCalled();
      expect(Bun.peek.status(dropped)).toBe("pending");
    });

    test("an abort during the delay takes the timer off the fake clock", async () => {
      jest.useFakeTimers();
      const before = liveEntries();
      const controller = new TaskController();
      const callback = jest.fn();
      const task = scheduler.postTask(callback, { signal: controller.signal, delay: 1000 });
      expect({ timers: jest.getTimerCount(), entries: liveEntries() - before }).toEqual({ timers: 1, entries: 1 });

      const reason = new Error("stop");
      controller.abort(reason);
      expect({ timers: jest.getTimerCount(), entries: liveEntries() - before }).toEqual({ timers: 0, entries: 0 });
      await expect(task).rejects.toBe(reason);
      jest.advanceTimersByTime(1000);
      await scheduler.postTask(() => {}, { priority: "background" });
      expect(callback).not.toHaveBeenCalled();
    });

    test("a delay is on the real clock while setTimeout() is not faked", async () => {
      jest.useFakeTimers({ toFake: ["setInterval"] });
      const task = scheduler.postTask(() => "ran", { delay: 1 });
      expect(jest.getTimerCount()).toBe(0);
      expect(await task).toBe("ran");
    });

    // Code for browsers may yield with scheduler.yield() where there is one, and with a timer elsewhere. Node.js has
    // no global scheduler, so in Jest and Vitest such a job waits for the fake clock. docs/test/dates-times.mdx names
    // two ways to have that in bun test. This is the first: a stub of the global.
    test('a job that looks for scheduler.yield() leaves the fake clock, until vi.stubGlobal("scheduler", undefined)', async () => {
      const yieldToMain = () =>
        globalThis.scheduler?.yield ? scheduler.yield() : new Promise<void>(resolve => setTimeout(resolve, 0));
      const inChunks = async (done: number[]) => {
        for (const chunk of [1, 2, 3]) {
          done.push(chunk);
          await yieldToMain();
        }
      };
      jest.useFakeTimers();
      const start = Date.now();

      // The job sets no timer, and it ends while the clock stands still.
      const done: number[] = [];
      const job = inChunks(done);
      expect(jest.getTimerCount()).toBe(0);
      await job;
      expect({ done, clock: Date.now() - start }).toEqual({ done: [1, 2, 3], clock: 0 });

      vi.stubGlobal("scheduler", undefined);
      // The tests after this one have their scheduler, also when this one runs out of time.
      onTestFinished(() => void vi.unstubAllGlobals());
      const stubbed: number[] = [];
      const stubbedJob = inChunks(stubbed);
      expect(jest.getTimerCount()).toBe(1);
      // A turn of the event loop does not run the timer. The clock does.
      await loopTurn();
      expect(stubbed).toEqual([1]);
      await jest.runAllTimersAsync();
      expect({ done: stubbed, timers: jest.getTimerCount() }).toEqual({ done: [1, 2, 3], timers: 0 });
      await stubbedJob;
      // The stub is a value. The name is still defined, which a check with `in` sees.
      expect([typeof scheduler, "scheduler" in globalThis]).toEqual(["undefined", true]);

      vi.unstubAllGlobals();
      expect(scheduler).toBeInstanceOf(Scheduler);
    });

    test.each<[string, () => unknown]>([
      ["advanceTimersByTime()", () => jest.advanceTimersByTime(100)],
      ["runAllTimers()", () => jest.runAllTimers()],
      ["runOnlyPendingTimers()", () => jest.runOnlyPendingTimers()],
      ["advanceTimersToNextTimer()", () => jest.advanceTimersToNextTimer()],
    ])("yield() inherits nothing in a timer of its task that %s runs in a promise callback", async (_, runTimers) => {
      jest.useFakeTimers();
      const inATimerOfATask = (callback: () => void, options: Options) =>
        scheduler.postTask(() => void setTimeout(callback, 100), options);

      // Not the priority. What follows an await is a promise callback: the clock runs the timer inside of one.
      const order: string[] = [];
      const raced = Promise.withResolvers<unknown>();
      await inATimerOfATask(() => raced.resolve(race(order)), { priority: "background" });
      runTimers();
      await raced.promise;
      expect(order).toEqual(["continuation", "task"]);

      // And not the signal.
      const controller = new TaskController();
      const continued = Promise.withResolvers<string>();
      await inATimerOfATask(
        () => {
          controller.abort();
          continued.resolve(
            scheduler.yield().then(
              () => "resolved",
              () => "rejected",
            ),
          );
        },
        { signal: controller.signal },
      );
      runTimers();
      expect(await continued.promise).toBe("resolved");
    });

    test.each<[string, () => unknown]>([
      ["advanceTimersByTime()", () => void jest.advanceTimersByTime(100)],
      ["advanceTimersByTimeAsync()", () => jest.advanceTimersByTimeAsync(100)],
    ])("yield() inherits after the await of what a timer resolves that %s runs", async (_, runTimers) => {
      jest.useFakeTimers();
      const order: string[] = [];
      const task = scheduler.postTask(
        async () => {
          await new Promise(resolve => setTimeout(resolve, 100));
          await race(order);
        },
        { priority: "background" },
      );
      // A background task that is posted later runs when the first one has set its timer.
      await queueDrained();
      await runTimers();
      await task;
      expect(order).toEqual(["task", "continuation"]);
    });

    /**
     * The priority of the continuation that `scheduler.yield()` queues now, or "rejected" where its promise rejects.
     * A continuation runs ahead of the tasks of its priority, and behind those of a higher one.
     */
    async function priorityOfYield(): Promise<string> {
      const order: string[] = [];
      const tasks = priorities.map(priority => post(order, priority, { priority }));
      const continued = await scheduler.yield().then(
        () => (order.push("continuation"), true),
        () => false,
      );
      await Promise.all(tasks);
      return continued ? order[order.indexOf("continuation") + 1] : "rejected";
    }

    // Where a test moves the clock. The callbacks that the clock runs are part of no task in any of them.
    const places = [
      "in the callback of a task",
      "after the first await of a task",
      "in a promise callback outside of a task",
    ] as const;
    const clocks: [string, () => unknown][] = [
      ["advanceTimersByTime()", () => jest.advanceTimersByTime(100)],
      ["runAllTimers()", () => jest.runAllTimers()],
      ["runOnlyPendingTimers()", () => jest.runOnlyPendingTimers()],
    ];

    /**
     * Calls `run` at `place` and expects that yield() inherits nothing in the callbacks that the fake clock runs then,
     * and that a task which calls `run` keeps its priority and its signal. `arm` gives the clock two callbacks and
     * resolves with what `priorityOfYield()` returns in each of them.
     */
    async function expectNothingInherited(
      place: (typeof places)[number],
      arm: () => Promise<string[]>,
      run: () => unknown,
    ) {
      const inATask = place !== "in a promise callback outside of a task";
      const arming = new TaskController({ priority: "user-blocking" });
      const armedInATask = await scheduler.postTask(() => ({ callbacks: arm() }), { signal: arming.signal });
      const armedOutsideOfATask = arm();
      // From here on, a yield() that has the signal of the task that armed the callbacks rejects.
      arming.abort();

      const reason = new Error("stop");
      const runner = new TaskController({ priority: "background" });
      let armedInTheTask: Promise<string[]> | undefined;
      let nextYield: unknown;
      if (inATask) {
        nextYield = await scheduler.postTask(
          async () => {
            armedInTheTask = arm();
            if (place === "after the first await of a task") await null;
            run();
            // The task that ran the callbacks still has its priority and its signal.
            const priority = await priorityOfYield();
            runner.abort(reason);
            return [
              priority,
              await scheduler.yield().then(
                () => "resolved",
                error => error,
              ),
            ];
          },
          { signal: runner.signal },
        );
      } else {
        run();
      }
      const nothing = ["user-visible", "user-visible"];
      expect({
        armedInATask: await armedInATask.callbacks,
        armedOutsideOfATask: await armedOutsideOfATask,
        armedInTheTask: await armedInTheTask,
        nextYield,
      }).toEqual({
        armedInATask: nothing,
        armedOutsideOfATask: nothing,
        armedInTheTask: inATask ? nothing : undefined,
        nextYield: inATask ? ["background", reason] : undefined,
      });
    }

    test.each(clocks.flatMap(([name, runTimers]) => places.map(place => [name, place, runTimers] as const)))(
      "yield() inherits nothing in a timer that %s runs %s",
      async (_, place, runTimers) => {
        jest.useFakeTimers();
        // Sets two timers. One calls yield() at once, the other after an await.
        const setTimers = (): Promise<string[]> => {
          const atOnce = Promise.withResolvers<string>();
          const afterAnAwait = Promise.withResolvers<string>();
          setTimeout(() => atOnce.resolve(priorityOfYield()), 100);
          setTimeout(async () => {
            await null;
            afterAnAwait.resolve(priorityOfYield());
          }, 100);
          return Promise.all([atOnce.promise, afterAnAwait.promise]);
        };
        await expectNothingInherited(place, setTimers, runTimers);
      },
    );

    test.each(places)(
      "yield() inherits nothing in a faked tick or microtask that runAllTicks() runs %s",
      async place => {
        jest.useFakeTimers({ toFake: ["nextTick", "queueMicrotask"] });
        // Queues a tick and a microtask on the fake clock.
        const queueBoth = (): Promise<string[]> => {
          const inATick = Promise.withResolvers<string>();
          const inAMicrotask = Promise.withResolvers<string>();
          process.nextTick(() => inATick.resolve(priorityOfYield()));
          queueMicrotask(() => inAMicrotask.resolve(priorityOfYield()));
          return Promise.all([inATick.promise, inAMicrotask.promise]);
        };
        await expectNothingInherited(place, queueBoth, () => jest.runAllTicks());
      },
    );

    // A listener is kept without an async context. It runs in the one of the code that fires the event.
    test("yield() inherits nothing in an abort listener that the clock runs in a store of a task, and the listener reads the store", async () => {
      jest.useFakeTimers();
      const storage = new AsyncLocalStorage<string>();
      const signal = AbortSignal.timeout(100);
      let inTheListener: Promise<unknown[]> | undefined;
      signal.addEventListener("abort", () => {
        inTheListener = Promise.all([storage.getStore(), priorityOfYield()]);
      });
      const inTheTask = await scheduler.postTask(
        () =>
          storage.run("entered in the task", async () => {
            jest.advanceTimersByTime(100);
            // The task that moved the clock still has its store and its priority.
            return [storage.getStore(), await priorityOfYield()];
          }),
        { priority: "background" },
      );
      expect({ aborted: signal.aborted, inTheListener: await inTheListener, inTheTask }).toEqual({
        aborted: true,
        inTheListener: ["entered in the task", "user-visible"],
        inTheTask: ["entered in the task", "background"],
      });
    });

    // The async context of a snapshot that was taken outside of a task has the state of no task. In it, yield()
    // inherits from the task whose callback is running.
    test("yield() inherits from the task again in a snapshot of outside, after the task moved the clock in it", async () => {
      jest.useFakeTimers();
      const outside = AsyncLocalStorage.snapshot();
      const inTheTimer = Promise.withResolvers<string>();
      setTimeout(() => inTheTimer.resolve(priorityOfYield()), 100);
      const inTheTask = await scheduler.postTask(
        () =>
          outside(() => {
            jest.advanceTimersByTime(100);
            return priorityOfYield();
          }),
        { priority: "background" },
      );
      expect({ inTheTimer: await inTheTimer.promise, inTheTask }).toEqual({
        inTheTimer: "user-visible",
        inTheTask: "background",
      });
    });
  });

  describe("signals", () => {
    test.each([
      ["of a TaskController", (controller: TaskController) => controller.signal as TaskSignal],
      [
        "that TaskSignal.any() made",
        (controller: TaskController) => TaskSignal.any([controller.signal], { priority: "background" }),
      ],
    ])("a TaskSignal %s aborts a fetch(), an AbortSignal.any() signal and its abort listeners", async (_, signalOf) => {
      const reached = Promise.withResolvers<void>();
      using server = Bun.serve({
        port: 0,
        fetch() {
          reached.resolve();
          return new Promise<Response>(() => {});
        },
      });
      const controller = new TaskController({ priority: "background" });
      const signal = signalOf(controller);
      const listener = jest.fn();
      const handler = jest.fn();
      signal.addEventListener("abort", listener);
      signal.onabort = handler;
      const combined = AbortSignal.any([signal]);
      const response = fetch(server.url, { signal });
      // A request that fails before it reaches the server fails the test here.
      await Promise.race([reached.promise, response]);

      const reason = new Error("stop");
      controller.abort(reason);
      await expect(response).rejects.toBe(reason);
      expect(signal.reason).toBe(reason);
      expect(combined.reason).toBe(reason);
      expect({
        isTaskSignal: signal instanceof TaskSignal,
        priority: signal.priority,
        combinedIsTaskSignal: combined instanceof TaskSignal,
        listenerCalls: listener.mock.calls.map(([event]) => [event.type, event.target === signal]),
        handlerCalls: handler.mock.calls.map(([event]) => [event.type, event.target === signal]),
      }).toEqual({
        isTaskSignal: true,
        priority: "background",
        combinedIsTaskSignal: false,
        listenerCalls: [["abort", true]],
        handlerCalls: [["abort", true]],
      });
    });

    // What a DOM library for tests puts on the global object: an AbortSignal that is not the one of Bun.
    class LibraryAbortSignal {
      aborted = false;
      reason: unknown = undefined;
      #listeners = new Set<(event: { type: string }) => void>();
      /** The "abort" listeners that are on it now. */
      get listening() {
        return this.#listeners.size;
      }
      addEventListener(type: string, listener: (event: { type: string }) => void) {
        if (type === "abort") this.#listeners.add(listener);
      }
      removeEventListener(type: string, listener: (event: { type: string }) => void) {
        if (type === "abort") this.#listeners.delete(listener);
      }
      abort(reason: unknown) {
        if (this.aborted) return;
        this.aborted = true;
        this.reason = reason;
        this.dispatchAbort();
      }
      /** Anyone can dispatch the event, also at a signal that has not aborted. */
      dispatchAbort() {
        for (const listener of [...this.#listeners]) listener.call(this, { type: "abort" });
      }
    }
    const foreign = () => {
      const signal = new LibraryAbortSignal();
      return { signal, option: signal as unknown as AbortSignal };
    };

    test("a signal that is not Bun's AbortSignal aborts queued and delayed tasks through one listener", async () => {
      const { signal, option } = foreign();
      const stale = jest.fn();
      const before = liveEntries();
      const tasks = Array.from({ length: 100 }, (_, i) =>
        scheduler.postTask(
          stale,
          i % 2 ? { signal: option, delay: 3_600_000 } : { signal: option, priority: "background" },
        ),
      );
      expect({ entries: liveEntries() - before, listening: signal.listening }).toEqual({ entries: 100, listening: 1 });

      const reason = new Error("stop");
      signal.abort(reason);
      expect({ entries: liveEntries() - before, listening: signal.listening }).toEqual({ entries: 0, listening: 0 });
      const results = await Promise.allSettled(tasks);
      expect(results.filter(result => !(result.status === "rejected" && result.reason === reason))).toEqual([]);
      // Aborted already: the task is rejected at once, and nothing listens.
      await expect(scheduler.postTask(stale, { signal: option })).rejects.toBe(reason);
      expect(signal.listening).toBe(0);
      // Behind everything that was queued.
      await scheduler.postTask(() => {}, { priority: "background" });
      expect(stale).not.toHaveBeenCalled();
    });

    test("a signal that is not Bun's AbortSignal follows the rules of one while its task runs", async () => {
      const reason = new Error("stop");
      // Nothing counts the tasks of a signal: its one listener stays for the next task, and goes when it aborts.
      const quiet = foreign();
      expect(await scheduler.postTask(() => "ran", { signal: quiet.option })).toBe("ran");
      expect(quiet.signal.listening).toBe(1);
      expect(await scheduler.postTask(() => "ran again", { signal: quiet.option })).toBe("ran again");
      expect(quiet.signal.listening).toBe(1);
      quiet.signal.abort(reason);
      expect(quiet.signal.listening).toBe(0);

      // Aborted while the callback runs: the promise rejects.
      const during = foreign();
      await expect(
        scheduler.postTask(
          () => {
            during.signal.abort(reason);
            return "returned";
          },
          { signal: during.option },
        ),
      ).rejects.toBe(reason);

      // Aborted after the callback returned a promise: the promise of postTask() follows that one.
      const after = foreign();
      expect(
        await scheduler.postTask(
          async () => {
            await loopTurn();
            after.signal.abort(reason);
            return "returned";
          },
          { signal: after.option },
        ),
      ).toBe("returned");

      // yield() in the task has the signal of the task. It aborts while the continuation waits.
      const inherited = foreign();
      await expect(
        scheduler.postTask(
          async () => {
            queueMicrotask(() => inherited.signal.abort(reason));
            await scheduler.yield();
            return "resumed";
          },
          { signal: inherited.option },
        ),
      ).rejects.toBe(reason);
      expect(inherited.signal.listening).toBe(0);
    });

    test("a signal that is not Bun's AbortSignal rejects its tasks before its removeEventListener() can throw", async () => {
      const { signal, option } = foreign();
      const stale = jest.fn();
      const before = liveEntries();
      const tasks = [
        scheduler.postTask(stale, { signal: option, priority: "background" }),
        scheduler.postTask(stale, { signal: option, delay: 3_600_000 }),
      ];
      const thrown = new Error("removeEventListener");
      signal.removeEventListener = () => {
        throw thrown;
      };
      const reason = new Error("stop");
      expect(() => signal.abort(reason)).toThrow(thrown);
      expect(liveEntries() - before).toBe(0);
      expect(await Promise.allSettled(tasks)).toEqual([
        { status: "rejected", reason },
        { status: "rejected", reason },
      ]);
      // Behind everything that was queued.
      await scheduler.postTask(() => {}, { priority: "background" });
      expect(stale).not.toHaveBeenCalled();
    });

    test("a signal that is not Bun's AbortSignal keeps its tasks and its listener when its reason cannot be read", async () => {
      const { signal, option } = foreign();
      const stale = jest.fn();
      const before = liveEntries();
      const tasks = [
        scheduler.postTask(stale, { signal: option, priority: "background" }),
        scheduler.postTask(stale, { signal: option, delay: 3_600_000 }),
      ];
      const thrown = new Error("reason");
      const reason = new Error("stop");
      let readable = false;
      Object.defineProperty(signal, "reason", {
        configurable: true,
        get() {
          if (!readable) throw thrown;
          return reason;
        },
        set() {},
      });
      expect(() => signal.abort(reason)).toThrow(thrown);
      // Nothing was taken away: the tasks wait, and the one listener is still on the signal.
      expect({ entries: liveEntries() - before, listening: signal.listening }).toEqual({ entries: 2, listening: 1 });

      // The next "abort" event finds them.
      readable = true;
      signal.aborted = false;
      signal.abort(reason);
      expect({ entries: liveEntries() - before, listening: signal.listening }).toEqual({ entries: 0, listening: 0 });
      expect(await Promise.allSettled(tasks)).toEqual([
        { status: "rejected", reason },
        { status: "rejected", reason },
      ]);
      // Behind everything that was queued.
      await scheduler.postTask(() => {}, { priority: "background" });
      expect(stale).not.toHaveBeenCalled();
    });

    test("a signal that is not Bun's AbortSignal aborts the tasks it gets after it was set back to not aborted", async () => {
      const { signal, option } = foreign();
      const stale = jest.fn();
      const before = liveEntries();
      const first = new Error("first");
      const aborted = scheduler.postTask(stale, { signal: option, priority: "background" });
      signal.abort(first);
      await expect(aborted).rejects.toBe(first);

      signal.aborted = false;
      signal.reason = undefined;
      const tasks = [
        scheduler.postTask(stale, { signal: option, priority: "background" }),
        scheduler.postTask(stale, { signal: option, delay: 3_600_000 }),
      ];
      // An "abort" event at a signal that has not aborted changes nothing.
      signal.dispatchAbort();
      expect({ entries: liveEntries() - before, listening: signal.listening }).toEqual({ entries: 2, listening: 1 });
      const second = new Error("second");
      signal.abort(second);
      expect({ entries: liveEntries() - before, listening: signal.listening }).toEqual({ entries: 0, listening: 0 });
      expect(await Promise.allSettled(tasks)).toEqual([
        { status: "rejected", reason: second },
        { status: "rejected", reason: second },
      ]);
      // Behind everything that was queued.
      await scheduler.postTask(() => {}, { priority: "background" });
      expect(stale).not.toHaveBeenCalled();
    });

    test("a signal that is not Bun's AbortSignal and has no reason rejects its tasks with an AbortError", async () => {
      const { signal, option } = foreign();
      const queued = scheduler.postTask(() => "unreachable", { signal: option, priority: "background" });
      signal.abort(undefined);
      // As with a controller of Bun's that aborts without a reason.
      const error = await reasonOf(queued);
      expect(error).toBeInstanceOf(DOMException);
      expect([error.name, error.message]).toEqual(["AbortError", "The operation was aborted."]);
    });

    // The state of this one is in a closure, so it can be frozen, and its methods work through a Proxy of it.
    function closedSignal() {
      let aborted = false;
      let reason: unknown;
      const listeners = new Set<() => void>();
      const signal = Object.freeze({
        get aborted() {
          return aborted;
        },
        get reason() {
          return reason;
        },
        addEventListener: (type: string, listener: () => void) => void (type === "abort" && listeners.add(listener)),
        removeEventListener: (type: string, listener: () => void) =>
          void (type === "abort" && listeners.delete(listener)),
      });
      return {
        signal,
        listening: () => listeners.size,
        abort(why: unknown) {
          aborted = true;
          reason = why;
          for (const listener of [...listeners]) listener();
        },
      };
    }

    test.each<[string, (signal: object, traps: string[]) => object, string[]]>([
      ["is frozen", signal => signal, []],
      [
        "is a Proxy",
        // Every trap is noted, and then the target is asked.
        (signal, traps) =>
          new Proxy(
            signal,
            new Proxy(
              {},
              {
                get: (_, trap: string) =>
                  function (...args: unknown[]) {
                    traps.push(trap === "get" ? `get ${String(args[1])}` : trap);
                    return (Reflect as any)[trap](...args);
                  },
              },
            ),
          ),
        // What postTask() reads of a signal, and nothing to find it again.
        ["get aborted", "get addEventListener", "get removeEventListener"],
      ],
    ])("a signal that is not Bun's AbortSignal and %s aborts its tasks through one listener", async (_, wrap, read) => {
      const closed = closedSignal();
      const traps: string[] = [];
      const option = wrap(closed.signal, traps) as unknown as AbortSignal;
      const stale = jest.fn();
      const before = liveEntries();
      const tasks = [
        scheduler.postTask(stale, { signal: option, priority: "background" }),
        scheduler.postTask(stale, { signal: option, delay: 3_600_000 }),
        scheduler.postTask(stale, { signal: option, priority: "background" }),
      ];
      expect({ entries: liveEntries() - before, listening: closed.listening() }).toEqual({ entries: 3, listening: 1 });
      // The second and the third task find it again, and nothing was written to it for that.
      expect([...new Set(traps)].sort()).toEqual(read);
      expect(Reflect.ownKeys(closed.signal)).toEqual(["aborted", "reason", "addEventListener", "removeEventListener"]);
      expect(Object.isFrozen(closed.signal)).toBe(true);

      const reason = new Error("stop");
      closed.abort(reason);
      expect({ entries: liveEntries() - before, listening: closed.listening() }).toEqual({ entries: 0, listening: 0 });
      expect(await Promise.allSettled(tasks)).toEqual(tasks.map(() => ({ status: "rejected", reason })));
      // Behind everything that was queued.
      await scheduler.postTask(() => {}, { priority: "background" });
      expect(stale).not.toHaveBeenCalled();
    });

    // Native code drops these tasks and tells no script. The signal outlives them, and keeps nothing of them.
    test.each<[string, (post: (options: Options) => void) => void]>([
      [
        "jest.clearAllTimers()",
        post => {
          jest.useFakeTimers();
          post({ delay: 1000 });
          post({ delay: 3_600_000, priority: "background" });
          jest.clearAllTimers();
        },
      ],
      [
        "jest.useRealTimers()",
        post => {
          jest.useFakeTimers();
          post({ delay: 1000 });
          post({ delay: 3_600_000, priority: "background" });
          jest.useRealTimers();
        },
      ],
      [
        "dispose() of their Bun.ModuleGraph",
        post => {
          const graph = new Bun.ModuleGraph();
          graph.run(() => {
            post({ priority: "background" });
            post({ delay: 3_600_000 });
          });
          graph.dispose();
        },
      ],
    ])("a signal that is not Bun's AbortSignal keeps nothing of the tasks that %s drops", async (_, drop) => {
      onTestFinished(() => void jest.useRealTimers());
      const { signal, option } = foreign();
      const before = liveEntries();
      const callbacks: WeakRef<() => void>[] = [];
      const dropped: Promise<unknown>[] = [];
      let posted = 0;
      drop(options => {
        for (let i = 0; i < 25; i++) {
          const callback = () => {};
          callbacks.push(new WeakRef(callback));
          dropped.push(scheduler.postTask(callback, { ...options, signal: option }));
        }
        posted = liveEntries() - before;
      });
      expect({ posted, left: liveEntries() - before, listening: signal.listening }).toEqual({
        posted: 50,
        left: 0,
        listening: 1,
      });
      // A WeakRef keeps its target until the job ends.
      await loopTurn();
      Bun.gc(true);
      // All 50 are alive when the signal holds the records of its tasks.
      expect(callbacks.filter(callback => callback.deref() !== undefined).length).toBeLessThan(10);

      // The signal goes on as before: a task that it gets now runs, and one that waits is aborted.
      expect(await scheduler.postTask(() => "ran", { signal: option })).toBe("ran");
      const queued = scheduler.postTask(() => "unreachable", { signal: option, priority: "background" });
      const reason = new Error("stop");
      signal.abort(reason);
      await expect(queued).rejects.toBe(reason);
      expect({ left: liveEntries() - before, listening: signal.listening }).toEqual({ left: 0, listening: 0 });
      expect(dropped.map(promise => Bun.peek.status(promise))).toEqual(dropped.map(() => "pending"));
    });
  });

  test(`with a long backlog and a loop of yields, timers and I/O have their turn after ${TASKS_PER_TURN} tasks at most`, async () => {
    // A debug or ASAN build runs the same check on a shorter backlog.
    const backlog = isDebug || isASAN ? 2_000 : 20_000;
    const ran: number[] = [];
    const tasks: Promise<void>[] = [];
    for (let i = 0; i < backlog; i++)
      tasks.push(scheduler.postTask(() => void ran.push(i), { priority: "background" }));
    // Whatever fails below, the backlog has run when this test is over. The tests after it count the entries.
    onTestFinished(() => Promise.allSettled(tasks));

    // An immediate runs once in each turn of the event loop.
    let continuations = 0;
    let counted = 0;
    let mostInOneTurn = 0;
    let counting = true;
    onTestFinished(() => void (counting = false));
    const countTurn = () => {
      mostInOneTurn = Math.max(mostInOneTurn, continuations - counted);
      counted = continuations;
      if (counting) setImmediate(countTurn);
    };
    setImmediate(countTurn);

    // How much of the backlog had run when each of them had its turn.
    const fired: { timer?: number; read?: number } = {};
    setTimeout(() => void (fired.timer = ran.length), 0);
    readFile(import.meta.path, () => void (fired.read = ran.length));
    // A continuation goes ahead of the whole backlog, and the next one is queued before the queue looks again:
    // only a turn of the event loop lets anything else in. A queue that never gave one would not end this loop.
    while ((fired.timer === undefined || fired.read === undefined || continuations < 1000) && continuations < 100_000) {
      await scheduler.yield();
      continuations++;
    }
    counting = false;
    expect(fired).toEqual({ timer: 0, read: 0 });
    // A turn has time for more than one of these continuations, and ends after TASKS_PER_TURN of them or sooner.
    expect(mostInOneTurn).toBeGreaterThan(1);
    expect(mostInOneTurn).toBeLessThanOrEqual(TASKS_PER_TURN);

    await Promise.all(tasks);
    expect({ ran: ran.length, outOfOrder: ran.filter((value, index) => value !== index).length }).toEqual({
      ran: backlog,
      outOfOrder: 0,
    });
  });

  test("behind a backlog of slow tasks, a timer waits for about one task and not for a turn of them", async () => {
    // Each task takes longer than the time that one turn of the event loop gives the queue.
    let ran = 0;
    const ranAtTheTimer = Promise.withResolvers<number>();
    const tasks: Promise<void>[] = [];
    for (let i = 0; i < 20; i++) {
      tasks.push(
        scheduler.postTask(() => {
          // The first task sets the timer, so it is due while the rest of the backlog is queued.
          if (ran++ === 0) setTimeout(() => ranAtTheTimer.resolve(ran), 0);
          spin(2);
        }),
      );
    }
    // Whatever fails below, the backlog has run when this test is over. The tests after it count the entries.
    onTestFinished(() => Promise.allSettled(tasks));

    // By the count alone the 20 tasks are one turn, and the timer fires after all of them.
    expect(await ranAtTheTimer.promise).toBeLessThanOrEqual(2);
    await Promise.all(tasks);
    expect(ran).toBe(20);
  });

  describe("Bun.ModuleGraph", () => {
    test("dispose() drops the tasks the graph queued, and the tasks the host queued behind them still run", async () => {
      using graph = new Bun.ModuleGraph();
      const stale = jest.fn();
      const before = liveEntries();
      // The graph is the first to queue anything: what runs the queue was started from its context.
      const dropped: Promise<unknown>[] = graph.run(() => [
        scheduler.postTask(stale, { priority: "user-blocking" }),
        scheduler.postTask(stale),
        scheduler.postTask(stale, { priority: "background" }),
        scheduler.postTask(stale, { signal: new TaskController({ priority: "user-blocking" }).signal }),
        scheduler.postTask(stale, { delay: 1 }),
        scheduler.postTask(stale, { delay: 3_600_000 }),
        scheduler.yield().then(stale),
      ]);
      const hostTask = scheduler.postTask(() => "host task", { priority: "background" });
      const hostDelayedTask = scheduler.postTask(() => "host delayed task", { priority: "background", delay: 20 });
      // Whatever fails below, both have run when this test is over. The tests after it count the entries.
      onTestFinished(() => Promise.allSettled([hostTask, hostDelayedTask]));
      const alive = liveEntries() - before;
      graph.dispose();
      expect({ alive, left: liveEntries() - before }).toEqual({ alive: 9, left: 2 });

      // Each is behind everything the graph queued, and the second is due after the graph's delayed task.
      expect(await hostTask).toBe("host task");
      expect(await hostDelayedTask).toBe("host delayed task");
      expect(stale).not.toHaveBeenCalled();
      expect(dropped.map(promise => Bun.peek.status(promise))).toEqual(dropped.map(() => "pending"));
      expect(liveEntries() - before).toBe(0);
    });

    test("dispose() ends a task of the graph that waits in scheduler.yield(), and what it held back runs", async () => {
      using graph = new Bun.ModuleGraph();
      // Nothing else ends the task below.
      onTestFinished(() => graph.dispose());
      const resumed = jest.fn();
      const started = Promise.withResolvers<void>();
      graph.run(() => {
        scheduler.postTask(
          async () => {
            started.resolve();
            for (;;) {
              await scheduler.yield();
              resumed();
            }
          },
          { priority: "user-blocking" },
        );
      });
      await started.promise;
      const held = jest.fn(() => "host task");
      const hostTask = scheduler.postTask(held, { priority: "background" });
      for (let turn = 0; turn < 3; turn++) await loopTurn();
      expect(resumed).toHaveBeenCalled();
      expect(held).not.toHaveBeenCalled();

      graph.dispose();
      const resumedBeforeDispose = resumed.mock.calls.length;
      expect(await hostTask).toBe("host task");
      expect(resumed).toHaveBeenCalledTimes(resumedBeforeDispose);
    });

    test("dispose() in a task of the graph lets the task return, and nothing it queues after that runs", async () => {
      using graph = new Bun.ModuleGraph();
      const log: string[] = [];
      const stale = jest.fn();
      const returned = Promise.withResolvers<Promise<unknown>[]>();
      const before = liveEntries();
      graph.run(() => {
        scheduler.postTask(
          () => {
            log.push("the task starts");
            graph.dispose();
            log.push("the task goes on");
            returned.resolve([
              scheduler.postTask(stale),
              scheduler.postTask(stale, { delay: 1 }),
              scheduler.yield().then(stale),
            ]);
          },
          { priority: "user-blocking" },
        );
        scheduler.postTask(stale, { priority: "user-blocking" });
        scheduler.postTask(stale, { delay: 1 });
      });
      const late = await returned.promise;
      // Due after the delayed tasks of the graph, and behind everything else it queued.
      await scheduler.postTask(() => {}, { priority: "background", delay: 20 });
      expect(log).toEqual(["the task starts", "the task goes on"]);
      expect(stale).not.toHaveBeenCalled();
      expect(late.map(promise => Bun.peek.status(promise))).toEqual(["pending", "pending", "pending"]);
      expect(liveEntries() - before).toBe(0);
    });

    test("run() in a task of the host that has a signal: the tasks posted there run in the graph, and dispose() drops what they queued", async () => {
      using graph = new Bun.ModuleGraph();
      const stale = jest.fn();
      const inGraph = () => Bun.ModuleGraph.current === graph;
      const controller = new TaskController({ priority: "background" });
      const before = liveEntries();
      // While the task of the host runs, its signal is part of the async context, and run() enters the graph above it.
      const ranInGraph = await scheduler.postTask(
        () =>
          graph.run(() =>
            Promise.all([
              scheduler.postTask(inGraph),
              scheduler.postTask(inGraph, { priority: "user-blocking" }),
              scheduler.postTask(inGraph, { delay: 1 }),
              scheduler.postTask(async () => (await scheduler.yield(), inGraph()), { signal: controller.signal }),
            ]),
          ),
        { signal: controller.signal },
      );
      // A task that is posted the same way queues more. It runs in the graph, so all of that is the graph's.
      const queued = await scheduler.postTask(
        () =>
          graph.run(() =>
            scheduler.postTask(() => {
              const from = liveEntries();
              scheduler.postTask(stale);
              scheduler.postTask(stale, { priority: "user-blocking" });
              scheduler.postTask(stale, { delay: 1 });
              scheduler.yield().then(stale);
              setTimeout(stale, 1);
              return liveEntries() - from;
            }),
          ),
        { signal: controller.signal },
      );
      const hostTask = scheduler.postTask(() => "host task", { priority: "background" });
      const hostDelayedTask = scheduler.postTask(() => "host delayed task", { priority: "background", delay: 20 });
      // Whatever fails below, both have run when this test is over. The tests after it count the entries.
      onTestFinished(() => Promise.allSettled([hostTask, hostDelayedTask]));
      graph.dispose();
      expect({ ranInGraph, queued, left: liveEntries() - before }).toEqual({
        ranInGraph: [true, true, true, true],
        queued: 4,
        left: 2,
      });

      // Each is behind everything the graph queued, and the second is due after the graph's delayed task and timer.
      expect(await hostTask).toBe("host task");
      expect(await hostDelayedTask).toBe("host delayed task");
      expect(stale).not.toHaveBeenCalled();
      expect(liveEntries() - before).toBe(0);
    });

    test("run() in a task of the host that has a priority: a timer set there runs in the graph, and dispose() drops what its callback queued", async () => {
      using graph = new Bun.ModuleGraph();
      const storage = new AsyncLocalStorage<string>();
      const stale = jest.fn();
      const where = () => [Bun.ModuleGraph.current === graph, storage.getStore()];
      const before = liveEntries();
      const inTimer = async () => {
        const seen = [where()];
        // The callback of a timer is the callback of no task: yield() inherits nothing, and the graph stays entered.
        const order: string[] = [];
        await race(order);
        seen.push(where());
        // A task of the graph that has a priority of its own, and the task that it posts.
        seen.push(await scheduler.postTask(() => scheduler.postTask(where), { priority: "user-blocking" }));
        const from = liveEntries();
        scheduler.yield().then(stale);
        scheduler.postTask(stale);
        scheduler.postTask(stale, { delay: 1 });
        setTimeout(stale, 1);
        return { seen, order, queued: liveEntries() - from };
      };
      const fired = Promise.withResolvers<{ seen: unknown[]; order: string[]; queued: number }>();
      await storage.run("store of the host", () =>
        scheduler.postTask(() => graph.run(() => void setTimeout(() => fired.resolve(inTimer()), 1)), {
          priority: "background",
        }),
      );
      // The callback has just queued its tasks and its timer. This goes on in a job, before any of them runs.
      const { seen, order, queued } = await fired.promise;
      const hostDelayedTask = scheduler.postTask(() => "host delayed task", { priority: "background", delay: 20 });
      // Whatever fails below, it has run when this test is over. The tests after it count the entries.
      onTestFinished(() => Promise.allSettled([hostDelayedTask]));
      graph.dispose();
      const inTheGraph = [true, "store of the host"];
      expect({ seen, order, queued, left: liveEntries() - before }).toEqual({
        seen: [inTheGraph, inTheGraph, inTheGraph],
        order: ["continuation", "task"],
        queued: 3,
        left: 1,
      });

      // Due after the delayed task and the timer that the callback left behind.
      expect(await hostDelayedTask).toBe("host delayed task");
      expect(stale).not.toHaveBeenCalled();
      expect(liveEntries() - before).toBe(0);
    });

    test("run() in a task of the host that has a priority: a store disabled there stays disabled in the tasks posted and the timers set there, and they run in the graph", async () => {
      using graph = new Bun.ModuleGraph();
      const first = new AsyncLocalStorage<string>();
      const second = new AsyncLocalStorage<string>();
      // Entered first and never disabled. A disabled store reads as undefined with or without its frame, so this is
      // the store that shows whether an async context still has the frames of the host.
      const kept = new AsyncLocalStorage<string>();
      const stale = jest.fn();
      const where = () => [Bun.ModuleGraph.current === graph, first.getStore(), second.getStore(), kept.getStore()];
      // The callback of a timer is the callback of no task: yield() inherits nothing there.
      const inATimer = () => {
        const fired = Promise.withResolvers<unknown>();
        setTimeout(() => {
          const order: string[] = [];
          fired.resolve(race(order).then(() => ({ where: where(), order })));
        }, 0);
        return fired.promise;
      };
      const before = liveEntries();
      const seen = await kept.run("kept", () =>
        first.run("first", () =>
          scheduler.postTask(
            () =>
              second.run("second", () =>
                graph.run(() => {
                  // Disabled where the graph was entered, which is above the priority of the host's task.
                  first.disable();
                  const timer = inATimer();
                  return scheduler.postTask(
                    async () => {
                      const atFirst = where();
                      // Disabled in a task of the graph that has a priority of its own.
                      second.disable();
                      const timers = [await timer, await inATimer()];
                      const posted = await scheduler.postTask(() => {
                        const from = liveEntries();
                        scheduler.postTask(stale);
                        scheduler.postTask(stale, { delay: 1 });
                        scheduler.yield().then(stale);
                        setTimeout(stale, 1);
                        return { where: where(), queued: liveEntries() - from };
                      });
                      return { atFirst, timers, posted };
                    },
                    { priority: "background" },
                  );
                }),
              ),
            { priority: "background" },
          ),
        ),
      );
      const hostDelayedTask = scheduler.postTask(() => "host delayed task", { priority: "background", delay: 20 });
      // Whatever fails below, it has run when this test is over. The tests after it count the entries.
      onTestFinished(() => Promise.allSettled([hostDelayedTask]));
      graph.dispose();
      const inOrder = ["continuation", "task"];
      expect({ ...seen, left: liveEntries() - before }).toEqual({
        atFirst: [true, undefined, "second", "kept"],
        timers: [
          { where: [true, undefined, "second", "kept"], order: inOrder },
          { where: [true, undefined, undefined, "kept"], order: inOrder },
        ],
        posted: { where: [true, undefined, undefined, "kept"], queued: 3 },
        left: 1,
      });

      // Due after the delayed task and the timer that the last task left behind.
      expect(await hostDelayedTask).toBe("host delayed task");
      expect(stale).not.toHaveBeenCalled();
      expect(liveEntries() - before).toBe(0);
    });
  });

  describe.concurrent("in a process of its own", () => {
    test.each([
      [
        "a queued task",
        `process.on("beforeExit", () => console.log("beforeExit"));
         scheduler.postTask(() => console.log("task"), { priority: "background" });`,
        "task\nbeforeExit\n",
      ],
      ["a delayed task", `scheduler.postTask(() => console.log("delayed task"), { delay: 5 });`, "delayed task\n"],
      [
        "a task that waits in scheduler.yield()",
        `scheduler.postTask(async () => {
           for (let i = 1; i <= 3; i++) {
             await scheduler.yield();
             console.log("continuation " + i);
           }
         });`,
        "continuation 1\ncontinuation 2\ncontinuation 3\n",
      ],
      [
        "scheduler.yield() outside a task",
        `scheduler.yield().then(() => console.log("continuation"));`,
        "continuation\n",
      ],
    ])("the process stays alive for %s, and then exits", async (_, source, stdout) => {
      expect(await run(["-e", source])).toEqual({ stdout, stderr: "", exitCode: 0 });
    });

    test("a delayed task that was aborted stops keeping the process alive", async () => {
      const source = `
        const controller = new TaskController();
        scheduler
          .postTask(() => console.log("unreachable"), { signal: controller.signal, delay: 3_600_000 })
          .catch(error => console.log("rejected with " + error.name));
        controller.abort();
      `;
      expect(await run(["-e", source])).toEqual({ stdout: "rejected with AbortError\n", stderr: "", exitCode: 0 });
    });

    test("the tasks of a disposed Bun.ModuleGraph stop keeping the process alive", async () => {
      const source = `
        const graph = new Bun.ModuleGraph();
        graph.run(() => {
          scheduler.postTask(() => console.log("unreachable"), { priority: "user-blocking" });
          scheduler.postTask(() => console.log("unreachable"), { delay: 3_600_000 });
        });
        scheduler.postTask(() => console.log("task of the host"), { priority: "background" });
        graph.dispose();
      `;
      expect(await run(["-e", source])).toEqual({ stdout: "task of the host\n", stderr: "", exitCode: 0 });
    });

    // An immediate keeps the event loop running after an error that nobody handled. A task does not.
    test("after an uncaught error, queued and delayed tasks do not keep the process alive", async () => {
      const source = `
        setTimeout(() => {
          scheduler.postTask(() => console.log("task ran"));
          scheduler.postTask(() => console.log("delayed task ran"), { delay: 1 });
          setImmediate(() => console.log("immediate ran"));
          throw new Error("thrown by the timer");
        }, 1);
      `;
      expect(await run(["-e", source])).toEqual({
        stdout: "immediate ran\n",
        stderr: expect.stringContaining("thrown by the timer"),
        exitCode: 1,
      });
    });

    test("the process exits with tasks queued, delayed and running", async () => {
      const source = `
        const stale = () => console.log("a task ran after process.exit()");
        for (let i = 0; i < 100; i++) scheduler.postTask(stale, { priority: "background" });
        for (let i = 0; i < 100; i++) scheduler.postTask(stale, { delay: i % 2 ? 1 : 3_600_000 });
        scheduler.postTask(() => {
          console.log("exiting");
          process.exit(0);
        });
      `;
      // The VM of the main thread is destroyed on the way out, as the VM of a Worker is.
      expect(await run(["-e", source], { env: { BUN_DESTRUCT_VM_ON_EXIT: "1" } })).toEqual({
        stdout: "exiting\n",
        stderr: "",
        exitCode: 0,
      });
    });

    // JSC has the rule of a stage 3 proposal that an object which is not extensible takes no private field. Node has
    // it off, and so has Bun. Nothing is written to a signal of a program, so a frozen one is taken under the rule too.
    test("a frozen signal that is not Bun's AbortSignal is taken where a frozen object takes no private field", async () => {
      const source = `
        class Given {
          constructor(object) {
            return object;
          }
        }
        class Stamp extends Given {
          #field = 1;
        }
        let rule = "off";
        try {
          new Stamp(Object.freeze({}));
        } catch (error) {
          rule = error.constructor.name;
        }

        const listeners = new Set();
        let aborted = false;
        let reason;
        const signal = Object.freeze({
          get aborted() {
            return aborted;
          },
          get reason() {
            return reason;
          },
          addEventListener: (type, listener) => void listeners.add(listener),
          removeEventListener: (type, listener) => void listeners.delete(listener),
        });
        const tasks = [1, 2].map(() => scheduler.postTask(() => "ran", { signal, priority: "background" }));
        const listening = listeners.size;
        aborted = true;
        reason = "stop";
        for (const listener of [...listeners]) listener();
        const outcomes = await Promise.all(tasks.map(task => task.catch(reason => "rejected with " + reason)));
        console.log(JSON.stringify({ rule, listening, outcomes, after: listeners.size }));
      `;
      expect(await run(["-e", source], { env: { BUN_JSC_useNonExtensibleAppliesToPrivate: "1" } })).toEqual({
        stdout:
          JSON.stringify({
            rule: "TypeError",
            listening: 1,
            outcomes: ["rejected with stop", "rejected with stop"],
            after: 0,
          }) + "\n",
        stderr: "",
        exitCode: 0,
      });
    });

    // The controller of such a signal is found in a WeakMap of the classes, with the methods that WeakMap.prototype
    // has when the classes are first read.
    test("a signal that is not Bun's AbortSignal is found again, whatever a program stores over WeakMap.prototype later", async () => {
      const source = `
        const librarySignal = () => {
          const listeners = new Set();
          return {
            listeners,
            aborted: false,
            reason: undefined,
            addEventListener: (type, listener) => void listeners.add(listener),
            removeEventListener: (type, listener) => void listeners.delete(listener),
          };
        };
        const known = librarySignal();
        const tasks = [scheduler.postTask(() => "ran", { signal: known, priority: "background" })];

        // The classes are loaded. From here on a lookup in a WeakMap finds nothing, and nothing is stored in one.
        const calls = [];
        for (const name of ["get", "set", "has", "delete"]) {
          WeakMap.prototype[name] = function () {
            calls.push("WeakMap.prototype." + name);
            return name === "set" ? this : undefined;
          };
        }
        globalThis.WeakMap = function () {
          calls.push("new WeakMap");
        };

        const fresh = librarySignal();
        tasks.push(
          scheduler.postTask(() => "ran", { signal: known, priority: "background" }),
          scheduler.postTask(() => "ran", { signal: fresh, priority: "background" }),
          scheduler.postTask(() => "ran", { signal: fresh, priority: "background" }),
        );
        const listening = [known.listeners.size, fresh.listeners.size];
        for (const signal of [known, fresh]) {
          signal.aborted = true;
          signal.reason = "stop";
          for (const listener of [...signal.listeners]) listener();
        }
        const outcomes = await Promise.all(tasks.map(task => task.catch(reason => "rejected with " + reason)));
        console.log(JSON.stringify({ listening, outcomes, after: [known.listeners.size, fresh.listeners.size], calls }));
      `;
      expect(await run(["-e", source])).toEqual({
        stdout:
          JSON.stringify({
            listening: [1, 1],
            outcomes: Array(4).fill("rejected with stop"),
            after: [0, 0],
            calls: [],
          }) + "\n",
        stderr: "",
        exitCode: 0,
      });
    });

    // The files of a run share the built-in modules, and the swap does not undo what a file stores on one: a signal
    // that is kept there outlives the tasks of its file.
    test("bun test --isolate=modules leaves nothing of the tasks of a file on a signal that is not Bun's AbortSignal", async () => {
      using dir = tempDir("scheduler-isolate-signal", {
        "a.test.ts": `
          import { schedulerEntryLiveCount } from "bun:internal-for-testing";
          import { test } from "bun:test";
          import os from "node:os";
          test("leaves tasks behind on a signal that outlives the file", () => {
            const listeners = new Set();
            const signal = {
              aborted: false,
              reason: undefined,
              addEventListener: (type, listener) => void (type === "abort" && listeners.add(listener)),
              removeEventListener: (type, listener) => void (type === "abort" && listeners.delete(listener)),
            };
            const callbacks = [];
            const before = schedulerEntryLiveCount();
            // One of its continuations is always ahead of the tasks below, so none of them runs.
            scheduler.postTask(async () => { for (;;) await scheduler.yield(); }, { priority: "user-blocking" });
            for (let i = 0; i < 50; i++) {
              const callback = () => console.log("a task of a.test.ts ran");
              callbacks.push(new WeakRef(callback));
              scheduler.postTask(callback, i % 2 ? { signal, delay: 3_600_000 } : { signal });
            }
            os.keptForTheNextFile = { signal, listeners, callbacks };
            console.log(JSON.stringify({ file: "a", alive: schedulerEntryLiveCount() - before, listening: listeners.size }));
          });
        `,
        "b.test.ts": `
          import { schedulerEntryLiveCount } from "bun:internal-for-testing";
          import { test } from "bun:test";
          import os from "node:os";
          test("finds the signal without the tasks", async () => {
            const { signal, listeners, callbacks } = os.keptForTheNextFile;
            const left = schedulerEntryLiveCount();
            // A WeakRef keeps its target until the job ends.
            await new Promise(resolve => setImmediate(resolve));
            Bun.gc(true);
            // All 50 are alive when the signal holds the records of its tasks.
            const collected = callbacks.filter(callback => callback.deref() !== undefined).length < 10;
            const listening = listeners.size;
            // The signal goes on as before: a task that it gets now runs, and one that waits is aborted.
            const ran = await scheduler.postTask(() => "ran", { signal });
            const queued = scheduler.postTask(() => "unreachable", { signal, priority: "background" });
            signal.aborted = true;
            signal.reason = "stop";
            for (const listener of [...listeners]) listener();
            const outcome = await queued.then(value => "fulfilled with " + value, reason => "rejected with " + reason);
            console.log(JSON.stringify({ file: "b", left, collected, listening, ran, outcome, listeningAfter: listeners.size }));
          });
        `,
      });
      const { stdout, stderr, exitCode } = await run(["test", "--isolate=modules", "./a.test.ts", "./b.test.ts"], {
        cwd: String(dir),
      });
      expect({ stdout: printed(stdout), stderr, exitCode }).toEqual({
        stdout: [
          JSON.stringify({ file: "a", alive: 51, listening: 1 }),
          JSON.stringify({
            file: "b",
            left: 0,
            collected: true,
            listening: 1,
            ran: "ran",
            outcome: "rejected with stop",
            listeningAfter: 0,
          }),
        ],
        stderr: expect.stringContaining("\n 2 pass\n 0 fail\n"),
        exitCode: 0,
      });
    });

    test.each(["--isolate", "--isolate=modules"])(
      "bun test %s drops the tasks a test file leaves behind",
      async flag => {
        using dir = tempDir("scheduler-isolate", {
          "a.test.ts": `
            import { schedulerEntryLiveCount } from "bun:internal-for-testing";
            import { test } from "bun:test";
            test("leaves tasks behind", async () => {
              // This one has run. The promise that it returned never settles.
              const started = Promise.withResolvers();
              scheduler.postTask(() => {
                started.resolve();
                return new Promise(() => {});
              });
              await started.promise;
              const stale = label => () => console.log("a " + label + " of a.test.ts ran");
              const before = schedulerEntryLiveCount();
              ${leftBehind}
              console.log(JSON.stringify({ file: "a", alive: schedulerEntryLiveCount() - before }));
            });
          `,
          "b.test.ts": `
            import { schedulerEntryLiveCount } from "bun:internal-for-testing";
            import { expect, test } from "bun:test";
            test("has the queue to itself", async () => {
              // A task of a.test.ts that was still queued would be ahead of the tasks below for good.
              const left = schedulerEntryLiveCount();
              expect(left).toBe(0);
              ${ownOrder}
              console.log(JSON.stringify({ file: "b", left, order }));
            });
          `,
        });
        const { stdout, stderr, exitCode } = await run(["test", flag, "./a.test.ts", "./b.test.ts"], {
          cwd: String(dir),
        });
        expect({ stdout: printed(stdout), stderr, exitCode }).toEqual({
          stdout: [
            JSON.stringify({ file: "a", alive: LEFT_BEHIND }),
            JSON.stringify({ file: "b", left: 0, order: OWN_ORDER }),
          ],
          stderr: expect.stringContaining("\n 2 pass\n 0 fail\n"),
          exitCode: 0,
        });
      },
    );

    // Code for Cloudflare Workers calls scheduler.wait(), and its setup installs one where it finds no scheduler.
    // The scheduler of Bun is the one of a browser and has no wait(). A guard that looks for the object finds it.
    test("a guard for scheduler.wait() that looks for the object installs nothing, unless a preload deletes scheduler", async () => {
      using dir = tempDir("scheduler-wait", { "preload.js": `delete globalThis.scheduler;` });
      const source = `
        const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
        const guards = {
          "??=": () => (globalThis.scheduler ??= { wait }),
          "||=": () => (globalThis.scheduler ||= { wait }),
          "||": () => (globalThis.scheduler = globalThis.scheduler || { wait }),
          "typeof scheduler": () => typeof scheduler !== "undefined" || (globalThis.scheduler = { wait }),
          "in": () => "scheduler" in globalThis || (globalThis.scheduler = { wait }),
          "hasOwn": () => Object.hasOwn(globalThis, "scheduler") || (globalThis.scheduler = { wait }),
          "typeof scheduler.wait": () => typeof scheduler.wait === "function" || (globalThis.scheduler = { wait }),
          "typeof globalThis.scheduler?.wait": () =>
            typeof globalThis.scheduler?.wait === "function" || (globalThis.scheduler = { wait }),
          "no guard": () => (globalThis.scheduler = { wait }),
        };
        const atStart = Object.getOwnPropertyDescriptor(globalThis, "scheduler");
        // For each guard: what it finds, and how the call of scheduler.wait() that follows it ends.
        const out = {};
        for (const [name, guard] of Object.entries(guards)) {
          const found = typeof globalThis.scheduler;
          let outcome;
          try {
            guard();
            await scheduler.wait(1);
            outcome = "waited";
          } catch (error) {
            outcome = error.name;
          }
          out[name] = [found, outcome];
          // Every guard starts from what the process started with.
          if (atStart) Object.defineProperty(globalThis, "scheduler", atStart);
          else delete globalThis.scheduler;
        }
        console.log(JSON.stringify(out));
      `;
      const [asItIs, withThePreload] = await Promise.all([
        run(["-e", source], { cwd: String(dir) }),
        run(["--preload", "./preload.js", "-e", source], { cwd: String(dir) }),
      ]);
      expect(asItIs.stderr).toBe("");
      expect(JSON.parse(asItIs.stdout)).toEqual({
        "??=": ["object", "TypeError"],
        "||=": ["object", "TypeError"],
        "||": ["object", "TypeError"],
        "typeof scheduler": ["object", "TypeError"],
        "in": ["object", "TypeError"],
        "hasOwn": ["object", "TypeError"],
        // A guard that looks for the method installs its own scheduler, as code without a guard does.
        "typeof scheduler.wait": ["object", "waited"],
        "typeof globalThis.scheduler?.wait": ["object", "waited"],
        "no guard": ["object", "waited"],
      });
      expect(asItIs.exitCode).toBe(0);
      expect(withThePreload.stderr).toBe("");
      expect(JSON.parse(withThePreload.stdout)).toEqual({
        "??=": ["undefined", "waited"],
        "||=": ["undefined", "waited"],
        "||": ["undefined", "waited"],
        "typeof scheduler": ["undefined", "waited"],
        "in": ["undefined", "waited"],
        "hasOwn": ["undefined", "waited"],
        // Where no scheduler is defined, the name throws before the guard has installed anything.
        "typeof scheduler.wait": ["undefined", "ReferenceError"],
        "typeof globalThis.scheduler?.wait": ["undefined", "waited"],
        "no guard": ["undefined", "waited"],
      });
      expect(withThePreload.exitCode).toBe(0);
    });

    // The second way that docs/test/dates-times.mdx names for a job that looks for scheduler.yield(): a preload that
    // deletes the global. A preload runs once, or before every test file where the files are isolated. With
    // --isolate=modules the runner has put the getter of `scheduler` back by then.
    test.each(["bun test", "bun test --isolate", "bun test --isolate=modules", "bun test --parallel"])(
      "after a preload deleted scheduler, a job that looks for scheduler.yield() waits for the fake clock in every file of %s",
      async command => {
        const file = (name: string) => `
          import { jest, test } from "bun:test";
          const yieldToMain = () =>
            globalThis.scheduler?.yield ? scheduler.yield() : new Promise(resolve => setTimeout(resolve, 0));
          test("a job in chunks", async () => {
            jest.useFakeTimers();
            const done = [];
            const job = (async () => {
              for (const chunk of [1, 2, 3]) {
                done.push(chunk);
                await yieldToMain();
              }
            })();
            const timers = jest.getTimerCount();
            // The clock runs a job that set a timer. A job that set none ends without the clock.
            await (timers ? jest.runAllTimersAsync() : job);
            console.log(JSON.stringify({ file: "${name}", scheduler: typeof globalThis.scheduler, timers, done }));
          });
        `;
        using dir = tempDir("scheduler-preload", {
          "preload.js": `delete globalThis.scheduler;`,
          "a.test.js": file("a"),
          "b.test.js": file("b"),
        });
        const args = command.split(" ").slice(1);
        const files = ["./a.test.js", "./b.test.js"];
        const [asItIs, withThePreload] = await Promise.all([
          run([...args, ...files], { cwd: String(dir) }),
          run([...args, "--preload", "./preload.js", ...files], { cwd: String(dir) }),
        ]);
        // With --parallel, what a file prints is in the report on stderr.
        const report = ({ stdout, stderr, exitCode }: { stdout: string; stderr: string; exitCode: number }) => ({
          lines: (stdout + stderr)
            .split("\n")
            .filter(line => line.startsWith("{"))
            .sort(),
          stderr,
          exitCode,
        });
        const expected = (scheduler: string, timers: number) => ({
          lines: ["a", "b"].map(file => JSON.stringify({ file, scheduler, timers, done: [1, 2, 3] })),
          stderr: expect.stringContaining("\n 2 pass\n 0 fail\n"),
          exitCode: 0,
        });
        // Without the preload the job finds scheduler.yield() and sets no timer.
        expect(report(asItIs)).toEqual(expected("object", 0));
        expect(report(withThePreload)).toEqual(expected("undefined", 1));
      },
    );

    /**
     * Runs `first` with `bun --hot`. Each of `saves` is written over it once the output has `after`, which the run
     * before it prints when it has done its part. The last run ends the process.
     */
    async function hot(first: string, saves: { after: string; source: string }[]) {
      using dir = tempDir("scheduler-hot", { "main.js": first });
      const main = join(String(dir), "main.js");
      await using proc = Bun.spawn({
        cmd: [bunExe(), "--hot", "--no-clear-screen", "main.js"],
        cwd: String(dir),
        env: bunEnv,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      children.add(proc);
      const output = { stdout: "", stderr: "" };
      let saved = 0;
      const follow = async (stream: "stdout" | "stderr") => {
        const decoder = new TextDecoder();
        for await (const chunk of proc[stream]) {
          output[stream] += decoder.decode(chunk, { stream: true });
          if (saved < saves.length && (output.stdout + output.stderr).includes(saves[saved].after)) {
            const { source } = saves[saved++];
            // One event a save: the watched path goes from one whole file to the next.
            if (isWindows) {
              writeFileSync(main, source);
            } else {
              writeFileSync(main + ".next", source);
              renameSync(main + ".next", main);
            }
          }
        }
      };
      await Promise.all([follow("stdout"), follow("stderr")]);
      return {
        stdout: output.stdout.split("\n").filter(line => line !== ""),
        // A debug build logs each reload.
        stderr: output.stderr.split("\n").filter(line => line !== "" && !line.startsWith("DEBUG: ")),
        exitCode: await proc.exited,
      };
    }
    // A run that throws would wait for the next save, and none comes.
    const guarded = (body: string) => `
      try {
        const { schedulerEntryLiveCount } = require("bun:internal-for-testing");
        ${body}
      } catch (error) {
        console.log("failed: " + error);
        process.exit(1);
      }
    `;
    // A run that leaves tasks behind and then fails at the top level. It has no immediate, which would keep the
    // event loop running after the error: the loop stops, and the reload that follows cancels the timeouts of the run.
    const failing = (run: number) => `
      const { schedulerEntryLiveCount } = require("bun:internal-for-testing");
      const stale = label => () => console.log("a " + label + " of the failed run ran");
      ${leftBehind}
      console.log(JSON.stringify({ run: ${run}, alive: schedulerEntryLiveCount() }));
      throw new Error("the bug");
    `;

    test("bun --hot keeps the tasks of a run when a save replaces it, as it keeps its timers", async () => {
      const firstRun = guarded(`
        const controller = new TaskController();
        const kept = (globalThis.kept = { controller, saved: false, ran: [], handlerWentOn: false });
        const ran = label => () => void kept.ran.push(label);
        kept.server = Bun.serve({
          port: 0,
          // It is in the middle of a request when the save comes.
          async fetch() {
            await scheduler.yield();
            // One continuation of this handler after the other is ahead of these tasks until the save has come.
            kept.tasks = [
              scheduler.postTask(ran("queued")),
              scheduler.postTask(ran("background"), { priority: "background" }),
              scheduler.postTask(ran("delayed"), { priority: "background", delay: 1 }),
            ];
            kept.longDelay = scheduler.postTask(ran("long delay"), { signal: controller.signal, delay: 3_600_000 });
            kept.longDelay.catch(() => {});
            // Armed later and for longer than the delay of 1 ms: when it fires, that task has joined the queue.
            let joined = false;
            setTimeout(() => void (joined = true), 3);
            while (!joined) await scheduler.yield();
            console.log("the first run waits for the save");
            while (!kept.saved) await scheduler.yield();
            kept.handlerWentOn = true;
            return new Response("answered after the save");
          },
        });
        kept.response = fetch(kept.server.url).then(response => response.text());
      `);
      const secondRun = guarded(`
        const kept = globalThis.kept;
        const beforeTheLoopEnds = kept.tasks.map(task => Bun.peek.status(task));
        kept.saved = true;
        // Behind everything that was queued before the save. What a reload dropped would never run.
        await scheduler.postTask(() => {}, { priority: "background" });
        const out = { beforeTheLoopEnds, ran: kept.ran, handlerWentOn: kept.handlerWentOn };
        if (kept.handlerWentOn) out.response = await kept.response;
        // A delay that has not ended is still on its timer: the abort finds the task.
        kept.controller.abort("stop");
        out.longDelay = Bun.peek.status(kept.longDelay);
        console.log(JSON.stringify(out));
        kept.server.stop(true);
        process.exit(0);
      `);
      expect(await hot(firstRun, [{ after: "the first run waits for the save", source: secondRun }])).toEqual({
        stdout: [
          "the first run waits for the save",
          JSON.stringify({
            beforeTheLoopEnds: ["pending", "pending", "pending"],
            ran: ["queued", "background", "delayed"],
            handlerWentOn: true,
            response: "answered after the save",
            longDelay: "rejected",
          }),
        ],
        stderr: [],
        exitCode: 0,
      });
    });

    // The two tests below are not for Windows. An unhandled error does not stop the timers there, so a reload
    // cancels the intervals of a failed run alone. Its timeouts go on, and so do its tasks.
    test.skipIf(isWindows)("bun --hot drops the tasks that were queued during a run that failed", async () => {
      const fixedRun = guarded(`
        // A task of the failed run that was still queued would be ahead of the tasks below for good.
        const left = schedulerEntryLiveCount();
        if (left !== 0) throw new Error(left + " tasks of the failed run are still queued");
        ${ownOrder}
        console.log(JSON.stringify({ run: 2, left, order }));
        process.exit(0);
      `);
      const { stdout, stderr, exitCode } = await hot(failing(1), [{ after: "error: the bug", source: fixedRun }]);
      expect(stderr.join("\n")).toContain("error: the bug");
      expect({ stdout, exitCode }).toEqual({
        stdout: [JSON.stringify({ run: 1, alive: LEFT_BEHIND }), JSON.stringify({ run: 2, left: 0, order: OWN_ORDER })],
        exitCode: 0,
      });
    });

    test.skipIf(isWindows)("bun --hot keeps the tasks of the runs before a run that failed", async () => {
      const firstRun = guarded(`
        const kept = (globalThis.kept = { ran: [], controller: new TaskController() });
        kept.task = scheduler.postTask(() => void kept.ran.push("a task of the first run"), {
          signal: kept.controller.signal,
          delay: 3_600_000,
        });
        kept.task.catch(() => {});
        console.log(JSON.stringify({ run: 1, alive: schedulerEntryLiveCount() }));
      `);
      const fixedRun = guarded(`
        // A task of the failed run that was still queued would be ahead of the tasks below for good.
        const left = schedulerEntryLiveCount();
        if (left !== 1) throw new Error(left + " tasks are left, and not the one of the first run");
        ${ownOrder}
        const kept = globalThis.kept;
        // Its delay has not ended. The abort finds it on its timer.
        kept.controller.abort("stop");
        console.log(JSON.stringify({ run: 3, left, order, task: Bun.peek.status(kept.task), ran: kept.ran }));
        process.exit(0);
      `);
      const { stdout, stderr, exitCode } = await hot(firstRun, [
        { after: JSON.stringify({ run: 1, alive: 1 }), source: failing(2) },
        { after: "error: the bug", source: fixedRun },
      ]);
      expect(stderr.join("\n")).toContain("error: the bug");
      expect({ stdout, exitCode }).toEqual({
        stdout: [
          JSON.stringify({ run: 1, alive: 1 }),
          JSON.stringify({ run: 2, alive: 1 + LEFT_BEHIND }),
          JSON.stringify({ run: 3, left: 1, order: OWN_ORDER, task: "rejected", ran: [] }),
        ],
        exitCode: 0,
      });
    });
  });
});

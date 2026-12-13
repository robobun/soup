// A task whose signal aborts before it is posted, while it is queued or while its callback runs is rejected with the reason of the signal, a task that has returned a promise is not, and scheduler.yield() is rejected in a task whose signal has aborted.
const log = [];
const say = (name, promise) =>
  promise.then(
    value => log.push(`${name}: fulfilled with ${value}`),
    reason => log.push(`${name}: rejected with ${reason instanceof Error ? reason.name : reason}`),
  );
const before = new AbortController();
const during = new TaskController();
const behind = new AbortController();
const never = new AbortController();
const yielding = new TaskController({ priority: "background" });
const all = [
  say(
    "aborted before it was posted",
    scheduler.postTask(() => log.push("ran"), { signal: AbortSignal.abort("a reason") }),
  ),
  say(
    "aborted while it was queued",
    scheduler.postTask(() => log.push("ran"), { signal: before.signal }),
  ),
  say(
    "aborted in its callback",
    scheduler.postTask(
      () => {
        during.abort();
        return "what it returned";
      },
      { signal: during.signal },
    ),
  ),
  say(
    "aborted behind an await",
    scheduler.postTask(
      async () => {
        await null;
        behind.abort();
        return "what it returned";
      },
      { signal: behind.signal },
    ),
  ),
  say(
    "never aborted",
    scheduler.postTask(() => "what it returned", { signal: never.signal }),
  ),
  say(
    "a task that yields",
    scheduler.postTask(
      async () => {
        await say("the first yield", scheduler.yield());
        queueMicrotask(() => yielding.abort(new RangeError("stop")));
        await say("a yield that is aborted while it waits", scheduler.yield());
        await say("a yield behind the abort", scheduler.yield());
        return "what it returned";
      },
      { signal: yielding.signal },
    ),
  ),
];
before.abort(new TypeError("stop"));
await Promise.all(all);
console.log(log.join("\n"));
console.log(during.signal.aborted, behind.signal.aborted, never.signal.aborted, yielding.signal.reason.name);

// Tasks of scheduler.postTask() run from the highest priority to the lowest and in the order in which they were posted, and what a task queues as a microtask runs before the next task.
const log: string[] = [];
function post(name: string, options?: { priority: "user-blocking" | "user-visible" | "background" }): Promise<number> {
  return scheduler.postTask(() => {
    log.push(name);
    queueMicrotask(() => log.push(`${name}: microtask`));
    Promise.resolve().then(() => log.push(`${name}: reaction`));
    return name.length;
  }, options);
}
const lengths = await Promise.all([
  post("background 1", { priority: "background" }),
  post("default 1"),
  post("user-blocking 1", { priority: "user-blocking" }),
  post("background 2", { priority: "background" }),
  post("user-visible 2", { priority: "user-visible" }),
  post("user-blocking 2", { priority: "user-blocking" }),
]);
console.log(log.join("\n"));
console.log(lengths.join(" "));

// The five global names of the scheduler are read by name, under a key made at run time and for typeof, are listed among the own names of the global object, and a class of the program stands below TaskController.
// The condition is false, and a build does not know it: the key is made when the program runs.
const key = ["sche", "duler"].join(process.argv.length > 99 ? "x" : "");
console.log(
  typeof scheduler,
  typeof globalThis[key],
  scheduler === globalThis[key],
  key in globalThis,
  typeof Scheduler,
);
console.log(Object.keys(globalThis).includes(key), Object.keys(globalThis).includes("TaskController"));
const names = Object.getOwnPropertyNames(globalThis);
console.log(
  ["scheduler", "Scheduler", "TaskController", "TaskSignal", "TaskPriorityChangeEvent"]
    .map(name => names.includes(name))
    .join(" "),
);
console.log(
  scheduler instanceof Scheduler,
  Object.getPrototypeOf(TaskSignal) === AbortSignal,
  Object.getPrototypeOf(TaskController) === AbortController,
);
console.log(
  Object.getPrototypeOf(TaskPriorityChangeEvent) === Event,
  typeof scheduler.postTask,
  typeof scheduler.yield,
);

class Controller extends TaskController {
  constructor() {
    super({ priority: "background" });
  }
  get priority() {
    return this.signal.priority;
  }
}
const controller = new Controller();
console.log(
  controller instanceof AbortController,
  controller.signal instanceof TaskSignal,
  controller.signal instanceof AbortSignal,
  controller.priority,
);
controller.setPriority("user-blocking");
console.log(controller.priority, await scheduler.postTask(() => "ran", { signal: controller.signal }));
for (const construct of [
  () => new Scheduler(),
  () => new TaskSignal(),
  () => new TaskPriorityChangeEvent("prioritychange"),
]) {
  try {
    construct();
    console.log("constructed");
  } catch (error) {
    console.log(error.name);
  }
}
const event = new TaskPriorityChangeEvent("prioritychange", { previousPriority: "background" });
console.log(event instanceof Event, event.type, event.previousPriority);

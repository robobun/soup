// TaskController.setPriority() moves the queued tasks of its signal, which keep their order, tells the signal and the signals that follow it with a prioritychange event, and refuses a call from inside that event.
const log = [];
const controller = new TaskController({ priority: "background" });
const { signal } = controller;
const follower = TaskSignal.any([], { priority: signal });
const fixed = TaskSignal.any([signal], { priority: "user-visible" });
signal.addEventListener("prioritychange", event => {
  log.push(
    `signal: ${event.type} from ${event.previousPriority} to ${signal.priority}, ${event instanceof TaskPriorityChangeEvent}`,
  );
  try {
    controller.setPriority("user-visible");
  } catch (error) {
    log.push(`inside the event: ${error.name}`);
  }
});
follower.onprioritychange = function (event) {
  log.push(`follower: from ${event.previousPriority} to ${this.priority}`);
};
fixed.onprioritychange = () => log.push("fixed: told of a change");

const post = (name, options) => scheduler.postTask(() => log.push(name), options);
const tasks = [
  post("1 by the signal", { signal }),
  post("2 by default"),
  post("3 by the signal", { signal }),
  post("4 by the signal with an option of its own", { signal, priority: "background" }),
  post("5 by the follower", { signal: follower }),
  post("6 by the fixed signal", { signal: fixed }),
  post("7 by an option", { priority: "user-blocking" }),
];
controller.setPriority("background");
log.push(`still ${signal.priority}`);
controller.setPriority("user-blocking");
await Promise.all(tasks);
console.log(log.join("\n"));
console.log(signal.priority, follower.priority, fixed.priority);

// The global name scheduler is stored to, deleted and defined again: a read by the name and a read under a key made at run time find what is there each time, and the other four names stay.
// The condition is false, and a build does not know it: the key is made when the program runs.
const key = ["sche", "duler"].join(process.argv.length > 99 ? "x" : "");
const original = scheduler;
console.log(typeof original.postTask, original === globalThis[key]);

scheduler = { postTask: () => "of the program" };
console.log(
  scheduler.postTask(),
  globalThis.scheduler === scheduler,
  globalThis[key] === original,
  Object.keys(globalThis).includes(key),
);

console.log(delete globalThis.scheduler, typeof scheduler, key in globalThis, Object.keys(globalThis).includes(key));
try {
  scheduler.postTask(() => {});
} catch (error) {
  console.log(error.name);
}
console.log(
  typeof Scheduler,
  typeof TaskController,
  typeof TaskSignal,
  typeof TaskPriorityChangeEvent,
  original instanceof Scheduler,
);

globalThis[key] = original;
console.log(scheduler === original, await scheduler.postTask(() => "ran"), await original.yield());

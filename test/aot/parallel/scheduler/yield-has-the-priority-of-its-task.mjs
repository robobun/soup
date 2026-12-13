// scheduler.yield() has the priority of the task around it in the callback, behind an await, in a reaction, in a microtask and in a thenable, and the default priority in a timer, in an immediate and outside of tasks.
const lines = [];
// Where the continuation runs among one task of each priority tells its own priority.
async function place(where) {
  const order = [];
  const probes = ["user-blocking", "user-visible", "background"].map(priority =>
    scheduler.postTask(() => order.push(priority), { priority }),
  );
  const continuation = scheduler.yield().then(() => order.push("CONTINUATION"));
  await Promise.all([...probes, continuation]);
  lines.push(`${where}: ${order.join(" ")}`);
}
async function task(priority) {
  await place(`${priority} task, in the callback`);
  await null;
  await place(`${priority} task, behind an await`);
  await Promise.resolve().then(() => place(`${priority} task, in a reaction`));
  await new Promise(resolve => queueMicrotask(() => resolve(place(`${priority} task, in a microtask`))));
  await {
    then(resolve) {
      resolve(place(`${priority} task, in a thenable`));
    },
  };
  await new Promise(resolve => setTimeout(() => resolve(place(`${priority} task, in a timer`)), 0));
  await new Promise(resolve => setImmediate(() => resolve(place(`${priority} task, in an immediate`))));
  await place(`${priority} task, behind the timer and the immediate`);
}
await place("outside of tasks");
for (const priority of ["background", "user-blocking", "user-visible"]) {
  await scheduler.postTask(() => task(priority), { priority });
}
console.log(lines.join("\n"));

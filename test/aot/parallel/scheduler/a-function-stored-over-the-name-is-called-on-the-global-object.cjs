// A strict function that is stored over the global name scheduler by a bare assignment has the global object as `this` where it is called as a member of it.
scheduler = function () {
  "use strict";
  return this.Buffer.from("hay").toString("hex");
};
console.log(globalThis.scheduler());

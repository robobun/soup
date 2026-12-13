import * as b from "../../codegen/bindgen-lib.ts";
import * as table from "../../codegen/builtins/lib.ts";

export default b.module({ rustPath: "crate::scheduler" });

/** The entry keeps `record` and `dispatch`. The permit task, the delay timer or an abort of `abortSource` calls `dispatch(record, event, reason)` once, later. */
const keptForDispatch = {
  record: [table.storedIn(table.nativeCell("Scheduler.records"))],
  dispatch: [
    table.storedIn(table.nativeCell("Scheduler.dispatch")),
    table.called({
      afterwards: "TouchesOnlyWhatRowNames",
      times: "Later",
      this: table.undefined,
      args: [table.operand("record"), table.int(0, 1), table.any],
      result: "Ignored",
    }),
  ],
  prioritySource: table.retainedByNativeCode,
  abortSource: table.retainedByNativeCode,
};

export const enqueue = b.fn({
  args: {
    record: b.any,
    dispatch: b.callable,
    priority: b.i32,
    prioritySource: b.any,
    isContinuation: b.bool,
    abortSource: b.any,
    delay: b.f64,
  },
  returns: b.f64,
  capability: "heap",
  uses: keptForDispatch,
});

export const setPriority = b.fn({ args: { source: b.any, priority: b.i32 }, uses: { source: table.inspected } });

export const liveCount = b.fn({ returns: b.f64 });

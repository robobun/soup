// Port of node's lib/internal/async_context_frame.js surface for
// --expose-internals consumers (vendored node tests) and for Bun's own
// built-ins that need to swap the active async-context frame around a
// callback — the JS-side equivalent of the native
// AsyncContextFrame::call / withAsyncContextIfNeeded.
//
// Bun tracks async context natively in the engine (AsyncLocalStorage rides
// JSC's async context), so context propagation is always enabled and the
// "frame" is the raw internal-field value (an even-length [ALS, value, ...]
// array or undefined) — see the comment at the top of node/async_hooks.ts.
// The Bun.ModuleGraph a frame chain is inside of, and the frame that entered its context:
// ModuleGraph.cpp walks the chain (AsyncLocalStorage's frames say nothing about graphs).
const moduleGraphOfFrame = $newCppFunction("ModuleGraph.cpp", "jsFunctionModuleGraphOfFrame", 1);
const moduleGraphFrameOfFrame = $newCppFunction("ModuleGraph.cpp", "jsFunctionModuleGraphFrameOfFrame", 1);

type Frame = import("../node/async_hooks").Frame;

// `head` without the frame that holds the scheduling state of a task (internal/scheduler.ts), whose storage is field 1
// of `$asyncContext`. Frames above it can be shared, so they are copied. An AsyncLocalStorage reads the same from the
// result at that moment: masks stay, as in copyUntil() of node:async_hooks. With a frame left out, the head of the
// result is another object than `head`, and the disable() of an AsyncLocalStorage masks only the head that is current.
// A callback that was kept with the result before that disable() still reads the store.
// SchedulerBinding.cpp has the same for native code.
function withoutSchedulingState(head: Frame): Frame | undefined {
  const storage = $getInternalField($asyncContext, 1);
  let found = head;
  while (found.storage !== storage) {
    const prev = found.prev;
    if (prev === undefined) return head;
    found = prev;
  }
  let below = found.prev;
  if (found === head) {
    if (below === undefined || below.masked === found.masked) return below;
    return newFrame(below.storage, below.value, below.prev, found.masked);
  }
  const above: Frame[] = [];
  for (let frame = head; frame !== found; frame = frame.prev!) $arrayPush(above, frame);
  for (let i = above.length - 1; i >= 0; i--) {
    const frame = above[i];
    below = newFrame(frame.storage, frame.value, below, frame.masked);
  }
  return below;
}

function newFrame(storage: Frame["storage"], value: unknown, prev: Frame | undefined, masked: Frame["masked"]): Frame {
  return { __proto__: null, storage, value, prev, masked } as unknown as Frame;
}

const AsyncContextFrame = {
  enabled: true,
  current() {
    return $getInternalField($asyncContext, 0);
  },
  /**
   * current() for a callback that is kept and runs later. Such a callback is no part of the `scheduler` task that
   * keeps it, so the scheduling state of that task is left out. Field 1 of `$asyncContext` is undefined until a task
   * has one: a caller on a hot path tests it before it asks for this module. In a context that has such a state, the
   * result is not the frame that is current, so an AsyncLocalStorage.disable() that follows does not reach the
   * callback.
   */
  capture() {
    const frame = $getInternalField($asyncContext, 0);
    if (frame === undefined || $getInternalField($asyncContext, 1) === undefined) return frame;
    return withoutSchedulingState(frame);
  },
  /**
   * The frame a Bun.ModuleGraph's context was entered with, when the running script is inside
   * one. What something long-lived `run()`s its later work in so that the work is that graph's,
   * without keeping the AsyncLocalStorage stores of whoever happened to create it, or the
   * scheduling state of a task that the graph's context was entered in.
   */
  currentGraphFrame() {
    const frame = moduleGraphFrameOfFrame($getInternalField($asyncContext, 0));
    if (frame === undefined || $getInternalField($asyncContext, 1) === undefined) return frame;
    return withoutSchedulingState(frame);
  },
  /** The Bun.ModuleGraph whose context the running script is inside of, if any. */
  currentGraph() {
    return moduleGraphOfFrame($getInternalField($asyncContext, 0));
  },
  /** The Bun.ModuleGraph whose context `frame` (a current() or currentGraphFrame() of earlier) is inside of. */
  graphOf(frame) {
    return moduleGraphOfFrame(frame);
  },
  /** Install `frame` as the active async-context frame; returns the previous one. */
  exchange(frame) {
    const prev = $getInternalField($asyncContext, 0);
    $putInternalField($asyncContext, 0, frame);
    return prev;
  },
  /**
   * Call `fn` with `frame` installed as the active async-context frame,
   * restoring the previous frame afterwards. Fast-paths when `frame` is
   * already active (which includes the "no ALS in use anywhere" case where
   * both are undefined).
   */
  run<R>(frame, fn: (...args: any[]) => R, thisArg?: unknown, ...args: unknown[]): R {
    const prev = $getInternalField($asyncContext, 0);
    if (frame === prev) return fn.$apply(thisArg, args);
    $putInternalField($asyncContext, 0, frame);
    try {
      return fn.$apply(thisArg, args);
    } finally {
      $putInternalField($asyncContext, 0, prev);
    }
  },
};

export default AsyncContextFrame;

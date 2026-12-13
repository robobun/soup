// The Prioritized Task Scheduling API: `scheduler`, `Scheduler`, `TaskController`, `TaskSignal`
// and `TaskPriorityChangeEvent`.
// https://wicg.github.io/scheduling-apis/
//
// The queues are native (src/jsc/webcore/scheduler.rs), one set for every global of a thread.
// What is here is per global: the classes, the argument checks, the priority of a TaskSignal,
// and `dispatch()`, which native code calls when it is the turn of a task.

// This module loads when a program first reads one of the five globals, and that can be while a
// test library has its own classes of these names on the global object (happy-dom's
// registrator). These are the ones of the realm.
const {
  0: Event,
  1: DOMException,
  2: AbortController,
  3: NativeAbortSignal,
  4: isPerformingMicrotaskCheckpoint,
  5: stateStorage,
} = $cpp("SchedulerBinding.cpp", "createSchedulerBinding") as [
  typeof globalThis.Event,
  typeof globalThis.DOMException,
  typeof globalThis.AbortController,
  typeof globalThis.AbortSignal,
  () => boolean,
  Frame["storage"] & { running: SchedulingState | undefined },
];

type TaskPriority = "user-blocking" | "user-visible" | "background";
type AnySignal = AbortSignal;
type Frame = import("../node/async_hooks").Frame;

/** What yield() inherits from the task it is called in. */
interface SchedulingState {
  /** The priority, when no `prioritySource` decides it. */
  priority: number;
  /** A TaskSignal whose priority can change. */
  prioritySource: AnySignal | undefined;
  /** A native AbortSignal: the signal of the task, or the one that aborts with it (see bridgeOf). */
  abortSource: AnySignal | undefined;
}

/** Rooted by native code alone, from enqueue() until the task has run, was aborted, or its context stops. */
interface TaskRecord {
  promise: Promise<unknown>;
  /** undefined for the continuation of yield(). */
  callback: (() => unknown) | undefined;
  state: SchedulingState | undefined;
  /** The async context postTask() was called in, without the scheduling state of the caller. */
  frame: Frame | undefined;
}

/** The value of an event handler attribute, and the listener that calls it. */
interface Handler {
  value: object;
  listener: (event: unknown) => unknown;
}

interface SignalState {
  priority: number;
  /** While setPriority() fires its events: the one it fired last, at this signal or at one that follows it. */
  changing: InstanceType<typeof Event> | undefined;
  /** TaskSignal.any() made it. Without a `source` its priority is fixed. */
  dependent: boolean;
  /** The signal of a TaskController that a dependent signal follows. */
  source: WeakRef<AnySignal> | undefined;
  /** What `source` is in the signals that follow this one. */
  self: WeakRef<AnySignal> | undefined;
  /** The signals that follow this one, in the order they were made. */
  dependents: WeakRef<AnySignal>[] | undefined;
  /** The length of `dependents` at which the collected ones are taken out. */
  sweepAt: number;
  handler: Handler | undefined;
}

/**
 * The id of the entry. 0 once the context of the running script has stopped: nothing was
 * queued, and the promise stays pending. -1 when `abortSource` is a native signal that has
 * fired: nothing was queued, and post() rejects the promise.
 */
const enqueue: (
  record: TaskRecord,
  dispatcher: typeof dispatch,
  priority: number,
  prioritySource: AnySignal | undefined,
  isContinuation: boolean,
  abortSource: AnySignal | undefined,
  delay: number,
) => number = $bindgen("Scheduler.bind.ts", "enqueue");
const setQueuePriority: (source: AnySignal, priority: number) => void = $bindgen("Scheduler.bind.ts", "setPriority");

const setPrototypeOf = Object.setPrototypeOf;
// Under --trim a removed binding is a stand-in (src/jsc/bindings/RemovedFeature.cpp). Its members have no
// descriptors, and calling it throws ERR_FEATURE_REMOVED, so it stands in for the getter too.
const getterOf = (constructor: any, name: string): ((this: any) => any) =>
  Object.getOwnPropertyDescriptor(constructor.prototype, name)?.get ?? constructor;
const getControllerSignal = getterOf(AbortController, "signal");
const abort = AbortController.prototype.abort;
const getAborted = getterOf(NativeAbortSignal, "aborted");
const getReason = getterOf(NativeAbortSignal, "reason");
const abortSignalAny = NativeAbortSignal.any;
const { addEventListener, removeEventListener, dispatchEvent } = NativeAbortSignal.prototype;
const preventDefault = Event.prototype.preventDefault;
const getEventPhase = getterOf(Event, "eventPhase");
// As they are when the module loads. What a program stores over the global or the method later is not called.
const SafeWeakRef = WeakRef;
const deref: (this: WeakRef<AnySignal>) => AnySignal | undefined = WeakRef.prototype.deref;
const { get: weakMapGet, set: weakMapSet } = WeakMap.prototype;

// The numbers native code ranks by.
const kBackground = 0;
const kUserVisible = 1;
const kUserBlocking = 2;
const priorityNames: TaskPriority[] = ["background", "user-visible", "user-blocking"];

// What native code tells dispatch(). 0: it is the turn of the task.
const kAborted = 1;

const kConstruct = Symbol("kConstruct");

function toPriority(value: unknown, what: string): number {
  const name = `${value}`;
  if (name === "user-visible") return kUserVisible;
  if (name === "user-blocking") return kUserBlocking;
  if (name === "background") return kBackground;
  throw new TypeError(`${what} must be one of 'user-blocking', 'user-visible' or 'background'`);
}

// WebIDL `[EnforceRange] unsigned long long`.
function toDelay(value: unknown): number {
  const number = +(value as any);
  // Truncated. NaN and the infinities give NaN, which the range refuses.
  const integer = number - (number % 1);
  if (!(integer >= 0 && integer <= 9007199254740991)) {
    throw new TypeError(`Value ${number} is outside the range [0, 9007199254740991]`);
  }
  return integer + 0;
}

// The constructor returns the object it is given, so a class that extends this one puts its private fields on it.
class ReturnOverride {
  constructor(object: object) {
    return object;
  }
}

// A TaskSignal is a native AbortSignal that has its state in this private field, which only this class can add.
class TaskSignalBrand extends ReturnOverride {
  #state: SignalState;

  constructor(signal: AnySignal, state: SignalState) {
    super(signal);
    this.#state = state;
  }

  /** undefined for what is no TaskSignal, whatever its prototype is. */
  static stateOf(value: unknown): SignalState | undefined {
    return $isObject(value) && #state in value ? value.#state : undefined;
  }
}
const signalStateOf = TaskSignalBrand.stateOf;

function newSignalState(priority: number, dependent: boolean): SignalState {
  return {
    priority,
    changing: undefined,
    dependent,
    source: undefined,
    self: undefined,
    dependents: undefined,
    sweepAt: 16,
    handler: undefined,
  };
}

function hasFixedPriority(state: SignalState): boolean {
  if (!state.dependent) return false;
  const source = state.source;
  return source === undefined || deref.$call(source) === undefined;
}

// A timeout of node:vm that ends a listener ends setPriority() with it, and no `finally` runs. Native code has
// stopped dispatching the event by then, which is how a change that was cut differs from one that goes on.
function isChanging(state: SignalState): boolean {
  const event = state.changing;
  return event !== undefined && getEventPhase.$call(event) !== 0;
}

// Takes the collected ones out. Into a new array: a termination can end the loop half way, as it can end a change.
function sweepDependents(state: SignalState, dependents: WeakRef<AnySignal>[]): WeakRef<AnySignal>[] {
  const live: WeakRef<AnySignal>[] = [];
  for (let i = 0; i < dependents.length; i++) {
    if (deref.$call(dependents[i]) !== undefined) $arrayPush(live, dependents[i]);
  }
  state.sweepAt = live.length > 8 ? live.length * 2 : 16;
  return (state.dependents = live);
}

function addDependent(sourceState: SignalState, dependent: AnySignal): void {
  let dependents = sourceState.dependents;
  if (dependents === undefined) {
    sourceState.dependents = [new SafeWeakRef(dependent)];
    return;
  }
  // Not while signalPriorityChange() walks them: it sweeps the array it walked, and this signal has to be in it.
  if (dependents.length >= sourceState.sweepAt && !isChanging(sourceState)) {
    dependents = sweepDependents(sourceState, dependents);
  }
  $arrayPush(dependents, new SafeWeakRef(dependent));
}

class TaskPriorityChangeEvent extends Event {
  #previousPriority: TaskPriority;

  constructor(type: string, priorityChangeEventInitDict: Bun.EventInit & { previousPriority: TaskPriority }) {
    if (arguments.length < 2) throw new TypeError("Not enough arguments");
    // `Event` throws for an init that is not an object.
    super(type, priorityChangeEventInitDict);
    const previousPriority =
      priorityChangeEventInitDict == null ? undefined : priorityChangeEventInitDict.previousPriority;
    if (previousPriority === undefined) {
      throw new TypeError("Member TaskPriorityChangeEventInit.previousPriority is required");
    }
    this.#previousPriority =
      priorityNames[toPriority(previousPriority, "TaskPriorityChangeEventInit.previousPriority")];
  }

  get previousPriority(): TaskPriority {
    if (!(#previousPriority in this)) throw $ERR_INVALID_THIS("TaskPriorityChangeEvent");
    return this.#previousPriority;
  }
}

// One step of setPriority(): the priority of one signal, the rank of its queued tasks, and its event.
function changePriority(signal: AnySignal, state: SignalState, priority: number, sourceState: SignalState): void {
  const init = { __proto__: null, previousPriority: priorityNames[state.priority] };
  state.priority = priority;
  setQueuePriority(signal, priority);
  const event = new TaskPriorityChangeEvent("prioritychange", init as any);
  sourceState.changing = event;
  dispatchEvent.$call(signal, event);
}

// https://wicg.github.io/scheduling-apis/#tasksignal-signal-priority-change
function signalPriorityChange(signal: AnySignal, state: SignalState, priority: number): void {
  if (isChanging(state)) {
    throw new DOMException("Cannot change the priority while a prioritychange event is dispatched", "NotAllowedError");
  }
  if (state.priority === priority) return;
  try {
    changePriority(signal, state, priority, state);
    const dependents = state.dependents;
    if (dependents !== undefined) {
      // Only the ones that follow by now, as in Chromium (db073cce765d; Chrome 153 went on to the new ones). A new
      // one made from a signal that is still to come keeps the old priority until the next change: were it to get
      // its event here, listeners that each make one more would keep this from ever returning.
      const { length } = dependents;
      let collected = false;
      for (let i = 0; i < length; i++) {
        const dependent = deref.$call(dependents[i]);
        if (dependent === undefined) {
          collected = true;
          continue;
        }
        const dependentState = signalStateOf(dependent)!;
        // One made during the event of the signal has the new priority already.
        if (dependentState.priority !== priority) changePriority(dependent, dependentState, priority, state);
      }
      // addDependent() leaves the collected ones in while this walks. A walk that is cut must not leave some twice.
      if (collected) sweepDependents(state, dependents);
    }
  } finally {
    state.changing = undefined;
  }
}

// `new TaskSignal()` throws: the constructor of AbortSignal is illegal.
class TaskSignal extends NativeAbortSignal {
  static any(signals: Iterable<AbortSignal>, init: { priority?: TaskPriority | TaskSignal } | undefined = undefined) {
    if (arguments.length === 0) throw new TypeError("Not enough arguments");
    const result = abortSignalAny.$call(NativeAbortSignal, signals);
    let priority = kUserVisible;
    let source: AnySignal | undefined;
    let sourceState: SignalState | undefined;
    if (init != null) {
      if (!$isObject(init)) throw new TypeError("TaskSignalAnyInit must be an object");
      const given = init.priority;
      if (given !== undefined) {
        // A TaskSignal is a native AbortSignal that has a priority. Anything else is read as a TaskPriority.
        sourceState = signalStateOf(given);
        if (sourceState === undefined) {
          priority = toPriority(given, "TaskSignalAnyInit.priority");
        } else {
          source = given as AnySignal;
          priority = sourceState.priority;
        }
      }
    }
    setPrototypeOf(result, TaskSignal.prototype);
    const state = newSignalState(priority, true);
    new TaskSignalBrand(result, state);
    if (sourceState !== undefined && !hasFixedPriority(sourceState)) {
      if (sourceState.dependent) {
        // It follows what its source follows.
        state.source = sourceState.source;
        sourceState = signalStateOf(deref.$call(sourceState.source!))!;
      } else {
        state.source = sourceState.self ??= new SafeWeakRef(source!);
      }
      addDependent(sourceState, result);
    }
    return result as TaskSignal;
  }

  get priority(): TaskPriority {
    const state = signalStateOf(this);
    if (state === undefined) throw $ERR_INVALID_THIS("TaskSignal");
    return priorityNames[state.priority];
  }

  get onprioritychange(): object | null {
    const state = signalStateOf(this);
    if (state === undefined) throw $ERR_INVALID_THIS("TaskSignal");
    const handler = state.handler;
    return handler === undefined ? null : handler.value;
  }
  // https://html.spec.whatwg.org/multipage/webappapis.html#event-handler-attributes
  set onprioritychange(value: unknown) {
    const state = signalStateOf(this);
    if (state === undefined) throw $ERR_INVALID_THIS("TaskSignal");
    const handler = state.handler;
    // A value that is not an object is null, and null takes the listener away: the next value
    // is called after the listeners that were added in between.
    if (!$isObject(value)) {
      if (handler !== undefined) {
        state.handler = undefined;
        removeEventListener.$call(this, "prioritychange", handler.listener);
      }
      return;
    }
    // Another value takes the place that the first one has among the listeners.
    if (handler !== undefined) {
      handler.value = value;
      return;
    }
    const added: Handler = {
      value,
      // https://html.spec.whatwg.org/multipage/webappapis.html#the-event-handler-processing-algorithm
      listener: event => {
        const current = added.value;
        // An object that is not a function is kept, and nothing calls it.
        if (!$isCallable(current)) return;
        const result = (current as (event: unknown) => unknown).$call(this, event);
        if (result === false) preventDefault.$call(event);
        // The dispatch reports a promise that rejects, as it does for `onabort`.
        return result;
      },
    };
    addEventListener.$call(this, "prioritychange", added.listener);
    state.handler = added;
  }
}

class TaskController extends AbortController {
  #signal: AnySignal;

  constructor(init: { priority?: TaskPriority } | undefined = undefined) {
    let priority = kUserVisible;
    if (init != null) {
      if (!$isObject(init)) throw new TypeError("TaskControllerInit must be an object");
      const given = init.priority;
      if (given !== undefined) priority = toPriority(given, "TaskControllerInit.priority");
    }
    super();
    const signal = getControllerSignal.$call(this);
    setPrototypeOf(signal, TaskSignal.prototype);
    new TaskSignalBrand(signal, newSignalState(priority, false));
    this.#signal = signal;
  }

  setPriority(priority: TaskPriority): void {
    if (!$isObject(this) || !(#signal in this)) throw $ERR_INVALID_THIS("TaskController");
    if (arguments.length === 0) throw new TypeError("Not enough arguments");
    const signal = this.#signal;
    signalPriorityChange(signal, signalStateOf(signal)!, toPriority(priority, "priority"));
  }
}

// What yield() inherits in a task that was posted without a signal.
const fixedStates: SchedulingState[] = [
  { priority: kBackground, prioritySource: undefined, abortSource: undefined },
  { priority: kUserVisible, prioritySource: undefined, abortSource: undefined },
  { priority: kUserBlocking, prioritySource: undefined, abortSource: undefined },
];

// The scheduling state of a task is the value of one frame of the async context (node/async_hooks.ts has
// the chain), so `await`, promise reactions, queueMicrotask() and thenables carry it. `stateStorage` is the
// storage of that frame. It is no AsyncLocalStorage and no Bun.ModuleGraph, so their code never drops the
// frame. Native code made it: its `running` is the state of the task whose callback is on the stack, which
// the fake clock of bun:test takes out while it runs a callback (SchedulerBinding.cpp).
// The realm has one for good.
const asyncContext = $asyncContext;
const setAsyncHooksEnabled = $newCppFunction("NodeAsyncHooks.cpp", "jsSetAsyncHooksEnabled", 1);
// The first task with a state other than the default one switches the capture of async contexts on, and
// puts `stateStorage` into field 1 of `asyncContext`. From then on, whatever keeps a callback with its async
// context leaves the frame of the state out: native code (AsyncContextFrame.cpp), and the built-in modules
// through capture() of internal/async_context_frame, which postTask() takes its context from too.
// A program that only calls yield(), or posts its tasks without options, never pays for either.
let capturesAsyncContexts = false;
const captureFrame = require("internal/async_context_frame").capture;

function newFrame(storage: Frame["storage"], value: unknown, prev: Frame | undefined, masked: Frame["masked"]): Frame {
  return { __proto__: null, storage, value, prev, masked } as unknown as Frame;
}

function frameOfState(head: Frame | undefined): Frame | undefined {
  for (let frame = head; frame !== undefined; frame = frame.prev) {
    if (frame.storage === stateStorage) return frame;
  }
  return undefined;
}

// The async context that the callback of a task runs in: the one of the postTask() call, without the
// state of the task that makes the call. The callback has the state of its own task.
function stateForPost(): Frame | undefined {
  return captureFrame();
}

// Calls the callback in the async context of its postTask() call, under a frame that has the state of the
// task, and resolves the promise there too: the then() of a thenable that it returns is a job of the task.
function runWithState(record: TaskRecord): void {
  const state = record.state!;
  let frame = record.frame;
  // yield() takes the default state where it finds none, so that state needs no frame.
  if (state !== fixedStates[kUserVisible]) {
    if (!capturesAsyncContexts) {
      capturesAsyncContexts = true;
      setAsyncHooksEnabled(true);
      $putInternalField(asyncContext, 1, stateStorage);
    }
    frame = newFrame(stateStorage, state, frame, frame === undefined ? undefined : frame.masked);
  }
  const previousFrame = $getInternalField(asyncContext, 0);
  const previousState = stateStorage.running;
  $putInternalField(asyncContext, 0, frame);
  stateStorage.running = state;
  try {
    const result = record.callback!.$call(undefined);
    if (!rejectIfAborted(record)) $resolvePromiseWithFirstResolvingFunctionCallCheck(record.promise, result);
  } finally {
    stateStorage.running = previousState;
    $putInternalField(asyncContext, 0, previousFrame);
  }
}

// What yield() inherits: the state in the async context. The callback of a task has it there, and so do the
// promise reactions, the queueMicrotask() callbacks and the then() of a thenable that continue the task. What
// is kept with its async context for later is kept without it (see `capturesAsyncContexts`). Where the async
// context has none, it is the state of the task whose callback is on the stack: an AsyncResource or a function
// that AsyncLocalStorage bound has put another async context in place for a call. A promise job is no such
// call, also when a checkpoint runs it inside that callback, as the one of HTMLRewriter for an async handler
// does: the job has what its own async context has, which is nothing.
function inheritedState(): SchedulingState | undefined {
  const found = frameOfState($getInternalField(asyncContext, 0));
  if (found !== undefined) return found.value as SchedulingState;
  const running = stateStorage.running;
  // The default state is what yield() takes where it finds none, so a program of default tasks makes no native call.
  if (running === undefined || running === fixedStates[kUserVisible]) return undefined;
  return isPerformingMicrotaskCheckpoint() ? undefined : running;
}

// For a signal that is no native AbortSignal: the signal of the one native AbortController that it has here. Its
// tasks follow that signal as they follow any native one, so script keeps nothing of a task.
const bridges = new WeakMap<AnySignal, AnySignal>();

// One "abort" listener on the signal fires the controller. Nothing counts the tasks, so it stays until the abort.
function bridgeOf(signal: AnySignal): AnySignal {
  const found: AnySignal | undefined = weakMapGet.$call(bridges, signal);
  // One that has fired is left from before a program set the signal back to not aborted.
  if (found !== undefined && !getAborted.$call(found)) return found;
  const controller = new AbortController();
  const bridge: AnySignal = getControllerSignal.$call(controller);
  const listener = () => {
    // Anyone can dispatch an "abort" event.
    if (!signal.aborted) return;
    // The signal is script: what its getter throws has to leave the tasks as they are.
    const reason = signal.reason;
    abort.$call(controller, reason);
    // Last: the tasks are rejected by now, whatever this throws.
    signal.removeEventListener("abort", listener);
  };
  signal.addEventListener("abort", listener);
  weakMapSet.$call(bridges, signal, bridge);
  return bridge;
}

// Duck typing, which the specification does not have: a DOM library of a test (happy-dom) has its own AbortSignal.
function isForeignSignal(value: any): boolean {
  return (
    $isObject(value) &&
    typeof value.aborted === "boolean" &&
    $isCallable(value.addEventListener) &&
    $isCallable(value.removeEventListener)
  );
}

function post(
  record: TaskRecord,
  priority: number,
  prioritySource: AnySignal | undefined,
  isContinuation: boolean,
  abortSource: AnySignal | undefined,
  delay: number,
): void {
  if (enqueue(record, dispatch, priority, prioritySource, isContinuation, abortSource, delay) === -1) {
    $rejectPromiseWithFirstResolvingFunctionCallCheck(record.promise, getReason.$call(abortSource));
  }
}

// A signal that fires while the callback runs rejects the promise through dispatch(). Native code cannot make that
// call at the stack limit, or before the abort steps go on after a timeout of node:vm, so the signal is asked here.
function rejectIfAborted(record: TaskRecord): boolean {
  const abortSource = record.state!.abortSource;
  if (abortSource === undefined || !getAborted.$call(abortSource)) return false;
  $rejectPromiseWithFirstResolvingFunctionCallCheck(record.promise, getReason.$call(abortSource));
  return true;
}

// Native code calls this: when it is the turn of the task, and when the native signal it follows
// aborts, which can be while the callback runs. The first to settle the promise wins.
function dispatch(record: TaskRecord, event: number, reason: unknown): void {
  const promise = record.promise;
  if (event === kAborted) {
    $rejectPromiseWithFirstResolvingFunctionCallCheck(promise, reason);
    return;
  }
  if (record.callback === undefined) {
    $resolvePromiseWithFirstResolvingFunctionCallCheck(promise, undefined);
    return;
  }
  try {
    runWithState(record);
  } catch (error) {
    if (!rejectIfAborted(record)) $rejectPromiseWithFirstResolvingFunctionCallCheck(promise, error);
  }
}

class Scheduler {
  constructor(token: symbol | undefined = undefined) {
    if (token !== kConstruct) throw $ERR_ILLEGAL_CONSTRUCTOR();
  }

  // https://wicg.github.io/scheduling-apis/#schedule-a-posttask-task
  postTask(
    callback: () => unknown,
    options: { delay?: number; priority?: TaskPriority; signal?: AbortSignal } | undefined = undefined,
  ): Promise<unknown> {
    const promise = $newPromise();
    // What an operation that returns a promise throws, `this` included, rejects the promise.
    try {
      if (this !== scheduler) throw $ERR_INVALID_THIS("Scheduler");
      if (arguments.length === 0) throw new TypeError("Not enough arguments");
      if (!$isCallable(callback)) throw new TypeError("The callback of Scheduler.postTask must be a function");
      let delay = 0;
      let priority = -1;
      let signal: AnySignal | undefined;
      let isNative = true;
      if (options != null) {
        if (!$isObject(options)) throw new TypeError("SchedulerPostTaskOptions must be an object");
        const givenDelay = options.delay;
        if (givenDelay !== undefined) delay = toDelay(givenDelay);
        const givenPriority = options.priority;
        if (givenPriority !== undefined) priority = toPriority(givenPriority, "SchedulerPostTaskOptions.priority");
        signal = options.signal;
        if (signal !== undefined) {
          isNative = $inheritsAbortSignal(signal);
          if (!isNative && !isForeignSignal(signal)) {
            throw new TypeError("SchedulerPostTaskOptions.signal must be an AbortSignal");
          }
        }
      }
      let prioritySource: AnySignal | undefined;
      if (priority === -1) {
        priority = kUserVisible;
        const signalState = signalStateOf(signal);
        if (signalState !== undefined) {
          priority = signalState.priority;
          if (!hasFixedPriority(signalState)) prioritySource = signal;
        }
      }
      const frame = stateForPost();
      // Checked last: a program can replace the calls above. For a native signal this only saves the call: enqueue()
      // looks at the signal itself, as a program can replace `getAborted` too, before this module loads.
      if (signal !== undefined && (isNative ? getAborted.$call(signal) : signal.aborted)) {
        const reason = isNative ? getReason.$call(signal) : signal.reason;
        $rejectPromiseWithFirstResolvingFunctionCallCheck(promise, reason);
        return promise;
      }
      const abortSource = signal === undefined || isNative ? signal : bridgeOf(signal);
      const state = signal === undefined ? fixedStates[priority] : { priority, prioritySource, abortSource };
      const record: TaskRecord = { promise, callback, state, frame };
      post(record, priority, prioritySource, false, abortSource, delay);
    } catch (error) {
      $rejectPromiseWithFirstResolvingFunctionCallCheck(promise, error);
    }
    return promise;
  }

  // https://wicg.github.io/scheduling-apis/#schedule-a-yield-continuation
  yield(): Promise<void> {
    const promise = $newPromise<void>();
    try {
      if (this !== scheduler) throw $ERR_INVALID_THIS("Scheduler");
      let priority = kUserVisible;
      let prioritySource: AnySignal | undefined;
      let abortSource: AnySignal | undefined;
      const inherited = inheritedState();
      if (inherited !== undefined) {
        prioritySource = inherited.prioritySource;
        priority = prioritySource === undefined ? inherited.priority : signalStateOf(prioritySource)!.priority;
        abortSource = inherited.abortSource;
        // Checked last, as in postTask().
        if (abortSource !== undefined && getAborted.$call(abortSource)) {
          $rejectPromiseWithFirstResolvingFunctionCallCheck(promise, getReason.$call(abortSource));
          return promise;
        }
      }
      const record: TaskRecord = {
        promise,
        callback: undefined,
        // Not read. It keeps the signal that ranks the entry reachable, which is how setPriority() finds a follower.
        state: inherited,
        frame: undefined,
      };
      post(record, priority, prioritySource, true, abortSource, 0);
    } catch (error) {
      $rejectPromiseWithFirstResolvingFunctionCallCheck(promise, error);
    }
    return promise;
  }
}

// WebIDL attributes and operations are enumerable. Class members are not.
for (const [target, names, tag] of [
  [Scheduler.prototype, ["postTask", "yield"], "Scheduler"],
  [TaskController.prototype, ["setPriority"], "TaskController"],
  [TaskSignal.prototype, ["priority", "onprioritychange"], "TaskSignal"],
  [TaskSignal, ["any"], undefined],
  [TaskPriorityChangeEvent.prototype, ["previousPriority"], "TaskPriorityChangeEvent"],
] as const) {
  for (const name of names) {
    Object.defineProperty(target, name, { __proto__: null, enumerable: true });
  }
  if (tag !== undefined) {
    Object.defineProperty(target, Symbol.toStringTag, {
      __proto__: null,
      value: tag,
      writable: false,
      enumerable: false,
      configurable: true,
    });
  }
}

// The constructor is illegal: this is the only Scheduler of the global, and the only valid receiver.
const scheduler = new Scheduler(kConstruct);

export default { scheduler, Scheduler, TaskController, TaskSignal, TaskPriorityChangeEvent };

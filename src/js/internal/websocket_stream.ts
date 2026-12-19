// `WebSocketStream` and `WebSocketError`.
// https://github.com/whatwg/websockets/pull/48, the draft of the interface for the WebSockets standard. The tests of
// the web platform for it run as they are in test/js/web/websocket/wpt. UPSTREAM.md there lists where this, the
// draft and Chromium differ.
//
// A stream has a WebSocket to itself, which it hands to nobody. `createWebSocketForStream()` makes it
// (src/runtime/webcore/websocket/for_stream.rs). It is a WebSocket as `new WebSocket()` makes one, so the opening
// handshake, the closing handshake and its timeout, permessage-deflate, TLS and proxies are what they are there.
// What is here: the two promises, the two streams, and the two directions of backpressure.
// - Reading: the socket is paused when the messages that wait in the readable stream reach `kReadBudget`, and
//   `pull` resumes it.
// - Writing: `sendForStream()` says whether a message is left in the send queue. If it is, the promise of the
//   write waits for `handlers.drain`, which native code calls when the queue is empty.

// This module loads when a program first reads one of the two globals, or one of the two exports of "undici", and
// that can be while a test library has its own classes on the global object (happy-dom's registrator). These are
// the ones of the realm.
const {
  0: DOMException,
  1: NativeWebSocket,
  2: NativeAbortSignal,
  3: ReadableStream,
  4: WritableStream,
  5: ReadableStreamDefaultController,
  6: WritableStreamDefaultController,
  7: queueTask,
} = $cpp("WebSocketStreamBinding.cpp", "createWebSocketStreamBinding") as [
  typeof globalThis.DOMException,
  typeof globalThis.WebSocket,
  typeof globalThis.AbortSignal,
  typeof globalThis.ReadableStream,
  typeof globalThis.WritableStream,
  typeof globalThis.ReadableStreamDefaultController,
  typeof globalThis.WritableStreamDefaultController,
  (callback: (argument: any) => void, argument: unknown) => unknown,
];

type Socket = WebSocket;
type Chunk = string | Uint8Array<ArrayBuffer>;

interface CloseInfo {
  closeCode: number | null;
  reason: string;
}

const createSocket: (url: string, options: object, owner: Connection, handlers: object) => Socket = $bindgen(
  "WebSocket.bind.ts",
  "createWebSocketForStream",
);
// The URL that a stream connects to. What `new WebSocket()` refuses of a URL and of `options.protocols` is a
// "SyntaxError" DOMException here.
const validateURL: (url: string, options: object) => string = $bindgen("WebSocket.bind.ts", "validateForStream");
const sendMessage: (socket: Socket, chunk: unknown) => number = $bindgen("WebSocket.bind.ts", "sendForStream");
// What sendForStream() returns: the transport took the message, or a part of it waits in the send queue. Every
// other number is for a socket that is not open, where nothing is sent.
const kWhole = 1;
const kQueued = 2;

// Under --trim a removed binding is a stand-in (src/jsc/bindings/RemovedFeature.cpp). Its members have no
// descriptors, and calling it throws ERR_FEATURE_REMOVED, so it stands in for the getter too.
const getterOf = (constructor: any, name: string): ((this: any) => any) =>
  Object.getOwnPropertyDescriptor(constructor.prototype, name)?.get ?? constructor;
// The methods that this module calls on its own objects, as they are when it loads: what a program stores over one
// of them later is not called. The members of an event are read where it comes.
const { addEventListener, removeEventListener } = NativeAbortSignal.prototype;
const getAborted = getterOf(NativeAbortSignal, "aborted");
const getReason = getterOf(NativeAbortSignal, "reason");
const { close: closeSocket, terminate, pause, resume } = NativeWebSocket.prototype as any;
const getProtocol = getterOf(NativeWebSocket, "protocol");
const getExtensions = getterOf(NativeWebSocket, "extensions");
const getBufferedAmount = getterOf(NativeWebSocket, "bufferedAmount");
const { enqueue, close: closeReadableController, error: errorReadableController } = ReadableStreamDefaultController.prototype; // prettier-ignore
const getDesiredSize = getterOf(ReadableStreamDefaultController, "desiredSize");
const { error: errorWritableController } = WritableStreamDefaultController.prototype;
const getControllerSignal = getterOf(WritableStreamDefaultController, "signal");
const getByteLength = getterOf(ArrayBuffer, "byteLength");
const toWellFormed = String.prototype.toWellFormed;
const defineProperty = Object.defineProperty;
const SafeUint8Array = Uint8Array;

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

// The longest reason that fits in a Close frame behind the code.
const MAX_REASON_BYTES = 123;
// How much can wait in the readable stream before the socket stops reading: the code units of the text messages and
// the bytes of the binary ones, and one more for each message. Below it the socket answers pings and sees the end
// of the connection, whether or not a program reads.
const kReadBudget = 64 * 1024;
// Of this many writes in a row that could be fulfilled where they are made, because the transport took each of them
// whole or because nothing is sent any more, the last one waits for a task of its own. So a loop of writes lets
// timers and I/O run, and the Close frame of the peer is read.
const kMaxWholeWrites = 1024;

const kInspect = Symbol.for("nodejs.util.inspect.custom");
// The second argument of `new WebSocketError()` for an error that the connection makes: a server can close with a
// code that a program cannot send, such as 1001, and 1006 is no code of a frame at all.
const kFromConnection = Symbol("fromConnection");

function toUSVString(value: unknown): string {
  return toWellFormed.$call(`${value}`);
}

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.$charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    // `text` is well formed, so a lead surrogate has its trail behind it: four bytes for the two.
    else if (unit >= 0xd800 && unit <= 0xdbff) ((bytes += 4), i++);
    else bytes += 3;
  }
  return bytes;
}

// https://websockets.spec.whatwg.org/ "validate close code and reason" of the draft.
function validateCloseCodeAndReason(code: number | null, reason: string): void {
  if (code !== null && code !== 1000 && !(code >= 3000 && code <= 4999)) {
    throw new DOMException(
      `The close code must be either 1000, or between 3000 and 4999. ${code} is neither.`,
      "InvalidAccessError",
    );
  }
  if (utf8ByteLength(reason) > MAX_REASON_BYTES) {
    throw new DOMException(`The close reason must not be greater than ${MAX_REASON_BYTES} UTF-8 bytes.`, "SyntaxError");
  }
}

// WebIDL `WebSocketCloseInfo`: `[EnforceRange] unsigned short closeCode` and `USVString reason = ""`.
function toCloseInfo(value: unknown, name: string): CloseInfo {
  if (value === undefined || value === null) return { closeCode: null, reason: "" };
  if (!$isObject(value)) throw $ERR_INVALID_ARG_TYPE(name, "object", value);
  let closeCode: number | null = null;
  const givenCode = (value as any).closeCode;
  if (givenCode !== undefined) {
    const number = +givenCode;
    // NaN and the infinities compare false with everything.
    if (!(number > -1 && number < 65536)) {
      throw $ERR_INVALID_ARG_VALUE(`${name}.closeCode`, givenCode, "must be an integer from 0 to 65535");
    }
    closeCode = number | 0;
  }
  const givenReason = (value as any).reason;
  return { closeCode, reason: givenReason === undefined ? "" : toUSVString(givenReason) };
}

let createErrorOfConnection: (message: string, closeCode: number | null, reason: string) => WebSocketError;
// `null` if `value` is no WebSocketError.
let closeInfoOfError: (value: unknown) => CloseInfo | null;

class WebSocketError extends DOMException {
  #closeCode: number | null = null;
  #reason = "";

  constructor(message: string = "", init: Bun.WebSocketCloseInfo | undefined = undefined) {
    super(message, "WebSocketError");
    if ((init as unknown) === kFromConnection) return;
    const info = toCloseInfo(init, "init");
    validateCloseCodeAndReason(info.closeCode, info.reason);
    // A reason cannot be sent without a code.
    this.#closeCode = info.closeCode === null && info.reason !== "" ? 1000 : info.closeCode;
    this.#reason = info.reason;
  }

  get closeCode(): number | null {
    if (!(#closeCode in this)) throw $ERR_INVALID_THIS("WebSocketError");
    return this.#closeCode;
  }

  get reason(): string {
    if (!(#closeCode in this)) throw $ERR_INVALID_THIS("WebSocketError");
    return this.#reason;
  }

  // A DOMException prints its 25 legacy constants. This prints what a program looks for.
  [kInspect](_depth: number, options: object, inspect: (value: unknown, options: object) => string) {
    // Bun's formatter also asks the prototype.
    if (!(#closeCode in this)) return this;
    const shown: Record<string, unknown> = { message: this.message, closeCode: this.#closeCode, reason: this.#reason };
    const cause = (this as { cause?: unknown }).cause;
    if (cause !== undefined) shown.cause = cause;
    return `WebSocketError ${inspect(shown, options)}`;
  }

  static {
    createErrorOfConnection = (message, closeCode, reason) => {
      const error = new WebSocketError(message, kFromConnection as never);
      error.#closeCode = closeCode;
      error.#reason = reason;
      return error;
    };
    closeInfoOfError = value =>
      $isObject(value) && #closeCode in value ? { closeCode: value.#closeCode, reason: value.#reason } : null;
  }
}

/** What one stream has. Native code calls `handlers` on it, and it is the `this` of nothing that a program sees. */
class Connection {
  state = CONNECTING;
  /** `null` when the signal had aborted before the constructor ran, and after the connection has closed. */
  socket: Socket | null = null;
  opened: Promise<Bun.WebSocketOpenInfo> = $newPromise();
  closed: Promise<{ closeCode: number; reason: string }> = $newPromise();
  // A promise that no program has read is marked as handled before it is rejected: a program that waits for
  // `opened` alone must not end with an unhandled rejection of `closed`. One that was read is a promise as any other.
  openedWasRead = false;
  closedWasRead = false;
  wasEverConnected = false;
  handshakeAborted = false;
  signal: AbortSignal | undefined = undefined;
  /** A native AbortSignal. Every other one is script, and can throw where it is asked. */
  signalIsNative = false;
  onAbort: (() => void) | undefined = undefined;

  readableController: ReadableStreamDefaultController<Chunk> | null = null;
  /** Closed, errored or cancelled: nothing more is enqueued. */
  readableIsDone = false;
  /** The socket does not read, because `kReadBudget` of messages waits in the readable stream. */
  isPaused = false;
  /** The connection was lost while messages waited in the readable stream. It fails with this behind them. */
  hasHeldError = false;
  heldError: unknown = undefined;

  writableController: WritableStreamDefaultController | null = null;
  /** Closed or aborted by the program, or errored: the controller is not told again. */
  writableIsDone = false;
  /** What the writable stream was errored with. */
  writableError: unknown = undefined;
  /** Of a write that waits: for `handlers.drain` if its message is in the send queue, and for the end otherwise. */
  pendingWrite: Promise<void> | null = null;
  /** The Close frame of the peer came while a message was in the send queue. The close is not clean then. */
  hasUnwrittenData = false;
  /** The writes since one last waited. See `kMaxWholeWrites`. */
  wholeWrites = 0;
  /** Of `writable.close()`, until the connection is closed. */
  pendingClose: Promise<void> | null = null;

  /** Of the `error` event that comes before the `close` event of a connection that failed. */
  failure: string | undefined = undefined;
  failureCause: unknown = undefined;
}

function rejectOpened(connection: Connection, reason: unknown): void {
  if (!connection.openedWasRead) $pokePromiseAsHandled(connection.opened);
  $rejectPromise(connection.opened, reason);
}

function rejectClosed(connection: Connection, reason: unknown): void {
  if (!connection.closedWasRead) $pokePromiseAsHandled(connection.closed);
  $rejectPromise(connection.closed, reason);
}

// The last step where it is called: a signal that is no native one is script, and what it throws must not leave a
// promise of the stream pending.
function forgetSignal(connection: Connection): void {
  const { signal, onAbort } = connection;
  if (signal === undefined) return;
  connection.signal = connection.onAbort = undefined;
  if (connection.signalIsNative) removeEventListener.$call(signal, "abort", onAbort);
  else signal.removeEventListener("abort", onAbort!);
}

function closeReadable(connection: Connection): void {
  if (connection.readableIsDone) return;
  connection.readableIsDone = true;
  closeReadableController.$call(connection.readableController);
}

function errorReadable(connection: Connection, error: unknown): void {
  if (connection.readableIsDone) return;
  connection.readableIsDone = true;
  errorReadableController.$call(connection.readableController, error);
}

function errorWritable(connection: Connection, error: unknown): void {
  if (connection.writableIsDone) return;
  connection.writableIsDone = true;
  connection.writableError = error;
  errorWritableController.$call(connection.writableController, error);
}

function failReadable(connection: Connection): void {
  const error = connection.heldError;
  connection.heldError = undefined;
  errorReadable(connection, error);
}

function closedStreamError(): DOMException {
  return new DOMException("The WebSocketStream is closed and cannot be written to.", "InvalidStateError");
}

function resolveWrite(promise: Promise<void>): void {
  $resolvePromise(promise, undefined);
}

// What write() returns for a write that does not wait for the peer. See `kMaxWholeWrites`.
function writeWithoutWaiting(connection: Connection): Promise<void> | undefined {
  if (++connection.wholeWrites < kMaxWholeWrites) return undefined;
  connection.wholeWrites = 0;
  const promise = $newPromise<void>();
  queueTask(resolveWrite, promise);
  return promise;
}

// "Close the WebSocket" of the draft. What it throws is what validateCloseCodeAndReason() throws.
function closeConnection(connection: Connection, code: number | null, reason: string): void {
  validateCloseCodeAndReason(code, reason);
  switch (connection.state) {
    case CONNECTING:
      // The handshake fails: `opened` and `closed` are rejected where the socket says that it is closed.
      connection.state = CLOSING;
      terminate.$call(connection.socket);
      break;
    case OPEN:
      connection.state = CLOSING;
      // Without a code and a reason the Close frame has no payload. A reason needs a code.
      if (code === null && reason === "") closeSocket.$call(connection.socket);
      else closeSocket.$call(connection.socket, code ?? 1000, reason);
      break;
  }
}

// "Close using reason" of the draft, for writable.abort() and readable.cancel().
function closeUsingReason(connection: Connection, reason: unknown): void {
  const info = closeInfoOfError(reason);
  if (info !== null) {
    try {
      return closeConnection(connection, info.closeCode, info.reason);
    } catch {
      // An error of a connection can have a code that no program can send.
    }
  }
  closeConnection(connection, null, "");
}

// writable.abort() while a write waits. The rest of its message is not sent, and the connection is dropped: the
// promise of the write is rejected, so a program is free to send the message again.
function abortWaitingWrite(connection: Connection, reason: unknown): void {
  const pending = connection.pendingWrite;
  if (pending === null) return;
  connection.pendingWrite = null;
  if (connection.state === OPEN) connection.state = CLOSING;
  $rejectPromise(pending, reason);
  if (connection.socket !== null) terminate.$call(connection.socket);
}

/** The underlying source of `readable`. */
class Source {
  connection: Connection;

  constructor(connection: Connection) {
    this.connection = connection;
  }

  start(controller: ReadableStreamDefaultController<Chunk>) {
    this.connection.readableController = controller;
  }

  pull(controller: ReadableStreamDefaultController<Chunk>) {
    const connection = this.connection;
    if (connection.hasHeldError) {
      // Nothing waits any more: every message that came before the connection was lost has been read.
      if (getDesiredSize.$call(controller) !== kReadBudget) return;
      connection.hasHeldError = false;
      // In a task of its own. The read that took the last message is what calls this, and tee() hands that message
      // to its branches a microtask later: an error before that would take it from them.
      queueTask(failReadable, connection);
      return;
    }
    if (!connection.isPaused) return;
    connection.isPaused = false;
    if (connection.socket !== null) resume.$call(connection.socket);
  }

  cancel(reason: unknown) {
    const connection = this.connection;
    connection.readableIsDone = true;
    connection.hasHeldError = false;
    connection.heldError = undefined;
    closeUsingReason(connection, reason);
  }
}

/** The underlying sink of `writable`. */
class Sink {
  connection: Connection;

  constructor(connection: Connection) {
    this.connection = connection;
  }

  start(controller: WritableStreamDefaultController) {
    const connection = this.connection;
    connection.writableController = controller;
    // writable.abort() calls abort() below only when the write that is in flight has settled, and one that waits
    // for the peer to read may never do so. The signal of the controller says at once that the stream is aborted.
    const signal = getControllerSignal.$call(controller);
    addEventListener.$call(signal, "abort", () => abortWaitingWrite(connection, getReason.$call(signal)));
  }

  write(chunk: unknown) {
    const connection = this.connection;
    const socket = connection.socket;
    if (socket === null) return;
    switch (sendMessage(socket, chunk)) {
      case kQueued:
        connection.wholeWrites = 0;
        return (connection.pendingWrite = $newPromise<void>());
      case kWhole:
        return writeWithoutWaiting(connection);
    }
    // After the closing handshake has started nothing is sent, and the write is fulfilled, as the draft has it.
    if (connection.state !== OPEN) return writeWithoutWaiting(connection);
    // The socket has closed, and the `close` event that says so is still to come. It rejects this write. If the
    // write were fulfilled here, a loop of writes would not end where that event cannot come any more.
    return (connection.pendingWrite = $newPromise<void>());
  }

  close() {
    const connection = this.connection;
    connection.writableIsDone = true;
    closeConnection(connection, null, "");
    if (connection.state === CLOSED) return;
    return (connection.pendingClose = $newPromise<void>());
  }

  abort(reason: unknown) {
    const connection = this.connection;
    connection.writableIsDone = true;
    closeUsingReason(connection, reason);
  }
}

// What a stream reads from its source and its sink is theirs alone: `type` of `Object.prototype` is not.
Object.setPrototypeOf(Source.prototype, null);
Object.setPrototypeOf(Sink.prototype, null);

// Native code calls these two on a Connection.
const handlers = {
  __proto__: null,

  /** The send queue is empty, and a write waited for that. */
  drain(this: Connection) {
    const pending = this.pendingWrite;
    // What was left of a message when the peer closed still goes out, before the answer to the Close frame. It
    // stays unwritten for the verdict on the close, and `onClose` rejects its write.
    if (pending === null || this.hasUnwrittenData) return;
    this.pendingWrite = null;
    $resolvePromise(pending, undefined);
  },

  /** The Close frame of the peer has come. No message follows it, and none can be sent behind the answer to it. */
  conclude(this: Connection) {
    if (this.state === CLOSED || !this.wasEverConnected) return;
    this.state = CLOSING;
    closeReadable(this);
    if (!this.writableIsDone) errorWritable(this, closedStreamError());
    const pending = this.pendingWrite;
    if (pending === null) return;
    // Native code has flushed the send queue on its way here, and that says nothing to `drain`.
    if (getBufferedAmount.$call(this.socket) !== 0) {
      this.hasUnwrittenData = true;
      return;
    }
    this.pendingWrite = null;
    $resolvePromise(pending, undefined);
  },
};

// What the size() of the queuing strategy answers for the chunk that onMessage() enqueues.
let sizeOfChunk = 1;
const readStrategy = { __proto__: null, highWaterMark: kReadBudget, size: () => sizeOfChunk };

function onOpen(connection: Connection): void {
  if (connection.state !== CONNECTING) return;
  const socket = connection.socket!;
  connection.state = OPEN;
  connection.wasEverConnected = true;
  const readable = new ReadableStream<Chunk>(new Source(connection), readStrategy);
  const writable = new WritableStream<string | BufferSource>(new Sink(connection));
  $resolvePromise(connection.opened, {
    extensions: getExtensions.$call(socket),
    protocol: getProtocol.$call(socket),
    readable,
    writable,
  });
  // The signal is for the handshake alone.
  forgetSignal(connection);
}

function onMessage(connection: Connection, data: string | ArrayBuffer): void {
  if (connection.state !== OPEN || connection.readableIsDone) return;
  const controller = connection.readableController;
  if (typeof data === "string") {
    sizeOfChunk = data.length + 1;
    enqueue.$call(controller, data);
  } else {
    sizeOfChunk = getByteLength.$call(data) + 1;
    enqueue.$call(controller, new SafeUint8Array(data));
  }
  // What the socket has read already still comes, so this is asked once for all of it.
  if (connection.isPaused || getDesiredSize.$call(controller) > 0) return;
  connection.isPaused = true;
  pause.$call(connection.socket);
}

// "When the WebSocket connection is closed" of the draft.
function onClose(connection: Connection, code: number, reason: string, wasClean: boolean): void {
  connection.state = CLOSED;
  connection.socket = null;
  // The abort steps have settled the promises, and have let go of the signal.
  if (connection.handshakeAborted) return;
  const { failure, failureCause, pendingWrite, pendingClose } = connection;
  connection.pendingWrite = connection.pendingClose = null;
  const describe = (error: WebSocketError) => {
    if (failureCause !== undefined && failureCause !== null) {
      defineProperty(error, "cause", {
        __proto__: null,
        value: failureCause,
        writable: true,
        enumerable: false,
        configurable: true,
      });
    }
    return error;
  };
  if (!connection.wasEverConnected) {
    rejectOpened(
      connection,
      describe(new WebSocketError(failure ?? "The WebSocket connection was closed before it was established.")),
    );
  }
  if (wasClean && pendingWrite === null && !connection.hasUnwrittenData) {
    closeReadable(connection);
    if (!connection.writableIsDone) errorWritable(connection, closedStreamError());
    if (pendingClose !== null) $resolvePromise(pendingClose, undefined);
    $resolvePromise(connection.closed, { closeCode: code, reason });
    return forgetSignal(connection);
  }
  const error = describe(
    createErrorOfConnection(failure ?? "The WebSocket connection was not closed cleanly.", code, reason),
  );
  if (connection.wasEverConnected) {
    if (connection.readableIsDone || getDesiredSize.$call(connection.readableController) === kReadBudget) {
      errorReadable(connection, error);
    } else {
      // An error empties the queue of a stream. The messages that came before the connection was lost are not
      // lost with it: `pull` errors the stream when they have been read.
      connection.hasHeldError = true;
      connection.heldError = error;
    }
    errorWritable(connection, error);
    if (pendingClose !== null) $rejectPromise(pendingClose, error);
  }
  rejectClosed(connection, error);
  // Behind `closed`, as in Chromium: a program that waits for `closed` first has not looked at the write yet.
  if (pendingWrite !== null) $rejectPromise(pendingWrite, connection.writableError ?? error);
  forgetSignal(connection);
}

// The abort steps of the signal: they are for a handshake that has not ended.
function onAbort(connection: Connection, reason: unknown): void {
  if (connection.state !== CONNECTING) return;
  connection.state = CLOSING;
  connection.handshakeAborted = true;
  rejectOpened(connection, reason);
  rejectClosed(connection, reason);
  if (connection.socket !== null) terminate.$call(connection.socket);
  forgetSignal(connection);
}

// Duck typing, which the draft does not have: a DOM library of a test (happy-dom) has its own AbortSignal.
function isForeignSignal(value: any): boolean {
  return (
    $isObject(value) &&
    typeof value.aborted === "boolean" &&
    $isCallable(value.addEventListener) &&
    $isCallable(value.removeEventListener)
  );
}

// WebIDL `sequence<USVString>`.
function toProtocols(value: unknown): string[] {
  const protocols: string[] = [];
  if (value === undefined) return protocols;
  if (!$isObject(value)) throw $ERR_INVALID_ARG_TYPE("options.protocols", "Array", value);
  for (const protocol of value as Iterable<unknown>) $arrayPush(protocols, toUSVString(protocol));
  return protocols;
}

// `options.proxy` of `new WebSocket()`. There a value that names no proxy connects without one. Here it is
// refused, but for the four that say so: a connection that goes around the proxy it was to take says nothing.
function toProxy(proxy: any): string | object | undefined {
  if (proxy === undefined || proxy === null || proxy === false || proxy === "") return undefined;
  if (typeof proxy === "string") return proxy;
  if (!$isObject(proxy)) throw $ERR_INVALID_ARG_TYPE("options.proxy", ["string", "URL", "object"], proxy);
  if (!("url" in proxy)) {
    // A URL, of Bun or of a library, is its own text. Native code refuses the text of any other object.
    const text = `${proxy}`;
    if (text === "") throw $ERR_INVALID_ARG_VALUE("options.proxy", proxy, "must be the URL of the proxy");
    return text;
  }
  const url = proxy.url;
  const text = url === undefined || url === null ? "" : `${url}`;
  if (text === "") throw $ERR_INVALID_ARG_VALUE("options.proxy.url", url, "must be the URL of the proxy");
  return { __proto__: null, url: text, headers: proxy.headers, tls: proxy.tls };
}

class WebSocketStream {
  #url: string;
  #connection: Connection;

  constructor(url: string | URL, options: Bun.WebSocketStreamOptions | undefined = undefined) {
    if (arguments.length === 0) throw $ERR_MISSING_ARGS("url");
    const urlString = toUSVString(url);
    if (options !== undefined && options !== null && !$isObject(options)) {
      throw $ERR_INVALID_ARG_TYPE("options", "object", options);
    }
    // The members of a dictionary are read in the order of their names. `protocols` and `signal` are of the draft.
    // The others are what `new WebSocket(url, options)` takes here. It leaves out a value that it cannot use.
    const headers = options?.headers;
    if (headers !== undefined && headers !== null && !$isObject(headers)) {
      throw $ERR_INVALID_ARG_TYPE("options.headers", "object", headers);
    }
    const perMessageDeflate = options?.perMessageDeflate;
    if (perMessageDeflate !== undefined && typeof perMessageDeflate !== "boolean") {
      throw $ERR_INVALID_ARG_TYPE("options.perMessageDeflate", "boolean", perMessageDeflate);
    }
    const protocols = toProtocols(options?.protocols);
    const givenProxy = options?.proxy;
    const proxy = toProxy(givenProxy);
    const signal = options?.signal;
    const isNative = signal !== undefined && $inheritsAbortSignal(signal);
    if (signal !== undefined && !isNative && !isForeignSignal(signal)) {
      throw $ERR_INVALID_ARG_TYPE("options.signal", "AbortSignal", signal);
    }
    const tls = options?.tls;
    if (tls !== undefined && tls !== null && !$isObject(tls)) {
      throw $ERR_INVALID_ARG_TYPE("options.tls", "object", tls);
    }
    const href = (this.#url = validateURL(urlString, { __proto__: null, protocols }));
    // "ws+unix:" and "wss+unix:". `new WebSocket()` leaves the proxy out for them.
    if (proxy !== undefined && (href.$charCodeAt(2) === 0x2b || href.$charCodeAt(3) === 0x2b)) {
      throw $ERR_INVALID_ARG_VALUE("options.proxy", givenProxy, "cannot be used with a Unix domain socket");
    }
    const connection = (this.#connection = new Connection());

    if (signal !== undefined && (isNative ? getAborted.$call(signal) : signal.aborted)) {
      // Nothing is asked of the network.
      connection.state = CLOSED;
      connection.handshakeAborted = true;
      const reason = isNative ? getReason.$call(signal) : signal.reason;
      rejectOpened(connection, reason);
      rejectClosed(connection, reason);
      return;
    }

    if (signal !== undefined) {
      const abort = () => {
        // Anyone can dispatch an "abort" event at a signal that is not native.
        if (isNative ? getAborted.$call(signal) : signal.aborted) {
          onAbort(connection, isNative ? getReason.$call(signal) : signal.reason);
        }
      };
      connection.signal = signal;
      connection.signalIsNative = isNative;
      connection.onAbort = abort;
      // Before the socket: if the signal is script and throws here, no connection is left that nothing can close.
      if (isNative) addEventListener.$call(signal, "abort", abort);
      else signal.addEventListener("abort", abort);
    }

    const socketOptions: Record<string, unknown> = { __proto__: null, headers, protocols, proxy, tls };
    // A member that is `undefined` turns it off for `new WebSocket()`, as in the `ws` package.
    if (perMessageDeflate !== undefined) socketOptions.perMessageDeflate = perMessageDeflate;
    let socket: Socket;
    try {
      socket = createSocket(href, socketOptions, connection, handlers);
    } catch (error) {
      try {
        forgetSignal(connection);
      } catch {
        // The constructor throws what the socket refused.
      }
      throw error;
    }
    connection.socket = socket;
    // Nothing is read from the network until the readable stream asks for it.
    connection.isPaused = true;
    pause.$call(socket);
    addEventListener.$call(socket, "open", () => onOpen(connection));
    addEventListener.$call(socket, "message", (event: MessageEvent) => onMessage(connection, event.data));
    addEventListener.$call(socket, "error", (event: ErrorEvent) => {
      connection.failure = event.message;
      connection.failureCause = event.error;
      // The `close` event follows, but for a message that could not be made: a stream that went on would be one
      // message short, so the connection ends there. For a socket that has closed this does nothing.
      if (connection.state === OPEN) {
        connection.state = CLOSING;
        terminate.$call(socket);
      }
    });
    addEventListener.$call(socket, "close", (event: CloseEvent) =>
      onClose(connection, event.code, event.reason, event.wasClean),
    );
    // What reads the options can abort the signal, and the abort steps had no socket to end then.
    if (connection.handshakeAborted) terminate.$call(socket);
  }

  get url(): string {
    if (!(#connection in this)) throw $ERR_INVALID_THIS("WebSocketStream");
    return this.#url;
  }

  // What an attribute that is a promise throws, `this` included, rejects the promise.
  get opened(): Promise<Bun.WebSocketOpenInfo> {
    if (!(#connection in this)) return Promise.$reject($ERR_INVALID_THIS("WebSocketStream"));
    const connection = this.#connection;
    connection.openedWasRead = true;
    return connection.opened;
  }

  get closed(): Promise<{ closeCode: number; reason: string }> {
    if (!(#connection in this)) return Promise.$reject($ERR_INVALID_THIS("WebSocketStream"));
    const connection = this.#connection;
    connection.closedWasRead = true;
    return connection.closed;
  }

  close(closeInfo: Bun.WebSocketCloseInfo | undefined = undefined): void {
    if (!(#connection in this)) throw $ERR_INVALID_THIS("WebSocketStream");
    const info = toCloseInfo(closeInfo, "closeInfo");
    closeConnection(this.#connection, info.closeCode, info.reason);
  }

  // The members are getters of the prototype over private fields, which `console.log` does not print.
  [kInspect](_depth: number, options: object, inspect: (value: unknown, options: object) => string) {
    // Bun's formatter also asks the prototype.
    if (!(#connection in this)) return this;
    return `WebSocketStream ${inspect({ url: this.#url }, options)}`;
  }
}

// WebIDL attributes and operations are enumerable. Class members are not.
for (const [target, names, tag] of [
  [WebSocketStream.prototype, ["url", "opened", "closed", "close"], "WebSocketStream"],
  [WebSocketError.prototype, ["closeCode", "reason"], "WebSocketError"],
] as const) {
  for (const name of names) {
    defineProperty(target, name, { __proto__: null, enumerable: true });
  }
  defineProperty(target, Symbol.toStringTag, {
    __proto__: null,
    value: tag,
    writable: false,
    enumerable: false,
    configurable: true,
  });
}

export default { WebSocketStream, WebSocketError };

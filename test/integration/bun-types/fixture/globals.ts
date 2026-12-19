import * as fs from "fs";
import * as fsPromises from "fs/promises";
import { expectAssignable, expectType } from "./utilities";

// FileBlob
expectType<ReadableStream<Uint8Array>>(Bun.file("index.test-d.ts").stream());
expectType<Promise<ArrayBuffer>>(Bun.file("index.test-d.ts").arrayBuffer());
expectType<Promise<Uint8Array>>(Bun.file("index.test-d.ts").bytes());
expectType<Promise<string>>(Bun.file("index.test-d.ts").text());

expectType<number>(Bun.file("index.test-d.ts").size);
expectType<string>(Bun.file("index.test-d.ts").type);

// Hash
expectType<string>(new Bun.MD4().update("test").digest("hex"));
expectType<string>(new Bun.MD5().update("test").digest("hex"));
expectType<string>(new Bun.SHA1().update("test").digest("hex"));
expectType<string>(new Bun.SHA224().update("test").digest("hex"));
expectType<string>(new Bun.SHA256().update("test").digest("hex"));
expectType<string>(new Bun.SHA384().update("test").digest("hex"));
expectType<string>(new Bun.SHA512().update("test").digest("hex"));
expectType<string>(new Bun.SHA512_256().update("test").digest("hex"));

// Zlib Functions
expectType<Uint8Array>(Bun.deflateSync(new Uint8Array(128)));
expectType<Uint8Array>(Bun.gzipSync(new Uint8Array(128)));
expectType<Uint8Array>(
  Bun.deflateSync(new Uint8Array(128), {
    level: -1,
    memLevel: 8,
    strategy: 0,
    windowBits: 15,
  }),
);
expectType<Uint8Array>(Bun.gzipSync(new Uint8Array(128), { level: 9, memLevel: 6, windowBits: 27 }));
expectType<Uint8Array>(Bun.inflateSync(new Uint8Array(64))); // Pretend this is DEFLATE compressed data
expectType<Uint8Array>(Bun.gunzipSync(new Uint8Array(64))); // Pretend this is GZIP compressed data
expectAssignable<Bun.ZlibCompressionOptions>({ windowBits: -11 });

// Other
expectType<Promise<number>>(Bun.write("test.json", "lol"));
expectType<Promise<number>>(Bun.write("test.json", new ArrayBuffer(32)));
expectType<Promise<number>>(Bun.write("test.log", "line\n", { append: true }));
expectType<Promise<number>>(Bun.write(Bun.file("test.log"), Bun.file("other.log"), { append: true }));
expectType<Promise<number>>(Bun.file("test.log").write("line\n", { append: true }));
expectType<Bun.FileSink>(Bun.file("test.log").writer({ append: true }));
expectType<URL>(Bun.pathToFileURL("/foo/bar.txt"));
expectType<string>(Bun.fileURLToPath(new URL("file:///foo/bar.txt")));

// Testing ../fs.d.ts
expectType<string>(fs.readFileSync("./index.d.ts", { encoding: "utf-8" }).toString());
expectType<boolean>(fs.existsSync("./index.d.ts"));
expectType<void>(fs.accessSync("./index.d.ts"));
expectType<void>(fs.appendFileSync("./index.d.ts", "test"));
expectType<void>(fs.mkdirSync("./index.d.ts"));

// Testing ^promises.d.ts
expectType<string>((await fsPromises.readFile("./index.d.ts", { encoding: "utf-8" })).toString());
expectType<Promise<void>>(fsPromises.access("./index.d.ts"));
expectType<Promise<void>>(fsPromises.appendFile("./index.d.ts", "test"));
expectType<Promise<void>>(fsPromises.mkdir("./index.d.ts"));

Bun.env;

Bun.version;

setImmediate;
clearImmediate;
setInterval;
clearInterval;
setTimeout;
clearTimeout;

const arg = new AbortSignal();
arg;

const e = new CustomEvent("asdf");
console.log(e);

exports;
module.exports;

global.AbortController;
global.Bun;

const er = new DOMException();
er.name;
er.HIERARCHY_REQUEST_ERR;

new Request(new Request("https://example.com"), {});
new Request("", { method: "POST" });

Bun.sleepSync(1); // sleep for 1 ms (not recommended)
await Bun.sleep(1); // sleep for 1 ms (recommended)

Blob;
WebSocket;
Request;
Response;
Headers;
FormData;
URL;
URLSearchParams;
ReadableStream;
WritableStream;
TransformStream;
ByteLengthQueuingStrategy;
CountQueuingStrategy;
TextEncoder;
TextDecoder;
ReadableStreamDefaultReader;
ReadableStreamBYOBReader;
ReadableStreamDefaultController;
ReadableByteStreamController;
WritableStreamDefaultWriter;

declare function stuff(arg: Blob): any;
declare function stuff(arg: WebSocket): any;
declare function stuff(arg: Request): any;
declare function stuff(arg: Response): any;
declare function stuff(arg: Headers): any;
declare function stuff(arg: FormData): any;
declare function stuff(arg: URL): any;
declare function stuff(arg: URLSearchParams): any;
declare function stuff(arg: ReadableStream): any;
declare function stuff(arg: WritableStream): any;
declare function stuff(arg: TransformStream): any;
declare function stuff(arg: ByteLengthQueuingStrategy): any;
declare function stuff(arg: CountQueuingStrategy): any;
declare function stuff(arg: TextEncoder): any;
declare function stuff(arg: TextDecoder): any;
declare function stuff(arg: ReadableStreamDefaultReader): any;
declare function stuff(arg: ReadableStreamDefaultController): any;
declare function stuff(arg: WritableStreamDefaultWriter): any;

stuff("asdf" as any as Blob);

new ReadableStream();
new WritableStream();
new Worker("asdfasdf");
new Worker("asdfasdf").onmessage;
new File([{} as Blob], "asdf");
new Crypto();
new ShadowRealm();
new ErrorEvent("asdf");
new CloseEvent("asdf");
new MessageEvent("asdf");
new CustomEvent("asdf");
// new Loader();

const readableStream = new ReadableStream();
const writableStream = new WritableStream();

{
  const a = new ByteLengthQueuingStrategy({ highWaterMark: 0 });
  a.highWaterMark;
}
{
  const a = new ReadableStreamDefaultController();
  a.close();
}
{
  const a = new ReadableStreamDefaultReader(readableStream);
  await a.cancel();
}
{
  const a = new WritableStreamDefaultController();
  a.error();
}
{
  const a = new WritableStreamDefaultWriter(writableStream);
  await a.close();
}
{
  const a = new TransformStream();
  a.readable;
}
{
  const a = new TransformStreamDefaultController();
  a.enqueue("asdf");
}
{
  const a = new CountQueuingStrategy({ highWaterMark: 0 });
  a.highWaterMark;
}
{
  const a = new DOMException();
  a.DATA_CLONE_ERR;
}
{
  const a = new SubtleCrypto();
  await a.decrypt("asdf", new CryptoKey(), new Uint8Array());
}
{
  const a = new CryptoKey();
  a.algorithm;
}
{
  const a = new BuildError();
  a.level;
}
{
  const a = new ResolveError();
  a.level;
}
{
  const a = new AbortController();
  a;
}
{
  const a = new AbortSignal();
  a.aborted;
}
{
  const a = new Request("asdf");
  await a.json();
  a.cache;
}
{
  const a = new Response();
  await a.text();
  a.ok;
}
{
  const a = new FormData();
  a.delete("asdf");
  a.get("asdf");
  a.append("asdf", "asdf");
  a.set("asdf", "asdf");
  a.forEach((value, key) => {
    console.log(value, key);
  });
  a.entries();
  a.get("asdf");
  a.getAll("asdf");
  a.has("asdf");
  a.keys();
  a.values();
  a.toString();
}
{
  const a = new Headers();
  a.append("asdf", "asdf");
}
{
  const a = new EventTarget();
  a.dispatchEvent(new Event("asdf"));
}
{
  const a = new Event("asdf");
  a.bubbles;
  a.composedPath()[0];
}
{
  const a = new Blob();
  a.size;
}
{
  const a = new File(["asdf"], "stuff.txt ");
  a.name;
}
{
  performance.now();
}
{
  const a = new URL("asdf");
  a.host;
  a.href;
}
{
  new URLSearchParams();
  new URLSearchParams("");
  new URLSearchParams([]);
}
{
  const a = new TextDecoder();
  a.decode(new Uint8Array());
}
{
  const a = new TextEncoder();
  a.encode("asdf");
}
{
  const a = new BroadcastChannel("stuff");
  a.close();
}
{
  const a = new MessageChannel();
  a.port1;
  new MessageChannel().port1.addEventListener("message", console.log);
}
{
  const a = new MessagePort();
  a.close();
}

{
  var a!: RequestInit;
  a.mode;
  a.credentials;
}
{
  var b!: ResponseInit;
  b.status;
}
{
  const ws = new WebSocket("ws://www.host.com/path");
  ws.send("asdf");

  new WebSocket("url", {
    headers: { "Authorization": "my key" },
  });
}
{
  const events = new EventSource("http://localhost:3000/events");
  expectType<string>(events.url);
  expectType<boolean>(events.withCredentials);
  events.readyState === EventSource.OPEN;
  events.readyState === events.CLOSED;
  events.onopen = () => {};
  events.onmessage = event => {
    expectType<string>(event.lastEventId);
    event.data;
  };
  events.onerror = () => events.close();
  events.addEventListener("message", event => event.data);
  events.close();

  new EventSource(new URL("http://localhost:3000/events"), {
    withCredentials: true,
    headers: { Authorization: "Bearer token" },
  });
}
{
  const reader = new FileReader();
  reader.readyState === FileReader.EMPTY;
  reader.readyState === reader.DONE;
  expectType<string | ArrayBuffer | null>(reader.result);
  expectType<DOMException | null>(reader.error);
  reader.onload = event => {
    expectType<number>(event.loaded);
    expectType<number>(event.total);
    expectType<boolean>(event.lengthComputable);
  };
  reader.addEventListener("progress", event => event.loaded / event.total);
  reader.addEventListener("loadend", () => {}, { once: true });
  reader.readAsText(new Blob(["a"]), "utf-16le");
  reader.readAsArrayBuffer(Bun.file("index.test-d.ts"));
  reader.readAsDataURL(new File(["a"], "a.txt"));
  reader.readAsBinaryString(new Blob(["a"]));
  reader.abort();
  // @ts-expect-error a string is not a Blob
  reader.readAsText("a");

  const progress = new ProgressEvent("progress", { lengthComputable: true, loaded: 1, total: 2 });
  expectType<number>(progress.loaded);
  expectType<string>(progress.type);
  // @ts-expect-error loaded is a number
  new ProgressEvent("progress", { loaded: "1" });
}
{
  const rejection = new PromiseRejectionEvent("unhandledrejection", { promise: Promise.resolve(), reason: 1 });
  expectType<Promise<any>>(rejection.promise);
  expectType<boolean>(rejection.cancelable);
  // @ts-expect-error the promise is required
  new PromiseRejectionEvent("unhandledrejection", { reason: 1 });
  addEventListener("unhandledrejection", event => {
    expectType<PromiseRejectionEvent>(event);
    expectType<Promise<any>>(event.promise);
    event.preventDefault();
  });
  addEventListener("rejectionhandled", event => {
    expectType<PromiseRejectionEvent>(event);
  });
  onunhandledrejection = event => {
    expectType<PromiseRejectionEvent>(event);
    return false;
  };
  onrejectionhandled = null;
}
{
  expectType<Scheduler>(scheduler);
  scheduler instanceof Scheduler;
  // lib.dom.d.ts declares the result of postTask() as Promise<any>.
  type PostTaskResult<T> = Bun.__internal.LibDomIsLoaded extends true ? Promise<any> : Promise<T>;
  expectType(scheduler.postTask(() => 1)).is<PostTaskResult<number>>();
  expectType(scheduler.postTask(async () => "a", { priority: "background", delay: 10 })).is<PostTaskResult<string>>();
  expectType<Promise<void>>(scheduler.yield());

  const controller = new TaskController({ priority: "user-blocking" });
  expectType(controller.signal).is<TaskSignal>();
  const signal = controller.signal;
  expectType<Bun.TaskPriority>(signal.priority);
  controller.setPriority("background");
  controller.abort(new Error("stop"));
  scheduler.postTask(() => {}, { signal });
  scheduler.postTask(() => {}, { signal: AbortSignal.timeout(10), priority: "user-visible" });
  signal.onprioritychange = event => {
    expectType<TaskPriorityChangeEvent>(event);
    expectType<Bun.TaskPriority>(event.previousPriority);
  };
  signal.addEventListener("prioritychange", event => event.previousPriority);
  signal.addEventListener("abort", () => {}, { once: true });
  fetch("http://localhost:3000", { signal });
  AbortSignal.any([signal]);

  expectType<TaskSignal>(TaskSignal.any([signal], { priority: signal }));
  TaskSignal.any([], { priority: "background" });
  TaskSignal.any([AbortSignal.timeout(10)]);

  const change = new TaskPriorityChangeEvent("prioritychange", { previousPriority: "user-visible" });
  expectType<Bun.TaskPriority>(change.previousPriority);
  expectType<string>(change.type);

  // @ts-expect-error "high" is not a priority
  scheduler.postTask(() => {}, { priority: "high" });
  // @ts-expect-error the callback is required
  scheduler.postTask();
  // @ts-expect-error "low" is not a priority
  controller.setPriority("low");
  // @ts-expect-error previousPriority is required
  new TaskPriorityChangeEvent("prioritychange", {});
  // @ts-expect-error the priority is a string or a TaskSignal
  TaskSignal.any([], { priority: AbortSignal.timeout(10) });
}

atob("asf");
btoa("asdf");

setInterval(() => {}, 1000);
setTimeout(() => {}, 1000);
clearInterval(1);
clearTimeout(1);
setImmediate(() => {});
clearImmediate(1);

// WebSocketStream
{
  const stream = new WebSocketStream("wss://localhost:3000/feed", {
    protocols: ["v1", "v2"],
    signal: AbortSignal.timeout(1000),
    headers: { Authorization: "Bearer token" },
    tls: { rejectUnauthorized: false },
    proxy: "http://localhost:8080",
  });
  new WebSocketStream(new URL("ws://localhost:3000/feed"));
  expectType<string>(stream.url);
  const { readable, writable, protocol, extensions } = await stream.opened;
  expectType<ReadableStream<string | Uint8Array<ArrayBuffer>>>(readable);
  expectType<string>(protocol);
  expectType<string>(extensions);
  const writer = writable.getWriter();
  await writer.write("text");
  await writer.write(new Uint8Array(4));
  await writer.write(new ArrayBuffer(4));
  // @ts-expect-error a chunk is a string or a buffer
  await writer.write(1);
  for await (const message of readable) {
    expectType<string | Uint8Array<ArrayBuffer>>(message);
  }
  stream.close();
  stream.close({ closeCode: 4000, reason: "done" });
  const closed = await stream.closed;
  expectType<number>(closed.closeCode);
  expectType<string>(closed.reason);
  // @ts-expect-error a getter without a setter
  stream.url = "ws://localhost/";
  // @ts-expect-error protocols is a list
  new WebSocketStream("ws://localhost:3000", { protocols: "v1" });
  new WebSocketStream("ws://localhost:3000", { protocols: ["v1", "v2"] as const, perMessageDeflate: false });
  new WebSocketStream("ws://localhost:3000", { protocols: undefined, signal: undefined, perMessageDeflate: undefined });
  // @ts-expect-error it is a boolean
  new WebSocketStream("ws://localhost:3000", { perMessageDeflate: {} });
  stream.close({ closeCode: undefined, reason: undefined });

  const error = new WebSocketError("done", { closeCode: 4000, reason: "no more" });
  expectAssignable<DOMException>(error);
  expectType<number | null>(error.closeCode);
  expectType<string>(error.reason);
  expectType<string>(new WebSocketError().name);
  await readable.cancel(error);
  // @ts-expect-error WebSocketStream is not any
  WebSocketStream satisfies number;
  // @ts-expect-error WebSocketError is not any
  WebSocketError satisfies number;
}

const err = new Error("test");
err.cause = "asdf";
err.cause = new Error("asdf");
err.cause = new RangeError("asdf");
err.cause = new TypeError("asdf");
err.cause = new URIError("asdf");

expectType<unknown>(err.cause);
expectType<typeof Error>().is<ErrorConstructor>();

new Error("asdf", {
  cause: "asdf",
});

new Error("asdf", {
  cause: new Error("asdf"),
});

// Web Storage
sessionStorage.setItem("theme", "dark");
expectType<string | null>(sessionStorage.getItem("theme"));
expectType<string | null>(localStorage.key(0));
expectType<number>(localStorage.length);
localStorage.removeItem("theme");
sessionStorage.clear();
expectAssignable<Storage>(localStorage);
// @ts-expect-error a value is a string
sessionStorage.setItem("theme", 1);

// @ts-expect-error this interface is defined top level in globals.d.ts so we
// are making sure that .d.ts is a module and that anything top level doesn't
// leak to userland
expectType<BunConsumerConvenienceMethods>();

{
  const a = new Blob();
  expectType(a.slice()).is<Blob>();
  expectType(a.slice(1, 2, "text/plain")).is<Blob>();
}

expectType(await Promise.allKeyed({ count: Promise.resolve(1), text: "text" })).is<{ count: number; text: string }>();
expectType(await Promise.allSettledKeyed({ count: Promise.resolve(1), text: "text" })).is<{
  count: PromiseSettledResult<number>;
  text: PromiseSettledResult<string>;
}>();
declare const promisesByName: Readonly<Record<string, Promise<boolean>>>;
expectType(await Promise.allKeyed(promisesByName)).is<{ [name: string]: boolean }>();
// @ts-expect-error
Promise.allKeyed(1);
// @ts-expect-error
Promise.allSettledKeyed("text");

expectType<string>(navigator.language);
expectType<readonly string[]>(navigator.languages);
new Intl.NumberFormat(navigator.languages);
// @ts-expect-error the array is frozen
navigator.languages.push("en");
// @ts-expect-error a getter without a setter
navigator.language = "en";

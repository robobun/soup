// WebSocketStream and WebSocketError: https://github.com/whatwg/websockets/pull/48
// The tests of the web platform for them, websockets/stream/tentative, run as they are in ./wpt. Here is what those
// files do not ask, with servers that are made here. A case that is marked "WPT" asks more than its file does. The
// two files of that directory that wait for two seconds to see backpressure do not run: the cases for it here wait
// for what the peer says.
import { setSocketOptions } from "bun:internal-for-testing";
import { describe, expect, it } from "bun:test";
import { bunEnv, bunExe, isLinux, isWindows, tempDir, tls } from "harness";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTls from "node:tls";
import { inspect } from "node:util";
import undici, * as undiciNamespace from "undici";
import { createConnectProxy, ignoreAmbientNoProxy } from "./proxy-test-utils";
import { closedPort, createPeer, OP, showFrame, type RawSocket } from "./raw-peer";

type Stream = InstanceType<typeof WebSocketStream>;

/** A server that sends every message back, and selects the first subprotocol that is offered. */
function echoServer(
  options: { secure?: boolean; perMessageDeflate?: boolean; onRequest?: (req: Request) => void } = {},
) {
  return Bun.serve({
    port: 0,
    ...(options.secure ? { tls } : {}),
    fetch(req, server) {
      options.onRequest?.(req);
      const protocol = req.headers.get("sec-websocket-protocol")?.split(",")[0].trim();
      const headers = protocol ? { "Sec-WebSocket-Protocol": protocol } : undefined;
      if (server.upgrade(req, { headers })) return;
      return new Response("not a WebSocket request", { status: 400 });
    },
    websocket: {
      perMessageDeflate: options.perMessageDeflate ?? false,
      message(ws, message) {
        ws.send(message);
      },
    },
  });
}

const urlOf = (server: { port: number | undefined }, secure = false) =>
  `${secure ? "wss" : "ws"}://localhost:${server.port}/`;

/** The frames of the client up to its Close frame, which this returns. */
async function nextClose(connection: RawSocket) {
  for (;;) {
    const frame = await connection.nextFrame();
    if (!frame || frame.opcode === OP.close) return frame;
  }
}

/** The peer closes: its Close frame, then the answer of the client, then FIN. */
async function closeFromPeer(connection: RawSocket, code?: number, reason?: string) {
  connection.close(code, reason);
  await nextClose(connection);
  connection.end();
}

/** What a promise that must reject is rejected with. */
async function rejection(promise: Promise<unknown>): Promise<any> {
  return promise.then(
    value => {
      throw new Error(`expected a rejection, got ${Bun.inspect(value)}`);
    },
    error => error,
  );
}

/** A connection that echoes, for turns of the event loop that do I/O: what could have arrived in `count` of them, has. */
async function ioRoundtrips(clock: WebSocket, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    const { promise, resolve } = Promise.withResolvers<void>();
    clock.onmessage = () => resolve();
    clock.send("tick");
    await promise;
  }
}

async function openClock(url: string): Promise<WebSocket> {
  const clock = new WebSocket(url);
  await once(clock, "open");
  return clock;
}

function expectDOMException(error: unknown, name: string) {
  expect(error).toBeInstanceOf(DOMException);
  expect((error as DOMException).name).toBe(name);
}

function thrown(fn: () => unknown): any {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected an exception");
}

describe("the interface", () => {
  it("has the two globals, with the members of the draft", () => {
    expect(typeof WebSocketStream).toBe("function");
    expect(typeof WebSocketError).toBe("function");
    expect([WebSocketStream.name, WebSocketStream.length]).toEqual(["WebSocketStream", 1]);
    expect([WebSocketError.name, WebSocketError.length]).toEqual(["WebSocketError", 0]);
    expect(Object.keys(WebSocketStream.prototype).sort()).toEqual(["close", "closed", "opened", "url"]);
    expect(Object.keys(WebSocketError.prototype).sort()).toEqual(["closeCode", "reason"]);
    expect(Object.prototype.toString.call(WebSocketStream.prototype)).toBe("[object WebSocketStream]");
    expect(Object.getPrototypeOf(WebSocketError)).toBe(DOMException);
    expect(Object.getPrototypeOf(WebSocketError.prototype)).toBe(DOMException.prototype);
    for (const name of ["url", "opened", "closed"] as const) {
      const descriptor = Object.getOwnPropertyDescriptor(WebSocketStream.prototype, name)!;
      expect([name, typeof descriptor.get, descriptor.set]).toEqual([name, "function", undefined]);
    }
    // @ts-expect-error
    expect(() => WebSocketStream("ws://localhost/")).toThrow(TypeError);
  });

  it("a member is for an object of its class: a promise is rejected, and the other members throw", async () => {
    const getterOf = (prototype: object, name: string) => Object.getOwnPropertyDescriptor(prototype, name)!.get!;
    const invalidThis = { name: "TypeError", code: "ERR_INVALID_THIS" };
    for (const receiver of [
      {},
      WebSocketStream.prototype,
      Object.create(WebSocketStream.prototype),
      new WebSocketError(),
    ]) {
      expect(thrown(() => getterOf(WebSocketStream.prototype, "url").call(receiver))).toMatchObject(invalidThis);
      expect(thrown(() => WebSocketStream.prototype.close.call(receiver))).toMatchObject(invalidThis);
      // WebIDL: an attribute whose type is a promise does not throw.
      for (const name of ["opened", "closed"]) {
        const promise = getterOf(WebSocketStream.prototype, name).call(receiver);
        expect(promise).toBeInstanceOf(Promise);
        expect(await rejection(promise)).toMatchObject(invalidThis);
      }
    }
    for (const receiver of [{}, WebSocketError.prototype, new DOMException("x")]) {
      for (const name of ["closeCode", "reason"]) {
        expect(thrown(() => getterOf(WebSocketError.prototype, name).call(receiver))).toMatchObject(invalidThis);
      }
    }
    // What prints a prototype asks it for its members too.
    expect(Bun.inspect(WebSocketStream.prototype)).toContain("url: [Getter]");
    expect(Bun.inspect(WebSocketError.prototype)).toContain("closeCode: [Getter]");
    class Mine extends WebSocketStream {}
    expect(Bun.inspect(Mine.prototype)).toStartWith("Mine {");
  });

  it("the names are not enumerable on the global object, and a program can store over them", () => {
    for (const name of ["WebSocketStream", "WebSocketError"] as const) {
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, name)!;
      expect([name, descriptor.enumerable, descriptor.configurable]).toEqual([name, false, true]);
      // An accessor, which loads the class where it is first read.
      expect([name, typeof descriptor.get, typeof descriptor.set]).toEqual([name, "function", "function"]);
      expect(Object.keys(globalThis)).not.toContain(name);
      const original = globalThis[name];
      try {
        (globalThis as any)[name] = "mine";
        expect(globalThis[name] as unknown).toBe("mine");
        expect(Object.getOwnPropertyDescriptor(globalThis, name)).toEqual({
          value: "mine",
          writable: true,
          enumerable: false,
          configurable: true,
        });
      } finally {
        Object.defineProperty(globalThis, name, descriptor);
      }
      expect(globalThis[name]).toBe(original);
    }
  });

  // WPT constructor.any.js
  it("the constructor throws for an argument that is missing or of the wrong type", () => {
    const cases: [unknown[], string][] = [
      [[], "ERR_MISSING_ARGS"],
      [["ws://localhost/", true], "ERR_INVALID_ARG_TYPE"],
      [["ws://localhost/", { protocols: "hi" }], "ERR_INVALID_ARG_TYPE"],
      [["ws://localhost/", { protocols: null }], "ERR_INVALID_ARG_TYPE"],
      [["ws://localhost/", { signal: {} }], "ERR_INVALID_ARG_TYPE"],
      [["ws://localhost/", { signal: null }], "ERR_INVALID_ARG_TYPE"],
    ];
    for (const [args, code] of cases) {
      expect(thrown(() => new (WebSocketStream as any)(...args))).toMatchObject({ name: "TypeError", code });
    }
    expect(() => new WebSocketStream(Symbol("url") as any)).toThrow(TypeError);
    // The options of `undefined` and `null` are no options.
    for (const options of [undefined, null]) {
      const stream = new WebSocketStream("ws://localhost:1/", options as any);
      stream.close();
    }
  });

  it("the constructor throws a SyntaxError DOMException for a URL that is no WebSocket URL", () => {
    for (const url of ["invalid:", "not a url", "ftp://localhost/", "ws://localhost/#fragment", "ws://localhost/#"]) {
      expectDOMException(
        thrown(() => new WebSocketStream(url)),
        "SyntaxError",
      );
    }
    // Before it looks at the signal.
    expectDOMException(
      thrown(() => new WebSocketStream("invalid:", { signal: AbortSignal.abort() })),
      "SyntaxError",
    );
  });

  it("the constructor throws a SyntaxError DOMException for a subprotocol that is invalid or listed twice", () => {
    for (const protocols of [["a", "a"], ["chat", "CHAT"], ["a b"], [""], ["a,b"], ["é"], ["\ud800"]]) {
      expectDOMException(
        thrown(() => new WebSocketStream("ws://localhost/", { protocols })),
        "SyntaxError",
      );
    }
    // The URL is looked at first.
    expect(thrown(() => new WebSocketStream("invalid:", { protocols: ["a", "a"] })).message).toContain("scheme");
    // And the signal behind both.
    expectDOMException(
      thrown(() => new WebSocketStream("ws://localhost/", { protocols: ["a", "a"], signal: AbortSignal.abort() })),
      "SyntaxError",
    );
  });

  it("url is the URL that it connects to, with the scheme of a WebSocket", async () => {
    const aborted = { signal: AbortSignal.abort() };
    const urls = [
      ["ws://localhost:1/a?b=c", "ws://localhost:1/a?b=c"],
      ["http://localhost:1/a", "ws://localhost:1/a"],
      ["https://localhost/a", "wss://localhost/a"],
      ["WSS://LOCALHOST:443/%7e", "wss://localhost/%7e"],
      [new URL("ws://localhost:80/x/../y"), "ws://localhost/y"],
    ] as const;
    for (const [input, expected] of urls) {
      const stream = new WebSocketStream(input, aborted);
      expect(stream.url).toBe(expected);
      expectDOMException(await rejection(stream.opened), "AbortError");
    }
  });

  // WPT websocket-error.any.js
  describe("WebSocketError", () => {
    it("has the defaults of the draft", () => {
      const error = new WebSocketError();
      expect({ ...pick(error), code: error.code }).toEqual({
        name: "WebSocketError",
        message: "",
        closeCode: null,
        reason: "",
        code: 0,
      });
      expect(error).toBeInstanceOf(DOMException);
      expect(error).toBeInstanceOf(Error);
      expect(Object.prototype.toString.call(error)).toBe("[object WebSocketError]");
      expect(String(error)).toBe("WebSocketError");
    });

    it("takes a message, a close code and a reason", () => {
      expect(pick(new WebSocketError("message", { closeCode: 3456, reason: "reason" }))).toEqual({
        name: "WebSocketError",
        message: "message",
        closeCode: 3456,
        reason: "reason",
      });
      expect(pick(new WebSocketError("", { closeCode: 3333 }))).toMatchObject({ closeCode: 3333, reason: "" });
      expect(pick(new WebSocketError("", { closeCode: 1000 }))).toMatchObject({ closeCode: 1000, reason: "" });
      // A reason cannot be sent without a code.
      expect(pick(new WebSocketError("", { reason: "specified" }))).toMatchObject({
        closeCode: 1000,
        reason: "specified",
      });
      expect(pick(new WebSocketError(undefined, undefined))).toMatchObject({ message: "", closeCode: null });
      expect(pick(new WebSocketError("m", null as any))).toMatchObject({ message: "m", closeCode: null });
      // WebIDL conversions: DOMString, [EnforceRange] unsigned short, USVString.
      expect(pick(new WebSocketError(42 as any, { closeCode: "3000" as any, reason: 7 as any }))).toEqual({
        name: "WebSocketError",
        message: "42",
        closeCode: 3000,
        reason: "7",
      });
      expect(new WebSocketError("", { closeCode: 3000.9 }).closeCode).toBe(3000);
      expect(new WebSocketError("", { reason: "a\ud800b" }).reason).toBe("a\ufffdb");
    });

    it("throws for a close code or a reason that cannot be sent", () => {
      for (const closeCode of [999, 1001, 1005, 1006, 2999, 5000, 0, 65535]) {
        expectDOMException(
          thrown(() => new WebSocketError("", { closeCode })),
          "InvalidAccessError",
        );
      }
      for (const closeCode of [65536, -1, NaN, Infinity, "x", 1n]) {
        expect(() => new WebSocketError("", { closeCode: closeCode as any })).toThrow(TypeError);
      }
      expect(() => new WebSocketError("", true as any)).toThrow(TypeError);
      expectDOMException(
        thrown(() => new WebSocketError("", { closeCode: 1000, reason: "x".repeat(124) })),
        "SyntaxError",
      );
      // It is bytes of UTF-8 that are counted: 32 characters of 4 bytes.
      expectDOMException(
        thrown(() => new WebSocketError("", { reason: "🔌".repeat(32) })),
        "SyntaxError",
      );
      expect(new WebSocketError("", { reason: "x".repeat(123) }).reason).toHaveLength(123);
      expect(new WebSocketError("", { reason: "🔌".repeat(30) }).closeCode).toBe(1000);
    });

    it("can be extended, and prints what a program looks for", () => {
      class Mine extends WebSocketError {}
      const error = new Mine("mine", { closeCode: 4000 });
      expect(error).toBeInstanceOf(Mine);
      expect(pick(error)).toMatchObject({ closeCode: 4000, message: "mine" });
      // The name of the class is before the members, for console.log() and for util.inspect().
      const shown = "WebSocketError { message: 'why', closeCode: 4000, reason: 'r' }";
      expect(Bun.inspect(new WebSocketError("why", { closeCode: 4000, reason: "r" }))).toBe(shown);
      expect(inspect(new WebSocketError("why", { closeCode: 4000, reason: "r" }))).toBe(shown);
      expect(inspect({ error })).toBe("{\n  error: WebSocketError { message: 'mine', closeCode: 4000, reason: '' }\n}");
    });
  });
});

function pick(error: InstanceType<typeof WebSocketError>) {
  return { name: error.name, message: error.message, closeCode: error.closeCode, reason: error.reason };
}

describe("a connection", () => {
  // WPT constructor.any.js, read.any.js
  it("opened is fulfilled with the two streams, and a message comes back as it was sent", async () => {
    await using server = echoServer();
    const stream = new WebSocketStream(urlOf(server));
    expect(stream.url).toBe(urlOf(server));
    expect(stream.opened).toBe(stream.opened);
    expect(stream.closed).toBe(stream.closed);
    const info = await stream.opened;
    expect(Object.keys(info)).toEqual(["extensions", "protocol", "readable", "writable"]);
    const { readable, writable, extensions, protocol } = info;
    expect(readable).toBeInstanceOf(ReadableStream);
    expect(writable).toBeInstanceOf(WritableStream);
    expect([extensions, protocol]).toEqual(["", ""]);

    const writer = writable.getWriter();
    const reader = readable.getReader();
    const bytes = Uint8Array.from({ length: 300 }, (_, i) => i % 251);
    const sent: [unknown, unknown][] = [
      ["text", "text"],
      ["", ""],
      ["snow ☃ and a pile of 💩", "snow ☃ and a pile of 💩"],
      // A lone surrogate cannot be sent.
      ["a\ud800b", "a\ufffdb"],
      // What is no string and no buffer is sent as the string that it converts to.
      [123, "123"],
      [null, "null"],
      [undefined, "undefined"],
      [{ toString: () => "an object" }, "an object"],
      [new Blob(["a blob"]), "[object Blob]"],
      [bytes, bytes],
      [bytes.buffer, bytes],
      [new DataView(bytes.buffer, 10, 20), bytes.subarray(10, 30)],
      [new Uint16Array([1, 2, 3]), new Uint8Array(new Uint16Array([1, 2, 3]).buffer)],
      [Buffer.from("a Buffer"), new TextEncoder().encode("a Buffer")],
      [new Uint8Array(0), new Uint8Array(0)],
    ];
    for (const [chunk, expected] of sent) {
      await writer.write(chunk as any);
      const { value, done } = await reader.read();
      expect(done).toBe(false);
      if (typeof expected === "string") {
        expect(value).toBe(expected);
      } else {
        // A binary message is a Uint8Array of its own, and no Buffer.
        expect(value!.constructor).toBe(Uint8Array);
        expect(value).toEqual(expected as Uint8Array);
        expect((value as Uint8Array).byteOffset).toBe(0);
      }
    }
    stream.close();
    expect(await stream.closed).toEqual({ closeCode: 1005, reason: "" });
    expect(await reader.read()).toEqual({ value: undefined, done: true });
  });

  it("a message that is written is copied before write() returns", async () => {
    await using server = echoServer();
    const stream = new WebSocketStream(urlOf(server));
    const { readable, writable } = await stream.opened;
    const writer = writable.getWriter();
    const chunk = new Uint8Array([1, 2, 3, 4]);
    const written = writer.write(chunk);
    chunk.fill(9);
    await written;
    expect((await readable.getReader().read()).value).toEqual(new Uint8Array([1, 2, 3, 4]));
    stream.close();
    await stream.closed;
  });

  it("the server selects a subprotocol and an extension", async () => {
    await using server = echoServer({ perMessageDeflate: true });
    const stream = new WebSocketStream(urlOf(server), { protocols: ["alpha", "beta"] });
    const { readable, writable, protocol, extensions } = await stream.opened;
    expect(protocol).toBe("alpha");
    expect(extensions).toStartWith("permessage-deflate");
    // A message that is large enough to be compressed.
    const text = Buffer.alloc(12_000, "compress me ").toString();
    await writable.getWriter().write(text);
    expect((await readable.getReader().read()).value).toBe(text);
    stream.close({ closeCode: 1000 });
    expect(await stream.closed).toEqual({ closeCode: 1000, reason: "" });
  });

  it("protocols can be any iterable", async () => {
    await using server = echoServer();
    const stream = new WebSocketStream(urlOf(server), { protocols: new Set(["one", "two"]) as any });
    expect((await stream.opened).protocol).toBe("one");
    stream.close();
    await stream.closed;
  });

  it("headers and tls are those of new WebSocket()", async () => {
    let authorization: string | null = null;
    await using server = echoServer({
      secure: true,
      onRequest: req => (authorization = req.headers.get("authorization")),
    });
    const stream = new WebSocketStream(urlOf(server, true), {
      headers: { Authorization: "Bearer token" },
      tls: { rejectUnauthorized: false },
    });
    const { readable, writable } = await stream.opened;
    expect(authorization as string | null).toBe("Bearer token");
    await writable.getWriter().write("over TLS");
    expect((await readable.getReader().read()).value).toBe("over TLS");
    stream.close();
    await stream.closed;

    // Without the option the certificate of the test is refused.
    const refused = new WebSocketStream(urlOf(server, true));
    const error = await rejection(refused.opened);
    expect(error).toBeInstanceOf(WebSocketError);
    expect(error.cause.code).toBe("DEPTH_ZERO_SELF_SIGNED_CERT");
    expect(await rejection(refused.closed)).toBeInstanceOf(WebSocketError);
  });

  // As in websocket-unix.test.ts: ws+unix: is not there on Windows.
  it.skipIf(isWindows)("a ws+unix: URL connects to a Unix domain socket, as for new WebSocket()", async () => {
    // Short, to stay under the limit of sun_path.
    const unix = join(tmpdir(), `bun.wss.${process.pid}.${Date.now().toString(36)}.sock`);
    await using server = Bun.serve({
      unix,
      fetch(req, server) {
        if (server.upgrade(req)) return;
        return new Response("not a WebSocket request", { status: 400 });
      },
      websocket: {
        message(ws, message) {
          ws.send(message);
        },
      },
    });
    // `new WebSocket()` leaves a proxy out for a Unix domain socket. A stream says that it cannot take it.
    expect(thrown(() => new WebSocketStream(`ws+unix://${unix}`, { proxy: "http://127.0.0.1:1" }))).toMatchObject({
      name: "TypeError",
      code: "ERR_INVALID_ARG_VALUE",
      message: expect.stringContaining("options.proxy"),
    });
    // A URL without the path of a socket, also where the signal has aborted.
    expectDOMException(
      thrown(() => new WebSocketStream("ws+unix://")),
      "SyntaxError",
    );
    expectDOMException(
      thrown(() => new WebSocketStream("ws+unix://", { signal: AbortSignal.abort() })),
      "SyntaxError",
    );
    const stream = new WebSocketStream(`ws+unix://${unix}`);
    expect(stream.url).toBe(`ws+unix://${unix}`);
    const { readable, writable } = await stream.opened;
    await writable.getWriter().write("over a Unix socket");
    expect((await readable.getReader().read()).value).toBe("over a Unix socket");
    stream.close();
    expect(await stream.closed).toEqual({ closeCode: 1005, reason: "" });
  });

  describe("through a proxy", () => {
    ignoreAmbientNoProxy();

    it("proxy is that of new WebSocket()", async () => {
      await using server = echoServer();
      const connects: string[] = [];
      const proxy = createConnectProxy({ onConnectRequest: request => void connects.push(request.requestLine) });
      proxy.listen(0, "127.0.0.1");
      await once(proxy, "listening");
      try {
        const proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
        const stream = new WebSocketStream(`ws://127.0.0.1:${server.port}/`, { proxy: proxyUrl });
        const { readable, writable } = await stream.opened;
        expect(connects).toEqual([`CONNECT 127.0.0.1:${server.port} HTTP/1.1`]);
        await writable.getWriter().write("through the proxy");
        expect((await readable.getReader().read()).value).toBe("through the proxy");
        stream.close();
        expect(await stream.closed).toEqual({ closeCode: 1005, reason: "" });
      } finally {
        proxy.close();
      }
    });
  });

  it("an option that new WebSocket() refuses is refused, and nothing is connected", async () => {
    await using peer = await createPeer();
    expect(() => new WebSocketStream(peer.url, { headers: { "bad\nname": "x" } as any })).toThrow();
    expect(() => new WebSocketStream(peer.url, { proxy: "ftp://localhost/" })).toThrow("proxy");
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    await stream.opened;
    expect(peer.connections).toHaveLength(1);
    stream.close();
    await connection.echoClose();
    await stream.closed;
  });

  // `new WebSocket()` leaves these out, and connects without a proxy where the option names none.
  it("an option of Bun that it cannot use is refused by its name, and nothing is connected", async () => {
    await using peer = await createPeer();
    const ofType = (name: string) => ({
      name: "TypeError",
      code: "ERR_INVALID_ARG_TYPE",
      message: expect.stringContaining(`"options.${name}"`),
    });
    const noProxyURL = { code: "ERR_INVALID_ARG_VALUE", message: expect.stringContaining("'options.proxy.url'") };
    const refused: [object, object][] = [
      [{ headers: 42 }, ofType("headers")],
      [{ headers: "a: b" }, ofType("headers")],
      [{ tls: 42 }, ofType("tls")],
      [{ tls: true }, ofType("tls")],
      [{ proxy: true }, ofType("proxy")],
      [{ proxy: 8080 }, ofType("proxy")],
      [{ proxy: { url: "" } }, noProxyURL],
      [{ proxy: { url: undefined, headers: {} } }, noProxyURL],
      [{ proxy: { url: null } }, noProxyURL],
      [{ perMessageDeflate: null }, ofType("perMessageDeflate")],
      [{ perMessageDeflate: 0 }, ofType("perMessageDeflate")],
      [{ perMessageDeflate: {} }, ofType("perMessageDeflate")],
    ];
    for (const [options, expected] of refused) {
      expect(thrown(() => new WebSocketStream(peer.url, options as any))).toMatchObject(expected);
      // A signal that has aborted does not hide these. What only the socket refuses, it does hide.
      const aborted = { ...options, signal: AbortSignal.abort() };
      expect(thrown(() => new WebSocketStream(peer.url, aborted as any))).toMatchObject(expected);
    }
    // An object that is no URL and has no `url` is read as a URL, which it is not.
    expect(() => new WebSocketStream(peer.url, { proxy: { headers: {} } as any })).toThrow("Invalid proxy URL");
    // One whose text is empty names no proxy either.
    const noProxy = { code: "ERR_INVALID_ARG_VALUE", message: expect.stringContaining("'options.proxy'") };
    for (const proxy of [[], new String(""), { toString: () => "" }]) {
      expect(thrown(() => new WebSocketStream(peer.url, { proxy } as any))).toMatchObject(noProxy);
    }
    expect(thrown(() => new WebSocketStream(peer.url, { proxy: { url: [] } } as any))).toMatchObject(noProxyURL);

    // These four say that there is no proxy, as they do for fetch().
    for (const proxy of [undefined, null, false, ""]) {
      const stream = new WebSocketStream(peer.url, { proxy, headers: null, tls: null } as any);
      const connection = await peer.connection();
      await stream.opened;
      stream.close();
      await connection.echoClose();
      await stream.closed;
    }
    // The peer has seen these four, and none of the streams that were refused.
    expect(peer.connections).toHaveLength(4);
  });

  it("perMessageDeflate: false does not offer the extension", async () => {
    await using server = echoServer({ perMessageDeflate: true });
    const text = Buffer.alloc(12_000, "compress me ").toString();
    for (const [perMessageDeflate, isOffered] of [
      [undefined, true],
      [true, true],
      [false, false],
    ] as const) {
      const stream = new WebSocketStream(urlOf(server), { perMessageDeflate });
      const { readable, writable, extensions } = await stream.opened;
      expect([perMessageDeflate, extensions.startsWith("permessage-deflate")]).toEqual([perMessageDeflate, isOffered]);
      await writable.getWriter().write(text);
      expect((await readable.getReader().read()).value).toBe(text);
      stream.close();
      await stream.closed;
    }
  });

  it("messages wait in the readable stream for a reader, in the order of the server", async () => {
    await using peer = await createPeer();
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    for (let i = 0; i < 100; i++) connection.text(`message ${i}`);
    connection.binary(new Uint8Array([1, 2, 3]));
    const closing = closeFromPeer(connection, 1000, "done");
    const { readable } = await stream.opened;
    // The Close frame is behind the messages: the stream ends where they are read.
    const received: unknown[] = [];
    for await (const chunk of readable) received.push(chunk);
    expect(received).toEqual([...Array.from({ length: 100 }, (_, i) => `message ${i}`), new Uint8Array([1, 2, 3])]);
    expect(await stream.closed).toEqual({ closeCode: 1000, reason: "done" });
    await closing;
  });

  it("a message that is fragmented is one chunk, and pings are answered", async () => {
    await using peer = await createPeer();
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    const { readable } = await stream.opened;
    const reader = readable.getReader();
    connection.text("frag", { fin: false });
    connection.ping("between");
    connection.send(OP.continuation, "mented");
    expect(await reader.read()).toEqual({ value: "fragmented", done: false });
    expect(await connection.next()).toBe('pong "between"');
    stream.close({ closeCode: 3000, reason: "bye" });
    expect(await connection.next()).toBe('close 3000 "bye"');
    connection.close(3000, "bye");
    connection.end();
    expect(await stream.closed).toEqual({ closeCode: 3000, reason: "bye" });
  });
});

describe("writing", () => {
  // WPT write.any.js
  it("a chunk that cannot be a message rejects the write and errors the stream, and the connection stays", async () => {
    await using server = echoServer();
    const cases: [string, () => unknown][] = [
      ["an object that cannot be converted to a string", () => ({ toString() { return this; } })], // prettier-ignore
      ["a symbol", () => Symbol("chunk")],
      ["a resizable ArrayBuffer", () => new ArrayBuffer(1024, { maxByteLength: 65536 })],
      ["a view of a resizable ArrayBuffer", () => new Uint8Array(new ArrayBuffer(8, { maxByteLength: 16 }))],
      ["a SharedArrayBuffer", () => new SharedArrayBuffer(8)],
      ["a view of a SharedArrayBuffer", () => new Uint8Array(new SharedArrayBuffer(8))],
    ];
    for (const [name, make] of cases) {
      const stream = new WebSocketStream(urlOf(server));
      const { readable, writable } = await stream.opened;
      const writer = writable.getWriter();
      const error = await rejection(writer.write(make() as any));
      expect([name, error.constructor]).toEqual([name, TypeError]);
      expect(await rejection(writer.write("next"))).toBe(error);
      // Nothing was sent, and the other half still closes the connection.
      await readable.cancel(new WebSocketError("", { closeCode: 3001, reason: name.slice(0, 20) }));
      expect(await stream.closed).toEqual({ closeCode: 3001, reason: name.slice(0, 20) });
    }
  });

  it("writes go out in their order, and each write() settles", async () => {
    await using peer = await createPeer();
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    const { writable } = await stream.opened;
    const writer = writable.getWriter();
    const writes = ["one", new Uint8Array([2]), "three"].map(chunk => writer.write(chunk));
    expect(await Promise.all(writes)).toEqual([undefined, undefined, undefined]);
    expect(await connection.nextFrames(3)).toEqual(['text "one"', "binary 0x02", 'text "three"']);
    await Promise.all([writer.close(), connection.echoClose()]);
    expect(await stream.closed).toEqual({ closeCode: 1005, reason: "" });
  });

  it("a write after close() is fulfilled and sends nothing", async () => {
    await using peer = await createPeer();
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    const { writable } = await stream.opened;
    const writer = writable.getWriter();
    await writer.write("before");
    stream.close({ closeCode: 3000 });
    expect(await writer.write("after")).toBeUndefined();
    expect(await connection.nextFrames(2)).toEqual(['text "before"', "close 3000"]);
    connection.close(3000);
    connection.end();
    expect(await stream.closed).toEqual({ closeCode: 3000, reason: "" });
    expectDOMException(await rejection(writer.write("closed")), "InvalidStateError");
    // Nothing came behind the Close frame.
    expect(await connection.remainingFrames()).toEqual([]);
  });

  it("a write that is queued behind another one when close() is called is fulfilled and not sent", async () => {
    await using peer = await createPeer();
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    const { writable } = await stream.opened;
    const writer = writable.getWriter();
    // The stream hands the second and the third to the socket when the one before has settled.
    const writes = ["first", "second", "third"].map(chunk => writer.write(chunk));
    stream.close({ closeCode: 3000 });
    expect(await Promise.all(writes)).toEqual([undefined, undefined, undefined]);
    expect(await connection.nextFrames(2)).toEqual(['text "first"', "close 3000"]);
    connection.close(3000);
    connection.end();
    expect(await stream.closed).toEqual({ closeCode: 3000, reason: "" });
  });

  it("a loop of writes that the transport takes whole lets other tasks run", async () => {
    await using server = Bun.serve({
      port: 0,
      fetch: (req, server) => (server.upgrade(req) ? undefined : new Response(null, { status: 400 })),
      websocket: { message() {} },
    });
    const stream = new WebSocketStream(urlOf(server));
    const { writable } = await stream.opened;
    const writer = writable.getWriter();
    let ranTask = false;
    setImmediate(() => void (ranTask = true));
    let writes = 0;
    // Each of these is fulfilled where it is made. After 1024 of them in a row one waits for a task of its own.
    while (!ranTask && writes < 100_000) {
      await writer.write("x");
      writes++;
    }
    expect(ranTask).toBe(true);
    expect(writes).toBeLessThanOrEqual(1024);
    await writer.close();
    expect(await stream.closed).toEqual({ closeCode: 1005, reason: "" });
  });

  it("a loop of writes after close() lets the Close frame of the server be read", async () => {
    await using server = echoServer();
    const stream = new WebSocketStream(urlOf(server));
    const { writable } = await stream.opened;
    const writer = writable.getWriter();
    stream.close();
    // Each of these is fulfilled, and sends nothing. The loop ends where the stream is errored, which needs a turn
    // of the event loop that reads from the connection.
    let writes = 0;
    let error: unknown;
    while (error === undefined && writes < 100_000) {
      await writer.write("x").then(
        () => void writes++,
        reason => void (error = reason),
      );
    }
    expectDOMException(error, "InvalidStateError");
    expect(await stream.closed).toEqual({ closeCode: 1005, reason: "" });
  });
});

describe("closing", () => {
  // WPT close.any.js
  it.each([
    ["a code and a reason", { closeCode: 3456, reason: "pizza" }, { closeCode: 3456, reason: "pizza" }],
    ["no argument", undefined, { closeCode: 1005, reason: "" }],
    ["an empty object", {}, { closeCode: 1005, reason: "" }],
    ["an empty reason", { reason: "" }, { closeCode: 1005, reason: "" }],
    ["a reason alone", { reason: "non-empty" }, { closeCode: 1000, reason: "non-empty" }],
    ["1000", { closeCode: 1000 }, { closeCode: 1000, reason: "" }],
    ["a reason of 123 bytes", { closeCode: 4999, reason: "é".repeat(61) + "x" }, { closeCode: 4999, reason: "é".repeat(61) + "x" }], // prettier-ignore
    ["null", null, { closeCode: 1005, reason: "" }],
  ])("close() with %s", async (_, closeInfo, expected) => {
    await using server = echoServer();
    const stream = new WebSocketStream(urlOf(server));
    await stream.opened;
    stream.close(closeInfo as any);
    // The second call does nothing, also with other arguments.
    stream.close({ closeCode: 4000, reason: "ignored" });
    expect(await stream.closed).toEqual(expected);
    stream.close();
  });

  it("close() throws for an argument that it cannot send, and the connection stays open", async () => {
    await using server = echoServer();
    const stream = new WebSocketStream(urlOf(server));
    const { readable, writable } = await stream.opened;
    // @ts-expect-error
    expect(() => stream.close(true)).toThrow(TypeError);
    expect(() => stream.close({ closeCode: 70000 })).toThrow(TypeError);
    expectDOMException(
      thrown(() => stream.close({ reason: ".".repeat(124) })),
      "SyntaxError",
    );
    for (const closeCode of [999, 1001, 2999, 5000]) {
      expectDOMException(
        thrown(() => stream.close({ closeCode })),
        "InvalidAccessError",
      );
    }
    await writable.getWriter().write("still open");
    expect((await readable.getReader().read()).value).toBe("still open");
    stream.close();
    await stream.closed;
    // What cannot be sent throws also when nothing would be sent.
    expectDOMException(
      thrown(() => stream.close({ closeCode: 999 })),
      "InvalidAccessError",
    );
  });

  it("close() during the handshake fails the connection", async () => {
    await using peer = await createPeer({ respond: () => null });
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    // The code and the reason are checked, and then not used.
    expectDOMException(
      thrown(() => stream.close({ closeCode: 999 })),
      "InvalidAccessError",
    );
    stream.close({ closeCode: 3000, reason: "never sent" });
    const [opened, closed] = await Promise.all([rejection(stream.opened), rejection(stream.closed)]);
    expect(pick(opened)).toMatchObject({ name: "WebSocketError", closeCode: null, reason: "" });
    expect(opened.constructor).toBe(WebSocketError);
    expect(pick(closed)).toMatchObject({ name: "WebSocketError", closeCode: 1006, reason: "" });
    expect(closed).not.toBe(opened);
    await connection.ended;
    expect(connection.frames).toEqual([]);
  });

  it("closing the writable stream closes the connection, and close() of the writer waits for the handshake", async () => {
    await using peer = await createPeer();
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    const { readable, writable } = await stream.opened;
    const writer = writable.getWriter();
    writer.write("last words");
    let isSettled = false;
    const closing = writer.close().then(() => void (isSettled = true));
    // The Close frame follows what was written.
    expect(await connection.nextFrames(2)).toEqual(['text "last words"', "close"]);
    // The peer has the Close frame and has not answered: the handshake is not complete.
    expect(isSettled).toBe(false);
    connection.text("the peer still sends");
    connection.close();
    connection.end();
    await closing;
    expect(await stream.closed).toEqual({ closeCode: 1005, reason: "" });
    // After close() nothing is received.
    expect(await readable.getReader().read()).toEqual({ value: undefined, done: true });
  });

  it("close() of the writer is rejected when the handshake does not complete", async () => {
    await using peer = await createPeer();
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    const { writable } = await stream.opened;
    const closing = rejection(writable.getWriter().close());
    await nextClose(connection);
    connection.destroy();
    const error = await rejection(stream.closed);
    expect(pick(error)).toMatchObject({ name: "WebSocketError", closeCode: 1006 });
    expect(await closing).toBe(error);
  });

  // WPT close.any.js: "incomplete closing handshake should be considered unclean close"
  it("a closing handshake that the server does not complete is no clean close", async () => {
    await using peer = await createPeer();
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    const { readable } = await stream.opened;
    stream.close({ closeCode: 4000, reason: "because" });
    expect(await connection.next()).toBe('close 4000 "because"');
    connection.destroy();
    const error = await rejection(stream.closed);
    expect(error.constructor).toBe(WebSocketError);
    expect(error.closeCode).toBe(1006);
    expect(await rejection(readable.getReader().read())).toBe(error);
  });

  for (const [method, half] of [
    ["abort", "writable"],
    ["cancel", "readable"],
  ] as const) {
    // WPT close.any.js
    it.each([
      ["no reason", () => undefined, { closeCode: 1005, reason: "" }],
      ["an object that is no WebSocketError", () => ({ closeCode: 3333, reason: "obsolete" }), { closeCode: 1005, reason: "" }], // prettier-ignore
      ["a WebSocketError with a code", () => new WebSocketError("", { closeCode: 3333 }), { closeCode: 3333, reason: "" }], // prettier-ignore
      ["a WebSocketError with a code and a reason", () => new WebSocketError("", { closeCode: 3456, reason: "set" }), { closeCode: 3456, reason: "set" }], // prettier-ignore
      ["a WebSocketError with a reason", () => new WebSocketError("", { reason: "specified" }), { closeCode: 1000, reason: "specified" }], // prettier-ignore
      ["a WebSocketError without a code", () => new WebSocketError("nothing"), { closeCode: 1005, reason: "" }],
      ["a DOMException with the members of a WebSocketError", () => Object.assign(new DOMException("yes", "DataCloneError"), { closeCode: 1000, reason: "should be ignored" }), { closeCode: 1005, reason: "" }], // prettier-ignore
    ])(`${half}.${method}() with %s`, async (_, makeReason, expected) => {
      await using server = echoServer();
      const stream = new WebSocketStream(urlOf(server));
      const info = await stream.opened;
      await (info[half] as any)[method](makeReason());
      expect(await stream.closed).toEqual(expected);
    });
  }

  it("an error of a connection that is passed on closes the next connection without its code", async () => {
    await using peer = await createPeer();
    const failed = new WebSocketStream(peer.url);
    (await peer.connection()).destroy();
    const error = await rejection(failed.closed);
    expect(error.closeCode).toBe(1006);

    // 1006 is no code that can be sent, so the Close frame is empty.
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    const { readable } = await stream.opened;
    await readable.cancel(error);
    expect(await connection.next()).toBe("close");
    connection.close();
    connection.end();
    expect(await stream.closed).toEqual({ closeCode: 1005, reason: "" });
  });
});

describe("a connection that the server closes", () => {
  // WPT remote-close.any.js
  it("a clean close ends the readable stream and errors the writable stream", async () => {
    await using peer = await createPeer();
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    const { readable, writable } = await stream.opened;
    await closeFromPeer(connection, 1000);
    expect(await stream.closed).toEqual({ closeCode: 1000, reason: "" });
    expect(await readable.getReader().read()).toEqual({ value: undefined, done: true });
    const writer = writable.getWriter();
    const error = await rejection(writer.ready);
    expectDOMException(error, "InvalidStateError");
    expect(await rejection(writer.write("too late"))).toBe(error);
    // The answer of the client has the code of the server.
    expect(connection.frames.map(showFrame)).toEqual(["close 1000"]);
  });

  it.each([
    ["no code", undefined, undefined, { closeCode: 1005, reason: "" }],
    ["a code and a reason", 4000, "robot", { closeCode: 4000, reason: "robot" }],
    ["a reason that is not ASCII", 4000, "ロボット", { closeCode: 4000, reason: "ロボット" }],
    ["a code that a program cannot send", 1001, "going away", { closeCode: 1001, reason: "going away" }],
  ])("closed has what the Close frame of the server has: %s", async (_, code, reason, expected) => {
    await using peer = await createPeer();
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    await closeFromPeer(connection, code, reason);
    expect(await stream.closed).toEqual(expected);
  });

  it("the code and the reason of the server are used when both sides close", async () => {
    await using peer = await createPeer();
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    await stream.opened;
    stream.close({ closeCode: 4111, reason: "local" });
    expect(await connection.next()).toBe('close 4111 "local"');
    connection.close(4222, "remote");
    connection.end();
    expect(await stream.closed).toEqual({ closeCode: 4222, reason: "remote" });
  });

  it("a connection that is lost errors both streams and rejects closed with one WebSocketError", async () => {
    await using peer = await createPeer();
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    const { readable, writable } = await stream.opened;
    connection.destroy();
    const error = await rejection(stream.closed);
    expect(error.constructor).toBe(WebSocketError);
    expect(pick(error)).toMatchObject({ name: "WebSocketError", closeCode: 1006, reason: "" });
    expect(error.message).not.toBe("");
    expect(await rejection(readable.getReader().read())).toBe(error);
    const writer = writable.getWriter();
    expect(await rejection(writer.ready)).toBe(error);
    expect(await rejection(writer.write("x"))).toBe(error);
    expect(await rejection(writer.closed)).toBe(error);
  });

  it("the messages that came before a connection was lost are read before its error", async () => {
    await using peer = await createPeer();
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    const { readable, writable } = await stream.opened;
    connection.text("first");
    connection.binary(new Uint8Array([2]));
    connection.text("third");
    connection.destroy();
    // Nobody has read, and the end of the connection is seen all the same.
    const error = await rejection(stream.closed);
    expect(pick(error)).toMatchObject({ name: "WebSocketError", closeCode: 1006 });
    expect(await rejection(writable.getWriter().ready)).toBe(error);
    // An error empties the queue of a stream, so the stream has it only behind the three messages.
    const reader = readable.getReader();
    expect(await reader.read()).toEqual({ value: "first", done: false });
    expect(await reader.read()).toEqual({ value: new Uint8Array([2]), done: false });
    expect(await reader.read()).toEqual({ value: "third", done: false });
    expect(await rejection(reader.read())).toBe(error);
    expect(await rejection(reader.closed)).toBe(error);
  });

  it("a reader that waits when a connection is lost is rejected at once", async () => {
    await using peer = await createPeer();
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    const { readable } = await stream.opened;
    const reader = readable.getReader();
    connection.text("first");
    expect(await reader.read()).toEqual({ value: "first", done: false });
    const read = rejection(reader.read());
    connection.destroy();
    expect(await read).toBe(await rejection(stream.closed));
  });

  it("both branches of tee() have the last message before a lost connection", async () => {
    await using peer = await createPeer();
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    const { readable } = await stream.opened;
    for (const text of ["first", "second", "third"]) connection.text(text);
    connection.destroy();
    const error = await rejection(stream.closed);
    const drain = async (branch: ReadableStream<unknown>) => {
      const read: unknown[] = [];
      try {
        for await (const chunk of branch) read.push(chunk);
      } catch (reason) {
        read.push(reason);
      }
      return read;
    };
    const expected = ["first", "second", "third", error];
    expect(await Promise.all(readable.tee().map(drain))).toEqual([expected, expected]);
  });

  it("cancel() lets go of the messages and of the error that a lost connection left", async () => {
    await using peer = await createPeer();
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    const { readable } = await stream.opened;
    connection.text("unread");
    connection.destroy();
    await rejection(stream.closed);
    await readable.cancel();
    expect(await readable.getReader().read()).toEqual({ value: undefined, done: true });
  });

  it("a greeting that nobody reads does not stop the answers to pings, and the Close frame is seen", async () => {
    await using peer = await createPeer();
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    const { readable } = await stream.opened;
    connection.text("welcome");
    // The stream holds the message, and the socket still reads: each ping is answered.
    for (let i = 0; i < 3; i++) expect(await connection.roundTrip()).toEqual([]);
    await closeFromPeer(connection, 1000, "done");
    expect(await stream.closed).toEqual({ closeCode: 1000, reason: "done" });
    const reader = readable.getReader();
    expect(await reader.read()).toEqual({ value: "welcome", done: false });
    expect(await reader.read()).toEqual({ value: undefined, done: true });
  });

  it("behind more unread messages than a stream holds, the end is seen where they are read", async () => {
    await using peer = await createPeer();
    await using echo = echoServer();
    const clock = await openClock(urlOf(echo));
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    const { readable } = await stream.opened;
    // More than the 64 KiB that a stream holds before its socket stops reading.
    const first = Buffer.alloc(100_000, "a").toString();
    connection.text(first);
    // Only when the stream has the first message is the second one sent: then it is not read with the first.
    await ioRoundtrips(clock, 5);
    connection.text("second");
    connection.destroy();
    let isSettled = false;
    const closed = rejection(stream.closed).finally(() => void (isSettled = true));
    await ioRoundtrips(clock, 20);
    // Nobody reads, so Bun does not read from the connection, and does not know that it has ended.
    expect(isSettled).toBe(false);
    const reader = readable.getReader();
    expect(await reader.read()).toEqual({ value: first, done: false });
    const error = await closed;
    expect(error.closeCode).toBe(1006);
    expect(await reader.read()).toEqual({ value: "second", done: false });
    expect(await rejection(reader.read())).toBe(error);
    clock.close();
  });

  it("a Close frame with a code that the protocol does not have fails the connection, and a frame behind a Close frame is not read", async () => {
    await using peer = await createPeer();
    // A code that no endpoint may send fails the connection.
    const failed = new WebSocketStream(peer.url);
    const first = await peer.connection();
    first.close(999);
    expect(pick(await rejection(failed.closed))).toMatchObject({ name: "WebSocketError", closeCode: 1006 });

    // A frame behind the Close frame is not read.
    const stream = new WebSocketStream(peer.url);
    const second = await peer.connection();
    const { readable } = await stream.opened;
    second.close(1000);
    second.text("late");
    await nextClose(second);
    second.end();
    expect(await stream.closed).toEqual({ closeCode: 1000, reason: "" });
    expect(await readable.getReader().read()).toEqual({ value: undefined, done: true });
  });

  it("a text message that is no UTF-8 fails the connection", async () => {
    await using peer = await createPeer();
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    const { readable } = await stream.opened;
    // A text frame that is no UTF-8.
    connection.text(new Uint8Array([0xff, 0xfe]));
    const error = await rejection(stream.closed);
    expect(pick(error)).toMatchObject({ name: "WebSocketError", closeCode: 1006 });
    expect(error.message).toContain("failed");
    expect(error.cause).toBeInstanceOf(Error);
    expect(await rejection(readable.getReader().read())).toBe(error);
    // The client says why it gave up: 1007, invalid data.
    expect(await connection.next()).toBe("close 1007");
  });
});

describe("a connection that fails", () => {
  // WPT constructor.any.js: "connection failure should reject the promises"
  it("a response that is no upgrade rejects both promises with a WebSocketError", async () => {
    await using peer = await createPeer({
      allowHalfOpen: false,
      respond: () => "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    });
    const stream = new WebSocketStream(peer.url);
    const [opened, closed] = await Promise.all([rejection(stream.opened), rejection(stream.closed)]);
    expect(opened.constructor).toBe(WebSocketError);
    expect(closed.constructor).toBe(WebSocketError);
    expect(pick(opened)).toMatchObject({ closeCode: null, reason: "" });
    expect(pick(closed)).toMatchObject({ closeCode: 1006, reason: "" });
    expect(opened.message).toContain("101");
    expect(closed.message).toBe(opened.message);
    stream.close();
  });

  it("a port that nothing listens on rejects both promises, with the cause", async () => {
    const port = await closedPort();
    const stream = new WebSocketStream(`ws://127.0.0.1:${port}/`);
    const opened = await rejection(stream.opened);
    const closed = await rejection(stream.closed);
    expect(opened).toBeInstanceOf(WebSocketError);
    expect(opened.message).toContain(`ws://127.0.0.1:${port}/`);
    expect(opened.cause.code).toBe("ECONNREFUSED");
    expect(closed.cause).toBe(opened.cause);
    expect(closed.closeCode).toBe(1006);
    expect(Object.keys(opened)).not.toContain("cause");
  });
});

describe("the signal", () => {
  // WPT abort.any.js
  it("a signal that has aborted before the constructor prevents the connection", async () => {
    await using peer = await createPeer();
    const reason = new Error("my reason");
    for (const [signal, check] of [
      [AbortSignal.abort(), (error: unknown) => expectDOMException(error, "AbortError")],
      [AbortSignal.abort(reason), (error: unknown) => expect(error).toBe(reason)],
    ] as const) {
      const stream = new WebSocketStream(peer.url, { signal });
      // It does nothing: the promises are settled already.
      stream.close();
      stream.close({ closeCode: 3000 });
      const opened = await rejection(stream.opened);
      check(opened);
      expect(await rejection(stream.closed)).toBe(opened);
    }
    // The first connection that the peer sees is this one.
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    await stream.opened;
    expect(peer.connections).toHaveLength(1);
    stream.close();
    await connection.echoClose();
    await stream.closed;
  });

  it("an abort during the handshake rejects both promises with the reason of the signal", async () => {
    await using peer = await createPeer({ respond: () => null });
    for (const reason of [undefined, new RangeError("stop"), "a string"]) {
      const controller = new AbortController();
      const stream = new WebSocketStream(peer.url, { signal: controller.signal });
      const connection = await peer.connection();
      controller.abort(reason);
      // It does nothing.
      stream.close();
      const opened = await rejection(stream.opened);
      if (reason === undefined) expectDOMException(opened, "AbortError");
      else expect(opened).toBe(reason);
      expect(opened).toBe(controller.signal.reason);
      expect(await rejection(stream.closed)).toBe(opened);
      await connection.ended;
    }
  });

  it("an abort after the connection is open does nothing", async () => {
    await using server = echoServer();
    const controller = new AbortController();
    const stream = new WebSocketStream(urlOf(server), { signal: controller.signal });
    const { readable, writable } = await stream.opened;
    controller.abort();
    await writable.getWriter().write("connected");
    expect((await readable.getReader().read()).value).toBe("connected");
    stream.close();
    expect(await stream.closed).toEqual({ closeCode: 1005, reason: "" });
  });

  it("AbortSignal.timeout() and AbortSignal.any() abort the handshake", async () => {
    await using peer = await createPeer({ respond: () => null });
    const controller = new AbortController();
    const stream = new WebSocketStream(peer.url, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(2 ** 31 - 1)]),
    });
    const connection = await peer.connection();
    controller.abort(new Error("any"));
    expect((await rejection(stream.opened)).message).toBe("any");
    await connection.ended;
    // A timeout that fires: the reason is the TimeoutError of the signal.
    const timedOut = new WebSocketStream(peer.url, { signal: AbortSignal.timeout(1) });
    expectDOMException(await rejection(timedOut.opened), "TimeoutError");
    expectDOMException(await rejection(timedOut.closed), "TimeoutError");
  });

  it("takes a signal that is no AbortSignal of Bun but has its members", async () => {
    await using peer = await createPeer({ respond: () => null });
    const target = new EventTarget();
    const signal = Object.assign(target, { aborted: false, reason: undefined as unknown });
    const stream = new WebSocketStream(peer.url, { signal: signal as any });
    const connection = await peer.connection();
    // An event alone is no abort.
    signal.dispatchEvent(new Event("abort"));
    signal.aborted = true;
    signal.reason = "its reason";
    signal.dispatchEvent(new Event("abort"));
    expect(await rejection(stream.opened)).toBe("its reason");
    expect(await rejection(stream.closed)).toBe("its reason");
    await connection.ended;
  });

  // A signal that is script, which counts its listeners.
  function countingSignal() {
    const listeners = new Set<unknown>();
    const signal = {
      aborted: false,
      reason: undefined as unknown,
      addEventListener: (type: string, listener: unknown) => void (type === "abort" && listeners.add(listener)),
      removeEventListener: (type: string, listener: unknown) => void (type === "abort" && listeners.delete(listener)),
    };
    return { signal: signal as any, listeners };
  }

  it("listens to the signal for the handshake alone", async () => {
    await using server = echoServer();
    await using silent = await createPeer({ respond: () => null });
    await using refusing = await createPeer({
      allowHalfOpen: false,
      respond: () => "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    });

    // A connection that opens.
    const opening = countingSignal();
    const opened = new WebSocketStream(urlOf(server), { signal: opening.signal });
    expect(opening.listeners.size).toBe(1);
    await opened.opened;
    expect(opening.listeners.size).toBe(0);
    opened.close();
    await opened.closed;

    // A handshake that fails.
    const failing = countingSignal();
    const failed = new WebSocketStream(refusing.url, { signal: failing.signal });
    expect(failing.listeners.size).toBe(1);
    await rejection(failed.closed);
    expect(failing.listeners.size).toBe(0);

    // A handshake that is aborted, here by close().
    const aborting = countingSignal();
    const aborted = new WebSocketStream(silent.url, { signal: aborting.signal });
    await silent.connection();
    aborted.close();
    await rejection(aborted.closed);
    expect(aborting.listeners.size).toBe(0);

    // A signal that has aborted already is not listened to.
    const done = countingSignal();
    done.signal.aborted = true;
    await rejection(new WebSocketStream(silent.url, { signal: done.signal }).opened);
    expect(done.listeners.size).toBe(0);

    // A socket that cannot be made: the listener that was added for it is removed.
    const unused = countingSignal();
    expect(() => new WebSocketStream(silent.url, { signal: unused.signal, proxy: "ftp://localhost/" })).toThrow(
      "proxy",
    );
    expect(unused.listeners.size).toBe(0);

    // A signal that calls a listener where it is added, because it has aborted by then.
    const eager = countingSignal();
    eager.signal.addEventListener = (type: string, listener: () => void) => {
      eager.listeners.add(listener);
      eager.signal.aborted = true;
      eager.signal.reason = "aborted where the listener was added";
      listener();
    };
    const never = new WebSocketStream(silent.url, { signal: eager.signal });
    expect(await rejection(never.opened)).toBe("aborted where the listener was added");
    expect(eager.listeners.size).toBe(0);

    // The peer has seen the handshake that close() aborted, and this one. It has seen none of the others.
    const last = new WebSocketStream(silent.url);
    await silent.connection();
    expect(silent.connections).toHaveLength(2);
    last.close();
    await rejection(last.closed);
  });

  it("a signal that throws makes no connection that nothing can close", async () => {
    await using peer = await createPeer();
    const broken = new Error("broken signal");
    const throwing = (where: "addEventListener" | "removeEventListener") => ({
      aborted: false,
      addEventListener() {},
      removeEventListener() {},
      [where]() {
        throw broken;
      },
    });
    expect(thrown(() => new WebSocketStream(peer.url, { signal: throwing("addEventListener") as any }))).toBe(broken);
    // What the socket refuses is what the constructor throws, and not what the signal throws while it is let go.
    expect(
      () =>
        new WebSocketStream(peer.url, { signal: throwing("removeEventListener") as any, proxy: "ftp://localhost/" }),
    ).toThrow("proxy");
    // The first connection that the peer sees is this one.
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    await stream.opened;
    expect(peer.connections).toHaveLength(1);
    stream.close();
    await connection.echoClose();
    await stream.closed;
  });
});

// Not run on Windows, and not known to pass there. Windows takes a write of any size while the socket is writable, so
// the one large write of these tests does not wait. websocket-buffered-amount.test.ts makes a write wait there by a
// write of 16 MiB before it: these tests would need the same, and a Windows machine to be written on.
describe.skipIf(isWindows)("backpressure of writes", () => {
  // More than the send buffer of the client and the receive buffer of a peer that does not read can take together.
  // On loopback Linux grows a send buffer to 4 MiB, and macOS lets it have 8 MiB.
  const LARGE = (isLinux ? 16 : 32) * 1024 * 1024;

  /** The peer stops reading. Its receive buffer is small from here on, whatever the system would let it grow to. */
  function stopReading(connection: RawSocket) {
    setSocketOptions(connection.socket, 2, 64 * 1024);
    connection.socket.pause();
  }

  // A CONNECT proxy that pipes, so that backpressure passes through it, as in websocket-pause.test.ts. What it sends on
  // to the peer has a small send buffer: what the proxy holds for a peer that does not read stays small.
  async function pipingConnectProxy(secure: boolean) {
    const tunnels: string[] = [];
    function onConnection(client: net.Socket) {
      client.once("data", head => {
        const match = /^CONNECT ([^:]+):(\d+) /.exec(head.toString("latin1"));
        if (!match) return void client.destroy();
        tunnels.push(`${match[1]}:${match[2]}`);
        const upstream = net.connect(Number(match[2]), match[1], () => {
          setSocketOptions(upstream, 1, 64 * 1024);
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.on("error", () => client.destroy());
        client.on("error", () => upstream.destroy());
      });
    }
    const server = secure
      ? nodeTls.createServer({ key: tls.key, cert: tls.cert }, onConnection)
      : net.createServer(onConnection);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return { port: (server.address() as net.AddressInfo).port, tunnels, close: () => server.close() };
  }

  // Each is another socket below the WebSocket, as in websocket-pause.test.ts. The last three go through the tunnel of a
  // proxy, or through TLS to the proxy, and the send queue says on each that it is empty.
  const MODES = [
    { name: "ws", secure: false, proxy: null },
    { name: "wss", secure: true, proxy: null },
    { name: "wss through an http: proxy", secure: true, proxy: "http" },
    { name: "wss through an https: proxy", secure: true, proxy: "https" },
    { name: "ws through an https: proxy", secure: false, proxy: "https" },
  ] as const;

  describe("on every route", () => {
    ignoreAmbientNoProxy();

    for (const { name, secure, proxy: proxyScheme } of MODES) {
      it(`a write is fulfilled when the message has left the send queue (${name})`, async () => {
        await using peer = await createPeer({ secure });
        await using echo = echoServer();
        const proxy = proxyScheme ? await pipingConnectProxy(proxyScheme === "https") : undefined;
        try {
          const clock = await openClock(urlOf(echo));
          const stream = new WebSocketStream(peer.url, {
            tls: { rejectUnauthorized: false },
            ...(proxy ? { proxy: `${proxyScheme}://127.0.0.1:${proxy.port}` } : {}),
          });
          const connection = await peer.connection();
          const { writable } = await stream.opened;
          const writer = writable.getWriter();
          // The connection goes the way that the test is for.
          expect(proxy?.tunnels).toEqual(proxy ? [`127.0.0.1:${peer.port}`] : undefined);

          // The peer does not read.
          stopReading(connection);
          let isSettled = false;
          const written = writer.write(new Uint8Array(proxy ? 2 * LARGE : LARGE)).then(() => void (isSettled = true));
          await ioRoundtrips(clock, 20);
          expect(isSettled).toBe(false);
          // The stream says that it is full: a program that waits for `ready` writes no faster than the peer reads.
          expect(writer.desiredSize).toBe(0);
          let isReady = false;
          const ready = writer.ready.then(() => void (isReady = true));
          await ioRoundtrips(clock, 5);
          expect(isReady).toBe(false);

          // The peer reads.
          connection.socket.resume();
          await written;
          await ready;
          expect(writer.desiredSize).toBe(1);
          const frame = await connection.nextFrame();
          expect([frame!.opcode, frame!.length]).toEqual([OP.binary, proxy ? 2 * LARGE : LARGE]);

          // A small write does not wait.
          await writer.write("small");
          expect(await connection.next()).toBe('text "small"');
          clock.close();
          await Promise.all([writer.close(), connection.echoClose()]);
          expect(await stream.closed).toEqual({ closeCode: 1005, reason: "" });
        } finally {
          proxy?.close();
        }
      });
    }
  });

  it("pipeTo() writes no faster than the peer reads", async () => {
    await using peer = await createPeer();
    await using echo = echoServer();
    const clock = await openClock(urlOf(echo));
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    const { writable } = await stream.opened;
    stopReading(connection);

    const CHUNK = 1024 * 1024;
    const COUNT = LARGE / CHUNK + 8;
    let pulled = 0;
    const source = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (++pulled > COUNT) controller.close();
          else controller.enqueue(new Uint8Array(CHUNK));
        },
      },
      { highWaterMark: 0 },
    );
    const piped = source.pipeTo(writable);
    await ioRoundtrips(clock, 30);
    // The source was asked for what the buffers of the connection take, and not for all of it.
    const pulledWhileStalled = pulled;
    expect(pulledWhileStalled).toBeLessThan(COUNT);
    await ioRoundtrips(clock, 10);
    expect(pulled).toBe(pulledWhileStalled);

    connection.socket.resume();
    const closing = connection.echoClose();
    await piped;
    await closing;
    expect(pulled).toBe(COUNT + 1);
    expect(connection.frames.filter(frame => frame.opcode === OP.binary)).toHaveLength(COUNT);
    expect(await stream.closed).toEqual({ closeCode: 1005, reason: "" });
    clock.close();
  });

  // WPT remote-close.any.js: "close with unwritten data should not be considered clean"
  // WPT write.any.js: "a write that was incomplete at close time should reject"
  for (const secure of [false, true]) {
    it(`a Close frame of the server while a write waits is no clean close (${secure ? "wss" : "ws"})`, async () => {
      await using peer = await createPeer({ secure });
      const stream = new WebSocketStream(peer.url, { tls: { rejectUnauthorized: false } });
      const connection = await peer.connection();
      const { readable, writable } = await stream.opened;
      const writer = writable.getWriter();
      // The peer reads nothing of the message, and closes.
      stopReading(connection);
      const settled: string[] = [];
      const written = rejection(writer.write(new Uint8Array(LARGE))).finally(() => void settled.push("write"));
      const closed = rejection(stream.closed).finally(() => void settled.push("closed"));
      connection.text("last message");
      connection.close(4567, "had enough");

      // What the server sent before its Close frame is read, and then the stream ends.
      const reader = readable.getReader();
      expect(await reader.read()).toEqual({ value: "last message", done: false });
      expect(await reader.read()).toEqual({ value: undefined, done: true });
      // The writable stream is errored where the Close frame comes.
      const error = await rejection(writer.ready);
      expectDOMException(error, "InvalidStateError");
      // The connection is still there: the answer to the Close frame goes out behind the rest of the message.
      expect(settled).toEqual([]);
      connection.socket.resume();
      const frame = await connection.nextFrame();
      expect([frame!.opcode, frame!.length]).toEqual([OP.binary, LARGE]);
      expect(await connection.next()).toBe('close 4567 "had enough"');
      connection.end();

      // The message had not left when the server closed, so the close is not clean.
      const closedError = await closed;
      expect(closedError.constructor).toBe(WebSocketError);
      expect(pick(closedError)).toMatchObject({ closeCode: 4567, reason: "had enough" });
      // The write is rejected behind `closed`, with what the stream is errored with. A program that looks at
      // `closed` first has no unhandled rejection of the write.
      expect(await written).toBe(error);
      expect(settled).toEqual(["closed", "write"]);
      expect(await rejection(writer.write("word"))).toBe(error);
      expect(await rejection(writer.closed)).toBe(error);
    });
  }

  it("a connection that is lost while a write waits rejects the write", async () => {
    await using peer = await createPeer();
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    const { writable } = await stream.opened;
    const writer = writable.getWriter();
    stopReading(connection);
    const written = rejection(writer.write(new Uint8Array(LARGE)));
    const next = rejection(writer.write("queued behind it"));
    connection.reset();
    const closed = await rejection(stream.closed);
    expect(pick(closed)).toMatchObject({ name: "WebSocketError", closeCode: 1006 });
    expect(await written).toBe(closed);
    expect(await next).toBe(closed);
  });

  it("abort() of the writable stream while a write waits drops the connection, and the message is not delivered", async () => {
    await using peer = await createPeer();
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    const { readable, writable } = await stream.opened;
    const writer = writable.getWriter();
    stopReading(connection);
    const written = rejection(writer.write(new Uint8Array(LARGE)));
    const reason = new WebSocketError("gave up", { closeCode: 4001, reason: "too slow" });
    // The write that waits is rejected with the reason, and abort() does not wait for the peer to read.
    await writer.abort(reason);
    expect(await written).toBe(reason);
    // The rest of the message is not sent: a program that sends it again elsewhere does not send it twice.
    const error = await rejection(stream.closed);
    expect(pick(error)).toMatchObject({ name: "WebSocketError", closeCode: 1006, reason: "" });
    expect(await rejection(readable.getReader().read())).toBe(error);
    connection.socket.resume();
    await connection.ended;
    expect(connection.frames).toEqual([]);
    expect(connection.unparsedBytes).toBeGreaterThan(0);
  });

  it("a write that waits and a reader that has stopped do not stop each other", async () => {
    await using peer = await createPeer();
    await using echo = echoServer();
    const clock = await openClock(urlOf(echo));
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    const { readable, writable } = await stream.opened;
    const writer = writable.getWriter();
    stopReading(connection);
    let isWritten = false;
    const written = writer.write(new Uint8Array(LARGE)).then(() => void (isWritten = true));
    // More than a stream holds, so the socket of the client stops reading too.
    const message = Buffer.alloc(40_000, "m").toString();
    for (let i = 0; i < 8; i++) connection.text(message);
    await ioRoundtrips(clock, 20);
    expect(isWritten).toBe(false);

    // The peer reads while the client does not: the write is fulfilled.
    connection.socket.resume();
    await written;
    const frame = await connection.nextFrame();
    expect([frame!.opcode, frame!.length]).toEqual([OP.binary, LARGE]);
    // The client reads while nothing is written: every message is there.
    const reader = readable.getReader();
    for (let i = 0; i < 8; i++) expect(await reader.read()).toEqual({ value: message, done: false });
    clock.close();
    await Promise.all([writer.close(), connection.echoClose()]);
    expect(await stream.closed).toEqual({ closeCode: 1005, reason: "" });
  });

  it("close() behind a write that waits sends the Close frame behind the message", async () => {
    await using peer = await createPeer();
    const stream = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    const { writable } = await stream.opened;
    const writer = writable.getWriter();
    stopReading(connection);
    const written = writer.write(new Uint8Array(LARGE));
    stream.close({ closeCode: 3000 });
    connection.socket.resume();
    const frame = await connection.nextFrame();
    expect([frame!.opcode, frame!.length]).toEqual([OP.binary, LARGE]);
    expect(await connection.next()).toBe("close 3000");
    connection.close(3000);
    connection.end();
    // All of the message left before the Close frame of the server came, so this is a clean close.
    expect(await written).toBeUndefined();
    expect(await stream.closed).toEqual({ closeCode: 3000, reason: "" });
  });
});

describe("backpressure of reads", () => {
  const CHUNK = new Uint8Array(64 * 1024);
  // SO_SNDBUF of the server, so that megabytes are not needed to fill the way to a client that does not read.
  const SEND_BUFFER = 64 * 1024;
  // What the server sends: 32 MiB. It has to be more than the kernel keeps for a loopback connection whose reader
  // has stopped, which is what the receive buffer of the client can grow to: 6 MiB on Linux, and 8 MiB on macOS.
  const TOTAL = 512;

  type Signals = {
    socket: PromiseWithResolvers<Bun.ServerWebSocket<Signals>>;
    backpressured: PromiseWithResolvers<void>;
    drained: PromiseWithResolvers<void>;
    /** The chunks that the server has handed to send(). */
    sent: number;
  };

  // Sends TOTAL chunks. -1 from send() says that the chunk is queued under backpressure: then it waits for drain.
  async function sendAll(ws: Bun.ServerWebSocket<Signals>): Promise<number> {
    let backpressured = 0;
    for (let i = 0; i < TOTAL; i++) {
      ws.data.drained = Promise.withResolvers();
      ws.data.sent = i + 1;
      const status = ws.send(CHUNK);
      if (status === -1) {
        backpressured++;
        ws.data.backpressured.resolve();
        await ws.data.drained.promise;
      } else if (status !== CHUNK.byteLength) {
        // 0: the connection has closed.
        return -1;
      }
    }
    ws.send("the end");
    return backpressured;
  }

  function sendingServer(signals: Signals, secure: boolean) {
    return Bun.serve<Signals>({
      port: 0,
      ...(secure ? { tls } : {}),
      fetch(req, server) {
        if (server.upgrade(req, { data: signals })) return;
        return new Response();
      },
      websocket: {
        open(ws) {
          ws.data.socket.resolve(ws);
        },
        message(ws, message) {
          ws.send(message);
        },
        drain(ws) {
          ws.data.drained.resolve();
        },
        close(ws) {
          ws.data.drained.resolve();
        },
      },
    });
  }

  // A client that reads lets the server send in every turn of the event loop that does I/O, and the server of
  // these tests is in the same event loop. So a server that has sent nothing in 20 such turns has a client that
  // does not read. A client that never stops reading gets all of it, however long it takes, and `isSent` says so.
  async function untilServerStalls(clock: WebSocket, signals: Signals, sent: Promise<number>) {
    await Promise.race([signals.backpressured.promise, sent]);
    for (let stalledTurns = 0, last = -1; stalledTurns < 20; stalledTurns++) {
      await ioRoundtrips(clock, 1);
      if (signals.sent !== last) stalledTurns = 0;
      last = signals.sent;
    }
  }

  for (const secure of [false, true]) {
    it(`a stream that nobody reads stops the server, and a reader gets every message (${secure ? "wss" : "ws"})`, async () => {
      const signals: Signals = {
        socket: Promise.withResolvers(),
        backpressured: Promise.withResolvers(),
        drained: Promise.withResolvers(),
        sent: 0,
      };
      await using server = sendingServer(signals, secure);
      await using echo = echoServer();
      const clock = await openClock(urlOf(echo));
      const stream = new WebSocketStream(urlOf(server, secure), { tls: { rejectUnauthorized: false } });
      const socket = await signals.socket.promise;
      setSocketOptions(socket, 1, SEND_BUFFER);
      const { readable } = await stream.opened;

      let isSent = false;
      const sent = sendAll(socket).finally(() => void (isSent = true));
      // send() of the server says that its buffer is full, and then it sends no more: the client does not read.
      await untilServerStalls(clock, signals, sent);
      expect(isSent).toBe(false);

      // Every message comes once a reader asks, in the order in which the server sent them.
      const reader = readable.getReader();
      let bytes = 0;
      let last: unknown;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw new Error("the stream ended early");
        if (typeof value === "string") {
          last = value;
          break;
        }
        expect(value.constructor).toBe(Uint8Array);
        bytes += value.byteLength;
      }
      expect(last).toBe("the end");
      expect(bytes).toBe(TOTAL * CHUNK.byteLength);
      expect(await sent).toBeGreaterThan(0);
      clock.close();
      await reader.cancel();
      expect(await stream.closed).toEqual({ closeCode: 1005, reason: "" });
    });
  }

  it("a reader that stops stops the server", async () => {
    const signals: Signals = {
      socket: Promise.withResolvers(),
      backpressured: Promise.withResolvers(),
      drained: Promise.withResolvers(),
      sent: 0,
    };
    await using server = sendingServer(signals, false);
    await using echo = echoServer();
    const clock = await openClock(urlOf(echo));
    const stream = new WebSocketStream(urlOf(server));
    const socket = await signals.socket.promise;
    setSocketOptions(socket, 1, SEND_BUFFER);
    const { readable } = await stream.opened;
    const reader = readable.getReader();

    let isSent = false;
    const sent = sendAll(socket).finally(() => void (isSent = true));
    // A reader that takes a few messages and then stops.
    for (let i = 0; i < 4; i++) expect((await reader.read()).value).toHaveLength(CHUNK.byteLength);
    await untilServerStalls(clock, signals, sent);
    expect(isSent).toBe(false);

    // close() does not need a reader: what was not read is dropped.
    stream.close({ closeCode: 3000 });
    expect(await stream.closed).toEqual({ closeCode: 3000, reason: "" });
    clock.close();
    // The server could not send all of it.
    expect(await sent).toBe(-1);
  });
});

/** A program of its own: what it does with a rejection that nothing handles, and what it loads first, is its own. */
async function run(script: string) {
  using dir = tempDir("websocket-stream-program", { "script.mjs": script });
  await using proc = Bun.spawn({
    cmd: [bunExe(), "script.mjs"],
    env: bunEnv,
    cwd: String(dir),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  return { stdout, stderr, exitCode };
}

const echoServerOfScript = `
  const server = Bun.serve({
    port: 0,
    fetch: (req, server) => (server.upgrade(req) ? undefined : new Response(null, { status: 400 })),
    websocket: { message(ws, message) { ws.send(message); } },
  });
  const url = "ws://127.0.0.1:" + server.port;
`;

describe.concurrent("rejections that nobody handles", () => {
  // A port that nothing listens on, which this process holds so that no other server is given it.
  const refusedPort = async () => `const port = ${await closedPort()};`;

  it("a program that waits for opened alone has no unhandled rejection of closed", async () => {
    const { stdout, stderr, exitCode } = await run(`
      ${await refusedPort()}
      process.on("unhandledRejection", reason => console.log("unhandled", reason?.name));
      const stream = new WebSocketStream("ws://127.0.0.1:" + port);
      try {
        await stream.opened;
      } catch (error) {
        console.log("caught", error.name, error.closeCode);
      }
      // The turns in which an unhandled rejection would be reported.
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
      // A promise that is read later is rejected, as it was.
      console.log("closed", await stream.closed.then(() => "fulfilled", error => error.closeCode));
    `);
    expect(stderr).toBe("");
    expect(stdout).toBe("caught WebSocketError null\nclosed 1006\n");
    expect(exitCode).toBe(0);
  });

  it("a program that reads neither promise has no unhandled rejection", async () => {
    const { stdout, stderr, exitCode } = await run(`
      ${await refusedPort()}
      process.on("unhandledRejection", reason => console.log("unhandled", reason?.name));
      new WebSocketStream("ws://127.0.0.1:" + port);
      new WebSocketStream("ws://127.0.0.1:" + port, { signal: AbortSignal.abort() });
      const controller = new AbortController();
      new WebSocketStream("ws://127.0.0.1:" + port, { signal: controller.signal });
      controller.abort();
      process.on("exit", () => console.log("exit"));
    `);
    expect(stderr).toBe("");
    expect(stdout).toBe("exit\n");
    expect(exitCode).toBe(0);
  });

  it("a promise that was read and not handled is an unhandled rejection", async () => {
    const { stdout, stderr, exitCode } = await run(`
      ${await refusedPort()}
      const stream = new WebSocketStream("ws://127.0.0.1:" + port);
      stream.opened.catch(error => console.log("caught", error.name));
      stream.closed;
    `);
    expect(stdout).toBe("caught WebSocketError\n");
    expect(stderr).toContain("WebSocketError: WebSocket connection to 'ws://127.0.0.1:");
    expect(exitCode).toBe(1);
  });

  it("the process ends when the connection has closed, and not before", async () => {
    // The server is in this process: a server in the program would keep it alive by itself.
    await using server = echoServer();
    const { stdout, stderr, exitCode } = await run(`
      const stream = new WebSocketStream(${JSON.stringify(urlOf(server))});
      // Nothing waits at the top of the module: the stream alone keeps the program alive.
      stream.opened.then(async ({ readable, writable }) => {
        const writer = writable.getWriter();
        await writer.write("hello");
        await writer.write("stop");
        const received = [];
        for await (const message of readable) {
          received.push(message);
          if (message === "stop") await writer.close();
        }
        console.log(JSON.stringify(received), JSON.stringify(await stream.closed));
      });
    `);
    expect(stderr).toBe("");
    expect(stdout).toBe('["hello","stop"] {"closeCode":1005,"reason":""}\n');
    expect(exitCode).toBe(0);
  });

  it("a signal that throws where it is let go leaves no promise pending", async () => {
    const { stdout, stderr, exitCode } = await run(`
      ${echoServerOfScript}
      const signal = {
        aborted: false,
        addEventListener() {},
        removeEventListener() { throw new Error("broken signal"); },
      };
      process.on("uncaughtException", error => console.log("uncaught:", error.message));
      const stream = new WebSocketStream(url, { signal });
      const { writable } = await stream.opened;
      console.log("opened");
      await writable.close();
      console.log("closed", JSON.stringify(await stream.closed));
      server.stop(true);
    `);
    expect(stderr).toBe("");
    // What the signal throws is the error of the program, and the stream has settled before it.
    expect(stdout).toBe('uncaught: broken signal\nopened\nclosed {"closeCode":1005,"reason":""}\n');
    expect(exitCode).toBe(0);
  });
});

describe.concurrent("a program that has stored over the globals", () => {
  it("a stream works with the classes of Bun, whatever stands on the global object when it is first read", async () => {
    const { stdout, stderr, exitCode } = await run(`
      ${echoServerOfScript}
      const print = console.log;
      const names = ["WebSocket", "AbortSignal", "DOMException", "ReadableStream", "WritableStream",
        "ReadableStreamDefaultController", "WritableStreamDefaultController", "setImmediate", "setTimeout", "queueMicrotask"];
      const originals = Object.fromEntries(names.map(name => [name, globalThis[name]]));
      for (const name of names) globalThis[name] = function () { throw new Error("the " + name + " of the program was used"); };
      // The first read of the global, which loads the two classes.
      const stream = new WebSocketStream(url, { signal: new AbortController().signal });
      const { readable, writable } = await stream.opened;
      const writer = writable.getWriter();
      const reader = readable.getReader();
      // More writes than are fulfilled in a row without a task in between.
      let received = 0;
      for (let i = 0; i < 1100; i++) {
        await writer.write("message " + i);
        if ((await reader.read()).value === "message " + i) received++;
      }
      print("echoed", received);
      const error = new WebSocketError("mine", { closeCode: 3000 });
      print(error instanceof originals.DOMException, readable instanceof originals.ReadableStream, writable instanceof originals.WritableStream);
      await writer.abort(error);
      print("closed", JSON.stringify(await stream.closed));
      server.stop(true);
    `);
    expect(stderr).toBe("");
    expect(stdout).toBe('echoed 1100\ntrue true true\nclosed {"closeCode":3000,"reason":""}\n');
    expect(exitCode).toBe(0);
  });

  it("what a program adds to Object.prototype is no member of the source or the sink of a stream", async () => {
    const { stdout, stderr, exitCode } = await run(`
      ${echoServerOfScript}
      Object.prototype.type = "bytes";
      Object.prototype.autoAllocateChunkSize = 16;
      const stream = new WebSocketStream(url);
      const { readable, writable } = await stream.opened;
      await writable.getWriter().write("text");
      console.log((await readable.getReader().read()).value);
      stream.close();
      console.log(JSON.stringify(await stream.closed));
      server.stop(true);
    `);
    expect(stderr).toBe("");
    expect(stdout).toBe('text\n{"closeCode":1005,"reason":""}\n');
    expect(exitCode).toBe(0);
  });

  it("methods that a program stores over those of the classes are not called", async () => {
    const { stdout, stderr, exitCode } = await run(`
      ${echoServerOfScript}
      const print = console.log;
      // The classes load here, and the methods are replaced after that.
      const first = new WebSocketStream(url);
      await first.opened;
      first.close();
      await first.closed;
      const used = [];
      const replace = (prototype, name) => Object.defineProperty(prototype, name, {
        configurable: true,
        value() { used.push(name); },
      });
      for (const name of ["close", "terminate", "pause", "resume", "send"]) replace(WebSocket.prototype, name);
      for (const name of ["addEventListener", "removeEventListener", "dispatchEvent"]) replace(EventTarget.prototype, name);
      for (const name of ["enqueue", "close", "error"]) replace(ReadableStreamDefaultController.prototype, name);
      replace(WritableStreamDefaultController.prototype, "error");
      replace(String.prototype, "toWellFormed");
      replace(String.prototype, "charCodeAt");
      const stream = new WebSocketStream(url, { protocols: ["a"], signal: new AbortController().signal });
      const { readable, writable } = await stream.opened;
      await writable.getWriter().write("text");
      print((await readable.getReader().read()).value);
      stream.close({ closeCode: 3000, reason: "é" });
      print(JSON.stringify(await stream.closed), JSON.stringify(used));
      server.stop(true);
    `);
    expect(stderr).toBe("");
    expect(stdout).toBe('text\n{"closeCode":3000,"reason":"é"} []\n');
    expect(exitCode).toBe(0);
  });
});

describe("elsewhere", () => {
  it("a Worker has the two globals", async () => {
    await using server = echoServer();
    const worker = new Worker(
      `data:text/javascript,${encodeURIComponent(`
        const stream = new WebSocketStream(${JSON.stringify(urlOf(server))});
        const { readable, writable } = await stream.opened;
        await writable.getWriter().write("from a worker");
        const { value } = await readable.getReader().read();
        stream.close({ reason: "done" });
        const closed = await stream.closed;
        postMessage({ value, closed, names: [typeof WebSocketStream, typeof WebSocketError, new WebSocketError("x").name] });
      `)}`,
    );
    const [event] = (await once(worker, "message")) as [MessageEvent];
    expect(event.data).toEqual({
      value: "from a worker",
      closed: { closeCode: 1000, reason: "done" },
      names: ["function", "function", "WebSocketError"],
    });
    await worker.terminate();
  });

  it("a ShadowRealm has the two globals", () => {
    const realm = new (globalThis as any).ShadowRealm();
    expect(realm.evaluate(`typeof WebSocketStream + " " + new WebSocketError("x", { reason: "r" }).closeCode`)).toBe(
      "function 1000",
    );
    const thrown = `(() => { try { new WebSocketStream("invalid:"); } catch (e) { return e.name + " " + (e instanceof DOMException); } })()`;
    expect(realm.evaluate(thrown)).toBe("SyntaxError true");
  });

  it("undici exports the two classes", () => {
    expect((undici as any).WebSocketStream).toBe(WebSocketStream);
    expect((undici as any).WebSocketError).toBe(WebSocketError);
    expect(Object.keys(undici)).toContain("WebSocketStream");
    expect((undiciNamespace as any).WebSocketStream).toBe(WebSocketStream);
    expect((undiciNamespace as any).WebSocketError).toBe(WebSocketError);
  });

  it("node:diagnostics_channel hears the request of a stream, and nothing that would hand out its socket", async () => {
    await using server = echoServer();
    const heard: string[] = [];
    const channels = [
      "undici:request:create",
      "undici:request:headers",
      "undici:websocket:open",
      "undici:websocket:close",
      "undici:websocket:socket_error",
      "undici:websocket:ping",
      "undici:websocket:pong",
    ];
    const listeners = channels.map(name => {
      const listener = (message: any) => void heard.push(`${name} ${message.websocket?.url ?? message.request?.path}`);
      subscribe(name, listener);
      return listener;
    });
    try {
      const stream = new WebSocketStream(urlOf(server) + "stream");
      await stream.opened;
      stream.close();
      await stream.closed;
      // A WebSocket is heard on every channel, so the channels have subscribers that work.
      const ws = new WebSocket(urlOf(server) + "plain");
      await once(ws, "open");
      ws.close();
      await once(ws, "close");
    } finally {
      channels.forEach((name, i) => unsubscribe(name, listeners[i]));
    }
    // The handshake is a request as any other. The messages of the other channels have the WebSocket in them.
    expect(heard.filter(line => line.includes("stream"))).toEqual([
      "undici:request:create /stream",
      "undici:request:headers /stream",
    ]);
    expect(heard.filter(line => line.includes("plain")).map(line => line.split(" ")[0])).toEqual([
      "undici:request:create",
      "undici:request:headers",
      "undici:websocket:open",
      "undici:websocket:close",
    ]);
  });

  it("a stream that nothing refers to stays open", async () => {
    await using peer = await createPeer();
    let stream: Stream | null = new WebSocketStream(peer.url);
    const connection = await peer.connection();
    let writer: WritableStreamDefaultWriter | null = (await stream.opened).writable.getWriter();
    // WPT write.any.js: writes that are pending while nothing refers to the stream.
    const writes: Promise<void>[] = [];
    for (let i = 0; i < 20; i++) writes.push(writer.write(new Uint8Array(100_000)));
    stream = writer = null;
    for (let i = 0; i < 5; i++) Bun.gc(true);
    await Promise.all(writes);
    for (let i = 0; i < 20; i++) expect((await connection.nextFrame())!.length).toBe(100_000);
    // The connection is still there for the peer.
    expect(await connection.roundTrip()).toEqual([]);
    await closeFromPeer(connection, 1000);
    await connection.closed;
  });
});

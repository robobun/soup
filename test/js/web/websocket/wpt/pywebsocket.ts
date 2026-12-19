// What the files of websockets/stream/tentative connect to, in place of the servers of web-platform-tests/wpt:
// - the pywebsocket handlers websockets/handlers/*_wsh.py that these files name, by their paths
// - fetch/api/resources/stash-put.py and stash-take.py, which abort.any.js asks whether a connection was made
// Each handler below is the Python one line for line. What pywebsocket does around a handler is in `Stream`.
import { setSocketOptions } from "bun:internal-for-testing";
import { createPeer, OP, response101, type Frame, type RawSocket } from "../raw-peer";

/** pywebsocket's `AbortedByUserException`, and every other exception of a handler: the connection is dropped. */
class Aborted extends Error {}

type Close = { code: number | null; reason: string };
/** `web_socket_passive_closing_handshake`: what to answer the Close frame of the client with. */
type PassiveClose = (code: number, reason: string) => Close | Promise<Close>;

const STATUS_NORMAL_CLOSURE = 1000;
const STATUS_NO_STATUS_RECEIVED = 1005;
const GOODBYE_MESSAGE = "Goodbye";

/** What pywebsocket answers when a handler has no `web_socket_passive_closing_handshake`. */
const normalClosure: PassiveClose = () => ({ code: STATUS_NORMAL_CLOSURE, reason: "" });
/** "Echo close status code and reason", of echo_wsh.py and delayed-passive-close_wsh.py. */
const echoOfClose: PassiveClose = (code, reason) => ({
  code: code === STATUS_NO_STATUS_RECEIVED ? null : code,
  reason,
});

/** pywebsocket's `request.ws_stream`. */
class Stream {
  #serverTerminated = false;

  constructor(
    private socket: RawSocket,
    private passiveClose: PassiveClose,
  ) {}

  /** `receive_message()`: `null` where the Close frame of the client comes, which is answered if this side has not closed. */
  async receiveMessage(): Promise<Frame | null> {
    for (;;) {
      const frame = await this.socket.nextFrame();
      if (frame === undefined) throw new Aborted("the connection was lost");
      if (frame.opcode === OP.ping) this.socket.pong(frame.payload);
      if (frame.opcode === OP.ping || frame.opcode === OP.pong) continue;
      if (frame.opcode !== OP.close) return frame;
      if (this.#serverTerminated) return null;
      const code = frame.length >= 2 ? frame.payload.readUInt16BE(0) : STATUS_NO_STATUS_RECEIVED;
      const answer = await this.passiveClose(code, frame.payload.subarray(2).toString());
      this.#sendClose(answer);
      return null;
    }
  }

  sendMessage(message: Frame) {
    this.socket.send(message.opcode, message.payload);
  }

  sendText(text: string) {
    this.socket.text(text);
  }

  sendPing(payload: string) {
    this.socket.ping(payload);
  }

  #sendClose({ code, reason }: Close) {
    this.#serverTerminated = true;
    this.socket.close(code ?? undefined, reason);
  }

  /** `close_connection(code, reason)`. After a handler returns, pywebsocket calls it with no arguments. */
  async closeConnection(code: number | null = STATUS_NORMAL_CLOSURE, reason = "") {
    if (this.#serverTerminated) return;
    this.#sendClose({ code, reason });
    // "we expect receiving closing handshake right after sending out closing handshake"
    if ((await this.receiveMessage()) !== null) throw new Aborted("Didn't receive valid ack for closing handshake");
  }
}

const isText = (message: Frame, text: string) => message.opcode === OP.text && message.payload.toString() === text;

type Handler = {
  /** `web_socket_do_extra_handshake`: the value of `Sec-WebSocket-Protocol` of the response, if it has one. */
  protocol?: (requested: string | undefined) => string | undefined;
  /** Before the response: `time.sleep()` in `web_socket_do_extra_handshake`. */
  handshakeDelay?: number;
  transfer: (stream: Stream, url: URL, protocol: string | undefined) => Promise<void> | void;
  passiveClose?: PassiveClose;
};

const handlers: Record<string, Handler> = {
  // echo_wsh.py
  "/echo": {
    protocol: requested => (requested?.split(",").some(it => it.trim() === "echo") ? "echo" : undefined),
    async transfer(stream) {
      for (;;) {
        const line = await stream.receiveMessage();
        if (line === null) return;
        stream.sendMessage(line);
        if (isText(line, GOODBYE_MESSAGE)) return;
      }
    },
    passiveClose: echoOfClose,
  },
  // echo_exit_wsh.py
  "/echo_exit": {
    async transfer(stream) {
      for (;;) {
        const line = await stream.receiveMessage();
        if (line === null || isText(line, GOODBYE_MESSAGE)) return;
      }
    },
  },
  // remote-close_wsh.py
  "/remote-close": {
    transfer(stream, url) {
      if (url.searchParams.has("abrupt")) {
        // "Send a ping frame to make sure this isn't misinterpreted as a handshake failure."
        stream.sendPing("ping");
        throw new Aborted("Abort the connection");
      }
      const code = url.searchParams.get("code");
      if (code === null) return stream.closeConnection(null);
      return stream.closeConnection(Number(code), url.searchParams.get("reason") ?? "");
    },
  },
  // passive-close-abort_wsh.py
  "/passive-close-abort": {
    async transfer(stream) {
      while ((await stream.receiveMessage()) !== null);
    },
    passiveClose() {
      throw new Aborted("abrupt close");
    },
  },
  // delayed-passive-close_wsh.py
  "/delayed-passive-close": {
    async transfer(stream) {
      await stream.receiveMessage();
    },
    async passiveClose(code, reason) {
      await Bun.sleep(1000);
      return echoOfClose(code, reason);
    },
  },
  // protocol_array_wsh.py
  "/protocol_array": {
    protocol: requested => requested?.split(",", 1)[0],
    transfer(stream, _url, protocol) {
      stream.sendText(protocol ?? "");
    },
  },
  // handshake_sleep_2_wsh.py
  "/handshake_sleep_2": {
    handshakeDelay: 2000,
    transfer() {},
  },
};

async function serve(socket: RawSocket, handler: Handler, url: URL) {
  // Three subtests write 8 MiB or 20 MiB that has to be on its way still when the Close frame of this side comes.
  // With a receive buffer of 64 KiB here, that holds wherever the send buffer of the client stays under the rest.
  setSocketOptions(socket.socket, 2, 64 * 1024);
  const protocol = handler.protocol?.(socket.header("sec-websocket-protocol"));
  if (handler.handshakeDelay !== undefined) {
    const delay = Promise.withResolvers<boolean>();
    const timer = setTimeout(delay.resolve, handler.handshakeDelay, false);
    // abort.any.js aborts this handshake. Nothing waits for the rest of the delay then.
    const wasAborted = await Promise.race([delay.promise, socket.ended.then(() => true)]);
    clearTimeout(timer);
    if (wasAborted) return socket.destroy();
  }
  socket.write(response101(socket, protocol === undefined ? [] : [`Sec-WebSocket-Protocol: ${protocol}`]));
  const stream = new Stream(socket, handler.passiveClose ?? normalClosure);
  try {
    await handler.transfer(stream, url, protocol);
    await stream.closeConnection();
    socket.end();
  } catch (error) {
    if (!(error instanceof Aborted)) throw error;
    socket.destroy();
  }
  // Two of the files send a message of many megabytes, which nothing reads again.
  socket.frames.length = 0;
}

async function createWebSocketServer(secure: boolean) {
  return createPeer({
    secure,
    respond(socket) {
      const url = new URL(socket.headLines[0].split(" ")[1], "http://localhost");
      const handler = handlers[url.pathname];
      if (handler === undefined) {
        socket.socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return null;
      }
      // A handler runs when the rest of what came with the request has been handed to `socket`.
      queueMicrotask(() => void serve(socket, handler, url));
      return null;
    },
  });
}

export async function startServers() {
  const ws = await createWebSocketServer(false);
  const wss = await createWebSocketServer(true);
  const stash = new Map<string, string>();
  const http = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url);
      const key = url.searchParams.get("key") ?? "";
      switch (url.pathname) {
        case "/fetch/api/resources/stash-put.py":
          stash.set(key, url.searchParams.get("value") ?? "");
          return new Response("OK");
        case "/fetch/api/resources/stash-take.py": {
          const value = stash.get(key);
          stash.delete(key);
          return Response.json(value ?? null);
        }
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  return {
    host: "127.0.0.1",
    ports: { ws: ws.port, wss: wss.port },
    httpOrigin: `http://127.0.0.1:${http.port}`,
    async [Symbol.asyncDispose]() {
      await Promise.all([ws[Symbol.asyncDispose](), wss[Symbol.asyncDispose](), http.stop(true)]);
    },
  };
}

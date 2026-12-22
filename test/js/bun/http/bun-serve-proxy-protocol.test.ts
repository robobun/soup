import type { Server } from "bun";
import { getEventLoopStats, socketFaultInjection, sweepSocketTimers } from "bun:internal-for-testing";
import { afterEach, describe, expect, test } from "bun:test";
import { getFDCount, isLinux, isMacOS, isWindows, tempDir, tls as tlsCert } from "harness";
import { once } from "node:events";
import http2 from "node:http2";
import net from "node:net";
import { networkInterfaces, release } from "node:os";
import { join } from "node:path";
import tls from "node:tls";

const SIGNATURE = Buffer.from("\r\n\r\n\0\r\nQUIT\n", "latin1");

/** A version 1 header for a client on IPv4. */
const v1 = (source: string, port: number) => `PROXY TCP4 ${source} 198.51.100.1 ${port} 443\r\n`;

/** A version 2 header. `command` and `family` are the two bytes behind the signature. */
function v2(command: number, family: number, addresses: number[] | Buffer, values: number[] | Buffer = []) {
  const length = Buffer.alloc(2);
  length.writeUInt16BE(addresses.length + values.length);
  return Buffer.concat([
    SIGNATURE,
    Buffer.from([command, family]),
    length,
    Buffer.from(addresses),
    Buffer.from(values),
  ]);
}
const port16 = (port: number) => [port >> 8, port & 0xff];
/** The addresses of a version 2 header for a client on IPv4. */
const tcp4 = (source: [number, number, number, number], port: number) => [
  ...source,
  198,
  51,
  100,
  1,
  ...port16(port),
  ...port16(443),
];
/** The addresses of a version 2 header for the client `2001:db8::<last>` on IPv6. */
const tcp6 = (last: number, port: number) => [
  ...[0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, last],
  ...[0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
  ...port16(port),
  ...port16(443),
];

const LONGEST = "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff";

const GET = "GET / HTTP/1.1\r\nHost: localhost\r\n\r\n";
const GET_AND_CLOSE = "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n";

/** The body of a response handler that answers with what `server.requestIP()` gives. */
const whoIsIt = (req: Request, server: Server<undefined>) => Response.json(server.requestIP(req));

/** A server, a port of another address than the loopback one, or the path of a Unix socket. */
type Target = { port?: number; host?: string } | string;

/** A connection that keeps what it receives. */
class Connection {
  received = Buffer.alloc(0);
  isClosed = false;
  #wake = Promise.withResolvers<void>();

  constructor(readonly socket: net.Socket) {
    socket.on("data", (chunk: Buffer) => {
      this.received = Buffer.concat([this.received, chunk]);
      this.#changed();
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      this.isClosed = true;
      this.#changed();
    });
  }

  #changed() {
    this.#wake.resolve();
    this.#wake = Promise.withResolvers<void>();
  }

  static async open(server: Target) {
    const socket =
      typeof server === "string"
        ? net.connect({ path: server })
        : net.connect({ port: server.port!, host: server.host ?? "127.0.0.1" });
    const connection = new Connection(socket);
    await once(socket, "connect");
    return connection;
  }

  write(data: string | Uint8Array) {
    this.socket.write(data);
  }

  async closed() {
    while (!this.isClosed) await this.#wake.promise;
    return this.received.toString("latin1");
  }

  /** The next response on the connection, which has a `content-length`. */
  async response() {
    while (true) {
      const text = this.received.toString("latin1");
      const headEnd = text.indexOf("\r\n\r\n");
      if (headEnd !== -1) {
        const length = Number(/^content-length: (\d+)/im.exec(text.slice(0, headEnd))?.[1] ?? 0);
        const end = headEnd + 4 + length;
        if (this.received.length >= end) {
          this.received = this.received.subarray(end);
          return { status: Number(text.slice(9, 12)), body: text.slice(headEnd + 4, end) };
        }
      }
      if (this.isClosed) throw new Error(`closed after ${JSON.stringify(text)}`);
      await this.#wake.promise;
    }
  }

  async json() {
    return JSON.parse((await this.response()).body);
  }

  /** The first `length` bytes that are received from now on. */
  async bytes(length: number) {
    while (this.received.length < length) {
      if (this.isClosed) throw new Error(`closed after ${this.received.length} bytes`);
      await this.#wake.promise;
    }
    const bytes = this.received.subarray(0, length);
    this.received = this.received.subarray(length);
    return bytes;
  }
}

/** What `server.requestIP()` gives for a connection that starts with `chunks`, a header, and then sends a request. */
async function requestIP(server: Target, ...chunks: (string | Uint8Array)[]) {
  const connection = await Connection.open(server);
  for (const chunk of chunks) connection.write(chunk);
  connection.write(GET_AND_CLOSE);
  const address = await connection.json();
  await connection.closed();
  return address;
}

/**
 * Resolves when the server has read everything that was sent to it before the call: it reads one connection after
 * the other, in the order in which their bytes arrived, and this is a whole exchange on a new one.
 */
async function serverHasRead(server: Target) {
  await requestIP(server, v1("192.0.2.1", 1));
}

/** The next turn of the loop of this process, which is the loop of the server too. */
async function nextIteration() {
  const iteration = getEventLoopStats().iteration;
  while (getEventLoopStats().iteration === iteration) await new Promise(resolve => setImmediate(resolve));
}

/** Turns of the loop until `done()`. The deadline is for a failure: the test has to reach its assertions. */
async function until(done: () => boolean, eachTurn?: () => void) {
  for (const deadline = Date.now() + 3000; !done() && Date.now() < deadline; await nextIteration()) eachTurn?.();
}

/** A connection that sends `header` in clear text and then speaks TLS. */
async function secureConnection(server: { port?: number }, header: string | Uint8Array, alpn = "http/1.1") {
  const raw = net.connect({ port: server.port!, host: "127.0.0.1" });
  await once(raw, "connect");
  raw.write(header);
  const secure = tls.connect({ socket: raw, rejectUnauthorized: false, ALPNProtocols: [alpn] });
  const connection = new Connection(secure);
  await once(secure, "secureConnect");
  return connection;
}

/** The first record that the client of node:tls sends. */
async function captureClientHello() {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  const server = net.createServer(socket => {
    let record = Buffer.alloc(0);
    socket.on("error", reject);
    socket.on("data", (chunk: Buffer) => {
      record = Buffer.concat([record, chunk]);
      if (record.length >= 5 && record.length >= 5 + record.readUInt16BE(3)) {
        resolve(record.subarray(0, 5 + record.readUInt16BE(3)));
        socket.destroy();
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const client = tls.connect({
    port: (server.address() as net.AddressInfo).port,
    host: "127.0.0.1",
    rejectUnauthorized: false,
  });
  client.on("error", () => {});
  try {
    return await promise;
  } finally {
    client.destroy();
    server.close();
  }
}

/** The handshake of a WebSocket, which the server answers with one text frame: what its `open` handler sends. */
async function firstMessage(connection: Connection) {
  connection.write(
    "GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
  );
  expect((await connection.response()).status).toBe(101);
  const [opcode, length] = await connection.bytes(2);
  expect(opcode).toBe(0x81);
  return (await connection.bytes(length)).toString();
}

describe("Bun.serve({ proxyProtocol: true })", () => {
  test("requestIP() is the client of a version 1 header", async () => {
    using server = Bun.serve({ port: 0, hostname: "127.0.0.1", proxyProtocol: true, fetch: whoIsIt });
    expect(await requestIP(server, v1("203.0.113.7", 51234))).toEqual({
      address: "203.0.113.7",
      family: "IPv4",
      port: 51234,
    });
    expect(await requestIP(server, "PROXY TCP6 2001:db8::7 2001:db8::1 51235 443\r\n")).toEqual({
      address: "2001:db8::7",
      family: "IPv6",
      port: 51235,
    });
    expect(await requestIP(server, "PROXY TCP6 ::ffff:203.0.113.7 ::1 0 65535\r\n")).toEqual({
      address: "::ffff:203.0.113.7",
      family: "IPv6",
      port: 0,
    });
    // The server that the proxy reached can be of the other family: nginx writes its address as it is.
    expect(await requestIP(server, "PROXY TCP6 2001:db8::7 192.0.2.1 51236 22\r\n")).toEqual({
      address: "2001:db8::7",
      family: "IPv6",
      port: 51236,
    });
    expect(await requestIP(server, "PROXY TCP4 203.0.113.7 ::ffff:10.0.0.5 51237 443\r\n")).toEqual({
      address: "203.0.113.7",
      family: "IPv4",
      port: 51237,
    });
  });

  test("requestIP() is the client of a version 2 header", async () => {
    using server = Bun.serve({ port: 0, hostname: "127.0.0.1", proxyProtocol: true, fetch: whoIsIt });
    expect(await requestIP(server, v2(0x21, 0x11, tcp4([203, 0, 113, 9], 12345)))).toEqual({
      address: "203.0.113.9",
      family: "IPv4",
      port: 12345,
    });
    expect(await requestIP(server, v2(0x21, 0x21, tcp6(9, 12346)))).toEqual({
      address: "2001:db8::9",
      family: "IPv6",
      port: 12346,
    });
    // The id of a VPC endpoint, as a Network Load Balancer of AWS adds it.
    const values = Buffer.concat([Buffer.from([0xea, 0, 23, 1]), Buffer.from("vpce-08d2bf15fac5001c9")]);
    expect(await requestIP(server, v2(0x21, 0x11, tcp4([203, 0, 113, 10], 12347), values))).toEqual({
      address: "203.0.113.10",
      family: "IPv4",
      port: 12347,
    });
  });

  test("every request of a connection has the client of its header", async () => {
    using server = Bun.serve({ port: 0, hostname: "127.0.0.1", proxyProtocol: true, fetch: whoIsIt });
    const connection = await Connection.open(server);
    connection.write(v1("203.0.113.7", 51234) + GET + GET);
    const client = { address: "203.0.113.7", family: "IPv4", port: 51234 };
    expect([await connection.json(), await connection.json()]).toEqual([client, client]);
    connection.write(GET_AND_CLOSE);
    expect(await connection.json()).toEqual(client);
    await connection.closed();
  });

  test("a header that names no client leaves the address of the peer", async () => {
    using server = Bun.serve({ port: 0, hostname: "127.0.0.1", proxyProtocol: true, fetch: whoIsIt });
    const unix = new Array(216).fill(0);
    for (const header of [
      "PROXY UNKNOWN\r\n",
      "PROXY UNKNOWN ffff:f...f:ffff ffff:f...f:ffff 65535 65535\r\n",
      // LOCAL, as for the health check of a load balancer. Its family and addresses are ignored.
      v2(0x20, 0x00, []),
      v2(0x20, 0x11, tcp4([203, 0, 113, 7], 51234)),
      // A client that is not on TCP over IP.
      v2(0x21, 0x00, []),
      v2(0x21, 0x12, tcp4([203, 0, 113, 7], 51234)),
      v2(0x21, 0x22, tcp6(7, 51234)),
      v2(0x21, 0x31, unix),
    ]) {
      const connection = await Connection.open(server);
      connection.write(header);
      connection.write(GET_AND_CLOSE);
      expect(await connection.json()).toEqual({
        address: "127.0.0.1",
        family: "IPv4",
        port: connection.socket.localPort,
      });
      await connection.closed();
    }
  });

  test("the request can come later than the header", async () => {
    using server = Bun.serve({ port: 0, hostname: "127.0.0.1", proxyProtocol: true, fetch: whoIsIt });
    const connection = await Connection.open(server);
    connection.write(v1("203.0.113.7", 51234));
    await serverHasRead(server);
    connection.write(GET_AND_CLOSE);
    expect(await connection.json()).toEqual({ address: "203.0.113.7", family: "IPv4", port: 51234 });
    await connection.closed();
  });

  test("a header can come in parts", async () => {
    using server = Bun.serve({ port: 0, hostname: "127.0.0.1", proxyProtocol: true, fetch: whoIsIt });
    // 2,000 bytes that say nothing (PP2_TYPE_NOOP) behind the addresses.
    const values = Buffer.concat([Buffer.from([0x04, 0x07, 0xcd]), Buffer.alloc(1997, "x")]);
    const ipv4 = { address: "203.0.113.7", family: "IPv4", port: 51234 };
    const ipv6 = { address: "2001:db8::7", family: "IPv6", port: 51234 };
    const longest = { address: LONGEST, family: "IPv6", port: 65535 };
    // The header, the client it names, and where it is cut.
    const headers: [Buffer, typeof ipv4 | null, number[]][] = [
      [Buffer.from(v1("203.0.113.7", 51234)), ipv4, [1, 5, 6, 17, 44, 45]],
      [v2(0x21, 0x11, tcp4([203, 0, 113, 7], 51234)), ipv4, [1, 12, 15, 16, 20, 27]],
      [v2(0x21, 0x11, tcp4([203, 0, 113, 7], 51234), values), ipv4, [16, 28, 29, 1000, 2027]],
      [v2(0x21, 0x21, tcp6(7, 51234), values), ipv6, [51, 52, 53, 2051]],
      [v2(0x20, 0x00, [], values), null, [15, 16, 17, 2015]],
      // The longest headers of version 1: 104 bytes for a client, and 107.
      [Buffer.from(`PROXY TCP6 ${LONGEST} ${LONGEST} 65535 65535\r\n`), longest, [1, 52, 102, 103]],
      [Buffer.from("PROXY UNKNOWN " + Buffer.alloc(91, "a").toString() + "\r\n"), null, [1, 105, 106]],
    ];
    for (const [header, client, cuts] of headers) {
      const expected = (connection: Connection) =>
        client ?? { address: "127.0.0.1", family: "IPv4", port: connection.socket.localPort };
      // Two parts, cut at each of the places.
      for (const cut of cuts) {
        const connection = await Connection.open(server);
        connection.write(header.subarray(0, cut));
        await serverHasRead(server);
        connection.write(Buffer.concat([header.subarray(cut), Buffer.from(GET_AND_CLOSE)]));
        expect(await connection.json()).toEqual(expected(connection));
        await connection.closed();
      }
      // A part for each of the places, and the request alone.
      const connection = await Connection.open(server);
      let from = 0;
      for (const cut of [...cuts, header.length]) {
        connection.write(header.subarray(from, cut));
        await serverHasRead(server);
        from = cut;
      }
      connection.write(GET_AND_CLOSE);
      expect(await connection.json()).toEqual(expected(connection));
      await connection.closed();
    }
  });

  test("a connection that starts with anything else is closed and gets no answer", async () => {
    // The clients whose requests arrived.
    const clients: string[] = [];
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      proxyProtocol: true,
      fetch(req, server) {
        clients.push(server.requestIP(req)!.address);
        return whoIsIt(req, server);
      },
    });
    for (const start of [
      GET_AND_CLOSE,
      "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n",
      // Not exactly a header.
      "PROXY TCP4 203.0.113.7 198.51.100.1 51234\r\n" + GET_AND_CLOSE,
      "PROXY TCP4 203.0.113.07 198.51.100.1 51234 443\r\n" + GET_AND_CLOSE,
      "PROXY TCP4 203.0.113.7 198.51.100.1 65536 443\r\n" + GET_AND_CLOSE,
      "PROXY TCP4 203.0.113.7 198.51.100.1 51234 443\n" + GET_AND_CLOSE,
      "PROXY TCP4  203.0.113.7 198.51.100.1 51234 443\r\n" + GET_AND_CLOSE,
      "PROXY TCP6 203.0.113.7 198.51.100.1 51234 443\r\n" + GET_AND_CLOSE,
      "proxy TCP4 203.0.113.7 198.51.100.1 51234 443\r\n" + GET_AND_CLOSE,
      "PROXY UNKNOWN " + Buffer.alloc(200, "x").toString() + "\r\n" + GET_AND_CLOSE,
      // Version 3, a command that does not exist, a family that does not exist, addresses that are too short.
      Buffer.concat([v2(0x31, 0x11, tcp4([203, 0, 113, 7], 51234)), Buffer.from(GET_AND_CLOSE)]),
      Buffer.concat([v2(0x22, 0x11, tcp4([203, 0, 113, 7], 51234)), Buffer.from(GET_AND_CLOSE)]),
      Buffer.concat([v2(0x21, 0x41, tcp4([203, 0, 113, 7], 51234)), Buffer.from(GET_AND_CLOSE)]),
      Buffer.concat([v2(0x21, 0x11, tcp4([203, 0, 113, 7], 51234).slice(0, 11)), Buffer.from(GET_AND_CLOSE)]),
      Buffer.concat([v2(0x21, 0x21, tcp4([203, 0, 113, 7], 51234)), Buffer.from(GET_AND_CLOSE)]),
    ]) {
      const connection = await Connection.open(server);
      connection.write(start);
      expect(await connection.closed()).toBe("");
    }
    // Decided in the second read.
    for (const [first, second] of [
      ["PROXY ", "TCP4 nothing\r\n" + GET_AND_CLOSE],
      ["PROXY TCP4 203.0.113.7 198.51.100.1 51234 443", "\n" + GET_AND_CLOSE],
      ["PROX", "IED\r\n" + GET_AND_CLOSE],
      ["\r\n\r\n", "\r\n" + GET_AND_CLOSE],
      ["PROXY UNKNOWN " + Buffer.alloc(80, "x").toString(), Buffer.alloc(80, "x").toString() + "\r\n" + GET_AND_CLOSE],
    ]) {
      const connection = await Connection.open(server);
      connection.write(first);
      await serverHasRead(server);
      connection.write(second);
      expect(await connection.closed()).toBe("");
    }
    // Only serverHasRead() got through, and the server goes on.
    expect(await requestIP(server, v1("203.0.113.7", 51234))).toEqual({
      address: "203.0.113.7",
      family: "IPv4",
      port: 51234,
    });
    expect(clients).toEqual(["192.0.2.1", "192.0.2.1", "192.0.2.1", "192.0.2.1", "192.0.2.1", "203.0.113.7"]);
  });

  test("a peer that ends before its header is whole gets no answer", async () => {
    using server = Bun.serve({ port: 0, hostname: "127.0.0.1", proxyProtocol: true, fetch: whoIsIt });
    for (const start of ["", "PROXY TCP4 203.0.113.7", SIGNATURE]) {
      const connection = await Connection.open(server);
      connection.socket.end(start);
      expect(await connection.closed()).toBe("");
    }
    expect(await requestIP(server, v1("203.0.113.7", 51234))).toEqual({
      address: "203.0.113.7",
      family: "IPv4",
      port: 51234,
    });
  });

  test("a connection whose header does not come in time is closed", async () => {
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      proxyProtocol: true,
      // The time that the server gives a request does not count for the header.
      idleTimeout: 0,
      fetch: whoIsIt,
    });
    const connections = [await Connection.open(server), await Connection.open(server)];
    connections[0].write("PROXY TCP4 203.0.113.7");
    connections[1].write(v2(0x21, 0x11, tcp4([203, 0, 113, 7], 51234), new Array(100).fill(0)).subarray(0, 40));
    await serverHasRead(server);
    // A sweep is 4 seconds of the server's clock. A byte in each of them does not put the end off: the time is
    // for the whole header.
    sweepSocketTimers(1);
    await serverHasRead(server);
    expect(connections.map(connection => connection.isClosed)).toEqual([false, false]);
    for (const byte of " 19") {
      connections[0].write(byte);
      connections[1].write(Buffer.alloc(1));
      await serverHasRead(server);
      sweepSocketTimers(1);
    }
    await serverHasRead(server);
    expect(connections.map(connection => [connection.isClosed, connection.received.length])).toEqual([
      [true, 0],
      [true, 0],
    ]);
    // A connection with a header has the time that the server gives a request.
    const connection = await Connection.open(server);
    connection.write(v1("203.0.113.7", 51234));
    await serverHasRead(server);
    sweepSocketTimers(8);
    connection.write(GET_AND_CLOSE);
    expect(await connection.json()).toEqual({ address: "203.0.113.7", family: "IPv4", port: 51234 });
    await connection.closed();
  });

  test("stop() closes the connections whose header is not whole", async () => {
    using server = Bun.serve({ port: 0, hostname: "127.0.0.1", proxyProtocol: true, fetch: whoIsIt });
    const connections = [await Connection.open(server), await Connection.open(server), await Connection.open(server)];
    connections[0].write("PROXY TCP4 203.0.113.7");
    connections[1].write(v2(0x21, 0x11, tcp4([203, 0, 113, 7], 51234), new Array(100).fill(0)).subarray(0, 40));
    connections[2].write("\r");
    await serverHasRead(server);
    await server.stop(true);
    for (const connection of connections) expect(await connection.closed()).toBe("");
  });

  test("many connections at once each have their own client", async () => {
    using server = Bun.serve({ port: 0, hostname: "127.0.0.1", proxyProtocol: true, fetch: whoIsIt });
    const clients = Array.from({ length: 64 }, (_, i) => ({
      address: `203.0.113.${i + 1}`,
      family: "IPv4",
      port: 20000 + i,
    }));
    const seen = await Promise.all(
      clients.map(({ address, port }, i) =>
        requestIP(
          server,
          i % 2 ? v1(address, port) : v2(0x21, 0x11, tcp4(address.split(".").map(Number) as any, port)),
        ),
      ),
    );
    expect(seen).toEqual(clients);
  });

  test("many TLS connections at once each have their own client", async () => {
    // More than an iteration of the server's loop takes handshakes for: most of them wait for their turn.
    using server = Bun.serve({ port: 0, hostname: "127.0.0.1", proxyProtocol: true, tls: tlsCert, fetch: whoIsIt });
    const clients = Array.from({ length: 64 }, (_, i) => ({
      address: `203.0.113.${i + 1}`,
      family: "IPv4",
      port: 20000 + i,
    }));
    const seen = await Promise.all(
      clients.map(async ({ address, port }) => {
        const connection = await secureConnection(server, v1(address, port));
        connection.write(GET_AND_CLOSE);
        const client = await connection.json();
        await connection.closed();
        return client;
      }),
    );
    expect(seen).toEqual(clients);
  });

  test("a request body behind the header arrives whole", async () => {
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      proxyProtocol: true,
      async fetch(req, server) {
        return Response.json({ from: server.requestIP(req)!.address, length: (await req.bytes()).length });
      },
    });
    const body = Buffer.alloc(300_000, "b");
    const connection = await Connection.open(server);
    connection.write(
      Buffer.concat([
        Buffer.from(v1("203.0.113.7", 51234)),
        Buffer.from(
          `POST / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n`,
        ),
        body,
      ]),
    );
    expect(await connection.json()).toEqual({ from: "203.0.113.7", length: body.length });
    await connection.closed();
  });

  test("reload() keeps the listener and what it asks of a connection", async () => {
    using server = Bun.serve({ port: 0, hostname: "127.0.0.1", proxyProtocol: true, fetch: () => new Response("old") });
    server.reload({ fetch: whoIsIt });
    expect(await requestIP(server, v1("203.0.113.7", 51234))).toEqual({
      address: "203.0.113.7",
      family: "IPv4",
      port: 51234,
    });
    const connection = await Connection.open(server);
    connection.write(GET_AND_CLOSE);
    expect(await connection.closed()).toBe("");
  });

  test("the header comes before the TLS handshake", async () => {
    using server = Bun.serve({ port: 0, hostname: "127.0.0.1", proxyProtocol: true, tls: tlsCert, fetch: whoIsIt });
    for (const header of [v1("203.0.113.7", 51234), v2(0x21, 0x11, tcp4([203, 0, 113, 7], 51234))]) {
      const raw = net.connect({ port: server.port!, host: "127.0.0.1" });
      await once(raw, "connect");
      raw.write(header);
      const secure = tls.connect({ socket: raw, rejectUnauthorized: false, ALPNProtocols: ["http/1.1"] });
      const connection = new Connection(secure);
      await once(secure, "secureConnect");
      connection.write(GET_AND_CLOSE);
      expect(await connection.json()).toEqual({ address: "203.0.113.7", family: "IPv4", port: 51234 });
      await connection.closed();
    }
  });

  test("a TLS handshake without the header in front of it is refused", async () => {
    let requests = 0;
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      proxyProtocol: true,
      tls: tlsCert,
      fetch() {
        requests++;
        return new Response("no");
      },
    });
    const secure = tls.connect({ port: server.port, host: "127.0.0.1", rejectUnauthorized: false });
    const [error] = await once(secure, "error");
    expect(error.code).toBe("ECONNRESET");
    // A peer that says nothing gets nothing: no alert and no other record of TLS.
    const connection = await Connection.open(server);
    connection.socket.end();
    expect(await connection.closed()).toBe("");
    expect(requests).toBe(0);
  });

  test("HTTP/2 over TLS and with prior knowledge", async () => {
    for (const options of [{ tls: tlsCert }, {}]) {
      using server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        proxyProtocol: true,
        http2: true,
        ...options,
        fetch: whoIsIt,
      });
      const raw = net.connect({ port: server.port!, host: "127.0.0.1" });
      await once(raw, "connect");
      raw.write(v2(0x21, 0x21, tcp6(7, 51234)));
      const socket =
        "tls" in options ? tls.connect({ socket: raw, rejectUnauthorized: false, ALPNProtocols: ["h2"] }) : raw;
      const session = http2.connect(server.url, { createConnection: () => socket });
      try {
        const seen: unknown[] = [];
        for (let i = 0; i < 2; i++) {
          const stream = session.request({ ":path": "/" });
          let body = "";
          stream.setEncoding("utf8").on("data", chunk => (body += chunk));
          await once(stream, "end");
          seen.push(JSON.parse(body));
        }
        const client = { address: "2001:db8::7", family: "IPv6", port: 51234 };
        expect(seen).toEqual([client, client]);
      } finally {
        session.close();
      }
    }
  });

  describe("ws.remoteAddress is the client of the header", () => {
    const options = {
      proxyProtocol: true,
      fetch(req: Request, server: Server<undefined>) {
        if (server.upgrade(req)) return;
        return new Response("no upgrade", { status: 400 });
      },
      websocket: {
        open(ws: Bun.ServerWebSocket) {
          ws.send(String(ws.remoteAddress));
        },
        message() {},
      },
    };

    test("without TLS", async () => {
      using server = Bun.serve({ port: 0, hostname: "127.0.0.1", ...options });
      for (const [header, address] of [
        [v1("203.0.113.7", 51234), "203.0.113.7"],
        [v2(0x21, 0x21, tcp6(7, 51234)), "2001:db8::7"],
        ["PROXY UNKNOWN\r\n", "127.0.0.1"],
      ] as const) {
        const connection = await Connection.open(server);
        connection.write(header);
        expect(await firstMessage(connection)).toBe(address);
        connection.socket.destroy();
      }
    });

    test("with TLS", async () => {
      using server = Bun.serve({ port: 0, hostname: "127.0.0.1", tls: tlsCert, ...options });
      for (const [header, address] of [
        [v1("203.0.113.7", 51234), "203.0.113.7"],
        [v2(0x20, 0x00, []), "127.0.0.1"],
      ] as const) {
        const connection = await secureConnection(server, header);
        expect(await firstMessage(connection)).toBe(address);
        connection.socket.destroy();
      }
    });

    test("on a Unix socket", async () => {
      using dir = tempDir("proxy-protocol-ws", {});
      const path = join(String(dir), "s");
      using server = Bun.serve({ unix: path, ...options });
      for (const [header, address] of [
        [v1("203.0.113.7", 51234), "203.0.113.7"],
        // The peer of a Unix socket has no address.
        ["PROXY UNKNOWN\r\n", "undefined"],
      ] as const) {
        const connection = await Connection.open(path);
        connection.write(header);
        expect(await firstMessage(connection)).toBe(address);
        connection.socket.destroy();
      }
    });
  });

  test("on a Unix socket requestIP() is the client of the header, or null", async () => {
    using dir = tempDir("proxy-protocol", {});
    const path = join(String(dir), "s");
    using server = Bun.serve({ unix: path, proxyProtocol: true, fetch: whoIsIt });
    expect(await requestIP(path, v1("203.0.113.7", 51234))).toEqual({
      address: "203.0.113.7",
      family: "IPv4",
      port: 51234,
    });
    expect(await requestIP(path, v2(0x21, 0x21, tcp6(7, 51234)))).toEqual({
      address: "2001:db8::7",
      family: "IPv6",
      port: 51234,
    });
    expect(await requestIP(path, "PROXY UNKNOWN\r\n")).toBe(null);
    expect(server.url.protocol).toBe("unix:");
  });

  test("the option is a boolean", () => {
    const fetch = () => new Response("no");
    for (const proxyProtocol of ["true", 1, {}, null, "v2"]) {
      expect(() => {
        using server = Bun.serve({ port: 0, proxyProtocol: proxyProtocol as any, fetch });
      }).toThrow("Expected proxyProtocol to be a boolean");
    }
    expect(() => {
      using server = Bun.serve({ port: 0, proxyProtocol: true, http3: true, tls: tlsCert, fetch });
    }).toThrow("proxyProtocol cannot be used with http3");
    using server = Bun.serve({ port: 0, proxyProtocol: undefined, fetch });
    expect(server.port).toBeGreaterThan(0);
  });

  test("without the option a header is no request", async () => {
    for (const proxyProtocol of [false, undefined]) {
      using server = Bun.serve({ port: 0, hostname: "127.0.0.1", proxyProtocol, fetch: whoIsIt });
      const connection = await Connection.open(server);
      connection.write(v1("203.0.113.7", 51234) + GET_AND_CLOSE);
      expect((await connection.response()).status).toBe(400);
      await connection.closed();
      const plain = await Connection.open(server);
      plain.write(GET_AND_CLOSE);
      expect(await plain.json()).toEqual({ address: "127.0.0.1", family: "IPv4", port: plain.socket.localPort });
      await plain.closed();
    }
  });

  describe("stop() lets the connections finish whose header has come", () => {
    // The first request stops the server. By then it has accepted the other connections and not read them.
    async function answers(
      options: Partial<Bun.Serve.Options<undefined>>,
      connect: (server: Server<undefined>, i: number) => Promise<Connection>,
    ) {
      let stopped: Promise<void> | undefined;
      using server = Bun.serve({
        proxyProtocol: true,
        idleTimeout: 255,
        ...options,
        fetch() {
          stopped ??= server.stop();
          return new Response("ok");
        },
      } as Bun.Serve.Options<undefined>);
      const connections = await Promise.all(Array.from({ length: 30 }, (_, i) => connect(server, i)));
      for (const connection of connections) connection.write(GET);
      const statuses = await Promise.all(
        connections.map(async connection => {
          const status = await connection.response().then(
            response => response.status,
            () => 0,
          );
          connection.socket.end();
          await connection.closed();
          return status;
        }),
      );
      await stopped;
      return statuses;
    }
    const all = new Array(30).fill(200);

    test("on a Unix socket", async () => {
      using dir = tempDir("proxy-protocol-stop", {});
      const path = join(String(dir), "s");
      const connect = async (_: Server<undefined>, i: number) => {
        const connection = await Connection.open(path);
        connection.write(v1("203.0.113.7", 20000 + i));
        return connection;
      };
      expect(await answers({ unix: path }, connect)).toEqual(all);
    });

    test("behind TLS handshakes that wait for their turn", async () => {
      // An iteration of the server's loop takes five handshakes, so most of these wait when the first request comes.
      const connect = async (server: Server<undefined>, i: number) => {
        const raw = net.connect({ port: server.port!, host: "127.0.0.1" });
        await once(raw, "connect");
        raw.write(v1("203.0.113.7", 20000 + i));
        const secure = tls.connect({ socket: raw, rejectUnauthorized: false, ALPNProtocols: ["http/1.1"] });
        const connection = new Connection(secure);
        // The request is written now and goes out when the handshake is done.
        return connection;
      };
      expect(await answers({ port: 0, hostname: "127.0.0.1", tls: tlsCert }, connect)).toEqual(all);
    });

    test("and closes those whose header has not come whole", async () => {
      using dir = tempDir("proxy-protocol-stop", {});
      const path = join(String(dir), "s");
      using server = Bun.serve({ unix: path, proxyProtocol: true, fetch: whoIsIt });
      const connections = [await Connection.open(path), await Connection.open(path), await Connection.open(path)];
      connections[0].write("PROXY TCP4 203.0.113.7");
      connections[1].write(v2(0x21, 0x11, tcp4([203, 0, 113, 7], 51234), new Array(100).fill(0)).subarray(0, 40));
      connections[2].write(GET_AND_CLOSE);
      await server.stop();
      for (const connection of connections) expect(await connection.closed()).toBe("");
    });
  });

  // These tests count what one turn of the server's loop reads, so a write() has to return with its bytes in the
  // receive buffer of the server. A Unix socket does that everywhere. TCP loopback does it on Linux and Windows 11,
  // and it is another path through the loop: Linux reads a connection in the turn that accepts it (TCP_DEFER_ACCEPT).
  // macOS and Windows Server 2019 can deliver TCP loopback many turns later (test/js/bun/net/tls-fixture-transport.ts).
  const lateLoopback = isMacOS || (isWindows && release() === "10.0.17763");
  describe.each(lateLoopback ? ["a Unix socket"] : ["TCP", "a Unix socket"])(
    "connections that arrive together at a TLS server over %s",
    transport => {
      /** The server, and what a client of it connects to. */
      function listen() {
        const dir = transport === "TCP" ? undefined : tempDir("proxy-protocol-turns", {});
        const path = dir && join(String(dir), "s");
        const server = Bun.serve({
          ...(path ? { unix: path } : { port: 0, hostname: "127.0.0.1" }),
          proxyProtocol: true,
          tls: tlsCert,
          fetch: whoIsIt,
        } as Bun.Serve.Options<undefined>);
        return {
          server,
          target: (path ?? server) as Target,
          [Symbol.dispose]() {
            server.stop(true);
            dir?.[Symbol.dispose]();
          },
        };
      }

      test("take their turns at a handshake behind the header as without it", async () => {
        // MAX_LOW_PRIO_SOCKETS_PER_LOOP_ITERATION in packages/bun-usockets/src/loop.c
        const perIteration = 5;
        const count = 30;
        const hello = await captureClientHello();
        using listener = listen();
        const connections = await Promise.all(Array.from({ length: count }, () => Connection.open(listener.target)));
        // The turn of the loop in which the first bytes of the server came to each of them. A connection that the
        // server closes without a byte counts too: the test has to reach its assertions.
        const arrivals: number[] = [];
        const arrived = Promise.withResolvers<void>();
        for (const { socket } of connections) {
          const arrive = () => {
            socket.off("data", arrive).off("close", arrive);
            arrivals.push(getEventLoopStats().iteration);
            if (arrivals.length === count) arrived.resolve();
          };
          socket.on("data", arrive).on("close", arrive);
        }
        // Header and ClientHello in one write, and all of them in one turn of this loop.
        for (const [i, connection] of connections.entries()) {
          connection.write(Buffer.concat([Buffer.from(v1("203.0.113.7", 20000 + i)), hello]));
        }
        await arrived.promise;
        for (const { socket } of connections) socket.destroy();
        // A handshake record, not an alert.
        expect(connections.map(connection => connection.received[0])).toEqual(new Array(count).fill(22));
        expect(new Set(arrivals).size).toBeGreaterThanOrEqual(count / perIteration);
      });

      // Twelve at once: a turn of the server's loop reads five and puts the others in a queue.
      async function twelve(target: Target, start: Buffer) {
        const connections = await Promise.all(Array.from({ length: 12 }, () => Connection.open(target)));
        for (const connection of connections) connection.write(start);
        await nextIteration();
        return connections;
      }

      test("are closed by stop(true) while they wait for their turn", async () => {
        const hello = await captureClientHello();
        using listener = listen();
        const start = Buffer.concat([Buffer.from(v1("203.0.113.7", 51234)), hello]);
        const connections = await twelve(listener.target, start);
        await listener.server.stop(true);
        await Promise.all(connections.map(connection => connection.closed()));
        // Those that had their turn got the start of a handshake, and those in the queue nothing.
        const answered = connections.filter(connection => connection.received.length > 0);
        expect(answered.map(connection => connection.received[0])).toEqual(new Array(answered.length).fill(22));
        expect(answered.length).toBeGreaterThan(0);
        expect(answered.length).toBeLessThan(connections.length);
      });

      test("are closed when their header does not come", async () => {
        using listener = listen();
        const connections = await twelve(listener.target, Buffer.from("PROXY TCP4 203.0.113.7"));
        // The time in the queue does not count, so those in it outlive the first sweeps.
        await until(
          () => connections.every(connection => connection.isClosed),
          () => sweepSocketTimers(1),
        );
        expect(connections.map(connection => [connection.isClosed, connection.received.length])).toEqual(
          new Array(12).fill([true, 0]),
        );
      });
    },
  );

  // A descriptor count is a number of this process, which has the clients too: all of them are closed first.
  describe.skipIf(!isLinux && !isMacOS)("a connection that never opens leaves no descriptor behind", () => {
    test.each([
      ["without TLS", {}],
      ["with TLS", { tls: tlsCert }],
    ])("%s", async (_, options) => {
      let requests = 0;
      using server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        proxyProtocol: true,
        ...options,
        fetch() {
          requests++;
          return new Response("no");
        },
      });
      const baseline = getFDCount();
      const closed: Promise<string>[] = [];
      for (let i = 0; i < 32; i++) {
        // No header, the end of the peer in a header, and a reset in a header.
        const [none, ended, reset] = await Promise.all([
          Connection.open(server),
          Connection.open(server),
          Connection.open(server),
        ]);
        none.write(GET_AND_CLOSE);
        ended.socket.end("PROXY TCP4 203.0.113.7");
        reset.write(SIGNATURE);
        reset.socket.resetAndDestroy();
        closed.push(none.closed(), ended.closed(), reset.closed());
      }
      expect(await Promise.all(closed)).toEqual(new Array(96).fill(""));
      // A connection that the server reads after all of those: a header, and the end of the peer.
      const last = await Connection.open(server);
      last.socket.end(v1("192.0.2.1", 1));
      await last.closed();
      // The server closes a connection in the turn of its loop after the one in which the peer left.
      await until(() => getFDCount() <= baseline);
      expect(getFDCount()).toBeLessThanOrEqual(baseline);
      expect(requests).toBe(0);
    });
  });

  describe("/bun:info is for a client on this machine that a proxy on this machine names", () => {
    const info = (host: string) => `GET /bun:info HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`;
    const options = { proxyProtocol: true, development: true, fetch: () => new Response("the handler") };
    /** Who answers a request for /bun:info on a connection that starts with `header`. */
    async function answer(target: Target, header: string | Uint8Array, host: string) {
      const connection = await Connection.open(target);
      connection.write(header);
      connection.write(info(host));
      const { body } = await connection.response();
      await connection.closed();
      return body.includes("bun_version") ? "/bun:info" : body;
    }
    const loopback = tcp4([127, 0, 0, 1], 51234);
    // What names no client says nothing about where the request comes from.
    const nameless: (string | Buffer)[] = [
      "PROXY UNKNOWN\r\n",
      v2(0x20, 0x00, []),
      v2(0x20, 0x11, loopback),
      v2(0x21, 0x00, []),
      v2(0x21, 0x12, loopback),
    ];

    test("over TCP", async () => {
      using server = Bun.serve({ port: 0, hostname: "127.0.0.1", ...options });
      expect(await answer(server, v1("127.0.0.1", 51234), "127.0.0.1")).toBe("/bun:info");
      expect(await answer(server, v2(0x21, 0x11, loopback), "localhost")).toBe("/bun:info");
      expect(await answer(server, "PROXY TCP6 ::1 ::1 51234 443\r\n", "127.0.0.1")).toBe("/bun:info");
      expect(await answer(server, v1("203.0.113.7", 51234), "127.0.0.1")).toBe("the handler");
      expect(await answer(server, v1("127.0.0.1", 51234), "attacker.example")).toBe("the handler");
      for (const header of nameless) expect(await answer(server, header, "127.0.0.1")).toBe("the handler");
    });

    // A peer that is not on the loopback interface. A machine with no other interface has no such proxy.
    const address = Object.values(networkInterfaces())
      .flat()
      .find(address => address && address.family === "IPv4" && !address.internal)?.address;
    test.skipIf(!address)("not from a proxy on another machine, whatever its header says", async () => {
      using server = Bun.serve({ port: 0, hostname: "0.0.0.0", ...options });
      const target = { port: server.port, host: address };
      expect(await answer(target, v1("127.0.0.1", 51234), "127.0.0.1")).toBe("the handler");
      expect(await answer(target, "PROXY UNKNOWN\r\n", "127.0.0.1")).toBe("the handler");
    });

    test("on a Unix socket", async () => {
      using dir = tempDir("proxy-protocol-info", {});
      const path = join(String(dir), "s");
      using server = Bun.serve({ unix: path, ...options });
      expect(await answer(path, v1("127.0.0.1", 51234), "localhost")).toBe("/bun:info");
      expect(await answer(path, v1("203.0.113.7", 51234), "localhost")).toBe("the handler");
      expect(await answer(path, v1("127.0.0.1", 51234), "attacker.example")).toBe("the handler");
      for (const header of nameless) expect(await answer(path, header, "localhost")).toBe("the handler");
    });
  });
});

// Every recv() of the process gives at most `bytes`: a header, and all behind it, is cut at each multiple of that.
describe.skipIf(!socketFaultInjection.available())("a header that the server reads a few bytes at a time", () => {
  afterEach(() => socketFaultInjection.clear());

  const ipv4 = { address: "203.0.113.7", family: "IPv4", port: 51234 };
  const values = Buffer.concat([Buffer.from([0x04, 0x01, 0x29]), Buffer.alloc(297, "x")]);
  const headers: [Buffer, object | null][] = [
    [Buffer.from(v1("203.0.113.7", 51234)), ipv4],
    // The longest for a client, 104 bytes, and the longest there is, 107 bytes.
    [
      Buffer.from(`PROXY TCP6 ${LONGEST} ${LONGEST} 65535 65535\r\n`),
      { address: LONGEST, family: "IPv6", port: 65535 },
    ],
    [Buffer.from("PROXY UNKNOWN " + Buffer.alloc(91, "a").toString() + "\r\n"), null],
    [v2(0x21, 0x11, tcp4([203, 0, 113, 7], 51234)), ipv4],
    [v2(0x21, 0x21, tcp6(7, 51234)), { address: "2001:db8::7", family: "IPv6", port: 51234 }],
    [v2(0x21, 0x11, tcp4([203, 0, 113, 7], 51234), values), ipv4],
    [v2(0x20, 0x00, []), null],
  ];

  test.each([1, 2, 3, 60])("%d", async bytes => {
    using server = Bun.serve({ port: 0, hostname: "127.0.0.1", proxyProtocol: true, fetch: whoIsIt });
    for (const [header, client] of headers) {
      const connection = await Connection.open(server);
      socketFaultInjection.set({ syscall: "recv", action: "short", bytes, repeat: -1 });
      connection.write(Buffer.concat([header, Buffer.from(GET_AND_CLOSE)]));
      expect(await connection.json()).toEqual(
        client ?? { address: "127.0.0.1", family: "IPv4", port: connection.socket.localPort },
      );
      await connection.closed();
      socketFaultInjection.clear();
    }
  });

  test.each([1, 2])("%d, before a TLS handshake", async bytes => {
    using server = Bun.serve({ port: 0, hostname: "127.0.0.1", proxyProtocol: true, tls: tlsCert, fetch: whoIsIt });
    for (const [header, client] of headers) {
      const raw = net.connect({ port: server.port!, host: "127.0.0.1" });
      await once(raw, "connect");
      socketFaultInjection.set({ syscall: "recv", action: "short", bytes, repeat: -1 });
      raw.write(header);
      const secure = tls.connect({ socket: raw, rejectUnauthorized: false, ALPNProtocols: ["http/1.1"] });
      const connection = new Connection(secure);
      await once(secure, "secureConnect");
      connection.write(GET_AND_CLOSE);
      expect(await connection.json()).toEqual(client ?? { address: "127.0.0.1", family: "IPv4", port: raw.localPort });
      await connection.closed();
      socketFaultInjection.clear();
    }
  });

  test("1, and the longest header there is", async () => {
    using server = Bun.serve({ port: 0, hostname: "127.0.0.1", proxyProtocol: true, fetch: whoIsIt });
    const connection = await Connection.open(server);
    socketFaultInjection.set({ syscall: "recv", action: "short", bytes: 1, repeat: -1 });
    connection.write(
      Buffer.concat([
        v2(0x21, 0x11, tcp4([203, 0, 113, 7], 51234), Buffer.alloc(65535 - 12, "x")),
        Buffer.from(GET_AND_CLOSE),
      ]),
    );
    expect(await connection.json()).toEqual(ipv4);
    await connection.closed();
  });
});

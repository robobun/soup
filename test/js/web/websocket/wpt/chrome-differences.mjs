// Prints one line for each place where Bun's WebSocketStream and Chrome's were found to differ: the table of
// UPSTREAM.md is made of the two outputs. No test runs this. It needs `google-chrome` on the PATH.
//
//   bun chrome-differences.mjs bun      the cases in this process
//   bun chrome-differences.mjs chrome   the same text in a page of headless Chrome
//
// Both connect to the servers that are made below, which the Bun that runs this file has.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mode = process.argv[2] ?? "bun";

const client = `
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const show = value => {
  if (value instanceof Error || value instanceof DOMException) {
    const close = "closeCode" in value ? " closeCode=" + value.closeCode : "";
    return value.constructor.name + "(" + value.name + close + ")";
  }
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value.constructor.name;
  if (value && typeof value === "object") return "{" + Object.keys(value).sort().map(key => key + ":" + show(value[key])).join(",") + "}";
  return typeof value === "string" ? JSON.stringify(value) : String(value);
};
const settle = (promise, ms = 1500) =>
  Promise.race([promise.then(value => "fulfilled " + show(value), error => "rejected " + show(error)), sleep(ms).then(() => "pending")]);
const thrown = make => { try { make(); return "no throw"; } catch (error) { return "throws " + show(error); } };
const readAll = async reader => {
  const read = [];
  for (;;) {
    const result = await settle(reader.read());
    read.push(result.replace("fulfilled ", ""));
    if (!result.includes("done:false")) return read.join(" ");
  }
};
const run = async (BASE, RAW) => {
  const lines = [];
  const add = async (name, make) => { try { lines.push(name + ": " + (await make())); } catch (error) { lines.push(name + ": the case threw " + show(error)); } };
  await add("abort reason", async () => {
    const reason = new RangeError("mine");
    const stream = new WebSocketStream(BASE + "/slow", { signal: AbortSignal.abort(reason) });
    const error = await stream.opened.catch(error => error);
    return show(error) + (error === reason ? ", the reason of the signal" : ", not the reason of the signal");
  });
  await add("AbortSignal.timeout(50)", async () => settle(new WebSocketStream(BASE + "/slow", { signal: AbortSignal.timeout(50) }).opened));
  await add("signal that has aborted, and a URL that is no WebSocket URL", async () => thrown(() => new WebSocketStream("invalid:", { signal: AbortSignal.abort() })));
  await add("url of a stream whose signal has aborted", async () => JSON.stringify(new WebSocketStream(BASE + "/echo", { signal: AbortSignal.abort() }).url.replace(/:\\d+/, ":PORT")));
  await add("protocols chat and CHAT", async () => thrown(() => new WebSocketStream(BASE + "/echo", { protocols: ["chat", "CHAT"] }).close()));
  await add("signal that is an object with the members of one", async () =>
    thrown(() => new WebSocketStream(BASE + "/echo", { signal: { aborted: false, addEventListener() {}, removeEventListener() {} } }).close()));
  await add("binary message", async () => {
    const stream = new WebSocketStream(BASE + "/echo");
    const { readable, writable } = await stream.opened;
    await writable.getWriter().write(new Uint8Array(3));
    const { value } = await readable.getReader().read();
    stream.close();
    return show(value);
  });
  await add("three messages and a Close frame, read 500 ms later", async () => {
    const stream = new WebSocketStream(BASE + "/three-then-close");
    const { readable } = await stream.opened;
    await sleep(500);
    return "closed " + (await settle(stream.closed, 50)) + " | read " + (await readAll(readable.getReader()));
  });
  await add("three messages and a lost connection, read 500 ms later", async () => {
    const stream = new WebSocketStream(BASE + "/three-then-drop");
    const { readable } = await stream.opened;
    await sleep(500);
    return "closed " + (await settle(stream.closed, 50)) + " | read " + (await readAll(readable.getReader()));
  });
  await add("Close frame with the code 999", async () => settle(new WebSocketStream(RAW + "/close-999").closed));
  await add("text frame behind the Close frame", async () => settle(new WebSocketStream(RAW + "/close-then-text").closed));
  await add("close code 70000", async () => thrown(() => new WebSocketError("", { closeCode: 70000 })));
  await add("structuredClone of a WebSocketError", async () => {
    try {
      const clone = structuredClone(new WebSocketError("m", { closeCode: 3000, reason: "r" }));
      return clone.constructor.name + " closeCode=" + clone.closeCode;
    } catch (error) {
      return "throws " + show(error);
    }
  });
  await add("property of the global object", async () => Object.keys(Object.getOwnPropertyDescriptor(globalThis, "WebSocketStream")).sort().join(","));
  await add("Function.prototype.toString", async () => (String(WebSocketStream).includes("[native code]") ? "native code" : "the text of the class"));
  return lines.join("\\n");
};
`;

// Frames that Bun.serve does not send: a raw server for two of the cases.
const frame = (opcode, payload = Buffer.alloc(0)) =>
  Buffer.concat([Buffer.from([0x80 | opcode, payload.length]), payload]);
const closeFrame = code => frame(8, Buffer.from([code >> 8, code & 255]));
const raw = net.createServer(socket => {
  socket.on("error", () => {});
  socket.once("data", head => {
    const text = head.toString("latin1");
    const key = /sec-websocket-key: *(.*)\r\n/i.exec(text)?.[1];
    const accept = crypto
      .createHash("sha1")
      .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const path = text.split(" ")[1];
    if (path === "/close-999") socket.write(closeFrame(999));
    if (path === "/close-then-text") socket.write(Buffer.concat([closeFrame(1000), frame(1, Buffer.from("late"))]));
    // The answer of the client, and then the end.
    socket.once("data", () => socket.end());
  });
});
await new Promise(resolve => raw.listen(0, "127.0.0.1", resolve));

let chrome;
let profile;
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request, server) {
    const url = new URL(request.url);
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      if (url.pathname === "/slow") await Bun.sleep(1000);
      return server.upgrade(request, { data: url.pathname }) ? undefined : new Response(null, { status: 400 });
    }
    if (request.method === "POST") {
      console.log(await request.text());
      chrome.kill("SIGKILL");
      rmSync(profile, { recursive: true, force: true });
      process.exit(0);
    }
    const page = `<!doctype html><meta charset="utf-8"><script>${client}
      run("ws://127.0.0.1:${server.port}", "ws://127.0.0.1:${raw.address().port}")
        .catch(error => "the page threw " + error)
        .then(text => fetch("/", { method: "POST", body: navigator.userAgent + "\\n" + text }));
    </script>`;
    return new Response(page, { headers: { "content-type": "text/html" } });
  },
  websocket: {
    perMessageDeflate: false,
    open(ws) {
      if (ws.data === "/echo") return;
      for (const message of ["m1", "m2", "m3"]) ws.send(message);
      if (ws.data === "/three-then-close") ws.close(1000, "done");
      // Behind the handshake, so that it is no handshake that failed.
      if (ws.data === "/three-then-drop") setTimeout(() => ws.terminate(), 100);
    },
    message(ws, message) {
      ws.send(message);
    },
  },
});

if (mode === "chrome") {
  profile = mkdtempSync(join(tmpdir(), "chrome-differences-"));
  const flags = [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    `--user-data-dir=${profile}`,
  ];
  chrome = spawn("google-chrome", [...flags, `http://127.0.0.1:${server.port}/`], { stdio: "ignore" });
} else {
  const run = new Function(`${client}; return run;`)();
  console.log(`Bun ${Bun.version}`);
  console.log(await run(`ws://127.0.0.1:${server.port}`, `ws://127.0.0.1:${raw.address().port}`));
  process.exit(0);
}

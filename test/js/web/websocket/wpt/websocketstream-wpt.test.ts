// Runs the tests of the web platform for WebSocketStream, websockets/stream/tentative/*.any.js, against Bun. The
// files under ./websockets are byte-identical to upstream: UPSTREAM.md has the commit, and what is left out. What the
// files need around them is here, in ./pywebsocket.ts and in the testharness shim of test/js/third_party, in the
// way of test/js/web/fetch/wpt.
//
// A subtest is one test of bun:test, so a rejection that nothing handles while a subtest runs fails that subtest.

import { afterAll, test as bunTest, describe, expect } from "bun:test";
import { isWindows } from "harness";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setRegistrar, wptTest } from "../../../third_party/wpt-testharness-shim";
import { startServers } from "./pywebsocket";

const DIRECTORY = join(import.meta.dir, "websockets/stream/tentative");
const FILES = ["abort", "close", "constructor", "read", "remote-close", "websocket-error", "write"];
// Changes with the vendored files alone: a file that stops registering its subtests turns this red.
const EXPECTED_SUBTESTS = 105;

// A file runs once for each of its `// META: variant=` lines that is listed here, and once if it has none. Bun has
// no WebSocket over HTTP/2 or HTTP/3, which the other two variants are for.
const VARIANTS = new Set(["?default", "?wss"]);
const VARIANTS_NOT_RUN = new Set(["?wpt_flags=h2", "?wpt_flags=websocket-h3"]);
// /common/gc.js and /common/utils.js are for the one function of each that these files call.
const SCRIPTS_GIVEN_HERE = new Set(["/common/gc.js", "/common/utils.js"]);

const servers = await startServers();
afterAll(() => servers[Symbol.asyncDispose]());

// What wptserve fills in where it serves a `.sub.js` file.
const substitutions: Record<string, string> = {
  "{{host}}": servers.host,
  "{{hosts[alt][www]}}": servers.host,
  "{{ports[ws][0]}}": String(servers.ports.ws),
  "{{ports[wss][0]}}": String(servers.ports.wss),
  "{{ports[h2][0]}}": "0",
  "{{ports[websocket-h3-https][0]}}": "0",
};

function readScript(path: string): string {
  const source = readFileSync(path, "utf8");
  if (!path.includes(".sub.")) return source;
  return source.replace(/\{\{[^}]*\}\}/g, name => {
    if (!(name in substitutions)) throw new Error(`${path}: nothing to fill in for ${name}`);
    return substitutions[name];
  });
}

// A file with the scripts of its `// META: script=` lines before it: in WPT they are classic scripts of one page.
function readTestFile(path: string): { source: string; variants: string[] } {
  const source = readScript(path);
  const scripts: string[] = [];
  const variants: string[] = [];
  for (const line of source.split("\n")) {
    const [, key, value] = /^\/\/ META: ([^=]+)=(.*)$/.exec(line) ?? [];
    switch (key) {
      case undefined:
      case "global":
      case "timeout":
        break;
      case "script":
        if (SCRIPTS_GIVEN_HERE.has(value)) break;
        if (value.startsWith("/")) throw new Error(`${path}: ${value} is not vendored`);
        scripts.push(readScript(join(dirname(path), value)));
        break;
      case "variant":
        if (VARIANTS.has(value)) variants.push(value);
        else if (!VARIANTS_NOT_RUN.has(value)) throw new Error(`${path}: unknown variant ${value}`);
        break;
      default:
        throw new Error(`${path}: unknown \`// META: ${key}=\``);
    }
  }
  return { source: [...scripts, source].join("\n;\n"), variants: variants.length === 0 ? [""] : variants };
}

// The certificate of the `wss:` server is the one of the harness, which no store of certificates has, and the
// files pass no options for it. Everything else of a call goes to the constructor as it was written.
const tls = { value: { rejectUnauthorized: false }, enumerable: true };
const WebSocketStreamOverTLS = new Proxy(WebSocketStream, {
  construct(target, args, newTarget) {
    if (args.length === 1) args = [args[0], Object.create(null, { tls })];
    else if (typeof args[1] === "object" && args[1] !== null) args = [args[0], Object.create(args[1], { tls })];
    return Reflect.construct(target, args, newTarget);
  },
});

// These write a message that has to be in the send queue still when the Close frame of the server comes. Windows
// takes a write of any size while the socket is writable, so they are not known to pass there. Nothing of this
// suite has run on Windows.
const NEEDS_A_WRITE_THAT_WAITS = new Set([
  "a write that was incomplete at close time should reject",
  "garbage collection after close with a pending write promise should not crash",
  "close with unwritten data should not be considered clean",
]);

let registered = 0;
setRegistrar((name, run) => {
  registered++;
  bunTest.todoIf(isWindows && NEEDS_A_WRITE_THAT_WAITS.has(name))(name, run);
});

for (const name of FILES) {
  const { source, variants } = readTestFile(join(DIRECTORY, `${name}.any.js`));
  for (const variant of variants) {
    describe(`${name}.any.js${variant}`, () => {
      // The page that a browser runs the file in. constants.sub.js reads the variant from it, and abort.any.js
      // resolves the URLs of the stash against it.
      const location = new URL(`/websockets/stream/tentative/${name}.any.html${variant}`, servers.httpOrigin);
      // bun:test gives every module a `test` of its own, so the file runs in a function whose `test` is the shim's.
      // The other names of the testharness are globals of the shim.
      new Function("test", "location", "fetch", "WebSocketStream", "garbageCollect", "token", source)(
        wptTest,
        location,
        (input: string, init?: RequestInit) => fetch(new URL(input, location), init),
        variant === "?wss" ? WebSocketStreamOverTLS : WebSocketStream,
        async () => Bun.gc(true),
        () => crypto.randomUUID(),
      );
    });
  }
}

bunTest("every subtest of the vendored files is registered", () => {
  expect(registered).toBe(EXPECTED_SUBTESTS);
});

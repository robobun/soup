# Vendored WPT tests of WebSocketStream

Vendored byte-for-byte from `web-platform-tests/wpt`:

- **Commit:** `5370066e7aff6272898aa4304dd48f518bc6d53e`
- **Fetched:** 2026-12-19
- **Source:** `websockets/stream/tentative/` and `websockets/constants.sub.js`

To re-vendor, pin the same (or a newer, reviewed) commit before copying any files:

```sh
git -c advice.detachedHead=false clone --depth=1 --filter=blob:none --sparse \
    https://github.com/web-platform-tests/wpt /tmp/wpt
git -C /tmp/wpt sparse-checkout set websockets/stream/tentative websockets/handlers
git -C /tmp/wpt checkout 5370066e7aff6272898aa4304dd48f518bc6d53e
```

## What is vendored

- `websockets/stream/tentative/{abort,close,constructor,read,remote-close,websocket-error,write}.any.js`: 64 subtests.
- `websockets/constants.sub.js` and `websockets/stream/tentative/resources/url-constants.js`, which those files include.

Vendored file contents must never be modified. All adaptation lives in `websocketstream-wpt.test.ts`, in
`pywebsocket.ts` and in `../../../third_party/wpt-testharness-shim.ts`.

A file runs once for each of its `// META: variant=` lines `?default` (a `ws:` server) and `?wss`, as upstream runs
it, so `constructor.any.js` and `abort.any.js` run over `wss:` alone. That is 105 subtests:
10 + 2 x (1 + 6 + 27 + 7) + (8 + 5). The driver fails if another number registers.

Nothing of this has run on Windows. Three subtests need a write that is still in the send queue when the Close frame
of the server comes, and Windows takes a write of any size while the socket is writable. The driver registers them
with `test.todoIf(isWindows)`: "a write that was incomplete at close time should reject", "garbage collection after
close with a pending write promise should not crash" and "close with unwritten data should not be considered clean".

## What stands in for the servers

`pywebsocket.ts` has the handlers that the files connect to, each written after the Python file of that commit:

| Path                     | `websockets/handlers/`         | Blob                                       |
| ------------------------ | ------------------------------ | ------------------------------------------ |
| `/echo`                  | `echo_wsh.py`                  | `35a0a6f6ea2d4ae1d82ca8125de8e247c90711bc` |
| `/echo_exit`             | `echo_exit_wsh.py`             | `8f6f7f854e074b2c810b2e57e7ac6eec6324ea46` |
| `/remote-close`          | `remote-close_wsh.py`          | `c94870ad87cbcb62b4c99376cf0fdadb997c829f` |
| `/passive-close-abort`   | `passive-close-abort_wsh.py`   | `6f8a3d1bf17dd0af69741c54a27f24b2d9a09e23` |
| `/delayed-passive-close` | `delayed-passive-close_wsh.py` | `5da09fd059edc7f522ded06d89a06d2235892e8b` |
| `/protocol_array`        | `protocol_array_wsh.py`        | `e44592d922fca301a4127cc8cfa25ff2ef55d260` |
| `/handshake_sleep_2`     | `handshake_sleep_2_wsh.py`     | `78de7c7659ac712be51df960198691e544c52988` |

It also has `fetch/api/resources/stash-put.py` and `stash-take.py`, which `abort.any.js` asks whether a connection
was made. The stand-in does not negotiate `permessage-deflate`, which pywebsocket does.

## What is excluded (and why)

| Path                                                       | Reason                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backpressure-send.any.js`, `backpressure-receive.any.js`  | They measure time: a fixed 8 MiB or 16 MiB has to take more than 2 seconds to pass a connection whose other end waits 2 seconds. Where the system lets the buffers of a socket grow past that size, code that is right fails them. `../websocket-stream.test.ts` has the two directions of backpressure, and waits for what the peer says |
| The variants `?wpt_flags=h2` and `?wpt_flags=websocket-h3` | Bun has no WebSocket over HTTP/2 or HTTP/3                                                                                                                                                                                                                                                                                                |
| `/common/gc.js`, `/common/utils.js`                        | The driver gives the files `garbageCollect()` and `token()`, the one function of each that they call                                                                                                                                                                                                                                      |
| `README.md`, `websockets/handlers/`                        | No tests. See "What stands in for the servers"                                                                                                                                                                                                                                                                                            |

## Where Bun, the draft and Chrome differ

The files above are what the draft asks. The table has the cases where Bun and Chrome 153.0.8010.52 were found to
answer differently. `chrome-differences.mjs` prints one line for each row, in Bun and in a page of headless Chrome:
run it again to make the table again.

The tests are in `../websocket-stream.test.ts` unless another file is named.

| Case                                                        | The draft                                           | Chrome                                             | Bun                                                                                         | Test of Bun's side                                                                                                             |
| ----------------------------------------------------------- | --------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| What `opened` and `closed` are rejected with after an abort | The abort reason of the signal                      | An `AbortError` of its own, one for each stream    | The abort reason, as undici and Deno                                                        | "an abort during the handshake rejects both promises with the reason of the signal"                                            |
| A signal that has aborted, and a URL or protocols to refuse | The URL and the protocols come first                | No exception, and `url` is `""`                    | `SyntaxError`. `url` is set where the signal has aborted                                    | "the constructor throws a SyntaxError DOMException for a URL that is no WebSocket URL"                                         |
| `protocols: ["chat", "CHAT"]`                               | Refuses values that "occur more than once"          | No exception                                       | `SyntaxError`, as `new WebSocket()` and `Create-protocols-repeated-case-insensitive.any.js` | "the constructor throws a SyntaxError DOMException for a subprotocol that is invalid or listed twice"                          |
| A `signal` that is no `AbortSignal` but has its members     | `TypeError` (WebIDL)                                | `TypeError`                                        | Taken: a DOM library of a test has an `AbortSignal` of its own                              | "takes a signal that is no AbortSignal of Bun but has its members"                                                             |
| A binary message                                            | `Uint8Array`                                        | `ArrayBuffer` (`Uint8Array` behind a feature flag) | `Uint8Array`                                                                                | `read.any.js`                                                                                                                  |
| Messages that wait when the server closes                   | The stream is closed, which keeps its queue         | One message can be read, the others are gone       | All of them can be read                                                                     | "messages wait in the readable stream for a reader, in the order of the server"                                                |
| Messages that wait when the connection is lost              | The stream is errored, which empties its queue      | All of them are gone                               | All of them can be read, and then the error                                                 | "the messages that came before a connection was lost are read before its error"                                                |
| A Close frame of the server with the code 999               | Nothing. RFC 6455 does not let an endpoint send it  | `closed` is fulfilled with 999                     | The connection fails, `closeCode` 1006, as for `new WebSocket()`                            | "a Close frame with a code that the protocol does not have fails the connection, and a frame behind a Close frame is not read" |
| A text frame behind the Close frame of the server           | Nothing. RFC 6455 has no data after a Close frame   | `closed` is rejected, `closeCode` 1006             | The frame is not read, and `closed` is fulfilled, as for `new WebSocket()`                  | The same                                                                                                                       |
| A `closeCode` of 70000                                      | `TypeError`: `[EnforceRange]` of WebIDL             | `InvalidAccessError`                               | `TypeError`                                                                                 | "throws for a close code or a reason that cannot be sent"                                                                      |
| `structuredClone()` of a `WebSocketError`                   | `DataCloneError`: the interface is not serializable | `DataCloneError`                                   | A `DOMException` of the name, without `closeCode`. Not decided, and no test has it          | None                                                                                                                           |
| The two names on the global object                          | Data properties (WebIDL)                            | Data properties                                    | Accessors, until a program stores over one. The classes load where one is first read        | "the names are not enumerable on the global object, and a program can store over them"                                         |
| `String(WebSocketStream)`                                   | Nothing                                             | `[native code]`                                    | The text of the class, as for the classes of `node:events`                                  | None                                                                                                                           |

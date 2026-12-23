// Fault-injection test: requires a server that refuses / drops / sends malformed
// frames, which a healthy container will not do on demand. DO NOT COPY THIS
// PATTERN — anything a real server can produce belongs in describeWithContainer.
// All wire-protocol bytes come from test/js/sql/wire-frames.ts; do not inline
// Buffer.alloc frame construction here.
//
// Every PostgreSQL v3 backend message is framed by a Byte1 type + Int32 length.
// A decoder that treats that length as advisory and either scans a C-string
// past it or returns before consuming all of it leaves the cursor inside what
// should be the next message's header. The next dispatch then reads garbage
// (type byte, or a length in the billions) and returns ShortRead, which the
// outer loop treats as "wait for more socket data": the query never settles
// and every later query queues behind it forever (libpq: "message contents do
// not agree with length in message" and drops the connection). The dispatch
// loop must enforce the frame boundary on every message.
import { SQL } from "bun";
import { heapStats } from "bun:jsc";
import { afterAll, expect, test } from "bun:test";
import { isASAN, isDebug } from "harness";
import {
  listeningServer,
  pgAuthenticationOk,
  pgCommandComplete,
  pgCString,
  pgDataRow,
  pgErrorResponse,
  pgInt32,
  pgNoticeResponse,
  pgNotificationResponse,
  pgParameterStatus,
  pgRaw,
  pgReadyForQuery,
  pgRowDescription,
} from "./wire-frames";

// One mock server for the file; each test sets `current` before connecting and
// the accept handler latches it per connection. Each simple-Query ('Q') read
// shifts the next reply off `atQuery`, so a test can script a different
// response per query on the same connection.
let current!: { atStartup: Buffer[]; atQuery?: Buffer[][] };
/** The server's end of the connection that was made last: a test writes to it what no query asked for. */
let accepted!: import("node:net").Socket;
const { port, server } = await listeningServer(socket => {
  const { atStartup, atQuery } = current;
  accepted = socket;
  let startup = true;
  socket.on("data", data => {
    if (startup) {
      startup = false;
      socket.write(Buffer.concat([pgAuthenticationOk(), ...atStartup]));
      return;
    }
    if (atQuery && data[0] === 0x51 /* 'Q' */) {
      const reply = atQuery.shift();
      if (reply) socket.write(Buffer.concat(reply));
    }
  });
  socket.on("error", () => {});
});
afterAll(() => new Promise<void>(r => server.close(() => r())));

const okRow = (value: string) => [
  pgRowDescription([{ name: "n", typeOid: 25 }]),
  pgDataRow([Buffer.from(value)]),
  pgCommandComplete("SELECT 1"),
  pgReadyForQuery(),
];

/** Complete the handshake, then answer the first simple query with `frames`; returns the query's rejection. */
async function queryError(frames: Buffer[], options: Partial<SQL.PostgresOrMySQLOptions> = {}): Promise<any> {
  current = { atStartup: [pgReadyForQuery()], atQuery: [frames] };
  const db = new SQL({ url: `postgres://u@127.0.0.1:${port}/db`, max: 1, ...options });
  try {
    await db`select x`.simple();
    throw new Error("expected the query to reject");
  } catch (err) {
    return err;
  } finally {
    await db.close({ timeout: 0 }).catch(() => {});
  }
}

// An ErrorResponse/NoticeResponse field may carry an empty value (the empty
// string followed by its NUL): https://www.postgresql.org/docs/current/protocol-error-fields.html
// places no lower bound on a value's length. A field decoder that treats an
// empty value as the list terminator stops short; the un-consumed tail (the
// real M field and the terminating NUL) is then parsed as the next message's
// type byte and length.
test("postgres: ErrorResponse field with an empty value does not wedge the connection", async () => {
  // S=ERROR C=42P01 W="" (empty, protocol-legal) M=<real message>
  current = {
    atStartup: [pgReadyForQuery()],
    atQuery: [
      [pgErrorResponse({ S: "ERROR", C: "42P01", W: "", M: "relation t does not exist" }), pgReadyForQuery()],
      okRow("second"),
    ],
  };
  const db = new SQL({ url: `postgres://u@127.0.0.1:${port}/db`, max: 1 });
  try {
    let err: any;
    try {
      await db`select x`.simple();
      err = new Error("expected the query to reject");
    } catch (e) {
      err = e;
    }
    // Before the fix the W field's empty value broke decode_list early, losing
    // the M field (err.message === "") and leaving the M bytes as the next
    // dispatch's header; the following ReadyForQuery was never seen.
    expect({ code: err.code, errno: err.errno, message: err.message }).toEqual({
      code: "ERR_POSTGRES_SERVER_ERROR",
      errno: "42P01",
      message: "relation t does not exist",
    });
    // With the whole body consumed the connection is back at ReadyForQuery, so
    // a second query on it runs instead of waiting forever.
    const rows: any = await db`select n`.simple();
    expect(rows[0]).toEqual({ n: "second" });
  } finally {
    await db.close({ timeout: 0 }).catch(() => {});
  }
});

test("postgres: NoticeResponse field with an empty value does not wedge the connection", async () => {
  // NoticeResponse has the same body as ErrorResponse but is advisory: the
  // query continues afterwards. The empty D field must not leave tail bytes.
  const notice = pgErrorResponse({ S: "NOTICE", C: "00000", D: "", M: "notice text" });
  notice[0] = 0x4e; // 'N'
  current = {
    atStartup: [pgReadyForQuery()],
    atQuery: [[notice, ...okRow("first")], okRow("second")],
  };
  const db = new SQL({ url: `postgres://u@127.0.0.1:${port}/db`, max: 1 });
  try {
    const first: any = await db`select n`.simple();
    expect(first[0]).toEqual({ n: "first" });
    const second: any = await db`select n`.simple();
    expect(second[0]).toEqual({ n: "second" });
  } finally {
    await db.close({ timeout: 0 }).catch(() => {});
  }
});

// The remaining faces are all under-/over-reads the frame length catches.
// libpq fails the connection ("message contents do not agree with length in
// message") on every one; the decoder must do the same rather than misparse
// the following ReadyForQuery's bytes.
const disagree = "ERR_POSTGRES_INVALID_MESSAGE";
const malformed: { name: string; frame: Buffer }[] = [
  {
    // CommandComplete body is a single C-string; drop the NUL so the scan
    // would walk into the next message.
    name: "CommandComplete whose tag has no NUL terminator",
    frame: pgRaw("C", Buffer.from("SELECT 1")),
  },
  {
    // ParameterStatus: name is terminated, value is not.
    name: "ParameterStatus whose value has no NUL terminator",
    frame: pgRaw("S", Buffer.concat([pgCString("TimeZone"), Buffer.from("UTC")])),
  },
  {
    // ParameterStatus: name has an embedded NUL; the first NUL ends the name,
    // so the second C-string read starts at 'Zone\0' and the trailing value
    // string is never consumed, leaving tail bytes.
    name: "ParameterStatus with tail bytes after the value",
    frame: pgRaw("S", Buffer.concat([pgCString("Time"), pgCString("Zone"), pgCString("UTC")])),
  },
  {
    // NotificationResponse: payload has no terminator.
    name: "NotificationResponse whose payload has no NUL terminator",
    frame: pgRaw("A", Buffer.concat([pgInt32(1), pgCString("ch"), Buffer.from("payload")])),
  },
  {
    // ErrorResponse whose last field value has no NUL (so the list terminator
    // is missing too); the value scan must not spill into CommandComplete.
    name: "ErrorResponse whose last field value has no NUL terminator",
    frame: pgRaw("E", Buffer.concat([Buffer.from("S"), pgCString("ERROR"), Buffer.from("M"), Buffer.from("msg")])),
  },
  {
    name: "NoticeResponse whose last field value has no NUL terminator",
    frame: pgRaw("N", Buffer.concat([Buffer.from("S"), pgCString("NOTICE"), Buffer.from("M"), Buffer.from("msg")])),
  },
  {
    name: "NoticeResponse with tail bytes after the list terminator",
    frame: pgRaw("N", Buffer.concat([Buffer.from("S"), pgCString("NOTICE"), pgCString(""), pgCString("tail")])),
  },
  {
    // DataRow whose declared frame is longer than its body: the decoder reads
    // the one cell and returns, leaving the 8 padding bytes for the next
    // dispatch to misparse.
    name: "DataRow body shorter than its declared frame",
    frame: Buffer.concat([
      pgRowDescription([{ name: "n", typeOid: 25 }]),
      pgRaw("D", Buffer.concat([Buffer.from([0, 1]), pgInt32(2), Buffer.from("ab"), Buffer.alloc(8)])),
    ]),
  },
];

test.each(malformed)("postgres: $name fails the connection", async ({ frame }) => {
  const err = await queryError([frame, pgCommandComplete("SELECT 1"), pgReadyForQuery()]);
  expect({ code: err.code, name: err.name }).toEqual({ code: disagree, name: "PostgresError" });
});

// With `onnotice` a NoticeResponse is decoded where it is skipped without. The decoder refuses what the skip
// refuses, and the callback hears of no frame that is refused.
const refusedNotices = [
  ...malformed.filter(({ name }) => name.startsWith("NoticeResponse")).map(row => ({ ...row, code: disagree })),
  {
    name: "NoticeResponse whose length is below the four bytes of the length",
    frame: pgRaw("N", Buffer.alloc(0), 3),
    code: "ERR_POSTGRES_INVALID_MESSAGE_LENGTH",
  },
];

test.each(refusedNotices)("postgres: $name fails the connection with onnotice too", async ({ frame, code }) => {
  const heard: SQL.PostgresNotice[] = [];
  const reply = [frame, pgCommandComplete("SELECT 1"), pgReadyForQuery()];
  const silent = await queryError(reply);
  const listening = await queryError(reply, { onnotice: notice => void heard.push(notice) });
  expect({ silent: silent.code, listening: listening.code, name: listening.name, heard }).toEqual({
    silent: code,
    listening: code,
    name: "PostgresError",
    heard: [],
  });
});

/** What `onnotice` hears while one simple query is answered with `frames` and a row. */
async function noticesOf(frames: Buffer[]) {
  const notices: SQL.PostgresNotice[] = [];
  current = { atStartup: [pgReadyForQuery()], atQuery: [[...frames, ...okRow("after")], okRow("second")] };
  const db = new SQL({
    url: `postgres://u@127.0.0.1:${port}/db`,
    max: 1,
    onnotice: notice => void notices.push(notice),
  });
  try {
    const rows: any = await db`select n`.simple();
    expect(rows[0]).toEqual({ n: "after" });
    // The frame was read to its end: the connection is at the next query.
    const second: any = await db`select n`.simple();
    expect(second[0]).toEqual({ n: "second" });
  } finally {
    await db.close({ timeout: 0 }).catch(() => {});
  }
  return notices;
}

test("postgres: onnotice gets every field of a NoticeResponse, named as on a PostgresError", async () => {
  const [notice, ...more] = await noticesOf([
    pgNoticeResponse([
      // A server that speaks German: 'V' is the severity that is not translated, and follows 'S'.
      ["S", "HINWEIS"],
      ["V", "NOTICE"],
      ["C", "01000"],
      ["M", "Tabelle »t« existiert nicht, wird übersprungen"],
      ["D", "the detail"],
      ["H", "the hint"],
      ["P", "7"],
      ["p", "3"],
      ["q", "the internal query"],
      ["W", "the where"],
      ["s", "the_schema"],
      ["t", "the_table"],
      ["c", "the_column"],
      ["d", "the_type"],
      ["n", "the_constraint"],
      ["F", "file.c"],
      ["L", "42"],
      ["R", "the_routine"],
    ]),
  ]);
  expect(more).toEqual([]);
  expect(Object.entries(notice)).toEqual([
    ["severity", "NOTICE"],
    ["message", "Tabelle »t« existiert nicht, wird übersprungen"],
    ["errno", "01000"],
    ["detail", "the detail"],
    ["hint", "the hint"],
    ["position", "7"],
    ["internalPosition", "3"],
    ["internalQuery", "the internal query"],
    ["where", "the where"],
    ["schema", "the_schema"],
    ["table", "the_table"],
    ["column", "the_column"],
    ["dataType", "the_type"],
    ["constraint", "the_constraint"],
    ["file", "file.c"],
    ["line", "42"],
    ["routine", "the_routine"],
  ]);
});

// The decoder of a notice has the table of the field codes a second time, beside the one that makes an error.
test("postgres: an ErrorResponse and a NoticeResponse with the same fields have the same properties", async () => {
  const fields = {
    S: "HINWEIS",
    V: "NOTICE",
    C: "01000",
    M: "the message",
    D: "the detail",
    H: "the hint",
    P: "7",
    p: "3",
    q: "the internal query",
    W: "the where",
    s: "the_schema",
    t: "the_table",
    c: "the_column",
    d: "the_type",
    n: "the_constraint",
    F: "file.c",
    L: "42",
    R: "the_routine",
    Z: "of a server to come",
  };
  const notices: SQL.PostgresNotice[] = [];
  const err = await queryError([pgNoticeResponse(Object.entries(fields)), pgErrorResponse(fields), pgReadyForQuery()], {
    onnotice: notice => void notices.push(notice),
  });
  // An error has its message beside its enumerable properties, and a name and a code that a notice has not.
  const { name, code, ...ofTheError } = { ...err, message: err.message };
  expect({ name, code }).toEqual({ name: "PostgresError", code: "ERR_POSTGRES_SERVER_ERROR" });
  expect(Object.keys(ofTheError)).toHaveLength(17);
  expect(notices).toEqual([ofTheError]);
});

test.each<[string, [string, string][], SQL.PostgresNotice]>([
  ["without a field", [], { severity: "", message: "" }],
  [
    "whose only severity is the one before PostgreSQL 9.6",
    [
      ["S", "WARNING"],
      ["M", "m"],
    ],
    { severity: "WARNING", message: "m" },
  ],
  [
    // As on a PostgresError, which has no `detail` for it either.
    "with a field that has no value",
    [
      ["S", "NOTICE"],
      ["C", "00000"],
      ["D", ""],
      ["M", "notice text"],
    ],
    { severity: "NOTICE", message: "notice text", errno: "00000" },
  ],
  [
    "with a field that Bun has no name for",
    [
      ["S", "NOTICE"],
      ["Z", "of a server to come"],
      ["M", "m"],
    ],
    { severity: "NOTICE", message: "m" },
  ],
])("postgres: onnotice gets a NoticeResponse %s", async (_, fields, expected) => {
  const notices = await noticesOf([pgNoticeResponse(fields)]);
  expect(notices.map(notice => Object.entries(notice))).toEqual([Object.entries(expected)]);
});

test("postgres: onnotice gets the notices in front of a frame that is refused", async () => {
  const heard: string[] = [];
  const err = await queryError(
    [
      pgNoticeResponse([["M", "first"]]),
      pgNoticeResponse([["M", "second"]]),
      pgRaw("N", Buffer.concat([Buffer.from("M"), Buffer.from("cut short")])),
      pgNoticeResponse([["M", "behind it"]]),
      pgCommandComplete("SELECT 1"),
      pgReadyForQuery(),
    ],
    { onnotice: notice => void heard.push(notice.message) },
  );
  expect({ code: err.code, heard }).toEqual({ code: disagree, heard: ["first", "second"] });
});

// A server also speaks to a session that runs nothing: PostgreSQL sends WARNING 57P02 to every session when
// another server process crashes, and 57P01 at an immediate shutdown, each in front of the end of the connection.
test("postgres: onnotice gets a notice that no statement raised, in front of onclose", async () => {
  const events: string[] = [];
  const heard = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  current = { atStartup: [pgReadyForQuery()], atQuery: [okRow("first"), okRow("second")] };
  const db = new SQL({
    url: `postgres://u@127.0.0.1:${port}/db`,
    max: 1,
    onnotice(notice) {
      events.push(`notice: ${notice.severity} ${notice.errno} ${notice.message}`);
      heard.resolve();
    },
    onclose(err) {
      events.push("onclose: " + (err as any)?.code);
      closed.resolve();
    },
  });
  try {
    const first: any = await db`select n`.simple();
    expect(first[0]).toEqual({ n: "first" });

    const idle = accepted;
    idle.write(
      pgNoticeResponse([
        ["S", "WARNING"],
        ["C", "01000"],
        ["M", "to an idle session"],
      ]),
    );
    await heard.promise;
    expect(events).toEqual(["notice: WARNING 01000 to an idle session"]);
    // The connection is where it was.
    const second: any = await db`select n`.simple();
    expect(second[0]).toEqual({ n: "second" });

    idle.end(
      pgNoticeResponse([
        ["S", "WARNING"],
        ["C", "57P02"],
        ["M", "terminating connection because of crash of another server process"],
      ]),
    );
    await closed.promise;
    expect(events).toEqual([
      "notice: WARNING 01000 to an idle session",
      "notice: WARNING 57P02 terminating connection because of crash of another server process",
      "onclose: ERR_POSTGRES_CONNECTION_CLOSED",
    ]);
  } finally {
    await db.close({ timeout: 0 }).catch(() => {});
  }
});

// Boundary: well-formed messages whose decoders read exactly length-4 bytes
// are still accepted; the connection reaches ReadyForQuery and the next query
// runs.
test("postgres: well-formed ParameterStatus and NotificationResponse during startup are accepted", async () => {
  current = {
    atStartup: [
      pgParameterStatus("TimeZone", "UTC"),
      pgParameterStatus("server_version", "17.0"),
      pgNotificationResponse(42, "ch", ""),
      pgReadyForQuery(),
    ],
    atQuery: [okRow("after")],
  };
  const db = new SQL({ url: `postgres://u@127.0.0.1:${port}/db`, max: 1 });
  try {
    const rows: any = await db`select n`.simple();
    expect(rows[0]).toEqual({ n: "after" });
  } finally {
    await db.close({ timeout: 0 }).catch(() => {});
  }
});

// heapStats() does not count what ASAN allocates, and is slow in a debug build. Other threads only add to a count.
test.skipIf(isASAN || isDebug)("postgres: the fields of a NoticeResponse are not copied", async () => {
  const notice = pgRaw("N", Buffer.concat([pgCString("SNOTICE"), pgCString("Mskipped a row"), pgCString("")]));
  const reply = [...Array(5000).fill(notice), ...okRow("after")];
  current = { atStartup: [pgReadyForQuery()], atQuery: Array(5).fill(reply) };
  const db = new SQL({ url: `postgres://u@127.0.0.1:${port}/db`, max: 1 });
  try {
    let fewest = Infinity;
    for (let i = 0; i < 5; i++) {
      const before = heapStats().mimalloc.malloc_normal_count;
      const rows: any = await db`select n`.simple();
      fewest = Math.min(fewest, heapStats().mimalloc.malloc_normal_count - before);
      expect(rows[0]).toEqual({ n: "after" });
    }
    expect(fewest).toBeLessThan(5000);
  } finally {
    await db.close({ timeout: 0 }).catch(() => {});
  }
});

import { S3Client, type S3File, type S3Options } from "bun";
import { afterAll, describe, expect, it } from "bun:test";
import { tempDir } from "harness";
import { join } from "node:path";
import { serve, type RequestRecord } from "s3-server";

// The server verifies the signature of each request, and it applies `If-None-Match` and `If-Match` to
// PutObject, CompleteMultipartUpload and DeleteObject as Amazon S3 does: 412 PreconditionFailed, and 501 for
// an entity tag in `If-None-Match`.
const waiting = new Set<(request: RequestRecord) => void>();
const server = serve({
  buckets: ["conditional"],
  maxRequestLog: 100_000,
  onRequest: request => waiting.forEach(notify => notify(request)),
});
afterAll(() => server.stop());
const options: S3Options = server.clientOptions("conditional");
const client = new S3Client(options);

const PART = 5 * 1024 * 1024;
const failed = { name: "S3Error", code: "PreconditionFailed" };
const takers = { ifNoneMatch: "write() and writer()", ifMatch: "write(), writer() and delete()" };
const refused = (call: string, name: keyof typeof takers) => ({
  name: "TypeError",
  code: "ERR_INVALID_ARG_TYPE",
  message: `${name} is an option of ${takers[name]}, not of ${call}`,
});

/** The requests that `run` makes the server answer, as `operation status`. */
async function requestsOf(run: () => unknown): Promise<string[]> {
  return (await recordsOf(run)).map(request => `${request.operation} ${request.status}`);
}

async function recordsOf(run: () => unknown): Promise<RequestRecord[]> {
  const start = server.requests.length;
  await run();
  return server.requests.slice(start);
}

/**
 * The requests that the server has answered since `start`. A request that a call sent and did not wait for
 * is among them: the one that this function sends comes after it.
 */
async function requestsSince(start: number): Promise<string[]> {
  await client.exists("the-request-of-requestsSince");
  return server.requests.slice(start).map(request => `${request.operation} ${request.status}`);
}
const ONLY_THE_PROBE = ["HeadObject 404"];

/** Resolves when the server has answered a request for `operation`. */
function answered(operation: string): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const notify = (request: RequestRecord) => {
    if (request.operation !== operation) return;
    waiting.delete(notify);
    resolve();
  };
  waiting.add(notify);
  return promise;
}

function signedHeaders(request: RequestRecord): string {
  return /SignedHeaders=([^,]*)/.exec(request.headers.get("authorization") ?? "")![1];
}

/** The content of the object as the server stores it, or `undefined` when the key has none. */
function stored(key: string): string | undefined {
  const version = server.buckets.get("conditional")!.current(key);
  return version && Buffer.concat(version.data.chunks as Uint8Array[]).toString();
}

/** The entity tag of the object, in its quotes, as `stat()` gives it. */
function etagOf(key: string): string {
  return `"${server.buckets.get("conditional")!.current(key)!.etag}"`;
}

/** The error of `run`, whether it throws or returns a promise that is rejected. */
async function errorOf(run: () => unknown): Promise<any> {
  let result: unknown;
  try {
    result = await run();
  } catch (error) {
    return error;
  }
  throw new Error(`expected an error, got ${Bun.inspect(result)}`);
}

function stream(...chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });
}

describe("s3 - conditional writes", () => {
  describe("ifNoneMatch", () => {
    it('write() with "*" makes the object once', async () => {
      const first = await recordsOf(async () => {
        expect(await client.write("once.txt", "first", { ifNoneMatch: "*" })).toBe(5);
      });
      expect(first.map(request => [request.operation, request.status])).toEqual([["PutObject", 200]]);
      expect(first[0].headers.get("if-none-match")).toBe("*");
      // A condition that is not signed could be taken off the request on its way.
      expect(signedHeaders(first[0])).toBe("host;if-none-match;x-amz-content-sha256;x-amz-date");

      const second = await recordsOf(async () => {
        const error = await errorOf(() => client.write("once.txt", "second", { ifNoneMatch: "*" }));
        expect(error).toMatchObject({ ...failed, path: "once.txt" });
        expect(error.message).toBe("At least one of the pre-conditions you specified did not hold");
      });
      expect(second.map(request => [request.operation, request.status])).toEqual([["PutObject", 412]]);
      expect(stored("once.txt")).toBe("first");
    });

    it("of 16 writes at once, one makes the object", async () => {
      const results = await Promise.allSettled(
        Array.from({ length: 16 }, (_, i) => client.write("race.txt", `writer ${i}`, { ifNoneMatch: "*" })),
      );
      const winners = results.flatMap((result, i) => (result.status === "fulfilled" ? [i] : []));
      expect(winners).toHaveLength(1);
      expect(stored("race.txt")).toBe(`writer ${winners[0]}`);
      for (const result of results) {
        if (result.status === "rejected") expect(result.reason).toMatchObject(failed);
      }
    });

    it("each way to write takes it", async () => {
      using dir = tempDir("s3-conditional", { "local.txt": "from a local file" });
      await client.write("source.txt", "from an object");
      const ways: Record<string, (key: string, data: any) => unknown> = {
        "client.write()": (key, data) => client.write(key, data, { ifNoneMatch: "*" }),
        "S3Client.write()": (key, data) => S3Client.write(key, data, { ...options, ifNoneMatch: "*" }),
        // @ts-expect-error The types of the static methods name a path only.
        "S3Client.write() to a file": (key, data) => S3Client.write(client.file(key), data, { ifNoneMatch: "*" }),
        "file.write()": (key, data) => client.file(key).write(data, { ifNoneMatch: "*" }),
        "Bun.write()": (key, data) => Bun.write(client.file(key), data, { ifNoneMatch: "*" }),
        "Bun.write() to a URL": (key, data) =>
          // @ts-expect-error
          Bun.write(`s3://conditional/${key}`, data, { ...options, bucket: undefined, ifNoneMatch: "*" }),
      };
      const archive = new Bun.Archive({ "a.txt": "in an archive" });
      const archived = Buffer.from(await archive.bytes()).toString();
      const shapes: Record<string, () => [data: any, content: string]> = {
        "a string": () => ["text", "text"],
        "an empty string": () => ["", ""],
        "bytes": () => [new TextEncoder().encode("bytes"), "bytes"],
        "an ArrayBuffer": () => [new TextEncoder().encode("a buffer").buffer, "a buffer"],
        "a Blob": () => [new Blob(["a blob"]), "a blob"],
        "a Response": () => [new Response("a response"), "a response"],
        "a Request": () => [new Request("http://localhost/", { method: "POST", body: "a request" }), "a request"],
        "a Response of a stream": () => [new Response(stream("a ", "stream")), "a stream"],
        "a stream": () => [stream("only ", "a stream"), "only a stream"],
        "a local file": () => [Bun.file(join(String(dir), "local.txt")), "from a local file"],
        "an S3 file": () => [client.file("source.txt"), "from an object"],
        "an archive": () => [archive, archived],
      };

      const outcomes: Record<string, unknown> = {};
      const expected: Record<string, unknown> = {};
      let n = 0;
      for (const [way, write] of Object.entries(ways)) {
        for (const [shape, make] of Object.entries(shapes)) {
          const key = `ways/${n++}.txt`;
          const [data, content] = make();
          await write(key, data);
          const second = await errorOf(() => write(key, make()[0]));
          outcomes[`${way} with ${shape}`] = { stored: stored(key), second: second?.code };
          expected[`${way} with ${shape}`] = { stored: content, second: "PreconditionFailed" };
        }
      }
      expect(outcomes).toEqual(expected);
    });

    it("an entity tag is sent as it is, and the service decides", async () => {
      await client.write("tagged.txt", "one");
      const records = await recordsOf(async () => {
        // Amazon S3 takes "*" only, and the server of the tests answers as it does.
        const error = await errorOf(() => client.write("tagged.txt", "two", { ifNoneMatch: '  "abc", "def" ' }));
        expect(error).toMatchObject({ name: "S3Error", code: "NotImplemented" });
      });
      expect(records.map(request => request.headers.get("if-none-match"))).toEqual(['"abc", "def"']);
      expect(stored("tagged.txt")).toBe("one");
    });
  });

  describe("ifMatch", () => {
    it("write() replaces the object that has the entity tag, and no other", async () => {
      await client.write("state.json", '{"n":1}');
      const { etag } = await client.stat("state.json");
      expect(etag).toBe(etagOf("state.json"));

      const records = await recordsOf(async () => {
        expect(await client.write("state.json", '{"n":2}', { ifMatch: etag })).toBe(7);
      });
      expect(records.map(request => [request.operation, request.status])).toEqual([["PutObject", 200]]);
      expect(records[0].headers.get("if-match")).toBe(etag);
      expect(signedHeaders(records[0])).toBe("host;if-match;x-amz-content-sha256;x-amz-date");
      expect(stored("state.json")).toBe('{"n":2}');

      // The tag is the one of the object that was replaced.
      expect(await requestsOf(() => errorOf(() => client.write("state.json", '{"n":3}', { ifMatch: etag })))).toEqual([
        "PutObject 412",
      ]);
      await expect(client.write("state.json", '{"n":3}', { ifMatch: etag })).rejects.toMatchObject(failed);
      expect(stored("state.json")).toBe('{"n":2}');
    });

    it("fails for a key that has no object", async () => {
      const error = await errorOf(() => client.write("absent.txt", "data", { ifMatch: '"abc"' }));
      expect(error).toMatchObject({ name: "S3Error", code: "NoSuchKey", path: "absent.txt" });
      expect(stored("absent.txt")).toBeUndefined();
    });

    it("a compare-and-swap loop loses no update", async () => {
      await client.write("counter.txt", "0");
      const increment = async () => {
        for (;;) {
          // The tag is read before the content: a newer content with an older tag only fails the write.
          const { etag } = await client.stat("counter.txt");
          const next = Number(await client.file("counter.txt").text()) + 1;
          try {
            return await client.write("counter.txt", String(next), { ifMatch: etag });
          } catch (error: any) {
            if (error.code !== "PreconditionFailed") throw error;
          }
        }
      };
      await Promise.all(Array.from({ length: 8 }, increment));
      expect(stored("counter.txt")).toBe("8");
    });

    it("goes with ifNoneMatch in one request, and the two are signed in the order of their names", async () => {
      await client.write("both.txt", "one");
      const records = await recordsOf(async () => {
        const error = await errorOf(() =>
          client.write("both.txt", "two", {
            ifNoneMatch: "*",
            ifMatch: etagOf("both.txt"),
            acl: "private",
            metadata: { b: "2", a: "1" },
          }),
        );
        expect(error).toMatchObject(failed);
      });
      expect(records.map(signedHeaders)).toEqual([
        "host;if-match;if-none-match;x-amz-acl;x-amz-content-sha256;x-amz-date;x-amz-meta-a;x-amz-meta-b",
      ]);
    });
  });

  describe("an upload of a writer() or of a stream", () => {
    it("sends the condition with the one request of a small upload", async () => {
      const file = client.file("writer-small.txt");
      const write = async (text: string) => {
        const writer = file.writer({ ifNoneMatch: "*" });
        writer.write(text);
        return await writer.end();
      };
      expect(await requestsOf(async () => expect(await write("first")).toBe(5))).toEqual(["PutObject 200"]);
      expect(
        await requestsOf(async () =>
          expect(await errorOf(() => write("second"))).toMatchObject({ ...failed, path: "writer-small.txt" }),
        ),
      ).toEqual(["PutObject 412"]);
      expect(stored("writer-small.txt")).toBe("first");
    });

    it("sends the condition with the request that completes a multipart upload, and aborts the upload that it refuses", async () => {
      const file = client.file("writer-large.bin");
      const upload = async (fill: string) => {
        const writer = file.writer({ ifNoneMatch: "*", partSize: PART, retry: 3 });
        writer.write(Buffer.alloc(PART + 1024, fill));
        return await writer.end();
      };

      const first = await recordsOf(async () => expect(await upload("a")).toBe(PART + 1024));
      expect(first.map(request => [request.operation, request.headers.get("if-none-match")])).toEqual([
        ["CreateMultipartUpload", null],
        ["UploadPart", null],
        ["UploadPart", null],
        ["CompleteMultipartUpload", "*"],
      ]);
      expect(signedHeaders(first.at(-1)!)).toBe("host;if-none-match;x-amz-content-sha256;x-amz-date");

      // With `retry: 3` a request that failed is sent up to four times. The one with the condition is sent once.
      const second = await recordsOf(async () => {
        const aborted = answered("AbortMultipartUpload");
        expect(await errorOf(() => upload("b"))).toMatchObject({ ...failed, path: "writer-large.bin" });
        await aborted;
      });
      expect(
        second
          .filter(request => request.operation !== "UploadPart")
          .map(request => [request.operation, request.status, request.headers.get("if-none-match")]),
      ).toEqual([
        ["CreateMultipartUpload", 200, null],
        ["CompleteMultipartUpload", 412, "*"],
        ["AbortMultipartUpload", 204, null],
      ]);
      expect(stored("writer-large.bin")).toBe(Buffer.alloc(PART + 1024, "a").toString());

      const replaced = await recordsOf(async () => {
        const writer = file.writer({ ifMatch: etagOf("writer-large.bin"), partSize: PART });
        writer.write(Buffer.alloc(PART + 1024, "c"));
        expect(await writer.end()).toBe(PART + 1024);
      });
      expect(replaced.map(request => request.headers.get("if-match") && request.operation).filter(Boolean)).toEqual([
        "CompleteMultipartUpload",
      ]);
      expect(stored("writer-large.bin")).toBe(Buffer.alloc(PART + 1024, "c").toString());
    });

    it("a stream that fits one request is sent once when the condition fails", async () => {
      await client.write("stream.txt", "first");
      const attempt = () =>
        client.write("stream.txt", new Response(stream("sec", "ond")), { ifNoneMatch: "*", retry: 3 });
      expect(await requestsOf(async () => expect(await errorOf(attempt)).toMatchObject(failed))).toEqual([
        "PutObject 412",
      ]);
      expect(stored("stream.txt")).toBe("first");
    });

    it("end() rejects when the upload failed before it was called", async () => {
      // The part is refused, so the upload ends before `end()`. Without a condition, `end()` is then 0.
      await using proxy = Bun.serve({
        port: 0,
        async fetch(request) {
          if (new URL(request.url).searchParams.has("partNumber")) {
            await request.arrayBuffer();
            const body =
              '<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>SlowDown</Code><Message>Please reduce your request rate.</Message></Error>';
            return new Response(body, { status: 503, headers: { "content-type": "application/xml" } });
          }
          return server.fetch(request);
        },
      });
      const faulty = new S3Client({ ...options, endpoint: proxy.url.href });

      // The upload has failed once its parts are given up.
      let aborted = answered("AbortMultipartUpload");
      const writer = faulty.file("early.bin").writer({ ifNoneMatch: "*", partSize: PART, retry: 0 });
      writer.write(Buffer.alloc(PART + 1, "a"));
      await aborted;
      expect(await errorOf(() => writer.end())).toMatchObject({ name: "S3Error", code: "SlowDown", path: "early.bin" });
      // The error is reported once.
      expect(await writer.end()).toBe(0);
      expect(stored("early.bin")).toBeUndefined();

      aborted = answered("AbortMultipartUpload");
      const unconditional = faulty.file("early.bin").writer({ partSize: PART, retry: 0 });
      unconditional.write(Buffer.alloc(PART + 1, "a"));
      await aborted;
      expect(await unconditional.end()).toBe(0);

      // A `flush()` that waited has the error, and `end()` has it too.
      const slowDown = { name: "S3Error", code: "SlowDown" };
      for (const condition of [{ ifNoneMatch: "*" }, {}]) {
        aborted = answered("AbortMultipartUpload");
        const flushed = faulty.file("early.bin").writer({ ...condition, partSize: PART, retry: 0 });
        flushed.write(Buffer.alloc(PART + 1, "a"));
        expect(await errorOf(() => flushed.flush())).toMatchObject(slowDown);
        await aborted;
        if ("ifNoneMatch" in condition) expect(await errorOf(() => flushed.end())).toMatchObject(slowDown);
        else expect(await flushed.end()).toBe(0);
      }
      expect(stored("early.bin")).toBeUndefined();
    });
  });

  describe("delete()", () => {
    it("takes ifMatch, in each of its forms", async () => {
      const forms: Record<string, (key: string, ifMatch: string) => Promise<unknown>> = {
        "client.delete()": (key, ifMatch) => client.delete(key, { ifMatch }),
        "client.unlink()": (key, ifMatch) => client.unlink(key, { ifMatch }),
        "S3Client.delete()": (key, ifMatch) => S3Client.delete(key, { ...options, ifMatch }),
        "S3Client.unlink()": (key, ifMatch) => S3Client.unlink(key, { ...options, ifMatch }),
        // @ts-expect-error The types of the static methods name a path only.
        "S3Client.delete() of a file": (key, ifMatch) => S3Client.delete(client.file(key), { ifMatch }),
        "file.delete()": (key, ifMatch) => client.file(key).delete({ ifMatch }),
        "file.unlink()": (key, ifMatch) => client.file(key).unlink({ ifMatch }),
      };
      const outcomes: Record<string, unknown> = {};
      const expected: Record<string, unknown> = {};
      let n = 0;
      for (const [form, remove] of Object.entries(forms)) {
        const key = `delete/${n++}.txt`;
        await client.write(key, "one");
        const stale = etagOf(key);
        await client.write(key, "two");

        const refusedRequests = await recordsOf(async () => {
          expect(await errorOf(() => remove(key, stale))).toMatchObject({ ...failed, path: key });
        });
        const afterStale = stored(key);
        const deleted = await requestsOf(() => remove(key, etagOf(key)));
        outcomes[form] = {
          refused: refusedRequests.map(request => [request.operation, request.status, signedHeaders(request)]),
          afterStale,
          deleted,
          left: stored(key),
        };
        expected[form] = {
          refused: [["DeleteObject", 412, "host;if-match;x-amz-content-sha256;x-amz-date"]],
          afterStale: "two",
          deleted: ["DeleteObject 204"],
          left: undefined,
        };
      }
      expect(outcomes).toEqual(expected);
    });

    it("does not take ifNoneMatch", async () => {
      await client.write("keep.txt", "kept");
      const start = server.requests.length;
      const message = "ifNoneMatch is not a condition of a delete: DeleteObject takes ifMatch only";
      // @ts-expect-error
      expect(await errorOf(() => client.delete("keep.txt", { ifNoneMatch: "*" }))).toMatchObject({ message });
      // @ts-expect-error
      expect(await errorOf(() => client.file("keep.txt").delete({ ifNoneMatch: "*" }))).toMatchObject({ message });
      // @ts-expect-error
      expect(await errorOf(() => S3Client.delete("keep.txt", { ...options, ifNoneMatch: "*" }))).toMatchObject({
        name: "TypeError",
        message,
      });
      expect(await requestsSince(start)).toEqual(ONLY_THE_PROBE);
      expect(stored("keep.txt")).toBe("kept");
    });

    it("does not take an entity tag in the place of its options", async () => {
      await client.write("keep-tag.txt", "kept");
      const start = server.requests.length;
      const message = "options must be an object or undefined";
      const tag = etagOf("keep-tag.txt");
      // @ts-expect-error
      expect(await errorOf(() => client.delete("keep-tag.txt", tag))).toMatchObject({ name: "TypeError", message });
      // @ts-expect-error
      expect(await errorOf(() => client.file("keep-tag.txt").delete(tag))).toMatchObject({ message });
      // @ts-expect-error
      expect(await errorOf(() => client.write("keep-tag.txt", "lost", "*"))).toMatchObject({ message });
      expect(await requestsSince(start)).toEqual(ONLY_THE_PROBE);
      expect(stored("keep-tag.txt")).toBe("kept");

      // What `map()` passes next to a key is not read, as before.
      // @ts-expect-error The types take no index for the options.
      await Promise.all(["keep-tag.txt"].map(client.delete, client));
      expect(stored("keep-tag.txt")).toBeUndefined();
    });

    it("fails with ifMatch for a key that has no object", async () => {
      const error = await errorOf(() => client.delete("absent-to-delete.txt", { ifMatch: '"abc"' }));
      expect(error).toMatchObject({ name: "S3Error", code: "NoSuchKey", path: "absent-to-delete.txt" });
    });
  });

  describe("a call that cannot apply a condition", () => {
    it("throws, and sends nothing", async () => {
      await client.write("refuse.txt", "kept");
      const file = client.file("refuse.txt");
      const calls: Record<string, [call: string, run: (condition: any) => unknown]> = {
        "new S3Client()": ["new S3Client()", condition => new S3Client({ ...options, ...condition })],
        "client.file()": ["file()", condition => client.file("refuse.txt", condition)],
        "S3Client.file()": ["file()", condition => S3Client.file("refuse.txt", { ...options, ...condition })],
        "Bun.s3.file()": ["file()", condition => Bun.s3.file("refuse.txt", { ...options, ...condition })],
        "Bun.file()": ["file()", condition => Bun.file("s3://conditional/refuse.txt", { ...options, ...condition })],
        "client.stat()": ["stat()", condition => client.stat("refuse.txt", condition)],
        "client.exists()": ["exists()", condition => client.exists("refuse.txt", condition)],
        "client.size()": ["size()", condition => client.size("refuse.txt", condition)],
        "S3Client.stat()": ["stat()", condition => S3Client.stat("refuse.txt", { ...options, ...condition })],
        "S3Client.exists()": ["exists()", condition => S3Client.exists("refuse.txt", { ...options, ...condition })],
        "S3Client.size()": ["size()", condition => S3Client.size("refuse.txt", { ...options, ...condition })],
        "client.list()": ["list()", condition => client.list(undefined, condition)],
        "S3Client.list()": ["list()", condition => S3Client.list(undefined, { ...options, ...condition })],
        "client.presign()": ["presign()", condition => client.presign("refuse.txt", { method: "PUT", ...condition })],
        "file.presign()": ["presign()", condition => file.presign({ method: "PUT", ...condition })],
        "S3Client.presign()": [
          "presign()",
          condition => S3Client.presign("refuse.txt", { ...options, method: "PUT", ...condition }),
        ],
        "client.presignPost()": ["presignPost()", condition => client.presignPost("refuse.txt", condition)],
        "file.presignPost()": ["presignPost()", condition => file.presignPost(condition)],
        "S3Client.presignPost()": [
          "presignPost()",
          condition => S3Client.presignPost("refuse.txt", { ...options, ...condition }),
        ],
        "client.copy()": ["a copy", condition => client.copy("refuse.txt", "refuse-copy.txt", condition)],
        "file.copyTo()": ["a copy", condition => file.copyTo("refuse-copy.txt", condition)],
        "S3Client.copy()": [
          "a copy",
          condition => S3Client.copy(file, "refuse-copy.txt", { ...options, ...condition }),
        ],
        "fetch()": [
          "fetch()",
          condition =>
            fetch("s3://conditional/refuse.txt", { method: "PUT", body: "x", s3: { ...options, ...condition } }),
        ],
      };

      const start = server.requests.length;
      const outcomes: Record<string, unknown> = {};
      const expected: Record<string, unknown> = {};
      for (const [name, [call, run]] of Object.entries(calls)) {
        for (const condition of ["ifNoneMatch", "ifMatch"] as const) {
          const error = await errorOf(() => run({ [condition]: "*" }));
          outcomes[`${name} with ${condition}`] = { name: error.name, code: error.code, message: error.message };
          expected[`${name} with ${condition}`] = refused(call, condition);
        }
      }
      expect(outcomes).toEqual(expected);
      expect(await requestsSince(start)).toEqual(ONLY_THE_PROBE);
      expect(stored("refuse.txt")).toBe("kept");
      expect(stored("refuse-copy.txt")).toBeUndefined();
    });

    it("a file has no condition of its own: the options of each write name it", async () => {
      const file = client.file("per-call.txt");
      const records = await recordsOf(async () => {
        await file.write("one", { ifNoneMatch: "*" });
        // The next write of the same file names no condition.
        await file.write("two");
      });
      expect(records.map(request => [request.status, request.headers.get("if-none-match")])).toEqual([
        [200, "*"],
        [200, null],
      ]);
      expect(stored("per-call.txt")).toBe("two");
    });
  });

  describe("the value", () => {
    it("is a string of printable ASCII that is not empty, and only undefined is no condition", async () => {
      await client.write("value.txt", "kept");
      const start = server.requests.length;
      for (const name of ["ifNoneMatch", "ifMatch"] as const) {
        const attempt = (value: unknown) => errorOf(() => client.write("value.txt", "lost", { [name]: value } as any));
        for (const value of [null, 1, true, {}, ["*"], Symbol("*")]) {
          expect(await attempt(value)).toMatchObject({ name: "TypeError", code: "ERR_INVALID_ARG_TYPE" });
        }
        expect(await attempt("")).toMatchObject({ name: "TypeError", message: `${name} must not be empty` });
        expect(await attempt("   ")).toMatchObject({ message: `${name} must not be empty` });
        expect(await attempt('"tag"\r\nx-amz-acl: public-read')).toMatchObject({
          message: `${name} must be printable ASCII characters`,
        });
        expect(await attempt('"é"')).toMatchObject({ message: `${name} must be printable ASCII characters` });
      }
      // What the getter of an option throws is the error of the call.
      const throwing = {
        get ifNoneMatch(): string {
          throw new Error("from the getter");
        },
      };
      expect(await errorOf(() => client.file("value.txt").write("lost", throwing))).toMatchObject({
        message: "from the getter",
      });
      expect(await requestsSince(start)).toEqual(ONLY_THE_PROBE);
      expect(stored("value.txt")).toBe("kept");

      const unconditional = await recordsOf(() =>
        client.write("value.txt", "replaced", { ifNoneMatch: undefined, ifMatch: undefined }),
      );
      expect(unconditional.map(request => [request.status, signedHeaders(request)])).toEqual([
        [200, "host;x-amz-content-sha256;x-amz-date"],
      ]);
      expect(stored("value.txt")).toBe("replaced");
    });

    it("is read once by each call, also by one of a client, which reads its options twice", async () => {
      await client.write("read-once.txt", "one");
      const reads: Record<string, number[]> = {};
      const counted = (call: string, extra: object = {}) => ({
        ...extra,
        get ifMatch() {
          (reads[call] ??= [0, 0])[0]++;
          return etagOf("read-once.txt");
        },
        get ifNoneMatch() {
          (reads[call] ??= [0, 0])[1]++;
          return undefined;
        },
      });
      await client.write("read-once.txt", "two", counted("client.write()"));
      await S3Client.write("read-once.txt", "three", counted("S3Client.write()", options));
      await client.file("read-once.txt").write("four", counted("file.write()"));
      const writer = client.file("read-once.txt").writer(counted("file.writer()"));
      writer.write("five");
      await writer.end();
      await client.delete("read-once.txt", counted("client.delete()"));
      expect(reads).toEqual({
        "client.write()": [1, 1],
        "S3Client.write()": [1, 1],
        "file.write()": [1, 1],
        "file.writer()": [1, 1],
        "client.delete()": [1, 1],
      });
      expect(stored("read-once.txt")).toBeUndefined();
    });

    it("that is not valid is the error of each call that takes one, and nothing is sent", async () => {
      await client.write("invalid.txt", "kept");
      const start = server.requests.length;
      const invalid = { ifMatch: 5 } as any;
      const file = client.file("invalid.txt");
      const calls: Record<string, () => unknown> = {
        "client.write()": () => client.write("invalid.txt", "lost", invalid),
        "client.write() of a stream": () => client.write("invalid.txt", new Response(stream("lost")), invalid),
        "file.write()": () => file.write("lost", invalid),
        "Bun.write()": () => Bun.write(file, "lost", invalid),
        "file.writer()": () => file.writer(invalid),
        "client.delete()": () => client.delete("invalid.txt", invalid),
        "file.delete()": () => file.delete(invalid),
      };
      const outcomes: Record<string, unknown> = {};
      for (const [call, run] of Object.entries(calls)) {
        const error = await errorOf(run);
        outcomes[call] = [error.name, error.code];
      }
      expect(outcomes).toEqual(
        Object.fromEntries(Object.keys(calls).map(call => [call, ["TypeError", "ERR_INVALID_ARG_TYPE"]])),
      );
      expect(await requestsSince(start)).toEqual(ONLY_THE_PROBE);
      expect(stored("invalid.txt")).toBe("kept");
    });

    it("takes the place of one metadata key among the headers of a request", async () => {
      const keys = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, "v"]));
      const start = server.requests.length;
      const tooMany = (room: number) => ({
        name: "TypeError",
        message: `metadata must not have more than ${room} keys in a request with a condition`,
      });
      const one = { ifNoneMatch: "*" };
      const two = { ifNoneMatch: "*", ifMatch: "*" };
      expect(await errorOf(() => client.write("full.txt", "data", { metadata: keys(238), ...one }))).toMatchObject(
        tooMany(237),
      );
      expect(await errorOf(() => client.write("full.txt", "data", { metadata: keys(237), ...two }))).toMatchObject(
        tooMany(236),
      );
      // The metadata of the client counts as the metadata of the call does.
      const labelled = new S3Client({ ...options, metadata: keys(238) });
      expect(await errorOf(() => labelled.write("full.txt", "data", one))).toMatchObject(tooMany(237));
      expect(await errorOf(() => labelled.file("full.txt").write("data", one))).toMatchObject(tooMany(237));
      expect(() => labelled.file("full.txt").writer(one)).toThrow(tooMany(237).message);
      // A delete has no metadata to send.
      await client.write("full.txt", "data");
      await labelled.delete("full.txt", { ifMatch: etagOf("full.txt") });
      expect(await requestsSince(start)).toEqual(["PutObject 200", "DeleteObject 204", ...ONLY_THE_PROBE]);

      // With one key less, and with each other header that a write can have, all of them are on the wire.
      // The HTTP client drops what it has no room for.
      let head = "";
      const { promise: received, resolve } = Promise.withResolvers<string[]>();
      using raw = Bun.listen({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
          data(socket, chunk) {
            head += chunk.toString("latin1");
            const end = head.indexOf("\r\n\r\n");
            if (end === -1) return;
            resolve(head.slice(0, end).split("\r\n").slice(1));
            socket.end('HTTP/1.1 200 OK\r\nETag: "0"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
          },
        },
      });
      const direct = new S3Client({ ...options, endpoint: `http://127.0.0.1:${raw.port}`, sessionToken: "token" });
      await direct.write("full.txt", "data", {
        metadata: keys(236),
        ifNoneMatch: " * ",
        ifMatch: ' "abc",  "def" ',
        type: "text/plain",
        contentDisposition: "inline",
        contentEncoding: "identity",
        acl: "private",
        storageClass: "STANDARD",
        requestPayer: true,
      });
      const sent = new Map(
        (await received).map(line => [
          line.slice(0, line.indexOf(": ")).toLowerCase(),
          line.slice(line.indexOf(": ") + 2),
        ]),
      );
      expect([...sent.keys()].filter(name => name.startsWith("x-amz-meta-"))).toHaveLength(236);
      // The value is sent without the spaces around it, and otherwise as it is.
      expect({ ifNoneMatch: sent.get("if-none-match"), ifMatch: sent.get("if-match") }).toEqual({
        ifNoneMatch: "*",
        ifMatch: '"abc",  "def"',
      });
      expect(sent.get("content-type")).toBe("text/plain;charset=utf-8");
      const signed = /SignedHeaders=([^,]*)/.exec(sent.get("authorization")!)![1].split(";");
      expect(signed.filter(name => !name.startsWith("x-amz-meta-"))).toEqual([
        "content-disposition",
        "content-encoding",
        "host",
        "if-match",
        "if-none-match",
        "x-amz-acl",
        "x-amz-content-sha256",
        "x-amz-date",
        "x-amz-request-payer",
        "x-amz-security-token",
        "x-amz-storage-class",
      ]);
      expect(signed.filter(name => name.startsWith("x-amz-meta-"))).toHaveLength(236);
      expect(signed.filter(name => !sent.has(name))).toEqual([]);
    });
  });

  describe("the answer", () => {
    it("a 412 without a document is PreconditionFailed too, for a request that has a condition", async () => {
      await using proxy = Bun.serve({
        port: 0,
        async fetch(request) {
          const conditional = request.headers.has("if-none-match") || request.headers.has("if-match");
          if (!conditional && !request.url.includes("/always")) return server.fetch(request);
          await request.arrayBuffer();
          return new Response(request.url.includes("/text") ? "not a document" : null, { status: 412 });
        },
      });
      const bare = new S3Client({ ...options, endpoint: proxy.url.href });
      const message = "At least one of the pre-conditions you specified did not hold";
      await expect(bare.write("bare.txt", "data", { ifNoneMatch: "*" })).rejects.toMatchObject({ ...failed, message });
      await expect(bare.delete("bare.txt", { ifMatch: "*" })).rejects.toMatchObject({ ...failed, message });
      await expect(bare.write("text.txt", "data", { ifNoneMatch: "*" })).rejects.toMatchObject({
        ...failed,
        message: "not a document",
      });

      const aborted = answered("AbortMultipartUpload");
      const writer = bare.file("bare.bin").writer({ ifNoneMatch: "*", partSize: PART });
      writer.write(Buffer.alloc(PART + 1, "a"));
      expect(await errorOf(() => writer.end())).toMatchObject({ ...failed, message });
      await aborted;

      // A request without a condition did not ask for what a 412 says.
      const unknown = { name: "S3Error", code: "UnknownError" };
      await expect(bare.write("always.txt", "data")).rejects.toMatchObject(unknown);
      await expect(bare.delete("always.txt")).rejects.toMatchObject(unknown);
    });

    it("is not asked for twice when its answer is lost", async () => {
      // On a connection that it used before, the HTTP client sends a PUT or a DELETE again when the
      // connection closes before the answer. The service may have applied the first one: the claim is
      // made, and the second request says that it is another's.
      const seen: [connection: number, request: string, condition: boolean][] = [];
      let connections = 0;
      using raw = Bun.listen<{ id: number; head: string }>({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
          open(socket) {
            socket.data = { id: ++connections, head: "" };
          },
          data(socket, chunk) {
            socket.data.head += chunk.toString("latin1");
            // Each request of this test has a body of four bytes, or none.
            const end = socket.data.head.indexOf("\r\n\r\n");
            if (end === -1) return;
            const head = socket.data.head.slice(0, end);
            if (/^PUT /.test(head) && socket.data.head.length < end + 4 + 4) return;
            socket.data.head = "";
            const condition = /\r\nif-(none-)?match: /i.test(head);
            seen.push([socket.data.id, head.slice(0, head.indexOf(" HTTP/")), condition]);
            // The answer to a request with a condition is lost.
            if (condition) socket.end();
            else socket.write('HTTP/1.1 200 OK\r\nETag: "0"\r\nContent-Length: 0\r\n\r\n');
          },
        },
      });
      const endpoint = `http://127.0.0.1:${raw.port}`;
      const direct = new S3Client({ ...options, endpoint });
      const s3 = { ...options, endpoint, bucket: undefined };
      // What each call fails with when a connection closes before the answer: the client's code, and the one of fetch().
      const lost: Record<string, [code: string, send: () => unknown]> = {
        "PUT /conditional/written.txt": [
          "ConnectionClosed",
          () => direct.write("written.txt", "data", { ifNoneMatch: "*" }),
        ],
        "DELETE /conditional/deleted.txt": ["ConnectionClosed", () => direct.delete("deleted.txt", { ifMatch: '"0"' })],
        "PUT /conditional/writer.txt": [
          "ConnectionClosed",
          () => {
            const writer = direct.file("writer.txt").writer({ ifNoneMatch: "*", retry: 3 });
            writer.write("data");
            return writer.end();
          },
        ],
        "PUT /conditional/fetched.txt": [
          "ECONNRESET",
          () =>
            fetch("s3://conditional/fetched.txt", {
              method: "PUT",
              body: "data",
              headers: { "If-None-Match": "*" },
              s3,
            }),
        ],
        "DELETE /conditional/fetched.txt": [
          "ECONNRESET",
          () => fetch("s3://conditional/fetched.txt", { method: "DELETE", headers: { "If-Match": '"0"' }, s3 }),
        ],
      };
      const expected: typeof seen = [];
      for (const [request, [code, send]] of Object.entries(lost)) {
        // This request leaves a connection, and the next one goes out on it.
        await direct.write("kept-alive.txt", "data");
        expect(await errorOf(send)).toMatchObject({ code });
        const connection = expected.length / 2 + 1;
        expected.push([connection, "PUT /conditional/kept-alive.txt", false], [connection, request, true]);
      }
      expect(seen).toEqual(expected);
    });

    it("has the key of the object, with and without a condition", async () => {
      const elsewhere = new S3Client({ ...options, bucket: "no-such-bucket" });
      const noBucket = { name: "S3Error", code: "NoSuchBucket", path: "key.txt" };
      expect(await errorOf(() => elsewhere.write("key.txt", "data"))).toMatchObject(noBucket);
      expect(await errorOf(() => elsewhere.write("key.txt", "data", { ifNoneMatch: "*" }))).toMatchObject(noBucket);
    });

    it("a request that lost its condition on the way is refused, not applied", async () => {
      await client.write("stripped.txt", "kept");
      // A hop that drops the header: the object would be replaced if the signature did not cover it.
      await using proxy = Bun.serve({
        port: 0,
        async fetch(request) {
          const headers = new Headers(request.headers);
          headers.delete("if-none-match");
          headers.delete("if-match");
          return server.fetch(new Request(request, { headers }));
        },
      });
      const lossy = new S3Client({ ...options, endpoint: proxy.url.href });
      const records = await recordsOf(async () => {
        const unsigned = { name: "S3Error", code: "SignatureDoesNotMatch" };
        expect(await errorOf(() => lossy.write("stripped.txt", "lost", { ifNoneMatch: "*" }))).toMatchObject(unsigned);
        expect(await errorOf(() => lossy.delete("stripped.txt", { ifMatch: '"stale"' }))).toMatchObject(unsigned);
      });
      expect(records.map(request => [request.method, request.status, request.errorCode])).toEqual([
        ["PUT", 403, "SignatureDoesNotMatch"],
        ["DELETE", 403, "SignatureDoesNotMatch"],
      ]);
      expect(stored("stripped.txt")).toBe("kept");
    });
  });

  describe("fetch() to an s3: URL", () => {
    const s3 = { ...options, bucket: undefined, partSize: PART };
    const send = (method: string, key: string, headers: Bun.HeadersInit, body?: Bun.BodyInit) =>
      fetch(`s3://conditional/${key}`, { method, body, headers, s3 });

    it("signs and sends the conditions of a PUT and of a POST, and If-Match of a DELETE", async () => {
      const records = await recordsOf(async () => {
        expect((await send("PUT", "fetched.txt", { "If-None-Match": "*" }, "first")).status).toBe(200);
        expect((await send("PUT", "fetched.txt", { "If-None-Match": "*" }, "second")).status).toBe(412);
        expect((await send("POST", "fetched.txt", { "If-None-Match": "*" }, "third")).status).toBe(412);
        expect((await send("PUT", "fetched.txt", new Headers({ "if-match": '"stale"' }), "fourth")).status).toBe(412);
        expect((await send("DELETE", "fetched.txt", { "If-Match": '"stale"' })).status).toBe(412);
      });
      expect(records.map(request => [request.operation, request.status, signedHeaders(request).split(";")[1]])).toEqual(
        [
          ["PutObject", 200, "if-none-match"],
          ["PutObject", 412, "if-none-match"],
          ["PutObject", 412, "if-none-match"],
          ["PutObject", 412, "if-match"],
          ["DeleteObject", 412, "if-match"],
        ],
      );
      expect(stored("fetched.txt")).toBe("first");

      expect((await send("DELETE", "fetched.txt", { "If-Match": etagOf("fetched.txt") })).status).toBe(204);
      expect(stored("fetched.txt")).toBeUndefined();
    });

    it("of a stream: the 412 of the service, and no rejection that the script cannot handle", async () => {
      await client.write("fetched-stream.txt", "first");
      const start = server.requests.length;
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => void unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      try {
        const refused = async (body: ReadableStream) => {
          const response = await send("PUT", "fetched-stream.txt", { "If-None-Match": "*" }, body);
          expect([response.status, response.statusText]).toEqual([412, "PreconditionFailed"]);
        };
        const small = await recordsOf(() => refused(stream("sec", "ond")));
        expect(small.map(request => [request.operation, request.status, request.headers.get("if-none-match")])).toEqual(
          [["PutObject", 412, "*"]],
        );

        // A body of two parts has the condition in the request that completes the upload.
        const large = await recordsOf(async () => {
          const aborted = answered("AbortMultipartUpload");
          await refused(
            new ReadableStream({
              start(controller) {
                controller.enqueue(Buffer.alloc(PART + 1, "b"));
                controller.close();
              },
            }),
          );
          await aborted;
        });
        expect(large.filter(request => request.headers.has("if-none-match")).map(request => request.operation)).toEqual(
          ["CompleteMultipartUpload"],
        );

        // A stream that fails as the upload starts.
        const failing = new ReadableStream({
          start(controller) {
            controller.error(new Error("the source failed"));
          },
        });
        expect((await send("PUT", "fetched-stream.txt", { "If-None-Match": "*" }, failing)).status).toBe(500);
        // An unhandled rejection is reported before the answer to one more request arrives.
        await requestsSince(start);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
      expect(unhandled).toEqual([]);
      expect(stored("fetched-stream.txt")).toBe("first");
    });

    it("refuses an empty value, and If-None-Match for a DELETE, and sends no condition for a read", async () => {
      await client.write("fetched-read.txt", "data");
      const start = server.requests.length;
      expect(await errorOf(() => send("PUT", "fetched-read.txt", { "If-None-Match": "" }, "lost"))).toMatchObject({
        name: "TypeError",
        message: "If-None-Match must not be empty",
      });
      // DeleteObject does not read the header, so the object would be deleted.
      expect(await errorOf(() => send("DELETE", "fetched-read.txt", { "If-None-Match": "*" }))).toMatchObject({
        name: "TypeError",
        message: "If-None-Match is not a condition of a delete: DeleteObject takes If-Match only",
      });
      expect(await requestsSince(start)).toEqual(ONLY_THE_PROBE);
      expect(stored("fetched-read.txt")).toBe("data");

      const records = await recordsOf(async () => {
        const response = await send("GET", "fetched-read.txt", { "If-None-Match": etagOf("fetched-read.txt") });
        expect([response.status, await response.text()]).toEqual([200, "data"]);
      });
      expect(records.map(request => [request.operation, request.headers.get("if-none-match")])).toEqual([
        ["GetObject", null],
      ]);
    });
  });
});

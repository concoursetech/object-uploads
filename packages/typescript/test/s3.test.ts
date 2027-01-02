import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import type { RequestListener } from "node:http";
import { after, test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { inspect } from "node:util";
import type { S3Client, S3ClientConfig } from "@aws-sdk/client-s3";
import { createUploads, UploadError, type ObjectStore, type UploadErrorCode } from "object-uploads";
import { s3Store } from "object-uploads/s3";
import { conformanceCases, runConformanceCase } from "object-uploads/testing";
import { bucket, fakeS3, listen, makeClient, sendError } from "./fake-s3.ts";

let now = Date.now();
const fake = await listen(fakeS3(() => now));
after(fake.close);

for (const testCase of conformanceCases) {
  test(`fake S3: ${testCase.name}`, () =>
    runConformanceCase(testCase, {
      store: s3Store({ client: makeClient(fake.endpoint), bucket }),
      sleep: async (seconds) => {
        now += seconds * 1000;
      },
    }).finally(() => (now = Date.now())));
}

async function storeFor(t: TestContext, listener: RequestListener, config?: S3ClientConfig): Promise<ObjectStore> {
  const server = await listen(listener);
  t.after(server.close);
  return s3Store({ client: makeClient(server.endpoint, config), bucket });
}

function raises(
  call: Promise<unknown>,
  code: UploadErrorCode,
  reason: string | null | RegExp,
  status: number | null = null,
): Promise<void> {
  return assert.rejects(call, (error) => {
    assert(error instanceof UploadError);
    assert.equal(error.code, code);
    assert.equal(error.storageStatus, status);
    if (reason instanceof RegExp) assert.match(error.reason ?? "", reason);
    else assert.equal(error.reason, reason);
    assert.equal(error.cause, undefined);
    assert(!inspect(error).includes(bucket), "the error names the bucket");
    return true;
  });
}

const put = { type: "image/png", bytes: 12, expiresIn: 60 };

test("an upload link signs the headers that enforce the rules", async () => {
  const client = makeClient("https://storage.example");
  const checksums = client.config.requestChecksumCalculation;
  const link = await s3Store({ client, bucket }).presignPut("uploads/a", put);
  const params = new URL(link.url).searchParams;
  assert.deepEqual(link.headers, { "Content-Type": "image/png", "If-None-Match": "*" });
  assert.equal(params.get("X-Amz-SignedHeaders"), "content-length;content-type;host;if-none-match");
  assert.equal(params.get("X-Amz-Expires"), "60");
  assert.deepEqual([...params.keys()].filter((name) => /checksum/i.test(name)), []);
  assert.equal(client.config.requestChecksumCalculation, checksums);
});

test("expiresAt is not later than the signed end of the link", async () => {
  const store = s3Store({ client: makeClient("https://storage.example"), bucket });
  const uploads = createUploads({ store, types: ["image/png"], maxBytes: 100, expiresIn: 60 });
  for (const { url, expiresAt } of [
    await uploads.requestUpload({ type: "image/png", bytes: 12 }),
    await uploads.downloadLink("uploads/a"),
  ]) {
    const date = new URL(url).searchParams.get("X-Amz-Date")!;
    const end = Date.parse(date.replace(/^(....)(..)(..T..)(..)(..Z)$/, "$1-$2-$3:$4:$5")) + 60_000;
    assert(expiresAt.getTime() <= end, `${end - expiresAt.getTime()} ms`);
    assert(expiresAt.getTime() > end - 10_000);
  }
});

test("a client that signs unsafe upload links is refused", async () => {
  const changes: ((headers: Record<string, string>) => void)[] = [
    (headers) => delete headers["if-none-match"],
    (headers) => delete headers["content-length"],
    (headers) => (headers["x-amz-checksum-crc32"] = "AAAAAA=="),
    (headers) => (headers["x-amz-sdk-checksum-algorithm"] = "CRC32"),
  ];
  for (const change of changes) {
    const client = makeClient("https://storage.example");
    client.middlewareStack.add(
      (next) => (args) => {
        change((args.request as { headers: Record<string, string> }).headers);
        return next(args);
      },
      { step: "build", priority: "low" },
    );
    await raises(s3Store({ client, bucket }).presignPut("uploads/a", put), "invalid_options", null);
  }
});

test("a client with no credentials is unavailable", async () => {
  const credentials = async () => {
    throw Object.assign(new Error(`No credentials for ${bucket}`), { name: "CredentialsProviderError" });
  };
  const store = s3Store({ client: makeClient("https://storage.example", { credentials }), bucket });
  await raises(store.presignPut("uploads/a", put), "unavailable", "CredentialsProviderError");
  await raises(store.presignGet("uploads/a", { expiresIn: 60 }), "unavailable", "CredentialsProviderError");
});

test("a second store can sign links for another address", async () => {
  const { presignPut, presignGet } = s3Store({ client: makeClient("https://public.example"), bucket });
  const store = { ...s3Store({ client: makeClient(fake.endpoint), bucket }), presignPut, presignGet };
  const uploads = createUploads({ store, types: ["image/png"], maxBytes: 100 });
  const { url, key } = await uploads.requestUpload({ type: "image/png", bytes: 12 });
  assert.equal(new URL(url).host, "public.example");
  assert.equal(new URL((await uploads.downloadLink(key)).url).host, "public.example");
  await raises(uploads.read({ key }), "not_found", null);
});

test("status 404 is a missing object, with any body", async (t) => {
  const store = await storeFor(t, (_request, response) => response.writeHead(404).end("<html>Not found</html>"));
  assert.equal(await store.head("a"), null);
  assert.equal(await store.read("a", { maxBytes: 10 }), null);
  await store.delete("a");
});

test("a missing bucket is unavailable, except to head, which cannot see it", async (t) => {
  const store = await storeFor(t, (_request, response) => sendError(response, 404, "NoSuchBucket"));
  assert.equal(await store.head("a"), null);
  await raises(store.read("a", { maxBytes: 10 }), "unavailable", "NoSuchBucket", 404);
  await raises(store.delete("a"), "unavailable", "NoSuchBucket", 404);
});

test("status 403 is unavailable", async (t) => {
  const store = await storeFor(t, (_request, response) => sendError(response, 403, "AccessDenied"));
  await raises(store.head("a"), "unavailable", /./, 403);
  await raises(store.read("a", { maxBytes: 10 }), "unavailable", "AccessDenied", 403);
  await raises(store.delete("a"), "unavailable", "AccessDenied", 403);
});

type Entry = { details: { err: any; operation: string }; message: string };

function recorder() {
  const entries: Entry[] = [];
  const logger = {
    warn(details: Entry["details"], message: string) {
      assert.equal(this, logger, "warn is called as a method");
      entries.push({ details, message });
    },
  };
  return { entries, logger };
}

test("the logger gets the original error of each failed call, once", async (t) => {
  const server = await listen((request, response) => sendError(response, 403, "AccessDenied"));
  t.after(server.close);
  const { entries, logger } = recorder();
  const store = s3Store({ client: makeClient(server.endpoint), bucket, logger });
  const uploads = createUploads({ store, types: ["text/plain"], maxBytes: 100 });
  const file = { key: "uploads/a", type: "text/plain", bytes: 10 };
  await raises(uploads.check(file), "unavailable", /./, 403);
  await raises(uploads.read(file), "unavailable", "AccessDenied", 403);
  await raises(uploads.delete("uploads/a"), "unavailable", "AccessDenied", 403);
  assert.deepEqual(entries.map(({ details }) => details.operation), ["head", "read", "delete"]);
  for (const { details, message } of entries) {
    assert.equal(message, "File storage failed");
    assert(details.err instanceof Error && !(details.err instanceof UploadError));
    assert.equal((details.err as any).$metadata.httpStatusCode, 403);
    assert.match(details.err.stack!, /@aws-sdk/);
  }
  assert.equal(entries[1]!.details.err.name, "AccessDenied");
});

test("the logger gets an error in signing and one in the middle of a body", async (t) => {
  const { entries, logger } = recorder();
  const client = makeClient("https://storage.example", {
    credentials: async () => {
      const cause = Object.assign(new TypeError("the reason"), { token: "secret-token" });
      throw new Error("no credentials", { cause });
    },
  });
  const signer = s3Store({ client, bucket, logger });
  await raises(signer.presignPut("a", put), "unavailable", /./);
  await raises(signer.presignGet("a", { expiresIn: 60 }), "unavailable", /./);
  const server = await listen((_request, response) => {
    response.writeHead(206, { "content-length": 10, "content-range": "bytes 0-9/10" });
    response.write("abc", () => response.destroy());
  });
  t.after(server.close);
  const reader = s3Store({ client: makeClient(server.endpoint), bucket, logger });
  await raises(reader.read("a", { maxBytes: 10 }), "unavailable", /./);
  assert.deepEqual(entries.map(({ details }) => details.operation), ["presignPut", "presignGet", "read"]);
  assert.equal(entries[0]!.details.err.message, "no credentials");
  assert.equal(entries[0]!.details.err.cause.message, "the reason");
  assert(!inspect(entries, { depth: 9, showHidden: true }).includes("secret-token"));
});

test("a missing file, a refused file and an abort are not logged", async (t) => {
  let status = 404;
  const server = await listen((_request, response) => {
    if (status === 0) return; // no reply
    if (status === 200) return response.writeHead(200, { "content-length": 2, "content-encoding": "gzip" }).end("ab");
    sendError(response, status, status === 404 ? "NoSuchKey" : "InvalidRange");
  });
  t.after(server.close);
  const { entries, logger } = recorder();
  const store = s3Store({ client: makeClient(server.endpoint), bucket, logger });
  assert.equal(await store.head("a"), null);
  assert.equal(await store.read("a", { maxBytes: 10 }), null);
  await store.delete("a");
  status = 416;
  assert.equal((await store.read("a", { maxBytes: 10 }))?.bytes, 0);
  status = 200;
  await raises(store.head("a"), "type_mismatch", null);
  await raises(store.read("a", { maxBytes: 10 }), "type_mismatch", null);
  status = 0;
  await raises(store.read("a", { maxBytes: 10, signal: AbortSignal.timeout(50) }), "unavailable", "TimeoutError");
  await wait(50);
  assert.deepEqual(entries, []);
});

test("the logger never gets the request that S3 repeats in an error", async (t) => {
  const secrets = { AWSAccessKeyId: "secret-id", StringToSign: "secret-string", SignatureProvided: "secret-signature" };
  const fields = { ...secrets, CanonicalRequest: "x-amz-security-token:secret-token", "Token-0": "secret-token" };
  const body = Object.entries(fields).map(([name, value]) => `<${name}>${value}</${name}>`).join("");
  const server = await listen((_request, response) => {
    response.writeHead(403, { "content-type": "application/xml", "x-amz-request-id": "request-1" });
    response.end(`<Error><Code>SignatureDoesNotMatch</Code><Message>It does not match.</Message>${body}</Error>`);
  });
  t.after(server.close);
  const { entries, logger } = recorder();
  const store = s3Store({ client: makeClient(server.endpoint), bucket, logger });
  await raises(store.read("a", { maxBytes: 10 }), "unavailable", "SignatureDoesNotMatch", 403);
  const text = inspect(entries, { depth: 9, showHidden: true });
  assert.match(text, /It does not match/);
  assert.match(text, /request-1/);
  assert(!text.includes("secret-"), text);
});

test("the logger gets an error that readAndDelete reports in undeleted", async (t) => {
  const server = await listen((request, response) => {
    if (request.method === "DELETE") return sendError(response, 403, "AccessDenied");
    response.writeHead(200, { "content-type": "text/plain", "content-length": 2 }).end("ab");
  });
  t.after(server.close);
  const { entries, logger } = recorder();
  const store = s3Store({ client: makeClient(server.endpoint), bucket, logger });
  const uploads = createUploads({ store, types: ["text/plain"], maxBytes: 100 });
  assert.deepEqual((await uploads.readAndDelete([{ key: "uploads/a" }])).undeleted, ["uploads/a"]);
  assert.deepEqual(entries.map(({ details }) => details.operation), ["delete"]);
});

test("the logger gets every address that Node.js tried, and no value that is not an error", async () => {
  const { entries, logger } = recorder();
  const tried = ["::1:1", "127.0.0.1:1"].map((address) => new Error(`connect ECONNREFUSED ${address}`));
  const circular = new Error("circular");
  circular.cause = circular;
  for (const [raised, reason, message] of [
    [Object.assign(new AggregateError(tried), { code: "ECONNREFUSED" }), "ECONNREFUSED", /::1:1; connect .*127/],
    [circular, "Error", /^circular$/],
    [{ token: "secret" }, null, /of type object/],
    [new TypeError('Headers.append: "secret\nline" is an invalid header value.'), "TypeError", /: invalid header value/],
  ] as const) {
    const client = { ...makeClient("http://127.0.0.1:1"), send: () => Promise.reject(raised) } as unknown as S3Client;
    await raises(s3Store({ client, bucket, logger }).head("a"), "unavailable", reason);
    assert.match(entries.at(-1)!.details.err.message, message);
  }
  assert.equal(entries[0]!.details.err.code, "ECONNREFUSED");
  assert.equal(entries.length, 4);
  assert(!inspect(entries, { depth: 9, showHidden: true }).includes("secret"));
});

test("a logger that fails does not change the error", async (t) => {
  const server = await listen((_request, response) => sendError(response, 403, "AccessDenied"));
  t.after(server.close);
  const logger = {
    warn() {
      throw new TypeError("the logger fails");
    },
  };
  const store = s3Store({ client: makeClient(server.endpoint), bucket, logger });
  await raises(store.read("a", { maxBytes: 10 }), "unavailable", "AccessDenied", 403);
});

test("console is a logger", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const store = s3Store({ client: makeClient("http://127.0.0.1:1"), bucket, logger: console });
  await raises(store.head("a"), "unavailable", "ECONNREFUSED");
  assert.equal(warn.mock.callCount(), 1);
});

test("status 416 is an empty object", async (t) => {
  const store = await storeFor(t, (_request, response) => sendError(response, 416, "InvalidRange"));
  assert.deepEqual(await store.read("a", { maxBytes: 10 }), { type: null, bytes: 0, data: new Uint8Array() });
  const uploads = createUploads({ store, types: ["text/plain"], maxBytes: 100 });
  await raises(uploads.read({ key: "uploads/a" }), "size_mismatch", null);
});

test("a service that ignores the range is read up to the limit, then closed", { timeout: 10_000 }, async (t) => {
  let range: string | undefined;
  const closed = Promise.withResolvers<void>();
  const store = await storeFor(t, (request, response) => {
    range = request.headers.range;
    response.on("close", closed.resolve);
    response.writeHead(200, { "content-type": "text/plain", "content-length": 1_000_000 });
    response.write("abcdefghijklmnop");
  });
  const object = await store.read("a", { maxBytes: 10 });
  assert.equal(range, "bytes=0-9");
  assert.deepEqual(object, { type: "text/plain", bytes: 1_000_000, data: new TextEncoder().encode("abcdefghij") });
  await closed.promise;
});

test("a reply with no usable size is unavailable", async (t) => {
  for (const headers of [{}, { "content-range": "bytes 0-9/*" }, { "content-range": "bytes 5-14/20" }]) {
    const store = await storeFor(t, (_request, response) => {
      response.writeHead(206, { "content-length": 10, ...headers }).end("abcdefghij");
    });
    await raises(store.read("a", { maxBytes: 10 }), "unavailable", null, 206);
  }
});

test("a body that is cut off is unavailable", async (t) => {
  const store = await storeFor(t, (_request, response) => {
    response.writeHead(206, { "content-length": 10, "content-range": "bytes 0-9/20" });
    response.write("abcde", () => response.destroy());
  });
  await raises(store.read("a", { maxBytes: 10 }), "unavailable", /./);
});

test("a complete body that is too short is unavailable", async (t) => {
  const store = await storeFor(t, (_request, response) => {
    response.writeHead(206, { "content-length": 5, "content-range": "bytes 0-4/20" }).end("abcde");
  });
  await raises(store.read("a", { maxBytes: 10 }), "unavailable", null, 206);
});

test("a timeout is unavailable", { timeout: 10_000 }, async (t) => {
  const config = { requestHandler: { requestTimeout: 100, throwOnRequestTimeout: true, socketTimeout: 200 } };
  const silent = await storeFor(t, () => {}, config);
  await raises(silent.head("a"), "unavailable", "TimeoutError");
  await raises(silent.read("a", { maxBytes: 10 }), "unavailable", "TimeoutError");
  await raises(silent.delete("a"), "unavailable", "TimeoutError");

  const stalled = await storeFor(
    t,
    (_request, response) => {
      response.writeHead(206, { "content-length": 10, "content-range": "bytes 0-9/20" }).write("abcde");
    },
    config,
  );
  await raises(stalled.read("a", { maxBytes: 10 }), "unavailable", /./);
});

test("a refused connection is unavailable", async () => {
  const server = await listen(() => {});
  await server.close();
  const store = s3Store({ client: makeClient(server.endpoint), bucket });
  await raises(store.head("a"), "unavailable", /./);
  await raises(store.read("a", { maxBytes: 10 }), "unavailable", /./);
  await raises(store.delete("a"), "unavailable", /./);
});

test("an abort ends a request with no reply, and closes its connection", { timeout: 10_000 }, async (t) => {
  let arrived = Promise.withResolvers<void>();
  let closed = Promise.withResolvers<void>();
  const store = await storeFor(t, (_request, response) => {
    response.on("close", closed.resolve);
    arrived.resolve();
  });
  const uploads = createUploads({ store, types: ["text/plain"], maxBytes: 100 });
  const file = { key: "uploads/a", type: "text/plain", bytes: 10 };
  const calls: ((signal: AbortSignal) => Promise<unknown>)[] = [
    (signal) => store.head("a", { signal }),
    (signal) => store.read("a", { maxBytes: 10, signal }),
    (signal) => uploads.check(file, { signal }),
    (signal) => uploads.read(file, { signal }),
    (signal) => uploads.readAndDelete([file], { signal }),
  ];
  for (const call of calls) {
    arrived = Promise.withResolvers();
    closed = Promise.withResolvers();
    const controller = new AbortController();
    const result = raises(call(controller.signal), "unavailable", "AbortError");
    await arrived.promise;
    controller.abort();
    await result;
    await closed.promise;
  }
  await raises(uploads.check(file, { signal: AbortSignal.timeout(50) }), "unavailable", "TimeoutError");
});

/** Its requests ignore the signal, so only the store can close the body. */
function clientWithoutSignal(endpoint: string): S3Client {
  const { requestHandler } = makeClient(endpoint).config;
  const handle: typeof requestHandler.handle = (request) => requestHandler.handle(request);
  return makeClient(endpoint, { requestHandler: { handle } });
}

// With a checksum header, the SDK puts the body in a stream of its own, or reads all of it before it returns.
for (const [name, client, headers] of [
  ["a body that stalls", makeClient, {}],
  ["a body that stalls, with a checksum", makeClient, { "x-amz-checksum-crc32": "AAAAAA==" }],
  ["a body that stalls, if the SDK does not", clientWithoutSignal, {}],
] as const) {
  test(`an abort closes ${name}`, { timeout: 10_000 }, async (t) => {
    const stalled = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const server = await listen((_request, response) => {
      response.on("close", closed.resolve);
      response.writeHead(206, { "content-length": 10, "content-range": "bytes 0-9/20", ...headers });
      response.write("abcde", () => stalled.resolve());
    });
    t.after(server.close);
    const store = s3Store({ client: client(server.endpoint), bucket });
    const controller = new AbortController();
    const result = raises(store.read("a", { maxBytes: 10, signal: controller.signal }), "unavailable", "AbortError");
    await stalled.promise;
    await wait(100); // for the client to start on the body
    controller.abort();
    await result;
    await closed.promise;
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  });
}

test("a signal that is already aborted makes no request", async (t) => {
  let requests = 0;
  const store = await storeFor(t, (_request, response) => {
    requests += 1;
    response.end();
  });
  const uploads = createUploads({ store, types: ["text/plain"], maxBytes: 100 });
  const file = { key: "uploads/a", type: "text/plain", bytes: 10 };
  const signal = AbortSignal.abort();
  await raises(store.head("a", { signal }), "unavailable", "AbortError");
  await raises(store.read("a", { maxBytes: 10, signal }), "unavailable", "AbortError");
  await raises(uploads.check(file, { signal }), "unavailable", "AbortError");
  await raises(uploads.read(file, { signal }), "unavailable", "AbortError");
  await raises(uploads.readAndDelete([file], { signal }), "unavailable", "AbortError");
  assert.equal(requests, 0);
});

test("a signal that is not aborted keeps no listeners", { timeout: 10_000 }, async (t) => {
  const store = await storeFor(t, (_request, response) => {
    response.writeHead(200, { "content-type": "text/plain", "content-length": 5 }).end("abcde");
  });
  const { signal } = new AbortController();
  assert.deepEqual(await store.head("a", { signal }), { type: "text/plain", bytes: 5 });
  assert.equal((await store.read("a", { maxBytes: 10, signal }))?.data.length, 5);
  assert.equal((await store.read("a", { maxBytes: 2, signal }))?.data.length, 2);
  // The SDK removes its own when the request closes, a moment after the reply.
  while (getEventListeners(signal, "abort").length > 0) await wait(5, undefined, { signal: t.signal });
});

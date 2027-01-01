import assert from "node:assert/strict";
import type { RequestListener } from "node:http";
import { after, test, type TestContext } from "node:test";
import { inspect } from "node:util";
import type { S3ClientConfig } from "@aws-sdk/client-s3";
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

function raises(call: Promise<unknown>, code: UploadErrorCode, reason: string | null | RegExp): Promise<void> {
  return assert.rejects(call, (error) => {
    assert(error instanceof UploadError);
    assert.equal(error.code, code);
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
  await raises(store.read("a", { maxBytes: 10 }), "unavailable", "NoSuchBucket");
  await raises(store.delete("a"), "unavailable", "NoSuchBucket");
});

test("status 403 is unavailable", async (t) => {
  const store = await storeFor(t, (_request, response) => sendError(response, 403, "AccessDenied"));
  await raises(store.head("a"), "unavailable", /./);
  await raises(store.read("a", { maxBytes: 10 }), "unavailable", "AccessDenied");
  await raises(store.delete("a"), "unavailable", "AccessDenied");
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
    await raises(store.read("a", { maxBytes: 10 }), "unavailable", null);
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
  await raises(store.read("a", { maxBytes: 10 }), "unavailable", null);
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

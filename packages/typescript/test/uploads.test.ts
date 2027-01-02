import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import { contentDisposition, createUploads, UploadError, type ObjectStore, type Uploads } from "object-uploads";
import { memoryStore } from "object-uploads/memory";

const options = { types: ["text/plain", "image/png"] as const, maxBytes: 100 };
const code = (expected: string) => (error: unknown) => error instanceof UploadError && error.code === expected;

test("a request gets a random key and a time that the link outlives", async () => {
  const signed: number[] = [];
  const store = memoryStore();
  const uploads = createUploads({
    ...options,
    prefix: "owners/7/",
    expiresIn: 10,
    store: {
      ...store,
      presignPut(key, put) {
        signed.push(Date.now() + put.expiresIn * 1000);
        return store.presignPut(key, put);
      },
    },
  });
  const upload = await uploads.requestUpload({ type: "text/plain", bytes: 5 });
  assert.match(upload.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(upload.key, `owners/7/${upload.id}`);
  assert(upload.expiresAt.getTime() <= signed[0]!);
  assert(upload.expiresAt.getTime() > Date.now() + 5000);
});

test("values of the wrong kind are refused", async () => {
  const uploads = createUploads({ ...options, store: memoryStore() }) as any;
  for (const value of [undefined, null, 1, {}]) {
    await assert.rejects(uploads.requestUpload(value), code("invalid_request"));
    await assert.rejects(uploads.check(value), code("invalid_request"));
    await assert.rejects(uploads.read(value), code("invalid_request"));
    await assert.rejects(uploads.readAndDelete(value), code("invalid_request"));
    await assert.rejects(uploads.readAndDelete([value]), code("invalid_request"));
    await assert.rejects(uploads.delete(value), code("invalid_request"));
    await assert.rejects(uploads.downloadLink(value), code("invalid_request"));
  }
  await assert.rejects(uploads.downloadLink("uploads/a", { filename: 1 }), code("invalid_request"));
  await uploads.downloadLink("uploads/a", null);
  const file = { key: "uploads/a", type: "text/plain", bytes: 1 };
  await assert.rejects(uploads.check(file, { signal: "stop" }), code("invalid_request"));
  await assert.rejects(uploads.read(file, { signal: {} }), code("invalid_request"));
  await assert.rejects(uploads.readAndDelete([], { signal: 1 }), code("invalid_request"));
  for (const signal of [0, false, "", NaN]) {
    await assert.rejects(uploads.check(file, { signal }), code("invalid_request"));
    await assert.rejects(uploads.read(file, { signal }), code("invalid_request"));
    await assert.rejects(uploads.readAndDelete([file], { signal }), code("invalid_request"));
  }
  await assert.rejects(uploads.check(file, { signal: null }), code("not_found"));
  for (const change of [{ types: undefined }, { types: "text/plain" }, { maxBytes: true }, { maxBytes: "1" }, { prefix: 1 }]) {
    assert.throws(() => createUploads({ ...options, store: memoryStore(), ...change } as any), code("invalid_options"));
  }
});

test("the limits of keys, prefixes and file names", async () => {
  const uploads = createUploads({ ...options, store: memoryStore() });
  const longest = `uploads/${"\u00e9".repeat(508)}`;
  await uploads.downloadLink(longest);
  for (const key of [`${longest}a`, "uploads/a\u007f", "uploads/a\ud800", "uploads/a/.", "uploads/a/../b"]) {
    await assert.rejects(uploads.downloadLink(key), code("not_found"));
  }
  const makePrefix = (length: number) => () =>
    createUploads({ ...options, store: memoryStore(), prefix: `${"a".repeat(length - 1)}/` });
  makePrefix(1024 - 36)();
  assert.throws(makePrefix(1024 - 35), code("invalid_options"));

  await uploads.downloadLink("uploads/a", { filename: "\u{1f389}".repeat(255) });
  await assert.rejects(uploads.downloadLink("uploads/a", { filename: "a".repeat(256) }), code("invalid_request"));
});

test("contentDisposition replaces what a header or a file system cannot hold", () => {
  assert.equal(contentDisposition(), "attachment");
  assert.equal(
    contentDisposition("a\u0085\ud800*'.txt"),
    "attachment; filename=\"a__*'.txt\"; filename*=UTF-8''a_%EF%BF%BD%2A%27.txt",
  );
});

test("an UploadError never holds what the store raised", async () => {
  const reasons: [unknown, string | null][] = [
    [Object.assign(new Error("secret-bucket"), { name: "AccessDenied" }), "AccessDenied"],
    [new TypeError("secret-bucket"), "TypeError"],
    [Object.assign(new Error("secret-bucket"), { name: "secret-bucket" }), null],
    [Object.assign(new Error("secret-bucket"), { code: "ECONNREFUSED" }), "ECONNREFUSED"],
    [Object.assign(new AggregateError([], "secret-bucket"), { code: "ECONNREFUSED" }), "ECONNREFUSED"],
    [Object.assign(new Error("secret-bucket"), { code: "secret-bucket" }), null],
    [Object.assign(new Error("secret-bucket"), { name: "TimeoutError", code: "ETIMEDOUT" }), "TimeoutError"],
    ["secret-bucket", null],
    [undefined, null],
  ];
  for (const [raised, reason] of reasons) {
    const fail = async () => {
      throw raised;
    };
    const store: ObjectStore = { ...memoryStore(), head: fail, delete: fail };
    const uploads = createUploads({ ...options, store });
    for (const call of [uploads.check({ key: "uploads/a", type: "text/plain", bytes: 1 }), uploads.delete("uploads/a")]) {
      await assert.rejects(call, (error) => {
        assert(error instanceof UploadError);
        assert.deepEqual([error.code, error.reason, error.cause], ["unavailable", reason, undefined]);
        return !inspect(error).includes("secret-bucket");
      });
    }
  }
});

test("an UploadError keeps a reason only if it is a name and the code is unavailable", () => {
  assert.equal(new UploadError("unavailable", { reason: "SlowDown" }).reason, "SlowDown");
  assert.equal(new UploadError("unavailable", { reason: "my bucket" }).reason, null);
  assert.equal(new UploadError("not_found", { reason: "SlowDown" }).reason, null);
});

test("an UploadError keeps a status and a stored size only if they are whole numbers that fit its code", () => {
  for (const storageStatus of [100, 403, 599]) {
    assert.equal(new UploadError("unavailable", { storageStatus }).storageStatus, storageStatus);
  }
  for (const storageStatus of [99, 600, 403.5, NaN, "403", null, undefined] as any[]) {
    assert.equal(new UploadError("unavailable", { storageStatus }).storageStatus, null);
  }
  assert.equal(new UploadError("not_found", { storageStatus: 403 }).storageStatus, null);
  for (const code of ["size_mismatch", "too_large"] as const) {
    for (const storedBytes of [0, 20]) assert.equal(new UploadError(code, { storedBytes }).storedBytes, storedBytes);
    for (const storedBytes of [-1, 1.5, NaN, "20", null, undefined] as any[]) {
      assert.equal(new UploadError(code, { storedBytes }).storedBytes, null);
    }
  }
  assert.equal(new UploadError("type_mismatch", { storedBytes: 20 }).storedBytes, null);
  const plain = new UploadError("unavailable");
  assert.deepEqual([plain.storageStatus, plain.storedBytes], [null, null]);
});

test("an UploadError has no field that Express, Koa or Fastify answers the client with", () => {
  const error = new UploadError("unavailable", { storageStatus: 403 });
  for (const name of ["status", "statusCode"]) assert(!(name in error), name);
});

test("the status of a store's error is kept, and that of an abort is not", async () => {
  const failed = Object.assign(new Error("secret-bucket"), { name: "SlowDown", $metadata: { httpStatusCode: 503 } });
  const raise = (error: Error) => async () => {
    throw error;
  };
  const caught = (remove: ObjectStore["delete"]) =>
    createUploads({ ...options, store: { ...memoryStore(), delete: remove } }).delete("uploads/a").then(
      () => assert.fail(),
      (error: UploadError) => [error.code, error.reason, error.storageStatus, error.storedBytes],
    );
  assert.deepEqual(await caught(raise(failed)), ["unavailable", "SlowDown", 503, null]);
  const refused = new UploadError("unavailable", { storageStatus: 500 });
  assert.deepEqual(await caught(raise(refused)), ["unavailable", null, 500, null]);
  assert.deepEqual(await caught(raise(new UploadError("too_large", { storedBytes: 7 }))), ["too_large", null, null, 7]);
  const read = createUploads({ ...options, store: memoryStore() }).read;
  await assert.rejects(
    read({ key: "uploads/a" }, { signal: AbortSignal.abort(failed) }),
    (error) => code("unavailable")(error) && (error as UploadError).storageStatus === null,
  );
});

test("an empty file is refused with its size", async () => {
  const empty = async () => ({ type: "text/plain", bytes: 0, data: new Uint8Array() });
  const uploads = createUploads({ ...options, store: { ...memoryStore(), head: empty, read: empty } });
  const isEmpty = (error: unknown) => code("size_mismatch")(error) && (error as UploadError).storedBytes === 0;
  await assert.rejects(uploads.check({ key: "uploads/a", type: "text/plain", bytes: 1 }), isEmpty);
  await assert.rejects(uploads.read({ key: "uploads/a" }), isEmpty);
});

test("a store that returns more or less data than it should is unavailable", async () => {
  for (const text of ["abcd", "abcdef"]) {
    const read = async () => ({ type: "text/plain", bytes: 5, data: new TextEncoder().encode(text) });
    const uploads = createUploads({ ...options, store: { ...memoryStore(), read } });
    await assert.rejects(uploads.read({ key: "uploads/a" }), code("unavailable"));
  }
});

test("messages give the limit and the allowed types", async () => {
  const uploads = createUploads({ ...options, store: memoryStore() });
  await assert.rejects(uploads.requestUpload({ type: "text/plain", bytes: 101 }), /The limit is 100 bytes\./);
  await assert.rejects(uploads.requestUpload({ type: "a/b", bytes: 1 }), /Allowed types: text\/plain, image\/png\./);
});

test("check notices a file that changes after the first call", async () => {
  const file = { key: "uploads/a", type: "text/plain", bytes: 3 };
  const head = async () => ({ type: "text/plain", bytes: 3 });
  const data = new TextEncoder().encode("abcd");
  const replaced = createUploads({
    ...options,
    store: { ...memoryStore(), head, read: async () => ({ type: "text/plain", bytes: 4, data }) },
  });
  await assert.rejects(replaced.check(file), code("size_mismatch"));
  const deleted = createUploads({ ...options, store: { ...memoryStore(), head } });
  await assert.rejects(deleted.check(file), code("not_found"));
});

/** A store written for 0.1.0, in which every file is "abc". It records the arguments of each call. */
function oldStore() {
  const calls: unknown[][] = [];
  const data = new TextEncoder().encode("abc");
  const store = {
    ...memoryStore(),
    async head(key: string) {
      calls.push(["head", ...arguments]);
      return { type: "text/plain", bytes: 3 };
    },
    async read(key: string, options: { maxBytes: number }) {
      calls.push(["read", ...arguments]);
      return { type: "text/plain", bytes: 3, data };
    },
    async delete(key: string) {
      calls.push(["delete", ...arguments]);
    },
  };
  return { store, calls, files: ["uploads/a", "uploads/b"].map((key) => ({ key, type: "text/plain", bytes: 3 })) };
}

test("without a signal, a store gets the same arguments as before", async () => {
  const { store, calls, files } = oldStore();
  const uploads = createUploads({ ...options, store });
  await Promise.all(files.slice(0, 1).map(uploads.check));
  await Promise.all([files.slice(0, 1)].map(uploads.readAndDelete));
  assert.deepEqual(calls, [
    ["head", "uploads/a"],
    ["read", "uploads/a", { maxBytes: 65_536 }],
    ["read", "uploads/a", { maxBytes: 100 }],
    ["delete", "uploads/a"],
  ]);
});

test("calls written for 0.1.0 compile, and a signal without its name does not", async () => {
  const store = memoryStore();
  const uploads = createUploads({ ...options, store });
  assert.deepEqual(await Promise.all(["a", "b"].map(store.head)), [null, null]);
  const wrapped: Uploads = { ...uploads, check: (...args) => uploads.check(...args) };
  const file = { key: "uploads/a", type: "text/plain", bytes: 1 };
  // @ts-expect-error
  await assert.rejects(wrapped.check(file, new AbortController().signal), code("not_found"));
});

test("an abort ends the call even if the store ignores the signal", { timeout: 10_000 }, async () => {
  const { store, calls, files } = oldStore();
  const never = () => new Promise<never>(() => {});
  const silent = createUploads({ ...options, store: { ...store, head: never, read: never } });
  const signal = AbortSignal.timeout(20);
  const isTimeout = (error: unknown) => code("unavailable")(error) && (error as UploadError).reason === "TimeoutError";
  // A timeout signal does not keep the process alive.
  const alive = setInterval(() => {}, 1000);
  await Promise.all([
    assert.rejects(silent.check(files[0]!, { signal }), isTimeout),
    assert.rejects(silent.read(files[0]!, { signal }), isTimeout),
    assert.rejects(silent.readAndDelete(files, { signal }), isTimeout),
  ]).finally(() => clearInterval(alive));
  assert.deepEqual(calls, []);
});

test("the reason of an abort never holds its message or another code", async () => {
  const { store, files } = oldStore();
  const uploads = createUploads({ ...options, store });
  for (const [raised, reason] of [[new UploadError("not_found"), "UploadError"], ["secret-bucket", null]]) {
    await assert.rejects(uploads.check(files[0]!, { signal: AbortSignal.abort(raised) }), (error) => {
      assert(error instanceof UploadError);
      assert.deepEqual([error.code, error.reason], ["unavailable", reason]);
      return !inspect(error).includes("secret-bucket");
    });
  }
});

test("readAndDelete deletes nothing if aborted while it reads, and finishes once it deletes", async () => {
  for (const [method, deleted] of [["read", 0], ["delete", 2]] as const) {
    const { store, calls, files } = oldStore();
    const controller = new AbortController();
    const uploads = createUploads({
      ...options,
      store: {
        ...store,
        async read(key, options) {
          if (method === "read" && key === "uploads/b") controller.abort();
          return store.read(key, options);
        },
        async delete(key) {
          if (method === "delete") controller.abort();
          return store.delete(key);
        },
      },
    });
    const result = uploads.readAndDelete(files, { signal: controller.signal });
    if (deleted) assert.deepEqual((await result).undeleted, []);
    else await assert.rejects(result, code("unavailable"));
    assert.equal(calls.filter(([name]) => name === "delete").length, deleted);
  }
});

test("the memory store takes a signal", async () => {
  const store = memoryStore();
  const { signal } = new AbortController();
  assert.equal(await store.head("a", { signal }), null);
  assert.equal(await store.read("a", { maxBytes: 1, signal }), null);
  await assert.rejects(store.head("a", { signal: AbortSignal.abort() }), code("unavailable"));
  await assert.rejects(store.read("a", { maxBytes: 1, signal: AbortSignal.abort() }), code("unavailable"));
});

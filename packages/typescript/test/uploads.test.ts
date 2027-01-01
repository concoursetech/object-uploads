import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import { contentDisposition, createUploads, UploadError, type ObjectStore } from "object-uploads";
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

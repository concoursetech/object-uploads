import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { S3Client } from "@aws-sdk/client-s3";
import type { ObjectStore } from "object-uploads";
import { memoryStore, type Send } from "object-uploads/memory";
import { s3Store } from "object-uploads/s3";
import { conformanceCases, runConformance, runConformanceCase } from "object-uploads/testing";

function clockedStore() {
  let now = 0;
  return {
    store: memoryStore({ now: () => now }),
    sleep: async (seconds: number) => {
      now += seconds * 1000;
    },
  };
}

test("the shipped files match the repository", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  assert.equal(read("../conformance/cases.json"), read("../../../conformance/cases.json"));
  assert.equal(read("../LICENSE"), read("../../../LICENSE"));
});

for (const testCase of conformanceCases) {
  test(`memory: ${testCase.name}`, () => {
    const { store, sleep } = clockedStore();
    return runConformanceCase(testCase, { store, send: store.send, sleep });
  });
}

test("the suite deletes what it stores", async () => {
  const { store, sleep } = clockedStore();
  const keys = new Set<string>();
  const presignPut: ObjectStore["presignPut"] = (key, options) => {
    keys.add(key);
    return store.presignPut(key, options);
  };
  await runConformance({ store: { ...store, presignPut }, send: store.send, sleep });
  assert(keys.size > 30);
  for (const key of keys) assert.equal(await store.head(key), null);
});

test("the suite does not delete keys that it stored nothing at", async () => {
  const { store, sleep } = clockedStore();
  const deleted: string[] = [];
  const remove: ObjectStore["delete"] = async (key) => {
    deleted.push(key);
  };
  const testCase = conformanceCases.find(({ name }) => name === "uploads: a key outside the prefix is not found")!;
  await runConformanceCase(testCase, { store: { ...store, delete: remove }, send: store.send, sleep });
  assert.deepEqual(deleted, []);
});

test("the suite finds stores that break the rules", async () => {
  async function failures(change: (good: ReturnType<typeof memoryStore>) => Partial<ObjectStore & { send: Send }>) {
    const names: string[] = [];
    for (const testCase of conformanceCases) {
      const { store: good, sleep } = clockedStore();
      const { send, ...store } = { ...good, ...change(good) };
      await runConformanceCase(testCase, { store, send, sleep }).catch((error: Error) => {
        assert(error.message.startsWith(testCase.name));
        names.push(testCase.name);
      });
    }
    return names;
  }

  const replaces = await failures((good) => {
    const sent = new Map<string, string>();
    return {
      async presignPut(key, options) {
        const link = await good.presignPut(key, options);
        sent.set(link.url, key);
        return link;
      },
      async send(url, request) {
        const reply = await good.send(url, request);
        if (reply.status !== 412) return reply;
        await good.delete(sent.get(url)!);
        return good.send(url, request);
      },
    };
  });
  assert.deepEqual(replaces, ["store: an upload link cannot replace a stored file"]);

  const wrongSize = await failures((good) => ({
    async read(key, options) {
      const object = await good.read(key, options);
      return object && { ...object, bytes: object.data.length };
    },
  }));
  assert(wrongSize.includes("store: read returns the first bytes and the full size"));

  const dropsEncoding = await failures((good) => ({
    send(url, { headers: { "Content-Encoding": _, ...headers }, ...request }) {
      return good.send(url, { ...request, headers });
    },
  }));
  assert.deepEqual(dropsEncoding, ["store: a file sent with a Content-Encoding is refused"]);

  const keepsFiles = await failures(() => ({ delete: async () => {} }));
  assert(keepsFiles.includes("store: delete removes the file"));
});

const bucket = process.env.OBJECT_UPLOADS_TEST_BUCKET;
const endpoint = process.env.OBJECT_UPLOADS_TEST_ENDPOINT;
for (const testCase of bucket ? conformanceCases : []) {
  test(`bucket: ${testCase.name}`, () => {
    const client = new S3Client(endpoint ? { endpoint, forcePathStyle: true } : {});
    return runConformanceCase(testCase, { store: s3Store({ client, bucket: bucket! }) });
  });
}

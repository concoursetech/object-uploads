import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { UploadError } from "./errors.js";
import type { Send } from "./memory.js";
import type { ObjectStore, UploadLink } from "./store.js";
import { createUploads, type FileType, type Uploads } from "./uploads.js";

export interface ConformanceCase {
  name: string;
  why?: string;
  /** Suffixes of the keys that the steps use. */
  keys?: Record<string, string>;
  /** The case runs once for each entry. */
  each?: Record<string, unknown>[];
  steps: ({ do: string } & Record<string, unknown>)[];
}

type Fields = Record<string, any>;
type FileSpec = { text: string } | { base64: string } | { repeat: string; count: number } | { parts: FileSpec[] };
type StoreMethod = keyof ObjectStore;
interface Fault {
  method: StoreMethod;
  call: number;
  kind: "error" | "short";
}
interface RunOptions {
  store: ObjectStore;
  /** Real HTTP by default. Pass the one of `memoryStore` to test that. */
  send?: Send;
  /** Waits this many seconds. */
  sleep?: (seconds: number) => Promise<void>;
}

const suite: {
  options: { types: FileType[]; maxBytes: number; expiresIn: number };
  files: Record<string, FileSpec>;
  cases: ConformanceCase[];
} = JSON.parse(readFileSync(new URL("../conformance/cases.json", import.meta.url), "utf8"));

/** docs/spec.md and the `format` field of conformance/cases.json explain the cases. */
export const conformanceCases: ConformanceCase[] = suite.cases;

function fileBytes(file: FileSpec): Buffer {
  if ("text" in file) return Buffer.from(file.text);
  if ("base64" in file) return Buffer.from(file.base64, "base64");
  if ("repeat" in file) return Buffer.from(file.repeat.repeat(file.count));
  return Buffer.concat(file.parts.map(fileBytes));
}

const files = Object.fromEntries(Object.entries(suite.files).map(([name, file]) => [name, fileBytes(file)]));

function contentOf({ file, first }: { file: string; first?: number }): Uint8Array {
  const content = files[file];
  if (!content) throw new Error(`The cases have no file ${file}`);
  return new Uint8Array(content.subarray(0, first));
}

const sendHttp: Send = async (url, { method, headers, body }) => {
  const response = await fetch(url, { method, headers, body: body as Uint8Array<ArrayBuffer> | undefined, redirect: "manual" });
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    body: new Uint8Array(await response.arrayBuffer()),
  };
};

const wait = (seconds: number) => new Promise<void>((resolve) => setTimeout(resolve, seconds * 1000));

function withFaults(store: ObjectStore, faults: Fault[], message: string): ObjectStore {
  async function call<T>(method: StoreMethod, run: () => Promise<T>): Promise<T> {
    let kind: Fault["kind"] | undefined;
    for (const fault of [...faults]) {
      if (fault.method !== method || --fault.call > 0) continue;
      faults.splice(faults.indexOf(fault), 1);
      kind = fault.kind;
    }
    if (kind === "error") throw new Error(message);
    const result = await run();
    if (kind !== "short") return result;
    const { data } = result as { data: Uint8Array };
    return { ...result, data: data.subarray(0, -1) };
  }
  return {
    presignPut: (key, options) => call("presignPut", () => store.presignPut(key, options)),
    presignGet: (key, options) => call("presignGet", () => store.presignGet(key, options)),
    head: (key) => call("head", () => store.head(key)),
    read: (key, options) => call("read", () => store.read(key, options)),
    delete: (key) => call("delete", () => store.delete(key)),
  };
}

function expectMatch(actual: unknown, expected: unknown, path: string): void {
  if (expected === null || typeof expected !== "object") {
    if ((actual ?? null) !== expected) {
      throw new Error(`${path} is ${JSON.stringify(actual ?? null)}, not ${JSON.stringify(expected)}`);
    }
    return;
  }
  if (actual === null || typeof actual !== "object") throw new Error(`${path} is missing`);
  if (Array.isArray(expected) && (!Array.isArray(actual) || actual.length !== expected.length)) {
    throw new Error(`${path} is not a list of ${expected.length}`);
  }
  for (const [name, value] of Object.entries(expected)) {
    const field = (actual as Fields)[name];
    if (name !== "data" && name !== "body") expectMatch(field, value, `${path}.${name}`);
    else if (!(field instanceof Uint8Array) || Buffer.compare(field, contentOf(value)) !== 0) {
      throw new Error(`${path}.${name} is not the expected content`);
    }
  }
}

async function runOnce(testCase: ConformanceCase, each: unknown, options: RunOptions): Promise<void> {
  const { store, send = sendHttp, sleep = wait } = options;
  const prefix = `conformance/${randomUUID()}/`;
  const urls: string[] = [];
  const stored = new Set<string>();
  const faults: Fault[] = [];
  const faultyStore = withFaults(store, faults, `Storage failed for ${prefix}`);
  const create = (changes: object = {}): Uploads =>
    createUploads({ ...suite.options, prefix, store: faultyStore, ...changes });
  let uploads = create();

  const saved: Fields = {
    keys: Object.fromEntries(Object.entries(testCase.keys ?? {}).map(([name, suffix]) => [name, prefix + suffix])),
    files: Object.fromEntries(Object.entries(files).map(([name, content]) => [name, { bytes: content.length }])),
    each,
  };

  function resolve(value: unknown): any {
    if (typeof value === "string" && value.startsWith("$")) {
      let found: any = saved;
      for (const name of value.slice(1).split(".")) {
        if (!Object.hasOwn(found, name)) throw new Error(`Nothing is saved as ${value}`);
        found = found[name];
      }
      return resolve(found);
    }
    if (Array.isArray(value)) return value.map(resolve);
    if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return value;
    return Object.fromEntries(Object.entries(value).map(([name, field]) => [name, resolve(field)]));
  }

  async function sendLink({ link, headers = {}, body }: Fields) {
    const { url, method, headers: linkHeaders }: UploadLink | { url: string; method: "GET"; headers: {} } =
      typeof link === "string" ? { url: link, method: "GET", headers: {} } : link;
    const sent = Object.fromEntries(
      Object.entries<string | null>({ ...linkHeaders, ...headers }).filter(([, value]) => value !== null),
    ) as Record<string, string>;
    const reply = await send(url, { method, headers: sent, ...(body && { body: contentOf(body) }) });
    const group = Math.floor(reply.status / 100);
    return {
      outcome: group === 2 ? "ok" : group === 4 ? "refused" : "failed",
      headers: Object.fromEntries(Object.entries(reply.headers).map(([name, value]) => [name.toLowerCase(), value])),
      body: reply.body,
    };
  }

  async function runStep(name: string, { key, ...args }: Fields): Promise<unknown> {
    switch (name) {
      case "store.presignPut": {
        stored.add(key);
        const link = await store.presignPut(key, args as Parameters<ObjectStore["presignPut"]>[1]);
        urls.push(link.url);
        return link;
      }
      case "store.presignGet": {
        const url = await store.presignGet(key, args as Parameters<ObjectStore["presignGet"]>[1]);
        urls.push(url);
        return url;
      }
      case "store.head":
        return store.head(key);
      case "store.read":
        return store.read(key, args as { maxBytes: number });
      case "store.delete":
        return store.delete(key);
      case "uploads.create":
        uploads = create(args.options);
        return;
      case "uploads.requestUpload": {
        const link = await uploads.requestUpload(args as { type: string; bytes: number });
        stored.add(link.key);
        urls.push(link.url);
        return link;
      }
      case "uploads.check":
        return uploads.check({ key, ...args } as Parameters<Uploads["check"]>[0]);
      case "uploads.read":
        return uploads.read({ key, ...args });
      case "uploads.readAndDelete":
        return uploads.readAndDelete(args.files);
      case "uploads.delete":
        return uploads.delete(key);
      case "uploads.downloadLink": {
        const link = await uploads.downloadLink(key, args);
        urls.push(link.url);
        return link;
      }
      case "send":
        return sendLink(args);
      case "fault":
        faults.push(args as Fault);
        return;
      case "wait":
        return sleep(args.seconds);
      case "differ": {
        const { values } = args;
        if (values.some((value: unknown, i: number) => values.slice(i + 1).some((other: unknown) => isDeepStrictEqual(value, other)))) {
          throw new Error("Two values are equal");
        }
        return;
      }
      default:
        throw new Error("The step is not known");
    }
  }

  async function runSteps(): Promise<void> {
    for (const [index, step] of testCase.steps.entries()) {
      const { do: name, save, ...fields } = step;
      const { expect: expected, error: code, ...args } = resolve(fields) as Fields;
      try {
        let result: unknown;
        let raised: unknown;
        try {
          result = await runStep(name, args);
        } catch (error) {
          if (error instanceof UploadError) checkError(error);
          if (code === undefined) throw error;
          raised = error;
        }
        if (code !== undefined) {
          if (!(raised instanceof UploadError)) throw new Error(`It did not raise an UploadError ${code}`, { cause: raised });
          expectMatch(raised.code, code, "code");
        }
        if (expected !== undefined) expectMatch(raised ?? result, expected, raised ? "error" : "result");
        if (save !== undefined) saved[save as string] = result;
      } catch (error) {
        const reason = error instanceof UploadError && error.reason ? ` (${error.reason})` : "";
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`${testCase.name}: step ${index + 1}, ${name}: ${message}${reason}`, { cause: error });
      }
    }
  }

  function checkError(error: UploadError): void {
    const text = `${error} ${error.message}`;
    if ([prefix, ...urls].some((secret) => text.includes(secret))) throw new Error("The error names a key or a link");
    if (error.cause !== undefined) throw new Error("The error carries another error");
  }

  // Only a key that had an upload link can hold a file. The other keys in a case may belong to someone else.
  const cleanUp = () => Promise.all([...stored].map((key) => store.delete(key)));

  try {
    await runSteps();
  } catch (error) {
    await cleanUp().catch(() => {});
    throw error;
  }
  await cleanUp();
}

export async function runConformanceCase(testCase: ConformanceCase, options: RunOptions): Promise<void> {
  for (const each of testCase.each ?? [{}]) await runOnce(testCase, each, options);
}

/** Runs the cases one after another and stops at the first that fails. */
export async function runConformance(options: RunOptions): Promise<void> {
  for (const testCase of conformanceCases) await runConformanceCase(testCase, options);
}

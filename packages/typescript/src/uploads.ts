import { randomUUID } from "node:crypto";
import { contentMatches, isFileType, type FileType } from "./content.js";
import { callStore, throwIfAborted, UploadError } from "./errors.js";
import type { CallOptions, ObjectInfo, ObjectStart, ObjectStore, UploadLink } from "./store.js";

export type { FileType };

export interface FileRef {
  key: string;
  type?: string;
  bytes?: number;
}

export interface CheckedFile {
  key: string;
  type: FileType;
  bytes: number;
}

export interface UploadedFile extends CheckedFile {
  data: Uint8Array;
}

export interface Uploads {
  /** Makes a link that stores one new file of this type and size. */
  requestUpload(file: {
    type: string;
    bytes: number;
  }): Promise<UploadLink & { id: string; key: string; expiresAt: Date }>;
  /** Checks a stored file by its size, type and first 65,536 bytes. An abort ends it with the code `unavailable`. */
  check(file: Required<FileRef>, options?: CallOptions): Promise<CheckedFile>;
  /** Reads a stored file and checks all of it. An abort ends it with the code `unavailable`. */
  read(file: FileRef, options?: CallOptions): Promise<UploadedFile>;
  /**
   * Reads every file, then deletes them. If it throws, it deleted nothing.
   * An abort ends it with the code `unavailable`, unless it has begun to delete.
   */
  readAndDelete(
    files: readonly FileRef[],
    options?: CallOptions,
  ): Promise<{ files: UploadedFile[]; undeleted: string[] }>;
  /** Succeeds when there is no such file. */
  delete(key: string): Promise<void>;
  /** Does not look for the file. The link downloads it and never opens it in the page. */
  downloadLink(key: string, options?: { filename?: string }): Promise<{ url: string; expiresAt: Date }>;
}

const CHECKED_BYTES = 65_536;

function signalOf(options: CallOptions | undefined): AbortSignal | undefined {
  const signal = options?.signal ?? undefined;
  if (signal !== undefined && typeof signal.addEventListener !== "function") throw new UploadError("invalid_request");
  return signal;
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;

function isKey(key: string, prefix: string): boolean {
  return (
    key.startsWith(prefix) &&
    key.length > prefix.length &&
    key.isWellFormed() &&
    Buffer.byteLength(key) <= 1024 &&
    !/[\u0000-\u001f\u007f]/.test(key) &&
    !key.split("/").some((part) => part === "" || part === "." || part === "..")
  );
}

export function createUploads(options: {
  store: ObjectStore;
  types: readonly FileType[];
  /** The largest file allowed. */
  maxBytes: number;
  /** Ends in `/`. The default is `uploads/`. */
  prefix?: string;
  /** How long links work, in seconds: 1 to 3600, 300 by default. */
  expiresIn?: number;
}): Uploads {
  const { store, maxBytes } = options;
  const prefix = options.prefix ?? "uploads/";
  const expiresIn = options.expiresIn ?? 300;
  const types = Array.isArray(options.types) ? [...options.types] : [];
  if (
    types.length === 0 ||
    !types.every(isFileType) ||
    !isCount(maxBytes) ||
    !isCount(expiresIn) ||
    expiresIn > 3600 ||
    typeof prefix !== "string" ||
    !prefix.endsWith("/") ||
    !isKey(prefix + randomUUID(), prefix)
  ) {
    throw new UploadError("invalid_options");
  }

  function checkKey(key: unknown): asserts key is string {
    if (typeof key !== "string") throw new UploadError("invalid_request");
    if (!isKey(key, prefix)) throw new UploadError("not_found");
  }

  function checkType(type: unknown): asserts type is FileType {
    if (typeof type !== "string") throw new UploadError("invalid_request");
    if (!(types as string[]).includes(type)) throw new UploadError("type_not_allowed", { types });
  }

  function checkBytes(bytes: unknown): asserts bytes is number {
    if (!isCount(bytes)) throw new UploadError("invalid_request");
    if (bytes > maxBytes) throw new UploadError("too_large", { maxBytes });
  }

  function checkStored(stored: ObjectInfo, file: FileRef): FileType {
    const storedBytes = stored.bytes;
    if (storedBytes === 0 || storedBytes !== (file.bytes ?? storedBytes)) {
      throw new UploadError("size_mismatch", { storedBytes });
    }
    if (storedBytes > maxBytes) throw new UploadError("too_large", { maxBytes, storedBytes });
    if (stored.type !== (file.type ?? stored.type)) throw new UploadError("type_mismatch");
    if (!(types as (string | null)[]).includes(stored.type)) throw new UploadError("type_not_allowed", { types });
    return stored.type as FileType;
  }

  async function readStored(file: FileRef, limit: number, signal: AbortSignal | undefined): Promise<UploadedFile> {
    const stored: ObjectStart | null = await callStore(
      () => store.read(file.key, { maxBytes: limit, ...(signal && { signal }) }),
      signal,
    );
    if (!stored) throw new UploadError("not_found");
    if (stored.data.length !== Math.min(limit, stored.bytes)) throw new UploadError("unavailable");
    const type = checkStored(stored, file);
    if (!contentMatches(type, stored.data)) throw new UploadError("type_mismatch");
    return { key: file.key, type, bytes: stored.bytes, data: stored.data };
  }

  async function read(file: FileRef, options?: CallOptions): Promise<UploadedFile> {
    const { key, type, bytes } = file ?? {};
    checkKey(key);
    if (type !== undefined && type !== null) checkType(type);
    if (bytes !== undefined && bytes !== null) checkBytes(bytes);
    return readStored({ key, type, bytes }, maxBytes, signalOf(options));
  }

  // Taken before signing, and in whole seconds as in a signature, so a link never ends sooner than this.
  const expiry = () => new Date((Math.floor(Date.now() / 1000) + expiresIn) * 1000);

  return {
    async requestUpload(file) {
      const { type, bytes } = file ?? {};
      checkType(type);
      checkBytes(bytes);
      const id = randomUUID();
      const key = prefix + id;
      const expiresAt = expiry();
      const { url, method, headers } = await callStore(() => store.presignPut(key, { type, bytes, expiresIn }));
      return { url, method, headers, id, key, expiresAt };
    },

    async check(file, options) {
      const { key, type, bytes } = file ?? {};
      checkKey(key);
      checkType(type);
      checkBytes(bytes);
      const signal = signalOf(options);
      const stored = await callStore(() => (signal ? store.head(key, { signal }) : store.head(key)), signal);
      if (!stored) throw new UploadError("not_found");
      checkStored(stored, { key, type, bytes });
      const checked = await readStored({ key, type, bytes }, CHECKED_BYTES, signal);
      return { key, type: checked.type, bytes: checked.bytes };
    },

    read,

    async readAndDelete(refs, options) {
      if (!Array.isArray(refs)) throw new UploadError("invalid_request");
      const signal = signalOf(options);
      const files: UploadedFile[] = [];
      for (const ref of [...refs]) files.push(await read(ref, { signal }));
      throwIfAborted(signal);
      const undeleted: string[] = [];
      for (const { key } of files) {
        try {
          await store.delete(key);
        } catch {
          undeleted.push(key);
        }
      }
      return { files, undeleted };
    },

    async delete(key) {
      checkKey(key);
      await callStore(() => store.delete(key));
    },

    async downloadLink(key, options) {
      checkKey(key);
      const filename: unknown = options?.filename ?? undefined;
      if (filename !== undefined) {
        if (typeof filename !== "string") throw new UploadError("invalid_request");
        const length = [...filename].length;
        if (length < 1 || length > 255) throw new UploadError("invalid_request");
      }
      const expiresAt = expiry();
      const url = await callStore(() =>
        store.presignGet(key, filename === undefined ? { expiresIn } : { expiresIn, filename }),
      );
      return { url, expiresAt };
    },
  };
}

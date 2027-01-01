export interface UploadLink {
  url: string;
  method: "PUT";
  headers: Record<string, string>;
}

export interface ObjectInfo {
  type: string | null;
  /** The size of the whole object. */
  bytes: number;
}

export interface ObjectStart extends ObjectInfo {
  /** The first bytes of the object. */
  data: Uint8Array;
}

// `Object` lets `keys.map(store.head)` compile, and `aborted` refuses a signal passed without `{ signal }`.
export type CallOptions = { signal?: AbortSignal; aborted?: never } & Object;

/** Where the files are kept. docs/spec.md lists the rules each method must follow. */
export interface ObjectStore {
  presignPut(key: string, options: { type: string; bytes: number; expiresIn: number }): Promise<UploadLink>;
  presignGet(key: string, options: { expiresIn: number; filename?: string }): Promise<string>;
  head(key: string, options?: CallOptions): Promise<ObjectInfo | null>;
  read(key: string, options: { maxBytes: number; signal?: AbortSignal }): Promise<ObjectStart | null>;
  delete(key: string): Promise<void>;
}

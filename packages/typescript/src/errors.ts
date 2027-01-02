const messages = {
  invalid_options: "The upload options are not valid, or the storage client does not sign safe upload links.",
  invalid_request: "The request is missing a value or has one that is not valid.",
  type_not_allowed: "The file type is not allowed.",
  too_large: "The file is too large.",
  not_found: "The file was not found.",
  size_mismatch: "The stored file does not have the expected size.",
  type_mismatch: "The stored file is not of the expected type.",
  unavailable: "File storage is not available.",
};

export type UploadErrorCode = keyof typeof messages;

const isWhole = (value: unknown, least: number, most: number): value is number =>
  Number.isSafeInteger(value) && (value as number) >= least && (value as number) <= most;

/** `message` never holds a bucket, key or link. `reason` is for logs. */
export class UploadError extends Error {
  readonly code: UploadErrorCode;
  /** With the code `unavailable`: the error code of the storage service, or the class name of the error. */
  readonly reason: string | null;
  /**
   * With the code `unavailable`: the HTTP status of the storage service's reply, if there was one. It is not named
   * `status`, as Express, Koa and Fastify would answer the client with it.
   */
  readonly storageStatus: number | null;
  /** With the codes `size_mismatch` and `too_large`: the size of the stored file, if that is what was refused. */
  readonly storedBytes: number | null;

  constructor(
    code: UploadErrorCode,
    details: {
      reason?: unknown;
      storageStatus?: number;
      maxBytes?: number;
      storedBytes?: number;
      types?: readonly string[];
    } = {},
  ) {
    let message = messages[code];
    if (details.maxBytes !== undefined) message += ` The limit is ${details.maxBytes} bytes.`;
    if (details.types !== undefined) message += ` Allowed types: ${details.types.join(", ")}.`;
    super(message);
    this.name = "UploadError";
    this.code = code;
    const { reason, storageStatus, storedBytes } = details;
    this.reason =
      code === "unavailable" && typeof reason === "string" && /^[A-Za-z0-9_.]{1,64}$/.test(reason) ? reason : null;
    this.storageStatus = code === "unavailable" && isWhole(storageStatus, 100, 599) ? storageStatus : null;
    this.storedBytes =
      (code === "size_mismatch" || code === "too_large") && isWhole(storedBytes, 0, Infinity) ? storedBytes : null;
  }
}

/**
 * A network error of Node.js has its cause in `code`, such as ECONNREFUSED. It is a plain `Error`, or an
 * `AggregateError` when Node.js tried more than one address.
 */
const reasonOf = (error: Error & { code?: unknown }) =>
  ["Error", "AggregateError"].includes(error.name) && typeof error.code === "string" ? error.code : error.name;

/** The original error can name the bucket, so the new one does not carry it. */
const unavailable = (error: unknown, storageStatus?: number) =>
  new UploadError("unavailable", { reason: error instanceof Error ? reasonOf(error) : null, storageStatus });

/** The HTTP status in an error or a reply of the AWS SDK. */
export const statusOf = (value: unknown): number | undefined =>
  (value as { $metadata?: { httpStatusCode?: number } } | null | undefined)?.$metadata?.httpStatusCode;

/** Fetch repeats a header that it refuses to send, such as a token with a line break in it. */
const withoutHeader = (text: string) => text.replace(/"[^"]*" is an invalid header value/g, "invalid header value");

/**
 * What may go to a log. S3 repeats the request in some errors, with its signature and session token, and the AWS SDK
 * puts every field of the reply on the error. So this copies the fields that are safe and leaves out the rest.
 */
export function forLog(error: unknown, depth = 3): Error {
  if (!(error instanceof Error)) return new Error(`The storage client raised a value of type ${typeof error}.`);
  const { name, message, stack, cause, code, errors, $metadata } = error as Error & Record<string, unknown>;
  // Node.js leaves the message empty when it tried more than one address, and has one error for each.
  const text = message || (Array.isArray(errors) ? errors.map((each) => each?.message).join("; ") : "");
  const copy = new Error(withoutHeader(text), cause instanceof Error && depth > 0 ? { cause: forLog(cause, depth - 1) } : undefined);
  copy.name = name;
  copy.stack = withoutHeader(stack ?? "");
  return Object.assign(copy, code !== undefined && { code }, $metadata !== undefined && { $metadata });
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw unavailable(signal.reason);
}

/** Runs a call to a store. An abort ends the wait, also when the store ignores the signal. */
export async function callStore<T>(call: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  throwIfAborted(signal);
  let stop = () => {};
  try {
    return await new Promise<T>((resolve, reject) => {
      stop = () => reject(unavailable(signal?.reason));
      signal?.addEventListener("abort", stop, { once: true });
      Promise.resolve(call()).then(resolve, reject);
    });
  } catch (error) {
    throw error instanceof UploadError ? error : unavailable(error, statusOf(error));
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

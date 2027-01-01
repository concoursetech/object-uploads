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

/** `message` never holds a bucket, key or link. `reason` is for logs. */
export class UploadError extends Error {
  readonly code: UploadErrorCode;
  /** With the code `unavailable`: the error code of the storage service, or the class name of the error. */
  readonly reason: string | null;

  constructor(
    code: UploadErrorCode,
    details: { reason?: unknown; maxBytes?: number; types?: readonly string[] } = {},
  ) {
    let message = messages[code];
    if (details.maxBytes !== undefined) message += ` The limit is ${details.maxBytes} bytes.`;
    if (details.types !== undefined) message += ` Allowed types: ${details.types.join(", ")}.`;
    super(message);
    this.name = "UploadError";
    this.code = code;
    const { reason } = details;
    this.reason =
      code === "unavailable" && typeof reason === "string" && /^[A-Za-z0-9_.]{1,64}$/.test(reason) ? reason : null;
  }
}

/** The original error can name the bucket, so the new one does not carry it. */
const unavailable = (error: unknown) =>
  new UploadError("unavailable", { reason: error instanceof Error ? error.name : null });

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
    throw error instanceof UploadError ? error : unavailable(error);
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

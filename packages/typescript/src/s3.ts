import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type GetObjectCommandOutput,
  type S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { contentDisposition } from "./content-disposition.js";
import { callStore, forLog, statusOf, UploadError } from "./errors.js";
import type { ObjectStart, ObjectStore } from "./store.js";

const SIGNED_HEADERS = ["content-length", "content-type", "host", "if-none-match"];

/** Gives null when there is no such object. */
async function orNull<T>(call: () => Promise<T>): Promise<T | null> {
  try {
    return await call();
  } catch (error) {
    if (statusOf(error) === 404 && (error as Error).name !== "NoSuchBucket") return null;
    throw error;
  }
}

function checkUploadLink(url: string): void {
  const params = new Map([...new URL(url).searchParams].map(([name, value]) => [name.toLowerCase(), value]));
  const signed = params.get("x-amz-signedheaders")?.split(";") ?? [];
  const hasChecksum = [...params.keys()].some(
    (name) => name.startsWith("x-amz-checksum-") || name === "x-amz-sdk-checksum-algorithm",
  );
  if (hasChecksum || !SIGNED_HEADERS.every((name) => signed.includes(name))) throw new UploadError("invalid_options");
}

function sizeOf(output: GetObjectCommandOutput): number | undefined {
  if (output.ContentRange === undefined && output.$metadata.httpStatusCode !== 206) return output.ContentLength;
  const size = /^bytes 0-\d+\/(\d+)$/.exec(output.ContentRange ?? "")?.[1];
  return size === undefined ? undefined : Number(size);
}

async function readStart(
  output: GetObjectCommandOutput,
  maxBytes: number,
  signal: AbortSignal | undefined,
): Promise<ObjectStart> {
  const body = output.Body as AsyncIterable<Uint8Array> & { destroy?: () => void };
  const bytes = sizeOf(output);
  if (output.ContentEncoding || bytes === undefined) {
    body.destroy?.();
    throw new UploadError(output.ContentEncoding ? "type_mismatch" : "unavailable", {
      storageStatus: statusOf(output),
    });
  }
  const wanted = Math.min(maxBytes, bytes);
  const data = new Uint8Array(wanted);
  let length = 0;
  // The signal given to the SDK covers the request, and not always the body.
  const stop = () => body.destroy?.();
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  try {
    for await (const chunk of body) {
      data.set(chunk.subarray(0, wanted - length), length);
      length = Math.min(wanted, length + chunk.length);
      // Leaving the loop closes the connection, so a reply of the right length is read to its end instead.
      if (length === wanted && output.ContentLength !== wanted) break;
    }
  } finally {
    signal?.removeEventListener("abort", stop);
  }
  if (length < wanted) throw new UploadError("unavailable", { storageStatus: statusOf(output) });
  return { type: output.ContentType ?? null, bytes, data };
}

/** Set timeouts and retries on `client`. */
export function s3Store({
  client,
  bucket,
  logger,
}: {
  client: S3Client;
  bucket: string;
  /**
   * Gets a warning each time storage fails. `err` is a copy of the original error, which an `UploadError` does not
   * carry, without the fields that can hold a signature or token. Its message is as the client wrote it, and can name
   * the bucket and key. Takes `console`, pino and the logger of Fastify. By default nothing is logged.
   */
  logger?: { warn(details: { err: unknown; operation: keyof ObjectStore }, message: string): void };
}): ObjectStore {
  const callS3 = <T>(operation: keyof ObjectStore, call: () => Promise<T>, signal?: AbortSignal): Promise<T> =>
    callStore(async () => {
      try {
        return await call();
      } catch (error) {
        // After an abort the app knows why the call stopped.
        if (!(error instanceof UploadError) && !signal?.aborted) {
          try {
            logger?.warn({ err: forLog(error), operation }, "File storage failed");
          } catch {
            // The app gets the error from storage, also when its logger fails.
          }
        }
        throw error;
      }
    }, signal);

  // By default the SDK puts the checksum of an empty body in the link, and storage then refuses the file.
  const uploadSigner: S3Client = Object.create(client, {
    config: { value: { ...client.config, requestChecksumCalculation: async () => "WHEN_REQUIRED" } },
  });

  return {
    presignPut: (key, { type, bytes, expiresIn }) =>
      callS3("presignPut", async () => {
        const url = await getSignedUrl(
          uploadSigner,
          new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            ContentType: type,
            ContentLength: bytes,
            IfNoneMatch: "*",
          }),
          { expiresIn, signableHeaders: new Set(SIGNED_HEADERS) },
        );
        checkUploadLink(url);
        return { url, method: "PUT", headers: { "Content-Type": type, "If-None-Match": "*" } };
      }),

    presignGet: (key, { expiresIn, filename }) =>
      callS3("presignGet", () =>
        getSignedUrl(
          client,
          new GetObjectCommand({
            Bucket: bucket,
            Key: key,
            ResponseContentDisposition: contentDisposition(filename),
          }),
          { expiresIn },
        ),
      ),

    async head(key, options) {
      const signal = options?.signal;
      const output = await callS3(
        "head",
        () => orNull(() => client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: signal })),
        signal,
      );
      if (!output) return null;
      if (output.ContentEncoding) throw new UploadError("type_mismatch");
      if (output.ContentLength === undefined) throw new UploadError("unavailable", { storageStatus: statusOf(output) });
      return { type: output.ContentType ?? null, bytes: output.ContentLength };
    },

    read: (key, { maxBytes, signal }) =>
      callS3(
        "read",
        async () => {
          try {
            const output = await orNull(() =>
              client.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=0-${maxBytes - 1}` }), {
                abortSignal: signal,
              }),
            );
            return output && (await readStart(output, maxBytes, signal));
          } catch (error) {
            if (statusOf(error) === 416) return { type: null, bytes: 0, data: new Uint8Array() };
            throw error;
          }
        },
        signal,
      ),

    async delete(key) {
      await callS3("delete", () => orNull(() => client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))));
    },
  };
}

# object-uploads

A browser or program uploads a file straight to object storage with a signed link. The server then checks the file and uses it.

Node 22 or later, ESM only. For Amazon S3, and services that support its API and `If-None-Match`:

```sh
npm install object-uploads @aws-sdk/client-s3 @aws-sdk/s3-request-presigner
```

```ts
import { S3Client } from "@aws-sdk/client-s3";
import { createUploads } from "object-uploads";
import { s3Store } from "object-uploads/s3";

const uploads = createUploads({
  store: s3Store({ client: new S3Client(), bucket: "my-bucket" }),
  types: ["image/png", "application/pdf"],
  maxBytes: 10_000_000,
});

// Server: make a link for one file, and give url, method and headers to the sender.
const upload = await uploads.requestUpload({ type: "image/png", bytes: 48_213 });

// Sender: the HTTP client sets Content-Length itself.
await fetch(upload.url, { method: upload.method, headers: upload.headers, body: file });

// Server: check the stored file.
await uploads.check({ key: upload.key, type: "image/png", bytes: 48_213 });
```

`read` returns a file, `readAndDelete` returns several and removes them, and `downloadLink` makes a link that downloads one.

`check`, `read` and `readAndDelete` take a `signal`, which stops the call at your own deadline with the code `unavailable`. `readAndDelete` then deletes nothing, unless it had already begun to delete: in that case it finishes.

```ts
await uploads.check(file, { signal: AbortSignal.timeout(5_000) });
```

Every error is an `UploadError` with a `code`. With the code `unavailable`, `reason` and `storageStatus` have the error code and HTTP status of the storage service, for logs. With `size_mismatch` and `too_large`, `storedBytes` is the size of the stored file that was refused.

An `UploadError` does not carry the original error, which can name the bucket. To log it, pass a `logger` to `s3Store`, such as `console`, pino or Fastify's `app.log`. It gets a warning with a copy of that error each time storage fails, without the fields that can hold a signature or token. Its message is as the client wrote it, so treat the log as private.

- A link is a password until it expires. Do not log it.
- The app decides who may upload, read or delete. Do not act on a key from a client unless you know that it is that client's.
- A passed check is not proof that a file is valid or safe.
- The package sets no timeouts and does not retry. Set both on the client.
- For uploads from a browser, the bucket's CORS rules must allow the app's origin, `PUT`, and the headers `content-type` and `if-none-match`.
- Grant `s3:PutObject`, `s3:GetObject` and `s3:DeleteObject` on the objects and `s3:ListBucket` on the bucket. Without the last one, a missing file is `unavailable` and not `not_found`.

`object-uploads/memory` has a store for tests. `object-uploads/testing` has cases that test a store you write:

```ts
import { runConformance } from "object-uploads/testing";

await runConformance({ store: myStore });
```

Changes in each version are in the [changelog](https://github.com/concoursetech/object-uploads/blob/main/CHANGELOG.md).

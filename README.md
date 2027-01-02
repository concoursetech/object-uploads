# object-uploads

Signed uploads to object storage, for TypeScript and Python. A browser or program sends a file straight to storage with a signed link. Your server then checks the stored file and uses it.

There are two packages with the same behaviour:

| | TypeScript | Python |
| --- | --- | --- |
| Source | [`packages/typescript`](packages/typescript) | [`packages/python`](packages/python) |
| Needs | Node 22 or later, ESM | Python 3.12 or later |
| For S3 | `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner`, `^3.729.0` | the `s3` extra, boto3 `>=1.35.2` |

```sh
npm install object-uploads @aws-sdk/client-s3 @aws-sdk/s3-request-presigner
pip install "object-uploads[s3]"
```

[docs/spec.md](docs/spec.md) has every interface and rule. Both packages pass the same [conformance cases](conformance/cases.json). They have the same version and one [changelog](CHANGELOG.md).

## TypeScript

```ts
import { S3Client } from "@aws-sdk/client-s3";
import { createUploads } from "object-uploads";
import { s3Store } from "object-uploads/s3";

const uploads = createUploads({
  store: s3Store({ client: new S3Client({}), bucket: "my-bucket" }),
  types: ["image/png", "image/jpeg"],
  maxBytes: 5_000_000,
});

// 1. On the server: make a link for the type and size the client says it has.
const link = await uploads.requestUpload({ type: "image/png", bytes: 48_213 });

// 2. In the client: send the file.
const response = await fetch(link.url, { method: link.method, headers: link.headers, body: file });

// 3. On the server: read and check the stored file.
const { data, type } = await uploads.read({ key: link.key, type: "image/png", bytes: 48_213 });
```

## Python

```python
import boto3
from botocore.config import Config
from object_uploads import create_uploads
from object_uploads.s3 import s3_store

client = boto3.client("s3", config=Config(signature_version="s3v4"))
uploads = create_uploads(
    store=s3_store(client=client, bucket="my-bucket"),
    types=["image/png", "image/jpeg"],
    max_bytes=5_000_000,
)

link = uploads.request_upload(type="image/png", bytes=48_213)
# The client sends the file to link.url with link.method and link.headers.
file = uploads.read(link.key, type="image/png", bytes=48_213)
```

`signature_version="s3v4"` is required. With boto3's default, links do not enforce the rules, and `request_upload` raises `invalid_options`.

The other methods, by their TypeScript names:

- `check` looks at the size, the type and the first 65,536 bytes, without reading the whole file.
- `readAndDelete` reads several files, then deletes them.
- `delete` removes a file.
- `downloadLink` makes a signed link that always downloads.

In TypeScript, `check`, `read` and `readAndDelete` take a `signal`, which stops the call at your own deadline with the code `unavailable`:

```ts
await uploads.check(file, { signal: AbortSignal.timeout(5_000) });
```

Python has no equivalent, because boto3 cannot cancel a call. Set timeouts on the client instead.

Every error is an `UploadError` with a `code`. With `unavailable`, `reason` and `storageStatus` have the error code and HTTP status of the storage service, for logs. With `size_mismatch` and `too_large`, `storedBytes` is the size of the stored file that was refused. The spec lists the [codes and the usual HTTP answers](docs/spec.md#errors).

### Logs

The original error from storage can name the bucket and the key, so an `UploadError` does not carry it. The S3 store sends it to your log instead, as a warning, each time storage fails:

```ts
const store = s3Store({ client, bucket: "my-bucket", logger: console }); // or pino, or Fastify's app.log
```

```python
import logging

logging.basicConfig()  # the S3 store uses Python's own logging, under the name "object_uploads"
```

A missing file is not a failure, and is not logged. The package leaves out the fields that can hold a signature or a session token. The message itself is as the storage client or your credential provider wrote it, so treat the log as private. In TypeScript nothing is logged without a `logger`. In Python, turn it off with `logging.getLogger("object_uploads").setLevel(logging.ERROR)`.

## What the link enforces

An upload link stores one file at one new key. Storage refuses the upload if:

- the `Content-Type` is not the one you signed
- the length is not the one you signed
- a file is already stored at the key
- the link has expired (after 300 seconds unless you set `expiresIn`)

The link does not look at the content. `check` and `read` do that, by comparing the first bytes with the type. A match is not proof that a file is valid or safe.

Storage must act on `If-None-Match: *`. On a service that ignores it, anyone with the link can replace the file until the link expires, also after `check`. Do not use such a service.

The link does not cover other headers. `check` and `read` refuse a file that was sent with a `Content-Encoding`, with the code `type_mismatch`, because a download would decode it into other content. Headers such as `Cache-Control` are not checked.

## What your app must do

- Decide who may upload, read and delete.
- Keep a record of each key and whose it is. Do not act on a key from a client unless you know it is that client's.
- Call `check` or `read` before you use a file or give out a link to download it.
- Keep links out of logs. A link works like a password until it expires.
- Clean up files that were never used. A bucket lifecycle rule can do this.
- Set timeouts and retries on the storage client.
- Limit how many files you read at once. `read` holds the whole file in memory.
- For uploads from a browser, set the bucket's CORS rules to allow your origin, `PUT`, and the headers `content-type` and `if-none-match`.
- Grant `s3:PutObject`, `s3:GetObject` and `s3:DeleteObject` on the objects, and `s3:ListBucket` on the bucket. Without `s3:ListBucket`, S3 answers 403 for a missing file, and you get `unavailable` in place of `not_found`.

## Writing your own store

A store is any object with the five methods of `ObjectStore`: `presignPut`, `presignGet`, `head`, `read` and `delete`. In Python the names are `presign_put` and `presign_get`. Follow the [rules of an ObjectStore](docs/spec.md#rules-of-an-objectstore), and use `contentDisposition` for the download header.

Then run the conformance cases against it. They send real HTTP requests to the links, and delete what they store.

```ts
import { runConformance } from "object-uploads/testing";

await runConformance({ store: myStore });
```

```python
from object_uploads.testing import run_conformance

run_conformance(store=my_store)
```

For the tests of your app, `memoryStore()` from `object-uploads/memory` (`memory_store()` from `object_uploads.memory`) keeps files in memory. Its links work only with its own `send`.

## Limits

- File types: JPEG, PNG, GIF, WebP, PDF, plain text, CSV, DOCX and XLSX.
- DOCX and XLSX are only checked to be ZIP files, so one can pass as the other.
- Links last 1 to 3,600 seconds. A link signed with temporary credentials ends when they do.
- Empty files are refused.
- `delete` does not cancel an upload link. Until the link expires, it can store a file at that key again. The link can work a little longer than `expiresAt`, so clean up well after it.
- There are no multipart uploads, file lists, malware scans, picture changes, HTTP routes or browser code.

## License

[MIT](LICENSE)

# object-uploads specification

A browser or program uploads a file straight to object storage with a signed link. The server then checks the file and uses it.

Two packages follow this document: `packages/typescript` (npm `object-uploads`, ESM, Node 22 or later) and `packages/python` (PyPI `object-uploads`, import `object_uploads`, Python 3.12 or later, typed, sync). [`conformance/cases.json`](../conformance/cases.json) tests both.

## Interfaces

TypeScript. `.` exports everything here except the lines marked with another subpath.

```ts
type FileType = "image/jpeg" | "image/png" | "image/gif" | "image/webp" | "application/pdf" | "text/plain" | "text/csv"
  | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

interface UploadLink { url: string; method: "PUT"; headers: Record<string, string> }
interface ObjectInfo { type: string | null; bytes: number }          // bytes: size of the whole object
interface ObjectStart extends ObjectInfo { data: Uint8Array }        // data: its first bytes

interface ObjectStore {
  presignPut(key: string, options: { type: string; bytes: number; expiresIn: number }): Promise<UploadLink>;
  presignGet(key: string, options: { expiresIn: number; filename?: string }): Promise<string>;
  head(key: string, options?: { signal?: AbortSignal }): Promise<ObjectInfo | null>;
  read(key: string, options: { maxBytes: number; signal?: AbortSignal }): Promise<ObjectStart | null>;
  delete(key: string): Promise<void>;
}

function createUploads(options: {
  store: ObjectStore; types: readonly FileType[]; maxBytes: number;
  prefix?: string;      // default "uploads/"
  expiresIn?: number;   // seconds, 1 to 3600, default 300; for upload and download links
}): Uploads;

interface FileRef { key: string; type?: string; bytes?: number }
interface CheckedFile { key: string; type: FileType; bytes: number }
interface UploadedFile extends CheckedFile { data: Uint8Array }

interface Uploads {
  requestUpload(file: { type: string; bytes: number }): Promise<UploadLink & { id: string; key: string; expiresAt: Date }>;
  check(file: Required<FileRef>, options?: { signal?: AbortSignal }): Promise<CheckedFile>;
  read(file: FileRef, options?: { signal?: AbortSignal }): Promise<UploadedFile>;
  readAndDelete(files: readonly FileRef[], options?: { signal?: AbortSignal }): Promise<{ files: UploadedFile[]; undeleted: string[] }>;
  delete(key: string): Promise<void>;
  downloadLink(key: string, options?: { filename?: string }): Promise<{ url: string; expiresAt: Date }>;
}

class UploadError extends Error {
  readonly code: UploadErrorCode; readonly reason: string | null;
  readonly storageStatus: number | null; readonly storedBytes: number | null;
  constructor(code: UploadErrorCode, details?: {                     // for people who write a store
    reason?: unknown; storageStatus?: number; maxBytes?: number; storedBytes?: number; types?: readonly string[];
  });
}
function contentDisposition(filename?: string): string;              // for people who write a store

function s3Store(options: {                                           // object-uploads/s3
  client: S3Client; bucket: string;
  logger?: { warn(details: { err: unknown; operation: keyof ObjectStore }, message: string): void }; // default: none
}): ObjectStore;
function memoryStore(options?: { now?: () => number }): ObjectStore & { send: Send }; // object-uploads/memory; now in ms
type Send = (url: string, request: { method: string; headers: Record<string, string>; body?: Uint8Array })
  => Promise<{ status: number; headers: Record<string, string>; body: Uint8Array }>;
// object-uploads/testing; send defaults to real HTTP, sleep (seconds) to a real wait
const conformanceCases: ConformanceCase[];
function runConformanceCase(testCase: ConformanceCase, options: { store: ObjectStore; send?: Send; sleep?: (seconds: number) => Promise<void> }): Promise<void>;
// runs the cases in order and stops at the first that fails
function runConformance(options: { store: ObjectStore; send?: Send; sleep?: (seconds: number) => Promise<void> }): Promise<void>;
```

Python has the same names in snake case. `ObjectStore` is a `Protocol`, results are frozen dataclasses, `data` is `bytes`, and options are keyword only.

```python
class ObjectStore(Protocol):
    def presign_put(self, key: str, *, type: str, bytes: int, expires_in: int) -> UploadLink: ...
    def presign_get(self, key: str, *, expires_in: int, filename: str | None = None) -> str: ...
    def head(self, key: str) -> ObjectInfo | None: ...
    def read(self, key: str, *, max_bytes: int) -> ObjectStart | None: ...
    def delete(self, key: str) -> None: ...

def create_uploads(*, store: ObjectStore, types: Sequence[str], max_bytes: int, prefix: str = "uploads/", expires_in: int = 300) -> Uploads: ...

class Uploads:
    def request_upload(self, *, type: str, bytes: int) -> RequestedUpload: ...   # url, method, headers, id, key, expires_at (UTC)
    def check(self, key: str, *, type: str, bytes: int) -> CheckedFile: ...
    def read(self, key: str, *, type: str | None = None, bytes: int | None = None) -> UploadedFile: ...
    def read_and_delete(self, files: Sequence[FileRef]) -> ReadAndDeleted: ...   # files, undeleted
    def delete(self, key: str) -> None: ...
    def download_link(self, key: str, *, filename: str | None = None) -> DownloadLink: ...   # url, expires_at (UTC)

class UploadError(Exception):
    code: str
    reason: str | None
    storage_status: int | None
    stored_bytes: int | None
    def __init__(self, code: str, *, reason: str | None = None, storage_status: int | None = None, max_bytes: int | None = None,
                 stored_bytes: int | None = None, types: Sequence[str] | None = None) -> None: ...
def content_disposition(filename: str | None = None) -> str: ...
def s3_store(*, client: S3Client, bucket: str) -> ObjectStore: ...                           # object_uploads.s3
def memory_store(*, now: Callable[[], float] = time.time) -> MemoryStore: ...                # object_uploads.memory; now in s; its send returns a SendResponse
# object_uploads.testing: CONFORMANCE_CASES, run_conformance_case(case, *, store, send=None, sleep=None), run_conformance(*, store, send=None, sleep=None)
```

`@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` are optional peer dependencies, `^3.729.0`. boto3 is the optional extra `object-uploads[s3]`, `>=1.35.2`, the first release whose `PutObject` takes `IfNoneMatch`. Neither package has other runtime dependencies, and the main entry imports neither SDK.

## Rules of Uploads

- **Requests.** `bytes` is a whole number of at least 1 (a boolean is not a number) and at most `maxBytes`. `type` is exactly one of `types`: no parameters, no other case.
- **Keys.** `id` is a random version 4 UUID from the system's secure source, and `key` is `prefix` + `id`. Every method refuses a key as `not_found` unless it starts with `prefix`, is longer than it, has at most 1,024 UTF-8 bytes, no U+0000 to U+001F, U+007F or unpaired surrogate, and no part between slashes that is empty, `.` or `..`. Any other key under the prefix works, so files stored before the package was used can be read. An `Uploads` is cheap and holds no state: make one per owner, with the owner in `prefix`, to keep owners apart.
- **Links.** The result has every header the sender must set. Its HTTP client sets `Content-Length` itself. `expiresAt` is the time before signing, cut to a whole second as in a signature, plus `expiresIn`. So the sender can use the link until then. It is not the last moment the link can work: signing can come later, for example after a wait for credentials.
- **`check`** calls `head`, then reads at most the first 65,536 bytes, and applies rules 2 to 4 to both replies, as the file can change between them. **`read`** makes one store read of at most `maxBytes` and checks all the bytes. Both apply these rules in order:
  1. The key, then the given `type` and `bytes`, by the rules above. `check` needs both, `read` takes either or none.
  2. No object: `not_found`.
  3. The stored size differs from the given one, or is 0: `size_mismatch`. It is over `maxBytes`: `too_large`.
  4. The stored type differs from the given one: `type_mismatch`. None was given and the stored one is not in `types`: `type_not_allowed`.
  5. The content is not that type: `type_mismatch`.
- **Content.** The first bytes name a kind: PNG `89 50 4E 47 0D 0A 1A 0A`, JPEG `FF D8 FF`, GIF `GIF87a` or `GIF89a`, WebP `RIFF` with `WEBP` at byte 8, PDF `%PDF-`, ZIP `50 4B 03 04`. An image or PDF must be its own kind. DOCX and XLSX must be ZIP, and nothing more is checked: one can pass as the other. Plain text and CSV must be no known kind and hold no zero byte, in any encoding. `check` sees only the start of a long text, `read` sees all of it. A match is not proof that a file is valid or safe.
- **`readAndDelete`** reads the files one after another by the rules of `read`, and stops at the first error. An entry that is not a `FileRef` is `invalid_request`. If it raises, it deleted nothing. Once all are read it tries to delete each. Failed deletes do not raise: their keys are in `undeleted`. Two calls at the same moment can both read a file.
- **`delete`** succeeds when there is no such file. An upload link that has not expired can then store a file there again, so clean up well after `expiresAt`, with time for signing and for an upload that had already started.
- **`downloadLink`** calls no storage and does not look for the file. The link always downloads, and never opens in the page. `filename` has 1 to 255 code points.
- **Wrong length.** A store read must give as many bytes as the smaller of its `maxBytes` and the object's size. Any other number is `unavailable`. This comes before rules 3 to 5.
- **`signal`** (TypeScript only) cancels `check`, `read` and `readAndDelete`. The call raises `unavailable` at once, also when the store ignores the signal. `reason` is the name of the signal's own reason: `TimeoutError` for `AbortSignal.timeout`, `AbortError` for a plain `abort()`. If the signal is already aborted, rule 1 still comes first and no store call is made. If `readAndDelete` is aborted before it has read all the files, it deletes nothing. Once it has begun to delete, an abort has no effect. boto3 cannot cancel a call, so Python has no equivalent: set timeouts on the client.

## Rules of an ObjectStore

- `presignPut`: the link stores exactly one file, with that type and length, if the key has none. Another type, length or a missing `If-None-Match: *` is refused. The headers are `Content-Type` and `If-None-Match`.
- `presignGet`: the reply has the stored type and `Content-Disposition: contentDisposition(filename)`.
- `head` and `read` give null (None) when there is no object. `read` gives the first `maxBytes` bytes, or the whole object if it is smaller, and always the full size. It never returns less without raising.
- `head` and `read` raise `type_mismatch` for an object stored with a `Content-Encoding`, also one stored before the package was used. The link cannot stop a sender from adding that header, and a download would decode the file, so the bytes that were checked would not be the ones a person gets.
- `delete` succeeds when there is no object.
- TypeScript: `head` and `read` get the caller's `signal` if there is one, and should stop their work when it is aborted. A store that ignores it still works, but its request runs on after the caller has its error.
- `contentDisposition()` is `attachment`. With a name, each of U+0000 to U+001F, U+007F to U+009F, `/` and `\` becomes `_`, and an unpaired surrogate becomes U+FFFD. It gives `attachment; filename="A"; filename*=UTF-8''E`. In A every code point outside U+0020 to U+007E, and each `"` and `%`, is `_`. E is the UTF-8 name, percent-encoded except letters, digits and `-._~!`.

`s3Store` also follows these:

- After signing an upload link it checks that `X-Amz-SignedHeaders` lists `content-length`, `content-type`, `host` and `if-none-match`, and that the link has no `x-amz-checksum-*` or `x-amz-sdk-checksum-algorithm`. If not, it raises `invalid_options`.
- TypeScript: the SDK leaves the type unsigned, so pass `signableHeaders`. By default it also puts the checksum of an empty body in the link. Sign through `Object.create(client, { config: { value: { ...client.config, requestChecksumCalculation: async () => "WHEN_REQUIRED" } } })`, which leaves the caller's client as it was.
- Python: boto3 signs links with Signature Version 2 unless told otherwise, and that covers neither length nor `If-None-Match`. The caller must make the client with `Config(signature_version="s3v4")`. The client's own settings do not show the difference, so only the check above finds it.
- `read` sends `Range: bytes=0-(maxBytes-1)`. The full size is in `Content-Range`, or in `Content-Length` if the service ignored the range. It stops at `maxBytes` and closes the body. A reply with status 206 and no usable `Content-Range` is `unavailable`. Status 416 is an empty object, with type null.
- TypeScript: `head` and `read` pass `signal` to the SDK as `abortSignal`. That covers the request and not always the body, so `read` also closes a body that is still arriving, which frees its connection.
- Status 404 is a missing object, except error code `NoSuchBucket`, which is `unavailable`. A reply to HEAD has no body and so no code: `head`, and with it `check`, reports a missing bucket as a missing file. `read` and `delete` do not. Status 403 is `unavailable`: without `s3:ListBucket` on the bucket, S3 answers 403 for a missing object, so grant it, with `s3:PutObject`, `s3:GetObject` and `s3:DeleteObject` on the objects.
- Methods do not use `this`. To sign for a public address and read through a private one, take `presignPut` and `presignGet` from a second store.

## Errors

Every error is an `UploadError`. Its message is fixed text for its code and may add the limit or the allowed types. It never holds a bucket, key or link. Programs should use the code and not the message. In Python, leaving out a required argument is the usual `TypeError`, and passing None is `invalid_request`.

| Code | Raised when | Usual HTTP answer |
| --- | --- | --- |
| `invalid_options` | `createUploads` gets no types, an unknown type, a limit or time out of range, or a prefix that does not end in `/` or whose keys would break the key rules; or the client signs links that do not enforce the rules | 500 |
| `invalid_request` | `bytes`, `type`, `key`, `filename` or `signal` is missing, malformed or the wrong kind of value | 400 |
| `type_not_allowed` | the type is not in `types` | 400 |
| `too_large` | the size is over `maxBytes` | 413 |
| `not_found` | there is no file at the key, or the key is not one of this `Uploads` | 404 |
| `size_mismatch` | the stored size is not the expected one, or is 0 | 400 |
| `type_mismatch` | the stored type or the content is not the expected type | 400 |
| `unavailable` | storage failed, timed out, refused access, was cancelled by `signal` or sent the wrong number of bytes, or there are no credentials to sign with | 503 |

Anything a store raises that is not an `UploadError` becomes `unavailable`. The original error can name the bucket, so it is not attached: no `cause`, `__cause__` or `__context__`. `reason` keeps the service's error code, or else the error's class name, if it matches `^[A-Za-z0-9_.]{1,64}$`. In TypeScript a plain `Error` or an `AggregateError` with a `code`, which is how Node.js reports a network failure, gives that code, such as `ECONNREFUSED`. `reason` is for logs, and is null for other codes, also when a store sets it.

Two more fields say what happened. They are null for every other code and for a value that is not a whole number in range:

- `storageStatus`, with `unavailable`: the HTTP status of the storage service's reply, 100 to 599. Null if there was no reply, or if it was cut off. A reply to HEAD has no error code, so `reason` says little there and `storageStatus` is the field to log. It is not the status to answer your client with, and it is not named `status` because Express, Koa and Fastify would do that.
- `storedBytes`, with `size_mismatch` and `too_large`: the size of the stored file that was refused. Null if the size in the request was refused, as no file was looked at.

For a store you write, `storageStatus` is taken from an error that has it where the AWS SDK (`$metadata.httpStatusCode`) or boto3 (`response["ResponseMetadata"]["HTTPStatusCode"]`) puts it.

## Logs

`s3Store` tells the app's log about each error of the storage client that becomes `unavailable`, once, as a warning. That includes one that `readAndDelete` reports in `undeleted`. Not logged: a missing object, a refused file, a call that the app's own `signal` stopped, and a reply that the package itself found wrong, which has no original error. A store you write logs its own errors.

The text can name the bucket, the key, the address of the storage service and the AWS role. It is for the app's log only. S3 repeats the request in some errors, with its signature and session token, so the error is never logged as it is. The fields that can hold those are left out, but the message is as the storage client or the app's credential provider wrote it. A credential helper that prints a secret when it fails puts it in the log. A logger that fails does not change the `UploadError`.

- **TypeScript:** only with a `logger`, which fits `console`, pino and Fastify's logger. The message is `File storage failed`. `details` has the store's method as `operation`, and as `err` a copy of the error with only its name, message, stack, `code`, `cause` and `$metadata`, which has the request id. If Node.js tried more than one address, the message has the error of each. A header value that `fetch` refused is cut out.
- **Python:** the logger `object_uploads` of the standard `logging`. The message has the store's method, the type and message of the error, and the request id. A header value that Python refused, a reply that could not be parsed and the query of an address are cut out. There is no traceback. The logger has a `NullHandler`, so an app that did not set up logging prints nothing.

## What the links do not do

- **If-None-Match.** The signature makes the sender send the header. Only the service can act on it. On a service that ignores it, anyone with the link can replace the file until the link expires, also after `check`. The case "an upload link cannot replace a stored file" fails there. Do not use such a service. Waiting until `expiresAt` before `check` is not safe either, as the link can work a little longer and an upload can already have started. A service that refuses the header takes no uploads, and the first case fails.
- **Other headers.** The link does not cover headers that it does not sign. A sender can add `Cache-Control`, for example, and storage can send it with each download. Only `Content-Encoding` is checked, by `head` and `read`. `downloadLink` does not look at the file, so call `check` or `read` first.
- A link is a password until it expires. Do not log it. A link signed with temporary credentials ends when they do.
- For uploads from a browser, the bucket's CORS rules must allow the app's origin, `PUT`, and the headers `content-type` and `if-none-match`.

## What the package does not do

It is stateless. The app keeps its own records, decides who may upload, read or delete, and cleans up files that were never used (a bucket lifecycle rule can). Do not act on a key from a client unless the app knows that it is that client's. The package does not limit how many files are read at once, create buckets, set encryption, retry, set timeouts (set them on the client), scan for malware, measure or change pictures, upload in parts, or list files. It has no HTTP routes and no browser code.

## Conformance

`format` in `cases.json` explains the steps. Each package ships a copy, and a test keeps it equal. Both suites run every case against their memory store. They also run them against a real bucket when `OBJECT_UPLOADS_TEST_BUCKET` is set, with the SDK's usual credentials and region, and at `OBJECT_UPLOADS_TEST_ENDPOINT` with path-style addresses if that is set. Cases delete what they store. Each suite also tests its `s3Store` offline: what the link signs, a client that signs badly, a short body, a partial reply with no usable range, an ignored range, and statuses 403, 404 and 416. The TypeScript suite also aborts a request with no reply and a body that stalls.

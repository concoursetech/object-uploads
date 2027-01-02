# object-uploads

Changes to the npm package and the PyPI package. Both have the same version.

## 0.4.0

### Minor Changes

- fb4b33b: The S3 store can tell your log why storage failed. An `UploadError` still does not carry the original error, because it can name the bucket.
  
  - TypeScript: `s3Store` takes a `logger`, such as `console`, pino or Fastify's `app.log`. It gets a warning with a copy of the error, without the fields that can hold a signature or token. Without a `logger`, nothing is logged.
  - Python: the logger `object_uploads` gets a warning with the type and message of the error, through the standard `logging`. An app that shows warnings sees them after this update. To turn them off, set that logger's level to `ERROR`.
  - Python: a reply with no `Content-Length` gives a `storage_status`, as in TypeScript, and no longer the `reason` `KeyError`.
  - TypeScript: `reason` also has the cause, such as `ECONNREFUSED`, when Node.js tried more than one address of the storage service, and not `AggregateError`.

## 0.3.0

### Minor Changes

- 60346ea: Errors say more about what went wrong. Apps and stores written for an earlier version work without changes. The names here are for TypeScript, and Python has them in snake case.
  
  - `UploadError` has `storedBytes`, the size of a stored file that was refused with `size_mismatch` or `too_large`, and `storageStatus`, the HTTP status of the storage service's reply with the code `unavailable`. Both are null otherwise.
  - TypeScript: when storage cannot be reached, `reason` has the cause, such as `ECONNREFUSED`, and not just `Error`.

## 0.2.0

### Minor Changes

- 9ab1145: TypeScript only: `check`, `read` and `readAndDelete` take `{ signal }`, an `AbortSignal` that cancels the call, for example at your own deadline. A cancelled call raises `unavailable` at once and frees its connection to S3. `readAndDelete` deletes nothing if it is cancelled before it has read every file. Stores get the signal in `head` and `read`. A store you wrote for an earlier version works without changes.

## 0.1.0

The first release.

- Signed uploads straight to object storage, for TypeScript and Python.
- A check of the stored file's size, type and first bytes, and signed links to download it.
- A store for S3, a store in memory for tests, and conformance cases for a store you write.

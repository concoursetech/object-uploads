# object-uploads

Changes to the npm package and the PyPI package. Both have the same version.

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

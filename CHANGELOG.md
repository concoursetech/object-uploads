# object-uploads

Changes to the npm package and the PyPI package. Both have the same version.

## 0.2.0

### Minor Changes

- 9ab1145: TypeScript only: `check`, `read` and `readAndDelete` take `{ signal }`, an `AbortSignal` that cancels the call, for example at your own deadline. A cancelled call raises `unavailable` at once and frees its connection to S3. `readAndDelete` deletes nothing if it is cancelled before it has read every file. Stores get the signal in `head` and `read`. A store you wrote for an earlier version works without changes.

## 0.1.0

The first release.

- Signed uploads straight to object storage, for TypeScript and Python.
- A check of the stored file's size, type and first bytes, and signed links to download it.
- A store for S3, a store in memory for tests, and conformance cases for a store you write.

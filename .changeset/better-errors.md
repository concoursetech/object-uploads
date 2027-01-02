---
"object-uploads": minor
---

Errors say more about what went wrong. Apps and stores written for an earlier version work without changes. The names here are for TypeScript, and Python has them in snake case.

- `UploadError` has `storedBytes`, the size of a stored file that was refused with `size_mismatch` or `too_large`, and `storageStatus`, the HTTP status of the storage service's reply with the code `unavailable`. Both are null otherwise.
- TypeScript: when storage cannot be reached, `reason` has the cause, such as `ECONNREFUSED`, and not just `Error`.

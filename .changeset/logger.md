---
"object-uploads": minor
---

The S3 store can tell your log why storage failed. An `UploadError` still does not carry the original error, because it can name the bucket.

- TypeScript: `s3Store` takes a `logger`, such as `console`, pino or Fastify's `app.log`. It gets a warning with a copy of the error, without the fields that can hold a signature or token. Without a `logger`, nothing is logged.
- Python: the logger `object_uploads` gets a warning with the type and message of the error, through the standard `logging`. An app that shows warnings sees them after this update. To turn them off, set that logger's level to `ERROR`.
- Python: a reply with no `Content-Length` gives a `storage_status`, as in TypeScript, and no longer the `reason` `KeyError`.
- TypeScript: `reason` also has the cause, such as `ECONNREFUSED`, when Node.js tried more than one address of the storage service, and not `AggregateError`.

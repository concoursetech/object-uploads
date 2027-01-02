# object-uploads

Signed uploads to object storage. A browser or program sends a file straight to storage with a signed link. Your server then checks the stored file and uses it.

Needs Python 3.12 or later. The core has no dependencies. The `s3` extra adds boto3.

```sh
pip install "object-uploads[s3]"
```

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

- `check` looks at the size, the type and the first 65,536 bytes, without reading the whole file.
- `read` reads the whole file and checks all of it.
- `read_and_delete` reads several files, then deletes them.
- `delete` removes a file.
- `download_link` makes a signed link that always downloads.

Every error is an `UploadError` with a `code`. With `unavailable`, `reason` and `storage_status` have the error code and HTTP status of the storage service, for logs. With `size_mismatch` and `too_large`, `stored_bytes` is the size of the stored file that was refused.

An `UploadError` does not carry the original error, which can name the bucket. The S3 store logs its type and message as a warning, with Python's `logging` under the name `object_uploads`. The message is as the client wrote it, so treat the log as private. Your app shows it once logging is set up, for example with `logging.basicConfig()`. To turn it off, use `logging.getLogger("object_uploads").setLevel(logging.ERROR)`.

A content check compares the first bytes with the type. It is not proof that a file is valid or safe.

The storage service must act on `If-None-Match: *`. On one that ignores it, anyone with the link can replace the file until the link expires. A link is a password until then, so do not log it.

## Tests of your app

```python
from object_uploads.memory import memory_store

store = memory_store()
# Pass it to create_uploads. Its links work only with store.send:
store.send(link.url, method=link.method, headers=link.headers, body=b"...")
```

To check a store that you wrote, run `run_conformance(store=my_store)` from `object_uploads.testing`. It sends real HTTP requests to the links and deletes what it stores.

## Development

```sh
uv sync
uv run pytest
uv run mypy
```

To run the cases against a real bucket, set `OBJECT_UPLOADS_TEST_BUCKET`. For a service that is not AWS, also set `OBJECT_UPLOADS_TEST_ENDPOINT`. boto3 finds credentials and the region in its usual places.

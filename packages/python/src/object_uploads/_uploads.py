import re
from collections.abc import Iterable, Sequence
from datetime import UTC, datetime, timedelta
from typing import cast
from urllib.parse import quote
from uuid import uuid4

from ._errors import UploadError, only_upload_errors
from ._types import (
    CheckedFile,
    DownloadLink,
    FileRef,
    FileType,
    ObjectInfo,
    ObjectStart,
    ObjectStore,
    ReadAndDeleted,
    RequestedUpload,
    UploadedFile,
)

_CHECK_BYTES = 65_536
_MAX_EXPIRES_IN = 3600
_MAX_KEY_BYTES = 1024
_MAX_FILENAME = 255

_KIND_OF_TYPE: dict[str, str | None] = {
    "image/jpeg": "jpeg",
    "image/png": "png",
    "image/gif": "gif",
    "image/webp": "webp",
    "application/pdf": "pdf",
    "text/plain": None,
    "text/csv": None,
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "zip",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "zip",
}


def create_uploads(
    *,
    store: ObjectStore,
    types: Sequence[str],
    max_bytes: int,
    prefix: str = "uploads/",
    expires_in: int = 300,
) -> "Uploads":
    return Uploads(store=store, types=types, max_bytes=max_bytes, prefix=prefix, expires_in=expires_in)


class Uploads:
    def __init__(
        self, *, store: ObjectStore, types: Sequence[str], max_bytes: int, prefix: str, expires_in: int
    ) -> None:
        allowed = tuple(types) if isinstance(types, Iterable) else ()
        if (
            not allowed
            or not all(isinstance(type, str) and type in _KIND_OF_TYPE for type in allowed)
            or not _is_whole(max_bytes)
            or not _is_whole(expires_in)
            or expires_in > _MAX_EXPIRES_IN
            or not isinstance(prefix, str)
            or not prefix.endswith("/")
            or not _is_valid_key(prefix + str(uuid4()))
        ):
            raise UploadError("invalid_options")
        self._store = store
        self._types = allowed
        self._max_bytes = max_bytes
        self._prefix = prefix
        self._expires_in = expires_in

    def request_upload(self, *, type: str, bytes: int) -> RequestedUpload:
        self._check_type(type)
        self._check_bytes(bytes)
        id = str(uuid4())
        key = self._prefix + id
        expires_at = self._expires_at()
        link = only_upload_errors(self._store.presign_put)(key, type=type, bytes=bytes, expires_in=self._expires_in)
        return RequestedUpload(
            url=link.url, method=link.method, headers=link.headers, id=id, key=key, expires_at=expires_at
        )

    def check(self, key: str, *, type: str, bytes: int) -> CheckedFile:
        self._check_key(key)
        self._check_type(type)
        self._check_bytes(bytes)
        info = only_upload_errors(self._store.head)(key)
        if info is None:
            raise UploadError("not_found")
        self._check_info(info, type, bytes)
        # The file can change between the two calls, so the second answer is checked too.
        start = self._read_start(key, _CHECK_BYTES)
        stored_type = self._check_info(start, type, bytes)
        _check_content(start.data, stored_type)
        return CheckedFile(key=key, type=stored_type, bytes=start.bytes)

    def read(self, key: str, *, type: str | None = None, bytes: int | None = None) -> UploadedFile:
        self._check_key(key)
        if type is not None:
            self._check_type(type)
        if bytes is not None:
            self._check_bytes(bytes)
        start = self._read_start(key, self._max_bytes)
        stored_type = self._check_info(start, type, bytes)
        _check_content(start.data, stored_type)
        return UploadedFile(key=key, type=stored_type, bytes=start.bytes, data=start.data)

    def read_and_delete(self, files: Sequence[FileRef]) -> ReadAndDeleted:
        if not isinstance(files, Sequence) or isinstance(files, (str, bytes)):
            raise UploadError("invalid_request")
        read = []
        for file in files:
            if not isinstance(file, FileRef):
                raise UploadError("invalid_request")
            read.append(self.read(file.key, type=file.type, bytes=file.bytes))
        undeleted = []
        for uploaded in read:
            try:
                self._store.delete(uploaded.key)
            except Exception:
                undeleted.append(uploaded.key)
        return ReadAndDeleted(files=read, undeleted=undeleted)

    def delete(self, key: str) -> None:
        self._check_key(key)
        only_upload_errors(self._store.delete)(key)

    def download_link(self, key: str, *, filename: str | None = None) -> DownloadLink:
        self._check_key(key)
        if filename is not None and not (isinstance(filename, str) and 1 <= len(filename) <= _MAX_FILENAME):
            raise UploadError("invalid_request")
        expires_at = self._expires_at()
        url = only_upload_errors(self._store.presign_get)(key, expires_in=self._expires_in, filename=filename)
        return DownloadLink(url=url, expires_at=expires_at)

    def _expires_at(self) -> datetime:
        # Signatures carry whole seconds, so a fraction here would be later than the real end.
        return datetime.now(UTC).replace(microsecond=0) + timedelta(seconds=self._expires_in)

    def _check_key(self, key: str) -> None:
        if not isinstance(key, str):
            raise UploadError("invalid_request")
        if not key.startswith(self._prefix) or key == self._prefix or not _is_valid_key(key):
            raise UploadError("not_found")

    def _check_type(self, type: str) -> None:
        if not isinstance(type, str):
            raise UploadError("invalid_request")
        if type not in self._types:
            raise UploadError("type_not_allowed", types=self._types)

    def _check_bytes(self, bytes: int) -> None:
        if not _is_whole(bytes):
            raise UploadError("invalid_request")
        if bytes > self._max_bytes:
            raise UploadError("too_large", max_bytes=self._max_bytes)

    def _check_info(self, info: ObjectInfo, type: str | None, bytes: int | None) -> FileType:
        if info.bytes == 0 or (bytes is not None and info.bytes != bytes):
            raise UploadError("size_mismatch", stored_bytes=info.bytes)
        if info.bytes > self._max_bytes:
            raise UploadError("too_large", max_bytes=self._max_bytes, stored_bytes=info.bytes)
        if type is not None and info.type != type:
            raise UploadError("type_mismatch")
        if info.type not in self._types:
            raise UploadError("type_not_allowed", types=self._types)
        return cast(FileType, info.type)

    def _read_start(self, key: str, max_bytes: int) -> ObjectStart:
        start = only_upload_errors(self._store.read)(key, max_bytes=max_bytes)
        if start is None:
            raise UploadError("not_found")
        if len(start.data) != min(max_bytes, start.bytes):
            raise UploadError("unavailable")
        return start


def _is_whole(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 1


def _is_valid_key(key: str) -> bool:
    try:
        size = len(key.encode())
    except UnicodeEncodeError:
        return False
    return (
        size <= _MAX_KEY_BYTES
        and not re.search(r"[\x00-\x1f\x7f]", key)
        and not any(part in ("", ".", "..") for part in key.split("/"))
    )


def _kind(data: bytes) -> str | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if data.startswith(b"\xff\xd8\xff"):
        return "jpeg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "gif"
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return "webp"
    if data.startswith(b"%PDF-"):
        return "pdf"
    if data.startswith(b"PK\x03\x04"):
        return "zip"
    return None


def _check_content(data: bytes, type: FileType) -> None:
    expected = _KIND_OF_TYPE[type]
    if _kind(data) != expected or (expected is None and b"\0" in data):
        raise UploadError("type_mismatch")


def content_disposition(filename: str | None = None) -> str:
    if filename is None:
        return "attachment"
    # Through UTF-16, so that a surrogate pair becomes one character and a lone surrogate U+FFFD.
    name = filename.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace")
    name = re.sub(r"[\x00-\x1f\x7f-\x9f/\\]", "_", name)
    ascii_name = re.sub(r'[^\x20-\x7e]|["%]', "_", name)
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name, safe='-._~!')}"

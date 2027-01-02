import pickle
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID

import pytest

from object_uploads import (
    FileRef,
    ObjectInfo,
    ObjectStart,
    UploadError,
    UploadErrorCode,
    Uploads,
    content_disposition,
    create_uploads,
)
from object_uploads.memory import MemoryStore, memory_store


def make(store: MemoryStore | None = None, **options: Any) -> Uploads:
    return create_uploads(**{"store": store or memory_store(), "types": ["text/plain"], "max_bytes": 100, **options})


def put(store: MemoryStore, key: str, data: bytes, type: str = "text/plain") -> None:
    link = store.presign_put(key, type=type, bytes=len(data), expires_in=60)
    assert store.send(link.url, method="PUT", headers=link.headers, body=data).status == 200


def code(call: Any, *args: Any, **kwargs: Any) -> str:
    with pytest.raises(UploadError) as caught:
        call(*args, **kwargs)
    return str(caught.value.code)


def test_request_upload_gives_a_random_id_and_an_end_that_is_not_late() -> None:
    before = datetime.now(UTC)
    upload = make(prefix="a/b/", expires_in=60).request_upload(type="text/plain", bytes=5)
    assert UUID(upload.id).version == 4
    assert upload.key == f"a/b/{upload.id}"
    assert upload.expires_at.tzinfo is UTC
    assert upload.expires_at.microsecond == 0
    assert before + timedelta(seconds=59) <= upload.expires_at <= datetime.now(UTC) + timedelta(seconds=60)


def test_links_are_not_in_the_text_form_of_results() -> None:
    uploads = make()
    upload = uploads.request_upload(type="text/plain", bytes=5)
    download = uploads.download_link(upload.key)
    assert upload.url not in repr(upload)
    assert download.url not in repr(download)


@pytest.mark.parametrize(
    "options",
    [
        {"types": "text/plain"},
        {"types": None},
        {"types": [["text/plain"]]},
        {"max_bytes": True},
        {"max_bytes": None},
        {"expires_in": 1.0},
        {"expires_in": None},
        {"prefix": None},
        {"prefix": "a\n/"},
        {"prefix": "\ud800/"},
        {"prefix": "a" * 988 + "/"},
    ],
)
def test_options_of_the_wrong_kind(options: dict[str, Any]) -> None:
    assert code(make, **options) == "invalid_options"


def test_key_limits() -> None:
    store = memory_store()
    uploads = make(store, prefix="u/")
    longest = "u/" + "\u00e9" * 511
    put(store, longest, b"hello")
    assert uploads.read(longest).data == b"hello"
    for key in (longest + "a", "u/\x7f", "u/\ud800", "u/..", "u/a/./b"):
        assert code(uploads.read, key) == "not_found"
    assert code(uploads.delete, None) == "invalid_request"


@pytest.mark.parametrize(
    ("filename", "ok"), [("a" * 255, True), ("\U0001f389" * 255, True), ("a" * 256, False), (1, False)]
)
def test_filename_limits(filename: Any, ok: bool) -> None:
    uploads = make()
    if ok:
        uploads.download_link("uploads/a", filename=filename)
    else:
        assert code(uploads.download_link, "uploads/a", filename=filename) == "invalid_request"


def test_an_empty_file_is_a_size_mismatch() -> None:
    store = memory_store()
    put(store, "uploads/a", b"")
    uploads = make(store)
    with pytest.raises(UploadError) as read:
        uploads.read("uploads/a")
    with pytest.raises(UploadError) as check:
        uploads.check("uploads/a", type="text/plain", bytes=1)
    for caught in (read, check):
        assert (caught.value.code, caught.value.stored_bytes) == ("size_mismatch", 0)


def test_size_is_checked_before_type() -> None:
    store = memory_store()
    put(store, "uploads/a", b"hello", type="text/csv")
    uploads = make(store, types=["text/plain", "image/png"])
    assert code(uploads.read, "uploads/a", type="text/plain", bytes=4) == "size_mismatch"
    assert code(uploads.read, "uploads/a", type="text/plain", bytes=5) == "type_mismatch"
    assert code(uploads.read, "uploads/a") == "type_not_allowed"


def test_check_finds_a_file_that_changes_between_its_two_calls() -> None:
    class Changing(MemoryStore):
        def head(self, key: str) -> ObjectInfo | None:
            info = super().head(key)
            self.delete(key)
            if replacement is not None:
                put(self, key, replacement)
            return info

    replacement: bytes | None
    for replacement, expected in ((None, "not_found"), (b"longer", "size_mismatch")):
        store = Changing(now=lambda: 0)
        put(store, "uploads/a", b"hello")
        assert code(make(store).check, "uploads/a", type="text/plain", bytes=5) == expected


def test_check_reads_65536_bytes_and_read_reads_max_bytes() -> None:
    asked = []

    class Recording(MemoryStore):
        def read(self, key: str, *, max_bytes: int) -> ObjectStart | None:
            asked.append(max_bytes)
            return super().read(key, max_bytes=max_bytes)

    store = Recording(now=lambda: 0)
    put(store, "uploads/a", b"hello")
    uploads = make(store, max_bytes=200_000)
    uploads.check("uploads/a", type="text/plain", bytes=5)
    uploads.read("uploads/a")
    assert asked == [65_536, 200_000]


def test_read_and_delete_stops_at_the_first_error() -> None:
    store = memory_store()
    put(store, "uploads/a", b"hello")
    refs = [FileRef(key="uploads/missing"), FileRef(key="uploads/a", bytes=0)]
    assert code(make(store).read_and_delete, refs) == "not_found"
    assert store.head("uploads/a") is not None


@pytest.mark.parametrize("files", [None, 1, "", "uploads/a", b"", [None], ["uploads/a"], [{"key": "uploads/a"}]])
def test_read_and_delete_refuses_values_of_the_wrong_kind(files: Any) -> None:
    store = memory_store()
    put(store, "uploads/a", b"hello")
    assert code(make(store).read_and_delete, files) == "invalid_request"
    assert store.head("uploads/a") is not None


@pytest.mark.parametrize("data", [b"abcd", b"abcdef"])
def test_a_store_that_returns_more_or_less_data_than_it_should(data: bytes) -> None:
    class Wrong(MemoryStore):
        def read(self, key: str, *, max_bytes: int) -> ObjectStart | None:
            return ObjectStart(type="text/plain", bytes=5, data=data)

    assert code(make(Wrong(now=lambda: 0)).read, "uploads/a") == "unavailable"


class ServiceError(Exception):
    def __init__(self, service_code: object) -> None:
        super().__init__("bucket-name")
        self.response = {"Error": {"Code": service_code}}


@pytest.mark.parametrize(
    ("error", "reason"),
    [
        (TimeoutError("bucket-name"), "TimeoutError"),
        (ServiceError("SlowDown"), "SlowDown"),
        (ServiceError("has spaces"), "ServiceError"),
        (ServiceError("SlowDown\n"), "ServiceError"),
        (ServiceError(None), "ServiceError"),
        (type("E" * 65, (Exception,), {})("bucket-name"), None),
    ],
)
def test_store_errors_keep_only_a_reason(error: Exception, reason: str | None) -> None:
    class Failing(MemoryStore):
        def delete(self, key: str) -> None:
            raise error

    with pytest.raises(UploadError) as caught:
        make(Failing(now=lambda: 0)).delete("uploads/a")
    assert (caught.value.code, caught.value.reason) == ("unavailable", reason)
    assert caught.value.__cause__ is None
    assert caught.value.__context__ is None
    assert "bucket-name" not in str(caught.value) + repr(caught.value)


def test_an_upload_error_from_a_store_passes_without_its_cause() -> None:
    class Failing(MemoryStore):
        def delete(self, key: str) -> None:
            try:
                raise RuntimeError("bucket-name")
            except RuntimeError as error:
                raise UploadError("unavailable", reason="Mine") from error

    with pytest.raises(UploadError) as caught:
        make(Failing(now=lambda: 0)).delete("uploads/a")
    assert caught.value.reason == "Mine"
    assert caught.value.__cause__ is None
    assert caught.value.__context__ is None


@pytest.mark.parametrize(
    ("error_code", "reason", "kept"),
    [
        ("unavailable", "SlowDown", "SlowDown"),
        ("unavailable", "https://host/bucket?X-Amz-Signature=abc", None),
        ("not_found", "SlowDown", None),
    ],
)
def test_an_upload_error_keeps_a_reason_only_if_it_is_a_name_and_the_code_is_unavailable(
    error_code: UploadErrorCode, reason: str, kept: str | None
) -> None:
    class Failing(MemoryStore):
        def delete(self, key: str) -> None:
            raise UploadError(error_code, reason=reason)

    with pytest.raises(UploadError) as caught:
        make(Failing(now=lambda: 0)).delete("uploads/a")
    assert (caught.value.code, caught.value.reason) == (error_code, kept)


@pytest.mark.parametrize(
    ("error_code", "status", "kept"),
    [
        ("unavailable", 100, 100),
        ("unavailable", 599, 599),
        ("unavailable", 99, None),
        ("unavailable", 600, None),
        ("unavailable", 403.0, None),
        ("unavailable", "403", None),
        ("unavailable", True, None),
        ("not_found", 403, None),
    ],
)
def test_an_upload_error_keeps_a_status_only_if_it_is_one_and_the_code_is_unavailable(
    error_code: UploadErrorCode, status: Any, kept: int | None
) -> None:
    assert UploadError(error_code, storage_status=status).storage_status == kept


@pytest.mark.parametrize(
    ("error_code", "stored_bytes", "kept"),
    [
        ("size_mismatch", 0, 0),
        ("too_large", 20, 20),
        ("too_large", -1, None),
        ("too_large", 1.5, None),
        ("too_large", "20", None),
        ("size_mismatch", True, None),
        ("type_mismatch", 20, None),
    ],
)
def test_an_upload_error_keeps_a_stored_size_only_if_it_is_one_and_fits_the_code(
    error_code: UploadErrorCode, stored_bytes: Any, kept: int | None
) -> None:
    assert UploadError(error_code, stored_bytes=stored_bytes).stored_bytes == kept


@pytest.mark.parametrize(
    ("response", "status"),
    [
        ({"ResponseMetadata": {"HTTPStatusCode": 503}}, 503),
        ({"ResponseMetadata": {"HTTPStatusCode": "503"}}, None),
        ({"ResponseMetadata": None}, None),
        ("503", None),
    ],
)
def test_the_status_of_a_store_error_is_kept(response: object, status: int | None) -> None:
    class Failing(MemoryStore):
        def delete(self, key: str) -> None:
            error = Exception("bucket-name")
            error.response = response  # type: ignore[attr-defined]
            raise error

    with pytest.raises(UploadError) as caught:
        make(Failing(now=lambda: 0)).delete("uploads/a")
    assert (caught.value.code, caught.value.storage_status) == ("unavailable", status)


def test_an_interrupt_is_not_a_store_error() -> None:
    class Interrupted(MemoryStore):
        def delete(self, key: str) -> None:
            raise KeyboardInterrupt

    with pytest.raises(KeyboardInterrupt):
        make(Interrupted(now=lambda: 0)).delete("uploads/a")


def test_messages_name_the_limit_and_the_types() -> None:
    uploads = make(types=["text/plain", "text/csv"])
    with pytest.raises(UploadError, match="100 bytes"):
        uploads.request_upload(type="text/plain", bytes=101)
    with pytest.raises(UploadError, match="text/plain, text/csv"):
        uploads.request_upload(type="image/png", bytes=1)


def test_errors_survive_pickle() -> None:
    error = pickle.loads(pickle.dumps(UploadError("too_large", max_bytes=5)))
    assert (error.code, error.reason) == ("too_large", None)
    assert str(error) == str(UploadError("too_large", max_bytes=5))
    error = pickle.loads(pickle.dumps(UploadError("too_large", stored_bytes=7)))
    assert (error.stored_bytes, error.storage_status) == (7, None)
    error = pickle.loads(pickle.dumps(UploadError("unavailable", reason="SlowDown", storage_status=503)))
    assert (error.stored_bytes, error.storage_status, error.reason) == (None, 503, "SlowDown")


@pytest.mark.parametrize("error_code", UploadErrorCode.__value__.__args__)
def test_every_code_has_a_message(error_code: UploadErrorCode) -> None:
    assert str(UploadError(error_code))


@pytest.mark.parametrize(
    ("filename", "ascii_name", "encoded"),
    [
        ("a\ud800b\udc00", "a_b_", "a%EF%BF%BDb%EF%BF%BD"),
        ("\ud83c\udf89", "_", "%F0%9F%8E%89"),
        ("a\x80\x9fb\x7f", "a__b_", "a__b_"),
        ("-._~!*'()", "-._~!*'()", "-._~!%2A%27%28%29"),
    ],
)
def test_content_disposition(filename: str, ascii_name: str, encoded: str) -> None:
    assert content_disposition(filename) == f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{encoded}"

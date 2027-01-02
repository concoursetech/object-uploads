import logging
import os
import subprocess
import sys
import threading
import time
from collections.abc import Callable, Iterator
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import parse_qs, urlsplit

import boto3
import pytest
from botocore.config import Config
from botocore.parsers import create_parser

from fake_s3 import ACCESS_KEY, BUCKET, SECRET_KEY, FakeS3, Handler, fake_s3
from object_uploads import FileRef, ObjectInfo, ObjectStart, ObjectStore, UploadError, create_uploads
from object_uploads.s3 import s3_store
from object_uploads.testing import CONFORMANCE_CASES, ConformanceCase, run_conformance_case

KEY = "uploads/private-key"


@pytest.fixture(autouse=True)
def no_ambient_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in [name for name in os.environ if name.startswith("AWS_")]:
        monkeypatch.delenv(name)
    monkeypatch.setenv("AWS_CONFIG_FILE", os.devnull)
    monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", os.devnull)
    monkeypatch.setenv("AWS_EC2_METADATA_DISABLED", "true")
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")


@pytest.fixture
def server() -> Iterator[FakeS3]:
    with fake_s3() as running:
        yield running


def make_client(url: str, *, credentials: bool = True, **config: Any) -> Any:
    keys = {"aws_access_key_id": ACCESS_KEY, "aws_secret_access_key": SECRET_KEY} if credentials else {}
    settings: dict[str, Any] = {
        "signature_version": "s3v4",
        "s3": {"addressing_style": "path"},
        "retries": {"total_max_attempts": 1},
        "read_timeout": 5,
        **config,
    }
    session = boto3.session.Session()
    return session.client("s3", region_name="us-east-1", endpoint_url=url, config=Config(**settings), **keys)


@pytest.fixture
def store(server: FakeS3) -> ObjectStore:
    return s3_store(client=make_client(server.url), bucket=BUCKET)


def unavailable(call: Callable[[], object], status: int | None = None) -> str | None:
    with pytest.raises(UploadError) as caught:
        call()
    error = caught.value
    assert error.code == "unavailable"
    assert error.storage_status == status
    assert error.__cause__ is None
    assert error.__context__ is None
    assert not any(secret in str(error) + repr(error) for secret in (BUCKET, KEY, "127.0.0.1"))
    return error.reason


@pytest.mark.parametrize("case", CONFORMANCE_CASES, ids=lambda case: case["name"])
def test_conformance(case: ConformanceCase, server: FakeS3, store: ObjectStore) -> None:
    def sleep(seconds: float) -> None:
        server.clock_offset += seconds

    run_conformance_case(case, store=store, sleep=sleep)
    assert not server.objects


def test_an_upload_link_signs_the_headers(store: ObjectStore) -> None:
    link = store.presign_put(KEY, type="image/png", bytes=12, expires_in=60)
    query = parse_qs(urlsplit(link.url).query)
    assert query["X-Amz-SignedHeaders"] == ["content-length;content-type;host;if-none-match"]
    assert query["X-Amz-Expires"] == ["60"]
    assert not [name for name in query if "checksum" in name.lower()]
    assert link.headers == {"Content-Type": "image/png", "If-None-Match": "*"}


def test_expires_at_is_not_later_than_the_signed_end(store: ObjectStore) -> None:
    uploads = create_uploads(store=store, types=["image/png"], max_bytes=100, expires_in=60)
    for link in (uploads.request_upload(type="image/png", bytes=12), uploads.download_link(KEY)):
        date = parse_qs(urlsplit(link.url).query)["X-Amz-Date"][0]
        end = datetime.strptime(date, "%Y%m%dT%H%M%SZ").replace(tzinfo=UTC) + timedelta(seconds=60)
        assert end - timedelta(seconds=10) < link.expires_at <= end


@pytest.mark.parametrize("signature_version", [None, "s3"])
def test_a_client_that_signs_badly(server: FakeS3, signature_version: str | None) -> None:
    client = make_client(server.url, signature_version=signature_version)
    uploads = create_uploads(store=s3_store(client=client, bucket=BUCKET), types=["text/plain"], max_bytes=100)
    with pytest.raises(UploadError) as caught:
        uploads.request_upload(type="text/plain", bytes=5)
    assert caught.value.code == "invalid_options"


@pytest.mark.parametrize(
    "change",
    [
        lambda url: url.replace("content-length%3B", ""),
        lambda url: url.replace("%3Bif-none-match", ""),
        lambda url: url.replace("host%3B", "host%3Bx-amz-checksum-crc32%3B"),
        lambda url: url + "&x-amz-checksum-crc32=AAAAAA%3D%3D",
        lambda url: url + "&X-Amz-Sdk-Checksum-Algorithm=CRC32",
    ],
)
def test_a_link_that_does_not_enforce_the_rules(server: FakeS3, change: Callable[[str], str]) -> None:
    client = make_client(server.url)
    sign = client.generate_presigned_url

    def changed(*args: Any, **kwargs: Any) -> str:
        url = sign(*args, **kwargs)
        assert change(url) != url
        return change(url)

    client.generate_presigned_url = changed
    with pytest.raises(UploadError) as caught:
        s3_store(client=client, bucket=BUCKET).presign_put(KEY, type="text/plain", bytes=5, expires_in=60)
    assert caught.value.code == "invalid_options"


def test_no_credentials(server: FakeS3) -> None:
    store = s3_store(client=make_client(server.url, credentials=False), bucket=BUCKET)
    for call in (
        lambda: store.presign_put(KEY, type="text/plain", bytes=5, expires_in=60),
        lambda: store.presign_get(KEY, expires_in=60),
    ):
        assert unavailable(call) == "NoCredentialsError"


def test_read_asks_for_a_range(server: FakeS3, store: ObjectStore) -> None:
    server.objects[KEY] = ("text/plain", b"hello world")
    assert store.read(KEY, max_bytes=5) == ObjectStart(type="text/plain", bytes=11, data=b"hello")
    assert server.requests[-1][1]["range"] == "bytes=0-4"


def test_a_missing_object(store: ObjectStore) -> None:
    assert store.head(KEY) is None
    assert store.read(KEY, max_bytes=5) is None
    store.delete(KEY)


def test_a_404_on_delete_is_a_missing_object(server: FakeS3, store: ObjectStore) -> None:
    server.reply = lambda handler: handler.fail(404, "NoSuchKey")
    store.delete(KEY)


def test_a_missing_bucket_is_unavailable_except_to_head_which_cannot_see_it(server: FakeS3) -> None:
    store = s3_store(client=make_client(server.url), bucket=BUCKET + "-2")
    assert store.head(KEY) is None
    assert unavailable(lambda: store.read(KEY, max_bytes=5), 404) == "NoSuchBucket"
    assert unavailable(lambda: store.delete(KEY), 404) == "NoSuchBucket"


def test_an_empty_object(server: FakeS3, store: ObjectStore) -> None:
    server.objects[KEY] = ("text/plain", b"")
    assert store.head(KEY) == ObjectInfo(type="text/plain", bytes=0)
    assert store.read(KEY, max_bytes=5) == ObjectStart(type=None, bytes=0, data=b"")


@pytest.mark.parametrize("status", [403, 500])
def test_refused_access_and_server_errors(server: FakeS3, store: ObjectStore, status: int) -> None:
    server.reply = lambda handler: handler.fail(status, "SomeCode")
    assert unavailable(lambda: store.head(KEY), status) == str(status)
    assert unavailable(lambda: store.read(KEY, max_bytes=5), status) == "SomeCode"
    assert unavailable(lambda: store.delete(KEY), status) == "SomeCode"


def test_each_failed_call_logs_one_line(server: FakeS3, store: ObjectStore, caplog: pytest.LogCaptureFixture) -> None:
    server.reply = lambda handler: handler.answer(
        403,
        {"Content-Type": "application/xml", "x-amz-request-id": "request-1"},
        b"<Error><Code>AccessDenied</Code><Message>No access</Message><Token>secret</Token></Error>",
    )
    uploads = create_uploads(store=store, types=["text/plain"], max_bytes=100)
    unavailable(lambda: uploads.check(KEY, type="text/plain", bytes=5), 403)
    unavailable(lambda: uploads.read(KEY), 403)
    unavailable(lambda: uploads.delete(KEY), 403)
    assert [(record.name, record.levelname, record.exc_info) for record in caplog.records] == [
        ("object_uploads", "WARNING", None)
    ] * 3
    head, read, delete = (record.getMessage() for record in caplog.records)
    assert head.startswith("File storage failed: head: ClientError: An error occurred (403)")
    assert read.startswith("File storage failed: read: AccessDenied: An error occurred (AccessDenied)")
    assert read.endswith("No access (request id request-1)")
    assert delete.startswith("File storage failed: delete: AccessDenied: ")
    assert "secret" not in caplog.text


def test_a_file_that_is_read_and_not_deleted_is_logged(
    server: FakeS3, store: ObjectStore, caplog: pytest.LogCaptureFixture
) -> None:
    def reply(handler: Handler) -> None:
        if handler.command == "DELETE":
            handler.fail(403, "AccessDenied")
        else:
            handler.answer(200, {"Content-Type": "text/plain"}, b"ab")

    server.reply = reply
    uploads = create_uploads(store=store, types=["text/plain"], max_bytes=100)
    assert uploads.read_and_delete([FileRef(key=KEY)]).undeleted == [KEY]
    assert len(caplog.records) == 1


@pytest.mark.parametrize(
    ("settings", "config"),
    [
        ({"aws_session_token": "secret-token\n"}, {}),
        ({"aws_access_key_id": "secret-id\n"}, {}),
        ({"aws_access_key_id": "secret-id", "aws_session_token": "secret-token"}, {"signature_version": "s3v4-query"}),
    ],
)
def test_the_log_holds_no_credentials(
    settings: dict[str, str], config: dict[str, str], caplog: pytest.LogCaptureFixture
) -> None:
    client = boto3.client(
        "s3",
        endpoint_url="http://127.0.0.1:1",
        region_name="us-east-1",
        config=Config(**{"signature_version": "s3v4", "retries": {"total_max_attempts": 1}, **config}),
        **{"aws_access_key_id": "id", "aws_secret_access_key": "secret-key", **settings},
    )
    store = s3_store(client=client, bucket=BUCKET)
    for call in (lambda: store.head(KEY), lambda: store.read(KEY, max_bytes=5), lambda: store.delete(KEY)):
        unavailable(call)
    assert len(caplog.records) == 3
    assert "secret" not in caplog.text
    assert "Signature=" not in caplog.text


def test_the_log_does_not_repeat_a_reply_that_cannot_be_parsed(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    # The client can get its credentials from STS in the middle of any call. STS uses the query protocol.
    reply = {"status_code": 200, "headers": {}, "body": b"<AssumeRoleResponse><SessionToken>secret"}
    client = make_client("http://127.0.0.1:1")
    monkeypatch.setattr(client, "head_object", lambda **_: create_parser("query").parse(reply, None))
    store = s3_store(client=client, bucket=BUCKET)
    assert unavailable(lambda: store.head(KEY)) == "ResponseParserError"
    assert "invalid XML received" in caplog.text
    assert "secret" not in caplog.text


def test_a_reply_with_no_length_is_unavailable_and_not_logged(
    server: FakeS3, store: ObjectStore, caplog: pytest.LogCaptureFixture
) -> None:
    def reply(handler: Handler) -> None:
        handler.close_connection = True
        handler.send_response(200)
        handler.send_header("Connection", "close")  # or the client can send the next request on this connection
        handler.end_headers()

    server.reply = reply
    assert unavailable(lambda: store.head(KEY), 200) is None
    assert unavailable(lambda: store.read(KEY, max_bytes=5), 200) is None
    assert caplog.records == []


def test_a_logging_filter_that_fails_does_not_change_the_error(server: FakeS3, store: ObjectStore) -> None:
    def broken(record: logging.LogRecord) -> bool:
        raise TypeError("the filter fails")

    server.reply = lambda handler: handler.fail(403, "AccessDenied")
    logger = logging.getLogger("object_uploads")
    logger.addFilter(broken)
    try:
        assert unavailable(lambda: store.read(KEY, max_bytes=5), 403) == "AccessDenied"
    finally:
        logger.removeFilter(broken)


def test_a_missing_file_and_a_refused_file_are_not_logged(
    server: FakeS3, store: ObjectStore, caplog: pytest.LogCaptureFixture
) -> None:
    server.reply = lambda handler: handler.fail(404, "NoSuchKey")
    assert store.head(KEY) is None
    assert store.read(KEY, max_bytes=5) is None
    store.delete(KEY)
    server.reply = lambda handler: handler.answer(200, {"Content-Encoding": "gzip"}, b"ab")
    with pytest.raises(UploadError):
        store.head(KEY)
    with pytest.raises(UploadError):
        store.read(KEY, max_bytes=5)
    assert caplog.records == []


def test_an_app_without_logging_prints_nothing() -> None:
    code = (
        "import boto3\n"
        "from botocore.config import Config\n"
        "from object_uploads import UploadError\n"
        "from object_uploads.s3 import s3_store\n"
        "config = Config(signature_version='s3v4', retries={'total_max_attempts': 1})\n"
        "client = boto3.client('s3', endpoint_url='http://127.0.0.1:1', region_name='us-east-1', config=config,\n"
        "                      aws_access_key_id='id', aws_secret_access_key='key')\n"
        "try: s3_store(client=client, bucket='bucket').delete('a')\n"
        "except UploadError as error: print(error.reason)"
    )
    done = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=True)
    assert (done.stdout, done.stderr) == ("EndpointConnectionError\n", "")


def test_a_refused_connection() -> None:
    with fake_s3() as stopped:
        url = stopped.url
    store = s3_store(client=make_client(url), bucket=BUCKET)
    assert unavailable(lambda: store.head(KEY)) == "EndpointConnectionError"


def test_a_body_that_is_cut_off(server: FakeS3, store: ObjectStore) -> None:
    def cut_off(handler: Handler) -> None:
        handler.close_connection = True
        handler.answer(206, {"Content-Length": "20", "Content-Range": "bytes 0-19/20"}, b"hello")

    server.reply = cut_off
    assert unavailable(lambda: store.read(KEY, max_bytes=100)) is not None


def test_a_reply_that_is_complete_but_short(server: FakeS3, store: ObjectStore) -> None:
    server.reply = lambda handler: handler.answer(206, {"Content-Range": "bytes 0-4/20"}, b"hello")
    unavailable(lambda: store.read(KEY, max_bytes=100), 206)


@pytest.mark.parametrize("headers", [{}, {"Content-Range": "bytes 0-4/*"}, {"Content-Range": "bytes 5-9/20"}])
def test_a_partial_reply_without_a_usable_range(server: FakeS3, store: ObjectStore, headers: dict[str, str]) -> None:
    server.reply = lambda handler: handler.answer(206, headers, b"hello")
    unavailable(lambda: store.read(KEY, max_bytes=5), 206)


def test_timeouts(server: FakeS3) -> None:
    store = s3_store(client=make_client(server.url, read_timeout=0.2), bucket=BUCKET)
    done = threading.Event()

    def no_reply(handler: Handler) -> None:
        handler.close_connection = True
        done.wait(10)

    def stalled_body(handler: Handler) -> None:
        handler.answer(206, {"Content-Length": "20", "Content-Range": "bytes 0-19/20"}, b"hello")
        no_reply(handler)

    try:
        for reply in (no_reply, stalled_body):
            server.reply = reply
            assert unavailable(lambda: store.read(KEY, max_bytes=100)) == "ReadTimeoutError"
    finally:
        done.set()


def test_an_ignored_range_stops_at_max_bytes(server: FakeS3, store: ObjectStore) -> None:
    size = 50_000_000
    sent = 0
    closed = threading.Event()

    def whole_object(handler: Handler) -> None:
        nonlocal sent
        handler.close_connection = True
        handler.answer(200, {"Content-Type": "text/plain", "Content-Length": str(size)})
        try:
            while sent < size:
                handler.wfile.write(b"a" * 100_000)
                sent += 100_000
        except OSError:
            closed.set()

    server.reply = whole_object
    started = time.monotonic()
    assert store.read(KEY, max_bytes=10) == ObjectStart(type="text/plain", bytes=size, data=b"a" * 10)
    assert closed.wait(5), "the body was not closed"
    assert sent < size
    assert time.monotonic() - started < 5

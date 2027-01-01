"""A loopback S3 that checks the signature of every signed link."""

import hashlib
import hmac
import re
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, unquote, urlsplit

ACCESS_KEY = "test-access-key"
SECRET_KEY = "test-secret-key"
BUCKET = "private-bucket-name"

type Reply = Callable[["Handler"], None]


class FakeS3(ThreadingHTTPServer):
    daemon_threads = True
    block_on_close = False

    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server_port}"
        self.objects: dict[str, tuple[str, bytes]] = {}
        self.encodings: dict[str, str] = {}
        self.requests: list[tuple[str, dict[str, str]]] = []
        self.clock_offset = 0.0
        self.reply: Reply | None = None
        """Answers every request in place of the normal rules."""

    def handle_error(self, request: Any, client_address: Any) -> None:
        pass


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server: FakeS3

    def log_message(self, format: str, *args: Any) -> None:
        pass

    def answer(self, status: int, headers: dict[str, str] | None = None, body: bytes = b"") -> None:
        self.send_response(status)
        for name, value in {"Content-Length": str(len(body)), **(headers or {})}.items():
            self.send_header(name, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def fail(self, status: int, code: str) -> None:
        self.close_connection = True
        text = f"<Error><Code>{code}</Code><Message>{BUCKET}</Message></Error>"
        self.answer(status, {"Content-Type": "application/xml", "Connection": "close"}, text.encode())

    def handle_request(self) -> None:
        self.server.requests.append((self.command, {name.lower(): value for name, value in self.headers.items()}))
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if self.server.reply is not None:
            self.server.reply(self)
            return
        parts = urlsplit(self.path)
        query = {name: values[0] for name, values in parse_qs(parts.query, keep_blank_values=True).items()}
        _, bucket, key = unquote(parts.path).split("/", 2)
        if "Authorization" not in self.headers and not self.is_signed(parts.path, parts.query, query):
            return self.fail(403, "AccessDenied")
        if bucket != BUCKET:
            return self.fail(404, "NoSuchBucket")
        if self.command == "PUT":
            if self.headers["If-None-Match"] == "*" and key in self.server.objects:
                return self.fail(412, "PreconditionFailed")
            self.server.objects[key] = (self.headers["Content-Type"], body)
            if "Content-Encoding" in self.headers:
                self.server.encodings[key] = self.headers["Content-Encoding"]
            return self.answer(200)
        if self.command == "DELETE":
            self.server.objects.pop(key, None)
            self.server.encodings.pop(key, None)
            return self.answer(204)
        if key not in self.server.objects:
            return self.fail(404, "NoSuchKey")
        content_type, data = self.server.objects[key]
        headers = {"Content-Type": content_type}
        if key in self.server.encodings:
            headers["Content-Encoding"] = self.server.encodings[key]
        if "response-content-disposition" in query:
            headers["Content-Disposition"] = query["response-content-disposition"]
        if asked := re.fullmatch(r"bytes=0-(\d+)", self.headers.get("Range", "")):
            if not data:
                return self.fail(416, "InvalidRange")
            part = data[: int(asked[1]) + 1]
            headers["Content-Range"] = f"bytes 0-{len(part) - 1}/{len(data)}"
            return self.answer(206, headers, part)
        return self.answer(200, headers | {"Content-Length": str(len(data))}, data)

    do_GET = do_HEAD = do_PUT = do_DELETE = handle_request

    def is_signed(self, path: str, raw_query: str, query: dict[str, str]) -> bool:
        if query.get("X-Amz-Algorithm") != "AWS4-HMAC-SHA256":
            return False
        made = datetime.strptime(query["X-Amz-Date"], "%Y%m%dT%H%M%SZ").replace(tzinfo=UTC).timestamp()
        if time.time() + self.server.clock_offset >= made + int(query["X-Amz-Expires"]):
            return False
        canonical_query = "&".join(sorted(p for p in raw_query.split("&") if not p.startswith("X-Amz-Signature=")))
        names = query["X-Amz-SignedHeaders"]
        headers = "".join(f"{name}:{(self.headers[name] or '').strip()}\n" for name in names.split(";"))
        canonical = "\n".join([self.command, path, canonical_query, headers, names, "UNSIGNED-PAYLOAD"])
        scope = query["X-Amz-Credential"].split("/", 1)[1]
        to_sign = "\n".join(
            ["AWS4-HMAC-SHA256", query["X-Amz-Date"], scope, hashlib.sha256(canonical.encode()).hexdigest()]
        )
        signing_key = f"AWS4{SECRET_KEY}".encode()
        for part in scope.split("/"):
            signing_key = hmac.digest(signing_key, part.encode(), "sha256")
        expected = hmac.digest(signing_key, to_sign.encode(), "sha256").hex()
        return hmac.compare_digest(expected, query["X-Amz-Signature"])


@contextmanager
def fake_s3() -> Iterator[FakeS3]:
    with FakeS3() as server:
        threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        try:
            yield server
        finally:
            server.shutdown()

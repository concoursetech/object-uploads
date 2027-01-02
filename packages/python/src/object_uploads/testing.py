import http.client
import json
import re
import time
from base64 import b64decode
from collections.abc import Callable, Mapping
from dataclasses import replace
from importlib.resources import files
from typing import Any
from urllib.parse import urlsplit
from uuid import uuid4

from ._errors import UploadError
from ._types import FileRef, ObjectInfo, ObjectStart, ObjectStore, Send, SendResponse, UploadLink
from ._uploads import Uploads, create_uploads

type ConformanceCase = dict[str, Any]

_SUITE: dict[str, Any] = json.loads(files(__package__).joinpath("cases.json").read_text("utf-8"))

CONFORMANCE_CASES: list[ConformanceCase] = _SUITE["cases"]


def run_conformance(
    *, store: ObjectStore, send: Send | None = None, sleep: Callable[[float], None] | None = None
) -> None:
    for case in CONFORMANCE_CASES:
        run_conformance_case(case, store=store, send=send, sleep=sleep)


def run_conformance_case(
    case: ConformanceCase,
    *,
    store: ObjectStore,
    send: Send | None = None,
    sleep: Callable[[float], None] | None = None,
) -> None:
    """Raise AssertionError if the store or the package breaks a rule of the case."""
    for entry in case.get("each", [None]):
        _Run(case, entry, store, send or _http_send, sleep or time.sleep).run()


def _http_send(url: str, *, method: str, headers: Mapping[str, str], body: bytes | None = None) -> SendResponse:
    parts = urlsplit(url)
    connect = http.client.HTTPSConnection if parts.scheme == "https" else http.client.HTTPConnection
    connection = connect(parts.netloc, timeout=30)
    try:
        connection.request(method, f"{parts.path}?{parts.query}", body=body, headers=dict(headers))
        reply = connection.getresponse()
        return SendResponse(status=reply.status, headers=dict(reply.getheaders()), body=reply.read())
    finally:
        connection.close()


def _file(source: dict[str, Any]) -> bytes:
    if "text" in source:
        return str(source["text"]).encode()
    if "base64" in source:
        return b64decode(source["base64"])
    if "repeat" in source:
        return str(source["repeat"]).encode() * int(source["count"])
    return b"".join(_file(part) for part in source["parts"])


_FILES: dict[str, bytes] = {name: _file(source) for name, source in _SUITE["files"].items()}


def _snake(name: str) -> str:
    return re.sub(r"[A-Z]", lambda match: "_" + match[0].lower(), name)


def _field(value: Any, name: str) -> Any:
    return value[name] if isinstance(value, dict) else getattr(value, _snake(name))


class _FaultyStore:
    def __init__(self, store: ObjectStore, prefix: str) -> None:
        self._store = store
        self._prefix = prefix
        self._method = ""
        self._calls_left = 0
        self._kind = ""

    def set_fault(self, *, method: str, call: int, kind: str) -> None:
        self._method, self._calls_left, self._kind = _snake(method), call, kind

    def _fault(self, method: str) -> str | None:
        if method != self._method:
            return None
        self._calls_left -= 1
        if self._calls_left != 0:
            return None
        if self._kind == "error":
            raise Exception(f"storage failed for {self._prefix}")
        return self._kind

    def presign_put(self, key: str, *, type: str, bytes: int, expires_in: int) -> UploadLink:
        self._fault("presign_put")
        return self._store.presign_put(key, type=type, bytes=bytes, expires_in=expires_in)

    def presign_get(self, key: str, *, expires_in: int, filename: str | None = None) -> str:
        self._fault("presign_get")
        return self._store.presign_get(key, expires_in=expires_in, filename=filename)

    def head(self, key: str) -> ObjectInfo | None:
        self._fault("head")
        return self._store.head(key)

    def read(self, key: str, *, max_bytes: int) -> ObjectStart | None:
        fault = self._fault("read")
        start = self._store.read(key, max_bytes=max_bytes)
        return replace(start, data=start.data[:-1]) if start and fault == "short" else start

    def delete(self, key: str) -> None:
        self._fault("delete")
        self._store.delete(key)


class _Run:
    def __init__(
        self, case: ConformanceCase, entry: Any, store: ObjectStore, send: Send, sleep: Callable[[float], None]
    ) -> None:
        self._case = case
        self._label = case["name"] if entry is None else f"{case['name']} {entry}"
        self._store = store
        self._send = send
        self._sleep = sleep
        self._prefix = f"conformance/{uuid4()}/"
        self._faulty = _FaultyStore(store, self._prefix)
        self._uploads = self._create({})
        self._urls: list[str] = []
        # Only a key that had an upload link can hold a file. The other keys in a case may belong to someone else.
        self._stored: set[str] = set()
        self._saved: dict[str, Any] = {
            "keys": {name: self._prefix + suffix for name, suffix in case.get("keys", {}).items()},
            "files": {name: {"bytes": len(data)} for name, data in _FILES.items()},
        }
        self._saved["each"] = self._resolve(entry)

    def run(self) -> None:
        try:
            for number, step in enumerate(self._case["steps"], 1):
                self._step(f"{self._label}, step {number} ({step['do']})", step)
        except BaseException:
            self._clean_up()
            raise
        if not self._clean_up():
            raise AssertionError(f"{self._label}: a file could not be deleted")

    def _clean_up(self) -> bool:
        clean = True
        for key in self._stored:
            try:
                self._store.delete(key)
            except Exception:
                clean = False
        return clean

    def _create(self, options: dict[str, Any]) -> Uploads:
        merged = {"prefix": self._prefix, **_SUITE["options"], **options}
        return create_uploads(store=self._faulty, **{_snake(name): value for name, value in merged.items()})

    def _step(self, label: str, step: dict[str, Any]) -> None:
        fields = {
            name: self._resolve(value) for name, value in step.items() if name not in ("do", "save", "expect", "error")
        }
        failure: Exception | None = None
        result: Any = None
        try:
            result = self._do(step["do"], fields)
        except Exception as error:
            failure = error
        if isinstance(failure, UploadError):
            self._check_error(label, failure)
        if "error" in step:
            expected = self._resolve(step["error"])
            got = failure.code if isinstance(failure, UploadError) else failure
            if got != expected:
                raise AssertionError(f"{label}: expected {expected}, got {got or 'no error'}") from failure
            if "expect" in step:
                self._compare(label, failure, self._resolve(step["expect"]))
            return
        if failure is not None:
            raise AssertionError(f"{label}: raised {failure}") from failure
        if "expect" in step:
            self._compare(label, result, self._resolve(step["expect"]))
        if "save" in step:
            self._saved[step["save"]] = result

    def _resolve(self, value: Any) -> Any:
        if isinstance(value, str) and value.startswith("$"):
            name, *path = value[1:].split(".")
            found = self._saved[name]
            for part in path:
                found = _field(found, part)
            return found
        if isinstance(value, list):
            return [self._resolve(item) for item in value]
        if isinstance(value, dict):
            resolved = {name: self._resolve(item) for name, item in value.items()}
            if resolved.keys() in ({"file"}, {"file", "first"}):
                return _FILES[resolved["file"]][: resolved.get("first")]
            return resolved
        return value

    def _do(self, action: str, fields: dict[str, Any]) -> Any:
        match action:
            case "send":
                return self._do_send(**fields)
            case "fault":
                return self._faulty.set_fault(**fields)
            case "wait":
                return self._sleep(fields["seconds"])
            case "differ":
                if len(set(fields["values"])) != len(fields["values"]):
                    raise AssertionError("two values are equal")
                return None
            case "uploads.create":
                self._uploads = self._create(fields["options"])
                return None
        target, method = action.split(".")
        arguments = {_snake(name): value for name, value in fields.items()}
        positional = [arguments.pop("key")] if "key" in arguments else []
        if "files" in arguments:
            positional = [[FileRef(**file) for file in arguments.pop("files")]]
        if action == "store.presignPut":
            self._stored.add(positional[0])
        owner = {"store": self._store, "uploads": self._uploads}[target]
        result = getattr(owner, _snake(method))(*positional, **arguments)
        if action == "uploads.requestUpload":
            self._stored.add(result.key)
        if method in ("presignPut", "requestUpload", "downloadLink"):
            self._urls.append(result.url)
        elif method == "presignGet":
            self._urls.append(result)
        return result

    def _do_send(
        self, link: UploadLink | str, headers: dict[str, str | None] | None = None, body: bytes | None = None
    ) -> dict[str, Any]:
        if isinstance(link, str):
            link_headers, url, method = {}, link, "GET"
        else:
            link_headers, url, method = link.headers, link.url, link.method
        merged = {name: value for name, value in {**link_headers, **(headers or {})}.items() if value is not None}
        reply = self._send(url, method=method, headers=merged, body=body)
        outcome = "ok" if 200 <= reply.status < 300 else "refused" if 400 <= reply.status < 500 else "failed"
        return {
            "outcome": outcome,
            "headers": {name.lower(): value for name, value in reply.headers.items()},
            "body": reply.body,
        }

    def _check_error(self, label: str, error: UploadError) -> None:
        texts = [str(error), repr(error), *map(str, error.args)]
        if any(secret in text for text in texts for secret in [self._prefix, *self._urls]):
            raise AssertionError(f"{label}: the error's text holds the prefix or a link")
        if error.__cause__ is not None or error.__context__ is not None:
            raise AssertionError(f"{label}: the error carries another error")

    def _compare(self, label: str, actual: Any, expected: Any) -> None:
        if isinstance(expected, dict):
            for name, value in expected.items():
                try:
                    found = _field(actual, name)
                except (AttributeError, KeyError):
                    raise AssertionError(f"{label}: the result has no {name}") from None
                self._compare(f"{label}: {name}", found, value)
        elif isinstance(expected, list):
            if not isinstance(actual, list) or len(actual) != len(expected):
                raise AssertionError(f"{label}: expected a list of {len(expected)}")
            for index, value in enumerate(expected):
                self._compare(f"{label}[{index}]", actual[index], value)
        elif type(actual) is not type(expected) or actual != expected:
            raise AssertionError(f"{label}: expected {expected!r:.200}, got {actual!r:.200}")

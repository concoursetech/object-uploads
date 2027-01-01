import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from secrets import token_urlsafe

from ._errors import UploadError
from ._types import ObjectInfo, ObjectStart, SendResponse, UploadLink
from ._uploads import content_disposition


@dataclass(frozen=True)
class _Put:
    key: str
    type: str
    bytes: int
    expires: float


@dataclass(frozen=True)
class _Get:
    key: str
    filename: str | None
    expires: float


@dataclass(frozen=True)
class _Object:
    type: str
    encoding: str | None
    data: bytes


class MemoryStore:
    """Keeps files in memory. Its links work only with its own `send`."""

    def __init__(self, *, now: Callable[[], float]) -> None:
        self._now = now
        self._objects: dict[str, _Object] = {}
        self._links: dict[str, _Put | _Get] = {}

    def presign_put(self, key: str, *, type: str, bytes: int, expires_in: int) -> UploadLink:
        url = self._add_link(_Put(key, type, bytes, self._now() + expires_in))
        return UploadLink(url=url, method="PUT", headers={"Content-Type": type, "If-None-Match": "*"})

    def presign_get(self, key: str, *, expires_in: int, filename: str | None = None) -> str:
        return self._add_link(_Get(key, filename, self._now() + expires_in))

    def head(self, key: str) -> ObjectInfo | None:
        stored = self._find(key)
        return None if stored is None else ObjectInfo(type=stored.type, bytes=len(stored.data))

    def read(self, key: str, *, max_bytes: int) -> ObjectStart | None:
        stored = self._find(key)
        if stored is None:
            return None
        return ObjectStart(type=stored.type, bytes=len(stored.data), data=stored.data[:max_bytes])

    def delete(self, key: str) -> None:
        self._objects.pop(key, None)

    def send(self, url: str, *, method: str, headers: Mapping[str, str], body: bytes | None = None) -> SendResponse:
        link = self._links.get(url)
        if link is None or self._now() >= link.expires:
            return _response(403)
        if isinstance(link, _Put):
            return self._put(link, method, headers, body or b"")
        stored = self._objects.get(link.key)
        if method != "GET":
            return _response(403)
        if stored is None:
            return _response(404)
        reply_headers = {"content-type": stored.type, "content-disposition": content_disposition(link.filename)}
        if stored.encoding:
            reply_headers["content-encoding"] = stored.encoding
        return SendResponse(status=200, headers=reply_headers, body=stored.data)

    def _put(self, link: _Put, method: str, headers: Mapping[str, str], body: bytes) -> SendResponse:
        sent = {name.lower(): value for name, value in headers.items()}
        if (
            method != "PUT"
            or sent.get("content-type") != link.type
            or sent.get("if-none-match") != "*"
            or len(body) != link.bytes
        ):
            return _response(403)
        new = _Object(type=link.type, encoding=sent.get("content-encoding"), data=bytes(body))
        # setdefault is atomic, so of two uploads at the same moment only one is stored.
        return _response(200 if self._objects.setdefault(link.key, new) is new else 412)

    def _find(self, key: str) -> _Object | None:
        stored = self._objects.get(key)
        if stored is not None and stored.encoding:
            raise UploadError("type_mismatch")
        return stored

    def _add_link(self, link: _Put | _Get) -> str:
        url = f"memory://{token_urlsafe(32)}"
        self._links[url] = link
        return url


def _response(status: int) -> SendResponse:
    return SendResponse(status=status, headers={}, body=b"")


def memory_store(*, now: Callable[[], float] = time.time) -> MemoryStore:
    return MemoryStore(now=now)

from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import datetime
from typing import Literal, Protocol

type FileType = Literal[
    "image/jpeg",
    "image/png",
    "image/gif",
    "image/webp",
    "application/pdf",
    "text/plain",
    "text/csv",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]


@dataclass(frozen=True)
class UploadLink:
    url: str = field(repr=False)
    method: Literal["PUT"]
    headers: dict[str, str]


@dataclass(frozen=True)
class RequestedUpload(UploadLink):
    id: str
    key: str
    expires_at: datetime


@dataclass(frozen=True)
class DownloadLink:
    url: str = field(repr=False)
    expires_at: datetime


@dataclass(frozen=True)
class ObjectInfo:
    type: str | None
    bytes: int
    """The size of the whole object."""


@dataclass(frozen=True)
class ObjectStart(ObjectInfo):
    data: bytes
    """The first bytes of the object."""


@dataclass(frozen=True)
class FileRef:
    key: str
    type: str | None = None
    bytes: int | None = None


@dataclass(frozen=True)
class CheckedFile:
    key: str
    type: FileType
    bytes: int


@dataclass(frozen=True)
class UploadedFile(CheckedFile):
    data: bytes


@dataclass(frozen=True)
class ReadAndDeleted:
    files: list[UploadedFile]
    undeleted: list[str]


class ObjectStore(Protocol):
    def presign_put(self, key: str, *, type: str, bytes: int, expires_in: int) -> UploadLink: ...
    def presign_get(self, key: str, *, expires_in: int, filename: str | None = None) -> str: ...
    def head(self, key: str) -> ObjectInfo | None: ...
    def read(self, key: str, *, max_bytes: int) -> ObjectStart | None: ...
    def delete(self, key: str) -> None: ...


@dataclass(frozen=True)
class SendResponse:
    status: int
    headers: dict[str, str]
    body: bytes


class Send(Protocol):
    def __call__(
        self, url: str, *, method: str, headers: Mapping[str, str], body: bytes | None = None
    ) -> SendResponse: ...

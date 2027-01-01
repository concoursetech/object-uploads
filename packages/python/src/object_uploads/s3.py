from __future__ import annotations

import re
from contextlib import closing
from typing import TYPE_CHECKING, Any
from urllib.parse import parse_qs, urlsplit

from ._errors import UploadError, only_upload_errors
from ._types import ObjectInfo, ObjectStart, ObjectStore, UploadLink
from ._uploads import content_disposition

if TYPE_CHECKING:
    from mypy_boto3_s3 import S3Client

_SIGNED_HEADERS = {"content-length", "content-type", "host", "if-none-match"}


def s3_store(*, client: S3Client, bucket: str) -> ObjectStore:
    """Make the client with `Config(signature_version="s3v4")`. Its links enforce nothing otherwise."""
    return _S3Store(client, bucket)


class _S3Store:
    def __init__(self, client: S3Client, bucket: str) -> None:
        self._client = client
        self._bucket = bucket

    @only_upload_errors
    def presign_put(self, key: str, *, type: str, bytes: int, expires_in: int) -> UploadLink:
        url = self._client.generate_presigned_url(
            "put_object",
            Params={
                "Bucket": self._bucket,
                "Key": key,
                "ContentType": type,
                "ContentLength": bytes,
                "IfNoneMatch": "*",
            },
            ExpiresIn=expires_in,
            HttpMethod="PUT",
        )
        if not _enforces_the_rules(url):
            raise UploadError("invalid_options")
        return UploadLink(url=url, method="PUT", headers={"Content-Type": type, "If-None-Match": "*"})

    @only_upload_errors
    def presign_get(self, key: str, *, expires_in: int, filename: str | None = None) -> str:
        return self._client.generate_presigned_url(
            "get_object",
            Params={
                "Bucket": self._bucket,
                "Key": key,
                "ResponseContentDisposition": content_disposition(filename),
            },
            ExpiresIn=expires_in,
            HttpMethod="GET",
        )

    @only_upload_errors
    def head(self, key: str) -> ObjectInfo | None:
        try:
            reply = self._client.head_object(Bucket=self._bucket, Key=key)
        except self._client.exceptions.ClientError as error:
            if _is_missing(error):
                return None
            raise
        _refuse_encoding(reply)
        return ObjectInfo(type=reply.get("ContentType"), bytes=reply["ContentLength"])

    @only_upload_errors
    def read(self, key: str, *, max_bytes: int) -> ObjectStart | None:
        try:
            reply = self._client.get_object(Bucket=self._bucket, Key=key, Range=f"bytes=0-{max_bytes - 1}")
        except self._client.exceptions.ClientError as error:
            if _is_missing(error):
                return None
            if _status(error.response) == 416:
                return ObjectStart(type=None, bytes=0, data=b"")
            raise
        with closing(reply["Body"]) as body:
            _refuse_encoding(reply)
            size = _full_size(reply)
            missing = min(max_bytes, size)
            chunks = []
            while missing > 0 and (chunk := body.read(missing)):
                chunks.append(chunk)
                missing -= len(chunk)
        if missing > 0:
            raise UploadError("unavailable")
        return ObjectStart(type=reply.get("ContentType"), bytes=size, data=b"".join(chunks))

    @only_upload_errors
    def delete(self, key: str) -> None:
        try:
            self._client.delete_object(Bucket=self._bucket, Key=key)
        except self._client.exceptions.ClientError as error:
            if not _is_missing(error):
                raise


def _enforces_the_rules(url: str) -> bool:
    query = {name.lower(): values for name, values in parse_qs(urlsplit(url).query).items()}
    signed = set(query.get("x-amz-signedheaders", [""])[0].split(";"))
    return signed >= _SIGNED_HEADERS and not any(
        name.startswith("x-amz-checksum-") or name == "x-amz-sdk-checksum-algorithm" for name in signed | query.keys()
    )


def _status(response: Any) -> int | None:
    status: int | None = response.get("ResponseMetadata", {}).get("HTTPStatusCode")
    return status


def _is_missing(error: Any) -> bool:
    return _status(error.response) == 404 and error.response.get("Error", {}).get("Code") != "NoSuchBucket"


def _refuse_encoding(reply: Any) -> None:
    if reply.get("ContentEncoding"):
        raise UploadError("type_mismatch")


def _full_size(reply: Any) -> int:
    if "ContentRange" not in reply and _status(reply) != 206:
        return int(reply["ContentLength"])
    match = re.fullmatch(r"bytes 0-\d+/(\d+)", reply.get("ContentRange", ""))
    if match is None:
        raise UploadError("unavailable")
    return int(match[1])

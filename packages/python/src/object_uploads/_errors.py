import re
from collections.abc import Callable, Sequence
from functools import wraps
from typing import Literal, TypeGuard

type UploadErrorCode = Literal[
    "invalid_options",
    "invalid_request",
    "type_not_allowed",
    "too_large",
    "not_found",
    "size_mismatch",
    "type_mismatch",
    "unavailable",
]

_MESSAGES: dict[str, str] = {
    "invalid_options": "The upload options are not valid, or the storage client does not sign safe upload links.",
    "invalid_request": "The request is missing a value or has one that is not valid.",
    "type_not_allowed": "The file type is not allowed.",
    "too_large": "The file is too large.",
    "not_found": "The file was not found.",
    "size_mismatch": "The stored file does not have the expected size.",
    "type_mismatch": "The stored file is not of the expected type.",
    "unavailable": "File storage is not available.",
}


class UploadError(Exception):
    code: UploadErrorCode
    reason: str | None

    def __init__(
        self,
        code: UploadErrorCode,
        *,
        reason: str | None = None,
        max_bytes: int | None = None,
        types: Sequence[str] | None = None,
    ) -> None:
        # Only the code goes to args, so that the error can be pickled.
        super().__init__(code)
        self.code = code
        self.reason = reason if code == "unavailable" and _is_reason(reason) else None
        self._message = _MESSAGES[code]
        if max_bytes is not None:
            self._message += f" The limit is {max_bytes} bytes."
        if types is not None:
            self._message += f" Allowed types: {', '.join(types)}."

    def __str__(self) -> str:
        return self._message


def only_upload_errors[**P, R](call: Callable[P, R]) -> Callable[P, R]:
    """Turn any other error into `unavailable`, without attaching the original."""

    @wraps(call)
    def wrapped(*args: P.args, **kwargs: P.kwargs) -> R:
        try:
            return call(*args, **kwargs)
        except UploadError as error:
            error.__cause__ = error.__context__ = None
            raise
        except Exception as error:
            reason = _reason(error)
        # Raised outside the except block: inside it, Python would set __context__.
        raise UploadError("unavailable", reason=reason)

    return wrapped


def _is_reason(value: object) -> TypeGuard[str]:
    return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.]{1,64}", value) is not None


def _reason(error: Exception) -> str | None:
    response = getattr(error, "response", None)
    details = response.get("Error") if isinstance(response, dict) else None
    service_code = details.get("Code") if isinstance(details, dict) else None
    for reason in (service_code, type(error).__name__):
        if _is_reason(reason):
            return reason
    return None

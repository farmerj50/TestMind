"""Structured errors. The API key never appears in any message or attribute."""
from __future__ import annotations

from typing import Any, Mapping, Optional


class TestMindError(Exception):
    __test__ = False  # not a pytest test class

    def __init__(self, message: str, *, status: int = 0, code: str = "error", request_id: Optional[str] = None, retryable: bool = False):
        super().__init__(message)
        self.status = status
        self.code = code
        self.request_id = request_id
        self.retryable = retryable


class AuthenticationError(TestMindError):
    """401: missing, invalid, revoked or expired API key."""


class PermissionError_(TestMindError):
    """403 insufficient_scope (named with a trailing underscore to avoid shadowing the builtin)."""


class EntitlementError(TestMindError):
    """403 entitlement / feature / license."""


class NotFoundError(TestMindError):
    """404: missing OR not visible to this principal."""


class ValidationError(TestMindError):
    """400 / 422."""


class ConflictError(TestMindError):
    """409."""


class RateLimitError(TestMindError):
    def __init__(self, message: str, *, retry_after: float = 1.0, **kw: Any):
        super().__init__(message, retryable=True, **kw)
        self.retry_after = retry_after


class ServerError(TestMindError):
    """5xx."""


class NetworkError(TestMindError):
    """Transport failure."""


class TimeoutError_(TestMindError):
    """A client-side wait exceeded its deadline."""


def error_from_response(status: int, body: Any, headers: Mapping[str, str]) -> TestMindError:
    e = body.get("error") if isinstance(body, dict) and isinstance(body.get("error"), dict) else {}
    code = e.get("code") if isinstance(e.get("code"), str) else f"http_{status}"
    message = e.get("message") if isinstance(e.get("message"), str) else f"HTTP {status}"
    request_id = e.get("requestId") or headers.get("x-request-id")
    kw = dict(status=status, code=code, request_id=request_id)
    if status == 401:
        return AuthenticationError(message, **kw)
    if status == 403:
        return PermissionError_(message, **kw) if code == "insufficient_scope" else EntitlementError(message, **kw)
    if status == 404:
        return NotFoundError(message, **kw)
    if status == 409:
        return ConflictError(message, retryable=code == "idempotency_in_progress", **kw)
    if status == 429:
        try:
            ra = float(headers.get("retry-after") or 1)
        except ValueError:
            ra = 1.0
        return RateLimitError(message, retry_after=ra, **kw)
    if status in (400, 422):
        return ValidationError(message, **kw)
    if status >= 500:
        return ServerError(message, retryable=True, **kw)
    return TestMindError(message, **kw)

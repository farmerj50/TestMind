"""Receiver-side verification of TestMind webhooks (pass the RAW request body bytes/str)."""
from __future__ import annotations

import hashlib
import hmac
import json
import time
from typing import Any, Dict, Mapping, Optional, Union


class InMemoryDedupe:
    """Remembers processed delivery ids for the tolerance window. Use a shared store for multi-instance receivers."""

    def __init__(self, ttl_seconds: float = 600):
        self.ttl = ttl_seconds
        self._seen: Dict[str, float] = {}

    def check_and_record(self, event_id: str, now: Optional[float] = None) -> bool:
        now = time.time() if now is None else now
        self._seen = {k: t for k, t in self._seen.items() if now - t <= self.ttl}
        if event_id in self._seen:
            return True
        self._seen[event_id] = now
        return False


def verify_webhook(secret: str, headers: Mapping[str, str], body: Union[str, bytes], *, tolerance: int = 300,
                   now: Optional[float] = None, dedupe: Optional[InMemoryDedupe] = None) -> Dict[str, Any]:
    """Returns {"ok": True, "id", "event"} or {"ok": False, "reason"}."""
    h = {k.lower(): v for k, v in headers.items()}
    event_id, ts_raw, sig = h.get("testmind-webhook-id"), h.get("testmind-webhook-timestamp"), h.get("testmind-webhook-signature")
    raw = body.decode() if isinstance(body, bytes) else body
    try:
        ts = int(ts_raw) if ts_raw is not None else None
    except ValueError:
        ts = None
    if not event_id or not sig or ts is None:
        return {"ok": False, "reason": "missing_headers"}
    expected = "v1=" + hmac.new(secret.encode(), f"{event_id}.{ts}.{raw}".encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, sig):
        return {"ok": False, "reason": "bad_signature"}
    if abs((time.time() if now is None else now) - ts) > tolerance:
        return {"ok": False, "reason": "stale_timestamp"}
    try:
        event = json.loads(raw)
    except ValueError:
        return {"ok": False, "reason": "invalid_body"}
    if dedupe is not None and dedupe.check_and_record(event_id):
        return {"ok": False, "reason": "replayed"}
    return {"ok": True, "id": event_id, "event": event}

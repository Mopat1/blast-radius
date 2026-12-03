"""HTTP-level protections for BlastRadius Cloud.

- client_ip():           spoof-resistant client address behind Render/Cloudflare
- RateLimiter:           sliding-window limits per IP and per account
- SecurityHeaders:       CSP, HSTS, frame/sniff/referrer/permissions policies
- BodySizeLimit:         reject oversized request bodies before parsing
- request ids + a log filter that redacts credentials from every log line

The limiter is in-memory, which is correct for a single instance (Render
free tier). If the service is ever scaled out, swap the store for Redis —
the interface stays the same.
"""

from __future__ import annotations

import ipaddress
import logging
import re
import threading
import time
import uuid
from collections import defaultdict, deque
from dataclasses import dataclass

from fastapi import HTTPException, Request
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.responses import JSONResponse, Response

from .config import settings

log = logging.getLogger("blastradius.security")


# ---------------------------------------------------------------------
# client IP
# ---------------------------------------------------------------------

def _valid_ip(value: str) -> str | None:
    value = value.strip()
    if value.startswith("[") and "]" in value:          # [v6]:port
        value = value[1:value.index("]")]
    elif value.count(":") == 1:                          # v4:port
        value = value.split(":", 1)[0]
    try:
        return str(ipaddress.ip_address(value))
    except ValueError:
        return None


def client_ip(request: Request) -> str:
    """Return the address of the real client.

    Render routes traffic through Cloudflare, which *overwrites*
    CF-Connecting-IP with the address it actually saw, so clients cannot
    forge it. X-Forwarded-For is only trusted for the hops our own proxies
    appended (counted from the right) — the left side is client-controlled.
    """
    peer = request.client.host if request.client else "unknown"
    hops = settings.trusted_proxy_hops
    if hops <= 0:
        return peer
    cf = request.headers.get("cf-connecting-ip")
    if cf and (ip := _valid_ip(cf)):
        return ip
    xff = [p for p in request.headers.get("x-forwarded-for", "").split(",") if p.strip()]
    if len(xff) >= hops:
        ip = _valid_ip(xff[-hops])
        if ip:
            return ip
    return peer


# ---------------------------------------------------------------------
# rate limiting
# ---------------------------------------------------------------------

@dataclass(frozen=True)
class Limit:
    hits: int
    window_s: int


# Policies, tuned for a free-tier single instance. Keys are rule names.
LIMITS: dict[str, Limit] = {
    "global":    Limit(240, 60),     # any request, per IP
    "login":     Limit(10, 60),      # per IP
    "login_acct": Limit(20, 3600),   # per email, across all IPs
    "register":  Limit(5, 3600),     # per IP
    "demo":      Limit(10, 600),     # per IP
    "repo_add":  Limit(10, 3600),    # per user
    "analyze":   Limit(20, 3600),    # per user
    "explain":   Limit(20, 3600),    # per user — protects the Gemini key quota
    "heavy":     Limit(60, 60),      # graph/hotspots/impact, per user
}


class RateLimiter:
    def __init__(self) -> None:
        self._hits: dict[tuple[str, str], deque[float]] = defaultdict(deque)
        self._lock = threading.Lock()
        self._last_sweep = time.monotonic()

    def check(self, rule: str, key: str) -> None:
        """Record a hit; raise 429 with Retry-After if the limit is exceeded."""
        lim = LIMITS[rule]
        now = time.monotonic()
        with self._lock:
            q = self._hits[(rule, key)]
            while q and now - q[0] >= lim.window_s:
                q.popleft()
            if len(q) >= lim.hits:
                retry = max(1, int(lim.window_s - (now - q[0])) + 1)
                log.warning("rate limit hit rule=%s key=%s", rule, _mask(key))
                raise HTTPException(429, "Too many requests. Please slow down.",
                                    headers={"Retry-After": str(retry)})
            q.append(now)
            if now - self._last_sweep > 300:
                self._sweep(now)

    def _sweep(self, now: float) -> None:
        self._last_sweep = now
        longest = max(lim.window_s for lim in LIMITS.values())
        for k in [k for k, q in self._hits.items() if not q or now - q[-1] > longest]:
            del self._hits[k]

    def reset(self) -> None:
        with self._lock:
            self._hits.clear()


limiter = RateLimiter()


def _mask(key: str) -> str:
    if "@" in key:
        name, dom = key.split("@", 1)
        return name[:2] + "***@" + dom
    return key


def limit(rule: str, key_fn=None):
    """FastAPI dependency: `Depends(limit("login"))` limits by client IP."""
    def dep(request: Request) -> None:
        key = key_fn(request) if key_fn else client_ip(request)
        limiter.check(rule, key)
    return dep


class GlobalRateLimit(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        if request.url.path.startswith("/api/"):
            try:
                limiter.check("global", client_ip(request))
            except HTTPException as exc:
                return JSONResponse({"detail": exc.detail}, status_code=429, headers=exc.headers)
        return await call_next(request)


# ---------------------------------------------------------------------
# headers, body size, request ids
# ---------------------------------------------------------------------

CSP = "; ".join([
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
] + (["upgrade-insecure-requests"] if settings.is_production else []))


class SecurityHeaders(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        rid = request.headers.get("x-request-id")
        rid = rid if rid and re.fullmatch(r"[A-Za-z0-9-]{8,64}", rid) else uuid.uuid4().hex
        request.state.request_id = rid
        response: Response = await call_next(request)
        h = response.headers
        h["X-Request-ID"] = rid
        h["X-Content-Type-Options"] = "nosniff"
        h["X-Frame-Options"] = "DENY"
        h["Referrer-Policy"] = "strict-origin-when-cross-origin"
        h["Permissions-Policy"] = "camera=(), microphone=(), geolocation=(), payment=(), usb=()"
        h["Cross-Origin-Opener-Policy"] = "same-origin"
        h["Cross-Origin-Resource-Policy"] = "same-origin"
        h.setdefault("Content-Security-Policy", CSP)
        if settings.is_production:
            h["Strict-Transport-Security"] = "max-age=63072000; includeSubDomains"
        path = request.url.path
        if path.startswith("/api/"):
            h["Cache-Control"] = "no-store"
        elif path.startswith("/assets/"):
            h["Cache-Control"] = "public, max-age=31536000, immutable"  # hashed filenames
        else:
            h["Cache-Control"] = "no-cache"
        return response


class BodySizeLimit(BaseHTTPMiddleware):
    """Reject request bodies over `max_bytes` (layout PUTs get a larger cap)."""

    def __init__(self, app, max_bytes: int = 64 * 1024, large_bytes: int = 1024 * 1024):
        super().__init__(app)
        self.max_bytes, self.large_bytes = max_bytes, large_bytes

    async def dispatch(self, request: Request, call_next):
        if request.method in {"POST", "PUT", "PATCH"}:
            cap = self.large_bytes if request.url.path.endswith("/layout") else self.max_bytes
            declared = request.headers.get("content-length")
            if declared is not None:
                try:
                    too_big = int(declared) > cap
                except ValueError:
                    return JSONResponse({"detail": "Invalid Content-Length."}, status_code=400)
                if too_big:
                    return JSONResponse({"detail": "Request body too large."}, status_code=413)
            elif request.headers.get("transfer-encoding", "").lower() == "chunked":
                # browsers always send Content-Length for our JSON bodies;
                # refusing unbounded streams keeps memory use predictable
                return JSONResponse({"detail": "Content-Length required."}, status_code=411)
        return await call_next(request)


# ---------------------------------------------------------------------
# log redaction
# ---------------------------------------------------------------------

_REDACT = [
    (re.compile(r"(postgres(?:ql)?(?:\+\w+)?://[^:/\s]+:)[^@\s]+@"), r"\1***@"),
    (re.compile(r"(?i)(authorization:\s*bearer\s+)[\w.\-]+"), r"\1***"),
    (re.compile(r"(?i)(br_session=)[^;\s]+"), r"\1***"),
    (re.compile(r"AIza[0-9A-Za-z_\-]{30,}"), "***"),
    (re.compile(r"eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}"), "***jwt***"),
    (re.compile(r"(https?://)[^/\s:@]+:[^/\s@]+@"), r"\1***@"),
]


def redact(text: str) -> str:
    for rx, rep in _REDACT:
        text = rx.sub(rep, text)
    return text


class RedactingFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        try:
            msg = record.getMessage()
        except Exception:  # noqa: BLE001
            return True
        red = redact(msg)
        if red != msg:
            record.msg, record.args = red, ()
        return True


def configure_logging() -> None:
    root = logging.getLogger()
    if not any(isinstance(f, RedactingFilter) for f in root.filters):
        logging.basicConfig(level=logging.INFO,
                            format="%(asctime)s %(levelname)s %(name)s: %(message)s")
        f = RedactingFilter()
        for h in root.handlers:
            h.addFilter(f)
        for name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
            for h in logging.getLogger(name).handlers:
                h.addFilter(f)

"""Authentication for BlastRadius Cloud.

Design (OWASP ASVS-aligned):
- Passwords hashed with Argon2id; legacy PBKDF2 hashes still verify and are
  transparently upgraded on the next successful login.
- Sessions are JWTs in an HttpOnly, Secure, SameSite=Lax cookie scoped to
  /api — JavaScript can never read them, so an XSS bug cannot steal a session.
- Cookie-authenticated writes need an X-CSRF-Token header (HMAC of the
  session id) and a same-origin Origin header.
- Tokens carry a per-user version; logout and password changes bump it,
  revoking every session at once.
- Failed logins are throttled per email (identically for unknown emails,
  so responses never reveal whether an account exists) and per IP.
"""

from __future__ import annotations

import datetime as dt
import hashlib
import hmac
import secrets
import threading
import time
from collections import defaultdict

import jwt
from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError, VerifyMismatchError
from fastapi import Depends, HTTPException, Request, Response, status
from sqlalchemy.orm import Session

from .config import settings
from .db import User, get_db

ALGO = "HS256"
ISSUER = "blastradius"
AUDIENCE = "blastradius-web"
SESSION_COOKIE = "br_session"
CSRF_HEADER = "x-csrf-token"
SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}

_ph = PasswordHasher()  # Argon2id, library defaults (RFC 9106 low-memory profile)
_DUMMY_HASH = _ph.hash(secrets.token_urlsafe(16))

# ---------------------------------------------------------------------
# passwords
# ---------------------------------------------------------------------

_COMMON = {
    "password", "password1", "password123", "12345678", "123456789", "1234567890",
    "qwerty123", "qwertyuiop", "iloveyou", "11111111", "00000000", "abc12345",
    "letmein1", "welcome1", "admin123", "passw0rd", "sunshine", "football",
    "baseball", "dragon12", "monkey12", "blastradius",
}


def password_problem(password: str, email: str) -> str | None:
    if len(password) < 8:
        return "Password must be at least 8 characters."
    if len(password) > 128:
        return "Password must be at most 128 characters."
    low = password.lower()
    if low in _COMMON or len(set(password)) < 4:
        return "That password is too common. Choose something less guessable."
    if low == email.split("@", 1)[0].lower():
        return "Password must not be the same as your email name."
    return None


def hash_password(password: str) -> str:
    return _ph.hash(password)


def _verify_legacy_pbkdf2(password: str, stored: str) -> bool:
    try:
        salt, digest_hex = stored.split("$", 1)
    except ValueError:
        return False
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt.encode(), 200_000)
    return hmac.compare_digest(digest.hex(), digest_hex)


def verify_password(password: str, stored: str | None) -> tuple[bool, bool]:
    """Return (ok, needs_rehash). Runs a hash even for unknown users."""
    if not stored:
        try:
            _ph.verify(_DUMMY_HASH, password)
        except VerificationError:
            pass
        return False, False
    if stored.startswith("$argon2"):
        try:
            _ph.verify(stored, password)
        except (VerifyMismatchError, VerificationError, InvalidHashError):
            return False, False
        return True, _ph.check_needs_rehash(stored)
    ok = _verify_legacy_pbkdf2(password, stored)
    return ok, ok


# ---------------------------------------------------------------------
# login throttling (uniform for existing and unknown emails)
# ---------------------------------------------------------------------

class LoginGuard:
    def __init__(self) -> None:
        self._fails: dict[str, list[float]] = defaultdict(list)
        self._lock = threading.Lock()

    def _window(self) -> float:
        return settings.lockout_minutes * 60

    def locked(self, email: str) -> bool:
        now = time.monotonic()
        with self._lock:
            fails = [t for t in self._fails.get(email, []) if now - t < self._window()]
            self._fails[email] = fails
            return len(fails) >= settings.max_failed_logins

    def fail(self, email: str) -> None:
        with self._lock:
            self._fails[email].append(time.monotonic())

    def success(self, email: str) -> None:
        with self._lock:
            self._fails.pop(email, None)

    def reset(self) -> None:
        with self._lock:
            self._fails.clear()


login_guard = LoginGuard()

# ---------------------------------------------------------------------
# tokens + cookies
# ---------------------------------------------------------------------


def _ttl(user: User) -> dt.timedelta:
    return dt.timedelta(hours=2 if user.is_demo else settings.token_ttl_hours)


def create_token(user: User) -> tuple[str, str]:
    """Return (jwt, jti)."""
    now = dt.datetime.now(dt.timezone.utc)
    jti = secrets.token_urlsafe(16)
    payload = {
        "sub": str(user.id), "ver": user.token_version, "jti": jti,
        "iat": now, "nbf": now, "exp": now + _ttl(user),
        "iss": ISSUER, "aud": AUDIENCE,
    }
    return jwt.encode(payload, settings.secret, algorithm=ALGO), jti


def csrf_for(jti: str) -> str:
    return hmac.new(settings.secret.encode(), f"csrf:{jti}".encode(), hashlib.sha256).hexdigest()


def start_session(response: Response, user: User) -> dict:
    token, jti = create_token(user)
    response.set_cookie(
        SESSION_COOKIE, token,
        max_age=int(_ttl(user).total_seconds()),
        httponly=True, secure=settings.cookie_secure, samesite="lax", path="/api",
    )
    return {"email": user.email, "demo": user.is_demo, "csrf": csrf_for(jti)}


def end_session(response: Response) -> None:
    response.delete_cookie(SESSION_COOKIE, path="/api",
                           httponly=True, secure=settings.cookie_secure, samesite="lax")


def _decode(token: str) -> dict:
    return jwt.decode(
        token, settings.secret, algorithms=[ALGO], audience=AUDIENCE, issuer=ISSUER,
        options={"require": ["exp", "iat", "sub", "jti", "iss", "aud"]}, leeway=10,
    )


def _same_origin(request: Request) -> bool:
    origin = request.headers.get("origin")
    if not origin:
        return True  # non-browser clients and same-origin GET-like navigations
    host = request.headers.get("host", "")
    allowed = {f"https://{host}", f"http://{host}", *settings.cors_origins}
    return origin in allowed


def current_session(request: Request, db: Session = Depends(get_db)) -> tuple[User, dict]:
    unauthorized = HTTPException(status.HTTP_401_UNAUTHORIZED, "Not signed in.")
    header = request.headers.get("authorization", "")
    via_cookie = False
    if header.lower().startswith("bearer "):
        token = header[7:].strip()
    else:
        token = request.cookies.get(SESSION_COOKIE, "")
        via_cookie = True
    if not token:
        raise unauthorized
    try:
        payload = _decode(token)
        uid = int(payload["sub"])
    except (jwt.PyJWTError, ValueError):
        raise unauthorized from None

    user = db.get(User, uid)
    if user is None or payload.get("ver") != user.token_version:
        raise unauthorized

    if via_cookie and request.method not in SAFE_METHODS:
        sent = request.headers.get(CSRF_HEADER, "")
        if not _same_origin(request) or not hmac.compare_digest(sent, csrf_for(payload["jti"])):
            raise HTTPException(status.HTTP_403_FORBIDDEN, "CSRF check failed. Refresh the page.")
    return user, payload


def current_user(session: tuple[User, dict] = Depends(current_session)) -> User:
    return session[0]


def writable_user(user: User = Depends(current_user)) -> User:
    """Demo accounts are shared by every visitor, so they are read-only."""
    if user.is_demo:
        raise HTTPException(status.HTTP_403_FORBIDDEN,
                            "The demo workspace is read-only. Create a free account to add repositories.")
    return user

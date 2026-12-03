"""Shared test setup: an isolated SQLite DB and development settings.

Environment variables must be set before `server` is imported.
"""
import os
import tempfile
from pathlib import Path

SHOP = str(Path(__file__).parent.parent / "examples" / "shop")

# BR_TEST_DB=postgresql://... runs the same suite against a real Postgres (CI does this)
os.environ["BLASTRADIUS_DB"] = os.environ.get("BR_TEST_DB") or \
    "sqlite:///" + os.path.join(tempfile.mkdtemp(), "test.db")
os.environ["ENV"] = "development"
os.environ["BLASTRADIUS_SECRET"] = "test-secret-" + "x" * 40
os.environ["BLASTRADIUS_DEMO_REPO"] = SHOP
os.environ.pop("GEMINI_API_KEY", None)
os.environ.pop("BLASTRADIUS_SAMPLE_REPO", None)

import pytest
from fastapi.testclient import TestClient


@pytest.fixture(autouse=True)
def _fresh_limits():
    from server.auth import login_guard
    from server.security import limiter
    limiter.reset()
    login_guard.reset()
    yield


@pytest.fixture
def make_client():
    from server.main import app

    def _make() -> TestClient:
        return TestClient(app)
    return _make


class Session:
    """A browser-like client: cookie jar + CSRF header on writes."""

    def __init__(self, client: TestClient, csrf: str = ""):
        self.c, self.csrf = client, csrf

    def _h(self, extra=None):
        h = {"X-CSRF-Token": self.csrf} if self.csrf else {}
        h.update(extra or {})
        return h

    def get(self, url, **kw):
        return self.c.get(url, **kw)

    def post(self, url, **kw):
        kw["headers"] = self._h(kw.get("headers"))
        return self.c.post(url, **kw)

    def put(self, url, **kw):
        kw["headers"] = self._h(kw.get("headers"))
        return self.c.put(url, **kw)

    def delete(self, url, **kw):
        kw["headers"] = self._h(kw.get("headers"))
        return self.c.request("DELETE", url, **kw)


_counter = {"n": 0}


@pytest.fixture
def signup(make_client):
    def _signup(email: str | None = None, password: str = "correct-horse-42") -> Session:
        _counter["n"] += 1
        email = email or f"user{_counter['n']}@example.com"
        c = make_client()
        r = c.post("/api/auth/register", json={"email": email, "password": password})
        assert r.status_code == 201, r.text
        return Session(c, r.json()["csrf"])
    return _signup

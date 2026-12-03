"""Security regression tests: every protection has a test that fails if it regresses."""
import dataclasses
import datetime as dt
import logging
import os

import jwt
import pytest
from conftest import SHOP, Session

import server.sources as sources
from server.security import redact
from server.sources import SourceError, validate_source

# ---------------------------------------------------------------------
# repository source validation (SSRF, local files, credentials)
# ---------------------------------------------------------------------

@pytest.fixture
def prod_sources(monkeypatch):
    monkeypatch.setattr(sources, "settings",
                        dataclasses.replace(sources.settings, allow_local_paths=False))


@pytest.mark.parametrize("url,expected", [
    ("https://github.com/pallets/click", "https://github.com/pallets/click"),
    ("https://github.com/pallets/click.git", "https://github.com/pallets/click"),
    ("  https://GitHub.com/pallets/click/  ", "https://github.com/pallets/click"),
    ("https://gitlab.com/group/sub/project", "https://gitlab.com/group/sub/project"),
])
def test_accepts_public_https_repos(url, expected, prod_sources):
    assert validate_source(url) == expected


@pytest.mark.parametrize("url", [
    "/etc",                                            # server filesystem
    "/opt/render/project/src",
    "~/",
    "file:///etc/passwd",
    "http://github.com/pallets/click",                 # plaintext
    "git@github.com:pallets/click.git",                # ssh
    "ext::sh -c touch% /tmp/pwned",                    # command transport
    "https://169.254.169.254/latest/meta-data",        # cloud metadata
    "https://localhost/a/b",
    "https://10.0.0.5/a/b",
    "https://evil.example.com/a/b",
    "https://github.com.evil.com/a/b",
    "https://user:token@github.com/a/b",               # credentials
    "https://token@github.com/a/b",
    "https://github.com:8443/a/b",
    "https://github.com/a/b?ref=x",
    "https://github.com/onlyowner",
    "https://github.com/a/../../b",
    "https://github.com/-upload-pack/x",
    "https://" + "a" * 400,
])
def test_rejects_dangerous_sources(url, prod_sources):
    with pytest.raises(SourceError):
        validate_source(url)


def test_git_env_never_inherits_secrets(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "AIza" + "x" * 35)
    monkeypatch.setenv("BLASTRADIUS_DB", "postgresql://u:p@h/db")
    monkeypatch.setenv("BLASTRADIUS_SECRET", "s" * 40)
    env = sources._git_env("/tmp/x")
    assert not any(k.startswith(("GEMINI", "BLASTRADIUS", "DATABASE")) for k in env)
    assert env["GIT_TERMINAL_PROMPT"] == "0" and env["GIT_CONFIG_NOSYSTEM"] == "1"


def test_parser_ignores_symlinks_escaping_repo(tmp_path):
    from blastradius import PythonParser
    outside = tmp_path / "secret.py"
    outside.write_text("def leaked_secret():\n    pass\n")
    repo = tmp_path / "repo"
    repo.mkdir()
    (repo / "ok.py").write_text("def fine():\n    pass\n")
    os.symlink(outside, repo / "link.py")
    ids = {n.id for n in PythonParser(repo).parse().nodes}
    assert any("fine" in i for i in ids)
    assert not any("leaked_secret" in i for i in ids)


# ---------------------------------------------------------------------
# authentication & sessions
# ---------------------------------------------------------------------

def test_csrf_required_for_cookie_writes(signup):
    s = signup()
    no_csrf = Session(s.c, csrf="")
    assert no_csrf.post("/api/repos", json={"name": "x", "source": SHOP}).status_code == 403
    wrong = Session(s.c, csrf="0" * 64)
    assert wrong.post("/api/repos", json={"name": "x", "source": SHOP}).status_code == 403


def test_cross_origin_write_rejected(signup):
    s = signup()
    r = s.post("/api/repos", json={"name": "x", "source": SHOP},
               headers={"Origin": "https://evil.example.com"})
    assert r.status_code == 403


@pytest.mark.parametrize("forge", ["other_secret", "alg_none", "expired", "wrong_aud"])
def test_forged_tokens_rejected(signup, make_client, forge):
    from server.config import settings
    signup()
    now = dt.datetime.now(dt.timezone.utc)
    claims = {"sub": "1", "ver": 0, "jti": "abc", "iat": now, "exp": now + dt.timedelta(hours=1),
              "iss": "blastradius", "aud": "blastradius-web"}
    key = settings.secret
    if forge == "other_secret":
        key = "attacker-secret-" + "y" * 40
    if forge == "expired":
        claims["exp"] = now - dt.timedelta(hours=1)
    if forge == "wrong_aud":
        claims["aud"] = "someone-else"
    token = (jwt.encode(claims, None, algorithm="none") if forge == "alg_none"
             else jwt.encode(claims, key, algorithm="HS256"))
    c = make_client()
    assert c.get("/api/repos", headers={"Authorization": f"Bearer {token}"}).status_code == 401
    c.cookies.set("br_session", token, path="/api")
    assert c.get("/api/repos").status_code == 401


def test_cannot_read_other_users_repos(signup):
    alice, bob = signup(), signup()
    r = alice.post("/api/repos", json={"name": "private", "source": SHOP})
    rid = r.json()["id"]
    for path in ("graph", "hotspots", "layout"):
        assert bob.get(f"/api/repos/{rid}/{path}").status_code == 404
    assert bob.delete(f"/api/repos/{rid}").status_code == 404
    assert all(x["id"] != rid for x in bob.get("/api/repos").json())


@pytest.mark.parametrize("pw", ["short1", "password123", "aaaaaaaaaa", "alice-name"])
def test_weak_passwords_rejected(make_client, pw):
    email = "alice-name@example.com"
    r = make_client().post("/api/auth/register", json={"email": email, "password": pw})
    assert r.status_code == 422


def test_validation_errors_never_echo_passwords(make_client):
    r = make_client().post("/api/auth/login", json={"email": "not-an-email", "password": "SuperSecret!!"})
    assert r.status_code == 422
    assert "SuperSecret" not in r.text


def test_login_lockout_is_uniform_for_unknown_emails(signup, make_client):
    from server.security import limiter
    signup("victim@example.com")
    for email in ("victim@example.com", "nobody@example.com"):
        limiter.reset()  # isolate the per-account lockout from the per-IP limit
        c = make_client()
        codes = [c.post("/api/auth/login", json={"email": email, "password": "bad-guess-00"}).status_code
                 for _ in range(6)]
        assert codes[:5] == [401] * 5 and codes[5] == 429, (email, codes)
    # even the right password is refused while locked
    r = make_client().post("/api/auth/login", json={"email": "victim@example.com", "password": "correct-horse-42"})
    assert r.status_code == 429


def test_register_rate_limited_per_ip(make_client):
    c = make_client()
    codes = [c.post("/api/auth/register", json={"email": f"rl{i}@example.com",
                                                "password": "correct-horse-42"}).status_code
             for i in range(7)]
    assert codes[:5] == [201] * 5 and 429 in codes[5:]


def test_rate_limit_response_has_retry_after(make_client):
    from server.security import LIMITS
    c = make_client()
    for _ in range(LIMITS["demo"].hits):
        c.post("/api/auth/demo")
    r = c.post("/api/auth/demo")
    assert r.status_code == 429 and int(r.headers["retry-after"]) > 0


def test_legacy_pbkdf2_hash_still_verifies_and_upgrades():
    import hashlib
    import secrets

    from server.auth import verify_password
    salt = secrets.token_hex(16)
    legacy = f"{salt}${hashlib.pbkdf2_hmac('sha256', b'old-pass-123', salt.encode(), 200_000).hex()}"
    assert verify_password("old-pass-123", legacy) == (True, True)
    assert verify_password("nope", legacy)[0] is False


# ---------------------------------------------------------------------
# HTTP hardening
# ---------------------------------------------------------------------

def test_security_headers(make_client):
    r = make_client().get("/api/meta")
    h = r.headers
    assert "default-src 'self'" in h["content-security-policy"]
    assert "frame-ancestors 'none'" in h["content-security-policy"]
    assert h["x-frame-options"] == "DENY"
    assert h["x-content-type-options"] == "nosniff"
    assert h["cache-control"] == "no-store"
    assert h["x-request-id"]


def test_oversized_body_rejected(signup):
    s = signup()
    r = s.post("/api/repos", content=b"{" + b" " * 70_000 + b"}",
               headers={"Content-Type": "application/json"})
    assert r.status_code == 413


def test_spa_route_cannot_read_server_files(make_client):
    c = make_client()
    for path in ("/../pyproject.toml", "/%2e%2e/pyproject.toml", "/..%2fserver/config.py"):
        r = c.get(path)
        assert "BLASTRADIUS_SECRET" not in r.text and "[project]" not in r.text


def test_logs_redact_credentials():
    # fake values assembled at runtime so secret scanners don't flag the test itself
    pw, tok = "p4" + "ss", ".".join(["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxIn0", "c2lnbmF0dXJlc2ln"])
    line = (f"connect postgresql://neondb_owner:{pw}@ep-x.neon.tech/db "
            f"Authorization: Bearer {tok} "
            "key AIza" + "Q" * 35 + " https://user:" + "tok" + "@github.com/a/b")
    out = redact(line)
    for secret in ("p4ss", "eyJhbGciOiJIUzI1NiJ9", "AIza", "tok@"):
        assert secret not in out


def test_redacting_filter_on_records(caplog):
    from server.security import RedactingFilter
    logger = logging.getLogger("br.test")
    logger.addFilter(RedactingFilter())
    with caplog.at_level(logging.INFO, logger="br.test"):
        logger.info("db=%s", "postgres://a:hunter2@h/d")
    assert "hunter2" not in caplog.text


# ---------------------------------------------------------------------
# production configuration refuses unsafe settings
# ---------------------------------------------------------------------

@pytest.mark.parametrize("env,err", [
    ({}, "BLASTRADIUS_SECRET must be set"),
    ({"BLASTRADIUS_SECRET": "short"}, "at least 32"),
    ({"BLASTRADIUS_SECRET": "s" * 40, "BLASTRADIUS_CORS": "*"}, "not allowed"),
    ({"BLASTRADIUS_SECRET": "s" * 40, "BLASTRADIUS_ALLOW_LOCAL_PATHS": "1"}, "cannot be enabled"),
])
def test_production_rejects_unsafe_config(monkeypatch, env, err):
    from server.config import load_settings
    for k in ("BLASTRADIUS_SECRET", "BLASTRADIUS_CORS", "BLASTRADIUS_ALLOW_LOCAL_PATHS"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("ENV", "production")
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    with pytest.raises(RuntimeError, match=err):
        load_settings()


def test_production_defaults_are_safe(monkeypatch):
    from server.config import load_settings
    monkeypatch.setenv("ENV", "production")
    monkeypatch.setenv("BLASTRADIUS_SECRET", "s" * 40)
    monkeypatch.delenv("BLASTRADIUS_ALLOW_LOCAL_PATHS", raising=False)
    monkeypatch.delenv("BLASTRADIUS_CORS", raising=False)
    monkeypatch.delenv("BLASTRADIUS_COOKIE_SECURE", raising=False)
    s = load_settings()
    assert s.cookie_secure and not s.allow_local_paths and s.trusted_proxy_hops == 1
    assert "s" * 40 not in repr(s)

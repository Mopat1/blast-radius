"""Functional API tests for BlastRadius Cloud."""
import time

from conftest import SHOP


def _wait_ready(s, repo_id, timeout=10):
    deadline = time.time() + timeout
    while time.time() < deadline:
        repo = next(r for r in s.get("/api/repos").json() if r["id"] == repo_id)
        if repo["status"] in ("ready", "failed"):
            return repo
        time.sleep(0.1)
    raise AssertionError("analysis did not finish")


def _add_shop(s, name="shop"):
    r = s.post("/api/repos", json={"name": name, "source": SHOP})
    assert r.status_code == 201, r.text
    repo = _wait_ready(s, r.json()["id"])
    assert repo["status"] == "ready", repo
    return repo["id"]


def test_register_sets_httponly_cookie_and_hides_token(make_client):
    c = make_client()
    r = c.post("/api/auth/register", json={"email": "Cookie@Example.com", "password": "correct-horse-42"})
    assert r.status_code == 201
    body = r.json()
    assert body["email"] == "cookie@example.com"          # normalized
    assert "token" not in body and body["csrf"]
    cookie = r.headers["set-cookie"]
    assert "br_session=" in cookie and "HttpOnly" in cookie and "Path=/api" in cookie
    assert "samesite=lax" in cookie.lower()


def test_register_duplicate(signup, make_client):
    signup("dup@example.com")
    r = make_client().post("/api/auth/register",
                           json={"email": "dup@example.com", "password": "correct-horse-42"})
    assert r.status_code == 409


def test_login_and_me(signup, make_client):
    signup("me@example.com")
    c = make_client()
    assert c.post("/api/auth/login", json={"email": "me@example.com", "password": "wrong-pass-1"}).status_code == 401
    r = c.post("/api/auth/login", json={"email": "ME@example.com", "password": "correct-horse-42"})
    assert r.status_code == 200
    me = c.get("/api/auth/me").json()
    assert me["email"] == "me@example.com" and me["csrf"] == r.json()["csrf"]


def test_repos_require_auth(make_client):
    assert make_client().get("/api/repos").status_code == 401


def test_repo_lifecycle(signup):
    s = signup()
    rid = _add_shop(s)

    d = s.get(f"/api/repos/{rid}/impact", params={"target": "calc_tax"}).json()
    assert d["risk_level"] == "HIGH"
    assert "endpoint:POST /checkout" in d["affected_endpoints"]

    hits = s.get(f"/api/repos/{rid}/search", params={"q": "charge"}).json()["results"]
    assert any("payments.charge" in h["id"] for h in hits)

    g = s.get(f"/api/repos/{rid}/graph").json()
    assert g["language"] == "python" and len(g["nodes"]) > 10

    hs = s.get(f"/api/repos/{rid}/hotspots").json()["hotspots"]
    assert hs and hs[0]["risk"] >= hs[-1]["risk"]
    assert any("calc_tax" in h["id"] for h in hs)

    assert s.post(f"/api/repos/{rid}/analyze").status_code == 200
    _wait_ready(s, rid)
    assert s.delete(f"/api/repos/{rid}").status_code == 204
    assert s.get(f"/api/repos/{rid}/graph").status_code == 404


def test_invalid_source_rejected_at_creation(signup):
    s = signup()
    r = s.post("/api/repos", json={"name": "bad", "source": "/does/not/exist"})
    assert r.status_code == 422
    assert "does not exist" in r.json()["detail"]


def test_layout_roundtrip(signup):
    s = signup()
    rid = _add_shop(s)
    assert s.get(f"/api/repos/{rid}/layout").json()["layout"] is None
    snap = {"positions": {"a": {"x": 1, "y": 2}}, "expanded": ["app"]}
    assert s.put(f"/api/repos/{rid}/layout", json={"layout": snap}).json() == {"ok": True}
    assert s.get(f"/api/repos/{rid}/layout").json()["layout"] == snap


def test_explain_without_ai_keys_uses_builtin_note(signup):
    s = signup()
    rid = _add_shop(s)
    r = s.post(f"/api/repos/{rid}/explain", json={"target": "calc_tax"})
    assert r.status_code == 200
    d = r.json()
    assert d["source"] == "built-in"
    assert d["explanation"].startswith("SUMMARY:") and "TESTS FIRST:" in d["explanation"]


def test_demo_is_read_only(make_client):
    from conftest import Session
    c = make_client()
    r = c.post("/api/auth/demo")
    assert r.status_code == 200 and r.json()["demo"] is True
    s = Session(c, r.json()["csrf"])
    repos = s.get("/api/repos").json()
    assert any(x["name"] == "click-demo" for x in repos)
    assert s.post("/api/repos", json={"name": "evil", "source": SHOP}).status_code == 403
    rid = repos[0]["id"]
    assert s.delete(f"/api/repos/{rid}").status_code == 403
    assert s.put(f"/api/repos/{rid}/layout", json={"layout": {}}).status_code == 403
    # demo password login is impossible
    assert c.post("/api/auth/login", json={"email": "demo@blastradius.dev", "password": "anything1"}).status_code == 401


def test_logout_revokes_session(signup):
    s = signup()
    old_cookie = s.c.cookies.get("br_session")
    assert s.post("/api/auth/logout").status_code == 204
    s.c.cookies.set("br_session", old_cookie, path="/api")
    assert s.get("/api/repos").status_code == 401


def test_delete_account(signup):
    s = signup("bye@example.com")
    assert s.delete("/api/auth/me", json={"password": "wrong-password"}).status_code == 403
    assert s.delete("/api/auth/me", json={"password": "correct-horse-42"}).status_code == 204
    r = s.c.post("/api/auth/login", json={"email": "bye@example.com", "password": "correct-horse-42"})
    assert r.status_code == 401


def test_repo_quota(signup, monkeypatch):
    import dataclasses

    import server.main as sm
    monkeypatch.setattr(sm, "settings", dataclasses.replace(sm.settings, max_repos_per_user=1))
    s = signup()
    _add_shop(s, "one")
    r = s.post("/api/repos", json={"name": "two", "source": SHOP})
    assert r.status_code == 409


def test_health_and_meta(make_client):
    c = make_client()
    h = c.get("/health").json()
    assert h["status"] == "ok" and h["db"] == "up"
    m = c.get("/api/meta").json()
    assert m["ai"] is True and m["ai_provider"] == "built-in"   # button always available


def test_unknown_api_route_is_json_404(make_client):
    r = make_client().get("/api/nope")
    assert r.status_code == 404 and r.json()["detail"]
